import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonical, digest } from "../../core/policy.mjs";
import { message } from "../../core/presence.mjs";

test("el diálogo verifica mensaje y plantilla sin abrir el Llavero", {
  skip: process.platform !== "darwin",
}, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "nac-dialog-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, "validate");
  execFileSync("swiftc", ["-typecheck", "mac/Presence.swift"]);
  execFileSync("swiftc", ["-D", "VALIDATE_ONLY", "mac/Presence.swift", "-o", bin]);
  const revision = "a".repeat(40);
  const task = { revision, kind: "change", branch: "codex/example" };
  const b = { task, branch: task.branch, head: revision, prompt: "Revisión / ejemplo" };
  const data = {
    host: "dev.example.invalid", project: "example", operation: "approve_job",
    job_id: "example-id", task_id: "example-task", at: Date.now(),
    revision, policy: digest(task), binding: digest(b),
  };
  function validate(d, template = b) {
    return spawnSync(bin, [], {
      input: JSON.stringify([message(d), canonical(template), canonical(task)]),
      timeout: 5000,
    }).status;
  }
  assert.equal(validate(data), 0);
  assert.equal(validate({...data, operation: "revoke_job"}), 0);
  assert.equal(validate({...data, operation: "attest_review", evidence: "e".repeat(64)}), 0);
  assert.equal(validate({...data, at: 1}), 1);
  assert.equal(validate({...data, revision: "b".repeat(40)}), 1);
  assert.equal(validate({...data, policy: digest("other")}), 1);
  assert.equal(validate(data, {...b, prompt: "otro"}), 1);
  assert.equal(validate({...data, at: Date.now() + 30000}), 1);
  const hidden = {...b, prompt: "otro\u2028texto"};
  assert.equal(validate({...data, binding: digest(hidden)}, hidden), 1);
  const other = {...b, branch: "codex/other"};
  assert.equal(validate({...data, binding: digest(other)}, other), 1);
});
