# Atelier: instalador y actualizador para Windows (64 bits).
#
#   Instalar o actualizar, en PowerShell:
#     irm https://raw.githubusercontent.com/Amariless/Atelier-releases/main/install.ps1 | iex
#
# No pide permisos de administrador: se instala solo para tu usuario.
# $env:ATELIER_FORCE = "1" reinstala aunque la versión sea la misma.

# Todo va dentro de un bloque para no dejar variables ni cerrar la terminal de
# quien lo ejecuta con `iex`.
& {
    $ErrorActionPreference = 'Stop'
    # La barra de progreso de Windows PowerShell 5.1 frena mucho las descargas.
    $ProgressPreference = 'SilentlyContinue'
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

    if (-not [Environment]::Is64BitOperatingSystem) { throw 'Solo hay versión de 64 bits.' }

    $repo = 'Amariless/Atelier-releases'
    $tmp = Join-Path ([IO.Path]::GetTempPath()) ('atelier-' + [Guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $tmp | Out-Null
    try {
        Write-Host 'Buscando la última versión...'
        $manifestPath = Join-Path $tmp 'latest.json'
        Invoke-WebRequest -UseBasicParsing -Uri "https://github.com/$repo/releases/latest/download/latest.json" -OutFile $manifestPath
        $manifest = Get-Content -Raw -Encoding UTF8 $manifestPath | ConvertFrom-Json
        $version = $manifest.version
        $url = $manifest.platforms.'windows-x86_64'.url
        if (-not $version -or -not $url) { throw 'La información de la versión no tiene el formato esperado.' }

        $installed = Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\Atelier' -ErrorAction SilentlyContinue
        if ($installed -and $installed.DisplayVersion -eq $version -and $env:ATELIER_FORCE -ne '1') {
            Write-Host "Atelier $version ya está instalada y al día."
            return
        }

        $name = $url.Substring($url.LastIndexOf('/') + 1)
        $setup = Join-Path $tmp $name
        Write-Host "Descargando Atelier $version..."
        Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $setup

        # Verificación con la suma publicada junto a la versión. Las versiones
        # que no la traen se instalan con un aviso.
        $sumsPath = Join-Path $tmp 'SHA256SUMS'
        $hasSums = $true
        try {
            Invoke-WebRequest -UseBasicParsing -Uri ($url.Substring(0, $url.LastIndexOf('/')) + '/SHA256SUMS') -OutFile $sumsPath
        } catch { $hasSums = $false }
        if ($hasSums) {
            $want = Get-Content $sumsPath | ForEach-Object { $p = $_ -split '\s+'; if ($p[1] -eq $name) { $p[0] } } | Select-Object -First 1
            if (-not $want) { throw "SHA256SUMS no incluye $name." }
            if ((Get-FileHash -Algorithm SHA256 $setup).Hash -ne $want) { throw 'La suma de verificación no coincide. No se instaló nada.' }
            Write-Host 'Verificación correcta.'
        } else {
            Write-Host 'Aviso: esta versión no publica sumas de verificación, se instala sin verificar.'
        }

        # /P muestra solo el avance; /R vuelve a abrir la app. Si está abierta,
        # el instalador la cierra.
        Write-Host 'Instalando...'
        $process = Start-Process -FilePath $setup -ArgumentList '/P', '/R' -Wait -PassThru
        if ($process.ExitCode -ne 0) { throw "El instalador terminó con el código $($process.ExitCode)." }
        Write-Host "Atelier $version quedó instalada."
    } finally {
        Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
    }
}
