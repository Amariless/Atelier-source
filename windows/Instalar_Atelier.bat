@echo off
title Instalar Atelier
setlocal enabledelayedexpansion

rem NUEVO: instalador standalone -- copia SIEMPRE la ultima build compilada
rem en target\release (la que deja "Compilar y actualizar" / npm run tauri
rem build), nunca una copia congelada de cuando se escribio este .bat. Por
rem eso no hay ningun archivo/carpeta empaquetado adentro de este script --
rem todo se lee en vivo de src-tauri\target\release cada vez que se corre.
rem
rem Usa %~dp0 (la carpeta donde vive ESTE .bat) en vez de una ruta fija
rem como hace __update_build.bat -- asi sigue funcionando aunque el
rem proyecto se mueva o se clone en otra carpeta.

set "PROJECT_DIR=%~dp0"
set "EXE_PATH=%PROJECT_DIR%src-tauri\target\release\atelier.exe"
set "TOOLS_SRC=%PROJECT_DIR%src-tauri\target\release\tools"
set "RES_SRC=%PROJECT_DIR%src-tauri\target\release\resources"

if not exist "%EXE_PATH%" (
    echo.
    echo No se encontro una build compilada todavia.
    echo Primero compila el proyecto ^("Compilar y actualizar" o "npm run tauri build"^)
    echo y despues volve a correr este instalador.
    echo.
    pause
    exit /b 1
)

echo.
echo Elegi la carpeta donde queres crear "Atelier"...
echo.

for /f "usebackq delims=" %%I in (`powershell -NoProfile -ExecutionPolicy Bypass -Command ^
    "Add-Type -AssemblyName System.Windows.Forms; $d = New-Object System.Windows.Forms.FolderBrowserDialog; $d.Description = 'Elegi donde queres crear la carpeta Atelier'; $d.ShowNewFolderButton = $true; if ($d.ShowDialog() -eq 'OK') { Write-Output $d.SelectedPath }"`) do set "DEST_PARENT=%%I"

if "%DEST_PARENT%"=="" (
    echo Cancelado -- no se eligio ninguna carpeta.
    pause
    exit /b 0
)

set "DEST=%DEST_PARENT%\Atelier"

echo.
echo [1/3] Creando "%DEST%"...
if not exist "%DEST%" mkdir "%DEST%"
if not exist "%DEST%" (
    echo.
    echo ERROR: no se pudo crear la carpeta de destino
    pause
    exit /b 1
)

echo [2/3] Copiando el programa y las herramientas (ultima build compilada)...
copy /Y "%EXE_PATH%" "%DEST%\atelier.exe" >nul
if errorlevel 1 (
    echo.
    echo ERROR: no se pudo copiar atelier.exe
    pause
    exit /b 1
)

robocopy "%TOOLS_SRC%" "%DEST%\tools" /MIR /NFL /NDL /NJH /NJS >nul
if errorlevel 8 (
    echo.
    echo ERROR: no se pudo copiar la carpeta tools
    pause
    exit /b 1
)

if exist "%RES_SRC%" (
    robocopy "%RES_SRC%" "%DEST%\resources" /MIR /NFL /NDL /NJH /NJS >nul
    if errorlevel 8 (
        echo.
        echo ERROR: no se pudo copiar la carpeta resources
        pause
        exit /b 1
    )
)

echo [3/3] Listo.
echo.
echo Atelier se instalo en:
echo   %DEST%
echo.
choice /C SN /N /M "Abrir esa carpeta ahora? (S/N): "
if errorlevel 2 goto :end
if errorlevel 1 start "" explorer "%DEST%"

:end
pause
