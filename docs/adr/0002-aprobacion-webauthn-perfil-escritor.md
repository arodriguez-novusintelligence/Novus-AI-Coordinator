# ADR 0002 — Aprobación WebAuthn multiplataforma y perfil OAuth escritor

- Estado: propuesto, pendiente de revisión cruzada (Codex)
- Fecha: 2026-12-24
- Contexto: issue #131 P0, tarea 35 del tablero

## Contexto

La aprobación humana verificable depende hoy de la presencia en macOS (`core/presence.mjs`, Llavero y Touch ID). Para operar NOVUS en la nube se necesita aprobar desde cualquier plataforma. La aprobación no puede pasar por el MCP: `approve_job`, `revoke_job` y `resolve_job` nunca se exponen. Además, los conectores que escriben no pueden compartir identidad con los que leen ni con quien aprueba.

## Decisión

1. **WebAuthn/FIDO2 como segundo canal de aprobación** (`server/webauthn.mjs`), sin dependencias nuevas, solo `node:crypto`.
   - Se aceptan ES256 (P-256) y EdDSA (Ed25519). RS256 queda fuera.
   - El reto es el SHA-256 de una intención canónica (`contract/approval.mjs`). Esa intención incluye proyecto, operación, trabajo, tarea, sujeto solicitante, política, binding, revisión, nonce y plazos, así que cambiar cualquiera de esos campos invalida la firma.
   - Cada reto es de un solo uso y se consume en el primer intento, aunque la firma falle. Caduca en 120 s como máximo (60 s por defecto). Los retos caducados se conservan un TTL más para devolver `EXPIRED` o `REPLAYED`.
   - Se exigen `type: webauthn.get`, un origen https exacto dentro del rpId, la ausencia de origen cruzado, el hash del rpId y los indicadores UP y UV.
   - El contador de firmas debe crecer cuando el autenticador lo usa, porque una regresión indica un clon.
   - El aprobador sale de la credencial registrada en la configuración privada, nunca de la petición. Debe ser humano, distinto del solicitante y tener alcance explícito sobre el proyecto y la operación. Si no hay aprobadores en alcance, no se emite el reto.
   - `verify` recibe el estado actual del trabajo, leído del núcleo y nunca de la petición: proyecto, operación, trabajo, tarea, solicitante, política, binding y revisión. Si cualquiera de esos campos difiere de lo firmado, responde `SCOPE_MISMATCH`. Un estado incompleto se rechaza con `INVALID_INPUT` sin consumir el reto.
2. **Perfil OAuth escritor mínimo** (`contract/writer-profile.mjs`) sobre `contract/authorization.mjs`.
   - Es un conector no humano (`human: false`), de modo que nunca puede figurar como aprobador.
   - Usa OAuth con `clientId` fijado y un sujeto exclusivo. Esto es más estricto que `server/config.mjs`, que admite el mismo sujeto con otro cliente, y responde a lo que pide `docs/piloto-web.md`.
   - Se concede sobre un solo proyecto, con tareas enumeradas.
   - Solo admite `list_tasks`, `list_jobs`, `get_job`, `get_job_evidence` y `submit_job`. La única escritura del piloto es `submit_job`. `cancel_job` queda fuera porque solo recibe `job_id` y no se puede acotar por tarea sin datos de confianza del núcleo.
   - Requiere un scope OAuth de escritura propio.
   - `submit_job` siempre exige aprobación, y toda decisión devuelve `execution_authorized: false`.

## Fuera de este incremento

- El registro de credenciales (attestation y CBOR/COSE): las claves públicas se fijan como SPKI fuera del repositorio, igual que el pin de presencia.
- La persistencia del contador y de los retos. Por ahora están en memoria y se pierden al reiniciar, lo que es seguro porque los retos pendientes dejan de valer.
- La integración con `server/http.mjs`, `server/config.mjs` y el núcleo (`core/`).
- La interfaz web de aprobación.
- Activar escrituras, desplegar, PROD y D08.

## Alternativas descartadas

- **Usar `@simplewebauthn/server`.** Añade una dependencia y obliga a cambiar `package*`, que queda fuera del alcance. La verificación de aserciones con `node:crypto` es corta y se puede probar. Se reconsiderará para el registro (attestation).
- **Aprobar por OAuth con otro scope.** Un token portador no demuestra la presencia ni la verificación del usuario, y un agente podría reutilizarlo.
- **Un reto aleatorio sin ligarlo a la intención.** Obligaría a confiar en el estado del servidor para saber qué se aprobó. Con el hash de la intención, la firma prueba qué se aprobó.

## Pruebas

`tests/server/webauthn.test.mjs` usa un autenticador simulado (solo para pruebas). Cubre:

- reutilización del reto;
- reto forjado;
- aprobación por el mismo sujeto;
- aprobador no humano;
- caducidad en el límite;
- discrepancias de proyecto, trabajo, tarea, operación, solicitante, política, binding y revisión;
- origen, rpId, UP y UV;
- firma ajena;
- regresión del contador;
- límites de memoria.

`tests/server/writer-profile.test.mjs` cubre:

- perfil humano;
- `cancel_job` y demás operaciones fuera del piloto;
- sujeto distinto o compartido;
- conector distinto;
- ausencia del scope;
- otra tarea u otro proyecto;
- PROD;
- operaciones de aprobación.
