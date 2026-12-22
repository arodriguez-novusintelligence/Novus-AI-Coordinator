import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonical, digest } from "../../core/policy.mjs";
import { presencePath } from "../../core/presence-path.mjs";
import { message } from "../../core/presence.mjs";

test("el cliente solo acepta un paquete administrado con perfil incrustado", () => {
  const bundle = "/Library/PrivilegedHelperTools/NACPresence.app";
  const alt = "/usr/local/libexec/NACPresence.app";
  const profile = bundle + "/Contents/embedded.provisionprofile";
  const stat = (p) => ({
    uid: 0, mode: 0o755, size: 1,
    isFile: () => /nac-presence$|Info\.plist$|embedded\.provisionprofile$/.test(p),
    isDirectory: () => !stat(p).isFile(),
  });
  assert.equal(presencePath(undefined, stat), bundle + "/Contents/MacOS/nac-presence");
  assert.equal(presencePath(alt, stat), alt + "/Contents/MacOS/nac-presence");
  assert.throws(() => presencePath("/tmp/NACPresence.app", stat));
  for (const [path, patch] of [
    [profile, {size: 0}], [profile, {isFile: () => false}],
    [bundle, {isDirectory: () => false}], ["/Library", {mode: 0o775}],
    [bundle + "/Contents/MacOS/nac-presence", {uid: 501}],
    [bundle + "/Contents/MacOS/nac-presence", {mode: 0o644}],
  ]) {
    assert.throws(() => presencePath(bundle, (p) => p === path ? {...stat(p), ...patch} : stat(p)));
  }
});

const skipSwift = process.platform !== "darwin" ? "Requiere macOS" :
  spawnSync("swiftc", ["--version"]).status !== 0 ? "swiftc no está disponible" : false;

test("el diálogo verifica mensaje y plantilla sin abrir el Llavero", {
  skip: skipSwift,
}, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "nac-dialog-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, "validate");
  execFileSync("/bin/sh", ["mac/build-presence.sh", dir]);
  const contents = join(dir, "NACPresence.app", "Contents");
  assert.ok(existsSync(join(contents, "MacOS", "nac-presence")));
  assert.ok(existsSync(join(contents, "Info.plist")));
  assert.ok(!existsSync(join(contents, "embedded.provisionprofile")));
  assert.equal(spawnSync("/bin/sh", ["mac/build-presence.sh", dir]).status, 1);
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
