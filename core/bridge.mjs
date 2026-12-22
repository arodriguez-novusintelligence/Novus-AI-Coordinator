import { realpathSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { isAbsolute } from "node:path";
import { check, identifier } from "./policy.mjs";

function metric(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}
export function usage(reply) {
  const input = metric(reply.usage?.input_tokens);
  const output = metric(reply.usage?.output_tokens);
  return {
    tokens: input === null || output === null ? null : metric(input + output),
    cost_micros:
      typeof reply.cost_usd === "number" && reply.cost_usd >= 0
        ? metric(Math.round(reply.cost_usd * 1e6))
        : null,
  };
}

// El cliente MCP autenticado y las plantillas son dependencias locales del worker.
export class AgentBridge {
  #client;
  #bindings;
  #identity;
  constructor({ client, bindings, identity = "codex" }) {
    check(
      typeof client?.callTool === "function" &&
        ["codex", "claude"].includes(identity),
    );
    this.#client = client;
    this.#bindings = structuredClone(bindings);
    const identities = new Map();
    for (const group of Object.values(this.#bindings)) {
      for (const binding of Object.values(group)) {
        const key = realpathSync(binding.cwd).toLowerCase();
        check(
          !identities.has(key) || identities.get(key) === binding.workspace,
        );
        identities.set(key, binding.workspace);
      }
    }
    this.#identity = identity;
  }
  async #call(name, args, options) {
    const response = await this.#client.callTool(
      { name, arguments: args },
      undefined,
      options,
    );
    check(
      !response.isError && response.content?.[0]?.type === "text",
      "BRIDGE_UNAVAILABLE",
    );
    return JSON.parse(response.content[0].text);
  }
  async whoami() {
    const { agent } = await this.#call("whoami", {});
    check(agent === this.#identity, "FORBIDDEN");
    return { agent };
  }
  async listTasks(project) {
    check(
      identifier(project) && Object.hasOwn(this.#bindings, project),
      "FORBIDDEN",
    );
    const rows = await this.#call("list_tasks", { project });
    return rows
      .filter((r) => r.project === project)
      .map(({ id, status }) => ({ id, status }));
  }
  async readInbox(project) {
    check(
      identifier(project) && Object.hasOwn(this.#bindings, project),
      "FORBIDDEN",
    );
    const rows = await this.#call("read_inbox", { project });
    return rows
      .filter((r) => r.project === project)
      .map(({ id, task_id, from_agent }) => ({ id, task_id, from_agent }));
  }
  async execute({
    task,
    task_id,
    project,
    engine,
    signal,
    proposalOnly = false,
  }) {
    let dispatched = false;
    try {
      check(Object.hasOwn(this.#bindings, project));
      const bindings = this.#bindings[project];
      check(Object.hasOwn(bindings, task_id));
      const b = bindings[task_id];
      check(
        b.revision === task.revision &&
          b.workspace === task.workspace &&
          b.engine === engine,
      );
      check(
        typeof b.prompt === "string" &&
          b.prompt.length > 0 &&
          b.prompt.length <= 4000,
      );
      check(isAbsolute(b.cwd) && realpathSync(b.cwd) === b.cwd);
      const git = (...args) =>
        execFileSync("git", args, {
          cwd: b.cwd,
          encoding: "utf8",
          timeout: 3000,
          stdio: ["ignore", "pipe", "ignore"],
        }).trim();
      check(
        git("rev-parse", "--show-toplevel") === b.cwd &&
          git("branch", "--show-current") === b.branch,
      );
      check(
        /^(claude|codex)\/[a-zA-Z0-9_-]+$/.test(b.branch) &&
          git("rev-parse", "HEAD") === b.head,
      );
      check(git("status", "--porcelain") === "");
      const write = task.kind === "change";
      check(
        !write ||
          (b.allowWrite === true &&
            b.branch === task.branch &&
            b.repository === task.repository),
      );
      check(engine === "codex" || engine === "claude");
      if (proposalOnly) check(write && engine === "codex");
      await this.whoami();
      if (write) {
        const origin = git("remote", "get-url", "origin").replace(/\.git$/, "");
        check(
          origin === "https://github.com/" + task.repository ||
            origin === "git@github.com:" + task.repository,
        );
      }
      const timeout_min = Math.floor(task.timeoutMs / 60000);
      check(!signal.aborted && timeout_min >= 1);
      const args = { cwd: b.cwd, prompt: b.prompt, timeout_min };
      if (proposalOnly) {
        args.prompt +=
          "\nDevuelve exclusivamente un objeto JSON sin markdown. Cada clave es una de estas rutas y cada valor contiene su archivo completo como texto. No escribas, no abras PR y no ejecutes comandos externos. Rutas exactas: " +
          JSON.stringify(task.paths);
      }
      if (engine === "codex")
        args.sandbox = write && !proposalOnly ? "workspace-write" : "read-only";
      else args.permission_mode = write ? "default" : "plan";
      dispatched = true;
      const response = await this.#call("ask_" + engine, args, {
        signal,
        timeout: task.timeoutMs,
      });
      const stats = usage(response);
      if (
        response.agent !== engine ||
        !Array.isArray(response.errors) ||
        response.errors.length ||
        typeof response.answer !== "string" ||
        !response.answer.trim()
      )
        return { status: "blocked", ...stats };
      const pr =
        write && !proposalOnly
          ? response.answer.match(
              /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d*/,
            )?.[0]
          : undefined;
      const head =
        write && !proposalOnly ? git("rev-parse", "HEAD") : undefined;
      return { status: "ok", answer: response.answer, pr, head, ...stats };
    } catch {
      // Un fallo de transporte tras enviar la solicitud puede ocultar un proceso vivo.
      if (dispatched) throw new Error("OUTCOME_UNKNOWN");
      return { status: "blocked" };
    }
  }
}
