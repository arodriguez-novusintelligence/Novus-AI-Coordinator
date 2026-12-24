import { createPublicKey, verify } from "node:crypto";
import {
  closeSync,
  constants as fs,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join, dirname } from "node:path";
import {
  check,
  keys,
  canonical,
  digest,
  identifier,
  positive,
  validate,
} from "./policy.mjs";
import { draft, proposal, validatePilot } from "./pilot-pr.mjs";

const hex = (v) => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
function exact(data, names) {
  keys(data, names);
  check(Object.keys(data).length === names.length);
}

export function secureFolder(root, mode) {
  check(isAbsolute(root) && realpathSync(root) === root);
  for (let dir = root; ; dir = dirname(dir)) {
    const stat = lstatSync(dir);
    check(stat.isDirectory());
    if (dir === root)
      check(stat.uid === process.getuid() && (stat.mode & 0o7777) === mode);
    else
      check(
        [process.getuid(), 0].includes(stat.uid) &&
          (!(stat.mode & 0o022) || (stat.mode & 0o1000) !== 0),
      );
    if (dir === dirname(dir)) break;
  }
}
export function directory(root) {
  secureFolder(root, 0o700);
  const path = join(root, "private"),
    info = lstatSync(path);
  check(
    info.isDirectory() &&
      info.uid === process.getuid() &&
      (info.mode & 0o7777) === 0o700,
  );
  return path;
}
function read(folder, name) {
  const fd = openSync(
    join(folder, name),
    fs.O_RDONLY | fs.O_NOFOLLOW | fs.O_NONBLOCK,
  );
  try {
    const info = fstatSync(fd);
    check(
      info.isFile() &&
        info.uid === process.getuid() &&
        info.nlink === 1 &&
        (info.mode & 0o7077) === 0 &&
        info.size > 0 &&
        info.size <= 65536,
    );
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

function consume(folder, identity, record) {
  // O_EXCL persiste antes del primer efecto externo. Nunca liberar ante un fallo ambiguo.
  const fd = openSync(
    join(folder, "used-" + digest(identity)),
    fs.O_CREAT | fs.O_EXCL | fs.O_WRONLY | fs.O_NOFOLLOW,
    0o600,
  );
  try {
    writeFileSync(fd, canonical(record));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  const dir = openSync(folder, fs.O_RDONLY | fs.O_DIRECTORY | fs.O_NOFOLLOW);
  try {
    fsyncSync(dir);
  } finally {
    closeSync(dir);
  }
}

function pin(value) {
  check(typeof value === "string" && value.length <= 128);
  const key = createPublicKey({
    format: "der",
    type: "spki",
    key: Buffer.from(value, "base64"),
  });
  check(
    key.asymmetricKeyType === "ed25519" &&
      key.export({ format: "der", type: "spki" }).toString("base64") === value,
  );
  return key;
}
function signed(key, message, signature) {
  check(
    typeof signature === "string" && /^[A-Za-z0-9+/]{86}==$/.test(signature),
  );
  return verify(
    null,
    Buffer.from(canonical(message)),
    key,
    Buffer.from(signature, "base64"),
  );
}
function authority(folder, body, now) {
  const config = JSON.parse(read(folder, "config.json"));
  exact(config, [
    "project",
    "task_id",
    "task",
    "binding",
    "qa_key",
    "publish_key",
  ]);
  const { project, task_id, task, binding } = config;
  check(identifier(project) && identifier(task_id) && hex(binding));
  validatePilot(task);
  validate({
    [project]: {
      tasks: { [task_id]: task },
      windowMs: task.timeoutMs,
      maxCalls: 1,
      maxPending: 1,
      approvers: [],
      ...("tokens" in task ? { maxTokens: task.tokens } : {}),
      ...("costMicros" in task ? { maxCostMicros: task.costMicros } : {}),
    },
  });
  exact(body, [
    "job_id",
    "project",
    "task_id",
    "policy",
    "binding",
    "revision",
    "files",
    "deadline",
  ]);
  const { job_id, files, deadline } = body;
  check(
    typeof job_id === "string" &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
        job_id,
      ),
  );
  check(
    body.project === project &&
      body.task_id === task_id &&
      body.binding === binding &&
      body.revision === task.revision &&
      body.policy === digest(task),
  );
  check(
    positive(deadline) && now < deadline && deadline - now <= task.timeoutMs,
  );
  check(Array.isArray(files) && files.length === task.paths.length);
  const normalized = proposal(
    task,
    JSON.stringify(
      Object.fromEntries(files.map(({ path, content }) => [path, content])),
    ),
  );
  check(
    canonical(normalized) === canonical(files) &&
      normalized.every((f) => f.content.isWellFormed()),
  );
  const permit = JSON.parse(read(folder, "permit.json"));
  exact(permit, [
    "nonce",
    "issued_at",
    "expires_at",
    "qa_report",
    "qa_signature",
    "publish_signature",
  ]);
  const {
    nonce,
    issued_at,
    expires_at,
    qa_report,
    qa_signature,
    publish_signature,
  } = permit;
  check(
    hex(nonce) &&
      hex(qa_report) &&
      positive(issued_at) &&
      positive(expires_at) &&
      issued_at <= now &&
      now < expires_at &&
      expires_at <= deadline &&
      expires_at - issued_at <= 300000,
  );
  check(
    !lstatSync(join(folder, "revoked-" + nonce), { throwIfNoEntry: false }),
  );
  const qa = pin(config.qa_key),
    publish = pin(config.publish_key);
  check(!qa.equals(publish));
  const scope = {
    project,
    task_id,
    job_id,
    policy: body.policy,
    binding,
    revision: task.revision,
    files: digest(normalized),
    deadline,
    nonce,
    issued_at,
    expires_at,
    qa_report,
  };
  check(signed(qa, ["NAC-QA-PASS-v1", scope], qa_signature));
  check(
    signed(publish, ["NAC-DRAFT-v1", scope, qa_signature], publish_signature),
  );
  return { task, normalized, scope, stamp: digest([config, permit]) };
}

function ensureNewPaths(result, paths) {
  check(result.truncated === false && Array.isArray(result.tree));
  for (const item of result.tree) {
    const path = item.path.toLowerCase();
    for (const target of paths) {
      const file = target.toLowerCase();
      check(file !== path && !path.startsWith(file + "/"));
      if (file.startsWith(path + "/"))
        check(item.type === "tree" && target.startsWith(item.path + "/"));
    }
  }
}

// Una instancia y un directorio persistente por proyecto. Ningún destino se toma del cliente.
export async function publish(
  root,
  input,
  {
    request = fetch,
    onConsumed = () => {},
    now = Date.now,
    signal = new AbortController().signal,
  } = {},
) {
  const body = structuredClone(input),
    folder = directory(root);
  const { task, normalized, scope, stamp } = authority(folder, body, now());
  const token = read(folder, "token").trim();
  check(/^[A-Za-z0-9_.-]{1,2048}$/.test(token));
  signal.throwIfAborted();
  const time = Math.min(60000, scope.expires_at - now());
  check(positive(time));
  const stop = AbortSignal.any([signal, AbortSignal.timeout(time)]);
  const record = { at: now(), scope: digest(scope) };
  consume(folder, ["job", scope.job_id], record);
  onConsumed();
  consume(folder, ["permit", scope.nonce], record);

  let proposed;
  const api = async (path, data) => {
    if (path === "pulls") {
      const base = await api("git/ref/heads/main");
      const branch = await api("git/ref/heads/" + task.branch);
      check(
        base.object.sha === task.revision && branch.object.sha === proposed,
      );
    }
    stop.throwIfAborted();
    check(
      directory(root) === folder &&
        authority(folder, body, now()).stamp === stamp &&
        read(folder, "token").trim() === token,
    );
    check(now() < scope.expires_at);
    const res = await request(
      "https://api.github.com/repos/" + task.repository + "/" + path,
      {
        method: data ? "POST" : "GET",
        headers: {
          authorization: "Bearer " + token,
          accept: "application/vnd.github+json",
          "content-type": "application/json",
        },
        redirect: "error",
        signal: stop,
        body: data ? JSON.stringify(data) : undefined,
      },
    );
    check(res.ok);
    const result = await res.json();
    if (path === "git/commits/" + task.revision) {
      check(/^[0-9a-f]{40}$/.test(result.tree.sha));
      ensureNewPaths(
        await api("git/trees/" + result.tree.sha + "?recursive=1"),
        task.paths,
      );
    }
    if (path === "git/commits") proposed = result.sha;
    if (path === "pulls")
      check(
        result.draft === true &&
          result.state === "open" &&
          result.user.login === task.author &&
          result.head.ref === task.branch &&
          result.base.ref === "main" &&
          result.head.repo.full_name === task.repository &&
          result.base.repo.full_name === task.repository,
      );
    return result;
  };
  const result = await draft(task, normalized, api, stop);
  stop.throwIfAborted();
  const prefix = "https://github.com/" + task.repository + "/pull/";
  check(
    result.pr.startsWith(prefix) &&
      /^[1-9]\d*$/.test(result.pr.slice(prefix.length)),
  );
  return result;
}
