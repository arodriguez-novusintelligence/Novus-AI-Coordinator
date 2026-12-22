# Piloto de cambios web

## Registro y visibilidad

El catálogo del MCP se define en la configuración privada. El lector conserva sus seis operaciones. Añadir un proyecto a sus grants de lectura permite consultarlo sin registrar un worker. El servidor de operaciones usa el mismo catálogo cuando se despliega esta versión. Los despliegues con una versión anterior de operaciones pueden mantener una copia privada reducida al proyecto original mientras el secundario sea exclusivamente de lectura.

Antes de habilitar envíos, consultar list_projects, list_tasks y list_jobs desde la sesión real de ChatGPT. Comprobar que el lector no ve submit_job. Verificar los permisos del servidor MCP y del servicio de operaciones en conjunto. La llamada real del piloto en DEV debe partir de un cliente OAuth separado y limitado a submit_job sobre un solo proyecto con una sola tarea. Identificar al cliente con un sujeto distinto y comprobar la audiencia, el alcance y la caducidad. La CLI local rechaza el envío de tareas de cambio.

## Separación de los workers

El perfil principal conserva las variables de [operación DEV](operacion-dev.md). NAC_EXTRA_WORKERS contiene un objeto JSON privado indexado por proyecto. Cada entrada define hash de autenticación propio, bindings por tarea, pin de la clave pública, actorId y allowChanges desactivado hasta superar los controles de seguridad. Las solicitudes con X-NAC-Project seleccionan proyecto. Se comprueba su credencial antes de entregar una oferta. El panel sin cabecera conserva el proyecto principal. Cada worker utiliza un directorio privado, NAC_MAC y credencial diferentes. La concurrencia global sigue siendo uno y el presupuesto se calcula por proyecto.

El proyecto de escritura requiere un único cambio elevado, rama codex dedicada, main como base, SHA completo, tres archivos nuevos y un intento sin reintentos. Reservar las rutas exactas para el componente de la demo, su contenido y la prueba. Configurar como máximo una llamada por ventana, una solicitud pendiente y un plazo de entre cinco y diez minutos. Una llamada no equivale a un coste fijo. Si la operación requiere un límite monetario estricto, mantener el bloqueo del núcleo cuando falte medición exigible.

## Requisitos para autorizar

1. Cumplir todos los requisitos físicos y de aislamiento de la guía de Touch ID. Verificar en un entorno controlado la revocación antes y durante el trabajo. Mantener el control cerrado hasta completar esos pasos y obtener autorización humana.
2. Fijar en el servidor las huellas de las plantillas revisadas. Configurar un worktree limpio con la misma revisión y el mismo remoto. Reservar la rama y comprobar que sigue libre. Si main cambia, revisar el alcance y volver a autorizar la nueva revisión.
3. Separar las identidades de agente y publicador. El motor solo propone un objeto JSON con contenido por ruta y se invoca en lectura. El proceso de publicación necesita una credencial temporal NAC_PR_TOKEN limitada al repositorio, para contenido y PR. No delegar credenciales de despliegue. Verificar que la identidad del motor no puede leer secretos del publicador ni del operador. Bloquear la activación cuando compartan acceso a esas credenciales.
4. Probar macOS y la versión local de Node con la revisión de base. La instalación de dependencias usa el lockfile de la base sin scripts. El lint, build y test específico se ejecutan sin red en una copia temporal con sandbox-exec. Un fallo de aislamiento debe detener la publicación. Revisar la vista previa en un origen local aislado y sin sesión autenticada. No servir archivos del directorio privado del worker.
5. Habilitar únicamente tras esos controles los permisos explícitos de cambios del proyecto y la plantilla. La aprobación firmada se solicita por trabajo. Confirmar que no hay lanzamientos desde el lector.

## Evidencia y recuperación

El publicador crea una referencia nueva y un PR en borrador. Nunca actualiza una referencia existente. Tras la apertura, revisar el diff completo, esperar el workflow de validación del PR, inspeccionar la preview generada en used/ID_TRABAJO/preview y solicitar revisión cruzada. Confirmar la evidencia con attest solo tras verificar el PR y el SHA. El servidor comprueba desde la API pública de GitHub el autor, la base, la rama, el número de commits, los archivos, el SHA y el resultado del workflow. Requiere un repositorio público y cuota disponible de la API. Se consultan hasta diez veces los resultados de CI. Se exige verify en verde y deploy y deploy-prod omitidos, en una ejecución pull_request del SHA y rama del piloto. Solo se admite el workflow revisado en la base fijada. La finalización del trabajo no aprueba una fusión.

Si vence el plazo antes de concluir la validación, no repetir la llamada automáticamente. Revisar la cola, la rama remota y los PR incluso si no llegó la respuesta. El trabajo puede haber creado una rama o un borrador antes del fallo. Ante outcome_unknown aplicar la comprobación de terminación descrita en la guía de operación. Nunca usar un envío manual para sustituir la llamada de ChatGPT.

## Comprobación previa sin ejecución

Para contrastar las huellas antes de la activación, definir NAC_PROBES solo en operaciones como objeto privado por proyecto con hash de un token aleatorio exclusivo y binding con la huella de la plantilla local. El proyecto debe carecer de worker, aprobadores y permisos de escritura. Usar NAC_MAC con el token de diagnóstico, allowChanges en false y la plantilla que se quiere comprobar. Ejecutar node bin/nac-mac.mjs --probe sin credencial de publicación. La sonda autenticada compara la política y la plantilla. No consulta la cola, registra latidos ni acredita permisos o disponibilidad de ejecución. Retirar NAC_PROBES y desechar su credencial antes de configurar un worker con identidad nueva. Cualquier cambio de plantilla requiere repetir la comprobación.
