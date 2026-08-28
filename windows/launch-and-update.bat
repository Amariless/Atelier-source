@echo off
cd /d C:\Users\User\alejo-tools
echo Compilando...
npm run tauri build
if %errorlevel% neq 0 (
    echo ERROR: La compilacion fallo.
    pause
    exit /b 1
)
echo Desinstalando version anterior...
taskkill /f /im alejoTools.exe 2>nul
"C:\Program Files\alejoTools\uninstall.exe" /S 2>nul
timeout /t 2 /nobreak >nul
echo Instalando nueva version...
for %%f in ("C:\Users\User\alejo-tools\src-tauri\target\release\bundle\nsis\*.exe") do (
    "%%f" /S
)
echo Listo. Abriendo app...
timeout /t 3 /nobreak >nul
start "" "C:\Program Files\alejoTools\alejoTools.exe"
pause