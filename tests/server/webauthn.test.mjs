// Pruebas de aprobación WebAuthn con un autenticador SIMULADO en memoria (solo pruebas):
// genera claves con node:crypto y construye authenticatorData y clientDataJSON a mano.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { createApprovalVerifier, ALGORITHMS } from "../../server/webauthn.mjs";
import { canonicalIntent, challengeOf, intentProblem } from "../../contract/approval.mjs";

const RP = "nac.example.test";
const ORIGIN = "https://nac.example.test";
const sha = (b) => createHash("sha256").update(b).digest();
const H = (c) => c.repeat(64);

function authenticator(alg = ALGORITHMS.ES256) {
  const { publicKey, privateKey } = alg === ALGORITHMS.ES256
    ? generateKeyPairSync("ec", { namedCurve: "prime256v1" })
    : generateKeyPairSync("ed25519");
  let counter = 0;
  return {
    spki: publicKey.export({ type: "spki", format: "der" }).toString("base64"),
    alg,
    // Firma un reto como lo haría navigator.credentials.get().
    assert(challenge, { id, origin = ORIGIN, rp = RP, flags = 0x05, type = "webauthn.get", count, extra = {} } = {}) {
      counter = count ?? counter + 1;
      const authData = Buffer.alloc(37);
      sha(Buffer.from(rp)).copy(authData, 0);
      authData[32] = flags;
      authData.writeUInt32BE(counter, 33);
      const clientData = Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false, ...extra }));
      const data = Buffer.concat([authData, sha(clientData)]);
      const sig = alg === ALGORITHMS.ES256 ? sign("sha256", data, { key: privateKey, dsaEncoding: "der" }) : sign(null, data, privateKey);
      return {
        id,
        authenticatorData: authData.toString("base64url"),
        clientDataJSON: clientData.toString("base64url"),
        signature: sig.toString("base64url"),
      };
    },
  };
}

const request = {
  project: "web",
  operation: "approve_job",
  job_id: "job-1",
  task_id: "web-15-d08",
  requester: "writer-sub",
  policy: H("a"),
  binding: H("b"),
  revision: "c".repeat(40),
};
// Estado actual del trabajo según el núcleo (fuente de confianza).
const expected = { ...request };
const approvers = {
  "human-ana": { human: true, projects: { web: ["approve_job", "revoke_job"] } },
  "writer-sub": { human: true, projects: { web: ["approve_job"] } },
  "bot": { human: false, projects: { web: ["approve_job"] } },
  "other-project": { human: true, projects: { inv: ["approve_job"] } },
};

function setup({ approver = "human-ana", alg, clock } = {}) {
  const dev = authenticator(alg);
  let t = 1_000_000;
  const now = clock ?? (() => t);
  const v = createApprovalVerifier({
    rpId: RP,
    origins: [ORIGIN],
    credentials: [{ id: "cred-1", approver, publicKey: dev.spki, alg: dev.alg, signCount: 0 }],
    approvers,
    ttlMs: 60_000,
    now,
  });
  return { dev, v, advance: (ms) => (t += ms) };
}

const challengeFor = (v, req = request) => {
  const r = v.issue(req);
  assert.equal(r.ok, true, JSON.stringify(r));
  return r.publicKey.challenge;
};

test("aprobación válida ES256 y EdDSA, ligada a la intención", () => {
  for (const alg of [ALGORITHMS.ES256, ALGORITHMS.EdDSA]) {
    const { dev, v } = setup({ alg });
    const issued = v.issue(request);
    assert.equal(issued.publicKey.userVerification, "required");
    assert.deepEqual(issued.publicKey.allowCredentials, [{ type: "public-key", id: "cred-1" }]);
    assert.equal(issued.publicKey.challenge, challengeOf(issued.intent));
    const r = v.verify(dev.assert(issued.publicKey.challenge, { id: "cred-1" }), expected);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.approver, "human-ana");
    assert.equal(r.intent.requester, "writer-sub");
  }
});

test("uso repetido: la misma aserción y el mismo reto se rechazan", () => {
  const { dev, v } = setup();
  const ch = challengeFor(v);
  const a = dev.assert(ch, { id: "cred-1" });
  assert.equal(v.verify(a, expected).ok, true);
  assert.equal(v.verify(a, expected).reason, "REPLAYED");
  // Una nueva firma sobre el reto ya consumido tampoco vale.
  assert.equal(v.verify(dev.assert(ch, { id: "cred-1" }), expected).reason, "REPLAYED");
  assert.equal(v.pendingCount(), 0);
});

test("un intento fallido consume el reto", () => {
  const { dev, v } = setup();
  const ch = challengeFor(v);
  assert.equal(v.verify(dev.assert(ch, { id: "cred-1", flags: 0x01 }), expected).reason, "USER_NOT_VERIFIED");
  assert.equal(v.verify(dev.assert(ch, { id: "cred-1" }), expected).reason, "REPLAYED");
});

test("reto desconocido o forjado", () => {
  const { dev, v } = setup();
  challengeFor(v);
  const forged = challengeOf({ ...request, nonce: "x".repeat(32), issued_at: 1_000_000, expires_at: 1_060_000 });
  assert.equal(v.verify(dev.assert(forged, { id: "cred-1" }), expected).reason, "UNKNOWN_CHALLENGE");
});

test("distinto sujeto: el solicitante no puede aprobar su propio trabajo", () => {
  const { dev, v } = setup({ approver: "writer-sub" });
  // El reto ni siquiera se emite si el único aprobador es el solicitante.
  assert.equal(v.issue(request).reason, "OUT_OF_SCOPE");
  // Con otra persona en alcance, la credencial del solicitante sigue denegada.
  const ana = authenticator();
  const v2 = createApprovalVerifier({
    rpId: RP,
    origins: [ORIGIN],
    credentials: [
      { id: "cred-ana", approver: "human-ana", publicKey: ana.spki, alg: ana.alg },
      { id: "cred-writer", approver: "writer-sub", publicKey: dev.spki, alg: dev.alg },
    ],
    approvers,
    now: () => 1_000_000,
  });
  const issued = v2.issue(request);
  assert.deepEqual(issued.publicKey.allowCredentials.map((c) => c.id), ["cred-ana"]);
  assert.equal(v2.verify(dev.assert(issued.publicKey.challenge, { id: "cred-writer" }), expected).reason, "SAME_SUBJECT");
});

test("aprobador no humano o desconocido", () => {
  for (const [approver, reason] of [["bot", "APPROVER_NOT_HUMAN"], ["nadie", "APPROVER_UNKNOWN"]]) {
    const dev = authenticator();
    const ana = authenticator();
    const v = createApprovalVerifier({
      rpId: RP,
      origins: [ORIGIN],
      credentials: [
        { id: "cred-ana", approver: "human-ana", publicKey: ana.spki, alg: ana.alg },
        { id: "cred-x", approver, publicKey: dev.spki, alg: dev.alg },
      ],
      approvers,
      now: () => 1_000_000,
    });
    const ch = challengeFor(v);
    assert.equal(v.verify(dev.assert(ch, { id: "cred-x" }), expected).reason, reason);
  }
});

test("expiración: el reto caduca y no se puede ampliar", () => {
  const { dev, v, advance } = setup();
  const ch = challengeFor(v);
  advance(59_999);
  const ch2 = challengeFor(v);
  assert.equal(v.verify(dev.assert(ch, { id: "cred-1" }), expected).ok, true);
  advance(60_000);
  const late = dev.assert(ch2, { id: "cred-1" });
  assert.equal(v.verify(late, expected).reason, "EXPIRED");
  assert.equal(v.verify(late, expected).reason, "REPLAYED");
  // Pasado otro TTL se olvida y no se distingue de un reto nunca emitido.
  const ch3 = challengeFor(v);
  advance(120_000);
  assert.equal(v.verify(dev.assert(ch3, { id: "cred-1" }), expected).reason, "UNKNOWN_CHALLENGE");
  assert.throws(() => createApprovalVerifier({ rpId: RP, origins: [ORIGIN], credentials: [], approvers, ttlMs: 600_000 }));
  assert.match(intentProblem({ ...request, nonce: "n".repeat(22), issued_at: 0, expires_at: 300_000 }), /plazo/);
});

test("expiración exacta en el límite", () => {
  let t = 0;
  const dev = authenticator();
  const v = createApprovalVerifier({
    rpId: RP, origins: [ORIGIN], approvers, ttlMs: 60_000, now: () => t,
    credentials: [{ id: "cred-1", approver: "human-ana", publicKey: dev.spki, alg: dev.alg }],
  });
  const r = v.issue(request);
  const a = dev.assert(r.publicKey.challenge, { id: "cred-1" });
  t = r.intent.expires_at;
  assert.equal(v.verify(a, expected).reason, "EXPIRED");
  const r2 = v.issue(request);
  t = r2.intent.expires_at - 1;
  assert.equal(v.verify(dev.assert(r2.publicKey.challenge, { id: "cred-1" }), expected).ok, true);
});

test("alcance: otro proyecto, trabajo, tarea u operación", () => {
  for (const [k, val] of [["project", "inv"], ["job_id", "job-2"], ["task_id", "otra"], ["operation", "revoke_job"]]) {
    const { dev, v } = setup();
    const ch = challengeFor(v);
    assert.equal(v.verify(dev.assert(ch, { id: "cred-1" }), { ...expected, [k]: val }).reason, "SCOPE_MISMATCH", k);
  }
  // Cambios en el estado del trabajo tras firmar: política, binding, revisión o solicitante.
  for (const [k, val] of [["policy", H("d")], ["binding", H("e")], ["revision", "f".repeat(40)], ["requester", "otro-escritor"]]) {
    const { dev, v } = setup();
    const ch = challengeFor(v);
    assert.equal(v.verify(dev.assert(ch, { id: "cred-1" }), { ...expected, [k]: val }).reason, "SCOPE_MISMATCH", k);
  }
  // Estado incompleto o mal formado: se rechaza sin consumir el reto.
  for (const k of ["policy", "binding", "revision", "requester"]) {
    const { dev, v } = setup();
    const ch = challengeFor(v);
    const partial = { ...expected };
    delete partial[k];
    assert.equal(v.verify(dev.assert(ch, { id: "cred-1" }), partial).reason, "INVALID_INPUT", k);
    assert.equal(v.verify(dev.assert(ch, { id: "cred-1" }), { ...expected, [k]: k === "requester" ? "" : "X" }).reason, "INVALID_INPUT", k);
    assert.equal(v.verify(dev.assert(ch, { id: "cred-1" }), expected).ok, true, k);
  }
  // Aprobador con alcance en otro proyecto: no se emite reto ni se acepta su firma.
  const { v } = setup({ approver: "other-project" });
  assert.equal(v.issue(request).reason, "OUT_OF_SCOPE");
  // Operación fuera del alcance del aprobador.
  const { v: v3 } = setup({ approver: "writer-sub" });
  assert.equal(v3.issue({ ...request, requester: "otro", operation: "revoke_job" }).reason, "OUT_OF_SCOPE");
  // Operaciones no aprobables.
  const { v: v4 } = setup();
  assert.equal(v4.issue({ ...request, operation: "resolve_job" }).reason, "INVALID_INPUT");
  assert.equal(v4.issue({ ...request, environment: "prod" }).reason, "INVALID_INPUT");
});

test("origen, rpId, tipo y origen cruzado", () => {
  const cases = [
    [{ origin: "https://evil.test" }, "ORIGIN_NOT_ALLOWED"],
    [{ origin: "http://nac.example.test" }, "ORIGIN_NOT_ALLOWED"],
    [{ type: "webauthn.create" }, "WRONG_TYPE"],
    [{ extra: { crossOrigin: true } }, "CROSS_ORIGIN"],
    [{ extra: { topOrigin: "https://evil.test" } }, "CROSS_ORIGIN"],
    [{ rp: "evil.test" }, "RP_MISMATCH"],
    [{ flags: 0x04 }, "USER_NOT_PRESENT"],
    [{ flags: 0x01 }, "USER_NOT_VERIFIED"],
  ];
  for (const [opts, reason] of cases) {
    const { dev, v } = setup();
    const ch = challengeFor(v);
    assert.equal(v.verify(dev.assert(ch, { id: "cred-1", ...opts }), expected).reason, reason, JSON.stringify(opts));
  }
});

test("firma de otra clave, credencial desconocida y datos manipulados", () => {
  const { v } = setup();
  const ch = challengeFor(v);
  const intruso = authenticator();
  assert.equal(v.verify(intruso.assert(ch, { id: "cred-1" }), expected).reason, "BAD_SIGNATURE");

  const s2 = setup();
  const ch2 = challengeFor(s2.v);
  assert.equal(s2.v.verify(s2.dev.assert(ch2, { id: "cred-x" }), expected).reason, "UNKNOWN_CREDENTIAL");

  const s3 = setup();
  const ch3 = challengeFor(s3.v);
  const a = s3.dev.assert(ch3, { id: "cred-1" });
  const ad = Buffer.from(a.authenticatorData, "base64url");
  ad.writeUInt32BE(999, 33); // contador alterado tras firmar
  assert.equal(s3.v.verify({ ...a, authenticatorData: ad.toString("base64url") }, expected).reason, "BAD_SIGNATURE");
});

test("contador: una regresión indica credencial clonada", () => {
  const { dev, v } = setup();
  assert.equal(v.verify(dev.assert(challengeFor(v), { id: "cred-1", count: 5 }), expected).ok, true);
  assert.equal(v.verify(dev.assert(challengeFor(v), { id: "cred-1", count: 5 }), expected).reason, "COUNTER_REGRESSION");
  assert.equal(v.verify(dev.assert(challengeFor(v), { id: "cred-1", count: 3 }), expected).reason, "COUNTER_REGRESSION");
  assert.equal(v.verify(dev.assert(challengeFor(v), { id: "cred-1", count: 6 }), expected).ok, true);
});

test("entradas no válidas y límites", () => {
  const { v } = setup();
  for (const bad of [null, {}, { id: "cred-1", authenticatorData: "!!", clientDataJSON: "x", signature: "y" }])
    assert.equal(v.verify(bad, expected).reason, "INVALID_INPUT");
  let r;
  for (let i = 0; i < 65; i++) r = v.issue(request);
  assert.equal(r.reason, "LIMIT_EXCEEDED");
  assert.throws(() => createApprovalVerifier({ rpId: RP, origins: ["http://nac.example.test"], credentials: [], approvers }));
  assert.throws(() => createApprovalVerifier({ rpId: RP, origins: ["https://evil.test"], credentials: [], approvers }));
  const p384 = generateKeyPairSync("ec", { namedCurve: "secp384r1" }).publicKey.export({ type: "spki", format: "der" }).toString("base64");
  assert.throws(() => createApprovalVerifier({ rpId: RP, origins: [ORIGIN], approvers, credentials: [{ id: "c", approver: "a", publicKey: p384, alg: -7 }] }));
});

test("la intención canónica no depende del orden de claves", () => {
  const i = { ...request, nonce: "n".repeat(22), issued_at: 1, expires_at: 2 };
  const reversed = Object.fromEntries(Object.entries(i).reverse());
  assert.equal(canonicalIntent(i), canonicalIntent(reversed));
  assert.throws(() => canonicalIntent({ ...i, extra: 1 }));
});
