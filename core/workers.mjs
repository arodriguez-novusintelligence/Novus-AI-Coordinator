import { Coordinator } from "./index.mjs";
import { Relay } from "./relay.mjs";
import { check, identifier, object } from "./policy.mjs";
import { inspectPilotPR, validatePilot } from "./pilot-pr.mjs";

// El registro en MCP no implica disponer de un ejecutor.
export function buildWorkers(cfg, env) {
  const primary = env.NAC_PROJECT;
  const extra = JSON.parse(env.NAC_EXTRA_WORKERS ?? "{}");
  check(
    object(extra) &&
      !Object.hasOwn(extra, primary) &&
      Object.hasOwn(cfg.projects, primary),
  );
  const profiles = [
    [
      primary,
      {
        hash: env.NAC_WORKER_HASH,
        bindings: JSON.parse(env.NAC_TOUCH_BINDINGS ?? "{}"),
        actorId: env.NAC_TOUCH_ACTOR,
        pin: env.NAC_TOUCH_PUBLIC,
      },
    ],
    ...Object.entries(extra),
  ];
  const workers = new Map(),
    hashes = new Set();
  for (const [project, p] of Object.entries(cfg.projects)) {
    if (!Object.values(p.tasks).some((t) => t.kind === "change")) continue;
    const writers = cfg.clients.filter((c) =>
      c.grants[project]?.includes("submit_job"),
    );
    check(writers.length <= 1);
    for (const client of writers) {
      check(
        Object.hasOwn(extra, project) &&
          client.auth.type === "oauth" &&
          !client.human &&
          Object.keys(client.grants).length === 1 &&
          client.grants[project].length === 1,
        "FORBIDDEN",
      );
    }
  }
  for (const [project, profile] of profiles) {
    check(
      identifier(project) &&
        Object.hasOwn(cfg.projects, project) &&
        object(profile),
    );
    const p = cfg.projects[project];
    const { hash, bindings, pin, actorId } = profile;
    check(
      typeof hash === "string" &&
        /^[a-f0-9]{64}$/.test(hash) &&
        !hashes.has(hash) &&
        object(bindings),
    );
    hashes.add(hash);
    const enabled =
      env.NAC_CONTROL_ENABLED === "1" &&
      !!pin &&
      !!actorId &&
      p.approvers.includes(actorId) &&
      !cfg.clients.some((c) => c.id === actorId);
    const changes = enabled && profile.allowChanges === true;
    for (const [id, t] of Object.entries(p.tasks)) {
      check(t.risk === "elevated" && t.retries === 0);
      if (t.kind === "change") {
        check(
          changes &&
            Object.keys(p.tasks).length === 1 &&
            p.maxCalls === 1 &&
            p.maxPending === 1 &&
            /^[a-f0-9]{64}$/.test(bindings[id]),
        );
        validatePilot(t);
      }
    }
    workers.set(project, {
      hash,
      bindings,
      pin,
      actorId,
      enabled,
      relay: new Relay(project, changes),
    });
  }
  // Un solo coordinador conserva el límite global incluso con sondeos simultáneos.
  const core = new Coordinator({
    ...cfg,
    concurrency: 1,
    adapter: { execute: (ctx) => workers.get(ctx.project).relay.execute(ctx) },
    inspectPR: inspectPilotPR,
    verify: ({ project, result }) =>
      workers.get(project).relay.verified(result),
  });
  for (const worker of workers.values()) worker.core = core;
  return workers;
}
