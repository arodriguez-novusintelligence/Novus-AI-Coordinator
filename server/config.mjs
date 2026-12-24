// Carga y valida la configuración privada del servidor MCP.
// El fichero vive fuera del repositorio (NAC_CONFIG) y nunca se versiona.
import { readFileSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { operations } from "../core/index.mjs";
import { lifecycleOperations, lifecycleReads } from "../core/lifecycle.mjs";

export const SERVER_OPERATIONS = Object.freeze(["list_tasks"]);
// configure_project no es una herramienta: permite completar el perfil desde plan_project.
export const LIFECYCLE_GRANTS = Object.freeze([...lifecycleOperations, "configure_project"]);
// Operaciones de ciclo de vida que persisten estado (todas salvo las de solo lectura).
export const LIFECYCLE_WRITES = Object.freeze(LIFECYCLE_GRANTS.filter((o) => !lifecycleReads.includes(o)));
export const WRITE_OPERATIONS = Object.freeze(["submit_job", "cancel_job", "approve_job", "revoke_job", "resolve_job"]);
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
  only(raw, ["schemaVersion", "dbPath", "concurrency", "http", "oauth", "clients", "projects", "lifecycle"], "config");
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

  // Ciclo de vida (#142 P1): proyectos que se pueden crear o registrar y propietarios de
  // GitHub permitidos para cada uno. Es la fuente de confianza; nunca sale de la petición.
  let lifecycle;
  if (raw.lifecycle !== undefined) {
    only(raw.lifecycle, ["owners"], "lifecycle");
    if (!plain(raw.lifecycle.owners) || Object.keys(raw.lifecycle.owners).length === 0) fail("lifecycle.owners obligatorio");
    const owners = {};
    for (const [project, list] of Object.entries(raw.lifecycle.owners)) {
      if (!ID.test(project)) fail(`lifecycle.owners: proyecto no válido «${project}»`);
      if (!Array.isArray(list) || list.length === 0 || !list.every((o) => typeof o === "string" && /^[a-z0-9][a-z0-9-]{0,38}$/i.test(o)))
        fail(`lifecycle.owners.${project}: propietarios no válidos`);
      owners[project] = list.map((o) => o.toLowerCase());
    }
    lifecycle = Object.freeze({ owners: Object.freeze(owners) });
  }
  const lifecycleKnown = new Set(LIFECYCLE_GRANTS);
  if (!Array.isArray(raw.clients) || raw.clients.length === 0) fail("config.clients obligatorio");
  const ids = new Set();
  const hashes = new Set();
  const profiles = new Set();
  const clients = raw.clients.map((c, i) => {
    const where = `clients[${i}]`;
    only(c, ["id", "human", "auth", "grants", "tasks"], where);
    if (!ID.test(c.id ?? "")) fail(`${where}.id no válido`);
    if (ids.has(c.id)) fail(`${where}.id duplicado`);
    ids.add(c.id);
    if (typeof c.human !== "boolean") fail(`${where}.human debe ser booleano`);
    only(c.auth, ["type", "sha256", "subject", "clientId"], `${where}.auth`);
    if (c.auth.type === "token") {
      if (!/^[0-9a-f]{64}$/.test(c.auth.sha256 ?? "")) fail(`${where}.auth.sha256 debe ser SHA-256 en hex`);
      if (hashes.has(c.auth.sha256)) fail(`${where}.auth.sha256 duplicado`);
      hashes.add(c.auth.sha256);
      if (c.auth.clientId !== undefined) fail(`${where}.auth.clientId solo aplica a oauth`);
    } else if (c.auth.type === "oauth") {
      if (!oauth) fail(`${where}: auth oauth sin bloque oauth`);
      if (typeof c.auth.subject !== "string" || !c.auth.subject || c.auth.subject.length > 255) fail(`${where}.auth.subject no válido`);
      // Perfil = sujeto + cliente OAuth. Un mismo usuario puede tener un perfil de lectura
      // genérico y un perfil de envío ligado a un client_id concreto (conector separado).
      if (c.auth.clientId !== undefined && !ID.test(c.auth.clientId)) fail(`${where}.auth.clientId no válido`);
      const profile = `${c.auth.subject}\0${c.auth.clientId ?? ""}`;
      if (profiles.has(profile)) fail(`${where}.auth: sujeto y clientId duplicados`);
      profiles.add(profile);
      // Un perfil OAuth que escribe debe fijar el conector (clientId), para que otros conectores
      // del mismo sujeto no hereden el permiso. Las escrituras de cola exigen además las tareas;
      // las de ciclo de vida no, porque un proyecto reservado puede no tener tareas todavía.
      for (const [project, ops] of Object.entries(c.grants ?? {})) {
        if (!Array.isArray(ops)) continue;
        const queue = ops.some((o) => WRITE_OPERATIONS.includes(o));
        const lifecycleWrite = ops.some((o) => LIFECYCLE_WRITES.includes(o));
        if ((queue || lifecycleWrite) && c.auth.clientId === undefined)
          fail(`${where}: un perfil OAuth con escritura debe fijar auth.clientId`);
        if (queue && !Array.isArray(c.tasks?.[project])) fail(`${where}: un perfil OAuth con escritura debe fijar tasks.${project}`);
      }
    } else fail(`${where}.auth.type debe ser token u oauth`);
    if (!plain(c.grants)) fail(`${where}.grants debe ser un objeto`);
    for (const [project, ops] of Object.entries(c.grants)) {
      const inCore = Object.hasOwn(raw.projects, project);
      const inLifecycle = !!lifecycle && Object.hasOwn(lifecycle.owners, project);
      if (!inCore && !inLifecycle) fail(`${where}.grants: proyecto desconocido «${project}»`);
      if (!Array.isArray(ops)) fail(`${where}.grants.${project}: operación desconocida`);
      for (const o of ops) {
        // Cada operación solo se concede sobre el catálogo que la implementa.
        if (known.has(o) ? !inCore : lifecycleKnown.has(o) ? !inLifecycle : true)
          fail(`${where}.grants.${project}: operación desconocida o fuera de su catálogo «${o}»`);
      }
      if (ops.includes("configure_project") && !ops.includes("plan_project"))
        fail(`${where}.grants.${project}: configure_project exige plan_project`);
    }
    // tasks (opcional): restringe submit_job y list_tasks a tareas concretas por proyecto.
    if (c.tasks !== undefined) {
      if (!plain(c.tasks)) fail(`${where}.tasks debe ser un objeto`);
      for (const [project, list] of Object.entries(c.tasks)) {
        if (!Object.hasOwn(c.grants, project)) fail(`${where}.tasks: proyecto sin grants «${project}»`);
        if (!Array.isArray(list) || list.length === 0 || !list.every((t) => Object.hasOwn(raw.projects[project]?.tasks ?? {}, t)))
          fail(`${where}.tasks.${project}: tarea desconocida`);
      }
    }
    return Object.freeze({
      id: c.id,
      human: c.human,
      auth: { ...c.auth },
      grants: structuredClone(c.grants),
      ...(c.tasks ? { tasks: structuredClone(c.tasks) } : {}),
    });
  });

  return Object.freeze({
    dbPath: raw.dbPath,
    concurrency,
    projects: raw.projects,
    lifecycle,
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
