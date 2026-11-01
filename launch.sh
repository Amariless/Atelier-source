#!/bin/bash
# launch.sh -- equivalente Linux de launch.bat: abre Atelier en modo
# dev (recarga en caliente, consola con los logs de Rust visible). No
# hardcodea la ruta del proyecto (a diferencia del .bat, que sí puede
# porque en Windows siempre vive en el mismo lugar) -- se ubica solo a
# partir de dónde está este script, así que funciona sin importar dónde
# hayas clonado el repo.
#
# FIX (doble clic desde el explorador de archivos -- "se abre un momento y
# se cierra, sin ver ningún error"): un doble clic en Dolphin/el explorador
# no te da una terminal -- corre el script sin ninguna ventana visible
# donde mostrar la salida de npm/cargo, así que cualquier error pasaba
# invisible. Si detecta que no hay una terminal real de por medio (stdin
# no es una TTY -- exactamente lo que pasa al doble-clickear), se
# relanza a sí mismo ADENTRO de una terminal de verdad antes de seguir.
# Correrlo desde una terminal que ya tenías abierta sigue funcionando
# igual que siempre (ahí sí hay TTY, no se relanza nada).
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

# Workaround: WebKitGTK 2.54 + driver NVIDIA propietario corrompe los layers
# acelerados (cajas/glitches que cortan la ventana). Ver Tauri docs,
# "Linux graphics issues". Cuando se arregle el driver/WebKit, quitar esto.
export WEBKIT_DISABLE_DMABUF_RENDERER=1
export WEBKIT_DISABLE_COMPOSITING_MODE=1

npm run tauri dev
echo
read -rp "Presiona Enter para cerrar..."
