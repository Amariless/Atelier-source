// tool_looks.rs: ícono y color propios de cada herramienta, guardados en la
// configuración y fuera de tool.json, que una actualización pisa.

use base64::Engine as _;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager};

#[derive(Serialize, Deserialize, Default, Clone, PartialEq, Debug)]
pub struct ToolLook {
    // Imagen del usuario, ya copiada a la configuración.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file: Option<String>,
    // Nombre de un ícono del set de la interfaz.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    // "#rrggbb"
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
    // Solo para la interfaz: un SVG propio como data URI, que se puede teñir. No
    // se guarda.
    #[serde(default, skip_deserializing, skip_serializing_if = "Option::is_none")]
    pub svg: Option<String>,
}

fn map_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join("tool_icons.json"))
}

fn parse_map(text: &str) -> HashMap<String, ToolLook> {
    let raw: HashMap<String, serde_json::Value> = serde_json::from_str(text).unwrap_or_default();
    raw.into_iter()
        .filter_map(|(id, value)| match value {
            // Hasta la 0.1.2 solo se guardaba la ruta de la imagen.
            serde_json::Value::String(file) => Some((id, ToolLook { file: Some(file), ..Default::default() })),
            other => serde_json::from_value(other).ok().map(|look| (id, look)),
        })
        .collect()
}

fn read_map(app: &AppHandle) -> HashMap<String, ToolLook> {
    map_path(app)
        .ok()
        .and_then(|p| std::fs::read_to_string(p).ok())
        .map(|text| parse_map(&text))
        .unwrap_or_default()
}

fn svg_data_url(file: &str) -> Option<String> {
    let path = Path::new(file);
    if !path.extension()?.eq_ignore_ascii_case("svg") || std::fs::metadata(path).ok()?.len() > 512 * 1024 {
        return None;
    }
    let bytes = std::fs::read(path).ok()?;
    Some(format!("data:image/svg+xml;base64,{}", base64::engine::general_purpose::STANDARD.encode(bytes)))
}

/// Aspecto personalizado de cada herramienta, listo para la interfaz.
pub fn all(app: &AppHandle) -> HashMap<String, ToolLook> {
    let mut map = read_map(app);
    for look in map.values_mut() {
        look.svg = look.file.as_deref().and_then(svg_data_url);
    }
    map
}

// El identificador termina en nombres de archivo.
fn check_id(tool_id: &str) -> Result<(), String> {
    if !tool_id.is_empty() && tool_id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
        Ok(())
    } else {
        Err("Herramienta desconocida".to_string())
    }
}

/// Aplica un cambio al aspecto de una herramienta, lo guarda y borra la imagen
/// que haya dejado de usarse.
fn update(app: &AppHandle, tool_id: &str, change: impl FnOnce(&mut ToolLook)) -> Result<(), String> {
    check_id(tool_id)?;
    let mut map = read_map(app);
    let mut look = map.remove(tool_id).unwrap_or_default();
    let old_file = look.file.clone();
    change(&mut look);
    if let Some(old) = old_file.filter(|old| look.file.as_deref() != Some(old)) {
        let _ = std::fs::remove_file(old);
    }
    if look != ToolLook::default() {
        map.insert(tool_id.to_string(), look);
    }
    let text = serde_json::to_string_pretty(&map).map_err(|e| e.to_string())?;
    std::fs::write(map_path(app)?, text).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn set_tool_icon_file(app: AppHandle, tool_id: String, source_path: String) -> Result<(), String> {
    check_id(&tool_id)?;
    let src = PathBuf::from(&source_path);
    let ext = src
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_lowercase)
        .filter(|e| ["svg", "png", "jpg", "jpeg", "webp", "ico", "bmp"].contains(&e.as_str()))
        .ok_or("Elige una imagen: SVG, PNG, JPG, WebP, ICO o BMP")?;
    let dir = app.path().app_config_dir().map_err(|e| e.to_string())?.join("tool_icons");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    // Con la hora en el nombre no se sirve en caché la imagen anterior.
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let dest = dir.join(format!("{tool_id}-{stamp}.{ext}"));
    std::fs::copy(&src, &dest).map_err(|e| format!("No se pudo copiar la imagen: {e}"))?;
    update(&app, &tool_id, |look| {
        look.file = Some(dest.to_string_lossy().to_string());
        look.icon = None;
    })
}

/// Elige un ícono del set; sin nombre, vuelve el ícono original.
#[tauri::command]
pub fn set_tool_icon_name(app: AppHandle, tool_id: String, icon: Option<String>) -> Result<(), String> {
    if let Some(name) = &icon {
        if name.is_empty() || !name.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
            return Err("Ícono desconocido".to_string());
        }
    }
    update(&app, &tool_id, |look| {
        look.file = None;
        look.icon = icon;
    })
}

#[tauri::command]
pub fn set_tool_color(app: AppHandle, tool_id: String, color: Option<String>) -> Result<(), String> {
    if let Some(c) = &color {
        let valid = c.len() == 7 && c.starts_with('#') && c[1..].chars().all(|ch| ch.is_ascii_hexdigit());
        if !valid {
            return Err("Color inválido".to_string());
        }
    }
    update(&app, &tool_id, |look| look.color = color)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_old_and_new_formats() {
        let map = parse_map(r##"{"Reloj":"/tmp/a.png","Sistema":{"icon":"cpu","color":"#aabbcc"}}"##);
        assert_eq!(map["Reloj"].file.as_deref(), Some("/tmp/a.png"));
        assert_eq!(map["Sistema"].icon.as_deref(), Some("cpu"));
        assert_eq!(map["Sistema"].color.as_deref(), Some("#aabbcc"));
    }
}
