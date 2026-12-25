// Control de Syncthing gestionado por Atelier, sin depender de SyncTrayzor.

use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::{AppHandle, Manager};

static SYNCTHING_CHILD: Mutex<Option<std::process::Child>> = Mutex::new(None);

static HTTP_ST: once_cell::sync::Lazy<reqwest::Client> = once_cell::sync::Lazy::new(|| {
    reqwest::Client::builder()
        .user_agent("Atelier-SyncManager/1.0")
        .timeout(std::time::Duration::from_secs(20))
        .build()
        .expect("no se pudo construir el cliente HTTP de Syncthing")
});

const ST_BASE: &str = "http://127.0.0.1:8384";

#[cfg(windows)]
fn syncthing_home_dir() -> PathBuf {
    let local_appdata = std::env::var("LOCALAPPDATA").unwrap_or_default();
    PathBuf::from(local_appdata).join("Syncthing")
}

#[cfg(target_os = "macos")]
fn syncthing_home_dir() -> PathBuf {
    dirs::home_dir().unwrap_or_default().join("Library/Application Support/Syncthing")
}

#[cfg(target_os = "linux")]
fn syncthing_home_dir() -> PathBuf {
    let dir = |name: &str| std::env::var_os(name).map(PathBuf::from).filter(|p| p.is_absolute());
    linux_home(&dir("HOME").unwrap_or_default(), dir("XDG_STATE_HOME"), dir("XDG_CONFIG_HOME"))
}

/// Donde ya haya una configuración, incluida la de antes en `~/.config`: con
/// otra carpeta, Syncthing crearía un equipo nuevo sin las carpetas de siempre.
#[cfg(target_os = "linux")]
fn linux_home(home: &Path, xdg_state: Option<PathBuf>, xdg_config: Option<PathBuf>) -> PathBuf {
    let ours = home.join(".local/state/syncthing");
    let state = xdg_state.as_ref().map(|d| d.join("syncthing"));
    let config = xdg_config.map(|d| d.join("syncthing"));
    [Some(ours.clone()), state.clone(), config, Some(home.join(".config/syncthing"))]
        .into_iter()
        .flatten()
        .find(|d| d.join("config.xml").is_file())
        .unwrap_or_else(|| state.unwrap_or(ours))
}

fn our_syncthing_dir(app: &AppHandle) -> PathBuf {
    app.path()
        .app_config_dir()
        .unwrap_or_else(|_| std::env::temp_dir())
        .join("syncthing")
}

#[cfg(windows)]
const SYNCTHING_BIN_NAME: &str = "syncthing.exe";
#[cfg(not(windows))]
const SYNCTHING_BIN_NAME: &str = "syncthing";

fn vendored_syncthing_path(app: &AppHandle) -> PathBuf {
    crate::tools_dir(app).join("SyncManager").join("vendor").join(SYNCTHING_BIN_NAME)
}

// En Linux y macOS se prefiere el Syncthing del sistema.
#[cfg(not(windows))]
fn system_syncthing_path() -> Option<PathBuf> {
    crate::hostenv::on_path("syncthing")
}

fn syncthing_exe_path(app: &AppHandle) -> Option<PathBuf> {
    let vendored = vendored_syncthing_path(app);
    if vendored.exists() {
        return Some(vendored);
    }
    let ours = our_syncthing_dir(app).join(SYNCTHING_BIN_NAME);
    if ours.exists() {
        return Some(ours);
    }
    #[cfg(not(windows))]
    if let Some(system) = system_syncthing_path() {
        return Some(system);
    }
    None
}

fn read_api_key() -> Option<String> {
    let cfg = syncthing_home_dir().join("config.xml");
    let text = std::fs::read_to_string(cfg).ok()?;
    let start = text.find("<apikey>")? + "<apikey>".len();
    let end = text[start..].find("</apikey>")? + start;
    let key = text[start..end].trim().to_string();
    if key.is_empty() { None } else { Some(key) }
}

#[cfg(windows)]
fn spawn_hidden(exe: &Path, args: &[&str]) -> std::io::Result<std::process::Child> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x08000000;
    std::process::Command::new(exe)
        .args(args)
        .creation_flags(CREATE_NO_WINDOW)
        .spawn()
}

#[cfg(not(windows))]
fn spawn_hidden(exe: &Path, args: &[&str]) -> std::io::Result<std::process::Child> {
    crate::hostenv::std_command(exe).args(args).spawn()
}

async fn st_ping() -> bool {
    match read_api_key() {
        Some(key) => HTTP_ST
            .get(format!("{ST_BASE}/rest/system/ping"))
            .header("X-API-Key", key)
            .send()
            .await
            .map(|r| r.status().is_success())
            .unwrap_or(false),
        None => false,
    }
}

async fn st_get(path: &str) -> Result<serde_json::Value, String> {
    let key = read_api_key().ok_or("Syncthing no está corriendo (sin api key todavía)")?;
    let resp = HTTP_ST
        .get(format!("{ST_BASE}{path}"))
        .header("X-API-Key", key)
        .send()
        .await
        .map_err(|e| e.to_string())?;
    if !resp.status().is_success() {
        return Err(format!("Syncthing respondió {}", resp.status()));
    }
    resp.json().await.map_err(|e| e.to_string())
}

async fn st_put(path: &str, body: &serde_json::Value) -> Result<(), String> {
    let key = read_api_key().ok_or("Syncthing no está corriendo (sin api key todavía)")?;
    let resp = HTTP_ST
        .put(format!("{ST_BASE}{path}"))
        .header("X-API-Key", key)
        .json(body)
        .send()
        .await
        .map_err(|e| e.to_string())?;
    if !resp.status().is_success() {
        let msg = resp.text().await.unwrap_or_default();
        return Err(format!("Syncthing rechazó el cambio: {msg}"));
    }
    Ok(())
}

async fn st_delete(path: &str) -> Result<(), String> {
    let key = read_api_key().ok_or("Syncthing no está corriendo (sin api key todavía)")?;
    let resp = HTTP_ST
        .delete(format!("{ST_BASE}{path}"))
        .header("X-API-Key", key)
        .send()
        .await
        .map_err(|e| e.to_string())?;
    if !resp.status().is_success() {
        return Err(format!("Syncthing respondió {}", resp.status()));
    }
    Ok(())
}

async fn st_post(path: &str) -> Result<(), String> {
    let key = read_api_key().ok_or("Syncthing no está corriendo (sin api key todavía)")?;
    let resp = HTTP_ST
        .post(format!("{ST_BASE}{path}"))
        .header("X-API-Key", key)
        .send()
        .await
        .map_err(|e| e.to_string())?;
    if !resp.status().is_success() {
        return Err(format!("Syncthing respondió {}", resp.status()));
    }
    Ok(())
}

// ══════════════════════════════════════════════════════════════════════════
//  DESCARGA DEL BINARIO PROPIO
// ══════════════════════════════════════════════════════════════════════════

/// Si un archivo de la release es el de este sistema.
fn is_our_asset(name: &str) -> bool {
    #[cfg(windows)]
    { name.contains("windows-amd64") && name.ends_with(".zip") }
    // "linux-amd64" no coincide con ninguna otra arquitectura.
    #[cfg(target_os = "linux")]
    { name.contains("linux-amd64") && name.ends_with(".tar.gz") }
    #[cfg(target_os = "macos")]
    {
        let arch = if cfg!(target_arch = "aarch64") { "arm64" } else { "amd64" };
        name.starts_with(&format!("syncthing-macos-{arch}-")) && name.ends_with(".zip")
    }
}

// El binario es el archivo con su nombre dentro de la carpeta de la versión (no
// el script que hay en etc/).
fn is_the_binary(path: &Path) -> bool {
    path.file_name().and_then(|n| n.to_str()) == Some(SYNCTHING_BIN_NAME)
        && !path.components().any(|c| c.as_os_str() == "etc")
}

// Windows y macOS publican un .zip; Linux un .tar.gz.
#[cfg(not(target_os = "linux"))]
fn extract_binary(bytes: &[u8], dest: &Path) -> Result<(), String> {
    let mut archive = zip::ZipArchive::new(std::io::Cursor::new(bytes)).map_err(|e| e.to_string())?;
    for i in 0..archive.len() {
        let mut file = archive.by_index(i).map_err(|e| e.to_string())?;
        let wanted = is_the_binary(Path::new(file.name().map_err(|e| e.to_string())?.as_ref()));
        if file.is_file() && wanted {
            let mut out = std::fs::File::create(dest).map_err(|e| e.to_string())?;
            std::io::copy(&mut file, &mut out).map_err(|e| e.to_string())?;
            return Ok(());
        }
    }
    Err("No se encontró Syncthing dentro del archivo descargado".to_string())
}

#[cfg(target_os = "linux")]
fn extract_binary(bytes: &[u8], dest: &Path) -> Result<(), String> {
    let mut archive = tar::Archive::new(flate2::read::GzDecoder::new(bytes));
    for entry in archive.entries().map_err(|e| e.to_string())? {
        let mut entry = entry.map_err(|e| e.to_string())?;
        if is_the_binary(&entry.path().map_err(|e| e.to_string())?) {
            let mut out = std::fs::File::create(dest).map_err(|e| e.to_string())?;
            std::io::copy(&mut entry, &mut out).map_err(|e| e.to_string())?;
            return Ok(());
        }
    }
    Err("No se encontró Syncthing dentro del archivo descargado".to_string())
}

/// Descarga el binario propio de Syncthing desde su última release.
async fn download_and_extract_syncthing(dest_dir: &Path) -> Result<PathBuf, String> {
    std::fs::create_dir_all(dest_dir).map_err(|e| e.to_string())?;

    let bytes = crate::fetch::latest_release_file("syncthing/syncthing", is_our_asset, "sha256sum.txt.asc")
        .await
        .map_err(|e| format!("No se pudo descargar Syncthing: {e}"))?;

    // A un temporal y luego renombrar: uno a medias quedaría como instalado.
    let dest = dest_dir.join(SYNCTHING_BIN_NAME);
    let partial = dest.with_extension("part");
    extract_binary(&bytes, &partial)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&partial, std::fs::Permissions::from_mode(0o755)).map_err(|e| e.to_string())?;
    }
    std::fs::rename(&partial, &dest).map_err(|e| e.to_string())?;
    Ok(dest)
}

#[tauri::command]
pub async fn st_ensure_binary(app: AppHandle) -> Result<(), String> {
    if syncthing_exe_path(&app).is_some() {
        return Ok(());
    }
    let dest_dir = our_syncthing_dir(&app);
    download_and_extract_syncthing(&dest_dir).await?;
    Ok(())
}

// ══════════════════════════════════════════════════════════════════════════
//  ARRANCAR / PARAR / ESTADO
// ══════════════════════════════════════════════════════════════════════════

// ¿Lo inició esta sesión y sigue en marcha?
pub fn is_running() -> bool {
    SYNCTHING_CHILD.lock().map(|g| g.is_some()).unwrap_or(false)
}

#[tauri::command]
pub async fn st_start(app: AppHandle) -> Result<(), String> {
    if st_ping().await {
        return Ok(());
    }

    let exe = syncthing_exe_path(&app)
        .ok_or("Syncthing no está descargado todavía -- usa \"Descargar Syncthing\" primero")?;
    let home = syncthing_home_dir();
    std::fs::create_dir_all(&home).map_err(|e| e.to_string())?;
    let home_str = home.to_string_lossy().to_string();

    let child = spawn_hidden(&exe, &["--no-browser", "--no-restart", "--home", &home_str])
        .map_err(|e| format!("No se pudo iniciar Syncthing: {e}"))?;

    {
        let mut g = SYNCTHING_CHILD.lock().map_err(|_| "lock envenenado".to_string())?;
        *g = Some(child);
    }

    for _ in 0..30 {
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
        if st_ping().await {
            return Ok(());
        }
    }
    Err("Syncthing no respondió a tiempo tras iniciar".to_string())
}

#[tauri::command]
pub async fn st_stop() -> Result<(), String> {
    // Preferir apagado gracioso vía la API si responde; si no, matar el
    // proceso a la fuerza (o no hacer nada si ya estaba muerto).
    if let Some(key) = read_api_key() {
        let _ = HTTP_ST
            .post(format!("{ST_BASE}/rest/system/shutdown"))
            .header("X-API-Key", key)
            .send()
            .await;
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    }
    if let Ok(mut g) = SYNCTHING_CHILD.lock() {
        if let Some(mut child) = g.take() {
            let _ = child.kill();
        }
    }
    Ok(())
}

#[derive(Serialize)]
pub struct StStatus {
    pub running: bool,
    pub my_id: Option<String>,
    pub version: Option<String>,
    pub binary_installed: bool,
}

#[tauri::command]
pub async fn st_status(app: AppHandle) -> Result<StStatus, String> {
    let binary_installed = syncthing_exe_path(&app).is_some();
    if !st_ping().await {
        return Ok(StStatus { running: false, my_id: None, version: None, binary_installed });
    }
    let sys = st_get("/rest/system/status").await.ok();
    let my_id = sys
        .as_ref()
        .and_then(|v| v.get("myID"))
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    let ver = st_get("/rest/system/version").await.ok();
    let version = ver
        .and_then(|v| v.get("version").and_then(|x| x.as_str()).map(|s| s.to_string()));
    Ok(StStatus { running: true, my_id, version, binary_installed })
}

// ══════════════════════════════════════════════════════════════════════════
//  CARPETAS
// ══════════════════════════════════════════════════════════════════════════

fn random_id_part() -> String {
    use sha2::{Digest, Sha256};
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let mut hasher = Sha256::new();
    hasher.update(nanos.to_le_bytes());
    hasher.update(std::process::id().to_le_bytes());
    let hash = hasher.finalize();
    hash.iter().take(4).map(|b| format!("{b:02x}")).collect::<String>()
}

#[tauri::command]
pub async fn st_get_folders() -> Result<serde_json::Value, String> {
    st_get("/rest/config/folders").await
}

#[tauri::command]
pub async fn st_get_folder_status(id: String) -> Result<serde_json::Value, String> {
    st_get(&format!("/rest/db/status?folder={id}")).await
}

/// Cuánto lleva de una carpeta un dispositivo remoto: sirve para mostrar
/// «Enviando» cuando el otro equipo está recibiendo de este.
#[tauri::command]
pub async fn st_folder_completion(folder: String, device: String) -> Result<serde_json::Value, String> {
    let ok = |s: &str| !s.is_empty() && s.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'));
    if !ok(&folder) || !ok(&device) {
        return Err("Identificador no válido".into());
    }
    st_get(&format!("/rest/db/completion?folder={folder}&device={device}")).await
}

#[tauri::command]
pub async fn st_add_folder(path: String, label: String, folder_type: Option<String>) -> Result<(), String> {
    let my_id = st_get("/rest/system/status")
        .await?
        .get("myID")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
        .ok_or("No se pudo leer el ID de este dispositivo")?;
    let id = format!("{}-{}", random_id_part(), random_id_part());
    let body = serde_json::json!({
        "id": id,
        "label": label,
        "path": path,
        "type": folder_type.unwrap_or_else(|| "sendreceive".to_string()),
        "devices": [{ "deviceID": my_id }],
    });
    st_put(&format!("/rest/config/folders/{id}"), &body).await
}

#[tauri::command]
pub async fn st_remove_folder(id: String) -> Result<(), String> {
    st_delete(&format!("/rest/config/folders/{id}")).await
}

#[tauri::command]
pub async fn st_set_folder_paused(id: String, paused: bool) -> Result<(), String> {
    let mut folder = st_get(&format!("/rest/config/folders/{id}")).await?;
    folder["paused"] = serde_json::Value::Bool(paused);
    st_put(&format!("/rest/config/folders/{id}"), &folder).await
}

// Lee la configuración de la carpeta y cambia solo los campos que llegan.
#[tauri::command]
pub async fn st_update_folder(id: String, folder_type: Option<String>, fs_watcher_enabled: Option<bool>) -> Result<(), String> {
    let mut folder = st_get(&format!("/rest/config/folders/{id}")).await?;
    if let Some(t) = folder_type {
        folder["type"] = serde_json::Value::String(t);
    }
    if let Some(w) = fs_watcher_enabled {
        folder["fsWatcherEnabled"] = serde_json::Value::Bool(w);
    }
    st_put(&format!("/rest/config/folders/{id}"), &folder).await
}

// ── Solicitudes pendientes ──
// Carpetas ofrecidas por otro dispositivo: Syncthing no las sincroniza hasta que
// se aceptan con una ruta local.
#[tauri::command]
pub async fn st_pending_folders() -> Result<serde_json::Value, String> {
    st_get("/rest/cluster/pending/folders").await
}

#[tauri::command]
pub async fn st_accept_pending_folder(id: String, path: String, label: String, device_id: String) -> Result<(), String> {
    let body = serde_json::json!({
        "id": id,
        "label": label,
        "path": path,
        "type": "sendreceive",
        "devices": [{ "deviceID": device_id }],
    });
    st_put(&format!("/rest/config/folders/{id}"), &body).await
}

// Rechazar una oferta sin aceptarla: se anota en la lista de "ignoradas"
// del dispositivo que la ofreció, para que Syncthing deje de mostrarla
// como pendiente cada vez.
#[tauri::command]
pub async fn st_dismiss_pending_folder(id: String, label: String, device_id: String) -> Result<(), String> {
    let mut device = st_get(&format!("/rest/config/devices/{device_id}")).await?;
    let ignored = device
        .get_mut("ignoredFolders")
        .and_then(|v| v.as_array_mut())
        .ok_or("Config de dispositivo con forma inesperada")?;
    let already = ignored.iter().any(|f| f.get("id").and_then(|v| v.as_str()) == Some(id.as_str()));
    if !already {
        ignored.push(serde_json::json!({ "id": id, "label": label }));
    }
    st_put(&format!("/rest/config/devices/{device_id}"), &device).await
}

// ══════════════════════════════════════════════════════════════════════════
//  DISPOSITIVOS
// ══════════════════════════════════════════════════════════════════════════

#[tauri::command]
pub async fn st_get_devices() -> Result<serde_json::Value, String> {
    st_get("/rest/config/devices").await
}

#[tauri::command]
pub async fn st_add_device(id: String, name: String) -> Result<(), String> {
    let body = serde_json::json!({
        "deviceID": id,
        "name": name,
        "addresses": ["dynamic"],
    });
    st_put(&format!("/rest/config/devices/{id}"), &body).await
}

#[tauri::command]
pub async fn st_remove_device(id: String) -> Result<(), String> {
    st_delete(&format!("/rest/config/devices/{id}")).await
}

#[tauri::command]
pub async fn st_share_folder(folder_id: String, device_id: String, share: bool) -> Result<(), String> {
    let mut folder = st_get(&format!("/rest/config/folders/{folder_id}")).await?;
    let devices = folder
        .get_mut("devices")
        .and_then(|v| v.as_array_mut())
        .ok_or("Config de carpeta con forma inesperada")?;
    let already = devices
        .iter()
        .any(|d| d.get("deviceID").and_then(|v| v.as_str()) == Some(device_id.as_str()));
    if share && !already {
        devices.push(serde_json::json!({ "deviceID": device_id }));
    } else if !share {
        devices.retain(|d| d.get("deviceID").and_then(|v| v.as_str()) != Some(device_id.as_str()));
    }
    st_put(&format!("/rest/config/folders/{folder_id}"), &folder).await
}

#[tauri::command]
pub async fn st_connections() -> Result<serde_json::Value, String> {
    st_get("/rest/system/connections").await
}

// ══════════════════════════════════════════════════════════════════════════
//  QR PARA EMPAREJAR EL CELULAR
// ══════════════════════════════════════════════════════════════════════════
// La app de Syncthing en el celular tiene "agregar dispositivo remoto ->
// escanear código QR" -- generarlo aquí evita tener que copiar a mano el ID
// de 7 grupos de 7 caracteres. Se arma el SVG a mano (un <rect> por módulo
// oscuro) para no necesitar el feature "svg" del crate ni ninguna otra
// dependencia extra -- QrCode::to_colors() ya da todo lo que hace falta.
/// SVG del QR de un texto cualquiera. No depende de que Syncthing esté
/// encendido: el ID del dispositivo no cambia mientras exista su certificado.
fn qr_svg(text: &str) -> Result<String, String> {
    let code = qrcode::QrCode::new(text.as_bytes()).map_err(|e| e.to_string())?;
    let width = code.width();
    let colors = code.to_colors();
    let scale: usize = 6;
    let quiet: usize = 4 * scale;
    let size = width * scale + quiet * 2;

    let mut svg = format!(
        r##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {size} {size}" width="{size}" height="{size}"><rect width="{size}" height="{size}" fill="#ffffff"/>"##
    );
    for y in 0..width {
        for x in 0..width {
            if colors[y * width + x] == qrcode::Color::Dark {
                svg.push_str(&format!(
                    r##"<rect x="{}" y="{}" width="{scale}" height="{scale}" fill="#000000"/>"##,
                    x * scale + quiet,
                    y * scale + quiet
                ));
            }
        }
    }
    svg.push_str("</svg>");
    Ok(svg)
}

/// QR de un ID ya conocido (por ejemplo el guardado de la última vez),
/// sin necesidad de que Syncthing esté encendido.
#[tauri::command]
pub fn st_qr_svg(text: String) -> Result<String, String> {
    qr_svg(text.trim())
}

/// Lee el ID del dispositivo con el propio binario, sin arrancar el daemon.
/// Syncthing 2 usa el subcomando `device-id`; el 1 usaba `--device-id`.
#[tauri::command]
pub async fn st_device_id_offline(app: AppHandle) -> Result<String, String> {
    let exe = syncthing_exe_path(&app).ok_or("Syncthing no está descargado todavía")?;
    let home = syncthing_home_dir();
    if !home.join("cert.pem").exists() {
        return Err("Todavía no hay identidad: se crea al encender Sync por primera vez".to_string());
    }
    let home_str = home.to_string_lossy().to_string();
    for args in [vec!["device-id", "--home", &home_str], vec!["--device-id", "--home", &home_str]] {
        let out = crate::hostenv::tokio_command(&exe)
            .args(&args)
            .stdin(std::process::Stdio::null())
            .output()
            .await;
        if let Ok(o) = out {
            let id = String::from_utf8_lossy(&o.stdout).trim().to_string();
            if o.status.success() && id.len() >= 50 && id.contains('-') {
                return Ok(id);
            }
        }
    }
    Err("No se pudo leer el ID de este dispositivo".to_string())
}

// ── Íconos de carpeta ──
// Íconos de carpeta: propios de Atelier, Syncthing no los conoce.
use std::collections::HashMap;

fn folder_icons_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join("syncthing_folder_icons.json"))
}

#[tauri::command]
pub async fn st_get_folder_icons(app: AppHandle) -> Result<HashMap<String, String>, String> {
    let path = folder_icons_path(&app)?;
    if !path.exists() {
        return Ok(HashMap::new());
    }
    let s = std::fs::read_to_string(&path).map_err(|e| e.to_string())?;
    Ok(serde_json::from_str(&s).unwrap_or_default())
}

#[tauri::command]
pub async fn st_set_folder_icon(app: AppHandle, id: String, icon: String) -> Result<(), String> {
    let path = folder_icons_path(&app)?;
    let mut map: HashMap<String, String> = if path.exists() {
        serde_json::from_str(&std::fs::read_to_string(&path).map_err(|e| e.to_string())?).unwrap_or_default()
    } else {
        HashMap::new()
    };
    map.insert(id, icon);
    let s = serde_json::to_string_pretty(&map).map_err(|e| e.to_string())?;
    std::fs::write(&path, s).map_err(|e| e.to_string())
}

// ══════════════════════════════════════════════════════════════════════════
//  CONFLICTOS DE SINCRONIZACIÓN
// ══════════════════════════════════════════════════════════════════════════
// Cuando Syncthing no puede resolver solo un cambio (el mismo archivo se
// editó en dos dispositivos a la vez), NO pisa nada -- deja el archivo
// original tal cual (con la versión que le haya tocado localmente) y crea
// una copia aparte por cada otra versión en conflicto, con este patrón de
// nombre: "archivo.sync-conflict-20240101-120000-ABCDEFG.ext" (fecha+hora
// del cambio, y los primeros 7 caracteres del ID del dispositivo que la
// generó). Syncthing en sí NO tiene ningún endpoint que liste esto ni
// ninguna UI para resolverlo -- el usuario tiene que ir a buscar los
// archivos a mano. Esto arma esa lista (recorriendo el disco de cada
// carpeta sincronizada, agrupando por archivo original) y deja elegir con
// qué versión quedarse con un clic.
static CONFLICT_RE: once_cell::sync::Lazy<regex::Regex> = once_cell::sync::Lazy::new(|| {
    regex::Regex::new(r"^(.+)\.sync-conflict-\d{8}-\d{6}-([A-Za-z0-9]{7})(\.[^./\\]*)?$").unwrap()
});

/// Reconstruye el nombre del archivo ORIGINAL (sin el sufijo
/// ".sync-conflict-...") y el ID corto del dispositivo que generó esta
/// copia, a partir del nombre de un archivo en conflicto.
fn parse_conflict_name(file_name: &str) -> Option<(String, String)> {
    let caps = CONFLICT_RE.captures(file_name)?;
    let base = caps.get(1)?.as_str();
    let short_id = caps.get(2)?.as_str().to_string();
    let ext = caps.get(3).map(|m| m.as_str()).unwrap_or("");
    Some((format!("{base}{ext}"), short_id))
}

// Ignora las carpetas internas de Syncthing (marcador de carpeta y
// versionado) -- nunca van a tener archivos en conflicto de verdad, y
// .stversions en particular puede tener MUCHOS archivos viejos que solo
// harían más lento el recorrido sin ningún beneficio.
fn should_skip_dir(name: &str) -> bool {
    name == ".stfolder" || name == ".stversions" || name.starts_with(".git")
}

fn scan_dir_for_conflicts(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        let path = entry.path();
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        // Sin seguir enlaces: pueden salir de la carpeta o dar vueltas sin fin.
        if entry.file_type().is_ok_and(|t| t.is_dir()) {
            if !should_skip_dir(&name_str) {
                scan_dir_for_conflicts(&path, out);
            }
        } else if name_str.contains(".sync-conflict-") {
            out.push(path);
        }
    }
}

fn file_meta(path: &Path) -> (u64, u64) {
    match std::fs::metadata(path) {
        Ok(m) => {
            let modified = m
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_secs())
                .unwrap_or(0);
            (modified, m.len())
        }
        Err(_) => (0, 0),
    }
}

#[derive(Serialize, Clone)]
pub struct ConflictVariant {
    pub path: String,
    /// true = es el archivo tal cual está en la carpeta hoy (sin el sufijo
    /// de conflicto); false = una de las copias ".sync-conflict-...".
    pub is_original: bool,
    pub device_short_id: Option<String>,
    pub device_name: Option<String>,
    pub modified_secs: u64,
    pub size_bytes: u64,
}

#[derive(Serialize)]
pub struct ConflictGroup {
    pub folder_id: String,
    pub folder_label: String,
    pub base_path: String,
    pub file_name: String,
    // Ordenadas de más reciente a más vieja (ver modified_secs) -- el
    // frontend marca la primera como "más reciente" directamente por
    // posición, sin tener que volver a comparar fechas.
    pub variants: Vec<ConflictVariant>,
}

#[tauri::command]
pub async fn st_list_conflicts() -> Result<Vec<ConflictGroup>, String> {
    let folders = st_get("/rest/config/folders").await?;
    let devices = st_get("/rest/config/devices")
        .await
        .unwrap_or(serde_json::Value::Array(vec![]));

    // ID completo -> nombre configurado, para poder mostrar "iPhone de
    // Juan" en vez del ID corto crudo cuando se conoce el dispositivo.
    let device_names: HashMap<String, String> = devices
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|d| {
                    let id = d.get("deviceID")?.as_str()?.to_string();
                    let name = d.get("name")?.as_str()?.to_string();
                    if name.is_empty() { None } else { Some((id, name)) }
                })
                .collect()
        })
        .unwrap_or_default();

    let mut out: Vec<ConflictGroup> = Vec::new();

    for f in folders.as_array().cloned().unwrap_or_default() {
        let folder_id = f.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
        if folder_id.is_empty() {
            continue;
        }
        let folder_label = f
            .get("label")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .unwrap_or(&folder_id)
            .to_string();
        let folder_path = f.get("path").and_then(|v| v.as_str()).unwrap_or("").to_string();
        if folder_path.is_empty() {
            continue;
        }
        let root = PathBuf::from(&folder_path);
        if !root.is_dir() {
            continue;
        }

        let mut conflict_files = Vec::new();
        scan_dir_for_conflicts(&root, &mut conflict_files);
        if conflict_files.is_empty() {
            continue;
        }

        // Agrupa las copias en conflicto por su archivo original -- puede
        // haber más de una copia por original si más de un OTRO
        // dispositivo tenía una versión distinta al mismo tiempo.
        let mut by_base: HashMap<PathBuf, Vec<(PathBuf, String)>> = HashMap::new();
        for cf in conflict_files {
            let Some(file_name) = cf.file_name().and_then(|n| n.to_str()) else { continue };
            let Some((orig_name, short_id)) = parse_conflict_name(file_name) else { continue };
            let base_path = cf.with_file_name(orig_name);
            by_base.entry(base_path).or_default().push((cf, short_id));
        }

        for (base_path, conflicts) in by_base {
            let mut variants = Vec::new();
            if base_path.is_file() {
                let (modified_secs, size_bytes) = file_meta(&base_path);
                variants.push(ConflictVariant {
                    path: base_path.to_string_lossy().to_string(),
                    is_original: true,
                    device_short_id: None,
                    device_name: None,
                    modified_secs,
                    size_bytes,
                });
            }
            for (cf, short_id) in &conflicts {
                let (modified_secs, size_bytes) = file_meta(cf);
                let device_name = device_names
                    .iter()
                    .find(|(id, _)| id.starts_with(short_id.as_str()))
                    .map(|(_, name)| name.clone());
                variants.push(ConflictVariant {
                    path: cf.to_string_lossy().to_string(),
                    is_original: false,
                    device_short_id: Some(short_id.clone()),
                    device_name,
                    modified_secs,
                    size_bytes,
                });
            }
            if variants.len() < 2 {
                continue;
            }
            variants.sort_by(|a, b| b.modified_secs.cmp(&a.modified_secs));
            let file_name = base_path
                .file_name()
                .map(|n| n.to_string_lossy().to_string())
                .unwrap_or_default();
            out.push(ConflictGroup {
                folder_id: folder_id.clone(),
                folder_label: folder_label.clone(),
                base_path: base_path.to_string_lossy().to_string(),
                file_name,
                variants,
            });
        }
    }

    out.sort_by(|a, b| a.file_name.to_lowercase().cmp(&b.file_name.to_lowercase()));
    Ok(out)
}

fn apply_version(base: &Path, keep: &Path) -> Result<(), String> {
    if keep == base {
        return Ok(());
    }
    // Copia aparte y renombrado: con el disco lleno, el original sigue entero.
    // Syncthing no replica los archivos con este nombre.
    let tmp = base.with_file_name(format!(".syncthing.atelier-{}.tmp", std::process::id()));
    std::fs::copy(keep, &tmp)
        .and_then(|_| std::fs::rename(&tmp, base))
        .map_err(|e| {
            let _ = std::fs::remove_file(&tmp);
            format!("No se pudo aplicar la versión elegida: {e}")
        })
}

// Aplica la versión elegida (si no es ya la original, copia su contenido
// encima del archivo original) y borra TODAS las copias ".sync-conflict-"
// del grupo -- la elegida ya quedó copiada, y las demás simplemente ya no
// hacen falta. Le pide a Syncthing que re-escanee la carpeta al final para
// que el resultado se sincronice al resto de los dispositivos de una, sin
// esperar al próximo ciclo de escaneo automático.
#[tauri::command]
pub async fn st_resolve_conflict(
    folder_id: String,
    base_path: String,
    keep_path: String,
    all_paths: Vec<String>,
) -> Result<(), String> {
    let base = PathBuf::from(&base_path);
    let keep = PathBuf::from(&keep_path);
    apply_version(&base, &keep)?;
    for p in &all_paths {
        let pb = PathBuf::from(p);
        if pb != base {
            let _ = std::fs::remove_file(&pb);
        }
    }
    let _ = st_post(&format!("/rest/db/scan?folder={folder_id}")).await;
    Ok(())
}

// ══════════════════════════════════════════════════════════════════════════
//  Archivos duplicados: protección extra pedida por el usuario, separada
//  de los conflictos de sincronización: aquí no hay ningún ".sync-conflict-"
//  de por medio, son archivos con contenido IDÉNTICO que quedaron
//  duplicados dentro de la misma carpeta sincronizada (copiados a mano dos
//  veces, guardados con otro nombre sin darse cuenta, etc.) -- Syncthing no
//  avisa nada de esto por su cuenta, solo replica lo que ya está.
// ══════════════════════════════════════════════════════════════════════════

fn scan_dir_for_files(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        let path = entry.path();
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        let Ok(kind) = entry.file_type() else { continue };
        // Un enlace no es una copia: borrarlo como «duplicado» podría llevarse
        // el único archivo que hay detrás.
        if kind.is_symlink() {
            continue;
        }
        if kind.is_dir() {
            if !should_skip_dir(&name_str) {
                scan_dir_for_files(&path, out);
            }
        } else if !name_str.contains(".sync-conflict-") {
            // Las copias en conflicto ya tienen su propia sección -- aquí
            // solo interesan archivos "normales" que resultaron ser
            // idénticos entre sí.
            out.push(path);
        }
    }
}

fn hash_file(path: &Path) -> Option<String> {
    use sha2::{Digest, Sha256};
    let mut file = std::fs::File::open(path).ok()?;
    let mut hasher = Sha256::new();
    std::io::copy(&mut file, &mut hasher).ok()?;
    Some(format!("{:x}", hasher.finalize()))
}

#[derive(Serialize)]
pub struct DuplicateGroup {
    pub folder_id: String,
    pub folder_label: String,
    pub size_bytes: u64,
    // Todas las rutas con exactamente el mismo contenido (mismo tamaño Y
    // mismo hash, ver find_duplicates_in_folder).
    pub paths: Vec<String>,
}

fn find_duplicates_in_folder(root: &Path, folder_id: &str, folder_label: &str) -> Vec<DuplicateGroup> {
    let mut files = Vec::new();
    scan_dir_for_files(root, &mut files);

    // Paso 1: agrupar por tamaño -- comparar el contenido de TODO contra
    // TODO sería carísimo en una carpeta grande; el tamaño exacto es un
    // filtro casi gratis (un stat, no una lectura completa) que descarta la
    // enorme mayoría de archivos sin abrir ni un byte de más.
    let mut by_size: std::collections::HashMap<u64, Vec<PathBuf>> = std::collections::HashMap::new();
    for p in files {
        if let Ok(meta) = std::fs::metadata(&p) {
            let len = meta.len();
            if len == 0 {
                continue; // archivos vacíos no cuentan como "duplicado" útil
            }
            by_size.entry(len).or_default().push(p);
        }
    }

    let mut out = Vec::new();
    for (size, paths) in by_size {
        if paths.len() < 2 {
            continue;
        }
        // Paso 2: recién para estos pocos candidatos (mismo tamaño exacto)
        // se hashea el contenido completo para confirmar que son
        // realmente idénticos byte a byte, no solo del mismo largo.
        let mut by_hash: std::collections::HashMap<String, Vec<PathBuf>> = std::collections::HashMap::new();
        for p in paths {
            if let Some(h) = hash_file(&p) {
                by_hash.entry(h).or_default().push(p);
            }
        }
        for group in by_hash.into_values() {
            if group.len() < 2 {
                continue;
            }
            out.push(DuplicateGroup {
                folder_id: folder_id.to_string(),
                folder_label: folder_label.to_string(),
                size_bytes: size,
                paths: group.iter().map(|p| p.to_string_lossy().to_string()).collect(),
            });
        }
    }
    out
}

#[tauri::command]
pub async fn st_find_duplicate_files() -> Result<Vec<DuplicateGroup>, String> {
    let folders = st_get("/rest/config/folders").await?;
    let mut out: Vec<DuplicateGroup> = Vec::new();

    for f in folders.as_array().cloned().unwrap_or_default() {
        let folder_id = f.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
        if folder_id.is_empty() {
            continue;
        }
        let folder_label = f
            .get("label")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .unwrap_or(&folder_id)
            .to_string();
        let folder_path = f.get("path").and_then(|v| v.as_str()).unwrap_or("").to_string();
        if folder_path.is_empty() {
            continue;
        }
        let root = PathBuf::from(&folder_path);
        if !root.is_dir() {
            continue;
        }

        let groups = tokio::task::spawn_blocking(move || find_duplicates_in_folder(&root, &folder_id, &folder_label))
            .await
            .unwrap_or_default();
        out.extend(groups);
    }

    // Los que más espacio desperdician primero -- son los que más vale la
    // pena que el usuario revise.
    out.sort_by(|a, b| (b.size_bytes * b.paths.len() as u64).cmp(&(a.size_bytes * a.paths.len() as u64)));
    Ok(out)
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::*;

    fn folder(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("atelier-sync-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    // /proc/self/mem se deja abrir pero no leer: la copia falla a medio camino.
    #[test]
    fn a_failed_conflict_resolution_leaves_the_file_as_it_was() {
        let dir = folder("conflicto");
        let base = dir.join("notas.txt");
        std::fs::write(&base, "lo que tenía").unwrap();
        assert!(apply_version(&base, Path::new("/proc/self/mem")).is_err());
        let kept = std::fs::read_to_string(&base).unwrap();
        let files = std::fs::read_dir(&dir).unwrap().count();
        std::fs::remove_dir_all(&dir).unwrap();
        assert_eq!((kept.as_str(), files), ("lo que tenía", 1));
    }

    #[test]
    fn links_are_not_duplicates_of_what_they_point_to() {
        let dir = folder("enlaces");
        std::fs::create_dir_all(dir.join("Fotos")).unwrap();
        std::fs::write(dir.join("Fotos/playa.jpg"), b"una sola foto").unwrap();
        std::os::unix::fs::symlink(dir.join("Fotos"), dir.join("Atajo")).unwrap();
        std::os::unix::fs::symlink(dir.join("Fotos/playa.jpg"), dir.join("otra.jpg")).unwrap();
        let found = find_duplicates_in_folder(&dir, "id", "Carpeta");
        std::fs::remove_dir_all(&dir).unwrap();
        assert!(found.is_empty(), "{:?}", found[0].paths);
    }

    #[test]
    fn hashing_a_huge_file_does_not_load_it_in_memory() {
        let peak = || -> u64 {
            let status = std::fs::read_to_string("/proc/self/status").unwrap();
            status.lines().find_map(|l| l.strip_prefix("VmHWM:")).unwrap().trim().trim_end_matches(" kB").parse().unwrap()
        };
        let dir = folder("enorme");
        let file = dir.join("video.mkv");
        std::fs::File::create(&file).unwrap().set_len(1 << 30).unwrap();
        let before = peak();
        assert!(hash_file(&file).is_some());
        let grew = peak() - before;
        std::fs::remove_dir_all(&dir).unwrap();
        assert!(grew < 400_000, "{grew} kB");
    }

    #[test]
    fn an_old_setup_in_config_is_still_used() {
        let dir = folder("home");
        let fresh = linux_home(&dir, None, None);
        std::fs::create_dir_all(dir.join(".config/syncthing")).unwrap();
        std::fs::write(dir.join(".config/syncthing/config.xml"), "<configuration/>").unwrap();
        let old = linux_home(&dir, None, None);
        std::fs::create_dir_all(dir.join(".local/state/syncthing")).unwrap();
        std::fs::write(dir.join(".local/state/syncthing/config.xml"), "<configuration/>").unwrap();
        let both = linux_home(&dir, None, None);
        std::fs::remove_dir_all(&dir).unwrap();
        assert_eq!(fresh, dir.join(".local/state/syncthing"));
        assert_eq!(old, dir.join(".config/syncthing"));
        assert_eq!(both, dir.join(".local/state/syncthing"));
    }
}
