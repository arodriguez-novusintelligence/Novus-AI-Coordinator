# Aplicación base DEV

Ejecutar con Node 24, npm ci --ignore-scripts, npm run lint, npm run build, npm test y npm run e2e. La prueba E2E necesita Google Chrome instalado. Sirve dist en loopback y conecta al handler Node real con eventos de ejemplo. Prueba las dos anchuras y el fallo de red. Las pruebas JWT usan claims sintéticos.

La raíz estática usa /api en el mismo origen. El destino de API Gateway HTTP v2 debe definir GET /api/health público y GET /api/me con autorizador JWT de Cognito (emisor y cliente verificados, scope app/read). Autorizar invocación Lambda únicamente desde las rutas confiables del gateway. El handler index.handler en api/index.mjs recibe claims ya verificados. Los grupos admin y operator pueden consultar solo su propia identidad. No se asignan permisos de administración ni acceso a datos. Ver api/openapi.json. La base no incluye login ni usuarios.

Para datos persistentes opcionales, usar una tabla DynamoDB con claves de cadena pk y sk. Particionar por agregado y ordenar por tipo y versión. No provisionar almacenamiento para las consultas de estado o identidad. Antes de introducir mutaciones, definir transacciones, auditoría e idempotencia específicas del negocio.

## Entrega

El flujo de GitHub Actions produce un artefacto por SHA. Si se incorpora Terraform en infra/ incluir el bloqueo de proveedores revisado. Se valida sin backend ni apply. La publicación estática opcional requiere configurar fuera del repositorio un entorno DEV con revisión humana y restringido a main, y una cuenta propia DEV con bucket privado y origen HTTPS existente capaz de servir previews y /api. Limitar OIDC al repositorio y entorno DEV, audiencia sts.amazonaws.com y rol de sesión con escritura solo en previews/ del bucket autorizado. Fijar PREVIEW_REGION, PREVIEW_ROLE_ARN, PREVIEW_ACCOUNT, PREVIEW_BUCKET y PREVIEW_ORIGIN en DEV. PREVIEW_DEV en el repositorio queda deshabilitada por defecto. Solo tras autorización y presupuesto establecerla en enabled y ejecutar manualmente el flujo en main. No se publican Lambda ni Terraform.

La etapa de publicación genera una URL por SHA y ejecución, comprueba los bytes servidos y la salud de API y registra la URL en el resumen. No conmuta tráfico ni borra versiones. Para recuperar una preview verificada volver a la URL anterior, comprobar revision.txt y salud. Para corregir main revertir por PR y repetir el flujo autorizado. Si falla una comprobación, descartar esa URL y conservar la anterior. Aplicar caducidad de objetos de pruebas en el bucket bajo la política del propietario.
