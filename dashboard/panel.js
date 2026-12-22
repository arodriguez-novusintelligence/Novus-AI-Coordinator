const $ = (id) => document.getElementById(id);
const cfg = await fetch("/client.json").then((r) => r.json());
const encode = (bytes) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
const random = () => encode(crypto.getRandomValues(new Uint8Array(32)));
const resource = location.origin + "/mcp";
const common = {
  redirect_uri: location.origin + "/",
  resource,
  client_id: cfg.client,
};
let access;
$("login").onclick = async () => {
  if (access) {
    location.replace(
      cfg.domain +
        "/logout?" +
        new URLSearchParams({
          client_id: cfg.client,
          logout_uri: common.redirect_uri,
        }),
    );
    return;
  }
  const state = random(),
    verifier = random();
  sessionStorage.setItem("flow", JSON.stringify({ state, verifier }));
  const hash = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(verifier),
  );
  location.assign(
    cfg.domain +
      "/oauth2/authorize?" +
      new URLSearchParams({
        ...common,
        state,
        scope: "openid " + resource + "/read",
        response_type: "code",
        code_challenge_method: "S256",
        code_challenge: encode(hash),
      }),
  );
};
function row(parent, tag, first, second, warn = false) {
  const box = document.createElement(tag),
    label = document.createElement("small"),
    value = document.createElement("b");
  label.textContent = first;
  value.textContent = second;
  if (warn) value.className = "warn";
  box.append(label, value);
  $(parent).append(box);
}
async function refresh() {
  const res = await fetch("/ops/status", {
    method: "POST",
    headers: { authorization: "Bearer " + access },
  });
  if (!res.ok) throw Error();
  const { budget: b, project, jobs, last, github, tasks } = await res.json();
  for (const id of ["jobs", "pulls", "cards"]) $(id).replaceChildren();
  $("message").textContent =
    project + " · Solo lectura · " + new Date().toLocaleTimeString("es");
  const online = last && Date.now() - last < 90000;
  row(
    "cards",
    "div",
    "Worker Mac",
    online ? "Conectado" : "Sin señal",
    !online,
  );
  row(
    "cards",
    "div",
    "Llamadas en " + b.windowHours + " h",
    b.calls + " / " + b.max + (b.alert ? " · " + b.alert + "%" : ""),
    b.alert >= 80,
  );
  row("cards", "div", "Tokens", b.tokens ?? "Sin datos");
  row(
    "cards",
    "div",
    "Modelos · USD",
    b.micros === null ? "Sin datos" : (b.micros / 1e6).toFixed(4),
  );
  $("sync").textContent = github
    ? "Issues abiertos (hasta 50) · " +
      (github.issues.map((n) => "#" + n).join(", ") || "Ninguno") +
      " · " +
      new Date(github.at).toLocaleString("es")
    : "Esperando al worker";
  for (const pr of github?.pulls ?? [])
    row(
      "pulls",
      "article",
      "PR #" + pr.number,
      [pr.mergeable, pr.mergeStateStatus, pr.reviewDecision]
        .filter(Boolean)
        .join(" · "),
      pr.mergeable === "CONFLICTING",
    );
  $("tasks").textContent = tasks.join(" · ") || "Sin tareas";
  for (const j of jobs)
    row(
      "jobs",
      "article",
      j.task_id + " · " + j.engine,
      j.status + " · " + (j.reason ?? j.job_id),
      j.status === "blocked",
    );
  if (!jobs.length) $("jobs").textContent = "Sin ejecuciones registradas";
  $("data").hidden = false;
  $("login").textContent = "Cerrar sesión";
}
const query = new URLSearchParams(location.search);
function fail() {
  $("data").hidden = true;
  $("message").textContent =
    "No se pudo actualizar la sesión. Vuelve a iniciar sesión.";
  access = null;
  $("login").textContent = "Iniciar sesión";
}
if (query.has("code") || query.has("error")) {
  history.replaceState(null, "", "/");
  try {
    const flow = JSON.parse(sessionStorage.getItem("flow"));
    sessionStorage.removeItem("flow");
    if (!query.has("code") || !flow?.state || flow.state !== query.get("state"))
      throw Error();
    const r = await fetch(cfg.domain + "/oauth2/token", {
      method: "POST",
      body: new URLSearchParams({
        ...common,
        code: query.get("code"),
        grant_type: "authorization_code",
        code_verifier: flow.verifier,
      }),
    });
    access = (await r.json()).access_token;
    if (!access) throw Error();
    await refresh();
    const timer = setInterval(
      () =>
        refresh().catch(() => {
          clearInterval(timer);
          fail();
        }),
      30000,
    );
  } catch {
    fail();
  }
}
$("login").disabled = false;
