import { createPublicKey, verify } from "node:crypto";
import { check, digest, identifier, object } from "./policy.mjs";
const hex = /^[a-f0-9]{64}$/;
export function message({
  host,
  project,
  operation,
  job_id,
  task_id,
  policy,
  binding,
  at,
  revision,
  evidence = "",
}) {
  check(
    ["approve_job", "revoke_job", "attest_review"].includes(operation) &&
      hex.test(policy) &&
      hex.test(binding) &&
      typeof revision === "string" &&
      /^[a-f0-9]{40}$/.test(revision),
  );
  check(operation === "attest_review" ? hex.test(evidence) : evidence === "");
  return JSON.stringify([
    "NAC-v1",
    host,
    project,
    operation,
    job_id,
    task_id,
    policy,
    binding,
    at,
    revision,
    evidence,
  ]);
}

// Solo se instala en el servidor una clave pública P-256 fijada fuera del repo.
export function verifyPresence(data, pin, now = Date.now()) {
  try {
    check(
      Number.isSafeInteger(data.at) &&
        data.at <= now + 5000 &&
        now - data.at < 60000,
    );
    const key = createPublicKey({
      key: Buffer.from(pin, "base64"),
      type: "spki",
      format: "der",
    });
    check(
      key.asymmetricKeyType === "ec" &&
        key.asymmetricKeyDetails.namedCurve === "prime256v1",
    );
    return verify(
      "sha256",
      Buffer.from(message(data)),
      key,
      Buffer.from(data.signature, "base64"),
    );
  } catch {
    return false;
  }
}

// Reconstruye en el servidor los datos firmados a partir del estado real del trabajo.
// La petición solo aporta operación, trabajo, instante y evidencia.
export function describe({ data, db, host, project, policy, bindings }) {
  check(object(data));
  const { operation, job_id, at, evidence } = data;
  check(typeof job_id === "string" && /^[a-f0-9-]{36}$/.test(job_id));
  const job = db
    .prepare(
      "SELECT task_id,policy,status FROM jobs WHERE project=? AND job_id=?",
    )
    .get(project, job_id);
  check(
    job &&
      Object.hasOwn(policy.tasks, job.task_id) &&
      Object.hasOwn(bindings, job.task_id),
  );
  const task = policy.tasks[job.task_id];
  check(digest(task) === job.policy);
  return {
    job,
    signed: {
      host,
      project,
      operation,
      job_id,
      task_id: job.task_id,
      policy: job.policy,
      revision: task.revision,
      binding: bindings[job.task_id],
      at,
      evidence,
    },
  };
}

// approve (opcional): verificador alternativo, p. ej. WebAuthn (webauthn.mjs). Recibe los datos
// reconstruidos y la petición, y devuelve la identidad humana de la credencial fijada.
// Sin él se exige la firma Touch ID con la clave fijada (pin) y el aprobador actorId.
export function control({
  data,
  core,
  db,
  relay,
  host,
  project,
  policy,
  pin,
  bindings,
  actorId,
  approve,
}) {
  const { job, signed } = describe({
    data,
    db,
    host,
    project,
    policy,
    bindings,
  });
  const { operation } = signed;
  let approver;
  if (approve) approver = approve(signed, data);
  else {
    check(policy.approvers.includes(actorId));
    check(verifyPresence({ ...signed, signature: data.signature }, pin));
    approver = actorId;
  }
  check(identifier(approver) && policy.approvers.includes(approver));
  if (operation === "attest_review") {
    check(job.status === "running");
    return relay.attest(signed.job_id, signed.evidence);
  }
  check(
    operation === "approve_job"
      ? job.status === "pending_approval"
      : ["queued", "claimed", "running"].includes(job.status),
  );
  const actor = {
    id: approver,
    human: true,
    grants: { [project]: ["approve_job", "revoke_job"] },
  };
  return core.request(actor, operation, {
    project,
    job_id: signed.job_id,
    idempotency_key: digest(message(signed)),
  });
}

export function limiter(max = 60) {
  const buckets = new Map();
  return (actor, now = Date.now()) => {
    if (!actor) return false;
    let bucket = buckets.get(actor.id);
    if (!bucket || now - bucket.start >= 60000) {
      bucket = { start: now, count: 0 };
      buckets.set(actor.id, bucket);
    }
    return ++bucket.count <= max;
  };
}

// Método de aprobación: touch (por defecto), webauthn o ambos. Sin dependencias de server/.
export function approvalMethods(value = "touch") {
  const methods = String(value).split(",");
  check(
    new Set(methods).size === methods.length &&
      methods.every((m) => ["touch", "webauthn"].includes(m)),
  );
  return methods;
}
