#!/usr/bin/env bash
# Quita del AppImage las bibliotecas de Wayland que empaqueta linuxdeploy y lo vuelve a armar.
#
# Por qué: con libwayland-client.so.0 dentro, WebKitGTK usa SU copia con el Mesa/EGL del sistema (que espera
# otra) y falla con "Could not create default EGL display: EGL_BAD_PARAMETER": la ventana abre en negro en
# equipos con otro Mesa (reproducido en CachyOS con Mesa reciente). Sin ella usa la del sistema y funciona.
#
# De paso fija el "runtime" (lo que monta y arranca el AppImage): el estático de type2-runtime, con versión
# y suma comprobadas. No necesita libfuse2, que las distros recientes ya no traen.
#
# Uso: scripts/fix-appimage.sh ruta/Atelier_x.y.z_amd64.AppImage
# Sustituye el archivo, y falla si el resultado todavía lleva la biblioteca. No firma: de eso se encarga
# scripts/release.sh, después, sobre el archivo ya arreglado.
set -euo pipefail

APPIMAGE="$(readlink -f "${1:?uso: fix-appimage.sh archivo.AppImage}")"
CACHE="${XDG_CACHE_HOME:-$HOME/.cache}/tauri"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

RUNTIME_VERSION=20251108
RUNTIME_SHA256=2fca8b443c92510f1483a883f60061ad09b46b978b2631c807cd873a47ec260d
RUNTIME="$CACHE/type2-runtime-$RUNTIME_VERSION-x86_64"
RUNTIME_URL="https://github.com/AppImage/type2-runtime/releases/download/$RUNTIME_VERSION/runtime-x86_64"

sum_ok() { echo "$RUNTIME_SHA256  $1" | sha256sum --check --status; }
if ! { [ -f "$RUNTIME" ] && sum_ok "$RUNTIME"; }; then
  mkdir -p "$CACHE"
  curl -fsSL --retry 3 -o "$RUNTIME.part" "$RUNTIME_URL" || { echo "ERROR: no se pudo descargar $RUNTIME_URL" >&2; exit 1; }
  sum_ok "$RUNTIME.part" || { rm -f "$RUNTIME.part"; echo "ERROR: el runtime descargado no tiene la suma esperada" >&2; exit 1; }
  mv "$RUNTIME.part" "$RUNTIME"
fi

# appimagetool viene dentro del complemento que Tauri ya descargó para empaquetar.
# Desde la CLI 2.13, Tauri lo guarda en una subcarpeta.
PLUGIN="$CACHE/linuxdeploy-plugin-appimage-x86_64/linuxdeploy-plugin-appimage.AppImage"
[ -x "$PLUGIN" ] || PLUGIN="$CACHE/linuxdeploy-plugin-appimage.AppImage"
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

# Tauri deja .DirIcon apuntando a la carpeta de compilación: en otro equipo ese enlace está roto y los
# lanzadores muestran un icono genérico. Se rehace relativo.
find "$EXTRACTED" -type l -lname '*.AppDir/*' -print0 | while IFS= read -r -d '' link; do
  target="$(readlink "$link")"
  ln -sfnr "$EXTRACTED/${target##*.AppDir/}" "$link"
done

# La FFmpeg de Ubuntu se cambia por una solo con decodificadores (ver ffmpeg-minimal.sh). Solo en
# compilaciones sobre Ubuntu 22.04, que llevan FFmpeg 4.4.
if [ -f "$EXTRACTED/usr/lib/libavcodec.so.58" ]; then
  SCRIPTS="$(dirname "$(readlink -f "$0")")"
  FFMPEG="${FFMPEG_DIR:-$CACHE/ffmpeg-min}"
  "$SCRIPTS/ffmpeg-minimal.sh" "$FFMPEG"
  python3 -I "$SCRIPTS/appimage-ffmpeg.py" "$EXTRACTED" "$FFMPEG"
  install -Dm644 "$FFMPEG/COPYING.LGPLv2.1" "$EXTRACTED/usr/share/doc/ffmpeg/COPYING.LGPLv2.1"
fi

# Textos de licencia de las bibliotecas que van dentro (donde hay dpkg, como en la compilación de GitHub).
if command -v dpkg >/dev/null 2>&1; then
  find "$EXTRACTED/usr/lib" -name '*.so*' ! -name 'libavcodec.so*' ! -name 'libavformat.so*' ! -name 'libavutil.so*' ! -name 'libavfilter.so*' ! -name 'libsw*' -printf '*/%f\n' | sort -u | { xargs -r dpkg -S 2>/dev/null || true; } |
    sed 's|: /.*||' | tr ',' '\n' | sed 's/^ *//; s/:.*//' | sort -u |
    while read -r pkg; do
      if [ -f "/usr/share/doc/$pkg/copyright" ]; then
        install -Dm644 "/usr/share/doc/$pkg/copyright" "$EXTRACTED/usr/share/doc/$pkg/copyright"
      fi
    done
fi

OUT="$WORK/nuevo.AppImage"
# Al extraer, las carpetas quedan solo para su dueño: el appimagetool reciente se niega a empaquetarlas (y otra
# cuenta del equipo no podría abrir el programa).
chmod -R a+rX "$EXTRACTED"
if ! ARCH=x86_64 "$TOOL" --runtime-file "$RUNTIME" "$EXTRACTED" "$OUT" >"$WORK/appimagetool.log" 2>&1; then
  tail -30 "$WORK/appimagetool.log" >&2
  echo "ERROR: appimagetool no pudo volver a armar el AppImage" >&2; exit 1
fi
chmod +x "$OUT"

# Comprobación: el resultado NO debe llevar libwayland-client y debe seguir siendo un AppImage.
CHECK="$WORK/check"; mkdir "$CHECK"
( cd "$CHECK" && "$OUT" --appimage-extract >/dev/null )
if find "$CHECK/squashfs-root" -name 'libwayland-client.so*' | grep -q .; then
  echo "ERROR: el AppImage nuevo todavía lleva libwayland-client" >&2; exit 1
fi
[ -x "$CHECK/squashfs-root/AppRun" ] || { echo "ERROR: el AppImage nuevo no tiene AppRun" >&2; exit 1; }
BROKEN="$(find "$CHECK/squashfs-root" -xtype l -printf '%P -> %l\n')"
[ -z "$BROKEN" ] || { echo "ERROR: el AppImage nuevo lleva enlaces rotos: $BROKEN" >&2; exit 1; }
# Un runtime dinámico pediría libfuse2 al usuario.
# ldd sale con error ante un ejecutable estático: se mira lo que dice, no su código de salida.
LINKS="$(LC_ALL=C ldd "$OUT" 2>&1 || true)"
case "$LINKS" in
  *"statically linked"*|*"not a dynamic executable"*) ;;
  *) echo "ERROR: el runtime del AppImage no es estático" >&2; exit 1 ;;
esac

mv "$OUT" "$APPIMAGE"
echo "AppImage listo (sin libwayland-client, runtime estático $RUNTIME_VERSION): $APPIMAGE"
