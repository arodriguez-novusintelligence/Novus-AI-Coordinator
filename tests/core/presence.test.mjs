import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign, randomUUID } from "node:crypto";
import {
  message,
  verifyPresence,
  limiter,
  control,
} from "../../core/presence.mjs";
import { digest } from "../../core/policy.mjs";
const key = () => generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const pair = key();
const pin = pair.publicKey
  .export({ type: "spki", format: "der" })
  .toString("base64");
const task = { revision: "abc" };
const policy = { tasks: { review: task }, approvers: ["operator"] };
const bindings = { review: digest("local") };
const data = {
  host: "dev.example.invalid",
  project: "test",
  operation: "approve_job",
  job_id: randomUUID(),
  task_id: "review",
  policy: digest(task),
  binding: bindings.review,
  at: Date.now(),
};
function signed(payload, p = pair) {
  return {
    ...payload,
    signature: sign(
      "sha256",
      Buffer.from(message(payload)),
      p.privateKey,
    ).toString("base64"),
  };
}
test("clave de prueba, firma reciente y vinculada al propósito, proyecto y tarea", () => {
  const valid = signed(data);
  assert.ok(verifyPresence(valid, pin));
  for (const change of [
    { job_id: randomUUID() },
    { operation: "revoke_job" },
    { at: data.at + 1 },
    { host: "example.invalid" },
    { binding: digest("changed") },
    { policy: digest("changed") },
    { project: "other" },
    { signature: "opaque" },
  ])
    assert.equal(verifyPresence({ ...valid, ...change }, pin), false);
  assert.equal(verifyPresence(signed(data, key()), pin), false);
  assert.equal(verifyPresence(valid, pin, data.at + 60000), false);
  assert.equal(verifyPresence(valid, pin, data.at - 6000), false);
});
test("el servidor reconstruye el mensaje, rechaza credenciales opacas y liga la evidencia", () => {
  const cfg = {
    host: data.host,
    project: data.project,
    bindings,
    policy,
    pin,
    actorId: "operator",
    db: {
      prepare: () => ({
        get: () => ({
          task_id: "review",
          policy: digest(task),
          status: "running",
        }),
      }),
    },
    relay: { attest: (job, evidence) => ({ job, evidence }) },
  };
  const evidence = digest("answer");
  const proof = signed({ ...data, operation: "attest_review", evidence });
  assert.deepEqual(control({ ...cfg, data: proof }), {
    job: data.job_id,
    evidence,
  });
  for (const bad of [
    { signature: "token" },
    { evidence: digest("other") },
    { operation: "approve_job" },
  ])
    assert.throws(() => control({ ...cfg, data: { ...proof, ...bad } }));
  assert.throws(() =>
    control({
      ...cfg,
      data: proof,
      bindings: { review: digest("substitute") },
    }),
  );
});
test("las solicitudes anónimas no agotan los contadores de usuarios", () => {
  const allow = limiter(1);
  for (let i = 0; i < 100; i++) assert.equal(allow(null, 0), false);
  assert.ok(allow({ id: "a" }, 0));
  assert.ok(!allow({ id: "a" }, 1));
  assert.ok(allow({ id: "b" }, 1));
  assert.ok(allow({ id: "a" }, 60000));
});
