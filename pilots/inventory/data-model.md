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
| AP-12 | Idempotencia | `GetItem PK=IDEMP#...` con lectura fuerte solo cuando la transacción falla por la condición de idempotencia | Fuerte |

Las consultas con `FilterExpression` pueden devolver páginas con menos de `limit` elementos; el cursor (`LastEvaluatedKey` en base64url, validado contra la forma esperada del índice) permite continuar. Este diseño se dimensiona para pymes de hasta unos 10 000 productos; por encima, la búsqueda por fragmento y el dashboard requerirían un contador materializado o un motor de búsqueda, fuera de alcance.

## 4. Transacciones y condiciones

Todas las escrituras usan `TransactWriteItems` con valores de expresión parametrizados (nunca concatenación de cadenas) y `ClientRequestToken` derivado de la clave de idempotencia cuando existe (protección adicional de 10 minutos del propio DynamoDB).

### T1 · Alta de producto (`createProduct`)

1. `Put PRODUCT#id/META` con `qty = 0`, `version = 1`, `active = true`, GSI1 y, si `minStock > 0`, `GSI2PK = LOWSTOCK` (0 < mínimo). Condición: `attribute_not_exists(PK)`.
2. `Put SKU#<SKU>/SKU` con `productId`. Condición: `attribute_not_exists(PK)` → si falla, `409 SKU_CONFLICT`.
3. `Put AUDIT#<mes>/<eventId>` con `action = product.created`. Condición: `attribute_not_exists(PK)`.
4. Opcional, si llega `Idempotency-Key`: `Put IDEMP#...` (ver T4).

La unicidad del SKU depende de la condición sobre el ítem de reserva, no de una consulta previa, por lo que dos altas simultáneas no pueden tener éxito ambas.

### T2 · Edición, desactivación o reactivación (`updateProduct`)

1. `Update PRODUCT#id/META` con los campos cambiados, `version = version + 1`, recálculo de `GSI1SK`/`GSI2SK` si cambia el nombre, y `SET GSI2PK = LOWSTOCK` o `REMOVE GSI2PK` según `active` y `qty < minStock` (la Lambda conoce `qty` porque la condición fija la versión leída). Condición: `attribute_exists(PK) AND version = :expectedVersion` → si falla, `409 VERSION_CONFLICT` (o `404` si no existe).
2. `Put AUDIT#<mes>/<eventId>` con `before`/`after`.

### T3 · Movimiento (`createMovement`)

Secuencia en la Lambda:

1. Validar la entrada y exigir `Idempotency-Key` (`400` si falta).
2. `GetItem PRODUCT#id/META` con lectura fuerte → `404` si no existe, `409 PRODUCT_INACTIVE` si está inactivo.
3. Calcular `qtyAfter = qty ± quantity`. Si `qtyAfter < 0` → `409 INSUFFICIENT_STOCK` sin escribir.
4. `TransactWriteItems` con cuatro ítems:
   - `Update PRODUCT#id/META`: `SET qty = :qtyAfter, version = :v + 1, updatedAt, updatedBy` y `SET`/`REMOVE GSI2PK` según `qtyAfter < minStock`. Condición: `version = :v AND active = :true AND qty = :qtyBefore AND :qtyAfter >= :zero`.
   - `Put MOVEMENT#mid/META` con `qtyBefore`, `qtyAfter`, `userId`, `userRole` (del token), GSI1 y GSI2. Condición: `attribute_not_exists(PK)`.
   - `Put AUDIT#<mes>/<eventId>` con `action = movement.recorded`. Condición: `attribute_not_exists(PK)`.
   - `Put IDEMP#<sub>#<hash>/IDEMP` con `requestHash`, respuesta y `ttl`. Condición: `attribute_not_exists(PK) OR #ttl < :now`.
5. Si la transacción se cancela, se inspeccionan los `CancellationReasons`:
   - Falla la condición de idempotencia → `GetItem` fuerte del registro: mismo `requestHash` → repetir la respuesta guardada con `Idempotent-Replayed: true`; distinto → `422 IDEMPOTENCY_KEY_REUSED`.
   - Falla la condición del producto → releer y repetir desde el paso 2 hasta 3 intentos con espera aleatoria; agotados → `409 CONCURRENT_UPDATE` con `retryable: true` (el cliente reintenta con la misma clave sin riesgo de doble aplicación).
   - `TransactionConflict` o estrangulamiento → igual que el caso anterior.

Antes del paso 2 se puede consultar el registro de idempotencia para responder repeticiones sin leer el producto; es una optimización, la garantía la da la condición del paso 4.

**Por qué el stock nunca es negativo**: la cantidad escrita es exactamente `qtyAfter`, calculada sobre la `qtyBefore` leída, y la escritura solo se confirma si la versión y la cantidad no han cambiado desde la lectura. Cualquier escritura concurrente incrementa la versión e invalida las demás, que vuelven a leer y recalcular. La comprobación `:qtyAfter >= :zero` en la condición es una defensa adicional.

**Por qué es atómico**: el producto, el movimiento, la auditoría y la idempotencia se confirman en la misma transacción. No existe un estado intermedio «en curso» que pueda quedar huérfano, por lo que no hace falta limpieza ni bloqueo de idempotencia.

### T4 · Registro de idempotencia

- Alcance: `(sub, clave)`. Duración: 24 h. DynamoDB puede tardar en borrar ítems caducados; la condición `#ttl < :now` trata un registro caducado como inexistente.
- `requestHash` cubre método, ruta y cuerpo canónico (claves ordenadas, sin espacios). Una misma clave con otro producto, tipo o cantidad produce `422`.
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
- Integración con DynamoDB Local en CI: unicidad de SKU concurrente, 20 salidas paralelas sobre stock 10 (CA-CON-01), repetición idempotente simultánea (CA-MOV-03), clave reutilizada (CA-MOV-04), conflicto de versión (CA-PRD-04) y TTL caducado.
- Las pruebas contra DEV solo se ejecutan tras un aprovisionamiento autorizado.
