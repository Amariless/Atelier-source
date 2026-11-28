#!/bin/sh
# Atelier: instalador y actualizador para Linux (cualquier distribución x86_64)
# y macOS (11 o posterior; la versión para macOS está sin comprobar).
#
#   Instalar o actualizar:
#     curl -fsSL https://raw.githubusercontent.com/Amariless/Atelier-releases/main/install.sh | sh
#   Desinstalar (los datos de la app se conservan):
#     curl -fsSL https://raw.githubusercontent.com/Amariless/Atelier-releases/main/install.sh | sh -s -- --uninstall
#
# No pide permisos de administrador: en Linux todo queda en la carpeta del
# usuario; en macOS se usa /Applications si se puede escribir, y si no
# ~/Applications.
# Variables opcionales: ATELIER_FORCE=1 reinstala aunque la versión sea la misma.
set -eu

REPO="Amariless/Atelier-releases"

say() { printf '%s\n' "$*"; }
die() { printf 'Error: %s\n' "$*" >&2; exit 1; }

case "$(uname -s)" in
  Linux)
    OS=linux
    case "$(uname -m)" in
      x86_64|amd64) PLATFORM="linux-x86_64" ;;
      *) die "Solo hay versión de Linux para x86_64 (este equipo es $(uname -m))." ;;
    esac
    DATA="${XDG_DATA_HOME:-$HOME/.local/share}"
    APP_DIR="$DATA/atelier"
    APPIMAGE="$APP_DIR/Atelier.AppImage"
    BIN_DIR="$HOME/.local/bin"
    LAUNCHER="$BIN_DIR/atelier"
    DESKTOP="$DATA/applications/atelier.desktop"
    ICON="$DATA/icons/hicolor/128x128/apps/atelier.png"
    ;;
  Darwin)
    OS=mac
    case "$(uname -m)" in
      arm64) PLATFORM="darwin-aarch64" ;;
      x86_64) PLATFORM="darwin-x86_64" ;;
      *) die "Procesador no compatible: $(uname -m)." ;;
    esac
    if [ -d "$HOME/Applications/Atelier.app" ] || [ ! -w /Applications ]; then
      MAC_DIR="$HOME/Applications"
    else
      MAC_DIR="/Applications"
    fi
    MAC_APP="$MAC_DIR/Atelier.app"
    ;;
  *) die "Sistema no compatible. En Windows usa install.ps1." ;;
esac

refresh_menu() {
  command -v update-desktop-database >/dev/null 2>&1 && update-desktop-database "$DATA/applications" >/dev/null 2>&1 || true
}

if [ "${1:-}" = "--uninstall" ]; then
  if [ "$OS" = mac ]; then
    rm -rf "$MAC_APP"
  else
    rm -f "$APPIMAGE" "$APP_DIR/version" "$LAUNCHER" "$DESKTOP" "$ICON"
    rmdir "$APP_DIR" 2>/dev/null || true
    refresh_menu
  fi
  say "Atelier se desinstaló. Tus datos no se tocaron."
  exit 0
fi

if command -v curl >/dev/null 2>&1; then
  fetch() { curl -fsSL "$1"; }
  download() { curl -fL --progress-bar -o "$2" "$1"; }
elif command -v wget >/dev/null 2>&1; then
  fetch() { wget -qO- "$1"; }
  download() { wget -q --show-progress -O "$2" "$1"; }
else
  die "Hace falta curl o wget."
fi
if command -v sha256sum >/dev/null 2>&1; then
  sha_of() { sha256sum "$1" | awk '{print $1}'; }
elif command -v shasum >/dev/null 2>&1; then
  sha_of() { shasum -a 256 "$1" | awk '{print $1}'; }
else
  die "Hace falta sha256sum (paquete coreutils)."
fi

say "Buscando la última versión..."
MANIFEST="$(fetch "https://github.com/$REPO/releases/latest/download/latest.json")" || die "No se pudo leer la última versión. Revisa tu conexión."
VERSION="$(printf '%s\n' "$MANIFEST" | sed -n 's/^[[:space:]]*"version":[[:space:]]*"\([^"]*\)".*/\1/p' | head -n1)"
URL="$(printf '%s\n' "$MANIFEST" | awk -v key="\"$PLATFORM\"" 'index($0, key){f=1} f&&/"url"/{print; exit}' | sed -n 's/.*"url":[[:space:]]*"\([^"]*\)".*/\1/p')"
[ -n "$VERSION" ] || die "La información de la versión no tiene el formato esperado."
[ -n "$URL" ] || die "La versión $VERSION no incluye una descarga para este sistema ($PLATFORM)."

if [ "$OS" = mac ]; then
  INSTALLED="$(defaults read "$MAC_APP/Contents/Info" CFBundleShortVersionString 2>/dev/null || true)"
elif [ -f "$APPIMAGE" ]; then
  INSTALLED="$(cat "$APP_DIR/version" 2>/dev/null || true)"
else
  INSTALLED=""
fi
if [ "$INSTALLED" = "$VERSION" ] && [ "${ATELIER_FORCE:-0}" != "1" ]; then
  say "Atelier $VERSION ya está instalada y al día."
  exit 0
fi

if [ "$OS" = mac ]; then
  TMP="$(mktemp -d)"
  trap 'rm -rf "$TMP"' EXIT
  PART="$TMP/descarga"
else
  mkdir -p "$APP_DIR" "$BIN_DIR" "$DATA/applications" "$(dirname "$ICON")"
  PART="$APP_DIR/.Atelier.AppImage.part"
  trap 'rm -f "$PART"' EXIT
fi

say "Descargando Atelier $VERSION..."
download "$URL" "$PART" || die "Falló la descarga."

# Verificación con la suma publicada junto a la versión. Las versiones
# anteriores a la 0.1.2 no la traen: se avisa y se sigue.
NAME="${URL##*/}"
if SUMS="$(fetch "${URL%/*}/SHA256SUMS" 2>/dev/null)"; then
  WANT="$(printf '%s\n' "$SUMS" | awk -v n="$NAME" '$2==n{print $1; exit}')"
  [ -n "$WANT" ] || die "SHA256SUMS no incluye $NAME."
  [ "$WANT" = "$(sha_of "$PART")" ] || die "La suma de verificación no coincide. No se instaló nada."
  say "Verificación correcta."
else
  say "Aviso: esta versión no publica sumas de verificación, se instala sin verificar."
fi

# ── macOS ──
if [ "$OS" = mac ]; then
  tar -xzf "$PART" -C "$TMP" || die "No se pudo abrir la descarga."
  [ -d "$TMP/Atelier.app" ] || die "La descarga no contiene Atelier.app."
  mkdir -p "$MAC_DIR"
  if [ -d "$MAC_APP" ]; then mv "$MAC_APP" "$TMP/anterior.app"; fi
  if ! mv "$TMP/Atelier.app" "$MAC_APP"; then
    [ -d "$TMP/anterior.app" ] && mv "$TMP/anterior.app" "$MAC_APP"
    die "No se pudo copiar la app a $MAC_DIR."
  fi
  say ""
  say "Atelier $VERSION quedó instalada en $MAC_DIR."
  say "Aviso: la versión para macOS está sin comprobar; pueden aparecer fallos."
  if pgrep -x atelier >/dev/null 2>&1; then
    say "Atelier está abierta: ciérrala y ábrela de nuevo para usar la versión nueva."
  fi
  command -v ffmpeg >/dev/null 2>&1 || say "Para descargar música hace falta ffmpeg: brew install ffmpeg"
  exit 0
fi

# ── Linux ──
chmod +x "$PART"
mv -f "$PART" "$APPIMAGE"
printf '%s\n' "$VERSION" > "$APP_DIR/version"

# Los AppImage necesitan libfuse2. Si no está, el lanzador usa el modo que
# extrae a una carpeta temporal (arranca más lento, pero funciona).
cat > "$LAUNCHER" <<LAUNCH
#!/bin/sh
if ! { /sbin/ldconfig -p 2>/dev/null || ldconfig -p 2>/dev/null; } | grep -q 'libfuse\.so\.2'; then
  export APPIMAGE_EXTRACT_AND_RUN=1
fi
exec "$APPIMAGE" "\$@"
LAUNCH
chmod +x "$LAUNCHER"

fetch "https://raw.githubusercontent.com/$REPO/main/atelier.png" > "$ICON" 2>/dev/null || rm -f "$ICON"
cat > "$DESKTOP" <<ENTRY
[Desktop Entry]
Type=Application
Name=Atelier
Comment=Herramientas de escritorio
Exec=$LAUNCHER
Icon=atelier
Terminal=false
Categories=Utility;
StartupWMClass=atelier
ENTRY
refresh_menu

say ""
say "Atelier $VERSION quedó instalada."
if pgrep -x atelier >/dev/null 2>&1 || pgrep -f "Atelier.AppImage" >/dev/null 2>&1; then
  say "Atelier está abierta: ciérrala y ábrela de nuevo para usar la versión nueva."
fi
say "Ábrela desde el menú de aplicaciones o con el comando: atelier"
case ":$PATH:" in
  *":$BIN_DIR:"*) ;;
  *) say "Aviso: $BIN_DIR no está en tu PATH. Agrégalo para poder escribir 'atelier' en la terminal." ;;
esac
if ! { /sbin/ldconfig -p 2>/dev/null || ldconfig -p 2>/dev/null; } | grep -q 'libfuse\.so\.2'; then
  . /etc/os-release 2>/dev/null || true
  case "${ID:-} ${ID_LIKE:-}" in
    *arch*) HINT="sudo pacman -S fuse2" ;;
    *fedora*|*rhel*) HINT="sudo dnf install fuse-libs" ;;
    *suse*) HINT="sudo zypper install libfuse2" ;;
    *ubuntu*|*debian*) HINT="sudo apt install libfuse2 (en Ubuntu 24.04: libfuse2t64)" ;;
    *) HINT="instala el paquete libfuse2 de tu distribución" ;;
  esac
  say "Nota: no se encontró libfuse2. Funciona igual, pero abre más lento. Para arreglarlo: $HINT"
fi
