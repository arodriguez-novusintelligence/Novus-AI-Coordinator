#!/bin/sh
# Preparar una copia nueva para la firma del administrador. Nunca instala ni registra claves.
set -eu
umask 077
test "$#" -eq 1 && test -d "$1" || { echo "Indica un directorio de salida existente." >&2; exit 1; }
src=$(CDPATH= cd -- "$(dirname "$0")" && pwd)
app="$1/NACPresence.app"
mkdir "$app"
mkdir "$app/Contents" "$app/Contents/MacOS"
plutil -lint "$src/Info.plist"
cp "$src/Info.plist" "$app/Contents/Info.plist"
swiftc -O "$src/Presence.swift" -o "$app/Contents/MacOS/nac-presence"
