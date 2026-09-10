#!/bin/bash
# build.sh -- equivalente Linux de "crear build" (lo que en Windows hacen
# launch-and-update.bat / __update_build.bat con npm run tauri build).
# Compila la versión release completa -- deja el binario en
# src-tauri/target/release/alejo-tools (más los bundles .deb/.rpm que
# tauri arme) -- y de ahí Instalar_AlejoTools.sh copia esa build a donde
# elijas. Se ubica solo a partir de dónde está este script, así que
# funciona sin importar dónde hayas clonado el repo.
#
# FIX (doble clic desde el explorador de archivos -- "se abre un momento y
# se cierra, sin ver ningún error"): mismo fix que launch.sh -- sin esto,
# un doble clic corre todo esto sin ninguna terminal visible donde ver la
# salida de npm/cargo (ni el "ERROR: la compilacion fallo" de más abajo).
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"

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
    # Ninguna terminal conocida instalada -- sigue sin una, mejor que nada.
fi

echo "Compilando Alejo Tools (release)..."
npm run tauri build
RC=$?

if [ "$RC" -ne 0 ]; then
    echo
    echo "ERROR: la compilacion fallo."
    read -rp "Presiona Enter para cerrar..."
    exit 1
fi

echo
echo "Listo -- build en src-tauri/target/release/alejo-tools"
echo "Corre ./Instalar_AlejoTools.sh para instalarla donde quieras."
read -rp "Presiona Enter para cerrar..."
