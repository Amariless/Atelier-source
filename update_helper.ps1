# update_helper.ps1 -- parte "inteligente" del actualizador de Atelier.
#
# NUEVO (pedido del usuario -- "quiero un sistema mas inteligente, rapida y
# eficiente para actualizar, que tambien me diga que la app ya esta al dia
# si la intento actualizar y ya lo esta"): el script viejo (__update_build.bat)
# SIEMPRE hacia lo mismo sin importar si habia algo que actualizar --
# cerraba la app, corria "npm run tauri build" completo (que de paso arma
# un instalador .msi Y un .exe de NSIS con WiX/makensis, aunque NINGUNO de
# los dos se use nunca -- el script solo copia el .exe crudo + las carpetas
# tools/resources) y volvia a abrir todo, tardando lo mismo (1-2+ minutos)
# aunque no hubiera cambiado una sola linea.
#
# Ahora: __update_build.bat compila con "cargo build --release" DIRECTO
# (salteando por completo el empaquetado de instaladores que nunca se usa
# -- Cargo ya sabe recompilar solo lo que cambio, asi que cuando no hay
# cambios de Rust esto tarda segundos, no minutos), y este script se ocupa
# de la parte inteligente: si Cargo tuvo que recompilar atelier de
# verdad (-Recompiled, decidido por el .bat mirando la salida de Cargo) y
# las carpetas tools/resources (con un robocopy en modo "solo listar", sin
# tocar nada todavia) contra lo que ya esta instalado. Si NADA cambio, avisa
# "ya estas al dia" y listo -- ni siquiera cierra la app que ya esta
# corriendo. Si algo si cambio, recien ahi cierra, copia solo lo que hace
# falta, y vuelve a abrir.
#
# FIX: la primera version de esto comparaba el .exe por hash SHA256 en vez
# de fijarse si Cargo habia recompilado -- probado a mano corriendo el
# build dos veces seguidas SIN tocar una sola linea de codigo, y el hash
# del .exe salio distinto las dos veces igual. Cargo no siempre produce un
# binario byte-a-byte identico para el mismo codigo fuente (metadata de
# build, orden del linker, etc.) -- comparar por hash hacia que esto
# pensara "cambio algo" en CADA corrida, sin importar si de verdad habia
# algo nuevo. La señal confiable es la que ya tiene Cargo: si no hizo
# falta recompilar, ni siquiera imprime la linea "Compiling atelier".
param(
    [int]$Recompiled = 1
)

$ErrorActionPreference = 'Stop'
$src = Join-Path $PSScriptRoot "src-tauri\target\release"
# Carpeta de instalación: ATELIER_INSTALL_DIR, o la de programas del usuario.
$dst = if ($env:ATELIER_INSTALL_DIR) { $env:ATELIER_INSTALL_DIR } else { Join-Path $env:LOCALAPPDATA "Programs\Atelier" }

# robocopy en modo /L (solo lista, no copia nada) para saber si habria
# cambios sin arriesgarse a tocar archivos mientras la app los tiene
# abiertos -- exit code 0 = ninguna diferencia, cualquier otro (hasta 7)
# = hay algo para copiar/actualizar/borrar. Esto SI es confiable para
# tools/resources -- son archivos de texto planos (JS/CSS/JSON), no algo
# que Cargo compile, asi que no sufren el mismo problema de no-determinismo
# que el .exe.
function Test-DirWouldChange($srcDir, $dstDir) {
    if (-not (Test-Path $dstDir)) { return $true }
    if (-not (Test-Path $srcDir)) { return $false }
    robocopy $srcDir $dstDir /MIR /L /NFL /NDL /NJH /NJS /NP | Out-Null
    return ($LASTEXITCODE -ge 1)
}

$exeChanged       = ($Recompiled -eq 1)
$toolsChanged     = Test-DirWouldChange "$src\tools" "$dst\tools"
$resourcesChanged = Test-DirWouldChange "$src\resources" "$dst\resources"

if (-not $exeChanged -and -not $toolsChanged -and -not $resourcesChanged) {
    Write-Host ""
    Write-Host "Ya estas al dia -- no hay cambios para instalar." -ForegroundColor Green
    # Si por lo que sea la app no esta corriendo (se cerro a mano), la abre --
    # "actualizar" tambien deberia dejarte con la app abierta.
    if (-not (Get-Process -Name atelier -ErrorAction SilentlyContinue)) {
        if (Test-Path "$dst\atelier.exe") {
            Start-Process -FilePath "$dst\atelier.exe"
        }
    }
    exit 0
}

Write-Host "[2/3] Cerrando Atelier..."
Get-Process -Name atelier -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
$deadline = (Get-Date).AddSeconds(10)
while ((Get-Process -Name atelier -ErrorAction SilentlyContinue) -and (Get-Date) -lt $deadline) {
    Start-Sleep -Milliseconds 300
}

Write-Host "[3/3] Instalando lo que cambio..."
if (-not (Test-Path $dst)) { New-Item -ItemType Directory -Path $dst -Force | Out-Null }
if ($exeChanged) {
    Copy-Item "$src\atelier.exe" "$dst\atelier.exe" -Force
}
if ($toolsChanged) {
    robocopy "$src\tools" "$dst\tools" /MIR /NFL /NDL /NJH /NJS /NP | Out-Null
}
if ($resourcesChanged) {
    robocopy "$src\resources" "$dst\resources" /MIR /NFL /NDL /NJH /NJS /NP | Out-Null
}

Start-Process -FilePath "$dst\atelier.exe"

$parts = @()
if ($exeChanged)       { $parts += "el programa" }
if ($toolsChanged)     { $parts += "las herramientas" }
if ($resourcesChanged) { $parts += "los recursos" }
Write-Host ""
Write-Host "Actualizado -- cambio: $($parts -join ', '). Relanzado." -ForegroundColor Cyan
