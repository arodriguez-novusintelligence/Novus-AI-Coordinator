# NOVUS Inventory · Seguridad

Alcance: MVP del piloto en DEV. PROD queda fuera del piloto. Este documento define controles que las tareas del [plan](plan.json) deben implementar y que la revisión `inv-16-security-review` debe verificar.

## 1. Identidad y autorización

- **Autenticación**: Cognito User Pool con pantalla de acceso gestionada, flujo de código de autorización con PKCE y cliente público sin secreto. Autorregistro desactivado (`allow_admin_create_user_only = true`). `prevent_user_existence_errors = ENABLED`. Política de contraseña de 12 caracteres como mínimo con mayúsculas, minúsculas, números y símbolos. Token de acceso de 60 minutos, refresco de 12 horas en DEV y revocación de tokens habilitada.
- **Roles**: grupos de Cognito `admin` y `operator`. No se usan atributos personalizados para el rol, porque un atributo modificable por el propio usuario permitiría escalar privilegios.
- **Validación del token**: el autorizador JWT de API Gateway comprueba firma (JWKS del user pool), emisor, cliente (`client_id`/audiencia) y caducidad. La Lambda vuelve a exigir el rol de la operación a partir de `cognito:groups` del contexto verificado; nunca a partir de cabeceras o cuerpo.
- **Denegación por defecto**: el enrutador de la Lambda rechaza con 403 cualquier operación sin entrada en la matriz y con 404/405 cualquier ruta o método no declarados.

## 2. Matriz de permisos (rol × operación)

La prueba `pilots/inventory/tests/inventory.test.mjs` comprueba que esta tabla coincide con la seguridad declarada en [openapi.json](openapi.json).

| Operación | Método y ruta | admin | operator |
| --- | --- | --- | --- |
| `getHealth` | GET /health | ✅ público | ✅ público |
| `getCurrentUser` | GET /me | ✅ | ✅ |
| `listProducts` | GET /products | ✅ | ✅ |
| `createProduct` | POST /products | ✅ | ❌ |
| `getProduct` | GET /products/{productId} | ✅ | ✅ |
| `updateProduct` | PATCH /products/{productId} | ✅ | ❌ |
| `listProductMovements` | GET /products/{productId}/movements | ✅ | ✅ |
| `listStock` | GET /stock | ✅ | ✅ |
| `listLowStockAlerts` | GET /stock/alerts | ✅ | ✅ |
| `listMovements` | GET /movements | ✅ | ✅ |
| `createMovement` | POST /movements | ✅ | ✅ |
| `getMovement` | GET /movements/{movementId} | ✅ | ✅ |
| `getDashboard` | GET /dashboard | ✅ | ✅ |
| `listAuditEvents` | GET /audit-events | ✅ | ❌ |

Operaciones fuera de la API: inicio de sesión, recuperación de acceso y cierre de sesión los resuelve Cognito. La creación de usuarios y la asignación de grupos son tareas de operación en DEV, no expuestas por la aplicación.

## 3. Amenazas y mitigaciones

| # | Amenaza (STRIDE) | Mitigación | Verificación |
| --- | --- | --- | --- |
| A1 | Suplantación con token robado, caducado o de otro cliente (S) | Autorizador JWT con emisor y cliente fijados; tokens cortos; revocación; tokens solo en memoria del navegador | CA-AUT-05 |
| A2 | Escalada de privilegios del operador (E) | Rol desde `cognito:groups` verificado; matriz en servidor; esquemas estrictos sin campo de rol | CA-AUT-04, CA-PRD-05, prueba de matriz |
| A3 | Doble aplicación de un movimiento por reintento o doble clic (T) | `Idempotency-Key` obligatoria; registro en la misma transacción; hash del contenido | CA-MOV-03, CA-MOV-04 |
| A4 | Condiciones de carrera que dejan stock negativo o SKU duplicado (T) | `TransactWriteItems` con condición de versión y cantidad; reserva de SKU con `attribute_not_exists` | CA-CON-01, CA-PRD-02 |
| A5 | Manipulación o borrado del histórico (T, R) | Movimientos y auditoría inmutables; sin `DeleteItem` en el rol de la Lambda; auditoría en la misma transacción; PITR | CA-AUD-01, revisión IAM |
| A6 | Inyección en expresiones de DynamoDB o asignación masiva (T) | Valores de expresión parametrizados; `additionalProperties: false`; lista blanca de campos actualizables | CA-SEG-02 |
| A7 | XSS que roba tokens (I) | React sin `dangerouslySetInnerHTML`; cabeceras CloudFront: CSP estricta (`default-src 'self'`, `connect-src` solo a Cognito y al propio origen), `frame-ancestors 'none'`, HSTS, `X-Content-Type-Options` | Revisión y prueba de cabeceras |
| A8 | CSRF (T) | Token en cabecera `Authorization`, no en cookies; API en el mismo origen | Revisión |
| A9 | Enumeración de usuarios y fuerza bruta en el acceso (I) | `prevent_user_existence_errors`; limitación propia de Cognito; MFA TOTP opcional en DEV y recomendada para `admin` | CA-AUT-02, CA-AUT-03 |
| A10 | Filtración de datos en registros (I) | Registro estructurado con lista blanca de campos; sin cabecera `Authorization`, sin cuerpos; correo enmascarado | CA-SEG-05 |
| A11 | Exposición del bucket o del origen (I) | Bucket privado con bloqueo de acceso público y OAC; solo CloudFront lee | CA-SEG-03 |
| A12 | Denegación de servicio o de cartera (D) | Estrangulamiento de la etapa de API Gateway; concurrencia reservada de Lambda; cuerpos ≤ 16 KiB; `limit` ≤ 100; rango de fechas ≤ 366 días; presupuesto con alarma | CA-COS-01 |
| A13 | Cadena de suministro (T) | Lockfile, `npm ci --ignore-scripts`, auditoría de dependencias, acciones fijadas por SHA, Dependabot | CA-CI-01 |
| A14 | Configuración insegura de IaC (I, E) | `terraform validate` y análisis estático de IaC en CI; IAM de mínimo privilegio; revisión de seguridad obligatoria antes de `apply` | CA-IAC-01, `inv-16` |
| A15 | Credenciales de despliegue en manos de agentes (E) | OIDC de GitHub con roles separados: `plan` de solo lectura para PR y `apply` solo en el entorno protegido `dev` con aprobación; el worker de código no recibe credenciales AWS | CA-IAC-01 |

## 4. IAM de mínimo privilegio

- **Rol de la Lambda**: `dynamodb:GetItem`, `Query`, `PutItem` y `UpdateItem` (las que autorizan cada elemento de `TransactWriteItems`) solo sobre el ARN de la tabla y sus índices; `logs:CreateLogStream` y `PutLogEvents` sobre su grupo. Sin `DeleteItem`, `Scan`, `BatchWriteItem` ni comodines de recurso.
- **Rol de plan (CI en PR)**: lectura de los recursos del proyecto y del estado; sin permisos de escritura.
- **Rol de apply (entorno protegido `dev`)**: limitado a los servicios del proyecto, a la región elegida y a recursos con etiqueta `Project=novus-inventory`; límite de permisos (permissions boundary) que impide crear usuarios IAM o políticas sin límite.
- Las relaciones de confianza OIDC fijan repositorio, rama o entorno (`sub` del token de GitHub), no solo la organización.

## 5. Gestión de secretos

- La aplicación no necesita secretos: el cliente de Cognito es público con PKCE y la Lambda usa su rol IAM. Por eso no se despliega Secrets Manager.
- Los identificadores de user pool, cliente, dominio y URL de la API no son secretos, pero tampoco se versionan en el repositorio público: el workflow de despliegue los lee de las salidas de Terraform y los inyecta en el build del frontend.
- GitHub no almacena claves AWS persistentes; usa OIDC. Los identificadores de cuenta y los ARN de los roles se guardan como variables del entorno protegido, no en el código.
- Si en el futuro hiciera falta un secreto, se usaría SSM Parameter Store `SecureString` o Secrets Manager con acceso solo del rol que lo consume.
- El escaneo de secretos de CI bloquea el PR ante cualquier hallazgo.

## 6. Separación DEV/PROD

- Cuenta AWS distinta por entorno (recomendado); como mínimo, estado de Terraform, prefijos, roles OIDC y entornos de GitHub separados. Directorios `infra/envs/dev` e `infra/envs/prod` en lugar de workspaces de Terraform, para que un error de selección no apunte a PROD.
- El piloto solo define y, con autorización, aprovisiona DEV. No existe workflow ni rol de PROD en el MVP.
- Ningún job de PR despliega. El despliegue a DEV exige entorno protegido con aprobación humana y queda ligado al SHA y al hash del plan, en línea con `provision_environment` y `deploy_environment` del contrato MCP v2.
- Datos: DEV solo contiene datos ficticios; nunca se copian datos de PROD a DEV.
- Etiquetas obligatorias: `Project=novus-inventory`, `Environment=dev`, `ManagedBy=terraform`, `Owner=novus`, `NacJob=<id del job>`.

## 7. Riesgos residuales

- API Gateway sigue siendo alcanzable directamente sin pasar por CloudFront; el autorizador JWT mantiene la protección. WAF queda para PROD.
- MFA no es obligatoria en DEV. Debe decidirse para PROD.
- La alarma de presupuesto no detiene el gasto; los límites efectivos son el estrangulamiento y la concurrencia reservada.
- El correo de recuperación de Cognito en DEV usa el remitente por defecto con cuota diaria baja; suficiente para pruebas ficticias.
