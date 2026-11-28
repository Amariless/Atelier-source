#!/usr/bin/env bash
# Publica una versión de Atelier en el repositorio público de builds
# (Amariless/Atelier-releases): Windows y Linux, más el `latest.json`
# del actualizador.
#
#   1. Etiqueta la versión de tauri.conf.json (vX.Y.Z) y la sube: GitHub
#      Actions compila Windows y Linux (workflow «Release»).
#   2. Descarga lo compilado, lo firma en local para el actualizador (la
#      clave ~/.tauri/atelier-updater.key nunca sube a GitHub) y escribe
#      latest.json.
#   3. Crea la release pública con todo, más `SHA256SUMS` para que el
#      instaladores (installers/) verifiquen la descarga.
#   4. Copia installers/ al repo público, para que los comandos de instalación
#      siempre sean los de esta versión.
#
# Uso: scripts/release.sh ["notas de la versión"]
# Requisitos: gh con sesión y la clave del actualizador.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
PUBLIC="Amariless/Atelier-releases"
KEY="${TAURI_SIGNING_KEY_FILE:-$HOME/.tauri/atelier-updater.key}"
NOTES="${1:-}"

VERSION="$(node -p "require('./src-tauri/tauri.conf.json').version")"
TAG="v$VERSION"
OUT="$ROOT/dist/release/$TAG"
echo "== Atelier $TAG"

[ -f "$KEY" ] || { echo "Falta la clave del actualizador: $KEY" >&2; exit 1; }
if gh release view "$TAG" --repo "$PUBLIC" >/dev/null 2>&1; then
  echo "La versión $TAG ya está publicada en $PUBLIC (sube la versión en tauri.conf.json)." >&2
  exit 1
fi
if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
  echo "Aviso: hay cambios sin commitear. La build sale de lo que está subido a GitHub, no de tu carpeta." >&2
fi

# 1. etiqueta → compilación de Windows y Linux en GitHub Actions
git push origin HEAD
if ! git rev-parse "$TAG" >/dev/null 2>&1; then git tag -a "$TAG" -m "Atelier $TAG"; fi
git push origin "$TAG"
sleep 8
RUN_ID="$(gh run list --workflow release.yml --branch "$TAG" --limit 1 --json databaseId -q '.[0].databaseId')"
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

export TAURI_SIGNING_PRIVATE_KEY_PASSWORD="${TAURI_SIGNING_PRIVATE_KEY_PASSWORD:-}"
for f in "$APPIMAGE" "$SETUP"; do
  npx tauri signer sign -f "$KEY" "$f" >/dev/null
done

(cd "$OUT" && sha256sum "$(basename "$APPIMAGE")" "$(basename "$SETUP")" > SHA256SUMS)

BASE="https://github.com/$PUBLIC/releases/download/$TAG"
node - "$OUT" "$VERSION" "$BASE" "$NOTES" <<'JS'
const fs = require('fs')
const path = require('path')
const [out, version, base, notes] = process.argv.slice(2)
const sig = (f) => fs.readFileSync(path.join(out, `${f}.sig`), 'utf8').trim()
const appimage = `Atelier_${version}_amd64.AppImage`
const setup = `Atelier_${version}_x64-setup.exe`
const latest = {
  version,
  notes: notes || `Atelier ${version}`,
  pub_date: new Date().toISOString(),
  platforms: {
    'linux-x86_64': { signature: sig(appimage), url: `${base}/${appimage}` },
    'windows-x86_64': { signature: sig(setup), url: `${base}/${setup}` },
  },
}
fs.writeFileSync(path.join(out, 'latest.json'), JSON.stringify(latest, null, 2))
JS

# 3. release pública
BODY="${NOTES:-Atelier $VERSION}

**Windows**: install or update with one PowerShell command:
\`\`\`
irm https://raw.githubusercontent.com/$PUBLIC/main/install.ps1 | iex
\`\`\`
Or download and run \`Atelier_${VERSION}_x64-setup.exe\`.

**Linux**: install or update with one command:
\`\`\`
curl -fsSL https://raw.githubusercontent.com/$PUBLIC/main/install.sh | sh
\`\`\`
Or download \`Atelier_${VERSION}_amd64.AppImage\` and make it executable."
gh release create "$TAG" --repo "$PUBLIC" --title "Atelier $VERSION" --notes "$BODY" \
  "$SETUP" "$APPIMAGE" "$OUT/latest.json" "$OUT/SHA256SUMS" "$SETUP.sig" "$APPIMAGE.sig"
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
