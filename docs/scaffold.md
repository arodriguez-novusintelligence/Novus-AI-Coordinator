# Plantilla de aplicación y entrega DEV

La plantilla node-web/v1 prepara una base técnica independiente del dominio. No ejecuta trabajos ni desarrolla NOVUS Inventory. La creación del piloto exige una solicitud real desde ChatGPT, una tarea autorizada y el worker remoto.

## Uso interno

Leer la respuesta interna de Lifecycle.request para get_project_status con plan_version actual. El adaptador MCP presenta un formato distinto. Conservar la respuesta interna en un archivo privado fuera del control de versiones. El estado debe ser pending_review y el perfil histórico debe contener los identificadores de stack node y react. La fase de generación verifica la huella y prepara archivos. La huella comprueba coherencia y no acredita permiso de ejecución.

- Ejecutar `node bin/nac-scaffold.mjs estado.json` para examinar el manifiesto sin escribir.
- En una carpeta privada aislada del trabajo, ejecutar `node bin/nac-scaffold.mjs estado.json --output destino`. El destino debe ser nuevo y su padre confiable. La ruta la fija el ejecutor local. Nunca aceptar rutas, scripts o fragmentos de código del plan. Si falla la escritura, descartar el directorio incompleto y repetir en uno nuevo.
- Seguir el README generado para verificar el resultado. El manifiesto de salida registra versión del plan, proyecto, huella de plantilla y huella del plan. La base no incluye datos privados de la solicitud.
- Para extender el catálogo añadir una versión en templates con rutas explícitas en core/scaffold.mjs, comprobación del perfil y pruebas de generación. Cada plantilla aporta su propio pipeline.

## Alcance del primer incremento

React y TypeScript muestran el estado real de la API. El adaptador Node para Lambda y HTTP v2 contempla una consulta de salud y una consulta de identidad con autorizador JWT externo. El contrato de datos opcional utiliza claves pk y sk. Se debe incorporar la salida revisada del adaptador Terraform bajo infra/ cuando aplique, incluyendo el bloqueo de proveedores. Los grupos Cognito y el scope deben coincidir con la configuración del autorizador. No se crean cuentas, tablas, repositorios ni infraestructura.

El pipeline es un archivo de la plantilla y queda inactivo en NAC. Prepara validaciones, artefactos, preview web para un destino DEV ya autorizado y verificación de bytes y salud. La versión anterior queda intacta. El despliegue de Lambda, el cambio de tráfico y el aprovisionamiento requieren adaptadores y aprobaciones independientes. Las pruebas locales no validan los permisos AWS, el flujo de GitHub ejecutado ni una publicación remota.

La CI de NAC ejecuta las pruebas de API desde una copia generada sin dependencias y verifica la sintaxis de los scripts de compilación y navegador. Si existe templates/terraform/ también contrasta las rutas, los permisos, el scope y el enrutamiento de CloudFront con la plantilla de infraestructura. Para probar una rama independiente se puede apuntar NAC_TERRAFORM_TEMPLATE al directorio de su plantilla. Es una comprobación estática de las dos plantillas, sin ejecutar Terraform ni probar una API desplegada.
