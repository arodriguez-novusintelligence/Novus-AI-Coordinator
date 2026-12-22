// Servidor MCP remoto: Streamable HTTP sin sesión (POST /mcp, respuestas JSON).
// Orden de controles: Host → ruta/método → Origin → autenticación → rate limit → tamaño → JSON → MCP.
import { createServer } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { buildMcpServer } from "./tools.mjs";
import { errorKind } from "./log.mjs";

class BodyTooLarge extends Error {}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers["content-length"] ?? 0);
    if (declared > limit) return reject(new BodyTooLarge());
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) {
        reject(new BodyTooLarge());
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function windowLimiter({ windowMs, max }, now) {
  const hits = new Map();
  return {
    hit(key) {
      const t = now();
      let e = hits.get(key);
      if (!e || t - e.start >= windowMs) {
        e = { start: t, count: 0 };
        hits.set(key, e);
      }
      e.count += 1;
      if (hits.size > 10000) for (const [k, v] of hits) if (t - v.start >= windowMs) hits.delete(k);
      return e.count <= max ? 0 : Math.ceil((e.start + windowMs - t) / 1000);
    },
    blocked(key) {
      const e = hits.get(key);
      const t = now();
      return e && t - e.start < windowMs && e.count >= max ? Math.ceil((e.start + windowMs - t) / 1000) : 0;
    },
  };
}

function send(res, status, body, headers = {}) {
  if (res.headersSent) return;
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...headers });
  res.end(JSON.stringify(body));
}

export function createHttpServer({ config, core, lifecycle = null, authenticate, log = () => {}, now = Date.now }) {
  const { http } = config;
  const perActor = windowLimiter(http.rateLimit, now);
  const authFailures = windowLimiter(http.authFailureLimit, now);
  // RFC 9728 §3.1: para el recurso https://host/mcp la metadata vive en
// /.well-known/oauth-protected-resource/mcp; se sirve también en la raíz por compatibilidad.
  const METADATA_PATHS = new Set(["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]);
  const metadataUrl = http.publicUrl ? new URL("/.well-known/oauth-protected-resource/mcp", http.publicUrl).href : null;
  const challenge = `Bearer realm="nac"${metadataUrl && config.oauth ? `, resource_metadata="${metadataUrl}"` : ""}`;

  const server = createServer(async (req, res) => {
    const ip = req.socket.remoteAddress ?? "unknown";
    try {
      if (!http.allowedHosts.includes(req.headers.host ?? "")) return send(res, 403, { error: "HOST_NOT_ALLOWED" });
      const path = new URL(req.url ?? "/", "http://local").pathname;

      if (req.method === "GET" && path === "/healthz") return send(res, 200, { ok: true });
      if (req.method === "GET" && METADATA_PATHS.has(path) && config.oauth)
        return send(res, 200, {
          resource: new URL("/mcp", http.publicUrl).href,
          authorization_servers: config.oauth.authorizationServers,
          bearer_methods_supported: ["header"],
          ...(config.oauth.requiredScope ? { scopes_supported: [config.oauth.requiredScope] } : {}),
          resource_name: "Novus AI Coordinator",
        });
      if (path !== "/mcp") return send(res, 404, { error: "NOT_FOUND" });
      if (req.method !== "POST") return send(res, 405, { error: "METHOD_NOT_ALLOWED" }, { allow: "POST" });

      const origin = req.headers.origin;
      if (origin !== undefined && !http.allowedOrigins.includes(origin)) return send(res, 403, { error: "ORIGIN_NOT_ALLOWED" });

      const wait = authFailures.blocked(ip);
      if (wait) return send(res, 429, { error: "RATE_LIMITED" }, { "retry-after": String(wait) });
      const actor = await authenticate(req.headers.authorization);
      if (!actor) {
        authFailures.hit(ip);
        log({ event: "auth_denied", ip });
        return send(res, 401, { error: "UNAUTHENTICATED" }, { "www-authenticate": challenge });
      }
      const retry = perActor.hit(actor.id);
      if (retry) return send(res, 429, { error: "RATE_LIMITED" }, { "retry-after": String(retry) });

      const raw = await readBody(req, http.maxBodyBytes);
      let body;
      try {
        body = JSON.parse(raw);
      } catch {
        return send(res, 400, { error: "INVALID_JSON" });
      }

      const mcp = buildMcpServer({ actor, core, projects: config.projects, lifecycle, lifecycleProjects: config.lifecycle?.owners ?? {}, log });
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      res.on("close", () => {
        transport.close().catch(() => {});
        mcp.close().catch(() => {});
      });
      await mcp.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch (e) {
      if (e instanceof BodyTooLarge) return send(res, 413, { error: "PAYLOAD_TOO_LARGE" }, { connection: "close" });
      log({ event: "http_error", error: errorKind(e) });
      send(res, 500, { error: "INTERNAL" });
    }
  });
  server.requestTimeout = 15000;
  server.headersTimeout = 10000;
  server.keepAliveTimeout = 5000;
  return server;
}
