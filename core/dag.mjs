import {
  check,
  classify,
  digest,
  independent,
  identifier,
  validate,
} from "./policy.mjs";

export function validPlanTasks(body) {
  const tasks = body?.tasks;
  return (
    Array.isArray(tasks) &&
    tasks.length > 0 &&
    tasks.length <= 32 &&
    tasks.every(
      (t) =>
        identifier(t?.id) &&
        typeof t.deliverable === "string" &&
        Array.isArray(t.dependencies) &&
        t.dependencies.every(identifier),
    ) &&
    new Set(tasks.map((t) => t.id)).size === tasks.length
  );
}

// La política privada es la única fuente de asignación. Un plan de negocio
// puede añadir contexto, pero nunca habilita ni introduce trabajo en la cola.
export function planDag(project, policy, context = null) {
  validate({ [project]: policy });
  const remaining = new Set(Object.keys(policy.tasks).sort()),
    levels = [];
  while (remaining.size) {
    const level = [...remaining].filter((id) =>
      policy.tasks[id].dependencies.every((d) => !remaining.has(d)),
    );
    check(level.length, "INVALID_DAG");
    levels.push(level);
    for (const id of level) remaining.delete(id);
  }
  const draft = context?.body;
  const aligned =
    validPlanTasks(draft) &&
    draft.tasks.length === levels.flat().length &&
    draft.tasks.every(
      ({ id, dependencies }) =>
        Object.hasOwn(policy.tasks, id) &&
        digest([...dependencies].sort()) ===
          digest([...policy.tasks[id].dependencies].sort()),
    );
  const tasks = levels.flat().map((id) => {
    const task = policy.tasks[id],
      assignment = classify(task);
    check(
      new Set(task.dependencies).size === task.dependencies.length,
      "INVALID_DAG",
    );
    return {
      id,
      revision: task.revision,
      dependencies: task.dependencies,
      paths: task.paths,
      risk: task.risk,
      ...assignment,
      deliverable: aligned
        ? draft.tasks.find((t) => t.id === id).deliverable
        : null,
      review_required:
        task.kind === "change" ||
        task.risk === "elevated" ||
        assignment.complexity !== "low",
      timeout_ms: task.timeoutMs,
      token_limit: task.tokens ?? null,
      cost_limit_micros: task.costMicros ?? null,
    };
  });
  return {
    version: 1,
    project,
    revision: digest([project, policy, context?.hash ?? null]),
    levels,
    tasks,
    lifecycle: context
      ? {
          revision: context.revision,
          hash: context.hash,
          state: context.state,
          aligned: !!aligned,
        }
      : null,
    requirements: aligned ? draft.tasks.map((t) => t.deliverable) : null,
    scope: aligned ? draft.scope : null,
    architecture: aligned ? draft.architecture : null,
    stack: aligned ? (draft.profile?.stack ?? null) : null,
    tests: aligned ? draft.tests : null,
    acceptance: aligned ? draft.acceptance : null,
    estimate: aligned ? draft.estimate : null,
    cost_limit_micros: policy.maxCostMicros ?? null,
  };
}

// Solo recomendaciones. El worker vuelve a evaluar su política de forma atómica.
export function recommend(queue, capacity) {
  const chosen = [];
  for (const item of queue) {
    if (chosen.length >= capacity) break;
    const { p, used, task } = item;
    const same = chosen.filter((other) => item.project === other.project);
    const first = same[0]?.task;
    if (
      used.calls + same.length >= p.maxCalls ||
      used.tokens + (first?.tokens ?? 0) + (task.tokens ?? 0) >
        (p.maxTokens ?? Infinity) ||
      used.cost + (first?.costMicros ?? 0) + (task.costMicros ?? 0) >
        (p.maxCostMicros ?? Infinity)
    )
      continue;
    if (
      chosen.every(
        (other) =>
          item.task.parallel &&
          other.task.parallel &&
          independent(item.task, other.task) &&
          item.engine !== other.engine,
      )
    ) {
      chosen.push(item);
    }
  }
  return chosen.map((i) => i.job_id);
}
