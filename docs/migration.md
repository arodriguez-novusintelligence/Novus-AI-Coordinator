# ADR-0001 — De NADF a Novus AI Coordinator

**Estado:** decisión de dirección / base de migración, implementación pendiente.
**Fecha:** 2026-12-22.
**Base anterior:** `05caed00d09b86e91da4013bf65d0fcd4072785c` en `feature/nadf-foundation`.
**Respaldo íntegro:** [`archive/nadf-before-nac-2026-12-22`](https://github.com/arodriguez-novusintelligence/Novus-AI-Coordinator/tree/archive/nadf-before-nac-2026-12-22).

El árbol original contenía 480 archivos versionados. La base NAC conserva 12 archivos seleccionados de referencia, más nuevos documentos de arquitectura/gobierno/configuración. No es una migración funcional final. Las ramas de proyectos existentes no se modifican.

| Área | Decisión |
| --- | --- |
| Routing por complejidad | Conservar algoritmo y corpus como referencia; reemplazar FULL por escalado limitado y bloqueo ante incertidumbre |
| Gobernanza, presupuesto, aprobación y métricas | Conservar ideas/contratos de referencia; adaptarlos a la nueva política sin precios fijos ni autoaprobaciones |
| Contrato de runtime y esquema de referencia de credenciales | Conservar para evaluar y simplificar; no ejecutar adaptadores antiguos |
| 27 roles, flujos obligatorios, registry y meta-model extenso | Retirar del árbol activo; preservar en Git |
| Prototipos Cursor/Lovable, scripts de pipeline, workflows antiguos | Retirar del árbol activo; no reactivar automáticamente |
| Artefactos de ejecuciones, ejemplos y contextos de proyectos | Retirar del árbol activo; conservar en respaldo, no migrar datos a un MCP público |
| Documentación histórica, HTML duplicado, validadores del modelo previo | Retirar del árbol activo; preservar en Git |

Los archivos de referencia son **fuentes de diseño**, no configuración activa ni garantía de seguridad. Revisar y adaptar antes de publicar; no reusar defaults de presupuesto, nomenclaturas, precios o aprobaciones antiguas sin validación.

## Recuperación y consumidores
Para consultar cualquier archivo histórico, usar la rama de respaldo y el commit indicados. No hacer force-push, no borrar ramas históricas ni alterar proyectos consumidores. Antes de cambiar la rama por defecto, revisar integraciones y enlaces que usan `feature/nadf-foundation`, avisar a los propietarios y validar el nuevo MVP. El cambio administrativo y los merges de implementación requieren aprobación humana. El issue #131 gobierna el trabajo.
