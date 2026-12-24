# Reconciliador de NAC

El reconciliador observa la misma base SQLite privada de Coordinator. Usa la política de cada proyecto configurado, la cola, sus reservas y los eventos de auditoría. Funciona sin LLM. Solo escribe sus tablas de reloj, señales y evidencias. No llama a submit_job, tick ni a operaciones de autorización. Tampoco reclama, cancela, reencola ni despliega. La decisión final sigue en el worker, que comprueba las condiciones en una transacción.

## Uso local

Con Node 22.13 o superior y NAC_CONFIG apuntando a la configuración privada del servidor, ejecutar una de estas opciones desde la raíz.

- `node bin/nac-reconcile.mjs --once` procesa un ciclo si corresponde.
- `node bin/nac-reconcile.mjs --watch` revisa cada diez segundos los contadores locales. Solo consulta observadores al vencer el plazo o recibir cambios.
- `node bin/nac-reconcile.mjs --status` muestra el reloj en milisegundos Unix y los fallos consecutivos. La evidencia detallada queda en la base privada y se obtiene localmente con Reconciler.status().

No se instala ni activa ningún servicio. El intervalo predeterminado es de quince minutos. NAC_RECONCILE_MS admite un entero positivo de hasta un día. Cada base tiene un único reloj compartido. Dos procesos deben usar la misma política.

## Observación opcional

Sin configuración adicional el proceso funciona sin red, deja worker y CI desconocidos y no recomienda despachos. Para observar la presencia, inyectar NAC_STATUS_TOKEN de solo lectura con permisos list_projects, list_jobs, list_tasks y get_usage para los proyectos configurados. Se consulta exclusivamente /ops/status por HTTPS en el origen de http.publicUrl, sin redirecciones. Un sondeo de hace hasta 90 segundos indica presencia reciente. No garantiza capacidad de ejecución.

Para consultar hasta 50 PR abiertos y sus comprobaciones, NAC_RECONCILE_REPOS acepta un objeto JSON privado de proyecto a propietario/repositorio. Se usa GitHub CLI en github.com con credenciales de lectura. Sin esta opción se aprovecha la instantánea del relay de hasta quince minutos, que no certifica CI. Solo se resumen las comprobaciones asociadas al PR. Se desconoce el estado de despliegues externos. Un error de consulta conserva el análisis local, descarta observaciones externas y aplica espera exponencial desde 30 segundos, limitada al intervalo.

Un plan persistido dañado produce una evidencia mínima de fallo y espera exponencial. Si falla también el registro de esa evidencia se intenta liberar únicamente el lease adquirido y programar otra revisión. Cuando SQLite impide toda escritura, el lease caduca por tiempo y el vigilante sigue haciendo comprobaciones locales.

## Ciclos, eventos y alcance

La adquisición usa BEGIN IMMEDIATE y un lease de 60 segundos. Las consultas externas, con límite total de 45 segundos, quedan fuera de la transacción. Antes de publicar el resultado se comprueban titular y vigencia. Se conservan 96 ciclos. Se conservan las huellas de las 4096 señales más recientes para deduplicar entregas incluso tras reinicios. Una entrega anterior a esa ventana puede despertar otro ciclo de observación.

Los cambios de auditoría despiertan automáticamente el siguiente ciclo. El receptor debe comprobar la firma HMAC o la identidad del emisor y verificar la lista de proyectos autorizados antes de llamar a `signal(project, "ci", deliveryId)` y luego a `cycle()`. Este módulo no abre un webhook. Si llega una señal durante un ciclo, su contador se procesa en el siguiente.

El plan agrupa tareas por niveles topológicos y reutiliza classify. Su revisión depende de política y versión del plan de negocio. Solo incorpora el contexto de Lifecycle si coinciden tareas y dependencias. Los entregables representan requisitos del plan estructurado. Las estimaciones de coste ausentes quedan a null y timeout_ms es un límite, no una estimación de esfuerzo. Las reservas no representan consumo medido.

La lista next aplica prioridad de cola, aprobaciones, dependencias, presupuesto y presencia. Se recomienda como máximo un trabajo por defecto. Con capacidad dos se exigen motores diferentes, paralelismo explícito, rutas y espacios independientes y presupuesto conjunto. El observador es deliberadamente conservador mientras hay actividad o un resultado incierto y aplaza toda recomendación, aunque el worker pueda admitir otro trabajo independiente. La información de PR y CI es diagnóstica y nunca autoriza trabajo.
