import { createPublicKey, verify } from "node:crypto";
import { check, digest } from "./policy.mjs";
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
}) {
  const { operation, job_id, at, signature, evidence } = data;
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
  check(digest(task) === job.policy && policy.approvers.includes(actorId));
  const signed = {
    host,
    project,
    operation,
    job_id,
    task_id: job.task_id,
    policy: job.policy,
    revision: task.revision,
    binding: bindings[job.task_id],
    at,
    signature,
    evidence,
  };
  check(verifyPresence(signed, pin));
  if (operation === "attest_review") {
    check(job.status === "running");
    return relay.attest(job_id, evidence);
  }
  check(
    operation === "approve_job"
      ? job.status === "pending_approval"
      : ["queued", "claimed", "running"].includes(job.status),
  );
  const actor = {
    id: actorId,
    human: true,
    grants: { [project]: ["approve_job", "revoke_job"] },
  };
  return core.request(actor, operation, {
    project,
    job_id,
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
