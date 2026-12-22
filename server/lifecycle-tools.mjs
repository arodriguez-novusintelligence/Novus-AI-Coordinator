// Adaptador MCP v2 del ciclo de vida de proyectos (#142 P1).
// Traduce las herramientas del contrato v2 (contract/mcp-v2.mjs) al núcleo determinista
// core/lifecycle.mjs (#146) y valida la salida contra el contrato antes de devolverla.
// La autorización por proyecto y operación la vuelve a comprobar el núcleo en cada llamada.
// configure_project se exige porque la petición trae `profile` validado: nunca se acepta un
// indicador del cliente para decidirlo.
import { z } from "zod";
import { CoordinatorError } from "../core/index.mjs";
import { errorKind } from "./log.mjs";
import { TOOLS_V2, ERROR_CODES } from "../contract/mcp-v2.mjs";

export const LIFECYCLE_TOOLS = Object.freeze(["create_project", "register_project", "plan_project", "get_project_status"]);
const TEXT = Object.freeze({
  create_project: ["Reservar un proyecto nuevo", "Valida nombre, propietario y colisiones y, sin dry_run, reserva el proyecto. Nunca crea el repositorio; un 404 de GitHub se informa como unconfirmed."],
  register_project: ["Registrar un repositorio existente", "Registra un proyecto sobre un repositorio de GitHub confirmado. No lo modifica ni lo sobrescribe."],
  plan_project: ["Guardar una versión del plan", "Guarda una nueva versión del plan (DAG de tareas, criterios, pruebas y estimación). Devuelve needs_input con preguntas o pending_review; nunca aprueba ni ejecuta."],
  get_project_status: ["Estado de un proyecto", "Estado, perfil y, si se pide, una versión del plan con su huella."],
});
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
  }
}

const reply = (data, isError = false) => ({
  content: [{ type: "text", text: JSON.stringify(data) }],
  ...(isError ? { isError: true } : {}),
});

export function registerLifecycleTools(server, { actor, lifecycle, names, log = () => {} }) {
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
