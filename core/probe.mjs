import { check, digest, identifier, object } from "./policy.mjs";
import { validatePilot } from "./pilot-pr.mjs";
import { authorized } from "./relay.mjs";

// Credencial de diagnóstico desechable. Nunca se registra un Relay.
export function buildProbes(cfg, workers, env) {
  const profiles = JSON.parse(env.NAC_PROBES ?? "{}");
  check(object(profiles));
  const probes = new Map();
  const used = new Set([
    ...Array.from(workers.values(), (w) => w.hash),
    ...cfg.clients.map((c) => c.auth.sha256),
  ]);
  for (const [project, profile] of Object.entries(profiles)) {
    check(identifier(project) && Object.hasOwn(cfg.projects, project));
    const p = cfg.projects[project];
    check(!workers.has(project) && p.approvers.length === 0);
    const read = new Set(["list_projects", "list_jobs", "list_tasks", "get_job", "get_job_evidence", "get_usage"]);
    for (const c of cfg.clients)
      check((c.grants[project] ?? []).every((op) => read.has(op)));
    check(object(profile) && Object.keys(profile).length === 2);
    const { hash, binding } = profile;
    for (const v of [hash, binding])
      check(typeof v === "string" && /^[a-f0-9]{64}$/.test(v));
    check(!used.has(hash));
    used.add(hash);
    const ids = Object.keys(p.tasks);
    check(ids.length === 1 && p.maxCalls === 1 && p.maxPending === 1);
    const task_id = ids[0];
    const task = p.tasks[task_id];
    validatePilot(task);
    probes.set(project, { hash, task_id, binding, policy: digest(task) });
  }
  return probes;
}

export function probeReply(profile, header, data) {
  check(authorized(header, profile.hash), "FORBIDDEN");
  check(object(data) && Object.keys(data).length === 4 && data.op === "probe");
  for (const key of ["task_id", "policy", "binding"])
    check(data[key] === profile[key], "FORBIDDEN");
  return { mode: "probe", execution: false };
}

export function probeRequest(cfg) {
  check(cfg.allowChanges === false && Object.keys(cfg.bindings).length === 1);
  const [[task_id, b]] = Object.entries(cfg.bindings);
  validatePilot(b.task);
  check(cfg.repo === b.task.repository && b.repository === cfg.repo &&
    b.branch === b.task.branch && b.head === b.task.revision &&
    b.revision === b.head && b.engine === b.task.engine);
  return { op: "probe", task_id, policy: digest(b.task), binding: digest(b) };
}
