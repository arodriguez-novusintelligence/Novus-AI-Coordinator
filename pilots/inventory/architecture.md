# NOVUS Inventory · Decisión de arquitectura

Estado: propuesta para revisión (ADR del piloto). No se ha creado ningún recurso. Los importes son estimaciones sin medir.

> **Decisión pendiente (DP-01): API Gateway HTTP API (v2) frente a REST API (v1).** La propuesta es HTTP API (sección 2, ajuste 1). Requiere la confirmación del propietario del proyecto antes de `inv-13-terraform-dev`. Consta en `plan.json` → `questions` y `decisions`, y mientras siga abierta `plan_project` devuelve `needs_input`. Si se mantiene REST, solo cambian el módulo de Terraform y el autorizador, no el contrato ni el modelo de datos.

## 1. Contexto

MVP de inventario para una pyme: pocos usuarios concurrentes (decenas), catálogo de cientos a pocos miles de productos, escrituras esporádicas pero con exigencias de corrección (stock no negativo, idempotencia, auditoría). Entorno DEV con coste próximo a cero cuando no se usa. Arquitectura inicial propuesta en el encargo: React+TS, Node.js en Lambda, API Gateway REST, DynamoDB, Cognito, S3+CloudFront, Terraform, GitHub Actions y CloudWatch.

## 2. Decisión

Se valida la arquitectura serverless propuesta con tres ajustes que reducen servicios y coste:

1. **API Gateway HTTP API (v2) en lugar de REST API (v1)**, con autorizador JWT nativo de Cognito.
2. **Una sola función Lambda** con enrutador interno para todas las operaciones, en lugar de una por endpoint.
3. **Una sola distribución CloudFront** con dos orígenes: S3 para el frontend y la API bajo `/api/*`. Mismo origen, sin CORS, y punto único para cabeceras de seguridad y un WAF futuro.

```mermaid
flowchart LR
    U[Navegador] -->|HTTPS| CF[CloudFront]
    CF -->|/ OAC| S3[(S3 privado: SPA React)]
    CF -->|/api/*| AG[API Gateway HTTP API + autorizador JWT]
    U -->|PKCE| CG[Cognito User Pool + login gestionado]
    AG --> L[Lambda Node.js 22 arm64]
    L --> D[(DynamoDB single-table)]
    L --> CW[CloudWatch Logs y alarmas]
    GH[GitHub Actions OIDC] -.plan/apply autorizado.-> TF[Terraform estado remoto S3]
```

## 3. Servicios y justificación

| Servicio | Uso | Por qué es necesario | Alternativa más simple considerada |
| --- | --- | --- | --- |
| S3 | Artefactos estáticos de la SPA y estado de Terraform | Alojamiento estático barato y privado | — |
| CloudFront | HTTPS, caché, mismo origen para la API, cabeceras de seguridad | S3 no sirve HTTPS propio; evita CORS | Amplify Hosting: añade otra herramienta fuera de Terraform |
| Cognito | Login, recuperación de acceso, grupos de rol | Requisito funcional; evita gestionar contraseñas | Auth propia: más riesgo y código |
| API Gateway HTTP API | Entrada HTTPS y validación JWT | Valida el token antes de invocar la Lambda; estrangulamiento | Lambda Function URL: sin autorizador JWT ni estrangulamiento por ruta |
| Lambda (1 función) | Lógica de negocio | Pago por uso, sin servidores encendidos | Contenedores: coste fijo |
| DynamoDB (1 tabla) | Productos, movimientos, auditoría, idempotencia | Transacciones condicionales y TTL; coste por uso | RDS: coste fijo y VPC |
| CloudWatch | Registros, métricas y 3 alarmas | Observabilidad mínima exigida | — |
| AWS Budgets | Alarma de coste | Aviso temprano (no es límite duro) | — |
| IAM + OIDC de GitHub | Roles de Lambda, plan y apply | Sin claves persistentes | — |

No se despliegan: VPC, NAT, Secrets Manager, KMS de cliente, SQS, EventBridge, Step Functions, X-Ray, WAF, Route 53 ni ACM (se usa el dominio de CloudFront).

## 4. Alternativas descartadas

| Alternativa | Motivo del descarte |
| --- | --- |
| API Gateway REST API | Más caro (unos 3,50 USD por millón frente a 1 USD), configuración más extensa y autorizador Cognito equivalente. Sus ventajas (WAF directo, validación de peticiones, planes de uso) no son necesarias en DEV; el WAF puede asociarse a CloudFront. Se reconsidera si PROD exige WAF directo en la API o planes de uso. |
| Una Lambda por endpoint | 15 funciones, roles y grupos de registros sin beneficio a este volumen; más arranques en frío. |
| RDS/Aurora PostgreSQL | Consultas flexibles, pero coste mínimo mensual, VPC y gestión de conexiones. Las reglas de concurrencia se resuelven con transacciones condicionales de DynamoDB. |
| Aurora Serverless v2 o DSQL | Coste mínimo o complejidad superiores a lo que justifica el MVP. |
| Varias tablas DynamoDB | Más recursos y permisos; las transacciones funcionarían igual, pero la tabla única reduce Terraform e IAM. |
| ECS/Fargate o App Runner | Coste fijo continuo y más superficie operativa. |
| AppSync (GraphQL) | Otro paradigma y resolvers; no aporta a un CRUD con reglas transaccionales. |
| Amplify Gen 2 | Rápido, pero introduce un segundo sistema de IaC; el roadmap #142 prioriza Terraform. |
| OpenSearch para búsqueda | Coste fijo alto; la búsqueda por prefijo y fragmento basta hasta unos 10 000 productos. |
| Contador materializado para el dashboard | Ítem caliente y lógica adicional; se calcula al leer mientras el catálogo sea pequeño. |

## 5. Parámetros recomendados

- Lambda: Node.js 22 (`nodejs22.x`), arm64, 256 MB, 10 s de tiempo límite, concurrencia reservada 10 en DEV.
- API: estrangulamiento de etapa de 20 rps y ráfaga de 40 en DEV; cuerpo máximo 16 KiB validado en la Lambda.
- Registros: retención de 14 días en DEV.
- DynamoDB: bajo demanda, PITR, protección contra borrado, TTL en `ttl`.
- Terraform ≥ 1.10 con backend S3 cifrado, versionado y bloqueo nativo (`use_lockfile`), sin tabla de bloqueo adicional.
- Frontend: Vite + React + TypeScript; autenticación con librería OIDC estándar (PKCE); pruebas con Vitest y Playwright.

## 6. Estimación de coste DEV mensual

Supuestos: una región de la UE, uso de pruebas (≤ 50 000 peticiones/mes, ≤ 1 GB de datos, ≤ 2 GB de registros, ≤ 10 usuarios), precios públicos de lista conocidos a la fecha de redacción **sin verificar en la calculadora de AWS** y **sin contar niveles gratuitos**, porque dependen de la antigüedad y el uso de la cuenta.

| Servicio | Bajo (USD) | Esperado (USD) | Alto (USD) | Comentario |
| --- | --- | --- | --- | --- |
| DynamoDB bajo demanda + PITR | 0,05 | 0,30 | 1,50 | Transacciones al doble de unidades |
| Lambda | 0,00 | 0,10 | 1,00 | Arm64, 256 MB |
| API Gateway HTTP API | 0,01 | 0,05 | 0,50 | ~1 USD por millón |
| Cognito | 0,00 | 0,00 | 0,50 | Hasta 10 000 MAU sin coste en los niveles Lite/Essentials según la tarifa conocida |
| CloudFront + S3 | 0,05 | 0,30 | 2,00 | Tráfico de pruebas |
| CloudWatch (registros y alarmas) | 0,30 | 1,00 | 5,00 | Mayor incertidumbre: verbosidad de registros |
| Estado de Terraform (S3) | 0,01 | 0,02 | 0,10 | — |
| AWS Budgets | 0,00 | 0,00 | 0,00 | Dos presupuestos sin coste |
| **Total** | **≈ 0,5** | **≈ 2** | **≈ 11** | Con margen de error, tope de planificación **15 USD/mes** |

No incluido: coste de los modelos (Claude/Codex) y de GitHub Actions, WAF (+5 a 10 USD/mes si se añade), dominio propio y Route 53 (+0,5 USD/mes por zona), cargas o ataques que superen el estrangulamiento. El rango se traslada al campo `estimate` de [plan.json](plan.json) en millonésimas de dólar (0,5 a 15 USD). Antes de aprovisionar debe recalcularse con la calculadora de AWS para la región elegida y fijarse el presupuesto del proyecto (`budget_usd_micros`).

## 7. Consecuencias

- Coste casi nulo en reposo y sin servidores que mantener.
- Las reglas críticas dependen de transacciones condicionales: se prueban con DynamoDB Local en CI antes de cualquier despliegue.
- Búsqueda y dashboard calculados al leer: límite de escala documentado (~10 000 productos).
- La desviación respecto a «API Gateway REST» es la decisión pendiente DP-01 y debe confirmarla el propietario del proyecto. Si se mantiene REST, solo cambian el módulo de Terraform y el autorizador, no el contrato ni el modelo de datos.

## 8. Mapeo de la plantilla `node-web/v1` (#150) al plan

`inv-02-repo-bootstrap` parte de la plantilla `templates/node-web/v1` del NAC. Antes de generar la base, el mapeo queda así:

| Plantilla `node-web/v1` | Plan del piloto | Regla |
| --- | --- | --- |
| `src/` (React + TS) | `apps/web/` | Se mueve sin cambios de comportamiento. |
| `api/index.mjs` (Lambda HTTP v2) | `services/api/` | Se conserva el enrutado por `event.routeKey` y se amplía con denegación por defecto (`inv-06-auth-api`). |
| `api/openapi.json` | `docs/openapi.json` (= `pilots/inventory/openapi.json`) | Se sustituye por el contrato congelado en `inv-01`. |
| `GET /api/health` | `GET /health` · `getHealth` | Las rutas de `openapi.json` son relativas a `servers[0].url = /api`. CloudFront reenvía `/api/*` sin reescribir, así que la clave de ruta de HTTP API es `MÉTODO /api<ruta>` (p. ej. `POST /api/movements`). |
| `GET /api/me` | `GET /me` · `getCurrentUser` | Igual que la anterior. Devuelve `subject` y `role`. |
| Autorizador: `token_use = access`, ámbito `app/read`, grupos `admin`/`operator` | `cognitoJwt` + `cognito:groups` | El ámbito `app/read` es el ámbito mínimo común del autorizador para toda ruta autenticada. La autorización por operación sigue siendo por rol en la Lambda (security.md), no por ámbito. |
| `.github/workflows/verify.yml` | `inv-03-ci-base` | Se adapta al monorepo. El despliegue sigue fuera de alcance hasta un aprovisionamiento autorizado. |
| Contrato de datos opcional con `pk`/`sk` | Tabla de data-model.md con `PK`/`SK` y GSI | Prevalece data-model.md. |

Ningún archivo de la plantilla aporta rutas de inventario. Las 13 operaciones restantes de `plan.api` se añaden sobre ese enrutador en `inv-07-api-products`, `inv-08-api-movements` e `inv-09-api-stock-dashboard-audit`.
