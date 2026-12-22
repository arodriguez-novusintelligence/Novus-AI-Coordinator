import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { Coordinator } from "../core/index.mjs";
import { check, granted } from "../core/policy.mjs";
import { Relay, authorized, budget } from "../core/relay.mjs";
import { loadConfig } from "../server/config.mjs";
import { createAuthenticator } from "../server/auth.mjs";
const cfg = loadConfig(process.env.NAC_CONFIG);
const project = process.env.NAC_PROJECT;
const p = cfg.projects[project];
check(
  p &&
    Object.keys(cfg.projects).length === 1 &&
    Object.values(p.tasks).every(
      (t) => t.kind === "review" && t.risk === "elevated" && t.retries === 0,
    ),
);
const relay = new Relay();
const core = new Coordinator({
  ...cfg,
  concurrency: 1,
  adapter: relay,
  verify: ({ result }) => result.status === "ok",
});
const db = new DatabaseSync(cfg.dbPath, { readOnly: true });
const authenticate = createAuthenticator(cfg);
const host = new URL(cfg.http.publicUrl).host;
const hash = process.env.NAC_WORKER_HASH;
check(/^[a-f0-9]{64}$/.test(hash));
let controls = 0,
  count = 0,
  start = Date.now();
const server = createServer(async (req, res) => {
  const send = (status, value = {}) => {
    res.writeHead(status, {
      "content-type": "application/json",
      "cache-control": "no-store",
    });
    res.end(JSON.stringify(value));
  };
  try {
    if (
      req.headers.host !== host ||
      req.method !== "POST" ||
      (req.headers.origin && req.headers.origin !== "https://" + host)
    )
      return send(403);
    if (Date.now() - start > 60000) {
      start = Date.now();
      count = 0;
      controls = 0;
    }
    if (req.url === "/ops/control") {
      const actor = await authenticate(req.headers.authorization);
      if (!actor?.human) return send(403);
      if (++controls > 60) return send(429);
      let raw = "";
      req.setEncoding("utf8");
      for await (const part of req) {
        raw += part;
        check(raw.length <= 2048);
      }
      const { operation, job_id, idempotency_key } = JSON.parse(raw);
      check(["approve_job", "revoke_job"].includes(operation));
      return send(
        200,
        core.request(actor, operation, { project, job_id, idempotency_key }),
      );
    }
    if (req.url === "/ops/status") {
      if (++count > 60) return send(429);
      const actor = await authenticate(req.headers.authorization);
      if (
        !actor ||
        !["list_projects", "list_jobs", "get_usage", "list_tasks"].every((op) =>
          granted(actor, project, op),
        )
      )
        return send(401);
      const rows = db
        .prepare(
          "SELECT tokens,cost_micros FROM calls WHERE project=? AND (started>=? OR settled=0)",
        )
        .all(project, Date.now() - p.windowMs);
      return send(200, {
        project,
        jobs: core.request(actor, "list_jobs", { project }).jobs,
        tasks: Object.keys(p.tasks),
        budget: budget(rows, p),
        last: relay.last,
        github: relay.snapshot,
      });
    }
    if (
      req.url !== "/ops/worker" ||
      !authorized(req.headers.authorization, hash)
    )
      return send(401);
    let raw = "";
    req.setEncoding("utf8");
    for await (const part of req) {
      raw += part;
      check(raw.length <= 16384);
    }
    const data = JSON.parse(raw);
    if (data.op === "poll")
      return send(200, { offer: relay.poll(core, data.github) });
    check(data.op === "finish");
    relay.finish(data);
    send(200);
  } catch {
    send(400);
  }
});
server.requestTimeout = 10000;
server.listen(8788, "127.0.0.1");
