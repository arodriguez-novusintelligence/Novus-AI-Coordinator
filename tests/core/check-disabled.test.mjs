import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../../bin/nac-check-disabled.mjs", import.meta.url));
const example = readFileSync(new URL("../../config/cloud-disabled.example.json", import.meta.url), "utf8");
const repo = fileURLToPath(new URL("../../", import.meta.url));
const run = (input, ...args) => spawnSync(process.execPath, [
  "--permission", "--allow-fs-read=" + repo, script, ...args,
], { input, encoding: "utf8" });

test("acepta el ejemplo sin permiso de escritura en disco", () => {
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

test("--cloud valida formato privado ficticio sin revelar la credencial", () => {
  const c = { ...JSON.parse(example), token: "A".repeat(43), stateDir: "/srv/nac/state" };
  const result = run(JSON.stringify(c), "--cloud");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "Configuración desactivada válida\n");
  for (const change of [{ token: "corto" }, { stateDir: "../estado" }, { enabled: true }, { allowChanges: true }]) {
    const rejected = run(JSON.stringify({ ...c, ...change }), "--cloud");
    assert.equal(rejected.status, 1);
    assert.equal(rejected.stdout, "");
    assert.equal(rejected.stderr, "Configuración rechazada\n");
  }
});

test("--server exige cero permisos de escritura y ausencia de lifecycle", () => {
  const c = JSON.parse(readFileSync(new URL("../../config/server.example.json", import.meta.url), "utf8"));
  function verify(queueWrites, lifecycleWrites, lifecycleBlocks) {
    const result = run(JSON.stringify(c), "--server");
    assert.equal(result.status, Number(queueWrites + lifecycleWrites + lifecycleBlocks > 0), result.stderr);
    assert.equal(result.stdout, JSON.stringify({ queueWrites, lifecycleWrites, lifecycleBlocks }) + "\n");
  }
  verify(1, 0, 0);
  c.clients.pop();
  verify(0, 0, 0);
  const grants = c.clients[0].grants;
  grants["proyecto-ejemplo"] = ["submit_job", "cancel_job", "approve_job", "revoke_job", "resolve_job"];
  verify(5, 0, 0);
  grants["proyecto-ejemplo"] = ["list_tasks"];
  c.lifecycle = { owners: { otro: ["persona"] } };
  verify(0, 0, 1);
  grants.otro = ["estimate_cost", "get_project_status", "create_task", "plan_project", "configure_project",
    "register_project", "create_project"];
  verify(0, 5, 1);
  grants.otro.push("privado");
  const invalid = run(JSON.stringify(c), "--server");
  assert.equal(invalid.status, 1);
  assert.equal(invalid.stdout, "");
  assert.doesNotMatch(invalid.stderr, /privado/);
});
