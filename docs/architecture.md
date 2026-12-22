# Arquitectura objetivo — NAC (MVP)

Estado: diseño de migración; la implementación y pruebas corresponden al issue #131. No se afirma que Agent Bridge ni los clientes remotos estén conectados a este servidor.

```mermaid
flowchart TD
    C[ChatGPT / DOT / Claude / Duet] --> M[MCP autenticado]
    M --> N[NAC: reglas y autorización]
    N --> Q[Cola y estado durable]
    Q --> W[Worker aislado]
    W --> B[Adaptador Agent Bridge]
    B --> A[Claude Code]
    B --> D[Codex]
    A --> G[GitHub PR / CI]
    D --> G
    G --> N
```

## Interfaces y límites

- Servidor MCP interoperable autenticado; consultas y acciones separadas, operaciones asíncronas con identificador de job.
- Contrato de proyecto, requerimiento, tarea, ejecución, artefactos, uso y evidencia. Estados mínimos: queued, claimed, running, blocked, failed, cancelled, completed; aprobación pendiente explícita. Persistencia y reanudación, idempotencia y protección contra doble claim.
- Una fuente de verdad: evaluar Agent Bridge y reutilizar el tablero; no crear un duplicado. Adaptadores independientes para motores capaces de editar código y abrir PR; las capacidades no verificadas bloquean la ejecución.
- Routing: clasificar con señales deterministas; un ejecutor por defecto; dos como máximo inicial y solo streams independientes sin conflicto; riesgo crítico exige controles y aprobación, no todos los agentes. Si es ambiguo, pedir clarificación o bloquear.
- Presupuesto y uso: límites por ejecución, ventana y proyecto antes de arrancar; máximo dos reintentos iniciales; detener o bloquear ante límites; registrar fuente de uso real/estimado, latencia, PR, calidad, reintentos. Prohibido inventar consumo.
- Git y CI: worktree/branch aislada; tests deterministas, revisión basada en diff, no merge ni deploy automático. Estado completed requiere evidencia real y scope satisfecho.
- Integraciones: validar con cliente MCP estándar y clientes disponibles; si ChatGPT/DOT/Duet no soportan la conexión o no están accesibles, documentar la limitación y la alternativa (p. ej. GitHub). Reutilizar ejecutores nativos sin exponer shell ni credenciales.

## Validación de MVP
Prueba con tarea sencilla real y PR, dos tareas independientes, duplicación, reinicio/recuperación, timeout/cancelación, presupuesto, autorización denegada, evidencia de quality gates y benchmark reproducible contra NADF si es viable. Ver issue #131.
