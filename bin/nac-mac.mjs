import { probeRequest } from "../core/probe.mjs";
import { readFileSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { AgentBridge } from "../core/bridge.mjs";
import { check, digest } from "../core/policy.mjs";
import { overview } from "../core/conflicts.mjs";
import { publish } from "../core/pilot-workspace.mjs";
import { validatePilot } from "../core/pilot-pr.mjs";
const file = process.env.NAC_MAC;
const folder = dirname(file);
for (const name of [file, folder]) {
  const st = statSync(name);
  check(st.uid === process.getuid() && !(st.mode & 0o077));
}
const cfg = JSON.parse(readFileSync(file));
check(new URL(cfg.url).protocol === "https:");
const post = async (data) => {
  const response = await fetch(cfg.url, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(10000),
    headers: {
      "x-nac-project": cfg.project,
      authorization: "Bearer " + cfg.token,
      "content-type": "application/json",
    },
    body: JSON.stringify(data),
  });
  check(response.ok);
  return response.json();
};
async function run(offer) {
  const { job_id, task_id, project, engine, policy, deadline } = offer;
  check(
    project === cfg.project &&
      /^[a-f0-9-]{36}$/.test(job_id) &&
      Object.hasOwn(cfg.bindings, task_id),
  );
  const b = cfg.bindings[task_id];
  const task = b.task;
  const change = task.kind === "change";
  if (change) {
    validatePilot(task);
    check(
      cfg.allowChanges === true &&
        b.allowWrite === true &&
        cfg.repo === task.repository &&
        b.repository === task.repository &&
        b.branch === task.branch &&
        b.head === task.revision &&
        b.revision === task.revision &&
        !!process.env.NAC_PR_TOKEN &&
        process.platform === "darwin",
    );
  } else
    check(
      typeof b.expected === "string" &&
        b.expected.length > 0 &&
        task.kind === "review" &&
        !b.allowWrite,
    );
  check(
    task.risk === "elevated" &&
      task.engine === engine &&
      task.retries === 0 &&
      digest(task) === policy &&
      offer.binding === digest(b),
  );
  // Permiso local explícito y de un solo uso, ligado a trabajo y plantilla.
  const permit = join(folder, "permits", job_id);
  const st = statSync(permit);
  check(st.uid === process.getuid() && !(st.mode & 0o077) && st.isFile());
  const approval = JSON.parse(readFileSync(permit));
  check(
    approval.binding === digest(b) &&
      approval.expires > Date.now() &&
      approval.expires <= Date.now() + 3600000,
  );
  const client = new Client({ name: "nac-mac", version: "1" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [cfg.bridge],
    env: {
      HOME: process.env.HOME,
      PATH: process.env.PATH,
      AGENT_BRIDGE_AGENT: "codex",
    },
    stderr: "ignore",
  });
  try {
    await client.connect(transport);
    const adapter = new AgentBridge({
      client,
      bindings: { [project]: { [task_id]: b } },
    });
    const remaining = Math.min(
      deadline - Date.now() - (change ? 180000 : 65000),
      task.timeoutMs,
    );
    const until = deadline - 65000;
    check(remaining > 60000 && approval.expires > Date.now());
    mkdirSync(join(folder, "used", job_id), { mode: 0o700 });
    const revoke = new AbortController();
    const validate = () => {
      try {
        check(JSON.parse(readFileSync(permit)).binding === approval.binding);
      } catch {
        revoke.abort();
      }
    };
    validate();
    check(!revoke.signal.aborted);
    const watch = setInterval(validate, 500);
    try {
      // El modelo propone contenido en lectura. Solo el publicador puede crear la rama.
      const result = await adapter.execute({
        project,
        task_id,
        engine,
        proposalOnly: change,
        task: { ...task, timeoutMs: remaining },
        signal: AbortSignal.any([
          revoke.signal,
          AbortSignal.timeout(remaining),
        ]),
      });
      const { status, tokens, cost_micros } = result;
      if (status !== "ok") return { status, tokens, cost_micros };
      let answer = result.answer;
      let receipt = {};
      if (change) {
        validate();
        check(until > Date.now() && !revoke.signal.aborted);
        const signal = AbortSignal.any([
          revoke.signal,
          AbortSignal.timeout(Math.max(1, until - Date.now())),
        ]);
        receipt = await publish({
          binding: b,
          answer,
          signal,
          preview: join(folder, "used", job_id, "preview"),
          token: process.env.NAC_PR_TOKEN,
        });
        answer = JSON.stringify(receipt);
      } else if (!answer?.includes(b.expected))
        return { status: "failed", tokens, cost_micros };
      writeFileSync(join(folder, "used", job_id, "review.txt"), answer, {
        mode: 0o600,
        flag: "wx",
      });
      return {
        evidence: digest([job_id, task.revision, answer]),
        status,
        tokens,
        cost_micros,
        ...receipt,
      };
    } finally {
      clearInterval(watch);
    }
  } finally {
    await client.close();
  }
}
if (process.argv.includes("--probe")) {
  check(!process.env.NAC_PR_TOKEN);
  const result = await post(probeRequest(cfg));
  check(result.mode === "probe" && result.execution === false && !result.offer);
  console.log("PROBE_OK EXECUTION_DISABLED");
  process.exit(0);
}
let next = 0;
do {
  try {
    let github;
    if (Date.now() >= next) {
      next = Date.now() + 600000;
      try {
        github = { ...overview(cfg.repo), at: Date.now() };
      } catch {
        github = null;
      }
    }
    const { offer } = await post({ op: "poll", github });
    if (offer) {
      let result;
      try {
        result = await run(offer);
      } catch {
        // Una vez consumido el permiso, el resultado puede ser incierto. El lease caduca sin reintento.
        try {
          statSync(join(folder, "used", offer.job_id));
        } catch {
          result = { status: "blocked" };
        }
      }
      if (result) await post({ ...result, op: "finish", ticket: offer.ticket });
    }
    if (process.argv.includes("--once"))
      console.log("POLL_OK", github?.pulls?.length ?? "GITHUB_UNKNOWN");
  } catch {
    if (process.argv.includes("--once")) process.exitCode = 1;
  }
  if (process.argv.includes("--once")) break;
  await delay(30000);
} while (true);
