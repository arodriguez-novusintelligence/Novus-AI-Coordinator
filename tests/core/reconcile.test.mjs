import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Coordinator } from "../../core/index.mjs";
import { Reconciler } from "../../core/reconcile.mjs";
import { observers, ciSummary } from "../../core/reconcile-observe.mjs";
import { planDag } from "../../core/dag.mjs";
import { openStore } from "../../core/store.mjs";

const task = {
  kind: "review",
  revision: "r1",
  risk: "ordinary",
  paths: ["src"],
  workspace: "w1",
  dependencies: [],
  timeoutMs: 1000,
  retries: 0,
  parallel: true,
};
const policy = {
  approvers: ["reviewer"],
  windowMs: 60000,
  maxCalls: 3,
  maxPending: 10,
  tasks: {
    b: { ...task, dependencies: ["a"] },
    a: task,
    c: { ...task, engine: "claude", workspace: "w2", paths: ["docs"] },
    d: { ...task, risk: "elevated" },
  },
};
const actor = { id: "tester", grants: { sample: ["submit_job", "list_jobs"] } };
function fixture(t, p = policy) {
  const dir = mkdtempSync(join(tmpdir(), "nac-reconcile-"));
  let time = 1000000;
  const now = () => time;
  const config = { projects: { sample: p }, dbPath: join(dir, "test.db"), now };
  const q = new Coordinator({
    ...config,
    adapter: { execute: async () => ({ status: "ok" }) },
    verify: async () => true,
  });
  const instances = [q];
  const store = openStore(config.dbPath);
  const connect = (opts = {}) => {
    const r = new Reconciler({
      ...config,
      observe: async () => new Map([["sample", { last: time }]]),
      ...opts,
    });
    instances.push(r);
    return r;
  };
  t.after(() => {
    for (const r of instances) r.close();
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    q,
    connect,
    store,
    now,
    advance: (n) => (time += n),
    submit: (task_id) =>
      q.request(actor, "submit_job", {
        project: "sample",
        task_id,
        idempotency_key: "request-" + task_id,
      }),
  };
}
test("DAG estable por política con contexto únicamente si corresponde a sus nodos y aristas", () => {
  const plan = planDag("sample", policy);
  assert.deepEqual(plan.levels, [["a", "c", "d"], ["b"]]);
  assert.equal(plan.tasks[2].complexity, "high");
  const reverse = {
    ...policy,
    tasks: Object.fromEntries(Object.entries(policy.tasks).reverse()),
  };
  assert.deepEqual(planDag("sample", reverse), plan);
  const context = {
    revision: 1,
    hash: "test",
    state: "pending_review",
    body: {
      scope: "ejemplo",
      tasks: plan.tasks.map((t) => ({ ...t, deliverable: t.id })),
    },
  };
  assert.equal(planDag("sample", policy, context).scope, "ejemplo");
  context.body.tasks.pop();
  assert.equal(planDag("sample", policy, context).scope, null);
  for (const dependencies of [["a"], ["absent"]])
    assert.throws(() =>
      planDag("sample", { ...policy, tasks: { a: { ...task, dependencies } } }),
    );
});
test("respeta aprobaciones, dependencias, cola y política sin despachar", async (t) => {
  const { q, connect, submit } = fixture(t);
  const r = connect();
  submit("d");
  submit("b");
  const a = submit("a");
  const list = () => q.request(actor, "list_jobs", { project: "sample" });
  const before = list();
  const { evidence } = await r.cycle();
  assert.deepEqual(list(), before);
  assert.deepEqual(evidence.next, [a.job_id]);
  assert.deepEqual(
    evidence.projects[0].plan.tasks.map((n) => n.reason),
    ["candidate", "not_submitted", "pending_approval", "dependency_pending"],
  );
  await q.tick(); // adaptador local de prueba
  const update = await r.cycle();
  assert.equal(
    update.evidence.projects[0].plan.tasks.at(-1).reason,
    "candidate",
  );
  assert.equal((await r.cycle()).status, "waiting");
});
test("recomienda dos solo con separación de rutas, motores y presupuesto conjunto", async (t) => {
  for (const [changes, limit, n] of [
    [{}, 2, 2],
    [{}, 1, 1],
    [{ paths: ["src/lib"] }, 2, 1],
    [{ engine: "codex" }, 2, 1],
  ]) {
    const { connect, submit } = fixture(t, {
      ...policy,
      maxCalls: limit,
      tasks: { a: task, c: { ...policy.tasks.c, ...changes } },
    });
    submit("a");
    submit("c");
    assert.equal(
      (await connect({ concurrency: 2 }).cycle()).evidence.next.length,
      n,
    );
  }
});
test("reserva pendiente, heartbeat y estado incierto no se omiten", async (t) => {
  const { store, submit, advance, connect, now } = fixture(t, {
    ...policy,
    maxCalls: 1,
  });
  const a = submit("a");
  const r = connect({ observe: async () => new Map() });
  assert.equal(
    (await r.cycle()).evidence.projects[0].plan.tasks[0].reason,
    "worker_unknown",
  );
  store.run(
    "INSERT INTO calls(lease,project,started,settled) VALUES('test','sample',0,0)",
  );
  advance(900000);
  assert.equal(
    (await connect().cycle()).evidence.projects[0].plan.tasks[0].reason,
    "budget_exceeded",
  );
  store.run(
    "UPDATE jobs SET status='running',expires=? WHERE job_id=?",
    now() - 1,
    a.job_id,
  );
  advance(900000);
  const report = (await r.cycle()).evidence;
  assert.equal(report.busy, 1);
  assert.equal(report.projects[0].plan.tasks[0].reason, "outcome_unknown");
  assert.equal(store.get("SELECT status FROM jobs").status, "running");
});
test("exclusión, recuperación de lease, eventos durante el ciclo e idempotencia tras reinicio", async (t) => {
  const { connect, advance, now } = fixture(t);
  const gate = Promise.withResolvers();
  const a = connect({ observe: () => gate.promise }),
    b = connect();
  const slow = a.cycle();
  assert.equal((await b.cycle()).status, "busy");
  advance(60001);
  const report = await b.cycle();
  assert.equal(report.next_at, now() + 900000);
  gate.resolve(new Map());
  assert.equal((await slow).status, "lease_lost");
  const c = connect();
  assert.deepEqual(c.status().evidence, report.evidence);
  assert.equal((await c.cycle()).status, "waiting");
  assert.throws(() => c.signal("other", "ci", "delivery"));
  assert.equal(c.signal("sample", "ci", "delivery"), true);
  const during = connect({
    observe: async () => {
      b.signal("sample", "ci", "another");
      return new Map();
    },
  });
  assert.equal((await during.cycle()).status, "observed");
  assert.equal((await b.cycle()).status, "observed");
  assert.equal(c.signal("sample", "ci", "delivery"), false);
  assert.equal((await c.cycle()).status, "waiting");
  advance(900000);
  assert.equal((await c.cycle()).status, "observed");
});
test("backoff persistente sin registrar excepciones ni perder eventos", async (t) => {
  const { connect, advance, now } = fixture(t);
  const bad = connect({
    observe: async () => {
      throw new Error("private-test-value");
    },
  });
  assert.equal((await bad.cycle()).next_at, now() + 30000);
  bad.signal("sample", "ci", "test");
  assert.equal((await connect().cycle()).status, "waiting");
  advance(30000);
  assert.equal((await bad.cycle()).next_at, now() + 60000);
  assert.ok(!JSON.stringify(bad.status()).includes("private-test-value"));
  advance(60000);
  assert.equal((await connect().cycle()).status, "observed");
  assert.equal(bad.status().failures, 0);
});
test("observación opcional acotada al proyecto y resultado de CI cerrado", async (t) => {
  const { connect, now } = fixture(t);
  const cfg = {
    projects: { sample: policy },
    http: { publicUrl: "https://example.test/mcp" },
  };
  assert.throws(() => observers(cfg, { repositories: { bad: "test/demo" } }));
  const observe = observers(cfg, {
    token: "fixture",
    repositories: { sample: "test/demo" },
    request: async (url, init) => {
      assert.equal(url.href, "https://example.test/ops/status");
      assert.equal(init.redirect, "error");
      return {
        ok: true,
        json: async () => ({ project: "sample", last: now() - 91000 }),
      };
    },
    query: async (repo) => {
      assert.equal(repo, "test/demo");
      return [
        {
          number: 5,
          ci: "pass",
          mergeable: "CONFLICTING",
          text: "private-test-value",
        },
      ];
    },
  });
  const report = (await connect({ observe }).cycle()).evidence.projects[0];
  assert.equal(report.worker, "stale");
  assert.deepEqual(report.open_prs, [
    { number: 5, ci: "pass", conflict: true },
  ]);
  assert.equal(ciSummary([{ conclusion: "SUCCESS" }]), "pass");
  assert.equal(ciSummary([{ state: "PENDING" }]), "pending");
  assert.equal(
    ciSummary([{ state: "PENDING" }, { conclusion: "FAILURE" }]),
    "fail",
  );
  assert.equal(ciSummary([]), "unknown");
});
