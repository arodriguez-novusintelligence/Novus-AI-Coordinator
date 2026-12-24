// Autenticador WebAuthn simulado para pruebas deterministas. Resultado simulado: no sustituye
// la prueba física con una passkey real.
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { challengeFor } from "../../server/webauthn-control.mjs";

const sha256 = (d) => createHash("sha256").update(d).digest();
export const RP = Object.freeze({ id: "nac.example.invalid", origin: "https://nac.example.invalid" });

// Codificador CBOR mínimo (solo para construir attestationObject en pruebas).
export function cbor(v) {
  const head = (major, n) => {
    if (n < 24) return Buffer.from([(major << 5) | n]);
    if (n < 256) return Buffer.from([(major << 5) | 24, n]);
    if (n < 65536) {
      const b = Buffer.alloc(3);
      b[0] = (major << 5) | 25;
      b.writeUInt16BE(n, 1);
      return b;
    }
    const b = Buffer.alloc(5);
    b[0] = (major << 5) | 26;
    b.writeUInt32BE(n, 1);
    return b;
  };
  if (typeof v === "number") return v >= 0 ? head(0, v) : head(1, -1 - v);
  if (Buffer.isBuffer(v)) return Buffer.concat([head(2, v.length), v]);
  if (typeof v === "string") {
    const b = Buffer.from(v, "utf8");
    return Buffer.concat([head(3, b.length), b]);
  }
  if (Array.isArray(v)) return Buffer.concat([head(4, v.length), ...v.map(cbor)]);
  if (v instanceof Map)
    return Buffer.concat([head(5, v.size), ...[...v].flatMap(([k, x]) => [cbor(k), cbor(x)])]);
  throw new Error("tipo CBOR no admitido");
}

export function authenticator({ type = "ec" } = {}) {
  const pair =
    type === "ed25519"
      ? generateKeyPairSync("ed25519")
      : generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const rawId = randomBytes(32);
  const id = rawId.toString("base64url");
  const spki = pair.publicKey.export({ type: "spki", format: "der" }).toString("base64");
  const alg = type === "ed25519" ? -8 : -7;
  const signWith = (data, key = pair.privateKey) =>
    sign(type === "ed25519" ? null : "sha256", data, key);
  let counter = 0;
  function cose() {
    const jwk = pair.publicKey.export({ format: "jwk" });
    return type === "ed25519"
      ? new Map([[1, 1], [3, -8], [-1, 6], [-2, Buffer.from(jwk.x, "base64url")]])
      : new Map([
          [1, 2],
          [3, -7],
          [-1, 1],
          [-2, Buffer.from(jwk.x, "base64url")],
          [-3, Buffer.from(jwk.y, "base64url")],
        ]);
  }
  const flagsOf = ({ up = true, uv = true, at = false }) =>
    (up ? 0x01 : 0) | (uv ? 0x04 : 0) | (at ? 0x40 : 0);
  const auth = (rpId, flags, count) => {
    const c = Buffer.alloc(4);
    c.writeUInt32BE(count);
    return Buffer.concat([sha256(rpId), Buffer.from([flags]), c]);
  };
  return {
    id,
    spki,
    alg,
    // Aserción de aprobación para los datos NAC-v1 dados. o permite alterar cada campo.
    assert(data, o = {}) {
      const client = Buffer.from(
        JSON.stringify({
          type: o.type ?? "webauthn.get",
          challenge: o.challenge ?? challengeFor(data),
          origin: o.origin ?? RP.origin,
          ...(o.crossOrigin ? { crossOrigin: true } : {}),
        }),
      );
      const count = o.counter ?? (o.useCounter ? ++counter : 0);
      const authData = auth(o.rpId ?? RP.id, flagsOf(o), count);
      const signature = signWith(Buffer.concat([authData, sha256(client)]), o.key);
      return {
        id: o.id ?? id,
        authenticatorData: authData.toString("base64url"),
        clientDataJSON: client.toString("base64url"),
        signature: signature.toString("base64url"),
      };
    },
    // Respuesta de navigator.credentials.create con attestation none o packed (propia).
    register(challenge, o = {}) {
      const client = Buffer.from(
        JSON.stringify({
          type: o.type ?? "webauthn.create",
          challenge,
          origin: o.origin ?? RP.origin,
        }),
      );
      const len = Buffer.alloc(2);
      len.writeUInt16BE(rawId.length);
      const authData = Buffer.concat([
        auth(o.rpId ?? RP.id, flagsOf({ ...o, at: true }), 0),
        Buffer.alloc(16),
        len,
        rawId,
        cbor(cose()),
      ]);
      const fmt = o.fmt ?? "none";
      let attStmt = new Map();
      if (fmt === "packed")
        attStmt = new Map([
          ["alg", alg],
          ["sig", signWith(Buffer.concat([authData, sha256(client)]), o.key)],
        ]);
      const attestationObject = cbor(
        new Map([
          ["fmt", fmt],
          ["attStmt", attStmt],
          ["authData", authData],
        ]),
      );
      return {
        id: o.id ?? id,
        type: "public-key",
        response: {
          clientDataJSON: client.toString("base64url"),
          attestationObject: attestationObject.toString("base64url"),
        },
      };
    },
  };
}
