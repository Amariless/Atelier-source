// Ícono de bandeja y comportamiento al cerrar la ventana.

use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::sync::Mutex;
use crate::i18n::{tr, tr_with};
use tauri::{
    menu::{Menu, MenuItem, PredefinedMenuItem, Submenu},
    tray::{MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager,
};

// ══════════════════════════════════════════════════════════════════════════
//  Estado del temporizador/pomodoro (puente desde Reloj/ui.js)
// ══════════════════════════════════════════════════════════════════════════

static TIMER_ACTIVE: AtomicBool = AtomicBool::new(false);
// Epoch en ms de cuándo termina la cuenta regresiva actual -- 0 si no
// aplica. Con esto alcanza para que este lado recalcule "cuánto falta" en
// cualquier momento, sin depender de que Reloj sega mandando avisos.
static TIMER_END_EPOCH_MS: AtomicI64 = AtomicI64::new(0);
static TIMER_LABEL: Mutex<Option<String>> = Mutex::new(None); // "Pomodoro (Trabajo)" / "Temporizador"

/// ¿Hay un temporizador en marcha? Lo informa Reloj/ui.js.
pub fn is_timer_active() -> bool {
    TIMER_ACTIVE.load(Ordering::SeqCst)
}

// Reloj avisa al arrancar (con la hora de fin) y al detenerse.
#[tauri::command]
pub fn reloj_set_active(app: AppHandle, active: bool, end_epoch_ms: Option<i64>, label: Option<String>) {
    TIMER_ACTIVE.store(active, Ordering::SeqCst);
    TIMER_END_EPOCH_MS.store(if active { end_epoch_ms.unwrap_or(0) } else { 0 }, Ordering::SeqCst);
    if let Ok(mut g) = TIMER_LABEL.lock() {
        *g = if active { label } else { None };
    }
    sync_tray_state(&app);
}

fn color_mode_label(mode: &str) -> &'static str {
    match mode {
        "grayscale" => "escala de grises",
        "grayscale_inverted" => "escala de grises invertida",
        "reading" => "modo lectura",
        "invert" => "colores invertidos",
        _ => "activo",
    }
}

fn timer_status_line() -> Option<String> {
    if !is_timer_active() {
        return None;
    }
    let label = TIMER_LABEL.lock().ok().and_then(|g| g.clone()).unwrap_or_else(|| tr("Temporizador"));
    let end = TIMER_END_EPOCH_MS.load(Ordering::SeqCst);
    if end <= 0 {
        return Some(label);
    }
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    let remaining_secs = ((end - now_ms) / 1000).max(0);
    let mm = remaining_secs / 60;
    let ss = remaining_secs % 60;
    Some(format!("{label} · {mm:02}:{ss:02} {}", tr("restantes")))
}

fn status_text() -> String {
    let mut parts: Vec<String> = Vec::new();
    if crate::syncthing::is_running() {
        parts.push(tr("Syncthing encendido"));
    }
    if let Some(t) = timer_status_line() {
        parts.push(t);
    }
    if parts.is_empty() {
        "Atelier".to_string()
    } else {
        format!("Atelier · {}", parts.join(" · "))
    }
}

// ══════════════════════════════════════════════════════════════════════════
//  El ícono en sí
// ══════════════════════════════════════════════════════════════════════════

struct TrayHandles {
    tray: TrayIcon,
    status_item: MenuItem<tauri::Wry>,
}
static TRAY: Mutex<Option<TrayHandles>> = Mutex::new(None);

// Herramienta a abrir al volver desde la bandeja: Sync tiene prioridad sobre
// Reloj.
fn preferred_tool_hint() -> &'static str {
    if crate::syncthing::is_running() {
        "SyncManager"
    } else {
        "Reloj"
    }
}

fn show_main_window(app: &AppHandle) {
    open_specific_tool(app, preferred_tool_hint());
}

fn open_specific_tool(app: &AppHandle, tool_id: &str) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.show();
        let _ = win.set_focus();
        // main.js escucha este evento y selecciona la herramienta.
        let _ = app.emit("tray-open-tool", tool_id);
        refresh_tray_texts_and_menu(app);
    }
}

/// Pide cerrar la app. Con una importación en marcha no cierra: muestra la ventana
/// y deja que el usuario elija entre pausar, llevarla a la bandeja o cerrar.
pub(crate) fn quit_app(app: &AppHandle) {
    if crate::importer::import_active() {
        if let Some(win) = app.get_webview_window("main") {
            let _ = win.show();
            let _ = win.set_focus();
        }
        let _ = app.emit("close-ask", "tray");
        return;
    }
    quit_app_now(app);
}

#[tauri::command]
pub fn app_quit(app: AppHandle) {
    quit_app_now(&app);
}

#[tauri::command]
pub fn app_hide_to_tray(app: AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.hide();
    }
    ensure_tray(&app);
}

// Cierra Syncthing de forma ordenada antes de salir.
pub(crate) fn quit_app_now(app: &AppHandle) {
    let app2 = app.clone();
    tauri::async_runtime::spawn(async move {
        if crate::syncthing::is_running() {
            let _ = crate::syncthing::st_stop().await;
        }
        // La ventana está oculta y no emite CloseRequested: la limpieza se pide
        // aquí.
        crate::systool::cleanup_on_exit(&app2);
        crate::capture::cleanup_on_exit(&app2);
        app2.exit(0);
    });
}

// El ícono existe siempre; las actividades en curso aparecen en un submenú que
// se reconstruye cuando cambian.
pub fn create_tray(app: &AppHandle) {
    {
        let already_exists = TRAY.lock().map(|g| g.is_some()).unwrap_or(false);
        if already_exists {
            return; // ya existe -- nunca se recrea de la nada
        }
    }

    let Ok(status_item) = MenuItem::with_id(app, "status", status_text(), false, None::<&str>) else { return };
    let icon = app.default_window_icon().cloned();

    let mut builder = TrayIconBuilder::new()
        .show_menu_on_left_click(false)
        .tooltip(status_text())
        .on_menu_event(|app, event| {
            let id = event.id().as_ref();
            if id == "open" {
                show_main_window(app);
            } else if id == "quit" {
                quit_app(app);
            } else if id == "open-taskmgr" {
                // Abre Sistema directamente en la pestaña de procesos.
                crate::systool::set_pending_sistema_tab("procesos");
                open_specific_tool(app, "Sistema");
            } else if let Some(tool_id) = id.strip_prefix("open-tool:") {
                open_specific_tool(app, tool_id);
            } else if id == "st-stop" {
                tauri::async_runtime::spawn(async {
                    let _ = crate::syncthing::st_stop().await;
                });
            } else if id == "reloj-stop-tray" {
                // El temporizador vive en el frontend: se le avisa con un
                // evento.
                let _ = app.emit("reloj-tray-action", serde_json::json!({ "action": "stop" }));
            } else if id == "sys-revert-tray" {
                let app2 = app.clone();
                tauri::async_runtime::spawn(async move {
                    let _ = crate::systool::sys_revert_all(app2).await;
                });
            }
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main_window(tray.app_handle());
            }
        });

    if let Some(icon) = icon {
        builder = builder.icon(icon);
    }

    if let Ok(tray) = builder.build(app) {
        if let Ok(mut guard) = TRAY.lock() {
            *guard = Some(TrayHandles { tray, status_item });
        }
        // El menú en sí se arma con la lógica dinámica (submenú de
        // herramientas activas) apenas el ícono existe.
        rebuild_menu(app);
    }
}

fn build_tool_submenu(app: &AppHandle, label: &str, tool_id: &str, status_line: Option<&str>, extra_id: &str, extra_label: &str) -> Option<Submenu<tauri::Wry>> {
    let open = MenuItem::with_id(app, format!("open-tool:{tool_id}"), tr("Abrir panel"), true, None::<&str>).ok()?;
    let sep = PredefinedMenuItem::separator(app).ok()?;
    let extra = MenuItem::with_id(app, extra_id, extra_label, true, None::<&str>).ok()?;

    let mut items: Vec<Box<dyn tauri::menu::IsMenuItem<tauri::Wry>>> = Vec::new();
    if let Some(line) = status_line {
        if let Ok(status) = MenuItem::with_id(app, format!("status-{tool_id}"), line, false, None::<&str>) {
            items.push(Box::new(status));
        }
    }
    items.push(Box::new(open));
    items.push(Box::new(sep));
    items.push(Box::new(extra));

    let refs: Vec<&dyn tauri::menu::IsMenuItem<tauri::Wry>> = items.iter().map(|b| b.as_ref()).collect();
    Submenu::with_items(app, label, true, &refs).ok()
}

static LAST_MENU_SIG: Mutex<String> = Mutex::new(String::new());

/// Resumen de todo lo que el menú muestra. En KDE el menú es DBusMenu:
/// reemplazarlo sin que haya cambiado nada cierra el menú abierto y hace
/// parpadear el ítem bajo el cursor, así que solo se reconstruye cuando
/// esta firma cambia.
fn menu_signature() -> String {
    format!(
        "{}|{}|{}|{}|{}",
        status_text(),
        crate::syncthing::is_running(),
        if is_timer_active() { timer_status_line().unwrap_or_default() } else { String::new() },
        crate::systool::sys_get_color_mode(),
        crate::systool::sys_get_keep_awake(),
    )
}

/// Reconstruye el menú entero (texto de estado + submenú de herramientas
/// activas) cuando algo de lo que muestra cambió.
fn rebuild_menu(app: &AppHandle) {
    let sig = menu_signature();
    if LAST_MENU_SIG.lock().map(|l| *l == sig).unwrap_or(false) {
        return;
    }
    let Ok(open_item) = MenuItem::with_id(app, "open", tr("Abrir Atelier"), true, None::<&str>) else { return };
    // Acceso al administrador de tareas, siempre visible; no activa sondeos.
    let Ok(taskmgr_item) = MenuItem::with_id(app, "open-taskmgr", tr("Administrador de tareas"), true, None::<&str>) else { return };
    let Ok(sep1) = PredefinedMenuItem::separator(app) else { return };
    let Ok(sep2) = PredefinedMenuItem::separator(app) else { return };
    let Ok(quit_item) = MenuItem::with_id(app, "quit", tr("Cerrar Atelier"), true, None::<&str>) else { return };
    let status_text_now = status_text();
    let Ok(status_item) = MenuItem::with_id(app, "status", &status_text_now, false, None::<&str>) else { return };

    // Un submenú con acciones rápidas por cada actividad en segundo plano.
    let mut submenus: Vec<Submenu<tauri::Wry>> = Vec::new();
    if crate::syncthing::is_running() {
        if let Some(sm) = build_tool_submenu(app, "Syncthing", "SyncManager", None, "st-stop", &tr("Detener Syncthing")) {
            submenus.push(sm);
        }
    }
    if is_timer_active() {
        let line = timer_status_line();
        if let Some(sm) = build_tool_submenu(app, &tr("Temporizador"), "Reloj", line.as_deref(), "reloj-stop-tray", &tr("Detener")) {
            submenus.push(sm);
        }
    }
    // Efectos de Sistema que siguen activos y se pueden cortar desde la bandeja.
    let color_mode = crate::systool::sys_get_color_mode();
    let keep_awake = crate::systool::sys_get_keep_awake();
    if (!color_mode.is_empty() && color_mode != "off") || keep_awake {
        let mut parts: Vec<String> = Vec::new();
        if !color_mode.is_empty() && color_mode != "off" {
            parts.push(tr_with("Filtro de color: {s1}", &[&tr(color_mode_label(&color_mode))]));
        }
        if keep_awake {
            parts.push(tr("Manteniendo la PC despierta"));
        }
        let line = parts.join(" · ");
        if let Some(sm) = build_tool_submenu(app, &tr("Sistema"), "Sistema", Some(&line), "sys-revert-tray", &tr("Revertir todo")) {
            submenus.push(sm);
        }
    }

    let placeholder = if submenus.is_empty() {
        MenuItem::with_id(app, "none-active", tr("Sin herramientas de fondo activas ahora"), false, None::<&str>).ok()
    } else {
        None
    };

    let mut items: Vec<&dyn tauri::menu::IsMenuItem<tauri::Wry>> = vec![&open_item, &taskmgr_item, &status_item, &sep1];
    for sm in &submenus {
        items.push(sm);
    }
    if let Some(ph) = &placeholder {
        items.push(ph);
    }
    items.push(&sep2);
    items.push(&quit_item);

    if let Ok(menu) = Menu::with_items(app, &items) {
        if let Ok(mut guard) = TRAY.lock() {
            if let Some(h) = guard.as_mut() {
                let _ = h.tray.set_menu(Some(menu));
                let _ = h.tray.set_tooltip(Some(&status_text_now));
                h.status_item = status_item;
                if let Ok(mut last) = LAST_MENU_SIG.lock() { *last = sig; }
            }
        }
    }
}

/// Recalcula texto + submenú -- se llama cada vez que algo que el menú
/// refleja puede haber cambiado (ticker de fondo, al volver de la bandeja,
/// etc.). El ícono en sí ya existe siempre (ver create_tray) -- esto NUNCA
/// lo crea ni lo destruye, solo lo mantiene al día.
pub fn refresh_tray_texts_and_menu(app: &AppHandle) {
    if TRAY.lock().map(|g| g.is_some()).unwrap_or(false) {
        rebuild_menu(app);
    }
}

/// Cambió el idioma: el menú se arma de nuevo aunque su contenido no cambie.
pub fn language_changed(app: &AppHandle) {
    if let Ok(mut sig) = LAST_MENU_SIG.lock() {
        sig.clear();
    }
    refresh_tray_texts_and_menu(app);
}

/// Actualiza el menú de la bandeja.
pub fn sync_tray_state(app: &AppHandle) {
    refresh_tray_texts_and_menu(app);
}

/// Compatibilidad -- el ícono ya existe siempre, esto solo se asegura de
/// que así sea (primera vez) y refresca su contenido.
pub fn ensure_tray(app: &AppHandle) {
    create_tray(app);
    refresh_tray_texts_and_menu(app);
}

/// Ticker de fondo: recalcula el countdown del temporizador (a partir del
/// epoch guardado, sin depender del frontend) y reevalúa si el ícono
/// debería aparecer/desaparecer -- arranca una sola vez, en el setup() de
/// la app, y corre mientras el proceso viva.
pub fn start_background_ticker(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let mut interval = tokio::time::interval(std::time::Duration::from_secs(5));
        loop {
            interval.tick().await;
            refresh_tray_texts_and_menu(&app);
        }
    });
}

// ══════════════════════════════════════════════════════════════════════════
//  Comportamiento de cierre configurable (Settings > Apariencia)
//
//  "Auto" (default, comportamiento de siempre): solo se minimiza a
//  bandeja si Syncthing o un pomodoro/temporizador están activos --
//  cerrar sin ninguno de los dos activo mata el proceso normal.
//  "AlwaysBackground": cerrar SIEMPRE minimiza a bandeja, sin importar el
//  estado de sync/timer -- para quien prefiere que la app nunca se cierre
//  de verdad salvo por "Cerrar Atelier" desde el ícono.
// ══════════════════════════════════════════════════════════════════════════

#[derive(Clone, Copy, PartialEq, Eq)]
enum CloseMode {
    Auto,
    AlwaysBackground,
}

static CLOSE_MODE: Mutex<CloseMode> = Mutex::new(CloseMode::Auto);

fn close_mode_path(app: &AppHandle) -> Option<std::path::PathBuf> {
    app.path().app_config_dir().ok().map(|d| d.join("window_behavior.json"))
}

fn close_mode_from_str(s: &str) -> CloseMode {
    if s == "always_background" { CloseMode::AlwaysBackground } else { CloseMode::Auto }
}

fn close_mode_to_str(m: CloseMode) -> &'static str {
    match m {
        CloseMode::Auto => "auto",
        CloseMode::AlwaysBackground => "always_background",
    }
}

/// Se llama una sola vez desde setup() para restaurar lo que el usuario
/// haya elegido en una sesión anterior (si nunca lo tocó, sigue en "Auto").
pub fn load_close_mode(app: &AppHandle) {
    let Some(path) = close_mode_path(app) else { return };
    let Ok(s) = std::fs::read_to_string(&path) else { return };
    let Ok(v) = serde_json::from_str::<serde_json::Value>(&s) else { return };
    let mode = v.get("closeMode").and_then(|x| x.as_str()).unwrap_or("auto");
    if let Ok(mut g) = CLOSE_MODE.lock() {
        *g = close_mode_from_str(mode);
    }
}

#[tauri::command]
pub fn set_close_mode(app: AppHandle, mode: String) -> Result<(), String> {
    let m = close_mode_from_str(&mode);
    if let Ok(mut g) = CLOSE_MODE.lock() {
        *g = m;
    }
    if let Some(path) = close_mode_path(&app) {
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let json = serde_json::json!({ "closeMode": close_mode_to_str(m) });
        std::fs::write(&path, json.to_string()).map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub fn get_close_mode() -> String {
    let mode = CLOSE_MODE.lock().map(|g| *g).unwrap_or(CloseMode::Auto);
    close_mode_to_str(mode).to_string()
}

/// Si el estado no se puede leer, se asume que la app puede cerrarse.
pub fn should_always_background() -> bool {
    let mode = CLOSE_MODE.lock().map(|g| *g).unwrap_or(CloseMode::Auto);
    matches!(mode, CloseMode::AlwaysBackground)
}

// ── Inicio con la sesión ──
// Inicio con la sesión: el plugin autostart sabe si está activado; aquí solo se
// guarda cómo arrancar.

/// Síncrono: se lee en setup() antes de mostrar la ventana.
pub fn get_startup_mode(app: &AppHandle) -> String {
    let Some(path) = close_mode_path(app) else { return "foreground".to_string() };
    let Ok(s) = std::fs::read_to_string(&path) else { return "foreground".to_string() };
    let Ok(v) = serde_json::from_str::<serde_json::Value>(&s) else { return "foreground".to_string() };
    v.get("startupMode").and_then(|x| x.as_str()).unwrap_or("foreground").to_string()
}

#[tauri::command]
pub fn get_startup_mode_cmd(app: AppHandle) -> String {
    get_startup_mode(&app)
}

#[tauri::command]
pub fn set_startup_mode(app: AppHandle, mode: String) -> Result<(), String> {
    let mode = if mode == "background" { "background" } else { "foreground" };
    let path = close_mode_path(&app).ok_or("No se pudo ubicar la carpeta de configuración")?;
    let mut v: serde_json::Value = std::fs::read_to_string(&path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_else(|| serde_json::json!({}));
    v["startupMode"] = serde_json::Value::String(mode.to_string());
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    std::fs::write(&path, v.to_string()).map_err(|e| e.to_string())
}

// Linux: el plugin deriva el nombre del .desktop del ejecutable, que en un
// AppImage cambia entre versiones y renombres; así quedaban entradas viejas
// que el interruptor no veía ni podía quitar. Aquí se maneja el archivo a
// mano y se reconoce cualquier entrada de Atelier (incluida la de "Alejo Tools").
#[cfg(target_os = "linux")]
mod linux_autostart {
    use std::path::PathBuf;

    fn dir() -> Option<PathBuf> { dirs::config_dir().map(|d| d.join("autostart")) }

    /// Entradas del usuario que arrancan esta app, por nombre o por su Exec.
    pub fn entries() -> Vec<PathBuf> {
        let Some(d) = dir() else { return vec![] };
        let Ok(rd) = std::fs::read_dir(&d) else { return vec![] };
        rd.flatten().map(|e| e.path()).filter(|p| {
            if p.extension().and_then(|x| x.to_str()) != Some("desktop") { return false; }
            let stem = p.file_stem().and_then(|x| x.to_str()).unwrap_or("").to_lowercase();
            if stem == "atelier" || stem == "alejo-tools" || stem == "alejo tools" { return true; }
            let body = std::fs::read_to_string(p).unwrap_or_default().to_lowercase();
            body.lines().any(|l| l.starts_with("exec=") && (l.contains("atelier") || l.contains("alejo-tools") || l.contains("alejo_tools")))
        }).collect()
    }
    pub fn is_enabled() -> bool { !entries().is_empty() }
    pub fn disable() -> Result<(), String> {
        for p in entries() { std::fs::remove_file(&p).map_err(|e| format!("No se pudo quitar {}: {e}", p.display()))?; }
        Ok(())
    }
    pub fn enable() -> Result<(), String> {
        disable()?;
        let d = dir().ok_or("No se pudo ubicar ~/.config/autostart")?;
        std::fs::create_dir_all(&d).map_err(|e| e.to_string())?;
        let wrapper = dirs::home_dir().map(|h| h.join(".local/bin/atelier")).filter(|p| p.exists());
        let exec = match (wrapper, std::env::var("APPIMAGE")) {
            (Some(w), _) => w.to_string_lossy().to_string(),
            (None, Ok(a)) if !a.is_empty() => a,
            _ => std::env::current_exe().map_err(|e| e.to_string())?.to_string_lossy().to_string(),
        };
        let body = format!("[Desktop Entry]\nType=Application\nVersion=1.0\nName=Atelier\nComment=Abre Atelier al iniciar sesión\nExec=\"{exec}\" --autostart\nStartupNotify=false\nTerminal=false\n");
        std::fs::write(d.join("atelier.desktop"), body).map_err(|e| e.to_string())
    }
}

#[tauri::command]
pub fn get_autostart_enabled(app: AppHandle) -> bool {
    #[cfg(target_os = "linux")]
    { let _ = &app; return linux_autostart::is_enabled(); }
    #[cfg(not(target_os = "linux"))]
    {
        use tauri_plugin_autostart::ManagerExt;
        app.autolaunch().is_enabled().unwrap_or(false)
    }
}

/// "Iniciar Sync también" al abrir Atelier con el dispositivo.
#[tauri::command]
pub fn get_autostart_sync(app: AppHandle) -> bool {
    let Some(path) = close_mode_path(&app) else { return false };
    let Ok(s) = std::fs::read_to_string(&path) else { return false };
    let Ok(v) = serde_json::from_str::<serde_json::Value>(&s) else { return false };
    v.get("autostartSync").and_then(|x| x.as_bool()).unwrap_or(false)
}

#[tauri::command]
pub fn set_autostart_sync(app: AppHandle, sync: bool) -> Result<(), String> {
    let path = close_mode_path(&app).ok_or("No se pudo ubicar la carpeta de configuración")?;
    let mut v: serde_json::Value = std::fs::read_to_string(&path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_else(|| serde_json::json!({}));
    v["autostartSync"] = serde_json::Value::Bool(sync);
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    std::fs::write(&path, v.to_string()).map_err(|e| e.to_string())
}

// ══════════════════════════════════════════════════════════════════════════
//  Atajo global de "Captura de pantalla al portapapeles" (herramienta
//  Sistema) -- guardado en el mismo window_behavior.json que CloseMode/
//  startupMode. El registro del atajo en sí (tauri-plugin-global-shortcut)
//  vive en lib.rs, que es quien tiene el handler -- aquí solo se persiste
//  el texto elegido.
// ══════════════════════════════════════════════════════════════════════════
pub const DEFAULT_SCREENSHOT_HOTKEY: &str = "Ctrl+Alt+S";

pub fn get_screenshot_hotkey(app: &AppHandle) -> String {
    let Some(path) = close_mode_path(app) else { return DEFAULT_SCREENSHOT_HOTKEY.to_string() };
    let Ok(s) = std::fs::read_to_string(&path) else { return DEFAULT_SCREENSHOT_HOTKEY.to_string() };
    let Ok(v) = serde_json::from_str::<serde_json::Value>(&s) else { return DEFAULT_SCREENSHOT_HOTKEY.to_string() };
    v.get("screenshotHotkey").and_then(|x| x.as_str()).unwrap_or(DEFAULT_SCREENSHOT_HOTKEY).to_string()
}

#[tauri::command]
pub fn get_screenshot_hotkey_cmd(app: AppHandle) -> String {
    get_screenshot_hotkey(&app)
}

pub fn save_screenshot_hotkey(app: &AppHandle, hotkey: &str) -> Result<(), String> {
    let path = close_mode_path(app).ok_or("No se pudo ubicar la carpeta de configuración")?;
    let mut v: serde_json::Value = std::fs::read_to_string(&path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_else(|| serde_json::json!({}));
    v["screenshotHotkey"] = serde_json::Value::String(hotkey.to_string());
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    std::fs::write(&path, v.to_string()).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn set_autostart_enabled(app: AppHandle, enabled: bool) -> Result<(), String> {
    #[cfg(target_os = "linux")]
    {
        let _ = &app;
        return if enabled { linux_autostart::enable() } else { linux_autostart::disable() };
    }
    #[cfg(not(target_os = "linux"))]
    {
        use tauri_plugin_autostart::ManagerExt;
        let mgr = app.autolaunch();
        let result = if enabled { mgr.enable() } else { mgr.disable() };
        result.map_err(|e| e.to_string())
    }
}
