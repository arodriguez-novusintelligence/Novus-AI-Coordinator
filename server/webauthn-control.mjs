// Integración de la aprobación WebAuthn (server/webauthn.mjs) con el control del núcleo
// (core/presence.mjs) — #131 P0, tarea 36.
//
// - Reto = base64url(sha256(NAC-v1)): el mismo mensaje canónico que firma Touch ID, ligado a host,
//   proyecto, operación, trabajo, tarea, política, plantilla, instante, revisión y evidencia.
//   Es determinista: no hay retos emitidos en memoria; la frescura (-5 s..<60 s, igual que
//   Touch ID) y el registro persistente de un solo uso impiden reutilizarlo.
// - Contador de firmas y retos usados persisten en SQLite (sobreviven a reinicios).
// - La identidad aprobadora sale de la credencial fijada fuera del repo; debe figurar en
//   policy.approvers y no ser un cliente MCP. El núcleo impide además aprobar el propio trabajo.
// - Cada aprobación o rechazo se audita sin datos personales.
import { createHash } from "node:crypto";
import { closeSync, constants, openSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { control, message } from "../core/presence.mjs";
import { check, CoordinatorError, identifier, object } from "../core/policy.mjs";
import { checkSignature, decode, importKey, readClientData } from "./webauthn.mjs";

export const WINDOW = Object.freeze({ futureMs: 5000, maxAgeMs: 60000 });
const OPERATIONS = ["approve_job", "revoke_job", "attest_review"];
const HOST = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;
const sha256 = (d) => createHash("sha256").update(d).digest();
export const credentialHash = (id) => createHash("sha256").update(String(id)).digest("hex");

export function challengeFor(data) {
  return sha256(message(data)).toString("base64url");
}
export const fresh = (at, now) =>
  Number.isSafeInteger(at) && at <= now + WINDOW.futureMs && now - at < WINDOW.maxAgeMs;

// --- Registro persistente: retos usados, contadores y auditoría -------------------------------
const stores = new Map();
export function openApprovalStore(path) {
  if (stores.has(path)) return stores.get(path);
  if (path !== ":memory:") {
    check(typeof path === "string" && isAbsolute(path));
    const folder = statSync(dirname(path));
    check(folder.uid === process.getuid() && (folder.mode & 0o077) === 0);
    closeSync(openSync(path, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600));
    const file = statSync(path);
    check(file.isFile() && file.uid === process.getuid() && (file.mode & 0o077) === 0);
  }
  const db = new DatabaseSync(path);
  db.exec(`
 PRAGMA busy_timeout=3000;
 PRAGMA journal_mode=WAL;
 PRAGMA synchronous=FULL;
 CREATE TABLE IF NOT EXISTS used(challenge TEXT PRIMARY KEY,at INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS counters(credential TEXT PRIMARY KEY,count INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS approvals(seq INTEGER PRIMARY KEY,at INTEGER NOT NULL,credential TEXT,
 project TEXT,operation TEXT,job_id TEXT,result TEXT NOT NULL,reason TEXT NOT NULL);
 `);
  const store = {
    counter: (credential) =>
      db.prepare("SELECT count FROM counters WHERE credential=?").get(credential)?.count ?? 0,
    // Atómico: rechaza un reto ya usado o un contador que no crece; si no, lo consume.
    consume({ challenge, credential, counter, now }) {
      db.exec("BEGIN IMMEDIATE");
      let outcome = "ERROR";
      try {
        db.prepare("DELETE FROM used WHERE at<?").run(now - 10 * WINDOW.maxAgeMs);
        const stored = store.counter(credential);
        if (db.prepare("SELECT 1 FROM used WHERE challenge=?").get(challenge)) outcome = "REPLAYED";
        else if ((stored > 0 || counter > 0) && counter <= stored) outcome = "COUNTER_REGRESSION";
        else {
          db.prepare("INSERT INTO used(challenge,at) VALUES(?,?)").run(challenge, now);
          db.prepare(
            "INSERT INTO counters(credential,count) VALUES(?,?) ON CONFLICT(credential) DO UPDATE SET count=excluded.count",
          ).run(credential, counter);
          outcome = null;
        }
      } finally {
        db.exec(outcome === null ? "COMMIT" : "ROLLBACK");
      }
      return outcome;
    },
    // Sin datos personales: huella de la credencial, operación, trabajo, resultado y motivo.
    audit({ credential = null, project, operation, job_id, result, reason, now }) {
      db.prepare(
        "INSERT INTO approvals(at,credential,project,operation,job_id,result,reason) VALUES(?,?,?,?,?,?,?)",
      ).run(
        now,
        /^[a-f0-9]{64}$/.test(credential ?? "") ? credential : null,
        identifier(project) ? project : null,
        OPERATIONS.includes(operation) ? operation : "invalid",
        /^[a-f0-9-]{36}$/.test(job_id ?? "") ? job_id : null,
        result === "accepted" ? "accepted" : "rejected",
        /^[A-Z_]{1,32}$/.test(reason ?? "") ? reason : "ERROR",
      );
    },
    log: () => db.prepare("SELECT * FROM approvals ORDER BY seq").all(),
    close() {
      stores.delete(path);
      db.close();
    },
  };
  stores.set(path, store);
  return store;
}

// --- Verificación de la aserción sobre NAC-v1 (pura; el consumo va aparte) --------------------
// wa = { rpId, origin, credentials: Map(id -> { approver, key }), store }
export function verifyNacAssertion({ data, assertion, wa, now }) {
  const fail = (reason) => ({ ok: false, reason });
  if (!object(assertion) || typeof assertion.id !== "string") return fail("INVALID_INPUT");
  const authData = decode(assertion.authenticatorData, 4096);
  const clientDataRaw = decode(assertion.clientDataJSON, 8192);
  const signature = decode(assertion.signature, 1024);
  if (!authData || !clientDataRaw || !signature || authData.length < 37) return fail("INVALID_INPUT");
  const cred = wa.credentials.get(assertion.id);
  if (!cred) return fail("UNKNOWN_CREDENTIAL");
  if (!fresh(data.at, now)) return fail("EXPIRED");
  let challenge;
  try {
    challenge = challengeFor(data);
  } catch {
    return fail("INVALID_INPUT");
  }
  const read = readClientData(clientDataRaw, [wa.origin]);
  if (read.reason) return fail(read.reason);
  // El servidor reconstruye NAC-v1 con su propio estado: otra operación, trabajo, proyecto,
  // política, plantilla, revisión o instante producen otro reto.
  if (read.cd.challenge !== challenge) return fail("SCOPE_MISMATCH");
  const credential = credentialHash(assertion.id);
  const checked = checkSignature({
    authData,
    clientDataRaw,
    signature,
    key: cred.key,
    signCount: wa.store.counter(credential),
    rpIdHash: sha256(wa.rpId),
  });
  if (checked.reason) return fail(checked.reason);
  return { ok: true, approver: cred.approver, credential, count: checked.count, challenge };
}

// Verificador para control(): verifica, consume el reto y devuelve la identidad fijada.
export function approver(wa, now, ctx = {}) {
  return (signed, data) => {
    const r = verifyNacAssertion({ data: signed, assertion: data.assertion, wa, now });
    if (!r.ok) {
      ctx.reason = r.reason;
      throw new CoordinatorError("FORBIDDEN");
    }
    ctx.credential = r.credential;
    const used = wa.store.consume({ challenge: r.challenge, credential: r.credential, counter: r.count, now });
    if (used) {
      ctx.reason = used;
      throw new CoordinatorError("FORBIDDEN");
    }
    return r.approver;
  };
}

// control() con WebAuthn y auditoría de cada aprobación o rechazo.
export function webauthnControl({ wa, data, project, now = Date.now(), ...args }) {
  const ctx = {};
  const entry = { project, operation: data?.operation, job_id: data?.job_id, now };
  try {
    const result = control({ ...args, data, project, approve: approver(wa, now, ctx) });
    wa.store.audit({ ...entry, credential: ctx.credential, result: "accepted", reason: "OK" });
    return result;
  } catch (e) {
    const reason = ctx.reason ?? (e instanceof CoordinatorError ? e.code : "ERROR");
    wa.store.audit({ ...entry, credential: ctx.credential, result: "rejected", reason });
    throw e instanceof CoordinatorError ? e : new CoordinatorError("FORBIDDEN");
  }
}

// --- Configuración privada (fuera del repositorio, chmod 600) ---------------------------------
// { rpId, origin, store, credentials: [{ id, approver, publicKey (SPKI base64), alg (-7|-8), label? }] }
export function validateWebauthn(raw) {
  check(object(raw) && Object.keys(raw).every((k) => ["rpId", "origin", "store", "credentials"].includes(k)));
  check(typeof raw.rpId === "string" && HOST.test(raw.rpId));
  const origin = new URL(raw.origin);
  check(
    origin.protocol === "https:" &&
      origin.origin === raw.origin &&
      (origin.hostname === raw.rpId || origin.hostname.endsWith("." + raw.rpId)),
  );
  check(typeof raw.store === "string" && (isAbsolute(raw.store) || raw.store === ":memory:"));
  check(Array.isArray(raw.credentials) && raw.credentials.length > 0 && raw.credentials.length <= 16);
  const credentials = new Map();
  for (const c of raw.credentials) {
    check(object(c) && Object.keys(c).every((k) => ["id", "approver", "publicKey", "alg", "label"].includes(k)));
    const id = decode(c.id, 1366);
    check(id && id.length >= 16 && id.toString("base64url") === c.id && !credentials.has(c.id));
    check(identifier(c.approver) && (c.label === undefined || (typeof c.label === "string" && c.label.length <= 64)));
    let key;
    try {
      key = importKey(c);
    } catch {
      check(false);
    }
    credentials.set(c.id, Object.freeze({ approver: c.approver, key }));
  }
  return { rpId: raw.rpId, origin: raw.origin, store: raw.store, credentials };
}
export function loadWebauthn(path) {
  check(typeof path === "string" && isAbsolute(path));
  const st = statSync(path);
  check(st.isFile() && st.uid === process.getuid() && (st.mode & 0o077) === 0);
  const wa = validateWebauthn(JSON.parse(readFileSync(path, "utf8")));
  // En operación el almacén debe persistir: un almacén efímero perdería contadores, auditoría y
  // retos consumidos al reiniciar. ":memory:" solo se admite en pruebas (validateWebauthn).
  check(wa.store !== ":memory:");
  return wa;
}

// Perfiles WebAuthn por proyecto para bin/nac-ops.mjs. Solo con NAC_CONTROL_ENABLED=1 y el método
// webauthn seleccionado en NAC_APPROVAL_METHODS. Se descartan las credenciales cuyo aprobador no
// figura en policy.approvers o es un cliente MCP (agente o perfil con token).
export function approvalMethods(value = "touch") {
  const methods = String(value).split(",");
  check(
    new Set(methods).size === methods.length &&
      methods.every((m) => ["touch", "webauthn"].includes(m)),
  );
  return methods;
}
// projects: nombres de proyecto con perfil de worker (se resuelve antes de construir los workers).
export function buildApprovals(cfg, projects, env) {
  const out = new Map();
  const methods = approvalMethods(env.NAC_APPROVAL_METHODS);
  if (env.NAC_CONTROL_ENABLED !== "1" || !env.NAC_WEBAUTHN_CONFIG || !methods.includes("webauthn")) return out;
  const wa = loadWebauthn(env.NAC_WEBAUTHN_CONFIG);
  check(wa.origin === new URL(cfg.http.publicUrl).origin);
  const store = openApprovalStore(wa.store);
  for (const project of projects) {
    if (!Object.hasOwn(cfg.projects, project)) continue;
    const p = cfg.projects[project];
    const credentials = new Map(
      [...wa.credentials].filter(
        ([, c]) => p.approvers.includes(c.approver) && !cfg.clients.some((x) => x.id === c.approver),
      ),
    );
    if (credentials.size) out.set(project, { rpId: wa.rpId, origin: wa.origin, credentials, store });
  }
  return out;
}
