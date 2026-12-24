import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Lifecycle, lifecycleOperations } from "../../core/lifecycle.mjs";
import { scaffold } from "../../core/scaffold.mjs";

async function status() {
  const core = new Lifecycle({
    dbPath: ":memory:", owners: { demo: ["example"] }, probe: async () => "absent",
  });
  const actor = { id: "planner", grants: { demo: lifecycleOperations } };
  const request = (op, args) => core.request(actor, op, {
    version: 1, environment: "DEV", project: "demo", ...args,
  });
  try {
    await request("create_project", {
      repository: "example/service", idempotency_key: "c", dry_run: false,
      stack: ["react","node"], account_ref: "test", region: "us-east-1", budget_usd_micros: 0,
    });
    await request("plan_project", {
      idempotency_key: "p", expected_version: 0, scope: "Estado",
      architecture: "REST", acceptance: ["Disponible"], tests: ["Lectura"],
      api: [], data: [], questions: [], decisions: [],
      estimate: { min_usd_micros: 0, max_usd_micros: 0 },
      tasks: [{ id: "web", deliverable: "Página", dependencies: [] }],
    });
    return await request("get_project_status", {plan_version: 1});
  } finally { core.close(); }
}

test("la generación local conserva la huella y no sobrescribe destinos", async t => {
  const input = await status();
  const root = mkdtempSync(join(tmpdir(), "nac-base-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const preview = scaffold(input);
  assert.deepEqual(readdirSync(root), []);
  const dest = join(root, "first");
  const manifest = scaffold(input, dest);
  assert.deepEqual(scaffold(input, join(root, "next")), manifest);
  assert.deepEqual(JSON.parse(readFileSync(join(dest, "nac-manifest.json"))), manifest);
  assert.equal(manifest.plan_hash, input.plan.hash);
  assert.equal(manifest.execution_authorized, false);
  assert.equal(manifest.template_digest, preview.template_digest);
  assert.throws(() => scaffold(input, dest), { code: "EEXIST" });
  const flow = readFileSync(join(dest, ".github/workflows/verify.yml"), "utf8");
  assert.doesNotMatch(flow, /pull_request_target|terraform apply|write-all|secrets\./);
  assert.match(flow, /environment: DEV/);
  assert.match(flow, /workflow_dispatch.*refs\/heads\/main/);
  for (const [, ref] of flow.matchAll(/uses: (\S+)/g)) assert.match(ref, /@[a-f0-9]{40}$/);
});

test("rechaza otras versiones, planes obsoletos y entornos distintos de DEV", async () => {
  const input = await status();
  assert.throws(() => scaffold(input, undefined, "../demo"));
  assert.throws(() => scaffold({...input, environment: "PROD"}));
  assert.throws(() => scaffold({...input, plan_version: 2}));
  assert.throws(() => scaffold({...input, state: "needs_input"}));
  input.plan.scope = "Cambio";
  assert.throws(() => scaffold(input), {code: "STALE_PLAN"});
});
