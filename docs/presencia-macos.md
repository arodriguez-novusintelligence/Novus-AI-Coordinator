# Validación presencial en macOS

El cliente y el firmante deben actualizarse juntos. El firmante conserva los bytes de NAC-v1 y recibe además la plantilla y la política en JSON canónico. Comprueba ambas huellas y muestra los datos en una ventana nativa desplazable antes de solicitar la firma. Cancelar es la opción predeterminada. Se rechazan mensajes anteriores sin plantilla.

El administrador debe firmar la compilación normal con Developer ID Application y un perfil válido. Verificar los derechos efectivos de firma. Se exige com.apple.developer.team-identifier y un único grupo en keychain-access-groups con ese identificador de equipo seguido de .com.novus.nac.presence. Reservar el grupo exclusivamente para el firmante. Comprobar la cadena de confianza, el propietario y todos los directorios padre según [operación DEV](operacion-dev.md). La etiqueta v2 obliga a registrar una clave nueva. No reutilizar el registro anterior.

La prueba local de npm test en macOS compila con VALIDATE_ONLY para comprobar la entrada sin acceso al Llavero, ventanas ni biometría. Esa compilación carece de código de firma y nunca debe instalarse. La CI Linux omite esta prueba. Ninguna prueba automática sustituye el ensayo físico de firma, cancelación, revocación, expiración y rechazo desde otro ejecutable. Mantener el control cerrado hasta documentar y revisar esas pruebas.
