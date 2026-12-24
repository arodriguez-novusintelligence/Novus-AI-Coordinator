// Adaptador MCP v2 del ciclo de vida de proyectos (#142 P1).
// Traduce las herramientas del contrato v2 (contract/mcp-v2.mjs) al núcleo determinista
// core/lifecycle.mjs (#146) y valida la salida contra el contrato antes de devolverla.
// La autorización por proyecto y operación la vuelve a comprobar el núcleo en cada llamada.
// configure_project se exige porque la petición trae `profile` validado: nunca se acepta un
// indicador del cliente para decidirlo.
import { z } from "zod";
import { CoordinatorError } from "../core/index.mjs";
import { inTaskScope } from "../core/lifecycle.mjs";
import { errorKind } from "./log.mjs";
import { TOOLS_V2, ERROR_CODES } from "../contract/mcp-v2.mjs";

export const LIFECYCLE_TOOLS = Object.freeze(["create_project", "register_project", "plan_project", "get_project_status", "create_task", "estimate_cost"]);
const TEXT = Object.freeze({
  create_project: ["Reservar un proyecto nuevo", "Valida nombre, propietario y colisiones y, sin dry_run, reserva el proyecto. Nunca crea el repositorio; un 404 de GitHub se informa como unconfirmed."],
  register_project: ["Registrar un repositorio existente", "Registra un proyecto sobre un repositorio de GitHub confirmado. No lo modifica ni lo sobrescribe."],
  plan_project: ["Guardar una versión del plan", "Guarda una nueva versión del plan (DAG de tareas, criterios, pruebas y estimación). Devuelve needs_input con preguntas o pending_review; nunca aprueba ni ejecuta."],
  get_project_status: ["Estado de un proyecto", "Estado, perfil y, si se pide, una versión del plan con su huella."],
  create_task: ["Crear una tarea del plan", "Materializa una tarea del DAG de la versión vigente del plan, sin preguntas abiertas (pending_review). Las dependencias deben coincidir con las del plan. No encola ni ejecuta nada: eso es submit_job."],
  estimate_cost: ["Estimar el coste de un plan", "Estimación determinista a partir del rango guardado en el plan y del presupuesto del proyecto. Declara la fuente (estimate, measured o unknown); si faltan datos responde null, nunca inventa consumo."],
});
const USD = (micros) => micros / 1_000_000;
const ENVELOPE = Object.freeze({ version: 1, environment: "DEV" });
// Códigos del núcleo sin equivalente público: se traducen a uno estable del contrato.
const ERROR_MAP = Object.freeze({ INVALID_DAG: "INVALID_INPUT", UNSUPPORTED_VERSION: "INTERNAL" });

const repoOut = (s) => {
  const [owner, name] = String(s).split("/");
  return { owner, name };
};
const metadata = (a) => {
  const out = {};
  for (const k of ["stack", "account_ref", "region", "budget_usd_micros"]) if (a[k] !== undefined) out[k] = a[k];
  return out;
};

function toCore(name, a) {
  const base = { ...ENVELOPE, project: a.project };
  switch (name) {
    case "create_project":
    case "register_project":
      return {
        ...base,
        idempotency_key: a.idempotency_key,
        repository: `${a.repository.owner}/${a.repository.name}`,
        ...metadata(a),
        // Registrar no tiene modo de prueba en el contrato: siempre persiste si el repositorio existe.
        dry_run: name === "create_project" ? a.dry_run : false,
      };
    case "plan_project": {
      const p = a.plan;
      return {
        ...base,
        idempotency_key: a.idempotency_key,
        expected_version: a.base_plan_version ?? 0,
        scope: p.scope,
        acceptance: p.acceptance,
        architecture: p.architecture,
        decisions: p.decisions,
        tasks: p.tasks.map((t) => ({ id: t.task_id, deliverable: t.deliverable, dependencies: t.depends_on })),
        api: p.api,
        data: p.data,
        tests: p.tests,
        questions: p.questions,
        estimate: p.estimate,
        ...(a.profile ? { profile: a.profile } : {}),
      };
    }
    case "get_project_status":
      return { ...base, ...(a.plan_version !== undefined ? { plan_version: a.plan_version } : {}) };
    case "create_task": {
      const t = a.task;
      return {
        ...base,
        idempotency_key: a.idempotency_key,
        plan_version: a.plan_version,
        task: { id: t.task_id, title: t.title, kind: t.kind, risk: t.risk, dependencies: t.depends_on },
      };
    }
    case "estimate_cost":
      return { ...base, plan_version: a.plan_version };
  }
  throw new CoordinatorError("FORBIDDEN");
}

const profileOut = (p = {}) => ({
  stack: p.stack ?? null,
  account_ref: p.account_ref ?? null,
  region: p.region ?? null,
  budget_usd_micros: p.budget_usd_micros ?? null,
  policy: p.policy,
});
const summary = (o) => ({
  project: o.project,
  state: o.state,
  repository: o.repository ? repoOut(o.repository) : null,
  environments: o.environment === "DEV" ? ["dev"] : [],
  plan_version: o.plan_version,
  execution_authorized: o.execution_authorized,
});

function fromCore(name, a, o) {
  switch (name) {
    case "create_project":
      return { project: o.project, dry_run: a.dry_run, remote: o.remote, state: o.state, repository_created: o.repository_created };
    case "register_project":
      return { ...summary(o), remote: o.remote };
    case "plan_project":
      return {
        project: o.project,
        plan_version: o.plan_version,
        state: o.state,
        questions: o.questions,
        hash: o.hash,
        execution_authorized: o.execution_authorized,
      };
    case "get_project_status": {
      const out = { ...summary(o), profile: profileOut(o.profile) };
      if (o.plan) {
        const { revision, tasks, profile: historic, ...rest } = o.plan;
        out.plan = {
          ...rest,
          plan_version: revision,
          tasks: (tasks ?? []).map((t) => ({ task_id: t.id, deliverable: t.deliverable, depends_on: t.dependencies })),
          // Perfil con el que se guardó esa versión (participa en la huella), separado del vigente.
          // Las versiones anteriores a que el núcleo lo guardara no lo traen: no se inventa.
          ...(historic ? { profile: profileOut(historic) } : {}),
        };
      }
      return out;
    }
    case "create_task":
      return { project: o.project, task_id: o.task_id, plan_version: o.plan_version, execution_authorized: o.execution_authorized };
    case "estimate_cost":
      return costOut(a, o);
  }
}

// Traduce los datos del núcleo al contrato. amount en USD; los micros exactos van en range.
function costOut(a, o) {
  const e = o.estimate;
  const assumptions = [];
  if (e) assumptions.push(`estimate: máximo del rango del plan v${o.plan_version} (${USD(e.min_usd_micros)}–${USD(e.max_usd_micros)} USD)`);
  else assumptions.push(`estimate: el plan v${o.plan_version} no tiene estimación; coste desconocido`);
  assumptions.push(o.budget_usd_micros === null ? "budget: el proyecto no tiene presupuesto fijado" : `budget: tope vigente del proyecto ${USD(o.budget_usd_micros)} USD`);
  // Hoy ningún trabajo se vincula a tareas del plan: el consumo medido es desconocido.
  assumptions.push("measured: sin consumo registrado vinculado a este plan");
  return {
    project: o.project,
    environment: a.environment,
    plan_version: o.plan_version,
    estimate: e ? { amount: USD(e.max_usd_micros), currency: "USD", basis: "estimate" } : { amount: null, currency: "USD", basis: "unknown" },
    range: e ? { min_usd_micros: e.min_usd_micros, max_usd_micros: e.max_usd_micros } : null,
    budget_usd_micros: o.budget_usd_micros,
    within_budget: o.within_budget,
    measured: o.measured_usd_micros === null ? { amount: null, currency: "USD", basis: "unknown" } : { amount: USD(o.measured_usd_micros), currency: "USD", basis: "measured" },
    assumptions,
  };
}

const reply = (data, isError = false) => ({
  content: [{ type: "text", text: JSON.stringify(data) }],
  ...(isError ? { isError: true } : {}),
});

export function registerLifecycleTools(server, { actor, lifecycle, names, log = () => {} }) {
  // Alcance por tarea del perfil (tasks): también acota qué tareas puede crear. El núcleo lo
  // vuelve a comprobar (misma función) antes de la repetición idempotente; aquí se corta antes.
  const outOfScope = (name, a) => name === "create_task" && !inTaskScope(actor, a.project, a.task.task_id);
  for (const name of names) {
    const spec = TOOLS_V2[name];
    server.registerTool(
      name,
      {
        title: TEXT[name][0],
        description: TEXT[name][1],
        inputSchema: z.strictObject(spec.input),
        annotations: {
          title: TEXT[name][0],
          readOnlyHint: !spec.write,
          destructiveHint: false,
          idempotentHint: true,
          // Crear y registrar consultan GitHub: dependen de un sistema externo.
          openWorldHint: name === "create_project" || name === "register_project",
        },
      },
      async (args) => {
        try {
          if (outOfScope(name, args)) throw new CoordinatorError("FORBIDDEN");
          const raw = await lifecycle.request(actor, name, toCore(name, args));
          const out = spec.output.safeParse(fromCore(name, args, raw));
          // Una respuesta del núcleo que no cumple el contrato no se entrega a medias.
          if (!out.success) throw Object.assign(new Error("contract_output"), { contract: true });
          log({ event: "tool", actor: actor.id, tool: name, ok: true });
          return reply(out.data);
        } catch (e) {
          let code = e instanceof CoordinatorError ? (ERROR_MAP[e.code] ?? e.code) : "INTERNAL";
          if (!ERROR_CODES.includes(code)) code = "INTERNAL";
          log({ event: "tool", actor: actor.id, tool: name, ok: false, code, ...(code === "INTERNAL" ? { error: e?.contract ? "contract_output" : errorKind(e) } : {}) });
          return reply({ error: code }, true);
        }
      },
    );
  }
}
