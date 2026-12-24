// Habilitación de workers con WebAuthn: se resuelve antes de validar allowChanges y es
// deny-by-default (sin credencial válida configurada, el proyecto no queda habilitado).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { buildWorkers as build } from "../../core/workers.mjs";
import { buildApprovals, loadWebauthn } from "../../server/webauthn-control.mjs";

// Igual que bin/nac-ops.mjs: el servidor resuelve WebAuthn y se lo pasa al núcleo.
const buildWorkers = (cfg, env) => build(cfg, env, (projects) => buildApprovals(cfg, projects, env));
import { authenticator, RP } from "./authenticator.mjs";

const task = {
  kind: "change",
  engine: "codex",
  risk: "elevated",
  retries: 0,
  base: "main",
  author: "example",
  revision: "a".repeat(40),
  branch: "codex/5-pilot",
  repository: "example/site",
  paths: ["src/demos/D01/index.tsx", "src/content/example.ts", "tests/demo.test.mjs"],
  timeoutMs: 600000,
  workspace: "demo",
  dependencies: [],
};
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
const policy = { tasks: { pilot: task }, windowMs: 3600000, approvers: ["human"], maxCalls: 1, maxPending: 1 };
const cfg = {
  dbPath: ":memory:",
  clients: [],
  http: { publicUrl: RP.origin + "/mcp" },
  projects: { primary: { ...policy, tasks: { review } }, web: policy },
};
// Perfil sin pin ni actorId: solo puede habilitarlo WebAuthn.
const profile = { hash: "b".repeat(64), bindings: { pilot: "c".repeat(64) }, allowChanges: true };
const base = {
  NAC_PROJECT: "primary",
  NAC_WORKER_HASH: "a".repeat(64),
  NAC_CONTROL_ENABLED: "1",
  NAC_EXTRA_WORKERS: JSON.stringify({ web: profile }),
};

function setup(t, credentials, store) {
  const dir = mkdtempSync(join(tmpdir(), "nac-wa-workers-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "webauthn.json");
  writeFileSync(
    path,
    JSON.stringify({ rpId: RP.id, origin: RP.origin, store: store ?? join(dir, "approvals.db"), credentials }),
    { mode: 0o600 },
  );
  return path;
}
const credential = (approver) => {
  const d = authenticator();
  return { id: d.id, approver, publicKey: d.spki, alg: d.alg };
};
const close = (w) => w.get("primary").core.close();

test("proyecto solo-WebAuthn: habilitado para change sin Touch ID", (t) => {
  const path = setup(t, [credential("human")]);
  const w = buildWorkers(cfg, { ...base, NAC_APPROVAL_METHODS: "webauthn", NAC_WEBAUTHN_CONFIG: path });
  t.after(() => close(w));
  const web = w.get("web");
  assert.equal(web.enabled, true);
  assert.equal(web.touch, false);
  assert.ok(web.webauthn.credentials instanceof Map);
  assert.deepEqual([...web.webauthn.credentials.values()].map((c) => c.approver), ["human"]);
  // El primario comparte aprobador: también lo habilita WebAuthn, nunca Touch ID.
  assert.equal(w.get("primary").enabled, true);
  assert.equal(w.get("primary").touch, false);
});

test("sin ninguna credencial válida: deshabilitado y el change se rechaza al arrancar", (t) => {
  // Sin configuración WebAuthn ni pin.
  assert.throws(() => buildWorkers(cfg, { ...base, NAC_APPROVAL_METHODS: "webauthn" }));
  // Configuración presente pero el método no está seleccionado.
  const path = setup(t, [credential("human")]);
  assert.throws(() => buildWorkers(cfg, { ...base, NAC_WEBAUTHN_CONFIG: path }));
  // Control apagado.
  assert.throws(() =>
    buildWorkers(cfg, { ...base, NAC_CONTROL_ENABLED: "0", NAC_APPROVAL_METHODS: "webauthn", NAC_WEBAUTHN_CONFIG: path }),
  );
  // Credencial de alguien que no es aprobador del proyecto, o de un cliente MCP.
  const other = setup(t, [credential("stranger")]);
  assert.throws(() => buildWorkers(cfg, { ...base, NAC_APPROVAL_METHODS: "webauthn", NAC_WEBAUTHN_CONFIG: other }));
  const agent = setup(t, [credential("human")]);
  assert.throws(() =>
    buildWorkers(
      { ...cfg, clients: [{ id: "human", human: false, auth: { type: "token" }, grants: {} }] },
      { ...base, NAC_APPROVAL_METHODS: "webauthn", NAC_WEBAUTHN_CONFIG: agent },
    ),
  );
  // Sin tareas change, el worker existe pero no está habilitado.
  const read = { ...cfg, projects: { ...cfg.projects, web: { ...policy, tasks: { review } } } };
  const w = buildWorkers(read, { ...base, NAC_APPROVAL_METHODS: "webauthn" });
  t.after(() => close(w));
  assert.deepEqual(
    [w.get("web").enabled, w.get("web").touch, w.get("web").webauthn],
    [false, false, undefined],
  );
});

test("touch sin pin: deshabilitado", (t) => {
  const touchOnly = { ...profile, actorId: "human" };
  const env = { ...base, NAC_EXTRA_WORKERS: JSON.stringify({ web: touchOnly }) };
  assert.throws(() => buildWorkers(cfg, env));
  const read = { ...cfg, projects: { ...cfg.projects, web: { ...policy, tasks: { review } } } };
  const w = buildWorkers(read, env);
  t.after(() => close(w));
  assert.equal(w.get("web").enabled, false);
  assert.equal(w.get("web").touch, false);
  // Control positivo (solo prueba): con pin el mismo perfil sí habilita Touch ID.
  const pinned = buildWorkers(cfg, { ...base, NAC_EXTRA_WORKERS: JSON.stringify({ web: { ...touchOnly, pin: "test-only" } }) });
  t.after(() => close(pinned));
  assert.deepEqual([pinned.get("web").enabled, pinned.get("web").touch], [true, true]);
});

test("la carga operativa rechaza el almacén efímero :memory:", (t) => {
  assert.throws(() => loadWebauthn(setup(t, [credential("human")], ":memory:")));
  assert.ok(loadWebauthn(setup(t, [credential("human")])).credentials instanceof Map);
});
