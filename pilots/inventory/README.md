# Piloto NOVUS Inventory (#142 P5)

Especificación verificable del primer piloto greenfield de NAC. **No contiene la aplicación ni crea infraestructura**: el desarrollo efectivo debe originarse en una solicitud real desde ChatGPT a través de NAC.

| Fichero | Contenido |
| --- | --- |
| [requirements.md](requirements.md) | Requisitos funcionales y no funcionales numerados, criterios Dado/Cuando/Entonces y fuera de alcance |
| [openapi.json](openapi.json) | Contrato OpenAPI 3.1 del MVP (JSON porque el repositorio no tiene parser YAML y no se añaden dependencias) |
| [data-model.md](data-model.md) | Diseño single-table de DynamoDB, transacciones, idempotencia y auditoría |
| [security.md](security.md) | Matriz rol × operación, amenazas, IAM, secretos y separación DEV/PROD |
| [architecture.md](architecture.md) | Decisión de arquitectura, alternativas descartadas y coste DEV estimado |
| [plan.json](plan.json) | Plan DAG que valida con el esquema `plan` de `contract/mcp-v2.mjs` |
| [plan.meta.json](plan.meta.json) | Reparto por tarea (agente, archivos, riesgo, complejidad, estimación, pruebas), fuera del esquema estricto |

Verificación: `npm run test:inventory` (sin red ni AWS).

## Uso previsto desde ChatGPT

1. Andrés pide en ChatGPT «crear NOVUS Inventory» y ChatGPT invoca `create_project` con `dry_run: true` y después con `dry_run: false` (reserva lógica, no crea el repositorio).
2. ChatGPT invoca `plan_project` con `base_plan_version: null` y el contenido de `plan.json` como `plan`. Mientras existan `questions`, el núcleo devuelve `needs_input`.
3. Andrés responde las preguntas; ChatGPT envía una nueva versión del plan sin las preguntas ya resueltas y, si procede, `profile` con `stack`, `region`, `account_ref` y `budget_usd_micros`. El estado pasa a `pending_review`.
4. Tras la revisión humana, las tareas se crean con `create_task` usando `title`, `kind` y `risk` de `plan.meta.json`, y se envían con `submit_job` al agente sugerido. IaC y entrega (`inv-13`, `inv-14`) tienen riesgo `elevated` y exigen aprobación verificable.
5. `plan_infrastructure`, `provision_environment` y `deploy_environment` solo se usan tras autorización ligada al hash del plan y al SHA.

Ninguno de estos pasos se ha ejecutado al publicar esta especificación.
