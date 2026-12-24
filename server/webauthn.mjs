// Verificación de aprobaciones humanas con WebAuthn/FIDO2 (#131 P0, tarea 35).
// Multiplataforma: cualquier autenticador FIDO2 (llave de seguridad, passkey de
// Windows, Android, iOS o macOS) sirve; no depende de Apple ni del MCP.
// - El reto es el hash de la intención (contract/approval.mjs): la firma liga
//   proyecto, trabajo, tarea, solicitante, política, binding y revisión.
// - Cada reto es de un solo uso y caduca (≤ 120 s).
// - Exige presencia (UP) y verificación de usuario (UV), origen y rpId permitidos.
// - El aprobador sale de la credencial registrada fuera del repo, nunca de la petición.
// Este módulo no registra credenciales ni aprueba trabajos: solo decide si una
// aserción es válida. El alta (attestation) y la integración con el núcleo son
// incrementos posteriores.
import { createHash, createPublicKey, randomBytes, verify } from "node:crypto";
import { APPROVAL_OPERATIONS, MAX_TTL_MS, approverDecision, challengeOf, intentProblem } from "../contract/approval.mjs";
import { ID_PATTERN } from "../contract/mcp-v2.mjs";

export const REASONS = Object.freeze([
  "OK",
  "INVALID_INPUT",
  "LIMIT_EXCEEDED",
  "WRONG_TYPE",
  "ORIGIN_NOT_ALLOWED",
  "CROSS_ORIGIN",
  "UNKNOWN_CHALLENGE",
  "REPLAYED",
  "EXPIRED",
  "SCOPE_MISMATCH",
  "UNKNOWN_CREDENTIAL",
  "USER_HANDLE_MISMATCH",
  "RP_MISMATCH",
  "USER_NOT_PRESENT",
  "USER_NOT_VERIFIED",
  "BAD_SIGNATURE",
  "COUNTER_REGRESSION",
  "APPROVER_UNKNOWN",
  "APPROVER_NOT_HUMAN",
  "SAME_SUBJECT",
  "OUT_OF_SCOPE",
]);

// COSE: -7 = ES256 (P-256), -8 = EdDSA (Ed25519). RS256 no se admite en este incremento.
export const ALGORITHMS = Object.freeze({ ES256: -7, EdDSA: -8 });
const B64URL = /^[A-Za-z0-9_-]+$/;
const FLAG_UP = 0x01;
const FLAG_UV = 0x04;
const MAX_PENDING = 64;
const HEX64 = /^[a-f0-9]{64}$/;
const SHA40 = /^[a-f0-9]{40}$/;
// Campos de la intención que verify contrasta con el estado actual del trabajo.
export const BOUND_FIELDS = Object.freeze(["project", "operation", "job_id", "task_id", "requester", "policy", "binding", "revision"]);

const fail = (reason) => Object.freeze({ ok: false, reason });
const sha256 = (b) => createHash("sha256").update(b).digest();
export const decode = (v, max) => {
  if (typeof v !== "string" || v.length === 0 || v.length > max || !B64URL.test(v)) return null;
  return Buffer.from(v, "base64url");
};

export function importKey(credential) {
  const key = createPublicKey({ key: Buffer.from(credential.publicKey, "base64"), format: "der", type: "spki" });
  if (credential.alg === ALGORITHMS.ES256) {
    if (key.asymmetricKeyType !== "ec" || key.asymmetricKeyDetails.namedCurve !== "prime256v1") throw new TypeError("clave ES256 no P-256");
  } else if (credential.alg === ALGORITHMS.EdDSA) {
    if (key.asymmetricKeyType !== "ed25519") throw new TypeError("clave EdDSA no Ed25519");
  } else throw new TypeError("algoritmo no admitido");
  return key;
}

// Comprobaciones comunes de clientDataJSON (sin el reto, que cada llamador liga a su intención).
// Devuelve { cd } o { reason }.
export function readClientData(clientDataRaw, origins) {
  let cd;
  try {
    cd = JSON.parse(clientDataRaw.toString("utf8"));
  } catch {
    return { reason: "INVALID_INPUT" };
  }
  if (!cd || typeof cd !== "object" || typeof cd.challenge !== "string") return { reason: "INVALID_INPUT" };
  if (cd.type !== "webauthn.get") return { reason: "WRONG_TYPE" };
  if (typeof cd.origin !== "string" || !origins.includes(cd.origin)) return { reason: "ORIGIN_NOT_ALLOWED" };
  if (cd.crossOrigin === true || cd.topOrigin !== undefined) return { reason: "CROSS_ORIGIN" };
  return { cd };
}

// Comprobaciones comunes de authenticatorData y firma: rpId, UP, UV, firma y contador.
// signCount es el último contador conocido de la credencial. Devuelve { count } o { reason }.
export function checkSignature({ authData, clientDataRaw, signature, key, signCount, rpIdHash }) {
  if (!authData.subarray(0, 32).equals(rpIdHash)) return { reason: "RP_MISMATCH" };
  const flags = authData[32];
  if (!(flags & FLAG_UP)) return { reason: "USER_NOT_PRESENT" };
  if (!(flags & FLAG_UV)) return { reason: "USER_NOT_VERIFIED" };
  const signed = Buffer.concat([authData, sha256(clientDataRaw)]);
  let valid = false;
  try {
    valid = key.asymmetricKeyType === "ed25519"
      ? verify(null, signed, key, signature)
      : verify("sha256", signed, { key, dsaEncoding: "der" }, signature);
  } catch {
    valid = false;
  }
  if (!valid) return { reason: "BAD_SIGNATURE" };
  // Contador: si el autenticador lo usa, debe crecer (detección de clonado).
  const count = authData.readUInt32BE(33);
  if ((count !== 0 || signCount !== 0) && count <= signCount) return { reason: "COUNTER_REGRESSION" };
  return { count };
}

/**
 * options:
 *   rpId        dominio del relying party (p. ej. «nac.example.test»)
 *   origins     orígenes https exactos permitidos
 *   credentials [{ id (base64url), approver (sujeto), publicKey (SPKI DER base64), alg, signCount }]
 *   approvers   política de contract/approval.mjs
 *   ttlMs       vida del reto (≤ MAX_TTL_MS)
 *   now         reloj inyectable para pruebas
 */
export function createApprovalVerifier({ rpId, origins, credentials, approvers, ttlMs = 60_000, now = Date.now }) {
  if (typeof rpId !== "string" || !/^[a-z0-9.-]{1,253}$/.test(rpId)) throw new TypeError("rpId no válido");
  if (!Array.isArray(origins) || origins.length === 0) throw new TypeError("origins obligatorio");
  for (const o of origins) {
    const u = new URL(o);
    if (u.protocol !== "https:" || u.origin !== o) throw new TypeError(`origen no válido «${o}»`);
    if (u.hostname !== rpId && !u.hostname.endsWith(`.${rpId}`)) throw new TypeError(`origen fuera del rpId «${o}»`);
  }
  if (!Number.isSafeInteger(ttlMs) || ttlMs < 5_000 || ttlMs > MAX_TTL_MS) throw new TypeError("ttlMs fuera de rango");
  const rpIdHash = sha256(Buffer.from(rpId, "utf8"));
  const creds = new Map();
  for (const c of credentials ?? []) {
    if (!decode(c.id, 1366) || creds.has(c.id)) throw new TypeError("credencial con id no válido o duplicado");
    if (typeof c.approver !== "string" || !c.approver) throw new TypeError("credencial sin aprobador");
    if (!Number.isSafeInteger(c.signCount ?? 0) || (c.signCount ?? 0) < 0) throw new TypeError("signCount no válido");
    creds.set(c.id, { approver: c.approver, key: importKey(c), signCount: c.signCount ?? 0, userHandle: c.userHandle });
  }
  const pending = new Map(); // reto -> intención
  const used = new Map(); // reto -> expires_at (para distinguir reutilización de reto desconocido)

  // Los retos caducados se conservan un TTL más para responder EXPIRED/REPLAYED en vez de
  // UNKNOWN_CHALLENGE; después se olvidan. La memoria queda acotada por MAX_PENDING vivos.
  const sweep = (t) => {
    for (const [ch, i] of pending) if (i.expires_at + ttlMs <= t) pending.delete(ch);
    for (const [ch, exp] of used) if (exp + ttlMs <= t) used.delete(ch);
  };
  const live = (t) => {
    let n = 0;
    for (const i of pending.values()) if (i.expires_at > t) n++;
    return n;
  };

  return Object.freeze({
    /**
     * Emite un reto para { project, operation, job_id, task_id, requester, policy, binding, revision }.
     * Devuelve las opciones de navigator.credentials.get() restringidas a los aprobadores en alcance.
     */
    issue(request) {
      const t = now();
      sweep(t);
      if (live(t) >= MAX_PENDING || pending.size >= 2 * MAX_PENDING) return fail("LIMIT_EXCEEDED");
      const intent = Object.freeze({
        ...request,
        nonce: randomBytes(24).toString("base64url"),
        issued_at: t,
        expires_at: t + ttlMs,
      });
      if (intentProblem(intent)) return fail("INVALID_INPUT");
      const allow = [...creds].filter(([, c]) => approverDecision(approvers, c.approver, intent) === null).map(([id]) => id);
      // Sin aprobadores en alcance no se emite reto: no hay quién pueda aprobar.
      if (allow.length === 0) return fail("OUT_OF_SCOPE");
      const challenge = challengeOf(intent);
      pending.set(challenge, intent);
      return Object.freeze({
        ok: true,
        intent,
        publicKey: Object.freeze({
          challenge,
          rpId,
          timeout: ttlMs,
          userVerification: "required",
          allowCredentials: allow.map((id) => ({ type: "public-key", id })),
        }),
      });
    },

    /**
     * assertion = { id, authenticatorData, clientDataJSON, signature, userHandle? } en base64url.
     * expected  = { project, operation, job_id, task_id, requester, policy, binding, revision }
     *             leídos del estado actual del trabajo en el núcleo, nunca de la petición.
     * Devuelve { ok: true, intent, approver, signCount } o { ok: false, reason }.
     */
    verify(assertion, expected) {
      const t = now();
      sweep(t);
      if (!assertion || typeof assertion !== "object" || !expected || typeof expected !== "object") return fail("INVALID_INPUT");
      const authData = decode(assertion.authenticatorData, 4096);
      const clientDataRaw = decode(assertion.clientDataJSON, 8192);
      const signature = decode(assertion.signature, 1024);
      if (!authData || !clientDataRaw || !signature || authData.length < 37 || typeof assertion.id !== "string") return fail("INVALID_INPUT");
      if (!APPROVAL_OPERATIONS.includes(expected.operation)) return fail("INVALID_INPUT");
      for (const k of ["project", "job_id", "task_id"]) if (typeof expected[k] !== "string" || !ID_PATTERN.test(expected[k])) return fail("INVALID_INPUT");
      for (const k of ["policy", "binding"]) if (typeof expected[k] !== "string" || !HEX64.test(expected[k])) return fail("INVALID_INPUT");
      if (typeof expected.revision !== "string" || !SHA40.test(expected.revision)) return fail("INVALID_INPUT");
      if (typeof expected.requester !== "string" || !expected.requester) return fail("INVALID_INPUT");

      const read = readClientData(clientDataRaw, origins);
      if (read.reason) return fail(read.reason);
      const { cd } = read;

      // Un solo intento por reto: se consume antes de comprobar la firma.
      const intent = pending.get(cd.challenge);
      if (!intent) return fail(used.has(cd.challenge) ? "REPLAYED" : "UNKNOWN_CHALLENGE");
      pending.delete(cd.challenge);
      used.set(cd.challenge, intent.expires_at);
      if (t >= intent.expires_at) return fail("EXPIRED");
      // El estado actual del trabajo (de fuente de confianza) debe coincidir con lo firmado:
      // un cambio de política, plantilla, revisión o solicitante invalida la aprobación.
      for (const k of BOUND_FIELDS) if (intent[k] !== expected[k]) return fail("SCOPE_MISMATCH");

      const cred = creds.get(assertion.id);
      if (!cred) return fail("UNKNOWN_CREDENTIAL");
      if (assertion.userHandle !== undefined && assertion.userHandle !== null && cred.userHandle !== undefined && assertion.userHandle !== cred.userHandle)
        return fail("USER_HANDLE_MISMATCH");
      const checked = checkSignature({ authData, clientDataRaw, signature, key: cred.key, signCount: cred.signCount, rpIdHash });
      if (checked.reason) return fail(checked.reason);
      const count = checked.count;

      const denied = approverDecision(approvers, cred.approver, intent);
      if (denied) return fail(denied);
      cred.signCount = count;
      return Object.freeze({ ok: true, reason: "OK", intent, approver: cred.approver, signCount: count });
    },

    pendingCount: () => live(now()),
  });
}
