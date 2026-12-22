// Contrato MCP v2 de Novus AI Coordinator (#142 P1).
// Describe entrada, salida resumida y metadatos de cada herramienta. No contiene
// lógica de negocio: la autorización por llamada y la validación de estado siguen
// en el núcleo. Este módulo aún no se registra en el servidor (ver ADR 0001).
import { z } from "zod";

export const CONTRACT_V2 = "2.0.0";

export const ERROR_CODES = Object.freeze([
  "FORBIDDEN",
  "INVALID_INPUT",
  "CONFLICT",
  "NOT_FOUND",
  "LIMIT_EXCEEDED",
  "INVALID_STATE",
  "APPROVAL_REQUIRED",
  // Códigos del núcleo de ciclo de vida (core/lifecycle.mjs, #146): se conservan tal cual.
  "GIT_UNAVAILABLE",
  "REPOSITORY_UNVERIFIED",
  "BUDGET_EXCEEDED",
  "STALE_PLAN",
  "IDEMPOTENCY_MISMATCH",
  "INTERNAL",
]);

// Estados del ciclo de vida tal como los devuelve el núcleo. Ninguno equivale a aprobado:
// aprobar, ejecutar y aprovisionar quedan fuera de las operaciones de planificación.
export const LIFECYCLE_STATES = Object.freeze(["dry_run", "logical", "registered", "needs_input", "pending_review"]);
// Resultado del sondeo anónimo de GitHub. Un 404 puede ocultar un repositorio privado:
// "unconfirmed" no afirma que el repositorio no exista.
export const REMOTE_STATES = Object.freeze(["exists", "unconfirmed", "absent"]);

export const RISK_CLASSES = Object.freeze(["read", "plan", "execute", "provision", "release"]);
// v2 solo admite DEV. PROD queda fuera del contrato hasta una versión posterior.
export const ENVIRONMENTS = Object.freeze(["dev"]);

// Misma expresión que los identificadores del contrato v1 (server/tools.mjs).
export const ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_.:@-]{0,127}$/;
const id = z.string().regex(ID_PATTERN);
const project = id.describe("Proyecto registrado en el coordinador");
const job_id = id.describe("Identificador del trabajo devuelto por submit_job");
const task_id = id.describe("Tarea de list_tasks o del plan aprobado");
const idempotency_key = id.describe("Clave única por intención; repetirla devuelve el mismo resultado");
const environment = z.enum(ENVIRONMENTS).describe("Entorno de destino; v2 solo admite dev");
const cursor = z.string().min(1).max(512).regex(/^[A-Za-z0-9_-]+$/).describe("Cursor opaco de la página anterior");
const limit = z.number().int().min(1).max(100).describe("Tamaño de página (1–100)");
const page = { cursor: cursor.optional(), limit: limit.optional() };

const owner = z.string().regex(/^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/);
const repoName = z
  .string()
  .regex(/^[A-Za-z0-9._-]{1,100}$/)
  .refine((n) => n !== "." && n !== "..", "nombre de repositorio no válido");
export const repository = z.strictObject({ owner, name: repoName });

export const cost = z.strictObject({
  amount: z.number().nonnegative().nullable(),
  currency: z.literal("USD"),
  basis: z.enum(["estimate", "measured", "unknown"]),
}).refine((c) => c.basis !== "unknown" || c.amount === null, "basis unknown exige amount null");

const kind = z.enum(["review", "change"]);
// "ordinary" es el valor del núcleo v1; los demás siguen la clasificación del roadmap #142.
const risk = z.enum(["ordinary", "low", "medium", "high", "elevated", "critical"]);
const planTask = z.strictObject({
  task_id,
  title: z.string().min(1).max(200),
  kind,
  risk,
  depends_on: z.array(task_id).max(50).default([]),
});

// Comprueba que el plan es un DAG: ids únicos, dependencias existentes y sin ciclos.
export function dagProblem(tasks) {
  const ids = new Set();
  for (const t of tasks) {
    if (ids.has(t.task_id)) return `tarea duplicada «${t.task_id}»`;
    ids.add(t.task_id);
  }
  const deps = new Map(tasks.map((t) => [t.task_id, t.depends_on ?? []]));
  for (const [t, ds] of deps)
    for (const d of ds) {
      if (!ids.has(d)) return `dependencia inexistente «${d}» en «${t}»`;
      if (d === t) return `«${t}» depende de sí misma`;
    }
  const state = new Map();
  const visit = (n) => {
    if (state.get(n) === 2) return false;
    if (state.get(n) === 1) return true;
    state.set(n, 1);
    for (const d of deps.get(n)) if (visit(d)) return true;
    state.set(n, 2);
    return false;
  };
  for (const n of ids) if (visit(n)) return "el plan contiene un ciclo";
  return null;
}

export const plan = z
  .strictObject({
    summary: z.string().min(1).max(4000),
    acceptance_criteria: z.array(z.string().min(1).max(500)).min(1).max(50),
    tasks: z.array(planTask).min(1).max(200),
    open_questions: z.array(z.string().min(1).max(500)).max(50).default([]),
    budget: cost.optional(),
  })
  .superRefine((p, ctx) => {
    const problem = dagProblem(p.tasks);
    if (problem) ctx.addIssue({ code: "custom", path: ["tasks"], message: problem });
  });

const state = z.enum(LIFECYCLE_STATES);
const remote = z.enum(REMOTE_STATES);
const projectSummary = z.strictObject({
  project,
  state,
  repository: repository.nullable(),
  environments: z.array(environment),
  // El núcleo empieza en 0 (sin plan) y suma 1 por versión guardada.
  plan_version: z.number().int().min(0),
  execution_authorized: z.literal(false),
});
// Completar datos del perfil que aún son null; exige además configure_project (ver authorization.mjs).
const profilePatch = z
  .strictObject({
    stack: z.array(z.string().regex(/^[a-z0-9][a-z0-9.+-]{0,39}$/)).min(1).max(10).optional(),
    account_ref: id.optional(),
    region: id.optional(),
    budget_usd_micros: z.number().int().nonnegative().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, "profile vacío");
const jobSummary = z.strictObject({ job_id, status: z.string().min(1).max(40) });
const listOf = (item) => z.strictObject({ items: z.array(item), next_cursor: cursor.nullable() });
const changeSummary = z.strictObject({
  action: z.enum(["create", "update", "delete", "replace"]),
  resource: z.string().min(1).max(300),
});

const tool = (meta) => Object.freeze(meta);

// Herramientas v2. `input` son campos de z.strictObject; `output` es el resultado resumido.
export const TOOLS_V2 = Object.freeze({
  // Lecturas v1: mismos campos de entrada que server/tools.mjs.
  list_projects: tool({ since: "1.0.0", risk: "read", write: false, environments: [], approval: "never", input: {}, output: z.strictObject({ projects: z.array(project) }) }),
  list_tasks: tool({ since: "1.0.0", risk: "read", write: false, environments: [], approval: "never", input: { project }, output: z.strictObject({ tasks: z.array(z.strictObject({ task_id, kind, risk, dependencies: z.array(task_id) })) }) }),
  list_jobs: tool({ since: "1.0.0", risk: "read", write: false, environments: [], approval: "never", input: { project }, output: z.object({ jobs: z.array(z.object({ job_id, status: z.string() })) }) }),
  get_job: tool({ since: "1.0.0", risk: "read", write: false, environments: [], approval: "never", input: { project, job_id }, output: z.object({ job_id, status: z.string() }) }),
  get_job_evidence: tool({ since: "1.0.0", risk: "read", write: false, environments: [], approval: "never", input: { project, job_id }, output: z.object({ events: z.array(z.object({})) }) }),
  get_usage: tool({ since: "1.0.0", risk: "read", write: false, environments: [], approval: "never", input: { project, job_id }, output: z.object({ attempts: z.array(z.object({})) }) }),

  // Ciclo de vida del proyecto.
  create_project: tool({
    since: "2.0.0", risk: "plan", write: true, environments: [], approval: "never",
    input: {
      project,
      title: z.string().min(1).max(200),
      repository,
      stack: z.array(z.string().regex(/^[a-z0-9][a-z0-9.+-]{0,39}$/)).min(1).max(10),
      dry_run: z.boolean().default(true).describe("Por defecto solo valida nombre, propietario y colisiones"),
      idempotency_key,
    },
    // Crear es una reserva lógica: nunca crea el repositorio ni equivale a registered.
    output: z.strictObject({
      project,
      dry_run: z.boolean(),
      remote: remote.exclude(["exists"]),
      state: z.enum(["dry_run", "logical"]),
      repository_created: z.literal(false),
    }),
  }),
  register_project: tool({
    since: "2.0.0", risk: "plan", write: true, environments: [], approval: "never",
    input: { project, repository, idempotency_key },
    // Registrar exige que el sondeo confirme el repositorio (si no: REPOSITORY_UNVERIFIED).
    output: projectSummary.extend({ state: z.literal("registered"), remote: z.literal("exists") }),
  }),
  plan_project: tool({
    since: "2.0.0", risk: "plan", write: true, environments: [], approval: "never",
    // base_plan_version null = primer plan; el adaptador lo traduce a expected_version 0 del núcleo.
    input: { project, base_plan_version: z.number().int().min(1).nullable(), plan, profile: profilePatch.optional(), idempotency_key },
    // needs_input conserva las preguntas abiertas; planificar nunca devuelve approved.
    output: z.strictObject({
      project,
      plan_version: z.number().int().min(1),
      state: z.enum(["needs_input", "pending_review"]),
      questions: z.array(z.string().min(1).max(512)).max(64),
      hash: z.string().regex(/^[a-f0-9]{64}$/),
      execution_authorized: z.literal(false),
    }),
  }),
  create_task: tool({
    since: "2.0.0", risk: "plan", write: true, environments: [], approval: "never",
    input: { project, plan_version: z.number().int().min(1), task: planTask, idempotency_key },
    output: z.strictObject({ project, task_id, plan_version: z.number().int().min(1) }),
  }),
  get_project_status: tool({
    since: "2.0.0", risk: "read", write: false, environments: [], approval: "never",
    input: { project },
    output: projectSummary.extend({ open_jobs: z.number().int().min(0), last_jobs: z.array(jobSummary).max(10) }),
  }),
  estimate_cost: tool({
    since: "2.0.0", risk: "plan", write: false, environments: ["dev"], approval: "never",
    input: { project, environment, plan_version: z.number().int().min(1) },
    output: z.strictObject({ project, environment, estimate: cost, assumptions: z.array(z.string()) }),
  }),

  // Ejecución (v1, sin cambios de entrada).
  submit_job: tool({
    since: "1.0.0", risk: "execute", write: true, environments: [], approval: "change_or_elevated",
    input: { project, task_id, idempotency_key },
    output: z.object({ job_id, status: z.string() }),
  }),
  cancel_job: tool({
    since: "1.0.0", risk: "execute", write: true, environments: [], approval: "never",
    input: { project, job_id, idempotency_key },
    output: z.object({ job_id, status: z.string() }),
  }),

  // Infraestructura y publicación: plan y apply separados.
  plan_infrastructure: tool({
    since: "2.0.0", risk: "plan", write: false, environments: ["dev"], approval: "never",
    input: { project, environment, plan_version: z.number().int().min(1), ...page },
    output: z.strictObject({
      project, environment,
      plan_hash: z.string().regex(/^[0-9a-f]{64}$/),
      changes: listOf(changeSummary),
      destructive: z.boolean(),
      estimate: cost,
    }),
  }),
  provision_environment: tool({
    since: "2.0.0", risk: "provision", write: true, environments: ["dev"], approval: "always",
    input: { project, environment, plan_hash: z.string().regex(/^[0-9a-f]{64}$/), idempotency_key },
    output: z.strictObject({ project, environment, status: z.enum(["pending_approval", "queued"]) }),
  }),
  deploy_environment: tool({
    since: "2.0.0", risk: "release", write: true, environments: ["dev"], approval: "always",
    input: { project, environment, commit_sha: z.string().regex(/^[0-9a-f]{40}$/), idempotency_key },
    output: z.strictObject({ project, environment, status: z.enum(["pending_approval", "queued"]) }),
  }),
  rollback_deployment: tool({
    since: "2.0.0", risk: "release", write: true, environments: ["dev"], approval: "always",
    input: { project, environment, target_sha: z.string().regex(/^[0-9a-f]{40}$/), idempotency_key },
    output: z.strictObject({ project, environment, status: z.enum(["pending_approval", "queued"]) }),
  }),
});

// Operaciones administrativas que el canal MCP no puede exponer ni conceder.
export const NEVER_EXPOSED = Object.freeze(["approve_job", "revoke_job", "resolve_job"]);

export function inputSchema(name) {
  const t = TOOLS_V2[name];
  if (!t) throw new Error(`herramienta desconocida «${name}»`);
  return z.strictObject(t.input);
}

// Valida una entrada. Devuelve { ok: true, data } o { ok: false, error: "INVALID_INPUT", issues }.
export function parseInput(name, input) {
  const r = inputSchema(name).safeParse(input);
  return r.success
    ? { ok: true, data: r.data }
    : { ok: false, error: "INVALID_INPUT", issues: r.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })) };
}

// ¿Requiere aprobación humana verificable esta llamada? Para submit_job depende de la tarea.
export function requiresApproval(name, task) {
  const a = TOOLS_V2[name]?.approval;
  if (a === "always") return true;
  if (a === "change_or_elevated") return !task || task.kind === "change" || ["elevated", "critical"].includes(task.risk);
  return false;
}
