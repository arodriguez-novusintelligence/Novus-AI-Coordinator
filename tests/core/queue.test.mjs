import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Coordinator, operations } from "../../core/index.mjs";
import { classify } from "../../core/policy.mjs";

const actor = { id: "test-user", human: true, grants: { sample: operations } };
const reviewer = { ...actor, id: "test-reviewer" };
const task = {
  kind: "review",
  risk: "ordinary",
  revision: "r1",
  timeoutMs: 1000,
  retries: 0,
  paths: ["docs"],
  workspace: "w1",
  dependencies: [],
};
const project = {
  approvers: [reviewer.id],
  windowMs: 60000,
  maxCalls: 10,
  maxPending: 10,
  tasks: { a: task, b: { ...task, workspace: "w2", paths: ["src"] } },
};
// Dobles locales de prueba. Nunca cuentan como ejecución real.
const ok = async () => ({ status: "ok" });
function fixture(t, opts = {}, p = project) {
  const dir = mkdtempSync(join(tmpdir(), "nac-test-"));
  const config = {
    projects: { sample: p },
    dbPath: join(dir, "queue.db"),
    adapter: { execute: ok },
    verify: async () => true,
    ...opts,
  };
  const instances = [];
  const connect = () => {
    const q = new Coordinator(config);
    instances.push(q);
    return q;
  };
  t.after(() => {
    for (const q of instances) q.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { q: connect(), connect };
}
const input = (task_id = "a", key = "request-" + task_id) => ({
  project: "sample",
  task_id,
  idempotency_key: key,
});
const submit = (q, id) => q.request(actor, "submit_job", input(id));
const lookup = (q, j, op = "get_job") =>
  q.request(actor, op, { project: "sample", job_id: j.job_id });
const update = (q, j, op, a = reviewer) =>
  q.request(a, op, {
    project: "sample",
    job_id: j.job_id,
    idempotency_key: op,
  });
test("contrato cerrado, identidad externa e idempotencia durable", async (t) => {
  const { q, connect } = fixture(t);
  for (const extra of [
    { actor },
    { command: "no" },
    { human: true },
    { cwd: "/" },
  ]) {
    assert.throws(
      () => q.request(actor, "submit_job", { ...input(), ...extra }),
      { code: "INVALID_INPUT" },
    );
  }
  assert.throws(
    () => q.request({ ...actor, grants: {} }, "submit_job", input()),
    { code: "FORBIDDEN" },
  );
  const j = submit(q);
  const q2 = connect();
  assert.equal(submit(q2).job_id, j.job_id);
  assert.throws(
    () => q2.request(actor, "submit_job", input("b", "request-a")),
    { code: "IDEMPOTENCY_MISMATCH" },
  );
  assert.throws(() => q.request(actor, "submit_job", input("a", "different")), {
    code: "CONFLICT",
  });
  const batches = await Promise.all([q.tick(), q2.tick()]);
  assert.equal(batches.flat().length, 1);
  assert.equal(lookup(q2, j).status, "completed");
  assert.equal(lookup(q, j, "get_usage").usage[0].tokens, null);
  assert.equal(
    lookup(q, j, "get_job_evidence").events.at(-1).event,
    "verified",
  );
});
test("un agente por defecto y dos solo con recursos independientes", async (t) => {
  for (const [capacity, parallel, path, expected] of [
    [1, true, "src", 1],
    [2, false, "src", 1],
    [2, true, "docs/sub", 1],
    [2, true, "src", 2],
  ]) {
    const gate = Promise.withResolvers();
    const { q, connect } = fixture(
      t,
      { concurrency: capacity, adapter: { execute: () => gate.promise } },
      {
        ...project,
        tasks: {
          a: { ...task, parallel },
          b: { ...project.tasks.b, parallel, paths: [path] },
        },
      },
    );
    submit(q);
    submit(q, "b");
    const pending = q.tick();
    assert.equal(
      q
        .request(actor, "list_jobs", { project: "sample" })
        .jobs.filter((j) => j.status === "running").length,
      expected,
    );
    assert.deepEqual(await connect().tick(), []);
    gate.resolve({ status: "ok" });
    assert.equal((await pending).length, expected);
  }
  assert.equal(classify({ ...task, risk: "elevated" }).engine, "claude");
});
test("dependencias fallidas y ciclos se bloquean", async (t) => {
  const p = {
    ...project,
    tasks: { a: task, b: { ...task, dependencies: ["a"] } },
  };
  const { q } = fixture(t, { verify: () => false }, p);
  const b = submit(q, "b");
  assert.deepEqual(await q.tick(), []);
  submit(q);
  await q.tick();
  await q.tick();
  assert.equal(lookup(q, b).reason, "dependency_failed");
  assert.throws(
    () =>
      new Coordinator({
        dbPath: ":memory:",
        projects: {
          sample: { ...p, tasks: { a: { ...task, dependencies: ["a"] } } },
        },
      }),
    { code: "INVALID_INPUT" },
  );
});
test("aprobación individual revocable, sin autoaprobación ni suplantación", async (t) => {
  const { q } = fixture(
    t,
    {},
    {
      ...project,
      approvers: [actor.id, reviewer.id],
      tasks: { a: { ...task, risk: "elevated" } },
    },
  );
  const j = submit(q);
  assert.equal(j.status, "pending_approval");
  for (const who of [
    actor,
    { ...reviewer, human: false },
    { ...reviewer, id: "other" },
  ])
    assert.throws(() => update(q, j, "approve_job", who), {
      code: "FORBIDDEN",
    });
  assert.equal(update(q, j, "approve_job").status, "queued");
  assert.equal(update(q, j, "revoke_job").status, "cancelled");
  assert.deepEqual(await q.tick(), []);
});
test("solo reintenta rechazos previos al arranque y como máximo dos veces", async (t) => {
  const { q } = fixture(
    t,
    {
      adapter: {
        execute: async () => ({ status: "retryable", not_started: true }),
      },
    },
    { ...project, tasks: { a: { ...task, retries: 2 } } },
  );
  const j = submit(q);
  for (let i = 0; i < 5; i++) await q.tick();
  assert.equal(lookup(q, j).attempts, 3);
  assert.equal(lookup(q, j).status, "blocked");
});
test("tokens y coste requieren capacidad, reservas y medidas verificables", async (t) => {
  const p = {
    ...project,
    maxTokens: 20,
    maxCostMicros: 40,
    tasks: Object.fromEntries(
      Object.entries(project.tasks).map(([k, v]) => [
        k,
        { ...v, tokens: 12, costMicros: 30 },
      ]),
    ),
  };
  for (const [adapter, expected] of [
    [{ execute: ok }, "metering_unavailable"],
    [{ execute: ok, enforcesLimits: true }, "usage_invalid"],
    [
      {
        execute: async () => ({ status: "ok", tokens: 13, cost_micros: 29 }),
        enforcesLimits: true,
      },
      "usage_invalid",
    ],
  ]) {
    const { q } = fixture(t, { adapter }, p);
    const j = submit(q);
    await q.tick();
    assert.equal(lookup(q, j).reason, expected);
  }
  const { q } = fixture(
    t,
    {
      adapter: {
        enforcesLimits: true,
        execute: async () => ({ status: "ok", tokens: 7, cost_micros: 20 }),
      },
    },
    p,
  );
  const a = submit(q);
  const b = submit(q, "b");
  await q.tick();
  await q.tick();
  assert.equal(lookup(q, a).status, "completed");
  assert.equal(lookup(q, b).reason, "budget_exceeded");
});
test("cancelación y timeout no reejecutan acciones de resultado incierto", async (t) => {
  for (const cancel of [true, false]) {
    const { q } = fixture(
      t,
      { adapter: { execute: () => new Promise(() => {}) } },
      { ...project, tasks: { a: { ...task, timeoutMs: 30 } } },
    );
    const j = submit(q);
    const pending = q.tick();
    if (cancel) update(q, j, "cancel_job", actor);
    await pending;
    assert.equal(lookup(q, j).reason, "outcome_unknown");
    assert.deepEqual(await q.tick(), []);
  }
});
test("standby solo recupera reservas caducadas de su proyecto", async (t) => {
  let now = 1000;
  const gate = Promise.withResolvers();
  const { q } = fixture(t, {
    projects: { sample: project, other: project },
    now: () => now,
    adapter: { execute: () => gate.promise },
  });
  const a = submit(q);
  const running = q.tick();
  now += 2000;
  q.recoverExpired("other");
  assert.equal(lookup(q, a).status, "running");
  q.recoverExpired("sample");
  assert.equal(lookup(q, a).reason, "outcome_unknown");
  gate.resolve({ status: "ok" });
  await running;
});

test("recuperación desde otra conexión al expirar el lease", async (t) => {
  let now = 1000;
  const gate = Promise.withResolvers();
  const { q, connect } = fixture(t, {
    now: () => now,
    adapter: { execute: () => gate.promise },
  });
  const a = submit(q);
  const running = q.tick();
  now += 2000;
  const resumed = connect();
  await resumed.tick();
  gate.resolve({ status: "ok" });
  await running;
  assert.equal(lookup(q, a).reason, "outcome_unknown");
});
test("sin verificador o evidencia de PR no hay cierre satisfactorio", async (t) => {
  const p = {
    ...project,
    tasks: {
      a: {
        ...task,
        kind: "change",
        repository: "example/sample",
        author: "test-author",
        branch: "codex/task",
      },
    },
  };
  for (const [verify, status] of [
    [null, "blocked"],
    [() => true, "failed"],
  ]) {
    const { q } = fixture(t, { verify, inspectPR: async () => null }, p);
    const j = submit(q);
    update(q, j, "approve_job");
    await q.tick();
    assert.equal(lookup(q, j).status, status);
  }
});

test("una parada confirmada cancela y una incierta requiere constancia humana", async (t) => {
  const adapter = {
    execute: ({ signal }) =>
      new Promise((resolve) =>
        signal.addEventListener("abort", () =>
          resolve({ status: "cancelled", stopped: true }),
        ),
      ),
  };
  const { q } = fixture(t, { adapter });
  const job = submit(q);
  const running = q.tick();
  update(q, job, "cancel_job", actor);
  await running;
  assert.equal(lookup(q, job).status, "cancelled");
  const uncertain = fixture(t, {
    adapter: {
      execute: async () => {
        throw Error("transport");
      },
    },
  }).q;
  const first = submit(uncertain);
  await uncertain.tick();
  const second = submit(uncertain, "b");
  assert.deepEqual(await uncertain.tick(), []);
  const input = {
    project: "sample",
    job_id: first.job_id,
    idempotency_key: "resolve",
    termination_evidence: "c".repeat(64),
  };
  assert.throws(() => uncertain.request(actor, "resolve_job", input), {
    code: "FORBIDDEN",
  });
  assert.equal(
    uncertain.request(reviewer, "resolve_job", input).status,
    "cancelled",
  );
  await uncertain.tick();
  assert.equal(lookup(uncertain, second).attempts, 1);
});

test("la dependencia ausente vence al terminar la ventana", async (t) => {
  let now = 1;
  const { q } = fixture(
    t,
    { now: () => now },
    { ...project, tasks: { a: task, b: { ...task, dependencies: ["a"] } } },
  );
  const job = submit(q, "b");
  now += project.windowMs;
  await q.tick();
  assert.equal(lookup(q, job).reason, "dependency_timeout");
});

test("una URL del agente no acredita el autor, la rama ni el commit", async (t) => {
  const pr = "https://github.com/example/sample/pull/12";
  const head = "a".repeat(40);
  const change = {
    ...task,
    kind: "change",
    repository: "example/sample",
    branch: "codex/change",
    author: "test-user",
  };
  const proof = {
    url: pr,
    headRefOid: head,
    headRefName: change.branch,
    author: { login: change.author },
    state: "OPEN",
    baseRefName: "main",
    isCrossRepository: false,
  };
  for (const delta of [
    { headRefName: "main" },
    { author: { login: "other" } },
    { headRefOid: "b".repeat(40) },
    { isCrossRepository: true },
    {},
  ]) {
    const { q } = fixture(
      t,
      {
        adapter: { execute: async () => ({ status: "ok", pr, head }) },
        inspectPR: async () => ({ ...proof, ...delta }),
      },
      { ...project, tasks: { a: change } },
    );
    const job = submit(q);
    update(q, job, "approve_job");
    await q.tick();
    assert.equal(
      lookup(q, job).status,
      Object.keys(delta).length ? "failed" : "completed",
    );
  }
});

test("una parada por timeout confirmada libera la plaza sin marcar éxito", async (t) => {
  const adapter = {
    execute: ({ signal }) =>
      new Promise((resolve) =>
        signal.addEventListener("abort", () =>
          resolve({ status: "cancelled", stopped: true }),
        ),
      ),
  };
  const { q } = fixture(
    t,
    { adapter },
    { ...project, tasks: { a: { ...task, timeoutMs: 20 } } },
  );
  const job = submit(q);
  await q.tick();
  assert.equal(lookup(q, job).status, "failed");
  assert.equal(lookup(q, job).reason, "timeout");
});
