import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { inventoryReadiness, checkInventoryContract } from "../../core/readiness-inventory.mjs";

const source = process.env.NAC_INVENTORY_SPEC ?? "pilots/inventory";
if (process.env.NAC_INVENTORY_SPEC || existsSync(source)) {
  test("compatibilidad del escenario con OpenAPI y el DAG del piloto", () => {
    const load = name => JSON.parse(readFileSync(join(source,name + ".json"),"utf8"));
    const api = load("openapi"), plan = load("plan");
    checkInventoryContract(api,plan);
    api.paths["/audit-events"].get.security.push({cognitoJwt:["operator"]});
    assert.throws(() => checkInventoryContract(api,plan), {code:"CONTRACT_MISMATCH"});
    plan.tasks = [];
    assert.throws(() => checkInventoryContract(load("openapi"),plan), {code:"CONTRACT_MISMATCH"});
  });
}

// Respuestas sintéticas proyectadas a los campos que comprueba el escenario.
function fixture() {
  const productId = "01ABCDEFGHJKMNPQRSTVWXYZ00";
  const sku = "TEST-001", at = "2025-01-01T10:00:00Z";
  const error = (status,code) => ({status,body:{status,code}});
  const stock = quantity => ({status:200,body:{productId,sku,quantity,status:quantity ? "ok" : "out"}});
  const page = items => ({status:200,body:{items:structuredClone(items),nextCursor:null}});
  const records = Array.from({length:11},(_,i) => ({
    productId, sku, movementId:String(i+1).padStart(26,"0"), userId:"test-operator", userRole:"operator",
    type:i ? "OUT" : "IN", reason:i ? "sale" : "purchase", quantity:i ? 1 : 10,
    quantityBefore:i ? 11-i : 0, quantityAfter:10-i, occurredAt:at, recordedAt:at,
  }));
  const events = records.map((m,i) => ({
    entityId:m.movementId,entityType:"movement",eventId:String(i+20).padStart(26,"0"),
    action:"movement.recorded", actor:m.userId, actorRole:m.userRole, requestId:"req-"+i,at,
  }));
  const replay = i => ({status:201,body:structuredClone(records[i]),headers:{"Idempotent-Replayed":true}});
  const conflict = () => error(409,"INSUFFICIENT_STOCK");
  const forbidden = () => error(403,"FORBIDDEN");
  return [
    [{status:401},forbidden()],
    [{status:201,body:stock(0).body},error(409,"SKU_CONFLICT")],
    [stock(0)],
    [{status:401},error(400,"IDEMPOTENCY_KEY_REQUIRED")],
    [{status:201,body:records[0]}, replay(0)],
    [error(422,"IDEMPOTENCY_KEY_REUSED")],
    [stock(10)],
    [...records.slice(1).map(body => ({status:201,body})),...Array.from({length:10},conflict)],
    [replay(1)],
    [conflict()],
    [stock(0)],
    [page(records),page(events),forbidden()],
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
    if (index === 4) assert.deepEqual(started[0], started[1]);
    if (index === 7) {
      assert.equal(new Set(started.map(r => r.headers["Idempotency-Key"])).size,20);
      assert.ok(started.every(r => r.body.quantity === 1 && r.body.type === "OUT"));
    }
    step = scenario.next(replies);
  }
  assert.equal(step.done, true);
  return step.value;
}

test("el arnés admite distintos ganadores y conflictos reintentables sin acreditar un job", async () => {
  const rows = fixture();
  const summary = await play(rows);
  assert.deepEqual(summary, { scope:"scenario_only", execution_authorized:false, batches_complete:true });
  rows[1].reverse();
  rows[4].reverse();
  rows[7].unshift(rows[7].pop());
  rows[7][0].body = {status:409,code:"CONCURRENT_UPDATE",retryable:true};
  rows[11][0].body.items.reverse();
  assert.deepEqual(await play(rows), summary);
  assert.throws(() => inventoryReadiness({job_id:"test"}).next(), {code:"FORBIDDEN"});
});

for (const [code, corrupt] of [
  ["ROLE_NOT_ENFORCED", r => r[0][1].status = 201],
  ["SKU_NOT_UNIQUE", r => r[1][1].status = 201],
  ["KEY_REQUIRED", r => r[3][1].status = 201],
  ["DUPLICATE_INPUT", r => r[4][1].headers = {}],
  ["KEY_REUSED", r => r[5][0].status = 409],
  ["NON_ATOMIC_OUTPUT", r => r[7][10].status = 201],
  ["NON_ATOMIC_OUTPUT", r => r[7][10].body.code = "CONCURRENT_UPDATE"],
  ["INVALID_MOVEMENT", r => r[7][9].body.quantityAfter = -1],
  ["DUPLICATE_OUTPUT", r => r[8][0].body.movementId = "extra"],
  ["UNDERFLOW", r => r[9][0].status = 201],
  ["INVALID_STOCK", r => r[10][0].body.quantity = -1],
  ["INVALID_AUDIT", r => r[11][1].body.items.pop()],
  ["INVALID_AUDIT", r => r[11][1].body.items[0].actor = "admin"],
  ["INVALID_AUDIT", r => r[11][0].body.items[1].quantity = 8],
  ["ROLE_NOT_ENFORCED", r => r[11][2].status = 200],
]) {
  test("rechaza evidencia sintética incorrecta · " + code, async () => {
    const rows = fixture();
    corrupt(rows);
    await assert.rejects(play(rows), { code });
  });
}
