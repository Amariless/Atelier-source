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
mod capture;

/// Contador para darle un label único a cada mini-ventana de búsqueda que
/// se abre (ver open_mini_browser): Tauri exige labels únicos por ventana.
static MINI_BROWSER_COUNTER: AtomicU32 = AtomicU32::new(0);

/// Última posición/tamaño usada por una mini-ventana de búsqueda: se
/// reaplica la próxima vez que se abre una (general #6).
static MINI_BROWSER_BOUNDS: std::sync::Mutex<Option<(i32, i32, u32, u32)>> = std::sync::Mutex::new(None);

/// NUEVO (punto 1 del usuario): solo puede existir UNA mini-ventana a la
/// vez -- abrir algo nuevo reutiliza (navega) la que ya está abierta en vez
/// de apilar ventanas nuevas. Se limpia sola cuando esa ventana se cierra
/// (a mano, con su botón nativo), para que la siguiente búsqueda sepa que
/// tiene que crear una ventana nueva en vez de intentar reusar una que ya
/// no existe.
// FIX (pedido del usuario -- varias ventanas de búsqueda a la vez, ver
// open_mini_browsers_impl más abajo): antes era una sola ventana opcional
// -- ahora es una lista, una por fuente abierta a la vez.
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
    // NUEVO (auditoría: bug real encontrado): este campo faltaba por
    // completo. tool.json de DescargarMusica/MusicMetadataUpdater/Reloj ya
    // declaraba "persistent": true desde antes, pero list_tools() nunca lo
    // leía ni lo incluía en el ToolInfo enviado al JS -- por lo tanto
    // `tool.persistent` en main.js SIEMPRE era `undefined` (falsy) para
    // estas tres herramientas, sin importar lo que dijera su tool.json.
    // Consecuencia real: cada vez que se cambiaba de herramienta y se
    // volvía, main.js las trataba como NO persistentes y las destruía /
    // volvía a montar desde cero (ver selectTool() en main.js), perdiendo
    // cualquier estado en memoria (resultados de espectro, escaneo activo,
    // descargas en curso de Audio Downloader, temporizador de Reloj, etc.)
    // Esto también es la causa raíz de que el botón "Analizar espectro de
    // audio" pareciera "romperse" al cambiar de herramienta y volver: no es
    // un problema de Python (esa función siempre fue 100% Rust), sino que
    // toda la herramienta se recreaba de cero, reseteando el estado de JS.
    pub persistent:  bool,
    // NUEVO (general #3): ícono propio subido por el usuario (ruta absoluta
    // a un archivo en la carpeta de config de la app) -- si está presente,
    // el sidebar muestra esta imagen en vez del emoji de "icon". None =
    // sigue usando el emoji de siempre, comportamiento idéntico a antes.
    pub custom_icon: Option<String>,
}

// ══════════════════════════════════════════════════════
//  ÍCONOS PERSONALIZADOS POR HERRAMIENTA (general #3)
// ══════════════════════════════════════════════════════
// Guardado aparte de tool.json (que vive dentro del proyecto/instalación y
// se pisa en cada actualización) -- mismo patrón que api_keys.rs: un JSON
// en la carpeta de config del usuario, por fuera de todo lo que "Compilar y
// actualizar" reescribe.
fn tool_icons_map_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join("tool_icons.json"))
}

fn read_tool_icons_map(app: &AppHandle) -> HashMap<String, String> {
    let Ok(path) = tool_icons_map_path(app) else { return HashMap::new() };
    if !path.exists() {
        return HashMap::new();
    }
    std::fs::read_to_string(&path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

#[tauri::command]
fn get_tool_icon_overrides(app: AppHandle) -> HashMap<String, String> {
    read_tool_icons_map(&app)
}

#[tauri::command]
fn set_tool_icon(app: AppHandle, tool_id: String, source_path: String) -> Result<String, String> {
    let src = PathBuf::from(&source_path);
    if !src.exists() {
        return Err("El archivo elegido ya no existe".to_string());
    }
    let ext = src
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("png")
        .to_lowercase();
    let dir = app
        .path()
        .app_config_dir()
        .map_err(|e| e.to_string())?
        .join("tool_icons");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    // NUEVO: sufijo con la hora para que el navegador nunca sirva una copia
    // en caché de un ícono viejo con el mismo nombre de archivo al
    // reemplazarlo.
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let dest = dir.join(format!("{tool_id}-{stamp}.{ext}"));
    std::fs::copy(&src, &dest).map_err(|e| format!("No se pudo copiar la imagen: {e}"))?;

    let mut map = read_tool_icons_map(&app);
    if let Some(old) = map.get(&tool_id) {
        let _ = std::fs::remove_file(old);
    }
    let dest_str = dest.to_string_lossy().to_string();
    map.insert(tool_id, dest_str.clone());
    let path = tool_icons_map_path(&app)?;
    let s = serde_json::to_string_pretty(&map).map_err(|e| e.to_string())?;
    std::fs::write(&path, s).map_err(|e| e.to_string())?;
    Ok(dest_str)
}

#[tauri::command]
fn remove_tool_icon(app: AppHandle, tool_id: String) -> Result<(), String> {
    let mut map = read_tool_icons_map(&app);
    if let Some(old) = map.remove(&tool_id) {
        let _ = std::fs::remove_file(old);
    }
    let path = tool_icons_map_path(&app)?;
    let s = serde_json::to_string_pretty(&map).map_err(|e| e.to_string())?;
    std::fs::write(&path, s).map_err(|e| e.to_string())
}

// ══════════════════════════════════════════════════════
//  HELPERS
// ══════════════════════════════════════════════════════

// NUEVO (KDE Connect empaquetado): pub(crate) -- kdeconnect.rs (y en el
// futuro syncthing.rs) necesitan resolver esta misma ruta para encontrar
// sus binarios vendorizados en tools/<Herramienta>/vendor/, sin duplicar
// la lógica de dev vs. release aquí.
//
// FIX (Linux -- "no tiene ninguna herramienta cuando la abro, a pesar de
// tener la carpeta de tools" + "le faltan los iconos de la barra de
// título"): app.path().resource_dir() de Tauri NO es "la carpeta de al
// lado del ejecutable" en Linux salvo en casos muy puntuales (corriendo
// desde target/debug|release durante desarrollo, o adentro de un
// AppImage) -- para cualquier otro caso (justo el nuestro: copiaste el
// .exe -- perdón, el binario -- + tools/ + resources/ juntos a mano a
// donde quisiste, portable, como hace Instalar_Atelier.sh, MISMO
// espíritu que la instalación de Windows) cae directo a un fijo
// "/usr/lib/atelier" -- la ruta que usaría un paquete .deb/.rpm de
// verdad instalado por el gestor de paquetes del sistema, que aquí nunca
// existió. Esa ruta no existe, tools_dir() apuntaba a
// "/usr/lib/atelier/tools" (que tampoco existe) y list_tools() (junto
// con get_themes_css -- de ahí los íconos de la barra de título rotos
// también, es el mismo themes.css que vive en tools/Settings/) se
// quedaban sin nada que leer, en silencio. En Windows el mismo
// resource_dir() SIEMPRE devuelve la carpeta del propio .exe sin importar
// cómo llegó ahí (por eso ahí "simplemente andaba") -- para tratar Linux
// igual (portable, al lado del binario) se resuelve directo desde
// std::env::current_exe() en vez de confiar en resource_dir().
//
// FIX (AppImage -- "abre con Sin herramientas"): adentro del AppImage el
// binario vive en usr/bin/ y Tauri empaqueta tools/ en usr/lib/<app>/tools,
// así que al lado del ejecutable no hay nada. Si ahí no está, se usa
// resource_dir(), que en el AppImage (y en un .deb) sí apunta a esa carpeta.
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

// Copia a la carpeta de datos lo que antes se guardaba dentro de tools/
// (solo lo que falte; los originales no se borran). Se ejecuta en cada
// arranque y es barato: si todo está ya copiado no hace nada.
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

#[tauri::command]
fn list_tools(app: AppHandle) -> Vec<ToolInfo> {
    let dir = tools_dir(&app);
    let mut tools = Vec::new();
    let icon_overrides = read_tool_icons_map(&app);

    let entries = match std::fs::read_dir(&dir) {
        Ok(e)  => e,
        Err(_) => return tools,
    };

    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_dir() { continue; }

        let tool_json = path.join("tool.json");
        if !tool_json.exists() { continue; }

        let json_str = match std::fs::read_to_string(&tool_json) {
            Ok(s)  => s,
            Err(_) => continue,
        };
        let json: serde_json::Value = match serde_json::from_str(&json_str) {
            Ok(v)  => v,
            Err(_) => continue,
        };

        let id = path.file_name().unwrap_or_default().to_string_lossy().to_string();
        let custom_icon = icon_overrides.get(&id).cloned();

        tools.push(ToolInfo {
            custom_icon,
            id,
            name:        json["name"].as_str().unwrap_or("Sin nombre").to_string(),
            icon:        json["icon"].as_str().unwrap_or("🔧").to_string(),
            description: json["description"].as_str().unwrap_or("").to_string(),
            input:       json["input"].as_str().unwrap_or("text").to_string(),
            has_style:   path.join("style.css").exists(),
            has_ui:      path.join("ui.js").exists(),
            ui:          json.get("ui").cloned(),
            // NUEVO: ahora sí se lee de tool.json. Default false si no está
            // presente (comportamiento anterior para herramientas que nunca
            // lo declararon).
            persistent:  json["persistent"].as_bool().unwrap_or(false),
        });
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
    let path = tools_dir(&app).join(&tool_id).join("style.css");
    std::fs::read_to_string(path).unwrap_or_default()
}

#[tauri::command]
fn get_tool_ui(app: AppHandle, tool_id: String) -> String {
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

    // Scripts principales en orden fijo. ui-explorer.js/ui-shell.js
    // (NUEVO): fusión de Audio Downloader + Explorador de Canciones en una
    // sola herramienta con pestañas -- si el archivo no existe (cualquier
    // otra herramienta) simplemente no se agrega nada, igual que ya pasa
    // con engine.js hoy.
    // NUEVO (Generador de GDD -- pestañas de más documentos de diseño):
    // guion/guion-literario/diseno-sonoro/storyboard.js son opcionales
    // (como todo lo de esta lista) -- cada documento nuevo vive en su
    // propio archivo en vez de amontonar todo en ui.js, que ya era grande
    // de por sí. Se cargan DESPUÉS de ui.js porque cada uno registra su
    // propio módulo dentro de window.GDD_DOCS (definido en ui.js).
    for name in [
        "engine.js", "ui.js", "ui-explorer.js", "ui-shell.js",
        "guion.js", "guion-literario.js", "diseno-sonoro.js", "storyboard.js",
    ] {
        let path = dir.join(name);
        if path.exists() {
            if let Ok(s) = std::fs::read_to_string(&path) {
                out.push_str(&s);
                out.push('\n');
            }
        }
    }

    // Scripts de skins: .js sueltos directamente en Skin/
    // Estructura esperada: tools/<tool>/Skin/<skin-name>.js
    //                      tools/<tool>/Skin/<SkinName>/archivos/*.bmp
    let skin_dir = dir.join("Skin");
    if skin_dir.is_dir() {
        let mut skin_scripts: Vec<std::path::PathBuf> = std::fs::read_dir(&skin_dir)
            .into_iter()
            .flatten()
            .flatten()
            .map(|e| e.path())
            .filter(|p| p.is_file() && p.extension().map(|e| e == "js").unwrap_or(false))
            .collect();
        skin_scripts.sort();
        for path in skin_scripts {
            if let Ok(s) = std::fs::read_to_string(&path) {
                out.push_str(&s);
                out.push('\n');
            }
        }
    }

    out
}

/// Lee themes.css desde la carpeta Settings.
/// Los iconos SVG ya están pre-computados como data URIs en el CSS.
#[tauri::command]
fn get_themes_css(app: AppHandle) -> String {
    let dir = tools_dir(&app);
    for name in ["Settings", "settings"] {
        let path = dir.join(name).join("themes.css");
        if path.exists() {
            return std::fs::read_to_string(path).unwrap_or_default();
        }
    }
    String::new()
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

#[tauri::command]
fn pick_paths(folder: bool, multiple: bool, mode: Option<String>) -> Vec<String> {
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
                "Archivos comprimibles",
                &["jpg","jpeg","png","webp","bmp","tiff","tif",
                  "mp3","wav","flac","ogg","aac","m4a",
                  "mp4","avi","mov","mkv","webm",
                  "pdf","txt","md","json","csv","xml","html","log"],
            );
        }
        "any" => {}
        // NUEVO (general #3): selector de archivo para el ícono personalizado
        // de una herramienta -- acepta .ico además de los formatos de imagen
        // comunes.
        "icon" => {
            dialog = dialog.add_filter("Íconos e imágenes", &["ico","png","jpg","jpeg","webp","svg","bmp"]);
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

#[derive(Serialize)]
struct FileRangeResult {
    #[serde(rename = "dataB64")]
    data_b64: String,
    #[serde(rename = "fileSize")]
    file_size: u64,
}

#[tauri::command]
fn fs_read_file_range(path: String, offset: u64, length: u64) -> Result<FileRangeResult, String> {
    use std::io::{Read, Seek, SeekFrom};
    use base64::Engine as _;

    let mut file = std::fs::File::open(&path)
        .map_err(|e| format!("No se pudo abrir {path}: {e}"))?;
    let file_size = file
        .metadata()
        .map_err(|e| format!("No se pudo leer metadata de {path}: {e}"))?
        .len();

    if offset >= file_size {
        return Ok(FileRangeResult { data_b64: String::new(), file_size });
    }

    file.seek(SeekFrom::Start(offset))
        .map_err(|e| format!("No se pudo posicionar en {path}: {e}"))?;

    let remaining = file_size - offset;
    let to_read = if length == 0 { remaining } else { length.min(remaining) };

    let mut buf = vec![0u8; to_read as usize];
    file.read_exact(&mut buf)
        .map_err(|e| format!("No se pudo leer rango de {path}: {e}"))?;

    let data_b64 = base64::engine::general_purpose::STANDARD.encode(&buf);
    Ok(FileRangeResult { data_b64, file_size })
}

#[tauri::command]
fn fs_write_file(path: String, data: Vec<u8>) -> Result<(), String> {
    if let Some(parent) = std::path::Path::new(&path).parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    std::fs::write(&path, data).map_err(|e| format!("No se pudo escribir {path}: {e}"))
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
//  VENTANA: controles y skin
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
async fn close_window(window: tauri::Window) -> Result<(), String> {
    window.close().map_err(|e| e.to_string())
}

#[tauri::command]
async fn start_dragging(window: tauri::Window) -> Result<(), String> {
    window.start_dragging().map_err(|e| e.to_string())
}

// NUEVO (pedido del usuario -- "Arreglar píxeles muertos": "que la caja
// esté siempre por encima de todo"): genérico, igual que start_dragging de
// arriba -- resuelve solo la ventana que lo invoca. Se reafirma cada
// pocos segundos desde deadpixel.html en vez de confiar en pedirlo una
// sola vez al crear la ventana -- algunos gestores de ventanas de Linux
// (KWin incluido) pueden "bajar" un always-on-top existente apenas otra
// ventana pide el foco o su propio always-on-top, así que reafirmarlo
// periódicamente es lo que de verdad lo mantiene ganando ese empate.
#[tauri::command]
async fn set_always_on_top(window: tauri::Window, on: bool) -> Result<(), String> {
    window.set_always_on_top(on).map_err(|e| e.to_string())
}

// NUEVO (bug reportado -- "no aparece el cursor de cambiar tamaño al pasar
// el mouse por los bordes de la ventana, solo después de hacer clic en la
// esquina"): esto pasa porque decorations:false le saca a GTK toda la
// lógica nativa de "zona sensible" en el borde (la que en una ventana CON
// decoraciones muestra el cursor de redimensionar solo con pasar el mouse
// cerca del borde) -- clickear medio a ciegas en la esquina puede llegar a
// funcionar por pura suerte de coordenadas, pero no hay ningún cursor que
// avise antes. La solución (igual que start_dragging de arriba, mismo
// patrón) es manejarlo a mano: franjas invisibles en cada borde/esquina
// (ver #app-resize-zones en index.html/styles.css) con el cursor CSS
// correcto puesto A PROPÓSITO, que en mousedown piden al propio window
// manager que tome la redimensión desde ahí.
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

#[tauri::command]
async fn set_ignore_cursor_events(
    window: tauri::Window,
    ignore: bool,
) -> Result<(), String> {
    window.set_ignore_cursor_events(ignore).map_err(|e| e.to_string())
}

#[tauri::command]
async fn set_window_bounds(
    window: tauri::Window,
    x: i32,
    y: i32,
    width: u32,
    height: u32,
) -> Result<(), String> {
    use tauri::LogicalPosition;
    use tauri::LogicalSize;
    window.set_position(LogicalPosition::new(x, y))
        .map_err(|e| format!("set_position: {e}"))?;
    window.set_size(LogicalSize::new(width, height))
        .map_err(|e| format!("set_size: {e}"))?;
    Ok(())
}

#[tauri::command]
fn get_monitor_size(window: tauri::Window) -> Result<(u32, u32), String> {
    let monitor = window.current_monitor()
        .map_err(|e| e.to_string())?
        .ok_or("No se encontró monitor")?;
    let size = monitor.size();
    let sf   = monitor.scale_factor();
    Ok((
        (size.width  as f64 / sf) as u32,
        (size.height as f64 / sf) as u32,
    ))
}

// ══════════════════════════════════════════════════════
//  ACTUALIZACIONES
// ══════════════════════════════════════════════════════
// Compara la versión de esta build con la última release publicada en
// Amariless/Atelier-releases (latest.json firmado, ver tauri.conf.json).
// No mira ninguna carpeta local.

#[derive(Serialize)]
struct UpdateInfo {
    current: String,
    available: bool,
    version: Option<String>,
    notes: Option<String>,
    can_install: bool,
}

// En Linux el updater solo sabe reemplazar un AppImage en ejecución.
fn can_self_install() -> bool {
    #[cfg(target_os = "linux")]
    { std::env::var_os("APPIMAGE").is_some() }
    #[cfg(not(target_os = "linux"))]
    { true }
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
    Ok(UpdateInfo {
        current: app.package_info().version.to_string(),
        available: update.is_some(),
        version: update.as_ref().map(|u| u.version.clone()),
        notes: update.as_ref().and_then(|u| u.body.clone()),
        can_install: can_self_install(),
    })
}

#[tauri::command]
async fn install_update(app: AppHandle) -> Result<(), String> {
    use tauri_plugin_updater::UpdaterExt;
    if !can_self_install() {
        return Err("Esta instalación no es un AppImage: baja la versión nueva desde la página de descargas".to_string());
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

// FIX (compatibilidad Linux): antes invocaba "explorer" directo -- ese
// binario ni existe en Linux (el explorador de archivos del sistema varía
// por distro/entorno de escritorio: Nautilus, Dolphin, Thunar, etc.). El
// crate "open" (ya usado aquí abajo para open_url) ya sabe resolver el
// abridor correcto por SO para una carpeta -- xdg-open en Linux, explorer
// en Windows, Finder en macOS -- sin tener que elegir un binario a mano.
#[tauri::command]
fn open_tools_folder(app: AppHandle) -> Result<(), String> {
    let path = tools_dir(&app);
    open::that(path).map_err(|e| e.to_string())
}

#[tauri::command]
fn open_url(url: String) -> Result<(), String> {
    open::that(url).map_err(|e| e.to_string())
}

// ══════════════════════════════════════════════════════════════════════════
//  AUTOCOMPLETADO DE WEBVIEW2 (general #1)
// ══════════════════════════════════════════════════════════════════════════
// FIX: el truco de HTML en main.js (autocomplete="new-password" + quitar
// "name" de cada <input>) no alcanza -- WebView2 sigue mostrando su propio
// dropdown con "valores escritos antes" para inputs que conservan un "id"
// estable (necesario para que el resto del JS de cada herramienta los siga
// encontrando). No hay forma de apagar esto de forma confiable solo con
// HTML/JS -- hay que apagarlo a nivel del motor, vía la API nativa de
// WebView2 (ICoreWebView2Profile6), tanto para la ventana principal como
// para cada mini-ventana de búsqueda que se abre (ver open_mini_browser).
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

// NUEVO (escáner #2): la mini-ventana de búsqueda (letras/portada/info)
// abre sitios de terceros que suelen venir cargados de publicidad y
// "también te puede interesar" -- al seleccionar/copiar la letra, todo eso
// terminaba pegado en el medio del texto. Dos cosas, inyectadas en CADA
// carga de página de esta ventana (persiste a través de .navigate(), no
// solo la primera carga):
//   1. Oculta con CSS los patrones de publicidad/pop-ups MÁS conocidos --
//      a propósito una lista chica y concreta (dominios/nombres reales de
//      ad networks), no "cualquier clase que contenga la palabra ad" --
//      eso rompería media página por accidente (ej. "header", "gradient",
//      "loader" contienen "ad" como substring).
//   2. Agrega un botón flotante "Copiar texto limpio" que, en vez de
//      confiar en que el usuario seleccione a mano y evite los anuncios,
//      busca el bloque de texto más probable (primero patrones típicos de
//      sitios de letras -- Genius usa data-lyrics-container, AZLyrics
//      #lyrics-body-text, etc. -- si no encuentra nada así, el bloque con
//      más texto y menos links de la página) y copia SOLO eso al
//      portapapeles.
const MINI_BROWSER_INIT_SCRIPT: &str = r#"
(function() {
  if (window.__alejoMiniBrowserInit) return;
  window.__alejoMiniBrowserInit = true;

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
      btn.textContent = ok ? 'Copiado ✓' : 'No se pudo copiar';
      setTimeout(function () { btn.textContent = orig; }, 1500);
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () { mark(true); }).catch(function () { mark(fallbackCopy(text)); });
    } else {
      mark(fallbackCopy(text));
    }
  }

  function addCopyButton() {
    if (document.getElementById('__alejo_copy_btn')) return;
    if (!document.body) return;
    var btn = document.createElement('button');
    btn.id = '__alejo_copy_btn';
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

// NUEVO (reconstrucción completa, 2da vuelta): abre una ventanita propia de
// la app apuntando a una URL externa (letra, info de MusicBrainz/Wikipedia/
// Google/etc.) en vez de mandar al navegador del sistema: así se siente
// parte de la app y no interrumpe lo que el usuario tenga abierto afuera.
//
// El usuario pidió olvidarse por completo de cualquier sistema de "cerrarla
// sola" (esa lógica causó varios bugs en rondas anteriores, incluyendo
// tumbar la app entera). Ahora es mucho más simple: NO existe ningún cierre
// automático. En cambio, solo puede haber UNA mini-ventana abierta a la
// vez -- pedir una nueva simplemente navega/reemplaza el contenido de la
// que ya está, en vez de apilar ventanas o cerrar nada. El usuario cierra
// la ventana cuando quiere con su botón nativo (X) de siempre.
//
// Tampoco se le aplica disable_webview_autofill (manipulación insegura de
// COM de WebView2) -- esta ventana es de solo lectura (páginas de
// información/letras, sin formularios que autocompletar), así que ese hack
// nunca hizo falta aquí y era la causa real de que cerrar esta ventana
// pudiera tumbar el proceso de WebView2 COMPARTIDO por toda la app.
// NUEVO (pedido del usuario -- "permite que en ese mini navegador, abrir
// varias pestañas, pero que se sobreescriba todo igual al darle a un
// metadata nuevo, no que se acumulen"): pestañas DE VERDAD (varios
// webviews dentro de UNA sola ventana) necesitan la API "unstable" de
// Tauri y manejar a mano el tamaño/posición de cada webview hijo -- justo
// el tipo de complejidad que, en una vuelta anterior de este mismo
// código, terminó tumbando la app entera (ver el comentario grande de
// arriba sobre por qué se sacó todo sistema de "cerrarla sola"). En vez
// de eso: varias VENTANAS nativas separadas, una por fuente -- se pueden
// mover/comparar lado a lado como pestañas, pero sin ningún webview
// compartido ni estado nuevo que gestionar a mano. "No acumular" se
// resuelve cerrando TODAS las ventanas de una búsqueda anterior antes de
// abrir las de la nueva.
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
    // Cierra TODAS las de la búsqueda anterior antes de abrir las nuevas --
    // esto es lo que evita que se acumulen ventanas de búsquedas distintas.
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

        let win = match WebviewWindowBuilder::new(app, label, WebviewUrl::External(parsed))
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

        // Guarda posición/tamaño cada vez que se mueve o redimensiona
        // (general #6) -- con varias ventanas abiertas esto sencillamente
        // recuerda la de la que se movió/redimensionó por última vez, que
        // sigue siendo un punto de partida razonable para la próxima
        // búsqueda. Al cerrar (a mano o por una búsqueda nueva) se saca
        // sola de la lista, nunca toca las demás.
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

// NUEVO (pedido del usuario -- "que siempre busque en Google" + "abrir
// varias pestañas"): esta es la entrada real de "abrir TODAS las fuentes
// encontradas de una" -- ver openAlternateSource en ui.js (doble/triple
// clic sobre un metadato). Mismo cierre-de-todo-lo-anterior que la de
// una sola URL, arriba.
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

// NUEVO (general #3): F5/F12 se manejan desde main.js (recargar / abrir
// inspector). Abrir el inspector en sí solo se puede hacer desde el lado
// de Rust: requiere el feature "devtools" habilitado en Cargo.toml.
#[tauri::command]
fn toggle_devtools(webview_window: tauri::WebviewWindow) -> Result<(), String> {
    if webview_window.is_devtools_open() {
        webview_window.close_devtools();
    } else {
        webview_window.open_devtools();
    }
    Ok(())
}

// NUEVO (Apariencia): pantalla completa nativa (F11 y el botón de modo
// inmersivo junto al encabezado de la herramienta) -- ver fullscreen.rs
// para el por qué de no usar window.setFullscreen() de Tauri directo.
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

// FIX (auditoría -- fullscreen.rs pasó de un único estado global a uno por
// ventana, ver el comentario grande ahí): este comando ahora también
// necesita saber DE QUÉ ventana, así que toma `window` igual que
// toggle_fullscreen -- nadie en el frontend lo llama todavía (comando
// quedó sin uso desde que se agregó), así que cambiarle la firma no rompe
// nada existente.
#[tauri::command]
fn is_fullscreen_state(window: tauri::WebviewWindow) -> bool {
    #[cfg(windows)]
    { fullscreen::is_fullscreen_for(window.label()) }
    #[cfg(not(windows))]
    { let _ = window; false }
}

// ══════════════════════════════════════════════════════
//  ATAJO GLOBAL DE CAPTURA (herramienta Sistema)
// ══════════════════════════════════════════════════════
fn apply_screenshot_hotkey_at_startup(app: &AppHandle) {
    use tauri_plugin_global_shortcut::GlobalShortcutExt;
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
// las carpetas viejas a las nuevas una sola vez, antes de que nada las lea
// (llaves de API, almacenamiento del WebView, elementos de arranque
// deshabilitados).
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

// Con el driver NVIDIA propietario (sobre todo en Wayland) WebKitGTK puede
// cerrar la ventana al abrir o mostrar imágenes rotas, por su renderer
// DMA-BUF y la composición por GPU. Se apagan solo cuando se detecta ese
// driver, porque en el resto de equipos solo restan rendimiento.
// Modo gráfico: "auto" (detecta), "safe" (siempre) o "default" (nunca). Se
// elige en Configuración > General y se guarda en un archivo propio porque
// hay que leerlo antes de que arranque WebKit. ATELIER_GRAPHICS lo pisa.
// Una variable WEBKIT_* ya definida se respeta.
fn graphics_mode_file() -> Option<PathBuf> {
    dirs::config_dir().map(|d| d.join("com.alejo.atelier").join("graphics_mode"))
}

#[tauri::command]
fn get_graphics_mode() -> String {
    graphics_mode_file()
        .and_then(|p| std::fs::read_to_string(p).ok())
        .map(|s| s.trim().to_string())
        .filter(|s| s == "safe" || s == "default")
        .unwrap_or_else(|| "auto".to_string())
}

#[tauri::command]
fn set_graphics_mode(mode: String) -> Result<(), String> {
    let path = graphics_mode_file().ok_or("No se encontró la carpeta de configuración")?;
    if let Some(dir) = path.parent() { std::fs::create_dir_all(dir).map_err(|e| e.to_string())?; }
    let mode = if mode == "safe" || mode == "default" { mode } else { "auto".to_string() };
    std::fs::write(path, mode).map_err(|e| e.to_string())
}

#[cfg(target_os = "linux")]
fn apply_webkit_workarounds() {
    let mode = std::env::var("ATELIER_GRAPHICS").unwrap_or_else(|_| get_graphics_mode());
    let apply = match mode.as_str() {
        "safe" => true,
        "default" => false,
        _ => std::path::Path::new("/proc/driver/nvidia/version").exists(),
    };
    if !apply {
        return;
    }
    for var in ["WEBKIT_DISABLE_DMABUF_RENDERER", "WEBKIT_DISABLE_COMPOSITING_MODE"] {
        if std::env::var_os(var).is_none() {
            std::env::set_var(var, "1");
        }
    }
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

fn restore_window_state(app: &AppHandle, win: &tauri::WebviewWindow) {
    let Some(v) = std::fs::read_to_string(window_state_path(app)).ok()
        .and_then(|t| serde_json::from_str::<serde_json::Value>(&t).ok()) else { return };
    let (w, h) = (v["width"].as_u64().unwrap_or(0) as u32, v["height"].as_u64().unwrap_or(0) as u32);
    // Que quepa en el monitor actual (puede haber cambiado desde la última vez).
    let (maxw, maxh) = win.current_monitor().ok().flatten()
        .map(|m| (m.size().width, m.size().height)).unwrap_or((u32::MAX, u32::MAX));
    if w >= 200 && h >= 200 {
        let _ = win.set_size(tauri::PhysicalSize::new(w.min(maxw), h.min(maxh)));
    }
    if v["maximized"].as_bool().unwrap_or(false) {
        let _ = win.maximize();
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

pub fn run() {
    migrate_legacy_app_dirs();
    #[cfg(target_os = "linux")]
    apply_webkit_workarounds();


    tauri::Builder::default()
        // NUEVO (bug encontrado depurando KDE Connect -- ver el comentario
        // grande junto a la dependencia en Cargo.toml): sin esto, abrir
        // Atelier una segunda vez (doble clic de nuevo, un acceso
        // directo, "Abrir con Windows" mientras ya está corriendo, etc.)
        // arrancaba una instancia SEPARADA por completo -- con su propio
        // reloj de fondo, su propio ícono de bandeja, su propio vigía de
        // KDE Connect -- todas peleando entre sí sin enterarse una de la
        // otra. Debe registrarse ANTES que el resto de los plugins (así lo
        // pide tauri-plugin-single-instance). El callback corre en la
        // instancia YA abierta cuando alguien intenta abrir una segunda --
        // en vez de dejarla arrancar, se limita a mostrar/enfocar la
        // ventana que ya existe.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(win) = app.get_webview_window("main") {
                let _ = win.show();
                let _ = win.unminimize();
                let _ = win.set_focus();
            }
        }))
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        // NUEVO (Settings > Apariencia -- "Abrir con Windows"): el arranque
        // automático en sí (agregar/sacar a Atelier del arranque de la
        // sesión de Windows) lo maneja este plugin -- ver
        // tray::get_autostart_enabled/set_autostart_enabled. Se registra
        // SIEMPRE con el mismo argumento fijo "--autostart"; qué hacer con
        // ese arranque (ventana visible o directo a la bandeja) es una
        // preferencia nuestra aparte, leída más abajo en setup() (ver
        // tray::get_startup_mode) -- así cambiarla no requiere volver a
        // tocar el registro de Windows, solo reescribir nuestro propio
        // JSON.
        .plugin(tauri_plugin_autostart::Builder::new().args(["--autostart"]).build())
        // NUEVO (herramienta Sistema -- captura de pantalla al portapapeles):
        // atajo global configurable (funciona aunque Atelier no tenga
        // el foco) -- el handler dispara la MISMA selección libre que el
        // botón de la herramienta, en modo "screenshot". Se registra un
        // handler fijo aquí (Builder time); el atajo EN SÍ (qué combinación
        // de teclas) se registra/cambia en runtime -- ver
        // apply_screenshot_hotkey_at_startup y set_screenshot_hotkey.
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, _shortcut, event| {
                    if event.state() == tauri_plugin_global_shortcut::ShortcutState::Pressed {
                        let app2 = app.clone();
                        tauri::async_runtime::spawn(async move {
                            let _ = capture::cap_start_region_capture(app2, "screenshot".to_string()).await;
                        });
                    }
                })
                .build(),
        )
        .setup(|app| {
            migrate_user_state(app.handle());
            // NUEVO (ícono de bandeja): restaura el modo de cierre elegido
            // en una sesión anterior (Settings > Apariencia, ver
            // tray::set_close_mode) y arranca el ticker de fondo que
            // mantiene el ícono (si existe) y su tooltip al día -- ver
            // tray.rs para el detalle completo.
            tray::load_close_mode(app.handle());
            // NUEVO (pedido del usuario -- "que el tray icon nunca se
            // cierre pase lo que pase, a menos que el usuario lo haga a
            // mano"): antes el ícono se creaba recién cuando Sync/KDE
            // Connect/un temporizador se activaban -- ahora existe SIEMPRE,
            // desde el arranque mismo, sin importar qué esté corriendo.
            tray::create_tray(app.handle());
            tray::start_background_ticker(app.handle().clone());
            systool::start_keep_awake_ticker();
            apply_screenshot_hotkey_at_startup(app.handle());
            // FIX (bug grave reportado -- "cada vez que enciendo el PC se
            // abre sola una carpeta"): instalaciones de antes de este fix
            // pueden tener la carpeta de "apps de inicio deshabilitadas"
            // mal ubicada DENTRO de la carpeta real de Inicio de Windows
            // (ver el comentario grande junto a STARTUP_DISABLED_PREFIX en
            // systool.rs) -- Windows la "ejecuta" (la abre en el
            // Explorador) en cada inicio de sesión. Se corrige una sola
            // vez aquí, al arrancar, moviendo lo que haya a la ubicación
            // nueva y correcta.
            systool::migrate_legacy_disabled_startup_folder(app.handle());

            // NUEVO (Settings > Apariencia -- "Abrir con Windows"): si
            // Windows lanzó la app con el argumento "--autostart" (ver el
            // plugin de arriba) Y el usuario eligió "segundo plano" para
            // ese arranque, la ventana principal arranca oculta -- solo
            // ícono de bandeja, sin el parpadeo de mostrarla y esconderla
            // de una. Cualquier otro arranque (doble clic normal, o
            // "--autostart" con "primer plano") se muestra como siempre.
            let launched_via_autostart = std::env::args().any(|a| a == "--autostart");
            let start_hidden = launched_via_autostart && tray::get_startup_mode(app.handle()) == "background";

            // NUEVO (Settings > General -- "iniciar Sync y/o KDE Connect al
            // abrir Atelier al iniciar el dispositivo"): solo aplica en
            // un arranque disparado por el autoinicio del sistema, nunca al
            // abrir la app a mano -- mismo criterio que start_hidden, arriba.
            // Mejor esfuerzo: si Syncthing todavía no está descargado o KDE
            // Connect no está instalado, falla en silencio (el usuario ya lo
            // ve reflejado en Sync/KDE Connect si abre esas herramientas).
            if launched_via_autostart {
                let want_sync = tray::get_autostart_sync(app.handle());
                let want_kde = tray::get_autostart_kde(app.handle());
                if want_sync {
                    let h = app.handle().clone();
                    tauri::async_runtime::spawn(async move {
                        if syncthing::st_ensure_binary(h.clone()).await.is_ok() {
                            let _ = syncthing::st_start(h).await;
                        }
                    });
                }
                if want_kde {
                    let h = app.handle().clone();
                    tauri::async_runtime::spawn(async move {
                        let _ = kdeconnect::kc_start(h).await;
                    });
                }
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
                // NUEVO (ícono de bandeja): si al cerrar hay Syncthing o
                // KDE Connect corriendo, un pomodoro/temporizador activo, o
                // el usuario pidió "siempre minimizar a bandeja" (ver
                // tray::should_always_background), la ventana se OCULTA en
                // vez de cerrarse de verdad (prevent_close) y la app pasa a
                // vivir como ícono de bandeja -- ver tray.rs. Si ninguna
                // aplica, se deja seguir el cierre normal (mismo
                // comportamiento de siempre, incluida la limpieza de la
                // mini-ventana de búsqueda de más abajo).
                let app_handle = app.handle().clone();
                let win_for_event = win.clone();
                win.on_window_event(move |event| {
                    if let tauri::WindowEvent::Resized(_) = event {
                        schedule_window_state_save(&app_handle, &win_for_event);
                    }
                    if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                        save_window_state(&app_handle, &win_for_event);
                        let sync_active = syncthing::is_running();
                        let kdeconnect_active = kdeconnect::is_running();
                        let timer_active = tray::is_timer_active();
                        let always_bg = tray::should_always_background();
                        if sync_active || kdeconnect_active || timer_active || always_bg {
                            api.prevent_close();
                            let _ = win_for_event.hide();
                            tray::ensure_tray(&app_handle);
                            return;
                        }
                    }
                    // NUEVO (punto 6, ya existente): si la ventana principal
                    // se cierra DE VERDAD (o la mini-ventana de búsqueda del
                    // escáner sigue abierta), esa mini-ventana no debe
                    // quedar viva de fondo -- "cerrar Atelier" siempre
                    // cierra TODO, sin procesos ni ventanas sueltas.
                    if matches!(
                        event,
                        tauri::WindowEvent::CloseRequested { .. } | tauri::WindowEvent::Destroyed
                    ) {
                        close_all_mini_browsers();
                        // NUEVO (herramienta Sistema): filtro de color de
                        // pantalla, "mantener despierta", y cualquier
                        // pantalla "suspendida" (negra) no deben sobrevivir
                        // al cierre real de la app -- ver
                        // systool::cleanup_on_exit.
                        systool::cleanup_on_exit(&app_handle);
                        capture::cleanup_on_exit(&app_handle);
                    }
                });
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            // herramientas
            list_tools,
            get_tool_style,
            get_tool_ui,
            get_tools_dir,
            get_user_data_dir,
            get_graphics_mode,
            set_graphics_mode,
            get_themes_css,
            // íconos personalizados por herramienta
            get_tool_icon_overrides,
            set_tool_icon,
            remove_tool_icon,
            // archivos
            pick_paths,
            read_audio_file,
            fs_read_dir,
            fs_read_file,
            fs_read_file_range,
            fs_write_file,
            fs_exists,
            fs_mkdir,
            fs_remove,
            // metadata (music metadata updater: motor Rust)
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
            // explorador de canciones (recomendaciones: motor Rust)
            explorer::expl_get_recommendations,
            explorer::expl_get_library_facets,
            explorer::expl_blacklist_song,
            // letras sincronizadas (LRCLIB / NetEase)
            lyrics::get_synced_lyrics,
            // syncthing (panel de sincronización de carpetas)
            syncthing::st_binary_installed,
            syncthing::st_ensure_binary,
            syncthing::st_start,
            syncthing::st_stop,
            syncthing::st_status,
            syncthing::st_get_folders,
            syncthing::st_get_folder_status,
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
            syncthing::st_my_id_qr,
            syncthing::st_qr_svg,
            syncthing::st_device_id_offline,
            syncthing::st_get_folder_icons,
            syncthing::st_set_folder_icon,
            syncthing::st_list_conflicts,
            syncthing::st_resolve_conflict,
            syncthing::st_find_duplicate_files,
            // kde connect (kdeconnect-cli como superficie de control -- ver
            // kdeconnect.rs para por qué no hay una API HTTP local como con
            // Syncthing)
            kdeconnect::kc_binary_installed,
            kdeconnect::kc_system_managed,
            kdeconnect::kc_install_info,
            #[cfg(not(windows))]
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
            kdeconnect::kc_encryption_info,
            kdeconnect::kc_list_notifications,
            kdeconnect::kc_status,
            kdeconnect::kc_start,
            kdeconnect::kc_stop,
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
            systool::sys_open_dead_pixel_fixer,
            systool::sys_revert_all,
            systool::sys_gpu_per_process,
            systool::sys_process_file_hash,
            systool::sys_open_file_location,
            capture::cap_list_windows,
            capture::cap_capture_window_to_clipboard,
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
            toggle_devtools,
            toggle_fullscreen,
            is_fullscreen_state,
            tray::reloj_set_active,
            tray::set_close_mode,
            tray::get_close_mode,
            tray::get_startup_mode_cmd,
            tray::set_startup_mode,
            tray::get_autostart_enabled,
            tray::set_autostart_enabled,
            tray::get_autostart_extras,
            tray::set_autostart_extras,
            // ventana
            minimize_window,
            maximize_window,
            close_window,
            start_dragging,
            set_always_on_top,
            start_resizing,
            set_ignore_cursor_events,
            set_window_bounds,
            get_monitor_size,
            // misc
            open_tools_folder,
            check_update,
            install_update,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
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
