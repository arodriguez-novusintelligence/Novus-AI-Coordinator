import { Coordinator } from "./index.mjs";
import { Relay } from "./relay.mjs";
import { check, identifier, object } from "./policy.mjs";
import { inspectPilotPR, validatePilot } from "./pilot-pr.mjs";
import { approvalMethods } from "./presence.mjs";

// El registro en MCP no implica disponer de un ejecutor.
// resolveApprovals(projects) → Map proyecto → { credentials: Map(id → { approver }) , ... }: lo
// aporta el servidor (server/webauthn-control.mjs buildApprovals); el núcleo no depende de server/.
// Sin resolvedor no hay WebAuthn (deny-by-default).
export function buildWorkers(cfg, env, resolveApprovals = () => new Map()) {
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
  // WebAuthn se resuelve antes de validar allowChanges: un proyecto solo-WebAuthn no exige Touch ID.
  // Deny-by-default: sin control activo, sin método seleccionado o sin credencial válida de un
  // aprobador humano del proyecto, el proyecto no queda en el mapa.
  const methods = approvalMethods(env.NAC_APPROVAL_METHODS);
  const approvals = resolveApprovals(
    profiles.map(([project]) => project).filter((project) => Object.hasOwn(cfg.projects, project)),
  );
  check(approvals instanceof Map);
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
    const touch =
      env.NAC_CONTROL_ENABLED === "1" &&
      methods.includes("touch") &&
      typeof pin === "string" &&
      !!pin &&
      typeof actorId === "string" &&
      !!actorId &&
      p.approvers.includes(actorId) &&
      !cfg.clients.some((c) => c.id === actorId);
    const webauthn = approvals.get(project);
    check(
      webauthn === undefined ||
        (webauthn.credentials instanceof Map &&
          webauthn.credentials.size > 0 &&
          [...webauthn.credentials.values()].every(
            (c) => p.approvers.includes(c?.approver) && !cfg.clients.some((x) => x.id === c.approver),
          )),
    );
    // Habilitación efectiva: Touch ID o WebAuthn con garantías equivalentes (NAC-v1, un solo uso,
    // contador persistente y aprobador fijado en policy.approvers).
    const enabled = touch || !!webauthn;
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
      touch,
      webauthn,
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
