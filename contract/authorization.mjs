// Matriz de autorización determinista del contrato MCP v2 (#142 P1).
// Denegación por defecto. Sin LLM ni estado: misma entrada, misma decisión.
// El núcleo vuelve a comprobar la autorización en cada llamada; esta matriz no la sustituye.
import { TOOLS_V2, NEVER_EXPOSED, ENVIRONMENTS, ID_PATTERN } from "./mcp-v2.mjs";

export const REASONS = Object.freeze([
  "ALLOWED",
  "UNKNOWN_OPERATION",
  "NEVER_EXPOSED",
  "INVALID_REQUEST",
  "PROJECT_NOT_GRANTED",
  "OPERATION_NOT_GRANTED",
  "ENVIRONMENT_NOT_ALLOWED",
  "ENVIRONMENT_NOT_GRANTED",
  "TASK_NOT_GRANTED",
  "CONFIGURE_NOT_GRANTED",
]);

// Operaciones concedibles que no son herramientas: matizan a otra herramienta.
// configure_project permite completar el perfil desde plan_project.
export const GRANTABLE_EXTRA = Object.freeze(["configure_project"]);

const deny = (reason) => Object.freeze({ allowed: false, reason });
const plain = (v) => !!v && typeof v === "object" && !Array.isArray(v);
const own = (o, k) => plain(o) && Object.hasOwn(o, k);

// Separación de perfiles: cada clase de riesgo se concede de forma explícita.
export const RISK_OF = Object.freeze(Object.fromEntries(Object.entries(TOOLS_V2).map(([n, t]) => [n, t.risk])));

/**
 * grant = { projects: { [project]: { operations: string[], environments?: string[], tasks?: string[] } } }
 * request = { operation, project?, environment?, task_id?, configures? }
 * task_id es obligatorio en submit_job y create_task: ambas se limitan al alcance tasks del grant.
 * configures = true cuando plan_project incluye profile: exige también configure_project.
 * Devuelve { allowed, reason }.
 */
export function authorize(grant, request) {
  const op = request?.operation;
  if (NEVER_EXPOSED.includes(op)) return deny("NEVER_EXPOSED");
  if (typeof op !== "string" || !Object.hasOwn(TOOLS_V2, op)) return deny("UNKNOWN_OPERATION");
  const tool = TOOLS_V2[op];
  const projects = plain(grant?.projects) ? grant.projects : {};

  // list_projects no apunta a un proyecto: basta con tenerla concedida en alguno.
  if (op === "list_projects") {
    const any = Object.values(projects).some((g) => Array.isArray(g?.operations) && g.operations.includes(op));
    return any ? Object.freeze({ allowed: true, reason: "ALLOWED" }) : deny("OPERATION_NOT_GRANTED");
  }

  const project = request.project;
  if (typeof project !== "string" || !ID_PATTERN.test(project)) return deny("INVALID_REQUEST");
  if (!own(projects, project)) return deny("PROJECT_NOT_GRANTED");
  const g = projects[project];
  if (!Array.isArray(g?.operations) || !g.operations.includes(op)) return deny("OPERATION_NOT_GRANTED");

  if (tool.environments.length > 0) {
    const env = request.environment;
    // PROD (u otro valor) nunca es autorizable en v2, aunque figure en el grant.
    if (!ENVIRONMENTS.includes(env) || !tool.environments.includes(env)) return deny("ENVIRONMENT_NOT_ALLOWED");
    if (!Array.isArray(g.environments) || !g.environments.includes(env)) return deny("ENVIRONMENT_NOT_GRANTED");
  } else if (request.environment !== undefined) return deny("INVALID_REQUEST");

  if (op === "plan_project" && request.configures === true && !g.operations.includes("configure_project"))
    return deny("CONFIGURE_NOT_GRANTED");

  // submit_job y create_task actúan sobre una tarea concreta: mismo alcance por tarea.
  if (op === "submit_job" || op === "create_task") {
    const t = request.task_id;
    if (typeof t !== "string" || !ID_PATTERN.test(t)) return deny("INVALID_REQUEST");
    // Si el grant acota tareas, solo esas; si no las acota, el núcleo decide qué tareas existen.
    if (g.tasks !== undefined && (!Array.isArray(g.tasks) || !g.tasks.includes(t))) return deny("TASK_NOT_GRANTED");
  }
  return Object.freeze({ allowed: true, reason: "ALLOWED" });
}

// Herramientas que se pueden anunciar a un cliente: concedidas en al menos un proyecto.
export function visibleTools(grant) {
  const ops = new Set();
  for (const g of Object.values(plain(grant?.projects) ? grant.projects : {}))
    if (Array.isArray(g?.operations)) for (const o of g.operations) if (Object.hasOwn(TOOLS_V2, o)) ops.add(o);
  return Object.keys(TOOLS_V2).filter((n) => ops.has(n));
}
