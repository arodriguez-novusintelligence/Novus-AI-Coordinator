// Interfaz local del operador. El worker no lee la credencial humana.
import { readFileSync, statSync, writeFileSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { digest, check } from "../core/policy.mjs";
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
const { submitter, human } = load(join(dir, "operator.json"));
const [action, id] = process.argv.slice(2);
const url = new URL(cfg.url);
check(url.protocol === "https:");
const project = cfg.project;
async function post(path, token, body) {
  const res = await fetch(new URL(path, url), {
    method: "POST",
    redirect: "error",
    headers: {
      authorization: "Bearer " + token,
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
  check(Object.hasOwn(cfg.bindings, id));
  console.log(
    await call("submit_job", {
      task_id: id,
      idempotency_key: digest([project, id, cfg.bindings[id].task]),
    }),
  );
} else {
  check(["approve", "revoke"].includes(action) && /^[a-f0-9-]{36}$/.test(id));
  const permit = join(dir, "permits", id);
  if (action === "approve") {
    const job = await call("get_job", { job_id: id });
    check(
      job.status === "pending_approval" &&
        Object.hasOwn(cfg.bindings, job.task_id),
    );
    const b = cfg.bindings[job.task_id];
    check(job.engine === b.engine);
    const message = [
      "Autorizar una revisión con posible consumo de cuota",
      project,
      job.task_id,
      id,
      b.engine,
      b.head,
      b.prompt,
    ].join("\n");
    check(
      execFileSync(
        "/usr/bin/osascript",
        [
          "-e",
          "on run argv",
          "-e",
          'display dialog (item 1 of argv) buttons {"Cancelar", "Autorizar"} default button "Cancelar" cancel button "Cancelar"',
          "-e",
          "return button returned of result",
          "-e",
          "end run",
          message,
        ],
        { encoding: "utf8" },
      ).trim() === "Autorizar",
    );
    writeFileSync(
      permit,
      JSON.stringify({ binding: digest(b), expires: Date.now() + 900000 }),
      { mode: 0o600 },
    );
  } else {
    try {
      unlinkSync(permit);
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
    }
  }
  console.log(
    await post("/ops/control", human, {
      operation: action + "_job",
      job_id: id,
      idempotency_key: randomUUID(),
    }),
  );
}
