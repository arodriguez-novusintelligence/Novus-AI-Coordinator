# Aprobación humana con WebAuthn/FIDO2

Estado: implementado y probado con un autenticador simulado (#131 P0, tarea 36). **No está activado en DEV.** `NAC_CONTROL_ENABLED` sigue sin definir y `/ops/control` y las rutas `/ops/webauthn/*` responden 404. Ninguna prueba automática sustituye el ensayo con una passkey real.

Las operaciones elevadas `approve_job`, `revoke_job` y `attest_review` pueden aprobarse con una passkey en iPhone, Android, Windows Hello, macOS o una llave de seguridad FIDO2. No se necesita Touch ID, Apple Developer ni el ordenador del propietario. Touch ID (`docs/presencia-macos.md`) sigue disponible, y el método se elige por configuración.

## Diseño

- **Verificador común.** La criptografía WebAuthn es la de `server/webauthn.mjs` (PR #153): clientDataJSON, rpId, UP, UV, firma ES256/EdDSA y contador. `server/webauthn-control.mjs` solo añade lo que liga la aserción al núcleo.
- **Reto.** Es `base64url(sha256(NAC-v1))`, el mismo mensaje canónico de `core/presence.mjs` que firma Touch ID: host, proyecto, operación, trabajo, tarea, política, plantilla (binding), instante, revisión y evidencia. El servidor reconstruye el mensaje con el estado real del trabajo (`describe`). La petición solo aporta operación, trabajo, instante y evidencia. Cualquier diferencia produce `SCOPE_MISMATCH`.
- **Frescura.** La ventana es la de Touch ID, de −5 s a <60 s respecto al instante firmado.
- **Un solo uso.** El reto consumido y el contador por credencial se guardan en SQLite, en una transacción atómica, y sobreviven a reinicios. Si el autenticador usa contador, este debe crecer; si no, vale 0.
- **Identidad.** El aprobador sale de la credencial fijada en la configuración privada. Debe figurar en `policy.approvers` del proyecto y no ser un cliente MCP (`clients`). El núcleo (`approve_job`) impide además aprobar el propio trabajo, y `revoke_job` exige el mismo aprobador que aprobó.
- **Auditoría.** La tabla `approvals` del mismo SQLite guarda instante, `sha256(credentialId)`, proyecto, operación, trabajo, resultado (`accepted`/`rejected`) y motivo (`OK`, `EXPIRED`, `REPLAYED`, `COUNTER_REGRESSION`, `SCOPE_MISMATCH`, `UNKNOWN_CREDENTIAL`, `USER_NOT_VERIFIED`, `FORBIDDEN`, …). No guarda nombres, correos, IP, agente de usuario ni userHandle.

## Modelo de amenazas (resumen)

| Amenaza | Mitigación |
|---|---|
| Un agente o el worker aprueba | Los agentes no tienen la passkey. Las credenciales de clientes MCP se descartan y el núcleo rechaza la autoaprobación. |
| Reutilizar una aprobación (otro trabajo, operación o revocación) | El reto incluye todos los campos. Además: un solo uso persistente, 60 s de vida e idempotencia del núcleo por contenido. |
| Phishing u otro origen | El origen https exacto (= `http.publicUrl`) y el hash del rpId van dentro de la firma. Se rechazan `crossOrigin` y `topOrigin`. |
| Credencial robada o clonada | UV obligatorio (biometría o PIN). El contador debe crecer. Se revoca retirando la credencial de la configuración. |
| La página muestra una cosa y se firma otra | El navegador calcula el reto con los datos que muestra y comprueba que coinciden con el enlace. La CSP es estricta y solo admite scripts por huella. |
| Servidor comprometido | Fuera de alcance, como con Touch ID: quien controla el servidor controla la cola. La passkey prueba qué aceptó la persona, no que el servidor sea honesto. |
| Registro de una clave atacante | No hay endpoint de registro. La clave la instala una persona a mano, por canal administrativo, en un JSON privado. |

## Configuración (fuera del repositorio)

JSON privado (`chmod 600`, propiedad del usuario del proceso), indicado en `NAC_WEBAUTHN_CONFIG`:

```json
{
  "rpId": "nac.example.invalid",
  "origin": "https://nac.example.invalid",
  "store": "/ruta/privada/nac/approvals.db",
  "credentials": [
    { "id": "<credentialId base64url>", "approver": "persona-ficticia", "publicKey": "<SPKI DER base64>", "alg": -7, "label": "llave-1" }
  ]
}
```

- `origin` debe coincidir con el origen de `http.publicUrl`, y su host debe ser el rpId o un subdominio suyo.
- `store` vive en un directorio `700`. En operación (`loadWebauthn`) se rechaza `:memory:`, porque se perderían contadores, auditoría y retos consumidos al reiniciar. El almacén efímero solo se admite en pruebas.
- `alg` es -7 (ES256, P-256) o -8 (EdDSA, Ed25519).
- `label` es opcional, un alias técnico sin datos personales.

Variables del proceso `bin/nac-ops.mjs`:

| Variable | Valor |
|---|---|
| `NAC_CONTROL_ENABLED` | `1` solo tras la revisión humana y la prueba física |
| `NAC_APPROVAL_METHODS` | `touch` (por defecto), `webauthn` o `touch,webauthn` |
| `NAC_WEBAUTHN_CONFIG` | ruta absoluta del JSON anterior |
| `NAC_WEBAUTHN_ENROLL` | `1` solo durante el enrolamiento (sirve `/ops/enroll`) |
| `NAC_TOUCH_BINDINGS` | se sigue necesitando: el digest de la plantilla revisada por tarea |

`buildWorkers` resuelve WebAuthn antes de validar `allowChanges`. Un proyecto queda habilitado si Touch ID o WebAuthn lo están (OR efectivo). Por eso un proyecto solo-WebAuthn puede ejecutar tareas `change` sin pin de Touch ID. La aprobación WebAuthn ofrece garantías equivalentes: firma NAC-v1, uso único, contador persistente y un aprobador fijado en `policy.approvers` que no sea cliente MCP. El acceso se deniega por defecto. Sin `NAC_CONTROL_ENABLED=1`, sin el método `webauthn` seleccionado o sin al menos una credencial válida de un aprobador del proyecto, el proyecto no queda habilitado y una tarea `change` impide el arranque. Cada worker expone `enabled`, `touch` (booleano) y `webauthn` (perfil con `credentials`, un `Map` cuyas entradas llevan `.approver`).

Rutas que debería publicar el proxy cuando se active, y no antes:

- `GET /ops/approve`
- `POST /ops/webauthn/options`
- `POST /ops/webauthn/approve`
- `GET /ops/enroll`, temporalmente, solo durante el enrolamiento

Las rutas POST exigen el `Origin` del mismo sitio y rechazan cookies y `Authorization`. Todas comparten el límite de 60 peticiones por minuto.

## Enrolamiento (canal administrativo, presencial)

1. En el equipo de la persona administradora, ejecutar `node bin/nac-webauthn.mjs options --rp-id nac.example.invalid --name aprobador-1`. Imprime las opciones de registro. Hay que anotar el `challenge`.
2. Con `NAC_WEBAUTHN_ENROLL=1` y la ruta publicada temporalmente, abrir `https://<host>/ops/enroll` en el dispositivo de la passkey. Pegar las opciones y crear la passkey. La página no envía nada al servidor (`connect-src 'none'`).
3. Copiar el resultado y ejecutar `node bin/nac-webauthn.mjs verify --origin https://<host> --challenge <challenge> --actor <aprobador> < resultado.json`. El comando verifica la attestation `none` o `packed`, el reto, el origen, el rpId, UP y UV, e imprime la entrada `credentials`.
4. Revisar la entrada y añadirla al JSON privado. El `--actor` debe figurar en `approvers` del proyecto y no estar en `clients`. Reiniciar `nac-ops`.
5. Retirar `NAC_WEBAUTHN_ENROLL` y la ruta `/ops/enroll` del proxy.

La attestation no se contrasta con certificados raíz del fabricante. La confianza en la clave procede del enrolamiento presencial, igual que con el pin de Touch ID.

## Operación

Abrir `https://<host>/ops/approve#project=<proyecto>&op=approve_job&job=<uuid>`. Los parámetros van en el fragmento y no llegan al servidor.

- La página muestra operación, proyecto, trabajo, tarea, estado, revisión, política, plantilla y evidencia.
- Al pulsar «Firmar con mi passkey», el autenticador pide biometría o PIN.
- La solicitud caduca a los 55 s en la página (60 s en el servidor). Para repetir, se genera una nueva.
- Para `attest_review`, se añade `&evidence=<sha256>`: la huella de la respuesta revisada, calculada como en `bin/nac-control.mjs`.

## Revocación de una credencial

Se hace así ante pérdida, robo, cambio de dispositivo o cese:

1. Quitar su entrada de `credentials` y reiniciar `nac-ops`. Desde ese momento se rechaza con `UNKNOWN_CREDENTIAL`.
2. Revisar en `approvals` las aprobaciones de su huella (`sha256(credentialId)`) y revocar los trabajos que proceda con otra credencial válida.
3. Si era la única credencial, el control queda sin WebAuthn hasta un nuevo enrolamiento.

## Pruebas

Todas usan un autenticador simulado:

- `tests/server/webauthn-control.test.mjs`
  - caso válido ES256 y EdDSA;
  - rechazos por credencial desconocida, origen, `crossOrigin`, rpId, UP, UV, firma ajena, tipo y entrada mal formada;
  - otra operación, trabajo, proyecto, host, tarea, política, plantilla, revisión o instante;
  - límites exactos de la ventana;
  - reutilización y contador persistentes tras reiniciar;
  - aprobación y revocación reales en el núcleo;
  - autoaprobación;
  - aprobador fuera de la política;
  - evidencia de `attest_review`;
  - enrolamiento `none` y `packed`, y sus rechazos;
  - validación de la configuración.
- `tests/server/webauthn-ops.test.mjs`: el proceso `/ops` completo.
  - Página con CSP.
  - Rutas cerradas con el control desactivado o con `NAC_APPROVAL_METHODS=touch`.
  - Opciones, aprobación única, rechazo de UV ausente, `Origin` ajeno y cookies.
  - Descarte de credenciales de clientes MCP.

Pendiente humano: ensayo físico con passkeys reales en al menos dos plataformas (aprobación, cancelación, caducidad, reutilización y revocación), revisión y activación explícita.
