// Escenario de aceptación sin transporte. Cada yield describe un lote de solicitudes.
// La ejecución real queda fuera de este módulo, incluso si se aporta un identificador de job.
import { check, identifier, object } from "./policy.mjs";

const sku = "TEST-001";
const product = {
  sku, name: "Artículo de prueba", category: "Ejemplo", unit: "unidad", minimum: 2,
};
const create = (actor, key) => ({ op: "create", actor, key, ...product });
const move = (actor, key, direction, quantity) => ({
  op: "move", actor, key, sku, direction, quantity, reason: "Prueba " + key,
});

function* batch(...requests) {
  const values = yield requests.map(r => Object.freeze(r));
  check(Array.isArray(values) && values.length === requests.length && values.every(object), "INVALID_BATCH");
  return values;
}

function* stock(expected) {
  const [result] = yield* batch({ op: "stock", actor: "admin", sku });
  check(result.status === "ok" && Number.isSafeInteger(result.units) &&
    result.units >= 0 && result.units === expected, "INVALID_STOCK");
}

function* forbidden(request, expected) {
  const [result] = yield* batch(request);
  check(result.status === expected, "ROLE_NOT_ENFORCED");
}

export function* inventoryReadiness() {
  check(arguments.length === 0, "FORBIDDEN");
  yield* forbidden(create("guest", "anon"), "unauthenticated");
  yield* forbidden(create("operator", "deny"), "forbidden");

  const created = yield* batch(create("admin", "create-a"), create("admin", "create-b"));
  check(created.filter(r => r.status === "ok").length === 1 &&
    created.filter(r => r.status === "sku_exists").length === 1, "SKU_NOT_UNIQUE");
  yield* stock(0);

  const incoming = move("operator", "in", "in", 5);
  yield* forbidden(move("guest", "anon-in", "in", 5), "unauthenticated");
  const [first, duplicate] = yield* batch(incoming, { ...incoming });
  check(first.status === "ok" && duplicate.status === "ok" &&
    identifier(first.id) && duplicate.id === first.id, "DUPLICATE_INPUT");
  const [conflict] = yield* batch({ ...incoming, quantity: 6 });
  check(conflict.status === "idempotency_mismatch", "KEY_REUSED");
  yield* stock(5);

  const requests = ["out-a", "out-b"].map(key => move("operator", key, "out", 4));
  const results = yield* batch(...requests);
  const win = results.findIndex(r => r.status === "ok");
  check(win >= 0 && results[1 - win].status === "insufficient_stock", "NON_ATOMIC_OUTPUT");
  const winner = requests[win];
  const id = results[win].id;
  check(identifier(id) && id !== first.id, "INVALID_MOVEMENT_ID");
  yield* stock(1);
  const [retry] = yield* batch(winner);
  check(retry.status === "ok" && retry.id === id, "DUPLICATE_OUTPUT");
  const [denied] = yield* batch(move("admin", "underflow", "out", 2));
  check(denied.status === "insufficient_stock", "UNDERFLOW");
  yield* stock(1);

  const [history] = yield* batch({ op: "history", actor: "admin", sku });
  check(history.status === "ok" && Array.isArray(history.events) &&
    history.events.length === 2, "INVALID_AUDIT");
  for (const [request, expectedId] of [[incoming, first.id], [winner, id]]) {
    const row = history.events.find(e => object(e) && e.id === expectedId);
    check(row && row.sku === sku && row.actor === request.actor &&
      row.reason === request.reason && row.direction === request.direction &&
      row.quantity === request.quantity && typeof row.at === "string" &&
      Number.isFinite(Date.parse(row.at)), "INVALID_AUDIT");
  }
  return { scope: "scenario_only", execution_authorized: false, batches_complete: true };
}
