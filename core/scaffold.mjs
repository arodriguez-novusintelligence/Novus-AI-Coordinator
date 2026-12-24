import { mkdirSync, readFileSync, writeFileSync, lstatSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { check, digest, identifier } from "./policy.mjs";

// Catálogo cerrado. Nunca ejecutar hooks ni copiar un árbol aportado por el cliente.
const templates = new Map([
  ["node-web/v1", [
    "README.md", ".env.example", ".gitignore", ".github/workflows/verify.yml",
    "package.json", "package-lock.json", "tsconfig.json", "build.mjs",
    "api/index.mjs", "api/openapi.json", "src/index.html", "src/main.tsx",
    "tests/api.test.mjs", "tests/browser.mjs",
  ]],
]);

export function scaffold(status, target, template = "node-web/v1") {
  const paths = templates.get(template);
  check(paths && status?.environment === "DEV" && status.version === 1);
  const { project } = status;
  check(identifier(project) && status.state === "pending_review" && status.plan);
  const { revision, hash, profile, ...plan } = status.plan;
  check(Number.isSafeInteger(revision) && revision > 0 && status.plan_version === revision);
  check(profile?.policy === "planning_only" && plan.questions?.length === 0);
  check(digest({ project, profile, revision, plan }) === hash, "STALE_PLAN");
  check(["node", "react"].every(item => profile.stack?.includes(item)), "INVALID_INPUT");
  const source = fileURLToPath(new URL("../templates/" + template, import.meta.url));
  const files = paths.map(path => {
    const file = join(source, path);
    check(realpathSync(file) === file && lstatSync(file).isFile());
    return [path, readFileSync(file, "utf8")];
  });
  const result = {
    template, template_digest: digest(files), project, revision, plan_hash: hash,
    execution_authorized: false,
  };
  if (target === undefined) return { ...result, paths: [...paths, "nac-manifest.json"] };
  // La ruta la selecciona el operador local en un workspace aislado.
  const dest = resolve(target);
  mkdirSync(dest, { mode: 0o700 });
  for (const [path, content] of [...files, ["nac-manifest.json", JSON.stringify(result, null, 2) + "\n"]]) {
    const out = join(dest, path);
    mkdirSync(dirname(out), { recursive: true, mode: 0o700 });
    writeFileSync(out, content, { flag: "wx", mode: 0o600 });
  }
  return result;
}
