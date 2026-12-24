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

// Plan de proyecto con los mismos campos y límites que el núcleo de ciclo de vida (#146):
// textos de hasta 512 caracteres, listas de hasta 32 elementos e importes en millonésimas de USD.
const text = z.string().trim().min(1).max(512);
const texts = (min = 0) => z.array(text).min(min).max(32);
const planItem = z.strictObject({ task_id, deliverable: text, depends_on: z.array(task_id).max(32).default([]) });
export const usdMicros = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
export const plan = z
  .strictObject({
    scope: text,
    acceptance: texts(1),
    architecture: text,
    decisions: texts().default([]),
    tasks: z.array(planItem).min(1).max(32),
    api: texts().default([]),
    data: texts().default([]),
    tests: texts(1),
    questions: texts().default([]),
    // null = coste desconocido; nunca se inventa una cifra.
    estimate: z
      .strictObject({ min_usd_micros: usdMicros, max_usd_micros: usdMicros })
      .refine((e) => e.max_usd_micros >= e.min_usd_micros, "max_usd_micros < min_usd_micros")
      .nullable()
      .default(null),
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
    stack: z.array(text).min(1).max(32).optional(),
    account_ref: id.optional(),
    region: id.optional(),
    budget_usd_micros: usdMicros.optional(),
  })
  .refine((v) => Object.keys(v).length > 0, "profile vacío");
// Datos opcionales del perfil al dar de alta; lo omitido queda en null en el núcleo.
const projectMetadata = {
  stack: z.array(text).min(1).max(32).optional(),
  account_ref: id.optional(),
  region: id.optional(),
  budget_usd_micros: usdMicros.optional(),
};
const projectProfile = z.strictObject({
  stack: z.array(text).nullable(),
  account_ref: id.nullable(),
  region: id.nullable(),
  budget_usd_micros: usdMicros.nullable(),
  policy: z.literal("planning_only"),
});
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
      repository,
      ...projectMetadata,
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
    input: { project, repository, ...projectMetadata, idempotency_key },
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
    // Materializa una tarea del DAG de la versión vigente del plan (pending_review). Nunca la
    // ejecuta: encolarla es submit_job. Ver ADR 0004.
    input: { project, plan_version: z.number().int().min(1), task: planTask, idempotency_key },
    output: z.strictObject({ project, task_id, plan_version: z.number().int().min(1), execution_authorized: z.literal(false) }),
  }),
  get_project_status: tool({
    since: "2.0.0", risk: "read", write: false, environments: [], approval: "never",
    input: { project, plan_version: z.number().int().min(1).optional().describe("Incluye esa versión del plan y su huella") },
    output: projectSummary.extend({
      profile: projectProfile,
      // profile del plan = perfil con el que se guardó esa versión (ausente en versiones antiguas).
      plan: z
        .object({ plan_version: z.number().int().min(1), hash: z.string().regex(/^[a-f0-9]{64}$/), profile: projectProfile.optional() })
        .loose()
        .optional(),
    }),
  }),
  estimate_cost: tool({
    since: "2.0.0", risk: "plan", write: false, environments: ["dev"], approval: "never",
    input: { project, environment, plan_version: z.number().int().min(1) },
    // Determinista y sin LLM (ADR 0004): estimate sale del rango del plan (máximo, basis estimate)
    // o es unknown; measured solo admite measured o unknown. Nada se inventa.
    output: z.strictObject({
      project,
      environment,
      plan_version: z.number().int().min(1),
      estimate: cost,
      range: z.strictObject({ min_usd_micros: usdMicros, max_usd_micros: usdMicros }).nullable(),
      budget_usd_micros: usdMicros.nullable(),
      within_budget: z.boolean().nullable(),
      measured: cost.refine((c) => c.basis !== "estimate", "measured no admite basis estimate"),
      assumptions: z.array(z.string().min(1).max(512)).max(16),
    }).refine((o) => (o.range === null) === (o.estimate.basis === "unknown"), "estimate y range deben coincidir"),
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
