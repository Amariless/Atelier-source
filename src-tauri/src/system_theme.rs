//! Colores del escritorio para el tema "Sistema" y color de fondo con el que se
//! crea la ventana. Lo que el sistema no diga queda vacío: la interfaz lo
//! completa con la paleta propia y revisa el contraste.
//!
//! Los cambios se escuchan (señal del portal y aviso de archivo en Linux, aviso
//! de ventana en Windows), nunca se sondea.

use serde::Serialize;
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager};

#[derive(Serialize, Clone, Default, PartialEq, Debug)]
pub struct SystemColors {
    pub dark: Option<bool>,
    pub base: Option<String>,
    pub surface: Option<String>,
    pub text: Option<String>,
    pub accent: Option<String>,
    pub border: Option<String>,
}

static LAST: Mutex<Option<SystemColors>> = Mutex::new(None);

fn hex(r: u8, g: u8, b: u8) -> String {
    format!("#{r:02x}{g:02x}{b:02x}")
}

/// Vuelve a leer y, si algo cambió, avisa a la interfaz.
fn refresh(app: &AppHandle) {
    let now = read();
    let Ok(mut last) = LAST.lock() else { return };
    if last.as_ref() != Some(&now) {
        *last = Some(now.clone());
        let _ = app.emit("system-colors-changed", now);
    }
}

#[tauri::command]
pub async fn system_colors(app: AppHandle, watch: bool) -> SystemColors {
    if watch {
        start_watching(&app);
    }
    let colors = tauri::async_runtime::spawn_blocking(read).await.unwrap_or_default();
    if let Ok(mut last) = LAST.lock() {
        *last = Some(colors.clone());
    }
    colors
}

// ── Fondo con el que arranca la ventana ──────────────────────────────────

fn look_path(app: &AppHandle) -> Option<std::path::PathBuf> {
    app.path().app_config_dir().ok().map(|d| d.join("window_look.json"))
}

pub fn parse_hex(s: &str) -> Option<(u8, u8, u8)> {
    let h = s.trim().strip_prefix('#')?;
    let h: String = match h.len() {
        3 => h.chars().flat_map(|c| [c, c]).collect(),
        6 => h.to_string(),
        _ => return None,
    };
    let n = u32::from_str_radix(&h, 16).ok()?;
    Some(((n >> 16) as u8, (n >> 8) as u8, n as u8))
}

#[tauri::command]
pub fn window_look_save(app: AppHandle, background: String) -> Result<(), String> {
    let (r, g, b) = parse_hex(&background).ok_or("color no válido")?;
    let path = look_path(&app).ok_or("sin carpeta de configuración")?;
    let text = serde_json::json!({ "background": hex(r, g, b) }).to_string();
    if std::fs::read_to_string(&path).is_ok_and(|old| old == text) {
        return Ok(());
    }
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    std::fs::write(&path, text).map_err(|e| e.to_string())
}

/// Color del tablero del último tema usado. La primera vez se sigue el claro u
/// oscuro del escritorio, igual que hace el tema inicial de la interfaz.
#[cfg(target_os = "linux")]
pub fn startup_background(app: &AppHandle) -> (u8, u8, u8) {
    let saved = look_path(app)
        .and_then(|p| std::fs::read_to_string(p).ok())
        .and_then(|t| serde_json::from_str::<serde_json::Value>(&t).ok())
        .and_then(|v| v["background"].as_str().and_then(parse_hex));
    saved.unwrap_or_else(|| {
        let (tx, rx) = std::sync::mpsc::channel();
        // El portal puede tardar en activarse: el arranque no lo espera.
        std::thread::spawn(move || tx.send(linux::portal_dark()));
        let dark = rx
            .recv_timeout(std::time::Duration::from_millis(200))
            .ok()
            .flatten()
            .unwrap_or_else(linux::gtk_prefers_dark);
        if dark { (14, 17, 22) } else { (233, 235, 240) }
    })
}

// ── Linux ────────────────────────────────────────────────────────────────

#[cfg(target_os = "linux")]
fn read() -> SystemColors {
    linux::read()
}

#[cfg(target_os = "linux")]
fn start_watching(app: &AppHandle) {
    linux::watch(app);
}

#[cfg(target_os = "linux")]
mod linux {
    use super::{hex, refresh, SystemColors};
    use gtk::gio::prelude::*;
    use gtk::prelude::GtkSettingsExt;
    use std::cell::RefCell;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicBool, AtomicU32, Ordering::SeqCst};
    use tauri::AppHandle;
    use zbus::zvariant::{OwnedValue, Value};

    const BUS: &str = "org.freedesktop.portal.Desktop";
    const PATH: &str = "/org/freedesktop/portal/desktop";
    const IFACE: &str = "org.freedesktop.portal.Settings";
    const APPEARANCE: &str = "org.freedesktop.appearance";

    fn config_dir() -> Option<PathBuf> {
        dirs::config_dir()
    }

    fn is_kde() -> bool {
        std::env::var("XDG_CURRENT_DESKTOP").is_ok_and(|d| d.to_uppercase().contains("KDE"))
    }

    fn portal() -> Option<zbus::blocking::Proxy<'static>> {
        let conn = zbus::blocking::Connection::session().ok()?;
        zbus::blocking::Proxy::new(&conn, BUS, PATH, IFACE).ok()
    }

    /// Los valores del portal llegan envueltos en una o dos variantes.
    fn unwrap<'a>(mut v: &'a Value<'a>) -> &'a Value<'a> {
        while let Value::Value(inner) = v {
            v = inner;
        }
        v
    }

    fn setting(proxy: &zbus::blocking::Proxy<'_>, key: &str) -> Option<OwnedValue> {
        proxy
            .call::<_, _, OwnedValue>("ReadOne", &(APPEARANCE, key))
            .or_else(|_| proxy.call("Read", &(APPEARANCE, key)))
            .ok()
    }

    fn dark_from(v: &OwnedValue) -> Option<bool> {
        match unwrap(v) {
            Value::U32(1) => Some(true),
            Value::U32(2) => Some(false),
            _ => None,
        }
    }

    fn accent_from(v: &OwnedValue) -> Option<String> {
        let Value::Structure(s) = unwrap(v) else { return None };
        let mut c = [0u8; 3];
        for (slot, field) in c.iter_mut().zip(s.fields()) {
            let Value::F64(x) = unwrap(field) else { return None };
            // Fuera de 0..1 significa "sin acento".
            if !(0.0..=1.0).contains(x) {
                return None;
            }
            *slot = (x * 255.0).round() as u8;
        }
        Some(hex(c[0], c[1], c[2]))
    }

    pub fn portal_dark() -> Option<bool> {
        setting(&portal()?, "color-scheme").as_ref().and_then(dark_from)
    }

    /// Solo desde el hilo principal.
    pub fn gtk_prefers_dark() -> bool {
        let Some(s) = gtk::Settings::default() else { return true };
        s.is_gtk_application_prefer_dark_theme()
            || s.gtk_theme_name().is_some_and(|n| n.to_lowercase().contains("dark"))
    }

    pub fn read() -> SystemColors {
        let mut c = SystemColors::default();
        if let Some(cfg) = config_dir() {
            if is_kde() {
                if let Ok(text) = std::fs::read_to_string(cfg.join("kdeglobals")) {
                    c = super::parse_kdeglobals(&text);
                }
            } else {
                for name in ["gtk-4.0/gtk.css", "gtk-3.0/gtk.css"] {
                    let css = css_with_imports(&cfg.join(name));
                    c = super::parse_gtk_css(&css);
                    if c.base.is_some() || c.accent.is_some() {
                        break;
                    }
                }
            }
        }
        if let Some(proxy) = portal() {
            if c.dark.is_none() {
                c.dark = setting(&proxy, "color-scheme").as_ref().and_then(dark_from);
            }
            if c.accent.is_none() {
                c.accent = setting(&proxy, "accent-color").as_ref().and_then(accent_from);
            }
        }
        c
    }

    /// El CSS del usuario con sus `@import` de un nivel (así lo escriben KDE y
    /// los generadores de paletas).
    fn css_with_imports(path: &std::path::Path) -> String {
        let Ok(main) = std::fs::read_to_string(path) else { return String::new() };
        let mut out = String::new();
        for line in main.lines() {
            let Some(rest) = line.trim().strip_prefix("@import") else { continue };
            let file = rest.trim().trim_start_matches("url(").trim_start_matches(['"', '\'']);
            let file = file.split(['"', '\'', ')']).next().unwrap_or("");
            if let (false, Some(dir)) = (file.is_empty(), path.parent()) {
                out.push_str(&std::fs::read_to_string(dir.join(file)).unwrap_or_default());
                out.push('\n');
            }
        }
        out + &main
    }

    thread_local! {
        static MONITORS: RefCell<Vec<gtk::gio::FileMonitor>> = const { RefCell::new(Vec::new()) };
    }
    static WATCHING: AtomicBool = AtomicBool::new(false);
    static PENDING: AtomicU32 = AtomicU32::new(0);

    /// Varios avisos seguidos (un cambio de tema escribe varios archivos) se
    /// juntan en una sola relectura.
    fn changed(app: &AppHandle) {
        let mine = PENDING.fetch_add(1, SeqCst) + 1;
        let app = app.clone();
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(300));
            if PENDING.load(SeqCst) == mine {
                refresh(&app);
            }
        });
    }

    pub fn watch(app: &AppHandle) {
        if WATCHING.swap(true, SeqCst) {
            return;
        }
        let files: &[&str] = if is_kde() {
            &["kdeglobals"]
        } else {
            &["gtk-4.0/gtk.css", "gtk-4.0/colors.css", "gtk-3.0/gtk.css", "gtk-3.0/colors.css"]
        };
        let h = app.clone();
        let _ = app.run_on_main_thread(move || {
            let Some(cfg) = config_dir() else { return };
            for name in files {
                let file = gtk::gio::File::for_path(cfg.join(name));
                let Ok(monitor) = file.monitor_file(gtk::gio::FileMonitorFlags::WATCH_MOVES, gtk::gio::Cancellable::NONE) else { continue };
                let h = h.clone();
                monitor.connect_changed(move |_, _, _, _| changed(&h));
                MONITORS.with(|m| m.borrow_mut().push(monitor));
            }
        });
        let h = app.clone();
        std::thread::spawn(move || {
            let Some(proxy) = portal() else { return };
            let Ok(signals) = proxy.receive_signal("SettingChanged") else { return };
            for msg in signals {
                let namespace = msg.body().deserialize::<(String, String, OwnedValue)>().map(|b| b.0);
                if namespace.is_ok_and(|n| n == APPEARANCE) {
                    changed(&h);
                }
            }
        });
    }
}

// ── Lectura de archivos de colores (aparte para poder probarla) ──────────

#[cfg(any(target_os = "linux", test))]
fn parse_kdeglobals(text: &str) -> SystemColors {
    use std::collections::HashMap;
    let mut section = String::new();
    let mut map: HashMap<(String, String), String> = HashMap::new();
    for line in text.lines().map(str::trim) {
        if line.starts_with('[') {
            section = line.trim_matches(['[', ']']).to_string();
        } else if let Some((k, v)) = line.split_once('=') {
            map.insert((section.clone(), k.trim().to_string()), v.trim().to_string());
        }
    }
    let rgb = |s: &str, k: &str| -> Option<String> {
        let v = map.get(&(s.to_string(), k.to_string()))?;
        if v.starts_with('#') {
            return parse_hex(v).map(|(r, g, b)| hex(r, g, b));
        }
        let mut n = v.split(',').map(|p| p.trim().parse::<u8>());
        Some(hex(n.next()?.ok()?, n.next()?.ok()?, n.next()?.ok()?))
    };
    SystemColors {
        dark: None,
        base: rgb("Colors:Window", "BackgroundNormal"),
        surface: rgb("Colors:View", "BackgroundNormal"),
        text: rgb("Colors:Window", "ForegroundNormal"),
        accent: rgb("General", "AccentColor").or_else(|| rgb("Colors:Selection", "BackgroundNormal")),
        border: None,
    }
}

/// Colores de `@define-color` en formato `#hex` o `rgb()`, con referencias
/// `@otro_color`. Las funciones de GTK (shade, mix, alpha) se ignoran.
#[cfg(any(target_os = "linux", test))]
fn parse_gtk_css(css: &str) -> SystemColors {
    let mut defs = std::collections::HashMap::new();
    for piece in css.split("@define-color").skip(1) {
        let Some((decl, _)) = piece.split_once(';') else { continue };
        let Some((name, value)) = decl.trim().split_once(char::is_whitespace) else { continue };
        defs.insert(name.to_string(), value.trim().to_string());
    }
    let resolve = |name: &str| -> Option<String> {
        let mut v = defs.get(name)?.as_str();
        for _ in 0..4 {
            match v.strip_prefix('@') {
                Some(other) => v = defs.get(other)?.as_str(),
                None => break,
            }
        }
        if let Some((r, g, b)) = parse_hex(v) {
            return Some(hex(r, g, b));
        }
        let inner = v.strip_prefix("rgb(").or_else(|| v.strip_prefix("rgba("))?.strip_suffix(')')?;
        let mut n = inner.split(',').map(|p| p.trim().parse::<u8>());
        Some(hex(n.next()?.ok()?, n.next()?.ok()?, n.next()?.ok()?))
    };
    let first = |names: &[&str]| names.iter().find_map(|n| resolve(n));
    SystemColors {
        dark: None,
        base: first(&["window_bg_color", "theme_bg_color"]),
        surface: first(&["view_bg_color", "theme_base_color", "card_bg_color"]),
        text: first(&["window_fg_color", "theme_fg_color"]),
        accent: first(&["accent_bg_color", "accent_color", "theme_selected_bg_color"]),
        border: first(&["borders"]),
    }
}

// ── Windows ──────────────────────────────────────────────────────────────

#[cfg(windows)]
fn read() -> SystemColors {
    use winreg::{enums::HKEY_CURRENT_USER, RegKey};
    let user = RegKey::predef(HKEY_CURRENT_USER);
    let dword = |key: &str, name: &str| user.open_subkey(key).ok()?.get_value::<u32, _>(name).ok();
    SystemColors {
        dark: dword(r"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize", "AppsUseLightTheme").map(|v| v == 0),
        // El registro lo guarda como 0xAABBGGRR.
        accent: dword(r"Software\Microsoft\Windows\DWM", "AccentColor")
            .map(|v| hex(v as u8, (v >> 8) as u8, (v >> 16) as u8)),
        ..Default::default()
    }
}

/// En Windows avisa la propia ventana (ver `window_changed`).
#[cfg(windows)]
fn start_watching(_app: &AppHandle) {}

/// Cambio de claro u oscuro, o la ventana recupera el foco después de que el
/// usuario pasó por Configuración de Windows.
#[cfg(windows)]
pub fn window_changed(app: &AppHandle) {
    if LAST.lock().is_ok_and(|l| l.is_some()) {
        refresh(app);
    }
}

#[cfg(not(any(windows, target_os = "linux")))]
fn read() -> SystemColors {
    SystemColors::default()
}

#[cfg(not(any(windows, target_os = "linux")))]
fn start_watching(_app: &AppHandle) {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn kdeglobals_colors() {
        let c = parse_kdeglobals(
            "[Colors:Selection]\nBackgroundNormal=61,174,233\n[Colors:View]\nBackgroundNormal=27,30,32\n\
             [Colors:Window]\nBackgroundNormal=42,46,50\nForegroundNormal=252,252,252\n[General]\nColorScheme=BreezeDark\n",
        );
        assert_eq!(c.base.as_deref(), Some("#2a2e32"));
        assert_eq!(c.surface.as_deref(), Some("#1b1e20"));
        assert_eq!(c.text.as_deref(), Some("#fcfcfc"));
        assert_eq!(c.accent.as_deref(), Some("#3daee9"));
        let own = parse_kdeglobals("[Colors:Selection]\nBackgroundNormal=1,2,3\n[General]\nAccentColor=200,10,20\n");
        assert_eq!(own.accent.as_deref(), Some("#c80a14"));
    }

    #[test]
    fn gtk_css_colors() {
        let c = parse_gtk_css(
            "@define-color blue_1 #3584e4;\n@define-color accent_bg_color @blue_1;\n\
             @define-color window_bg_color rgb(36, 36, 36);\n@define-color window_fg_color #fff;\n\
             @define-color view_bg_color shade(#000, 1.2);\n",
        );
        assert_eq!(c.accent.as_deref(), Some("#3584e4"));
        assert_eq!(c.base.as_deref(), Some("#242424"));
        assert_eq!(c.text.as_deref(), Some("#ffffff"));
        assert_eq!(c.surface, None);
    }

    #[test]
    fn hex_parsing() {
        assert_eq!(parse_hex("#0e1116"), Some((14, 17, 22)));
        assert_eq!(parse_hex("#fff"), Some((255, 255, 255)));
        assert_eq!(parse_hex("red"), None);
        assert_eq!(parse_hex("#12345"), None);
    }
}
