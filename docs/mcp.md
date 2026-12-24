# Servidor MCP de Novus AI Coordinator (contrato v1)

Parte A del issue #131. El servidor expone el núcleo (`core/`, ver [core.md](core.md)) a clientes MCP remotos con autenticación y autorización por cliente. **No ejecuta motores**: solo registra y consulta trabajos. La ejecución la hace el worker del núcleo con el mismo `dbPath`.

## Qué está probado y qué no

| Verificación | Estado |
|---|---|
| Pruebas automáticas con cliente MCP del SDK sobre HTTP real (`tests/server/`) | 16 de 16 |
| Servidor real (`bin/nac-server.mjs`) con config privada, consultado con **MCP Inspector CLI** (cliente estándar independiente): `tools/list`, `list_projects`, `list_tasks`, rechazo sin token y `FORBIDDEN` sin permiso | Validado en local (127.0.0.1) |
| Conexión de lectura desde **ChatGPT** | Validada en DEV (#131, `NAC_CHATGPT_CONECTADO`) |
| Perfil de envío separado por `client_id` (ver abajo) | Probado con dobles locales; no activado en DEV |
| Conexión desde Claude Code / Claude Desktop | Procedimiento documentado, no ejecutado en este PR |
| Ejecución real hasta PR desde un cliente MCP | Pendiente: depende del worker de Codex (#132) en un entorno autorizado |

## Transporte

- Streamable HTTP **sin sesión**: `POST /mcp`, respuestas JSON. `GET`/`DELETE` devuelven 405. No hay SSE ni estado en memoria entre peticiones; el estado vive en SQLite del núcleo.
- Escucha en `127.0.0.1` por defecto. Un host no loopback exige `allowNonLoopback: true` y debe publicarse tras un proxy o túnel con TLS.
- Controles, en este orden: `Host` en allowlist (anti DNS rebinding) → ruta/método → `Origin` en allowlist si viene → autenticación (con bloqueo por IP tras fallos) → rate limit por cliente → cuerpo ≤ `maxBodyBytes` → JSON válido → esquema estricto de la herramienta.
- `GET /healthz` sin autenticación (solo `{ok:true}`). Metadata RFC 9728 en `GET /.well-known/oauth-protected-resource/mcp` (la que anuncia el 401) y en la raíz `/.well-known/oauth-protected-resource`, si hay bloque `oauth`.

## Autenticación y autorización

- **Token opaco** (`auth.type: "token"`): para clientes que permiten cabeceras (Claude Code, Inspector, scripts). El servidor solo guarda su SHA-256; compara en tiempo constante. Generar con `npm run hash-token`.
- **OAuth 2.1 / JWT** (`auth.type: "oauth"`): valida firma con el JWKS del emisor, `iss`, `aud`, `exp`, algoritmo permitido y, si se configura, `scope`. El `sub` debe coincidir con un cliente de la config; si el cliente fija `auth.clientId`, también el `client_id` del token (o `azp`). Ante 401 el servidor responde `WWW-Authenticate` con `resource_metadata` para que el cliente descubra el servidor de autorización.
- El actor `{id, human, grants, tasks}` sale **solo** de la configuración privada; nunca de argumentos ni de claims distintos de `sub` y `client_id`. Los permisos son por proyecto y operación, y se deniega por defecto.
- **Perfiles por conector.** Una misma persona puede tener un perfil de lectura genérico (`subject` sin `clientId`) y un perfil de envío ligado a un `clientId` concreto, que corresponde a un conector OAuth separado. Un token de ese `client_id` usa solo el perfil de envío; cualquier otro usa el de lectura. Un perfil OAuth con operaciones de escritura **debe** fijar `clientId` y `tasks` para cada proyecto donde escribe; la config lo rechaza en caso contrario. Para el piloto, usar además un sujeto distinto del lector (`docs/piloto-web.md`).
- **Alcance por tarea** (`tasks`, opcional): `{ "<proyecto>": ["<tarea>"] }` limita `submit_job`, `list_tasks` y `create_task` a esas tareas. Una tarea fuera del alcance responde `FORBIDDEN` antes de llegar al núcleo; en `create_task` el núcleo de ciclo de vida lo vuelve a comprobar, también ante una repetición idempotente.
- Cada cliente solo ve los proyectos en los que tiene algún permiso; un proyecto ajeno o inexistente responde `FORBIDDEN` sin distinguirlos.
- `tools/list` solo anuncia las herramientas que el cliente puede usar en al menos un proyecto: un lector no ve `submit_job` ni `cancel_job`. La autorización por proyecto se sigue comprobando en cada llamada.

## Herramientas (contrato v1)

Mismos nombres y campos que las operaciones del núcleo. Esquemas estrictos: cualquier campo extra (`command`, `prompt`, rutas, modelos…) se rechaza, y los identificadores solo admiten `[a-zA-Z0-9][a-zA-Z0-9_.:@-]{0,127}`.

| Herramienta | Tipo | Entrada | Respuesta |
|---|---|---|---|
| `list_projects` | lectura | — | `{projects}` |
| `list_tasks` | lectura (del servidor) | `project` | `{tasks:[{task_id,kind,risk,dependencies}]}` |
| `list_jobs` | lectura | `project` | `{jobs}` (últimos 100) |
| `get_job` | lectura | `project, job_id` | job |
| `get_job_evidence` | lectura | `project, job_id` | `{events}` |
| `get_usage` | lectura | `project, job_id` | `{usage}` |
| `submit_job` | acción | `project, task_id, idempotency_key` | job (`queued` o `pending_approval`) |
| `cancel_job` | acción | `project, job_id, idempotency_key` | job |

Errores: `isError: true` con `{"error": "<CODIGO>"}` (códigos estables de `CoordinatorError`; cualquier fallo interno es `INTERNAL` sin detalle).

Logs (JSON por stderr): solo códigos estables (`CoordinatorError`, `ERR_*` de Node o la clase del error). Nunca se registra el mensaje de un error interno, porque puede contener datos de la petición o de la configuración.

**No se exponen** `approve_job`, `revoke_job`, `resolve_job` ni la conciliación de publicaciones (ReleaseGuard). Por MCP actúa un modelo con la credencial de una persona; SECURITY.md exige aprobación humana verificable y que ninguna IA se autoapruebe. Las aprobaciones se harán por un canal con identidad humana verificada (pendiente de diseño con Codex).

## Ciclo de vida de proyectos (contrato v2, #142 P1)

Con una sección `lifecycle` en la configuración privada, el servidor expone además `create_project`, `register_project`, `plan_project`, `get_project_status`, `create_task` y `estimate_cost` del contrato v2 (`contract/mcp-v2.mjs`). Cada una se traduce al núcleo `core/lifecycle.mjs`, y la respuesta se valida contra el contrato antes de entregarla.

```json
"lifecycle": { "owners": { "<proyecto>": ["<propietario-github>"] } }
```

- `owners` es la fuente de confianza de los propietarios de GitHub permitidos por proyecto; nunca sale de la petición.
- Los grants de ciclo de vida solo se aceptan sobre proyectos de `lifecycle.owners`, y los del coordinador solo sobre `projects`.
- `configure_project` no es una herramienta: con `plan_project`, permite completar el perfil (`profile`). Se exige porque la petición trae `profile`, nunca por un indicador del cliente.
- Crear es una reserva lógica: no crea repositorios. Un 404 de GitHub se informa como `unconfirmed`, y registrar exige `exists`.
- Planificar devuelve `needs_input` (con preguntas) o `pending_review`; nunca aprueba, ejecuta ni aprovisiona. Las respuestas llevan `execution_authorized: false`.
- `create_task` materializa una tarea del plan vigente en `pending_review`; no encola trabajos (eso es `submit_job`) y las tareas creadas aún no son ejecutables ni aparecen en `list_tasks` ([ADR 0004](adr/0004-create-task-estimate-cost.md)). Es escritura: en OAuth exige `clientId`, y si el perfil fija `tasks`, solo esas.
- `estimate_cost` es de lectura y determinista: rango del plan, presupuesto y consumo medido (hoy `unknown`). Sin datos responde `null`/`unknown`.
- Una respuesta del núcleo que no cumple el contrato se devuelve como `INTERNAL`, sin datos parciales.

## Instalación local

```bash
npm ci
npm run hash-token            # muestra un token y su SHA-256; guarda el token donde lo use el cliente
mkdir -p ~/.config/nac && chmod 700 ~/.config/nac
cp config/server.example.json ~/.config/nac/server.json && chmod 600 ~/.config/nac/server.json
# Edita: dbPath (directorio privado 0700), allowedHosts, clients (sha256 y grants) y projects.
NAC_CONFIG=$HOME/.config/nac/server.json npm start
```

El servidor rechaza arrancar si la config es legible por grupo u otros, si no pertenece al usuario, si `dbPath` no es absoluta, si un grant nombra una operación o proyecto desconocido, o si un hash no es SHA-256.

Comprobación con un cliente estándar:

```bash
npx @modelcontextprotocol/inspector --cli http://127.0.0.1:8787/mcp --transport http \
  --header "Authorization: Bearer $(cat ~/.config/nac/<cliente>.token)" --method tools/list
```

Claude Code (local):

```bash
claude mcp add --transport http nac http://127.0.0.1:8787/mcp --header "Authorization: Bearer <token>"
```

## Conexión remota para ChatGPT (preparada, no validada)

ChatGPT se conecta a servidores MCP remotos por HTTPS público y no a `localhost`. Requisitos:

1. **URL HTTPS pública** delante del servidor: túnel saliente (p. ej. Cloudflare Tunnel) o proxy con TLS. El ordenador local no debe abrir puertos. Añadir el dominio a `allowedHosts` y fijar `publicUrl`.
2. **Servidor de autorización OAuth** que emita JWT con `aud` = `https://<dominio>/mcp` y el `scope` configurado, y que soporte el flujo de registro de cliente que exija ChatGPT. Hay que verificarlo en la documentación vigente de ChatGPT antes de elegir proveedor. El servidor MCP ya publica la metadata RFC 9728 y valida los JWT.
3. Un cliente `oauth` en la config con el `sub` de la persona y permisos mínimos (lectura primero). Para envíos, un **segundo conector** con su propio cliente OAuth y un perfil `{subject, clientId}` que solo concede `submit_job` en un proyecto y una tarea (ver `config/server.example.json`). El conector de lectura no cambia.
   Añadir `https://chatgpt.com` a `http.allowedOrigins`: si ChatGPT envía la cabecera `Origin`, el servidor la rechaza con 403 cuando no está en la lista, y ChatGPT solo muestra "error de conexión".
4. Validar desde ChatGPT: listar herramientas, `list_projects` y un `FORBIDDEN` esperado. Hasta entonces la compatibilidad con ChatGPT **no se afirma**.

No exponer nunca el servidor sin autenticación ni publicar el puerto local directamente.

## Retirada

Detener el proceso (`SIGTERM` cierra HTTP y SQLite), revocar los tokens quitando su hash de la config y retirar el cliente del servidor de autorización. El estado de trabajos permanece en SQLite del núcleo.
