# Ciclo de vida de proyectos · contrato interno v1

Primer incremento de P1. El núcleo reutiliza openStore sobre la misma base SQLite de la cola. No publica nuevas herramientas MCP, no inicia motores ni habilita aprovisionamiento. Las operaciones son deterministas y no llaman a modelos. El coste externo de implementar un plan permanece desconocido mientras la estimación sea null.

## Integración

Construir Lifecycle de core/lifecycle.mjs con dbPath y owners. El mapa owners vincula cada identificador de proyecto a una lista de propietarios de GitHub permitidos, normalizados a minúsculas. El servidor obtiene esa política de una fuente de confianza independiente de la petición. Llamar a await lifecycle.request(actor, operation, input) con la identidad verificada y grants por proyecto y operación. Cerrar mediante lifecycle.close(). No aceptar actor, grants ni owners del cuerpo de una petición.

El adaptador del servidor debe exigir además las autorizaciones de entorno antes de invocar el núcleo. El núcleo admite exclusivamente environment igual a DEV. Cada entrada requiere version igual a 1 y project. Las operaciones que pueden escribir (todas salvo get_project_status y estimate_cost, listadas en lifecycleReads) requieren idempotency_key. Se rechazan campos no declarados.

| Operación | Campos adicionales | Efecto |
| --- | --- | --- |
| create_project | repository, dry_run y metadatos opcionales | Reserva lógica, sin crear el repositorio. Rechaza repositorios ya observados y colisiones locales. |
| register_project | Igual que create_project | Exige que el repositorio exista y corresponda al nombre solicitado. |
| plan_project | expected_version, scope, acceptance, architecture, decisions, tasks, api, data, tests, questions, estimate y profile opcional | Guarda una nueva versión de la propuesta tras validar el grafo y el presupuesto. |
| get_project_status | plan_version opcional | Devuelve estado y perfil. Si se solicita, incluye una versión del plan y su huella. |
| create_task | plan_version y task (id, title, kind, risk, dependencies) | Guarda en lc_tasks_v1 una tarea del DAG de la versión vigente sin preguntas abiertas. Las dependencias deben coincidir con el plan. Si el actor trae `tasks` para el proyecto, solo admite esas tareas (FORBIDDEN, antes de la repetición idempotente). No crea trabajos. |
| estimate_cost | plan_version | Lectura: estimación del plan, presupuesto vigente, within_budget y medido (null). No escribe eventos. |

El nombre del repositorio usa el formato propietario/nombre. stack es una lista de textos. account_ref es una referencia interna y region un identificador. budget_usd_micros es un tope entero no negativo. El valor omitido queda en null. La única política de esta fase es planning_only. Un dry_run verdadero para altas comprueba la política y consulta GitHub sin reservar ni registrar cambios.

Para el plan, scope y architecture son textos. Las demás listas contienen textos salvo tasks, una lista de objetos con id, deliverable y dependencies. El núcleo ordena el DAG de forma estable y rechaza ciclos, duplicados y referencias ausentes. Se admiten hasta 32 tareas, 32 elementos por lista de entrada y 512 caracteres por texto. estimate admite null o los enteros min_usd_micros y max_usd_micros. Los importes se expresan en millonésimas de dólar. Una estimación superior al límite conocido devuelve BUDGET_EXCEEDED.

## Estados y recuperación

Las altas persistidas generan logical o registered. La primera planificación parte de expected_version igual a cero. Si faltan datos se devuelve needs_input y se añaden preguntas al plan. Cuando se incorpora toda la información necesaria, se devuelve pending_review. Para completar un perfil incompleto, enviar profile en plan_project con los campos que falten y los permisos plan_project y configure_project sobre el mismo proyecto. Solo se permite completar stack, region, account_ref o budget_usd_micros cuando su valor anterior sea null. No se puede aumentar ni sustituir un presupuesto ya establecido. El cambio se confirma en la misma transacción que la nueva versión. Cada plan almacena su perfil histórico en plan.profile. La respuesta mantiene el perfil vigente en profile. Las versiones previas a esta mejora sin copia histórica se devuelven sin inventar sus valores. Aprobar, ejecutar y provisionar quedan fuera de esta interfaz. Ninguna solicitud acepta approved.

Cada mutación se consolida con su evento en la misma transacción de escritura. Cada versión se conserva y su huella incluye el perfil, el proyecto, la revisión y el plan ordenado. Los reintentos del mismo actor, proyecto, operación y clave devuelven el resultado previo con permisos vigentes. Las altas normalizan el nombre del repositorio y equiparan campos opcionales omitidos con null. Cambiar el contenido de la solicitud devuelve IDEMPOTENCY_MISMATCH. Una clave nueva sobre una versión desactualizada devuelve STALE_PLAN. Las consultas históricas no reactivan trabajos.

Se añaden lc_projects_v1, lc_plans_v1, lc_tasks_v1 y lc_events_v1 sin alterar las tablas ni la numeración de esquema de la cola. La consulta Git se realiza antes de tomar el bloqueo de escritura. Dentro de la transacción se vuelven a verificar clave y colisiones. Las colisiones entre repositorios se comparan sin distinguir mayúsculas.

## Límite del sondeo Git

El adaptador predeterminado solo hace GET a GitHub, sin credenciales ni redirecciones. Un 404 puede ocultar un repositorio privado y produce unconfirmed. Bajo ese resultado solo se permite una reserva lógica sin afirmar disponibilidad externa. No se puede registrar un repositorio existente sin obtener exists. Las redirecciones y los errores de transporte o cuota devuelven GIT_UNAVAILABLE. El futuro adaptador de aprovisionamiento deberá volver a comprobar propietario, colisiones, versión y aprobación verificable con una identidad restringida, y usar exclusivamente creación sin sobrescritura.

Las pruebas de tests/core/lifecycle.test.mjs usan respuestas de Git controladas y SQLite temporal real. No crean infraestructura, repositorios ni trabajos.
