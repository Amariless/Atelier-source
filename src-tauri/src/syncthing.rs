// syncthing.rs — panel de control para Syncthing, manejado 100% por Alejo
// Tools (no depende de tener SyncTrayzor corriendo).
//
// Reutiliza la MISMA carpeta "home" de Syncthing que ya usa SyncTrayzor
// (%LOCALAPPDATA%\Syncthing, la que Syncthing usa por default si no se le
// pasa --home) -- así conserva la identidad del dispositivo, carpetas y
// pares que el usuario ya haya configurado antes con SyncTrayzor, en vez
// de arrancar de cero.
//
// El binario de Syncthing en sí NO se reutiliza del de SyncTrayzor --
// probado en vivo contra la instalación real, el syncthing.exe que trae
// SyncTrayzor es una versión vieja que no puede leer el config.xml ya
// existente (v52) porque solo entiende hasta v51 ("config file version is
// newer than supported version"). En vez de depender de que SyncTrayzor
// esté actualizado, Alejo Tools descarga y administra su PROPIA copia
// (siempre la última versión oficial de GitHub), guardada en su propia
// carpeta de datos -- así esto no depende de SyncTrayzor para nada, ni
// para correr ni para estar al día.

use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::{AppHandle, Manager};

static SYNCTHING_CHILD: Mutex<Option<std::process::Child>> = Mutex::new(None);

static HTTP_ST: once_cell::sync::Lazy<reqwest::Client> = once_cell::sync::Lazy::new(|| {
    reqwest::Client::builder()
        .user_agent("AlejoTools-SyncManager/1.0")
        .timeout(std::time::Duration::from_secs(20))
        .build()
        .expect("no se pudo construir el cliente HTTP de Syncthing")
});

const ST_BASE: &str = "http://127.0.0.1:8384";

fn syncthing_home_dir() -> PathBuf {
    let local_appdata = std::env::var("LOCALAPPDATA").unwrap_or_default();
    PathBuf::from(local_appdata).join("Syncthing")
}

fn our_syncthing_dir(app: &AppHandle) -> PathBuf {
    app.path()
        .app_config_dir()
        .unwrap_or_else(|_| std::env::temp_dir())
        .join("syncthing")
}

fn syncthing_exe_path(app: &AppHandle) -> Option<PathBuf> {
    let ours = our_syncthing_dir(app).join("syncthing.exe");
    if ours.exists() { Some(ours) } else { None }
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
    std::process::Command::new(exe).args(args).spawn()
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

// ══════════════════════════════════════════════════════════════════════════
//  DESCARGA DEL BINARIO PROPIO
// ══════════════════════════════════════════════════════════════════════════

async fn download_and_extract_syncthing(dest_dir: &Path) -> Result<PathBuf, String> {
    std::fs::create_dir_all(dest_dir).map_err(|e| e.to_string())?;

    let release: serde_json::Value = HTTP_ST
        .get("https://api.github.com/repos/syncthing/syncthing/releases/latest")
        .send()
        .await
        .map_err(|e| format!("No se pudo consultar la última versión de Syncthing: {e}"))?
        .json()
        .await
        .map_err(|e| e.to_string())?;

    let assets = release
        .get("assets")
        .and_then(|v| v.as_array())
        .ok_or("La respuesta de GitHub no trae assets")?;
    let asset = assets
        .iter()
        .find(|a| {
            a.get("name")
                .and_then(|n| n.as_str())
                .map(|n| n.contains("windows-amd64") && n.ends_with(".zip"))
                .unwrap_or(false)
        })
        .ok_or("No se encontró el build de Windows en el último release de Syncthing")?;
    let url = asset
        .get("browser_download_url")
        .and_then(|v| v.as_str())
        .ok_or("El asset no trae URL de descarga")?;

    let bytes = HTTP_ST
        .get(url)
        .timeout(std::time::Duration::from_secs(180))
        .send()
        .await
        .map_err(|e| format!("No se pudo descargar Syncthing: {e}"))?
        .bytes()
        .await
        .map_err(|e| e.to_string())?;

    let cursor = std::io::Cursor::new(bytes);
    let mut archive = zip::ZipArchive::new(cursor).map_err(|e| e.to_string())?;
    for i in 0..archive.len() {
        let mut file = archive.by_index(i).map_err(|e| e.to_string())?;
        let name = file.name().to_string();
        if name.to_lowercase().ends_with("syncthing.exe") {
            let dest_path = dest_dir.join("syncthing.exe");
            let mut out = std::fs::File::create(&dest_path).map_err(|e| e.to_string())?;
            std::io::copy(&mut file, &mut out).map_err(|e| e.to_string())?;
            return Ok(dest_path);
        }
    }
    Err("No se encontró syncthing.exe dentro del zip descargado".to_string())
}

#[tauri::command]
pub async fn st_binary_installed(app: AppHandle) -> bool {
    syncthing_exe_path(&app).is_some()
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

#[tauri::command]
pub async fn st_start(app: AppHandle) -> Result<(), String> {
    if st_ping().await {
        return Ok(());
    }

    let exe = syncthing_exe_path(&app)
        .ok_or("Syncthing no está descargado todavía -- usá \"Descargar Syncthing\" primero")?;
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

// NUEVO (punto 4): tipo de carpeta (enviar y recibir / solo enviar / solo
// recibir) y el vigilante de cambios (fsWatcherEnabled) -- un solo comando
// genérico que lee la config actual de la carpeta, pisa solo los campos
// que vinieron, y la guarda. `None` en cualquiera de los dos significa
// "no tocar ese campo".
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

// ══════════════════════════════════════════════════════════════════════════
//  SOLICITUDES PENDIENTES (punto 2: recibir carpetas ofrecidas por otro
//  dispositivo -- ej. el celular "manda" una carpeta)
// ══════════════════════════════════════════════════════════════════════════
// Syncthing NUNCA empieza a sincronizar una carpeta que otro dispositivo
// ofrece sin que el lado que la recibe la acepte explícitamente primero
// (elige una ruta local) -- mientras tanto queda "pendiente", visible en
// la GUI real de Syncthing (por eso ahí sí se veía) pero invisible en
// Alejo Tools hasta ahora, que nunca consultaba este endpoint. Confirmado
// en vivo: probando esto apareció de verdad una carpeta "Libros" ofrecida
// desde el celular, pendiente de aceptar.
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
// escanear código QR" -- generarlo acá evita tener que copiar a mano el ID
// de 7 grupos de 7 caracteres. Se arma el SVG a mano (un <rect> por módulo
// oscuro) para no necesitar el feature "svg" del crate ni ninguna otra
// dependencia extra -- QrCode::to_colors() ya da todo lo que hace falta.
#[tauri::command]
pub async fn st_my_id_qr() -> Result<String, String> {
    let sys = st_get("/rest/system/status").await?;
    let my_id = sys
        .get("myID")
        .and_then(|v| v.as_str())
        .ok_or("No se pudo leer el ID de este dispositivo")?;

    let code = qrcode::QrCode::new(my_id.as_bytes()).map_err(|e| e.to_string())?;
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

// ══════════════════════════════════════════════════════════════════════════
//  ÍCONOS DE CARPETA (punto 4 -- puramente cosmético, propio de Alejo Tools)
// ══════════════════════════════════════════════════════════════════════════
// Syncthing no tiene ningún concepto de "ícono de carpeta" en su config --
// esto es 100% de Alejo Tools, guardado aparte (mismo patrón que
// api_keys.rs: un JSON en la carpeta de config de la app, por fuera de
// Syncthing) como un mapa {folder_id: emoji}. Se usa un emoji fijo por
// categoría en vez de bajar imágenes reales de internet -- consistente con
// que TODA la app (íconos de herramienta, badges, etc.) ya usa emoji en
// vez de archivos de imagen, y evita depender de una descarga que puede
// fallar/tardar solo para un detalle cosmético.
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
