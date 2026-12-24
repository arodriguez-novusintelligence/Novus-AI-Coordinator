import { test } from "node:test";
import assert from "node:assert/strict";
import { inventoryReadiness } from "../../core/readiness-inventory.mjs";

// Guion de respuestas sintéticas. No implementa movimientos ni persiste inventario.
function fixture() {
  return [
    [{ status: "unauthenticated" }],
    [{ status: "forbidden" }],
    [{ status: "ok" }, { status: "sku_exists" }],
    [{ status: "ok", units: 0 }],
    [{ status: "unauthenticated" }],
    [{ status: "ok", id: "m1" }, { status: "ok", id: "m1" }],
    [{ status: "idempotency_mismatch" }],
    [{ status: "ok", units: 5 }],
    [{ status: "insufficient_stock" }, { status: "ok", id: "m2" }],
    [{ status: "ok", units: 1 }],
    [{ status: "ok", id: "m2" }],
    [{ status: "insufficient_stock" }],
    [{ status: "ok", units: 1 }],
    [{ status: "ok", events: [
      { id: "m1", sku: "TEST-001", actor: "operator", direction: "in", quantity: 5,
        reason: "Prueba in", at: "2025-01-01T10:00:00Z" },
      { id: "m2", sku: "TEST-001", actor: "operator", direction: "out", quantity: 4,
        reason: "Prueba out-b", at: "2025-01-01T10:01:00Z" },
    ] }],
  ];
}

async function play(rows) {
  const scenario = inventoryReadiness();
  let step = scenario.next();
  for (const [index, batch] of rows.entries()) {
    assert.equal(step.done, false);
    const started = [];
    async function fakeClient(request, i) {
      started.push(request);
      await Promise.resolve();
      assert.equal(started.length, batch.length);
      return batch[i];
    }
    const replies = await Promise.all(step.value.map(fakeClient));
    if (index === 5) assert.deepEqual(started[0], started[1]);
    if (index === 2 || index === 8) assert.notEqual(started[0].key, started[1].key);
    if (index === 10) assert.equal(started[0].key, rows[8][0].status === "ok" ? "out-a" : "out-b");
    step = scenario.next(replies);
  }
  assert.equal(step.done, true);
  return step.value;
}

test("el arnés comprueba ambos órdenes posibles de respuesta sin acreditar un job", async () => {
  const rows = fixture();
  const summary = await play(rows);
  assert.deepEqual(summary, { scope: "scenario_only", execution_authorized: false, batches_complete: true });
  rows[2].reverse();
  rows[8].reverse();
  rows[13][0].events[1].reason = "Prueba out-a";
  rows[13][0].events.reverse();
  assert.deepEqual(await play(rows), summary);
  assert.throws(() => inventoryReadiness({job_id:"test"}).next(), {code:"FORBIDDEN"});
});

for (const [code, corrupt] of [
  ["ROLE_NOT_ENFORCED", r => r[1][0].status = "ok"],
  ["SKU_NOT_UNIQUE", r => r[2][1].status = "ok"],
  ["DUPLICATE_INPUT", r => r[5][1].id = "extra"],
  ["KEY_REUSED", r => r[6][0].status = "ok"],
  ["NON_ATOMIC_OUTPUT", r => r[8][0].status = "ok"],
  ["INVALID_MOVEMENT_ID", r => r[8][1].id = "m1"],
  ["DUPLICATE_OUTPUT", r => r[10][0].id = "extra"],
  ["UNDERFLOW", r => r[11][0].status = "ok"],
  ["INVALID_STOCK", r => r[12][0].units = -1],
  ["INVALID_AUDIT", r => r[13][0].events.pop()],
  ["INVALID_AUDIT", r => r[13][0].events[0].actor = "admin"],
  ["INVALID_AUDIT", r => r[13][0].events[1].quantity = 8],
]) {
  test("rechaza evidencia sintética incorrecta · " + code, async () => {
    const rows = fixture();
    corrupt(rows);
    await assert.rejects(play(rows), { code });
  });
}
