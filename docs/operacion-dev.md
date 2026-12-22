# Operación ligera en DEV

El servidor MCP y bin/nac-ops.mjs comparten NAC_CONFIG y la cola SQLite en el mismo host. El segundo solo escucha en loopback, puerto 8788. Necesita NAC_PROJECT y NAC_WORKER_HASH (SHA-256 hexadecimal de un token aleatorio de 32 bytes en base64url). El proxy HTTPS publica únicamente POST /ops/worker, /ops/control y /ops/status para este proceso. Limitar los cuerpos a 20 KB. Configurar el panel estático con client.json generado fuera del repositorio (client público y domain HTTPS del proveedor), OAuth con código, PKCE y redirección exacta a la raíz. El panel requiere permisos de lectura, se actualiza cada 30 segundos y mantiene el token en memoria.

El proceso privado bin/nac-mac.mjs realiza conexiones salientes. NAC_MAC apunta al JSON privado del operador con url del worker, token, project, repo, ruta bridge y bindings por tarea. Cada binding contiene la tarea exacta, el directorio aislado, la rama y revisión, el motor, prompt local y texto esperado. Usar permisos 700 en directorios, 600 en archivos y mantener los secretos fuera del repositorio. Solo revisiones elevadas sin reintentos. Un proceso por equipo y un ejecutor por defecto. El usuario del sistema operativo es la frontera de confianza. No compartir su sesión con procesos no confiables.

## Control local

Con NAC_MAC configurada, utilizar desde la instalación privada los siguientes comandos. El archivo vecino operator.json contiene credenciales distintas para submitter y human. La interfaz del operador requiere macOS.

- node bin/nac-control.mjs submit ID_TAREA solicita una revisión.
- node bin/nac-control.mjs approve ID_TRABAJO muestra la plantilla y solicita confirmación humana. El permiso de inicio dura 15 minutos. El resultado privado se guarda en used/ID_TRABAJO/review.txt.
- node bin/nac-control.mjs revoke ID_TRABAJO revoca el permiso y solicita cancelación. El worker observa el permiso cada medio segundo. La interrupción del transporte no demuestra la terminación del proveedor. Ante pérdida de respuesta, revisar el proceso y la evidencia antes de resolver outcome_unknown. Nunca reintentar a ciegas.

El límite de llamadas se aplica antes de iniciar. Los indicadores del panel son umbrales de llamadas en la ventana del proyecto. Los valores ausentes de tokens y coste se muestran como desconocidos. Si se exigen límites estrictos de tokens o dinero y el adaptador no puede garantizarlos, el núcleo bloquea la ejecución. Los trabajos ya registrados para la misma política no se duplican.

## GitHub

El worker consulta hasta 50 issues y 50 PR abiertos cada diez minutos mediante gh. El panel muestra la última sincronización. Desde un clon de confianza con Git moderno y gh autenticado, ejecutar node bin/nac-conflicts.mjs PROPIETARIO/REPO para consultar o añadir el número de PR para analizar una propuesta contra main.

Solo se admiten PR abiertos del mismo repositorio. Se contrastan ambos SHA en GitHub. Ante conflicto textual, se admiten únicamente objetos JSON canónicos con cambios independientes por clave de primer nivel. Los archivos de dependencias npm, borrados incompatibles, cambios en una misma clave y formatos ambiguos requieren revisión manual. El resultado es una rama local nueva con el contenido reconciliado y un único padre en la base. Revisar el diff completo, repetir la comprobación si cambia algún SHA y ejecutar las pruebas del proyecto antes de publicar. No hay publicación automática, modificación de la rama del autor ni fusión en main.
