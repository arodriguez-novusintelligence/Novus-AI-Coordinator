import test from "node:test";
import assert from "node:assert/strict";
import { Server, request } from "node:http";
import { once } from "node:events";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHash, randomBytes, generateKeyPairSync } from "node:crypto";
import { newToken } from "../../server/auth.mjs";

test("HTTP local aislado: un antiguo token humano no da control y el tráfico anónimo no consume cuota", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "nac-ops-test-"));
  const reader = newToken(),
    legacy = newToken();
  const config = join(dir, "ops.json");
  const host = "dev.example.invalid";
  writeFileSync(
    config,
    JSON.stringify({
      schemaVersion: 1,
      dbPath: join(dir, "test.db"),
      http: {
        port: 0,
        publicUrl: "https://" + host + "/mcp",
        allowedHosts: [host],
      },
      projects: {
        web: {
          approvers: [],
          tasks: {},
          windowMs: 60000,
          maxCalls: 1,
          maxPending: 1,
        },
        demo: {
          approvers: ["operator"],
          tasks: {},
          windowMs: 60000,
          maxCalls: 1,
          maxPending: 1,
        },
      },
      clients: [
        {
          id: "reader",
          human: false,
          auth: { type: "token", sha256: reader.sha256 },
          grants: {
            demo: ["list_projects", "list_jobs", "get_usage", "list_tasks"],
          },
        },
        {
          id: "legacy",
          human: true,
          auth: { type: "token", sha256: legacy.sha256 },
          grants: { demo: ["approve_job"] },
        },
      ],
    }),
    { mode: 0o600 },
  );
  const worker = randomBytes(32).toString("base64url");
  const overrides = {
    NAC_CONFIG: config,
    NAC_PROJECT: "demo",
    NAC_WORKER_HASH: createHash("sha256").update(worker).digest("hex"),
    NAC_CONTROL_ENABLED: "1",
    NAC_TOUCH_ACTOR: "operator",
    NAC_TOUCH_BINDINGS: "{}",
    NAC_TOUCH_PUBLIC: generateKeyPairSync("ec", { namedCurve: "prime256v1" })
      .publicKey.export({ type: "spki", format: "der" })
      .toString("base64"),
  };
  const before = { ...process.env };
  Object.assign(process.env, overrides);
  const listen = Server.prototype.listen;
  let server;
  t.mock.method(Server.prototype, "listen", function () {
    server = this;
    return listen.call(this, 0, "127.0.0.1");
  });
  t.after(async () => {
    for (const key of Object.keys(overrides))
      if (before[key] === undefined) delete process.env[key];
      else process.env[key] = before[key];
    if (server) await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });
  await import("../../bin/nac-ops.mjs");
  if (!server.listening) await once(server, "listening");
  const post = (path, token, project, payload = {}) =>
    new Promise((resolve, reject) => {
      const headers = { host };
      if (project) headers["x-nac-project"] = project;
      if (token) headers.authorization = "Bearer " + token;
      const req = request(
        {
          host: "127.0.0.1",
          port: server.address().port,
          path,
          method: "POST",
          headers,
        },
        (res) => {
          res.resume();
          resolve(res.statusCode);
        },
      );
      req.on("error", reject);
      req.end(JSON.stringify(payload));
    });
  assert.equal(await post("/ops/control", legacy.token), 403);
  assert.equal(await post("/ops/control"), 403);
  for (let i = 0; i < 61; i++) assert.equal(await post("/ops/status"), 401);
  assert.equal(await post("/ops/status", reader.token), 200);
  assert.equal(await post("/ops/status", reader.token, "web"), 401);
  assert.equal(await post("/ops/control", legacy.token, "web"), 404);
  assert.equal(await post("/ops/worker", reader.token, "web"), 401);
  const inspect = { op: "inspect", catalog: createHash("sha256").update("{}").digest("hex") };
  assert.equal(await post("/ops/worker", worker, "demo", inspect), 200);
  assert.equal(await post("/ops/worker", worker, "demo", {
    op: "heartbeat", ticket: "absent", job_id: "absent",
  }), 200);
  assert.equal(await post("/ops/worker", worker, "web", inspect), 401);
  assert.equal(await post("/ops/worker", reader.token, "demo", inspect), 401);
  assert.equal(await post("/ops/worker", worker, "demo", { ...inspect, op: "standby" }), 200);
  assert.equal(await post("/ops/worker", worker, "demo", { ...inspect, op: "standby", catalog: "x" }), 400);
});
