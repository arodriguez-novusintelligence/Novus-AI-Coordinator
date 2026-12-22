import test from "node:test";
import assert from "node:assert/strict";
import { ReleaseGuard } from "../../core/releases.mjs";
const target = {
  project: "sample",
  workflow: "publish",
  environment: "isolated",
  run: "test-1",
  generation: "v1",
  revision: "a".repeat(40),
  current: "b".repeat(40),
};
const person = {
  human: true,
  id: "test-reviewer",
  grants: {
    sample: ["approve_release", "reconcile_release", "revoke_release"],
  },
};
function setup(t, override = {}) {
  const snapshot = {
    ...target,
    quality: "passed",
    state: "waiting",
    active: false,
    reviewRequired: true,
    authorized: true,
    obsolete: true,
    ...override,
  };
  let count = 0;
  const policy = {
    enabled: true,
    workflow: target.workflow,
    environment: target.environment,
    approvers: [person.id],
  };
  // Doble explícito sin acceso a CI ni despliegues reales.
  const provider = {
    atomicLocal: true,
    inspect: async () => structuredClone(snapshot),
    cancelPendingIfUnchanged: () => {
      count++;
      return true;
    },
  };
  let now = 1;
  const guard = new ReleaseGuard({
    dbPath: ":memory:",
    provider,
    now: () => now,
    policy: () => policy,
  });
  t.after(() => guard.close());
  return {
    guard,
    provider,
    policy,
    count: () => count,
    expire: () => (now += 100),
  };
}
test("aprobación individual, dos reconciliaciones y una sola acción", async (t) => {
  const { guard, count } = setup(t);
  assert.throws(() => guard.approve({ ...person, human: false }, target, 50), {
    code: "FORBIDDEN",
  });
  guard.approve(person, target, 50);
  assert.deepEqual(
    await Promise.all([
      guard.reconcile(person, target),
      guard.reconcile(person, target),
    ]),
    ["resolved", "resolved"],
  );
  assert.equal(count(), 1);
});
test("jamás cancelar publicaciones activas, inciertas o fuera del alcance", async (t) => {
  for (const delta of [
    { active: true },
    { state: "running" },
    { generation: "v2" },
    { current: "c".repeat(40) },
    { quality: null },
    { authorized: false },
    { reviewRequired: false },
    { obsolete: false },
    { quality: "failed" },
  ]) {
    const { guard, count } = setup(t, delta);
    guard.approve(person, target, 100);
    assert.equal(await guard.reconcile(person, target), "blocked");
    assert.equal(count(), 0);
  }
});
test("revocación durante inspección, expiración y retirada de permisos", async (t) => {
  const { guard, count } = setup(t);
  guard.approve(person, target, 50);
  const pending = guard.reconcile(person, target);
  guard.revoke(person, target);
  assert.equal(await pending, "revoked");
  assert.equal(count(), 0);
  const other = setup(t);
  other.guard.approve(person, target, 50);
  other.expire();
  await assert.rejects(other.guard.reconcile(person, target), {
    code: "APPROVAL_REQUIRED",
  });
  other.policy.enabled = false;
  await assert.rejects(other.guard.reconcile(person, target), {
    code: "FORBIDDEN",
  });
});
test("sin operación condicional o ante error ambiguo no hay repetición", async (t) => {
  const { guard, provider } = setup(t);
  guard.approve(person, target, 50);
  provider.atomicLocal = false;
  assert.equal(await guard.reconcile(person, target), "blocked");
  provider.atomicLocal = true;
  let n = 0;
  provider.cancelPendingIfUnchanged = () => {
    n++;
    throw Error("test");
  };
  assert.equal(await guard.reconcile(person, target), "unknown");
  assert.equal(await guard.reconcile(person, target), "unknown");
  assert.equal(n, 1);
});
