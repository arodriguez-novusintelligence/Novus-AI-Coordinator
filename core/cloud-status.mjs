import { check, digest, keys } from "./policy.mjs";

// Solo tras la autenticación por proyecto de /ops/worker.
export function cloudStatus({
  core,
  data,
  project,
  relay,
  db,
  enabled,
  bindings,
  policy,
  actorId,
  touch = false,
  webauthn,
}) {
  if (data.op === "inspect" || data.op === "standby") {
    keys(data, ["op", "catalog"]);
    const catalog = Object.fromEntries(
      Object.entries(policy.tasks).map(([id, t]) => [
        id,
        { policy: digest(t), binding: bindings[id] ?? null },
      ]),
    );
    const matches = data.catalog === digest(catalog);
    if (data.op === "standby") {
      check(matches && enabled);
      core.recoverExpired(project);
      relay.last = Date.now();
    }
    return {
      project,
      enabled: !!enabled && policy.maxCalls === 1,
      maxCalls: policy.maxCalls,
      windowMs: policy.windowMs,
      queued: !!db
        .prepare(
          "SELECT 1 FROM jobs WHERE project=? AND status='queued' LIMIT 1",
        )
        .get(project),
      matches,
    };
  }
  keys(data, ["op", "job_id", "ticket"]);
  check(data.op === "heartbeat");
  if (!enabled || !relay.active(data.ticket, data.job_id))
    return { active: false };
  const row = db
    .prepare(
      "SELECT task_id,policy,approval,expires FROM jobs WHERE project=? AND job_id=? AND status='running'",
    )
    .get(project, data.job_id);
  const active =
    !!row &&
    row.expires > Date.now() &&
    policy.approvers.includes(row.approval) &&
    ((touch === true && row.approval === actorId) ||
      (webauthn?.credentials instanceof Map &&
        [...webauthn.credentials.values()].some(
          (c) => c.approver === row.approval,
        ))) &&
    Object.hasOwn(policy.tasks, row.task_id) &&
    row.policy === digest(policy.tasks[row.task_id]);
  if (active) relay.last = Date.now();
  return { active };
}
