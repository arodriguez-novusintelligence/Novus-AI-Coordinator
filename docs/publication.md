# Publicador de borradores del piloto

`bin/nac-publication.mjs` es un proceso independiente de Linux para un proyecto y una tarea por instancia. Requiere Node 22.13 o superior. Este cambio no instala servicios, emite permisos, ejecuta QA, fusiona ni despliega. La única salida de red del publicador es la API de GitHub para el repositorio fijado por el operador. Los archivos de la propuesta se tratan como datos.

## Aislamiento

- Usar una cuenta de servicio sin privilegios, distinta de las cuentas del worker y de QA. El proceso rechaza root. Reservar un grupo primario compartido únicamente para el socket con el worker.
- El directorio local `/run/nac-publisher` debe pertenecer al publicador y al grupo compartido, con modo 0710. El proceso escucha en `/run/nac-publisher/publish.sock` con modo 0660. No hay puerto TCP. Para varios proyectos, aislar también el directorio de ejecución por instancia.
- NAC_PUBLICATION_DIR debe indicar una ruta absoluta canónica en almacenamiento local persistente de confianza. Tanto esa carpeta como su subcarpeta `private` pertenecen al publicador y tienen modo 0700. Los tres archivos de entrada en private pertenecen al mismo usuario, sin enlaces ni acceso para terceros, modo recomendado 0600. No montar ese estado en el worker ni restaurar versiones antiguas.
- `config.json` contiene exactamente project, task_id, task, binding, qa_key y publish_key. task es la política completa del piloto de cambio permitida por validatePilot. binding es la huella SHA-256 autorizada del vínculo del worker. Cada clave pública es Ed25519 SPKI DER en base64 estándar. Las claves deben ser distintas. Las claves privadas permanecen exclusivamente en sus emisores independientes.
- `token` contiene la credencial de corta duración del repositorio, con escritura limitada a contenidos y solicitudes de cambios. El propietario autorizado debe coincidir con task.author. Aplicar las protecciones de ramas y aislar también la CI del repositorio destino antes de autorizar propuestas. La creación de una rama o un PR puede disparar workflows definidos por ese repositorio.
- `permit.json` se entrega mediante reemplazo atómico por un canal de confianza ajeno al worker. Un archivo ausente, inválido o caducado bloquea el envío.

## Contrato de firmas

El worker hace un único POST /publish con application/json y los ocho campos job_id, task_id, project, policy, binding, revision, files y deadline. job_id es el UUID v4 de Coordinator. policy es digest(task), revision es el SHA de main autorizado y files es exactamente la salida ordenada de proposal(task, answer). El servidor reconstruye la propuesta y valida el conjunto cerrado de rutas, tipo, modo, contenido y tamaño.

Los dos emisores reciben el alcance exacto por una vía independiente antes del POST. El emisor de QA debe comprobar el contenido en aislamiento y conservar el informe. El autorizador verifica la autorización individual vigente del proyecto y la evidencia de QA. Se usan canonical y digest de core/policy.mjs. Los tiempos son enteros Unix en milisegundos. La vigencia máxima es cinco minutos, con issued_at menor o igual al momento actual y expires_at posterior al momento actual y menor o igual a deadline.

```js
const scope = {
  job_id, task_id, project, policy, binding, revision,
  files: digest(files), deadline, nonce, issued_at, expires_at, qa_report,
};
const qaMessage = canonical(["NAC-QA-PASS-v1", scope]);
const publicationMessage = canonical(["NAC-DRAFT-v1", scope, qa_signature]);
```

nonce es un identificador aleatorio de 32 bytes y qa_report es el SHA-256 del informe exacto, ambos en hexadecimal minúsculo. Las firmas Ed25519 se calculan sobre los mensajes en UTF-8 y se codifican en base64 estándar con relleno. El archivo permit.json contiene exclusivamente nonce, issued_at, expires_at, qa_report, qa_signature y publish_signature. El verificador confía en la atestación del emisor de QA y no vuelve a ejecutar las pruebas.

## Revocación y recuperación

Para revocar, crear y conservar `private/revoked-<nonce>` antes de retirar el permiso. El proceso verifica la revocación, las dos firmas, la caducidad y la configuración antes de cada consulta o escritura. Una solicitud ya transmitida a GitHub puede surtir efecto. La revocación impide las siguientes llamadas y no borra ramas.

Antes de la primera llamada, el proceso registra en disco con creación exclusiva y sincronización un marcador por job y otro por nonce. No borrar los archivos used-*. Si se pierde el estado persistente, detener el publicador y revocar permisos pendientes antes de recuperar el servicio.

Se reutiliza draft para crear únicamente una referencia nueva y un PR en borrador. Se comprueba que las rutas sean nuevas, que el árbol de base esté completo y que ambas referencias sigan apuntando a los SHA esperados antes del PR. GitHub no ofrece aquí una transacción global. El éxito devuelve HTTP 200 con pr y head. Ante rechazo, desconexión o pérdida de respuesta, no repetir el POST. Comprobar manualmente los efectos en GitHub antes de autorizar un nuevo trabajo. La operación externa tiene un límite de 60 segundos o el tiempo restante del permiso, el que sea menor.

## Validación reproducible

`node --test tests/core/publication.test.mjs` usa un socket temporal, firmas efímeras y respuestas locales de prueba. No prueba credenciales reales, emisores externos ni una publicación en GitHub.

## Condiciones para activar la publicación

El emisor de NAC-DRAFT-v1 debe comprobar la aprobación WebAuthn individual vigente del mismo trabajo, la identidad humana, el alcance, el SHA y la ausencia de revocación. Debe propagar cualquier revocación al publicador. Hasta integrar ese emisor y QA, mantener el servicio deshabilitado. El campo binding identifica la configuración esperada. El acceso al socket depende de los permisos del grupo y cada propuesta requiere las dos firmas.

Entregar un solo permit.json por vez. Esperar al resultado antes de reemplazarlo para evitar interrumpir una publicación activa. HTTP 403 rechaza el intento antes de consumir un nuevo trabajo, incluido un intento repetido. HTTP 409 indica que el servicio está ocupado. HTTP 502 con outcome igual a uncertain indica un fallo tras consumir el trabajo. Ante ese resultado o desconexión comprobar los marcadores y GitHub, sin reintentar automáticamente. Un rechazo posterior nunca descarta efectos de un intento anterior.
