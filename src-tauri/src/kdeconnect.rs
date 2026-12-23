// kdeconnect.rs: usa la instalación de KDE Connect del equipo a través de
// `kdeconnect-cli`. Atelier no la empaqueta, no la apaga y no la vigila: eso
// es del sistema.

use std::collections::HashSet;
use std::path::PathBuf;
use std::process::Stdio;
use once_cell::sync::Lazy;
use regex::Regex;
#[cfg(not(target_os = "linux"))]
use tokio::process::Command;

use crate::console_encoding::decode_console_bytes;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x08000000;

#[cfg(windows)]
const CLI_NAME: &str = "kdeconnect-cli.exe";
#[cfg(not(windows))]
const CLI_NAME: &str = "kdeconnect-cli";

// ══════════════════════════════════════════════════════════════════════════
//  Detección
// ══════════════════════════════════════════════════════════════════════════

/// Carpetas donde se instala sin quedar en el PATH.
fn known_dirs() -> Vec<PathBuf> {
    #[cfg(windows)]
    {
        ["ProgramFiles", "LOCALAPPDATA"]
            .iter()
            .filter_map(std::env::var_os)
            .flat_map(|base| {
                let base = PathBuf::from(base);
                [base.join("KDE Connect").join("bin"), base.join("Programs").join("KDE Connect").join("bin")]
            })
            .collect()
    }
    #[cfg(not(windows))]
    {
        ["/usr/bin", "/usr/local/bin", "/opt/homebrew/bin", "/Applications/KDE Connect.app/Contents/MacOS"]
            .iter()
            .map(PathBuf::from)
            .collect()
    }
}

/// La versión de Microsoft Store vive en una carpeta que solo Windows conoce.
#[cfg(windows)]
fn store_dir() -> Option<PathBuf> {
    let mut cmd = std::process::Command::new("powershell");
    cmd.args(["-NoProfile", "-NonInteractive", "-Command", "(Get-AppxPackage *KDEConnect*).InstallLocation"]);
    cmd.stdin(Stdio::null()).stderr(Stdio::null());
    std::os::windows::process::CommandExt::creation_flags(&mut cmd, CREATE_NO_WINDOW);
    let out = cmd.output().ok()?;
    let dir = decode_console_bytes(&out.stdout).trim().to_string();
    (!dir.is_empty()).then(|| PathBuf::from(dir).join("bin"))
}

fn search_cli() -> Option<PathBuf> {
    let path = std::env::var_os("PATH").unwrap_or_default();
    let found = std::env::split_paths(&path)
        .chain(known_dirs())
        .map(|dir| dir.join(CLI_NAME))
        .find(|p| p.is_file());
    #[cfg(windows)]
    let found = found.or_else(|| store_dir().map(|d| d.join(CLI_NAME)).filter(|p| p.is_file()));
    found
}

static CLI: Lazy<std::sync::Mutex<Option<PathBuf>>> = Lazy::new(Default::default);

/// Ruta de `kdeconnect-cli`. Solo se recuerda cuando existe, así una
/// instalación hecha con la app abierta se detecta sin reiniciar.
fn cli_path() -> Option<PathBuf> {
    let mut cached = CLI.lock().ok()?;
    if cached.as_ref().is_none_or(|p| !p.is_file()) {
        *cached = search_cli();
    }
    cached.clone()
}

#[tauri::command]
pub async fn kc_binary_installed() -> bool {
    tauri::async_runtime::spawn_blocking(|| cli_path().is_some()).await.unwrap_or(false)
}

#[derive(serde::Serialize)]
pub struct KcInstallInfo {
    pub distro: String,
    pub command: String,
}

// En macOS no hay un gestor de paquetes de serie: se ofrece la página oficial.
#[cfg(target_os = "macos")]
const MAC_DOWNLOAD: &str = "https://kdeconnect.kde.org/download.html";

/// Sistema detectado y el comando para instalar KDE Connect en él.
#[tauri::command]
pub fn kc_install_info() -> KcInstallInfo {
    #[cfg(target_os = "macos")]
    {
        KcInstallInfo { distro: "macOS".into(), command: MAC_DOWNLOAD.into() }
    }
    #[cfg(windows)]
    {
        KcInstallInfo { distro: "Windows".into(), command: "winget install -e --id KDE.KDEConnect".into() }
    }
    #[cfg(target_os = "linux")]
    {
        let text = std::fs::read_to_string("/etc/os-release").unwrap_or_default();
        let field = |key: &str| -> String {
            text.lines()
                .find_map(|l| l.strip_prefix(&format!("{key}=")))
                .map(|v| v.trim().trim_matches('"').to_lowercase())
                .unwrap_or_default()
        };
        let name = {
            let n = text.lines().find_map(|l| l.strip_prefix("PRETTY_NAME=")).unwrap_or("Linux");
            n.trim().trim_matches('"').to_string()
        };
        let ids = format!("{} {}", field("ID"), field("ID_LIKE"));
        let has = |k: &str| ids.split_whitespace().any(|w| w == k);
        let command = if has("arch") || has("manjaro") || has("cachyos") || has("endeavouros") {
            "sudo pacman -S kdeconnect"
        } else if has("debian") || has("ubuntu") || has("linuxmint") {
            "sudo apt install kdeconnect"
        } else if has("fedora") || has("rhel") || has("centos") {
            "sudo dnf install kdeconnect-kde"
        } else if has("suse") || has("opensuse") || has("sles") {
            "sudo zypper install kdeconnect-kde"
        } else if has("void") {
            "sudo xbps-install -S kdeconnect"
        } else if has("alpine") {
            "sudo apk add kdeconnect"
        } else if has("nixos") {
            "nix-env -iA nixpkgs.kdeconnect"
        } else {
            "flatpak install flathub org.kde.kdeconnect"
        };
        KcInstallInfo { distro: name, command: command.to_string() }
    }
}

// ══════════════════════════════════════════════════════════════════════════
//  Instalación
// ══════════════════════════════════════════════════════════════════════════

/// Instala KDE Connect. Devuelve true si ya terminó; false si sigue en otra
/// ventana.
#[tauri::command]
pub async fn kc_install() -> Result<bool, String> {
    #[cfg(windows)]
    {
        // En una consola visible: winget pide aceptar sus condiciones ahí.
        let mut cmd = Command::new("cmd");
        cmd.args(["/C", "start", "Instalar KDE Connect", "cmd", "/K", "winget", "install", "-e", "--id", "KDE.KDEConnect"]);
        cmd.creation_flags(CREATE_NO_WINDOW);
        cmd.status().await.map_err(|e| format!("No se pudo abrir la instalación: {e}"))?;
        Ok(false)
    }
    #[cfg(target_os = "macos")]
    {
        open::that(MAC_DOWNLOAD).map_err(|e| format!("No se pudo abrir la página de descarga: {e}"))?;
        Ok(false)
    }
    #[cfg(target_os = "linux")]
    {
        // pkexec pide la contraseña con un diálogo del sistema, sin terminal.
        let managers: [(&str, &[&str]); 4] = [
            ("pacman", &["pacman", "-S", "--noconfirm", "kdeconnect"]),
            ("apt-get", &["apt-get", "install", "-y", "kdeconnect"]),
            ("dnf", &["dnf", "install", "-y", "kdeconnect-kde"]),
            ("zypper", &["zypper", "install", "-y", "kdeconnect-kde"]),
        ];
        let in_path = |bin: &str| {
            std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default()).any(|d| d.join(bin).is_file())
        };
        let manager = managers.iter().find(|(bin, _)| in_path(bin));
        let Some((_, args)) = manager.filter(|_| in_path("pkexec")) else {
            return Err(format!("No se pudo instalar desde la app. Ejecuta en una terminal: {}", kc_install_info().command));
        };
        let status = crate::hostenv::tokio_command("pkexec")
            .args(*args)
            .status()
            .await
            .map_err(|e| format!("No se pudo lanzar la instalación: {e}"))?;
        if status.success() {
            Ok(true)
        } else {
            Err("La instalación no terminó (¿se canceló el diálogo de contraseña?).".to_string())
        }
    }
}

// ══════════════════════════════════════════════════════════════════════════
//  Conexión
// ══════════════════════════════════════════════════════════════════════════

// Chequeo de solo lectura: no usa kdeconnect-cli, que arrancaría el servicio.
async fn daemon_alive() -> bool {
    #[cfg(windows)]
    {
        let mut cmd = Command::new("tasklist");
        cmd.args(["/FI", "IMAGENAME eq kdeconnectd.exe", "/NH"]);
        cmd.stdin(Stdio::null()).stderr(Stdio::null()).creation_flags(CREATE_NO_WINDOW);
        cmd.output()
            .await
            .is_ok_and(|o| decode_console_bytes(&o.stdout).to_lowercase().contains("kdeconnectd.exe"))
    }
    #[cfg(not(windows))]
    {
        crate::hostenv::tokio_command("pgrep")
            .args(["-x", "kdeconnectd"])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .stdin(Stdio::null())
            .status()
            .await
            .is_ok_and(|s| s.success())
    }
}

#[tauri::command]
pub async fn kc_status() -> bool {
    daemon_alive().await
}

async fn wait_for_daemon() -> bool {
    for _ in 0..20 {
        if daemon_alive().await { return true; }
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    }
    false
}

/// Conecta con el servicio del sistema, arrancándolo si estaba cerrado.
#[tauri::command]
pub async fn kc_connect() -> Result<(), String> {
    if daemon_alive().await { return Ok(()); }
    // Cualquier pedido a la CLI activa el servicio por D-Bus.
    let asked = run_kc(&["--my-id"], 30).await;
    if wait_for_daemon().await { return Ok(()); }
    // En macOS no hay D-Bus que lo active: se abre la app.
    #[cfg(target_os = "macos")]
    {
        let _ = Command::new("open").args(["-g", "-a", "KDE Connect"]).status().await;
        if wait_for_daemon().await { return Ok(()); }
    }
    // En Windows puede hacer falta abrir su ícono de bandeja, que lo lanza.
    #[cfg(windows)]
    if let Some(indicator) = cli_path().map(|p| p.with_file_name("kdeconnect-indicator.exe")).filter(|p| p.is_file()) {
        let _ = crate::hostenv::tokio_command(indicator).spawn();
        if wait_for_daemon().await { return Ok(()); }
    }
    Err(match asked {
        Err(e) => e,
        Ok((_, _, err)) if !err.trim().is_empty() => err.trim().to_string(),
        Ok(_) => "KDE Connect no respondió. Ábrelo una vez desde el menú del sistema.".to_string(),
    })
}

// Las llamadas van de una en una: dos a la vez con el servicio apagado podían
// activar dos servicios distintos.
static KC_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

async fn run_kc(args: &[&str], timeout_secs: u64) -> Result<(i32, String, String), String> {
    let _guard = KC_LOCK.lock().await;
    let cli = cli_path().ok_or("KDE Connect no está instalado en este equipo.")?;

    let mut cmd = crate::hostenv::tokio_command(&cli);
    cmd.args(args);
    cmd.stdout(Stdio::piped()).stderr(Stdio::piped()).stdin(Stdio::null());
    cmd.kill_on_drop(true);
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);

    let child = cmd
        .spawn()
        .map_err(|e| format!("No se pudo iniciar kdeconnect-cli: {e}"))?;
    let output = tokio::time::timeout(std::time::Duration::from_secs(timeout_secs), child.wait_with_output())
        .await
        .map_err(|_| "kdeconnect-cli: tiempo de espera agotado".to_string())?
        .map_err(|e| format!("Error ejecutando kdeconnect-cli: {e}"))?;

    let code = output.status.code().unwrap_or(-1);
    // La salida de consola en Windows usa la página de códigos local, no UTF-8.
    Ok((code, decode_console_bytes(&output.stdout), decode_console_bytes(&output.stderr)))
}

#[tauri::command]
pub async fn kc_my_id() -> Result<String, String> {
    let (code, out, err) = run_kc(&["--my-id"], 8).await?;
    if code != 0 {
        return Err(if err.trim().is_empty() { "No se pudo obtener el ID de este equipo".to_string() } else { err });
    }
    Ok(out.trim().to_string())
}

// ══════════════════════════════════════════════════════════════════════════
//  Dispositivos
// ══════════════════════════════════════════════════════════════════════════

#[derive(serde::Serialize, Clone)]
pub struct KcDevice {
    pub id: String,
    pub name: String,
    pub paired: bool,
    pub reachable: bool,
}

// `--list-devices` imprime "- Nombre: <id> (vinculado y accesible)" y el sufijo
// varía: el id se reconoce por su forma.
static DEVICE_ID_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"[0-9a-fA-F]{16,40}").unwrap());

fn parse_device_line(line: &str) -> Option<(String, String, bool)> {
    let rest = line.trim().strip_prefix("- ")?;
    let m = DEVICE_ID_RE.find(rest)?;
    let id = m.as_str().to_string();
    let name = rest[..m.start()].trim().trim_end_matches(':').trim().to_string();
    if name.is_empty() {
        return None;
    }
    let lower = rest.to_lowercase();
    let paired = lower.contains("vinculado") || lower.contains("paired");
    Some((id, name, paired))
}

#[tauri::command]
pub async fn kc_list_devices() -> Result<Vec<KcDevice>, String> {
    let (code, out, err) = run_kc(&["--list-devices"], 12).await?;
    if code != 0 {
        return Err(if err.trim().is_empty() { "No se pudo listar los dispositivos".to_string() } else { err });
    }

    let mut devices: Vec<KcDevice> = out
        .lines()
        .filter_map(|l| parse_device_line(l).map(|(id, name, paired)| KcDevice { id, name, paired, reachable: false }))
        .collect();

    // --list-devices incluye dispositivos desconectados: se cruza con
    // --list-available.
    if let Ok((code2, out2, _)) = run_kc(&["--list-available", "--id-only"], 10).await {
        if code2 == 0 {
            let available: HashSet<String> = out2.lines().map(|l| l.trim().to_string()).filter(|s| !s.is_empty()).collect();
            for d in devices.iter_mut() {
                d.reachable = available.contains(&d.id);
            }
        }
    }

    devices.sort_by(|a, b| b.reachable.cmp(&a.reachable).then(a.name.to_lowercase().cmp(&b.name.to_lowercase())));
    Ok(devices)
}

#[tauri::command]
pub async fn kc_refresh() -> Result<(), String> {
    let (code, _out, err) = run_kc(&["--refresh"], 15).await?;
    if code != 0 {
        return Err(if err.trim().is_empty() { "No se pudo actualizar la lista".to_string() } else { err });
    }
    Ok(())
}

#[tauri::command]
pub async fn kc_pair(device_id: String) -> Result<(), String> {
    run_simple(&["--pair", "--device", &device_id]).await
}

#[tauri::command]
pub async fn kc_unpair(device_id: String) -> Result<(), String> {
    run_simple(&["--unpair", "--device", &device_id]).await
}

#[tauri::command]
pub async fn kc_ring(device_id: String) -> Result<(), String> {
    run_simple(&["--ring", "--device", &device_id]).await
}

#[tauri::command]
pub async fn kc_lock(device_id: String) -> Result<String, String> {
    run_verbose(&["--lock", "--device", &device_id]).await
}

#[tauri::command]
pub async fn kc_unlock(device_id: String) -> Result<String, String> {
    run_verbose(&["--unlock", "--device", &device_id]).await
}

#[tauri::command]
pub async fn kc_send_clipboard(device_id: String) -> Result<(), String> {
    run_simple(&["--send-clipboard", "--device", &device_id]).await
}

#[tauri::command]
pub async fn kc_ping(device_id: String, message: Option<String>) -> Result<(), String> {
    match message.as_deref().filter(|m| !m.trim().is_empty()) {
        Some(m) => run_simple(&["--ping-msg", m, "--device", &device_id]).await,
        None => run_simple(&["--ping", "--device", &device_id]).await,
    }
}

#[tauri::command]
pub async fn kc_share_text(device_id: String, text: String) -> Result<(), String> {
    run_simple(&["--share-text", &text, "--device", &device_id]).await
}

#[tauri::command]
pub async fn kc_share_file(device_id: String, path: String) -> Result<(), String> {
    run_simple(&["--share", &path, "--device", &device_id]).await
}

#[tauri::command]
pub async fn kc_send_sms(device_id: String, destination: String, message: String) -> Result<(), String> {
    if destination.trim().is_empty() {
        return Err("Falta el número de destino".to_string());
    }
    run_simple(&[
        "--send-sms", &message,
        "--destination", &destination,
        "--device", &device_id,
    ])
    .await
}

#[tauri::command]
pub async fn kc_list_notifications(device_id: String) -> Result<Vec<String>, String> {
    let (code, out, err) = run_kc(&["--list-notifications", "--device", &device_id], 10).await?;
    if code != 0 {
        return Err(if err.trim().is_empty() { "No se pudieron obtener las notificaciones".to_string() } else { err });
    }
    Ok(out.lines().map(|l| l.trim().to_string()).filter(|l| !l.is_empty()).collect())
}

/// Acciones de las que solo importa si salieron bien.
async fn run_simple(args: &[&str]) -> Result<(), String> {
    run_verbose(args).await.map(|_| ())
}

/// Bloquear y desbloquear no esperan confirmación del teléfono: lo que escriba
/// la CLI es la única pista de que algo falló.
async fn run_verbose(args: &[&str]) -> Result<String, String> {
    let (code, out, err) = run_kc(args, 12).await?;
    if code != 0 {
        return Err(if err.trim().is_empty() { "kdeconnect-cli devolvió un error".to_string() } else { err });
    }
    Ok([out.trim(), err.trim()].iter().filter(|s| !s.is_empty()).copied().collect::<Vec<_>>().join(" / "))
}

#[cfg(test)]
mod tests {
    use super::parse_device_line;

    #[test]
    fn reads_device_lines() {
        let (id, name, paired) = parse_device_line("- Redmi Note: 37ef7008e719418c9235f4cf82e01c20 (vinculado y accesible)").unwrap();
        assert_eq!((id.as_str(), name.as_str(), paired), ("37ef7008e719418c9235f4cf82e01c20", "Redmi Note", true));
        assert!(parse_device_line("1 dispositivo encontrado").is_none());
    }
}
