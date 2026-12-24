import {
  mkdirSync,
  readFileSync,
  writeFileSync,
  lstatSync,
  realpathSync,
} from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { join } from "node:path";
import { check, digest, identifier, object, positive } from "./policy.mjs";
import { generate, boundedJSON, validateModel } from "./cloud-model.mjs";
import { proposal, validatePilot } from "./pilot-pr.mjs";

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

export function privatePath(path, folder = false) {
  const stat = lstatSync(path);
  check(
    realpathSync(path) === path &&
      stat.uid === process.getuid() &&
      !(stat.mode & 0o077) &&
      (folder ? stat.isDirectory() : stat.isFile()),
  );
}

export function transport({ url, project, token }, request = fetch) {
  const target = new URL(url);
  check(
    identifier(project) &&
      /^[A-Za-z0-9_-]{43}$/.test(token) &&
      target.protocol === "https:" &&
      url === target.origin + "/ops/worker",
  );
  return async (data, signal) => {
    const timeout = AbortSignal.timeout(8000);
    const response = await request(url, {
      method: "POST",
      redirect: "error",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      headers: {
        authorization: "Bearer " + token,
        "x-nac-project": project,
        "content-type": "application/json",
      },
      body: JSON.stringify(data),
    });
    check(response.status !== 401, "WORKER_UNAUTHORIZED");
    return boundedJSON(response, 16384);
  };
}

export function catalog(config) {
  check(
    identifier(config.project) &&
      object(config.bindings) &&
      Object.keys(config.bindings).length > 0,
  );
  return digest(
    Object.fromEntries(
      Object.entries(config.bindings).map(([id, b]) => {
        const t = b.task;
        check(
          identifier(id) &&
            t.engine === b.engine &&
            ["codex", "claude"].includes(t.engine) &&
            t.risk === "elevated" &&
            t.retries === 0 &&
            /^[a-f0-9]{40}$/.test(t.revision) &&
            b.revision === t.revision &&
            positive(t.timeoutMs) &&
            t.timeoutMs <= 3600000,
        );
        if (t.kind === "change") {
          validatePilot(t);
          check(
            b.branch === t.branch &&
              b.repository === t.repository &&
              b.head === t.revision,
          );
        } else
          check(
            t.kind === "review" &&
              !b.allowWrite &&
              typeof b.expected === "string" &&
              !!b.expected.trim(),
          );
        return [id, { policy: digest(t), binding: digest(b) }];
      }),
    ),
  );
}

// La marca solo evita enviar antes de tiempo. El publicador verifica ambas firmas.
async function waitForQA(payload, signal) {
  const marker = join("/run/nac-qa", digest(payload) + ".ready");
  while (true) {
    signal.throwIfAborted();
    try {
      const file = lstatSync(marker);
      check(
        file.isFile() &&
          file.size <= 65 &&
          file.uid !== process.getuid() &&
          !(file.mode & 0o022) &&
          readFileSync(marker, "utf8").trim() === digest(payload),
      );
      return;
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
    }
    await sleep(2000, undefined, { signal });
  }
}

// Sin token de GitHub. Ante error de red, cuota o referencia inesperada no tomar la oferta.
export async function freshBase(t, signal, request = fetch) {
  validatePilot(t);
  const get = (path) =>
    request("https://api.github.com/repos/" + t.repository + "/" + path, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
      redirect: "error",
      headers: { accept: "application/vnd.github+json" },
    });
  const main = await boundedJSON(await get("git/ref/heads/main"));
  check(main.object?.sha === t.revision, "STALE_BASE");
  const branch = await get("git/ref/heads/" + t.branch);
  check(branch.status === 404, "BRANCH_UNAVAILABLE");
  const tree = await boundedJSON(
    await get("git/trees/" + t.revision + "?recursive=1"),
    4194304,
  );
  check(
    tree.truncated === false &&
      Array.isArray(tree.tree) &&
      t.paths.every(
        (p) =>
          !tree.tree.some(
            (entry) =>
              entry.path === p ||
              (entry.type !== "tree" && p.startsWith(entry.path + "/")),
          ),
      ),
    "PATH_UNAVAILABLE",
  );
}

// Una instancia por proyecto y usuario de servicio. Nunca ejecutar texto del modelo.
export class CloudWorker {
  constructor({
    config,
    post,
    invoke = generate,
    secrets,
    publish,
    qa = waitForQA,
    preflight = freshBase,
    now = Date.now,
  }) {
    this.cfg = structuredClone(config);
    this.catalog = catalog(this.cfg);
    this.post = post;
    this.invoke = invoke;
    this.secrets = secrets;
    this.publish = publish;
    this.now = now;
    this.qa = qa;
    this.preflight = preflight;
  }
  async inspect(signal) {
    const r = await this.post({ op: "inspect", catalog: this.catalog }, signal);
    check(
      r.project === this.cfg.project && r.matches === true,
      "CATALOG_MISMATCH",
    );
    return {
      project: r.project,
      matches: true,
      enabled: r.enabled === true,
      queued: r.queued === true,
    };
  }
  async once(signal) {
    const c = this.cfg;
    const inspection = await this.inspect(signal);
    check(c.enabled === true && inspection.enabled, "CONTROL_DISABLED");
    privatePath(c.stateDir, true);
    for (const b of Object.values(c.bindings)) {
      validateModel(b);
      check(
        this.secrets[b.engine] &&
          positive(b.maxOutput) &&
          b.maxOutput <= 32768 &&
          b.expires > this.now() &&
          Number.isSafeInteger(b.expires) &&
          !b.task.costMicros &&
          !b.task.tokens,
        "CAPABILITY_MISSING",
      );
      if (b.task.kind === "change")
        check(
          c.allowChanges === true &&
            b.allowWrite === true &&
            typeof this.publish === "function",
          "NO_PUBLISHER",
        );
    }
    const changes = Object.values(c.bindings).filter(
      (b) => b.task.kind === "change",
    );
    if (changes.length) {
      check(changes.length === 1 && Object.keys(c.bindings).length === 1);
      if (!inspection.queued) {
        await this.post({ op: "standby", catalog: this.catalog }, signal);
        return { status: "idle" };
      }
      await this.preflight(changes[0].task, signal);
    }
    const { offer } = await this.post({ op: "poll" }, signal);
    if (offer === null) return { status: "idle" };
    const { job_id, task_id, project, engine, ticket, deadline } = offer;
    check(
      project === c.project &&
        uuid.test(job_id) &&
        uuid.test(ticket) &&
        Object.hasOwn(c.bindings, task_id) &&
        Number.isSafeInteger(deadline),
    );
    const b = c.bindings[task_id],
      t = b.task;
    check(
      engine === b.engine &&
        offer.policy === digest(t) &&
        offer.binding === digest(b),
    );
    const remaining = Math.min(
      t.timeoutMs,
      deadline - this.now() - 65000,
      b.expires - this.now(),
    );
    check(remaining > 0 && remaining <= 3600000, "EXPIRED");
    const controller = new AbortController();
    const stop = AbortSignal.any([
      signal,
      controller.signal,
      AbortSignal.timeout(remaining),
    ]);
    const heartbeat = async () => {
      const r = await this.post({ op: "heartbeat", ticket, job_id }, stop);
      check(r.active === true, "LEASE_LOST");
      stop.throwIfAborted();
    };
    if (t.kind === "change") await this.preflight(t, stop);
    await heartbeat();
    const dir = join(c.stateDir, job_id);
    // Crear exclusivamente antes del primer efecto externo. No repetir tras una caída.
    mkdirSync(dir, { mode: 0o700 });
    const save = (name, data) =>
      writeFileSync(join(dir, name), data, { flag: "wx", mode: 0o600 });
    save(
      "started.json",
      JSON.stringify({
        job_id,
        task_id,
        project,
        engine,
        revision: t.revision,
        at: this.now(),
      }),
    );
    let busy = false;
    const watch = setInterval(async () => {
      if (busy) return;
      busy = true;
      try {
        await heartbeat();
      } catch {
        controller.abort();
      } finally {
        busy = false;
      }
    }, 3000);
    try {
      const result = await this.invoke(
        structuredClone(b),
        this.secrets[engine],
        stop,
      );
      await heartbeat();
      let { answer } = result;
      let receipt = {};
      const change = t.kind === "change";
      if (change && answer) {
        const files = proposal(t, answer);
        await heartbeat();
        const payload = {
          job_id,
          task_id,
          project,
          policy: offer.policy,
          binding: offer.binding,
          revision: t.revision,
          files,
          deadline,
        };
        save("proposal.json", JSON.stringify(payload));
        await this.qa(structuredClone(payload), stop);
        await heartbeat();
        const publication = await this.publish(payload, stop);
        const prefix = "https://github.com/" + t.repository + "/pull/";
        check(
          publication.pr.startsWith(prefix) &&
            /^[1-9][0-9]*$/.test(publication.pr.slice(prefix.length)) &&
            /^[a-f0-9]{40}$/.test(publication.head),
        );
        receipt = { pr: publication.pr, head: publication.head };
        answer = JSON.stringify(receipt);
      }
      const ok = !!answer && (change || answer.includes(b.expected));
      const outcome = {
        status: ok ? "ok" : "failed",
        tokens: result.tokens,
        cost_micros: result.cost_micros,
        ...(ok
          ? { evidence: digest([job_id, t.revision, answer]), ...receipt }
          : {}),
      };
      if (ok) save("review.txt", answer);
      save("result.json", JSON.stringify({ ...outcome, at: this.now() }));
      await heartbeat();
      await this.post({ op: "finish", ticket, ...outcome }, stop);
      return { job_id, engine, status: ok ? "awaiting_attestation" : "failed" };
    } finally {
      clearInterval(watch);
      controller.abort();
    }
  }
}
