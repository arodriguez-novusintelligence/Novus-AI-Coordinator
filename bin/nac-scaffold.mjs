import { readFileSync } from "node:fs";
import { scaffold } from "../core/scaffold.mjs";
const args = process.argv.slice(2);
if (args.length === 1 || (args.length === 3 && args[1] === "--output")) {
  const status = JSON.parse(readFileSync(args[0], "utf8"));
  console.log(JSON.stringify(scaffold(status, args[2])));
} else {
  console.error("Uso: node bin/nac-scaffold.mjs estado.json [--output directorio-nuevo]");
  process.exitCode = 1;
}
