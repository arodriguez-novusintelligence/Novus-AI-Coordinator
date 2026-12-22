import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { reconcile, propose } from "../../core/conflicts.mjs";
import { Relay, authorized, budget } from "../../core/relay.mjs";
import { Coordinator } from "../../core/index.mjs";
const json = (x) => JSON.stringify(x, null, 2) + "\n";
test("conflictos semánticos, duplicados y pérdida de precisión exigen revisión", () => {
  for (const bad of [
    '{"a":1,"a":2}',
    '{\n  "a": 9007199254740993\n}\n',
    json({ a: 3 }),
  ])
    assert.throws(() => reconcile([json({ a: 1 }), json({ a: 2 }), bad]));
  assert.equal(
    reconcile([{ x: 1 }, {}, { x: 1, y: 2 }].map(json)),
    json({ y: 2 }),
  );
});
test("Git real en repositorio temporal, conflicto adyacente sin mover main, HEAD o índice", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "git-test-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) =>
    execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.invalid");
  const commit = (v) => {
    writeFileSync(join(cwd, "data.json"), json(v));
    git("add", ".");
    git("-c", "commit.gpgsign=false", "commit", "-qm", "test");
    return git("rev-parse", "HEAD");
  };
  commit({ a: 1, b: 1 });
  git("branch", "topic");
  const base = commit({ a: 2, b: 1 });
  git("switch", "-q", "topic");
  const head = commit({ a: 1, b: 2 });
  const proposal = propose(cwd, base, head, 5);
  assert.equal(proposal.status, "proposal");
  assert.deepEqual(JSON.parse(git("show", proposal.branch + ":data.json")), {
    a: 2,
    b: 2,
  });
  assert.equal(git("rev-parse", "HEAD"), head);
  assert.equal(git("rev-parse", "main"), base);
  assert.equal(git("status", "--porcelain"), "");
  assert.equal(propose(cwd, base, commit({ a: 3, b: 2 }), 5).status, "manual");
});
test("credencial privada y métricas desconocidas", () => {
  const token = "x".repeat(43),
    hash = createHash("sha256").update(token).digest("hex");
  assert.ok(authorized("Bearer " + token, hash));
  assert.ok(!authorized("Bearer " + token + "x", hash));
  const b = budget([{ tokens: null, cost_micros: null }], {
    maxCalls: 1,
    windowMs: 3600000,
  });
  assert.equal(b.alert, 100);
  assert.equal(b.micros, null);
  assert.equal(b.tokens, null);
});
test("doble de worker, cola SQLite y entrega única", async (t) => {
  const relay = new Relay();
  const task = {
    kind: "review",
    workspace: "test",
    revision: "a",
    risk: "elevated",
    paths: ["a"],
    dependencies: [],
    timeoutMs: 30000,
    retries: 0,
  };
  const core = new Coordinator({
    adapter: relay,
    verify: ({ result }) => relay.verified(result),
    dbPath: ":memory:",
    projects: {
      demo: {
        tasks: { task },
        windowMs: 60000,
        maxCalls: 1,
        maxPending: 1,
        approvers: ["human"],
      },
    },
  });
  t.after(() => core.close());
  const actor = { id: "reader", grants: { demo: ["submit_job", "get_job"] } };
  const { job_id } = core.request(actor, "submit_job", {
    project: "demo",
    task_id: "task",
    idempotency_key: "one",
  });
  assert.equal(relay.poll(core, { issues: 42 }), null);
  assert.equal(relay.snapshot, null);
  await new Promise((resolve) => setImmediate(resolve));
  const human = { id: "human", human: true, grants: { demo: ["approve_job"] } };
  core.request(human, "approve_job", {
    project: "demo",
    job_id,
    idempotency_key: "approve",
  });
  const { ticket } = relay.poll(core);
  assert.equal(relay.poll(core), null);
  assert.throws(() => relay.finish({ ticket: "other", status: "ok" }));
  assert.throws(() => relay.finish({ ticket, status: "ok" }));
  const evidence = "a".repeat(64);
  relay.finish({ ticket, status: "ok", evidence });
  assert.equal(relay.poll(core), null);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(
    core.request(actor, "get_job", { project: "demo", job_id }).status,
    "running",
  );
  assert.equal(relay.verified({ status: "ok", evidence }), false);
  assert.throws(() => relay.attest(job_id, "b".repeat(64)));
  relay.attest(job_id, evidence);
  assert.throws(() => relay.attest(job_id, evidence));
  assert.throws(() => relay.finish({ ticket, status: "ok" }));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(
    core.request(actor, "get_job", { project: "demo", job_id }).status,
    "completed",
  );
});
test("el panel espera la configuración OAuth antes de aceptar clics", async () => {
  const { readFileSync } = await import("node:fs");
  const read = (name) =>
    readFileSync(new URL("../../dashboard/" + name, import.meta.url), "utf8");
  assert.match(read("index.html"), /<button disabled id="login">/);
  const script = read("panel.js");
  assert.ok(
    script.indexOf("disabled = false") > script.indexOf("onclick = async"),
  );
});
