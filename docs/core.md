# Núcleo v1 de Novus AI Coordinator

Este PR corresponde a B del issue #131. Node 22.13 o superior en Linux o macOS, ESM y SQLite local. El módulo de SQLite es experimental en Node 22. Un proceso de servicio y un worker pueden compartir el mismo archivo en el mismo host. Requiere un directorio privado, propiedad del usuario del proceso y modo 0700, fuera de Git. No usar volúmenes de red ni directorios compartidos. El esquema v1 incorpora settled al abrir una base de la versión inicial y rechaza versiones posteriores desconocidas. Cada instalación tiene una sola política de concurrencia y una sola base de jobs. No hay un servidor remoto en este módulo.

## Conexión con el servicio de Claude

El servidor autenticado construye `{id, human, grants: {[project]: [operation]}}` a partir de su proveedor de identidad. Debe resolver los permisos en cada petición, limitar tamaño y frecuencia, y verificar la procedencia de las aprobaciones. No se debe deserializar el actor desde los argumentos de una herramienta. El worker carga el mismo conjunto de plantillas privadas que el servidor. No aceptar URLs de servidor, rutas, modelos, comandos, prompts, flags, costes o credenciales desde el cliente.

```js
import { Coordinator } from './core/index.mjs'
import { AgentBridge } from './core/bridge.mjs'
import { work } from './core/worker.mjs'

// Todas las dependencias provienen del host de confianza.
const adapter = new AgentBridge({client, bindings, identity})
const core = new Coordinator({dbPath, projects, adapter, verify, concurrency: 1})
const job = core.request(actor, 'submit_job', {project, task_id, idempotency_key})
// En el proceso de trabajo, con su propia conexión y el mismo dbPath
await work(workerCore, {signal, onBatch})
```

`request` es síncrona y devuelve JSON. `tick()` intenta ocupar hasta dos plazas y devuelve una promesa de resultados. El worker no necesita mantener abierto el cliente de origen. Abortarlo detiene la admisión en la siguiente iteración. Para interrumpir una tarea en curso usar cancel_job. Esperar que termine el tick antes de cerrar con `close()`.

| Operación | Campos de entrada | Respuesta |
|---|---|---|
| list_projects | ninguno | projects visibles |
| list_jobs | project | jobs, últimos 100 |
| get_job | project, job_id | job |
| get_job_evidence | project, job_id | events por orden |
| get_usage | project, job_id | usage por intento |
| submit_job | project, task_id, idempotency_key | job |
| approve_job, revoke_job, cancel_job | project, job_id, idempotency_key | job |
| resolve_job | project, job_id, idempotency_key, termination_evidence | job cancelado tras comprobación humana |

El cliente recibe CoordinatorError con code y details vacío. No propagar excepciones internas del host. La lista de operaciones se exporta como operations. La identidad debe tener el permiso exacto. Los cambios y las revisiones de riesgo elevado entran en pending_approval. Solo una persona autorizada distinta de quien solicitó el trabajo puede aprobarlo. Solo quien aprobó puede retirar esa autorización. La base conserva identidad, hora y evento. El historial público de la herramienta no expone las identidades.

## Configuración privada y planificación

- `projects[project]` requiere tasks, approvers, windowMs, maxCalls y maxPending. Cada tarea tiene kind (review o change), risk (ordinary o elevated), revision, workspace, paths, dependencies, timeoutMs y retries (0–2). Opcionales engine y parallel. Los cambios requieren también repository, branch y author. Los IDs solo seleccionan plantillas del operador. Cambiar revision cuando cambien su prompt, destino, política o alcance. Una tarea representa una unidad de trabajo versionada, no una plantilla reutilizable infinitamente.
- La clave de repetición está limitada por identidad, proyecto y operación. Repetirla con otros argumentos da IDEMPOTENCY_MISMATCH. Otra clave no duplica el mismo trabajo y política. Tras un fallo definitivo o cancelación se requiere una nueva revisión de la unidad. Una dependencia ausente vence al transcurrir dependencyTimeoutMs, cuyo valor predeterminado es windowMs. Las reservas se serializan con BEGIN IMMEDIATE. Los lectores usan transacciones diferidas. SQLite WAL contiene la única cola. El tablero Bridge mantiene el trabajo de desarrollo y coordinación, no otra copia del estado de los jobs.
- Riesgo elevado, más de tres rutas o varias dependencias elevan la complejidad. Se prefiere Codex en el caso sencillo y Claude en el complejo salvo selección explícita del operador. El motor y el nombre del workspace deben coincidir con la vinculación privada. No se selecciona un modelo de precio supuesto. Se requiere parallel explícito en ambos trabajos, distintos workspaces y rutas independientes para el segundo ejecutor. No usar dos alias para el mismo recurso ni diferentes políticas en workers que comparten cola.
- `bindings[project][task_id]` contiene engine, workspace, revision, cwd canónico, head, branch y prompt privado. Para escritura se requieren además allowWrite y repository. Cada worktree debe estar limpio y fijado a la rama y commit previstos. El worker debe ejecutarse aislado con permisos mínimos y sin credenciales de despliegue. Los modos de Bridge no sustituyen el aislamiento del host. Para Claude se usa plan en lectura y default en escritura. Codex usa read-only o workspace-write. No se relajan protecciones si el motor requiere intervención. Los cambios no se han probado de extremo a extremo.
- El verificador local obligatorio `verify({task, result, signal, ...})` debe comprobar independientemente el alcance, diff y quality gates por commit y devolver el booleano true. Nunca confiar en la respuesta del agente como evidencia. Para cambios se consulta además GitHub CLI en lectura y se contrasta repositorio, origen, autor, rama, base (main salvo que se configure base) y SHA local del PR abierto. El verificador no debe ejecutar texto devuelto por el agente. Sin evidencia suficiente no se completa. No se admite merge o deploy como operación.

## Presupuesto y recuperación

Cada intento reserva una llamada del proyecto antes de despachar, incluso si falla el arranque. maxCalls por windowMs y timeoutMs por ejecución son obligatorios. Bridge acepta minutos enteros y se redondea hacia abajo, con mínimo de un minuto. Solo un rechazo explícito previo al arranque puede reintentarse, hasta dos veces. Una respuesta incierta nunca se reenvía sola.

Los topes duros opcionales maxTokens y maxCostMicros exigen reservas tokens y costMicros en cada tarea del proyecto y un adaptador que efectivamente los haga cumplir. La reserva completa cuenta durante la ventana. Bridge local no expone esos topes y se bloquea con metering_unavailable si son obligatorios. No declarar enforcesLimits para eludirlo. El perfil de lectura probado usa una llamada y dos minutos. Se conservan duración observada, tokens de entrada más salida sin duplicar caché y coste declarado en millonésimas de USD. Lo desconocido es null. No se convierte coste en tokens ni se calcula ahorro.

Una reserva no iniciada caduca a los 30 segundos y se recupera. Si ya pudo haber efectos, la pérdida de lease o transporte deja outcome_unknown y conserva la plaza. Cancelar transmite AbortSignal. Si el proveedor confirma parada se marca cancelled. El cierre del cliente MCP por sí solo no prueba la terminación de los procesos hijos. Antes de liberar una plaza incierta, una persona autorizada distinta del solicitante debe comprobar fuera de banda la terminación, inspeccionar los efectos y conservar la evidencia privada. resolve_job registra el SHA-256 de ese comprobante. El núcleo valida su formato y la identidad de la persona que lo atestigua, no certifica el contenido externo.

## Conciliación de publicaciones

ReleaseGuard es una interfaz privada separada del MCP. No exponer como herramienta pública. policy(project) se consulta al autorizar y al aplicar. Exige coincidencia exacta de entorno, workflow, persona y grants approve_release, revoke_release o reconcile_release. La autorización se liga a proyecto, entorno, workflow, run, revisión anterior, revisión vigente y generación. Expira como máximo en 15 minutos. No aprueba el despliegue ni sustituye la revisión ordinaria. La revocación y decisiones quedan en release_log.

El proveedor local se activa expresamente con provider igual a local. Solo sirve cuando pending_publications es la cola autoritativa del publicador local. El publicador debe reclamar por transición condicional desde waiting, con generación nueva al cambiar de estado. Se vuelve a validar la última secuencia, revisión, permisos, calidad y revisión requerida en el UPDATE que marca superseded. No se interrumpe una ejecución activa. Sin operación atómica, ante datos contradictorios o permisos insuficientes, se bloquea. No alimentar esta cola con copias de GitHub Actions. No se habilita cancelación remota incondicional ni se alteran controles de producción.

## Pruebas y procedimiento de retirada

Ejecutar `node --test tests/core/*.test.mjs` y `node --check` para cada módulo. Los dobles de pruebas son locales y explícitos. Las pruebas de SQLite usan bases temporales. La comprobación de patrones de secretos es complementaria a la revisión humana.

Para repetir la prueba real de lectura, usar el worktree limpio de la rama del PR y definir NAC_BRIDGE_SERVER con la ruta absoluta de la instalación privada y confiable del servidor local. Usar un entorno aislado con los dos CLI autenticados y el SDK MCP de la instalación. Ejecutar por separado `node core/pilot.mjs codex` y `node core/pilot.mjs claude`. Cada invocación usa una base temporal privada independiente y puede incurrir en coste. La prueba comprueba identidad, consulta el tablero, ejecuta la lectura de AGENTS.md y verifica la respuesta y el árbol limpio. No publica prompts privados, respuestas ni credenciales. No demuestra conexión de ChatGPT, ejecución de escritura hasta PR ni concurrencia de dos motores reales. El legado archivado carece de runtime activo en main. No se ejecutó el benchmark de diez tareas ni se atribuye ahorro.

Para retirar el worker, detener la admisión, resolver ejecuciones en curso, cerrar conexiones y conservar una copia privada coherente de SQLite. Revertir el PR mediante revisión humana. No reactivar los flujos históricos ni modificar consumidores.

## Piloto MCP local con dos clientes y un motor

En un worktree limpio de NAC con rama de Codex, instalar las dependencias con `npm ci`. Definir `NAC_BRIDGE_SERVER` con la ruta absoluta del servidor local de confianza. Ejecutar `node core/mcp-pilot.mjs codex` o sustituir el último argumento por `claude`. Cada ejecución autoriza una sola lectura real de AGENTS.md, con dos minutos de límite y posible coste del proveedor. No forma parte de la CI.

El piloto escucha solo en loopback con puerto efímero. Comprueba el rechazo sin credencial y el intento de escritura de un lector. Otro cliente encola dos veces la misma solicitud y se desconecta antes de iniciar el worker. El worker usa una conexión SQLite independiente y consulta Agent Bridge. El lector comprueba el identificador, la auditoría y el uso de una única ejecución. Los tokens de acceso se generan en memoria y la base de prueba se retira al finalizar. Este recorrido no habilita escritura, aprobaciones humanas, conexión remota ni despliegue.

El emisor en Bridge es Codex, independientemente del motor elegido. El puerto se asigna al escuchar y se permite únicamente el Host local con ese puerto. Se comprueba el rechazo de otro Host y de una credencial incorrecta. El catálogo de herramientas es común y cada llamada se autoriza de forma individual. La comprobación de Git no cubre archivos ignorados ni escrituras externas. Ejecutar el piloto en un worktree aislado sin secretos.
