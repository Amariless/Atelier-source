// api_keys.rs — almacén compartido de llaves de API para todas las herramientas.
//
// Se guarda en la carpeta de configuración del usuario que da el propio
// sistema operativo (en Windows: %APPDATA%\com.alejo.atelier\api_keys.json),
// NO en la carpeta de instalación ni en tools/ — así:
//   - sobrevive a reinstalaciones/actualizaciones del .exe
//   - es por usuario (si otra persona usa esta app en la misma PC, o le
//     pasas el proyecto a alguien más, cada quien tiene sus propias llaves)
//
// Formato: JSON plano nombre -> valor, ej:
//   { "DISCOGS_TOKEN": "...", "LASTFM_KEY": "...", "MI_API_CUALQUIERA": "..." }
// Cualquier herramienta futura solo necesita ponerse de acuerdo en el nombre
// de su clave, sin tocar ningún esquema.

use std::collections::HashMap;
use std::path::PathBuf;
use tauri::{AppHandle, Manager};

fn keys_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join("api_keys.json"))
}

#[tauri::command]
pub fn get_api_keys(app: AppHandle) -> Result<HashMap<String, String>, String> {
    let path = keys_path(&app)?;
    if !path.exists() {
        return Ok(HashMap::new());
    }
    let s = std::fs::read_to_string(&path).map_err(|e| e.to_string())?;
    Ok(serde_json::from_str(&s).unwrap_or_default())
}

#[tauri::command]
pub fn set_api_keys(app: AppHandle, keys: HashMap<String, String>) -> Result<(), String> {
    let path = keys_path(&app)?;
    let s = serde_json::to_string_pretty(&keys).map_err(|e| e.to_string())?;
    std::fs::write(&path, s).map_err(|e| e.to_string())
}