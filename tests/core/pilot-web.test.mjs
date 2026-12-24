import { test } from "node:test";
import assert from "node:assert/strict";
import { buildWorkers } from "../../core/workers.mjs";
import { digest } from "../../core/policy.mjs";
import {
  proposal,
  validatePilot,
  inspectPilotPR,
  draft,
} from "../../core/pilot-pr.mjs";
import { AgentBridge } from "../../core/bridge.mjs";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
const revision = "a".repeat(40),
  head = "b".repeat(40),
  repository = "example/site",
  branch = "codex/5-pilot",
  pr = "https://github.com/" + repository + "/pull/8";
const task = {
  kind: "change",
  engine: "codex",
  risk: "elevated",
  retries: 0,
  base: "main",
  author: "example",
  revision,
  branch,
  repository,
  paths: [
    "src/demos/D01/index.tsx",
    "src/content/example.ts",
    "tests/demo.test.mjs",
  ],
  timeoutMs: 600000,
  workspace: "demo",
  dependencies: [],
};
const files = Object.fromEntries(
  task.paths.map((path) => [path, "contenido de prueba"]),
);
const policy = {
  tasks: { pilot: task },
  windowMs: 3600000,
  approvers: ["human"],
  maxCalls: 1,
  maxPending: 1,
};
const cfg = {
  dbPath: ":memory:",
  clients: [],
  projects: { primary: { ...policy, tasks: {} }, web: policy },
};
const env = { NAC_PROJECT: "primary", NAC_WORKER_HASH: "a".repeat(64) };
const profile = {
  actorId: "human",
  hash: "b".repeat(64),
  bindings: { pilot: "c".repeat(64) },
  pin: "test-only",
  allowChanges: true,
};
const options = {
  ...env,
  NAC_CONTROL_ENABLED: "1",
  NAC_EXTRA_WORKERS: JSON.stringify({ web: profile }),
};
test("registrar el catálogo no concede ejecución y se rechazan hashes compartidos y control apagado", () => {
  for (const grants of [
    { web: ["list_jobs", "submit_job"] },
    { web: ["submit_job"], primary: ["list_projects"] },
  ]) {
    assert.throws(
      () =>
        buildWorkers(
          {
            ...cfg,
            clients: [{ human: false, auth: { type: "oauth" }, grants }],
          },
          options,
        ),
      { code: "FORBIDDEN" },
    );
  }
  const w = buildWorkers(cfg, env);
  assert.equal(w.has("web"), false);
  w.get("primary").core.close();
  assert.throws(() =>
    buildWorkers(cfg, { ...options, NAC_CONTROL_ENABLED: "0" }),
  );
  assert.throws(() =>
    buildWorkers(cfg, { ...options, NAC_WORKER_HASH: profile.hash }),
  );
});
test("un worker no toma el trabajo de otro ni acepta sus evidencias", async (t) => {
  const w = buildWorkers(cfg, options);
  const { core, relay } = w.get("primary");
  t.after(() => core.close());
  const sender = { id: "sender", grants: { web: ["submit_job", "get_job"] } };
  const { job_id } = core.request(sender, "submit_job", {
    project: "web",
    task_id: "pilot",
    idempotency_key: "one",
  });
  const remote = w.get("web").relay;
  assert.equal(remote.poll(core), null);
  await new Promise((resolve) => setImmediate(resolve));
  core.request(
    { id: "human", human: true, grants: { web: ["approve_job"] } },
    "approve_job",
    { project: "web", job_id, idempotency_key: "two" },
  );
  assert.equal(relay.poll(core), null);
  const offer = remote.poll(core);
  assert.equal(offer.project, "web");
  const data = {
    ticket: offer.ticket,
    status: "ok",
    pr,
    head,
    evidence: digest([job_id, revision, JSON.stringify({ pr, head })]),
  };
  assert.throws(() => relay.finish(data));
  assert.throws(() => remote.finish({ ...data, head: revision }));
  remote.finish({ ticket: offer.ticket, status: "blocked" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(
    core.request(sender, "get_job", { project: "web", job_id }).status,
    "blocked",
  );
});
test("los archivos fuera del alcance, las ramas compartidas y los reintentos están prohibidos", () => {
  for (const delta of [
    { branch: "main" },
    { engine: "claude" },
    { retries: 1 },
    { paths: [".github/workflows/test.yml", ...task.paths.slice(1)] },
    { repository: "../site" },
  ])
    assert.throws(() => validatePilot({ ...task, ...delta }));
  for (const value of [
    { ...files, other: "mal" },
    { ...files, [task.paths[0]]: "" },
    [],
  ])
    assert.throws(() => proposal(task, JSON.stringify(value)));
  assert.equal(proposal(task, JSON.stringify(files)).length, 3);
});
test("doble de GitHub, solo crea rama nueva y borrador tras confirmar la base", async () => {
  const ops = [];
  const api = async (path, body) => {
    ops.push([path, body]);
    if (path === "git/ref/heads/main") return { object: { sha: revision } };
    if (path.startsWith("git/commits/")) return { tree: { sha: revision } };
    if (path === "pulls")
      return { head: { sha: head }, base: { sha: revision }, html_url: pr };
    return { sha: head };
  };
  const signal = new AbortController().signal;
  const tree = proposal(task, JSON.stringify(files));
  assert.deepEqual(await draft(task, tree, api, signal), { pr, head });
  assert.equal(ops.at(-1)[1].draft, true);
  assert.equal(ops.at(-2)[1].ref, "refs/heads/" + branch);
  await assert.rejects(
    draft(task, tree, async () => ({ object: { sha: head } }), signal),
    { code: "STALE_BASE" },
  );
});
test("el servidor exige evidencia de GitHub independiente vinculada a archivos, PR y CI", async () => {
  const proof = {
    html_url: pr,
    state: "open",
    user: { login: task.author },
    base: { sha: revision, ref: "main", repo: { full_name: repository } },
    head: { sha: head, ref: branch, repo: { full_name: repository } },
    commits: 1,
    changed_files: 3,
  };
  const get =
    (bad = {}) =>
    async (url) => ({
      ok: true,
      json: async () =>
        url.endsWith("files")
          ? task.paths.map((filename) => ({
              filename,
              status: bad.file ?? "added",
            }))
          : url.endsWith("/jobs")
            ? {
                total_count: 3,
                jobs: ["verify", "deploy", "deploy-prod"].map((name) => ({
                  name,
                  head_sha: head,
                  conclusion:
                    name === "verify" ? "success" : (bad.deploy ?? "skipped"),
                })),
              }
            : url.includes("/actions/")
              ? {
                  workflow_runs: [
                    {
                      event: "pull_request",
                      id: 12,
                      status: "completed",
                      head_branch: branch,
                      head_repository: { full_name: repository },
                      conclusion: bad.ci ?? "success",
                      head_sha: head,
                      pull_requests: bad.links ?? [],
                    },
                  ],
                }
              : { ...proof, ...bad },
    });
  for (const bad of [
    { ci: "failure" },
    { links: [{ number: 42 }] },
    { deploy: "success" },
    { file: "modified" },
    { commits: 2 },
    { state: "closed" },
  ])
    await assert.rejects(inspectPilotPR(pr, undefined, { task }, get(bad)));
  assert.equal(
    (await inspectPilotPR(pr, undefined, { task }, get())).headRefOid,
    head,
  );
  let polls = 0;
  const pending = async (url) =>
    url.includes("/runs?") && polls++ === 0
      ? { ok: true, json: async () => ({ workflow_runs: [] }) }
      : get()(url);
  assert.equal(
    (await inspectPilotPR(pr, undefined, { task }, pending, async () => {}))
      .headRefOid,
    head,
  );
  assert.equal(polls, 2);
});
test("doble de Agent Bridge, la propuesta de cambio se genera en lectura", async (t) => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "nac-fixture-")));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) =>
    execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  git("init", "-q", "-b", branch);
  git("remote", "add", "origin", "https://github.com/" + repository);
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "-c",
    "commit.gpgSign=false",
    "commit",
    "--allow-empty",
    "-qm",
    "base",
  );
  const binding = {
    ...task,
    head: git("rev-parse", "HEAD"),
    cwd,
    allowWrite: true,
    prompt: "Prueba aislada",
  };
  let sandbox;
  const client = {
    callTool: async ({ name, arguments: args }) => {
      if (name === "ask_codex") sandbox = args.sandbox;
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({ agent: "codex", answer: "{}", errors: [] }),
          },
        ],
      };
    },
  };
  const bridge = new AgentBridge({
    client,
    bindings: { web: { pilot: binding } },
  });
  const result = await bridge.execute({
    task,
    task_id: "pilot",
    project: "web",
    engine: "codex",
    signal: new AbortController().signal,
    proposalOnly: true,
  });
  assert.equal(result.status, "ok");
  assert.equal(sandbox, "read-only");
  assert.equal(result.pr, undefined);
});

import { buildProbes, probeReply, probeRequest } from "../../core/probe.mjs";
import { createHash, randomBytes } from "node:crypto";
test("la sonda valida ambas huellas sin admitir sondeos, resultados ni permisos", () => {
  const token = randomBytes(32).toString("base64url");
  const header = "Bearer " + token;
  const hash = createHash("sha256").update(token).digest("hex");
  const local = { repo: repository, allowChanges: false, bindings: {
    pilot: { task, repository, branch, head: revision, revision, engine: "codex" },
  }};
  const data = probeRequest(local);
  const config = { ...cfg, projects: {web: {...policy, approvers: []}} };
  const make = (c = config, w = new Map()) => buildProbes(c, w, {
    NAC_PROBES: JSON.stringify({web: {hash, binding: digest(local.bindings.pilot)}}),
  });
  const probe = make().get("web");
  assert.deepEqual(probeReply(probe, header, data), {mode: "probe", execution: false});
  assert.throws(() => probeReply(probe, "", data));
  for (const patch of [{op:"poll"}, {op:"finish"}, {task_id:"x"}, {binding:"x"}, {policy:"x"}, {offer:true}])
    assert.throws(() => probeReply(probe, header, {...data, ...patch}));
  assert.throws(() => make(cfg));
  assert.throws(() => make(config, new Map([["web", {hash: env.NAC_WORKER_HASH}]])));
  assert.throws(() => make(config, new Map([["primary", {hash}]])));
  assert.throws(() => make({...config, clients:[{auth:{type:"oauth"}, grants:{web:["submit_job"]}}]}));
  assert.throws(() => probeRequest({...local, allowChanges:true}));
});

test("una credencial de cancelación también bloquea el diagnóstico", () => {
  const config = {
    ...cfg,
    projects: {web: {...policy, approvers: []}},
    clients: [{auth: {type:"oauth"}, grants: {web:["cancel_job"]}}],
  };
  assert.throws(() => buildProbes(config, new Map(), {
    NAC_PROBES: JSON.stringify({web: {hash: profile.hash, binding: profile.bindings.pilot}}),
  }));
});

test("aprobaciones resueltas por el servidor: solo-WebAuthn habilita change y se validan", () => {
  const { pin, actorId, ...bare } = profile;
  const env2 = { ...options, NAC_EXTRA_WORKERS: JSON.stringify({ web: bare }) };
  const wa = (approver) => new Map([["web", { credentials: new Map([["id", { approver }]]) }]]);
  // Sin resolvedor (deny-by-default) el change no arranca sin Touch ID.
  assert.throws(() => buildWorkers(cfg, env2));
  assert.throws(() => buildWorkers(cfg, env2, () => new Map()));
  // Credencial de quien no es aprobador, perfil sin credenciales o resultado inválido.
  assert.throws(() => buildWorkers(cfg, env2, () => wa("other")));
  assert.throws(() => buildWorkers(cfg, env2, () => new Map([["web", { credentials: new Map() }]])));
  assert.throws(() => buildWorkers(cfg, env2, () => ({})));
  const w = buildWorkers(cfg, env2, (projects) => {
    assert.deepEqual(projects, ["primary", "web"]);
    return wa("human");
  });
  const web = w.get("web");
  assert.deepEqual([web.enabled, web.touch], [true, false]);
  assert.equal(web.webauthn.credentials.get("id").approver, "human");
  w.get("primary").core.close();
});
