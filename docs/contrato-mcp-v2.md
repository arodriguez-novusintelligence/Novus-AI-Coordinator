# Catálogo del contrato MCP v2 (2.0.0)

Fuente de verdad: `contract/mcp-v2.mjs`. Matriz de permisos: `contract/authorization.mjs`. Decisiones: [ADR 0001](adr/0001-contrato-mcp-v2.md) y [ADR 0004](adr/0004-create-task-estimate-cost.md). El servidor publica hoy las herramientas de ciclo de vida (`create_project`, `register_project`, `plan_project`, `get_project_status`, `create_task`, `estimate_cost`) cuando tiene `lifecycle` configurado; el resto sigue sin publicarse.

| Herramienta | Riesgo | Escritura | Entorno | Aprobación humana |
|---|---|---|---|---|
| list_projects, list_tasks, list_jobs, get_job, get_job_evidence, get_usage | read | no | — | no |
| get_project_status | read | no | — | no |
| create_project (dry_run por defecto) | plan | sí | — | no |
| register_project | plan | sí | — | no |
| plan_project | plan | sí | — | no |
| create_task | plan | sí | — | no |
| estimate_cost | plan | no | dev | no |
| plan_infrastructure | plan | no | dev | no |
| submit_job | execute | sí | — | si la tarea es change, elevated o critical |
| cancel_job | execute | sí | — | no |
| provision_environment | provision | sí | dev | siempre (ligada al plan_hash) |
| deploy_environment | release | sí | dev | siempre (ligada al SHA) |
| rollback_deployment | release | sí | dev | siempre (ligada al SHA) |

Nunca se exponen: approve_job, revoke_job, resolve_job.

## Reglas comunes

- Identificadores: `^[a-zA-Z0-9][a-zA-Z0-9_.:@-]{0,127}$`, la misma expresión que en v1.
- Repositorio: `{ owner, name }` con las reglas de nombres de GitHub.
- Toda escritura exige `idempotency_key`.
- Se rechaza cualquier campo no declarado.
- Paginación: `cursor` opaco y `limit` entre 1 y 100. La respuesta incluye `next_cursor`.
- Plan: `tasks[]` con `task_id`, `kind` (review o change), `risk` y `depends_on`. Debe ser un DAG sin ciclos, sin duplicados y sin dependencias inexistentes.
- Coste: `{ amount, currency: "USD", basis }`. `amount` puede ser `null`. Con `basis: "unknown"` es obligatorio que sea `null`.
- Errores estables: FORBIDDEN, INVALID_INPUT, CONFLICT, NOT_FOUND, LIMIT_EXCEEDED, INVALID_STATE, APPROVAL_REQUIRED, INTERNAL, y los del núcleo de ciclo de vida (#146): GIT_UNAVAILABLE, REPOSITORY_UNVERIFIED, BUDGET_EXCEEDED, STALE_PLAN, IDEMPOTENCY_MISMATCH.
- Estados del proyecto, los mismos del núcleo: `dry_run`, `logical`, `registered`, `needs_input` y `pending_review`. Ninguno significa aprobado, y todas las respuestas llevan `execution_authorized: false`.
- Sondeo de GitHub (`remote`): `exists`, `unconfirmed` o `absent`. Un 404 anónimo puede ocultar un repositorio privado, así que `create_project` nunca afirma que el repositorio exista o no con un booleano. Una reserva `logical` no equivale a `registered`, y `register_project` solo responde `registered` con `remote: exists`.
- `create_task` materializa una tarea del DAG de la versión **vigente** del plan, sin preguntas abiertas (`pending_review`). `depends_on` debe coincidir con el plan. Errores: `STALE_PLAN` (versión superada), `INVALID_STATE` (`needs_input`), `NOT_FOUND` (plan o tarea inexistente), `CONFLICT` (ya creada con otra clave). No encola ni ejecuta: responde `execution_authorized: false`.
- `estimate_cost` es de solo lectura y determinista. Devuelve `estimate` (máximo del rango del plan, `basis: estimate`, o `unknown`), `range` en micros, `budget_usd_micros`, `within_budget` (null si falta un dato) y `measured` (`measured` o `unknown`; hoy siempre `unknown`). Nunca inventa consumo.
- `plan_project` conserva las preguntas abiertas (`needs_input`). `base_plan_version: null` se traduce a `expected_version: 0` del núcleo. Completar el perfil (`profile`) exige además el permiso `configure_project`.

## Permisos

Formato del grant:

```json
{ "projects": { "<proyecto>": { "operations": ["..."], "environments": ["dev"], "tasks": ["..."] } } }
```

- Denegación por defecto.
- PROD se deniega aunque figure en el grant.
- `tasks` acota qué tareas puede enviar `submit_job` y crear `create_task`. Ambas exigen `task_id` en la petición a la matriz (`INVALID_REQUEST` si falta) y devuelven `TASK_NOT_GRANTED` fuera del alcance. El núcleo (`core/lifecycle.mjs`, `inTaskScope`) repite la comprobación de `create_task` con el `tasks` del perfil antes de la repetición idempotente. Así una llamada directa al núcleo tampoco materializa una tarea fuera de alcance, y restringir el perfil impide repetir con la misma clave una creación anterior (`FORBIDDEN`).
- En la configuración del servidor los grants no llevan entornos: el núcleo solo admite DEV, así que conceder `estimate_cost` equivale a concederlo en DEV.
- El catálogo anunciado (`visibleTools`) solo incluye las herramientas concedidas en al menos un proyecto.
