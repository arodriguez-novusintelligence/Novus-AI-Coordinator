import { buildProbes, probeReply } from "../core/probe.mjs";
import { control, describe, limiter } from "../core/presence.mjs";
import { buildApprovals, challengeFor, webauthnControl } from "../server/webauthn-control.mjs";
import { approvalPage } from "../server/approval-page.mjs";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";

import { check, granted } from "../core/policy.mjs";
import { authorized, budget } from "../core/relay.mjs";
import { loadConfig } from "../server/config.mjs";
import { createAuthenticator } from "../server/auth.mjs";
import { buildWorkers } from "../core/workers.mjs";
import { cloudStatus } from "../core/cloud-status.mjs";

const cfg = loadConfig(process.env.NAC_CONFIG);
const primary = process.env.NAC_PROJECT;
const workers = buildWorkers(cfg, process.env, (projects) => buildApprovals(cfg, projects, process.env));
const probes = buildProbes(cfg, workers, process.env);
const db = new DatabaseSync(cfg.dbPath, { readOnly: true });
const authenticate = createAuthenticator(cfg);
const host = new URL(cfg.http.publicUrl).host;
const allowStatus = limiter();
const allowControl = limiter(60);
// Selección del método de aprobación: touch (por defecto), webauthn o ambos.
// buildWorkers resolvió WebAuthn por proyecto (worker.webauthn, vía buildApprovals) antes de validar allowChanges.
const approvals = new Map(
  [...workers].filter(([, w]) => w.webauthn).map(([project, w]) => [project, w.webauthn]),
);
// La página de aprobación solo existe si algún proyecto tiene WebAuthn habilitado; la de
// enrolamiento, solo durante el registro presencial (NAC_WEBAUTHN_ENROLL=1). Ninguna recibe datos.
const webauthnOn = approvals.size > 0;
const pages = {
  "/ops/approve": webauthnOn && approvalPage("approve"),
  "/ops/enroll": process.env.NAC_WEBAUTHN_ENROLL === "1" && approvalPage("enroll"),
};
async function body(req, max) {
  let raw = "";
  req.setEncoding("utf8");
  for await (const part of req) {
    raw += part;
    check(raw.length <= max);
  }
  return JSON.parse(raw);
}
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
      (req.headers.origin && req.headers.origin !== "https://" + host)
    )
      return send(403);
    if (req.method === "GET" && Object.hasOwn(pages, req.url) && pages[req.url]) {
      res.writeHead(200, pages[req.url].headers);
      return res.end(pages[req.url].body);
    }
    if (req.method !== "POST") return send(403);
    const project = req.headers["x-nac-project"] ?? primary;
    if (!Object.hasOwn(cfg.projects, project)) return send(403);
    const p = cfg.projects[project];
    const { relay, hash, actorId, pin, bindings, touch, core } =
      workers.get(project) ?? {};
    const webauthn = approvals.get(project);
    if (req.url.startsWith("/ops/webauthn/")) {
      // Mismo origen: la página de aprobación. Sin cookies ni credenciales opacas.
      if (!webauthn) return send(404);
      if (!allowControl({ id: "control" })) return send(429);
      if (
        req.headers.authorization !== undefined ||
        req.headers.cookie !== undefined ||
        req.headers.origin !== "https://" + host
      )
        return send(403);
      try {
        const data = await body(req, 4096);
        if (req.url === "/ops/webauthn/options") {
          check(Object.keys(data).every((k) => ["operation", "job_id", "evidence"].includes(k)));
          const at = Date.now();
          const { job, signed } = describe({
            data: { ...data, at, evidence: data.evidence || "" },
            db,
            host,
            project,
            policy: p,
            bindings,
          });
          challengeFor(signed);
          return send(200, {
            ...signed,
            status: job.status,
            rpId: webauthn.rpId,
            credentials: [...webauthn.credentials.keys()],
          });
        }
        check(req.url === "/ops/webauthn/approve");
        return send(
          200,
          webauthnControl({
            wa: webauthn,
            data,
            core,
            db,
            relay,
            host,
            project,
            policy: p,
            bindings,
          }),
        );
      } catch {
        return send(403);
      }
    }
    if (req.url === "/ops/control") {
      if (!touch) return send(404);
      if (!allowControl({ id: "control" })) return send(429);
      if (
        req.headers.authorization !== undefined ||
        req.headers.cookie !== undefined ||
        req.headers.origin !== undefined
      )
        return send(403);
      let raw = "";
      req.setEncoding("utf8");
      for await (const part of req) {
        raw += part;
        check(raw.length <= 2048);
      }
      try {
        return send(
          200,
          control({
            data: JSON.parse(raw),
            core,
            db,
            relay,
            host,
            project,
            policy: p,
            pin,
            bindings,
            actorId,
          }),
        );
      } catch {
        return send(403);
      }
    }
    if (req.url === "/ops/status") {
      const actor = await authenticate(req.headers.authorization);
      if (
        !actor ||
        !["list_projects", "list_jobs", "get_usage", "list_tasks"].every((op) =>
          granted(actor, project, op),
        )
      )
        return send(401);
      if (!allowStatus(actor)) return send(429);
      const rows = db
        .prepare(
          "SELECT tokens,cost_micros FROM calls WHERE project=? AND (started>=? OR settled=0)",
        )
        .all(project, Date.now() - p.windowMs);
      return send(200, {
        project,
        jobs: workers.get(primary).core.request(actor, "list_jobs", { project })
          .jobs,
        tasks: Object.keys(p.tasks),
        budget: budget(rows, p),
        last: relay?.last ?? 0,
        github: relay?.snapshot ?? null,
      });
    }
    const probe = probes.get(project);
    if (
      req.url !== "/ops/worker" ||
      (!relay && !probe) ||
      !authorized(req.headers.authorization, probe?.hash ?? hash)
    )
      return send(401);
    let raw = "";
    req.setEncoding("utf8");
    for await (const part of req) {
      raw += part;
      check(raw.length <= 16384);
    }
    const data = JSON.parse(raw);
    if (probe) return send(200, probeReply(probe, req.headers.authorization, data));
    if (["inspect", "heartbeat", "standby"].includes(data.op))
      return send(200, cloudStatus({
        ...workers.get(project), data, project, db, policy: p,
      }));
    if (data.op === "poll") {
      const offer = relay.poll(core, data.github);
      return send(200, {
        offer: offer ? { ...offer, binding: bindings[offer.task_id] } : null,
      });
    }
    check(data.op === "finish");
    relay.finish(data);
    send(200);
  } catch {
    send(400);
  }
});
server.requestTimeout = 10000;
server.listen(8788, "127.0.0.1");
