// Generador puro, sin transporte ni credenciales. Nombres de operación de OpenAPI.
import { check, object } from "./policy.mjs";

const specs = [
  ["post", "/products", "createProduct", [201,401,403,409], ["admin"]],
  ["get", "/products/{productId}", "getProduct", [200], ["admin","operator"]],
  ["post", "/movements", "createMovement", [201,400,401,409,422], ["admin","operator"]],
  ["get", "/products/{productId}/movements", "listProductMovements", [200], ["admin","operator"]],
  ["get", "/audit-events", "listAuditEvents", [200,403], ["admin"]],
];
export function checkInventoryContract(api, plan) {
  function requireMatch(value) { check(value, "CONTRACT_MISMATCH"); }
  for (const [method, path, id, statuses, roles] of specs) {
    const op = api.paths[path]?.[method];
    requireMatch(op?.operationId === id && statuses.every(code => op.responses[code]));
    requireMatch(op.security.length === roles.length && roles.every(role =>
      op.security.some(rule => Object.keys(rule).length === 1 &&
        rule.cognitoJwt?.length === 1 && rule.cognitoJwt[0] === role)));
    requireMatch(plan.api.some(line => line.startsWith(method.toUpperCase()+" "+path+" · "+id+" ·")));
  }
  const movement = api.paths["/movements"].post;
  requireMatch(movement.parameters.some(p => p.$ref === "#/components/parameters/IdempotencyKey") &&
    api.components.parameters.IdempotencyKey.required &&
    movement.responses[201].headers["Idempotent-Replayed"]);
  const s = api.components.schemas;
  for (const [name, keys] of Object.entries({
    ProductCreate: ["sku","name","category","unit","minStock"],
    MovementCreate: ["productId","type","quantity","reason"],
    Movement: ["movementId","quantityBefore","quantityAfter","userId","userRole","recordedAt","occurredAt"],
    AuditEvent: ["eventId","entityId","entityType","actor","actorRole","action","at","requestId"],
  })) requireMatch(keys.every(key => s[name].required.includes(key)));
  requireMatch(["SKU_CONFLICT","INSUFFICIENT_STOCK","CONCURRENT_UPDATE","IDEMPOTENCY_KEY_REUSED",
    "IDEMPOTENCY_KEY_REQUIRED","FORBIDDEN"].every(code => s.Problem.properties.code.enum.includes(code)));
  requireMatch(plan.tasks.some(t => t.task_id === "inv-15-e2e-concurrency" &&
    t.depends_on.includes("inv-08-api-movements")));
  requireMatch(plan.acceptance.some(line => line.includes("CA-CON-01") && line.includes("20 salidas paralelas de 1 sobre stock 10")));
}

const sku = "TEST-001";
const create = (actor, value = sku) => ({ op:"createProduct", actor,
  body:{ sku:value, name:"Artículo de prueba", category:"Ejemplo", unit:"unit", minStock:2 } });
const ulid = value => typeof value === "string" && /^[0-9A-HJKMNP-TV-Z]{26}$/.test(value);
const date = value => typeof value === "string" && Number.isFinite(Date.parse(value));
const error = (r, status, code) => r.status === status && r.body?.code === code && r.body.status === status;

function* batch(...requests) {
  const values = yield structuredClone(requests);
  check(Array.isArray(values) && values.length === requests.length && values.every(object), "INVALID_BATCH");
  return values;
}

function* stock(productId, expected) {
  const [r] = yield* batch({ op:"getProduct", actor:"admin", productId });
  check(r.status === 200 && r.body?.productId === productId && r.body.sku === sku &&
    r.body.quantity === expected && r.body.status === (expected ? "ok" : "out"), "INVALID_STOCK");
}

function validateMovement(r, request) {
  const m = r.body, p = request.body;
  check(r.status === 201 && ulid(m?.movementId) && m.productId === p.productId &&
    m.sku === sku && m.type === p.type && m.quantity === p.quantity && m.reason === p.reason &&
    m.userId === "test-operator" && m.userRole === "operator" &&
    date(m.occurredAt) && date(m.recordedAt) &&
    Number.isSafeInteger(m.quantityBefore) && m.quantityBefore >= 0 &&
    m.quantityAfter === m.quantityBefore + (p.type === "IN" ? p.quantity : -p.quantity) &&
    m.quantityAfter >= 0, "INVALID_MOVEMENT");
}

export function* inventoryReadiness() {
  check(arguments.length === 0, "FORBIDDEN");
  const [anon, denied] = yield* batch(create("guest"), create("operator"));
  check(anon.status === 401 && error(denied,403,"FORBIDDEN"), "ROLE_NOT_ENFORCED");
  const created = yield* batch(create("admin"), create("admin",sku.toLowerCase()));
  const product = created.find(r => r.status === 201)?.body;
  check(ulid(product?.productId) && product.quantity === 0 && product.sku === sku &&
    created.some(r => error(r,409,"SKU_CONFLICT")), "SKU_NOT_UNIQUE");
  const { productId } = product;
  yield* stock(productId, 0);
  const move = (key,type,quantity) => ({
    op:"createMovement", actor:"operator", headers:{"Idempotency-Key":"sample-movement-"+key},
    body:{productId,type,quantity,reason:type === "IN" ? "purchase" : "sale"},
  });
  const incoming = move("in","IN",10);
  const [guest, missing] = yield* batch({...incoming,actor:"guest"}, {...incoming,headers:{}});
  check(guest.status === 401, "ROLE_NOT_ENFORCED");
  check(error(missing,400,"IDEMPOTENCY_KEY_REQUIRED") || error(missing,400,"VALIDATION_ERROR"), "KEY_REQUIRED");
  const pair = yield* batch(incoming, structuredClone(incoming));
  const first = pair[0].body;
  for (const r of pair) validateMovement(r,incoming);
  check(pair.filter(r => r.headers?.["Idempotent-Replayed"] === true).length === 1 &&
    first.quantityBefore === 0 && first.movementId === pair[1].body.movementId, "DUPLICATE_INPUT");
  const [conflict] = yield* batch(move("in","IN",11));
  check(error(conflict,422,"IDEMPOTENCY_KEY_REUSED"), "KEY_REUSED");
  yield* stock(productId,10);

  const requests = Array.from({length:20},(_,i) => move(i,"OUT",1));
  const results = yield* batch(...requests);
  const accepted = results.filter(r => r.status === 201);
  check(accepted.length === 10 && results.every(r => r.status === 201 ||
    error(r,409,"INSUFFICIENT_STOCK") || (error(r,409,"CONCURRENT_UPDATE") && r.body.retryable === true)),
    "NON_ATOMIC_OUTPUT");
  for (const r of accepted) validateMovement(r,requests[0]);
  const records = [first, ...accepted.map(r => r.body)];
  check(new Set(records.map(m => m.movementId)).size === 11 &&
    accepted.map(r => r.body.quantityAfter).sort((a,b) => a-b).every((n,i) => n === i), "NON_ATOMIC_OUTPUT");
  const winner = requests[results.indexOf(accepted[0])];
  const [retry] = yield* batch(winner);
  check(retry.status === 201 && retry.body?.movementId === accepted[0].body.movementId &&
    retry.headers?.["Idempotent-Replayed"] === true, "DUPLICATE_OUTPUT");
  const [underflow] = yield* batch(move("underflow","OUT",1));
  check(error(underflow,409,"INSUFFICIENT_STOCK"), "UNDERFLOW");
  yield* stock(productId,0);

  const audit = {op:"listAuditEvents",actor:"admin",query:{entityType:"movement",limit:100}};
  const [history, events, unauthorized] = yield* batch(
    {op:"listProductMovements",actor:"operator",productId,query:{limit:100}},
    audit, {...audit,actor:"operator"});
  check(error(unauthorized,403,"FORBIDDEN"), "ROLE_NOT_ENFORCED");
  for (const page of [history,events])
    check(page.status === 200 && page.body?.nextCursor === null && Array.isArray(page.body.items) &&
      page.body.items.length === records.length, "INVALID_AUDIT");
  const ids = new Set();
  for (const m of records) {
    const row = history.body.items.find(item => item.movementId === m.movementId);
    const e = events.body.items.find(item => item.entityId === m.movementId);
    check(row && Object.keys(m).every(key => m[key] === row[key]) &&
      ulid(e?.eventId) && !ids.has(e.eventId) && e.entityType === "movement" &&
      e.action === "movement.recorded" && e.actor === m.userId && e.actorRole === m.userRole &&
      typeof e.requestId === "string" && e.requestId.length > 0 && date(e.at), "INVALID_AUDIT");
    ids.add(e.eventId);
  }
  return { scope:"scenario_only", execution_authorized:false, batches_complete:true };
}
