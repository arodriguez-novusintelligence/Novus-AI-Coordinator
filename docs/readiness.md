# Comprobaciones previas del piloto de inventario

El generador inventoryReadiness de core/readiness-inventory.mjs describe doce lotes de operaciones y verifica las respuestas. No implementa una aplicación, no abre conexiones ni recibe tokens, URL o parámetros de autorización. Rechaza argumentos incluso si incluyen un job. El único cliente incluido es un doble con respuestas prefijadas.

Ejecutar `node --test tests/core/readiness-inventory.test.mjs`. Si existe pilots/inventory/ se comprobarán también openapi.json y plan.json. Para revisar una rama independiente, ejecutar `NAC_INVENTORY_SPEC=/ruta/al/contrato node --test tests/core/readiness-inventory.test.mjs`. La prueba de compatibilidad comprueba operaciones, roles, códigos de estado, campos requeridos, cabecera de idempotencia y el alcance de concurrencia del plan. No valida íntegramente el esquema OpenAPI.

## Interfaz interna de prueba

Arrancar el generador sin parámetros y solicitar el primer lote con next(). En el doble de prueba se inicia cada lote con Promise.all y se reanuda con next(respuestas), en el orden de las solicitudes. Cada solicitud identifica una operación de OpenAPI por operationId, un alias de usuario y los parámetros que procedan. Cada respuesta proyecta status HTTP, body y headers con Idempotent-Replayed normalizado a booleano. Las respuestas de prueba solo incluyen los campos relevantes para las comprobaciones.

- Dos altas de un SKU con distinto uso de mayúsculas deben producir un 201 y un 409 SKU_CONFLICT. El operador recibe 403 y el invitado 401.
- Una entrada simultánea repetida de diez unidades genera un solo movimiento. La misma clave con otro contenido recibe 422 y la clave ausente 400.
- Veinte salidas de una unidad con claves distintas sobre diez unidades deben producir diez éxitos y diez rechazos por stock o conflicto reintentable. Verificar los saldos intermedios sin depender del orden de finalización y repetir una salida aceptada.
- La cantidad final debe ser cero. Exigir en el entorno de prueba aislado once movimientos y once eventos de auditoría, uno por la entrada inicial y diez por las salidas. Solo el administrador puede leer la auditoría.

## Límites

El resultado scenario_only acredita únicamente la coherencia del guion. No demuestra aislamiento entre clientes, solapamiento real de transacciones ni atomicidad en DynamoDB. No se publica como herramienta de MCP ni se habilita un cliente remoto. Una futura integración requerirá un job autorizado iniciado desde ChatGPT, un entorno DEV aislado con datos ficticios nuevos por ejecución y autorización del alcance, presupuesto y vigencia. Habrá que medir la concurrencia en la API real, verificar consistencia de las lecturas e historial completo y recoger evidencia ligada al job y al SHA. No reutilizar el SKU ficticio en un almacén compartido.
