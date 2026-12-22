import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Lifecycle, lifecycleOperations } from "../../core/lifecycle.mjs";
import { inspectRepository } from "../../core/lifecycle-git.mjs";
import { openStore } from "../../core/store.mjs";

const actor = {
  id: "planner",
  grants: { alpha: lifecycleOperations, beta: lifecycleOperations },
};
const base = { version: 1, project: "alpha", environment: "DEV" };
const create = {
  ...base,
  idempotency_key: "one",
  repository: "example/Site",
  dry_run: false,
};
const plan = {
  ...base,
  idempotency_key: "p1",
  expected_version: 0,
  scope: "Inventario",
  architecture: "API REST",
  acceptance: ["Consultar existencias"],
  tests: ["Contrato"],
  api: ["GET /items"],
  data: ["item"],
  questions: [],
  decisions: ["Validar cantidades"],
  estimate: null,
  tasks: [
    { id: "ui", deliverable: "Pantalla", dependencies: ["api"] },
    { id: "api", deliverable: "Contrato", dependencies: [] },
  ],
};
const owners = { alpha: ["example"], beta: ["example"] };
const f = (t, options = {}) => {
  const app = new Lifecycle({
    dbPath: ":memory:",
    owners,
    probe: async () => "absent",
    ...options,
  });
  t.after(() => app.close());
  return (op, data, a = actor) => app.request(a, op, data);
};

test("Git solo consulta el recurso autorizado, reconoce colisiones y distingue la ausencia de visibilidad", async (t) => {
  const get = (status) => async (url, opts) => {
    assert.equal(url, "https://api.github.com/repos/example/site");
    assert.equal(opts.method, "GET");
    assert.equal(opts.redirect, "error");
    return { status, json: async () => ({ full_name: "Example/Site" }) };
  };
  assert.equal(await inspectRepository(create.repository, get(200)), "exists");
  assert.equal(
    await inspectRepository(create.repository, get(404)),
    "unconfirmed",
  );
  await assert.rejects(inspectRepository(create.repository, get(403)), {
    code: "GIT_UNAVAILABLE",
  });
  const call = f(t, { probe: async () => "exists" });
  await assert.rejects(call("create_project", create), { code: "CONFLICT" });
  assert.equal((await call("register_project", create)).state, "registered");
  await assert.rejects(
    call("register_project", {
      ...create,
      project: "beta",
      repository: "EXAMPLE/SITE",
    }),
    { code: "CONFLICT" },
  );
});
test("denegación previa al sondeo, separación de proyectos, versión y esquema", async (t) => {
  let n = 0;
  const call = f(t, {
    probe: async () => {
      n++;
      return "unconfirmed";
    },
  });
  const read = { id: "reader", grants: { alpha: ["get_project_status"] } };
  for (const data of [
    { ...create, repository: "other/site" },
    { ...create, environment: "PROD" },
    { ...create, project: "gamma" },
  ])
    await assert.rejects(call("create_project", data), { code: "FORBIDDEN" });
  await assert.rejects(call("create_project", create, read), {
    code: "FORBIDDEN",
  });
  await assert.rejects(call("create_project", { ...create, version: 2 }), {
    code: "UNSUPPORTED_VERSION",
  });
  for (const data of [
    { ...create, extra: true },
    { ...create, repository: "example/../site" },
    { ...create, dry_run: null },
  ])
    await assert.rejects(call("create_project", data), {
      code: "INVALID_INPUT",
    });
  assert.equal(n, 0);
  const out = await call("create_project", create);
  assert.equal(out.remote, "unconfirmed");
  assert.equal(out.execution_authorized, false);
  assert.equal(out.repository_created, false);
  await call("create_project", {
    ...create,
    project: "beta",
    repository: "example/Other",
  });
  await assert.rejects(
    call("get_project_status", { ...base, project: "beta" }, read),
    { code: "FORBIDDEN" },
  );
  assert.equal(
    (await call("get_project_status", base, read)).repository,
    "example/site",
  );
});
test("dry-run no reserva, errores externos no revelan detalles ni dejan registros parciales", async (t) => {
  let fail = false;
  const call = f(t, {
    probe: async () => {
      if (fail) throw Error("dato privado");
      return "unconfirmed";
    },
  });
  assert.equal(
    (await call("create_project", { ...create, dry_run: true })).state,
    "dry_run",
  );
  await assert.rejects(call("register_project", create), {
    code: "REPOSITORY_UNVERIFIED",
  });
  fail = true;
  await assert.rejects(call("create_project", create), {
    message: "GIT_UNAVAILABLE",
  });
  await assert.rejects(call("get_project_status", base), { code: "NOT_FOUND" });
});
test("reserva concurrente, migración aditiva, reintento tras reinicio y recuperación del plan", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "lc-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "state.db");
  const s = openStore(dbPath);
  s.run("INSERT INTO jobs(job_id,project) VALUES('existing','fixture')");
  s.db.close();
  let n = 0;
  const options = {
    dbPath,
    owners,
    probe: async () => {
      n++;
      return "absent";
    },
  };
  const first = new Lifecycle(options);
  const second = new Lifecycle(options);
  const submit = (c) => c.request(actor, "create_project", create);
  const [a, b] = await Promise.all([submit(first), submit(second)]);
  assert.deepEqual(a, b);
  const version = await first.request(actor, "plan_project", plan);
  assert.equal(version.state, "needs_input");
  first.close();
  second.close();
  const previous = n;
  const recovered = new Lifecycle(options);
  assert.deepEqual(await submit(recovered), a);
  assert.equal(n, previous);
  assert.deepEqual(
    await recovered.request(actor, "plan_project", plan),
    version,
  );
  await assert.rejects(
    recovered.request(actor, "create_project", {
      ...create,
      repository: "example/other",
    }),
    { code: "IDEMPOTENCY_MISMATCH" },
  );
  const out = await recovered.request(actor, "get_project_status", {
    ...base,
    plan_version: 1,
  });
  assert.equal(out.plan.hash, version.hash);
  assert.deepEqual(
    out.plan.tasks.map((x) => x.id),
    ["api", "ui"],
  );
  assert.equal(out.plan.estimate, null);
  recovered.close();
  const reopened = openStore(dbPath);
  assert.equal(reopened.get("SELECT count(*) n FROM lc_events_v1").n, 2);
  assert.equal(reopened.get("SELECT job_id FROM jobs").job_id, "existing");
  reopened.db.close();
});
test("plan versionado, DAG, presupuesto, rechazo de aprobación externa y edición obsoleta", async (t) => {
  const call = f(t);
  await call("create_project", {
    ...create,
    stack: ["node"],
    region: "demo",
    account_ref: "dev",
    budget_usd_micros: 500,
  });
  for (const dependencies of [["ui"], ["unknown"], ["api"]]) {
    const tasks = [plan.tasks[0], { ...plan.tasks[1], dependencies }];
    await assert.rejects(call("plan_project", { ...plan, tasks }), {
      code: "INVALID_DAG",
    });
  }
  await assert.rejects(call("plan_project", { ...plan, approved: true }), {
    code: "INVALID_INPUT",
  });
  await assert.rejects(
    call("plan_project", {
      ...plan,
      estimate: { min_usd_micros: 0, max_usd_micros: 501 },
    }),
    { code: "BUDGET_EXCEEDED" },
  );
  const ok = { ...plan, estimate: { min_usd_micros: 0, max_usd_micros: 500 } };
  const v1 = await call("plan_project", ok);
  assert.equal(v1.state, "pending_review");
  await assert.rejects(call("plan_project", { ...ok, idempotency_key: "p2" }), {
    code: "STALE_PLAN",
  });
  const v2 = await call("plan_project", {
    ...ok,
    idempotency_key: "p2",
    expected_version: 1,
    scope: "Inventario actualizado",
  });
  assert.equal(v2.plan_version, 2);
  assert.equal(
    (await call("get_project_status", { ...base, plan_version: 1 })).plan.scope,
    plan.scope,
  );
  assert.equal(
    (await call("get_project_status", { ...base, plan_version: 2 })).plan.scope,
    "Inventario actualizado",
  );
});
