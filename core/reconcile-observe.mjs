import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { check, object } from "./policy.mjs";
const run = promisify(execFile);

export function ciSummary(checks) {
  if (!Array.isArray(checks) || !checks.length) return "unknown";
  const statuses = checks.map((c) => c.conclusion || c.state || c.status);
  if (
    statuses.some((v) =>
      [
        "FAILED",
        "FAILURE",
        "CANCELLED",
        "ERROR",
        "TIMED_OUT",
        "ACTION_REQUIRED",
        "STARTUP_FAILURE",
        "STALE",
      ].includes(v),
    )
  )
    return "fail";
  if (statuses.every((v) => v === "SUCCESS")) return "pass";
  if (
    statuses.some((v) =>
      ["IN_PROGRESS", "QUEUED", "PENDING", "WAITING", "REQUESTED"].includes(v),
    )
  )
    return "pending";
  return "unknown";
}

// Solo repositorios fijados por el operador. Nunca leer un remoto de un evento.
async function github(repository, signal) {
  const { stdout } = await run(
    "gh",
    [
      "pr",
      "list",
      "-R",
      "github.com/" + repository,
      "--state",
      "open",
      "--limit",
      "50",
      "--json",
      "number,mergeable,statusCheckRollup",
    ],
    {
      timeout: 10000,
      signal,
      maxBuffer: 1048576,
      env: {
        HOME: process.env.HOME,
        PATH: process.env.PATH,
        GH_TOKEN: process.env.GH_TOKEN,
        GH_PROMPT_DISABLED: "1",
      },
    },
  );
  return JSON.parse(stdout).map((pr) => ({
    number: pr.number,
    mergeable: pr.mergeable,
    ci: ciSummary(pr.statusCheckRollup),
  }));
}

export function observers(
  config,
  { token, repositories = {}, query = github, request = fetch } = {},
) {
  check(
    object(repositories) &&
      Object.entries(repositories).every(
        ([name, repo]) =>
          Object.hasOwn(config.projects, name) &&
          typeof repo === "string" &&
          /^[\w-]+\/[\w.-]+$/.test(repo) &&
          !repo.endsWith("/..") &&
          !repo.endsWith("/."),
      ),
  );
  const url = token ? new URL("/ops/status", config.http.publicUrl) : null;
  if (url) check(url.protocol === "https:" && !url.username && !url.password);
  return async (names, signal) => {
    const out = new Map();
    for (const project of names) {
      const entry = {};
      if (token) {
        const response = await request(url, {
          method: "POST",
          headers: {
            authorization: "Bearer " + token,
            "x-nac-project": project,
          },
          redirect: "error",
          signal,
        });
        check(response.ok);
        const data = await response.json();
        check(data.project === project);
        entry.last = data.last;
        const at = data.github?.at;
        if (
          Number.isSafeInteger(at) &&
          at <= Date.now() &&
          Date.now() - at <= 900000
        )
          entry.pulls = data.github.pulls;
      }
      if (Object.hasOwn(repositories, project))
        entry.pulls = await query(repositories[project], signal);
      out.set(project, entry);
    }
    return out;
  };
}
