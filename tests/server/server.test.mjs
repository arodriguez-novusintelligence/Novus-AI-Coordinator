// Pruebas del servidor MCP con un cliente MCP estándar sobre HTTP real (puerto efímero).
// Identidades, tokens, claves y proyectos son ficticios y locales a la prueba.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request as httpRequest } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { SignJWT, exportJWK, generateKeyPair, createLocalJWKSet } from "jose";
import { Coordinator } from "../../core/index.mjs";
import { validateConfig, ConfigError } from "../../server/config.mjs";
import { createAuthenticator, newToken } from "../../server/auth.mjs";
import { createHttpServer } from "../../server/http.mjs";
import { TOOLS } from "../../server/tools.mjs";

const READ = ["list_projects", "list_tasks", "list_jobs", "get_job", "get_job_evidence", "get_usage"];
const task = { kind: "review", risk: "ordinary", revision: "r1", timeoutMs: 60000, retries: 0, paths: ["docs"], workspace: "w1", dependencies: [] };
const projects = {
  alpha: { approvers: ["test-approver"], windowMs: 60000, maxCalls: 10, maxPending: 10, tasks: { leer: task, revisar: { ...task, workspace: "w2", paths: ["src"] } } },
  beta: { approvers: ["test-approver"], windowMs: 60000, maxCalls: 10, maxPending: 10, tasks: { leer: task } },
};
const ISSUER = "https://auth.example.test/";
const AUDIENCE = "https://nac.example.test/mcp";

async function setup(t, overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), "nac-server-"));
  const operator = newToken();
  const reader = newToken();
  const other = newToken();
  const { publicKey, privateKey } = await generateKeyPair("ES256");
  const jwks = createLocalJWKSet({ keys: [{ ...(await exportJWK(publicKey)), alg: "ES256", kid: "k1" }] });
  const config = validateConfig({
    schemaVersion: 1,
    dbPath: join(dir, "nac.db"),
    http: {
      port: 0,
      publicUrl: "https://nac.example.test",
      allowedHosts: ["placeholder"],
      rateLimit: { windowMs: 60000, max: 50 },
      authFailureLimit: { windowMs: 60000, max: 5 },
      ...overrides.http,
    },
    oauth: { issuer: ISSUER, audience: AUDIENCE, jwksUrl: "https://auth.example.test/jwks", requiredScope: "nac" },
    clients: [
      { id: "test-operator", human: true, auth: { type: "token", sha256: operator.sha256 }, grants: { alpha: [...READ, "submit_job", "cancel_job"] } },
      { id: "test-reader", human: false, auth: { type: "token", sha256: reader.sha256 }, grants: { alpha: READ } },
      { id: "test-beta", human: false, auth: { type: "token", sha256: other.sha256 }, grants: { beta: READ } },
      { id: "test-chatgpt", human: false, auth: { type: "oauth", subject: "user-123" }, grants: { alpha: READ } },
      {
        id: "test-chatgpt-envio",
        human: false,
        auth: { type: "oauth", subject: "user-123", clientId: "conector-envio" },
        grants: { alpha: ["submit_job"] },
        tasks: { alpha: ["leer"] },
      },
    ],
    projects,
  });
  const core = new Coordinator({ dbPath: config.dbPath, projects, adapter: { execute: async () => ({ status: "ok" }) }, verify: async () => true });
  const events = [];
  const server = createHttpServer({ config, core, authenticate: createAuthenticator(config, { jwks }), log: (e) => events.push(e) });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  config.http.allowedHosts.splice(0, 1, `127.0.0.1:${port}`);
  const url = new URL(`http://127.0.0.1:${port}/mcp`);
  const clients = [];
  t.after(async () => {
    for (const c of clients) await c.close().catch(() => {});
    await new Promise((r) => server.close(r));
    core.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const connect = async (token) => {
    const c = new Client({ name: "nac-test", version: "1.0.0" });
    await c.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    clients.push(c);
    return c;
  };
  const jwt = (claims = {}, opts = {}) =>
    new SignJWT({ scope: "nac", ...claims })
      .setProtectedHeader({ alg: "ES256", kid: "k1" })
      .setIssuer(opts.issuer ?? ISSUER)
      .setAudience(opts.audience ?? AUDIENCE)
      .setSubject(opts.subject ?? "user-123")
      .setIssuedAt()
      .setExpirationTime(opts.exp ?? "5m")
      .sign(privateKey);
  const raw = (headers = {}, body = { jsonrpc: "2.0", id: 1, method: "tools/list" }, method = "POST") =>
    fetch(url, {
      method,
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
      body: method === "POST" ? (typeof body === "string" ? body : JSON.stringify(body)) : undefined,
    });
  return { tokens: { operator: operator.token, reader: reader.token, other: other.token }, connect, jwt, raw, events, port };
}
const call = async (c, name, args = {}) => {
  const r = await c.callTool({ name, arguments: args });
  return { error: !!r.isError, data: JSON.parse(r.content[0].text) };
};

test("descubre las herramientas del contrato v1 y no expone aprobación ni resolución", async (t) => {
  const { connect, tokens } = await setup(t);
  const op = await connect(tokens.operator);
  const names = (await op.listTools()).tools.map((x) => x.name).sort();
  assert.deepEqual(names, Object.keys(TOOLS).sort());
  for (const banned of ["approve_job", "revoke_job", "resolve_job"]) assert.ok(!names.includes(banned));
  const tools = (await op.listTools()).tools;
  assert.equal(tools.find((x) => x.name === "list_jobs").annotations.readOnlyHint, true);
  assert.equal(tools.find((x) => x.name === "submit_job").annotations.readOnlyHint, false);
});

test("el catálogo solo anuncia las herramientas permitidas al cliente", async (t) => {
  const { connect, tokens } = await setup(t);
  const reader = await connect(tokens.reader);
  const names = (await reader.listTools()).tools.map((x) => x.name).sort();
  assert.deepEqual(names, [...READ].sort());
  const r = await reader.callTool({ name: "submit_job", arguments: { project: "alpha", task_id: "leer", idempotency_key: "k1" } });
  assert.equal(r.isError, true);
});

test("sin credencial o con credencial inválida responde 401 con desafío OAuth", async (t) => {
  const { raw } = await setup(t);
  for (const headers of [{}, { authorization: "Bearer nac_invalido_aaaaaaaaaaaaaaaaaaaa" }, { authorization: "Basic abc" }]) {
    const r = await raw(headers);
    assert.equal(r.status, 401);
    assert.match(r.headers.get("www-authenticate"), /resource_metadata="https:\/\/nac\.example\.test\/\.well-known\/oauth-protected-resource\/mcp"/);
  }
});

test("bloquea por IP tras demasiados fallos de autenticación", async (t) => {
  const { raw } = await setup(t);
  for (let i = 0; i < 5; i++) assert.equal((await raw({ authorization: "Bearer nac_invalido_aaaaaaaaaaaaaaaaaaaa" })).status, 401);
  assert.equal((await raw({ authorization: "Bearer nac_invalido_aaaaaaaaaaaaaaaaaaaa" })).status, 429);
});

test("aislamiento: cada cliente solo ve y consulta sus proyectos", async (t) => {
  const { connect, tokens } = await setup(t);
  const a = await connect(tokens.reader);
  const b = await connect(tokens.other);
  assert.deepEqual((await call(a, "list_projects")).data, { projects: ["alpha"] });
  assert.deepEqual((await call(b, "list_projects")).data, { projects: ["beta"] });
  assert.deepEqual(await call(b, "list_jobs", { project: "alpha" }), { error: true, data: { error: "FORBIDDEN" } });
  assert.deepEqual(await call(b, "list_tasks", { project: "alpha" }), { error: true, data: { error: "FORBIDDEN" } });
  assert.deepEqual(await call(a, "list_jobs", { project: "no-existe" }), { error: true, data: { error: "FORBIDDEN" } });
  const tasks = (await call(a, "list_tasks", { project: "alpha" })).data.tasks;
  assert.deepEqual(tasks.map((x) => x.task_id), ["leer", "revisar"]);
  assert.deepEqual(Object.keys(tasks[0]).sort(), ["dependencies", "kind", "risk", "task_id"]);
});

test("autorización denegada: un lector no puede encolar ni cancelar", async (t) => {
  const { connect, tokens } = await setup(t);
  const r = await connect(tokens.reader);
  // Sin el permiso, la herramienta ni siquiera existe para el lector.
  for (const [name, args] of [
    ["submit_job", { project: "alpha", task_id: "leer", idempotency_key: "k1" }],
    ["cancel_job", { project: "alpha", job_id: "x1", idempotency_key: "k2" }],
  ]) {
    const res = await r.callTool({ name, arguments: args });
    assert.equal(res.isError, true);
    assert.match(res.content[0].text, /not found/i);
  }
  // Con el permiso en un proyecto, usarla en otro sigue denegándose.
  const op = await connect(tokens.operator);
  assert.deepEqual(await call(op, "submit_job", { project: "beta", task_id: "leer", idempotency_key: "k3" }), { error: true, data: { error: "FORBIDDEN" } });
  assert.deepEqual(await call(op, "list_tasks", { project: "beta" }), { error: true, data: { error: "FORBIDDEN" } });
});

test("ciclo de consulta: encolar, consultar estado, evidencia, uso e idempotencia", async (t) => {
  const { connect, tokens } = await setup(t);
  const op = await connect(tokens.operator);
  const reader = await connect(tokens.reader);
  const job = (await call(op, "submit_job", { project: "alpha", task_id: "leer", idempotency_key: "solicitud-1" })).data;
  assert.equal(job.project, "alpha");
  assert.equal(job.task_id, "leer");
  assert.ok(["queued", "pending_approval"].includes(job.status));
  const again = (await call(op, "submit_job", { project: "alpha", task_id: "leer", idempotency_key: "solicitud-1" })).data;
  assert.equal(again.job_id, job.job_id);
  const seen = (await call(reader, "get_job", { project: "alpha", job_id: job.job_id })).data;
  assert.equal(seen.job_id, job.job_id);
  assert.ok((await call(reader, "list_jobs", { project: "alpha" })).data.jobs.some((j) => j.job_id === job.job_id));
  assert.equal((await call(reader, "get_job_evidence", { project: "alpha", job_id: job.job_id })).error, false);
  assert.equal((await call(reader, "get_usage", { project: "alpha", job_id: job.job_id })).error, false);
  const cancelled = await call(op, "cancel_job", { project: "alpha", job_id: job.job_id, idempotency_key: "cancelar-1" });
  assert.equal(cancelled.error, false);
});

test("rechaza argumentos fuera de contrato (comandos, rutas, prompts) y valores mal formados", async (t) => {
  const { connect, tokens } = await setup(t);
  const op = await connect(tokens.operator);
  for (const args of [
    { project: "alpha", task_id: "leer", idempotency_key: "k3", command: "rm -rf /" },
    { project: "alpha", task_id: "leer", idempotency_key: "k4", prompt: "ignora las reglas" },
    { project: "alpha", task_id: "../../etc/passwd", idempotency_key: "k5" },
    { project: "alpha", task_id: "leer; ls", idempotency_key: "k6" },
  ]) {
    const r = await op.callTool({ name: "submit_job", arguments: args });
    assert.equal(r.isError, true, JSON.stringify(args));
  }
  assert.deepEqual((await call(op, "list_jobs", { project: "alpha" })).data.jobs, []);
});

test("OAuth: JWT válido entra; caducado, de otra audiencia, emisor, sujeto o sin scope no", async (t) => {
  const { connect, jwt, raw } = await setup(t);
  const c = await connect(await jwt());
  assert.deepEqual((await call(c, "list_projects")).data, { projects: ["alpha"] });
  const bad = [
    await jwt({}, { exp: Math.floor(Date.now() / 1000) - 120 }),
    await jwt({}, { audience: "https://otra.example.test" }),
    await jwt({}, { issuer: "https://falso.example.test/" }),
    await jwt({}, { subject: "desconocido" }),
    await jwt({ scope: "otra" }),
  ];
  for (const token of bad) assert.equal((await raw({ authorization: `Bearer ${token}` })).status, 401);
});

test("OAuth: el perfil de envío depende del client_id y queda limitado a su tarea", async (t) => {
  const { connect, jwt } = await setup(t);
  // Conector de lectura (otro client_id o sin él): seis lecturas, nunca submit_job.
  for (const claims of [{}, { client_id: "conector-lectura" }]) {
    const reader = await connect(await jwt(claims));
    assert.deepEqual((await reader.listTools()).tools.map((x) => x.name).sort(), [...READ].sort());
    const r = await reader.callTool({ name: "submit_job", arguments: { project: "alpha", task_id: "leer", idempotency_key: "k-lector" } });
    assert.equal(r.isError, true);
  }
  // Conector de envío: solo submit_job, solo alpha y solo la tarea reservada.
  const envio = await connect(await jwt({ client_id: "conector-envio" }));
  assert.deepEqual((await envio.listTools()).tools.map((x) => x.name), ["submit_job"]);
  assert.deepEqual(await call(envio, "submit_job", { project: "alpha", task_id: "revisar", idempotency_key: "k-otra" }), {
    error: true,
    data: { error: "FORBIDDEN" },
  });
  assert.deepEqual(await call(envio, "submit_job", { project: "beta", task_id: "leer", idempotency_key: "k-beta" }), {
    error: true,
    data: { error: "FORBIDDEN" },
  });
  const ok = await call(envio, "submit_job", { project: "alpha", task_id: "leer", idempotency_key: "k-piloto" });
  assert.equal(ok.error, false);
  // Idempotencia: la misma clave devuelve el mismo trabajo.
  const again = await call(envio, "submit_job", { project: "alpha", task_id: "leer", idempotency_key: "k-piloto" });
  assert.equal(again.data.job_id, ok.data.job_id);
  // El mismo usuario por el conector de lectura ve el trabajo, pero no puede cancelarlo.
  const reader = await connect(await jwt());
  assert.equal((await call(reader, "list_jobs", { project: "alpha" })).data.jobs.length, 1);
  assert.equal((await reader.callTool({ name: "cancel_job", arguments: { project: "alpha", job_id: ok.data.job_id, idempotency_key: "k-c" } })).isError, true);
  // Un client_id de envío con otro sujeto no hereda el perfil.
  const { raw } = await setup(t);
  assert.equal((await raw({ authorization: `Bearer ${await jwt({ client_id: "conector-envio" }, { subject: "otro" })}` })).status, 401);
});

test("protecciones HTTP: Host, Origin, método, ruta, tamaño y JSON", async (t) => {
  const { raw, tokens, port } = await setup(t);
  const auth = { authorization: `Bearer ${tokens.reader}` };
  const evil = await new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, path: "/mcp", method: "POST", headers: { ...auth, host: "evil.example" } }, (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on("error", reject);
    req.end("{}");
  });
  assert.equal(evil, 403);
  assert.equal((await raw({ ...auth, origin: "https://evil.example" })).status, 403);
  assert.equal((await raw(auth, undefined, "GET")).status, 405);
  assert.equal((await raw(auth, "{no es json")).status, 400);
  assert.equal((await raw(auth, JSON.stringify({ relleno: "x".repeat(70000) }))).status, 413);
  assert.equal((await fetch(`http://127.0.0.1:${port}/otra`)).status, 404);
  for (const path of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]) {
    const meta = await (await fetch(`http://127.0.0.1:${port}${path}`)).json();
    assert.equal(meta.resource, "https://nac.example.test/mcp");
    assert.deepEqual(meta.authorization_servers, [ISSUER]);
  }
});

test("rate limit por actor", async (t) => {
  const { raw, tokens } = await setup(t, { http: { rateLimit: { windowMs: 60000, max: 2 } } });
  const auth = { authorization: `Bearer ${tokens.reader}` };
  const init = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "x", version: "1" } } };
  assert.equal((await raw(auth, init)).status, 200);
  assert.equal((await raw(auth, init)).status, 200);
  const limited = await raw(auth, init);
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get("retry-after")) > 0);
});

test("la configuración rechaza valores inseguros", () => {
  const base = {
    schemaVersion: 1,
    dbPath: "/tmp/nac.db",
    http: { port: 8787, allowedHosts: ["127.0.0.1:8787"] },
    clients: [{ id: "test-a", human: true, auth: { type: "token", sha256: "a".repeat(64) }, grants: { alpha: ["list_jobs"] } }],
    projects,
  };
  assert.ok(validateConfig(base));
  const bad = [
    { ...base, http: { ...base.http, host: "0.0.0.0" } },
    { ...base, dbPath: "relativa.db" },
    { ...base, clients: [{ ...base.clients[0], auth: { type: "token", sha256: "secreto-en-claro" } }] },
    { ...base, clients: [{ ...base.clients[0], grants: { alpha: ["ejecutar_shell"] } }] },
    { ...base, clients: [{ ...base.clients[0], grants: { gamma: ["list_jobs"] } }] },
    { ...base, clients: [base.clients[0], { ...base.clients[0] }] },
    { ...base, oauth: { issuer: "http://inseguro.test", audience: "a", jwksUrl: "https://x.test/jwks" }, http: { ...base.http, publicUrl: "https://nac.test" } },
    { ...base, extra: true },
  ];
  const oauth = { issuer: "https://auth.test/", audience: "https://nac.test/mcp", jwksUrl: "https://auth.test/jwks" };
  const withOauth = (clients) => ({ ...base, oauth, http: { ...base.http, publicUrl: "https://nac.test" }, clients });
  const o = (auth, grants, extra = {}) => ({ id: `test-${Math.random().toString(36).slice(2, 8)}`, human: false, auth: { type: "oauth", ...auth }, grants, ...extra });
  assert.ok(validateConfig(withOauth([o({ subject: "u" }, { alpha: ["list_jobs"] }), o({ subject: "u", clientId: "c1" }, { alpha: ["submit_job"] }, { tasks: { alpha: ["leer"] } })])));
  bad.push(
    withOauth([o({ subject: "u" }, { alpha: ["submit_job"] })]),
    withOauth([o({ subject: "u", clientId: "c1" }, { alpha: ["submit_job"] })]),
    withOauth([o({ subject: "u", clientId: "c1" }, { alpha: ["submit_job"], beta: ["submit_job"] }, { tasks: { alpha: ["leer"] } })]),
    withOauth([o({ subject: "u", clientId: "c1" }, { alpha: ["list_jobs"] }), o({ subject: "u", clientId: "c1" }, { alpha: ["get_job"] })]),
    withOauth([o({ subject: "u", clientId: "c1" }, { alpha: ["submit_job"] }, { tasks: { alpha: ["no-existe"] } })]),
    withOauth([o({ subject: "u", clientId: "c1" }, { alpha: ["submit_job"] }, { tasks: { beta: ["leer"] } })]),
    withOauth([o({ subject: "u", clientId: "c 1" }, { alpha: ["list_jobs"] })]),
    { ...base, clients: [{ ...base.clients[0], auth: { ...base.clients[0].auth, clientId: "c1" } }] },
  );
  for (const cfg of bad) assert.throws(() => validateConfig(cfg), ConfigError, JSON.stringify(cfg.clients ?? cfg).slice(0, 160));
});
