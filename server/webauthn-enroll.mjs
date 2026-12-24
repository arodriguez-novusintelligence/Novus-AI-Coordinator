// Enrolamiento administrativo de passkeys de aprobación (#131 P0, tarea 36).
// Complementa server/webauthn.mjs, que deja fuera el registro: verifica una attestation
// "none" o "packed" y extrae la clave pública (SPKI) para instalarla a mano en la
// configuración privada. Solo lo usa bin/nac-webauthn.mjs en el equipo de una persona
// administradora; ningún proceso de red expone este código.
import { createHash, createPublicKey, verify, X509Certificate } from "node:crypto";
import { decode } from "./webauthn.mjs";

class EnrollError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}
const check = (v, code = "INVALID_INPUT") => {
  if (!v) throw new EnrollError(code);
};
const sha256 = (d) => createHash("sha256").update(d).digest();
const object = (v) => !!v && typeof v === "object" && !Array.isArray(v);
const b64url = (v) => {
  const b = decode(v, 8192);
  check(b && b.toString("base64url") === v);
  return b;
};
const verifyWith = (key, data, sig) =>
  verify(key.asymmetricKeyType === "ed25519" ? null : "sha256", data, key, sig);
const UP = 0x01,
  UV = 0x04,
  AT = 0x40;

// --- CBOR mínimo (RFC 8949) para attestationObject y claves COSE ---------------------------
export function decodeCbor(buf, start = 0) {
  let pos = start,
    depth = 0;
  function length(info) {
    if (info < 24) return info;
    const size = { 24: 1, 25: 2, 26: 4, 27: 8 }[info];
    check(size && pos + size <= buf.length);
    let n = 0;
    for (let i = 0; i < size; i++) n = n * 256 + buf[pos + i];
    pos += size;
    check(Number.isSafeInteger(n));
    return n;
  }
  function item() {
    check(pos < buf.length && ++depth <= 16);
    const head = buf[pos++],
      major = head >> 5,
      info = head & 31;
    let value;
    if (major === 7) {
      value = { 20: false, 21: true, 22: null }[info];
      check(value !== undefined);
    } else {
      const n = length(info);
      if (major === 0) value = n;
      else if (major === 1) value = -1 - n;
      else if (major === 2 || major === 3) {
        check(pos + n <= buf.length);
        const bytes = buf.subarray(pos, pos + n);
        pos += n;
        value = major === 2 ? Buffer.from(bytes) : bytes.toString("utf8");
      } else if (major === 4) {
        check(n <= 64);
        value = [];
        for (let i = 0; i < n; i++) value.push(item());
      } else if (major === 5) {
        check(n <= 64);
        value = new Map();
        for (let i = 0; i < n; i++) {
          const k = item();
          check(!value.has(k));
          value.set(k, item());
        }
      } else check(false);
    }
    depth--;
    return value;
  }
  const value = item();
  return { value, end: pos };
}

// --- Claves COSE -> SPKI ----------------------------------------------------------------------
export function coseToKey(cose) {
  check(cose instanceof Map);
  const kty = cose.get(1),
    alg = cose.get(3),
    crv = cose.get(-1),
    x = cose.get(-2),
    y = cose.get(-3);
  let jwk;
  if (kty === 2 && alg === -7 && crv === 1) {
    check(Buffer.isBuffer(x) && Buffer.isBuffer(y) && x.length === 32 && y.length === 32);
    jwk = { kty: "EC", crv: "P-256", x: x.toString("base64url"), y: y.toString("base64url") };
  } else if (kty === 1 && alg === -8 && crv === 6) {
    check(Buffer.isBuffer(x) && x.length === 32);
    jwk = { kty: "OKP", crv: "Ed25519", x: x.toString("base64url") };
  } else check(false, "UNSUPPORTED_KEY");
  const key = createPublicKey({ key: jwk, format: "jwk" });
  return { key, alg, spki: key.export({ type: "spki", format: "der" }).toString("base64") };
}

// --- Registro (enrolamiento) por canal administrativo local ------------------------------------
// Verifica una attestation "none" o "packed" y extrae la clave pública. No hay trust anchors:
// la confianza en el origen de la clave procede del enrolamiento presencial, no del fabricante.
export function verifyRegistration({ credential, challenge, rp }) {
  check(object(credential) && credential.type === "public-key" && object(credential.response));
  const id = credential.id;
  b64url(id);
  const rawClient = b64url(credential.response.clientDataJSON);
  let cd;
  try {
    cd = JSON.parse(rawClient.toString("utf8"));
  } catch {
    check(false);
  }
  check(cd && cd.type === "webauthn.create", "WRONG_TYPE");
  check(cd.challenge === challenge, "UNKNOWN_CHALLENGE");
  check(cd.origin === rp.origin && cd.crossOrigin !== true, "ORIGIN_NOT_ALLOWED");
  const { value: att, end } = decodeCbor(b64url(credential.response.attestationObject));
  check(att instanceof Map && end > 0);
  const fmt = att.get("fmt"),
    stmt = att.get("attStmt"),
    authData = att.get("authData");
  check(typeof fmt === "string" && stmt instanceof Map && Buffer.isBuffer(authData));
  check(authData.length >= 37 && authData.subarray(0, 32).equals(sha256(rp.id)), "RP_MISMATCH");
  const auth = { flags: authData[32], counter: authData.readUInt32BE(33) };
  check(auth.flags & UP && auth.flags & UV, "USER_NOT_VERIFIED");
  check(auth.flags & AT && authData.length >= 55);
  const aaguid = authData.subarray(37, 53).toString("hex");
  const idLength = authData.readUInt16BE(53);
  check(idLength >= 16 && idLength <= 1023 && authData.length > 55 + idLength);
  const rawId = authData.subarray(55, 55 + idLength);
  check(rawId.toString("base64url") === id, "ID_MISMATCH");
  const cose = decodeCbor(authData, 55 + idLength);
  // Sin extensiones admitidas: la clave COSE debe cerrar authenticatorData.
  check(cose.end === authData.length);
  const { key, alg, spki } = coseToKey(cose.value);
  const signed = Buffer.concat([authData, sha256(rawClient)]);
  let attestation;
  if (fmt === "none") {
    check(stmt.size === 0);
    attestation = "none";
  } else if (fmt === "packed") {
    const sig = stmt.get("sig"),
      x5c = stmt.get("x5c");
    check(stmt.get("alg") === alg && Buffer.isBuffer(sig));
    if (x5c === undefined) {
      check(verifyWith(key, signed, sig), "BAD_SIGNATURE");
      attestation = "self";
    } else {
      check(Array.isArray(x5c) && x5c.length > 0 && x5c.every(Buffer.isBuffer));
      const cert = new X509Certificate(x5c[0]);
      check(verifyWith(cert.publicKey, signed, sig), "BAD_SIGNATURE");
      attestation = "x5c";
    }
  } else check(false, "UNSUPPORTED_FORMAT");
  return { credentialId: id, publicKey: spki, alg, counter: auth.counter, aaguid, attestation };
}
