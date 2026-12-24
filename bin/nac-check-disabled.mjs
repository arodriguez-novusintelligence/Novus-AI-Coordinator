// Verificación estructural local de configuraciones cerradas, por stdin.
import { readFileSync } from "node:fs";
import { posix } from "node:path";
import { catalog } from "../core/cloud-worker.mjs";
import { validateModel } from "../core/cloud-model.mjs";
import { check, keys, validate } from "../core/policy.mjs";

async function checkServer(raw) {
  const { validateConfig, WRITE_OPERATIONS, LIFECYCLE_WRITES } = await import("../server/config.mjs");
  const { clients, lifecycle } = validateConfig(raw);
  const grants = clients.flatMap((client) => Object.values(client.grants).flat());
  const counts = {
    queueWrites: grants.filter((op) => WRITE_OPERATIONS.includes(op)).length,
    lifecycleWrites: grants.filter((op) => LIFECYCLE_WRITES.includes(op)).length,
    lifecycleBlocks: Number(lifecycle !== undefined),
  };
  console.log(JSON.stringify(counts));
  if (Object.values(counts).some((n) => n !== 0)) process.exitCode = 1;
}

function checkCloud(c, real) {
  keys(c, ["url", "token", "project", "enabled", "allowChanges", "stateDir", "bindings"]);
  check(c.enabled === false && c.allowChanges === false);
  if (real) {
    check(typeof c.token === "string" && /^[A-Za-z0-9_-]{43}$/.test(c.token));
    check(posix.isAbsolute(c.stateDir) && posix.normalize(c.stateDir) === c.stateDir && c.stateDir !== "/");
  } else {
    check(c.token === "<token-base64url>" && c.stateDir === "/var/lib/nac-cloud");
  }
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
  console.log(real ? "Configuración desactivada válida" : "Plantilla de revisión desactivada válida");
}

const mode = process.argv[2];
try {
  check(process.argv.length <= 3 && [undefined, "--server", "--cloud"].includes(mode));
  const config = JSON.parse(readFileSync(0, "utf8"));
  if (mode === "--server") await checkServer(config);
  else checkCloud(config, mode === "--cloud");
} catch {
  console.error(mode === undefined ? "Plantilla rechazada" : "Configuración rechazada");
  process.exitCode = 1;
}
