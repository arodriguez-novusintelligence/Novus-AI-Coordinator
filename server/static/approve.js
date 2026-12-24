"use strict";
// Página de aprobación humana con WebAuthn. Los parámetros llegan en el fragmento (#), que el
// navegador no envía al servidor ni a los registros. El desafío se calcula aquí a partir de los
// datos mostrados, de modo que la passkey solo firma lo que la persona ha visto.
(() => {
  const $ = (id) => document.getElementById(id);
  const params = new URLSearchParams(location.hash.slice(1));
  const want = {
    project: params.get("project") ?? "",
    operation: params.get("op") ?? "",
    job_id: params.get("job") ?? "",
    evidence: params.get("evidence") ?? "",
  };
  const labels = {
    approve_job: "Aprobar el trabajo",
    revoke_job: "Revocar la aprobación",
    attest_review: "Aceptar la revisión",
  };
  let current = null;
  let timer = null;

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
  async function post(path, body) {
    const res = await fetch(path, {
      method: "POST",
      headers: { "content-type": "application/json", "x-nac-project": want.project },
      body: JSON.stringify(body),
      credentials: "omit",
      cache: "no-store",
      redirect: "error",
    });
    if (!res.ok) throw new Error("respuesta " + res.status);
    return res.json();
  }
  function show(d) {
    const rows = [
      ["Operación", (labels[d.operation] ?? "?") + " (" + d.operation + ")"],
      ["Proyecto", d.project],
      ["Trabajo", d.job_id],
      ["Tarea", d.task_id],
      ["Estado actual", d.status],
      ["Revisión (SHA)", d.revision],
      ["Política", d.policy],
      ["Plantilla (binding)", d.binding],
      ["Evidencia", d.evidence || "—"],
      ["Servidor", d.host],
    ];
    const dl = $("details");
    dl.replaceChildren();
    for (const [k, v] of rows) {
      const dt = document.createElement("dt");
      const dd = document.createElement("dd");
      dt.textContent = k;
      dd.textContent = String(v);
      dl.append(dt, dd);
    }
    dl.hidden = false;
  }
  function tick() {
    const left = Math.floor((current.at + 55000 - Date.now()) / 1000);
    if (left <= 0) {
      clearInterval(timer);
      $("sign").disabled = true;
      $("expiry").textContent = "La solicitud ha caducado. Genera una nueva.";
      return;
    }
    $("expiry").textContent = "Caduca en " + left + " s.";
  }
  async function challenge(d) {
    const msg = JSON.stringify([
      "NAC-v1",
      d.host,
      d.project,
      d.operation,
      d.job_id,
      d.task_id,
      d.policy,
      d.binding,
      d.at,
      d.revision,
      d.evidence,
    ]);
    return crypto.subtle.digest("SHA-256", new TextEncoder().encode(msg));
  }
  async function load() {
    clearInterval(timer);
    current = null;
    $("sign").disabled = true;
    $("details").hidden = true;
    if (!window.PublicKeyCredential) return say("Este navegador no admite passkeys.", "error");
    if (!/^[a-f0-9-]{36}$/.test(want.job_id) || !labels[want.operation] || !want.project)
      return say("Enlace incompleto: faltan proyecto, operación o trabajo.", "error");
    try {
      const d = await post("/ops/webauthn/options", {
        operation: want.operation,
        job_id: want.job_id,
        evidence: want.evidence,
      });
      // El servidor no puede sustituir lo que se pidió aprobar.
      for (const k of ["project", "operation", "job_id", "evidence"])
        if (d[k] !== want[k]) return say("Los datos recibidos no coinciden con el enlace.", "error");
      if (d.host !== location.host) return say("Servidor inesperado.", "error");
      current = d;
      show(d);
      $("actions").hidden = false;
      $("expiry").hidden = false;
      $("sign").disabled = false;
      say("Revisa los datos. Si son correctos, firma con tu passkey.");
      tick();
      timer = setInterval(tick, 1000);
    } catch {
      say("No se pudo preparar la operación (trabajo inexistente, estado no válido o control cerrado).", "error");
    }
  }
  async function sign() {
    if (!current) return;
    const d = current;
    $("sign").disabled = true;
    try {
      const cred = await navigator.credentials.get({
        publicKey: {
          challenge: await challenge(d),
          rpId: d.rpId,
          allowCredentials: d.credentials.map((id) => ({ type: "public-key", id: fromB64u(id) })),
          userVerification: "required",
          timeout: Math.max(1000, d.at + 55000 - Date.now()),
        },
      });
      const r = cred.response;
      const result = await post("/ops/webauthn/approve", {
        operation: d.operation,
        job_id: d.job_id,
        at: d.at,
        evidence: d.evidence,
        assertion: {
          id: cred.id,
          authenticatorData: b64u(r.authenticatorData),
          clientDataJSON: b64u(r.clientDataJSON),
          signature: b64u(r.signature),
        },
      });
      clearInterval(timer);
      $("expiry").hidden = true;
      say("Operación registrada. Estado: " + (result.status ?? (result.attested ? "revisión aceptada" : "?")), "ok");
    } catch {
      say("Firma cancelada o rechazada. Genera una solicitud nueva si quieres repetir.", "error");
    }
  }
  $("sign").addEventListener("click", sign);
  $("reload").addEventListener("click", load);
  load();
})();
