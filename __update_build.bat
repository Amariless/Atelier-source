@echo off
title Actualizando alejoTools
cd /d "C:\Users\User\alejo-tools"

rem NUEVO (pedido del usuario -- actualizador mas inteligente/rapido): antes
rem esto corria "npm run tauri build", que de paso arma un instalador .msi
rem (WiX) Y un .exe de NSIS -- ninguno de los dos se usa nunca, este script
rem siempre copio solo el .exe crudo + tools/ + resources/. Armar esos dos
rem instaladores es la parte mas lenta de todo el proceso. Ahora se compila
rem DIRECTO con cargo (misma recompilacion incremental de siempre, pero sin
rem el empaquetado que se tiraba a la basura) -- mucho mas rapido, sobre
rem todo cuando el cambio fue chico.
echo [1/2] Compilando...
cd src-tauri
call cargo build --release > "%TEMP%\alejo_cargo_out.txt" 2>&1
set BUILD_RC=%errorlevel%
type "%TEMP%\alejo_cargo_out.txt"
if %BUILD_RC% neq 0 (
    echo.
    echo ERROR: Fallo la compilacion
    cd ..
    pause
    exit /b 1
)
cd ..

rem NUEVO: hashear el .exe resultante para saber "cambio algo?" NO es
rem confiable -- Cargo no siempre produce el mismo binario byte a byte
rem para el mismo codigo fuente (confirmado corriendo el build dos veces
rem seguidas sin tocar nada -- el hash cambio igual). La senal real es si
rem Cargo se molesto en recompilar alejo-tools mismo: cuando el codigo no
rem cambio, ni siquiera imprime la linea "Compiling alejo-tools" -- solo
rem "Finished ... en 1s". Se busca esa linea en la salida capturada arriba
rem y se le pasa el resultado a update_helper.ps1 por variable de entorno.
findstr /C:"Compiling alejo-tools" "%TEMP%\alejo_cargo_out.txt" >nul
if errorlevel 1 (set ALEJO_RECOMPILED=0) else (set ALEJO_RECOMPILED=1)

rem NUEVO: la parte "inteligente" (cambio algo de verdad? si no, ni molesta
rem con cerrar/reabrir la app) vive en update_helper.ps1 -- ver ahi el
rem detalle completo.
echo [2/2] Verificando si hay algo para instalar...
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0update_helper.ps1" -Recompiled %ALEJO_RECOMPILED%
if errorlevel 1 (
    echo.
    echo ERROR: Fallo la instalacion
    pause
    exit /b 1
)
exit /b 0
