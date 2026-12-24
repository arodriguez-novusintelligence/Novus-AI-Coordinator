import { test } from "node:test";
import assert from "node:assert/strict";
import { TOOLS } from "../../server/tools.mjs";
import {
  CONTRACT_V2,
  TOOLS_V2,
  ERROR_CODES,
  NEVER_EXPOSED,
  parseInput,
  requiresApproval,
  dagProblem,
  cost,
} from "../../contract/mcp-v2.mjs";

const ROADMAP = [
  "create_project", "register_project", "plan_project", "create_task", "submit_job", "cancel_job",
  "get_project_status", "estimate_cost", "plan_infrastructure", "provision_environment",
  "deploy_environment", "rollback_deployment",
];
const repo = { owner: "novus-org", name: "inventario" };
const basePlan = (tasks) => ({ scope: "Inventario", acceptance: ["CRUD de artículos"], architecture: "React + API", tests: ["unitarias"], tasks });

test("versión y catálogo completos", () => {
  assert.equal(CONTRACT_V2, "2.0.0");
  for (const n of ROADMAP) assert.ok(TOOLS_V2[n], n);
  for (const n of NEVER_EXPOSED) assert.equal(TOOLS_V2[n], undefined);
  assert.deepEqual(ERROR_CODES, [
    "FORBIDDEN", "INVALID_INPUT", "CONFLICT", "NOT_FOUND", "LIMIT_EXCEEDED", "INVALID_STATE", "APPROVAL_REQUIRED",
    "GIT_UNAVAILABLE", "REPOSITORY_UNVERIFIED", "BUDGET_EXCEEDED", "STALE_PLAN", "IDEMPOTENCY_MISMATCH", "INTERNAL",
  ]);
});

test("compatibilidad v1: mismas herramientas y mismos campos de entrada", () => {
  for (const [name, spec] of Object.entries(TOOLS)) {
    assert.ok(TOOLS_V2[name], `${name} falta en v2`);
    assert.deepEqual(Object.keys(TOOLS_V2[name].input).sort(), Object.keys(spec.input).sort(), name);
    assert.equal(TOOLS_V2[name].write, !spec.read, name);
  }
  assert.ok(parseInput("submit_job", { project: "web", task_id: "web-15-d08", idempotency_key: "k1" }).ok);
  assert.ok(parseInput("list_projects", {}).ok);
});

test("entrada estricta: campos extra rechazados", () => {
  for (const name of Object.keys(TOOLS_V2)) {
    const r = parseInput(name, { __extra: 1 });
    assert.equal(r.ok, false, name);
    assert.equal(r.error, "INVALID_INPUT");
  }
  assert.equal(parseInput("list_tasks", { project: "web", extra: true }).ok, false);
});

test("idempotency_key obligatoria en toda escritura", () => {
  for (const [name, t] of Object.entries(TOOLS_V2)) assert.equal(Object.hasOwn(t.input, "idempotency_key"), t.write, name);
  assert.equal(parseInput("register_project", { project: "p", repository: repo }).ok, false);
  assert.ok(parseInput("register_project", { project: "p", repository: repo, idempotency_key: "k" }).ok);
});

test("identificadores con la regex v1", () => {
  assert.equal(parseInput("list_tasks", { project: "-malo" }).ok, false);
  assert.equal(parseInput("list_tasks", { project: "a".repeat(129) }).ok, false);
  assert.equal(parseInput("list_tasks", { project: "../x" }).ok, false);
});

test("create_project es dry-run por defecto y valida el repositorio", () => {
  const r = parseInput("create_project", { project: "inv", repository: repo, stack: ["react", "node"], idempotency_key: "k" });
  assert.ok(r.ok);
  assert.equal(r.data.dry_run, true);
  // Los metadatos son opcionales (quedan en null en el núcleo) y no admiten campos ajenos.
  assert.ok(parseInput("create_project", { project: "inv", repository: repo, idempotency_key: "k" }).ok);
  assert.equal(parseInput("create_project", { project: "inv", title: "I", repository: repo, idempotency_key: "k" }).ok, false);
  assert.equal(parseInput("create_project", { project: "inv", repository: repo, budget_usd_micros: -1, idempotency_key: "k" }).ok, false);
  for (const bad of [{ owner: "-x", name: "a" }, { owner: "x", name: ".." }, { owner: "x", name: "a b" }, { owner: "x", name: "a", extra: 1 }])
    assert.equal(parseInput("create_project", { project: "inv", repository: bad, stack: ["react"], idempotency_key: "k" }).ok, false, JSON.stringify(bad));
});

test("prod rechazado por esquema en todas las herramientas con entorno", () => {
  const h = "a".repeat(64);
  const sha = "b".repeat(40);
  const cases = {
    estimate_cost: { project: "p", plan_version: 1 },
    plan_infrastructure: { project: "p", plan_version: 1 },
    provision_environment: { project: "p", plan_hash: h, idempotency_key: "k" },
    deploy_environment: { project: "p", commit_sha: sha, idempotency_key: "k" },
    rollback_deployment: { project: "p", target_sha: sha, idempotency_key: "k" },
  };
  for (const [name, input] of Object.entries(cases)) {
    assert.ok(parseInput(name, { ...input, environment: "dev" }).ok, name);
    assert.equal(parseInput(name, { ...input, environment: "prod" }).ok, false, name);
  }
});

test("paginación: limit 1–100 y cursor opaco", () => {
  const base = { project: "p", environment: "dev", plan_version: 1 };
  assert.ok(parseInput("plan_infrastructure", { ...base, limit: 100, cursor: "abc_1" }).ok);
  assert.equal(parseInput("plan_infrastructure", { ...base, limit: 0 }).ok, false);
  assert.equal(parseInput("plan_infrastructure", { ...base, limit: 101 }).ok, false);
  assert.equal(parseInput("plan_infrastructure", { ...base, cursor: "a b" }).ok, false);
});

test("plan: DAG válido aceptado; ciclos y dependencias inexistentes rechazados", () => {
  const ok = basePlan([
    { task_id: "api", deliverable: "API" },
    { task_id: "ui", deliverable: "UI", depends_on: ["api"] },
  ]);
  const parsed = parseInput("plan_project", { project: "p", base_plan_version: null, plan: ok, idempotency_key: "k" });
  assert.ok(parsed.ok);
  assert.equal(parsed.data.plan.estimate, null);
  assert.equal(parseInput("plan_project", { project: "p", base_plan_version: null, plan: { ...ok, tests: [] }, idempotency_key: "k" }).ok, false);
  assert.equal(
    parseInput("plan_project", { project: "p", base_plan_version: null, plan: { ...ok, estimate: { min_usd_micros: 5, max_usd_micros: 1 } }, idempotency_key: "k" }).ok,
    false,
  );
  const ciclo = basePlan([
    { task_id: "a", deliverable: "A", depends_on: ["b"] },
    { task_id: "b", deliverable: "B", depends_on: ["a"] },
  ]);
  assert.equal(parseInput("plan_project", { project: "p", base_plan_version: 1, plan: ciclo, idempotency_key: "k" }).ok, false);
  assert.equal(dagProblem(ciclo.tasks), "el plan contiene un ciclo");
  assert.match(dagProblem([{ task_id: "a", depends_on: ["zz"] }]), /inexistente/);
  assert.match(dagProblem([{ task_id: "a", depends_on: ["a"] }]), /sí misma/);
  assert.match(dagProblem([{ task_id: "a" }, { task_id: "a" }]), /duplicada/);
});

test("coste: null aceptado, nunca cifras inventadas con basis unknown", () => {
  assert.ok(cost.safeParse({ amount: null, currency: "USD", basis: "unknown" }).success);
  assert.ok(cost.safeParse({ amount: null, currency: "USD", basis: "estimate" }).success);
  assert.ok(cost.safeParse({ amount: 4.5, currency: "USD", basis: "measured" }).success);
  assert.equal(cost.safeParse({ amount: 3, currency: "USD", basis: "unknown" }).success, false);
  assert.equal(cost.safeParse({ amount: -1, currency: "USD", basis: "estimate" }).success, false);
  assert.equal(cost.safeParse({ amount: 1, currency: "EUR", basis: "estimate" }).success, false);
});

test("aprobación humana: aprovisionamiento y publicación siempre; plan nunca", () => {
  for (const n of ["provision_environment", "deploy_environment", "rollback_deployment"]) assert.ok(requiresApproval(n), n);
  for (const n of ["create_project", "register_project", "plan_project", "create_task", "estimate_cost", "plan_infrastructure"])
    assert.equal(requiresApproval(n), false, n);
  assert.ok(requiresApproval("submit_job", { kind: "change", risk: "ordinary" }));
  assert.ok(requiresApproval("submit_job", { kind: "review", risk: "elevated" }));
  assert.ok(requiresApproval("submit_job"));
  assert.equal(requiresApproval("submit_job", { kind: "review", risk: "ordinary" }), false);
});

test("metadatos coherentes", () => {
  for (const [n, t] of Object.entries(TOOLS_V2)) {
    assert.ok(["read", "plan", "execute", "provision", "release"].includes(t.risk), n);
    if (t.risk === "read") assert.equal(t.write, false, n);
    if (["provision", "release"].includes(t.risk)) assert.deepEqual(t.environments, ["dev"], n);
    assert.ok(Object.isFrozen(t), n);
  }
});

const out = (name, value) => TOOLS_V2[name].output.safeParse(value).success;
const H = "a".repeat(64);

test("create_project conserva la incertidumbre Git y no equivale a registered", () => {
  const base = { project: "inv", dry_run: false, repository_created: false };
  assert.ok(out("create_project", { ...base, remote: "unconfirmed", state: "logical" }));
  assert.ok(out("create_project", { ...base, dry_run: true, remote: "absent", state: "dry_run" }));
  // Un 404 anónimo no permite afirmar existencia ni inexistencia en un booleano.
  assert.equal(out("create_project", { ...base, repository_exists: false, state: "logical" }), false);
  assert.equal(out("create_project", { ...base, remote: "unconfirmed", state: "registered" }), false);
  assert.equal(out("create_project", { ...base, remote: "exists", state: "logical" }), false);
  assert.equal(out("create_project", { ...base, remote: "absent", state: "logical", repository_created: true }), false);
});

test("register_project solo responde registered con repositorio confirmado", () => {
  const base = { project: "web", repository: repo, environments: ["dev"], plan_version: 0, execution_authorized: false };
  assert.ok(out("register_project", { ...base, state: "registered", remote: "exists" }));
  assert.equal(out("register_project", { ...base, state: "registered", remote: "unconfirmed" }), false);
  assert.equal(out("register_project", { ...base, state: "logical", remote: "exists" }), false);
});

test("plan_project conserva needs_input, preguntas y pending_review; nunca approved", () => {
  const base = { project: "inv", plan_version: 1, questions: [], hash: H, execution_authorized: false };
  assert.ok(out("plan_project", { ...base, state: "needs_input", questions: ["Confirmar region"] }));
  assert.ok(out("plan_project", { ...base, state: "pending_review" }));
  for (const state of ["approved", "draft"]) assert.equal(out("plan_project", { ...base, state }), false);
  assert.equal(out("plan_project", { ...base, state: "pending_review", execution_authorized: true }), false);
  // Completar el perfil: solo campos conocidos y no vacío.
  const plan = basePlan([{ task_id: "a", deliverable: "A" }]);
  assert.ok(parseInput("plan_project", { project: "inv", base_plan_version: null, plan, profile: { region: "us-east-1" }, idempotency_key: "k" }).ok);
  assert.equal(parseInput("plan_project", { project: "inv", base_plan_version: null, plan, profile: {}, idempotency_key: "k" }).ok, false);
  assert.equal(parseInput("plan_project", { project: "inv", base_plan_version: null, plan, profile: { owner: "x" }, idempotency_key: "k" }).ok, false);
});

test("get_project_status admite el estado inicial del núcleo (plan_version 0)", () => {
  const profile = { stack: null, account_ref: null, region: null, budget_usd_micros: null, policy: "planning_only" };
  const base = { project: "web", repository: repo, environments: ["dev"], execution_authorized: false, profile };
  assert.ok(out("get_project_status", { ...base, state: "logical", plan_version: 0 }));
  assert.ok(out("get_project_status", { ...base, state: "needs_input", plan_version: 1, plan: { plan_version: 1, hash: H, scope: "x" } }));
  assert.equal(out("get_project_status", { ...base, state: "logical", plan_version: 0, profile: { ...profile, policy: "execute" } }), false);
  assert.equal(out("get_project_status", { ...base, state: "approved", plan_version: 0 }), false);
});

test("create_task: tarea del plan, sin ejecución autorizada (ADR 0004)", () => {
  const task = { task_id: "ui", title: "Pantalla", kind: "change", risk: "ordinary" };
  const parsed = parseInput("create_task", { project: "inv", plan_version: 1, task, idempotency_key: "k" });
  assert.ok(parsed.ok);
  assert.deepEqual(parsed.data.task.depends_on, []);
  assert.equal(parseInput("create_task", { project: "inv", plan_version: 1, task: { ...task, kind: "deploy" }, idempotency_key: "k" }).ok, false);
  assert.equal(parseInput("create_task", { project: "inv", plan_version: 1, task: { ...task, command: "x" }, idempotency_key: "k" }).ok, false);
  assert.ok(out("create_task", { project: "inv", task_id: "ui", plan_version: 1, execution_authorized: false }));
  assert.equal(out("create_task", { project: "inv", task_id: "ui", plan_version: 1, execution_authorized: true }), false);
  assert.equal(out("create_task", { project: "inv", task_id: "ui", plan_version: 1 }), false);
});

test("estimate_cost: fuente declarada y sin cifras inventadas (ADR 0004)", () => {
  const unknown = { amount: null, currency: "USD", basis: "unknown" };
  const base = { project: "inv", environment: "dev", plan_version: 1, budget_usd_micros: null, within_budget: null, measured: unknown, assumptions: ["x"] };
  assert.ok(out("estimate_cost", { ...base, estimate: unknown, range: null }));
  assert.ok(
    out("estimate_cost", { ...base, estimate: { amount: 2, currency: "USD", basis: "estimate" }, range: { min_usd_micros: 1, max_usd_micros: 2_000_000 }, budget_usd_micros: 5, within_budget: false }),
  );
  // Un rango sin estimación (o al revés) es incoherente.
  assert.equal(out("estimate_cost", { ...base, estimate: unknown, range: { min_usd_micros: 1, max_usd_micros: 2 } }), false);
  assert.equal(out("estimate_cost", { ...base, estimate: { amount: 2, currency: "USD", basis: "estimate" }, range: null }), false);
  // measured no puede disfrazar una estimación.
  assert.equal(out("estimate_cost", { ...base, estimate: unknown, range: null, measured: { amount: 1, currency: "USD", basis: "estimate" } }), false);
  assert.equal(out("estimate_cost", { ...base, estimate: { amount: 3, currency: "USD", basis: "unknown" }, range: null }), false);
});
