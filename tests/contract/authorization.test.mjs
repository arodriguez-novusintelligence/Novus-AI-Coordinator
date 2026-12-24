import { test } from "node:test";
import assert from "node:assert/strict";
import { authorize, visibleTools } from "../../contract/authorization.mjs";

const grant = {
  projects: {
    web: { operations: ["list_projects", "list_tasks", "submit_job"], tasks: ["web-15-d08"] },
    inv: {
      operations: ["list_tasks", "plan_project", "estimate_cost", "plan_infrastructure", "provision_environment"],
      environments: ["dev", "prod"],
    },
    lector: { operations: ["list_jobs", "get_job"] },
  },
};
const ok = (r) => assert.deepEqual(r, { allowed: true, reason: "ALLOWED" });
const no = (r, reason) => assert.deepEqual(r, { allowed: false, reason });

test("permite exactamente lo concedido", () => {
  ok(authorize(grant, { operation: "list_projects" }));
  ok(authorize(grant, { operation: "list_tasks", project: "web" }));
  ok(authorize(grant, { operation: "submit_job", project: "web", task_id: "web-15-d08" }));
  ok(authorize(grant, { operation: "plan_infrastructure", project: "inv", environment: "dev" }));
});

test("denegación por defecto: sin grant o grant mal formado", () => {
  for (const g of [undefined, null, {}, { projects: [] }, { projects: { web: null } }, { projects: { web: { operations: "list_tasks" } } }])
    assert.equal(authorize(g, { operation: "list_tasks", project: "web" }).allowed, false, JSON.stringify(g));
  no(authorize({}, { operation: "list_projects" }), "OPERATION_NOT_GRANTED");
});

test("proyecto ajeno denegado", () => {
  no(authorize(grant, { operation: "list_tasks", project: "otro" }), "PROJECT_NOT_GRANTED");
  no(authorize(grant, { operation: "list_tasks", project: "constructor" }), "PROJECT_NOT_GRANTED");
  no(authorize(grant, { operation: "list_tasks", project: "../web" }), "INVALID_REQUEST");
});

test("operación no concedida en ese proyecto", () => {
  no(authorize(grant, { operation: "submit_job", project: "lector", task_id: "t" }), "OPERATION_NOT_GRANTED");
  no(authorize(grant, { operation: "cancel_job", project: "web" }), "OPERATION_NOT_GRANTED");
  no(authorize(grant, { operation: "deploy_environment", project: "inv", environment: "dev" }), "OPERATION_NOT_GRANTED");
});

test("tarea fuera del alcance concedido", () => {
  no(authorize(grant, { operation: "submit_job", project: "web", task_id: "web-15-d11" }), "TASK_NOT_GRANTED");
  no(authorize(grant, { operation: "submit_job", project: "web" }), "INVALID_REQUEST");
});

test("prod siempre denegado aunque figure en el grant", () => {
  no(authorize(grant, { operation: "provision_environment", project: "inv", environment: "prod" }), "ENVIRONMENT_NOT_ALLOWED");
  no(authorize(grant, { operation: "estimate_cost", project: "inv", environment: "prod" }), "ENVIRONMENT_NOT_ALLOWED");
  no(authorize(grant, { operation: "estimate_cost", project: "inv" }), "ENVIRONMENT_NOT_ALLOWED");
});

test("entorno no concedido y entorno donde no aplica", () => {
  const g = { projects: { inv: { operations: ["estimate_cost", "list_tasks"] } } };
  no(authorize(g, { operation: "estimate_cost", project: "inv", environment: "dev" }), "ENVIRONMENT_NOT_GRANTED");
  no(authorize(g, { operation: "list_tasks", project: "inv", environment: "dev" }), "INVALID_REQUEST");
});

test("aprobación administrativa nunca autorizable por MCP", () => {
  const todo = { projects: { web: { operations: ["approve_job", "revoke_job", "resolve_job"] } } };
  for (const op of ["approve_job", "revoke_job", "resolve_job"]) no(authorize(todo, { operation: op, project: "web" }), "NEVER_EXPOSED");
  assert.deepEqual(visibleTools(todo), []);
  no(authorize(grant, { operation: "shell", project: "web" }), "UNKNOWN_OPERATION");
});

test("separación de perfiles: el lector no ve escrituras", () => {
  assert.deepEqual(visibleTools({ projects: { lector: grant.projects.lector } }), ["list_jobs", "get_job"]);
  assert.ok(visibleTools(grant).includes("submit_job"));
  assert.ok(!visibleTools(grant).includes("cancel_job"));
});

test("determinista", () => {
  const r = { operation: "submit_job", project: "web", task_id: "web-15-d08" };
  assert.deepEqual(authorize(grant, r), authorize(structuredClone(grant), { ...r }));
});

test("completar el perfil desde plan_project exige configure_project", () => {
  no(authorize(grant, { operation: "plan_project", project: "inv", configures: true }), "CONFIGURE_NOT_GRANTED");
  ok(authorize(grant, { operation: "plan_project", project: "inv" }));
  const conPerfil = { projects: { inv: { operations: ["plan_project", "configure_project"] } } };
  ok(authorize(conPerfil, { operation: "plan_project", project: "inv", configures: true }));
  // configure_project no es una herramienta: no se anuncia ni se autoriza sola.
  assert.deepEqual(visibleTools(conPerfil), ["plan_project"]);
  no(authorize(conPerfil, { operation: "configure_project", project: "inv" }), "UNKNOWN_OPERATION");
});

test("create_task respeta el alcance por tarea del grant, igual que submit_job", () => {
  const g = { projects: { alpha: { operations: ["create_task"], tasks: ["api"] }, libre: { operations: ["create_task"] } } };
  ok(authorize(g, { operation: "create_task", project: "alpha", task_id: "api" }));
  no(authorize(g, { operation: "create_task", project: "alpha", task_id: "ui" }), "TASK_NOT_GRANTED");
  no(authorize(g, { operation: "create_task", project: "alpha" }), "INVALID_REQUEST");
  no(authorize(g, { operation: "create_task", project: "alpha", task_id: "../ui" }), "INVALID_REQUEST");
  no(authorize({ projects: { alpha: { operations: ["create_task"], tasks: "api" } } }, { operation: "create_task", project: "alpha", task_id: "api" }), "TASK_NOT_GRANTED");
  // Sin tasks en el grant, el núcleo decide qué tareas existen en el plan.
  ok(authorize(g, { operation: "create_task", project: "libre", task_id: "ui" }));
});
