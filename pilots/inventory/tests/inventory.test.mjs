// Verificación de la especificación del piloto NOVUS Inventory (#142 P5).
// Sin red ni AWS: comprueba contrato OpenAPI, matriz de permisos, plan DAG
// contra el contrato MCP v2 y trazabilidad requisitos ↔ criterios.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { plan as planSchema, parseInput, dagProblem, TOOLS_V2, ID_PATTERN } from "../../../contract/mcp-v2.mjs";

const dir = fileURLToPath(new URL("..", import.meta.url));
const read = (f) => readFileSync(join(dir, f), "utf8");
const spec = JSON.parse(read("openapi.json"));
const plan = JSON.parse(read("plan.json"));
const meta = JSON.parse(read("plan.meta.json"));

const METHODS = ["get", "put", "post", "delete", "options", "head", "patch", "trace"];
const operations = Object.entries(spec.paths).flatMap(([path, item]) =>
  METHODS.filter((m) => item[m]).map((method) => ({ path, method, item, op: item[method] })),
);

function resolve(node) {
  if (!node || typeof node.$ref !== "string") return node;
  assert.match(node.$ref, /^#\//, `solo referencias locales: ${node.$ref}`);
  const target = node.$ref
    .slice(2)
    .split("/")
    .reduce((acc, k) => acc?.[k.replaceAll("~1", "/").replaceAll("~0", "~")], spec);
  assert.ok(target, `referencia sin resolver: ${node.$ref}`);
  return resolve(target);
}
const paramsOf = ({ item, op }) => [...(item.parameters ?? []), ...(op.parameters ?? [])].map(resolve);
const securityOf = ({ op }) => op.security ?? spec.security ?? [];
const rolesOf = (o) => new Set(securityOf(o).flatMap((req) => Object.values(req).flat()));

test("openapi.json es OpenAPI 3.1 estructuralmente coherente", () => {
  assert.match(spec.openapi, /^3\.1\.\d+$/);
  assert.ok(spec.info?.title && spec.info?.version);
  assert.ok(operations.length >= 10, "el MVP declara todas sus operaciones");
  const ids = operations.map((o) => o.op.operationId);
  assert.ok(ids.every((id) => typeof id === "string" && /^[a-z][A-Za-z]+$/.test(id)), "operationId válido");
  assert.equal(new Set(ids).size, ids.length, "operationId únicos");

  // Todas las referencias locales se resuelven.
  const walk = (n) => {
    if (Array.isArray(n)) return n.forEach(walk);
    if (n && typeof n === "object") {
      if (typeof n.$ref === "string") resolve(n);
      Object.values(n).forEach(walk);
    }
  };
  walk(spec);

  for (const o of operations) {
    const where = `${o.method.toUpperCase()} ${o.path}`;
    const codes = Object.keys(o.op.responses ?? {});
    assert.ok(codes.some((c) => /^2\d\d$/.test(c)), `${where}: respuesta 2xx`);
    assert.ok(codes.includes("500"), `${where}: respuesta 500`);
    for (const c of codes) assert.match(c, /^[1-5]\d\d$/, `${where}: código ${c}`);
    // Los parámetros de ruta coinciden con la plantilla y son obligatorios.
    const templ = [...o.path.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]).sort();
    const params = paramsOf(o);
    const pathParams = params.filter((p) => p.in === "path");
    assert.deepEqual(pathParams.map((p) => p.name).sort(), templ, `${where}: parámetros de ruta`);
    assert.ok(pathParams.every((p) => p.required === true), `${where}: parámetros de ruta obligatorios`);
    for (const p of params) assert.ok(["path", "query", "header", "cookie"].includes(p.in) && p.schema, `${where}: parámetro ${p.name}`);
    // Los cuerpos de petición son JSON con esquemas cerrados.
    if (o.op.requestBody) {
      const schema = resolve(o.op.requestBody.content?.["application/json"]?.schema);
      assert.equal(schema?.additionalProperties, false, `${where}: additionalProperties false`);
    }
    // Las listas son paginadas por cursor.
    if (o.method === "get" && /^list/.test(o.op.operationId)) {
      const names = params.map((p) => p.name);
      assert.ok(names.includes("limit") && names.includes("cursor"), `${where}: paginación`);
      const page = resolve(o.op.responses["200"].content["application/json"].schema);
      assert.ok(page.required.includes("nextCursor"), `${where}: nextCursor`);
    }
  }
});

test("toda operación que crea movimientos exige Idempotency-Key", () => {
  const writes = operations.filter((o) => o.op.tags?.includes("Movements") && o.method !== "get");
  assert.ok(writes.length >= 1, "existe al menos una operación de escritura de movimientos");
  for (const o of writes) {
    const header = paramsOf(o).find((p) => p.in === "header" && p.name.toLowerCase() === "idempotency-key");
    assert.ok(header, `${o.op.operationId}: falta Idempotency-Key`);
    assert.equal(header.required, true, `${o.op.operationId}: Idempotency-Key obligatoria`);
    assert.ok(resolve(header.schema).minLength >= 16, `${o.op.operationId}: clave con entropía mínima`);
    assert.ok(o.op.responses["422"], `${o.op.operationId}: 422 por clave reutilizada`);
  }
  // Ningún otro método escribe sobre /movements (inmutabilidad).
  for (const [path, item] of Object.entries(spec.paths))
    if (path.startsWith("/movements/")) for (const m of ["put", "patch", "delete"]) assert.ok(!item[m], `${m} ${path} no debe existir`);
});

test("toda operación tiene seguridad salvo las públicas justificadas", () => {
  const schemes = spec.components.securitySchemes;
  const knownRoles = new Set(schemes.cognitoJwt["x-roles"]);
  assert.equal(schemes.cognitoJwt.type, "http");
  assert.equal(schemes.cognitoJwt.bearerFormat, "JWT");
  const publicOps = [];
  for (const o of operations) {
    const sec = securityOf(o);
    if (sec.length === 0 || sec.every((r) => Object.keys(r).length === 0)) {
      assert.ok(String(o.op["x-public-justification"] ?? "").length >= 20, `${o.op.operationId}: público sin justificar`);
      publicOps.push(o.op.operationId);
      continue;
    }
    for (const req of sec)
      for (const [name, roles] of Object.entries(req)) {
        assert.ok(schemes[name], `${o.op.operationId}: esquema ${name} inexistente`);
        assert.ok(roles.length > 0 && roles.every((r) => knownRoles.has(r)), `${o.op.operationId}: roles ${roles}`);
      }
    assert.ok(o.op.responses["401"] && o.op.responses["403"], `${o.op.operationId}: declara 401 y 403`);
  }
  assert.deepEqual(publicOps, ["getHealth"], "solo la sonda de vida es pública");
});

test("la matriz de security.md coincide con la seguridad del contrato", () => {
  const rows = read("security.md")
    .split("\n")
    .map((l) => l.match(/^\| `(\w+)` \| (\w+) (\S+) \| (.+?) \| (.+?) \|$/))
    .filter(Boolean);
  const byId = new Map(operations.map((o) => [o.op.operationId, o]));
  assert.equal(rows.length, operations.length, "una fila por operación");
  for (const [, id, method, path, admin, operator] of rows) {
    const o = byId.get(id);
    assert.ok(o, `operación desconocida ${id}`);
    assert.equal(`${method.toLowerCase()} ${path}`, `${o.method} ${o.path}`, `${id}: método y ruta`);
    const isPublic = securityOf(o).length === 0;
    const roles = rolesOf(o);
    for (const [role, cell] of [["admin", admin], ["operator", operator]]) {
      const allowed = cell.startsWith("✅");
      assert.ok(allowed || cell.startsWith("❌"), `${id}: celda ${cell}`);
      assert.equal(allowed, isPublic || roles.has(role), `${id}: permiso de ${role}`);
      assert.equal(cell.includes("público"), isPublic, `${id}: marca de público`);
    }
  }
});

test("plan.json valida con el esquema de plan del contrato MCP v2", () => {
  const r = planSchema.safeParse(plan);
  assert.ok(r.success, JSON.stringify(r.error?.issues));
  const input = parseInput("plan_project", {
    project: "novus-inventory",
    base_plan_version: null,
    plan,
    idempotency_key: "novus-inventory-plan-v1",
  });
  assert.ok(input.ok, JSON.stringify(input.issues));
  // El rango estimado es coherente y no inventa precisión: dólares completos o medios.
  assert.ok(plan.estimate.min_usd_micros <= plan.estimate.max_usd_micros);
  assert.equal(plan.estimate.min_usd_micros % 500000, 0);
});

test("el DAG del plan no tiene ciclos y toda dependencia existe", () => {
  assert.equal(dagProblem(plan.tasks), null);
  const ids = new Set(plan.tasks.map((t) => t.task_id));
  for (const t of plan.tasks) {
    assert.match(t.task_id, ID_PATTERN);
    for (const d of t.depends_on) assert.ok(ids.has(d), `${t.task_id} depende de ${d} inexistente`);
  }
  // Orden topológico de Kahn independiente del contrato.
  const indeg = new Map(plan.tasks.map((t) => [t.task_id, t.depends_on.length]));
  const queue = [...indeg].filter(([, n]) => n === 0).map(([id]) => id);
  let seen = 0;
  while (queue.length) {
    const n = queue.shift();
    seen++;
    for (const t of plan.tasks)
      if (t.depends_on.includes(n)) {
        indeg.set(t.task_id, indeg.get(t.task_id) - 1);
        if (indeg.get(t.task_id) === 0) queue.push(t.task_id);
      }
  }
  assert.equal(seen, plan.tasks.length, "orden topológico completo");
  // El validador detecta un ciclo inyectado (control negativo).
  const cyclic = plan.tasks.map((t) => (t.task_id === "inv-01-contract-freeze" ? { ...t, depends_on: ["inv-18-acceptance-review"] } : t));
  assert.equal(planSchema.safeParse({ ...plan, tasks: cyclic }).success, false);
});

test("plan.meta.json cubre cada tarea con reparto, riesgo y pruebas", () => {
  const ids = plan.tasks.map((t) => t.task_id).sort();
  assert.deepEqual(Object.keys(meta.tasks).sort(), ids, "metadatos para exactamente las tareas del plan");
  const taskSchema = TOOLS_V2.create_task.input.task;
  for (const t of plan.tasks) {
    const m = meta.tasks[t.task_id];
    assert.ok(["claude", "codex"].includes(m.agent), `${t.task_id}: agente`);
    assert.ok(["bajo", "medio", "alto"].includes(m.complexity), `${t.task_id}: complejidad`);
    assert.ok(m.files.length > 0 && m.tests.length > 0, `${t.task_id}: archivos y pruebas`);
    assert.ok(Number.isInteger(m.estimate_hours.min) && m.estimate_hours.min <= m.estimate_hours.max, `${t.task_id}: estimación`);
    const r = taskSchema.safeParse({ task_id: t.task_id, title: m.title, kind: m.kind, risk: m.risk, depends_on: t.depends_on });
    assert.ok(r.success, `${t.task_id}: ${JSON.stringify(r.error?.issues)}`);
  }
  // Reparto del issue #142: Claude contratos, seguridad y revisión; Codex plantillas, código, IaC, CI y pruebas.
  for (const id of ["inv-01-contract-freeze", "inv-06-auth-api", "inv-16-security-review", "inv-18-acceptance-review"]) assert.equal(meta.tasks[id].agent, "claude", id);
  for (const id of ["inv-02-repo-bootstrap", "inv-03-ci-base", "inv-05-data-layer", "inv-13-terraform-dev", "inv-14-cicd-dev", "inv-15-e2e-concurrency"]) assert.equal(meta.tasks[id].agent, "codex", id);
  for (const [id, m] of Object.entries(meta.tasks)) if (m.kind === "review") assert.equal(m.agent, "claude", `${id}: las revisiones las hace Claude`);
  // IaC y entrega requieren aprobación verificable (riesgo elevado).
  for (const id of ["inv-13-terraform-dev", "inv-14-cicd-dev"]) assert.equal(meta.tasks[id].risk, "elevated", id);
});

test("plan.api y openapi.json describen las mismas operaciones", () => {
  const listed = plan.api
    .map((l) => l.match(/^(GET|POST|PUT|PATCH|DELETE) (\S+) · (\w+) · /))
    .filter(Boolean)
    .map(([, m, p, id]) => `${m.toLowerCase()} ${p} ${id}`)
    .sort();
  const declared = operations.map((o) => `${o.method} ${o.path} ${o.op.operationId}`).sort();
  assert.deepEqual(listed, declared);
});

test("cada requisito tiene criterio de aceptación y cada criterio referencia requisitos existentes", () => {
  const md = read("requirements.md");
  const reqs = [...md.matchAll(/^- \*\*(RN?F-[A-Z]{2,3}-\d{2})\*\* — /gm)].map((m) => m[1]);
  assert.ok(reqs.length >= 30, "requisitos numerados");
  assert.equal(new Set(reqs).size, reqs.length, "requisitos sin duplicados");
  const blocks = md.split(/^#### /m).slice(1);
  const covered = new Set();
  const criteria = [];
  for (const b of blocks) {
    const id = b.match(/^(CA-[A-Z]{2,3}-\d{2}) · /)?.[1];
    assert.ok(id, `encabezado de criterio inválido: ${b.slice(0, 40)}`);
    criteria.push(id);
    const refs = b.match(/^Requisitos: (.+)$/m)?.[1]?.split(/,\s*/) ?? [];
    assert.ok(refs.length > 0, `${id}: sin requisitos`);
    for (const r of refs) {
      assert.ok(reqs.includes(r), `${id}: requisito inexistente ${r}`);
      covered.add(r);
    }
    for (const k of ["Dado", "Cuando", "Entonces"]) assert.match(b, new RegExp(`^- \\*\\*${k}\\*\\* `, "m"), `${id}: falta ${k}`);
  }
  assert.equal(new Set(criteria).size, criteria.length, "criterios sin duplicados");
  assert.deepEqual(reqs.filter((r) => !covered.has(r)), [], "requisitos sin criterio");
  // Los criterios citados en el plan existen.
  for (const c of JSON.stringify(plan).match(/CA-[A-Z]{2,3}-\d{2}/g)) assert.ok(criteria.includes(c), `plan cita ${c} inexistente`);
});

test("la especificación no contiene datos reales, identificadores de cuenta ni secretos", () => {
  const files = readdirSync(dir, { recursive: true }).filter((f) => /\.(md|json|mjs)$/.test(f));
  assert.ok(files.length >= 7);
  for (const f of files) {
    const c = read(f);
    for (const email of c.match(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g) ?? [])
      assert.match(email, /@example\.(com|test)$/, `${f}: correo no ficticio ${email}`);
    assert.doesNotMatch(c, /(?<![\d.])\d{12}(?![\d.])/, `${f}: posible identificador de cuenta AWS`);
    assert.doesNotMatch(c, /arn:aws:[a-z0-9-]+:[a-z0-9-]*:\d{12}:/, `${f}: ARN con cuenta`);
    assert.doesNotMatch(
      c,
      /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----|\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,}|AKIA[A-Z0-9]{16}|sk-[a-zA-Z0-9_-]{32,})\b|(?:eu|us|ap|sa|ca|me|af)-[a-z]+-\d_[A-Za-z0-9]{9}/,
      `${f}: material sensible`,
    );
  }
});

test("T3: la idempotencia se consulta antes de decidir por el estado del producto", () => {
  const model = read("data-model.md");
  const t3 = model.slice(model.indexOf("### T3"), model.indexOf("### T4"));
  const idemp = t3.indexOf("**Consulta de idempotencia obligatoria**");
  const product = t3.indexOf("`GetItem PRODUCT#id/META`");
  const stock = t3.indexOf("409 INSUFFICIENT_STOCK", product);
  assert.ok(idemp > 0 && idemp < product && product < stock, "IDEMP fuerte antes de leer y decidir por el producto");
  assert.match(t3, /Antes de devolver cualquiera de estos rechazos\*\* se repite la consulta del paso 2/);
  assert.match(t3, /vuelta al \*\*paso 2\*\*/, "los reintentos vuelven a consultar la clave");
  assert.match(model, /\| AP-12 \|[^\n]*\*\*obligatoria\*\*/);
  // ClientRequestToken por transacción física, no por intención.
  assert.match(model, /`ClientRequestToken`\*\*[^\n]*transacción física/);
  assert.doesNotMatch(model, /ClientRequestToken` derivado de la clave de idempotencia/);
  const req = read("requirements.md");
  assert.match(req, /CA-MOV-03[\s\S]*?aunque el stock restante ya no permita la salida/);
  assert.match(req, /CA-MOV-04[\s\S]*?incluso si ya no queda stock[\s\S]*?422 `IDEMPOTENCY_KEY_REUSED`/);
});

test("HTTP API frente a REST consta como decisión pendiente en questions, decisions y architecture.md", () => {
  assert.ok(plan.questions.some((q) => /HTTP API/.test(q) && /REST/.test(q)), "questions");
  assert.ok(plan.decisions.some((d) => /DECISIÓN PENDIENTE DP-01/.test(d) && /REST/.test(d)), "decisions");
  assert.match(read("architecture.md"), /Decisión pendiente \(DP-01\): API Gateway HTTP API \(v2\) frente a REST API \(v1\)/);
});

test("el mapeo de la plantilla node-web/v1 cubre las rutas base del contrato", () => {
  const arch = read("architecture.md");
  const map = arch.slice(arch.indexOf("## 8."));
  assert.equal(spec.servers[0].url, "/api");
  for (const [base, path, id] of [["GET /api/health", "/health", "getHealth"], ["GET /api/me", "/me", "getCurrentUser"]]) {
    assert.ok(map.includes("`" + base + "`") && map.includes("`GET " + path + "` · `" + id + "`"), base);
    assert.equal(spec.paths[path].get.operationId, id);
  }
  assert.ok(plan.tasks.find((t) => t.task_id === "inv-02-repo-bootstrap").deliverable.includes("templates/node-web/v1"));
});

test("ClientRequestToken: codificación acotada (≤ 36), determinista y distinta por transacción física", async () => {
  const model = read("data-model.md");
  const sec = model.slice(model.indexOf("**`ClientRequestToken`**"), model.indexOf("### T1 ·"));
  assert.match(sec, /primeros 32 caracteres hexadecimales/);
  assert.match(sec, /de 1 a \*\*36 caracteres\*\*/);
  assert.match(sec, /`\^\[0-9a-f\]\{32\}\$`/);
  assert.match(sec, /solo deduplica por token durante 10 minutos/);
  assert.match(sec, /n²\/2¹²⁹/);
  assert.doesNotMatch(model, /se deriva como `sha256\(/i, "sin SHA-256 completo como token");
  const documented = Number(sec.match(/siempre \*\*(\d+) caracteres\*\*/)[1]);
  const max = Number(sec.match(/de 1 a \*\*(\d+) caracteres\*\*/)[1]);
  assert.ok(documented <= max && max === 36, `longitud documentada ${documented} ≤ ${max}`);

  // Implementación de referencia de la derivación documentada.
  const { createHash } = await import("node:crypto");
  const canon = (v) =>
    Array.isArray(v)
      ? `[${v.map(canon).join(",")}]`
      : v && typeof v === "object"
        ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(",")}}`
        : JSON.stringify(v);
  const token = (pk, requestHash, tx) =>
    createHash("sha256").update(canon([pk, requestHash, tx])).digest("hex").slice(0, documented);
  const pk = "IDEMP#user-1#" + "a".repeat(64);
  const rh = "b".repeat(64);
  const tx = { expectedVersion: 3, qtyBefore: 10, qtyAfter: 0, movementId: "01HZZZZZZZZZZZZZZZZZZZZZZA", eventId: "01HZZZZZZZZZZZZZZZZZZZZZZB", at: "2026-12-24T10:00:00.000Z" };
  const t1 = token(pk, rh, tx);
  assert.match(t1, /^[0-9a-f]{32}$/);
  assert.ok(t1.length <= max);
  assert.equal(token(pk, rh, { ...tx }), t1, "estable al reenviar la misma transacción");
  assert.equal(token(pk, rh, Object.fromEntries(Object.entries(tx).reverse())), t1, "independiente del orden de claves");
  for (const change of [{ expectedVersion: 4 }, { movementId: "01HZZZZZZZZZZZZZZZZZZZZZZC" }, { at: "2026-12-24T10:00:00.001Z" }])
    assert.notEqual(token(pk, rh, { ...tx, ...change }), t1, `cambia al recalcular: ${Object.keys(change)}`);
  assert.ok(createHash("sha256").update("x").digest("hex").length > max, "el digest completo excedería el límite");
});
