import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { ReleaseGuard } from "../../core/releases.mjs";
import { digest } from "../../core/policy.mjs";

test("el hash no cambia al reordenar una política", () => {
  assert.equal(
    digest({ a: 1, b: { c: 2, d: 3 } }),
    digest({ b: { d: 3, c: 2 }, a: 1 }),
  );
});
test("la cola SQLite solo sustituye una espera anterior, incluso si se activa entre lecturas", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "nac-release-"));
  const dbPath = join(dir, "local.db");
  const actor = {
    id: "test-operator",
    human: true,
    grants: { test: ["approve_release", "reconcile_release"] },
  };
  const policy = () => ({
    enabled: true,
    environment: "isolated",
    workflow: "publish",
    approvers: [actor.id],
  });
  const guard = new ReleaseGuard({ dbPath, provider: "local", policy });
  const db = new DatabaseSync(dbPath);
  t.after(() => {
    db.close();
    guard.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const insert = db.prepare(
    "INSERT INTO pending_publications VALUES('test','isolated','publish',?,?,'v1',?,'waiting','passed',1,1)",
  );
  for (const i of [1, 2, 3]) insert.run("sample-" + i, String(i).repeat(40), i);
  const target = (i) => ({
    project: "test",
    environment: "isolated",
    workflow: "publish",
    run: "sample-" + i,
    revision: String(i).repeat(40),
    current: "3".repeat(40),
    generation: "v1",
  });
  guard.approve(actor, target(1), 10000);
  guard.approve(actor, target(2), 10000);
  const pending = guard.reconcile(actor, target(1));
  db.exec("UPDATE pending_publications SET state='running' WHERE sequence=1");
  assert.equal(await pending, "blocked");
  assert.equal(await guard.reconcile(actor, target(2)), "resolved");
  assert.deepEqual(
    db
      .prepare("SELECT state FROM pending_publications ORDER BY sequence")
      .all()
      .map((row) => row.state),
    ["running", "superseded", "waiting"],
  );
  assert.equal(
    db
      .prepare("SELECT count(*) n FROM release_log WHERE event='resolved'")
      .get().n,
    1,
  );
});
