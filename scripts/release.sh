#!/usr/bin/env bash
# Publica una versión de Alejo Tools en el repositorio público de builds
# (Amariless/Alejo-Tools-releases): Windows y Linux, más el `latest.json`
# del actualizador.
#
#   1. Etiqueta la versión de tauri.conf.json (vX.Y.Z) y la sube: GitHub
#      Actions compila Windows y Linux (workflow «Release»).
#   2. Descarga lo compilado, lo firma en local para el actualizador (la
#      clave ~/.tauri/alejo-tools-updater.key nunca sube a GitHub) y escribe
#      latest.json.
#   3. Crea la release pública con todo.
#
# Uso: scripts/release.sh ["notas de la versión"]
# Requisitos: gh con sesión y la clave del actualizador.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
PUBLIC="Amariless/Alejo-Tools-releases"
KEY="${TAURI_SIGNING_KEY_FILE:-$HOME/.tauri/alejo-tools-updater.key}"
NOTES="${1:-}"

VERSION="$(node -p "require('./src-tauri/tauri.conf.json').version")"
TAG="v$VERSION"
OUT="$ROOT/dist/release/$TAG"
echo "== Alejo Tools $TAG"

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
if ! git rev-parse "$TAG" >/dev/null 2>&1; then git tag -a "$TAG" -m "Alejo Tools $TAG"; fi
git push origin "$TAG"
sleep 8
RUN_ID="$(gh run list --workflow release.yml --branch "$TAG" --limit 1 --json databaseId -q '.[0].databaseId')"
echo "== Compilación en GitHub: run $RUN_ID"
gh run watch "$RUN_ID" --exit-status

# 2. lo de GitHub, firmado aquí
rm -rf "$OUT" && mkdir -p "$OUT"
gh run download "$RUN_ID" --dir "$OUT/ci"
APPIMAGE="$OUT/AlejoTools_${VERSION}_amd64.AppImage"
SETUP="$OUT/AlejoTools_${VERSION}_x64-setup.exe"
cp "$(find "$OUT/ci" -name '*.AppImage' | head -n1)" "$APPIMAGE"
cp "$(find "$OUT/ci" -name '*-setup.exe' | head -n1)" "$SETUP"
chmod +x "$APPIMAGE"

export TAURI_SIGNING_PRIVATE_KEY_PASSWORD="${TAURI_SIGNING_PRIVATE_KEY_PASSWORD:-}"
for f in "$APPIMAGE" "$SETUP"; do
  npx tauri signer sign -f "$KEY" "$f" >/dev/null
done

BASE="https://github.com/$PUBLIC/releases/download/$TAG"
node - "$OUT" "$VERSION" "$BASE" "$NOTES" <<'JS'
const fs = require('fs')
const path = require('path')
const [out, version, base, notes] = process.argv.slice(2)
const sig = (f) => fs.readFileSync(path.join(out, `${f}.sig`), 'utf8').trim()
const appimage = `AlejoTools_${version}_amd64.AppImage`
const setup = `AlejoTools_${version}_x64-setup.exe`
const latest = {
  version,
  notes: notes || `Alejo Tools ${version}`,
  pub_date: new Date().toISOString(),
  platforms: {
    'linux-x86_64': { signature: sig(appimage), url: `${base}/${appimage}` },
    'windows-x86_64': { signature: sig(setup), url: `${base}/${setup}` },
  },
}
fs.writeFileSync(path.join(out, 'latest.json'), JSON.stringify(latest, null, 2))
JS

# 3. release pública
BODY="${NOTES:-Alejo Tools $VERSION}

**Descargas**
- Windows: \`AlejoTools_${VERSION}_x64-setup.exe\`
- Linux: \`AlejoTools_${VERSION}_amd64.AppImage\` (dale permiso de ejecución)

Las versiones instaladas se actualizan desde la propia app."
gh release create "$TAG" --repo "$PUBLIC" --title "Alejo Tools $VERSION" --notes "$BODY" \
  "$SETUP" "$APPIMAGE" "$OUT/latest.json" "$SETUP.sig" "$APPIMAGE.sig"
echo "== Publicado: https://github.com/$PUBLIC/releases/tag/$TAG"
