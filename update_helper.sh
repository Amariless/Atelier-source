#!/bin/bash
# update_helper.sh -- equivalente Linux de update_helper.ps1 (mismo rol:
# la parte "inteligente" del actualizador -- ver el comentario grande al
# principio de update_helper.ps1 para el porqué completo de este diseño).
# __update_build.bat/.sh ya compilaron con "cargo build --release" (rápido,
# incremental) antes de llamar a esto -- acá solo se decide QUÉ copiar
# (nada si no cambió nada) y se relanza la app.
#
# NUEVO (compatibilidad Linux -- escrito sin poder probarlo contra una
# instalación real, ver el comentario en build_and_restart de lib.rs): usa
# rsync en vez de robocopy para el mismo truco de "listar sin tocar nada"
# (--dry-run) que decide si tools/ o resources/ cambiaron de verdad.
# rsync viene preinstalado en casi cualquier distro, pero si tu sistema no
# lo tiene: "sudo apt install rsync" (Debian/Ubuntu) o el equivalente de tu
# gestor de paquetes.
#
# Uso: update_helper.sh <0|1>   -- 1 = cargo SÍ recompiló el binario esta
# vez (ver __update_build.sh, que decide esto mirando su propia salida).

set -uo pipefail

RECOMPILED="${1:-1}"
SRC="$HOME/alejo-tools/src-tauri/target/release"
DST="$HOME/.local/share/alejo-tools"

# rsync --dry-run --delete: como robocopy /MIR /L en el .ps1 -- no toca
# nada, solo informa si HABRÍA cambios (archivos nuevos, distintos, o que
# ya no existen en el origen y se borrarían). Salida no vacía = algo
# cambiaría.
dir_would_change() {
    local src_dir="$1" dst_dir="$2"
    if [ ! -d "$dst_dir" ]; then return 0; fi   # no existe todavía -> "cambiaría"
    if [ ! -d "$src_dir" ]; then return 1; fi
    local out
    out="$(rsync -ai --dry-run --delete "$src_dir/" "$dst_dir/" 2>/dev/null)"
    [ -n "$out" ]
}

exe_changed=false
[ "$RECOMPILED" = "1" ] && exe_changed=true

tools_changed=false
dir_would_change "$SRC/tools" "$DST/tools" && tools_changed=true

resources_changed=false
dir_would_change "$SRC/resources" "$DST/resources" && resources_changed=true

if ! $exe_changed && ! $tools_changed && ! $resources_changed; then
    echo ""
    echo "Ya estas al dia -- no hay cambios para instalar."
    # Si por lo que sea la app no esta corriendo (se cerro a mano),
    # "actualizar" tambien deberia dejarte con la app abierta.
    if ! pgrep -x alejo-tools >/dev/null 2>&1; then
        if [ -x "$DST/alejo-tools" ]; then
            nohup "$DST/alejo-tools" >/dev/null 2>&1 &
            disown
        fi
    fi
    exit 0
fi

echo "[2/3] Cerrando alejoTools..."
pkill -x alejo-tools >/dev/null 2>&1 || true
deadline=$(( $(date +%s) + 10 ))
while pgrep -x alejo-tools >/dev/null 2>&1 && [ "$(date +%s)" -lt "$deadline" ]; do
    sleep 0.3
done

echo "[3/3] Instalando lo que cambio..."
mkdir -p "$DST"
if $exe_changed; then
    cp -f "$SRC/alejo-tools" "$DST/alejo-tools"
    chmod +x "$DST/alejo-tools"
fi
if $tools_changed; then
    rsync -a --delete "$SRC/tools/" "$DST/tools/"
fi
if $resources_changed; then
    rsync -a --delete "$SRC/resources/" "$DST/resources/"
fi

nohup "$DST/alejo-tools" >/dev/null 2>&1 &
disown

parts=()
$exe_changed && parts+=("el programa")
$tools_changed && parts+=("las herramientas")
$resources_changed && parts+=("los recursos")
joined=$(IFS=", "; echo "${parts[*]}")
echo ""
echo "Actualizado -- cambio: $joined. Relanzado."
