# Activos seleccionados del legado NADF (solo referencia)

Extraídos sin modificar del commit `05caed00d09b86e91da4013bf65d0fcd4072785c`. No son runtime, no se cargan automáticamente, no se ejecutan como un pipeline. Sus decisiones, nombres de agentes, perfiles, políticas, importaciones y esquemas son históricos. El nuevo servicio debe implementar y probar contratos simplificados conforme al issue #131.

| Origen en NADF | Archivo conservado |
| --- | --- |
| `.nadf/global/complexity-routing/routing-rules.yml` | `routing/routing-rules.yml` |
| `.nadf/global/complexity-routing/execution-profiles.yml` | `routing/execution-profiles.yml` |
| `prototypes/m6-cloud-agent/src/complexity-routing/decide.ts` | `routing/src/decide.ts` |
| `prototypes/m6-cloud-agent/src/complexity-routing/profile.ts` | `routing/src/profile.ts` |
| `prototypes/m6-cloud-agent/src/complexity-routing/types.ts` | `routing/src/types.ts` |
| `prototypes/m6-cloud-agent/src/complexity-routing/index.ts` | `routing/src/index.ts` |
| `prototypes/m6-cloud-agent/tests/complexity-routing/corpus.json` | `routing/corpus.json` |
| `enterprise-governance/budget-policy.yml` | `governance/budget-policy.yml` |
| `enterprise-governance/human-approval-model.yml` | `governance/human-approval-model.yml` |
| `docs/runtime/agent-runtime-contract.md` | `runtime/agent-runtime-contract.md` |
| `schemas/credential-reference.schema.json` | `security/credential-reference.schema.json` |
| `.nadf/global/metrics/metrics-schema.json` | `observability/metrics-schema.json` |

El resto está disponible íntegramente en `archive/nadf-before-nac-2026-12-22`. No trasladar datos privados ni precios/modelos históricos como reglas activas.
