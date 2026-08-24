#!/bin/bash
# Instalar_AlejoTools.sh -- equivalente Linux de Instalar_AlejoTools.bat
# (ver ese archivo para el diseño completo). Mismo comportamiento: SIEMPRE
# copia la build que esté AHORA MISMO en src-tauri/target/release -- nada
# queda empaquetado adentro de este script, así que corrés esto de nuevo
# después de compilar cambios nuevos y se lleva lo último.
#
# NUEVO (compatibilidad Linux -- escrito sin poder probarlo en una
# instalación real, ver el aviso grande en build_and_restart de lib.rs):
# usa zenity o kdialog (lo que haya instalado) para el selector de carpeta
# gráfico -- si ninguno está, cae a un simple "escribí la ruta" en la
# terminal. Si te falla algo acá, decime el error exacto y lo ajusto.

set -uo pipefail

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
EXE_PATH="$PROJECT_DIR/src-tauri/target/release/alejo-tools"
TOOLS_SRC="$PROJECT_DIR/src-tauri/target/release/tools"
RES_SRC="$PROJECT_DIR/src-tauri/target/release/resources"

if [ ! -f "$EXE_PATH" ]; then
    echo ""
    echo "No se encontro una build compilada todavia."
    echo "Primero compila el proyecto (\"Compilar y actualizar\" o \"npm run tauri build\")"
    echo "y despues volve a correr este instalador."
    echo ""
    read -rp "Presiona Enter para cerrar..."
    exit 1
fi

echo ""
echo "Elegi la carpeta donde queres crear \"Alejo Tools\"..."
echo ""

DEST_PARENT=""
if command -v zenity >/dev/null 2>&1; then
    DEST_PARENT="$(zenity --file-selection --directory --title="Elegi donde queres crear la carpeta Alejo Tools" 2>/dev/null || true)"
elif command -v kdialog >/dev/null 2>&1; then
    DEST_PARENT="$(kdialog --getexistingdirectory "$HOME" --title "Elegi donde queres crear la carpeta Alejo Tools" 2>/dev/null || true)"
else
    read -rp "No se encontro zenity ni kdialog -- escribi la ruta a mano (ej. /home/vos/Programas): " DEST_PARENT
fi

if [ -z "$DEST_PARENT" ]; then
    echo "Cancelado -- no se eligio ninguna carpeta."
    read -rp "Presiona Enter para cerrar..."
    exit 0
fi

DEST="$DEST_PARENT/Alejo Tools"

echo ""
echo "[1/3] Creando \"$DEST\"..."
mkdir -p "$DEST"
if [ ! -d "$DEST" ]; then
    echo ""
    echo "ERROR: no se pudo crear la carpeta de destino"
    read -rp "Presiona Enter para cerrar..."
    exit 1
fi

echo "[2/3] Copiando el programa y las herramientas (ultima build compilada)..."
cp -f "$EXE_PATH" "$DEST/alejo-tools"
chmod +x "$DEST/alejo-tools"

if command -v rsync >/dev/null 2>&1; then
    rsync -a --delete "$TOOLS_SRC/" "$DEST/tools/"
else
    rm -rf "$DEST/tools"
    cp -r "$TOOLS_SRC" "$DEST/tools"
fi

if [ -d "$RES_SRC" ]; then
    if command -v rsync >/dev/null 2>&1; then
        rsync -a --delete "$RES_SRC/" "$DEST/resources/"
    else
        rm -rf "$DEST/resources"
        cp -r "$RES_SRC" "$DEST/resources"
    fi
fi

echo "[3/3] Listo."
echo ""
echo "Alejo Tools se instalo en:"
echo "  $DEST"
echo ""
read -rp "Abrir esa carpeta ahora? (s/N): " OPEN_ANS
if [ "$OPEN_ANS" = "s" ] || [ "$OPEN_ANS" = "S" ]; then
    xdg-open "$DEST" >/dev/null 2>&1 &
fi
