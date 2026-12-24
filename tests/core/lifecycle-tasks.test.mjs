// Núcleo de ciclo de vida: create_task y estimate_cost (#142, tarea 37).
// SQLite en memoria y sondeo Git simulado: no hay red, repositorios ni trabajos.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Lifecycle, lifecycleOperations, lifecycleReads, inTaskScope } from "../../core/lifecycle.mjs";

const actor = { id: "planner", grants: { alpha: lifecycleOperations, beta: lifecycleOperations } };
const base = { version: 1, project: "alpha", environment: "DEV" };
const profile = { stack: ["node"], account_ref: "dev-ficticia", region: "local", budget_usd_micros: 1_000 };
const create = { ...base, idempotency_key: "c", repository: "example/site", dry_run: false, ...profile };
const plan = {
  ...base,
  idempotency_key: "p1",
  expected_version: 0,
  scope: "Inventario",
  architecture: "API REST",
  acceptance: ["Consultar existencias"],
  tests: ["Contrato"],
  api: [],
  data: [],
  questions: [],
  decisions: [],
  estimate: { min_usd_micros: 200, max_usd_micros: 800 },
  tasks: [
    { id: "ui", deliverable: "Pantalla", dependencies: ["api"] },
    { id: "api", deliverable: "Contrato", dependencies: [] },
  ],
};
const task = (over = {}) => ({ id: "ui", title: "Pantalla de existencias", kind: "change", risk: "ordinary", dependencies: ["api"], ...over });
const ct = (over = {}) => ({ ...base, idempotency_key: "t1", plan_version: 1, task: task(), ...over });

function setup(t) {
  const app = new Lifecycle({ dbPath: ":memory:", owners: { alpha: ["example"], beta: ["example"] }, probe: async () => "absent" });
  t.after(() => app.close());
  return (op, data, a = actor) => app.request(a, op, data);
}

test("create_task y estimate_cost son operaciones del núcleo; estimate_cost es de solo lectura", () => {
  assert.ok(lifecycleOperations.includes("create_task"));
  assert.ok(lifecycleOperations.includes("estimate_cost"));
  assert.deepEqual([...lifecycleReads], ["get_project_status", "estimate_cost"]);
});

test("create_task materializa una tarea del plan vigente, con idempotencia y sin ejecutar", async (t) => {
  const call = setup(t);
  await call("create_project", create);
  assert.equal((await call("plan_project", plan)).state, "pending_review");
  const out = await call("create_task", ct());
  assert.deepEqual(out, { version: 1, environment: "DEV", project: "alpha", task_id: "ui", plan_version: 1, execution_authorized: false });
  // Misma clave y misma entrada: mismo resultado.
  assert.deepEqual(await call("create_task", ct()), out);
  // Misma clave, otra intención.
  await assert.rejects(call("create_task", ct({ task: task({ title: "Otro título" }) })), { code: "IDEMPOTENCY_MISMATCH" });
  // Otra clave sobre la misma tarea y versión.
  await assert.rejects(call("create_task", ct({ idempotency_key: "t2" })), { code: "CONFLICT" });
  // La dependencia puede crearse después: el orden de alta no ejecuta nada.
  const api = await call("create_task", ct({ idempotency_key: "t3", task: task({ id: "api", kind: "review", dependencies: [] }) }));
  assert.equal(api.task_id, "api");
});

test("create_task exige plan existente, vigente, completo y coherente con el DAG", async (t) => {
  const call = setup(t);
  await assert.rejects(call("create_task", ct()), { code: "NOT_FOUND" });
  await call("create_project", { ...create, budget_usd_micros: undefined });
  await assert.rejects(call("create_task", ct()), { code: "NOT_FOUND" });
  // Sin presupuesto el núcleo añade una pregunta: needs_input no admite tareas.
  assert.equal((await call("plan_project", plan)).state, "needs_input");
  await assert.rejects(call("create_task", ct()), { code: "INVALID_STATE" });
  await call(
    "plan_project",
    { ...plan, idempotency_key: "p2", expected_version: 1, profile: { budget_usd_micros: 1_000 } },
    { id: "planner", grants: { alpha: [...lifecycleOperations, "configure_project"] } },
  );
  // La versión 1 quedó superada por la 2.
  await assert.rejects(call("create_task", ct()), { code: "STALE_PLAN" });
  await assert.rejects(call("create_task", ct({ plan_version: 3 })), { code: "NOT_FOUND" });
  await assert.rejects(call("create_task", ct({ plan_version: 2, task: task({ id: "nueva" }) })), { code: "NOT_FOUND" });
  for (const deps of [[], ["api", "ui"], ["otra"]])
    await assert.rejects(call("create_task", ct({ plan_version: 2, task: task({ dependencies: deps }) })), { code: "INVALID_INPUT" });
  assert.equal((await call("create_task", ct({ plan_version: 2 }))).plan_version, 2);
});

test("create_task: esquema estricto y autorización por proyecto, operación y propietario", async (t) => {
  const call = setup(t);
  await call("create_project", create);
  await call("plan_project", plan);
  for (const bad of [
    ct({ extra: 1 }),
    ct({ plan_version: 0 }),
    ct({ idempotency_key: "-x" }),
    ct({ task: { ...task(), command: "rm" } }),
    ct({ task: task({ kind: "deploy" }) }),
    ct({ task: task({ risk: "bajo" }) }),
    ct({ task: task({ title: " " }) }),
    ct({ task: task({ dependencies: ["api", "api"] }) }),
  ])
    await assert.rejects(call("create_task", bad), { code: "INVALID_INPUT" }, JSON.stringify(bad));
  const reader = { id: "reader", grants: { alpha: ["get_project_status", "estimate_cost"] } };
  await assert.rejects(call("create_task", ct(), reader), { code: "FORBIDDEN" });
  await assert.rejects(call("create_task", ct({ project: "beta" }), { id: "x", grants: { alpha: lifecycleOperations } }), { code: "FORBIDDEN" });
  await assert.rejects(call("create_task", ct({ environment: "PROD" })), { code: "FORBIDDEN" });
});

test("create_task deja evento de auditoría y fila de tarea en la misma transacción", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "nac-lct-"));
  const dbPath = join(dir, "nac.db");
  const app = new Lifecycle({ dbPath, owners: { alpha: ["example"] }, probe: async () => "absent" });
  t.after(() => {
    app.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await app.request(actor, "create_project", create);
  await app.request(actor, "plan_project", plan);
  await app.request(actor, "create_task", ct());
  await app.request(actor, "create_task", ct());
  await app.request(actor, "estimate_cost", { ...base, plan_version: 1 });
  // La clave es por actor: otro actor con la misma clave no hereda el resultado.
  await assert.rejects(app.request({ id: "planner-2", grants: { alpha: lifecycleOperations } }, "create_task", ct()), { code: "CONFLICT" });
  const db = new DatabaseSync(dbPath);
  const events = db.prepare("SELECT actor,project,operation FROM lc_events_v1 WHERE operation='create_task'").all();
  const tasks = db.prepare("SELECT project,revision,task_id,body FROM lc_tasks_v1").all();
  const reads = db.prepare("SELECT count(*) n FROM lc_events_v1 WHERE operation='estimate_cost'").get().n;
  db.close();
  // Un reintento no duplica el evento; la lectura no escribe.
  assert.deepEqual(events.map((e) => ({ ...e })), [{ actor: "planner", project: "alpha", operation: "create_task" }]);
  assert.equal(tasks.length, 1);
  assert.deepEqual(JSON.parse(tasks[0].body), { ...task(), deliverable: "Pantalla" });
  assert.equal(reads, 0);
});

test("estimate_cost: estimación del plan frente al presupuesto, medido desconocido", async (t) => {
  const call = setup(t);
  await call("create_project", create);
  await call("plan_project", plan);
  const reader = { id: "reader", grants: { alpha: ["estimate_cost"] } };
  const out = await call("estimate_cost", { ...base, plan_version: 1 }, reader);
  assert.deepEqual(out, {
    version: 1,
    environment: "DEV",
    project: "alpha",
    plan_version: 1,
    estimate: { min_usd_micros: 200, max_usd_micros: 800 },
    budget_usd_micros: 1_000,
    within_budget: true,
    measured_usd_micros: null,
  });
  // Determinista: misma entrada, misma salida.
  assert.deepEqual(await call("estimate_cost", { ...base, plan_version: 1 }, reader), out);
});

test("estimate_cost sin datos: null explícito, sin cifras inventadas", async (t) => {
  const call = setup(t);
  await call("create_project", { ...create, budget_usd_micros: undefined });
  await call("plan_project", { ...plan, estimate: null });
  const out = await call("estimate_cost", { ...base, plan_version: 1 });
  assert.equal(out.estimate, null);
  assert.equal(out.budget_usd_micros, null);
  assert.equal(out.within_budget, null);
  assert.equal(out.measured_usd_micros, null);
});

test("estimate_cost: presupuesto fijado después de la estimación puede quedar excedido", async (t) => {
  const call = setup(t);
  await call("create_project", { ...create, budget_usd_micros: undefined });
  await call("plan_project", plan);
  const admin = { id: "planner", grants: { alpha: [...lifecycleOperations, "configure_project"] } };
  await call("plan_project", { ...plan, idempotency_key: "p2", expected_version: 1, estimate: null, profile: { budget_usd_micros: 500 } }, admin);
  const v1 = await call("estimate_cost", { ...base, plan_version: 1 });
  assert.equal(v1.budget_usd_micros, 500);
  assert.equal(v1.within_budget, false);
});

test("estimate_cost: rechazos de esquema, autorización y recursos inexistentes", async (t) => {
  const call = setup(t);
  await assert.rejects(call("estimate_cost", { ...base, plan_version: 1 }), { code: "NOT_FOUND" });
  await call("create_project", create);
  await assert.rejects(call("estimate_cost", { ...base, plan_version: 1 }), { code: "NOT_FOUND" });
  await call("plan_project", plan);
  for (const bad of [{ ...base, plan_version: 0 }, { ...base }, { ...base, plan_version: 1, idempotency_key: "k" }])
    await assert.rejects(call("estimate_cost", bad), { code: "INVALID_INPUT" });
  await assert.rejects(call("estimate_cost", { ...base, plan_version: 1 }, { id: "x", grants: { alpha: ["get_project_status"] } }), { code: "FORBIDDEN" });
  await assert.rejects(call("estimate_cost", { ...base, environment: "PROD", plan_version: 1 }), { code: "FORBIDDEN" });
});

test("create_task aplica el alcance por tarea del perfil en el núcleo, también antes de repetir", async (t) => {
  const call = setup(t);
  await call("create_project", create);
  await call("plan_project", plan);
  const scoped = { ...actor, tasks: { alpha: ["api"] } };
  // Llamada directa a Lifecycle.request, sin adaptador MCP: ui está fuera del alcance.
  await assert.rejects(call("create_task", ct(), scoped), { code: "FORBIDDEN" });
  const api = ct({ idempotency_key: "t-api", task: task({ id: "api", kind: "review", dependencies: [] }) });
  assert.equal((await call("create_task", api, scoped)).task_id, "api");
  // Formas inválidas del alcance: se deniega por defecto.
  await assert.rejects(call("create_task", ct({ idempotency_key: "t-x" }), { ...actor, tasks: { alpha: "ui" } }), { code: "FORBIDDEN" });
  await assert.rejects(call("create_task", ct({ idempotency_key: "t-y" }), { ...actor, tasks: ["ui"] }), { code: "FORBIDDEN" });
  // Creada sin restricción, la repetición con la misma clave tras restringir el perfil no se devuelve.
  const out = await call("create_task", ct());
  assert.equal(out.task_id, "ui");
  assert.deepEqual(await call("create_task", ct()), out);
  await assert.rejects(call("create_task", ct(), scoped), { code: "FORBIDDEN" });
});

test("inTaskScope: sin tasks o sin el proyecto en tasks no acota; con lista, solo sus tareas", () => {
  assert.equal(inTaskScope({ id: "a" }, "alpha", "ui"), true);
  assert.equal(inTaskScope({ id: "a", tasks: { beta: ["x"] } }, "alpha", "ui"), true);
  assert.equal(inTaskScope({ id: "a", tasks: { alpha: ["api"] } }, "alpha", "api"), true);
  assert.equal(inTaskScope({ id: "a", tasks: { alpha: ["api"] } }, "alpha", "ui"), false);
  assert.equal(inTaskScope({ id: "a", tasks: { alpha: null } }, "alpha", "ui"), false);
  assert.equal(inTaskScope({ id: "a", tasks: "alpha" }, "alpha", "ui"), false);
});
