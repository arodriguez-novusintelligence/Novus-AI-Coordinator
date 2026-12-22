import { execFileSync } from "node:child_process";
import { inspectGitHubPR } from "../core/github.mjs";
import { overview, propose } from "../core/conflicts.mjs";
import { check } from "../core/policy.mjs";
const [repo, n] = process.argv.slice(2);
check(/^[\w-]+\/[\w.-]+$/.test(repo));
if (!n) console.log(JSON.stringify(overview(repo), null, 2));
else {
  check(/^[1-9]\d*$/.test(n));
  const url = "https://github.com/" + repo + "/pull/" + n;
  const git = (...args) =>
    execFileSync("git", args, { encoding: "utf8", timeout: 60000 }).trim();
  const origin = git("remote", "get-url", "origin").replace(/\.git$/, "");
  check(
    ["https://github.com/" + repo, "git@github.com:" + repo].includes(origin),
  );
  const read = async () => {
    const p = await inspectGitHubPR(url);
    check(
      p.url === url &&
        p.state === "OPEN" &&
        p.baseRefName === "main" &&
        p.isCrossRepository === false,
    );
    return p;
  };
  const { baseRefOid: base, headRefOid: head } = await read();
  git(
    "-c",
    "credential.helper=",
    "-c",
    "credential.helper=!gh auth git-credential",
    "fetch",
    "--no-tags",
    "--no-write-fetch-head",
    "origin",
    "refs/heads/main",
    "refs/pull/" + n + "/head",
  );
  const latest = await read();
  check(latest.headRefOid === head && latest.baseRefOid === base, "STALE_PR");
  console.log(JSON.stringify(propose(process.cwd(), base, head, Number(n))));
}
