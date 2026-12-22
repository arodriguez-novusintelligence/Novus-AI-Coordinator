import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual as same } from "node:util";
import { check } from "./policy.mjs";

const sha = /^[a-f0-9]{40}$/;
const run = (cmd, args, opts = {}) => {
  const r = spawnSync(cmd, args, {
    encoding: "utf8",
    timeout: 30000,
    maxBuffer: 4 * 1024 * 1024,
    ...opts,
  });
  check(!r.error && r.status === 0, "GIT_UNAVAILABLE");
  return r.stdout;
};
// Solo JSON canónico. Rechaza duplicados, redondeos y formatos ambiguos.
export function reconcile(texts) {
  const [base, a, b] = texts.map((text) => {
    const value = JSON.parse(text);
    check(
      value &&
        Object.getPrototypeOf(value) === Object.prototype &&
        JSON.stringify(value, null, 2) + "\n" === text,
      "MANUAL",
    );
    return value;
  });
  const result = Object.create(null);
  for (const key of new Set([
    ...Object.keys(base),
    ...Object.keys(a),
    ...Object.keys(b),
  ])) {
    const left = Object.hasOwn(a, key) ? a[key] : undefined;
    const right = Object.hasOwn(b, key) ? b[key] : undefined;
    const old = Object.hasOwn(base, key) ? base[key] : undefined;
    check(same(left, right) || same(old, left) || same(old, right), "MANUAL");
    const next = same(old, left) ? right : left;
    if (next !== undefined) result[key] = next;
  }
  return JSON.stringify(result, null, 2) + "\n";
}

export function propose(cwd, base, head, number) {
  check(
    sha.test(base) &&
      sha.test(head) &&
      Number.isSafeInteger(number) &&
      number > 0,
  );
  const dir = mkdtempSync(join(tmpdir(), "nac-index-"));
  try {
    const opts = {
      cwd,
      env: { ...process.env, GIT_INDEX_FILE: join(dir, "index") },
    };
    const git = (...args) => run("git", args, opts).trimEnd();
    const raw = spawnSync(
      "git",
      ["merge-tree", "--write-tree", "-z", base, head],
      { ...opts, timeout: 30000, maxBuffer: 4194304 },
    );
    check(!raw.error && [0, 1].includes(raw.status));
    if (!raw.status) return { status: "clean" };
    const [tree, ...fields] = raw.stdout.toString().split("\0");
    check(sha.test(tree));
    const files = new Map();
    for (const field of fields) {
      if (!field) break;
      const m =
        /^100644 ([0-9a-f]{40}) ([123])\t((?:[\w-]+\/)*[\w-]+\.json)$/.exec(
          field,
        );
      if (
        !m ||
        /(^|\/)(package(-lock)?|npm-shrinkwrap|.*-lock)\.json$/i.test(m[3])
      )
        return { status: "manual" };
      const stages = files.get(m[3]) ?? {};
      stages[m[2]] = m[1];
      files.set(m[3], stages);
    }
    if (!files.size || files.size > 20) return { status: "manual" };
    git("read-tree", tree);
    for (const [path, s] of files) {
      if (!s[1] || !s[2] || !s[3]) return { status: "manual" };
      for (const [rev, id] of [
        [base, s[2]],
        [head, s[3]],
      ])
        if (git("rev-parse", rev + ":" + path) !== id)
          return { status: "manual" };
      let input;
      try {
        input = reconcile(
          [1, 2, 3].map((i) => run("git", ["cat-file", "blob", s[i]], opts)),
        );
      } catch {
        return { status: "manual" };
      }
      const blob = run("git", ["hash-object", "-w", "--stdin"], {
        ...opts,
        input,
      }).trim();
      git("update-index", "--cacheinfo", "100644", blob, path);
    }
    const fixed = git("write-tree");
    git("diff", "--check", base, fixed);
    const branch =
      "codex/nac-fix-" +
      number +
      "-" +
      base.slice(0, 10) +
      "-" +
      head.slice(0, 10);
    const commit = git(
      "commit-tree",
      fixed,
      "-p",
      base,
      "-m",
      "fix: proponer reconciliación de PR #" + number + " desde " + head,
    );
    git(
      "-c",
      "core.hooksPath=/dev/null",
      "update-ref",
      "refs/heads/" + branch,
      commit,
      "0".repeat(40),
    );
    return { status: "proposal", branch, base, head, files: [...files.keys()] };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function overview(repo) {
  check(/^[\w-]+\/[\w.-]+$/.test(repo));
  const query = (type, fields) =>
    JSON.parse(
      run("gh", [type, "list", "-R", repo, "--limit", "50", "--json", fields]),
    );
  return {
    issues: query("issue", "number").map((x) => x.number),
    pulls: query("pr", "number,mergeable,mergeStateStatus,reviewDecision").map(
      ({ number, mergeable, mergeStateStatus, reviewDecision }) => ({
        number,
        mergeable,
        mergeStateStatus,
        reviewDecision,
      }),
    ),
  };
}
