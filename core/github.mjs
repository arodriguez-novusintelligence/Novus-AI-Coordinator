import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { check } from "./policy.mjs";
const run = promisify(execFile);

// Solo lectura por medio de la identidad local de GitHub CLI.
export async function inspectGitHubPR(url, signal) {
  check(
    typeof url === "string" &&
      /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d*$/.test(url),
  );
  const { stdout } = await run(
    "gh",
    [
      "pr",
      "view",
      url,
      "--json",
      "url,state,author,baseRefName,baseRefOid,headRefName,headRefOid,isCrossRepository",
    ],
    { signal, timeout: 10000, maxBuffer: 16384 },
  );
  return JSON.parse(stdout);
}
