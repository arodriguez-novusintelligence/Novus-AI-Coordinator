// Integración WebAuthn con el control del núcleo y enrolamiento, con autenticador SIMULADO
// (solo pruebas; no sustituye la prueba física con una passkey real).
import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  approver,
  challengeFor,
  credentialHash,
  openApprovalStore,
  validateWebauthn,
  verifyNacAssertion,
  webauthnControl,
} from "../../server/webauthn-control.mjs";
import { verifyRegistration } from "../../server/webauthn-enroll.mjs";
import { Coordinator } from "../../core/index.mjs";
import { digest } from "../../core/policy.mjs";
import { authenticator, RP } from "./authenticator.mjs";

const now = 1_800_000_000_000;
const data = {
  host: "nac.example.invalid",
  project: "demo",
  operation: "approve_job",
  job_id: randomUUID(),
  task_id: "review",
  policy: digest("policy"),
  binding: digest("binding"),
  revision: "a".repeat(40),
  at: now,
};
const device = authenticator();
const entry = (dev, approver = "operator") => ({ id: dev.id, approver, publicKey: dev.spki, alg: dev.alg });
const config = (credentials = [entry(device)]) => ({
  rpId: RP.id,
  origin: RP.origin,
  store: ":memory:",
  credentials,
});
function waFor(credentials, store) {
  const wa = validateWebauthn(config(credentials));
  return { ...wa, store };
}

test("aserción válida sobre NAC-v1: la identidad sale de la credencial fijada (ES256 y EdDSA)", () => {
  const store = openApprovalStore(":memory:");
  const ed = authenticator({ type: "ed25519" });
  const wa = waFor([entry(device), entry(ed)], store);
  const r = verifyNacAssertion({ data, assertion: device.assert(data), wa, now });
  assert.equal(r.ok, true);
  assert.equal(r.approver, "operator");
  assert.equal(r.credential, credentialHash(device.id));
  assert.equal(r.challenge, challengeFor(data));
  assert.equal(verifyNacAssertion({ data, assertion: ed.assert(data), wa, now }).ok, true);
  store.close();
});

test("rechazos: credencial, origen, rpId, UP, UV, firma, tipo, caducidad y datos ligados", () => {
  const store = openApprovalStore(":memory:");
  const wa = waFor([entry(device)], store);
  const check = (assertion, d = data, t = now) => verifyNacAssertion({ data: d, assertion, wa, now: t });
  const other = authenticator();
  const cases = [
    [device.assert(data, { id: other.id }), "UNKNOWN_CREDENTIAL"],
    [other.assert(data), "UNKNOWN_CREDENTIAL"],
    [device.assert(data, { origin: "https://evil.example.invalid" }), "ORIGIN_NOT_ALLOWED"],
    [device.assert(data, { crossOrigin: true }), "CROSS_ORIGIN"],
    [device.assert(data, { rpId: "evil.example.invalid" }), "RP_MISMATCH"],
    [device.assert(data, { up: false }), "USER_NOT_PRESENT"],
    [device.assert(data, { uv: false }), "USER_NOT_VERIFIED"],
    [device.assert(data, { key: generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey }), "BAD_SIGNATURE"],
    [device.assert(data, { type: "webauthn.create" }), "WRONG_TYPE"],
    [device.assert(data, { challenge: randomBytes(32).toString("base64url") }), "SCOPE_MISMATCH"],
    [{ ...device.assert(data), signature: "no válido" }, "INVALID_INPUT"],
    [{ ...device.assert(data), clientDataJSON: Buffer.from("{").toString("base64url") }, "INVALID_INPUT"],
    [null, "INVALID_INPUT"],
  ];
  for (const [assertion, reason] of cases) assert.deepEqual(check(assertion), { ok: false, reason }, reason);
  // Firma válida sobre otros datos: el servidor reconstruye NAC-v1 y el reto no coincide.
  const valid = device.assert(data);
  for (const change of [
    { operation: "revoke_job" },
    { job_id: randomUUID() },
    { project: "otro" },
    { host: "otro.example.invalid" },
    { task_id: "otra" },
    { policy: digest("otra") },
    { binding: digest("otra") },
    { revision: "b".repeat(40) },
    { at: now + 1 },
  ])
    assert.equal(check(valid, { ...data, ...change }).reason, "SCOPE_MISMATCH", JSON.stringify(change));
  // Misma ventana que Touch ID: -5000..<60000 ms.
  assert.equal(check(valid, data, now + 59999).ok, true);
  assert.equal(check(valid, data, now + 60000).reason, "EXPIRED");
  assert.equal(check(valid, data, now - 5000).ok, true);
  assert.equal(check(valid, data, now - 5001).reason, "EXPIRED");
  store.close();
});

test("registro persistente: un solo uso y contador creciente tras reiniciar", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "nac-webauthn-"));
  const path = join(dir, "approvals.db");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let store = openApprovalStore(path);
  const c = credentialHash("x");
  const use = (challenge, counter) => store.consume({ challenge, credential: c, counter, now });
  assert.equal(use("a", 0), null);
  assert.equal(use("a", 0), "REPLAYED");
  assert.equal(use("b", 0), null); // sin contador (0) se admiten retos distintos
  assert.equal(use("c", 5), null);
  assert.equal(use("d", 5), "COUNTER_REGRESSION");
  assert.equal(use("e", 0), "COUNTER_REGRESSION");
  assert.equal(use("d", 6), null); // el rechazo no consumió «d»
  store.close();
  store = openApprovalStore(path);
  assert.equal(store.counter(c), 6);
  assert.equal(use("a", 7), "REPLAYED");
  assert.equal(use("f", 6), "COUNTER_REGRESSION");
  store.close();
});

test("el contador persistido se aplica a la aserción (clon detectado)", () => {
  const store = openApprovalStore(":memory:");
  const wa = waFor([entry(device)], store);
  const verify = approver(wa, now);
  assert.equal(verify(data, { assertion: device.assert(data, { counter: 10 }) }), "operator");
  const again = { ...data, at: now + 1 };
  const r = verifyNacAssertion({ data: again, assertion: device.assert(again, { counter: 9 }), wa, now });
  assert.equal(r.reason, "COUNTER_REGRESSION");
  store.close();
});

function setup(t, { submitter = "sender" } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "nac-webauthn-core-"));
  const review = {
    revision: "a".repeat(40),
    kind: "review",
    workspace: "local",
    risk: "elevated",
    paths: ["test"],
    dependencies: [],
    timeoutMs: 180000,
    retries: 0,
  };
  const policy = { approvers: ["operator"], tasks: { review }, maxCalls: 1, maxPending: 1, windowMs: 60000 };
  const core = new Coordinator({ dbPath: join(dir, "jobs.db"), projects: { demo: policy } });
  const db = new DatabaseSync(join(dir, "jobs.db"), { readOnly: true });
  const store = openApprovalStore(join(dir, "approvals.db"));
  t.after(() => {
    store.close();
    db.close();
    core.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const user = { id: submitter, grants: { demo: ["submit_job", "get_job"] } };
  const { job_id } = core.request(user, "submit_job", { project: "demo", task_id: "review", idempotency_key: "one" });
  const bindings = { review: digest("binding") };
  const base = { core, db, host: data.host, project: "demo", policy, bindings };
  const signedFor = (operation, at) => ({
    host: data.host,
    project: "demo",
    operation,
    job_id,
    task_id: "review",
    policy: digest(review),
    binding: bindings.review,
    revision: review.revision,
    at,
  });
  return { core, user, job_id, store, base, signedFor };
}

test("control WebAuthn: aprueba, rechaza la reutilización, revoca y audita sin datos personales", (t) => {
  const { core, user, job_id, store, base, signedFor } = setup(t);
  const wa = waFor([entry(device)], store);
  const at = Date.now();
  const request = { operation: "approve_job", job_id, at, assertion: device.assert(signedFor("approve_job", at)) };
  assert.equal(webauthnControl({ ...base, wa, data: request }).status, "queued");
  assert.throws(() => webauthnControl({ ...base, wa, data: request }), { code: "FORBIDDEN" });
  // La aserción de aprobación presentada como revocación: otro mensaje, otro reto.
  assert.throws(() => webauthnControl({ ...base, wa, data: { ...request, operation: "revoke_job" } }));
  const revoke = signedFor("revoke_job", Date.now());
  const r = webauthnControl({
    ...base,
    wa,
    data: { operation: "revoke_job", job_id, at: revoke.at, assertion: device.assert(revoke) },
  });
  assert.equal(r.status, "cancelled");
  assert.equal(core.request(user, "get_job", { project: "demo", job_id }).status, "cancelled");
  const log = store.log();
  assert.deepEqual(
    log.map((e) => [e.operation, e.result, e.reason]),
    [
      ["approve_job", "accepted", "OK"],
      ["approve_job", "rejected", "REPLAYED"],
      ["revoke_job", "rejected", "SCOPE_MISMATCH"],
      ["revoke_job", "accepted", "OK"],
    ],
  );
  const hash = credentialHash(device.id);
  assert.ok(log.filter((e) => e.reason !== "SCOPE_MISMATCH").every((e) => e.credential === hash && e.job_id === job_id));
  assert.ok(!JSON.stringify(log).includes(device.id));
});

test("control WebAuthn: caducado, otro trabajo, credencial desconocida y aprobador fuera de la política", (t) => {
  const { job_id, store, base, signedFor } = setup(t);
  const wa = waFor([entry(device)], store);
  const old = Date.now() - 61000;
  assert.throws(() =>
    webauthnControl({ ...base, wa, data: { operation: "approve_job", job_id, at: old, assertion: device.assert(signedFor("approve_job", old)) } }),
  );
  const at = Date.now();
  const valid = device.assert(signedFor("approve_job", at));
  assert.throws(() => webauthnControl({ ...base, wa, data: { operation: "approve_job", job_id: randomUUID(), at, assertion: valid } }));
  const stranger = authenticator();
  const forged = stranger.assert(signedFor("approve_job", at));
  assert.throws(() => webauthnControl({ ...base, wa, data: { operation: "approve_job", job_id, at, assertion: forged } }));
  // Credencial válida de una identidad que no figura en policy.approvers.
  assert.throws(() =>
    webauthnControl({
      ...base,
      wa: waFor([entry(stranger, "intruso")], store),
      data: { operation: "approve_job", job_id, at, assertion: forged },
    }),
  );
  assert.deepEqual(store.log().map((e) => e.reason), ["EXPIRED", "INVALID_INPUT", "UNKNOWN_CREDENTIAL", "INVALID_INPUT"]);
});

test("nadie se aprueba a sí mismo: la credencial del solicitante no aprueba su trabajo", (t) => {
  const { job_id, store, base, signedFor } = setup(t, { submitter: "operator" });
  const at = Date.now();
  assert.throws(
    () =>
      webauthnControl({
        ...base,
        wa: waFor([entry(device)], store),
        data: { operation: "approve_job", job_id, at, assertion: device.assert(signedFor("approve_job", at)) },
      }),
    { code: "FORBIDDEN" },
  );
  assert.equal(store.log()[0].reason, "FORBIDDEN");
});

test("attest_review con WebAuthn liga la evidencia exacta", () => {
  const store = openApprovalStore(":memory:");
  const evidence = digest("answer");
  const task = { revision: "a".repeat(40) };
  const at = Date.now();
  const signed = { ...data, operation: "attest_review", policy: digest(task), evidence, at };
  const base = {
    host: data.host,
    project: data.project,
    bindings: { review: digest("binding") },
    policy: { tasks: { review: task }, approvers: ["operator"] },
    db: { prepare: () => ({ get: () => ({ task_id: "review", policy: digest(task), status: "running" }) }) },
    relay: { attest: (job, ev) => ({ job, ev }) },
    wa: waFor([entry(device)], store),
  };
  const request = { operation: "attest_review", job_id: data.job_id, at, evidence, assertion: device.assert(signed) };
  assert.throws(() => webauthnControl({ ...base, data: { ...request, evidence: digest("otra") } }));
  assert.deepEqual(webauthnControl({ ...base, data: request }), { job: data.job_id, ev: evidence });
  store.close();
});

test("enrolamiento: attestation none y packed propia; rechazos de reto, origen, rpId, UV, formato e id", () => {
  const challenge = randomBytes(32).toString("base64url");
  for (const dev of [authenticator(), authenticator({ type: "ed25519" })])
    for (const fmt of ["none", "packed"]) {
      const r = verifyRegistration({ credential: dev.register(challenge, { fmt }), challenge, rp: RP });
      assert.equal(r.credentialId, dev.id);
      assert.equal(r.publicKey, dev.spki);
      assert.equal(r.alg, dev.alg);
      assert.equal(r.attestation, fmt === "none" ? "none" : "self");
      // La entrada impresa por el comando de enrolamiento verifica aserciones posteriores.
      const store = openApprovalStore(":memory:");
      const wa = waFor([{ id: r.credentialId, approver: "operator", publicKey: r.publicKey, alg: r.alg }], store);
      assert.equal(verifyNacAssertion({ data, assertion: dev.assert(data), wa, now }).ok, true);
      store.close();
    }
  const dev = authenticator();
  const other = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey;
  for (const credential of [
    dev.register(randomBytes(32).toString("base64url")),
    dev.register(challenge, { origin: "https://evil.example.invalid" }),
    dev.register(challenge, { rpId: "evil.example.invalid" }),
    dev.register(challenge, { uv: false }),
    dev.register(challenge, { type: "webauthn.get" }),
    dev.register(challenge, { fmt: "tpm" }),
    dev.register(challenge, { fmt: "packed", key: other }),
    dev.register(challenge, { id: authenticator().id }),
  ])
    assert.throws(() => verifyRegistration({ credential, challenge, rp: RP }));
});

test("configuración privada: origen https ligado al rpId, claves admitidas y sin campos extra", () => {
  const ok = config();
  assert.equal(validateWebauthn(ok).credentials.get(device.id).approver, "operator");
  const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 }).publicKey.export({ type: "spki", format: "der" }).toString("base64");
  const e = entry(device);
  for (const bad of [
    { ...ok, origin: "http://nac.example.invalid" },
    { ...ok, origin: "https://otro.example.invalid" },
    { ...ok, origin: RP.origin + "/" },
    { ...ok, store: "relativa.db" },
    { ...ok, credentials: [] },
    { ...ok, credentials: [e, e] },
    { ...ok, credentials: [{ ...e, id: "corto" }] },
    { ...ok, credentials: [{ ...e, publicKey: rsa }] },
    { ...ok, credentials: [{ ...e, alg: -257 }] },
    { ...ok, credentials: [{ ...e, alg: -8 }] },
    { ...ok, credentials: [{ ...e, email: "x" }] },
    { ...ok, extra: true },
  ])
    assert.throws(() => validateWebauthn(bad));
});
