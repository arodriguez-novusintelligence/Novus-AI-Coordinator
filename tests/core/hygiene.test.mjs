import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
test("sin material operativo ni credenciales reconocibles en el árbol activo", () => {
  const files = execFileSync(
    "git",
    [
      "ls-files",
      "-z",
      "--",
      "core",
      "tests/core",
      "docs/core.md",
      ".github/workflows/core.yml",
    ],
    { encoding: "utf8" },
  )
    .split("\0")
    .filter(Boolean);
  for (const file of files) {
    assert.ok(
      !/(^|\/)\.env|\.(sqlite3?|db|pem|key|log)$|\.local\./i.test(file),
      "archivo operativo en " + file,
    );
    const content = readFileSync(file, "utf8");
    assert.ok(
      !/-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----|\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,}|AKIA[A-Z0-9]{16}|sk-[a-zA-Z0-9_-]{32,})\b/.test(
        content,
      ),
      "revisar material sensible en " + file,
    );
  }
});
