import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join, dirname, isAbsolute } from "node:path";
import {
  mkdtemp,
  rm,
  writeFile,
  mkdir,
  realpath,
  lstat,
  readFile,
  rename,
  cp,
  readdir,
} from "node:fs/promises";
import { check } from "./policy.mjs";
import { proposal, draft } from "./pilot-pr.mjs";
const run = promisify(execFile);

// La propuesta del modelo son solo datos. Las pruebas se ejecutan sin red en una copia desechable.
export async function verifyWeb({ cwd, revision, files, signal, preview }) {
  check(
    process.platform === "darwin" && isAbsolute(cwd) && isAbsolute(preview),
  );
  const root = await realpath(await mkdtemp(join(tmpdir(), "nac-qa-")));
  const dir = join(root, "source");
  const env = {
    PATH: dirname(process.execPath) + ":/usr/bin:/bin",
    HOME: root,
    TMPDIR: root,
    CI: "true",
    VITE_DEMO_MODE: "true",
    VITE_NOVUS_API_URL: "https://example.invalid",
  };
  const opts = { cwd, signal, timeout: 90000, maxBuffer: 2097152, env };
  try {
    const git = async (...args) =>
      (await run("/usr/bin/git", args, opts)).stdout.trim();
    check((await git("rev-parse", "HEAD")) === revision);
    const archive = join(root, "src.tar");
    await git("archive", "--format=tar", "--output=" + archive, revision);
    await mkdir(dir);
    await run("/usr/bin/tar", ["-xf", archive, "-C", dir], opts);
    opts.cwd = dir;
    await run(
      "npm",
      ["ci", "--ignore-scripts", "--no-audit", "--no-fund"],
      opts,
    );
    for (const { path, content } of files) {
      const dest = join(dir, path);
      const parts = path.split("/").slice(0, -1);
      let parent = dir;
      for (const part of parts) {
        parent = join(parent, part);
        try {
          await mkdir(parent);
        } catch (e) {
          if (e.code !== "EEXIST") throw e;
        }
        check(
          (await lstat(parent)).isDirectory() &&
            (await realpath(parent)) === parent,
        );
      }
      await writeFile(dest, content, { flag: "wx" });
    }
    const profile =
      '(version 1)(deny default)(import "system.sb")(allow process-exec process-fork sysctl-read file-read-metadata)(allow file-read* (subpath "/System") (subpath "/usr") (subpath "/bin") (subpath "/Library/Apple") (subpath "/dev") (subpath ' +
      JSON.stringify(dirname(dirname(process.execPath))) +
      ") (subpath " +
      JSON.stringify(root) +
      "))(allow file-write* (subpath " +
      JSON.stringify(root) +
      ') (literal "/dev/null"))';
    const qa = (bin, args) =>
      run("/usr/bin/sandbox-exec", ["-p", profile, bin, ...args], opts);
    const npm = await realpath(join(dirname(process.execPath), "npm"));
    for (const phase of ["lint", "build"])
      await qa(process.execPath, [npm, "run", phase]);
    const test = files.find((f) => f.path.startsWith("tests/"));
    if (test) await qa(process.execPath, ["--test", test.path]);
    for (const { path, content } of files)
      check((await readFile(join(dir, path), "utf8")) === content);
    const dist = join(dir, "dist");
    check(
      (await lstat(dist)).isDirectory() &&
        (await lstat(join(dist, "index.html"))).isFile(),
    );
    let size = 0,
      count = 0;
    for (const entry of await readdir(dist, {
      recursive: true,
      withFileTypes: true,
    })) {
      check(entry.isDirectory() || entry.isFile());
      const stat = await lstat(join(entry.parentPath, entry.name));
      size += stat.size;
      check(
        ++count <= 2000 && size <= 64 * 1024 * 1024 && !stat.isSymbolicLink(),
      );
    }
    try {
      await rename(dist, preview);
    } catch (error) {
      if (error.code !== "EXDEV") throw error;
      await cp(dist, preview, {
        recursive: true,
        errorOnExist: true,
        force: false,
      });
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

export async function publish({ binding, answer, signal, preview, token }) {
  const t = binding.task;
  const files = proposal(t, answer);
  check(
    token &&
      binding.repository === t.repository &&
      binding.branch === t.branch &&
      binding.head === t.revision,
  );
  await verifyWeb({
    cwd: binding.cwd,
    revision: t.revision,
    files,
    signal,
    preview,
  });
  const api = async (path, body) => {
    const response = await fetch(
      "https://api.github.com/repos/" + t.repository + "/" + path,
      {
        method: body ? "POST" : "GET",
        headers: {
          authorization: "Bearer " + token,
          "content-type": "application/json",
          accept: "application/vnd.github+json",
        },
        body: body ? JSON.stringify(body) : undefined,
        signal,
        redirect: "error",
      },
    );
    check(response.ok);
    return response.json();
  };
  return draft(t, files, api, signal);
}
