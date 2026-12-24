# Operación ligera en DEV

[Actualización cerrada de Lightsail DEV y reversión](runbook-dev.md) para el diff completo desde el SHA desplegado hasta el objetivo aprobado.

El servidor MCP y bin/nac-ops.mjs comparten NAC_CONFIG y la cola SQLite en el mismo host. El segundo solo escucha en loopback, puerto 8788. Necesita NAC_PROJECT y NAC_WORKER_HASH (SHA-256 hexadecimal de un token aleatorio de 32 bytes en base64url). El proxy HTTPS publica únicamente POST /ops/worker y /ops/status para este proceso. Limitar los cuerpos a 20 KB. Configurar el panel estático con client.json generado fuera del repositorio (client público y domain HTTPS del proveedor), OAuth con código, PKCE y redirección exacta a la raíz. El panel requiere permisos de lectura, se actualiza cada 30 segundos y mantiene el token en memoria.

El proceso privado bin/nac-mac.mjs realiza conexiones salientes. NAC_MAC apunta al JSON privado del operador con url del worker, token, project, repo, ruta bridge y bindings por tarea. Cada binding contiene la tarea exacta, el directorio aislado, la rama y revisión, el motor, prompt local y texto esperado. Usar permisos 700 en directorios, 600 en archivos y mantener los secretos fuera del repositorio. Solo revisiones elevadas sin reintentos. Un proceso por equipo y un ejecutor por defecto. El marcador local solo sirve para bloquear el inicio o solicitar interrupción. Ningún archivo de permisos del Mac constituye una aprobación.

## Control interactivo cerrado por defecto

Mantener /ops/control fuera de Caddy hasta revisión humana. Sin activación explícita, incluso el proceso interno responde 404. No desplegar la configuración antigua de aprobación. Antes de migrar, invalidar los antiguos tokens humanos en el servidor, retirar operator.json y trasladar únicamente el token de envío a submitter.json. Mantener el panel y el cliente de envío sin permisos humanos.

Alternativa multiplataforma sin Touch ID: [aprobación WebAuthn/FIDO2](aprobacion-webauthn.md) (`NAC_APPROVAL_METHODS`). Las mismas condiciones de activación aplican: control cerrado hasta enrolamiento, ensayo físico y revisión humana.

### Requisitos pendientes antes de activar Touch ID

**Mantener `NAC_CONTROL_ENABLED` desactivado y `/ops/control` fuera de Caddy.** El PR #140 documenta estas condiciones. Fusionar el PR no autoriza la activación.

1. Preparar e instalar el [paquete firmado de presencia](presencia-macos.md) con perfil de aprovisionamiento incrustado. Verificar identidad, permisos y directorios padre antes de continuar.
2. Restringir la creación y la lectura de la clave del Secure Enclave al ejecutable autorizado mediante un [grupo de acceso del Llavero](https://developer.apple.com/documentation/security/sharing-access-to-keychain-items-among-a-collection-of-apps) exclusivo o un requisito de firma de código equivalente. Retirar cualquier clave registrada previamente sin esta restricción. Comprobar en el Mac que otro binario del mismo usuario no pueda solicitar la firma con esa clave.
3. Mostrar en un diálogo propio del ejecutable firmado la operación, el proyecto, la tarea, la plantilla completa, la rama y el SHA completo antes de pedir Touch ID. Verificar que esos datos coincidan con el contenido que se firma. Cancelar ante cualquier discrepancia. El texto de la terminal y los prefijos de hashes son insuficientes.
4. Tras aplicar esas medidas, ejecutar `enroll` y registrar presencialmente la clave pública SPKI base64 en `NAC_TOUCH_PUBLIC` por un canal administrativo independiente de los agentes. El servidor debe aceptar únicamente la clave verificada. La firma por sí sola no acredita el origen de la clave. Impedir que el worker, el usuario de los agentes o su identidad AWS cambien el registro. Ante un cambio biométrico, retirar la clave anterior y repetir el registro.
5. Probar en hardware la confirmación y cancelación de cada operación, el rechazo de otra clave y la revocación sin reutilizar firmas. Registrar la evidencia sin secretos y obtener revisión humana antes de activar o publicar la ruta.

### Configuración posterior a la validación

En el servidor configurar NAC_TOUCH_ACTOR como único aprobador dedicado, ausente de clients. NAC_TOUCH_BINDINGS es un objeto JSON con el digest de cada binding revisado por el operador, indexado por tarea. Definir NAC_CONTROL_ENABLED=1 únicamente tras la revisión y las pruebas físicas. Las credenciales de trabajador, cookies y tokens opacos no habilitan control. Cada firma cubre dominio, proyecto, trabajo, operación, tarea, política, plantilla, hora y evidencia. Ventana de 60 segundos e idempotencia por contenido. El acceso a la clave requiere Touch ID por uso. Comprobar el texto del aviso nativo antes de tocar el sensor.

Con NAC_MAC configurada, utilizar node bin/nac-control.mjs seguido de la operación e identificador.

- submit ID_TAREA solicita una revisión sin aprobarla.
- approve ID_TRABAJO muestra la plantilla y solicita una firma. El marcador local dura 15 minutos. El resultado se guarda en used/ID_TRABAJO/review.txt.
- attest ID_TRABAJO requiere revisar la respuesta y confirmar con otra firma su huella vinculada al trabajo y a la revisión. El servidor contrasta la huella con la recibida del worker y la registra en la auditoría. La confirmación debe llegar antes del vencimiento del trabajo. Configurar un plazo superior a 125 segundos. El Mac reserva los últimos 65 segundos para enviar el resultado y confirmarlo. Si no se confirma a tiempo, la revisión falla. La aceptación de una respuesta del worker no garantiza su corrección técnica. La firma acredita aceptación humana de esa respuesta, sin probar qué proveedor la generó.
- revoke ID_TRABAJO firma la revocación y solicita cancelación. La interrupción del transporte no demuestra la terminación del proveedor. Revisar la evidencia antes de resolver outcome_unknown.

El límite de llamadas se aplica antes de iniciar. Los indicadores del panel son umbrales de llamadas en la ventana del proyecto. Los valores ausentes de tokens y coste se muestran como desconocidos. Si se exigen límites estrictos de tokens o dinero y el adaptador no puede garantizarlos, el núcleo bloquea la ejecución. Los trabajos ya registrados para la misma política no se duplican.

## GitHub

El worker consulta hasta 50 issues y 50 PR abiertos cada diez minutos mediante gh. El panel muestra la última sincronización. Desde un clon de confianza con Git moderno y gh autenticado, ejecutar node bin/nac-conflicts.mjs PROPIETARIO/REPO para consultar o añadir el número de PR para analizar una propuesta contra main.

Solo se admiten PR abiertos del mismo repositorio. Se contrastan ambos SHA en GitHub. Ante conflicto textual, se admiten únicamente objetos JSON canónicos con cambios independientes por clave de primer nivel. Los archivos de dependencias npm, borrados incompatibles, cambios en una misma clave y formatos ambiguos requieren revisión manual. El resultado es una rama local nueva con el contenido reconciliado y un único padre en la base. Revisar el diff completo, repetir la comprobación si cambia algún SHA y ejecutar las pruebas del proyecto antes de publicar. No hay publicación automática, modificación de la rama del autor ni fusión en main.
