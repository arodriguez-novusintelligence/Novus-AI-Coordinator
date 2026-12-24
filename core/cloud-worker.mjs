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
    if ([502, 503, 504].includes(response.status)) {
      await response.body?.cancel().catch(() => {});
      check(false, "WORKER_UNAVAILABLE");
    }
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

function transient(error) {
  return (
    error.name === "TimeoutError" ||
    [
      "WORKER_UNAVAILABLE",
      "ECONNRESET",
      "ECONNREFUSED",
      "ETIMEDOUT",
      "EAI_AGAIN",
      "ENETUNREACH",
      "UND_ERR_SOCKET",
      "UND_ERR_CONNECT_TIMEOUT",
    ].includes(error.cause?.code ?? error.code)
  );
}

async function retryTransient(action, signal) {
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    try {
      return await action();
    } catch (error) {
      if (!transient(error) || attempt >= 2) throw error;
      await sleep(500 * (attempt + 1), undefined, { signal });
    }
  }
}

// Una instancia por proyecto y usuario de servicio. Nunca ejecutar texto del modelo.
export class CloudWorker {
  #nextBase = 0;
  #baseReady = false;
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
    let maxPromptBytes = 0,
      maxOutputTokens = 0;
    for (const b of Object.values(this.cfg.bindings)) {
      validateModel(b);
      maxPromptBytes = Math.max(maxPromptBytes, Buffer.byteLength(b.prompt));
      maxOutputTokens = Math.max(maxOutputTokens, b.maxOutput);
    }
    return {
      project: r.project,
      matches: true,
      enabled: r.enabled === true && r.maxCalls === 1,
      maxCalls: r.maxCalls,
      windowMs: r.windowMs,
      maxPromptBytes,
      maxOutputTokens,
      maxOutputTokensPerWindow:
        positive(r.maxCalls) &&
        Number.isSafeInteger(r.maxCalls * maxOutputTokens)
          ? r.maxCalls * maxOutputTokens
          : null,
      queued: r.queued === true,
    };
  }
  async once(signal) {
    const c = this.cfg;
    const inspection = await this.inspect(signal);
    check(c.enabled === true && inspection.enabled, "CONTROL_DISABLED");
    privatePath(c.stateDir, true);
    for (const b of Object.values(c.bindings)) {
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
      // Solo se reutiliza el filtro previo al poll, nunca la autorización para invocar.
      if (this.now() >= this.#nextBase) {
        this.#nextBase = this.now() + 600000;
        this.#baseReady = false;
        await this.preflight(changes[0].task, signal);
        this.#baseReady = true;
      }
      if (!this.#baseReady) return { status: "idle" };
    }
    const { offer } = await this.post({ op: "poll" }, signal);
    if (offer === null) return { status: "idle" };
    const { job_id, ticket } = offer;
    check(
      typeof job_id === "string" &&
        uuid.test(job_id) &&
        typeof ticket === "string" &&
        uuid.test(ticket),
    );
    const dir = join(c.stateDir, job_id);
    let prepared;
    try {
      prepared = await this.#prepare(offer, signal);
      mkdirSync(dir, { mode: 0o700 });
    } catch (error) {
      // Un intento previo podría haber producido efectos. Solo ENOENT permite cerrar.
      try {
        if (
          error.code !== "EEXIST" &&
          !lstatSync(dir, { throwIfNoEntry: false })
        ) {
          const close = AbortSignal.timeout(26000);
          const blocked = { op: "finish", ticket, status: "blocked", tokens: 0 };
          await retryTransient(() => this.post(blocked, close), close);
        }
      } catch {
        // Sin confirmación, conservar la recuperación por caducidad.
      }
      throw error;
    }
    return this.#run(offer, dir, prepared);
  }
  async #prepare(offer, signal) {
    const c = this.cfg;
    const { job_id, task_id, project, engine, ticket, deadline } = offer;
    check(
      project === c.project &&
        typeof task_id === "string" &&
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
    const beat = async () => {
      const r = await this.post({ op: "heartbeat", ticket, job_id }, stop);
      check(r.active === true, "LEASE_LOST");
      stop.throwIfAborted();
    };
    if (t.kind === "change") await this.preflight(t, stop);
    await beat();
    return { controller, stop, beat, b, t };
  }
  async #run(offer, dir, { controller, stop, beat, b, t }) {
    const { job_id, task_id, project, engine, ticket, deadline } = offer;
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
    let publicationStarted = false;
    let pending;
    const heartbeat = () =>
      (pending ??= retryTransient(beat, stop).finally(() => {
        pending = undefined;
      }));
    const watch = setInterval(() => {
      if (pending) return;
      heartbeat().catch((error) => {
        if (!publicationStarted || !transient(error)) controller.abort();
      });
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
        // El latido periódico puede seguir pendiente al recibir el recibo.
        publicationStarted = true;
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
      // El relay valida el ticket. Un corte tras publicar no invalida el recibo.
      try {
        await heartbeat();
      } catch (error) {
        if (!receipt.pr || !transient(error)) throw error;
        stop.throwIfAborted();
      }
      await this.post({ op: "finish", ticket, ...outcome }, stop);
      return { job_id, engine, status: ok ? "awaiting_attestation" : "failed" };
    } finally {
      clearInterval(watch);
      controller.abort();
    }
  }
}
