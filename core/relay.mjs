import { randomUUID, timingSafeEqual, createHash } from "node:crypto";
import { check, digest } from "./policy.mjs";

export function authorized(header, hash) {
  if (
    !/^Bearer [A-Za-z0-9_-]{43}$/.test(header ?? "") ||
    !/^[a-f0-9]{64}$/.test(hash)
  )
    return false;
  return timingSafeEqual(
    createHash("sha256").update(header.slice(7)).digest(),
    Buffer.from(hash, "hex"),
  );
}
// La única cola persistente es la del Coordinator. No reenviar un lease incierto.
export class Relay {
  #project;
  #allowChange;
  constructor(project, allowChange = false) {
    this.#project = project;
    this.#allowChange = allowChange;
  }
  #current;
  #busy = false;
  last = 0;
  snapshot = null;
  execute({ job_id, project, task_id, task, engine, signal }) {
    check(
      !this.#current &&
        (!this.#project || project === this.#project) &&
        task.risk === "elevated" &&
        task.retries === 0,
    );
    if (task.kind !== "review")
      check(
        this.#allowChange && task.kind === "change" && task.engine === "codex",
      );
    return new Promise((resolve, reject) => {
      const ticket = randomUUID();
      this.#current = {
        offer: {
          ticket,
          job_id,
          project,
          task_id,
          engine,
          policy: digest(task),
          deadline: Date.now() + task.timeoutMs,
        },
        task,
        resolve,
      };
      signal.addEventListener(
        "abort",
        () => {
          if (this.#current?.offer.ticket === ticket) {
            clearTimeout(this.#current.timeout);
            this.#current = null;
            reject(new Error("STOP"));
          }
        },
        { once: true },
      );
    });
  }
  // Una consulta de actividad nunca concede ni prolonga la reserva.
  active(ticket, job_id) {
    const c = this.#current;
    return !!c && !c.pending && c.offer.job_id === job_id &&
      c.offer.ticket === ticket && Date.now() < c.offer.deadline;
  }
  poll(core, snapshot) {
    this.last = Date.now();
    if (snapshot !== undefined) {
      const list = (xs) => Array.isArray(xs) && xs.length <= 50;
      const number = (n) => Number.isSafeInteger(n) && n > 0;
      this.snapshot =
        snapshot &&
        number(snapshot.at) &&
        list(snapshot.issues) &&
        snapshot.issues.every(number) &&
        list(snapshot.pulls) &&
        snapshot.pulls.every(
          (p) =>
            number(p?.number) &&
            ["MERGEABLE", "CONFLICTING", "UNKNOWN"].includes(p.mergeable) &&
            [
              "BEHIND",
              "BLOCKED",
              "CLEAN",
              "DIRTY",
              "DRAFT",
              "HAS_HOOKS",
              "UNKNOWN",
              "UNSTABLE",
            ].includes(p.mergeStateStatus) &&
            [
              "",
              "APPROVED",
              "CHANGES_REQUESTED",
              "REVIEW_REQUIRED",
              null,
            ].includes(p.reviewDecision),
        )
          ? snapshot
          : null;
    }
    if (this.#busy || this.#current) return null;
    this.#busy = true;
    const batch = core.tick(this.#project, { waitForBudget: true });
    batch
      .catch(() => {})
      .finally(() => {
        this.#busy = false;
      });
    // tick reserva e inicia el adaptador de forma síncrona antes de su primer await.
    return this.#current?.offer ?? null;
  }
  finish({ ticket, status, tokens, cost_micros, evidence, pr, head }) {
    check(
      this.#current &&
        ticket === this.#current.offer.ticket &&
        !this.#current.pending &&
        ["ok", "blocked", "failed"].includes(status),
    );
    const current = this.#current;
    if (status === "ok") {
      check(typeof evidence === "string" && /^[a-f0-9]{64}$/.test(evidence));
      const { task, offer } = current;
      if (task.kind === "change") {
        check(
          typeof pr === "string" &&
            pr.startsWith("https://github.com/" + task.repository + "/pull/") &&
            typeof head === "string" &&
            /^[a-f0-9]{40}$/.test(head),
        );
        check(
          evidence ===
            digest([offer.job_id, task.revision, JSON.stringify({ pr, head })]),
        );
      }
      current.pending = { status, tokens, cost_micros, evidence, pr, head };
      current.timeout = setTimeout(
        () => {
          if (this.#current !== current) return;
          this.#current = null;
          current.resolve({ status: "failed", tokens, cost_micros });
        },
        Math.max(0, current.offer.deadline - Date.now() - 1000),
      );
      current.timeout.unref();
      return;
    }
    this.#current = null;
    current.resolve({ status, tokens, cost_micros });
  }
  #verified = new WeakSet();
  attest(job_id, evidence) {
    const c = this.#current;
    check(
      c?.pending &&
        c.offer.job_id === job_id &&
        c.pending.evidence === evidence &&
        Date.now() < c.offer.deadline,
    );
    clearTimeout(c.timeout);
    this.#verified.add(c.pending);
    this.#current = null;
    c.resolve(c.pending);
    return { job_id, attested: true };
  }
  verified(result) {
    return this.#verified.delete(result);
  }
}

export function budget(rows, p) {
  const sum = (k) =>
    rows.every((r) => Number.isSafeInteger(r[k]))
      ? rows.reduce((s, r) => s + r[k], 0)
      : null;
  const percent = (100 * rows.length) / p.maxCalls;
  return {
    calls: rows.length,
    max: p.maxCalls,
    windowHours: p.windowMs / 3600000,
    alert: [100, 80, 50].find((n) => percent >= n) ?? 0,
    tokens: sum("tokens"),
    micros: sum("cost_micros"),
  };
}
