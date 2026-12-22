// Carga y valida la configuración privada del servidor MCP.
// El fichero vive fuera del repositorio (NAC_CONFIG) y nunca se versiona.
import { readFileSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { operations } from "../core/index.mjs";

export const SERVER_OPERATIONS = Object.freeze(["list_tasks"]);
const ID = /^[a-zA-Z0-9][a-zA-Z0-9_.:@-]{0,127}$/;
const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost"]);

export class ConfigError extends Error {}
const fail = (msg) => {
  throw new ConfigError(msg);
};
const plain = (v) =>
  !!v && typeof v === "object" && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
const only = (obj, allowed, where) => {
  if (!plain(obj)) fail(`${where}: debe ser un objeto`);
  for (const k of Object.keys(obj)) if (!allowed.includes(k)) fail(`${where}: campo no admitido «${k}»`);
};
const https = (v, where) => {
  let u;
  try {
    u = new URL(v);
  } catch {
    fail(`${where}: URL no válida`);
  }
  if (u.protocol !== "https:") fail(`${where}: debe usar https`);
  return u.href;
};

export function validateConfig(raw) {
  only(raw, ["schemaVersion", "dbPath", "concurrency", "http", "oauth", "clients", "projects"], "config");
  if (raw.schemaVersion !== 1) fail("config.schemaVersion debe ser 1");
  if (typeof raw.dbPath !== "string" || !isAbsolute(raw.dbPath)) fail("config.dbPath debe ser una ruta absoluta");
  const concurrency = raw.concurrency ?? 1;
  if (![1, 2].includes(concurrency)) fail("config.concurrency debe ser 1 o 2");

  const h = raw.http;
  only(h, ["host", "port", "publicUrl", "allowedHosts", "allowedOrigins", "allowNonLoopback", "maxBodyBytes", "rateLimit", "authFailureLimit"], "http");
  const host = h.host ?? "127.0.0.1";
  if (!LOOPBACK.has(host) && h.allowNonLoopback !== true)
    fail("http.host no es loopback: publícalo tras un proxy/túnel TLS o declara allowNonLoopback");
  if (!Number.isInteger(h.port) || h.port < 0 || h.port > 65535) fail("http.port no válido");
  if (!Array.isArray(h.allowedHosts) || h.allowedHosts.length === 0 || !h.allowedHosts.every((x) => typeof x === "string" && x))
    fail("http.allowedHosts debe listar los Host aceptados");
  const allowedOrigins = h.allowedOrigins ?? [];
  if (!Array.isArray(allowedOrigins)) fail("http.allowedOrigins debe ser una lista");
  const publicUrl = h.publicUrl === undefined ? undefined : https(h.publicUrl, "http.publicUrl");
  const maxBodyBytes = h.maxBodyBytes ?? 65536;
  if (!Number.isInteger(maxBodyBytes) || maxBodyBytes < 1024 || maxBodyBytes > 1048576) fail("http.maxBodyBytes fuera de rango");
  const rate = (v, d, where) => {
    const r = v ?? d;
    only(r, ["windowMs", "max"], where);
    if (!Number.isInteger(r.windowMs) || r.windowMs < 1000 || !Number.isInteger(r.max) || r.max < 1) fail(`${where} no válido`);
    return { windowMs: r.windowMs, max: r.max };
  };

  let oauth;
  if (raw.oauth !== undefined) {
    only(raw.oauth, ["issuer", "audience", "jwksUrl", "authorizationServers", "requiredScope", "algorithms"], "oauth");
    if (!publicUrl) fail("oauth requiere http.publicUrl (recurso protegido)");
    if (typeof raw.oauth.audience !== "string" || !raw.oauth.audience) fail("oauth.audience obligatorio");
    oauth = {
      issuer: https(raw.oauth.issuer, "oauth.issuer"),
      audience: raw.oauth.audience,
      jwksUrl: https(raw.oauth.jwksUrl, "oauth.jwksUrl"),
      authorizationServers: (raw.oauth.authorizationServers ?? [raw.oauth.issuer]).map((x) => https(x, "oauth.authorizationServers")),
      requiredScope: raw.oauth.requiredScope,
      algorithms: raw.oauth.algorithms ?? ["RS256", "ES256"],
    };
    if (oauth.requiredScope !== undefined && (typeof oauth.requiredScope !== "string" || !/^[\x21-\x7e]+$/.test(oauth.requiredScope)))
      fail("oauth.requiredScope no válido");
    if (!Array.isArray(oauth.algorithms) || oauth.algorithms.some((a) => !/^(RS|ES|PS)(256|384|512)$/.test(a)))
      fail("oauth.algorithms solo admite RS*, ES* o PS*");
  }

  if (!plain(raw.projects)) fail("config.projects obligatorio");
  const known = new Set([...operations, ...SERVER_OPERATIONS]);
  if (!Array.isArray(raw.clients) || raw.clients.length === 0) fail("config.clients obligatorio");
  const ids = new Set();
  const hashes = new Set();
  const subjects = new Set();
  const clients = raw.clients.map((c, i) => {
    const where = `clients[${i}]`;
    only(c, ["id", "human", "auth", "grants"], where);
    if (!ID.test(c.id ?? "")) fail(`${where}.id no válido`);
    if (ids.has(c.id)) fail(`${where}.id duplicado`);
    ids.add(c.id);
    if (typeof c.human !== "boolean") fail(`${where}.human debe ser booleano`);
    only(c.auth, ["type", "sha256", "subject"], `${where}.auth`);
    if (c.auth.type === "token") {
      if (!/^[0-9a-f]{64}$/.test(c.auth.sha256 ?? "")) fail(`${where}.auth.sha256 debe ser SHA-256 en hex`);
      if (hashes.has(c.auth.sha256)) fail(`${where}.auth.sha256 duplicado`);
      hashes.add(c.auth.sha256);
    } else if (c.auth.type === "oauth") {
      if (!oauth) fail(`${where}: auth oauth sin bloque oauth`);
      if (typeof c.auth.subject !== "string" || !c.auth.subject || c.auth.subject.length > 255) fail(`${where}.auth.subject no válido`);
      if (subjects.has(c.auth.subject)) fail(`${where}.auth.subject duplicado`);
      subjects.add(c.auth.subject);
    } else fail(`${where}.auth.type debe ser token u oauth`);
    if (!plain(c.grants)) fail(`${where}.grants debe ser un objeto`);
    for (const [project, ops] of Object.entries(c.grants)) {
      if (!Object.hasOwn(raw.projects, project)) fail(`${where}.grants: proyecto desconocido «${project}»`);
      if (!Array.isArray(ops) || !ops.every((o) => known.has(o))) fail(`${where}.grants.${project}: operación desconocida`);
    }
    return Object.freeze({ id: c.id, human: c.human, auth: { ...c.auth }, grants: structuredClone(c.grants) });
  });

  return Object.freeze({
    dbPath: raw.dbPath,
    concurrency,
    projects: raw.projects,
    clients,
    oauth,
    http: {
      host,
      port: h.port,
      publicUrl,
      allowedHosts: [...h.allowedHosts],
      allowedOrigins: [...allowedOrigins],
      maxBodyBytes,
      rateLimit: rate(h.rateLimit, { windowMs: 60000, max: 60 }, "http.rateLimit"),
      authFailureLimit: rate(h.authFailureLimit, { windowMs: 300000, max: 20 }, "http.authFailureLimit"),
    },
  });
}

export function loadConfig(path) {
  if (typeof path !== "string" || !isAbsolute(path)) fail("NAC_CONFIG debe ser una ruta absoluta");
  const st = statSync(path);
  if (process.platform !== "win32") {
    if ((st.mode & 0o077) !== 0) fail("la configuración privada no puede ser legible por grupo u otros (chmod 600)");
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) fail("la configuración debe pertenecer al usuario del proceso");
  }
  return validateConfig(JSON.parse(readFileSync(path, "utf8")));
}
