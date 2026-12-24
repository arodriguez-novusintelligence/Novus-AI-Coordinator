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

function fixture(t) {
  const stateDir = realpathSync(mkdtempSync(join(tmpdir(), "nac-worker-")));
  const dbPath = join(stateDir, "state.db");
  const policy = {
    approvers: ["owner"],
    tasks: { review: task },
    windowMs: 3600000,
    maxCalls: 1,
    maxPending: 1,
  };
  const relay = new Relay(project);
  const core = new Coordinator({
    dbPath,
    projects: { demo: policy },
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
    });
  };
  return { stateDir, job_id, submit, config, post, status, control, relay };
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

test("una propuesta de prueba pasa por QA sin entregar credenciales ni repetir la publicación", async (t) => {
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
        return { project, matches: true, enabled: true, queued: true };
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
  const worker = new CloudWorker({
    ...opts,
    publish: async (payload) => {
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
  assert.deepEqual(effects, ["qa", "draft", "finish"]);
});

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
      touch: false,
    };
    assert.equal(cloudStatus(input).active, false);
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
