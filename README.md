# Novus AI Coordinator (NAC)

Evolución de Novus AI Development Framework (NADF). Coordinador ligero, independiente de proveedor, para ejecutar tareas de desarrollo por medio de Claude Code y Codex, reutilizando Agent Bridge cuando sus capacidades se verifiquen.

**Estado:** base de migración, no es todavía un servidor MCP ejecutable. El desarrollo del MVP pertenece al [issue #131](https://github.com/arodriguez-novusintelligence/Novus-AI-Coordinator/issues/131). No desplegar ni presentar integraciones como operativas hasta probarlas.

## Objetivo del MVP
- MCP remoto autenticado para clientes compatibles de ChatGPT, DOT, Claude y Claude Duet; soporte local opcional.
- Un tablero y una fuente de verdad. Cola durable y ejecución real por adaptadores, no otro conjunto de agentes especializados obligatorios.
- Un ejecutor por defecto; dos concurrentes como máximo inicial para tareas independientes.
- Reglas deterministas, presupuestos, cancelación, evidencia de PR, quality gates y aprobación humana de acciones sensibles.

## Documentación
- [Arquitectura objetivo](docs/architecture.md)
- [Seguridad](SECURITY.md)
- [Migración y activos reutilizables](docs/migration.md)
- [Política de ejemplo, no operativa](config/policy.example.json)
- [Reglas de colaboración](AGENTS.md)

El legado completo permanece en la rama `archive/nadf-before-nac-2026-12-22` (commit `05caed00d09b86e91da4013bf65d0fcd4072785c`). Los archivos de `migration/reference/` son material de referencia no ejecutable: los agentes deben adaptarlos a NAC, no reintroducir la ejecución NADF.

© Novus Intelligence Solutions.
