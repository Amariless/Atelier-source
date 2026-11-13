// tray.rs: ícono de bandeja del sistema.
//
// Pedido del usuario (varias rondas):
//  - Si Syncthing está corriendo o hay un pomodoro/temporizador activo, la
//    app pasa a vivir como ícono de bandeja -- clic izquierdo para volver,
//    clic derecho abre un menú ("Abrir"/estado/"Cerrar", que apaga
//    Syncthing de forma segura antes de matar el proceso).
//  - El ícono debe aparecer apenas cualquiera de esas 2 condiciones se
//    activa (aunque la ventana siga abierta), no recién al cerrar --
//    sync_tray_state() es el punto central que decide esto.
//  - El tooltip/estado del temporizador no puede depender de que el
//    setInterval de Reloj/ui.js siga corriendo al segundo una vez la
//    ventana está oculta (Chromium throttlea fuerte los timers de páginas
//    ocultas) -- por eso Reloj solo manda la fecha/hora ABSOLUTA de fin
//    (epoch ms) una vez por arranque/resume, y este lado recalcula
//    "cuánto falta" él solo con su propio ticker (start_background_ticker),
//    completamente independiente del JS.
//  - El comportamiento de cierre es configurable (ver CloseMode): por
//    default solo se minimiza a bandeja si sync/timer están activos
//    (Auto); el usuario puede pedir que SIEMPRE se minimice al cerrar,
//    pase lo que pase (AlwaysBackground) -- ver Settings > Apariencia.

use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::sync::Mutex;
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

/// ¿Hay un pomodoro/temporizador corriendo ahora mismo? Puesto al día por
/// reloj_set_active() (ver comando más abajo), invocado desde Reloj/ui.js.
pub fn is_timer_active() -> bool {
    TIMER_ACTIVE.load(Ordering::SeqCst)
}

// NUEVO: Reloj/ui.js llama esto al arrancar/reanudar (con la fecha/hora de
// fin real) y al pausar/terminar/reiniciar (active=false) -- YA NO manda
// un string armado con el tiempo restante en cada tick, porque eso dejaba
// de fiarse apenas la ventana se ocultaba (ver comentario grande arriba).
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
    let label = TIMER_LABEL.lock().ok().and_then(|g| g.clone()).unwrap_or_else(|| "Temporizador".to_string());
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
    Some(format!("{label} · {mm:02}:{ss:02} restantes"))
}

fn status_text() -> String {
    let mut parts: Vec<String> = Vec::new();
    if crate::syncthing::is_running() {
        parts.push("Syncthing encendido".to_string());
    }
    // NUEVO (KDE Connect empaquetado): mismo trato que Syncthing -- si el
    // motor está prendido, se refleja aquí también (ver
    // kdeconnect::refresh_running_state, llamado desde el ticker de fondo
    // más abajo).
    if crate::kdeconnect::is_running() {
        parts.push("KDE Connect encendido".to_string());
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

// A qué herramienta conviene abrir la ventana si el usuario vuelve desde
// la bandeja -- prioriza Sync (el pedido lo nombra explícitamente: "que me
// abra la app con el sincronizador abierto"); si lo único activo es el
// temporizador, abre Reloj en su lugar.
fn preferred_tool_hint() -> &'static str {
    if crate::syncthing::is_running() {
        "SyncManager"
    } else if crate::kdeconnect::is_running() {
        "KdeConnect"
    } else {
        "Reloj"
    }
}

fn show_main_window(app: &AppHandle) {
    open_specific_tool(app, preferred_tool_hint());
}

/// NUEVO (pedido del usuario -- "que las herramientas activas tengan su
/// propia pestaña en el mismo ícono"): a diferencia de show_main_window
/// (que adivina cuál conviene con preferred_tool_hint), esto salta
/// directo a la herramienta que el usuario clickeó en el submenú.
fn open_specific_tool(app: &AppHandle, tool_id: &str) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.show();
        let _ = win.set_focus();
        // NUEVO: le avisa al frontend a qué herramienta conviene saltar --
        // main.js escucha este evento y selecciona la pestaña correspondiente
        // en el sidebar (ver init() en main.js).
        let _ = app.emit("tray-open-tool", tool_id);
        refresh_tray_texts_and_menu(app);
    }
}

// Apaga Syncthing de forma segura (si está corriendo) y RECIÉN AHÍ mata el
// proceso de verdad -- pedido explícito del usuario ("matar el proceso,
// apagando también el Sync de manera segura"). El menú en sí ya no lo
// aclara (pedido: quitar la aclaración del label), pero el comportamiento
// sigue siendo el mismo.
fn quit_from_tray(app: &AppHandle) {
    let app2 = app.clone();
    tauri::async_runtime::spawn(async move {
        if crate::syncthing::is_running() {
            let _ = crate::syncthing::st_stop().await;
        }
        // NUEVO (KDE Connect empaquetado): mismo trato -- no dejar
        // kdeconnectd/dbus-daemon/kdeconnect-indicator huérfanos corriendo
        // después de que Atelier ya se cerró.
        if crate::kdeconnect::is_running() {
            let _ = crate::kdeconnect::kc_stop(app2.clone()).await;
        }
        // NUEVO (herramienta Sistema): "Cerrar" desde la bandeja llama a
        // app.exit() directo, sin pasar por el evento CloseRequested de la
        // ventana (que ya ni existe -- está oculta) -- así que la limpieza
        // de filtro de color/mantener despierta/pantallas suspendidas
        // tiene que pedirse aquí también, o quedaría huérfana.
        crate::systool::cleanup_on_exit(&app2);
        crate::capture::cleanup_on_exit(&app2);
        app2.exit(0);
    });
}

// NUEVO (pedido del usuario -- "que el ícono de la bandeja nunca se cierre
// pase lo que pase, salvo que el usuario lo haga a mano"): antes el ícono
// aparecía/desaparecía solo según hubiera algo activo (Sync, KDE Connect,
// un temporizador) -- eso significaba que la ÚNICA forma de reabrir la
// ventana después de cerrarla (en modo "Auto", sin nada activo) era
// literalmente no tener forma, porque para ese momento el ícono ya se
// había autodestruido. Ahora el ícono se crea UNA sola vez, apenas arranca
// la app (ver setup() en lib.rs), y vive mientras el proceso viva --
// jamás se destruye por código nuestro, solo desaparece si el usuario
// clickea "Cerrar" en su menú (que mata el proceso entero) o cierra la
// ventana sin que ninguna condición de fondo la retenga (mismo resultado:
// se acaba el proceso). "Herramientas activas" ahora es un SUBMENÚ que se
// reconstruye cada vez que algo cambia (ver refresh_tray_texts_and_menu),
// no una condición de existencia del ícono.
pub fn create_tray(app: &AppHandle) {
    {
        // FIX (auditoría -- inconsistencia con el resto del archivo): aquí
        // era .lock().unwrap() -- a diferencia de los otros 8 sitios de
        // esta misma pila (TRAY/CLOSE_MODE) que ya manejan el mutex
        // envenenado con "if let Ok(...)". Si algo en cualquier otro lado
        // paniquea sosteniendo este lock, .unwrap() propagaría ese pánico
        // aquí también -- con este cambio, en cambio, simplemente se trata
        // como "no hay tray todavía" y sigue de largo a crearlo.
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
                quit_from_tray(app);
            } else if id == "open-taskmgr" {
                // NUEVO (pedido del usuario -- "añade un acceso directo al
                // administrador de tareas desde el tray icon, eso no
                // significa que quiero que esté activo siempre, simplemente
                // poder abrirlo más fácil"): abre Sistema y le deja pedido a
                // su frontend que salte directo a la pestaña de Procesos
                // (ver PENDING_SISTEMA_TAB/sys_take_pending_tab, systool.rs)
                // -- NO activa ningún sondeo de fondo por su cuenta, es
                // exactamente el mismo "abrir el panel" de siempre, solo que
                // ya en la pestaña correcta.
                crate::systool::set_pending_sistema_tab("procesos");
                open_specific_tool(app, "Sistema");
            } else if let Some(tool_id) = id.strip_prefix("open-tool:") {
                open_specific_tool(app, tool_id);
            } else if id == "st-stop" {
                // NUEVO: acción rápida del submenú de Syncthing -- apaga sin
                // pasar por la ventana principal para nada.
                tauri::async_runtime::spawn(async {
                    let _ = crate::syncthing::st_stop().await;
                });
            } else if id == "kc-stop-tray" {
                let app2 = app.clone();
                tauri::async_runtime::spawn(async move {
                    let _ = crate::kdeconnect::kc_stop(app2).await;
                });
            } else if id == "reloj-stop-tray" {
                // NUEVO: Reloj no tiene ningún comando Tauri propio para
                // esto (su estado vive del lado del frontend, en su
                // renderer) -- se le avisa por evento, igual que
                // tray-open-tool ya hace para "a qué herramienta saltar".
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

/// NUEVO (pedido del usuario -- "que todas las herramientas que lo usan
/// puedan convivir en 1 solo tray icon a la vez y cada una tenga sus
/// campos personalizados"): antes cada herramienta activa era una sola
/// línea plana ("Syncthing -- abrir panel") sin más acción que abrir el
/// panel entero. Ahora cada una es su PROPIO submenú, con acciones
/// rápidas que no necesitan pasar por la ventana principal para nada --
/// justo el tipo de cosa para la que sirve un ícono de bandeja de verdad.
fn build_tool_submenu(app: &AppHandle, label: &str, tool_id: &str, status_line: Option<&str>, extra_id: &str, extra_label: &str) -> Option<Submenu<tauri::Wry>> {
    let open = MenuItem::with_id(app, format!("open-tool:{tool_id}"), "Abrir panel", true, None::<&str>).ok()?;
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
        "{}|{}|{}|{}|{}|{}",
        status_text(),
        crate::syncthing::is_running(),
        crate::kdeconnect::is_running(),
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
    let Ok(open_item) = MenuItem::with_id(app, "open", "Abrir Atelier", true, None::<&str>) else { return };
    // NUEVO (pedido del usuario -- "añade un acceso directo al
    // administrador de tareas desde el tray icon"): siempre visible (a
    // diferencia del submenú "Sistema" de más abajo, que solo aparece si
    // hay algo de fondo activo -- filtro de color, mantener despierta) --
    // no activa nada por su cuenta, solo abre el panel ya en esa pestaña.
    let Ok(taskmgr_item) = MenuItem::with_id(app, "open-taskmgr", "Administrador de tareas", true, None::<&str>) else { return };
    let Ok(sep1) = PredefinedMenuItem::separator(app) else { return };
    let Ok(sep2) = PredefinedMenuItem::separator(app) else { return };
    let Ok(quit_item) = MenuItem::with_id(app, "quit", "Cerrar", true, None::<&str>) else { return };
    let status_text_now = status_text();
    let Ok(status_item) = MenuItem::with_id(app, "status", &status_text_now, false, None::<&str>) else { return };

    // NUEVO: un submenú por cada herramienta de fondo activa, cada una con
    // sus propias acciones rápidas (ver build_tool_submenu) en vez de una
    // sola línea que solo abre el panel entero.
    let mut submenus: Vec<Submenu<tauri::Wry>> = Vec::new();
    if crate::syncthing::is_running() {
        if let Some(sm) = build_tool_submenu(app, "Syncthing", "SyncManager", None, "st-stop", "Detener Syncthing") {
            submenus.push(sm);
        }
    }
    if crate::kdeconnect::is_running() {
        if let Some(sm) = build_tool_submenu(app, "KDE Connect", "KdeConnect", None, "kc-stop-tray", "Apagar KDE Connect") {
            submenus.push(sm);
        }
    }
    if is_timer_active() {
        let line = timer_status_line();
        if let Some(sm) = build_tool_submenu(app, "Temporizador", "Reloj", line.as_deref(), "reloj-stop-tray", "Detener") {
            submenus.push(sm);
        }
    }
    // NUEVO: Sistema también deja cosas "activas" de fondo (filtro de
    // color, mantener despierta) que valen la pena poder cortar sin abrir
    // el panel -- reusa el mismo botón de pánico que ya tiene la
    // herramienta (sys_revert_all).
    let color_mode = crate::systool::sys_get_color_mode();
    let keep_awake = crate::systool::sys_get_keep_awake();
    if (!color_mode.is_empty() && color_mode != "off") || keep_awake {
        let mut parts: Vec<String> = Vec::new();
        if !color_mode.is_empty() && color_mode != "off" {
            parts.push(format!("Filtro de color: {}", color_mode_label(&color_mode)));
        }
        if keep_awake {
            parts.push("Manteniendo la PC despierta".to_string());
        }
        let line = parts.join(" · ");
        if let Some(sm) = build_tool_submenu(app, "Sistema", "Sistema", Some(&line), "sys-revert-tray", "Revertir todo") {
            submenus.push(sm);
        }
    }

    let placeholder = if submenus.is_empty() {
        MenuItem::with_id(app, "none-active", "Sin herramientas de fondo activas ahora", false, None::<&str>).ok()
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

/// Ya no hace falta decidir "¿debería existir?" -- el ícono siempre existe
/// (ver create_tray, llamado una sola vez en setup()). Esto queda como un
/// simple refresco de textos/submenú para no tener que tocar cada call
/// site que antes llamaba a sync_tray_state.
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
    // FIX (bug reportado -- "sigue muriendo el proceso", rastreado hasta aquí
    // por el propio usuario -- "esto empezó con lo del tray icon"): tenía
    // toda la razón. kill_foreign_instances vivía en este MISMO reloj de
    // 5 segundos, codo a codo con el vigía que reactiva el motor -- así
    // que CADA VEZ que watchdog_tick lo revivía, unos milisegundos después,
    // en la misma vuelta, kill_foreign_instances volvía a evaluarlo. Ya se
    // habían probado dos arreglos más finos alrededor de esa carrera (un
    // colchón de gracia + impedir que otros comandos lo reactiven solos) y
    // el usuario lo siguió viendo morir -- así que en vez de seguir
    // afinando el timing milisegundo a milisegundo, se saca del todo del
    // reloj rápido: detectar un ícono de bandeja duplicado no es urgente
    // (un minuto de diferencia no lo nota nadie), así que corre en su
    // propio reloj lento e independiente (ver kill_foreign_instances_ticker
    // más abajo) -- nunca más comparte el mismo instante que un reinicio
    // legítimo del motor.
    kill_foreign_instances_ticker(app.clone());

    tauri::async_runtime::spawn(async move {
        let mut interval = tokio::time::interval(std::time::Duration::from_secs(5));
        loop {
            interval.tick().await;
            // NUEVO (KDE Connect empaquetado): kdeconnect::is_running()
            // (leída más arriba, en status_text/sync_tray_state) es un
            // booleano cacheado -- esto es lo que lo mantiene al día, mismo
            // ritmo que ya usaba el resto del ticker.
            crate::kdeconnect::refresh_running_state().await;
            // NUEVO (bug reportado -- "KDE Connect se sigue muriendo solo a
            // los pocos segundos"): confirmado con el Visor de eventos que
            // el motor se cae solo (excepción real dentro del binario de
            // KDE Connect, no algo que este código provoque) -- este vigía
            // lo reactiva en silencio si el usuario lo tenía prendido a
            // propósito (ver watchdog_tick en kdeconnect.rs).
            crate::kdeconnect::watchdog_tick(&app).await;
            // NUEVO (bug reportado -- "recibo un archivo y no avisa nada"):
            // sondea Descargas por archivos nuevos (ver check_incoming_files).
            crate::kdeconnect::check_incoming_files(&app).await;
            refresh_tray_texts_and_menu(&app);
        }
    });
}

/// Reloj propio e independiente del de arriba -- ver el comentario grande
/// en start_background_ticker. Cada 90s alcanza de sobra para notar (y
/// matar) una instalación ajena de KDE Connect que se haya prendido sola,
/// sin arriesgarse a pisar un reinicio legítimo del motor propio.
fn kill_foreign_instances_ticker(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let mut interval = tokio::time::interval(std::time::Duration::from_secs(90));
        loop {
            interval.tick().await;
            crate::kdeconnect::kill_foreign_instances(&app).await;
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
//  de verdad salvo por "Cerrar" desde el ícono.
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

/// Leído por el handler de cierre en lib.rs -- true si el usuario pidió
/// "siempre minimizar a bandeja al cerrar", sin importar sync/timer.
// FIX (auditoría -- inconsistencia + esta es la ruta más sensible: se lee
// justo al cerrar la ventana): antes .lock().unwrap() -- un mutex
// envenenado aquí haría panicar a la app justo en el momento de cerrarla.
// Ante ese caso raro, se cae a "Auto" (false), el mismo default que ya usa
// close_mode_from_str cuando el archivo guardado no dice nada -- nunca
// deja a la app atrapada sin poder cerrarse.
pub fn should_always_background() -> bool {
    let mode = CLOSE_MODE.lock().map(|g| *g).unwrap_or(CloseMode::Auto);
    matches!(mode, CloseMode::AlwaysBackground)
}

// ══════════════════════════════════════════════════════════════════════════
//  Abrir con Windows (Settings > Apariencia)
//
//  El "¿está activado?" en sí lo maneja tauri-plugin-autostart (agrega/saca
//  una entrada de Atelier en el arranque de la sesión de Windows,
//  vía el registro -- HKCU\...\Run) -- eso no hace falta guardarlo aquí
//  aparte, se pregunta directo al plugin (get_autostart_enabled).
//
//  Lo que SÍ hace falta guardar es "primer plano" vs "segundo plano", algo
//  que el plugin no sabe nada de -- se guarda en el mismo
//  window_behavior.json que ya usa CloseMode (una clave más, "startupMode").
//  El plugin siempre registra el arranque con el mismo argumento fijo
//  "--autostart" (ver Builder::new().args(...) en lib.rs); es este archivo,
//  leído en setup() ANTES de mostrar la ventana, el que decide qué hacer
//  con ese arranque -- así cambiar de "segundo plano" a "primer plano" no
//  requiere re-registrar nada en el sistema, solo reescribir este JSON.
// ══════════════════════════════════════════════════════════════════════════

/// Llamado desde setup() (lib.rs), antes de que la ventana se muestre --
/// necesita ser sincrónico y barato, por eso lee el archivo directo en vez
/// de pasar por un comando async.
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

// NUEVO (pedido del usuario -- "cuando se abre [al iniciar el dispositivo],
// dejarle elegir si también quiere iniciar específicamente sync y/o KDE"):
// dos flags más en el mismo window_behavior.json que ya usa CloseMode/
// startupMode -- se leen en setup() (lib.rs), en el mismo bloque que decide
// launched_via_autostart/start_hidden, así que solo tienen efecto en un
// arranque disparado por el autoinicio del sistema (--autostart), nunca al
// abrir la app a mano.
pub fn get_autostart_sync(app: &AppHandle) -> bool {
    let Some(path) = close_mode_path(app) else { return false };
    let Ok(s) = std::fs::read_to_string(&path) else { return false };
    let Ok(v) = serde_json::from_str::<serde_json::Value>(&s) else { return false };
    v.get("autostartSync").and_then(|x| x.as_bool()).unwrap_or(false)
}

pub fn get_autostart_kde(app: &AppHandle) -> bool {
    let Some(path) = close_mode_path(app) else { return false };
    let Ok(s) = std::fs::read_to_string(&path) else { return false };
    let Ok(v) = serde_json::from_str::<serde_json::Value>(&s) else { return false };
    v.get("autostartKde").and_then(|x| x.as_bool()).unwrap_or(false)
}

#[tauri::command]
pub fn get_autostart_extras(app: AppHandle) -> (bool, bool) {
    (get_autostart_sync(&app), get_autostart_kde(&app))
}

#[tauri::command]
pub fn set_autostart_extras(app: AppHandle, sync: bool, kde: bool) -> Result<(), String> {
    let path = close_mode_path(&app).ok_or("No se pudo ubicar la carpeta de configuración")?;
    let mut v: serde_json::Value = std::fs::read_to_string(&path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_else(|| serde_json::json!({}));
    v["autostartSync"] = serde_json::Value::Bool(sync);
    v["autostartKde"] = serde_json::Value::Bool(kde);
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
