@echo off
title Compilando alejoTools
cd /d "C:\Users\User\alejo-tools"
echo [1/4] Cerrando alejoTools...
taskkill /F /IM alejo-tools.exe /T >nul 2>&1
:waitloop
tasklist /FI "IMAGENAME eq alejo-tools.exe" 2>NUL | find /I "alejo-tools.exe" >NUL
if not errorlevel 1 (
timeout /t 1 /nobreak >nul
goto waitloop
)
echo [2/4] Compilando...
call npm run tauri build
if errorlevel 1 (
echo.
echo ERROR: Fallo la compilacion
pause
exit /b 1
)
echo [3/4] Instalando...
if not exist "C:\Programas\Misc\alejo-tools" mkdir "C:\Programas\Misc\alejo-tools"
copy /Y "C:\Users\User\alejo-tools\src-tauri\target\release\alejo-tools.exe" "C:\Programas\Misc\alejo-tools\alejo-tools.exe"
if errorlevel 1 (
echo.
echo ERROR: No se pudo copiar el ejecutable
pause
exit /b 1
)
robocopy "C:\Users\User\alejo-tools\src-tauri\target\release\tools" "C:\Programas\Misc\alejo-tools\tools" /MIR /NFL /NDL /NJH /NJS >nul
if errorlevel 8 (
echo.
echo ERROR: No se pudo copiar la carpeta tools
pause
exit /b 1
)
robocopy "C:\Users\User\alejo-tools\src-tauri\target\release\resources" "C:\Programas\Misc\alejo-tools\resources" /MIR /NFL /NDL /NJH /NJS >nul
if errorlevel 8 (
echo.
echo ERROR: No se pudo copiar la carpeta resources
pause
exit /b 1
)
echo [4/4] Relanzando...
start "" "C:\Programas\Misc\alejo-tools\alejo-tools.exe"
exit
