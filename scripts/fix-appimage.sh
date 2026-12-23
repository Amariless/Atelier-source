#!/usr/bin/env bash
# Quita del AppImage las bibliotecas de Wayland que empaqueta linuxdeploy y lo vuelve a armar.
#
# Por qué: con libwayland-client.so.0 dentro, WebKitGTK usa SU copia con el Mesa/EGL del sistema (que espera
# otra) y falla con "Could not create default EGL display: EGL_BAD_PARAMETER": la ventana abre en negro en
# equipos con otro Mesa (reproducido en CachyOS con Mesa reciente). Sin ella usa la del sistema y funciona.
#
# Uso: scripts/fix-appimage.sh ruta/Atelier_x.y.z_amd64.AppImage
# Sustituye el archivo, y falla si el resultado todavía lleva la biblioteca. No firma: de eso se encarga
# scripts/release.sh, después, sobre el archivo ya arreglado.
set -euo pipefail

APPIMAGE="$(readlink -f "${1:?uso: fix-appimage.sh archivo.AppImage}")"
CACHE="${XDG_CACHE_HOME:-$HOME/.cache}/tauri"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

# appimagetool viene dentro del complemento que Tauri ya descargó para empaquetar.
PLUGIN="$CACHE/linuxdeploy-plugin-appimage.AppImage"
[ -x "$PLUGIN" ] || { echo "No encuentro $PLUGIN (¿se corrió «tauri build» antes?)" >&2; exit 1; }
mkdir "$WORK/tool" "$WORK/src"
( cd "$WORK/tool" && "$PLUGIN" --appimage-extract >/dev/null )
TOOL="$WORK/tool/squashfs-root/usr/bin/appimagetool"
[ -x "$TOOL" ] || { echo "No encuentro appimagetool dentro del complemento" >&2; exit 1; }

# Se saca el contenido del AppImage (sin ejecutar la aplicación).
( cd "$WORK/src" && "$APPIMAGE" --appimage-extract >/dev/null )
EXTRACTED="$WORK/src/squashfs-root"
[ -d "$EXTRACTED" ] || { echo "No se pudo extraer $APPIMAGE" >&2; exit 1; }

find "$EXTRACTED" -name 'libwayland-client.so*' -print -delete

OUT="$WORK/nuevo.AppImage"
# Se conserva el "runtime" del AppImage original (sus primeros bytes): así no se descarga nada.
head -c "$("$APPIMAGE" --appimage-offset)" "$APPIMAGE" > "$WORK/runtime"
ARCH=x86_64 "$TOOL" --runtime-file "$WORK/runtime" "$EXTRACTED" "$OUT" >/dev/null 2>&1
chmod +x "$OUT"

# Comprobación: el resultado NO debe llevar libwayland-client y debe seguir siendo un AppImage.
CHECK="$WORK/check"; mkdir "$CHECK"
( cd "$CHECK" && "$OUT" --appimage-extract >/dev/null )
if find "$CHECK/squashfs-root" -name 'libwayland-client.so*' | grep -q .; then
  echo "ERROR: el AppImage nuevo todavía lleva libwayland-client" >&2; exit 1
fi
[ -x "$CHECK/squashfs-root/AppRun" ] || { echo "ERROR: el AppImage nuevo no tiene AppRun" >&2; exit 1; }

mv "$OUT" "$APPIMAGE"
echo "AppImage sin libwayland-client: $APPIMAGE"
