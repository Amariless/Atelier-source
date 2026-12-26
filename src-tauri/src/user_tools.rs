// user_tools.rs: herramientas propias del usuario y qué herramientas de la app
// están activadas.
//
// Las propias viven en los datos del usuario, así que sobreviven a las
// actualizaciones. Las incluidas van dentro de la app y solo se desactivan.

use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::AppHandle;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};

const PREFIX: &str = "mi-";
const SHARED: &str = "_compartido";
const CONFIG_ID: &str = "Settings";
const OUTPUT_CAP: usize = 2 * 1024 * 1024;
const IMPORT_MAX_BYTES: u64 = 100 * 1024 * 1024;
const IMPORT_MAX_FILES: usize = 5000;
const INSTALL_SCRIPTS: [&str; 5] = ["instalar.py", "instalar.sh", "instalar.ps1", "instalar.js", "instalar.bat"];

const GUIDE_ES: &str = include_str!("../templates/custom/GUIA.md");
// En los demás idiomas la guía es la pública del repositorio, en inglés.
const GUIDE_EN: &str = include_str!("../../docs/build-your-own-tool.md");

fn guide() -> &'static str {
    if crate::i18n::spanish() { GUIDE_ES } else { GUIDE_EN }
}

// (ruta dentro de la herramienta, contenido)
const BLANK_FILES: [(&str, &str); 5] = [
    ("ui.js", include_str!("../templates/custom/blank/ui.js")),
    ("style.css", include_str!("../templates/custom/blank/style.css")),
    ("extras/librerias/formato.js", include_str!("../templates/custom/blank/formato.js")),
    ("extras/scripts/saludo.py", include_str!("../templates/custom/blank/saludo.py")),
    ("extras/requirements.txt", include_str!("../templates/custom/blank/requirements.txt")),
];
const LINKS_FILES: [(&str, &str); 2] = [
    ("ui.js", include_str!("../templates/custom/links/ui.js")),
    ("style.css", include_str!("../templates/custom/links/style.css")),
];
const BLANK_FILES_EN: [(&str, &str); 5] = [
    ("ui.js", include_str!("../templates/custom/en/ui.js")),
    ("style.css", include_str!("../templates/custom/en/style.css")),
    ("extras/librerias/format.js", include_str!("../templates/custom/en/format.js")),
    ("extras/scripts/greet.py", include_str!("../templates/custom/en/greet.py")),
    ("extras/requirements.txt", include_str!("../templates/custom/en/requirements.txt")),
];
// Los datos guardados (enlaces, nombre, destino) se llaman igual en los dos.
const LINKS_FILES_EN: [(&str, &str); 2] = [
    ("ui.js", include_str!("../templates/custom/en/links.js")),
    ("style.css", include_str!("../templates/custom/links/style.css")),
];

// ── Estado: desactivadas ──────────────────────────────────────────────────

#[derive(Serialize, Deserialize, Default, Clone, Debug, PartialEq)]
pub struct ToolsState {
    #[serde(default)]
    pub disabled: BTreeSet<String>,
}

impl ToolsState {
    pub fn is_active(&self, id: &str) -> bool {
        !self.disabled.contains(id)
    }

    fn set_enabled(&mut self, id: &str, enabled: bool) {
        if enabled { self.disabled.remove(id); } else { self.disabled.insert(id.to_string()); }
    }
}

fn state_path(app: &AppHandle) -> PathBuf {
    crate::user_data_dir(app).join("herramientas.json")
}

pub fn state(app: &AppHandle) -> ToolsState {
    std::fs::read_to_string(state_path(app))
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

fn save_state(app: &AppHandle, st: &ToolsState) -> Result<(), String> {
    let text = serde_json::to_string_pretty(st).map_err(|e| e.to_string())?;
    write_atomic(&state_path(app), text.as_bytes())
}

fn write_atomic(path: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let mut tmp = path.as_os_str().to_owned();
    tmp.push(".tmp");
    let tmp = PathBuf::from(tmp);
    std::fs::write(&tmp, bytes).map_err(|e| format!("No se pudo escribir {}: {e}", path.display()))?;
    std::fs::rename(&tmp, path).map_err(|e| format!("No se pudo guardar {}: {e}", path.display()))
}

// ── Rutas ─────────────────────────────────────────────────────────────────

pub fn custom_root(app: &AppHandle) -> PathBuf {
    crate::user_data_dir(app).join("herramientas")
}

fn valid_custom_id(id: &str) -> bool {
    id.len() > PREFIX.len()
        && id.len() <= 64
        && id.starts_with(PREFIX)
        && id.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
}

/// Un nombre que no puede salirse de la carpeta donde se busca.
fn plain_name(name: &str) -> bool {
    !name.is_empty() && !name.starts_with('.') && !name.contains(['/', '\\', ':', '\0'])
}

pub fn custom_dir(app: &AppHandle, id: &str) -> Option<PathBuf> {
    if !valid_custom_id(id) {
        return None;
    }
    Some(custom_root(app).join(id)).filter(|p| p.join("tool.json").is_file())
}

fn require_custom(app: &AppHandle, id: &str) -> Result<PathBuf, String> {
    custom_dir(app, id).ok_or_else(|| "Esa herramienta propia no existe".to_string())
}

fn require_builtin(app: &AppHandle, id: &str) -> Result<(), String> {
    if plain_name(id) && crate::tools_dir(app).join(id).join("tool.json").is_file() {
        Ok(())
    } else {
        Err("Esa herramienta no existe".to_string())
    }
}

fn require_tool(app: &AppHandle, id: &str) -> Result<(), String> {
    if id == CONFIG_ID {
        return Err("Configuración no se puede desactivar".to_string());
    }
    if custom_dir(app, id).is_some() { Ok(()) } else { require_builtin(app, id) }
}

fn ensure_layout(root: &Path) -> Result<(), String> {
    for sub in ["librerias", "scripts"] {
        std::fs::create_dir_all(root.join(SHARED).join(sub)).map_err(|e| e.to_string())?;
    }
    write_atomic(&root.join("GUIA.md"), guide().as_bytes())
}

// ── Código que ejecuta la interfaz ────────────────────────────────────────

fn sorted_files(dir: &Path) -> Vec<PathBuf> {
    let mut files: Vec<PathBuf> = std::fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.is_file() && p.file_name().and_then(|n| n.to_str()).map_or(false, plain_name))
        .collect();
    files.sort();
    files
}

fn file_names(dir: &Path) -> Vec<String> {
    sorted_files(dir)
        .iter()
        .filter_map(|p| p.file_name().map(|n| n.to_string_lossy().to_string()))
        .collect()
}

/// Librerías compartidas, librerías de la herramienta y su ui.js, en ese orden.
pub fn custom_code(app: &AppHandle, dir: &Path) -> String {
    let mut out = String::new();
    let libs = [custom_root(app).join(SHARED).join("librerias"), dir.join("extras").join("librerias")];
    for file in libs.iter().flat_map(|d| sorted_files(d)) {
        if file.extension().map_or(false, |e| e == "js") {
            if let Ok(s) = std::fs::read_to_string(&file) {
                out.push_str(&s);
                out.push_str("\n;\n");
            }
        }
    }
    out.push_str(&std::fs::read_to_string(dir.join("ui.js")).unwrap_or_default());
    out
}

// ── Crear, importar, editar y borrar ──────────────────────────────────────

fn slug(name: &str) -> String {
    let mut out = String::new();
    for c in name.to_lowercase().chars() {
        let c = match c {
            'á' | 'à' | 'ä' | 'â' => 'a',
            'é' | 'è' | 'ë' | 'ê' => 'e',
            'í' | 'ì' | 'ï' | 'î' => 'i',
            'ó' | 'ò' | 'ö' | 'ô' => 'o',
            'ú' | 'ù' | 'ü' | 'û' => 'u',
            'ñ' => 'n',
            other => other,
        };
        if c.is_ascii_alphanumeric() {
            out.push(c);
        } else if !out.is_empty() && !out.ends_with('-') {
            out.push('-');
        }
        if out.len() >= 40 {
            break;
        }
    }
    let out = out.trim_end_matches('-');
    format!("{PREFIX}{}", if out.is_empty() { "herramienta" } else { out })
}

fn free_id(root: &Path, base: &str) -> String {
    let mut id = base.to_string();
    let mut n = 2;
    while root.join(&id).exists() {
        id = format!("{base}-{n}");
        n += 1;
    }
    id
}

fn parse_tool_json(text: &str) -> Result<serde_json::Value, String> {
    let v: serde_json::Value = serde_json::from_str(text).map_err(|e| format!("tool.json no es JSON válido: {e}"))?;
    if v["name"].as_str().map_or(true, |s| s.trim().is_empty()) {
        return Err("tool.json necesita un \"name\"".to_string());
    }
    Ok(v)
}

#[tauri::command]
pub fn custom_tool_create(app: AppHandle, name: String, template: String) -> Result<String, String> {
    let name = name.trim();
    if name.is_empty() {
        return Err("Escribe un nombre".to_string());
    }
    let es = crate::i18n::spanish();
    let (files, icon, description): (&[(&str, &str)], &str, &str) = match template.as_str() {
        "links" => (if es { &LINKS_FILES } else { &LINKS_FILES_EN }, "link", "Accesos directos"),
        _ => (if es { &BLANK_FILES } else { &BLANK_FILES_EN }, "box", "Herramienta propia"),
    };
    let root = custom_root(&app);
    ensure_layout(&root)?;
    let id = free_id(&root, &slug(name));
    let dir = root.join(&id);
    let manifest = serde_json::json!({ "name": name, "icon": icon, "description": crate::i18n::tr(description) });
    for (rel, content) in files {
        write_atomic(&dir.join(rel), content.as_bytes())?;
    }
    for sub in ["librerias", "scripts"] {
        std::fs::create_dir_all(dir.join("extras").join(sub)).map_err(|e| e.to_string())?;
    }
    // El manifiesto va al final: sin él la carpeta no cuenta como herramienta.
    write_atomic(&dir.join("tool.json"), serde_json::to_string_pretty(&manifest).unwrap_or_default().as_bytes())?;
    Ok(id)
}

#[derive(Serialize, Debug)]
pub struct ImportPreview {
    pub name: String,
    pub description: String,
    pub libraries: Vec<String>,
    pub scripts: Vec<String>,
    pub requirements: Option<String>,
    pub install_script: Option<String>,
}

fn preview_of(folder: &Path) -> Result<ImportPreview, String> {
    let manifest = std::fs::read_to_string(folder.join("tool.json"))
        .map_err(|_| "La carpeta no tiene tool.json".to_string())?;
    let v = parse_tool_json(&manifest)?;
    if !folder.join("ui.js").is_file() {
        return Err("La carpeta no tiene ui.js".to_string());
    }
    let extras = folder.join("extras");
    Ok(ImportPreview {
        name: v["name"].as_str().unwrap_or_default().trim().to_string(),
        description: v["description"].as_str().unwrap_or_default().to_string(),
        libraries: file_names(&extras.join("librerias")),
        scripts: file_names(&extras.join("scripts")),
        requirements: std::fs::read_to_string(extras.join("requirements.txt")).ok(),
        install_script: install_script(&extras),
    })
}

fn install_script(extras: &Path) -> Option<String> {
    INSTALL_SCRIPTS.iter().find(|n| extras.join(n).is_file()).map(|n| n.to_string())
}

#[tauri::command]
pub fn custom_tool_inspect(folder: String) -> Result<ImportPreview, String> {
    preview_of(Path::new(&folder))
}

/// Copia archivos y carpetas normales; ignora enlaces y el entorno de Python
/// (guarda rutas absolutas y se vuelve a crear con «Instalar dependencias»).
fn copy_tree(from: &Path, to: &Path, files: &mut usize, bytes: &mut u64) -> Result<(), String> {
    std::fs::create_dir_all(to).map_err(|e| e.to_string())?;
    for entry in std::fs::read_dir(from).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let kind = entry.file_type().map_err(|e| e.to_string())?;
        let name = entry.file_name();
        if kind.is_dir() {
            if name == ".venv" || name == ".git" || name == "__pycache__" {
                continue;
            }
            copy_tree(&entry.path(), &to.join(&name), files, bytes)?;
        } else if kind.is_file() {
            *files += 1;
            *bytes += entry.metadata().map_err(|e| e.to_string())?.len();
            if *files > IMPORT_MAX_FILES || *bytes > IMPORT_MAX_BYTES {
                return Err("La carpeta es demasiado grande para ser una herramienta (límite: 100 MB o 5000 archivos)".to_string());
            }
            std::fs::copy(entry.path(), to.join(&name)).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn custom_tool_import(app: AppHandle, folder: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let from = PathBuf::from(&folder);
        let preview = preview_of(&from)?;
        let root = custom_root(&app);
        ensure_layout(&root)?;
        let canon = std::fs::canonicalize(&from).map_err(|e| e.to_string())?;
        let canon_root = std::fs::canonicalize(&root).map_err(|e| e.to_string())?;
        if canon.starts_with(&canon_root) || canon_root.starts_with(&canon) {
            return Err("Elige una carpeta que esté fuera de las herramientas de Atelier".to_string());
        }
        let id = free_id(&root, &slug(&preview.name));
        // Se copia a un lado y se renombra: una importación a medias no queda.
        let staging = root.join(format!(".importando-{id}"));
        let _ = std::fs::remove_dir_all(&staging);
        let result = copy_tree(&canon, &staging, &mut 0, &mut 0)
            .and_then(|()| std::fs::rename(&staging, root.join(&id)).map_err(|e| e.to_string()));
        if let Err(e) = result {
            let _ = std::fs::remove_dir_all(&staging);
            return Err(e);
        }
        Ok(id)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[derive(Serialize)]
pub struct CustomToolFiles {
    pub dir: String,
    pub tool_json: String,
    pub ui_js: String,
    pub style_css: String,
    pub libraries: Vec<String>,
    pub scripts: Vec<String>,
    pub requirements: Option<String>,
    pub install_script: Option<String>,
}

#[tauri::command]
pub fn custom_tool_read(app: AppHandle, id: String) -> Result<CustomToolFiles, String> {
    let dir = require_custom(&app, &id)?;
    let read = |n: &str| std::fs::read_to_string(dir.join(n)).unwrap_or_default();
    let extras = dir.join("extras");
    Ok(CustomToolFiles {
        dir: dir.to_string_lossy().to_string(),
        tool_json: read("tool.json"),
        ui_js: read("ui.js"),
        style_css: read("style.css"),
        libraries: file_names(&extras.join("librerias")),
        scripts: file_names(&extras.join("scripts")),
        requirements: std::fs::read_to_string(extras.join("requirements.txt")).ok(),
        install_script: install_script(&extras),
    })
}

#[tauri::command]
pub fn custom_tool_save(app: AppHandle, id: String, tool_json: String, ui_js: String, style_css: String) -> Result<(), String> {
    let dir = require_custom(&app, &id)?;
    parse_tool_json(&tool_json)?;
    write_atomic(&dir.join("ui.js"), ui_js.as_bytes())?;
    write_atomic(&dir.join("style.css"), style_css.as_bytes())?;
    write_atomic(&dir.join("tool.json"), tool_json.as_bytes())
}

#[tauri::command]
pub fn custom_tool_delete(app: AppHandle, id: String) -> Result<(), String> {
    let dir = require_custom(&app, &id)?;
    std::fs::remove_dir_all(&dir).map_err(|e| format!("No se pudo borrar: {e}"))?;
    let mut st = state(&app);
    st.set_enabled(&id, true);
    save_state(&app, &st)
}

/// Carpeta de una herramienta propia, o la que las contiene a todas.
#[tauri::command]
pub fn custom_tools_dir(app: AppHandle, id: Option<String>) -> Result<String, String> {
    let dir = match id {
        Some(id) => require_custom(&app, &id)?,
        None => {
            let root = custom_root(&app);
            ensure_layout(&root)?;
            root
        }
    };
    Ok(dir.to_string_lossy().to_string())
}

#[tauri::command]
pub fn custom_tools_guide() -> String {
    guide().to_string()
}

#[tauri::command]
pub fn custom_tool_load_data(app: AppHandle, id: String) -> Result<serde_json::Value, String> {
    let path = require_custom(&app, &id)?.join("data.json");
    match std::fs::read_to_string(&path) {
        Ok(s) => serde_json::from_str(&s).map_err(|e| format!("data.json está dañado: {e}")),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(serde_json::Value::Null),
        Err(e) => Err(e.to_string()),
    }
}

#[tauri::command]
pub fn custom_tool_save_data(app: AppHandle, id: String, data: serde_json::Value) -> Result<(), String> {
    let path = require_custom(&app, &id)?.join("data.json");
    let text = serde_json::to_string_pretty(&data).map_err(|e| e.to_string())?;
    write_atomic(&path, text.as_bytes())
}

// ── Activar y desactivar ──────────────────────────────────────────────────

/// Apagar Sincronización detiene Syncthing solo si lo inició esta sesión de Atelier.
/// Syncthing usa la carpeta de configuración estándar: uno que el usuario ya tenía
/// en marcha (servicio del sistema, otro programa) responde a la misma clave y no
/// debe apagarse desde aquí.
fn should_stop_syncthing(active: bool, started_by_atelier: bool) -> bool {
    !active && started_by_atelier
}

/// Lo que una herramienta deja funcionando fuera de su pantalla.
async fn apply_side_effects(app: &AppHandle, id: &str, active: bool) {
    match id {
        "SyncManager" if should_stop_syncthing(active, crate::syncthing::is_running()) => {
            let _ = crate::syncthing::st_stop().await;
        }
        "Sistema" => crate::set_screenshot_hotkey_active(app, active),
        _ => {}
    }
}

#[tauri::command]
pub async fn tool_set_enabled(app: AppHandle, id: String, enabled: bool) -> Result<(), String> {
    require_tool(&app, &id)?;
    let mut st = state(&app);
    st.set_enabled(&id, enabled);
    save_state(&app, &st)?;
    apply_side_effects(&app, &id, enabled).await;
    Ok(())
}

// ── Scripts extra ─────────────────────────────────────────────────────────

/// Quita las rutas internas del AppImage: un programa del sistema que las herede
/// puede fallar. Devuelve (variables a borrar, variables a reemplazar).
pub(crate) fn appimage_env() -> (Vec<String>, Vec<(String, String)>) {
    let appdir = match std::env::var("APPDIR") {
        Ok(v) if !v.is_empty() => v,
        _ => return (vec![], vec![]),
    };
    let mut rm: Vec<String> = ["APPDIR", "APPIMAGE", "ARGV0", "OWD"].iter().map(|s| s.to_string()).collect();
    let mut set = vec![];
    // El lanzador fuerza un tema GTK que no es el del escritorio.
    if std::env::var_os("APPIMAGE_GTK_THEME").is_some() {
        rm.extend(["GTK_THEME".to_string(), "APPIMAGE_GTK_THEME".to_string()]);
    }
    for (k, v) in std::env::vars() {
        if rm.contains(&k) || !v.contains(&appdir) {
            continue;
        }
        let kept: Vec<&str> = v.split(':').filter(|p| !p.contains(&appdir)).collect();
        if kept.is_empty() { rm.push(k); } else { set.push((k, kept.join(":"))); }
    }
    (rm, set)
}

/// Abre una dirección, archivo o carpeta con el programa del sistema en Linux.
/// Sin las rutas del AppImage, que el navegador heredaría, y sin esperar:
/// xdg-open puede no volver hasta que se cierre lo que abrió.
#[cfg(target_os = "linux")]
pub(crate) fn xdg_open(target: &str) -> std::io::Result<()> {
    use std::process::{Command, Stdio};
    let (remove, set) = appimage_env();
    let mut cmd = Command::new("xdg-open");
    cmd.arg(target).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    for key in remove {
        cmd.env_remove(key);
    }
    cmd.envs(set);
    let mut child = cmd.spawn()?;
    // Se recoge al terminar para no dejar procesos zombis.
    std::thread::spawn(move || child.wait());
    Ok(())
}

#[derive(Serialize, Debug)]
pub struct ScriptResult {
    pub code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
}

fn find_script(tool: &Path, shared: &Path, name: &str) -> Result<PathBuf, String> {
    if !plain_name(name) {
        return Err("El nombre del script no puede incluir carpetas".to_string());
    }
    [tool.join("extras").join("scripts"), shared.join("scripts")]
        .iter()
        .map(|d| d.join(name))
        .find(|p| p.is_file())
        .ok_or_else(|| format!("No está el script {name} en extras/scripts ni en {SHARED}/scripts"))
}

fn venv_python(extras: &Path) -> PathBuf {
    if cfg!(windows) {
        extras.join(".venv").join("Scripts").join("python.exe")
    } else {
        extras.join(".venv").join("bin").join("python")
    }
}

fn system_python() -> &'static str {
    if cfg!(windows) { "python" } else { "python3" }
}

/// Programa y argumentos previos según la extensión del script.
fn interpreter(script: &Path, extras: &Path) -> (PathBuf, Vec<std::ffi::OsString>) {
    let arg = script.as_os_str().to_owned();
    let ext = script.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
    match ext.as_str() {
        "py" => {
            let venv = venv_python(extras);
            let python = if venv.is_file() { venv } else { PathBuf::from(system_python()) };
            (python, vec![arg])
        }
        "js" | "mjs" | "cjs" => (PathBuf::from("node"), vec![arg]),
        "sh" => (PathBuf::from("bash"), vec![arg]),
        "ps1" => {
            let shell = if cfg!(windows) { "powershell" } else { "pwsh" };
            let mut args: Vec<std::ffi::OsString> =
                ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File"].iter().map(Into::into).collect();
            args.push(arg);
            (PathBuf::from(shell), args)
        }
        _ => (script.to_path_buf(), vec![]),
    }
}

type Captured = Arc<Mutex<Vec<u8>>>;

/// Lee en segundo plano hasta que se cierre la salida. Sigue leyendo pasado el
/// tope para que el script no se quede bloqueado.
fn capture(reader: Option<impl AsyncRead + Unpin + Send + 'static>) -> (tokio::task::JoinHandle<()>, Captured) {
    let kept = Captured::default();
    let sink = kept.clone();
    let task = tokio::spawn(async move {
        let Some(mut reader) = reader else { return };
        let mut buf = [0u8; 8192];
        while let Ok(n) = reader.read(&mut buf).await {
            if n == 0 {
                break;
            }
            let Ok(mut kept) = sink.lock() else { break };
            let room = OUTPUT_CAP.saturating_sub(kept.len());
            kept.extend_from_slice(&buf[..n.min(room)]);
        }
    });
    (task, kept)
}

fn text_of(kept: &Captured) -> String {
    kept.lock().map(|k| String::from_utf8_lossy(&k).into_owned()).unwrap_or_default()
}

async fn run_process(
    program: PathBuf,
    args: Vec<std::ffi::OsString>,
    cwd: &Path,
    env: Vec<(&str, PathBuf)>,
    input: Option<String>,
    timeout: Duration,
) -> Result<ScriptResult, String> {
    let mut cmd = tokio::process::Command::new(&program);
    cmd.args(args)
        .current_dir(cwd)
        .stdin(if input.is_some() { Stdio::piped() } else { Stdio::null() })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let (remove, replace) = appimage_env();
    for k in remove {
        cmd.env_remove(k);
    }
    cmd.envs(replace);
    cmd.env("PYTHONIOENCODING", "utf-8").env("PYTHONUTF8", "1");
    cmd.envs(env);
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000); // sin ventana de consola
    #[cfg(unix)]
    cmd.process_group(0);

    let mut child = cmd.spawn().map_err(|e| {
        let name = program.display();
        match e.kind() {
            std::io::ErrorKind::NotFound => format!("No se encontró «{name}» en este equipo. Instálalo para usar este script."),
            std::io::ErrorKind::PermissionDenied => format!("No se puede ejecutar «{name}»: márcalo como ejecutable."),
            _ => format!("No se pudo ejecutar «{name}»: {e}"),
        }
    })?;
    let mut guard = crate::downloader::TreeGuard::new(child.id());
    if let (Some(mut pipe), Some(text)) = (child.stdin.take(), input) {
        tokio::spawn(async move {
            let _ = pipe.write_all(text.as_bytes()).await;
        });
    }
    let (mut out_task, out) = capture(child.stdout.take());
    let (mut err_task, err) = capture(child.stderr.take());
    let status = tokio::time::timeout(timeout, child.wait())
        .await
        .map_err(|_| format!("El script tardó más de {} segundos y se detuvo", timeout.as_secs()))?
        .map_err(|e| e.to_string())?;
    guard.disarm();
    // Un programa que el script deje abierto hereda la salida y no la cierra:
    // se espera un momento y se sigue sin cerrarlo.
    let _ = tokio::time::timeout(Duration::from_secs(1), async { let _ = tokio::join!(&mut out_task, &mut err_task); }).await;
    out_task.abort();
    err_task.abort();
    Ok(ScriptResult { code: status.code(), stdout: text_of(&out), stderr: text_of(&err) })
}

#[tauri::command]
pub async fn tool_script_run(
    app: AppHandle,
    id: String,
    script: String,
    args: Option<Vec<String>>,
    input: Option<String>,
    timeout: Option<u64>,
) -> Result<ScriptResult, String> {
    let dir = require_custom(&app, &id)?;
    if !state(&app).is_active(&id) {
        return Err("La herramienta está desactivada".to_string());
    }
    let shared = custom_root(&app).join(SHARED);
    let path = find_script(&dir, &shared, &script)?;
    let (program, mut full) = interpreter(&path, &dir.join("extras"));
    full.extend(args.unwrap_or_default().into_iter().map(Into::into));
    let seconds = timeout.unwrap_or(60).clamp(1, 3600);
    let env = vec![
        ("ATELIER_TOOL_DIR", dir.clone()),
        ("ATELIER_SHARED_DIR", shared.clone()),
        ("PYTHONPATH", shared.join("scripts")),
    ];
    run_process(program, full, &dir, env, input, Duration::from_secs(seconds)).await
}

#[derive(Serialize)]
pub struct DepsResult {
    pub ok: bool,
    pub log: String,
}

/// Crea el entorno de Python con extras/requirements.txt y ejecuta el script de
/// instalación de la herramienta, lo que haya de los dos.
#[tauri::command]
pub async fn tool_deps_install(app: AppHandle, id: String) -> Result<DepsResult, String> {
    let dir = require_custom(&app, &id)?;
    let extras = dir.join("extras");
    let mut steps: Vec<(String, PathBuf, Vec<std::ffi::OsString>)> = Vec::new();
    let requirements = extras.join("requirements.txt");
    let has_packages = std::fs::read_to_string(&requirements)
        .map(|s| s.lines().any(|l| !l.trim().is_empty() && !l.trim_start().starts_with('#')))
        .unwrap_or(false);
    if has_packages {
        let python = venv_python(&extras);
        if !python.is_file() {
            steps.push((
                "Crear el entorno de Python".to_string(),
                PathBuf::from(system_python()),
                vec!["-m".into(), "venv".into(), extras.join(".venv").into_os_string()],
            ));
        }
        steps.push((
            "Instalar requirements.txt".to_string(),
            python,
            vec!["-m".into(), "pip".into(), "install".into(), "-r".into(), requirements.into_os_string()],
        ));
    }
    if let Some(name) = install_script(&extras) {
        let (program, args) = interpreter(&extras.join(&name), &extras);
        steps.push((format!("Ejecutar {name}"), program, args));
    }
    if steps.is_empty() {
        return Ok(DepsResult { ok: true, log: "No hay nada que instalar: añade paquetes a extras/requirements.txt o un script extras/instalar.".to_string() });
    }

    let shared = custom_root(&app).join(SHARED);
    let mut log = String::new();
    for (label, program, args) in steps {
        log.push_str(&format!("== {label}\n"));
        let env = vec![("ATELIER_TOOL_DIR", dir.clone()), ("ATELIER_SHARED_DIR", shared.clone())];
        match run_process(program, args, &extras, env, None, Duration::from_secs(900)).await {
            Ok(r) => {
                log.push_str(&r.stdout);
                log.push_str(&r.stderr);
                if r.code != Some(0) {
                    return Ok(DepsResult { ok: false, log });
                }
            }
            Err(e) => {
                log.push_str(&e);
                return Ok(DepsResult { ok: false, log });
            }
        }
    }
    Ok(DepsResult { ok: true, log })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn turning_off_sync_only_stops_a_syncthing_atelier_started() {
        assert!(should_stop_syncthing(false, true));
        // Uno que ya estaba en marcha fuera de Atelier se deja como está.
        assert!(!should_stop_syncthing(false, false));
        // Volver a activarla nunca detiene nada.
        assert!(!should_stop_syncthing(true, true));
        assert!(!should_stop_syncthing(true, false));
    }

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("atelier-user-tools-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn ids_come_from_names_and_stay_inside_the_folder() {
        assert_eq!(slug("Mi Conversión de Ñandú!"), "mi-mi-conversion-de-nandu");
        assert_eq!(slug("¿?"), "mi-herramienta");
        assert!(valid_custom_id(&slug(&"a".repeat(200))));
        assert!(!valid_custom_id("mi-"));
        assert!(!valid_custom_id("mi-../x"));
        assert!(!valid_custom_id("Sistema"));
        assert!(!plain_name("../x"));
        assert!(!plain_name("a\\b"));
        assert!(!plain_name(".oculto"));
    }

    #[test]
    fn disabled_tools_are_not_active() {
        let mut st = ToolsState::default();
        st.set_enabled("Reloj", false);
        assert!(!st.is_active("Reloj"));
        st.set_enabled("Reloj", true);
        assert!(st.is_active("Reloj"));
    }

    #[test]
    fn templates_are_valid_tools() {
        for files in [&BLANK_FILES[..], &LINKS_FILES[..]] {
            assert!(files.iter().any(|(n, c)| *n == "ui.js" && !c.is_empty()));
        }
        assert!(parse_tool_json(r#"{"name":"x"}"#).is_ok());
        assert!(parse_tool_json(r#"{"name":" "}"#).is_err());
    }

    #[test]
    fn scripts_are_found_only_by_plain_name() {
        let root = scratch("find");
        let (tool, shared) = (root.join("tool"), root.join("shared"));
        std::fs::create_dir_all(tool.join("extras/scripts")).unwrap();
        std::fs::create_dir_all(shared.join("scripts")).unwrap();
        std::fs::write(shared.join("scripts/comun.sh"), "").unwrap();
        std::fs::write(root.join("fuera.sh"), "").unwrap();
        assert_eq!(find_script(&tool, &shared, "comun.sh").unwrap(), shared.join("scripts/comun.sh"));
        std::fs::write(tool.join("extras/scripts/comun.sh"), "").unwrap();
        assert_eq!(find_script(&tool, &shared, "comun.sh").unwrap(), tool.join("extras/scripts/comun.sh"));
        assert!(find_script(&tool, &shared, "../../fuera.sh").is_err());
        let _ = std::fs::remove_dir_all(root);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn scripts_receive_input_and_time_out() {
        let root = scratch("run");
        let script = root.join("eco.sh");
        std::fs::write(&script, "read linea; echo \"$1 $linea\"; echo mal >&2; exit 3").unwrap();
        let (program, mut args) = interpreter(&script, &root);
        args.push("hola".into());
        let r = run_process(program, args, &root, vec![], Some("mundo\n".into()), Duration::from_secs(10)).await.unwrap();
        assert_eq!((r.code, r.stdout.as_str(), r.stderr.as_str()), (Some(3), "hola mundo\n", "mal\n"));
        // Lo que quede abierto en segundo plano no retiene el resultado.
        std::fs::write(&script, "sleep 5 & echo listo").unwrap();
        let (program, args) = interpreter(&script, &root);
        let r = run_process(program, args, &root, vec![], None, Duration::from_secs(3)).await.unwrap();
        assert_eq!(r.stdout, "listo\n");
        std::fs::write(&script, "sleep 30").unwrap();
        let (program, args) = interpreter(&script, &root);
        assert!(run_process(program, args, &root, vec![], None, Duration::from_millis(300)).await.is_err());
        let _ = std::fs::remove_dir_all(root);
    }
}
