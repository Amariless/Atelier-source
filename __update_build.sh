#!/bin/bash
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# Carpeta donde se instala; se puede pasar como primer argumento o con ATELIER_INSTALL_DIR.
DEST="${1:-${ATELIER_INSTALL_DIR:-$HOME/Programas/Atelier}}"
OUT="$(mktemp -t atelier_cargo_out.XXXXXX)"
cd "$ROOT" || exit 1
echo "[1/2] Compilando..."
cd src-tauri || exit 1
cargo build --release 2>&1 | tee "$OUT"
BUILD_RC=${PIPESTATUS[0]}
if [ "$BUILD_RC" -ne 0 ]; then
echo
echo "ERROR: Fallo la compilacion"
cd ..
read -rp "Presiona Enter para cerrar..."
exit 1
fi
cd ..
if grep -q "Compiling atelier" "$OUT"; then RECOMPILED=1; else RECOMPILED=0; fi
echo "[2/2] Verificando si hay algo para instalar..."
bash "$ROOT/update_helper.sh" "$RECOMPILED" "$ROOT/" "$DEST"
RC=$?
if [ "$RC" -ne 0 ]; then
echo
echo "ERROR: Fallo la instalacion"
read -rp "Presiona Enter para cerrar..."
exit 1
fi
exit 0
