// Proceso /ops con WebAuthn habilitado en un entorno de prueba aislado (autenticador simulado).
import test from "node:test";
import assert from "node:assert/strict";
import { Server, request } from "node:http";
import { once } from "node:events";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { newToken } from "../../server/auth.mjs";
import { Coordinator } from "../../core/index.mjs";
import { digest } from "../../core/policy.mjs";
import { authenticator, RP } from "./authenticator.mjs";

const host = RP.id;
const review = {
  kind: "review",
  revision: "a".repeat(40),
  workspace: "local",
  risk: "elevated",
  paths: ["test"],
  dependencies: [],
  timeoutMs: 180000,
  retries: 0,
};
const policy = { approvers: ["operator"], tasks: { review }, windowMs: 60000, maxCalls: 1, maxPending: 1 };

async function start(t, env) {
  const dir = mkdtempSync(join(tmpdir(), "nac-ops-webauthn-"));
  const dbPath = join(dir, "jobs.db");
  const core = new Coordinator({ dbPath, projects: { demo: policy } });
  const { job_id } = core.request(
    { id: "sender", grants: { demo: ["submit_job"] } },
    "submit_job",
    { project: "demo", task_id: "review", idempotency_key: "one" },
  );
  core.close();
  const config = join(dir, "ops.json");
  writeFileSync(
    config,
    JSON.stringify({
      schemaVersion: 1,
      dbPath,
      http: { port: 0, publicUrl: RP.origin + "/mcp", allowedHosts: [host] },
      projects: { demo: policy },
      clients: [
        {
          id: "sender",
          human: false,
          auth: { type: "token", sha256: newToken().sha256 },
          grants: { demo: ["submit_job"] },
        },
      ],
    }),
    { mode: 0o600 },
  );
  const device = authenticator();
  const waConfig = join(dir, "webauthn.json");
  writeFileSync(
    waConfig,
    JSON.stringify({
      rpId: RP.id,
      origin: RP.origin,
      store: join(dir, "approvals.db"),
      credentials: [
        { id: device.id, approver: "operator", publicKey: device.spki, alg: device.alg },
        // Un cliente MCP nunca puede aprobar aunque tenga una credencial instalada.
        { id: authenticator().id, approver: "sender", publicKey: device.spki, alg: device.alg },
      ],
    }),
    { mode: 0o600 },
  );
  const overrides = {
    NAC_CONFIG: config,
    NAC_PROJECT: "demo",
    NAC_WORKER_HASH: newToken().sha256,
    NAC_TOUCH_BINDINGS: JSON.stringify({ review: digest("binding") }),
    NAC_WEBAUTHN_CONFIG: waConfig,
    ...env,
  };
  const before = { ...process.env };
  Object.assign(process.env, overrides);
  const listen = Server.prototype.listen;
  let server;
  const mock = t.mock.method(Server.prototype, "listen", function () {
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
  // Instancia nueva del módulo por prueba.
  await import("../../bin/nac-ops.mjs?" + Math.random());
  mock.mock.restore();
  if (!server.listening) await once(server, "listening");
  const call = (method, path, body, headers = {}) =>
    new Promise((resolve, reject) => {
      const req = request(
        {
          host: "127.0.0.1",
          port: server.address().port,
          path,
          method,
          headers: { host, "x-nac-project": "demo", ...headers },
        },
        (res) => {
          let raw = "";
          res.setEncoding("utf8");
          res.on("data", (c) => (raw += c));
          res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, raw }));
        },
      );
      req.on("error", reject);
      req.end(body === undefined ? undefined : JSON.stringify(body));
    });
  return { call, job_id, device };
}

test("/ops con WebAuthn: página, opciones, aprobación única y rutas cerradas", async (t) => {
  const { call, job_id, device } = await start(t, {
    NAC_CONTROL_ENABLED: "1",
    NAC_APPROVAL_METHODS: "webauthn",
  });
  const origin = { origin: RP.origin };
  const page = await call("GET", "/ops/approve");
  assert.equal(page.status, 200);
  assert.match(page.headers["content-security-policy"], /default-src 'none'.*script-src 'sha256-/);
  assert.match(page.headers["content-security-policy"], /frame-ancestors 'none'/);
  assert.match(page.raw, /navigator\.credentials\.get/);
  assert.equal((await call("GET", "/ops/enroll")).status, 403);
  // Touch ID no configurado: su ruta sigue cerrada.
  assert.equal((await call("POST", "/ops/control", {})).status, 404);

  const ask = { operation: "approve_job", job_id };
  // Sin Origin del mismo sitio, con cookies o con credenciales: rechazado.
  assert.equal((await call("POST", "/ops/webauthn/options", ask)).status, 403);
  assert.equal((await call("POST", "/ops/webauthn/options", ask, { origin: "https://evil.example.invalid" })).status, 403);
  assert.equal((await call("POST", "/ops/webauthn/options", ask, { ...origin, cookie: "a=b" })).status, 403);
  assert.equal((await call("POST", "/ops/webauthn/options", { ...ask, extra: 1 }, origin)).status, 403);

  const options = await call("POST", "/ops/webauthn/options", ask, origin);
  assert.equal(options.status, 200);
  const d = JSON.parse(options.raw);
  assert.equal(d.status, "pending_approval");
  assert.equal(d.task_id, "review");
  assert.equal(d.revision, review.revision);
  assert.equal(d.rpId, RP.id);
  assert.deepEqual(d.credentials, [device.id]);

  const signed = {
    host: d.host,
    project: d.project,
    operation: d.operation,
    job_id: d.job_id,
    task_id: d.task_id,
    policy: d.policy,
    binding: d.binding,
    revision: d.revision,
    at: d.at,
  };
  const body = { operation: "approve_job", job_id, at: d.at, evidence: "", assertion: device.assert(signed) };
  const ok = await call("POST", "/ops/webauthn/approve", body, origin);
  assert.equal(ok.status, 200);
  assert.equal(JSON.parse(ok.raw).status, "queued");
  assert.equal((await call("POST", "/ops/webauthn/approve", body, origin)).status, 403);
  const uv = { ...body, at: Date.now() };
  uv.assertion = device.assert({ ...signed, at: uv.at }, { uv: false });
  assert.equal((await call("POST", "/ops/webauthn/approve", uv, origin)).status, 403);
});

test("/ops con NAC_APPROVAL_METHODS=touch: WebAuthn cerrado aunque exista configuración", async (t) => {
  const { call } = await start(t, { NAC_CONTROL_ENABLED: "1", NAC_APPROVAL_METHODS: "touch" });
  assert.equal((await call("GET", "/ops/approve")).status, 403);
});

test("/ops con el control desactivado: sin página ni rutas WebAuthn aunque exista configuración", async (t) => {
  const { call, job_id } = await start(t, { NAC_APPROVAL_METHODS: "webauthn" });
  assert.equal((await call("GET", "/ops/approve")).status, 403);
  assert.equal(
    (await call("POST", "/ops/webauthn/options", { operation: "approve_job", job_id }, { origin: RP.origin })).status,
    404,
  );
  assert.equal((await call("POST", "/ops/control", {})).status, 404);
});
