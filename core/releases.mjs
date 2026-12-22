import { localReleases } from "./local-releases.mjs";
import { openStore } from "./store.mjs";
import {
  check,
  granted,
  identifier,
  digest,
  positive,
  keys,
} from "./policy.mjs";

// Contrato de proveedor local: conservar o cancelar condicionalmente solo una
// espera obsoleta. Una API de cancelación incondicional no es compatible.
function validateTarget(target) {
  keys(target, [
    "project",
    "environment",
    "workflow",
    "run",
    "revision",
    "current",
    "generation",
  ]);
  check(
    [
      target.project,
      target.environment,
      target.workflow,
      target.run,
      target.generation,
    ].every(identifier),
  );
  check(
    [target.revision, target.current].every(
      (s) => typeof s === "string" && /^[a-f0-9]{40}$/.test(s),
    ),
  );
  check(target.current !== target.revision);
  return digest([
    target.project,
    target.environment,
    target.workflow,
    target.run,
    target.revision,
    target.current,
    target.generation,
  ]);
}
export class ReleaseGuard {
  #store;
  #now;
  #provider;
  #policy;
  constructor({ dbPath, provider, policy, now = Date.now }) {
    this.#store = openStore(dbPath);
    this.#now = now;
    this.#provider =
      provider === "local" ? localReleases(this.#store.db) : provider;
    this.#policy = policy;
  }
  close() {
    this.#store.db.close();
  }
  #allow(actor, target, operation) {
    const rule = this.#policy(target.project);
    check(
      actor?.human === true &&
        granted(actor, target.project, operation) &&
        rule?.enabled === true &&
        rule.environment === target.environment &&
        rule.workflow === target.workflow &&
        Array.isArray(rule.approvers) &&
        rule.approvers.includes(actor.id),
      "FORBIDDEN",
    );
  }
  #record(scope, actor, event) {
    this.#store.run(
      "INSERT INTO release_log(scope,at,actor,event) VALUES(?,?,?,?)",
      scope,
      this.#now(),
      actor.id,
      event,
    );
  }
  approve(actor, target, ttlMs) {
    const scope = validateTarget(target);
    this.#allow(actor, target, "approve_release");
    check(positive(ttlMs) && ttlMs <= 900000);
    return this.#store.tx(() => {
      const r = this.#store.get("SELECT * FROM releases WHERE scope=?", scope);
      if (r) {
        check(r.actor === actor.id, "CONFLICT");
        return r.state;
      }
      this.#store.run(
        "INSERT INTO releases VALUES(?,?,?,?)",
        scope,
        actor.id,
        this.#now() + ttlMs,
        "approved",
      );
      this.#record(scope, actor, "approved");
      return "approved";
    });
  }
  revoke(actor, target) {
    const scope = validateTarget(target);
    check(
      actor?.human === true && granted(actor, target.project, "revoke_release"),
      "FORBIDDEN",
    );
    return this.#store.tx(() => {
      const r = this.#store.get("SELECT * FROM releases WHERE scope=?", scope);
      check(r?.actor === actor.id, "FORBIDDEN");
      if (r.state === "revoked") return r.state;
      check(r.state === "approved", "INVALID_STATE");
      this.#store.run(
        "UPDATE releases SET state='revoked' WHERE scope=?",
        scope,
      );
      this.#record(scope, actor, "revoked");
      return "revoked";
    });
  }
  async reconcile(actor, target) {
    target = Object.freeze({ ...target });
    const scope = validateTarget(target);
    this.#allow(actor, target, "reconcile_release");
    const s = this.#store;
    const authorized = () => {
      this.#allow(actor, target, "reconcile_release");
      const r = s.get("SELECT * FROM releases WHERE scope=?", scope);
      check(r?.actor === actor.id, "FORBIDDEN");
      check(
        r.state !== "approved" || r.expires > this.#now(),
        "APPROVAL_REQUIRED",
      );
      return r.state;
    };
    const initial = authorized();
    if (initial !== "approved") return initial;
    const provider = this.#provider;
    let snapshot;
    try {
      snapshot = await provider?.inspect(target);
    } catch {
      snapshot = null;
    }
    return s.tx(() => {
      const state = authorized();
      if (state !== "approved") return state;
      const stop = () => {
        this.#record(scope, actor, "blocked");
        return "blocked";
      };
      if (
        !snapshot ||
        typeof provider?.cancelPendingIfUnchanged !== "function" ||
        snapshot.state !== "waiting" ||
        snapshot.quality !== "passed" ||
        snapshot.authorized !== true ||
        snapshot.obsolete !== true ||
        snapshot.active !== false ||
        snapshot.reviewRequired !== true ||
        !Object.keys(target).every((k) => target[k] === snapshot[k])
      )
        return stop();
      // Solo una operación local síncrona y atómica. Sin adaptador de producción.
      if (provider.atomicLocal !== true) return stop();
      let outcome = "unknown";
      try {
        const applied = provider.cancelPendingIfUnchanged(target);
        if (applied === true) outcome = "resolved";
        else if (applied === false) return stop();
      } catch {
        /* No repetir una operación con resultado incierto. */
      }
      s.run("UPDATE releases SET state=? WHERE scope=?", outcome, scope);
      this.#record(scope, actor, outcome);
      return outcome;
    });
  }
}
