// Contrato de aprobación humana multiplataforma (#131 P0, tarea 35).
// Independiente de Apple/Mac y del MCP: describe la intención que firma la persona
// y la política de quién puede aprobarla. La verificación criptográfica (WebAuthn)
// está en server/webauthn.mjs. Las operaciones de aprobación nunca se exponen por MCP.
import { createHash } from "node:crypto";
import { ID_PATTERN } from "./mcp-v2.mjs";

export const APPROVAL_VERSION = "NAC-approval-v1";
export const APPROVAL_OPERATIONS = Object.freeze(["approve_job", "revoke_job"]);
// Una aprobación vive como máximo 120 s desde que se emite el reto.
export const MAX_TTL_MS = 120_000;

const HEX64 = /^[a-f0-9]{64}$/;
const SHA40 = /^[a-f0-9]{40}$/;
const NONCE = /^[A-Za-z0-9_-]{22,64}$/;
const SUBJECT = /^[\x21-\x7e]{1,255}$/;

export const b64url = (buf) => Buffer.from(buf).toString("base64url");

/**
 * Intención de aprobación. Todos los campos quedan ligados al reto WebAuthn:
 * cambiar cualquiera invalida la firma.
 * { project, operation, job_id, task_id, requester, policy, binding, revision, nonce, issued_at, expires_at }
 * requester = sujeto OAuth del perfil escritor que pidió el trabajo.
 */
export function intentProblem(i) {
  if (!i || typeof i !== "object" || Array.isArray(i)) return "intención no válida";
  const keys = ["project", "operation", "job_id", "task_id", "requester", "policy", "binding", "revision", "nonce", "issued_at", "expires_at"];
  for (const k of Object.keys(i)) if (!keys.includes(k)) return `campo no admitido «${k}»`;
  if (!APPROVAL_OPERATIONS.includes(i.operation)) return "operación no aprobable";
  for (const k of ["project", "job_id", "task_id"]) if (typeof i[k] !== "string" || !ID_PATTERN.test(i[k])) return `${k} no válido`;
  if (typeof i.requester !== "string" || !SUBJECT.test(i.requester)) return "requester no válido";
  if (typeof i.policy !== "string" || !HEX64.test(i.policy)) return "policy no válida";
  if (typeof i.binding !== "string" || !HEX64.test(i.binding)) return "binding no válido";
  if (typeof i.revision !== "string" || !SHA40.test(i.revision)) return "revision no válida";
  if (typeof i.nonce !== "string" || !NONCE.test(i.nonce)) return "nonce no válido";
  if (!Number.isSafeInteger(i.issued_at) || !Number.isSafeInteger(i.expires_at)) return "plazos no válidos";
  if (i.expires_at <= i.issued_at || i.expires_at - i.issued_at > MAX_TTL_MS) return "plazo fuera de rango";
  return null;
}

// Serialización canónica: orden fijo, sin depender del orden de claves del objeto.
export function canonicalIntent(i) {
  const p = intentProblem(i);
  if (p) throw new TypeError(p);
  return JSON.stringify([
    APPROVAL_VERSION, i.project, i.operation, i.job_id, i.task_id, i.requester,
    i.policy, i.binding, i.revision, i.nonce, i.issued_at, i.expires_at,
  ]);
}

// Reto WebAuthn = SHA-256 de la intención canónica, en base64url (como lo devuelve clientDataJSON).
export function challengeOf(intent) {
  return b64url(createHash("sha256").update(canonicalIntent(intent), "utf8").digest());
}

/**
 * Política de aprobadores (configuración privada, nunca de la petición):
 * approvers = { [subject]: { human: true, projects: { [project]: ["approve_job", ...] } } }
 * Reglas: aprobador humano, sujeto distinto del solicitante y alcance explícito.
 */
export function approverDecision(approvers, approverSubject, intent) {
  const a = approvers && Object.hasOwn(approvers, approverSubject) ? approvers[approverSubject] : null;
  if (!a) return "APPROVER_UNKNOWN";
  if (a.human !== true) return "APPROVER_NOT_HUMAN";
  // Ninguna identidad puede aprobar su propio trabajo.
  if (approverSubject === intent.requester) return "SAME_SUBJECT";
  const ops = a.projects && Object.hasOwn(a.projects, intent.project) ? a.projects[intent.project] : null;
  if (!Array.isArray(ops) || !ops.includes(intent.operation)) return "OUT_OF_SCOPE";
  return null;
}
