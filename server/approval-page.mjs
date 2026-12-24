// Páginas estáticas de aprobación y enrolamiento WebAuthn servidas por bin/nac-ops.mjs.
// Script y estilos en línea, autorizados por su huella en una CSP estricta.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const read = (name) =>
  readFileSync(new URL("./static/" + name, import.meta.url), "utf8");
const hash = (text) =>
  "'sha256-" + createHash("sha256").update(text).digest("base64") + "'";

export function approvalPage(name) {
  if (!["approve", "enroll"].includes(name)) throw new Error("página desconocida");
  const style = read("approval.css");
  const script = read(name + ".js");
  const body = read(name + ".html")
    .replace("/*STYLE*/", () => style)
    .replace("/*SCRIPT*/", () => script);
  const csp = [
    "default-src 'none'",
    "script-src " + hash(script),
    "style-src " + hash(style),
    // La página de enrolamiento no habla con el servidor.
    "connect-src " + (name === "approve" ? "'self'" : "'none'"),
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join("; ");
  return {
    body,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "content-security-policy": csp,
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      "cross-origin-opener-policy": "same-origin",
      "permissions-policy": "publickey-credentials-get=(self), publickey-credentials-create=(self)",
    },
  };
}
