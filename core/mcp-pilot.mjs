// Ejecución explícita con coste potencial. Las pruebas automáticas no invocan motores.
import assert from "node:assert/strict";
import { request } from "node:http";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, isAbsolute } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createAuthenticator, newToken } from "../server/auth.mjs";
import { validateConfig } from "../server/config.mjs";
import { createHttpServer } from "../server/http.mjs";
import { AgentBridge } from "./bridge.mjs";
import { Coordinator } from "./index.mjs";
import { work } from "./worker.mjs";

const project = "Novus-AI-Coordinator";
const task_id = "policy-read";
const git = (...args) =>
  execFileSync("git", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();
const revision = git("rev-parse", "HEAD");
const branch = git("branch", "--show-current");
const cwd = realpathSync(process.cwd());
const engine = process.argv[2];
const serverPath = process.env.NAC_BRIDGE_SERVER;
assert.ok(["codex", "claude"].includes(engine));
assert.ok(serverPath && isAbsolute(serverPath));
assert.match(branch, /^codex\/[a-zA-Z0-9_-]+$/);
assert.equal(git("rev-parse", "--show-toplevel"), cwd);
assert.ok(!git("status", "--porcelain"), "El worktree debe estar limpio");

const task = {
  kind: "review",
  engine,
  revision,
  workspace: "pilot",
  risk: "ordinary",
  paths: ["AGENTS.md"],
  dependencies: [],
  timeoutMs: 120000,
  retries: 0,
};
const projects = {
  [project]: {
    tasks: { [task_id]: task },
    maxCalls: 1,
    maxPending: 1,
    windowMs: 3600000,
    approvers: [],
  },
};
const submitter = newToken(),
  reader = newToken();
const dir = mkdtempSync(join(tmpdir(), "nac-integration-"));
const dbPath = join(dir, "state.db");
const config = validateConfig({
  schemaVersion: 1,
  dbPath,
  projects,
  http: { port: 0, allowedHosts: ["127.0.0.1:0"] },
  clients: [
    {
      id: "pilot-submit",
      human: false,
      auth: { type: "token", sha256: submitter.sha256 },
      grants: { [project]: ["submit_job"] },
    },
    {
      id: "pilot-read",
      human: false,
      auth: { type: "token", sha256: reader.sha256 },
      grants: {
        [project]: [
          "list_projects",
          "list_tasks",
          "get_job",
          "get_job_evidence",
          "get_usage",
        ],
      },
    },
  ],
});
const core = new Coordinator({ dbPath, projects });
const http = createHttpServer({
  config,
  core,
  authenticate: createAuthenticator(config),
});
const bridge = new Client({ name: "nac-bridge", version: "1.0.0" });
const clients = [bridge];
let worker;
async function connect(url, name, token) {
  const client = new Client({ name, version: "1.0.0" });
  clients.push(client);
  await client.connect(
    new StreamableHTTPClientTransport(url, {
      requestInit: { headers: { authorization: "Bearer " + token } },
    }),
  );
  return client;
}
async function call(client, name, args) {
  const reply = await client.callTool({ name, arguments: args });
  assert.ok(!reply.isError, "Fallo de herramienta " + name);
  return JSON.parse(reply.content[0].text);
}
try {
  await new Promise((resolve, reject) =>
    http.once("error", reject).listen(0, "127.0.0.1", resolve),
  );
  const host = "127.0.0.1:" + http.address().port;
  // El puerto 0 se resuelve al escuchar. Sustituimos el único Host de prueba
  // por el loopback exacto antes de conectar clientes, sin comodines.
  assert.ok(!Object.isFrozen(config.http.allowedHosts));
  config.http.allowedHosts[0] = host;
  const url = new URL("http://" + host + "/mcp");
  const forbiddenHost = await new Promise((resolve, reject) => {
    const req = request(
      url,
      { method: "POST", headers: { Host: "invalid.example" } },
      (res) => {
        res.resume();
        resolve(res.statusCode);
      },
    );
    req.on("error", reject);
    req.end();
  });
  assert.equal(forbiddenHost, 403);
  const invalid = await fetch(url, {
    method: "POST",
    headers: { authorization: "Bearer " + newToken().token },
  });
  assert.equal(invalid.status, 401);
  await invalid.body?.cancel();
  const unauthorized = await fetch(url, { method: "POST" });
  assert.equal(unauthorized.status, 401);
  await unauthorized.body?.cancel();
  const observer = await connect(url, "observer", reader.token);
  const tools = (await observer.listTools()).tools.map((t) => t.name);
  assert.ok(tools.includes("submit_job") && !tools.includes("approve_job"));
  assert.deepEqual((await call(observer, "list_projects", {})).projects, [
    project,
  ]);
  const args = { project, task_id, idempotency_key: "pilot-once" };
  const denied = await observer.callTool({
    name: "submit_job",
    arguments: args,
  });
  assert.ok(denied.isError);
  assert.equal(JSON.parse(denied.content[0].text).error, "FORBIDDEN");
  const sender = await connect(url, "sender", submitter.token);
  const job = await call(sender, "submit_job", args);
  assert.equal(job.status, "queued");
  assert.equal((await call(sender, "submit_job", args)).job_id, job.job_id);
  await sender.close();
  clients.pop();
  const ref = { project, job_id: job.job_id };
  assert.equal((await call(observer, "get_job", ref)).status, "queued");

  await bridge.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [serverPath],
      stderr: "ignore",
      env: {
        HOME: process.env.HOME,
        PATH: process.env.PATH,
        AGENT_BRIDGE_AGENT: "codex",
      },
    }),
  );
  const binding = {
    cwd,
    branch,
    head: revision,
    engine,
    workspace: task.workspace,
    revision,
    prompt:
      "Lee únicamente AGENTS.md en este worktree sin modificar nada, usar la red ni llamar a otros agentes. Devuelve en una línea la ruta de referencias que no debe importarse y el número de pasos del antiguo workflow.",
  };
  const adapter = new AgentBridge({
    client: bridge,
    bindings: { [project]: { [task_id]: binding } },
  });
  worker = new Coordinator({
    dbPath,
    projects,
    adapter,
    verify: ({ result }) =>
      /migration\/reference/.test(result.answer) &&
      /\b18\b/.test(result.answer) &&
      git("rev-parse", "HEAD") === revision &&
      !git("status", "--porcelain"),
  });
  const stop = new AbortController();
  await work(worker, {
    signal: AbortSignal.any([stop.signal, AbortSignal.timeout(130000)]),
    onBatch: () => stop.abort(),
  });
  const final = await call(observer, "get_job", ref);
  const { events } = await call(observer, "get_job_evidence", ref);
  const { usage } = await call(observer, "get_usage", ref);
  console.log(
    JSON.stringify({
      engine,
      tools: tools.length,
      status: final.status,
      attempts: final.attempts,
      events: events.map((e) => e.event),
      usage,
    }),
  );
  assert.equal(final.status, "completed");
  assert.equal(final.attempts, 1);
  assert.equal(usage.length, 1);
  assert.deepEqual(
    events.map((e) => e.event),
    ["queued", "claimed", "running", "verified"],
  );
} finally {
  for (const c of clients.reverse()) await c.close().catch(() => {});
  await new Promise((resolve) => http.close(resolve));
  worker?.close();
  core.close();
  rmSync(dir, { recursive: true, force: true });
}
