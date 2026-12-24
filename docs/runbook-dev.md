# Lightsail DEV · actualización con ejecución cerrada

**Tarea 21 bloqueada.** Procedimiento futuro para el Lightsail existente. Base revisada de main
`b85fc1efb833a6a292c0a1e795f2e2751daa8a48`. Revisar el diff completo desde el SHA desplegado en DEV hasta ese objetivo (incluidos #150, #155, #156, #157, #158, #160 y demás cambios que entren en el intervalo)
y arrancar únicamente los servicios existentes de MCP y operaciones detrás de Caddy.
Quedan fuera D08, PROD, envíos, motores, publicación, enrolamiento y cambios en consumidores.

## Qué requiere una persona

1. Un administrador confirma la instancia y obtiene acceso SSH o consola con sudo y una segunda vía de recuperación. Verifica la identidad del host por canal independiente. Sin ese acceso, parar aquí.
2. Antes de modificar DEV, obtener y conservar la aprobación humana verificable de [SECURITY.md](../SECURITY.md) para ambos SHA completos, todo el diff inventariado, destino, ventana, parada de sondeos, cambios privados y reversión. La primera aprobación exige Touch ID ya acreditado por canal independiente. La passkey del paso 4 solo se podrá enrolar después del despliegue y no puede autorizarlo retroactivamente. Si falta ese mecanismo, seguir bloqueado. Ni un PR ni el propio despliegue sirven de autorización.
3. El administrador custodia copias, instala los ficheros privados, valida permisos, rota la credencial del relay al cambiar de identidad y acepta o revierte la actualización según las comprobaciones siguientes. Registrar en privado responsable, instante, SHA previo y nuevo, verificaciones y tiempos. Publicar solo resultados saneados.
4. **Otra ventana y autorización** para que el titular enrole físicamente la passkey, compruebe el origen y verifique la credencial fuera de los agentes. Seguir [enrolamiento y revocación](aprobacion-webauthn.md). Probar aprobación, cancelación, caducidad, reutilización y revocación en dos plataformas. Retirar la ruta y la variable temporales. Revisar antes de habilitar control.
5. **Otra decisión humana** para asignar cuenta de API, modelo, cuota y presupuesto, entregar al worker solo `OPENAI_API_KEY` o `ANTHROPIC_API_KEY` mediante gestor de secretos y autorizar el relevo por proyecto. Para publicar hacen falta además la identidad GitHub limitada, QA aislada, emisores independientes y permisos firmados por propuesta. Aprobar cada trabajo y atestar cada resultado por separado. Sin estas garantías mantener los servicios cerrados.

## Preparación fuera de DEV

Antes de solicitar la aprobación del paso 2, obtener del inventario de solo lectura el SHA completo realmente desplegado en DEV y asignarlo a `previo`. Si falta o no coincide con el código instalado, parar. En un clon limpio de confianza con Node ≥22.13 y npm, comprobar la revisión y preparar el archivo.
Si main ha cambiado, detenerse y revisar el nuevo diff antes de pedir otra aprobación.

```sh
set -eu
sha=b85fc1efb833a6a292c0a1e795f2e2751daa8a48
git fetch origin main
test "$(git rev-parse origin/main)" = "$sha"
test "$(git rev-parse HEAD)" = "$sha"
test -z "$(git status --porcelain)"
test "$(git rev-parse --verify "${previo:?}^{commit}")" = "$previo"
git merge-base --is-ancestor "$previo" "$sha"
git log --merges --oneline "$previo..$sha"
git diff --stat "$previo" "$sha"
git diff "$previo" "$sha"
npm ci --ignore-scripts
npm run check
npm test
git archive --format=tar -o "../nac-$sha.tar" "$sha" bin core server contract dashboard package.json package-lock.json
shasum -a 256 "../nac-$sha.tar"
```

En el checkout **de este runbook** (las herramientas siguientes son posteriores al SHA objetivo),
validar sin red la [plantilla ficticia](../config/cloud-disabled.example.json).

```sh
node bin/nac-check-disabled.mjs < config/cloud-disabled.example.json
node --test tests/core/check-disabled.test.mjs
```

Revisar también los cambios sin merge. Si cambia cualquiera de los SHA, repetir inventario y aprobación.
El verificador devuelve 0 si se cumple el cierre y 1 ante rechazo. Sin argumentos exige el marcador
del token y la ruta de ejemplo. Admite caducidad cero. Para una futura configuración privada
desactivada, el custodio puede ejecutar localmente `node bin/nac-check-disabled.mjs --cloud < /etc/nac-cloud/cloud.json`
desde el checkout revisado, sin trazas ni copias al repositorio. Comprueba formato del token,
ruta absoluta normalizada, política de revisión, modelo y bloqueos. No autentica la credencial,
accede al estado ni verifica permisos, host, systemd, Caddy o disponibilidad del modelo.
No provisionar credenciales en este corte.

## Inventario y parada autorizada

Los nombres `nac-server`, `nac-ops`, `nac-cloud` y `nac-publisher` y rutas de abajo son
convenciones del procedimiento. Mapearlos a las unidades y rutas existentes antes de operar.
No crear duplicados. Si faltan servicios base o no se puede aislar su estado, parar.

1. En Linux comprobar `node -v`, `command -v node`, `systemctl --version`, `caddy version`, `timedatectl status`, `df -h`, `free -h` y `ss -lntp`. Exigir Node ≥22.13 y la misma versión mayor que en preparación, también en el ejecutable de las unidades. Exigir reloj sincronizado, disco para dos versiones y copia, memoria medida suficiente, SQLite local persistente, HTTPS válido y puertos 8787/8788 solo en loopback. Revisar firewall y salida por uid, denegar metadatos de instancia y acceso de agentes a administración. Verificar la salud de partida como abajo.
2. Inspeccionar en privado `systemctl cat` de las unidades, sus drop-ins, EnvironmentFile, timers, sockets, supervisor anterior, rutas reales, uid, grupos, OAuth y Caddyfile. No volcar valores en tickets. Reconfirmar el SHA desplegado contra `previo` antes de la parada. Anotar destino de `readlink -f /opt/nac/current`. Este procedimiento presupone un enlace administrado por root. Si la instalación difiere, acordar primero la adaptación y su reversión.
3. Poner en mantenimiento el tráfico de escritura y parar el sondeo previo incluido el Mac. Comprobar cola, leases y ausencia de trabajos activos, pendientes o inciertos mediante el cliente autenticado. Si hay alguno, detener la migración y reconciliar. Mantener el acceso de mantenimiento hasta aceptar la versión.
4. Parar `systemctl stop nac-ops nac-server`. Con todos los escritores detenidos, guardar en almacenamiento cifrado restringido la versión anterior, configuración, panel, Caddyfile, unidades y estado completo (SQLite y sus ficheros WAL/SHM si existen, contadores y auditoría incluidos). Verificar restauración en copia aislada y `PRAGMA integrity_check` igual a `ok`. Conservar el original.

## Identidades y ficheros privados

Conservar la cuenta de servicio existente de MCP y ops (aquí `nac`). Ambos necesitan el
mismo `NAC_CONFIG` y escritura en el directorio de SQLite. Usuarios de sistema sin login,
sin sudo, sin home interactivo. Código y unidades de root sin escritura para servicios.
Directorios privados canónicos 0700, ficheros 0600 del lector indicado, sin enlaces.
Montar la configuración de solo lectura para los procesos. Estado cifrado persistente.

| Usuario | Rutas y límites |
|---|---|
| nac | `/etc/nac/server.json` y estado `/var/lib/nac`. Caddy solo accede al panel público y a loopback. |
| nac-cloud | `/etc/nac-cloud/cloud.json` y escritura solo en `/var/lib/nac-cloud`. Sin cola, control, GitHub autenticado ni AWS. |
| nac-publisher | UID distinto de nac, worker y QA. `/var/lib/nac-publisher` y `private` debajo, ambos 0700. Padres seguros de root. Sin acceso del worker. |
| nac-qa | Identidad independiente futura, sin credenciales del worker ni del publicador. |

Si no existen, reservar usuarios con `useradd --system --no-create-home --shell /usr/sbin/nologin --user-group NOMBRE`
y grupo `groupadd --system nac-socket`. Solo publicador y worker podrán usar ese grupo para el socket.
Verificar con `id`, `namei -l` y `stat -c '%U %G %a %n' RUTA`. Crear directorios nuevos
con `install -d -m 0700 -o USUARIO -g GRUPO RUTA`. No reasignar estado existente.

- Partir del `server.json` privado vigente y contrastar el [esquema](../config/server.example.json).
  Conservar `dbPath` absoluto, `http.host=127.0.0.1`, puerto 8787, `publicUrl` HTTPS,
  hosts autorizados (autoridad pública y `127.0.0.1:8787` para la sonda local), OAuth y permisos mínimos verificados. El ejemplo genérico con riesgo ordinary
  no sirve para ops. Para el perfil primario usar solo tareas `review` elevadas, sin reintentos,
  con `engine` y revisión fija de 40 hex, `maxCalls=1`, `maxPending=1` y ventana aprobada.
  Cada `projects[proyecto].tasks[id]` debe coincidir con `bindings[id].task`.
  Retirar todos los perfiles de envío. Ningún cliente de ningún proyecto puede tener permisos
  de `WRITE_OPERATIONS` ni de `LIFECYCLE_WRITES`. Omitir el bloque `lifecycle` por completo.
  El relay se crea siempre y un `submit_job` aceptado dejaría un trabajo sin ejecutor.
  Cualquier apertura requiere otra decisión humana.
  Si hay otros perfiles o sondas, revisar su continuidad antes del corte. Un perfil de worker
  con `change` impide iniciar ops con control cerrado. Nunca abrir control para resolverlo.
- Archivos EnvironmentFile de systemd propiedad root 0600. En `/etc/nac/server.env`
  solo `NAC_CONFIG=/etc/nac/server.json`. En `/etc/nac/ops.env`, para un único perfil, sustituir los marcadores.

```ini
NAC_CONFIG=/etc/nac/server.json
NAC_PROJECT=<proyecto>
NAC_WORKER_HASH=<sha256-hex-del-token>
NAC_TOUCH_BINDINGS='{"<tarea>":"<digest-hex-del-binding>"}'
```

- Generar fuera del repositorio 32 bytes aleatorios en base64url sin relleno. Calcular SHA-256
  del texto sin salto final. Solo el hash llega a ops. Para cada binding definitivo usar
  `digest(binding)` de `core/policy.mjs` sobre el objeto completo. Sin worker provisionado
  se puede dejar `NAC_TOUCH_BINDINGS='{}'` y descartar el token nuevo. No reutilizar el del Mac.
- Dejar ausentes `NAC_CONTROL_ENABLED`, `NAC_APPROVAL_METHODS`, `NAC_WEBAUTHN_CONFIG`,
  `NAC_WEBAUTHN_ENROLL`, `NAC_TOUCH_ACTOR` y `NAC_TOUCH_PUBLIC` incluso en overrides.
  El enrolamiento tiene interruptor independiente. Sin `NAC_EXTRA_WORKERS` ni `NAC_PROBES`
  en este perfil. Futuro JSON WebAuthn privado según [esquema](aprobacion-webauthn.md),
  con rpId, origen exacto, store persistente y credencial de aprobador ajeno a clients.
- Reservar `NAC_CLOUD=/etc/nac-cloud/cloud.json`. Mantener la plantilla desactivada
  sin credencial. Para una inspección futura sustituir origen, proyecto, tarea, revisión,
  modelo, plantilla, expected, expires (ms Unix), token y huellas según [worker](cloud-worker.md).
  `--inspect` contacta con el relay y queda fuera de la comprobación offline.
- Reservar `NAC_PUBLICATION_DIR=/var/lib/nac-publisher`. Dejar ausentes `private/token`
  y `private/permit.json`. El futuro `private/config.json` sigue [el contrato del publicador](publication.md).

```json
{
  "project": "<proyecto>", "task_id": "<tarea>", "task": "<objeto completo validado por validatePilot>",
  "binding": "<digest>", "qa_key": "<SPKI Ed25519 base64>", "publish_key": "<otra SPKI Ed25519 base64>"
}
```

La cadena de `task` representa un objeto por sustituir. El publicador carece de interruptor
`enabled`. Mantenerlo sin unidad ejecutable, socket ni permisos. Solo en una fase futura
un perfil extra de `NAC_EXTRA_WORKERS` admite `allowChanges=true` con control efectivo,
una sola tarea de cambio y límites de una llamada y un pendiente.

## Instalación y systemd

Transferir por el canal administrativo el tar revisado y comparar `sha256sum` con la huella
obtenida por canal independiente. En Linux, como usuario de preparación sin secretos,
extraer en directorio nuevo vacío y ejecutar `npm ci --omit=dev --ignore-scripts` con el
lock incluido. Rechazar errores de integridad. Instalar el árbol resultante completo bajo
`/opt/nac/releases/$sha` como root, legible y sin escritura de grupo u otros.
Conservar el panel y su configuración externa. No servir el árbol de código.

Aplicar estos parámetros a las unidades existentes conservando las demás restricciones.
Ejemplo para MCP con Node instalado en `/usr/bin/node`. Para ops sustituir `server.env`
por `ops.env` y `nac-server.mjs` por `nac-ops.mjs`. Ajustar el directorio de escritura
al padre real de la base. Si se usan drop-ins, vaciar primero `ExecStart=` y
`EnvironmentFile=` antes de redefinirlos y revisar cualquier `Environment=` heredado.

```ini
[Unit]
After=network.target

[Service]
Type=simple
User=nac
Group=nac
WorkingDirectory=/opt/nac/current
EnvironmentFile=/etc/nac/server.env
ExecStart=/usr/bin/node /opt/nac/current/bin/nac-server.mjs
UMask=0077
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
ReadWritePaths=/var/lib/nac
Restart=on-failure
RestartSec=10

[Install]
WantedBy=multi-user.target
```

Para servicios nuevos **no instalar unidades arrancables ni timers**. En una instalación
limpia reservar ambos nombres con `systemctl mask nac-cloud.service nac-publisher.service`.
Si ya existen, investigar y detener el procedimiento hasta acordar su retirada segura.
Una unidad local en `/etc/systemd/system` puede impedir el enmascarado. No sobrescribirla.
Verificar que ambas devuelven `masked` con `systemctl is-enabled` e `inactive` con
`systemctl is-active` (estos estados pueden devolver código distinto de cero).

Especificación para revisión futura, fuera del corte. Misma protección de systemd y
directorio de trabajo que MCP, sin sus variables ni acceso a su estado. Fijar `MemoryMax`
según el margen medido y restringir salida HTTPS por identidad antes de admitir arranque.

| Servicio | Parámetros propios |
|---|---|
| nac-cloud | `User=nac-cloud`, `Group=nac-cloud`, `Environment=NAC_CLOUD=/etc/nac-cloud/cloud.json`, `ReadWritePaths=/var/lib/nac-cloud`, `ExecStart=/usr/bin/node /opt/nac/current/bin/nac-cloud.mjs --watch`. Salida a NAC y proveedor asignado. Solo para cambios añadir API pública de GitHub, `SupplementaryGroups=nac-socket`, acceso de lectura a `/run/nac-qa` y socket fijado en `/run/nac-publisher/publish.sock`. |
| nac-publisher | `User=nac-publisher`, `Group=nac-socket`, `Environment=NAC_PUBLICATION_DIR=/var/lib/nac-publisher`, `ReadWritePaths=/var/lib/nac-publisher /run/nac-publisher`, `RuntimeDirectory=nac-publisher`, `RuntimeDirectoryMode=0710`, `ExecStart=/usr/bin/node /opt/nac/current/bin/nac-publication.mjs`. Solo API GitHub. Socket Unix 0660 creado por el proceso, sin TCP. |

## Caddy y corte

Dentro del sitio TLS, integrar estos manejadores antes del fallback del panel, sin reglas
que reescriban o reenvíen antes `/ops`. Mantener el Host original, las rutas MCP y de
descubrimiento y el panel existentes. Nunca publicar `/publish` ni un proxy genérico a 8788.

```caddyfile
@relay {
    method POST
    path /ops/worker /ops/status
}
@closed path /ops /ops/* /publish /publish/*
route {
    handle @relay {
        request_body {
            max_size 20000
        }
        reverse_proxy 127.0.0.1:8788
    }
    handle @closed {
        respond 404
    }
}
```

Antes de arrancar y de nuevo en aceptación, comprobar sin red el `server.json` efectivo
desde una copia revisada de este runbook y sus módulos, fuera del archivo de la versión objetivo.
Ejecutar como lector autorizado en el host, sin trazas. El ejemplo genérico incluye un permiso
de envío y debe fallar. Exigir salida 0 y exactamente los tres recuentos a cero. Si falla, parar.

```sh
node bin/nac-check-disabled.mjs --server < /etc/nac/server.json
# {"queueWrites":0,"lifecycleWrites":0,"lifecycleBlocks":0}
```

Validar el orden efectivo con `caddy adapt` en privado. Si la versión instalada no admite
estas directivas o el panel absorbe las rutas cerradas, parar. En la sesión administrativa
con `sha` fijado al valor aprobado, ejecutar solo tras comprobar la copia y el cierre.
El enlace temporal debe estar libre y en el mismo sistema de archivos.

```sh
set -eu
test -d "/opt/nac/releases/$sha/node_modules"
test -L /opt/nac/current
caddy validate --config /etc/caddy/Caddyfile
systemd-analyze verify nac-server.service nac-ops.service
systemctl reload caddy
ln -sT "/opt/nac/releases/$sha" "/opt/nac/next-$sha"
mv -Tf "/opt/nac/next-$sha" /opt/nac/current
systemctl daemon-reload
systemctl start nac-server
curl -fsS --max-time 5 http://127.0.0.1:8787/healthz
systemctl start nac-ops
```

## Aceptación antes de retirar mantenimiento

Repetir la verificación `--server` y exigir los tres ceros. Comprobar individualmente `systemctl is-active` de nac-server, nac-ops y caddy (active),
`ss -lntp`, ausencia de procesos cloud/publication y `test ! -e /run/nac-publisher/publish.sock`.
Repetir comprobación de máscaras. Desde el host, con `host` igual a la autoridad de
`http.publicUrl` sin esquema y acceso de mantenimiento autorizado, ejecutar sin tokens ni
redirecciones. Comprobar que la salud devuelve `{"ok":true}`.

```sh
set -eu
: "${host:?falta la autoridad HTTPS aprobada}"
base="https://$host"
expect_http() {
    expected=$1
    shift
    actual=$(curl -sS --max-time 8 -o /dev/null -w '%{http_code}' "$@")
    test "$actual" = "$expected" || {
        printf 'Esperado %s, recibido %s\n' "$expected" "$actual" >&2
        return 1
    }
}
expect_http 200 http://127.0.0.1:8787/healthz
curl -fsS --max-time 8 http://127.0.0.1:8787/healthz
expect_http 200 "$base/.well-known/oauth-protected-resource/mcp"
for path in mcp ops/status ops/worker; do
    expect_http 401 -X POST "$base/$path"
done
for path in ops/control ops/approve ops/enroll ops/webauthn/options ops/webauthn/approve publish; do
    expect_http 404 "$base/$path"
    expect_http 404 -X POST "$base/$path"
done
for path in control webauthn/options webauthn/approve; do
    expect_http 404 -X POST -H "Host: $host" "http://127.0.0.1:8788/ops/$path"
done
for path in approve enroll; do
    expect_http 403 -H "Host: $host" "http://127.0.0.1:8788/ops/$path"
done
```

El GET interno sin página cae en el rechazo de método (403). El proxy siempre debe dar
404 en las rutas cerradas. Comprobar también healthz exterior con 200 si ya se publica.
Conservar el rechazo exterior si está limitado a loopback. Confirmar con sesión OAuth de lectura
`list_projects`, `list_tasks`, `get_usage` y panel `/ops/status` 200 para el proyecto correcto.
Contrastar la cola con el inventario, sin nuevos jobs ni llamadas. Revisar reinicios y
errores sin exportar logs. Repetir pruebas exteriores tras retirar mantenimiento.
No utilizar `--once`, `--watch`, firmas ni una publicación de prueba para validar salud.

## Reversión

Ante cualquier discrepancia, 5xx, permisos ampliados, reinicio continuo o deriva de cola,
restablecer mantenimiento, cerrar primero las rutas sensibles en Caddy y verificar 404.
Conservar máscaras y sondeos detenidos. Si hay efectos inciertos, bloquear y reconciliar
con proveedor, Git y cola antes de reintentar. No borrar marcadores ni repetir solicitudes.

1. `systemctl stop nac-ops nac-server`. Conservar una copia consistente del estado actual.
2. Restaurar solo código, unidades y configuración compatible con los cierres. No copiar el
   `ops.env` anterior. Conservar el nuevo `NAC_WORKER_HASH` o rotarlo a otro cuyo token no se
   entregue. Nunca restaurar el hash del token revocado del Mac. Mantener control y perfiles
   de escritura cerrados y repetir `--server` antes de arrancar. Conservar los manejadores
   `@relay` y `@closed` y su orden efectivo. Nunca restaurar un Caddyfile que omita esos cierres.
   Si la versión anterior no permite mantenerlos, seguir en mantenimiento.
   Reponer el destino anotado con `ln -sT "$anterior" /opt/nac/rollback` y
   `mv -Tf /opt/nac/rollback /opt/nac/current` tras verificar que rollback está libre.
   Mantener la base actual si es compatible. Si hay incompatibilidad, ensayar la recuperación
   en copia y exigir decisión humana antes de restaurar. Nunca retroceder contadores, retos,
   auditoría, reservas, `used-*`, revocaciones ni estado del publicador.
3. Revalidar Caddy y systemd, recargar Caddy, `systemctl daemon-reload` y arrancar primero
   MCP y después ops. Repetir aceptación. Si falla, mantener aislamiento y escalar al administrador.
   No reactivar el sondeo anterior automáticamente. Registrar resultado y bloqueos en #131 y tablero.
