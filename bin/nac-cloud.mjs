import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { check, CoordinatorError } from "../core/policy.mjs";
import { CloudWorker, privatePath, transport } from "../core/cloud-worker.mjs";
import { publisher } from "../core/cloud-publisher.mjs";

const mode = process.argv[2] ?? "--inspect";
const shutdown = new AbortController();
for (const s of ["SIGTERM", "SIGINT"]) process.once(s, () => shutdown.abort());
const { signal } = shutdown;
function reason(e) {
  return e instanceof CoordinatorError ? e.code : "UNAVAILABLE";
}
async function run() {
  check(
    process.argv.length <= 3 &&
      ["--inspect", "--once", "--watch"].includes(mode),
  );
  check(
    process.getuid() !== 0 &&
      !Object.keys(process.env).some((k) =>
        /^(AWS_|GH_|GITHUB_|NAC_PR_|NAC_TOUCH_|NAC_CONTROL_|NAC_CONFIG$)/.test(
          k,
        ),
      ),
    "UNSAFE_IDENTITY",
  );
  const path = process.env.NAC_CLOUD;
  privatePath(dirname(path), true);
  privatePath(path);
  const { token, ...config } = JSON.parse(readFileSync(path, "utf8"));
  const post = transport({ ...config, token });
  const secrets = {
    codex: process.env.OPENAI_API_KEY,
    claude: process.env.ANTHROPIC_API_KEY,
  };
  const worker = new CloudWorker({
    config,
    post,
    secrets,
    publish:
      mode !== "--inspect" && config.allowChanges === true
        ? publisher(config.socket)
        : undefined,
  });
  if (mode === "--inspect") {
    console.log(
      JSON.stringify({ ...(await worker.inspect(signal)), execution: false }),
    );
    return;
  }
  check(process.platform === "linux", "LINUX_REQUIRED");
  let failures = 0;
  while (!signal.aborted) {
    try {
      const result = await worker.once(signal);
      if (result.status !== "idle" || mode === "--once")
        console.log(JSON.stringify(result));
      failures = 0;
    } catch (e) {
      if (mode === "--once") throw e;
      if (signal.aborted) break;
      failures = Math.min(failures + 1, 5);
      console.error(JSON.stringify({ reason: reason(e), failures }));
    }
    if (mode === "--once") return;
    await sleep(Math.min(300000, 15000 * 2 ** failures), undefined, { signal });
  }
}
run().catch((e) => {
  if (!signal.aborted) {
    console.error(JSON.stringify({ reason: reason(e) }));
    process.exitCode = 1;
  }
});
