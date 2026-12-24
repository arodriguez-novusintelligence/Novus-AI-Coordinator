// Perfil OAuth escritor mínimo (#131 P0, tarea 35) sobre el contrato existente.
// Un escritor es un conector OAuth no humano con sujeto propio que solo puede enviar
// trabajos de tareas enumeradas en un único proyecto. No aprueba: la aprobación la
// firma una persona distinta con WebAuthn (server/webauthn.mjs).
// Este módulo valida y decide; no activa escrituras en el servidor.
import { authorize } from "./authorization.mjs";
import { ID_PATTERN } from "./mcp-v2.mjs";

// Piloto: la única escritura es submit_job. cancel_job queda fuera hasta que el núcleo
// pueda validar la tarea del trabajo con datos de confianza (cancel_job solo recibe job_id).
export const WRITER_OPERATIONS = Object.freeze(["list_tasks", "list_jobs", "get_job", "get_job_evidence", "submit_job"]);
export const WRITER_REQUIRED = Object.freeze(["submit_job"]);
const SCOPE = /^[\x21-\x7e]{1,128}$/;

const plain = (v) => !!v && typeof v === "object" && !Array.isArray(v);
const subjectOf = (c) => (c?.auth?.type === "oauth" ? c.auth.subject : undefined);

/**
 * Valida un perfil escritor en el formato de clients[] de la configuración privada:
 * { id, human, auth: { type: "oauth", subject, clientId }, grants: { [p]: ops[] }, tasks: { [p]: ids[] } }
 * others = resto de clients[]. Devuelve la lista de problemas (vacía si es válido).
 */
export function writerProfileProblems(profile, others = []) {
  const p = [];
  if (!plain(profile)) return ["perfil no válido"];
  // El escritor es un conector de agente: nunca una identidad humana que pueda aprobar.
  if (profile.human !== false) p.push("el escritor debe declarar human: false");
  const a = profile.auth;
  if (!plain(a) || a.type !== "oauth") p.push("el escritor debe autenticarse con OAuth");
  if (typeof a?.subject !== "string" || !a.subject) p.push("auth.subject obligatorio");
  if (typeof a?.clientId !== "string" || !ID_PATTERN.test(a.clientId)) p.push("auth.clientId obligatorio: el permiso se ata al conector");
  // Sujeto exclusivo: ni lectores ni otros conectores del mismo usuario heredan la escritura.
  if (others.some((o) => o !== profile && subjectOf(o) === a?.subject)) p.push("auth.subject debe ser exclusivo del escritor");

  const projects = plain(profile.grants) ? Object.keys(profile.grants) : [];
  if (projects.length !== 1) p.push("el escritor se concede sobre exactamente un proyecto");
  for (const project of projects) {
    const ops = profile.grants[project];
    if (!Array.isArray(ops) || ops.length === 0) {
      p.push(`grants.${project} vacío`);
      continue;
    }
    for (const o of ops) if (!WRITER_OPERATIONS.includes(o)) p.push(`operación no admitida en el escritor «${o}»`);
    for (const o of WRITER_REQUIRED) if (!ops.includes(o)) p.push(`el escritor debe incluir «${o}»`);
    const tasks = profile.tasks?.[project];
    if (!Array.isArray(tasks) || tasks.length === 0 || !tasks.every((t) => typeof t === "string" && ID_PATTERN.test(t)))
      p.push(`tasks.${project} debe enumerar las tareas`);
  }
  return p;
}

// Traduce el perfil de configuración al grant del contrato v2.
export function writerGrant(profile) {
  const projects = {};
  for (const [project, ops] of Object.entries(profile.grants ?? {}))
    projects[project] = { operations: [...ops], tasks: [...(profile.tasks?.[project] ?? [])] };
  return { projects };
}

/**
 * Decide una petición del escritor con las afirmaciones ya verificadas del token.
 * claims = { sub, client_id | azp, scope }; writerScope = alcance OAuth exclusivo de escritura.
 * submit_job siempre exige aprobación humana y nunca devuelve ejecución autorizada.
 */
export function writerDecision(profile, claims, request, { writerScope } = {}) {
  const deny = (reason) => Object.freeze({ allowed: false, reason, approval_required: false, execution_authorized: false });
  if (typeof writerScope !== "string" || !SCOPE.test(writerScope)) return deny("WRITER_SCOPE_UNSET");
  if (writerProfileProblems(profile).length) return deny("INVALID_PROFILE");
  if (!plain(claims) || claims.sub !== profile.auth.subject) return deny("SUBJECT_MISMATCH");
  const clientId = typeof claims.client_id === "string" ? claims.client_id : typeof claims.azp === "string" ? claims.azp : "";
  if (clientId !== profile.auth.clientId) return deny("CLIENT_MISMATCH");
  const scopes = typeof claims.scope === "string" ? claims.scope.split(" ") : [];
  if (!scopes.includes(writerScope)) return deny("SCOPE_MISSING");
  const r = authorize(writerGrant(profile), request);
  if (!r.allowed) return deny(r.reason);
  return Object.freeze({ allowed: true, reason: "ALLOWED", approval_required: request.operation === "submit_job", execution_authorized: false });
}
