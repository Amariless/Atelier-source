//! Textos de lo poco que dibuja Rust (bandeja y diálogos). El diccionario lo
//! envía la interfaz al arrancar (src/i18n.js): así cada idioma vive en un solo
//! archivo.

use std::collections::HashMap;
use std::sync::RwLock;

static STRINGS: RwLock<Option<HashMap<String, String>>> = RwLock::new(None);

pub fn tr(text: &str) -> String {
    STRINGS
        .read()
        .ok()
        .and_then(|s| s.as_ref().and_then(|m| m.get(text).cloned()))
        .unwrap_or_else(|| text.to_string())
}

/// Como `tr`, rellenando los huecos {s1}, {s2}... en orden.
pub fn tr_with(template: &str, args: &[&str]) -> String {
    args.iter().enumerate().fold(tr(template), |out, (i, arg)| out.replace(&format!("{{s{}}}", i + 1), arg))
}

/// La interfaz está en español: no envió ningún diccionario.
pub fn spanish() -> bool {
    STRINGS.read().ok().map_or(true, |s| s.as_ref().map_or(true, |m| m.is_empty()))
}

#[tauri::command]
pub fn set_ui_strings(app: tauri::AppHandle, strings: HashMap<String, String>) {
    if let Ok(mut s) = STRINGS.write() {
        *s = Some(strings);
    }
    crate::tray::language_changed(&app);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fills_holes_and_falls_back() {
        assert_eq!(tr_with("Filtro de color: {s1}", &["x"]), "Filtro de color: x");
    }
}
