import { setTimeout as delay } from "node:timers/promises";
import { check } from "./policy.mjs";
const sha = /^[a-f0-9]{40}$/;
const name = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
export function validatePilot(t) {
  check(
    t.kind === "change" &&
      t.risk === "elevated" &&
      t.engine === "codex" &&
      t.retries === 0 &&
      t.base === "main" &&
      sha.test(t.revision) &&
      /^codex\/[a-z0-9-]+$/.test(t.branch),
  );
  check(
    t.repository.split("/").length === 2 &&
      t.repository.split("/").every((v) => name.test(v)) &&
      name.test(t.author),
  );
  check(
    t.timeoutMs >= 300000 &&
      t.timeoutMs <= 600000 &&
      t.paths.length === 3 &&
      new Set(t.paths).size === 3,
  );
  for (const re of [
    /^src\/demos\/D\d\d\/index\.tsx$/,
    /^src\/content\/[\w-]+\.ts$/,
    /^tests\/[\w-]+\.test\.mjs$/,
  ])
    check(t.paths.filter((f) => re.test(f)).length === 1);
}

export function proposal(t, answer) {
  validatePilot(t);
  check(typeof answer === "string" && Buffer.byteLength(answer) <= 100000);
  const files = JSON.parse(answer);
  check(
    files &&
      Object.getPrototypeOf(files) === Object.prototype &&
      Object.keys(files).length === t.paths.length,
  );
  return t.paths.map((path) => {
    const content = files[path];
    check(
      Object.hasOwn(files, path) &&
        typeof content === "string" &&
        content.trim().length > 0 &&
        !content.includes("\0") &&
        Buffer.byteLength(content) <= 48000,
    );
    return { path, content, type: "blob", mode: "100644" };
  });
}

// Prueba independiente desde el servidor, sin credenciales de despliegue.
export async function inspectPilotPR(
  url,
  signal,
  { task: t },
  request = fetch,
  wait = delay,
) {
  validatePilot(t);
  const prefix = "https://github.com/" + t.repository + "/pull/";
  const n = url.slice(prefix.length);
  check(url.startsWith(prefix) && /^[1-9]\d*$/.test(n));
  const get = async (path) => {
    const r = await request(
      "https://api.github.com/repos/" + t.repository + "/" + path,
      {
        redirect: "error",
        signal,
        headers: { accept: "application/vnd.github+json" },
      },
    );
    check(r.ok);
    return r.json();
  };
  const pr = await get("pulls/" + n);
  check(
    pr.html_url === url &&
      pr.state === "open" &&
      pr.user.login === t.author &&
      pr.base.ref === "main" &&
      pr.base.sha === t.revision &&
      pr.head.ref === t.branch &&
      sha.test(pr.head.sha) &&
      pr.head.repo.full_name === t.repository &&
      pr.base.repo.full_name === t.repository &&
      pr.commits === 1 &&
      pr.changed_files === t.paths.length,
  );
  const files = await get("pulls/" + n + "/files");
  check(
    files.length === t.paths.length &&
      t.paths.every((f) =>
        files.some((x) => x.filename === f && x.status === "added"),
      ),
  );
  // Solo repetimos lecturas de CI, nunca la ejecución del agente ni la publicación.
  let run;
  for (let nPoll = 0; nPoll < 10; nPoll++) {
    if (nPoll) await wait(5000, undefined, { signal });
    const runs = await get(
      "actions/workflows/deploy-dev.yml/runs?event=pull_request&head_sha=" +
        pr.head.sha +
        "&per_page=1",
    );
    run = runs.workflow_runs[0];
    if (run?.status === "completed") break;
  }
  check(
    run?.conclusion === "success" &&
      run.status === "completed" &&
      run.head_sha === pr.head.sha &&
      run.event === "pull_request" &&
      run.head_branch === t.branch &&
      run.head_repository.full_name === t.repository &&
      Number.isSafeInteger(run.id) &&
      (run.pull_requests.length === 0 ||
        run.pull_requests.some((x) => x.number === Number(n))),
  );
  const { jobs, total_count } = await get("actions/runs/" + run.id + "/jobs");
  check(
    jobs.length === 3 &&
      total_count === jobs.length &&
      ["verify", "deploy", "deploy-prod"].every((name) =>
        jobs.some(
          (j) =>
            j.name === name &&
            j.head_sha === pr.head.sha &&
            j.conclusion === (name === "verify" ? "success" : "skipped"),
        ),
      ),
  );
  const current = await get("pulls/" + n);
  check(
    current.state === "open" &&
      current.head.sha === pr.head.sha &&
      current.base.sha === t.revision &&
      current.head.ref === t.branch &&
      current.base.ref === "main",
  );
  return {
    url,
    state: "OPEN",
    baseRefName: pr.base.ref,
    baseRefOid: pr.base.sha,
    headRefName: pr.head.ref,
    headRefOid: pr.head.sha,
    author: pr.user,
    isCrossRepository: false,
  };
}

// Solo crea una referencia nueva y un PR en borrador. Nunca actualiza referencias existentes.
export async function draft(t, files, api, signal) {
  validatePilot(t);
  const verifyBase = async () => {
    signal.throwIfAborted();
    const ref = await api("git/ref/heads/main");
    check(ref.object.sha === t.revision, "STALE_BASE");
  };
  await verifyBase();
  const base = await api("git/commits/" + t.revision);
  const tree = await api("git/trees", {
    base_tree: base.tree.sha,
    tree: files,
  });
  const commit = await api("git/commits", {
    message: "feat(demo): preparar muestra interactiva del piloto",
    parents: [t.revision],
    tree: tree.sha,
  });
  check(sha.test(commit.sha));
  await verifyBase();
  await api("git/refs", { ref: "refs/heads/" + t.branch, sha: commit.sha });
  signal.throwIfAborted();
  const pr = await api("pulls", {
    base: "main",
    head: t.branch,
    draft: true,
    title: "feat(demo): muestra interactiva del piloto",
    body: "Propuesta del piloto. Requiere revisión cruzada, pruebas de CI y validación de la vista previa. Sin despliegue automático.",
  });
  check(pr.head.sha === commit.sha && pr.base.sha === t.revision);
  return { pr: pr.html_url, head: commit.sha };
}
