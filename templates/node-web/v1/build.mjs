import { build } from "esbuild";
import { copyFile, mkdir } from "node:fs/promises";
await mkdir("dist", { recursive: true });
await build({
  entryPoints: ["src/main.tsx"], bundle: true, minify: true,
  outfile: "dist/main.js", target: "es2022",
});
await copyFile("src/index.html", "dist/index.html");
