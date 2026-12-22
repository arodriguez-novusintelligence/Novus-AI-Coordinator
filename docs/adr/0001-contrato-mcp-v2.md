# ADR 0001 — Contrato MCP v2 versionado

- Estado: propuesto (revisión cruzada pendiente con el núcleo de ciclo de vida, tarea 22)
- Fecha: 2026-12-22
- Contexto: issue #142, fase P1

## Contexto

El servidor MCP publica hoy el contrato 1.0.0 (`server/tools.mjs`): seis lecturas, `submit_job` y `cancel_job`. El roadmap #142 pide doce operaciones de ciclo de vida, planificación, infraestructura y publicación. Las operaciones deben tener esquemas estrictos, claves de idempotencia, permisos por recurso, errores estables y paginación. Los clientes actuales, como ChatGPT, no pueden romperse.

## Decisión

1. **Un módulo de contrato independiente del transporte**, `contract/mcp-v2.mjs`, con la versión `2.0.0`. Para cada herramienta define:
   - entrada estricta en zod;
   - salida resumida;
   - clase de riesgo (`read`, `plan`, `execute`, `provision`, `release`);
   - si es de escritura;
   - entornos admitidos;
   - si requiere aprobación humana verificable.
2. **Compatibilidad hacia atrás.** Las seis lecturas, `submit_job` y `cancel_job` conservan exactamente los campos de entrada de v1. Una prueba lo compara con `server/tools.mjs`.
3. **Solo DEV.** El esquema rechaza `environment: "prod"`. Publicar en PROD exigirá una versión posterior del contrato y una decisión explícita.
4. **Idempotencia obligatoria** en toda operación de escritura.
5. **Plan y aplicación separados.**
   - `plan_infrastructure` devuelve un `plan_hash`.
   - `provision_environment` exige ese hash, de modo que un cambio en el plan invalida la autorización.
   - `deploy_environment` y `rollback_deployment` exigen un SHA completo.
   - Las tres requieren siempre aprobación humana. Planificar nunca autoriza gasto.
6. **Costes sin cifras inventadas.** El coste es `{ amount, currency: "USD", basis }`. Con `basis: "unknown"`, `amount` debe ser `null`.
7. **Matriz de autorización determinista** (`contract/authorization.mjs`).
   - Deniega por defecto.
   - Concede por proyecto, operación, entorno y, para `submit_job`, por tarea.
   - Las operaciones de aprobación (`approve_job`, `revoke_job`, `resolve_job`) nunca son autorizables por MCP.
   - El núcleo vuelve a comprobar los permisos en cada llamada.
8. **Este incremento no registra herramientas nuevas en el servidor.** El catálogo publicado sigue siendo v1 hasta que Codex revise el contrato frente al núcleo de la tarea 22. La integración se hará en un PR posterior.

## Abstracciones compartidas

- `create_project` y `register_project` siguen siendo herramientas distintas. Crear implica validar el nombre y comprobar colisiones, y por defecto (`dry_run: true`) no crea nada. Registrar vincula un repositorio existente y nunca lo sobrescribe. Unificarlas mezclaría una operación sin efectos con otra que sí los tiene.
- `deploy_environment` y `rollback_deployment` comparten la forma de entrada (SHA y entorno), pero se mantienen separadas. El rollback exige comprobar la compatibilidad de datos y una autorización específica.

## Alternativas descartadas

- **Ampliar `server/tools.mjs` directamente.** Acoplaría el contrato al transporte y obligaría a cambiar el servidor antes de acordar el núcleo.
- **Esquemas JSON Schema escritos a mano.** Ya usamos zod en el servidor, y el SDK de MCP lo convierte. Mantener dos fuentes de verdad causaría divergencias.
- **Un único `execute(operation, args)` genérico.** Impide filtrar el catálogo por permisos y anunciar anotaciones de riesgo por herramienta.

## Consecuencias

- El núcleo (#22) debe aceptar estos nombres de campo o proponer cambios antes de integrarlos.
- El servidor podrá construir su catálogo desde `TOOLS_V2` y filtrarlo con `visibleTools`, sin duplicar esquemas.
- Las salidas de las lecturas v1 se validan de forma laxa: el núcleo puede añadir campos. Las salidas nuevas son estrictas.
