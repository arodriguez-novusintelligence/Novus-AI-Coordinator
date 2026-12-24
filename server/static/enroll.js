"use strict";
// Enrolamiento sin servidor: crea la credencial en el navegador y muestra la attestation para que
// el administrador la verifique localmente. No hay endpoint de registro (CSP connect-src 'none').
(() => {
  const $ = (id) => document.getElementById(id);
  const b64u = (buf) =>
    btoa(String.fromCharCode(...new Uint8Array(buf)))
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
  const fromB64u = (s) =>
    Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
  function say(text, kind = "") {
    $("message").textContent = text;
    $("message").className = kind;
  }
  $("create").addEventListener("click", async () => {
    $("result").value = "";
    let o;
    try {
      o = JSON.parse($("options").value);
      if (o.rp.id !== location.hostname && !location.hostname.endsWith("." + o.rp.id))
        return say("El rpId de las opciones no corresponde a este servidor.", "error");
    } catch {
      return say("Opciones no válidas.", "error");
    }
    try {
      const cred = await navigator.credentials.create({
        publicKey: {
          ...o,
          challenge: fromB64u(o.challenge),
          user: { ...o.user, id: fromB64u(o.user.id) },
          excludeCredentials: [],
        },
      });
      $("result").value = JSON.stringify({
        id: cred.id,
        type: cred.type,
        response: {
          clientDataJSON: b64u(cred.response.clientDataJSON),
          attestationObject: b64u(cred.response.attestationObject),
        },
      });
      say("Passkey creada. Copia el resultado al comando verify.", "ok");
    } catch {
      say("Creación cancelada o no admitida por el autenticador.", "error");
    }
  });
})();
