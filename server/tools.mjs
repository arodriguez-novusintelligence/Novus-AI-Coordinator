// Contrato MCP v1 de Novus AI Coordinator.
// Cada herramienta corresponde a una operación del núcleo (mismo nombre y campos),
// salvo list_tasks, que se resuelve en el servidor a partir de la configuración privada.
// approve_job, revoke_job y resolve_job no se exponen: una IA no puede aprobar en nombre
// de una persona ni certificar la terminación de un trabajo (ver docs/mcp.md).
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { CoordinatorError } from "../core/index.mjs";
import { errorKind } from "./log.mjs";
import { LIFECYCLE_TOOLS, registerLifecycleTools } from "./lifecycle-tools.mjs";

export const CONTRACT_VERSION = "1.0.0";
const id = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:@-]{0,127}$/);
const project = id.describe("Proyecto registrado en el coordinador");
const job_id = id.describe("Identificador del trabajo devuelto por submit_job");
const idempotency_key = id.describe("Clave única por intención; repetirla devuelve el mismo resultado");

export const TOOLS = Object.freeze({
  list_projects: {
    read: true,
    title: "Listar proyectos",
    description: "Proyectos a los que tienes acceso.",
    input: {},
  },
  list_tasks: {
    read: true,
    title: "Listar tareas",
    description: "Tareas definidas por el operador para un proyecto: id, tipo, riesgo y dependencias.",
    input: { project },
  },
  list_jobs: {
    read: true,
    title: "Listar trabajos",
    description: "Últimos 100 trabajos del proyecto y su estado.",
    input: { project },
  },
  get_job: {
    read: true,
    title: "Estado de un trabajo",
    description: "Estado actual, motor asignado, intentos y PR de un trabajo.",
    input: { project, job_id },
  },
  get_job_evidence: {
    read: true,
    title: "Evidencia de un trabajo",
    description: "Eventos de auditoría del trabajo en orden.",
    input: { project, job_id },
  },
  get_usage: {
    read: true,
    title: "Uso de un trabajo",
    description: "Duración, tokens y coste por intento cuando el motor los expone (null si se desconoce).",
    input: { project, job_id },
  },
  submit_job: {
    read: false,
    title: "Solicitar ejecución de una tarea",
    description:
      "Encola una tarea definida por el operador. Responde al momento con job_id; los cambios quedan en pending_approval hasta que una persona autorizada los apruebe fuera de este canal.",
    input: { project, task_id: id.describe("Tarea de list_tasks"), idempotency_key },
  },
  cancel_job: {
    read: false,
    title: "Cancelar un trabajo",
    description: "Solicita la cancelación de un trabajo en cola o en ejecución.",
    input: { project, job_id, idempotency_key },
  },
});

function listTasks(actor, projects, input) {
  const p = input.project;
  if (!Object.hasOwn(projects, p) || !actor.grants[p]?.includes("list_tasks")) throw new CoordinatorError("FORBIDDEN");
  const scope = actor.tasks?.[p];
  return {
    tasks: Object.entries(projects[p].tasks).filter(([task_id]) => !scope || scope.includes(task_id)).map(([task_id, t]) => ({
      task_id,
      kind: t.kind,
      risk: t.risk,
      dependencies: [...(t.dependencies ?? [])],
    })),
  };
}

const reply = (data, isError = false) => ({
  content: [{ type: "text", text: JSON.stringify(data) }],
  ...(isError ? { isError: true } : {}),
});

// Herramientas que el cliente puede usar en al menos un proyecto existente.
// El catálogo no anuncia lo que se denegaría; la autorización por proyecto se sigue
// comprobando en cada llamada (núcleo o list_tasks).
export function allowedTools(actor, projects, lifecycleProjects = {}) {
  const ops = new Set(),
    lc = new Set();
  for (const [project, granted] of Object.entries(actor?.grants ?? {})) {
    if (!Array.isArray(granted)) continue;
    if (Object.hasOwn(projects, project)) for (const op of granted) ops.add(op);
    if (Object.hasOwn(lifecycleProjects, project)) for (const op of granted) lc.add(op);
  }
  return [...Object.keys(TOOLS).filter((name) => ops.has(name)), ...LIFECYCLE_TOOLS.filter((name) => lc.has(name))];
}

export function buildMcpServer({ actor, core, projects, lifecycle = null, lifecycleProjects = {}, log = () => {} }) {
  const server = new McpServer(
    { name: "novus-ai-coordinator", version: CONTRACT_VERSION },
    { capabilities: { tools: {} } },
  );
  // Las herramientas de ciclo de vida solo se anuncian si el servidor tiene el núcleo configurado.
  const names = allowedTools(actor, projects, lifecycle ? lifecycleProjects : {});
  registerLifecycleTools(server, { actor, lifecycle, names: names.filter((n) => LIFECYCLE_TOOLS.includes(n)), log });
  for (const name of names.filter((n) => Object.hasOwn(TOOLS, n))) {
    const spec = TOOLS[name];
    server.registerTool(
      name,
      {
        title: spec.title,
        description: spec.description,
        inputSchema: z.strictObject(spec.input),
        annotations: {
          title: spec.title,
          readOnlyHint: spec.read,
          destructiveHint: name === "cancel_job",
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async (args) => {
        try {
          const input = { ...args };
          // Perfil limitado a tareas concretas: se comprueba antes de llegar al núcleo.
          const scope = actor.tasks?.[input.project];
          if (name === "submit_job" && scope && !scope.includes(input.task_id)) throw new CoordinatorError("FORBIDDEN");
          const out = name === "list_tasks" ? listTasks(actor, projects, input) : core.request(actor, name, input);
          log({ event: "tool", actor: actor.id, tool: name, ok: true });
          return reply(out);
        } catch (e) {
          const code = e instanceof CoordinatorError ? e.code : "INTERNAL";
          log({ event: "tool", actor: actor.id, tool: name, ok: false, code, ...(code === "INTERNAL" ? { error: errorKind(e) } : {}) });
          return reply({ error: code }, true);
        }
      },
    );
  }
  return server;
}
