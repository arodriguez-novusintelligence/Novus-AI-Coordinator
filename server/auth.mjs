// Autenticación de clientes MCP remotos.
// - Token opaco: el servidor solo conoce su SHA-256 (config privada).
// - OAuth 2.1: JWT firmado por el servidor de autorización configurado
//   (issuer, audience, JWKS); el «sub» se asocia a un cliente de la config.
// La identidad y los permisos salen siempre de la configuración, nunca de la petición.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createRemoteJWKSet, jwtVerify } from "jose";

const BEARER = /^Bearer ([A-Za-z0-9._~+/=-]{20,4096})$/;

export function hashToken(token) {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export function newToken() {
  const token = "nac_" + randomBytes(32).toString("base64url");
  return { token, sha256: hashToken(token) };
}

const actorOf = (c) => Object.freeze({ id: c.id, human: c.human, grants: structuredClone(c.grants) });

export function createAuthenticator(config, { jwks } = {}) {
  const tokens = config.clients
    .filter((c) => c.auth.type === "token")
    .map((c) => ({ client: c, digest: Buffer.from(c.auth.sha256, "hex") }));
  const subjects = new Map(config.clients.filter((c) => c.auth.type === "oauth").map((c) => [c.auth.subject, c]));
  const oauth = config.oauth;
  const keyset = oauth ? (jwks ?? createRemoteJWKSet(new URL(oauth.jwksUrl), { timeoutDuration: 5000 })) : null;

  return async function authenticate(header) {
    const m = BEARER.exec(typeof header === "string" ? header : "");
    if (!m) return null;
    const token = m[1];

    if (keyset && token.split(".").length === 3) {
      try {
        const { payload } = await jwtVerify(token, keyset, {
          issuer: oauth.issuer,
          audience: oauth.audience,
          algorithms: oauth.algorithms,
          clockTolerance: 30,
          requiredClaims: ["sub", "exp"],
        });
        if (oauth.requiredScope) {
          const scopes = typeof payload.scope === "string" ? payload.scope.split(" ") : [];
          if (!scopes.includes(oauth.requiredScope)) return null;
        }
        const client = subjects.get(payload.sub);
        return client ? actorOf(client) : null;
      } catch {
        return null;
      }
    }

    const digest = createHash("sha256").update(token, "utf8").digest();
    let match = null;
    for (const t of tokens) if (timingSafeEqual(digest, t.digest)) match = t.client;
    return match ? actorOf(match) : null;
  };
}
