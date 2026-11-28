// macos.rs: lo que en Linux resuelven /proc, /sys, systemd y el gestor de
// paquetes, hecho con las herramientas que trae macOS. Sin probar en un Mac.
//
// También se compila en las pruebas de Linux, para comprobar cómo se lee la
// salida de esas herramientas.
#![cfg_attr(not(target_os = "macos"), allow(dead_code))]

use std::collections::{BTreeMap, HashSet};
use std::os::unix::process::CommandExt;
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};

use base64::Engine as _;

use crate::systool::{battery_item, HealthItem, InstalledProgram, StartupApp};

/// Ejecuta un comando del sistema y devuelve su salida; si falla, lo que haya
/// escrito como error.
fn run(program: &str, args: &[&str]) -> Result<String, String> {
    let out = Command::new(program)
        .args(args)
        .stdin(Stdio::null())
        .output()
        .map_err(|e| format!("No se pudo ejecutar {program}: {e}"))?;
    if out.status.success() {
        Ok(String::from_utf8_lossy(&out.stdout).into_owned())
    } else {
        Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
    }
}

fn line_of(program: &str, args: &[&str]) -> Option<String> {
    run(program, args).ok().map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
}

/// Una app abierta desde el Finder recibe un PATH mínimo, sin lo instalado con
/// Homebrew (ffmpeg, tesseract, syncthing, yt-dlp).
pub fn extend_path() {
    let mut dirs: Vec<PathBuf> = std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default()).collect();
    for extra in ["/opt/homebrew/bin", "/usr/local/bin"] {
        if !dirs.iter().any(|d| d == Path::new(extra)) {
            dirs.push(PathBuf::from(extra));
        }
    }
    if let Ok(joined) = std::env::join_paths(dirs) {
        std::env::set_var("PATH", joined);
    }
}

/// Valor de una clave de primer nivel en la salida de `ioreg`.
fn ioreg_value<'a>(text: &'a str, key: &str) -> Option<&'a str> {
    let prefix = format!("\"{key}\" = ");
    text.lines()
        .find_map(|l| l.trim_start_matches([' ', '\t', '|']).strip_prefix(prefix.as_str()))
        .map(str::trim)
}

// ── Equipo ──

fn parse_gpu(text: &str) -> (Option<f32>, Option<String>) {
    let usage = text
        .split("\"Device Utilization %\"=")
        .nth(1)
        .and_then(|rest| rest.split(|c: char| !c.is_ascii_digit()).next())
        .and_then(|n| n.parse().ok());
    let name = ioreg_value(text, "model")
        .map(|v| v.trim_matches(['"', '<', '>']).to_string())
        .filter(|s| !s.is_empty());
    (usage, name)
}

pub async fn gpu_snapshot() -> (Option<f32>, Option<String>) {
    let out = tokio::process::Command::new("ioreg")
        .args(["-r", "-d", "1", "-w", "0", "-c", "IOAccelerator"])
        .stdin(Stdio::null())
        .output()
        .await;
    match out {
        Ok(o) if o.status.success() => parse_gpu(&String::from_utf8_lossy(&o.stdout)),
        _ => (None, None),
    }
}

/// Modelo del equipo, nombre del sistema y número de compilación.
pub fn system_info() -> (String, String, String) {
    let model = line_of("sysctl", &["-n", "hw.model"]).unwrap_or_default();
    let version = line_of("sw_vers", &["-productVersion"]).unwrap_or_default();
    let build = line_of("sw_vers", &["-buildVersion"]).unwrap_or_default();
    (model, format!("macOS {version}").trim().to_string(), build)
}

/// Un proceso sin ruta visible o dentro de las carpetas de Apple es del sistema.
pub fn is_system_path(path: Option<&str>) -> bool {
    const ROOTS: [&str; 6] = ["/System/", "/usr/libexec/", "/usr/sbin/", "/usr/lib/", "/sbin/", "/Library/Apple/"];
    path.is_none_or(|p| ROOTS.iter().any(|root| p.starts_with(root)))
}

fn parse_battery(text: &str) -> Option<HealthItem> {
    let num = |key: &str| ioreg_value(text, key).and_then(|v| v.parse::<f64>().ok());
    let max = num("MaxCapacity").filter(|m| *m > 0.0);
    let capacity = num("CurrentCapacity").zip(max).map(|(now, max)| (now / max * 100.0).min(100.0));
    // En Apple Silicon MaxCapacity viene en porcentaje; la capacidad real en
    // mAh es AppleRawMaxCapacity.
    let full = num("AppleRawMaxCapacity").or(max.filter(|m| *m > 200.0));
    let health = full
        .zip(num("DesignCapacity").filter(|d| *d > 0.0))
        .map(|(full, design)| (full / design * 100.0).min(100.0));
    let yes = |key: &str| ioreg_value(text, key) == Some("Yes");
    let state = capacity.map(|_| {
        if yes("IsCharging") {
            "Cargando"
        } else if yes("ExternalConnected") {
            "Enchufada"
        } else {
            "En uso"
        }
        .to_string()
    });
    battery_item(capacity, state, health)
}

pub fn battery_health_check() -> Option<HealthItem> {
    parse_battery(&run("ioreg", &["-r", "-n", "AppleSmartBattery", "-w", "0"]).ok()?)
}

// ── Apps al iniciar sesión (LaunchAgents) ──

/// Dominio de `launchctl` de la sesión gráfica del usuario.
fn gui_domain() -> Result<String, String> {
    line_of("id", &["-u"]).map(|uid| format!("gui/{uid}")).ok_or_else(|| "No se pudo identificar al usuario".to_string())
}

/// Etiquetas desactivadas según `launchctl print-disabled`. Las versiones
/// antiguas escriben true/false en vez de disabled/enabled.
fn parse_disabled(text: &str) -> HashSet<String> {
    text.lines()
        .filter_map(|l| l.split_once("=>"))
        .filter(|(_, state)| matches!(state.trim(), "disabled" | "true"))
        .map(|(label, _)| label.trim().trim_matches('"').to_string())
        .collect()
}

fn agent_command(plist: &serde_json::Value) -> String {
    match plist["ProgramArguments"].as_array() {
        Some(args) => args.iter().filter_map(|a| a.as_str()).collect::<Vec<_>>().join(" "),
        None => plist["Program"].as_str().unwrap_or_default().to_string(),
    }
}

/// Carpeta .app a la que pertenece el ejecutable de un comando, para su ícono.
fn bundle_of(command: &str) -> Option<String> {
    command.find(".app/").map(|i| command[..i + 4].to_string())
}

pub fn startup_apps() -> Vec<StartupApp> {
    let disabled = gui_domain()
        .and_then(|domain| run("launchctl", &["print-disabled", &domain]))
        .map(|text| parse_disabled(&text))
        .unwrap_or_default();
    let mut dirs = vec![(PathBuf::from("/Library/LaunchAgents"), "Sistema")];
    if let Some(home) = dirs::home_dir() {
        dirs.push((home.join("Library/LaunchAgents"), "Usuario"));
    }
    // Los del usuario van después y reemplazan a los del sistema con la misma
    // etiqueta.
    let mut apps = BTreeMap::new();
    for (dir, source) in dirs {
        let Ok(entries) = std::fs::read_dir(dir) else { continue };
        for path in entries.flatten().map(|e| e.path()) {
            if path.extension().and_then(|e| e.to_str()) != Some("plist") {
                continue;
            }
            let plist: serde_json::Value = run("plutil", &["-convert", "json", "-o", "-", &path.to_string_lossy()])
                .ok()
                .and_then(|json| serde_json::from_str(&json).ok())
                .unwrap_or_default();
            let Some(label) = plist["Label"]
                .as_str()
                .map(str::to_string)
                .or_else(|| path.file_stem().map(|s| s.to_string_lossy().to_string()))
            else {
                continue;
            };
            let command = agent_command(&plist);
            apps.insert(
                label.clone(),
                StartupApp {
                    id: format!("agent|{label}"),
                    name: label.clone(),
                    enabled: !disabled.contains(&label),
                    source: source.to_string(),
                    icon_source: bundle_of(&command),
                    command,
                },
            );
        }
    }
    apps.into_values().collect()
}

/// El cambio vale desde el siguiente inicio de sesión y no toca los archivos.
pub fn set_startup_enabled(id: &str, enabled: bool) -> Result<(), String> {
    let label = id
        .strip_prefix("agent|")
        .filter(|l| !l.is_empty() && !l.contains('/'))
        .ok_or("Id de inicio inválido")?;
    let target = format!("{}/{label}", gui_domain()?);
    run("launchctl", &[if enabled { "enable" } else { "disable" }, &target])
        .map(|_| ())
        .map_err(|e| format!("No se pudo cambiar el inicio de {label}: {e}"))
}

// ── Apps instaladas ──

fn app_roots() -> Vec<PathBuf> {
    let mut roots = vec![PathBuf::from("/Applications")];
    if let Some(home) = dirs::home_dir() {
        roots.push(home.join("Applications"));
    }
    roots
}

fn is_bundle(path: &Path) -> bool {
    path.extension().and_then(|e| e.to_str()) == Some("app")
}

/// Apps de las carpetas de aplicaciones y de sus subcarpetas directas.
fn find_apps() -> Vec<PathBuf> {
    let children = |dir: &Path| -> Vec<PathBuf> {
        std::fs::read_dir(dir).map(|rd| rd.flatten().map(|e| e.path()).collect()).unwrap_or_default()
    };
    let mut apps = Vec::new();
    for root in app_roots() {
        for path in children(&root) {
            if is_bundle(&path) {
                apps.push(path);
            } else if path.is_dir() && path.file_name().is_some_and(|n| n != "Utilities") {
                apps.extend(children(&path).into_iter().filter(|p| is_bundle(p)));
            }
        }
    }
    apps
}

fn info_plist(app: &Path, key: &str) -> Option<String> {
    line_of("defaults", &["read", &app.join("Contents/Info").to_string_lossy(), key])
}

pub fn installed_programs() -> Vec<InstalledProgram> {
    let mut programs: Vec<InstalledProgram> = find_apps()
        .into_iter()
        .filter_map(|app| {
            let name = app.file_stem()?.to_string_lossy().to_string();
            let path = app.to_string_lossy().to_string();
            Some(InstalledProgram {
                name,
                publisher: None,
                version: info_plist(&app, "CFBundleShortVersionString"),
                uninstall_string: Some(format!("app:{path}")),
                icon_source: Some(path.clone()),
                install_location: Some(path),
            })
        })
        .collect();
    programs.sort_by_key(|p| p.name.to_lowercase());
    programs
}

/// Solo se aceptan apps que estén donde `installed_programs` las busca.
fn app_to_remove(uninstall_string: &str, roots: &[PathBuf]) -> Option<PathBuf> {
    let path = PathBuf::from(uninstall_string.strip_prefix("app:")?);
    let plain = path.components().all(|c| matches!(c, Component::RootDir | Component::Normal(_)));
    let depth_ok = roots.iter().any(|r| path.strip_prefix(r).is_ok_and(|rest| (1..=2).contains(&rest.components().count())));
    (plain && depth_ok && is_bundle(&path)).then_some(path)
}

/// Mueve la app a la Papelera mediante el Finder, que pide la contraseña si hace
/// falta y permite recuperarla.
pub fn uninstall(uninstall_string: &str) -> Result<(), String> {
    let path = app_to_remove(uninstall_string, &app_roots()).ok_or("Entrada de desinstalación inválida")?;
    run(
        "osascript",
        &[
            "-e", "on run argv",
            "-e", "set target to POSIX file (item 1 of argv) as alias",
            "-e", "tell application \"Finder\" to delete target",
            "-e", "end run",
            &path.to_string_lossy(),
        ],
    )
    .map(|_| ())
    .map_err(|e| format!("No se pudo mover a la Papelera: {e}"))
}

/// Ícono de una app, convertido a PNG. Las que solo lo traen en un catálogo de
/// recursos se quedan sin él.
pub fn icon_data_url(source: &str) -> Option<String> {
    static NEXT: AtomicUsize = AtomicUsize::new(0);
    let app = Path::new(source);
    if !is_bundle(app) {
        return None;
    }
    let mut file = info_plist(app, "CFBundleIconFile")?;
    if !file.ends_with(".icns") {
        file.push_str(".icns");
    }
    let icns = app.join("Contents/Resources").join(file);
    let png = std::env::temp_dir().join(format!(
        "atelier-icon-{}-{}.png",
        std::process::id(),
        NEXT.fetch_add(1, Ordering::Relaxed)
    ));
    let converted = run(
        "sips",
        &["-s", "format", "png", "-Z", "64", &icns.to_string_lossy(), "--out", &png.to_string_lossy()],
    );
    let bytes = converted.ok().and_then(|_| std::fs::read(&png).ok());
    let _ = std::fs::remove_file(&png);
    Some(format!("data:image/png;base64,{}", base64::engine::general_purpose::STANDARD.encode(bytes?)))
}

/// Muestra el archivo seleccionado en el Finder.
pub fn reveal(path: &str) -> Result<(), String> {
    run("open", &["-R", path]).map(|_| ()).map_err(|e| format!("No se pudo abrir el Finder: {e}"))
}

// ── Apagado programado ──
// `shutdown` exige ser administrador: se espera en un proceso aparte, que sigue
// aunque se cierre Atelier, y se pide el apagado como lo haría el menú Apple.

const SHUTDOWN_MARK: &str = "atelier-apagado";

pub fn schedule_shutdown(minutes: u32) -> Result<(), String> {
    // El permiso de automatización se pide ahora, con el usuario delante, y no
    // cuando llegue la hora.
    run("osascript", &["-e", "tell application \"System Events\" to get name of current user"]).map_err(|_| {
        "macOS no permitió controlar «System Events». Actívalo en Ajustes del Sistema > Privacidad y seguridad > Automatización.".to_string()
    })?;
    cancel_shutdown();
    let seconds = minutes.saturating_mul(60).to_string();
    let mut child = Command::new("sh")
        .args([
            "-c",
            r#"sleep "$1" && osascript -e 'tell application "System Events" to shut down'"#,
            SHUTDOWN_MARK,
            &seconds,
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .process_group(0)
        .spawn()
        .map_err(|e| format!("No se pudo programar el apagado: {e}"))?;
    std::thread::spawn(move || child.wait());
    Ok(())
}

pub fn cancel_shutdown() {
    let _ = run("pkill", &["-f", SHUTDOWN_MARK]);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_gpu_usage_and_name() {
        let text = r#"+-o AGXAcceleratorG13G  <class AGXAcceleratorG13G>
  {
    "model" = "Apple M1"
    "PerformanceStatistics" = {"In use system memory"=1,"Device Utilization %"=37,"Renderer Utilization %"=2}
  }"#;
        assert_eq!(parse_gpu(text), (Some(37.0), Some("Apple M1".to_string())));
        assert_eq!(parse_gpu(""), (None, None));
    }

    #[test]
    fn reads_battery_on_both_architectures() {
        let apple = r#"
      "MaxCapacity" = 100
      "CurrentCapacity" = 80
      "AppleRawMaxCapacity" = 4000
      "DesignCapacity" = 5000
      "BatteryData" = {"DesignCapacity"=1}
      "IsCharging" = Yes"#;
        assert_eq!(parse_battery(apple).unwrap().detail, "80% de carga · Cargando · 80% de salud");
        let intel = r#"
    |   "MaxCapacity" = 4500
    |   "CurrentCapacity" = 450
    |   "DesignCapacity" = 5000
    |   "ExternalConnected" = No"#;
        let item = parse_battery(intel).unwrap();
        assert_eq!(item.detail, "10% de carga · En uso · 90% de salud");
        assert_eq!(item.status, "warn");
        assert!(parse_battery("").is_none());
    }

    #[test]
    fn reads_disabled_agents_in_both_formats() {
        let text = "disabled services = {\n\t\"com.a\" => disabled\n\t\"com.b\" => enabled\n\t\"com.c\" => true\n\t\"com.d\" => false\n}";
        let set = parse_disabled(text);
        assert!(set.contains("com.a") && set.contains("com.c"));
        assert_eq!(set.len(), 2);
    }

    #[test]
    fn only_removes_apps_inside_application_folders() {
        let roots = [PathBuf::from("/Applications")];
        assert!(app_to_remove("app:/Applications/Foo.app", &roots).is_some());
        assert!(app_to_remove("app:/Applications/Vendor/Foo.app", &roots).is_some());
        for bad in [
            "app:/Applications",
            "app:/Applications/Foo",
            "app:/Applications/../Users/x.app",
            "app:/Users/x/Foo.app",
            "app:/Applications/a/b/Foo.app",
            "/Applications/Foo.app",
        ] {
            assert!(app_to_remove(bad, &roots).is_none(), "{bad}");
        }
    }

    #[test]
    fn marks_apple_folders_as_system() {
        assert!(is_system_path(None));
        assert!(is_system_path(Some("/System/Library/CoreServices/Finder.app/Contents/MacOS/Finder")));
        assert!(!is_system_path(Some("/Applications/Foo.app/Contents/MacOS/Foo")));
    }
}
