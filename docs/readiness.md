# Comprobaciones previas del piloto de inventario

El generador inventoryReadiness de core/readiness-inventory.mjs describe catorce lotes de operaciones y verifica las respuestas. No implementa una aplicación, no abre conexiones ni recibe tokens, URL o parámetros de autorización. Rechaza argumentos incluso si incluyen un job. El único cliente incluido es un doble con respuestas prefijadas en tests/core/readiness-inventory.test.mjs. Para probarlo ejecutar `node --test tests/core/readiness-inventory.test.mjs`.

## Interfaz interna de prueba

Arrancar el generador sin parámetros y solicitar el primer lote con next(). Cada paso devuelve un array de solicitudes. En el cliente de prueba se inicia cada lote con Promise.all y se reanuda con next(respuestas), en el orden de las solicitudes. Las dos salidas compiten por las mismas cinco unidades. Se admiten ambos ganadores y se repite la operación ganadora para comprobar la idempotencia. Una lectura intermedia y otra final deben devolver una unidad. La comprobación de auditoría exige exactamente dos movimientos confirmados de ese SKU, con su identidad, cantidad, sentido, actor, motivo y fecha.

| Operación lógica | Respuesta normalizada |
| --- | --- |
| create | status ok o sku_exists |
| move | status ok con id, idempotency_mismatch o insufficient_stock |
| stock | status ok con units entero |
| history | status ok con events de todos los movimientos confirmados |

Los rechazos de acceso se representan mediante unauthenticated y forbidden. Se presupone alta de catálogo reservada al administrador y movimientos de operador. Los alias admin, operator y guest son identidades de prueba. Los identificadores y nombres de campos son internos. El adaptador futuro deberá contrastarlos con el contrato de la tarea 38, resolver las identidades desde credenciales aisladas y normalizar las respuestas sin ocultar errores.

## Límites

El resultado scenario_only acredita únicamente la coherencia del guion. No demuestra aislamiento entre clientes, solapamiento real de transacciones ni atomicidad en DynamoDB. No se publica como herramienta de MCP ni se habilita un cliente remoto. Una futura integración requerirá un job autorizado iniciado desde ChatGPT, un entorno DEV aislado con datos ficticios nuevos por ejecución y autorización del alcance, presupuesto y vigencia. Habrá que medir la concurrencia en la API real, verificar consistencia de las lecturas e historial completo y recoger evidencia ligada al job y al SHA. No reutilizar el SKU ficticio en un almacén compartido.
