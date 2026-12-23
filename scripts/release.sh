#!/usr/bin/env bash
# Publica una versión de Atelier en el repositorio público de builds
# (Amariless/Atelier): Windows y Linux, más el `latest.json` del actualizador.
#
#   1. Etiqueta la versión de tauri.conf.json (vX.Y.Z) y la sube: GitHub
#      Actions compila Windows y Linux (workflow «Release»).
#   2. Descarga lo compilado, lo firma en local para el actualizador (la
#      clave ~/.tauri/atelier-updater.key nunca sube a GitHub) y escribe
#      latest.json.
#   3. Crea la release pública con todo, más `SHA256SUMS` para que el
#      instaladores (installers/) verifiquen la descarga.
#   4. Copia los instaladores (installers/) al repo público, para que los
#      comandos de instalación sean siempre los de esta versión.
#
# Uso: scripts/release.sh ["notas de la versión"]
# Sin argumento, las notas salen de RELEASE_NOTES.md (en inglés).
# Con ATELIER_DRAFT=1 la release queda en borrador y no se hace el paso 4.
# Requisitos: gh con sesión y la clave del actualizador.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
PUBLIC="Amariless/Atelier"
KEY="${TAURI_SIGNING_KEY_FILE:-$HOME/.tauri/atelier-updater.key}"
NOTES="${1:-}"
DRAFT="${ATELIER_DRAFT:-}"

VERSION="$(node -p "require('./src-tauri/tauri.conf.json').version")"
TAG="v$VERSION"
OUT="$ROOT/dist/release/$TAG"
echo "== Atelier $TAG"

if [ -z "$NOTES" ]; then
  [ "$(head -n1 RELEASE_NOTES.md)" = "Atelier $VERSION" ] || { echo "RELEASE_NOTES.md no es de la versión $VERSION: actualízalo o pasa las notas como argumento." >&2; exit 1; }
  NOTES="$(tail -n +2 RELEASE_NOTES.md | sed '/./,$!d')"
fi

[ -f "$KEY" ] || { echo "Falta la clave del actualizador: $KEY" >&2; exit 1; }
if gh release view "$TAG" --repo "$PUBLIC" >/dev/null 2>&1; then
  echo "La versión $TAG ya existe en $PUBLIC, publicada o en borrador (sube la versión en tauri.conf.json)." >&2
  exit 1
fi
if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
  echo "Aviso: hay cambios sin commitear. La build sale de lo que está subido a GitHub, no de tu carpeta." >&2
fi

# 1. etiqueta → compilación en GitHub Actions
git push origin HEAD
if ! git rev-parse "$TAG" >/dev/null 2>&1; then git tag -a "$TAG" -m "Atelier $TAG"; fi
git push origin "$TAG"
sleep 8
RUN_ID="$(gh run list --workflow release.yml --branch "$TAG" --commit "$(git rev-parse "$TAG^{commit}")" --limit 1 --json databaseId -q '.[0].databaseId')"
[ -n "$RUN_ID" ] || { echo "GitHub no registró ninguna compilación para $TAG." >&2; exit 1; }
echo "== Compilación en GitHub: run $RUN_ID"
gh run watch "$RUN_ID" --exit-status

# 2. lo de GitHub, firmado aquí
rm -rf "$OUT" && mkdir -p "$OUT"
gh run download "$RUN_ID" --dir "$OUT/ci"
APPIMAGE="$OUT/Atelier_${VERSION}_amd64.AppImage"
SETUP="$OUT/Atelier_${VERSION}_x64-setup.exe"
cp "$(find "$OUT/ci" -name '*.AppImage' | head -n1)" "$APPIMAGE"
cp "$(find "$OUT/ci" -name '*-setup.exe' | head -n1)" "$SETUP"
chmod +x "$APPIMAGE"
# Un AppImage con libwayland-client abre en negro en equipos con otro Mesa: no se publica.
CHECK="$(mktemp -d)"
(cd "$CHECK" && "$APPIMAGE" --appimage-extract 'AppRun' >/dev/null 2>&1 && "$APPIMAGE" --appimage-extract 'usr/lib/libwayland-client*' >/dev/null 2>&1) || true
if [ ! -e "$CHECK/squashfs-root/AppRun" ]; then rm -rf "$CHECK"; echo "No se pudo abrir el AppImage para comprobarlo." >&2; exit 1; fi
if find "$CHECK/squashfs-root" -name 'libwayland-client*' | grep -q .; then
  rm -rf "$CHECK"; echo "El AppImage lleva libwayland-client (abre en negro en algunos equipos): falta scripts/fix-appimage.sh." >&2; exit 1
fi
rm -rf "$CHECK"
SIGNED=("$APPIMAGE" "$SETUP")   # lo que descarga el actualizador
FILES=("$SETUP" "$APPIMAGE")    # todo lo que se publica
# Los paquetes de Linux se publican sin firma del actualizador: se instalan a mano.
for ext in deb rpm; do
  PKG="$(find "$OUT/ci" -name "*.$ext" | head -n1)"
  [ -n "$PKG" ] || continue
  cp "$PKG" "$OUT/"
  FILES+=("$OUT/${PKG##*/}")
done

export TAURI_SIGNING_PRIVATE_KEY_PASSWORD="${TAURI_SIGNING_PRIVATE_KEY_PASSWORD:-}"
for f in "${SIGNED[@]}"; do
  npx tauri signer sign -f "$KEY" "$f" >/dev/null
done

(cd "$OUT" && sha256sum "${FILES[@]##*/}" > SHA256SUMS)

BASE="https://github.com/$PUBLIC/releases/download/$TAG"
node - "$OUT" "$VERSION" "$BASE" "$NOTES" <<'JS'
const fs = require('fs')
const path = require('path')
const [out, version, base, notes] = process.argv.slice(2)
const sig = (f) => fs.readFileSync(path.join(out, `${f}.sig`), 'utf8').trim()
const appimage = `Atelier_${version}_amd64.AppImage`
const setup = `Atelier_${version}_x64-setup.exe`
const platforms = {
  'linux-x86_64': { signature: sig(appimage), url: `${base}/${appimage}` },
  'windows-x86_64': { signature: sig(setup), url: `${base}/${setup}` },
}
const latest = {
  version,
  notes,
  pub_date: new Date().toISOString(),
  platforms,
}
fs.writeFileSync(path.join(out, 'latest.json'), JSON.stringify(latest, null, 2))
JS

# 3. release pública
BODY="$NOTES

**Windows**: install or update with one PowerShell command:
\`\`\`
irm https://raw.githubusercontent.com/$PUBLIC/main/install.ps1 | iex
\`\`\`
Or download and run \`${SETUP##*/}\`.

**Linux**: install or update with one command:
\`\`\`
curl -fsSL https://raw.githubusercontent.com/$PUBLIC/main/install.sh | sh
\`\`\`
Or download \`${APPIMAGE##*/}\` and make it executable."
PACKAGES=""
for f in "${FILES[@]}"; do
  case "$f" in
    *.deb) PACKAGES="$PACKAGES
- Debian, Ubuntu, Mint: \`sudo apt install ./${f##*/}\`" ;;
    *.rpm) PACKAGES="$PACKAGES
- Fedora: \`sudo dnf install ./${f##*/}\`
- openSUSE: \`sudo zypper install --allow-unsigned-rpm ./${f##*/}\`" ;;
  esac
done
if [ -n "$PACKAGES" ]; then
  BODY="$BODY

**Linux packages** (they do not update on their own, the app tells you when there is a new version):
$PACKAGES"
fi
BODY="$BODY

Source code: https://github.com/Amariless/Atelier-source"

DRAFT_FLAG=()
[ "$DRAFT" != 1 ] || DRAFT_FLAG=(--draft)
gh release create "$TAG" --repo "$PUBLIC" "${DRAFT_FLAG[@]}" --title "Atelier $VERSION" --notes "$BODY" \
  "${FILES[@]}" "${SIGNED[@]/%/.sig}" "$OUT/latest.json" "$OUT/SHA256SUMS"
if [ "$DRAFT" = 1 ]; then
  echo "== $TAG quedó en borrador en $PUBLIC. Revísala y publícala desde GitHub."
  echo "   Los instaladores del repo público no se tocaron: si cambiaron, cópialos desde installers/."
  exit 0
fi
# 4. instaladores en el repo público (solo si cambiaron)
PUB_DIR="$(mktemp -d)"
gh repo clone "$PUBLIC" "$PUB_DIR" -- -q
cp installers/install.sh installers/install.ps1 installers/atelier.png "$PUB_DIR/"
if [ -n "$(git -C "$PUB_DIR" status --porcelain)" ]; then
  git -C "$PUB_DIR" add install.sh install.ps1 atelier.png
  git -C "$PUB_DIR" commit -q -m "Instaladores de Atelier $VERSION"
  git -C "$PUB_DIR" push -q origin HEAD
fi
rm -rf "$PUB_DIR"
echo "== Publicado: https://github.com/$PUBLIC/releases/tag/$TAG"
