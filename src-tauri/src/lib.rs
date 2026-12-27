use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU32, Ordering as AtomicOrdering};
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder};
use serde::{Deserialize, Serialize};
use rfd::FileDialog;

mod console_encoding;
mod metadata;
mod api_keys;
mod downloader;
mod genre_taxonomy;
mod explorer;
mod syncthing;
mod kdeconnect;
mod lyrics;
#[cfg(windows)]
mod fullscreen;
mod tray;
mod systool;
mod linux_updates;
// También en las pruebas de Linux: comprueban cómo se lee la salida de macOS.
#[cfg(any(target_os = "macos", all(test, unix)))]
mod macos;
mod capture;
mod tool_looks;
mod user_tools;
mod pdftools;
mod convert;
mod pdfops;
mod engines;
mod i18n;
mod importer;
mod rename;
mod upscale;
mod resize;
mod fetch;
mod hostenv;
mod system_theme;
mod user_themes;

/// Contador para darle un label único a cada mini-ventana de búsqueda que
/// se abre (ver open_mini_browser): Tauri exige labels únicos por ventana.
static MINI_BROWSER_COUNTER: AtomicU32 = AtomicU32::new(0);

/// Última posición y tamaño de las mini ventanas.
static MINI_BROWSER_BOUNDS: std::sync::Mutex<Option<(i32, i32, u32, u32)>> = std::sync::Mutex::new(None);

/// Mini ventanas abiertas, una por fuente.
static MINI_BROWSER: std::sync::Mutex<Vec<tauri::WebviewWindow>> = std::sync::Mutex::new(Vec::new());


#[derive(Serialize, Deserialize, Clone)]
pub struct ToolInfo {
    pub id:          String,
    pub name:        String,
    pub icon:        String,
    pub description: String,
    pub input:       String,
    pub has_style:   bool,
    pub has_ui:      bool,
    pub ui:          Option<serde_json::Value>,
    // La herramienta no se destruye al cambiar de pestaña (ver "persistent" en
    // tool.json).
    pub persistent:  bool,
    // Ícono o color elegidos por el usuario.
    pub look:        Option<tool_looks::ToolLook>,
    // Creada o importada por el usuario (ver user_tools).
    pub custom:      bool,
    pub enabled:     bool,
}

// ══════════════════════════════════════════════════════
//  HELPERS
// ══════════════════════════════════════════════════════

// En AppImage y .deb las herramientas viven en la carpeta de recursos.
pub(crate) fn tools_dir(app: &AppHandle) -> PathBuf {
    if cfg!(dev) {
        return PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tools");
    }
    let beside_exe = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|p| p.to_path_buf()))
        .unwrap_or_else(|| std::env::current_dir().unwrap())
        .join("tools");
    if beside_exe.is_dir() {
        return beside_exe;
    }
    match app.path().resource_dir() {
        Ok(res) if res.join("tools").is_dir() => res.join("tools"),
        _ => beside_exe,
    }
}

// Carpeta de los datos del usuario (configuraciones, cachés, proyectos
// guardados). Va aparte de tools/ porque tools/ es parte de la instalación:
// dentro de un AppImage es de solo lectura y en cualquier instalación se
// reemplaza al actualizar.
pub(crate) fn user_data_dir(app: &AppHandle) -> PathBuf {
    let dir = app
        .path()
        .app_data_dir()
        .unwrap_or_else(|_| tools_dir(app))
        .join("tools-data");
    let _ = std::fs::create_dir_all(&dir);
    dir
}

fn copy_missing(from: &std::path::Path, to: &std::path::Path) {
    if from.is_dir() {
        let _ = std::fs::create_dir_all(to);
        if let Ok(rd) = std::fs::read_dir(from) {
            for e in rd.flatten() {
                copy_missing(&e.path(), &to.join(e.file_name()));
            }
        }
    } else if from.is_file() && !to.exists() {
        if let Some(parent) = to.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let _ = std::fs::copy(from, to);
    }
}

// Copia a la carpeta de datos lo que antes se guardaba dentro de tools/ (solo lo
// que falte; los originales no se borran). Es barato ejecutarlo en cada
// arranque.
fn migrate_user_state(app: &AppHandle) {
    let src = tools_dir(app);
    let dst = user_data_dir(app);
    for rel in [
        "DescargarMusica/config.json",
        "DescargarMusica/pool_cache.json",
        "DescargarMusica/explorer_recent_shown.json",
        "GeneradorEscenas/config.json",
        "GeneradorEscenas/saved_prompts.json",
        "GeneradorGDD/config.json",
        "GeneradorGDD/GDDs",
        "gdd",
        "MusicMetadataUpdater/config.json",
        "MusicMetadataUpdater/cache",
        "MusicMetadataUpdater/debug_log.txt",
        "Reloj/pomodoro_config.json",
    ] {
        copy_missing(&src.join(rel), &dst.join(rel));
    }
    // Las alarmas que vienen con la app se copian una sola vez: si el
    // usuario borra una, no tiene que reaparecer en el siguiente arranque.
    let alarmas = dst.join("Reloj").join("alarmas");
    if !alarmas.exists() {
        copy_missing(&src.join("Reloj").join("alarmas"), &alarmas);
    }
}

#[tauri::command]
fn get_user_data_dir(app: AppHandle) -> String {
    let s = user_data_dir(&app).to_string_lossy().to_string();
    s.strip_prefix(r"\\?\").unwrap_or(&s).to_string()
}


// ══════════════════════════════════════════════════════
//  HERRAMIENTAS: listado y recursos
// ══════════════════════════════════════════════════════

// Lee una carpeta de herramienta; None si no tiene un tool.json válido.
fn read_tool(path: &std::path::Path, custom: bool) -> Option<ToolInfo> {
    if !path.is_dir() { return None; }
    let json_str = std::fs::read_to_string(path.join("tool.json")).ok()?;
    let json: serde_json::Value = serde_json::from_str(&json_str).ok()?;
    let id = path.file_name()?.to_string_lossy().to_string();
    // Las propias tienen su propio sistema de dibujo y se cargan al abrirlas.
    let input = if custom { format!("custom:{id}") } else { json["input"].as_str().unwrap_or("text").to_string() };
    Some(ToolInfo {
        name:        json["name"].as_str().unwrap_or("Sin nombre").to_string(),
        icon:        json["icon"].as_str().unwrap_or("box").to_string(),
        description: json["description"].as_str().unwrap_or("").to_string(),
        input,
        has_style:   path.join("style.css").exists(),
        has_ui:      path.join("ui.js").exists(),
        ui:          json.get("ui").cloned(),
        persistent:  !custom && json["persistent"].as_bool().unwrap_or(false),
        look: None,
        custom,
        enabled: true,
        id,
    })
}

// Todas las herramientas, incluidas las desactivadas: la
// interfaz decide cuáles muestra.
#[tauri::command]
fn list_tools(app: AppHandle) -> Vec<ToolInfo> {
    let dir = tools_dir(&app);
    let mut looks = tool_looks::all(&app);
    let state = user_tools::state(&app);

    let mut tools = Vec::new();
    for (root, custom) in [(dir.clone(), false), (user_tools::custom_root(&app), true)] {
        let Ok(entries) = std::fs::read_dir(&root) else { continue };
        for entry in entries.flatten() {
            let path = entry.path();
            // Una carpeta propia solo cuenta si su nombre es un id válido.
            if custom && user_tools::custom_dir(&app, &entry.file_name().to_string_lossy()).is_none() { continue; }
            let Some(mut tool) = read_tool(&path, custom) else { continue };
            tool.look = looks.remove(&tool.id);
            tool.enabled = !state.disabled.contains(&tool.id);
            tools.push(tool);
        }
    }

    // Orden desde tools-order.json
    let order_path = dir.join("tools-order.json");
    let order_map: HashMap<String, i64> = std::fs::read_to_string(&order_path)
        .ok()
        .and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok())
        .and_then(|v| v.as_object().cloned())
        .map(|obj| {
            obj.into_iter()
                .filter(|(k, _)| !k.starts_with('_'))
                .filter_map(|(k, v)| v.as_i64().map(|n| (k, n)))
                .collect()
        })
        .unwrap_or_default();

    let always_last = std::fs::read_to_string(&order_path)
        .ok()
        .and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok())
        .and_then(|v| v["_always_last"].as_str().map(|s| s.to_lowercase()))
        .unwrap_or_else(|| "settings".to_string());

    tools.sort_by(|a, b| {
        let a_last = a.id.to_lowercase() == always_last;
        let b_last = b.id.to_lowercase() == always_last;
        if a_last && !b_last { return std::cmp::Ordering::Greater; }
        if b_last && !a_last { return std::cmp::Ordering::Less; }
        match (order_map.get(&a.id), order_map.get(&b.id)) {
            (Some(oa), Some(ob)) if oa != ob => oa.cmp(ob),
            (Some(_),  Some(_))              => a.name.cmp(&b.name),
            (Some(_),  None)                 => std::cmp::Ordering::Less,
            (None,     Some(_))              => std::cmp::Ordering::Greater,
            (None,     None)                 => a.name.cmp(&b.name),
        }
    });
    tools
}

#[tauri::command]
fn get_tool_style(app: AppHandle, tool_id: String) -> String {
    let dir = user_tools::custom_dir(&app, &tool_id).unwrap_or_else(|| tools_dir(&app).join(&tool_id));
    std::fs::read_to_string(dir.join("style.css")).unwrap_or_default()
}

#[tauri::command]
fn get_tool_ui(app: AppHandle, tool_id: String) -> String {
    if let Some(dir) = user_tools::custom_dir(&app, &tool_id) {
        return user_tools::custom_code(&app, &dir);
    }
    let dir = tools_dir(&app).join(&tool_id);
    let mut out = String::new();

    // catalog.json opcional (usado por GDD)
    let catalog = dir.join("catalog.json");
    if catalog.exists() {
        if let Ok(json) = std::fs::read_to_string(&catalog) {
            out.push_str("const GDD_CATALOG = ");
            out.push_str(&json);
            out.push_str(";\n");
        }
    }

    // Scripts en orden fijo: algunos registran módulos que otros usan.
    for name in [
        "vocab-en.js", "engine.js", "ui.js", "ui-explorer.js", "ui-import.js", "ui-shell.js",
        "ops.js", "editor.js", "guion.js", "guion-literario.js", "diseno-sonoro.js", "storyboard.js",
    ] {
        let path = dir.join(name);
        if path.exists() {
            if let Ok(s) = std::fs::read_to_string(&path) {
                out.push_str(&s);
                out.push('\n');
            }
        }
    }

    out
}

#[tauri::command]
fn get_tools_dir(app: AppHandle) -> String {
    let path = tools_dir(&app);
    let s = path.to_string_lossy().to_string();
    s.strip_prefix(r"\\?\").unwrap_or(&s).to_string()
}

// ══════════════════════════════════════════════════════
//  FILE PICKER NATIVO (rfd)
// ══════════════════════════════════════════════════════

/// Respuesta preparada para un diálogo de archivos (solo con la característica
/// `ui-test`): la primera línea de ATELIER_TEST_DIALOGS, con las rutas separadas por tabulador.
#[cfg(feature = "ui-test")]
fn test_dialog_answer() -> Option<Vec<String>> {
    let path = std::env::var("ATELIER_TEST_DIALOGS").ok()?;
    let text = std::fs::read_to_string(&path).ok()?;
    let mut lines = text.lines();
    let first = lines.next()?.to_string();
    let rest: Vec<&str> = lines.collect();
    std::fs::write(&path, rest.join("\n")).ok()?;
    Some(first.split('\t').filter(|s| !s.is_empty()).map(String::from).collect())
}

#[tauri::command]
fn pick_paths(folder: bool, multiple: bool, mode: Option<String>) -> Vec<String> {
    #[cfg(feature = "ui-test")]
    if let Some(a) = test_dialog_answer() {
        return a;
    }
    if folder {
        return match FileDialog::new().pick_folder() {
            Some(p) => vec![p.to_string_lossy().to_string()],
            None    => vec![],
        };
    }
    let m = mode.as_deref().unwrap_or("audio");
    let mut dialog = FileDialog::new();
    match m {
        "compress" => {
            dialog = dialog.add_filter(
                i18n::tr("Archivos comprimibles"),
                &["jpg","jpeg","png","webp","bmp","tiff","tif",
                  "mp3","wav","flac","ogg","aac","m4a",
                  "mp4","avi","mov","mkv","webm",
                  "pdf","txt","md","json","csv","xml","html","log"],
            );
        }
        "any" => {}
        "theme" => {
            dialog = dialog.add_filter(i18n::tr("Temas (.zip)"), &["zip"]);
        }
        "lists" => {
            dialog = dialog.add_filter(
                i18n::tr("Listas y exportaciones"),
                &["zip","json","csv","xml","m3u","m3u8","pls","mbp","txt"],
            );
        }
        "pdf" => {
            dialog = dialog.add_filter("PDF", &["pdf"]);
        }
        "images" => {
            dialog = dialog.add_filter(
                i18n::tr("Imágenes"),
                &["jpg","jpeg","png","webp","bmp","gif","tif","tiff"],
            );
        }
        // Lo que la mesa de PDF acepta: PDF e imágenes que pasan a ser páginas.
        "pdf-add" => {
            dialog = dialog.add_filter(
                i18n::tr("PDF e imágenes"),
                &["pdf","jpg","jpeg","png","webp","bmp","gif","tif","tiff"],
            );
        }
        "icon" => {
            dialog = dialog.add_filter(i18n::tr("Íconos e imágenes"), &["ico","png","jpg","jpeg","webp","svg","bmp"]);
        }
        _ => {
            dialog = dialog.add_filter("Audio", &["mp3","flac","ogg","m4a","wav","aac"]);
        }
    }
    if multiple {
        dialog.pick_files().unwrap_or_default()
            .into_iter().map(|p| p.to_string_lossy().to_string()).collect()
    } else {
        match dialog.pick_file() {
            Some(p) => vec![p.to_string_lossy().to_string()],
            None    => vec![],
        }
    }
}

/// Diálogo "Guardar como". `exts` son las extensiones sin punto; devuelve
/// la ruta elegida o cadena vacía si se canceló.
#[tauri::command]
fn pick_save_path(default_name: String, filter_name: String, exts: Vec<String>, directory: Option<String>) -> String {
    #[cfg(feature = "ui-test")]
    if let Some(a) = test_dialog_answer() {
        return a.into_iter().next().unwrap_or_default();
    }
    let mut dialog = FileDialog::new().set_file_name(&default_name);
    if let Some(d) = directory.filter(|d| std::path::Path::new(d).is_dir()) {
        dialog = dialog.set_directory(d);
    }
    if !exts.is_empty() {
        let refs: Vec<&str> = exts.iter().map(|s| s.as_str()).collect();
        dialog = dialog.add_filter(&filter_name, &refs);
    }
    match dialog.save_file() {
        Some(p) => {
            let mut p = p;
            if p.extension().is_none() {
                if let Some(e) = exts.first() {
                    p.set_extension(e);
                }
            }
            p.to_string_lossy().to_string()
        }
        None => String::new(),
    }
}

// ══════════════════════════════════════════════════════
//  FS GENÉRICO: comandos propios para reemplazar window.__TAURI__.fs
// ══════════════════════════════════════════════════════

#[derive(Serialize)]
struct DirEntryInfo {
    name: String,
    #[serde(rename = "isFile")]
    is_file: bool,
    #[serde(rename = "isDirectory")]
    is_directory: bool,
}

#[tauri::command]
fn fs_read_dir(path: String) -> Result<Vec<DirEntryInfo>, String> {
    let entries = std::fs::read_dir(&path)
        .map_err(|e| format!("No se pudo leer el directorio {path}: {e}"))?;
    let mut out = Vec::new();
    for entry in entries {
        let entry = entry.map_err(|e| format!("Error leyendo entrada: {e}"))?;
        let file_type = entry.file_type().map_err(|e| format!("Error de tipo: {e}"))?;
        out.push(DirEntryInfo {
            name: entry.file_name().to_string_lossy().to_string(),
            is_file: file_type.is_file(),
            is_directory: file_type.is_dir(),
        });
    }
    Ok(out)
}

#[tauri::command]
fn fs_read_file(path: String) -> Result<Vec<u8>, String> {
    std::fs::read(&path).map_err(|e| format!("No se pudo leer {path}: {e}"))
}

#[tauri::command]
fn fs_write_file(path: String, data: Vec<u8>) -> Result<(), String> {
    write_atomic(std::path::Path::new(&path), &data).map_err(|e| format!("No se pudo escribir {path}: {e}"))
}

/// Escribe en un temporal junto al destino y lo renombra encima: un corte o un
/// disco lleno a mitad deja la versión anterior entera. Respeta enlaces
/// simbólicos (escribe en el destino) y los permisos del archivo que reemplaza.
fn write_atomic(path: &std::path::Path, data: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    let real = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    if let Some(parent) = real.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let mut tmp = real.clone().into_os_string();
    tmp.push(".atelier-tmp");
    let written = (|| {
        let mut file = std::fs::File::create(&tmp)?;
        if let Ok(old) = std::fs::metadata(&real) {
            file.set_permissions(old.permissions())?;
        }
        file.write_all(data)?;
        file.sync_all()?;
        drop(file);
        std::fs::rename(&tmp, &real)
    })();
    if written.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    written
}

#[tauri::command]
fn fs_exists(path: String) -> bool {
    std::path::Path::new(&path).exists()
}

#[tauri::command]
fn fs_mkdir(path: String) -> Result<(), String> {
    std::fs::create_dir_all(&path).map_err(|e| format!("No se pudo crear {path}: {e}"))
}

/// Carpetas que nunca se borran de forma recursiva desde la interfaz: raíces
/// del sistema, la carpeta personal y sus carpetas de primer nivel (Música,
/// Documentos...). Un borrado así solo puede ser un error.
fn is_protected_dir(p: &std::path::Path) -> bool {
    let canon = std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
    if canon.parent().is_none() || canon.components().count() < 3 {
        return true;
    }
    let home = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")).map(std::path::PathBuf::from);
    if let Some(h) = home {
        let h = std::fs::canonicalize(&h).unwrap_or(h);
        if canon == h || canon.parent() == Some(h.as_path()) {
            return true;
        }
    }
    false
}

#[tauri::command]
fn fs_remove(path: String) -> Result<(), String> {
    let p = std::path::Path::new(&path);
    if p.is_dir() {
        if is_protected_dir(p) {
            return Err(format!("Por seguridad no se borra la carpeta {path}"));
        }
        std::fs::remove_dir_all(p).map_err(|e| format!("No se pudo eliminar {path}: {e}"))
    } else {
        std::fs::remove_file(p).map_err(|e| format!("No se pudo eliminar {path}: {e}"))
    }
}

// ══════════════════════════════════════════════════════
//  AUDIO: leer archivo como base64 (fallback waveform)
// ══════════════════════════════════════════════════════

#[tauri::command]
fn read_audio_file(path: String) -> Result<String, String> {
    use std::io::Read;
    let mut f = std::fs::File::open(&path)
        .map_err(|e| format!("No se pudo abrir {path}: {e}"))?;
    let mut buf = Vec::new();
    f.read_to_end(&mut buf)
        .map_err(|e| format!("Error leyendo {path}: {e}"))?;
    const C: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity((buf.len() + 2) / 3 * 4);
    for chunk in buf.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = chunk.get(1).copied().unwrap_or(0) as u32;
        let b2 = chunk.get(2).copied().unwrap_or(0) as u32;
        let n  = (b0 << 16) | (b1 << 8) | b2;
        out.push(C[((n >> 18) & 63) as usize] as char);
        out.push(C[((n >> 12) & 63) as usize] as char);
        out.push(if chunk.len() > 1 { C[((n >>  6) & 63) as usize] as char } else { '=' });
        out.push(if chunk.len() > 2 { C[(n & 63) as usize] as char }         else { '=' });
    }
    Ok(out)
}

// ══════════════════════════════════════════════════════
//  VENTANA: controles
// ══════════════════════════════════════════════════════

#[tauri::command]
async fn minimize_window(window: tauri::Window) -> Result<(), String> {
    window.minimize().map_err(|e| e.to_string())
}

#[tauri::command]
async fn maximize_window(window: tauri::Window) -> Result<(), String> {
    if window.is_maximized().map_err(|e| e.to_string())? {
        window.unmaximize().map_err(|e| e.to_string())
    } else {
        window.maximize().map_err(|e| e.to_string())
    }
}

#[tauri::command]
async fn window_fills_screen(window: tauri::Window) -> bool {
    window.is_maximized().unwrap_or(false) || window.is_fullscreen().unwrap_or(false)
}

#[tauri::command]
async fn close_window(window: tauri::Window) -> Result<(), String> {
    window.close().map_err(|e| e.to_string())
}

#[tauri::command]
async fn start_dragging(window: tauri::Window) -> Result<(), String> {
    window.start_dragging().map_err(|e| e.to_string())
}

// Siempre encima para la ventana que lo invoca. deadpixel.html lo reafirma
// periódicamente porque otras ventanas pueden quitarle el primer plano.
#[tauri::command]
async fn set_always_on_top(window: tauri::Window, on: bool) -> Result<(), String> {
    window.set_always_on_top(on).map_err(|e| e.to_string())
}

// Sin decoraciones nativas no hay bordes sensibles: las franjas del HTML piden
// al gestor de ventanas que inicie el redimensionado.
#[tauri::command]
async fn start_resizing(window: tauri::Window, direction: String) -> Result<(), String> {
    use tauri_runtime::ResizeDirection;
    let dir = match direction.as_str() {
        "North" => ResizeDirection::North,
        "South" => ResizeDirection::South,
        "East" => ResizeDirection::East,
        "West" => ResizeDirection::West,
        "NorthEast" => ResizeDirection::NorthEast,
        "NorthWest" => ResizeDirection::NorthWest,
        "SouthEast" => ResizeDirection::SouthEast,
        "SouthWest" => ResizeDirection::SouthWest,
        other => return Err(format!("Dirección de redimensión desconocida: {other}")),
    };
    window.start_resize_dragging(dir).map_err(|e| e.to_string())
}

// ══════════════════════════════════════════════════════
//  ACTUALIZACIONES
// ══════════════════════════════════════════════════════
// Compara la versión de esta build con la última release publicada en
// Amariless/Atelier (latest.json firmado, ver tauri.conf.json).
// No mira ninguna carpeta local.

#[derive(Serialize)]
struct UpdateInfo {
    current: String,
    available: bool,
    version: Option<String>,
    notes: Option<String>,
    can_install: bool,
    /// Instalada con .deb o .rpm: se actualiza instalando el paquete nuevo.
    from_package: bool,
    /// Comando que instala la versión nueva desde una terminal.
    command: &'static str,
    terminal: &'static str,
}

fn update_command() -> (&'static str, &'static str) {
    #[cfg(not(windows))]
    { ("curl -fsSL https://raw.githubusercontent.com/Amariless/Atelier/main/install.sh | sh", "una terminal") }
    #[cfg(windows)]
    { ("irm https://raw.githubusercontent.com/Amariless/Atelier/main/install.ps1 | iex", "PowerShell") }
}

// En Linux el updater solo sabe reemplazar un AppImage en ejecución.
fn can_self_install() -> bool {
    #[cfg(target_os = "linux")]
    { std::env::var_os("APPIMAGE").is_some() }
    #[cfg(not(target_os = "linux"))]
    { true }
}

// El comando de terminal pondría un AppImage al lado del paquete ya instalado.
fn from_package() -> bool {
    cfg!(target_os = "linux") && !can_self_install() && std::env::current_exe().is_ok_and(|exe| exe.starts_with("/usr"))
}

#[tauri::command]
async fn check_update(app: AppHandle) -> Result<UpdateInfo, String> {
    use tauri_plugin_updater::UpdaterExt;
    let update = app
        .updater()
        .map_err(|e| e.to_string())?
        .check()
        .await
        .map_err(|e| e.to_string())?;
    let (command, terminal) = update_command();
    Ok(UpdateInfo {
        command,
        terminal,
        current: app.package_info().version.to_string(),
        available: update.is_some(),
        version: update.as_ref().map(|u| u.version.clone()),
        notes: update.as_ref().and_then(|u| u.body.clone()),
        can_install: can_self_install(),
        from_package: from_package(),
    })
}

#[tauri::command]
async fn install_update(app: AppHandle) -> Result<(), String> {
    use tauri_plugin_updater::UpdaterExt;
    if !can_self_install() {
        return Err("Esta instalación no puede reemplazarse sola: usa el comando de actualización.".to_string());
    }
    let update = app
        .updater()
        .map_err(|e| e.to_string())?
        .check()
        .await
        .map_err(|e| e.to_string())?
        .ok_or("Ya estás en la última versión")?;
    let progress_app = app.clone();
    let mut downloaded: u64 = 0;
    update
        .download_and_install(
            move |chunk, total| {
                downloaded += chunk as u64;
                let pct = total.filter(|t| *t > 0).map(|t| (downloaded * 100 / t) as u32);
                let _ = progress_app.emit("update-progress", pct);
            },
            || {},
        )
        .await
        .map_err(|e| e.to_string())?;
    systool::cleanup_on_exit(&app);
    capture::cleanup_on_exit(&app);
    app.restart()
}

// ══════════════════════════════════════════════════════
//  ABRIR
// ══════════════════════════════════════════════════════

#[tauri::command]
fn open_url(url: String) -> Result<(), String> {
    // En Linux, sin las rutas del AppImage, que el navegador heredaría.
    #[cfg(target_os = "linux")]
    return user_tools::xdg_open(&url).map_err(|e| e.to_string());
    #[cfg(not(target_os = "linux"))]
    open::that_detached(url).map_err(|e| e.to_string())
}

// ── Autocompletado de WebView2 ──
// WebView2 ignora los trucos de HTML contra el autocompletado: se desactiva con
// su API nativa en cada webview.
#[cfg(windows)]
fn disable_webview_autofill(win: &tauri::WebviewWindow) {
    use webview2_com::Microsoft::Web::WebView2::Win32::{ICoreWebView2Profile6, ICoreWebView2_13};
    use windows::core::Interface;

    let _ = win.with_webview(|webview| {
        let controller = webview.controller();
        let core = match unsafe { controller.CoreWebView2() } {
            Ok(c) => c,
            Err(_) => return,
        };
        let core13: ICoreWebView2_13 = match core.cast() {
            Ok(c) => c,
            Err(_) => return,
        };
        let profile = match unsafe { core13.Profile() } {
            Ok(p) => p,
            Err(_) => return,
        };
        let profile6: ICoreWebView2Profile6 = match profile.cast() {
            Ok(p) => p,
            Err(_) => return,
        };
        unsafe {
            let _ = profile6.SetIsGeneralAutofillEnabled(false);
            let _ = profile6.SetIsPasswordAutosaveEnabled(false);
        }
    });
}

#[cfg(not(windows))]
fn disable_webview_autofill(_win: &tauri::WebviewWindow) {}

// En las mini ventanas, copiar deja solo el texto, sin enlaces ni publicidad.
const MINI_BROWSER_INIT_SCRIPT: &str = r#"
(function() {
  if (window.__atelierMiniBrowserInit) return;
  window.__atelierMiniBrowserInit = true;

  function addStyle(css) {
    try {
      var s = document.createElement('style');
      s.textContent = css;
      (document.head || document.documentElement).appendChild(s);
    } catch (e) {}
  }

  addStyle(
    'iframe[src*="doubleclick.net"], iframe[src*="googlesyndication.com"],' +
    'iframe[src*="adservice."], iframe[src*="/ads/"],' +
    '.adsbygoogle, ins.adsbygoogle,' +
    '[id^="google_ads"], [id^="div-gpt-ad"], [class^="ad-container"],' +
    '.advertisement, #advertisement,' +
    '[class*="cookie-consent" i], [id*="cookie-consent" i],' +
    '[class*="newsletter-popup" i], [class*="subscribe-popup" i]' +
    '{ display: none !important; }'
  );

  function collectLyricsLike() {
    var selectors = [
      '[data-lyrics-container]', '.lyrics', '#lyrics', '[class*="lyrics" i]',
      '[id*="lyrics" i]', '#lyrics-body-text', 'pre.lyrics', 'article'
    ];
    for (var i = 0; i < selectors.length; i++) {
      try {
        var els = document.querySelectorAll(selectors[i]);
        if (els.length) {
          var text = Array.prototype.map.call(els, function (e) { return e.innerText || ''; }).join('\n\n').trim();
          if (text.length > 40) return text;
        }
      } catch (e) {}
    }
    return null;
  }

  function densestBlock() {
    var best = null, bestScore = 0;
    var candidates = document.querySelectorAll('div, article, section, main, td');
    candidates.forEach(function (el) {
      var text = (el.innerText || '').trim();
      if (text.length < 60) return;
      var links = el.querySelectorAll('a').length;
      var score = text.length - links * 20;
      if (score > bestScore) { bestScore = score; best = el; }
    });
    return best ? (best.innerText || '').trim() : null;
  }

  function fallbackCopy(text) {
    try {
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
      return true;
    } catch (e) { return false; }
  }

  function smartCopy(btn) {
    var text = collectLyricsLike() || densestBlock() || (document.body.innerText || '').trim();
    text = text.replace(/\n{3,}/g, '\n\n').trim();
    var mark = function (ok) {
      if (!btn) return;
      var orig = btn.dataset.origLabel || btn.textContent;
      btn.dataset.origLabel = orig;
      btn.textContent = ok ? 'Copiado' : 'No se pudo copiar';
      setTimeout(function () { btn.textContent = orig; }, 1500);
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () { mark(true); }).catch(function () { mark(fallbackCopy(text)); });
    } else {
      mark(fallbackCopy(text));
    }
  }

  function addCopyButton() {
    if (document.getElementById('__atelier_copy_btn')) return;
    if (!document.body) return;
    var btn = document.createElement('button');
    btn.id = '__atelier_copy_btn';
    btn.type = 'button';
    btn.textContent = 'Copiar texto limpio';
    btn.style.cssText = 'position:fixed;bottom:14px;right:14px;z-index:2147483647;'
      + 'background:#f0a500;color:#111;border:none;border-radius:6px;'
      + 'padding:10px 16px;font-family:sans-serif;font-size:13px;font-weight:700;'
      + 'cursor:pointer;box-shadow:0 4px 14px rgba(0,0,0,.35);';
    btn.onclick = function () { smartCopy(btn); };
    document.body.appendChild(btn);
  }

  function init() { addCopyButton(); }
  if (document.readyState === 'complete' || document.readyState === 'interactive') {
    init();
  } else {
    document.addEventListener('DOMContentLoaded', init);
  }
  window.addEventListener('load', init);
})();
"#;

// Ventana propia para páginas externas (letra, fichas), en vez de abrir el
// navegador del sistema. Las de una búsqueda anterior se cierran antes de abrir
// las nuevas.
struct MiniBrowserTab {
    url: String,
    title: String,
}
#[derive(serde::Deserialize)]
struct MiniBrowserTabInput {
    url: String,
    title: Option<String>,
}

fn close_all_mini_browsers() {
    if let Ok(mut g) = MINI_BROWSER.lock() {
        for win in g.drain(..) {
            let _ = win.close();
        }
    }
}

fn open_mini_browsers_impl(app: &AppHandle, tabs: Vec<MiniBrowserTab>) -> Result<(), String> {
    close_all_mini_browsers();

    let (base_x, base_y, w, h) = MINI_BROWSER_BOUNDS
        .lock()
        .ok()
        .and_then(|g| *g)
        .unwrap_or((120, 80, 480, 780));

    let mut opened = Vec::new();
    for (i, tab) in tabs.into_iter().enumerate() {
        let parsed = match url::Url::parse(&tab.url) {
            Ok(u) => u,
            Err(_) => continue, // URL inválida puntual -- se salta, no aborta el resto
        };
        let id = MINI_BROWSER_COUNTER.fetch_add(1, AtomicOrdering::SeqCst);
        let label = format!("mini-browser-{id}");
        // Ventanas en cascada (offset de 30px por cada una) -- así, si se
        // abre más de una a la vez, se ven los bordes de todas en vez de
        // quedar perfectamente apiladas unas sobre otras.
        let offset = (i as i32) * 30;

        let win = match test_window(WebviewWindowBuilder::new(app, label, WebviewUrl::External(parsed)))
            .title(&tab.title)
            .inner_size(w as f64, h as f64)
            .position((base_x + offset) as f64, (base_y + offset) as f64)
            .min_inner_size(320.0, 420.0)
            // Solo la primera roba foco -- si son varias, las demás quedan
            // abiertas detrás sin taparse la atención una a otra de una.
            .focused(i == 0)
            .initialization_script(MINI_BROWSER_INIT_SCRIPT)
            .build()
        {
            Ok(w) => w,
            Err(e) => {
                return Err(format!("No se pudo abrir la ventana: {e}"));
            }
        };

        // Recuerda posición y tamaño de la última ventana movida; al cerrarse,
        // cada una sale de la lista.
        let label_for_cleanup = win.label().to_string();
        win.on_window_event(move |event| match event {
            tauri::WindowEvent::Moved(pos) => {
                if let Ok(mut g) = MINI_BROWSER_BOUNDS.lock() {
                    let (_, _, cw, ch) = g.unwrap_or((120, 80, 480, 780));
                    *g = Some((pos.x, pos.y, cw, ch));
                }
            }
            tauri::WindowEvent::Resized(size) => {
                if let Ok(mut g) = MINI_BROWSER_BOUNDS.lock() {
                    let (cx, cy, _, _) = g.unwrap_or((120, 80, 480, 780));
                    *g = Some((cx, cy, size.width, size.height));
                }
            }
            tauri::WindowEvent::Destroyed => {
                if let Ok(mut g) = MINI_BROWSER.lock() {
                    g.retain(|w| w.label() != label_for_cleanup);
                }
            }
            _ => {}
        });

        opened.push(win);
    }

    if let Ok(mut g) = MINI_BROWSER.lock() {
        *g = opened;
    }

    Ok(())
}

#[tauri::command]
async fn open_mini_browser(app: AppHandle, url: String, title: Option<String>) -> Result<(), String> {
    let win_title = title.unwrap_or_else(|| "Buscar información".to_string());
    open_mini_browsers_impl(&app, vec![MiniBrowserTab { url, title: win_title }])
}

#[tauri::command]
async fn open_mini_browser_many(app: AppHandle, tabs: Vec<MiniBrowserTabInput>) -> Result<(), String> {
    let tabs = tabs
        .into_iter()
        .map(|t| MiniBrowserTab {
            title: t.title.unwrap_or_else(|| "Buscar información".to_string()),
            url: t.url,
        })
        .collect();
    open_mini_browsers_impl(&app, tabs)
}

// F5 recarga y F12 abre el inspector: solo en compilaciones de desarrollo. La publicada no hace nada.
#[tauri::command]
fn dev_key(webview_window: tauri::WebviewWindow, key: String) {
    #[cfg(debug_assertions)]
    match key.as_str() {
        "F5" => {
            let _ = webview_window.eval("location.reload()");
        }
        "F12" if webview_window.is_devtools_open() => webview_window.close_devtools(),
        "F12" => webview_window.open_devtools(),
        _ => {}
    }
    #[cfg(not(debug_assertions))]
    let _ = (webview_window, key);
}

/// Solo compilaciones de prueba en Windows: abre el puerto de depuración por el que
/// scripts/windows/medir.mjs maneja la app (WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS no llega en CI).
/// Todas las ventanas comparten carpeta de datos, así que todas deben pasar por aquí: con argumentos
/// distintos WebView2 no las crea. Los primeros son los que pone wry y que esto sustituye.
pub(crate) fn test_window<'a, R: tauri::Runtime, M: Manager<R>>(
    builder: WebviewWindowBuilder<'a, R, M>,
) -> WebviewWindowBuilder<'a, R, M> {
    #[cfg(all(windows, feature = "ui-test"))]
    if let Ok(port) = std::env::var("ATELIER_TEST_DEBUG_PORT") {
        return builder.additional_browser_args(&format!(
            "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection \
             --autoplay-policy=no-user-gesture-required \
             --remote-debugging-port={port} --remote-allow-origins=*"
        ));
    }
    builder
}

// Ver fullscreen.rs.
#[cfg(windows)]
#[tauri::command]
fn toggle_fullscreen(window: tauri::WebviewWindow) -> Result<bool, String> {
    fullscreen::toggle(&window)
}

#[cfg(not(windows))]
#[tauri::command]
fn toggle_fullscreen(window: tauri::WebviewWindow) -> Result<bool, String> {
    let currently = window.is_fullscreen().unwrap_or(false);
    window.set_fullscreen(!currently).map_err(|e| e.to_string())?;
    Ok(!currently)
}

// ══════════════════════════════════════════════════════
//  ATAJO GLOBAL DE CAPTURA (herramienta Sistema)
// ══════════════════════════════════════════════════════
// El atajo global de captura es de Sistema: sin la herramienta no se registra.
fn set_screenshot_hotkey_active(app: &AppHandle, active: bool) {
    use tauri_plugin_global_shortcut::GlobalShortcutExt;
    let _ = app.global_shortcut().unregister_all();
    if active {
        apply_screenshot_hotkey_at_startup(app);
    }
}

fn apply_screenshot_hotkey_at_startup(app: &AppHandle) {
    use tauri_plugin_global_shortcut::GlobalShortcutExt;
    if !user_tools::state(app).is_active("Sistema") {
        return;
    }
    let hotkey = tray::get_screenshot_hotkey(app);
    let gs = app.global_shortcut();
    if gs.register(hotkey.as_str()).is_err() {
        // El guardado puede haber quedado inválido (versión vieja,
        // edición a mano, etc.) -- se cae al default en vez de dejar el
        // atajo sin registrar en silencio.
        let _ = gs.register(tray::DEFAULT_SCREENSHOT_HOTKEY);
    }
}

#[tauri::command]
fn set_screenshot_hotkey(app: AppHandle, hotkey: String) -> Result<(), String> {
    use tauri_plugin_global_shortcut::GlobalShortcutExt;
    let gs = app.global_shortcut();
    let _ = gs.unregister_all();
    gs.register(hotkey.as_str())
        .map_err(|e| format!("No se pudo registrar ese atajo (¿ya lo usa otra app?): {e}"))?;
    tray::save_screenshot_hotkey(&app, &hotkey)?;
    Ok(())
}

// ══════════════════════════════════════════════════════
//  ENTRY POINT
// ══════════════════════════════════════════════════════

#[cfg_attr(mobile, tauri::mobile_entry_point)]
// La app se llamaba "Alejo Tools" (identifier com.alejo.tools). Al cambiar el
// identifier, Tauri y el WebView buscan sus datos en otra carpeta; esto mueve
// las carpetas viejas una sola vez, antes de que nada las lea.
fn migrate_legacy_app_dirs() {
    const OLD: &str = "com.alejo.tools";
    const NEW: &str = "com.alejo.atelier";
    let bases = [dirs::config_dir(), dirs::data_dir(), dirs::data_local_dir(), dirs::cache_dir()];
    for base in bases.into_iter().flatten() {
        let (old, new) = (base.join(OLD), base.join(NEW));
        if old.exists() && !new.exists() {
            let _ = std::fs::rename(&old, &new);
        }
    }
}

// El modo gráfico ("auto" o el elegido) se guarda en un archivo propio porque se
// lee antes de que arranque WebKit; ATELIER_GRAPHICS lo reemplaza.
fn graphics_mode_file() -> Option<PathBuf> {
    dirs::config_dir().map(|d| d.join("com.alejo.atelier").join("graphics_mode"))
}

#[tauri::command]
fn get_graphics_mode() -> String {
    graphics_mode_file()
        .and_then(|p| std::fs::read_to_string(p).ok())
        .map(|s| s.trim().to_string())
        .filter(|s| s == "safe" || s == "default" || s == "light")
        .unwrap_or_else(|| "auto".to_string())
}

#[tauri::command]
fn set_graphics_mode(mode: String) -> Result<(), String> {
    let path = graphics_mode_file().ok_or("No se encontró la carpeta de configuración")?;
    if let Some(dir) = path.parent() { std::fs::create_dir_all(dir).map_err(|e| e.to_string())?; }
    let mode = if mode == "safe" || mode == "default" || mode == "light" { mode } else { "auto".to_string() };
    std::fs::write(path, mode).map_err(|e| e.to_string())
}

// Equipo modesto: dos núcleos o menos, o 4 GB de memoria o menos.
#[cfg(target_os = "linux")]
fn is_modest_machine() -> bool {
    let cores = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4);
    let kb = std::fs::read_to_string("/proc/meminfo").ok().and_then(|m| {
        m.lines().find(|l| l.starts_with("MemTotal:"))
            .and_then(|l| l.split_whitespace().nth(1)?.parse::<u64>().ok())
    });
    cores <= 2 || kb.map_or(false, |k| k <= 4 * 1024 * 1024)
}

/// Linux con el dibujo ligero (sin DMA-BUF). Con WebKitGTK 2.54 y ese dibujo, una
/// ventana transparente deja de repintarse y queda invisible, así que en ese caso
/// la ventana principal se crea opaca (con esquinas rectas).
#[cfg(target_os = "linux")]
static LIGHT_RENDER: std::sync::OnceLock<bool> = std::sync::OnceLock::new();

// Con el controlador NVIDIA propietario en Wayland la ventana puede cerrarse sola
// («Error 71» al hablar con el compositor): se evita sin perder aceleración al
// desactivar su sincronización explícita. El modo seguro además pasa cada cuadro
// por memoria compartida.
//
// En un equipo modesto (modo ligero, que también es el automático ahí) se apaga
// el dibujo por DMA-BUF: el proceso web pasa de unos 260 MB a unos 110 MB y el
// procesador en reposo baja a la mitad. A cambio la ventana es opaca (ver
// LIGHT_RENDER). WEBKIT_DISABLE_COMPOSITING_MODE sigue sin servir. Una variable
// que ya esté definida se respeta.
#[cfg(target_os = "linux")]
fn apply_webkit_workarounds() {
    let mode = std::env::var("ATELIER_GRAPHICS").unwrap_or_else(|_| get_graphics_mode());
    let vars: &[&str] = match mode.as_str() {
        "safe" => &["__NV_DISABLE_EXPLICIT_SYNC", "WEBKIT_DMABUF_RENDERER_FORCE_SHM"],
        "default" => &[],
        "light" => &["WEBKIT_DISABLE_DMABUF_RENDERER"],
        _ if std::path::Path::new("/proc/driver/nvidia/version").exists() => {
            &["__NV_DISABLE_EXPLICIT_SYNC"]
        }
        _ if is_modest_machine() => &["WEBKIT_DISABLE_DMABUF_RENDERER"],
        _ => &[],
    };
    for var in vars {
        if std::env::var_os(var).is_none() {
            std::env::set_var(var, "1");
        }
    }
    let _ = LIGHT_RENDER.set(std::env::var("WEBKIT_DISABLE_DMABUF_RENDERER").as_deref() == Ok("1"));
}

/// ¿Se crea la ventana principal sin transparencia? En Linux: sin compositor la
/// transparencia sale como una caja negra, y con el dibujo ligero no se repinta.
#[cfg(target_os = "linux")]
fn window_should_be_opaque() -> bool {
    let composited = gtk::gdk::Screen::default().map(|s| s.is_composited()).unwrap_or(true);
    !composited || LIGHT_RENDER.get().copied().unwrap_or(false)
}

// ── Tamaño de la ventana principal ─────────────────────────────────────────
// Se recuerda el tamaño (y si estaba maximizada) entre sesiones. La posición
// no se guarda a propósito: en Wayland el compositor la decide y en varios
// monitores una posición vieja puede dejar la ventana fuera de pantalla.
static WIN_SAVE_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

fn window_state_path(app: &AppHandle) -> PathBuf {
    user_data_dir(app).join("window_state.json")
}

fn save_window_state(app: &AppHandle, win: &tauri::WebviewWindow) {
    let maximized = win.is_maximized().unwrap_or(false);
    let path = window_state_path(app);
    // Maximizada: se conserva el tamaño normal ya guardado.
    let (mut w, mut h) = (0u32, 0u32);
    if maximized {
        if let Some(v) = std::fs::read_to_string(&path).ok().and_then(|t| serde_json::from_str::<serde_json::Value>(&t).ok()) {
            w = v["width"].as_u64().unwrap_or(0) as u32;
            h = v["height"].as_u64().unwrap_or(0) as u32;
        }
    } else if win.is_minimized().unwrap_or(false) || !win.is_visible().unwrap_or(true) {
        return;
    } else if let Ok(size) = win.inner_size() {
        w = size.width;
        h = size.height;
    }
    if w < 200 || h < 200 { return; }
    let json = serde_json::json!({ "width": w, "height": h, "maximized": maximized });
    if let Some(dir) = path.parent() { let _ = std::fs::create_dir_all(dir); }
    let tmp = path.with_extension("json.tmp");
    if std::fs::write(&tmp, json.to_string()).is_ok() { let _ = std::fs::rename(&tmp, &path); }
}

/// Mínimo y tamaño inicial en píxeles físicos, sin pasar nunca del área de
/// trabajo: en una pantalla pequeña o muy escalada, el mínimo de diseño no cabe.
fn window_fit(saved: Option<(u32, u32)>, design: (f64, f64), min: (f64, f64), scale: f64, room: (u32, u32)) -> ((u32, u32), (u32, u32)) {
    let px = |v: f64, max: u32| ((v * scale).round() as u32).min(max);
    let min = (px(min.0, room.0), px(min.1, room.1));
    let (w, h) = saved.unwrap_or((px(design.0, room.0), px(design.1, room.1)));
    (min, (w.min(room.0).max(min.0), h.min(room.1).max(min.1)))
}

fn restore_window_state(app: &AppHandle, win: &tauri::WebviewWindow) {
    let v = std::fs::read_to_string(window_state_path(app)).ok()
        .and_then(|t| serde_json::from_str::<serde_json::Value>(&t).ok())
        .unwrap_or_default();
    let (w, h) = (v["width"].as_u64().unwrap_or(0) as u32, v["height"].as_u64().unwrap_or(0) as u32);
    let saved = (w >= 200 && h >= 200).then_some((w, h));
    // La pantalla puede haber cambiado desde la última vez.
    let monitor = win.current_monitor().ok().flatten()
        .or_else(|| win.primary_monitor().ok().flatten())
        .or_else(|| win.available_monitors().ok().and_then(|m| m.into_iter().next()));
    let conf = app.config().app.windows.iter().find(|w| w.label == "main");
    if let (Some(m), Some(c)) = (monitor, conf) {
        let room = m.work_area().size;
        if room.width >= 200 && room.height >= 200 {
            let (min, size) = window_fit(
                saved,
                (c.width, c.height),
                (c.min_width.unwrap_or(0.0), c.min_height.unwrap_or(0.0)),
                m.scale_factor(),
                (room.width, room.height),
            );
            let _ = win.set_min_size(Some(tauri::PhysicalSize::new(min.0, min.1)));
            let _ = win.set_size(tauri::PhysicalSize::new(size.0, size.1));
        }
    } else if let Some((w, h)) = saved {
        let _ = win.set_size(tauri::PhysicalSize::new(w, h));
    }
    if v["maximized"].as_bool().unwrap_or(false) {
        let _ = win.maximize();
    }
}

#[cfg(test)]
mod window_fit_tests {
    use super::window_fit;

    #[test]
    fn cabe_en_la_pantalla() {
        let (design, min) = ((900.0, 620.0), (700.0, 500.0));
        for (scale, room) in [(1.0, (1366, 728)), (1.0, (1024, 728)), (1.25, (1366, 728)), (1.5, (1280, 680)), (2.0, (1366, 728))] {
            for saved in [None, Some((3000, 1400)), Some((300, 250))] {
                let (m, s) = window_fit(saved, design, min, scale, room);
                assert!(m.0 <= room.0 && m.1 <= room.1 && s.0 <= room.0 && s.1 <= room.1, "{scale} {room:?} {saved:?}");
                assert!(s.0 >= m.0 && s.1 >= m.1);
            }
        }
        assert_eq!(window_fit(None, design, min, 1.0, (1920, 1040)), ((700, 500), (900, 620)));
        assert_eq!(window_fit(Some((1200, 800)), design, min, 1.0, (1920, 1040)).1, (1200, 800));
    }
}

fn schedule_window_state_save(app: &AppHandle, win: &tauri::WebviewWindow) {
    use std::sync::atomic::Ordering::SeqCst;
    let my = WIN_SAVE_SEQ.fetch_add(1, SeqCst) + 1;
    let (app, win) = (app.clone(), win.clone());
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(700)).await;
        if WIN_SAVE_SEQ.load(SeqCst) == my { save_window_state(&app, &win); }
    });
}

/// Los programas que lanza la app heredan este modo: si alguno no llega a arrancar (por
/// ejemplo al cancelarlo a medias), Windows no abre un aviso; la app ya recibe el error.
#[cfg(windows)]
fn quiet_child_errors() {
    #[link(name = "kernel32")]
    extern "system" {
        fn SetErrorMode(mode: u32) -> u32;
    }
    const SEM_FAILCRITICALERRORS: u32 = 0x0001;
    const SEM_NOGPFAULTERRORBOX: u32 = 0x0002;
    // SAFETY: solo cambia una marca del propio proceso.
    unsafe { SetErrorMode(SEM_FAILCRITICALERRORS | SEM_NOGPFAULTERRORBOX) };
}

pub fn run() {
    #[cfg(windows)]
    quiet_child_errors();
    #[cfg(windows)]
    systool::wait_for_previous_instance();
    #[cfg(target_os = "macos")]
    macos::extend_path();
    migrate_legacy_app_dirs();
    #[cfg(target_os = "linux")]
    apply_webkit_workarounds();


    tauri::Builder::default()
        // Una sola instancia: al abrir otra se muestra la ventana existente.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(win) = app.get_webview_window("main") {
                let _ = win.show();
                let _ = win.unminimize();
                let _ = win.set_focus();
            }
        }))
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        // Arranque con la sesión. El argumento es fijo; qué hacer al arrancar se
        // decide en setup() (tray::get_startup_mode).
        .plugin(tauri_plugin_autostart::Builder::new().args(["--autostart"]).build())
        // Atajo global de captura de pantalla.
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, _shortcut, event| {
                    if event.state() == tauri_plugin_global_shortcut::ShortcutState::Pressed {
                        let app2 = app.clone();
                        tauri::async_runtime::spawn(async move {
                            if let Err(e) = capture::cap_start_region_capture(app2.clone(), "screenshot".to_string()).await {
                                capture::report_failure(&app2, e);
                            }
                        });
                    }
                })
                .build(),
        )
        .setup(|app| {
            // La ventana principal se crea aquí, no desde la configuración, para
            // poder elegir si es transparente antes de que exista el webview.
            #[cfg(target_os = "linux")]
            let opaque = window_should_be_opaque();
            #[cfg(not(target_os = "linux"))]
            let opaque = false;
            let conf = app.config().app.windows.iter().find(|w| w.label == "main").cloned()
                .ok_or("falta la ventana main en tauri.conf.json")?;
            let mut builder = test_window(WebviewWindowBuilder::from_config(app.handle(), &conf)?);
            if opaque {
                // La interfaz lo lee para dejar las esquinas rectas.
                // Sin transparencia el webview se ve blanco hasta que pinta la página:
                // un fondo del color del tablero del tema en uso evita el destello.
                #[cfg(target_os = "linux")]
                let (r, g, b) = system_theme::startup_background(app.handle());
                #[cfg(not(target_os = "linux"))]
                let (r, g, b) = (14, 17, 22);
                builder = builder
                    .transparent(false)
                    .background_color(tauri::window::Color(r, g, b, 255))
                    .initialization_script("window.__ATELIER_OPAQUE__ = true;");
            }
            builder.build()?;
            migrate_user_state(app.handle());
            tray::load_close_mode(app.handle());
            // El ícono de bandeja existe desde el arranque hasta que el usuario
            // cierra la app.
            tray::create_tray(app.handle());
            tray::start_background_ticker(app.handle().clone());
            systool::start_keep_awake_ticker();
            apply_screenshot_hotkey_at_startup(app.handle());
            systool::migrate_legacy_disabled_startup_folder(app.handle());

            // Al arrancar con la sesión en segundo plano, la ventana empieza
            // oculta.
            let launched_via_autostart = std::env::args().any(|a| a == "--autostart");
            let start_hidden = launched_via_autostart && tray::get_startup_mode(app.handle()) == "background";

            // "Iniciar Sync también": solo al arrancar con el dispositivo.
            if launched_via_autostart
                && tray::get_autostart_sync(app.handle().clone())
                && user_tools::state(app.handle()).is_active("SyncManager")
            {
                let h = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    if syncthing::st_ensure_binary(h.clone()).await.is_ok() {
                        let _ = syncthing::st_start(h).await;
                    }
                });
            }

            if let Some(win) = app.get_webview_window("main") {
                disable_webview_autofill(&win);
                restore_window_state(app.handle(), &win);
                if start_hidden {
                    tray::ensure_tray(app.handle());
                } else {
                    let _ = win.show();
                    let _ = win.set_focus();
                }
                // Según la configuración, cerrar oculta la ventana en la
                // bandeja.
                let app_handle = app.handle().clone();
                let win_for_event = win.clone();
                win.on_window_event(move |event| {
                    #[cfg(windows)]
                    if matches!(event, tauri::WindowEvent::ThemeChanged(_) | tauri::WindowEvent::Focused(true)) {
                        system_theme::window_changed(&app_handle);
                    }
                    if let tauri::WindowEvent::Resized(_) = event {
                        schedule_window_state_save(&app_handle, &win_for_event);
                    }
                    if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                        save_window_state(&app_handle, &win_for_event);
                        // Una importación bajando canciones: se pregunta antes de cerrar.
                        if importer::import_active() {
                            api.prevent_close();
                            let _ = app_handle.emit("close-ask", "window");
                            return;
                        }
                        let sync_active = syncthing::is_running();
                        let timer_active = tray::is_timer_active();
                        let always_bg = tray::should_always_background();
                        if sync_active || timer_active || always_bg {
                            api.prevent_close();
                            let _ = win_for_event.hide();
                            tray::ensure_tray(&app_handle);
                            return;
                        }
                    }
                    // Las mini ventanas se cierran junto con la app.
                    if matches!(
                        event,
                        tauri::WindowEvent::CloseRequested { .. } | tauri::WindowEvent::Destroyed
                    ) {
                        close_all_mini_browsers();
                        systool::cleanup_on_exit(&app_handle);
                        capture::cleanup_on_exit(&app_handle);
                    }
                });
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            pick_save_path,
            user_themes::theme_install, user_themes::theme_list, user_themes::theme_file, user_themes::theme_remove,
            convert::convert_targets, convert::convert_formats, convert::convert_run, convert::convert_cancel,
            engines::engine_list, engines::engine_install,
            rename::rename_files, upscale::upscale_preview,
            pdfops::pdf_apply, pdfops::pdf_cancel, pdfops::pdf_temp_path, pdfops::pdf_session_clear,
            pdfops::pdf_export_text, pdfops::pdf_blank_pages, pdfops::pdf_extract_images,
            pdfops::pdf_split_smart, pdfops::pdf_blank, pdfops::pdf_ocr_languages,
            pdftools::pdf_info, pdftools::pdf_render, pdftools::pdf_assemble, pdftools::pdf_split,
            pdftools::pdf_images_to_pdf, pdftools::pdf_to_images,
            // herramientas
            list_tools,
            get_tool_style,
            get_tool_ui,
            i18n::set_ui_strings,
            get_tools_dir,
            get_user_data_dir,
            get_graphics_mode,
            set_graphics_mode,
            // ícono y color por herramienta
            tool_looks::set_tool_icon_file,
            tool_looks::set_tool_icon_name,
            tool_looks::set_tool_color,
            // archivos
            pick_paths,
            read_audio_file,
            fs_read_dir,
            fs_read_file,
            fs_write_file,
            fs_exists,
            fs_mkdir,
            fs_remove,
            // metadata (music metadata updater: motor Rust)
            genre_taxonomy::md_list_genres,
            genre_taxonomy::md_add_genre,
            genre_taxonomy::md_remove_genre,
            metadata::md_scan_folder,
            metadata::md_update_folder,
            metadata::md_read_tags,
            metadata::md_write_tags,
            metadata::md_get_cover,
            metadata::md_get_lyrics,
            metadata::md_rename_file,
            metadata::md_name_mismatches,
            metadata::md_backup_info,
            metadata::md_undo_last_update,
            metadata::md_apply_name_choice,
            metadata::md_update_single,
            metadata::md_check_swap,
            downloader::lib_match,
            importer::lib_parse,
            importer::lib_parse_text,
            importer::lib_lookup,
            importer::lib_write_lists,
            importer::import_set_active,
            downloader::lib_recover, downloader::dl_preview_url, downloader::dl_set_cookies,
            tray::app_quit, tray::app_hide_to_tray,
            metadata::md_album_cover,
            metadata::md_apply_swap,
            metadata::md_analyze_spectrum,
            metadata::md_clear_cache,
            metadata::md_clear_field_in_folder,
            metadata::find_lyrics_page,
            metadata::find_metadata_page,
            metadata::find_lyrics_page_all,
            metadata::find_metadata_page_all,
            metadata::find_cover_candidates,
            // downloader (audio downloader: motor Rust)
            downloader::dl_fetch_info,
            downloader::dl_cancel,
            downloader::dl_download,
            downloader::dl_move_file,
            downloader::dl_rename_file,
            downloader::dl_delete_file,
            downloader::dl_restore_file,
            downloader::dl_find_duplicate,
            downloader::dl_redownload_and_replace,
            downloader::dl_find_song_candidates,
            downloader::dl_search_suggestions,
            downloader::dl_get_stream_url,
            downloader::dl_default_music_dir,
            downloader::dl_default_downloads_dir,
            // explorador de canciones (recomendaciones: motor Rust)
            explorer::expl_get_recommendations,
            explorer::expl_get_library_facets,
            explorer::expl_blacklist_song,
            // letras sincronizadas (LRCLIB / NetEase)
            // syncthing (panel de sincronización de carpetas)
            syncthing::st_ensure_binary,
            syncthing::st_start,
            syncthing::st_stop,
            syncthing::st_status,
            syncthing::st_get_folders,
            syncthing::st_get_folder_status,
            syncthing::st_folder_completion,
            syncthing::st_add_folder,
            syncthing::st_remove_folder,
            syncthing::st_set_folder_paused,
            syncthing::st_update_folder,
            syncthing::st_pending_folders,
            syncthing::st_accept_pending_folder,
            syncthing::st_dismiss_pending_folder,
            syncthing::st_get_devices,
            syncthing::st_add_device,
            syncthing::st_remove_device,
            syncthing::st_share_folder,
            syncthing::st_connections,
            syncthing::st_qr_svg,
            syncthing::st_device_id_offline,
            syncthing::st_get_folder_icons,
            syncthing::st_set_folder_icon,
            syncthing::st_list_conflicts,
            syncthing::st_resolve_conflict,
            syncthing::st_find_duplicate_files,
            // kde connect
            kdeconnect::kc_binary_installed,
            kdeconnect::kc_install_info,
            kdeconnect::kc_install,
            kdeconnect::kc_my_id,
            kdeconnect::kc_list_devices,
            kdeconnect::kc_refresh,
            kdeconnect::kc_pair,
            kdeconnect::kc_unpair,
            kdeconnect::kc_ring,
            kdeconnect::kc_lock,
            kdeconnect::kc_unlock,
            kdeconnect::kc_send_clipboard,
            kdeconnect::kc_ping,
            kdeconnect::kc_share_text,
            kdeconnect::kc_share_file,
            kdeconnect::kc_send_sms,
            kdeconnect::kc_list_notifications,
            kdeconnect::kc_status,
            kdeconnect::kc_connect,
            // sistema (monitor de recursos, brillo, suspender pantallas,
            // filtros de color, mantener despierta, buscar drivers -- ver
            // systool.rs)
            systool::sys_snapshot,
            systool::sys_list_monitors,
            systool::sys_set_brightness,
            systool::sys_suspend_screens,
            systool::sys_dismiss_suspend,
            systool::sys_set_color_mode,
            systool::sys_get_color_mode,
            systool::sys_set_keep_awake,
            systool::sys_get_keep_awake,
            systool::sys_search_driver_updates,
            systool::sys_install_driver_update,
            systool::sys_open_windows_update,
            linux_updates::sys_linux_updates_info,
            linux_updates::sys_linux_updates_check,
            linux_updates::sys_linux_updates_run,
            systool::sys_is_elevated,
            systool::sys_restart_elevated,
            systool::sys_program_icon,
            systool::sys_specs_text,
            systool::sys_list_processes,
            systool::sys_disk_activity,
            systool::sys_kill_process,
            systool::sys_scan_temp,
            systool::sys_clean_temp,
            systool::sys_list_startup_apps,
            systool::sys_set_startup_app_enabled,
            systool::sys_health_check,
            systool::sys_take_pending_tab,
            systool::sys_list_installed_programs,
            systool::sys_launch_uninstaller,
            systool::sys_find_leftovers,
            systool::sys_delete_leftover,
            systool::sys_schedule_shutdown,
            systool::sys_cancel_shutdown,
            systool::sys_scheduled_shutdown,
            systool::sys_open_dead_pixel_fixer,
            systool::sys_revert_all,
            systool::sys_gpu_per_process,
            systool::sys_process_file_hash,
            systool::sys_open_file_location,
            capture::cap_list_windows,
            capture::cap_start_region_capture,
            capture::cap_finish_region_capture,
            capture::cap_cancel,
            #[cfg(not(windows))]
            capture::cap_pick_screen_color,
            tray::get_screenshot_hotkey_cmd,
            set_screenshot_hotkey,
            // llaves de API compartidas (Settings)
            api_keys::get_api_keys,
            api_keys::set_api_keys,
            open_url,
            open_mini_browser,
            open_mini_browser_many,
            dev_key,
            toggle_fullscreen,
            tray::reloj_set_active,
            tray::set_close_mode,
            system_theme::system_colors,
            system_theme::window_look_save,
            tray::get_close_mode,
            tray::get_startup_mode_cmd,
            tray::set_startup_mode,
            tray::get_autostart_enabled,
            tray::set_autostart_enabled,
            tray::get_autostart_sync,
            tray::set_autostart_sync,
            // ventana
            minimize_window,
            maximize_window,
            window_fills_screen,
            user_tools::custom_tool_create,
            user_tools::custom_tool_inspect,
            user_tools::custom_tool_import,
            user_tools::custom_tool_read,
            user_tools::custom_tool_save,
            user_tools::custom_tool_delete,
            user_tools::custom_tools_dir,
            user_tools::custom_tools_guide,
            user_tools::custom_tool_load_data,
            user_tools::custom_tool_save_data,
            user_tools::tool_set_enabled,
            user_tools::tool_script_run,
            user_tools::tool_deps_install,
            close_window,
            start_dragging,
            set_always_on_top,
            start_resizing,
            // misc
            check_update,
            install_update,
        ])
        .build(tauri::generate_context!())
        .expect("error while running tauri application")
        .run(|_app, _event| {
            // Nada sigue corriendo ni queda a medias al salir, y las copias
            // temporales de PDF (sin cifrar) no se quedan en el disco.
            if let tauri::RunEvent::Exit = _event {
                convert::cancel_all(std::time::Duration::from_secs(3));
                downloader::stop_all_on_exit();
                pdfops::clear_on_exit(_app);
            }
            // Con la ventana oculta, el icono del Dock la vuelve a mostrar.
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Reopen { .. } = _event {
                if let Some(win) = _app.get_webview_window("main") {
                    let _ = win.show();
                    let _ = win.unminimize();
                    let _ = win.set_focus();
                }
            }
        });
}
#[cfg(test)]
mod regex_sanity {
    /// Las expresiones regulares viven en `Lazy` y solo se compilan al usarlas:
    /// una inválida hace entrar en pánico la primera vez que se necesita (en
    /// producción, un comando que nunca responde). Este test compila todos los
    /// literales `Regex::new(...)` del código fuente.
    #[test]
    fn every_regex_literal_compiles() {
        let sources = [
            ("downloader.rs", include_str!("downloader.rs")),
            ("explorer.rs", include_str!("explorer.rs")),
            ("metadata.rs", include_str!("metadata.rs")),
            ("kdeconnect.rs", include_str!("kdeconnect.rs")),
            ("genre_taxonomy.rs", include_str!("genre_taxonomy.rs")),
            ("syncthing.rs", include_str!("syncthing.rs")),
            ("systool.rs", include_str!("systool.rs")),
            ("linux_updates.rs", include_str!("linux_updates.rs")),
        ];
        let mut checked = 0;
        // r"…" y r#"…"#: el literal termina en comillas seguidas de tantas # como abrió.
        for hashes in ["", "#", "##"] {
            let finder = regex::Regex::new(&format!(
                r#"(?s)Regex::new\(\s*r{h}"(.*?)"{h}\s*\)"#,
                h = hashes
            ))
            .unwrap();
            for (name, src) in sources {
                for cap in finder.captures_iter(src) {
                    let pat = &cap[1];
                    if let Err(e) = regex::Regex::new(pat) {
                        panic!("regex inválida en {name}: {pat}\n{e}");
                    }
                    checked += 1;
                }
            }
        }
        assert!(checked > 20, "el test no encontró las regex ({checked})");
    }
}

#[cfg(all(test, unix))]
mod write_tests {
    use super::write_atomic;
    use std::os::unix::fs::PermissionsExt;

    #[test]
    fn replaces_content_keeping_links_and_permissions() {
        let dir = std::env::temp_dir().join(format!("atelier-write-{}", std::process::id()));
        let target = dir.join("sub/doc.json");
        write_atomic(&target, b"uno").unwrap();
        std::fs::set_permissions(&target, std::fs::Permissions::from_mode(0o600)).unwrap();
        let link = dir.join("enlace.json");
        std::os::unix::fs::symlink(&target, &link).unwrap();

        write_atomic(&link, b"dos").unwrap();

        assert_eq!(std::fs::read(&target).unwrap(), b"dos");
        assert!(std::fs::symlink_metadata(&link).unwrap().file_type().is_symlink());
        assert_eq!(std::fs::metadata(&target).unwrap().permissions().mode() & 0o777, 0o600);
        assert_eq!(std::fs::read_dir(dir.join("sub")).unwrap().count(), 1);
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
