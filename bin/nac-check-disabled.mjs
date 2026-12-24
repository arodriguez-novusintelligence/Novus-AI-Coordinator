// Verificación estructural de una plantilla sin credencial, por stdin.
import { readFileSync } from "node:fs";
import { catalog } from "../core/cloud-worker.mjs";
import { validateModel } from "../core/cloud-model.mjs";
import { check, keys, validate } from "../core/policy.mjs";

try {
  check(process.argv.length === 2);
  const c = JSON.parse(readFileSync(0, "utf8"));
  keys(c, ["url", "token", "project", "enabled", "allowChanges", "stateDir", "bindings"]);
  check(c.enabled === false && c.allowChanges === false);
  check(c.token === "<token-base64url>" && c.stateDir === "/var/lib/nac-cloud");
  const url = new URL(c.url);
  check(url.protocol === "https:" && c.url === url.origin + "/ops/worker");
  catalog(c);
  const tasks = {};
  for (const [id, b] of Object.entries(c.bindings)) {
    keys(b, ["task", "engine", "revision", "model", "prompt", "expected", "maxOutput", "expires", "allowWrite"]);
    check(b.task.kind === "review" && b.allowWrite === false);
    check(Number.isSafeInteger(b.expires) && b.expires >= 0);
    validateModel(b);
    tasks[id] = b.task;
  }
  validate({ [c.project]: { tasks, approvers: [], maxCalls: 1, maxPending: 1, windowMs: 3600000 } });
  console.log("Plantilla de revisión desactivada válida");
} catch {
  console.error("Plantilla rechazada");
  process.exitCode = 1;
}
