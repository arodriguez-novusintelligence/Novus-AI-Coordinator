# Terraform DEV en NAC

Primer adaptador de P3 para diseñar y validar una propuesta nueva. Sin permisos de AWS, lectura de estado remoto ni capacidad de aplicar cambios. Las cifras del plan representan una proyección sobre estado vacío. No acreditan la disponibilidad de nombres, cuotas, artefactos, identidad ni la existencia o ausencia de recursos en la cuenta.

## Integración

El servidor debe invocar `planInfrastructure({actor,input,policy,binary,mirror,signal})` de `core/terraform.mjs` en un ejecutor aislado. Corresponde al servidor validar OAuth, la matriz de permisos y la entrada estricta de `plan_infrastructure` antes de llamar. Solo input viene del cliente. El adaptador vuelve a exigir el grant de la operación, el actor incluido en planners, la coincidencia del proyecto y la versión exacta, y el entorno dev. El servidor debe conservar audit en su registro privado y devolver únicamente output tras validar el contrato v2. La conexión al servidor MCP queda pendiente.

La política de confianza debe vincular la instantánea del proyecto y el hash de su plan con cada solicitud. Ejemplo ficticio de una proyección de datos.

```js
const input = { project: "demo", environment: "dev", plan_version: 1 };
const policy = {
  project: "demo", environment: "dev", plan_version: 1, plan_hash: "a".repeat(64),
  account: "000000000000", region: "us-east-1", planners: ["test"],
  budget_usd_micros: 0, max_resources: 1, features: ["data"]
};
```

Se admiten nombres de proyecto de 2 a 24 caracteres en minúsculas, dígitos y guiones con letra inicial. Seleccionar solo los módulos solicitados.

| Módulo | Recursos | Dependencias |
| --- | --- | --- |
| data | DynamoDB bajo demanda, pk y sk | Protección de borrado y cifrado |
| identity | Cognito con grupos admin y operator | Alta administrativa |
| api | Lambda, API HTTP con JWT y logs de siete días | Activa identity y requiere artifact_sha256 en hexadecimal. El rol de ejecución y api.zip deben verificarse aparte antes de desplegar |
| web | S3 privado y CloudFront con acceso firmado | Dominio predeterminado |

No se crean roles, claves, zonas DNS ni certificados. La integración web con la API, sus orígenes, los permisos del rol y el despliegue de la etapa requieren una revisión posterior por aplicación.

## Validación reproducible

Instalar Terraform 1.13.5 comprobando los hashes oficiales. Preparar una sola vez el espejo en una estación de confianza con conexión al registro. El proveedor AWS 5.100.0 se fija mediante el archivo de bloqueo. Se verificaron los paquetes firmados para darwin_arm64 y linux_amd64.

```sh
export NAC_TF_BINARY="$(command -v terraform)"
export NAC_TF_MIRROR="$(mktemp -d)"
(cd templates/terraform && "$NAC_TF_BINARY" providers mirror "$NAC_TF_MIRROR")
npm ci --ignore-scripts
npm run check
npm test
```

El ejecutor debe tener el binario, el espejo y las plantillas en solo lectura, con red saliente denegada. La prueba real se omite si faltan las dos rutas o alguna de ellas. El adaptador ejecuta init con backend desactivado y lockfile de solo lectura, validate, plan sin refresco y show JSON. El proveedor recibe marcadores fijos sin valor de autenticación. No se heredan las credenciales ni las opciones de la consola. Se usa una carpeta privada distinta por llamada, que se retira al terminar. Exigir disco temporal cifrado y limpieza del volumen al destruir el ejecutor en caso de caída abrupta.

## Evidencia y límites

El hash de la proyección vincula fuentes, variables, proveedor, versión lógica, presupuesto y acciones ordenadas. No se utiliza para autorizar un plan aplicable. La paginación se vincula a ese hash. El informe privado contiene todas las acciones, riesgo, límites, región, cuenta declarada y el actor. Una sustitución o eliminación se considera destructiva. Un plan parcial o con acciones desconocidas se rechaza.

La política puede proporcionar una estimación por módulo en monthly_usd_micros mediante un modelo de consumo aprobado para la región. Si falta un módulo, la estimación es desconocida. Los valores son orientativos, en millonésimas de USD al mes, sin garantía de precio. Todo resultado queda bloqueado para ejecución, incluidos los casos con datos completos. No deben presentarse los límites de recursos o presupuesto como autorizaciones.

## Separación de operaciones futuras

1. Un servicio distinto debe verificar cuenta y región con una identidad temporal OIDC restringida por repositorio y entorno. Reemplazar la configuración local de simulación. No reutilizar su plan.
2. Leer el estado desde un backend S3 privado existente con versionado, cifrado KMS, clave segregada por cuenta, proyecto y entorno y bloqueo nativo use_lockfile. Restringir el acceso al prefijo y al fichero de bloqueo. Ver [backend S3 de Terraform](https://developer.hashicorp.com/terraform/language/backend/s3).
3. Recalcular el plan real, la deriva y los costes. Bloquear destrucciones, cambios de cuenta, artefactos o presupuestos y cualquier desviación de alcance. Exigir aprobación individual ligada al plan binario, SHA y vigencia. El administrador del estado y el ejecutor de aplicación se mantienen separados del generador.
4. Si falla el despliegue, detener promociones y verificar evidencias antes de reponer el último artefacto aprobado. Conservar datos y versiones del estado. Toda reversión de infraestructura requiere un plan nuevo, revisión y autorización. No usar destroy ni sustituir el estado de forma automática.
