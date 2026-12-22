// Piloto real, solo por invocación explícita desde un worktree limpio de NAC.
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { realpathSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, isAbsolute } from "node:path";
import { Coordinator } from "./index.mjs";
import { AgentBridge } from "./bridge.mjs";
import { check } from "./policy.mjs";

const engine = process.argv[2];
const server = process.env.NAC_BRIDGE_SERVER;
check(["codex", "claude"].includes(engine) && server && isAbsolute(server));
const require = createRequire(server);
const sdk = async (module) =>
  import(
    pathToFileURL(
      require.resolve("@modelcontextprotocol/sdk/client/" + module + ".js"),
    )
  );
const { Client } = await sdk("index");
const { StdioClientTransport } = await sdk("stdio");
const client = new Client({ name: "nac-readonly-pilot", version: "1.0.0" });
const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
const cwd = realpathSync(process.cwd());
const branch = git("branch", "--show-current");
const head = git("rev-parse", "HEAD");
check(
  branch === "codex/131-coordinator-core" &&
    git("status", "--porcelain") === "",
);
const env = {
  HOME: process.env.HOME,
  PATH: process.env.PATH,
  AGENT_BRIDGE_AGENT: "codex",
};
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [server],
  env,
  stderr: "ignore",
});
const project = "Novus-AI-Coordinator";
const task_id = "policy-check";
const workspace = "pilot";
const revision = head;
const prompt =
  "Revisión de solo lectura de AGENTS.md en este worktree. Sin escribir, ejecutar comandos externos, activar otros agentes ni acceder a red. Indica en una línea el nombre de la carpeta de referencias que no debe importarse en runtime y el número de pasos del antiguo workflow. Nada más.";
const binding = { engine, workspace, revision, prompt, head, branch, cwd };
const adapter = new AgentBridge({
  client,
  bindings: { [project]: { [task_id]: binding } },
});
const task = {
  workspace,
  revision,
  engine,
  kind: "review",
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
const actor = {
  id: "local-pilot",
  human: false,
  grants: { [project]: ["submit_job", "get_usage"] },
};
const dbPath = join(mkdtempSync(join(tmpdir(), "nac-pilot-")), "state.db");
const q = new Coordinator({
  dbPath,
  projects,
  adapter,
  verify: ({ result }) =>
    /migration\/reference/.test(result.answer) &&
    /\b18\b/.test(result.answer) &&
    git("rev-parse", "HEAD") === head &&
    git("status", "--porcelain") === "",
});
try {
  await client.connect(transport);
  await adapter.whoami();
  await adapter.listTasks(project);
  const { job_id } = q.request(actor, "submit_job", {
    project,
    task_id,
    idempotency_key: "pilot",
  });
  const [job] = await q.tick();
  const { usage } = q.request(actor, "get_usage", { project, job_id });
  console.log(
    JSON.stringify({ engine, status: job.status, reason: job.reason, usage }),
  );
  if (job.status !== "completed") process.exitCode = 1;
} finally {
  q.close();
  await client.close();
}
