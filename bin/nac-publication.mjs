#!/usr/bin/env node
import { listenPublication } from "../core/publication-socket.mjs";
import { check } from "../core/policy.mjs";
try {
  check(process.platform === "linux" && process.getuid() !== 0);
  process.umask(0o077);
  const server = await listenPublication(process.env.NAC_PUBLICATION_DIR);
  for (const name of ["SIGTERM", "SIGINT"])
    process.once(name, () => server.close());
} catch {
  console.error("publication_unavailable");
  process.exitCode = 1;
}
