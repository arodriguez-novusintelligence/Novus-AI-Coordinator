// Interfaz local del operador. El worker no lee la credencial humana.
import { readFileSync, statSync, writeFileSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { presencePath } from "../core/presence-path.mjs";
import { message } from "../core/presence.mjs";
import { execFileSync } from "node:child_process";
import { canonical, digest, check } from "../core/policy.mjs";
const file = process.env.NAC_MAC;
const dir = dirname(file);
function load(name) {
  const stat = statSync(name);
  check(stat.uid === process.getuid() && !(stat.mode & 0o077));
  return JSON.parse(readFileSync(name));
}
const parent = statSync(dir);
check(parent.uid === process.getuid() && !(parent.mode & 0o077));
const cfg = load(file);
const { submitter } = load(join(dir, "submitter.json"));
const [action, id] = process.argv.slice(2);
const url = new URL(cfg.url);
check(url.protocol === "https:");
const project = cfg.project;
async function post(path, token, body) {
  const res = await fetch(new URL(path, url), {
    method: "POST",
    redirect: "error",
    headers: {
      "x-nac-project": project,
      ...(token ? { authorization: "Bearer " + token } : {}),
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10000),
  });
  check(res.ok);
  return res.json();
}
async function call(name, args) {
  const r = await post("/mcp", submitter, {
    id: 1,
    jsonrpc: "2.0",
    method: "tools/call",
    params: { name, arguments: { project, ...args } },
  });
  check(r.result && !r.result.isError);
  return JSON.parse(r.result.content[0].text);
}
if (action === "submit") {
  check(
    Object.hasOwn(cfg.bindings, id) && cfg.bindings[id].task.kind === "review",
  );
  console.log(
    await call("submit_job", {
      task_id: id,
      idempotency_key: digest([project, id, cfg.bindings[id].task]),
    }),
  );
} else {
  check(
    ["approve", "revoke", "attest"].includes(action) &&
      /^[a-f0-9-]{36}$/.test(id),
  );
  const permit = join(dir, "permits", id);
  const job = await call("get_job", { job_id: id });
  check(Object.hasOwn(cfg.bindings, job.task_id));
  const b = cfg.bindings[job.task_id];
  check(job.engine === b.engine && b.head === b.task.revision);
  const operation = action === "attest" ? "attest_review" : action + "_job";
  let evidence = "";
  if (action === "attest") {
    check(job.status === "running");
    const answer = readFileSync(join(dir, "used", id, "review.txt"), "utf8");
    check(answer.trim());
    if (b.task.kind === "change") {
      const { pr, head } = JSON.parse(answer);
      check(
        pr.startsWith("https://github.com/" + b.repository + "/pull/") &&
          /^[a-f0-9]{40}$/.test(head),
      );
    } else check(answer.includes(b.expected));
    evidence = digest([id, b.task.revision, answer]);
    console.log(JSON.stringify({ answer, evidence }));
  }
  if (action === "approve") check(job.status === "pending_approval");
  console.log(
    JSON.stringify({
      operation,
      project,
      id,
      task: job.task_id,
      head: b.head,
      prompt: b.prompt,
      binding: digest(b),
    }),
  );
  const data = {
    host: url.host,
    project,
    operation,
    job_id: id,
    task_id: job.task_id,
    policy: digest(b.task),
    revision: b.task.revision,
    binding: digest(b),
    at: Date.now(),
    evidence,
  };
  const signature = execFileSync(presencePath(cfg.presenceBundle), ["sign"], {
    input: JSON.stringify([message(data), canonical(b), canonical(b.task)]),
    encoding: "utf8",
    timeout: 55000,
  }).trim();
  // El marcador local solo puede impedir el arranque. No autoriza la cola.
  if (action === "approve")
    writeFileSync(
      permit,
      JSON.stringify({ binding: digest(b), expires: Date.now() + 900000 }),
      { mode: 0o600, flag: "wx" },
    );
  try {
    console.log(
      await post("/ops/control", null, {
        operation,
        job_id: id,
        at: data.at,
        evidence,
        signature,
      }),
    );
  } catch (e) {
    if (action === "approve") unlinkSync(permit);
    throw e;
  }
  if (action === "revoke") {
    try {
      unlinkSync(permit);
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
    }
  }
}
