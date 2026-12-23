#!/usr/bin/env bash
# Compila FFmpeg solo con decodificadores, para las vistas previas de audio y video del AppImage.
# La de Ubuntu arrastra codificadores, voces de síntesis y álgebra lineal que la app no usa (unos 45 MB
# comprimidos, parte con licencia GPL). Esta es LGPL.
#
# Uso: scripts/ffmpeg-minimal.sh carpeta_destino
# Necesita: gcc, make, nasm y zlib (con sus cabeceras). No vuelve a compilar si ya está hecha.
set -euo pipefail

OUT="${1:?uso: ffmpeg-minimal.sh carpeta_destino}"
VERSION=4.4.8
SHA256=c73848c4ae283d9eaee7be3b276affbc3543380483555500d0dd2c9b7e1c39c3
URL="https://ffmpeg.org/releases/ffmpeg-$VERSION.tar.xz"

# La marca incluye este script: si cambian las opciones, se vuelve a compilar.
STAMP="$VERSION $(sha256sum "$0" | cut -d' ' -f1)"
[ "$(cat "$OUT/.stamp" 2>/dev/null || true)" = "$STAMP" ] && exit 0

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
TARBALL="${XDG_CACHE_HOME:-$HOME/.cache}/tauri/ffmpeg-$VERSION.tar.xz"
sum_ok() { echo "$SHA256  $1" | sha256sum --check --status; }
if ! { [ -f "$TARBALL" ] && sum_ok "$TARBALL"; }; then
  mkdir -p "$(dirname "$TARBALL")"
  curl -fsSL --retry 3 -o "$TARBALL.part" "$URL" || { echo "ERROR: no se pudo descargar $URL" >&2; exit 1; }
  sum_ok "$TARBALL.part" || { rm -f "$TARBALL.part"; echo "ERROR: FFmpeg descargada no tiene la suma esperada" >&2; exit 1; }
  mv "$TARBALL.part" "$TARBALL"
fi
tar -xf "$TARBALL" -C "$WORK"

cd "$WORK/ffmpeg-$VERSION"
# Los filtros son los que GStreamer pide para registrar sus elementos.
./configure --prefix="$OUT" --enable-shared --disable-static \
  --disable-autodetect --enable-zlib \
  --disable-programs --disable-doc --disable-encoders --disable-muxers --disable-devices --disable-avdevice --disable-network \
  --disable-filters --enable-filter=abuffer,abuffersink,aformat,anull,buffer,buffersink,format,null,yadif \
  >/dev/null
make -j"${CARGO_BUILD_JOBS:-$(nproc)}" >/dev/null
rm -rf "$OUT"
make install >/dev/null
cp COPYING.LGPLv2.1 "$OUT/"
echo "$STAMP" > "$OUT/.stamp"
