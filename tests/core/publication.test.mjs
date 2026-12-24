import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign, randomUUID } from "node:crypto";
import {
  chmodSync,
  writeFileSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  lstatSync,
  symlinkSync,
} from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { publish } from "../../core/publication.mjs";
import { listenPublication } from "../../core/publication-socket.mjs";
import { canonical, digest } from "../../core/policy.mjs";
import { proposal } from "../../core/pilot-pr.mjs";

const task = {
  kind: "change",
  engine: "codex",
  risk: "elevated",
  retries: 0,
  base: "main",
  author: "example",
  revision: "a".repeat(40),
  branch: "codex/5-pilot",
  repository: "example/site",
  paths: [
    "src/demos/D01/index.tsx",
    "src/content/example.ts",
    "tests/demo.test.mjs",
  ],
  timeoutMs: 600000,
  workspace: "demo",
  dependencies: [],
};
const head = "b".repeat(40),
  pr = "https://github.com/example/site/pull/8",
  tree = "c".repeat(40);
const key = (pair) =>
  pair.publicKey.export({ format: "der", type: "spki" }).toString("base64");
const signature = (pair, message) =>
  sign(null, Buffer.from(canonical(message)), pair.privateKey).toString(
    "base64",
  );

// Solo firmas efímeras y respuestas locales. No se ejecuta la propuesta.
function fixture(t, hook = () => {}) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "pub-")),
    dir = join(root, "private");
  mkdirSync(dir, { mode: 0o700 });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = (name) => join(dir, name);
  const write = (name, data) =>
    writeFileSync(
      file(name),
      typeof data === "string" ? data : JSON.stringify(data),
      { mode: 0o600 },
    );
  const qa = generateKeyPairSync("ed25519"),
    publisher = generateKeyPairSync("ed25519");
  const config = {
    project: "web",
    task_id: "demo",
    task,
    binding: digest("test"),
    qa_key: key(qa),
    publish_key: key(publisher),
  };
  write("config.json", config);
  write("token", "fixture-only");
  const files = proposal(
    task,
    JSON.stringify(
      Object.fromEntries(
        task.paths.map((path) => [path, "throw new Error('test data')"]),
      ),
    ),
  );
  const now = 1000000;
  const body = {
    job_id: randomUUID(),
    project: "web",
    task_id: "demo",
    policy: digest(task),
    binding: config.binding,
    revision: task.revision,
    files,
    deadline: now + 120000,
  };
  function issue(input = body) {
    const permit = {
      nonce: digest("nonce"),
      issued_at: now,
      expires_at: now + 60000,
      qa_report: digest("test-only"),
    };
    const scope = { ...input, files: digest(input.files), ...permit };
    permit.qa_signature = signature(qa, ["NAC-QA-PASS-v1", scope]);
    permit.publish_signature = signature(publisher, [
      "NAC-DRAFT-v1",
      scope,
      permit.qa_signature,
    ]);
    write("permit.json", permit);
    return permit;
  }
  const permit = issue(),
    calls = [];
  const repo = { full_name: task.repository };
  const responses = {
    ["git/ref/heads/" + task.branch]: { object: { sha: head } },
    "git/ref/heads/main": { object: { sha: task.revision } },
    ["git/commits/" + task.revision]: { tree: { sha: tree } },
    ["git/trees/" + tree + "?recursive=1"]: { tree: [], truncated: false },
    "git/trees": { sha: tree },
    "git/commits": { sha: head },
    "git/refs": {},
    pulls: {
      state: "open",
      draft: true,
      user: { login: task.author },
      base: { ref: "main", sha: task.revision, repo },
      head: { ref: task.branch, sha: head, repo },
      html_url: pr,
    },
  };
  const options = {
    now: () => now,
    request: async (url, init) => {
      const prefix = "https://api.github.com/repos/example/site/";
      assert.ok(url.startsWith(prefix));
      assert.equal(init.redirect, "error");
      const path = url.slice(prefix.length);
      assert.ok(Object.hasOwn(responses, path));
      calls.push({ path, body: init.body && JSON.parse(init.body) });
      hook(path, write, permit);
      return { ok: true, json: async () => responses[path] };
    },
  };
  return {
    file,
    root,
    config,
    body,
    options,
    calls,
    permit,
    write,
    issue,
    responses,
  };
}
test("socket Unix real aislado y GitHub de prueba solo crean una referencia nueva y un borrador", async (t) => {
  const { root, body, options, calls } = fixture(t);
  const post = await socketClient(t, root, options);
  assert.deepEqual(await post("/publish?test", body), [403, {}]);
  assert.deepEqual(await post("/publish", { ...body, extra: true }), [403, {}]);
  assert.equal(calls.length, 0);
  assert.deepEqual(await post("/publish", body), [200, { pr, head }]);
  assert.deepEqual(
    calls.filter((c) => c.body).map((c) => c.path),
    ["git/trees", "git/commits", "git/refs", "pulls"],
  );
  assert.deepEqual(calls.find((c) => c.path === "git/refs").body, {
    ref: "refs/heads/" + task.branch,
    sha: head,
  });
  assert.equal(calls.at(-1).body.draft, true);
  assert.deepEqual(await post("/publish", body), [403, {}]);
});
test("rechaza alteraciones de trabajo, proyecto, SHA, política, archivos o plazo antes de enviar", async (t) => {
  const { root, body, options, calls } = fixture(t);
  for (const patch of [
    { job_id: randomUUID() },
    { task_id: "other" },
    { project: "other" },
    { revision: head },
    { policy: digest("other") },
    { binding: digest("bad") },
    { deadline: body.deadline + 1 },
    { files: body.files.toReversed() },
    ...[
      { mode: "100755" },
      { content: "other" },
      { path: "../path" },
      { type: "tree" },
      { sha: head },
    ].map((change) => ({
      files: [{ ...body.files[0], ...change }, ...body.files.slice(1)],
    })),
  ]) {
    await assert.rejects(publish(root, { ...body, ...patch }, options));
  }
  assert.equal(calls.length, 0);
});
test("dos claves distintas, evidencias firmadas vigentes, ausencia y revocación persistente", async (t) => {
  const { root, body, options, config, write, file, permit, calls } =
    fixture(t);
  for (const patch of [
    { qa_report: digest("modified") },
    { qa_signature: permit.publish_signature },
    { publish_signature: permit.qa_signature },
  ]) {
    write("permit.json", { ...permit, ...patch });
    await assert.rejects(publish(root, body, options));
  }
  write("permit.json", permit);
  write("config.json", { ...config, qa_key: config.publish_key });
  await assert.rejects(publish(root, body, options));
  write("config.json", config);
  for (const at of [permit.issued_at - 1, permit.expires_at])
    await assert.rejects(publish(root, body, { ...options, now: () => at }));
  rmSync(file("permit.json"));
  await assert.rejects(publish(root, body, options));
  write("revoked-" + permit.nonce, "revoked");
  write("permit.json", permit);
  await assert.rejects(publish(root, body, options));
  assert.equal(calls.length, 0);
});
test("revocación tras crear el commit impide crear la referencia", async (t) => {
  const { root, body, options, calls } = fixture(t, (path, write, permit) => {
    if (path === "git/commits") write("revoked-" + permit.nonce, "revoked");
  });
  await assert.rejects(publish(root, body, options));
  assert.equal(calls.at(-1).path, "git/commits");
});
test("exclusión entre intentos concurrentes y consumo durable también cuando la respuesta es incierta", async (t) => {
  const { root, body, options, calls, issue } = fixture(t, () => {
    throw new Error("offline");
  });
  const results = await Promise.allSettled([
    publish(root, body, options),
    publish(root, body, options),
  ]);
  assert.ok(results.every((r) => r.status === "rejected"));
  const another = { ...body, job_id: randomUUID() };
  issue(another);
  await assert.rejects(publish(root, another, options));
  assert.equal(calls.length, 1);
});
test("no sobrescribe rutas ni acepta una base distinta o un árbol truncado", async (t) => {
  for (const change of [
    { tree: [{ path: task.paths[0] }] },
    { tree: [{ path: "src", type: "blob" }] },
    { truncated: true },
    null,
  ]) {
    const { root, body, options, calls, responses } = fixture(t);
    if (change)
      Object.assign(responses["git/trees/" + tree + "?recursive=1"], change);
    else responses["git/ref/heads/main"].object.sha = head;
    await assert.rejects(publish(root, body, options));
    assert.ok(calls.every((c) => !c.body));
  }
});
test("no sigue enlaces ni acepta permisos amplios", async (t) => {
  const { root, file, body, options, calls } = fixture(t);
  chmodSync(file("config.json"), 0o644);
  await assert.rejects(publish(root, body, options));
  chmodSync(file("config.json"), 0o600);
  rmSync(file("token"));
  symlinkSync(file("config.json"), file("token"));
  await assert.rejects(publish(root, body, options));
  chmodSync(root, 0o755);
  await assert.rejects(listenPublication(root, options));
  assert.equal(calls.length, 0);
});

test("si cambia la rama recién creada no abre el borrador", async (t) => {
  const { root, body, options, calls, responses } = fixture(t);
  responses["git/ref/heads/" + task.branch].object.sha = task.revision;
  await assert.rejects(publish(root, body, options));
  assert.equal(
    calls.some((c) => c.path === "pulls"),
    false,
  );
});

async function socketClient(t, root, options) {
  const runtime = join(root, "run");
  mkdirSync(runtime);
  chmodSync(runtime, 0o710);
  const server = await listenPublication(root, { ...options, runtime });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const socketPath = join(runtime, "publish.sock");
  assert.equal(server.address(), socketPath);
  assert.equal(lstatSync(socketPath).mode & 0o777, 0o660);
  const post = (path, input) =>
    new Promise((resolve, reject) => {
      const req = request(
        {
          socketPath,
          path,
          method: "POST",
          headers: { "content-type": "application/json" },
        },
        (res) => {
          let data = "";
          res.on("data", (chunk) => (data += chunk));
          res.on("end", () => resolve([res.statusCode, JSON.parse(data)]));
        },
      );
      req.on("error", reject);
      req.end(JSON.stringify(input));
    });
  return post;
}

test("el socket distingue el rechazo previo de la pérdida de respuesta tras consumir el trabajo", async (t) => {
  const { root, body, options, calls } = fixture(t, (path) => {
    if (path === "pulls") throw new Error("offline");
  });
  const post = await socketClient(t, root, options);
  assert.deepEqual(await post("/publish", body), [502, { outcome: "uncertain" }]);
  assert.equal(calls.at(-1).path, "pulls");
  assert.deepEqual(await post("/publish", body), [403, {}]);
  assert.equal(calls.filter((c) => c.path === "pulls").length, 1);
});
