# ADR 0003 — Integración de WebAuthn en el control del núcleo

- Estado: propuesto, pendiente de revisión cruzada. Depende del ADR 0002 y del PR #153.
- Fecha: 2026-12-24
- Contexto: issue #131 P0, tarea 36

## Contexto

El ADR 0002 incorpora un verificador WebAuthn (`server/webauthn.mjs`) con retos en memoria ligados a una intención `NAC-approval-v1`. Deja fuera cuatro piezas: el registro de credenciales, la persistencia, la integración con el núcleo y la interfaz.

El control existente (`core/presence.mjs`) ya define un mensaje canónico, NAC-v1, con idempotencia por contenido, ventana de 60 s, `attest_review` y el host. Ese mensaje lo firman Touch ID y `bin/nac-control.mjs`.

## Decisión

1. **El reto WebAuthn del control es `base64url(sha256(NAC-v1))`.** Se reutiliza el mensaje que ya firma Touch ID, en lugar de la intención `NAC-approval-v1`.
   - Ambos métodos aprueban exactamente lo mismo, con la misma clave de idempotencia (`digest(message)`).
   - Se mantienen `attest_review` y el host, que la intención de 0002 no cubre.
   - El reto es determinista, así que no hace falta guardar retos emitidos. El servidor reconstruye el mensaje con el estado real del trabajo. La frescura y el registro de un solo uso sustituyen al almacén de retos pendientes.
2. **Se reutiliza la criptografía del verificador de 0002 sin duplicarla.** `server/webauthn.mjs` exporta `readClientData` y `checkSignature`, extraídas sin cambiar el comportamiento: sus 14 pruebas siguen verdes. `createApprovalVerifier` se mantiene para el flujo de intención.
3. **Persistencia.** Retos usados, contador por credencial y auditoría van en un SQLite propio (`store` en la configuración privada), separado de la cola. El consumo del reto y la actualización del contador son una única transacción.
4. **`control()` acepta un verificador alternativo** (`approve`). Devuelve la identidad de la credencial fijada. Sin él, el comportamiento Touch ID queda igual. La extracción del estado del trabajo pasa a `describe()`, que comparten `control` y las opciones de la página.
5. **Política de aprobadores.** Se usa la del núcleo: `policy.approvers` del proyecto, excluyendo cualquier cliente MCP, más la regla de no autoaprobación de `approve_job`. `approverDecision` de 0002 no se aplica a este flujo, porque NAC-v1 no incluye `requester`. Unificar ambas políticas queda para cuando el perfil escritor de 0002 se conecte al núcleo.
6. **Selección por configuración.** `NAC_APPROVAL_METHODS` admite `touch` (por defecto), `webauthn` o ambos. Todo sigue tras `NAC_CONTROL_ENABLED=1`.
7. **Enrolamiento sin endpoint de registro.**
   - Un comando local (`bin/nac-webauthn.mjs`) genera las opciones y verifica la attestation `none` o `packed` con CBOR/COSE propios, sin dependencias.
   - Una página estática opcional (`/ops/enroll`, solo con `NAC_WEBAUTHN_ENROLL=1`) crea la passkey en el navegador sin enviar nada al servidor.
   - Una persona instala la clave en el JSON privado.
8. **Página de aprobación** (`/ops/approve`), servida por `nac-ops` solo si WebAuthn está habilitado.
   - Usa una CSP con huellas.
   - Lee los parámetros del fragmento.
   - Calcula el reto en el navegador a partir de los datos que muestra.

## Consecuencias

- No se añaden dependencias ni se cambia `package-lock.json`.
- `/ops/control` (Touch ID) responde 404 si `touch` no está entre los métodos.
- Las tareas `change` (`allowChanges`) se habilitan con Touch ID o con WebAuthn, porque ambos tienen garantías equivalentes (NAC-v1, uso único, contador persistente y aprobador fijado). WebAuthn se resuelve antes de validar los cambios. El acceso se deniega por defecto: sin una credencial válida configurada para un aprobador del proyecto, el proyecto no se habilita.
- La activación en DEV exige estos pasos humanos: enrolar, publicar las rutas en el proxy, ensayar físicamente y revisar. Fusionar no activa nada.

## Alternativas descartadas

- **Usar la intención `NAC-approval-v1` para el control.** Dejaría dos mensajes distintos para la misma aprobación, sin `attest_review` ni host, y exigiría retos en memoria, que se pierden al reiniciar y no se comparten entre procesos.
- **Añadir `@simplewebauthn/server`.** El registro `none`/`packed` cabe en unas 150 líneas comprobables. La dependencia ampliaría la superficie y el lockfile.
- **Un endpoint público de registro.** Lo prohíbe el encargo. El registro queda fuera de los agentes y de la red.
