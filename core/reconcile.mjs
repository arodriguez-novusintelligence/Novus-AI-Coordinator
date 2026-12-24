import { randomUUID } from "node:crypto";
import { check, digest, identifier, positive, validate } from "./policy.mjs";
import { openStore } from "./store.mjs";
import { planDag, recommend, validPlanTasks } from "./dag.mjs";

const schema = `
CREATE TABLE IF NOT EXISTS reconcile_clock(
 id INTEGER PRIMARY KEY CHECK(id=1), lease TEXT, expires INTEGER DEFAULT 0,
 last_at INTEGER, next_at INTEGER DEFAULT 0, failures INTEGER DEFAULT 0,
 audit_seq INTEGER DEFAULT 0, signal_seq INTEGER DEFAULT 0);
INSERT OR IGNORE INTO reconcile_clock(id) VALUES(1);
CREATE TABLE IF NOT EXISTS reconcile_signals(
 seq INTEGER PRIMARY KEY, fingerprint TEXT UNIQUE NOT NULL);
CREATE TRIGGER IF NOT EXISTS reconcile_trim_signals AFTER INSERT ON reconcile_signals
 BEGIN DELETE FROM reconcile_signals WHERE seq<=NEW.seq-4096; END;
CREATE TABLE IF NOT EXISTS reconcile_cycles(
 seq INTEGER PRIMARY KEY, at INTEGER, evidence TEXT NOT NULL);
`;
const clock = (s) => s.get("SELECT * FROM reconcile_clock WHERE id=1");
function marks(s) {
  return {
    audit: s.get("SELECT coalesce(max(seq),0) n FROM audit").n,
    signal: s.get("SELECT coalesce(max(seq),0) n FROM reconcile_signals").n,
  };
}
function reason(j, p, t, byId, used, now, worker) {
  if (!j) return "not_submitted";
  if (
    ["claimed", "running", "cancelling"].includes(j.status) &&
    j.expires <= now
  )
    return j.status === "claimed" ? "claim_expired" : "outcome_unknown";
  if (j.status !== "queued") return j.reason ?? j.status;
  if (
    (t.kind === "change" || t.risk === "elevated") &&
    !p.approvers.includes(j.approval)
  )
    return "approval_required";
  const states = t.dependencies.map((id) => byId.get(id)?.status);
  if (states.some((st) => ["failed", "blocked", "cancelled"].includes(st)))
    return "dependency_failed";
  if (states.some((st) => st !== "completed"))
    return now - j.created >= (p.dependencyTimeoutMs ?? p.windowMs)
      ? "dependency_timeout"
      : "dependency_pending";
  if (
    used.calls >= p.maxCalls ||
    used.tokens + (t.tokens ?? 0) > (p.maxTokens ?? Infinity) ||
    used.cost + (t.costMicros ?? 0) > (p.maxCostMicros ?? Infinity)
  )
    return "budget_exceeded";
  return worker === "recent" ? "candidate" : "worker_" + worker;
}
function inspect(s, projects, observations, now, concurrency) {
  const lifecycle = s.get(
    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='lc_plans_v1'",
  );
  const reports = [],
    queue = [];
  const busy = s.get(
    "SELECT count(*) n FROM jobs WHERE status IN ('running','claimed','cancelling') OR reason='outcome_unknown'",
  ).n;
  for (const [project, p] of Object.entries(projects)) {
    const row =
      lifecycle &&
      s.get(
        "SELECT l.state,r.revision,r.hash,r.body FROM lc_projects_v1 l JOIN lc_plans_v1 r USING(project,revision) WHERE project=?",
        project,
      );
    const body = row && JSON.parse(row.body);
    if (row) check(validPlanTasks(body));
    const plan = planDag(project, p, row ? { ...row, body } : null);
    const used = s.get(
      "SELECT count(*) calls,coalesce(sum(reserved_tokens),0) tokens,coalesce(sum(reserved_cost),0) cost FROM calls WHERE project=? AND (started>=? OR settled=0)",
      project,
      now - p.windowMs,
    );
    const observation = observations.get(project);
    const last = observation?.last;
    const worker =
      !positive(last) || last > now
        ? "unknown"
        : now - last <= 90000
          ? "recent"
          : "stale";
    const byId = new Map(),
      obsolete = [];
    for (const j of s.all(
      "SELECT rowid,* FROM jobs WHERE project=?",
      project,
    )) {
      if (
        Object.hasOwn(p.tasks, j.task_id) &&
        digest(p.tasks[j.task_id]) === j.policy
      )
        byId.set(j.task_id, j);
      else if (
        [
          "queued",
          "pending_approval",
          "claimed",
          "running",
          "cancelling",
        ].includes(j.status) ||
        j.reason === "outcome_unknown"
      )
        obsolete.push({ job_id: j.job_id, status: j.status });
    }
    for (const node of plan.tasks) {
      const task = p.tasks[node.id],
        job = byId.get(node.id);
      const state = reason(job, p, task, byId, used, now, worker);
      node.status = job?.status ?? "missing";
      node.reason = state;
      node.evidence = job
        ? {
            job_id: job.job_id,
            attempts: job.attempts,
            last_event: s.get(
              "SELECT max(seq) seq FROM audit WHERE job_id=?",
              job.job_id,
            ).seq,
          }
        : null;
      if (state === "candidate")
        queue.push({
          task,
          engine: node.engine,
          job_id: job.job_id,
          created: job.created,
          rowid: job.rowid,
          project,
          p,
          used,
        });
    }
    const pulls = observation?.pulls;
    reports.push({
      plan,
      worker,
      obsolete,
      reserved: { ...used },
      open_prs: Array.isArray(pulls)
        ? pulls
            .slice(0, 50)
            .filter((pr) => positive(pr?.number))
            .map((pr) => ({
              number: pr.number,
              ci: ["pass", "fail", "pending"].includes(pr.ci)
                ? pr.ci
                : "unknown",
              conflict:
                pr.mergeable === "MERGEABLE"
                  ? false
                  : pr.mergeable === "CONFLICTING"
                    ? true
                    : null,
            }))
        : null,
    });
  }
  queue.sort((a, b) => a.created - b.created || a.rowid - b.rowid);
  const next = recommend(queue, busy ? 0 : concurrency);
  return { mode: "observe", busy, projects: reports, next };
}

export class Reconciler {
  #s;
  #projects;
  #now;
  #interval;
  #observe;
  #capacity;
  constructor({
    dbPath,
    projects,
    concurrency = 1,
    now = Date.now,
    intervalMs = 900000,
    observe = async () => new Map(),
  }) {
    check(
      positive(intervalMs) &&
        intervalMs <= 86400000 &&
        [1, 2].includes(concurrency),
    );
    this.#projects = validate(structuredClone(projects));
    this.#now = now;
    this.#interval = intervalMs;
    this.#observe = observe;
    this.#capacity = concurrency;
    this.#s = openStore(dbPath);
    try {
      this.#s.tx(() => this.#s.db.exec(schema));
    } catch (error) {
      this.close();
      throw error;
    }
  }
  close() {
    this.#s.db.close();
  }
  // Solo para entregas ya autenticadas. El contenido externo nunca se ejecuta.
  signal(project, kind, delivery) {
    check(
      Object.hasOwn(this.#projects, project) &&
        ["ci", "job"].includes(kind) &&
        identifier(delivery),
    );
    return (
      this.#s.run(
        "INSERT OR IGNORE INTO reconcile_signals(fingerprint) VALUES(?)",
        digest([project, kind, delivery]),
      ).changes === 1
    );
  }
  status() {
    const s = this.#s;
    return s.tx(() => {
      const { last_at, next_at, failures, expires } = clock(s);
      const row = s.get(
        "SELECT evidence FROM reconcile_cycles ORDER BY seq DESC LIMIT 1",
      );
      return {
        last_at,
        next_at,
        failures,
        expires,
        evidence: row ? JSON.parse(row.evidence) : null,
      };
    }, false);
  }
  async cycle() {
    const lease = randomUUID();
    try {
      return await this.#run(lease);
    } catch {
      // Si falla incluso el registro del ciclo, ceder solo nuestro lease.
      try {
        const now = this.#now(),
          next_at = now + Math.min(this.#interval, 30000);
        const result = this.#s.run(
          "UPDATE reconcile_clock SET lease=NULL,expires=0,last_at=?,next_at=?,failures=failures+1 WHERE id=1 AND lease=?",
          now,
          next_at,
          lease,
        );
        if (result.changes) return { status: "failed", next_at };
      } catch {
        /* Si SQLite no admite escrituras, el lease caduca solo. */
      }
      return { status: "failed" };
    }
  }
  async #run(lease) {
    const s = this.#s;
    // Evitar tomar el cerrojo de escritura si todavía no toca. Se vuelve
    // a comprobar dentro de BEGIN IMMEDIATE para evitar carreras.
    const pending = () => {
      const now = this.#now(),
        c = clock(s),
        m = marks(s);
      if (c.expires > now) return "busy";
      if (
        now < c.next_at &&
        (c.failures || (c.audit_seq === m.audit && c.signal_seq === m.signal))
      )
        return "waiting";
      return m;
    };
    const preliminary = s.tx(pending, false);
    if (typeof preliminary === "string") return { status: preliminary };
    const claim = s.tx(() => {
      const m = pending();
      if (typeof m === "string") return m;
      s.run(
        "UPDATE reconcile_clock SET lease=?,expires=? WHERE id=1",
        lease,
        this.#now() + 60000,
      );
      return m;
    });
    if (typeof claim === "string") return { status: claim };
    const finish = (observations, minimal = false) =>
      s.tx(() => {
        const now = this.#now(),
          c = clock(s);
        if (c.lease !== lease || c.expires <= now)
          return { status: "lease_lost" };
        const failures = observations ? 0 : c.failures + 1;
        const evidence = minimal
          ? { mode: "observe", error: "reconciliation_failed" }
          : observations
            ? inspect(s, this.#projects, observations, now, this.#capacity)
            : {
                ...inspect(s, this.#projects, new Map(), now, this.#capacity),
                error: "reconciliation_failed",
              };
        const delay = failures
          ? Math.min(this.#interval, 30000 * 2 ** Math.min(10, failures - 1))
          : this.#interval;
        s.run(
          "UPDATE reconcile_clock SET lease=NULL,expires=0,last_at=?,next_at=?,failures=?,audit_seq=?,signal_seq=? WHERE id=1",
          now,
          now + delay,
          failures,
          failures ? c.audit_seq : claim.audit,
          failures ? c.signal_seq : claim.signal,
        );
        s.run(
          "INSERT INTO reconcile_cycles(at,evidence) VALUES(?,?)",
          now,
          JSON.stringify(evidence),
        );
        s.run(
          "DELETE FROM reconcile_cycles WHERE seq <= (SELECT max(seq)-96 FROM reconcile_cycles)",
        );
        return {
          status: failures ? "failed" : "observed",
          next_at: now + delay,
          evidence,
        };
      });
    let observations = null;
    try {
      const signal = AbortSignal.timeout(45000);
      observations = await Promise.race([
        this.#observe(Object.keys(this.#projects), signal),
        new Promise((_, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason), {
            once: true,
          }),
        ),
      ]);
      check(observations instanceof Map);
    } catch {
      observations = null;
    }
    try {
      return finish(observations);
    } catch {
      // No repetir la lectura que falló al analizar un plan persistido.
      return finish(null, true);
    }
  }
}
