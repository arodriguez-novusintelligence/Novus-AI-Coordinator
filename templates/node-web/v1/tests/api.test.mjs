import { test } from "node:test";
import assert from "node:assert/strict";
import { handler, roleOf } from "../api/index.mjs";
import { readFileSync } from "node:fs";
test("los grupos autorizados requieren coincidencia completa", () => {
  assert.equal(roleOf("other-admin"), null);
  assert.equal(roleOf("[operator admin]"), "admin");
  assert.equal(roleOf("operator"), "operator");
});
test("el adaptador Lambda respeta contrato y permisos", async () => {
  const { paths } = JSON.parse(readFileSync("api/openapi.json"));
  for (const route of Object.keys(paths)) {
    const result = await handler({routeKey: "GET " + route, headers: {authorization:"Bearer test"}});
    assert.equal(result.statusCode, paths[route].get.security ? 401 : 200);
  }
  const jwt = {claims:{sub:"example", token_use:"access", "cognito:groups":"[operator]"}, scopes:[]};
  const get = () => handler({routeKey:"GET /api/me",requestContext:{authorizer:{jwt}}});
  assert.equal((await get()).statusCode, 403);
  jwt.scopes.push("app/read");
  assert.deepEqual(JSON.parse((await get()).body), {subject:"example",role:"operator"});
  jwt.claims.token_use = "id";
  assert.equal((await get()).statusCode, 401);
});
