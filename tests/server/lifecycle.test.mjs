// Adaptador MCP v2 de ciclo de vida: cliente MCP estándar → HTTP real → núcleo Lifecycle real
// (SQLite temporal). El sondeo de GitHub es un doble local: no hay red ni credenciales.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Coordinator } from "../../core/index.mjs";
import { Lifecycle } from "../../core/lifecycle.mjs";
import { validateConfig, ConfigError } from "../../server/config.mjs";
import { createAuthenticator, newToken } from "../../server/auth.mjs";
import { createHttpServer } from "../../server/http.mjs";

const task = { kind: "review", risk: "ordinary", revision: "r1", timeoutMs: 60000, retries: 0, paths: ["docs"], workspace: "w1", dependencies: [] };
const projects = { alpha: { approvers: ["test-approver"], windowMs: 60000, maxCalls: 10, maxPending: 10, tasks: { leer: task } } };
const LC = ["create_project", "register_project", "plan_project", "get_project_status"];
const repo = { owner: "example", name: "inventario" };
const plan = {
  scope: "Inventario",
  acceptance: ["Consultar existencias"],
  architecture: "React + API REST",
  tasks: [
    { task_id: "ui", deliverable: "Pantalla", depends_on: ["api"] },
    { task_id: "api", deliverable: "Contrato" },
  ],
  tests: ["Contrato de la API"],
};

async function setup(t, { probe = async () => "unconfirmed" } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "nac-lc-"));
  const planner = newToken();
  const configurer = newToken();
  const reader = newToken();
  const outsider = newToken();
  const config = validateConfig({
    schemaVersion: 1,
    dbPath: join(dir, "nac.db"),
    http: { port: 0, allowedHosts: ["placeholder"] },
    lifecycle: { owners: { inv: ["example"], ajeno: ["otra-org"] } },
    clients: [
      { id: "test-planner", human: false, auth: { type: "token", sha256: planner.sha256 }, grants: { inv: ["create_project", "register_project", "plan_project", "get_project_status"] } },
      { id: "test-configurer", human: false, auth: { type: "token", sha256: configurer.sha256 }, grants: { inv: ["plan_project", "configure_project", "get_project_status"] } },
      { id: "test-reader", human: false, auth: { type: "token", sha256: reader.sha256 }, grants: { inv: ["get_project_status"], alpha: ["list_projects"] } },
      { id: "test-outsider", human: false, auth: { type: "token", sha256: outsider.sha256 }, grants: { ajeno: LC } },
    ],
    projects,
  });
  const core = new Coordinator({ dbPath: config.dbPath, projects, adapter: { execute: async () => ({ status: "ok" }) }, verify: async () => true });
  const lifecycle = new Lifecycle({ dbPath: config.dbPath, owners: config.lifecycle.owners, probe });
  const events = [];
  const server = createHttpServer({ config, core, lifecycle, authenticate: createAuthenticator(config), log: (e) => events.push(e) });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  config.http.allowedHosts.splice(0, 1, `127.0.0.1:${port}`);
  const url = new URL(`http://127.0.0.1:${port}/mcp`);
  const clients = [];
  t.after(async () => {
    for (const c of clients) await c.close().catch(() => {});
    await new Promise((r) => server.close(r));
    core.close();
    lifecycle.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const connect = async (token) => {
    const c = new Client({ name: "nac-test", version: "1.0.0" });
    await c.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    clients.push(c);
    return c;
  };
  return { connect, tokens: { planner: planner.token, configurer: configurer.token, reader: reader.token, outsider: outsider.token }, events };
}
const call = async (c, name, args = {}) => {
  const r = await c.callTool({ name, arguments: args });
  return { error: !!r.isError, data: JSON.parse(r.content[0].text) };
};

test("el catálogo anuncia solo las herramientas de ciclo de vida concedidas", async (t) => {
  const { connect, tokens } = await setup(t);
  const names = async (tk) => (await (await connect(tk)).listTools()).tools.map((x) => x.name).sort();
  assert.deepEqual(await names(tokens.planner), [...LC].sort());
  assert.deepEqual(await names(tokens.reader), ["get_project_status", "list_projects"]);
  // configure_project no es una herramienta.
  assert.deepEqual(await names(tokens.configurer), ["get_project_status", "plan_project"]);
  const tools = (await (await connect(tokens.planner)).listTools()).tools;
  assert.equal(tools.find((x) => x.name === "get_project_status").annotations.readOnlyHint, true);
  assert.equal(tools.find((x) => x.name === "plan_project").annotations.readOnlyHint, false);
});

test("create_project: dry-run por defecto, reserva lógica con 404 y nunca crea el repositorio", async (t) => {
  const { connect, tokens } = await setup(t);
  const c = await connect(tokens.planner);
  const dry = await call(c, "create_project", { project: "inv", repository: repo, idempotency_key: "k0" });
  assert.deepEqual(dry, { error: false, data: { project: "inv", dry_run: true, remote: "unconfirmed", state: "dry_run", repository_created: false } });
  assert.deepEqual((await call(c, "get_project_status", { project: "inv" })).data, { error: "NOT_FOUND" });
  const real = await call(c, "create_project", { project: "inv", repository: repo, dry_run: false, idempotency_key: "k1" });
  assert.deepEqual(real.data, { project: "inv", dry_run: false, remote: "unconfirmed", state: "logical", repository_created: false });
  // Idempotencia: misma clave, mismo resultado; otra intención con la misma clave se rechaza.
  assert.deepEqual((await call(c, "create_project", { project: "inv", repository: repo, dry_run: false, idempotency_key: "k1" })).data, real.data);
  assert.deepEqual((await call(c, "create_project", { project: "inv", repository: repo, dry_run: false, region: "us-east-1", idempotency_key: "k1" })).data, { error: "IDEMPOTENCY_MISMATCH" });
  const st = (await call(c, "get_project_status", { project: "inv" })).data;
  assert.equal(st.state, "logical");
  assert.equal(st.plan_version, 0);
  assert.deepEqual(st.repository, repo);
  assert.deepEqual(st.environments, ["dev"]);
  assert.equal(st.execution_authorized, false);
  assert.deepEqual(st.profile, { stack: null, account_ref: null, region: null, budget_usd_micros: null, policy: "planning_only" });
});

test("register_project exige repositorio confirmado y rechaza propietarios no permitidos", async (t) => {
  const unconfirmed = await setup(t);
  const c = await unconfirmed.connect(unconfirmed.tokens.planner);
  assert.deepEqual((await call(c, "register_project", { project: "inv", repository: repo, idempotency_key: "r1" })).data, { error: "REPOSITORY_UNVERIFIED" });
  // El propietario sale de la configuración, no de la petición.
  assert.deepEqual(
    (await call(c, "create_project", { project: "inv", repository: { owner: "intruso", name: "x" }, idempotency_key: "r2" })).data,
    { error: "FORBIDDEN" },
  );
  const exists = await setup(t, { probe: async () => "exists" });
  const c2 = await exists.connect(exists.tokens.planner);
  const r = await call(c2, "register_project", { project: "inv", repository: repo, stack: ["react"], idempotency_key: "r3" });
  assert.equal(r.error, false);
  assert.equal(r.data.state, "registered");
  assert.equal(r.data.remote, "exists");
  assert.deepEqual((await call(c2, "create_project", { project: "inv", repository: repo, idempotency_key: "r4" })).data, { error: "CONFLICT" });
  const git = await setup(t, { probe: async () => { throw new Error("red"); } });
  const c3 = await git.connect(git.tokens.planner);
  assert.deepEqual((await call(c3, "create_project", { project: "inv", repository: repo, idempotency_key: "r5" })).data, { error: "GIT_UNAVAILABLE" });
});

test("plan_project: preguntas abiertas, versión optimista y perfil solo con configure_project", async (t) => {
  const { connect, tokens } = await setup(t);
  const c = await connect(tokens.planner);
  await call(c, "create_project", { project: "inv", repository: repo, dry_run: false, idempotency_key: "c" });
  const p1 = await call(c, "plan_project", { project: "inv", base_plan_version: null, plan, idempotency_key: "p1" });
  assert.equal(p1.error, false, JSON.stringify(p1.data));
  assert.equal(p1.data.plan_version, 1);
  assert.equal(p1.data.state, "needs_input");
  assert.equal(p1.data.execution_authorized, false);
  // Las preguntas que añade el núcleo (perfil y estimación sin datos) llegan al cliente.
  assert.ok(p1.data.questions.includes("Confirmar estimación de coste"));
  // Versión desactualizada.
  assert.deepEqual((await call(c, "plan_project", { project: "inv", base_plan_version: null, plan, idempotency_key: "p2" })).data, { error: "STALE_PLAN" });
  // Ciclo: lo rechaza el esquema del contrato antes del núcleo.
  const ciclo = { ...plan, tasks: [{ task_id: "a", deliverable: "A", depends_on: ["b"] }, { task_id: "b", deliverable: "B", depends_on: ["a"] }] };
  assert.equal((await c.callTool({ name: "plan_project", arguments: { project: "inv", base_plan_version: 1, plan: ciclo, idempotency_key: "p3" } })).isError, true);
  // Completar el perfil: el planificador sin configure_project no puede.
  const profile = { stack: ["react"], account_ref: "dev-cuenta", region: "us-east-1", budget_usd_micros: 5_000_000 };
  assert.deepEqual((await call(c, "plan_project", { project: "inv", base_plan_version: 1, plan, profile, idempotency_key: "p4" })).data, { error: "FORBIDDEN" });
  const cfg = await connect(tokens.configurer);
  const estimate = { min_usd_micros: 1_000_000, max_usd_micros: 2_000_000 };
  const p2 = await call(cfg, "plan_project", { project: "inv", base_plan_version: 1, plan: { ...plan, estimate }, profile, idempotency_key: "p5" });
  assert.equal(p2.error, false, JSON.stringify(p2.data));
  assert.equal(p2.data.state, "pending_review");
  assert.deepEqual(p2.data.questions, []);
  // Presupuesto: una estimación por encima del tope fijado se rechaza.
  const caro = { ...plan, estimate: { min_usd_micros: 1, max_usd_micros: 9_000_000 } };
  assert.deepEqual((await call(c, "plan_project", { project: "inv", base_plan_version: 2, plan: caro, idempotency_key: "p6" })).data, { error: "BUDGET_EXCEEDED" });
  const st = (await call(c, "get_project_status", { project: "inv", plan_version: 2 })).data;
  assert.equal(st.state, "pending_review");
  assert.equal(st.plan.plan_version, 2);
  assert.equal(st.plan.hash, p2.data.hash);
  assert.deepEqual(st.plan.tasks.map((x) => x.task_id), ["api", "ui"]);
  assert.equal(st.profile.region, "us-east-1");
});

test("aislamiento: proyecto ajeno, lector sin escritura y entrada no declarada", async (t) => {
  const { connect, tokens, events } = await setup(t);
  const planner = await connect(tokens.planner);
  await call(planner, "create_project", { project: "inv", repository: repo, dry_run: false, idempotency_key: "c" });
  const outsider = await connect(tokens.outsider);
  assert.deepEqual((await call(outsider, "get_project_status", { project: "inv" })).data, { error: "FORBIDDEN" });
  const reader = await connect(tokens.reader);
  assert.equal((await reader.callTool({ name: "create_project", arguments: { project: "inv", repository: repo, idempotency_key: "x" } })).isError, true);
  // Campos ajenos al contrato (p. ej. un indicador de configuración del cliente) se rechazan.
  const r = await planner.callTool({ name: "plan_project", arguments: { project: "inv", base_plan_version: null, plan, configures: true, idempotency_key: "z" } });
  assert.equal(r.isError, true);
  assert.ok(events.every((e) => !JSON.stringify(e).includes("inventario")), "el log no incluye datos de la petición");
});

test("la configuración valida el catálogo de cada operación", () => {
  const base = { schemaVersion: 1, dbPath: "/tmp/nac.db", http: { port: 8787, allowedHosts: ["127.0.0.1:8787"] }, projects };
  const client = (grants) => [{ id: "test-a", human: false, auth: { type: "token", sha256: "a".repeat(64) }, grants }];
  assert.ok(validateConfig({ ...base, lifecycle: { owners: { inv: ["Example"] } }, clients: client({ inv: ["plan_project", "configure_project"] }) }));
  const bad = [
    { ...base, clients: client({ inv: ["create_project"] }) },
    { ...base, lifecycle: { owners: { inv: ["example"] } }, clients: client({ alpha: ["create_project"] }) },
    { ...base, lifecycle: { owners: { inv: ["example"] } }, clients: client({ inv: ["submit_job"] }) },
    { ...base, lifecycle: { owners: { inv: ["example"] } }, clients: client({ inv: ["configure_project"] }) },
    { ...base, lifecycle: { owners: { inv: [] } }, clients: client({ alpha: ["list_jobs"] }) },
    { ...base, lifecycle: { owners: { inv: ["no valido!"] } }, clients: client({ alpha: ["list_jobs"] }) },
    { ...base, lifecycle: { owners: {}, extra: 1 }, clients: client({ alpha: ["list_jobs"] }) },
  ];
  for (const cfg of bad) assert.throws(() => validateConfig(cfg), ConfigError, JSON.stringify(cfg.clients[0].grants));
});
