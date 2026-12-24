// create_task y estimate_cost por MCP: cliente del SDK → HTTP real → núcleo Lifecycle real
// (SQLite temporal). El sondeo de GitHub es un doble local; identidades y valores ficticios.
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

const leer = { kind: "review", risk: "ordinary", revision: "r1", timeoutMs: 60000, retries: 0, paths: ["docs"], workspace: "w1", dependencies: [] };
const projects = { alpha: { approvers: ["test-approver"], windowMs: 60000, maxCalls: 10, maxPending: 10, tasks: { leer } } };
const profile = { stack: ["react"], account_ref: "dev-ficticia", region: "us-east-1", budget_usd_micros: 5_000_000 };
const plan = {
  scope: "Inventario",
  acceptance: ["Consultar existencias"],
  architecture: "React + API REST",
  tasks: [
    { task_id: "ui", deliverable: "Pantalla", depends_on: ["api"] },
    { task_id: "api", deliverable: "Contrato" },
  ],
  tests: ["Contrato de la API"],
  estimate: { min_usd_micros: 1_000_000, max_usd_micros: 2_000_000 },
};
const uiTask = { task_id: "ui", title: "Pantalla de existencias", kind: "change", risk: "ordinary", depends_on: ["api"] };

async function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "nac-ct-"));
  const tk = Object.fromEntries(["planner", "writer", "reader", "outsider", "scoped"].map((n) => [n, newToken()]));
  const config = validateConfig({
    schemaVersion: 1,
    dbPath: join(dir, "nac.db"),
    http: { port: 0, allowedHosts: ["placeholder"] },
    lifecycle: { owners: { inv: ["example"], ajeno: ["otra-org"], alpha: ["example"] } },
    clients: [
      { id: "test-planner", human: false, auth: { type: "token", sha256: tk.planner.sha256 }, grants: { inv: ["create_project", "plan_project", "get_project_status"], alpha: ["create_project", "plan_project"] } },
      { id: "test-writer", human: false, auth: { type: "token", sha256: tk.writer.sha256 }, grants: { inv: ["create_task", "estimate_cost", "get_project_status"] } },
      { id: "test-reader", human: false, auth: { type: "token", sha256: tk.reader.sha256 }, grants: { inv: ["get_project_status", "estimate_cost"] } },
      { id: "test-outsider", human: false, auth: { type: "token", sha256: tk.outsider.sha256 }, grants: { ajeno: ["create_task", "estimate_cost"] } },
      { id: "test-scoped", human: false, auth: { type: "token", sha256: tk.scoped.sha256 }, grants: { alpha: ["create_task", "list_tasks"] }, tasks: { alpha: ["leer"] } },
    ],
    projects,
  });
  const core = new Coordinator({ dbPath: config.dbPath, projects, adapter: { execute: async () => ({ status: "ok" }) }, verify: async () => true });
  const lifecycle = new Lifecycle({ dbPath: config.dbPath, owners: config.lifecycle.owners, probe: async () => "unconfirmed" });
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
  const tokens = Object.fromEntries(Object.entries(tk).map(([k, v]) => [k, v.token]));
  return { connect, tokens, events, core };
}
const call = async (c, name, args = {}) => {
  const r = await c.callTool({ name, arguments: args });
  return { error: !!r.isError, data: r.isError && !r.content[0].text.startsWith("{") ? r.content[0].text : JSON.parse(r.content[0].text) };
};
// Proyecto inv con perfil completo y plan v1 sin preguntas (pending_review).
async function ready(connect, tokens, { estimate = plan.estimate, budget = profile.budget_usd_micros } = {}) {
  const p = await connect(tokens.planner);
  const meta = { ...profile, ...(budget === null ? { budget_usd_micros: undefined } : { budget_usd_micros: budget }) };
  assert.equal((await call(p, "create_project", { project: "inv", repository: { owner: "example", name: "inventario" }, ...meta, dry_run: false, idempotency_key: "c" })).error, false);
  const r = await call(p, "plan_project", { project: "inv", base_plan_version: null, plan: { ...plan, estimate }, idempotency_key: "p1" });
  assert.equal(r.error, false, JSON.stringify(r.data));
  return r.data;
}

test("descubrimiento: create_task solo para perfiles con el permiso; estimate_cost es de lectura", async (t) => {
  const { connect, tokens } = await setup(t);
  const names = async (tk) => (await (await connect(tk)).listTools()).tools.map((x) => x.name).sort();
  assert.deepEqual(await names(tokens.reader), ["estimate_cost", "get_project_status"]);
  assert.deepEqual(await names(tokens.writer), ["create_task", "estimate_cost", "get_project_status"]);
  assert.ok(!(await names(tokens.planner)).includes("create_task"));
  const tools = (await (await connect(tokens.writer)).listTools()).tools;
  const ann = Object.fromEntries(tools.map((x) => [x.name, x.annotations]));
  assert.equal(ann.create_task.readOnlyHint, false);
  assert.equal(ann.create_task.destructiveHint, false);
  assert.equal(ann.create_task.openWorldHint, false);
  assert.equal(ann.estimate_cost.readOnlyHint, true);
  assert.equal(ann.estimate_cost.openWorldHint, false);
});

test("create_task: caso válido, idempotencia y nunca encola trabajos", async (t) => {
  const { connect, tokens, core, events } = await setup(t);
  assert.equal((await ready(connect, tokens)).state, "pending_review");
  const w = await connect(tokens.writer);
  const args = { project: "inv", plan_version: 1, task: uiTask, idempotency_key: "t1" };
  const ok = await call(w, "create_task", args);
  assert.deepEqual(ok, { error: false, data: { project: "inv", task_id: "ui", plan_version: 1, execution_authorized: false } });
  assert.deepEqual(await call(w, "create_task", args), ok);
  assert.deepEqual((await call(w, "create_task", { ...args, task: { ...uiTask, risk: "high" } })).data, { error: "IDEMPOTENCY_MISMATCH" });
  assert.deepEqual((await call(w, "create_task", { ...args, idempotency_key: "t2" })).data, { error: "CONFLICT" });
  // depends_on se completa por defecto ([]), y debe coincidir con el DAG del plan.
  assert.equal((await call(w, "create_task", { project: "inv", plan_version: 1, task: { task_id: "api", title: "Contrato", kind: "review", risk: "low" }, idempotency_key: "t3" })).error, false);
  assert.deepEqual((await call(w, "create_task", { ...args, task: { ...uiTask, depends_on: [] }, idempotency_key: "t4" })).data, { error: "INVALID_INPUT" });
  // Ninguna cola de trabajos se toca.
  const admin = { id: "test-admin", grants: { alpha: ["list_jobs"] } };
  assert.deepEqual(core.request(admin, "list_jobs", { project: "alpha" }).jobs, []);
  // Auditoría del servidor: actor, herramienta y resultado, sin datos de la petición.
  const logged = events.filter((e) => e.tool === "create_task");
  assert.ok(logged.some((e) => e.ok === true && e.actor === "test-writer"));
  assert.ok(logged.some((e) => e.ok === false && e.code === "IDEMPOTENCY_MISMATCH"));
  assert.ok(events.every((e) => !JSON.stringify(e).includes("Pantalla de existencias")));
});

test("create_task: estados del plan y recursos inexistentes", async (t) => {
  const { connect, tokens } = await setup(t);
  const w = await connect(tokens.writer);
  const args = { project: "inv", plan_version: 1, task: uiTask, idempotency_key: "t1" };
  // Proyecto concedido pero aún no creado.
  assert.deepEqual((await call(w, "create_task", args)).data, { error: "NOT_FOUND" });
  // Proyecto inexistente en la configuración: indistinguible de uno ajeno.
  assert.deepEqual((await call(w, "create_task", { ...args, project: "fantasma" })).data, { error: "FORBIDDEN" });
  await ready(connect, tokens, { estimate: null });
  // Sin estimación el plan queda en needs_input: no admite tareas.
  assert.deepEqual((await call(w, "create_task", args)).data, { error: "INVALID_STATE" });
  assert.deepEqual((await call(w, "create_task", { ...args, plan_version: 9, idempotency_key: "t2" })).data, { error: "NOT_FOUND" });
});

test("create_task: rechazos de identidad, proyecto, alcance y esquema", async (t) => {
  const { connect, tokens } = await setup(t);
  await ready(connect, tokens);
  const args = { project: "inv", plan_version: 1, task: uiTask, idempotency_key: "t1" };
  // Identidad no autenticada: el transporte se rechaza antes de MCP.
  await assert.rejects(connect("token-no-valido"));
  // Lector: la herramienta no está registrada para él.
  const reader = await connect(tokens.reader);
  assert.equal((await reader.callTool({ name: "create_task", arguments: args })).isError, true);
  // Token de otro proyecto.
  const outsider = await connect(tokens.outsider);
  assert.deepEqual((await call(outsider, "create_task", args)).data, { error: "FORBIDDEN" });
  assert.deepEqual((await call(outsider, "estimate_cost", { project: "inv", environment: "dev", plan_version: 1 })).data, { error: "FORBIDDEN" });
  // Perfil acotado a tareas: solo puede crear las de su alcance.
  const planner = await connect(tokens.planner);
  await call(planner, "create_project", { project: "alpha", repository: { owner: "example", name: "alpha" }, ...profile, dry_run: false, idempotency_key: "ca" });
  const alphaPlan = { ...plan, tasks: [{ task_id: "leer", deliverable: "Revisión" }, { task_id: "otra", deliverable: "Otra" }] };
  assert.equal((await call(planner, "plan_project", { project: "alpha", base_plan_version: null, plan: alphaPlan, idempotency_key: "pa" })).error, false);
  const scoped = await connect(tokens.scoped);
  const base = { project: "alpha", plan_version: 1, idempotency_key: "s1" };
  assert.deepEqual((await call(scoped, "create_task", { ...base, task: { task_id: "otra", title: "Otra", kind: "review", risk: "low" } })).data, { error: "FORBIDDEN" });
  assert.equal((await call(scoped, "create_task", { ...base, idempotency_key: "s2", task: { task_id: "leer", title: "Revisión", kind: "review", risk: "low" } })).error, false);
  // Esquema: campos no declarados, valores fuera del contrato y entornos no admitidos.
  const w = await connect(tokens.writer);
  for (const bad of [
    { ...args, command: "rm -rf" },
    { ...args, task: { ...uiTask, prompt: "x" } },
    { ...args, task: { ...uiTask, kind: "deploy" } },
    { ...args, plan_version: 0 },
    { ...args, idempotency_key: undefined },
    { ...args, environment: "dev" },
  ])
    assert.equal((await w.callTool({ name: "create_task", arguments: bad })).isError, true, JSON.stringify(bad));
  assert.equal((await w.callTool({ name: "estimate_cost", arguments: { project: "inv", environment: "prod", plan_version: 1 } })).isError, true);
});

test("estimate_cost con datos: fuente estimate, rango exacto y presupuesto", async (t) => {
  const { connect, tokens } = await setup(t);
  await ready(connect, tokens);
  const r = await call(await connect(tokens.reader), "estimate_cost", { project: "inv", environment: "dev", plan_version: 1 });
  assert.equal(r.error, false, JSON.stringify(r.data));
  const { assumptions, ...rest } = r.data;
  assert.deepEqual(rest, {
    project: "inv",
    environment: "dev",
    plan_version: 1,
    estimate: { amount: 2, currency: "USD", basis: "estimate" },
    range: { min_usd_micros: 1_000_000, max_usd_micros: 2_000_000 },
    budget_usd_micros: 5_000_000,
    within_budget: true,
    measured: { amount: null, currency: "USD", basis: "unknown" },
  });
  assert.ok(assumptions.some((a) => a.startsWith("measured:")));
});

test("estimate_cost sin datos: unknown y null, nunca cifras inventadas", async (t) => {
  const { connect, tokens } = await setup(t);
  await ready(connect, tokens, { estimate: null, budget: null });
  const r = await call(await connect(tokens.reader), "estimate_cost", { project: "inv", environment: "dev", plan_version: 1 });
  assert.equal(r.error, false, JSON.stringify(r.data));
  assert.deepEqual(r.data.estimate, { amount: null, currency: "USD", basis: "unknown" });
  assert.equal(r.data.range, null);
  assert.equal(r.data.budget_usd_micros, null);
  assert.equal(r.data.within_budget, null);
  assert.deepEqual(r.data.measured, { amount: null, currency: "USD", basis: "unknown" });
  const reader = await connect(tokens.reader);
  assert.deepEqual((await call(reader, "estimate_cost", { project: "inv", environment: "dev", plan_version: 2 })).data, { error: "NOT_FOUND" });
});

test("configuración: create_task es escritura de ciclo de vida y estimate_cost lectura", () => {
  const base = { schemaVersion: 1, dbPath: "/tmp/nac.db", http: { port: 8787, allowedHosts: ["127.0.0.1:8787"] }, projects };
  const oauth = { issuer: "https://auth.test/", audience: "https://nac.test/mcp", jwksUrl: "https://auth.test/jwks" };
  const cfg = (auth, grants) => ({
    ...base,
    oauth,
    http: { ...base.http, publicUrl: "https://nac.test" },
    lifecycle: { owners: { inv: ["example"] } },
    clients: [{ id: "test-o", human: false, auth: { type: "oauth", subject: "sujeto-ficticio", ...auth }, grants }],
  });
  // Un lector OAuth genérico (sin clientId) puede estimar, pero no crear tareas.
  assert.ok(validateConfig(cfg({}, { inv: ["estimate_cost", "get_project_status"] })));
  assert.throws(() => validateConfig(cfg({}, { inv: ["create_task"] })), ConfigError);
  assert.ok(validateConfig(cfg({ clientId: "conector-ficticio" }, { inv: ["create_task"] })));
  // Las operaciones de ciclo de vida no se conceden sobre proyectos del coordinador.
  assert.throws(() => validateConfig({ ...cfg({ clientId: "c" }, { alpha: ["create_task"] }) }), ConfigError);
});
