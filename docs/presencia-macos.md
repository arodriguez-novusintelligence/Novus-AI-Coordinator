# Validación presencial en macOS

El cliente y el firmante deben actualizarse juntos. El firmante conserva los bytes de NAC-v1 y recibe además la plantilla y la política en JSON canónico. Comprueba ambas huellas y muestra los datos en una ventana nativa desplazable antes de solicitar la firma. Cancelar es la opción predeterminada. Se rechazan mensajes anteriores sin plantilla.

El administrador debe firmar la compilación normal con Developer ID Application y un perfil válido. Verificar los derechos efectivos de firma. Se exige com.apple.developer.team-identifier y un único grupo en keychain-access-groups con ese identificador de equipo seguido de .com.novus.nac.presence. Reservar el grupo exclusivamente para el firmante. Comprobar la cadena de confianza, el propietario y todos los directorios padre según [operación DEV](operacion-dev.md). La etiqueta v2 obliga a registrar una clave nueva. No reutilizar el registro anterior.

La prueba local de npm test en macOS compila con VALIDATE_ONLY para comprobar la entrada sin acceso al Llavero, ventanas ni biometría. Esa compilación carece de código de firma y nunca debe instalarse. La CI Linux omite esta prueba. Ninguna prueba automática sustituye el ensayo físico de firma, cancelación, revocación, expiración y rechazo desde otro ejecutable. Mantener el control cerrado hasta documentar y revisar esas pruebas.

## Preparación del paquete

El derecho de acceso al grupo del Llavero requiere un perfil compatible. Consultar [TN3125 de Apple](https://developer.apple.com/documentation/technotes/tn3125-inside-code-signing-provisioning-profiles). Desde la raíz del repositorio, ejecutar `sh mac/build-presence.sh "$directorio_privado"` con un directorio existente fuera del repositorio. Se crea NACPresence.app con Info.plist y Contents/MacOS/nac-presence. El proceso rechaza un paquete preexistente. El resultado aún requiere aprovisionamiento y firma de distribución.

1. El administrador debe comprobar que su perfil Developer ID autoriza el identificador com.novus.nac.presence y los derechos del equipo y del grupo exclusivo. Copiarlo a `NACPresence.app/Contents/embedded.provisionprofile` antes de firmar el paquete completo con Developer ID Application, los derechos autorizados y el entorno de ejecución reforzado. Mantener el perfil y las credenciales fuera del repositorio.
2. Verificar con `codesign --verify --strict --verbose=2 NACPresence.app` y revisar la identidad, el equipo y los derechos efectivos con `codesign -d --verbose=4 --entitlements :- NACPresence.app`. Detenerse ante cualquier discrepancia. Repetir las verificaciones tras instalar.
3. Instalar el paquete completo con propietario root. Los directorios y el ejecutable deben permitir acceso al operador y los archivos deben ser legibles para él. Revisar también las ACL. Ningún agente debe poder sustituir el paquete o sus padres. El cliente admite por defecto `/Library/PrivilegedHelperTools/NACPresence.app`. El campo opcional `presenceBundle` del JSON privado NAC_MAC también admite `/usr/local/libexec/NACPresence.app` si toda la ruta está protegida. Se rechazan enlaces simbólicos en los elementos comprobados, permisos de escritura de grupo u otros y perfiles vacíos o ausentes. No hay alternativa automática al ejecutable antiguo.

## Registro y plazos

Ejecutar el comando enroll del binario instalado solo durante el registro presencial. Un segundo registro con la misma etiqueta se rechaza. Si hay varias claves o una quedó invalidada, detener el proceso, revocar la asociación anterior y pedir al administrador que revise y retire las claves afectadas antes de repetir el registro. El firmante nunca borra claves. Probar en hardware dos registros simultáneos, el rechazo de duplicados y la firma con una única clave válida.

El cliente espera como máximo 55 segundos por el proceso de firma. La vigencia del mensaje es de 60 segundos desde su creación, incluida la lectura del diálogo y la confirmación biométrica. Si caduca, revisar el estado y generar una solicitud nueva. Nunca reutilizar la firma. La prueba local de compilación se omite con aviso cuando falta swiftc en macOS.
