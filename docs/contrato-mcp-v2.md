# Catálogo del contrato MCP v2 (2.0.0)

Fuente de verdad: `contract/mcp-v2.mjs`. Matriz de permisos: `contract/authorization.mjs`. Decisión: [ADR 0001](adr/0001-contrato-mcp-v2.md). Todavía no se publica en el servidor.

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
- `plan_project` conserva las preguntas abiertas (`needs_input`). `base_plan_version: null` se traduce a `expected_version: 0` del núcleo. Completar el perfil (`profile`) exige además el permiso `configure_project`.

## Permisos

Formato del grant:

```json
{ "projects": { "<proyecto>": { "operations": ["..."], "environments": ["dev"], "tasks": ["..."] } } }
```

- Denegación por defecto.
- PROD se deniega aunque figure en el grant.
- `tasks` acota qué tareas puede enviar `submit_job`.
- El catálogo anunciado (`visibleTools`) solo incluye las herramientas concedidas en al menos un proyecto.
