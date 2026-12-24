import { test } from "node:test";
import assert from "node:assert/strict";
import { writerProfileProblems, writerDecision, writerGrant } from "../../contract/writer-profile.mjs";

const writer = {
  id: "test-writer",
  human: false,
  auth: { type: "oauth", subject: "writer-sub", clientId: "conector-escritor" },
  grants: { web: ["list_tasks", "submit_job"] },
  tasks: { web: ["web-15-d08"] },
};
const reader = { id: "test-reader", human: false, auth: { type: "oauth", subject: "reader-sub" }, grants: { web: ["list_tasks"] } };
const claims = { sub: "writer-sub", client_id: "conector-escritor", scope: "nac nac.write" };
const opts = { writerScope: "nac.write" };
const submit = { operation: "submit_job", project: "web", task_id: "web-15-d08" };

test("perfil escritor mínimo válido", () => {
  assert.deepEqual(writerProfileProblems(writer, [reader, writer]), []);
  assert.deepEqual(writerGrant(writer), { projects: { web: { operations: ["list_tasks", "submit_job"], tasks: ["web-15-d08"] } } });
});

test("el perfil rechaza sujeto compartido, conector libre, varios proyectos y operaciones de riesgo", () => {
  const bad = (patch, re) => assert.ok(writerProfileProblems({ ...writer, ...patch }, [reader]).some((p) => re.test(p)), JSON.stringify(patch));
  assert.ok(writerProfileProblems(writer, [{ ...reader, auth: { type: "oauth", subject: "writer-sub" } }]).some((p) => /exclusivo/.test(p)));
  bad({ auth: { type: "oauth", subject: "writer-sub" } }, /clientId/);
  bad({ auth: { type: "token", sha256: "0".repeat(64) } }, /OAuth/);
  bad({ grants: { web: ["submit_job"], inv: ["submit_job"] }, tasks: { web: ["t"], inv: ["t"] } }, /exactamente un proyecto/);
  bad({ grants: {} }, /exactamente un proyecto/);
  // El escritor no puede ser humano (ni omitir el campo).
  bad({ human: true }, /human: false/);
  bad({ human: undefined }, /human: false/);
  bad({ human: "false" }, /human: false/);
  // cancel_job queda fuera del piloto: solo recibe job_id y no se puede acotar por tarea.
  for (const op of ["cancel_job", "approve_job", "revoke_job", "resolve_job", "provision_environment", "deploy_environment", "plan_project"])
    bad({ grants: { web: ["submit_job", op] } }, /no admitida/);
  bad({ grants: { web: ["list_tasks"] } }, /submit_job/);
  bad({ tasks: {} }, /enumerar/);
  bad({ tasks: { web: [] } }, /enumerar/);
});

test("decisión: permite lo concedido, exige aprobación y nunca autoriza ejecución", () => {
  assert.deepEqual(writerDecision(writer, claims, submit, opts), {
    allowed: true, reason: "ALLOWED", approval_required: true, execution_authorized: false,
  });
  const r = writerDecision(writer, claims, { operation: "list_tasks", project: "web" }, opts);
  assert.equal(r.allowed, true);
  assert.equal(r.approval_required, false);
  assert.equal(r.execution_authorized, false);
});

test("distinto sujeto o conector: denegado", () => {
  const no = (c, reason) => assert.equal(writerDecision(writer, c, submit, opts).reason, reason);
  no({ ...claims, sub: "reader-sub" }, "SUBJECT_MISMATCH");
  no({ ...claims, client_id: "otro-conector" }, "CLIENT_MISMATCH");
  no({ sub: "writer-sub", scope: "nac.write" }, "CLIENT_MISMATCH");
  assert.equal(writerDecision(writer, { sub: "writer-sub", azp: "conector-escritor", scope: "nac.write" }, submit, opts).allowed, true);
  no(null, "SUBJECT_MISMATCH");
});

test("alcance OAuth: sin el scope de escritura no hay escritura", () => {
  const no = (c, reason, o = opts) => assert.equal(writerDecision(writer, c, submit, o).reason, reason);
  no({ ...claims, scope: "nac" }, "SCOPE_MISSING");
  no({ ...claims, scope: "nac.writer" }, "SCOPE_MISSING");
  no({ ...claims, scope: undefined }, "SCOPE_MISSING");
  no(claims, "WRITER_SCOPE_UNSET", {});
});

test("alcance de recursos: otra tarea, otro proyecto, PROD u operación de aprobación", () => {
  const no = (req, reason) => assert.equal(writerDecision(writer, claims, req, opts).reason, reason);
  no({ ...submit, task_id: "otra" }, "TASK_NOT_GRANTED");
  no({ ...submit, project: "inv" }, "PROJECT_NOT_GRANTED");
  no({ operation: "approve_job", project: "web" }, "NEVER_EXPOSED");
  no({ operation: "get_job", project: "web" }, "OPERATION_NOT_GRANTED");
  no({ operation: "cancel_job", project: "web", job_id: "job-1" }, "OPERATION_NOT_GRANTED");
  assert.equal(writerDecision({ ...writer, human: true }, claims, submit, opts).reason, "INVALID_PROFILE");
  assert.equal(writerDecision({ ...writer, grants: { web: ["submit_job", "cancel_job"] } }, claims, { operation: "cancel_job", project: "web", job_id: "j" }, opts).reason, "INVALID_PROFILE");
  no({ operation: "list_tasks", project: "web", environment: "prod" }, "INVALID_REQUEST");
  assert.equal(writerDecision({ ...writer, grants: { web: ["approve_job", "submit_job"] } }, claims, submit, opts).reason, "INVALID_PROFILE");
});
