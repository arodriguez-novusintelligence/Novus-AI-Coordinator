import { createHash } from "node:crypto";

export class CoordinatorError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
    this.details = {};
  }
}
export function check(value, code = "INVALID_INPUT") {
  if (!value) throw new CoordinatorError(code);
}
export const operations = Object.freeze([
  "list_projects",
  "list_jobs",
  "get_job",
  "get_job_evidence",
  "get_usage",
  "submit_job",
  "cancel_job",
  "approve_job",
  "revoke_job",
  "resolve_job",
]);
export const identifier = (v) =>
  typeof v === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.:@-]{0,127}$/.test(v);
export const positive = (n) => Number.isSafeInteger(n) && n > 0;
export const object = (v) =>
  !!v &&
  typeof v === "object" &&
  !Array.isArray(v) &&
  Object.getPrototypeOf(v) === Object.prototype;
export function keys(value, allowed) {
  check(object(value) && Object.keys(value).every((k) => allowed.includes(k)));
}
export function digest(data) {
  return createHash("sha256")
    .update(
      JSON.stringify(data, (_, v) =>
        object(v)
          ? Object.fromEntries(
              Object.keys(v)
                .sort()
                .map((k) => [k, v[k]]),
            )
          : v,
      ),
    )
    .digest("hex");
}

export function classify(task) {
  const complex =
    task.paths.length > 3 ||
    task.dependencies.length > 1 ||
    task.risk === "elevated";
  return {
    complexity: complex ? "high" : task.kind === "review" ? "low" : "medium",
    engine: task.engine ?? (complex ? "claude" : "codex"),
  };
}
export function independent(a, b) {
  return (
    a.workspace.toLowerCase() !== b.workspace.toLowerCase() &&
    a.paths
      .map((x) => x.toLowerCase())
      .every((x) =>
        b.paths
          .map((x) => x.toLowerCase())
          .every(
            (y) => x !== y && !x.startsWith(y + "/") && !y.startsWith(x + "/"),
          ),
      )
  );
}
export function validate(projects) {
  check(object(projects) && Object.keys(projects).length > 0);
  for (const [name, p] of Object.entries(projects)) {
    check(identifier(name));
    keys(p, [
      "tasks",
      "approvers",
      "windowMs",
      "maxCalls",
      "maxTokens",
      "maxCostMicros",
      "maxPending",
      "dependencyTimeoutMs",
    ]);
    check(
      positive(p.windowMs) && positive(p.maxCalls) && positive(p.maxPending),
    );
    check(
      Array.isArray(p.approvers) &&
        p.approvers.every(identifier) &&
        object(p.tasks),
    );
    if ("dependencyTimeoutMs" in p) check(positive(p.dependencyTimeoutMs));
    for (const key of ["maxTokens", "maxCostMicros"])
      if (key in p) check(positive(p[key]));
    const visited = new Set();
    function visit(id, stack) {
      check(identifier(id) && Object.hasOwn(p.tasks, id) && !stack.has(id));
      if (visited.has(id)) return;
      const t = p.tasks[id];
      keys(t, [
        "kind",
        "revision",
        "risk",
        "paths",
        "workspace",
        "dependencies",
        "engine",
        "timeoutMs",
        "retries",
        "tokens",
        "costMicros",
        "parallel",
        "repository",
        "branch",
        "author",
        "base",
      ]);
      check(
        ["review", "change"].includes(t.kind) &&
          ["ordinary", "elevated"].includes(t.risk),
      );
      check(
        identifier(t.revision) &&
          identifier(t.workspace) &&
          positive(t.timeoutMs) &&
          t.timeoutMs <= 3600000,
      );
      check(
        [0, 1, 2].includes(t.retries) &&
          (!("engine" in t) || ["claude", "codex"].includes(t.engine)),
      );
      check(!("parallel" in t) || typeof t.parallel === "boolean");
      check(
        Array.isArray(t.paths) &&
          t.paths.length > 0 &&
          t.paths.length <= 64 &&
          t.paths.every(
            (path) =>
              typeof path === "string" &&
              path.length <= 200 &&
              path.split("/").every(identifier),
          ),
      );
      check(Array.isArray(t.dependencies) && t.dependencies.length <= 32);
      if ("base" in t)
        check(
          typeof t.base === "string" &&
            t.base.split("/").every(identifier) &&
            t.base !== t.branch,
        );
      if (t.kind === "change")
        check(
          identifier(t.author) &&
            typeof t.repository === "string" &&
            /^[\w.-]+\/[\w.-]+$/.test(t.repository) &&
            typeof t.branch === "string" &&
            /^(codex|claude)\/[\w-]+$/.test(t.branch),
        );
      for (const [key, limit] of [
        ["tokens", "maxTokens"],
        ["costMicros", "maxCostMicros"],
      ]) {
        if (limit in p || key in t)
          check(positive(t[key]) && positive(p[limit]) && t[key] <= p[limit]);
      }
      for (const dep of t.dependencies) visit(dep, new Set([...stack, id]));
      visited.add(id);
    }
    for (const id of Object.keys(p.tasks)) visit(id, new Set());
  }
  return projects;
}
export function granted(actor, project, op) {
  const grants = actor?.grants;
  return (
    identifier(actor?.id) &&
    object(grants) &&
    Object.hasOwn(grants, project) &&
    Array.isArray(grants[project]) &&
    grants[project].includes(op)
  );
}
