import { openStore } from "./store.mjs";
import {
  check,
  keys,
  granted,
  identifier,
  digest,
  CoordinatorError,
  positive,
  object,
} from "./policy.mjs";
import { inspectRepository, repositoryId } from "./lifecycle-git.mjs";

export const lifecycleOperations = Object.freeze([
  "create_project",
  "register_project",
  "plan_project",
  "get_project_status",
]);
const envelope = ["version", "project", "environment"];
const text = (s) =>
  typeof s === "string" && s.trim().length > 0 && s.length <= 512;
function list(items, required = false) {
  check(
    Array.isArray(items) &&
      items.length <= 32 &&
      (!required || items.length > 0) &&
      items.every(text),
  );
}
function dag(tasks) {
  check(Array.isArray(tasks) && tasks.length > 0 && tasks.length <= 32);
  const remaining = new Map();
  for (const task of tasks) {
    keys(task, ["id", "deliverable", "dependencies"]);
    check(
      identifier(task.id) && text(task.deliverable) && !remaining.has(task.id),
    );
    list(task.dependencies);
    check(
      task.dependencies.every(identifier) &&
        new Set(task.dependencies).size === task.dependencies.length,
    );
    remaining.set(task.id, task);
  }
  const ordered = [],
    done = new Set();
  while (remaining.size) {
    const next = [...remaining.values()].find((t) =>
      t.dependencies.every((id) => done.has(id)),
    );
    check(next, "INVALID_DAG");
    remaining.delete(next.id);
    done.add(next.id);
    ordered.push(next);
  }
  return ordered;
}
function planOf(input, profile) {
  keys(input, [
    ...envelope,
    "idempotency_key",
    "expected_version",
    "profile",
    "scope",
    "acceptance",
    "architecture",
    "decisions",
    "tasks",
    "api",
    "data",
    "tests",
    "questions",
    "estimate",
  ]);
  check(
    Number.isSafeInteger(input.expected_version) &&
      input.expected_version >= 0 &&
      text(input.scope) &&
      text(input.architecture),
  );
  list(input.acceptance, true);
  list(input.tests, true);
  for (const field of ["decisions", "api", "data", "questions"])
    list(input[field]);
  const { estimate } = input;
  if (estimate !== null) {
    keys(estimate, ["min_usd_micros", "max_usd_micros"]);
    const { min_usd_micros: min, max_usd_micros: max } = estimate;
    check(
      Number.isSafeInteger(min) &&
        Number.isSafeInteger(max) &&
        min >= 0 &&
        max >= min,
    );
    if (profile.budget_usd_micros !== null)
      check(max <= profile.budget_usd_micros, "BUDGET_EXCEEDED");
  }
  const questions = [...input.questions];
  for (const key of ["stack", "account_ref", "region", "budget_usd_micros"])
    if (profile[key] === null) questions.push("Confirmar " + key);
  if (estimate === null) questions.push("Confirmar estimación de coste");
  return {
    scope: input.scope,
    acceptance: input.acceptance,
    architecture: input.architecture,
    decisions: input.decisions,
    api: input.api,
    data: input.data,
    tests: input.tests,
    estimate,
    questions: [...new Set(questions)],
    tasks: dag(input.tasks),
  };
}
const fields = ["stack", "account_ref", "region", "budget_usd_micros"];
function clarify(profile, patch) {
  keys(patch, fields);
  const changed = Object.keys(patch);
  check(
    changed.length > 0 &&
      changed.every((k) => profile[k] === null && patch[k] != null),
  );
  const { owner, policy, ...values } = profile;
  return metadata({ ...values, ...patch, dry_run: false });
}
function metadata(input) {
  keys(input, [
    ...envelope,
    "idempotency_key",
    "repository",
    "stack",
    "account_ref",
    "region",
    "budget_usd_micros",
    "dry_run",
  ]);
  check(typeof input.dry_run === "boolean");
  const repository = repositoryId(input.repository);
  const {
    stack = null,
    account_ref = null,
    region = null,
    budget_usd_micros = null,
  } = input;
  if (stack !== null) list(stack, true);
  check(account_ref === null || identifier(account_ref));
  check(region === null || identifier(region));
  check(
    budget_usd_micros === null ||
      positive(budget_usd_micros) ||
      budget_usd_micros === 0,
  );
  return {
    repository,
    owner: repository.split("/")[0],
    stack,
    account_ref,
    region,
    budget_usd_micros,
    policy: "planning_only",
  };
}
function summary(row) {
  return {
    version: 1,
    environment: "DEV",
    project: row.project,
    state: row.state,
    plan_version: row.revision,
    repository: row.repository,
    execution_authorized: false,
  };
}

export class Lifecycle {
  #s;
  #owners;
  #probe;
  constructor({ dbPath, owners, probe = inspectRepository }) {
    check(object(owners));
    this.#owners = Object.create(null);
    for (const [project, allowed] of Object.entries(owners)) {
      check(
        identifier(project) && Array.isArray(allowed) && allowed.length > 0,
      );
      this.#owners[project] = Array.from(allowed, (owner) => {
        check(
          typeof owner === "string" && /^[a-z0-9][a-z0-9-]{0,38}$/i.test(owner),
        );
        return owner.toLowerCase();
      });
    }
    this.#probe = probe;
    const s = (this.#s = openStore(dbPath));
    try {
      s.tx(() =>
        s.db.exec(`
 CREATE TABLE IF NOT EXISTS lc_projects_v1(
 project TEXT PRIMARY KEY, repository TEXT NOT NULL UNIQUE COLLATE NOCASE,
 state TEXT NOT NULL, revision INTEGER NOT NULL, metadata TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS lc_plans_v1(
 project TEXT NOT NULL, revision INTEGER NOT NULL, hash TEXT NOT NULL,
 body TEXT NOT NULL, PRIMARY KEY(project,revision));
 CREATE TABLE IF NOT EXISTS lc_events_v1(
 seq INTEGER PRIMARY KEY, at INTEGER NOT NULL, actor TEXT NOT NULL, project TEXT NOT NULL,
 operation TEXT NOT NULL, scope TEXT NOT NULL UNIQUE, payload TEXT NOT NULL, result TEXT NOT NULL);
 `),
      );
    } catch (e) {
      this.close();
      throw e;
    }
  }
  close() {
    this.#s.db.close();
  }
  #allow(project, owner) {
    check(
      Object.hasOwn(this.#owners, project) &&
        Array.isArray(this.#owners[project]) &&
        this.#owners[project].includes(owner),
      "FORBIDDEN",
    );
  }
  async request(actor, operation, input) {
    check(
      lifecycleOperations.includes(operation) &&
        identifier(input?.project) &&
        input.environment === "DEV" &&
        granted(actor, input.project, operation),
      "FORBIDDEN",
    );
    check(input.version === 1, "UNSUPPORTED_VERSION");
    const { project } = input;
    const s = this.#s;
    const row = () =>
      s.get("SELECT * FROM lc_projects_v1 WHERE project=?", project);
    if (operation === "get_project_status") {
      keys(input, [...envelope, "plan_version"]);
      return s.tx(() => {
        const current = row();
        check(current, "NOT_FOUND");
        const profile = JSON.parse(current.metadata);
        this.#allow(project, profile.owner);
        const out = { ...summary(current), profile };
        if (Object.hasOwn(input, "plan_version")) {
          check(positive(input.plan_version));
          const plan = s.get(
            "SELECT body,hash FROM lc_plans_v1 WHERE project=? AND revision=?",
            project,
            input.plan_version,
          );
          check(plan, "NOT_FOUND");
          out.plan = {
            ...JSON.parse(plan.body),
            revision: input.plan_version,
            hash: plan.hash,
          };
        }
        return out;
      }, false);
    }
    check(identifier(input.idempotency_key));
    const actorId = actor.id;
    const scope = digest([actorId, project, operation, input.idempotency_key]);
    const registration =
      operation === "plan_project" ? null : structuredClone(metadata(input));
    const payload = registration
      ? digest({ profile: registration, dry_run: input.dry_run })
      : digest(input);
    const legacy = digest(input);
    const replay = () => {
      const prev = s.get(
        "SELECT payload,result FROM lc_events_v1 WHERE scope=?",
        scope,
      );
      if (prev) {
        check(
          prev.payload === payload || prev.payload === legacy,
          "IDEMPOTENCY_MISMATCH",
        );
        return JSON.parse(prev.result);
      }
    };
    const persist = (result) => {
      s.run(
        "INSERT INTO lc_events_v1(at,actor,project,operation,scope,payload,result) VALUES(?,?,?,?,?,?,?)",
        Date.now(),
        actorId,
        project,
        operation,
        scope,
        payload,
        JSON.stringify(result),
      );
      return result;
    };
    if (operation === "plan_project")
      return s.tx(() => {
        const current = row();
        check(current, "NOT_FOUND");
        let profile = JSON.parse(current.metadata);
        this.#allow(project, profile.owner);
        const patch = Object.hasOwn(input, "profile");
        if (patch)
          check(granted(actor, project, "configure_project"), "FORBIDDEN");
        const prior = replay();
        if (prior) {
          // Resultados guardados antes de incluir questions: se recuperan del plan exacto
          // de esa versión, sin mirar versiones posteriores.
          if (!Array.isArray(prior.questions)) {
            const saved = s.get(
              "SELECT body FROM lc_plans_v1 WHERE project=? AND revision=?",
              project,
              prior.plan_version,
            );
            check(saved, "NOT_FOUND");
            prior.questions = JSON.parse(saved.body).questions;
          }
          return prior;
        }
        check(current.revision === input.expected_version, "STALE_PLAN");
        if (patch) profile = clarify(profile, input.profile);
        const plan = planOf(input, profile);
        const revision = current.revision + 1;
        const hash = digest({ project, profile, revision, plan });
        const state = plan.questions.length ? "needs_input" : "pending_review";
        s.run(
          "INSERT INTO lc_plans_v1 VALUES(?,?,?,?)",
          project,
          revision,
          hash,
          JSON.stringify({ ...plan, profile }),
        );
        s.run(
          "UPDATE lc_projects_v1 SET revision=?,state=?,metadata=? WHERE project=?",
          revision,
          state,
          JSON.stringify(profile),
          project,
        );
        // Las preguntas abiertas (las recibidas y las que genera el núcleo) acompañan a needs_input.
        return persist({
          ...summary({ ...current, revision, state }),
          hash,
          questions: plan.questions,
        });
      });
    const profile = registration;
    const { owner, repository } = profile;
    this.#allow(project, owner);
    const dry = input.dry_run;
    const prior = replay();
    if (prior) return prior;
    const available = () =>
      check(
        !row() &&
          !s.get("SELECT 1 FROM lc_projects_v1 WHERE repository=?", repository),
        "CONFLICT",
      );
    available();
    let remote;
    try {
      remote = await this.#probe(repository);
    } catch {
      throw new CoordinatorError("GIT_UNAVAILABLE");
    }
    check(
      ["exists", "unconfirmed", "absent"].includes(remote),
      "GIT_UNAVAILABLE",
    );
    return s.tx(() => {
      const prior = replay();
      if (prior) return prior;
      available();
      const register = operation === "register_project";
      if (register) check(remote === "exists", "REPOSITORY_UNVERIFIED");
      else check(remote !== "exists", "CONFLICT");
      const state = dry ? "dry_run" : register ? "registered" : "logical";
      const out = {
        ...summary({ project, repository, state, revision: 0 }),
        remote,
        repository_created: false,
      };
      if (dry) return out;
      s.run(
        "INSERT INTO lc_projects_v1 VALUES(?,?,?,0,?)",
        project,
        repository,
        state,
        JSON.stringify(profile),
      );
      return persist(out);
    }, !dry);
  }
}
