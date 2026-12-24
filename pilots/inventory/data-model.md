# NOVUS Inventory · Modelo de datos (DynamoDB single-table)

Una sola tabla DynamoDB en modo bajo demanda, con dos índices secundarios globales sobrecargados. Justificación y alternativas en [architecture.md](architecture.md). Requisitos en [requirements.md](requirements.md).

## 1. Tabla

| Propiedad | Valor |
| --- | --- |
| Nombre | `novus-inventory-<env>` (el sufijo procede de Terraform) |
| Claves | `PK` (S), `SK` (S) |
| Facturación | `PAY_PER_REQUEST` |
| GSI | `GSI1` (`GSI1PK`, `GSI1SK`) y `GSI2` (`GSI2PK`, `GSI2SK`), proyección `ALL` |
| TTL | atributo `ttl` (segundos epoch), solo en registros de idempotencia |
| Protección | PITR activado, `deletion_protection_enabled = true`, cifrado gestionado por AWS |
| Streams | desactivados (no hay consumidores en el MVP) |

Identificadores: ULID generados en la Lambda (`productId`, `movementId`, `eventId`), ordenables por tiempo. Fechas en RFC 3339 UTC. Cantidades enteras.

## 2. Entidades y claves

| Entidad | PK | SK | GSI1PK | GSI1SK | GSI2PK | GSI2SK |
| --- | --- | --- | --- | --- | --- | --- |
| Producto | `PRODUCT#<productId>` | `META` | `PRODUCTS` | `NAME#<nameLower>#<productId>` | `LOWSTOCK` solo si activo y `qty < minStock` (índice disperso) | `<nameLower>#<productId>` |
| Reserva de SKU | `SKU#<SKU normalizado>` | `SKU` | — | — | — | — |
| Movimiento | `MOVEMENT#<movementId>` | `META` | `MOVEMENTS#<yyyy-mm>` | `<movementId>` | `PRODUCT#<productId>#MOV` | `<movementId>` |
| Evento de auditoría | `AUDIT#<yyyy-mm>` | `<eventId>` | `AUDITENTITY#<entityId>` | `<eventId>` | — | — |
| Idempotencia | `IDEMP#<sub>#<sha256(clave)>` | `IDEMP` | — | — | — | — |

Atributos principales:

- **Producto**: `productId`, `sku`, `name`, `nameLower`, `category`, `categoryLower`, `unit`, `minStock`, `qty`, `active`, `description`, `version`, `createdAt`, `createdBy`, `updatedAt`, `updatedBy`.
- **Reserva de SKU**: `productId`, `createdAt`. Garantiza la unicidad; nunca se borra porque el SKU es inmutable.
- **Movimiento**: `movementId`, `productId`, `sku`, `type`, `quantity`, `reason`, `note`, `qtyBefore`, `qtyAfter`, `occurredAt`, `recordedAt`, `userId`, `userRole`, `requestId`.
- **Auditoría**: `eventId`, `entityType`, `entityId`, `action`, `actor`, `actorRole`, `requestId`, `at`, `before`, `after` (solo campos cambiados).
- **Idempotencia**: `requestHash` (SHA-256 del método, ruta y cuerpo canónico), `status` (código HTTP), `resourceId`, `responseBody` (movimiento serializado, < 4 KB), `createdAt`, `ttl` (creación + 24 h).

La clave de idempotencia se almacena como hash para no conservar valores elegidos por el cliente y se acota por usuario (`sub`) para impedir colisiones o sondeos entre usuarios.

## 3. Patrones de acceso

| ID | Operación | Patrón | Consistencia |
| --- | --- | --- | --- |
| AP-01 | `getProduct` | `GetItem PK=PRODUCT#id, SK=META` | Fuerte |
| AP-02 | `listProducts` sin `q` | `Query GSI1 PK=PRODUCTS` ordenado por nombre; `category`, `active` y `belowMinimum` como `FilterExpression` (`qty < minStock` compara atributos) | Eventual |
| AP-03 | `listProducts` con `q` | Si `q` parece SKU: `GetItem SKU#Q` exacto y, además, `Query GSI1` con `FilterExpression contains(nameLower, :q) OR begins_with(sku, :Q)` | Eventual |
| AP-04 | `listStock` | Igual que AP-02 con proyección reducida; `status` se deriva (`out` si `qty = 0`, `low` si `qty < minStock`, si no `ok`) | Eventual |
| AP-05 | `listLowStockAlerts` | `Query GSI2 PK=LOWSTOCK` (índice disperso) | Eventual, actualizado en la misma transacción del movimiento |
| AP-06 | `createMovement` | Transacción T3 (sección 4) | Fuerte |
| AP-07 | `getMovement` | `GetItem PK=MOVEMENT#id, SK=META` | Fuerte |
| AP-08 | `listProductMovements` | `Query GSI2 PK=PRODUCT#id#MOV`, `ScanIndexForward=false`, rango por ULID derivado de `from`/`to` | Eventual |
| AP-09 | `listMovements` | `Query GSI1 PK=MOVEMENTS#<mes>` desde el mes de `to` hacia atrás hasta `from` (máx. 366 días); `type`, `reason`, `userId` como filtro. Con `productId` se usa AP-08 | Eventual |
| AP-10 | `getDashboard` | AP-02 con proyección de `qty`, `minStock`, `active` y conteo en la Lambda; 10 recientes con AP-09 `Limit=10`; 7 días con AP-09 acotado por ULID | Eventual |
| AP-11 | `listAuditEvents` | Por fechas: `Query PK=AUDIT#<mes>`; por entidad: `Query GSI1 PK=AUDITENTITY#id`; `actor` y `entityType` como filtro | Fuerte (base) o eventual (GSI) |
| AP-12 | Idempotencia | `GetItem PK=IDEMP#...` con lectura fuerte **obligatoria** tras validar identidad y entrada y antes de decidir por el estado del producto (T3 paso 2), y de nuevo antes de reintentar o de devolver cualquier rechazo decidido por el producto o por un conflicto | Fuerte |

Las consultas con `FilterExpression` pueden devolver páginas con menos de `limit` elementos; el cursor (`LastEvaluatedKey` en base64url, validado contra la forma esperada del índice) permite continuar. Este diseño se dimensiona para pymes de hasta unos 10 000 productos; por encima, la búsqueda por fragmento y el dashboard requerirían un contador materializado o un motor de búsqueda, fuera de alcance.

## 4. Transacciones y condiciones

Todas las escrituras usan `TransactWriteItems` con valores de expresión parametrizados, nunca concatenación de cadenas.

**`ClientRequestToken`** (protección adicional de 10 minutos del propio DynamoDB): identifica una **transacción física**, no una intención. Se deriva como `hex(sha256(JSON canónico de [PK de idempotencia, requestHash, forma canónica de la transacción]))[0:32]`, es decir, los **primeros 32 caracteres hexadecimales en minúscula** (128 bits) del digest. Esa forma canónica incluye versión esperada, `qtyBefore`/`qtyAfter`, `movementId`, `eventId` y fechas. Codificarla como un array JSON con claves ordenadas evita ambigüedades al concatenar. Cuando la Lambda recalcula un intento porque cambian la versión, los ULID o las fechas, el token también cambia. Solo se reutiliza al reenviar byte a byte la misma transacción, por ejemplo en el reintento del SDK tras un error de red o un tiempo de espera. Así se evita `IdempotentParameterMismatchException` y se impide que DynamoDB confunda dos intentos distintos. La idempotencia de negocio no depende del token: la garantizan el registro `IDEMP` y su condición.

- **Longitud acotada**: `TransactWriteItems` admite un `ClientRequestToken` de 1 a **36 caracteres**. El SHA-256 completo ocupa 64 caracteres en hexadecimal y 43 en base64url, así que no se envía nunca entero. El token tiene siempre **32 caracteres** (`^[0-9a-f]{32}$`), dentro del límite y sin caracteres que requieran escape. La Lambda valida esa forma antes de llamar a DynamoDB.
- **Determinista**: no interviene aleatoriedad ni reloj al calcularlo. La misma transacción física produce el mismo token, y cualquier cambio en versión, cantidades, ULID o fechas produce otro.
- **Colisiones**: con 128 bits, la probabilidad de que dos transacciones distintas compartan token es del orden de n²/2¹²⁹. Con mil millones de transacciones (n = 10⁹) queda en torno a 1,5·10⁻²¹. Además, solo importa una colisión entre transacciones enviadas dentro de la misma ventana de 10 minutos, y en ese caso DynamoDB respondería `IdempotentParameterMismatchException` en lugar de aplicar algo indebido. La Lambda lo trata como un conflicto reintentable y recalcula el intento con ULID nuevos.
- **Ventana de 10 minutos**: DynamoDB solo deduplica por token durante 10 minutos desde la primera petición. Pasado ese tiempo, el mismo token se trata como una transacción nueva. Por eso el token cubre únicamente los reenvíos inmediatos del SDK, y la repetición de una petición de negocio horas después la resuelven `IDEMP` (TTL de 24 h) y la condición `attribute_not_exists OR ttl < now`.

### T1 · Alta de producto (`createProduct`)

1. `Put PRODUCT#id/META` con `qty = 0`, `version = 1`, `active = true`, GSI1 y, si `minStock > 0`, `GSI2PK = LOWSTOCK` (0 < mínimo). Condición: `attribute_not_exists(PK)`.
2. `Put SKU#<SKU>/SKU` con `productId`. Condición: `attribute_not_exists(PK)` → si falla, `409 SKU_CONFLICT`.
3. `Put AUDIT#<mes>/<eventId>` con `action = product.created`. Condición: `attribute_not_exists(PK)`.
4. Opcional, si llega `Idempotency-Key`: consulta fuerte previa del registro, como en T3 paso 2 y antes de decidir por el SKU, y `Put IDEMP#...` en la transacción (ver T4).

La unicidad del SKU depende de la condición sobre el ítem de reserva, no de una consulta previa, por lo que dos altas simultáneas no pueden tener éxito ambas.

### T2 · Edición, desactivación o reactivación (`updateProduct`)

1. `Update PRODUCT#id/META` con los campos cambiados, `version = version + 1`, recálculo de `GSI1SK`/`GSI2SK` si cambia el nombre, y `SET GSI2PK = LOWSTOCK` o `REMOVE GSI2PK` según `active` y `qty < minStock` (la Lambda conoce `qty` porque la condición fija la versión leída). Condición: `attribute_exists(PK) AND version = :expectedVersion` → si falla, `409 VERSION_CONFLICT` (o `404` si no existe).
2. `Put AUDIT#<mes>/<eventId>` con `before`/`after`.

### T3 · Movimiento (`createMovement`)

Secuencia en la Lambda:

1. Validar identidad, rol y entrada, calcular `requestHash` y exigir `Idempotency-Key` (`400` si falta o no es válida).
2. **Consulta de idempotencia obligatoria**: `GetItem IDEMP#<sub>#<hash>/IDEMP` con lectura fuerte, tratando un registro con `ttl` vencido como inexistente. Si el registro tiene el mismo `requestHash`, se repite la respuesta guardada con `Idempotent-Replayed: true`. Si es distinto, se devuelve `422 IDEMPOTENCY_KEY_REUSED`. En ambos casos no se lee el producto ni se escribe nada. Este paso se ejecuta **antes** de decidir por el estado del producto. Por eso una repetición de una salida ya aplicada (p. ej. `OUT` de 10 sobre stock 10, que deja 0) devuelve la respuesta original y no un `409 INSUFFICIENT_STOCK`. Por la misma razón, la misma clave con otro cuerpo devuelve `422` aunque ya no quede stock.
3. `GetItem PRODUCT#id/META` con lectura fuerte para obtener `version`, `active`, `qty` y `minStock`.
4. Decidir por el estado del producto: no existe → `404`, inactivo → `409 PRODUCT_INACTIVE`, `qtyAfter = qty ± quantity < 0` → `409 INSUFFICIENT_STOCK`. **Antes de devolver cualquiera de estos rechazos** se repite la consulta del paso 2. Una petición simultánea con la misma clave puede haberse confirmado entre los pasos 2 y 3. Si ahora existe el registro, se responde como en el paso 2. Ninguno de estos rechazos escribe.
5. `TransactWriteItems` con cuatro ítems y el `ClientRequestToken` de esta transacción física:
   - `Update PRODUCT#id/META`: `SET qty = :qtyAfter, version = :v + 1, updatedAt, updatedBy` y `SET`/`REMOVE GSI2PK` según `qtyAfter < minStock`. Condición: `version = :v AND active = :true AND qty = :qtyBefore AND :qtyAfter >= :zero`.
   - `Put MOVEMENT#mid/META` con `qtyBefore`, `qtyAfter`, `userId`, `userRole` (del token), GSI1 y GSI2. Condición: `attribute_not_exists(PK)`.
   - `Put AUDIT#<mes>/<eventId>` con `action = movement.recorded`, `entityType = movement` y `entityId = movementId`. Condición: `attribute_not_exists(PK)`.
   - `Put IDEMP#<sub>#<hash>/IDEMP` con `requestHash`, respuesta y `ttl`. Condición: `attribute_not_exists(PK) OR #ttl < :now`.
6. Si la transacción se cancela, se inspeccionan los `CancellationReasons`:
   - Falla la condición de idempotencia → consulta fuerte del paso 2. Con el mismo `requestHash` se repite la respuesta guardada. Con otro, `422 IDEMPOTENCY_KEY_REUSED`.
   - Falla la condición del producto, hay `TransactionConflict` o hay estrangulamiento → espera aleatoria y vuelta al **paso 2**, no al 3, hasta 3 intentos. Cada intento genera ULID, fechas y `ClientRequestToken` nuevos. Agotados los intentos, se repite la consulta del paso 2 y, si sigue sin registro, se devuelve `409 CONCURRENT_UPDATE` con `retryable: true`. El cliente puede reintentar con la misma clave sin riesgo de doble aplicación.
   - Error de red o tiempo de espera sin respuesta → se reenvía la **misma** transacción con el mismo `ClientRequestToken`. Si se agotan los reenvíos, se consulta el paso 2 antes de responder.

La condición transaccional del paso 5 sigue siendo la garantía de atomicidad y de stock no negativo. La consulta del paso 2 decide qué respuesta corresponde a una clave ya usada, pero no sustituye a la condición `IDEMP` de la transacción. Esa condición resuelve las carreras entre peticiones simultáneas con la misma clave.

**Por qué el stock nunca es negativo**: la cantidad escrita es exactamente `qtyAfter`, calculada sobre la `qtyBefore` leída, y la escritura solo se confirma si la versión y la cantidad no han cambiado desde la lectura. Cualquier escritura concurrente incrementa la versión e invalida las demás, que vuelven a leer y recalcular. La comprobación `:qtyAfter >= :zero` en la condición es una defensa adicional.

**Por qué es atómico**: el producto, el movimiento, la auditoría y la idempotencia se confirman en la misma transacción. No existe un estado intermedio «en curso» que pueda quedar huérfano, por lo que no hace falta limpieza ni bloqueo de idempotencia.

### T4 · Registro de idempotencia

- Alcance: `(sub, clave)`. Duración: 24 h. DynamoDB puede tardar en borrar ítems caducados; la condición `#ttl < :now` trata un registro caducado como inexistente.
- `requestHash` cubre método, ruta y cuerpo canónico (claves ordenadas, sin espacios). Una misma clave con otro producto, tipo o cantidad produce `422`, también cuando el producto ya no tiene stock o está inactivo. El motivo es que la consulta de T3 paso 2 precede a cualquier decisión por el estado del producto.
- Tras 24 h una clave puede reutilizarse y generaría un movimiento nuevo; el cliente debe generar una clave por intención (UUID v4).

## 5. Auditoría

- Cada mutación escribe su evento en la misma transacción que el cambio (T1, T2, T3): no hay mutación sin auditoría ni auditoría sin mutación.
- La Lambda no tiene permisos `DeleteItem` y ninguna ruta actualiza movimientos ni eventos; las condiciones `attribute_not_exists` impiden sobrescrituras.
- Partición por mes (`AUDIT#<yyyy-mm>`) para consultas por fecha; el volumen de una pyme queda muy por debajo del límite de 1 000 WCU por partición.
- Retención: indefinida en el MVP (sin TTL). PITR permite recuperar hasta 35 días.

## 6. Límites y verificación

| Límite | Valor | Impacto |
| --- | --- | --- |
| Ítems por transacción | 100 | Se usan como máximo 4 |
| Tamaño de ítem | 400 KB | Cuerpos limitados a 16 KiB y respuesta guardada < 4 KB |
| Coste de transacción | 2× unidades de escritura | Despreciable al volumen de DEV |
| Partición caliente | 1 000 WCU/s por producto | Muy por encima del ritmo de una pyme |

Pruebas previstas (tareas `inv-05` e `inv-15` del [plan](plan.json)):

- Unitarias del dominio (cálculo de `qtyAfter`, estado, hash canónico) sin AWS.
- Integración con DynamoDB Local en CI: unicidad de SKU concurrente, 20 salidas paralelas sobre stock 10 (CA-CON-01), repetición idempotente simultánea y repetición tras agotar el stock (CA-MOV-03), clave reutilizada también sin stock (CA-MOV-04), `ClientRequestToken` de 32 caracteres hexadecimales, estable al reenviar y distinto por intento físico, conflicto de versión (CA-PRD-04) y TTL caducado.
- Las pruebas contra DEV solo se ejecutan tras un aprovisionamiento autorizado.
