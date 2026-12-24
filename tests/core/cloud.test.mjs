import test from "node:test";
import assert from "node:assert/strict";
import { realpathSync, mkdtempSync, rmSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { Coordinator } from "../../core/index.mjs";
import { Relay } from "../../core/relay.mjs";
import { digest } from "../../core/policy.mjs";
import { CloudWorker, transport, freshBase } from "../../core/cloud-worker.mjs";
import { generate } from "../../core/cloud-model.mjs";
import { cloudStatus } from "../../core/cloud-status.mjs";
import { publisher } from "../../core/cloud-publisher.mjs";

const project = "demo",
  task_id = "review",
  engine = "codex";
const task = {
  kind: "review",
  workspace: "review",
  revision: "a".repeat(40),
  risk: "elevated",
  paths: ["docs"],
  dependencies: [],
  timeoutMs: 120000,
  retries: 0,
  engine,
};
const binding = {
  engine,
  task,
  revision: task.revision,
  expected: "apto",
  prompt: "prueba",
  model: "gpt-5.3-codex",
  maxOutput: 80,
  expires: Date.now() + 600000,
};
const signal = new AbortController().signal;

test("proveedores HTTP controlados, sin acceso a publicación y sin coste inventado", async () => {
  for (const codex of [true, false]) {
    const b = codex
      ? binding
      : { ...binding, engine: "claude", model: "claude-test" };
    const r = await generate(b, "test", signal, async (url, o) => {
      const body = JSON.parse(o.body);
      assert.equal(o.redirect, "error");
      assert.equal(
        new URL(url).hostname,
        codex ? "api.openai.com" : "api.anthropic.com",
      );
      assert.equal(body.prompt, undefined);
      assert.equal(body.task, undefined);
      assert.equal(
        o.headers[codex ? "authorization" : "x-api-key"],
        codex ? "Bearer test" : "test",
      );
      const data = codex
        ? {
            status: "completed",
            output: [
              {
                type: "message",
                role: "assistant",
                content: [{ type: "output_text", text: "apto" }],
              },
            ],
          }
        : {
            stop_reason: "end_turn",
            content: [{ type: "text", text: "apto" }],
            usage: {
              input_tokens: 4,
              output_tokens: 2,
              cache_read_input_tokens: 1,
            },
          };
      return Response.json(data);
    });
    assert.deepEqual(r, {
      answer: "apto",
      tokens: codex ? null : 7,
      cost_micros: null,
    });
  }
  await assert.rejects(
    generate(
      binding,
      "test",
      signal,
      async () => new Response("", { status: 429 }),
    ),
  );
  assert.throws(() => publisher("/tmp/otro.sock"));
});

test("el transporte rechaza un origen inseguro, un 401 y redirecciones", async () => {
  const cfg = {
    project,
    token: "x".repeat(43),
    url: "https://example.invalid/ops/worker",
  };
  assert.throws(() =>
    transport({ ...cfg, url: "http://example.invalid/ops/worker" }),
  );
  const post = transport(cfg, async (url, options) => {
    assert.equal(options.headers["x-nac-project"], project);
    assert.equal(options.redirect, "error");
    return new Response("", { status: 401 });
  });
  await assert.rejects(post({ op: "inspect" }), {
    code: "WORKER_UNAUTHORIZED",
  });
});

function fixture(t, { now, tasks = { review: task } } = {}) {
  const stateDir = realpathSync(mkdtempSync(join(tmpdir(), "nac-worker-")));
  const dbPath = join(stateDir, "state.db");
  const policy = {
    approvers: ["owner"],
    tasks,
    windowMs: 3600000,
    maxCalls: 1,
    maxPending: 1,
  };
  const relay = new Relay(project);
  const core = new Coordinator({
    dbPath,
    projects: { demo: policy },
    now,
    adapter: relay,
    verify: ({ result }) => relay.verified(result),
  });
  const db = new DatabaseSync(dbPath, { readOnly: true });
  t.after(() => {
    db.close();
    core.close();
    rmSync(stateDir, { recursive: true, force: true });
  });
  const bindings = { review: digest(binding) };
  const config = {
    project,
    stateDir,
    bindings: { review: binding },
    enabled: true,
  };
  const sender = { id: "sender", grants: { demo: ["submit_job", "get_job"] } };
  const human = {
    id: "owner",
    human: true,
    grants: { demo: ["approve_job", "revoke_job"] },
  };
  const submit = () =>
    core.request(sender, "submit_job", {
      project,
      task_id,
      idempotency_key: "one",
    });
  const { job_id } = submit();
  const status = () =>
    core.request(sender, "get_job", { project, job_id }).status;
  const control = (op) =>
    core.request(human, op, { project, job_id, idempotency_key: op });
  const post = async (data) => {
    if (data.op === "poll") {
      const offer = relay.poll(core);
      return { offer: offer ? { ...offer, binding: bindings.review } : null };
    }
    if (data.op === "finish") {
      relay.finish(data);
      return {};
    }
    return cloudStatus({
      core,
      data,
      project,
      relay,
      db,
      enabled: true,
      bindings,
      policy,
      actorId: "owner",
      touch: true,
    });
  };
  const reason = () =>
    core.request(sender, "get_job", { project, job_id }).reason;
  return {
    core, sender, human,
    reason,
    stateDir,
    job_id,
    submit,
    config,
    post,
    status,
    control,
    relay,
  };
}

test("SQLite real con motor controlado, autorización, heartbeat y entrega única tras reinicio", async (t) => {
  const f = fixture(t);
  let calls = 0;
  const opts = {
    config: f.config,
    post: f.post,
    secrets: { codex: "test" },
    invoke: async () => {
      calls++;
      return { answer: "apto", tokens: null, cost_micros: null };
    },
  };
  const worker = new CloudWorker(opts);
  assert.equal((await worker.inspect(signal)).matches, true);
  assert.equal(f.status(), "pending_approval");
  assert.equal(f.relay.last, 0);
  assert.equal(f.submit().job_id, f.job_id);
  const bad = structuredClone(f.config);
  bad.bindings.review.model = "otro";
  await assert.rejects(new CloudWorker({ ...opts, config: bad }).once(signal), {
    code: "CATALOG_MISMATCH",
  });
  f.control("approve_job");
  let offer;
  const capturing = new CloudWorker({
    ...opts,
    post: async (data) => {
      const r = await f.post(data);
      if (data.op === "poll") offer = r.offer;
      return r;
    },
  });
  assert.equal((await capturing.once(signal)).status, "awaiting_attestation");
  assert.equal(f.status(), "running");
  const receipt = JSON.parse(
    readFileSync(join(f.stateDir, f.job_id, "result.json")),
  );
  assert.equal(receipt.tokens, null);
  assert.equal((await new CloudWorker(opts).once(signal)).status, "idle");
  f.relay.attest(f.job_id, receipt.evidence);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.status(), "completed");
  const replay = new CloudWorker({
    ...opts,
    post: async (data) =>
      data.op === "poll"
        ? { offer }
        : data.op === "heartbeat"
          ? { active: true }
          : f.post(data),
  });
  await assert.rejects(replay.once(signal), { code: "EEXIST" });
  assert.equal(calls, 1);
});

for (const failure of ["ECONNRESET", "INVALID_INPUT"]) {
  test("cierra sin efectos tras poll ante " + failure, async (t) => {
    const f = fixture(t);
    f.control("approve_job");
    let calls = 0;
    const finishes = [];
    const worker = new CloudWorker({
      config: f.config,
      secrets: { codex: "test" },
      invoke: async () => calls++,
      post: async (data) => {
        if (data.op === "heartbeat")
          throw Object.assign(new Error(), { code: "ECONNRESET" });
        if (data.op === "finish") finishes.push([data.status, data.tokens]);
        const r = await f.post(data);
        if (data.op === "poll" && failure === "INVALID_INPUT")
          r.offer.binding = "incorrecto";
        return r;
      },
    });
    await assert.rejects(worker.once(signal), { code: failure });
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(finishes, [["blocked", 0]]);
    assert.equal(calls, 0);
    assert.equal(f.status(), "blocked");
    assert.equal(f.reason(), "bridge_unavailable");
  });
}

test("un cierre sin efectos conserva en cola la aprobación siguiente hasta renovar cuota", async (t) => {
  let now = Date.now();
  const f = fixture(t, {
    now: () => now,
    tasks: { review: task, next: { ...task, workspace: "next" } },
  });
  f.control("approve_job");
  const first = f.relay.poll(f.core);
  f.relay.finish({ ticket: first.ticket, status: "blocked", tokens: 0 });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.reason(), "bridge_unavailable");
  const { job_id } = f.core.request(f.sender, "submit_job", {
    project, task_id: "next", idempotency_key: "two",
  });
  f.core.request(f.human, "approve_job", {
    project, job_id, idempotency_key: "approve-next",
  });
  now += 3600000;
  assert.equal(f.relay.poll(f.core), null);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.core.request(f.sender, "get_job", { project, job_id }).status, "queued");
  now++;
  const next = f.relay.poll(f.core);
  assert.equal(next.job_id, job_id);
  f.relay.finish({ ticket: next.ticket, status: "blocked", tokens: 0 });
  await new Promise((resolve) => setImmediate(resolve));
});

test("reintenta el cierre blocked con el mismo ticket sin invocar el motor", async (t) => {
  const f = fixture(t);
  f.control("approve_job");
  const attempts = [];
  const worker = new CloudWorker({
    config: f.config,
    secrets: { codex: "test" },
    invoke: async () => assert.fail(),
    post: async (data) => {
      if (data.op === "heartbeat") return { active: false };
      if (data.op === "finish") {
        attempts.push(data);
        if (attempts.length < 3)
          throw Object.assign(new Error(), { code: "ECONNRESET" });
      }
      return f.post(data);
    },
  });
  await assert.rejects(worker.once(signal), { code: "LEASE_LOST" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(attempts[0].status, "blocked");
  assert.deepEqual(attempts, Array(3).fill(attempts[0]));
  assert.equal(f.reason(), "bridge_unavailable");
});

test("inspect muestra límites y deniega más de una llamada por ventana", async (t) => {
  const f = fixture(t);
  const worker = new CloudWorker({
    config: f.config,
    post: async (data) => ({ ...(await f.post(data)), maxCalls: 2 }),
  });
  const r = await worker.inspect(signal);
  assert.equal(r.maxPromptBytes, 6);
  assert.equal(r.maxOutputTokensPerWindow, 160);
  assert.equal(r.enabled, false);
  await assert.rejects(worker.once(signal), { code: "CONTROL_DISABLED" });
});

for (const failures of [1, 3]) {
  test(
    "durante invoke limita los reintentos de red: " + failures,
    async (t) => {
      t.mock.timers.enable({ apis: ["setInterval"] });
      const f = fixture(t);
      f.control("approve_job");
      let beats = 0,
        calls = 0;
      const worker = new CloudWorker({
        config: f.config,
        secrets: { codex: "test" },
        post: async (data) => {
          if (data.op === "heartbeat" && ++beats > 1 && beats <= failures + 1)
            throw new TypeError("fetch failed", {
              cause: { code: "ECONNRESET" },
            });
          return f.post(data);
        },
        invoke: async (_, key, stop) => {
          calls++;
          t.mock.timers.tick(3000);
          await new Promise((resolve) => setImmediate(resolve));
          stop.throwIfAborted();
          return { answer: "apto", tokens: 1, cost_micros: null };
        },
      });
      if (failures === 1) {
        assert.equal(
          (await worker.once(signal)).status,
          "awaiting_attestation",
        );
        f.relay.attest(
          f.job_id,
          JSON.parse(readFileSync(join(f.stateDir, f.job_id, "result.json")))
            .evidence,
        );
      } else {
        await assert.rejects(worker.once(signal), { name: "TypeError" });
        assert.equal(beats, 4);
        f.control("revoke_job");
      }
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(calls, 1);
    },
  );
}

test("revocar una oferta impide invocar el motor aunque el ticket siga en memoria", async (t) => {
  const f = fixture(t);
  f.control("approve_job");
  let calls = 0;
  const worker = new CloudWorker({
    config: f.config,
    secrets: { codex: "test" },
    invoke: async () => calls++,
    post: async (data) => {
      const r = await f.post(data);
      if (data.op === "poll") f.control("revoke_job");
      return r;
    },
  });
  await assert.rejects(worker.once(signal), { code: "LEASE_LOST" });
  assert.equal(calls, 0);
  await new Promise((resolve) => setTimeout(resolve, 450));
  assert.equal(f.status(), "blocked");
});

test("un corte aislado durante la publicación permite recuperar el latido", (t) =>
  publicationTest(t, ["ECONNRESET"]));

test("un 503 durante la publicación y 502 y 504 tras ella conservan el recibo", (t) =>
  publicationTest(t, [503, 502, 504]));

async function publicationTest(t, errors) {
  const stateDir = realpathSync(mkdtempSync(join(tmpdir(), "nac-worker-")));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const change = {
    ...task,
    kind: "change",
    repository: "example/web",
    base: "main",
    branch: "codex/example",
    author: "example",
    timeoutMs: 300000,
    paths: [
      "src/demos/D01/index.tsx",
      "src/content/demo.ts",
      "tests/demo.test.mjs",
    ],
  };
  const b = {
    ...binding,
    task: change,
    head: task.revision,
    branch: change.branch,
    repository: change.repository,
    allowWrite: true,
  };
  const config = {
    project,
    stateDir,
    bindings: { review: b },
    enabled: true,
    allowChanges: true,
  };
  const job_id = "11111111-1111-1111-1111-111111111111";
  const offer = {
    job_id,
    project,
    task_id,
    engine,
    ticket: "22222222-2222-2222-2222-222222222222",
    policy: digest(change),
    binding: digest(b),
    deadline: Date.now() + change.timeoutMs,
  };
  await assert.rejects(
    freshBase(change, signal, async () =>
      Response.json({ object: { sha: "b".repeat(40) } }),
    ),
    { code: "STALE_BASE" },
  );
  const effects = [];
  const opts = {
    preflight: async () => {},
    config,
    secrets: { codex: "test" },
    post: async (data) => {
      if (data.op === "inspect")
        return {
          project,
          matches: true,
          enabled: true,
          queued: true,
          maxCalls: 1,
          windowMs: 3600000,
        };
      if (data.op === "poll") return { offer };
      if (data.op === "heartbeat") return { active: true };
      effects.push(data.op);
      return {};
    },
    invoke: async () => ({
      answer: JSON.stringify(
        Object.fromEntries(change.paths.map((p) => [p, "contenido"])),
      ),
      tokens: null,
      cost_micros: null,
    }),
    qa: async (payload) => {
      assert.deepEqual(Object.keys(payload).sort(), [
        "binding",
        "deadline",
        "files",
        "job_id",
        "policy",
        "project",
        "revision",
        "task_id",
      ]);
      assert.deepEqual(
        JSON.parse(readFileSync(join(stateDir, job_id, "proposal.json"))),
        payload,
      );
      effects.push("qa");
    },
  };
  await assert.rejects(new CloudWorker(opts).once(signal), {
    code: "NO_PUBLISHER",
  });
  let checks = 0,
    now = Date.now() - 600000;
  const waiting = new CloudWorker({
    ...opts,
    now: () => now,
    publish: async () => assert.fail(),
    preflight: async () => checks++,
    post: async (data) =>
      data.op === "poll" ? { offer: null } : opts.post(data),
  });
  for (let i = 0; i < 40; i++) {
    await waiting.once(signal);
    now += 15000;
  }
  assert.equal(checks, 1);
  await waiting.once(signal);
  assert.equal(checks, 2);
  let attempts = 0;
  const stale = new CloudWorker({
    ...opts,
    publish: async () => assert.fail(),
    preflight: async () => {
      if (++attempts === 2)
        throw Object.assign(new Error(), { code: "STALE_BASE" });
    },
  });
  await assert.rejects(stale.once(signal), { code: "STALE_BASE" });
  assert.deepEqual(effects.splice(0), ["finish"]);
  t.mock.timers.enable({ apis: ["setInterval"] });
  let publishing = false;
  const remaining = errors.slice(1);
  const unavailable = transport(
    { project, token: "x".repeat(43), url: "https://example.invalid/ops/worker" },
    async () => {
      const status = errors.shift();
      if (typeof status === "string")
        throw Object.assign(new Error(), { code: status });
      return new Response("proxy", { status });
    },
  );
  const worker = new CloudWorker({
    ...opts,
    post: async (data) => {
      if (publishing && data.op === "heartbeat" && errors.length)
        return unavailable(data);
      if (data.op === "finish") {
        publishing = false;
        assert.equal(data.status, "ok");
        assert.equal(data.pr, "https://github.com/example/web/pull/1");
        assert.equal(data.head, "b".repeat(40));
      }
      return opts.post(data);
    },
    publish: async (payload, stop) => {
      publishing = true;
      t.mock.timers.tick(3000);
      await new Promise((resolve) => setImmediate(resolve));
      stop.throwIfAborted();
      assert.deepEqual(errors, remaining);
      effects.push("draft");
      assert.equal(payload.files.length, 3);
      return {
        pr: "https://github.com/example/web/pull/1",
        head: "b".repeat(40),
      };
    },
  });
  assert.equal((await worker.once(signal)).status, "awaiting_attestation");
  await assert.rejects(worker.once(signal), { code: "EEXIST" });
  assert.deepEqual(errors, []);
  assert.deepEqual(effects, ["qa", "draft", "finish"]);
}

test("el latido exige que el aprobador siga admitido por el método habilitado", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(
      "CREATE TABLE jobs (project TEXT, job_id TEXT, status TEXT, task_id TEXT, policy TEXT, approval TEXT, expires INTEGER)",
    );
    db.prepare("INSERT INTO jobs VALUES (?,?,?,?,?,?,?)").run(
      project,
      "id",
      "running",
      task_id,
      digest(task),
      "owner",
      Date.now() + 60000,
    );
    const input = {
      db,
      project,
      data: { op: "heartbeat", ticket: "test", job_id: "id" },
      relay: { active: () => true },
      policy: { tasks: { review: task }, approvers: ["owner"] },
      actorId: "owner",
      enabled: true,
    };
    assert.equal(cloudStatus(input).active, false);
    input.touch = false;
    input.webauthn = {
      credentials: new Map([["fixture", { approver: "other" }]]),
    };
    assert.equal(cloudStatus(input).active, false);
    input.webauthn.credentials.set("fixture", { approver: "owner" });
    assert.equal(cloudStatus(input).active, true);
    input.policy.approvers = [];
    assert.equal(cloudStatus(input).active, false);
  } finally {
    db.close();
  }
});

test("standby recupera sin reclamar y rechaza catálogos distintos", async (t) => {
  const f = fixture(t);
  const c = new CloudWorker({ config: f.config, post: f.post });
  f.control("approve_job");
  await assert.rejects(f.post({ op: "standby", catalog: "otro" }));
  assert.equal(f.relay.last, 0);
  assert.equal(
    (await f.post({ op: "standby", catalog: c.catalog })).queued,
    true,
  );
  assert.equal(f.status(), "queued");
  assert.ok(f.relay.last > 0);
});
