import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../../bin/nac-check-disabled.mjs", import.meta.url));
const example = readFileSync(new URL("../../config/cloud-disabled.example.json", import.meta.url), "utf8");
const run = (input) => spawnSync(process.execPath, [script], { input, encoding: "utf8" });

test("acepta el ejemplo sin red ni acceso al estado", () => {
  const result = run(example);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /desactivada/);
});

test("rechaza activación, escritura, rutas, catálogo incoherente y datos privados", () => {
  for (const mutate of [
    (c) => c.enabled = true,
    (c) => c.allowChanges = true,
    (c) => c.socket = "/tmp/socket",
    (c) => c.url = "https://nac.example.invalid/ops/control",
    (c) => c.token = "dato-ficticio",
    (c) => c.bindings.revision.allowWrite = true,
    (c) => c.bindings.revision.task.kind = "change",
    (c) => c.bindings.revision.revision = "a".repeat(40),
    (c) => c.bindings.revision.maxOutput = 32769,
    (c) => c.bindings.revision.task.paths = [],
    (c) => c.bindings = {},
  ]) {
    const config = JSON.parse(example);
    mutate(config);
    const result = run(JSON.stringify(config));
    assert.equal(result.status, 1, String(mutate));
    assert.equal(result.stdout, "");
    assert.equal(result.stderr, "Plantilla rechazada\n");
  }
  assert.equal(run("{dato-ficticio").stderr, "Plantilla rechazada\n");
});
