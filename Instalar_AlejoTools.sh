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

# FIX (doble clic desde el explorador de archivos -- "no pasa nada" / "se
# cierra sin avisar"): sin esto, un doble clic corre el script sin ninguna
# terminal visible -- los "echo"/"read -rp" de más abajo no se ven en
# ningún lado. Mismo fix que launch.sh/build.sh -- si no hay TTY (que es
# justo lo que pasa al doble-clickear), se relanza dentro de una terminal
# real antes de seguir.
if [ ! -t 0 ]; then
    for t in konsole gnome-terminal x-terminal-emulator xfce4-terminal alacritty xterm; do
        if command -v "$t" >/dev/null 2>&1; then
            case "$t" in
                konsole)          exec konsole --noclose -e bash "$0" ;;
                gnome-terminal)   exec gnome-terminal -- bash "$0" ;;
                x-terminal-emulator|xfce4-terminal|xterm)
                                  exec "$t" -e bash "$0" ;;
                alacritty)        exec alacritty -e bash "$0" ;;
            esac
        fi
    done
fi

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
EXE_PATH="$PROJECT_DIR/src-tauri/target/release/alejo-tools"
TOOLS_SRC="$PROJECT_DIR/src-tauri/target/release/tools"
RES_SRC="$PROJECT_DIR/src-tauri/target/release/resources"
ICON_SRC="$PROJECT_DIR/src-tauri/icons/icon.png"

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

# NUEVO (compatibilidad Linux -- "no aparece listada como una app", "pide
# confirmacion cada vez para abrirlo", "no tiene su icono, solo el del
# tray"): copiar el binario a una carpeta no lo convierte en una app de
# verdad para el escritorio -- eso es justo lo que faltaba acá. Sin un
# archivo .desktop registrado, Dolphin/el explorador solo ve "un
# ejecutable random" (de ahí el cartel de confirmación cada vez que lo
# abrís a mano) y ni Plasma ni el menú de aplicaciones tienen forma de
# saber que esto es "Alejo Tools" ni con qué ícono mostrarlo en la barra
# de tareas -- el ícono del tray se ve igual porque ESE lo arma la propia
# app en tiempo de ejecución (ver tray.rs), no depende de nada de esto.
# $HOME/.local/share/applications/ no necesita permisos de administrador
# y Plasma/GNOME ya lo leen por default -- writeable + reconocido de
# entrada, sin tocar nada del sistema. StartupWMClass tiene que calzar
# con el WM_CLASS real de la ventana (confirmado con xprop: "alejo-tools")
# para que la barra de tareas conecte el ícono correcto con la ventana
# corriendo, no solo con la entrada del menú.
echo "[3/4] Registrando la app en el menu (icono + entrada de escritorio)..."
if [ -f "$ICON_SRC" ]; then
    cp -f "$ICON_SRC" "$DEST/icon.png"
fi
DESKTOP_DIR="$HOME/.local/share/applications"
mkdir -p "$DESKTOP_DIR"
cat > "$DESKTOP_DIR/alejo-tools.desktop" << EOF
[Desktop Entry]
Type=Application
Name=Alejo Tools
Comment=Caja de herramientas de escritorio
Exec="$DEST/alejo-tools"
Icon=$DEST/icon.png
Terminal=false
Categories=Utility;
StartupWMClass=alejo-tools
EOF
command -v update-desktop-database >/dev/null 2>&1 && update-desktop-database "$DESKTOP_DIR" >/dev/null 2>&1
# Best-effort -- si no está este comando no pasa nada, el .desktop ya
# quedó escrito y la mayoría de los entornos lo levantan solos igual.

echo "[4/4] Listo."
echo ""
echo "Alejo Tools se instalo en:"
echo "  $DEST"
echo ""
echo "Ya deberia aparecer en el menu de aplicaciones como \"Alejo Tools\" --"
echo "abrila desde ahi de ahora en mas (no haciendo doble clic al binario"
echo "adentro de la carpeta, eso es lo que te tiraba el cartel de"
echo "confirmacion cada vez)."
echo ""
read -rp "Abrir esa carpeta ahora? (s/N): " OPEN_ANS
if [ "$OPEN_ANS" = "s" ] || [ "$OPEN_ANS" = "S" ]; then
    xdg-open "$DEST" >/dev/null 2>&1 &
fi
