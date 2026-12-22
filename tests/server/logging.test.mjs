// Los logs del servidor registran códigos estables, nunca el mensaje de un error interno.
import test from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createHttpServer } from "../../server/http.mjs";
import { errorKind } from "../../server/log.mjs";
import { CoordinatorError } from "../../core/index.mjs";

const SECRET = "dato-sensible-de-la-peticion";

test("errorKind devuelve códigos o clases, nunca el mensaje", () => {
  assert.equal(errorKind(new CoordinatorError("FORBIDDEN")), "FORBIDDEN");
  assert.equal(errorKind(Object.assign(new Error(SECRET), { code: "ERR_SOCKET_CLOSED" })), "ERR_SOCKET_CLOSED");
  assert.equal(errorKind(new TypeError(SECRET)), "TypeError");
  assert.equal(errorKind(Object.assign(new Error(SECRET), { code: SECRET })), "Error");
  assert.equal(errorKind(SECRET), "UNKNOWN");
  assert.equal(errorKind(null), "UNKNOWN");
});

test("un fallo interno del núcleo se registra como INTERNAL sin su mensaje", async (t) => {
  const events = [];
  const config = {
    projects: { alpha: { tasks: {} } },
    http: {
      allowedHosts: [],
      allowedOrigins: [],
      maxBodyBytes: 65536,
      rateLimit: { windowMs: 60000, max: 50 },
      authFailureLimit: { windowMs: 60000, max: 5 },
    },
  };
  const core = {
    request() {
      throw new Error(SECRET);
    },
  };
  const actor = { id: "test-actor", human: false, grants: { alpha: ["list_projects"] } };
  const server = createHttpServer({ config, core, authenticate: async () => actor, log: (e) => events.push(e) });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  config.http.allowedHosts.push(`127.0.0.1:${port}`);
  const client = new Client({ name: "nac-test", version: "1.0.0" });
  t.after(async () => {
    await client.close().catch(() => {});
    await new Promise((r) => server.close(r));
  });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
      requestInit: { headers: { authorization: "Bearer cualquiera-para-el-doble-de-prueba" } },
    }),
  );
  const r = await client.callTool({ name: "list_projects", arguments: {} });
  assert.equal(r.isError, true);
  assert.deepEqual(JSON.parse(r.content[0].text), { error: "INTERNAL" });
  const entry = events.find((e) => e.event === "tool");
  assert.deepEqual(entry, { event: "tool", actor: "test-actor", tool: "list_projects", ok: false, code: "INTERNAL", error: "Error" });
  assert.ok(!JSON.stringify(events).includes(SECRET));
});
