# NOVUS Inventory · Requisitos del MVP

Estado: especificación del piloto greenfield P5 (#142). Este documento no implementa la aplicación ni autoriza crear repositorios o infraestructura. El desarrollo efectivo debe originarse en una solicitud real desde ChatGPT a través de NAC.

Documentos relacionados: [contrato API](openapi.json), [modelo de datos](data-model.md), [seguridad](security.md), [arquitectura](architecture.md) y [plan DAG](plan.json).

## 1. Contexto

Aplicación web responsive de gestión de inventario para una pyme con un único almacén. Dos perfiles: **administrador** (gestiona el catálogo y consulta la auditoría) y **operador** (registra entradas y salidas y consulta existencias). Todos los usuarios de una instalación comparten el mismo inventario (un inquilino por despliegue).

Convenciones:

- `RF-XXX-NN`: requisito funcional. `RNF-XXX-NN`: requisito no funcional.
- `CA-XXX-NN`: criterio de aceptación verificable en formato Dado/Cuando/Entonces. Cada criterio indica los requisitos que verifica.
- «Bajo mínimo» significa `cantidad < stock mínimo`. «Agotado» significa `cantidad = 0`.
- Las pruebas usan exclusivamente datos ficticios (dominios `example.com`/`example.test`, SKU y nombres inventados).

## 2. Requisitos funcionales

### 2.1 Autenticación y roles (AUT)

- **RF-AUT-01** — El usuario inicia sesión con correo y contraseña mediante la pantalla de acceso gestionada por Cognito (código de autorización con PKCE). La aplicación no almacena contraseñas.
- **RF-AUT-02** — El usuario puede recuperar el acceso desde la pantalla de inicio de sesión mediante un código de verificación enviado por Cognito al correo registrado. La respuesta no revela si el correo existe.
- **RF-AUT-03** — Existen dos roles, `admin` y `operator`, representados como grupos de Cognito. Cada usuario pertenece exactamente a uno. El rol efectivo se obtiene del token verificado, nunca de datos enviados por el cliente.
- **RF-AUT-04** — El usuario puede cerrar sesión. Una sesión con token caducado o revocado no puede consumir la API.
- **RF-AUT-05** — No existe autorregistro. Las cuentas se crean fuera de la aplicación mediante el procedimiento de operación (Terraform o consola del entorno DEV autorizado).

### 2.2 Productos (PRD)

- **RF-PRD-01** — Un administrador da de alta un producto con SKU, nombre, categoría, unidad de medida, stock mínimo y descripción opcional. El producto nace con cantidad 0 y activo.
- **RF-PRD-02** — El SKU es único sin distinguir mayúsculas, se normaliza a mayúsculas y es inmutable tras el alta.
- **RF-PRD-03** — Un administrador edita nombre, categoría, unidad de medida, stock mínimo y descripción con control de concurrencia optimista (campo `version`).
- **RF-PRD-04** — Un administrador desactiva o reactiva un producto. No existe borrado físico para preservar el histórico.
- **RF-PRD-05** — Cualquier usuario autenticado busca productos por prefijo de SKU o fragmento de nombre y filtra por categoría, estado activo y bajo mínimo, con resultados paginados.

### 2.3 Almacén y existencias (STK)

- **RF-STK-01** — Cada producto tiene una cantidad actual entera, mayor o igual que cero, que solo cambia mediante movimientos.
- **RF-STK-02** — El inventario muestra por producto la cantidad, el stock mínimo, la unidad y un estado `ok`, `low` o `out`, con filtros por categoría y estado.
- **RF-STK-03** — El sistema lista las alertas de stock bajo (productos activos con cantidad inferior al mínimo) de forma consistente tras cada movimiento.

### 2.4 Movimientos (MOV)

- **RF-MOV-01** — Un operador o administrador registra una entrada (`IN`) o salida (`OUT`) de un producto con cantidad entera positiva, motivo, fecha del hecho opcional y nota opcional. El usuario responsable se toma del token.
- **RF-MOV-02** — Una salida que dejaría la cantidad por debajo de cero se rechaza sin modificar nada.
- **RF-MOV-03** — Cada movimiento actualiza la cantidad, crea el registro del movimiento y su evento de auditoría en una única operación atómica: o se aplican todos o ninguno.
- **RF-MOV-04** — Registrar un movimiento exige la cabecera `Idempotency-Key`. Repetir la petición con la misma clave y el mismo contenido devuelve el resultado original sin alterar el stock de nuevo; con distinto contenido se rechaza.
- **RF-MOV-05** — El histórico de movimientos se consulta paginado y filtrado por producto, tipo, motivo, usuario y rango de fechas, en orden cronológico inverso.
- **RF-MOV-06** — Los movimientos son inmutables. Un error se corrige con un movimiento compensatorio.
- **RF-MOV-07** — No se admiten movimientos sobre productos inactivos.

### 2.5 Auditoría (AUD)

- **RF-AUD-01** — Toda mutación (alta, edición, activación o desactivación de producto y cada movimiento) genera un evento de auditoría inmutable con actor, rol, fecha, entidad, acción, identificador de petición y valores anterior y posterior.
- **RF-AUD-02** — Solo el administrador consulta la auditoría, paginada y filtrada por tipo de entidad, entidad, actor y fechas.

### 2.6 Dashboard (DSH)

- **RF-DSH-01** — El dashboard muestra productos activos, productos con existencias, productos bajo mínimo y productos agotados.
- **RF-DSH-02** — El dashboard muestra los diez movimientos más recientes.
- **RF-DSH-03** — El dashboard muestra indicadores de los últimos siete días: número de entradas, número de salidas y unidades por tipo.

### 2.7 Interfaz (UI)

- **RF-UI-01** — La interfaz es responsive entre 360 px y 1920 px de ancho sin desplazamiento horizontal en las vistas principales.
- **RF-UI-02** — La interfaz oculta las acciones no permitidas para el rol. Es una ayuda de usabilidad; la autorización real se aplica en la API.
- **RF-UI-03** — Los textos, formatos de fecha y números se presentan en español (es-ES).

## 3. Requisitos no funcionales

- **RNF-SEG-01** — Toda operación de la API, salvo `GET /health`, exige un JWT válido de Cognito (firma, emisor, audiencia o cliente y caducidad) y se autoriza por rol en el servidor en cada petición.
- **RNF-SEG-02** — Toda entrada se valida contra el contrato: tipos, longitudes, patrones, rangos y rechazo de campos no declarados.
- **RNF-SEG-03** — Los datos se cifran en tránsito (TLS 1.2 o superior) y en reposo (cifrado gestionado por AWS en DynamoDB, S3 y CloudWatch Logs).
- **RNF-SEG-04** — No se versionan secretos ni identificadores de cuenta. La aplicación no necesita secretos propios: el cliente de Cognito es público con PKCE y la Lambda usa su rol IAM.
- **RNF-SEG-05** — Los registros no contienen tokens, contraseñas ni el cuerpo completo de las peticiones; los correos se enmascaran.
- **RNF-CON-01** — Bajo peticiones concurrentes sobre el mismo producto el stock nunca queda negativo y la cantidad final coincide con la suma de los movimientos aceptados.
- **RNF-REN-01** — En DEV, con hasta 5 000 productos y carga de 5 peticiones por segundo, el p95 de la API es inferior a 800 ms excluyendo arranques en frío, y el dashboard inferior a 1,5 s.
- **RNF-OBS-01** — La API emite registros JSON estructurados con identificador de petición, operación, código de resultado y latencia, y existen alarmas de errores 5xx, errores de Lambda y estrangulamiento.
- **RNF-DUR-01** — La tabla de datos tiene recuperación a un punto en el tiempo y protección contra borrado activadas.
- **RNF-ACC-01** — La interfaz cumple los criterios básicos WCAG 2.1 AA: navegación por teclado, etiquetas en formularios y contraste suficiente.
- **RNF-COS-01** — El entorno DEV cuenta con presupuesto y alarma de coste configurados y límites de concurrencia y estrangulamiento que acotan el gasto. Una alarma de presupuesto no es un límite duro.
- **RNF-IAC-01** — Toda la infraestructura se define en Terraform con estado remoto cifrado y con bloqueo, etiquetas obligatorias y separación de DEV y PROD; `apply` requiere autorización específica y no lo ejecuta el worker de código.
- **RNF-CI-01** — Cada PR ejecuta lint, build, pruebas unitarias y de integración, escaneo de secretos y dependencias, y `terraform fmt` y `validate`; no se despliega desde PR a PROD.
- **RNF-DAT-01** — Las pruebas, semillas y capturas usan exclusivamente datos ficticios.
- **RNF-ALC-01** — El MVP no integra pagos, facturación, notificaciones propias ni servicios de terceros fuera de AWS.

## 4. Criterios de aceptación

### 4.1 Autenticación

#### CA-AUT-01 · Inicio de sesión correcto
Requisitos: RF-AUT-01, RF-AUT-03
- **Dado** un usuario ficticio del grupo `operator` con contraseña válida
- **Cuando** inicia sesión desde la pantalla de acceso
- **Entonces** vuelve a la aplicación autenticado, ve su rol `operator` en `GET /me` y la aplicación no ha recibido la contraseña

#### CA-AUT-02 · Credenciales incorrectas
Requisitos: RF-AUT-01
- **Dado** un usuario existente
- **Cuando** introduce una contraseña incorrecta
- **Entonces** no obtiene tokens y el mensaje no distingue entre usuario inexistente y contraseña errónea

#### CA-AUT-03 · Recuperación de acceso
Requisitos: RF-AUT-02
- **Dado** un usuario ficticio con correo `@example.test` en DEV
- **Cuando** solicita recuperar el acceso y confirma el código con una contraseña que cumple la política
- **Entonces** puede iniciar sesión con la nueva contraseña, y una solicitud con un correo inexistente recibe la misma respuesta visible

#### CA-AUT-04 · Rol desde el token
Requisitos: RF-AUT-03, RNF-SEG-01
- **Dado** un operador autenticado
- **Cuando** envía `POST /products` añadiendo en el cuerpo o en cabeceras un supuesto rol `admin`
- **Entonces** recibe 403 `FORBIDDEN` (o 400 por campo no declarado) y no se crea ningún producto

#### CA-AUT-05 · Sesión caducada o cerrada
Requisitos: RF-AUT-04, RNF-SEG-01
- **Dado** un token caducado, mal firmado o de otro cliente
- **Cuando** llama a cualquier operación protegida
- **Entonces** recibe 401 y no se ejecuta lógica de negocio; tras cerrar sesión la interfaz vuelve a la pantalla de acceso

#### CA-AUT-06 · Sin autorregistro
Requisitos: RF-AUT-05
- **Dado** el user pool de DEV desplegado
- **Cuando** se intenta un registro público (`SignUp`) con el cliente de la aplicación
- **Entonces** Cognito lo rechaza porque solo los administradores pueden crear usuarios

### 4.2 Productos

#### CA-PRD-01 · Alta válida
Requisitos: RF-PRD-01, RF-AUD-01
- **Dado** un administrador autenticado
- **Cuando** crea el producto SKU `demo-001`, nombre «Tornillo ficticio M4», categoría «Ferretería», unidad `unit` y stock mínimo 10
- **Entonces** recibe 201 con SKU `DEMO-001`, cantidad 0, `active: true`, `version: 1` y se registra un evento de auditoría `product.created`

#### CA-PRD-02 · SKU duplicado
Requisitos: RF-PRD-02
- **Dado** un producto existente con SKU `DEMO-001`
- **Cuando** se crea otro con SKU `Demo-001`, incluso con dos peticiones simultáneas
- **Entonces** exactamente una alta tiene éxito y las demás reciben 409 `SKU_CONFLICT`

#### CA-PRD-03 · SKU inmutable
Requisitos: RF-PRD-02, RNF-SEG-02
- **Dado** un producto existente
- **Cuando** se envía `PATCH` con un campo `sku`
- **Entonces** recibe 400 `VALIDATION_ERROR` y el producto no cambia

#### CA-PRD-04 · Edición con versión
Requisitos: RF-PRD-03, RF-AUD-01
- **Dado** un producto en `version: 3`
- **Cuando** un administrador envía `PATCH` con `version: 3` y nuevo stock mínimo, y otro envía después `PATCH` con `version: 3`
- **Entonces** la primera devuelve 200 con `version: 4` y auditoría con valores anterior y posterior, y la segunda devuelve 409 `VERSION_CONFLICT`

#### CA-PRD-05 · Operador no gestiona catálogo
Requisitos: RF-PRD-01, RF-PRD-03, RF-PRD-04
- **Dado** un operador autenticado
- **Cuando** intenta crear, editar, desactivar o reactivar un producto
- **Entonces** recibe 403 `FORBIDDEN` y no se genera auditoría

#### CA-PRD-06 · Desactivar y reactivar
Requisitos: RF-PRD-04, RF-MOV-07
- **Dado** un producto activo con movimientos
- **Cuando** el administrador lo desactiva
- **Entonces** el producto y su histórico siguen consultables, no aparece en el filtro `active=true`, un nuevo movimiento recibe 409 `PRODUCT_INACTIVE` y al reactivarlo se admiten de nuevo

#### CA-PRD-07 · Búsqueda y filtros
Requisitos: RF-PRD-05
- **Dado** 30 productos ficticios en dos categorías
- **Cuando** se busca `q=torn`, se filtra por categoría y por `belowMinimum=true` con `limit=10`
- **Entonces** solo se devuelven coincidencias por prefijo de SKU o fragmento de nombre, del filtro solicitado, con `nextCursor` hasta agotar los resultados y sin duplicados entre páginas

#### CA-PRD-08 · Validación de entrada
Requisitos: RNF-SEG-02, RF-PRD-01
- **Dado** un administrador
- **Cuando** envía un alta con SKU vacío, nombre de más de 120 caracteres, unidad no admitida, stock mínimo negativo o un campo no declarado
- **Entonces** recibe 400 `VALIDATION_ERROR` con la lista de campos inválidos y no se crea nada

### 4.3 Existencias

#### CA-STK-01 · Cantidad solo por movimientos
Requisitos: RF-STK-01, RF-PRD-01
- **Dado** un producto recién creado
- **Cuando** se consulta su stock y se intenta enviar `quantity` en el alta o la edición
- **Entonces** la cantidad es 0 y el campo `quantity` se rechaza con 400

#### CA-STK-02 · Estado de inventario
Requisitos: RF-STK-02
- **Dado** tres productos con (cantidad, mínimo) = (0, 5), (3, 5) y (8, 5)
- **Cuando** se consulta `GET /stock`
- **Entonces** sus estados son `out`, `low` y `ok`, y el filtro `status=low` devuelve solo el segundo

#### CA-STK-03 · Alertas tras movimiento
Requisitos: RF-STK-03, RF-MOV-03
- **Dado** un producto con cantidad 6 y mínimo 5 que no figura en alertas
- **Cuando** se registra una salida de 2
- **Entonces** `GET /stock/alerts` lo incluye inmediatamente después con cantidad 4, y desaparece tras una entrada de 10

### 4.4 Movimientos

#### CA-MOV-01 · Entrada válida
Requisitos: RF-MOV-01, RF-MOV-03, RF-AUD-01
- **Dado** un operador y un producto activo con cantidad 0
- **Cuando** registra `IN` de 25 con motivo `purchase` y una `Idempotency-Key` nueva
- **Entonces** recibe 201 con `quantityBefore: 0`, `quantityAfter: 25`, su usuario como responsable, y existen el movimiento y su evento de auditoría

#### CA-MOV-02 · Salida que dejaría stock negativo
Requisitos: RF-MOV-02, RF-MOV-03
- **Dado** un producto con cantidad 5
- **Cuando** se registra `OUT` de 6
- **Entonces** recibe 409 `INSUFFICIENT_STOCK`, la cantidad sigue en 5 y no se crean movimiento ni auditoría

#### CA-MOV-03 · Reintento idempotente
Requisitos: RF-MOV-04
- **Dado** un `OUT` de 2 aceptado con la clave K sobre un producto con cantidad 10
- **Cuando** se repite la misma petición con la clave K, también de forma simultánea
- **Entonces** todas las respuestas devuelven el mismo `movementId` con cabecera `Idempotent-Replayed: true` en las repeticiones y la cantidad final es 8. La repetición devuelve la respuesta original aunque el stock restante ya no permita la salida (p. ej. `OUT` de 10 sobre 10 repetido con stock 0): la clave se consulta antes que el estado del producto

#### CA-MOV-04 · Clave reutilizada con otro contenido
Requisitos: RF-MOV-04
- **Dado** una clave K ya usada para `OUT` de 2
- **Cuando** se envía K con `OUT` de 3 o sobre otro producto, incluso si ya no queda stock
- **Entonces** recibe 422 `IDEMPOTENCY_KEY_REUSED` (no 409) y el stock no cambia

#### CA-MOV-05 · Clave ausente o inválida
Requisitos: RF-MOV-04, RNF-SEG-02
- **Dado** un operador
- **Cuando** envía `POST /movements` sin `Idempotency-Key` o con una clave de menos de 16 caracteres
- **Entonces** recibe 400 `IDEMPOTENCY_KEY_REQUIRED` o `VALIDATION_ERROR` y no se modifica nada

#### CA-MOV-06 · Histórico filtrado
Requisitos: RF-MOV-05
- **Dado** 40 movimientos ficticios de dos usuarios y tres productos
- **Cuando** se filtra por producto, tipo `OUT`, usuario y un rango de fechas con paginación
- **Entonces** solo se devuelven los movimientos que cumplen todos los filtros, del más reciente al más antiguo, sin duplicados entre páginas

#### CA-MOV-07 · Inmutabilidad
Requisitos: RF-MOV-06
- **Dado** un movimiento existente
- **Cuando** se intenta `PUT`, `PATCH` o `DELETE` sobre `/movements/{movementId}`
- **Entonces** la API responde 405 o 404 sin cambios, y la corrección se realiza registrando un movimiento compensatorio con motivo `adjustment`

#### CA-MOV-08 · Fecha del hecho
Requisitos: RF-MOV-01, RNF-SEG-02
- **Dado** un operador
- **Cuando** envía `occurredAt` en el futuro o anterior a 30 días
- **Entonces** recibe 400 `VALIDATION_ERROR`; sin `occurredAt` se usa la fecha de registro

### 4.5 Auditoría

#### CA-AUD-01 · Evento completo
Requisitos: RF-AUD-01
- **Dado** cualquier mutación aceptada
- **Cuando** se consulta la auditoría de esa entidad
- **Entonces** existe exactamente un evento con actor, rol, fecha, acción, `requestId` y valores anterior y posterior, y no existe ninguna operación para modificarlo o borrarlo

#### CA-AUD-02 · Acceso restringido
Requisitos: RF-AUD-02
- **Dado** un operador y un administrador autenticados
- **Cuando** ambos consultan `GET /audit-events` con filtros de entidad y fechas
- **Entonces** el operador recibe 403 y el administrador recibe los eventos filtrados y paginados

### 4.6 Dashboard

#### CA-DSH-01 · Totales
Requisitos: RF-DSH-01
- **Dado** 5 productos activos (2 agotados, 1 bajo mínimo con existencias, 2 correctos) y 1 inactivo
- **Cuando** se consulta `GET /dashboard`
- **Entonces** devuelve 5 activos, 3 con existencias, 3 bajo mínimo y 2 agotados

#### CA-DSH-02 · Movimientos recientes e indicadores
Requisitos: RF-DSH-02, RF-DSH-03
- **Dado** 15 movimientos ficticios, 4 de ellos con más de siete días
- **Cuando** se consulta el dashboard
- **Entonces** muestra los 10 más recientes en orden inverso y los indicadores de siete días cuentan solo los 11 recientes por tipo y unidades

### 4.7 Interfaz

#### CA-UI-01 · Responsive
Requisitos: RF-UI-01
- **Dado** las vistas de productos, inventario, movimientos y dashboard
- **Cuando** se renderizan en las pruebas end-to-end a 360, 768 y 1440 px
- **Entonces** no hay desplazamiento horizontal del documento y las acciones principales son visibles y operables

#### CA-UI-02 · Acciones según rol
Requisitos: RF-UI-02
- **Dado** un operador autenticado
- **Cuando** abre la vista de productos y navega directamente a la ruta de alta o de auditoría
- **Entonces** no ve los botones de alta o edición y la ruta muestra «sin permiso» sin invocar operaciones de escritura

#### CA-UI-03 · Idioma y formatos
Requisitos: RF-UI-03
- **Dado** la interfaz cargada
- **Cuando** se muestran fechas, cantidades y mensajes de error de la API
- **Entonces** aparecen en español con formato es-ES

### 4.8 No funcionales

#### CA-SEG-01 · Cobertura de autenticación
Requisitos: RNF-SEG-01
- **Dado** el contrato `openapi.json`
- **Cuando** se ejecutan las pruebas del contrato y la prueba de integración sin token contra cada ruta
- **Entonces** todas las operaciones salvo `getHealth` declaran seguridad y responden 401 sin token

#### CA-SEG-02 · Validación estricta
Requisitos: RNF-SEG-02
- **Dado** los esquemas de petición del contrato
- **Cuando** se envían cuerpos con campos no declarados, tipos erróneos o valores fuera de rango
- **Entonces** todos devuelven 400 sin efectos y los esquemas declaran `additionalProperties: false`

#### CA-SEG-03 · Cifrado y transporte
Requisitos: RNF-SEG-03
- **Dado** el plan de Terraform de DEV
- **Cuando** se revisa con el análisis estático de IaC
- **Entonces** DynamoDB, S3 y los grupos de registros tienen cifrado en reposo, el bucket bloquea el acceso público y CloudFront redirige a HTTPS con TLS 1.2 como mínimo

#### CA-SEG-04 · Sin secretos
Requisitos: RNF-SEG-04, RNF-CI-01
- **Dado** el repositorio de la aplicación
- **Cuando** se ejecuta el escaneo de secretos en CI
- **Entonces** no hay secretos, identificadores de cuenta ni ficheros `.env` versionados, y el cliente de Cognito no tiene secreto

#### CA-SEG-05 · Registros sin datos sensibles
Requisitos: RNF-SEG-05, RNF-OBS-01
- **Dado** una petición con token y cuerpo
- **Cuando** se inspecciona su línea de registro en la prueba de integración
- **Entonces** contiene `requestId`, operación, estado y latencia, y no contiene el token, la cabecera `Authorization` ni el correo completo

#### CA-CON-01 · Concurrencia de salidas
Requisitos: RNF-CON-01, RF-MOV-02, RF-MOV-03
- **Dado** un producto con cantidad 10
- **Cuando** se envían en paralelo 20 salidas de 1 con claves distintas contra DynamoDB Local o DEV
- **Entonces** se aceptan exactamente 10, el resto recibe 409 `INSUFFICIENT_STOCK` o `CONCURRENT_UPDATE` reintentable, la cantidad final es 0 y hay 10 movimientos y 10 eventos de auditoría `movement.recorded` (`entityType = movement`, `entityId` = `movementId`). El alta del producto genera aparte su evento `product.created` (`entityType = product`), que no cuenta en este filtro

#### CA-REN-01 · Rendimiento DEV
Requisitos: RNF-REN-01
- **Dado** DEV sembrado con 5 000 productos ficticios
- **Cuando** se ejecuta la prueba de carga ligera a 5 peticiones por segundo durante 2 minutos
- **Entonces** el p95 medido es inferior a 800 ms en la API y a 1,5 s en el dashboard, y el resultado se adjunta como evidencia

#### CA-OBS-01 · Alarmas
Requisitos: RNF-OBS-01
- **Dado** el plan de Terraform de DEV
- **Cuando** se revisan los recursos
- **Entonces** existen alarmas de 5xx de la API, errores y estrangulamiento de Lambda y retención de registros definida

#### CA-DUR-01 · Protección de datos
Requisitos: RNF-DUR-01
- **Dado** el plan de Terraform de DEV
- **Cuando** se revisa la tabla
- **Entonces** tiene `point_in_time_recovery` y `deletion_protection_enabled` activados

#### CA-ACC-01 · Accesibilidad
Requisitos: RNF-ACC-01
- **Dado** las vistas principales
- **Cuando** se ejecuta la comprobación automática de accesibilidad en las pruebas end-to-end
- **Entonces** no hay infracciones de nivel serio o crítico y los formularios se completan solo con teclado

#### CA-COS-01 · Control de coste
Requisitos: RNF-COS-01
- **Dado** el plan de Terraform de DEV
- **Cuando** se revisa
- **Entonces** incluye presupuesto con alarma, concurrencia reservada de Lambda y estrangulamiento de la API, y la documentación indica que el presupuesto no es un límite duro

#### CA-IAC-01 · IaC gobernada
Requisitos: RNF-IAC-01
- **Dado** el directorio de Terraform
- **Cuando** CI ejecuta `fmt -check`, `validate` y `plan` con el rol de solo lectura
- **Entonces** pasan, todos los recursos llevan las etiquetas obligatorias, el estado es remoto, cifrado y con bloqueo, y no existe ningún paso de `apply` sin entorno protegido y aprobación

#### CA-CI-01 · Quality gates
Requisitos: RNF-CI-01
- **Dado** un PR de la aplicación
- **Cuando** se ejecuta el workflow
- **Entonces** corren lint, build, pruebas, escaneo de secretos y dependencias y validación IaC, y ningún job de PR despliega a PROD

#### CA-DAT-01 · Datos ficticios
Requisitos: RNF-DAT-01
- **Dado** las semillas y fixtures
- **Cuando** se ejecuta la prueba de higiene
- **Entonces** los correos solo usan `example.com` o `example.test` y no aparecen datos personales ni identificadores reales

#### CA-ALC-01 · Sin integraciones externas
Requisitos: RNF-ALC-01
- **Dado** las dependencias y la configuración de red de la aplicación
- **Cuando** se revisan en la revisión de seguridad
- **Entonces** no hay SDK ni llamadas a pasarelas de pago, facturación, mensajería o servicios fuera de AWS

## 5. Fuera de alcance del MVP

- Pagos, facturación, pedidos de compra o venta, proveedores y clientes.
- Notificaciones propias (correo, SMS, push); el único correo es el de recuperación que envía Cognito.
- Varios almacenes, ubicaciones, lotes, números de serie y caducidades.
- Cantidades decimales (se usan unidades enteras como `g` o `ml`).
- Gestión de usuarios desde la aplicación, MFA obligatoria y federación con proveedores externos.
- Multiinquilino, importación o exportación masiva, informes avanzados y valoración económica del stock.
- Búsqueda de texto completo a gran escala (más de unos 10 000 productos exigiría otro motor).
- Dominio propio, WAF y entorno PROD.
