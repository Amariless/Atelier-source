#!/usr/bin/env bash
# Deja las herramientas sin datos personales antes de empaquetar una build
# pública: borra cachés y guardados, y quita rutas y ubicación de las
# configuraciones. Solo la usa la CI, sobre una copia limpia del repo.
set -euo pipefail
T="${1:-src-tauri/tools}"

rm -f  "$T/DescargarMusica/pool_cache.json" \
       "$T/DescargarMusica/explorer_recent_shown.json" \
       "$T/GeneradorEscenas/saved_prompts.json"
rm -rf "$T/MusicMetadataUpdater/cache" "$T/GeneradorGDD/GDDs"

node - "$T" <<'JS'
const fs = require('fs')
const path = require('path')
const edit = (file, fn) => {
  const p = path.join(process.argv[2], file)
  if (!fs.existsSync(p)) return
  const cfg = JSON.parse(fs.readFileSync(p, 'utf8'))
  fn(cfg)
  fs.writeFileSync(p, JSON.stringify(cfg, null, 2) + '\n')
}
edit('MusicMetadataUpdater/config.json', (c) => { c.default_folder = '' })
edit('DescargarMusica/config.json', (c) => { c.download_folder = ''; c.music_folder = '' })
edit('Reloj/pomodoro_config.json', (c) => {
  delete c.weather_city_name
  delete c.weather_lat
  delete c.weather_lon
})
JS
echo "Datos personales quitados de $T"
