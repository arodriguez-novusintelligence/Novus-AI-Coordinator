#!/usr/bin/env node
// Enrolamiento administrativo de passkeys de aprobación. Se ejecuta en el equipo de una persona
// administradora, nunca por un agente ni por el worker. No escribe configuración: imprime la
// entrada que la persona revisa e instala en el JSON privado de NAC_WEBAUTHN_CONFIG.
//
//   node bin/nac-webauthn.mjs options --rp-id nac.example.invalid --name aprobador-1
//   node bin/nac-webauthn.mjs verify --origin https://nac.example.invalid \
//        --challenge <desafío> --actor persona-ficticia < resultado.json
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { verifyRegistration } from "../server/webauthn-enroll.mjs";
import { identifier } from "../core/policy.mjs";

const fail = (text) => {
  console.error(text);
  process.exit(2);
};
const [command, ...rest] = process.argv.slice(2);
const { values } = parseArgs({
  args: rest,
  options: {
    "rp-id": { type: "string" },
    name: { type: "string" },
    origin: { type: "string" },
    challenge: { type: "string" },
    actor: { type: "string" },
  },
  strict: true,
});

if (command === "options") {
  const rpId = values["rp-id"];
  // Alias técnico, sin nombre real ni correo: el navegador lo muestra al elegir la passkey.
  const name = values.name ?? "nac-aprobador";
  if (!rpId || !/^[a-z0-9.-]{1,253}$/.test(rpId)) fail("--rp-id obligatorio (dominio del servidor)");
  if (!identifier(name)) fail("--name debe ser un alias técnico");
  const options = {
    rp: { id: rpId, name: "Novus AI Coordinator" },
    user: { id: randomBytes(16).toString("base64url"), name, displayName: name },
    challenge: randomBytes(32).toString("base64url"),
    pubKeyCredParams: [
      { type: "public-key", alg: -7 },
      { type: "public-key", alg: -8 },
    ],
    authenticatorSelection: { userVerification: "required", residentKey: "preferred" },
    attestation: "none",
    timeout: 120000,
  };
  console.error("Pega estas opciones en /ops/enroll y conserva el desafío para verify.");
  console.log(JSON.stringify(options));
} else if (command === "verify") {
  const { origin, challenge, actor } = values;
  if (!origin || !challenge || !actor) fail("--origin, --challenge y --actor son obligatorios");
  if (!identifier(actor)) fail("--actor debe ser el identificador del aprobador en la política");
  const url = new URL(origin);
  const rpId = values["rp-id"] ?? url.hostname;
  let credential;
  try {
    credential = JSON.parse(readFileSync(0, "utf8"));
  } catch {
    fail("entrada estándar: JSON devuelto por /ops/enroll");
  }
  let r;
  try {
    r = verifyRegistration({ credential, challenge, rp: { id: rpId, origin } });
  } catch (e) {
    fail("registro rechazado: " + (e.code ?? "INVALID_INPUT"));
  }
  console.error(
    `Attestation ${r.attestation}, alg ${r.alg}, AAGUID ${r.aaguid}, contador ${r.counter}. ` +
      "Revisa la entrada y añádela a la lista credentials del JSON privado (chmod 600).",
  );
  console.log(
    JSON.stringify(
      { id: r.credentialId, approver: actor, publicKey: r.publicKey, alg: r.alg },
      null,
      2,
    ),
  );
} else {
  fail("uso: nac-webauthn.mjs options|verify …");
}
