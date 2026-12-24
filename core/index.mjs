import { inspectGitHubPR } from "./github.mjs";
import { randomUUID } from "node:crypto";
import { openStore } from "./store.mjs";
import {
  operations,
  check,
  identifier,
  keys,
  digest,
  granted,
  validate,
  classify,
  independent,
  CoordinatorError,
} from "./policy.mjs";
export { operations, CoordinatorError };
const iso = (ts) => new Date(ts).toISOString();

const needsApproval = (t) => t.kind === "change" || t.risk === "elevated";
function view(j) {
  const {
    job_id,
    project,
    task_id,
    engine,
    complexity,
    status,
    attempts,
    reason,
    pr,
  } = j;
  return {
    job_id,
    project,
    task_id,
    engine,
    complexity,
    status,
    attempts,
    reason,
    pr,
    created_at: iso(j.created),
  };
}
export class Coordinator {
  #store;
  #projects;
  #adapter;
  #capacity;
  #now;
  #verify;
  #inspectPR;
  #controllers = new Map();
  constructor({
    dbPath,
    projects,
    adapter,
    concurrency = 1,
    now = Date.now,
    verify,
    inspectPR,
  }) {
    check([1, 2].includes(concurrency));
    this.#projects = validate(structuredClone(projects));
    this.#capacity = concurrency;
    this.#adapter = adapter;
    this.#verify = verify;
    this.#inspectPR = inspectPR ?? inspectGitHubPR;
    this.#now = now;
    this.#store = openStore(dbPath);
  }
  close() {
    this.#store.db.close();
  }
  #event(id, actor, event) {
    this.#store.run(
      "INSERT INTO audit(job_id,at,actor,event) VALUES(?,?,?,?)",
      id,
      this.#now(),
      actor,
      event,
    );
  }
  #job(id) {
    return this.#store.get("SELECT * FROM jobs WHERE job_id=?", id);
  }
  #change(id, status, reason = null, actor = "worker") {
    this.#store.run(
      "UPDATE jobs SET status=?,reason=? WHERE job_id=?",
      status,
      reason,
      id,
    );
    this.#event(id, actor, reason ?? status);
  }
  request(actor, operation, input) {
    check(operations.includes(operation) && identifier(actor?.id), "FORBIDDEN");
    if (operation === "list_projects") {
      keys(input, []);
      return {
        projects: Object.keys(this.#projects).filter((p) =>
          granted(actor, p, operation),
        ),
      };
    }
    const project = input?.project;
    check(
      identifier(project) &&
        Object.hasOwn(this.#projects, project) &&
        granted(actor, project, operation),
      "FORBIDDEN",
    );
    const p = this.#projects[project];
    const submit = operation === "submit_job";
    const write =
      submit ||
      ["resolve_job", "approve_job", "cancel_job", "revoke_job"].includes(
        operation,
      );
    const list = operation === "list_jobs";
    const fields = [
      "project",
      ...(list ? [] : [submit ? "task_id" : "job_id"]),
      ...(write ? ["idempotency_key"] : []),
      ...(operation === "resolve_job" ? ["termination_evidence"] : []),
    ];
    keys(input, fields);
    check(fields.every((k) => identifier(input[k])));
    const s = this.#store;
    const result = s.tx(() => {
      if (list)
        return {
          jobs: s
            .all(
              "SELECT * FROM jobs WHERE project=? ORDER BY created DESC LIMIT 100",
              project,
            )
            .map(view),
        };
      const j = submit ? null : this.#job(input.job_id);
      if (!submit) check(j?.project === project, "NOT_FOUND");
      if (operation === "get_job") return view(j);
      if (operation === "get_job_evidence")
        return {
          events: s
            .all(
              "SELECT at,event FROM audit WHERE job_id=? ORDER BY seq",
              j.job_id,
            )
            .map((e) => ({ ...e, at: iso(e.at) })),
        };
      if (operation === "get_usage")
        return {
          usage: s
            .all(
              "SELECT started,duration_ms,tokens,cost_micros,source FROM calls WHERE job_id=? ORDER BY started",
              j.job_id,
            )
            .map((c) => ({ ...c, started: iso(c.started) })),
        };
      const scope = digest([
        actor.id,
        project,
        operation,
        input.idempotency_key,
      ]);
      const payload = digest(fields.map((k) => input[k]));
      const prev = s.get("SELECT * FROM requests WHERE scope=?", scope);
      if (prev) {
        check(prev.payload === payload, "IDEMPOTENCY_MISMATCH");
        return view(this.#job(prev.job_id));
      }
      const job_id = j?.job_id ?? randomUUID();
      if (submit) {
        check(Object.hasOwn(p.tasks, input.task_id), "NOT_FOUND");
        const task = p.tasks[input.task_id];
        const policy = digest(task);
        check(
          !s.get(
            "SELECT 1 FROM jobs WHERE project=? AND task_id=? AND policy=?",
            project,
            input.task_id,
            policy,
          ),
          "CONFLICT",
        );
        check(
          s.get(
            "SELECT count(*) n FROM jobs WHERE project=? AND status IN ('queued','pending_approval','running','claimed','cancelling')",
            project,
          ).n < p.maxPending,
          "LIMIT_EXCEEDED",
        );
        const { engine, complexity } = classify(task);
        const status = needsApproval(task) ? "pending_approval" : "queued";
        s.run(
          "INSERT INTO jobs(job_id,project,task_id,actor,policy,status,engine,complexity,created) VALUES(?,?,?,?,?,?,?,?,?)",
          job_id,
          project,
          input.task_id,
          actor.id,
          policy,
          status,
          engine,
          complexity,
          this.#now(),
        );
        this.#event(job_id, actor.id, status);
      } else if (operation === "resolve_job") {
        check(
          actor.human === true &&
            actor.id !== j.actor &&
            p.approvers.includes(actor.id),
          "FORBIDDEN",
        );
        check(
          j.status === "blocked" && j.reason === "outcome_unknown",
          "INVALID_STATE",
        );
        check(/^[0-9a-f]{64}$/.test(input.termination_evidence));
        this.#event(
          job_id,
          actor.id,
          "termination_attested:" + input.termination_evidence,
        );
        s.run("UPDATE calls SET settled=1 WHERE lease=?", j.lease);
        this.#change(job_id, "cancelled", "resolved_by_human", actor.id);
      } else if (operation === "approve_job") {
        check(
          actor.human === true &&
            actor.id !== j.actor &&
            p.approvers.includes(actor.id),
          "FORBIDDEN",
        );
        check(j.status === "pending_approval", "INVALID_STATE");
        s.run("UPDATE jobs SET approval=? WHERE job_id=?", actor.id, job_id);
        this.#change(job_id, "queued", "approved", actor.id);
      } else {
        if (operation === "revoke_job") {
          check(actor.human === true && actor.id === j.approval, "FORBIDDEN");
          s.run("UPDATE jobs SET approval=NULL WHERE job_id=?", job_id);
        }
        check(
          ["pending_approval", "queued", "running", "claimed"].includes(
            j.status,
          ),
          "INVALID_STATE",
        );
        this.#change(
          job_id,
          j.status === "running" ? "cancelling" : "cancelled",
          operation === "revoke_job" ? "revoked" : "cancelled",
          actor.id,
        );
      }
      s.run("INSERT INTO requests VALUES(?,?,?)", scope, payload, job_id);
      return view(this.#job(job_id));
    }, write);
    if (result.status === "cancelling")
      this.#controllers.get(result.job_id)?.abort();
    return result;
  }
  recoverExpired(project) {
    check(Object.hasOwn(this.#projects, project));
    this.#store.tx(() => this.#recover(this.#now(), project));
  }
  #recover(now, project = null) {
    const s = this.#store;
    for (const j of s.all(
      "SELECT * FROM jobs WHERE status IN ('claimed','running','cancelling') AND expires<=? AND (? IS NULL OR project=?)",
      now,
      project,
      project,
    )) {
      if (j.status === "claimed")
        this.#change(j.job_id, "queued", "lease_recovered");
      else this.#change(j.job_id, "blocked", "outcome_unknown");
    }
  }
  #usage(project, now, p) {
    return this.#store.get(
      "SELECT COUNT(*) n,coalesce(sum(reserved_tokens),0) tokens,coalesce(sum(reserved_cost),0) cost FROM calls WHERE project=? AND (started>=? OR settled=0)",
      project,
      now - p.windowMs,
    );
  }
  #claim(scope, waitForBudget) {
    const s = this.#store;
    return s.tx(() => {
      const now = this.#now();
      this.#recover(now);
      const busy = s.all(
        "SELECT * FROM jobs WHERE status IN ('claimed','running','cancelling') OR reason='outcome_unknown'",
      );
      if (busy.length >= this.#capacity) return;
      for (const j of s.all(
        "SELECT * FROM jobs WHERE status='queued' ORDER BY created,rowid",
      )) {
        if (scope !== undefined && j.project !== scope) continue;
        const p =
          Object.hasOwn(this.#projects, j.project) && this.#projects[j.project];
        const t = p && Object.hasOwn(p.tasks, j.task_id) && p.tasks[j.task_id];
        if (
          !t ||
          digest(t) !== j.policy ||
          (needsApproval(t) && !p.approvers.includes(j.approval))
        ) {
          this.#change(j.job_id, "blocked", "policy_changed");
          continue;
        }
        const deps = t.dependencies.map(
          (id) =>
            s.get(
              "SELECT status FROM jobs WHERE project=? AND task_id=? AND policy=?",
              j.project,
              id,
              digest(p.tasks[id]),
            )?.status,
        );
        if (deps.some((d) => ["blocked", "cancelled", "failed"].includes(d))) {
          this.#change(j.job_id, "blocked", "dependency_failed");
          continue;
        }
        if (deps.some((d) => d !== "completed")) {
          if (now - j.created >= (p.dependencyTimeoutMs ?? p.windowMs))
            this.#change(j.job_id, "blocked", "dependency_timeout");
          continue;
        }
        if (
          busy.some((b) => {
            const other = this.#projects[b.project]?.tasks?.[b.task_id];
            return (
              !other ||
              digest(other) !== b.policy ||
              !t.parallel ||
              !other.parallel ||
              !independent(t, other)
            );
          })
        )
          continue;
        // El relay puede esperar a la siguiente ventana sin consumir la aprobación.
        if (waitForBudget && this.#usage(j.project, now, p).n >= p.maxCalls)
          continue;
        const lease = randomUUID();
        s.run(
          "UPDATE jobs SET status='claimed',lease=?,expires=? WHERE job_id=?",
          lease,
          now + 30000,
          j.job_id,
        );
        this.#event(j.job_id, "worker", "claimed");
        return { j: this.#job(j.job_id), p, t };
      }
    });
  }
  #start({ j, t, p }) {
    const s = this.#store;
    return s.tx(() => {
      const now = this.#now();
      const current = this.#job(j.job_id);
      if (
        current.lease !== j.lease ||
        current.status !== "claimed" ||
        current.expires <= now
      )
        return false;
      const used = this.#usage(j.project, now, p);
      let reason;
      if (
        used.n >= p.maxCalls ||
        used.tokens + (t.tokens ?? 0) > (p.maxTokens ?? Infinity) ||
        used.cost + (t.costMicros ?? 0) > (p.maxCostMicros ?? Infinity)
      )
        reason = "budget_exceeded";
      else if (
        typeof this.#adapter?.execute !== "function" ||
        typeof this.#verify !== "function" ||
        (t.kind === "change" && typeof this.#inspectPR !== "function")
      )
        reason = "capability_missing";
      else if (
        (t.tokens || t.costMicros) &&
        this.#adapter.enforcesLimits !== true
      )
        reason = "metering_unavailable";
      if (reason) {
        this.#change(j.job_id, "blocked", reason);
        return false;
      }
      s.run(
        "INSERT INTO calls(lease,job_id,project,started,reserved_tokens,reserved_cost) VALUES(?,?,?,?,?,?)",
        j.lease,
        j.job_id,
        j.project,
        now,
        t.tokens ?? 0,
        t.costMicros ?? 0,
      );
      s.run(
        "UPDATE jobs SET status='running',attempts=attempts+1,expires=?,reason=NULL WHERE job_id=?",
        now + t.timeoutMs,
        j.job_id,
      );
      this.#event(j.job_id, "worker", "running");
      return true;
    });
  }
  async #execute(claim) {
    const { j, t } = claim;
    const s = this.#store;
    if (!this.#start(claim)) return view(this.#job(j.job_id));
    const controller = new AbortController();
    this.#controllers.set(j.job_id, controller);
    const timer = setTimeout(() => controller.abort(), t.timeoutMs);
    const watch = setInterval(() => {
      if (this.#job(j.job_id)?.status !== "running") controller.abort();
    }, 250);
    let result,
      verified = false;
    const context = {
      ...view(j),
      task: structuredClone(t),
      signal: controller.signal,
    };
    try {
      const aborted = new Promise((_, reject) =>
        controller.signal.addEventListener(
          "abort",
          () => {
            // Una ventana corta permite recibir confirmación explícita de parada.
            setTimeout(() => reject(new Error("aborted")), 100);
          },
          { once: true },
        ),
      );
      result = await Promise.race([this.#adapter.execute(context), aborted]);
      if (result?.status === "ok" && !controller.signal.aborted) {
        if (t.kind === "change") {
          const url = result.pr;
          const prefix = "https://github.com/" + t.repository + "/pull/";
          check(
            typeof url === "string" &&
              url.startsWith(prefix) &&
              /^[1-9]\d*$/.test(url.slice(prefix.length)),
          );
          const pr = await Promise.race([
            this.#inspectPR(url, controller.signal, context),
            aborted,
          ]);
          check(
            pr?.url === url &&
              pr.state === "OPEN" &&
              pr.baseRefName === (t.base ?? "main") &&
              pr.headRefName === t.branch &&
              pr.author?.login === t.author &&
              pr.isCrossRepository === false &&
              typeof result.head === "string" &&
              /^[0-9a-f]{40}$/.test(result.head) &&
              pr.headRefOid === result.head,
          );
        }
        verified =
          (await Promise.race([
            this.#verify({ ...context, result }),
            aborted,
          ])) === true;
      }
    } catch {
      /* No guardar errores que puedan contener prompts o secretos. */
    } finally {
      clearInterval(watch);
      clearTimeout(timer);
      this.#controllers.delete(j.job_id);
    }
    return s.tx(() => {
      const current = this.#job(j.job_id);
      if (
        current.lease !== j.lease ||
        !["running", "cancelling"].includes(current.status)
      )
        return view(current);
      const now = this.#now();
      const metric = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : null);
      const tokens = metric(result?.tokens),
        cost = metric(result?.cost_micros);
      s.run(
        "UPDATE calls SET settled=1,duration_ms=?-started,tokens=?,cost_micros=?,source=? WHERE lease=?",
        now,
        tokens,
        cost,
        tokens === null && cost === null ? null : j.engine,
        j.lease,
      );
      if (
        (!result || controller.signal.aborted || now >= current.expires) &&
        result?.stopped !== true
      )
        s.run("UPDATE calls SET settled=0 WHERE lease=?", j.lease);
      const set = (status, reason) => this.#change(j.job_id, status, reason);
      if (
        current.status === "cancelling" &&
        result?.status === "cancelled" &&
        result.stopped === true
      )
        set("cancelled", "cancelled");
      else if (
        result?.stopped === true &&
        (controller.signal.aborted || now >= current.expires)
      )
        set("failed", "timeout");
      else if (!result || controller.signal.aborted || now >= current.expires)
        set("blocked", "outcome_unknown");
      else if (current.status === "cancelling") set("cancelled", "cancelled");
      else if (result.status === "retryable" && result.not_started === true)
        set(
          current.attempts <= t.retries ? "queued" : "blocked",
          current.attempts <= t.retries ? "retry_scheduled" : "retry_limit",
        );
      else if (result.status === "blocked")
        set("blocked", "bridge_unavailable");
      else if (
        (t.tokens && (tokens === null || tokens > t.tokens)) ||
        (t.costMicros && (cost === null || cost > t.costMicros))
      )
        set("blocked", "usage_invalid");
      else if (result.status !== "ok" || !verified)
        set("failed", "quality_gate");
      else {
        if (t.kind === "change")
          s.run("UPDATE jobs SET pr=? WHERE job_id=?", result.pr, j.job_id);
        if (/^[a-f0-9]{64}$/.test(result.evidence ?? "") && current.approval)
          this.#event(
            j.job_id,
            current.approval,
            "review_digest:" + result.evidence,
          );
        set("completed", "verified");
      }
      return view(this.#job(j.job_id));
    });
  }
  async tick(scope, { waitForBudget = false } = {}) {
    if (scope !== undefined)
      check(
        identifier(scope) && Object.hasOwn(this.#projects, scope),
        "FORBIDDEN",
      );
    const running = [];
    for (let i = 0; i < this.#capacity; i++) {
      const claim = this.#claim(scope, waitForBudget);
      if (!claim) break;
      running.push(this.#execute(claim));
    }
    return Promise.all(running);
  }
}
