# ADR 0004 — create_task y estimate_cost sobre el núcleo de ciclo de vida

- Estado: propuesto (revisión cruzada pendiente con Codex)
- Fecha: 2026-12-24
- Contexto: issue #142 P0, tarea 37. Parte de [ADR 0001](0001-contrato-mcp-v2.md).

## Contexto

El contrato v2 definía `create_task` y `estimate_cost`, pero el servidor no los publicaba y el núcleo (`core/lifecycle.mjs`) no tenía primitivas para ellos. El núcleo ya guarda versiones del plan con su DAG (`id`, `deliverable`, `dependencies`), su estimación opcional (`min_usd_micros`/`max_usd_micros`) y el perfil con `budget_usd_micros`. Ninguna versión se "aprueba": el estado más avanzado es `pending_review`. Las tareas que ejecuta `submit_job` salen de la configuración privada del operador (rutas, workspace, revisión), no del plan.

## Decisión

### create_task

1. **Materializa una tarea del DAG revisado; no define tareas nuevas.** El `task_id` debe existir en la versión del plan indicada y `depends_on` debe coincidir (como conjunto) con sus dependencias. Añadir o cambiar tareas sigue siendo una nueva versión con `plan_project`.
2. **Solo sobre la versión vigente y completa.** `plan_version` distinta de la actual → `STALE_PLAN`; versión inexistente → `NOT_FOUND`; plan con preguntas abiertas (`needs_input`) → `INVALID_STATE`. Así la tarea queda ligada a un plan revisable sin inventar un estado `approved` que el núcleo no tiene.
3. **Persistencia mínima en el núcleo.** Nueva tabla `lc_tasks_v1(project, revision, task_id, body)` con clave primaria compuesta, y evento en `lc_events_v1` en la misma transacción. No altera tablas existentes ni la numeración de esquema.
4. **Idempotencia** igual que el resto del ciclo de vida: alcance `(actor, proyecto, operación, clave)`; misma entrada → mismo resultado; otra entrada → `IDEMPOTENCY_MISMATCH`; la misma tarea y versión con otra clave → `CONFLICT`.
5. **Nunca ejecuta.** No toca la cola ni crea trabajos. La respuesta añade `execution_authorized: false`, como el resto de respuestas del ciclo de vida.
6. **Autorización.** Es una escritura de ciclo de vida (`risk: plan`): exige el grant `create_task` sobre el proyecto, el propietario configurado en `lifecycle.owners` y, para OAuth, un perfil con `clientId` fijo (misma regla que `create_project`/`plan_project`). Si el perfil acota tareas (`tasks`), solo puede crear las de su alcance. El límite se aplica en tres capas: la matriz `authorize()` (`TASK_NOT_GRANTED`, con `task_id` obligatorio como en `submit_job`), el adaptador MCP y el núcleo. El núcleo lo comprueba con `inTaskScope` antes de leer el plan y antes de la repetición idempotente: una llamada directa a `Lifecycle.request` fuera de alcance recibe `FORBIDDEN`, y también la repetición de una creación anterior si después se restringió el perfil.

### estimate_cost

1. **Solo lectura, determinista, sin LLM.** Lee la versión del plan y el perfil vigente; no escribe eventos.
2. **Salida ampliada del contrato** para declarar la fuente sin esconderla en texto:
   - `estimate`: `{ amount: max_usd_micros / 1e6, basis: "estimate" }` si el plan tiene rango; si no, `{ amount: null, basis: "unknown" }`. Se usa el máximo como cota conservadora.
   - `range`: los micros exactos del plan o `null`; coherente con `estimate`.
   - `budget_usd_micros`: tope vigente del proyecto o `null`.
   - `within_budget`: `max ≤ presupuesto`, o `null` si falta alguno. Puede ser `false` si el presupuesto se fijó después de guardar la estimación.
   - `measured`: solo `measured` o `unknown`. Hoy siempre `unknown`, porque ningún trabajo se vincula con tareas del plan.
   - `plan_version` y `assumptions` (texto acotado, informativo).
3. **Coste por tarea no disponible.** El plan no desglosa coste por tarea; no se añade `task_id` a la entrada para no devolver siempre `unknown`.
4. **Entorno.** El esquema solo admite `dev`. La configuración del servidor no modela grants por entorno: como el núcleo solo admite DEV, conceder `estimate_cost` en un proyecto equivale a concederlo en DEV. La matriz `contract/authorization.mjs` no cambia.

## Huecos conocidos

- Las tareas creadas no aparecen en `list_tasks` ni pueden enviarse con `submit_job`: para ejecutarse necesitan rutas, workspace y revisión definidos por el operador. Vincularlas exige un diseño propio (perfil escritor, #153).
- No hay consumo medido por plan o tarea. Cuando la cola registre el vínculo trabajo↔tarea del plan, `measured` podrá usar `calls.cost_micros` con `basis: "measured"`.
- No hay herramienta para listar tareas creadas; `get_project_status` no las incluye todavía.

## Alternativas descartadas

- **Que create_task añada tareas al plan.** Duplicaría `plan_project` y permitiría saltarse la revisión y la comprobación del DAG.
- **Exigir que las dependencias se creen antes.** Impone un orden sin valor mientras nada se ejecuta.
- **Estimar con heurísticas o un modelo.** Prohibido por el roadmap: sin datos, `unknown`.
- **Usar el coste medido del proyecto homónimo del coordinador.** No está vinculado al plan; sería una cifra engañosa.

## Consecuencias

- Las salidas de `create_task` y `estimate_cost` cambian respecto al borrador 2.0.0 de ADR 0001. No había clientes, porque no se publicaban; la versión del contrato sigue siendo `2.0.0`.
- `lifecycleOperations` incluye ambas operaciones y `lifecycleReads` marca las de solo lectura. La configuración trata `create_task` como escritura y `estimate_cost` como lectura.
