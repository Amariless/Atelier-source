#!/bin/bash
set -uo pipefail
cd "/home/user/Documentos/Mis apps/Alejo-Tools/" || exit 1
echo "[1/2] Compilando..."
cd src-tauri || exit 1
cargo build --release 2>&1 | tee /tmp/alejo_cargo_out.txt
BUILD_RC=${PIPESTATUS[0]}
if [ "$BUILD_RC" -ne 0 ]; then
echo
echo "ERROR: Fallo la compilacion"
cd ..
read -rp "Presiona Enter para cerrar..."
exit 1
fi
cd ..
if grep -q "Compiling alejo-tools" /tmp/alejo_cargo_out.txt; then RECOMPILED=1; else RECOMPILED=0; fi
echo "[2/2] Verificando si hay algo para instalar..."
bash "/home/user/Documentos/Mis apps/Alejo-Tools//update_helper.sh" "$RECOMPILED" "/home/user/Documentos/Mis apps/Alejo-Tools/" "/home/user/Documentos/Programas/Alejo Tools"
RC=$?
if [ "$RC" -ne 0 ]; then
echo
echo "ERROR: Fallo la instalacion"
read -rp "Presiona Enter para cerrar..."
exit 1
fi
exit 0
