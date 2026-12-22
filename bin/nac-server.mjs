#!/usr/bin/env node
// Arranque del servidor MCP de Novus AI Coordinator.
//   NAC_CONFIG=/ruta/privada/server.json node bin/nac-server.mjs
//   node bin/nac-server.mjs --hash-token   (genera un token y su SHA-256)
// El servidor solo registra y consulta trabajos; la ejecución la hace el worker del núcleo
// con el mismo dbPath (ver docs/core.md).
import { Coordinator } from "../core/index.mjs";
import { Lifecycle } from "../core/lifecycle.mjs";
import { loadConfig, ConfigError } from "../server/config.mjs";
import { errorKind } from "../server/log.mjs";
import { createAuthenticator, newToken } from "../server/auth.mjs";
import { createHttpServer } from "../server/http.mjs";

if (process.argv.includes("--hash-token")) {
  const { token, sha256 } = newToken();
  process.stdout.write(
    `Token (entrégalo solo al cliente, no se vuelve a mostrar):\n${token}\n\nSHA-256 para clients[].auth.sha256 en la config privada:\n${sha256}\n`,
  );
  process.exit(0);
}

const log = (entry) => process.stderr.write(JSON.stringify({ at: new Date().toISOString(), ...entry }) + "\n");

let config;
try {
  config = loadConfig(process.env.NAC_CONFIG);
} catch (e) {
  // Los mensajes de ConfigError son propios y no incluyen valores; el resto (p. ej. JSON.parse) puede citar el fichero.
  log({ event: "config_error", error: e instanceof ConfigError ? e.message : errorKind(e) });
  process.exit(1);
}

const core = new Coordinator({
  dbPath: config.dbPath,
  projects: config.projects,
  concurrency: config.concurrency,
  // El servidor nunca despacha motores ni verifica resultados: eso es del worker.
  adapter: {
    execute: async () => {
      throw new Error("el servidor MCP no ejecuta trabajos");
    },
  },
  verify: async () => false,
});

// Ciclo de vida (#142 P1): solo si la configuración privada declara propietarios permitidos.
// Planifica y registra; no crea repositorios, no ejecuta ni aprovisiona.
const lifecycle = config.lifecycle ? new Lifecycle({ dbPath: config.dbPath, owners: config.lifecycle.owners }) : null;
const server = createHttpServer({ config, core, lifecycle, authenticate: createAuthenticator(config), log });
server.listen(config.http.port, config.http.host, () => {
  const a = server.address();
  log({ event: "listening", host: a.address, port: a.port, path: "/mcp", oauth: !!config.oauth, lifecycle: !!lifecycle });
});

let closing = false;
for (const sig of ["SIGINT", "SIGTERM"])
  process.on(sig, () => {
    if (closing) return;
    closing = true;
    log({ event: "shutdown", signal: sig });
    server.close(() => {
      core.close();
      lifecycle?.close();
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 5000).unref();
  });
