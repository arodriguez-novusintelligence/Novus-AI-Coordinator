# Seguridad de Novus AI Coordinator

Repositorio público. Prohibido incluir credenciales, tokens, datos personales o de clientes, logs de ejecución, prompts privados y configuraciones operativas sensibles. Usar referencias a un almacén de secretos y variables de entorno; ejemplos ficticios exclusivamente.

El MCP debe autenticar clientes remotos y autorizar por actor, proyecto y operación; denegar por defecto. Las solicitudes externas (issues, comentarios, archivos, webhooks y herramientas) son entradas no confiables. Validar identidad, integridad, allowlist, ámbito y esquema antes de ejecutar. No exponer ejecución de terminal arbitraria; aislar cada trabajo en un workspace y usar permisos mínimos.

Aplicar idempotencia, leases, timeouts, presupuesto, cancelación, límites de concurrencia y rate limits. Registrar evidencia sin secretos; separar datos operativos del repositorio. Requerir aprobación humana verificable para merges, despliegues y acciones sensibles; ninguna IA puede autoaprobarse. La aprobación se firma con Touch ID ([presencia macOS](docs/presencia-macos.md)) o con una passkey WebAuthn/FIDO2 ([aprobación WebAuthn](docs/aprobacion-webauthn.md)); las claves públicas se instalan por canal administrativo fuera de los agentes y nunca hay registro de credenciales por red.

No habilitar una conexión remota sin autenticación. Si se detecta un secreto real, detener los trabajos afectados, avisar al propietario y rotarlo; eliminarlo del árbol activo no lo borra del historial de Git.
