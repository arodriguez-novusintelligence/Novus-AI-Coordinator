// Adaptador de proyección DEV. No admite HCL, comandos ni parámetros de proceso del cliente.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { tmpdir } from "node:os";
import { check, granted, keys, positive, digest, object } from "./policy.mjs";

const exec = promisify(execFile);
const features = ["api", "data", "identity", "web"];
const micros = (n) => Number.isSafeInteger(n) && n >= 0;
const op = "plan_infrastructure";

// policy proviene de la configuración privada y de una versión congelada del plan.
export async function designInfrastructure(actor, input, policy) {
  keys(input, ["project", "environment", "plan_version", "cursor", "limit"]);
  const { project, environment, plan_version } = input;
  check(typeof project === "string" && /^[a-z][a-z0-9-]{1,23}$/.test(project));
  check(positive(plan_version));
  if (input.limit !== undefined) check(positive(input.limit) && input.limit <= 100);
  if (input.cursor !== undefined)
    check(typeof input.cursor === "string" && /^[a-f0-9]{64}$/.test(input.cursor));
  check(
    environment === "dev" && policy.environment === environment &&
    project === policy.project && plan_version === policy.plan_version &&
    granted(actor, project, op) && Array.isArray(policy.planners) &&
    policy.planners.includes(actor.id),
    "FORBIDDEN",
  );
  check(typeof policy.account === "string" && /^\d{12}$/.test(policy.account));
  check(typeof policy.region === "string" && /^(us|eu|ap|sa|ca|af|me|il)-[a-z]+-\d$/.test(policy.region));
  check(typeof policy.plan_hash === "string" && /^[a-f0-9]{64}$/.test(policy.plan_hash));
  check(micros(policy.budget_usd_micros) && positive(policy.max_resources));
  check(Array.isArray(policy.features) && policy.features.length > 0 &&
    policy.features.length <= features.length && policy.features.every(f => features.includes(f)));
  const selected = new Set(policy.features);
  if (selected.has("api")) selected.add("identity");
  const services = [...selected].sort();
  const vars = { project, account: policy.account, region: policy.region };
  if (selected.has("identity")) {
    check(typeof policy.callback_url === "string" && policy.callback_url.length <= 512 &&
      /^https:\/\/[a-z0-9.-]+\/[a-zA-Z0-9/_-]*$/.test(policy.callback_url) &&
      URL.canParse(policy.callback_url));
    vars.callback_url = policy.callback_url;
  }
  if (selected.has("api")) {
    // Solo una unidad si el cupo privado verificado mantiene 100 libres.
    vars.lambda_reserve = positive(policy.unreserved_concurrency) &&
      policy.unreserved_concurrency > 100 ? 1 : 0;
    check(typeof policy.artifact_sha256 === "string" && /^[a-f0-9]{64}$/.test(policy.artifact_sha256));
    vars.artifact_sha256 = Buffer.from(policy.artifact_sha256, "hex").toString("base64");
  }
  const sources = {};
  for (const file of ["main.tf", ".terraform.lock.hcl", ...services.map(f => f + ".tf")]) {
    sources[file] = await readFile(new URL("../templates/terraform/" + file, import.meta.url), "utf8");
  }
  if (selected.has("web") && !selected.has("api")) {
    const web = sources["web.tf"].replace(/  # BEGIN_API[^]*?  # END_API\n/, "");
    check(!web.includes("aws_apigatewayv2_api"), "INVALID_STATE");
    sources["web.tf"] = web;
  }
  sources["terraform.tfvars.json"] = JSON.stringify(vars);
  const amounts = services.map(f => policy.monthly_usd_micros?.[f]);
  check(amounts.every(a => a === undefined || micros(a)));
  const cost = amounts.every(micros) ? amounts.reduce((a, b) => a + b, 0) : null;
  check(cost === null || micros(cost));
  return {
    sources, project, environment, plan_version, services,
    account: policy.account, region: policy.region, source_plan: policy.plan_hash,
    lambda_reserve: vars.lambda_reserve ?? null, budget: policy.budget_usd_micros, max_resources: policy.max_resources, cost,
  };
}

export function summarizePlan(design, plan, input) {
  check(object(plan) && plan.format_version?.startsWith("1.") &&
    plan.terraform_version === "1.13.5" && !plan.errored &&
    plan.complete === true && !plan.deferred_changes?.length &&
    Array.isArray(plan.resource_changes), "INVALID_STATE");
  const actions = new Map([
    ["create", "create"], ["update", "update"], ["delete", "delete"],
    ["delete,create", "replace"], ["create,delete", "replace"],
  ]);
  const changes = [];
  const api_routes = [];
  for (const resource of plan.resource_changes) {
    const list = resource.change.actions;
    check(Array.isArray(list) && list.every(a => ["no-op","create","delete","update"].includes(a)), "INVALID_STATE");
    if (list.length === 1 && list[0] === "no-op") continue;
    const action = actions.get(list.join(","));
    check(action && resource.mode === "managed" && typeof resource.address === "string" &&
      resource.address.startsWith("aws_") && resource.address.length <= 300, "INVALID_STATE");
    if (resource.type === "aws_apigatewayv2_route" && action !== "delete") {
      const after = resource.change.after;
      api_routes.push({
        key: after.route_key, auth: after.authorization_type,
        scopes: after.authorization_scopes ?? [],
      });
    }
    changes.push({ action, resource: resource.address });
  }
  changes.sort((a,b) => a.resource < b.resource ? -1 : a.resource > b.resource ? 1 : 0);
  const { sources, project, environment, cost, ...metadata } = design;
  const plan_hash = digest({ design, changes });
  const destructive = changes.some(c => ["delete", "replace"].includes(c.action));
  const blockers = ["OFFLINE_ONLY", "APPROVAL_REQUIRED"];
  if (design.lambda_reserve === 0) blockers.push("LAMBDA_QUOTA_UNVERIFIED_OR_LOW");
  if (destructive) blockers.push("DESTRUCTIVE");
  if (changes.length > design.max_resources) blockers.push("RESOURCE_LIMIT");
  if (cost === null) blockers.push("COST_UNKNOWN");
  else if (cost > design.budget) blockers.push("BUDGET_EXCEEDED");
  const limit = input.limit ?? 100;
  check(positive(limit) && limit <= 100);
  const cursorAt = i => digest([plan_hash, i]);
  const start = input.cursor === undefined ? 0 : changes.findIndex((_, i) => cursorAt(i) === input.cursor);
  check(start >= 0);
  const output = {
    project, environment, plan_hash, destructive,
    changes: { items: changes.slice(start, start + limit), next_cursor: start + limit < changes.length ? cursorAt(start + limit) : null },
    estimate: { amount: cost === null ? null : cost / 1e6, currency: "USD", basis: cost === null ? "unknown" : "estimate" },
  };
  return {
    output,
    audit: {
      ...metadata, project, environment, plan_hash, blockers, changes, api_routes,
      risk: destructive ? "critical" : "elevated", execution_authorized: false,
      estimate: output.estimate, horizon: "month", uncertainty: "unverified",
      mode: "offline-empty-state", template_hash: digest(sources),
    },
  };
}

export async function planInfrastructure({ actor, input, policy, binary, mirror, signal }) {
  const design = await designInfrastructure(actor, input, policy);
  check(isAbsolute(binary) && isAbsolute(mirror));
  const dir = await mkdtemp(join(tmpdir(), "nac-tf-"));
  const start = Date.now();
  try {
    check(/^\/[a-zA-Z0-9._/ -]+$/.test(mirror));
    const config = join(dir, "mirror.tfrc");
    await writeFile(config, 'provider_installation {\n filesystem_mirror { path = "' +
      mirror + '" }\n}\n', { mode: 0o600 });
    for (const [file, body] of Object.entries(design.sources))
      await writeFile(join(dir, file), body, { flag: "wx", mode: 0o600 });
    const run = async (phase, ...args) => {
      try {
        return (await exec(binary, [phase, ...args], {
          cwd: dir, timeout: 90000, signal, maxBuffer: 8 * 1024 * 1024,
          env: { HOME: dir, TMPDIR: dir, PATH: "/usr/bin:/bin", TF_CLI_CONFIG_FILE: config,
            CHECKPOINT_DISABLE: "1", TF_IN_AUTOMATION: "1", AWS_EC2_METADATA_DISABLED: "true" },
        })).stdout;
      } catch {
        // Nunca exponer diagnósticos del proveedor ni su salida completa.
        check(false, "TERRAFORM_" + phase.toUpperCase() + "_FAILED");
      }
    };
    await run("init", "-backend=false", "-input=false", "-lockfile=readonly", "-no-color");
    await run("validate", "-no-color");
    await run("plan", "-input=false", "-refresh=false", "-out=preview.bin", "-no-color");
    const plan = JSON.parse(await run("show", "-json", "preview.bin"));
    const result = summarizePlan(design, plan, input);
    return { ...result, audit: { ...result.audit, actor: actor.id, at: start, duration_ms: Date.now() - start } };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
