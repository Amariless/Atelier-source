// kdeconnect.rs — integración con KDE Connect, EMPAQUETADO dentro de Alejo
// Tools (no depende de la Microsoft Store ni de que esté en el PATH).
//
// A diferencia de Syncthing (un binario propio, portable, con una API REST
// local prolija en localhost:8384 -- ver syncthing.rs), KDE Connect por
// dentro habla D-Bus, no HTTP: su "core" (kdeconnectd) expone interfaces
// D-Bus, y en Windows necesita su propio dbus-daemon embebido para
// simular ese bus. Pelear con D-Bus a mano desde Rust (crates tipo `zbus`,
// más el dbus-daemon embebido) sería mucho más frágil que lo que hace
// falta acá -- en cambio, se usa `kdeconnect-cli.exe` (que YA sabe hablar
// D-Bus por su cuenta, y auto-arranca kdeconnectd + dbus-daemon la primera
// vez que hace falta -- probado a mano) como superficie de control,
// shelleándolo y parseando su salida de texto -- mismo patrón que ya usa
// este proyecto con yt-dlp (ver downloader.rs/explorer.rs).
//
// A diferencia de Syncthing (que se descarga la primera vez que se abre la
// herramienta), KDE Connect no es un binario portable de un solo archivo
// -- viene con Qt + KDE Frameworks completos (~519MB, miles de archivos).
// Por pedido explícito del usuario, en vez de descargarlo en tiempo de
// ejecución (o depender de la Microsoft Store) se vendorizó A MANO una
// copia completa de la instalación oficial dentro de
// tools/KdeConnect/vendor/ (ver .gitignore -- queda afuera de git, pero SÍ
// se empaqueta en el build final vía el mismo mecanismo de "resources" de
// tauri.conf.json que ya sirve el resto de tools/). Nada de esto depende
// de que el usuario tenga KDE Connect instalado por su cuenta.

use std::collections::HashSet;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering as AtomicOrdering};
use once_cell::sync::Lazy;
use regex::Regex;
use tauri::AppHandle;
use tokio::process::Command;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x08000000;

// ══════════════════════════════════════════════════════════════════════════
//  Dónde vive la copia vendorizada
// ══════════════════════════════════════════════════════════════════════════

fn kc_bin_dir(app: &AppHandle) -> PathBuf {
    crate::tools_dir(app).join("KdeConnect").join("vendor").join("bin")
}

fn kc_cli_path(app: &AppHandle) -> PathBuf {
    kc_bin_dir(app).join("kdeconnect-cli.exe")
}

// ══════════════════════════════════════════════════════════════════════════
//  Decodificación de la salida de la CLI
//
//  kdeconnect-cli es una app Qt -- su salida por consola sale en el
//  codepage OEM activo de Windows (CP850 en una instalación en español,
//  por ejemplo -- confirmado a mano con `chcp` en esta máquina), NO UTF-8.
//  Decodificar eso como UTF-8 a lo bruto (String::from_utf8_lossy) rompe
//  cualquier nombre de dispositivo con tilde/ñ (símbolo de reemplazo) --
//  mismo tipo de problema que yt-dlp tenía antes de forzar --encoding
//  utf-8 (ver downloader.rs), solo que acá no hay un flag equivalente: se
//  decodifica a mano con el codepage real que Windows está usando
//  (GetOEMCP + MultiByteToWideChar, igual que fullscreen.rs ya hace
//  llamadas Win32 crudas para otra cosa).
// ══════════════════════════════════════════════════════════════════════════

#[cfg(windows)]
fn decode_console_bytes(bytes: &[u8]) -> String {
    use windows::Win32::Globalization::{GetOEMCP, MultiByteToWideChar, MULTI_BYTE_TO_WIDE_CHAR_FLAGS};
    if bytes.is_empty() {
        return String::new();
    }
    unsafe {
        let cp = GetOEMCP();
        let wide_len = MultiByteToWideChar(cp, MULTI_BYTE_TO_WIDE_CHAR_FLAGS(0), bytes, None);
        if wide_len <= 0 {
            return String::from_utf8_lossy(bytes).to_string();
        }
        let mut wide: Vec<u16> = vec![0; wide_len as usize];
        let written = MultiByteToWideChar(cp, MULTI_BYTE_TO_WIDE_CHAR_FLAGS(0), bytes, Some(&mut wide));
        if written <= 0 {
            return String::from_utf8_lossy(bytes).to_string();
        }
        String::from_utf16_lossy(&wide[..written as usize])
    }
}
#[cfg(not(windows))]
fn decode_console_bytes(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes).to_string()
}

// ══════════════════════════════════════════════════════════════════════════
//  Subproceso base
// ══════════════════════════════════════════════════════════════════════════

// FIX (bug reportado -- "arrancaron 2 KDE Connect"): kdeconnect-cli
// auto-activa su propio daemon (kdeconnectd + dbus-daemon) la primera vez
// que hace falta, vía D-Bus -- eso funciona bien para UNA sola llamada,
// pero si dos invocaciones de kdeconnect-cli arrancan casi a la vez (acá
// pasaba de verdad: el render() del frontend pedía kc_my_id y
// kc_list_devices EN PARALELO, sin esperar una a la otra), ambas podían
// encontrarse con "todavía no hay daemon corriendo" al mismo tiempo e
// intentar activarlo cada una por su cuenta -- resultado: dos árboles de
// procesos (dbus-daemon + kdeconnectd + kdeconnect-indicator) totalmente
// independientes, sin enterarse una de la otra. Si el celular termina
// emparejado con UNO de los dos pero esta app sigue hablando con el otro,
// la UI nunca ve que la vinculación real pasó. Este mutex serializa TODAS
// las invocaciones a kdeconnect-cli (nunca hay dos corriendo a la vez, sin
// importar qué dispare el frontend), así la activación del daemon nunca
// tiene con quién correr una carrera.
static KC_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

// REVERTIDO (bug nuevo reportado -- "KDE Connect ahora tarda en cargar, y
// muere solo a los pocos segundos"): había una versión de esta función acá
// que renombraba kdeconnect-indicator.exe para que kdeconnectd nunca lo
// encontrara al arrancar, con la idea de que su ícono de bandeja (redundante
// con el de Alejo Tools) no llegara a existir nunca. Mala idea -- kdeconnectd
// evidentemente SÍ depende de poder lanzarlo con éxito (probablemente
// espera a que se registre, o hace algún chequeo de salud sobre él), y
// cuando no lo encuentra termina muriendo solo unos segundos después de
// arrancar. El patrón que reportó el usuario ("enciende, tarda, y se apaga
// solo a los ~7s") coincide justo con esto -- confirmado restaurando el
// .exe a mano y viendo que el daemon vuelve a quedarse arriba sin caerse.
// Se desiste de la idea por completo: kdeconnect-indicator.exe se deja
// arrancar con total normalidad (kdeconnectd queda conforme), y su ícono
// de bandeja solo se mata junto con TODO lo demás cuando el usuario apaga
// KDE Connect de verdad (ver kc_stop) -- ahí no hay riesgo, porque
// kdeconnectd muere en el mismo momento, no le queda tiempo de "darse
// cuenta" de que su hijo desapareció y reaccionar mal. Mientras esté
// encendido, su ícono de bandeja va a convivir con el de Alejo Tools --
// es un costo cosmético que vale la pena pagar con tal de no volver a
// romper el encendido.
async fn run_kc(app: &AppHandle, args: &[&str], timeout_secs: u64) -> Result<(i32, String, String), String> {
    let _guard = KC_LOCK.lock().await;
    let cli = kc_cli_path(app);
    if !cli.exists() {
        return Err(format!(
            "No se encuentra kdeconnect-cli.exe en {} -- ¿la copia vendorizada está completa? (ver tools/KdeConnect/vendor/)",
            cli.display()
        ));
    }

    let mut cmd = Command::new(&cli);
    cmd.args(args);
    cmd.stdout(Stdio::piped());
    cmd.stderr(Stdio::piped());
    cmd.stdin(Stdio::null());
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
    let stdout = decode_console_bytes(&output.stdout);
    let stderr = decode_console_bytes(&output.stderr);
    Ok((code, stdout, stderr))
}

// NUEVO: ya no es "¿está instalado en el sistema?" (siempre lo está, viene
// empaquetado) -- esto ahora solo chequea que la copia vendorizada esté
// completa, como red de seguridad por si un build está roto/incompleto.
#[tauri::command]
pub fn kc_binary_installed(app: AppHandle) -> bool {
    kc_cli_path(&app).exists()
}

// ══════════════════════════════════════════════════════════════════════════
//  Encender / apagar (pedido del usuario -- mismo "toggle" que ya tiene
//  Syncthing, ver syncthing.rs)
//
//  A diferencia de Syncthing (que Alejo Tools arranca con Command::spawn y
//  se queda con el Child para poder matarlo directo), el daemon de KDE
//  Connect (kdeconnectd.exe) NUNCA lo arranca esta app a mano -- lo
//  auto-activa kdeconnect-cli.exe vía D-Bus la primera vez que hace falta
//  (ver el comentario grande de run_kc). Por eso "encender" acá es "pedile
//  cualquier cosa a la CLI y esperá a que el daemon aparezca" y "apagar" es
//  matar los procesos por nombre+ruta (no hay ningún Child que soltar).
// ══════════════════════════════════════════════════════════════════════════

// Cacheado, no una consulta en vivo -- lo mismo que syncthing::is_running():
// el tray (tray.rs) y el handler de cierre de ventana (lib.rs) necesitan
// leer esto desde código sincrónico que no puede esperar un chequeo async.
// Se mantiene al día vía refresh_running_state() (ticker de fondo cada 5s,
// ver start_background_ticker en tray.rs) y también al toque desde
// kc_start/kc_stop/kc_status.
static KC_RUNNING: AtomicBool = AtomicBool::new(false);

pub fn is_running() -> bool {
    KC_RUNNING.load(AtomicOrdering::SeqCst)
}

// ══════════════════════════════════════════════════════════════════════════
//  NUEVO (bug reportado -- "KDE Connect se sigue muriendo solo a los pocos
//  segundos de activarse o de tocar 'buscar dispositivos'"): confirmado con
//  el Visor de eventos de Windows (Application, Id 1000) que esto NO es
//  nuestro código matándolo por error -- kdeconnectd.exe de nuestra copia
//  vendorizada se cae de verdad con una excepción real (0xc0000005, acceso
//  inválido) siempre en el mismo desplazamiento de KERNELBASE.dll, lo que
//  apunta a un bug de corrupción de memoria DENTRO del binario de KDE
//  Connect en sí (Qt/KF6), disparado por algo puntual de esta máquina/build
//  de Windows -- no algo que se pueda parchear desde acá sin recompilar
//  KDE Connect entero.
//
//  Como no se puede arreglar la causa, se ataca el síntoma: un vigía que
//  nota cuándo el motor se cayó SOLO (el usuario no tocó "Apagar") y lo
//  reactiva él mismo, en silencio, así el usuario no tiene que darse cuenta
//  y volver a tocar "Encender" a mano cada vez. Para no entrar en un loop
//  de reinicios infinito si el binario está realmente roto en este momento
//  (por ejemplo, después de una actualización de Windows que le rompa algo
//  de forma permanente), se limita a unos pocos intentos en una ventana de
//  tiempo -- pasado ese límite, avisa una vez y deja de insistir hasta que
//  el usuario vuelva a tocar "Encender" a mano.
// ══════════════════════════════════════════════════════════════════════════
static KC_WANT_RUNNING: AtomicBool = AtomicBool::new(false);
static KC_WATCHDOG_GAVE_UP: AtomicBool = AtomicBool::new(false);

// NUEVO (bug reportado -- "sigue muriendo" incluso DESPUÉS del vigía de
// arriba): con logs en vivo (Get-CimInstance + Visor de eventos) se
// confirmó que el motor no se estaba cayendo de nuevo -- desaparecía
// LIMPIO, sin volcado de error alguno, justo después de que el vigía lo
// reactivara. La única pieza de este código capaz de matarlo así, sola,
// sin que el usuario toque nada, es kill_foreign_instances -- que corre en
// el MISMO tick del ticker de fondo, JUSTO DESPUÉS de watchdog_tick (ver
// start_background_ticker en tray.rs). Aunque el filtro por ruta debería
// alcanzar para no tocar la copia propia, un proceso recién activado por
// D-Bus puede tardar un instante en que Windows termine de exponer su
// ExecutablePath real vía WMI -- una carrera exacta con "reactivar y matar
// en la misma vuelta de reloj". En vez de perseguir esa carrera milisegundo
// a milisegundo, se le da a cualquier (re)activación legítima un colchón
// de tranquilidad: kill_foreign_instances se salta su barrida por unos
// segundos después de cualquier arranque propio, dándole tiempo de sobra a
// WMI para ponerse al día antes de que se lo vuelva a evaluar.
static KC_LAST_LEGIT_START: once_cell::sync::Lazy<std::sync::Mutex<Option<std::time::Instant>>> =
    once_cell::sync::Lazy::new(|| std::sync::Mutex::new(None));
const KC_FOREIGN_SWEEP_GRACE_SECS: u64 = 12;

fn mark_legit_start() {
    if let Ok(mut g) = KC_LAST_LEGIT_START.lock() {
        *g = Some(std::time::Instant::now());
    }
}

fn within_foreign_sweep_grace() -> bool {
    match KC_LAST_LEGIT_START.lock() {
        Ok(g) => match *g {
            Some(t) => t.elapsed() < std::time::Duration::from_secs(KC_FOREIGN_SWEEP_GRACE_SECS),
            None => false,
        },
        Err(_) => false,
    }
}
const KC_WATCHDOG_MAX_RESTARTS: usize = 5;
const KC_WATCHDOG_WINDOW_SECS: u64 = 600; // 10 min

static KC_RESTART_TIMESTAMPS: Lazy<std::sync::Mutex<Vec<std::time::Instant>>> =
    Lazy::new(|| std::sync::Mutex::new(Vec::new()));

fn kc_watchdog_reset() {
    KC_WATCHDOG_GAVE_UP.store(false, AtomicOrdering::SeqCst);
    if let Ok(mut ts) = KC_RESTART_TIMESTAMPS.lock() {
        ts.clear();
    }
}

/// Llamado por el ticker de fondo (tray.rs), atrás de refresh_running_state().
pub async fn watchdog_tick(app: &AppHandle) {
    if !KC_WANT_RUNNING.load(AtomicOrdering::SeqCst) {
        return; // el usuario lo tiene apagado a propósito -- nada que vigilar
    }
    if is_running() {
        return; // sigue vivo, no hay nada que hacer
    }
    if KC_WATCHDOG_GAVE_UP.load(AtomicOrdering::SeqCst) {
        return; // ya se avisó y se dejó de insistir -- espera un "Encender" manual
    }

    let now = std::time::Instant::now();
    let window = std::time::Duration::from_secs(KC_WATCHDOG_WINDOW_SECS);
    let attempts_in_window = {
        let mut ts = match KC_RESTART_TIMESTAMPS.lock() {
            Ok(g) => g,
            Err(_) => return,
        };
        ts.retain(|t| now.duration_since(*t) < window);
        ts.len()
    };

    if attempts_in_window >= KC_WATCHDOG_MAX_RESTARTS {
        KC_WATCHDOG_GAVE_UP.store(true, AtomicOrdering::SeqCst);
        use tauri_plugin_notification::NotificationExt;
        let _ = app
            .notification()
            .builder()
            .title("KDE Connect")
            .body("El motor se siguió cayendo solo varias veces seguidas (es un bug del propio KDE Connect, no de Alejo Tools) -- se dejó de reintentar. Tocá \"Encender\" en la herramienta si querés volver a intentarlo.")
            .show();
        return;
    }

    if let Ok(mut ts) = KC_RESTART_TIMESTAMPS.lock() {
        ts.push(now);
    }

    // Mismo truco de "encender" que usa kc_start: pedirle cualquier cosa a
    // la CLI auto-activa kdeconnectd+dbus-daemon. Mejor esfuerzo -- si esta
    // vez también falla, el próximo tick del ticker (5s) lo vuelve a
    // intentar hasta agotar el presupuesto de arriba.
    // NUEVO (bug reportado -- "tiempo de espera agotado" en la primera
    // activación): justo después de instalar un build nuevo, TODOS los
    // binarios vendorizados son archivos recién escritos en disco -- el
    // primer arranque de dbus-daemon+kdeconnectd+kdeconnect-indicator
    // puede tardar bastante más que en arranques posteriores (antivirus
    // revisando los ejecutables nuevos, cachés en frío, etc., algo
    // confirmado a mano: una activación de prueba tardó varios segundos
    // pero terminó bien). 15s alcanzaba justo para el caso normal pero no
    // para el primer arranque en frío -- 30s da margen de sobra sin
    // demorar el caso normal (que igual devuelve apenas está listo, no
    // espera el máximo).
    let _ = run_kc(app, &["--my-id"], 30).await;
    for _ in 0..15 {
        if daemon_pid_alive().await {
            KC_RUNNING.store(true, AtomicOrdering::SeqCst);
            mark_legit_start();
            return;
        }
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    }
}

// Chequeo de solo lectura -- a propósito NO usa kdeconnect-cli (eso
// auto-arrancaría el daemon si estuviera apagado, justo lo contrario de lo
// que hace falta acá). `tasklist` es liviano y no dispara nada por sí solo.
#[cfg(windows)]
async fn daemon_pid_alive() -> bool {
    let mut cmd = Command::new("tasklist");
    cmd.args(["/FI", "IMAGENAME eq kdeconnectd.exe", "/NH"]);
    cmd.stdout(Stdio::piped());
    cmd.stderr(Stdio::null());
    cmd.stdin(Stdio::null());
    cmd.creation_flags(CREATE_NO_WINDOW);
    match cmd.output().await {
        Ok(out) => decode_console_bytes(&out.stdout).to_lowercase().contains("kdeconnectd.exe"),
        Err(_) => false,
    }
}
#[cfg(not(windows))]
async fn daemon_pid_alive() -> bool {
    false
}

/// Llamado por el ticker de fondo (tray.rs) para mantener is_running() al
/// día sin que nada más tenga que esperar un chequeo async.
pub async fn refresh_running_state() {
    KC_RUNNING.store(daemon_pid_alive().await, AtomicOrdering::SeqCst);
}

#[tauri::command]
pub async fn kc_status() -> bool {
    let alive = daemon_pid_alive().await;
    KC_RUNNING.store(alive, AtomicOrdering::SeqCst);
    alive
}

// Mata kdeconnectd + dbus-daemon + kdeconnect-indicator -- pero SOLO los
// procesos cuyo ejecutable vive dentro de NUESTRA copia vendorizada (filtro
// por ruta, no solo por nombre) para no arriesgarse a matar un
// dbus-daemon.exe de otra cosa si algún día hay más de una instalación de
// KDE Connect en esta máquina. `Win32_Process` (vía PowerShell) es lo único
// con acceso cómodo a la ruta completa del ejecutable de cada proceso sin
// sumar una dependencia nueva solo para esto.
#[tauri::command]
pub async fn kc_stop(app: AppHandle) -> Result<(), String> {
    let dir = kc_bin_dir(&app).to_string_lossy().replace('\'', "''");
    let script = format!(
        "Get-CimInstance Win32_Process | Where-Object {{ $_.Name -in @('kdeconnectd.exe','dbus-daemon.exe','kdeconnect-indicator.exe') -and $_.ExecutablePath -and $_.ExecutablePath.StartsWith('{dir}', [System.StringComparison]::OrdinalIgnoreCase) }} | ForEach-Object {{ Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }}"
    );
    let mut cmd = Command::new("powershell");
    cmd.args(["-NoProfile", "-NonInteractive", "-Command", &script]);
    cmd.stdout(Stdio::null());
    cmd.stderr(Stdio::null());
    cmd.stdin(Stdio::null());
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);
    cmd.status().await.map_err(|e| format!("No se pudo apagar KDE Connect: {e}"))?;
    // El usuario lo apagó a propósito -- el vigía (watchdog_tick) no debe
    // reactivarlo solo hasta que vuelva a tocar "Encender".
    KC_WANT_RUNNING.store(false, AtomicOrdering::SeqCst);

    // NUEVO (bug reportado -- "el botón de apagar no hace nada"): antes esto
    // asumía éxito apenas el script de PowerShell terminaba de correr, sin
    // confirmar que los procesos de verdad ya no estuvieran -- si por lo que
    // sea el kill fallaba a medias, la UI igual mostraba "Apagado" (mintiendo)
    // en vez de avisar. Ahora se verifica de verdad -- kdeconnectd.exe carga
    // un montón de DLLs de Qt/KDE Frameworks, así que puede tardar un
    // toque en soltar el proceso del todo tras el Force kill.
    // NUEVO: 2s (10×200ms) se quedaba corto bastante seguido -- alargado a
    // ~6s. KC_WANT_RUNNING ya quedó en false arriba pase lo que pase acá
    // abajo, así que aunque esto termine en error el vigía no va a pelear
    // por revivirlo -- esto es solo para no mostrar un error falso cuando
    // en los hechos sí se apagó, nomás tardó un poco más en soltar todo.
    for _ in 0..24 {
        if !daemon_pid_alive().await {
            KC_RUNNING.store(false, AtomicOrdering::SeqCst);
            return Ok(());
        }
        tokio::time::sleep(std::time::Duration::from_millis(250)).await;
    }
    Err("KDE Connect no terminó de apagarse -- probá de nuevo".to_string())
}

// No existe un "arrancar" explícito en kdeconnect-cli -- se dispara pidiendo
// cualquier cosa (--my-id), que auto-activa kdeconnectd+dbus-daemon la
// primera vez que hace falta, y se espera a que el proceso aparezca de
// verdad (mismo patrón que syncthing::st_start esperando el primer ping).
#[tauri::command]
pub async fn kc_start(app: AppHandle) -> Result<(), String> {
    // El usuario lo prende a propósito -- de acá en más, si se cae solo, el
    // vigía (watchdog_tick) tiene que intentar revivirlo. Un "Encender"
    // manual también le da presupuesto fresco de reintentos si antes se
    // había dado por vencido.
    KC_WANT_RUNNING.store(true, AtomicOrdering::SeqCst);
    kc_watchdog_reset();

    if daemon_pid_alive().await {
        KC_RUNNING.store(true, AtomicOrdering::SeqCst);
        mark_legit_start();
        return Ok(());
    }
    // NUEVO: mismo margen que watchdog_tick -- ver el comentario grande
    // junto a ese otro "--my-id" (primera activación en frío, recién
    // instalado, puede tardar más de 15s).
    let (code, _out, err) = run_kc(&app, &["--my-id"], 30).await?;
    if code != 0 {
        return Err(if err.trim().is_empty() { "No se pudo iniciar KDE Connect".to_string() } else { err });
    }
    for _ in 0..15 {
        if daemon_pid_alive().await {
            KC_RUNNING.store(true, AtomicOrdering::SeqCst);
            mark_legit_start();
            return Ok(());
        }
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    }
    Err("KDE Connect no terminó de iniciar a tiempo".to_string())
}

#[tauri::command]
pub async fn kc_my_id(app: AppHandle) -> Result<String, String> {
    ensure_running()?;
    let (code, out, err) = run_kc(&app, &["--my-id"], 8).await?;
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

// FIX (bug reportado -- "Vincular" mandaba un ID con basura pegada,
// "...(vinculado y accesible)"): --list-devices imprime líneas tipo
//   "- Redmi Note 12 Pro: 37ef7008e719418c9235f4cf82e01c20 (vinculado)"
// PERO el texto entre paréntesis no es fijo -- un dispositivo vinculado Y
// accesible ahora mismo aparece como "(vinculado y accesible)", no
// "(vinculado)" a secas (probado a mano). Tratar de recortar ese sufijo a
// mano (trim_end_matches con un texto exacto) rompe apenas aparece una
// variante no contemplada. Ahora el id se extrae por su FORMA (un hex de
// largo fijo, no aparece en ningún otro lado de la línea) en vez de por
// dónde termina el texto, y "vinculado" se detecta buscando esa palabra en
// cualquier parte de la línea -- no importa qué variante de sufijo agregue
// esta o una futura versión de kdeconnect-cli.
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
pub async fn kc_list_devices(app: AppHandle) -> Result<Vec<KcDevice>, String> {
    ensure_running()?;
    let (code, out, err) = run_kc(&app, &["--list-devices"], 12).await?;
    if code != 0 {
        return Err(if err.trim().is_empty() { "No se pudo listar los dispositivos".to_string() } else { err });
    }

    let mut devices: Vec<KcDevice> = out
        .lines()
        .filter_map(|l| parse_device_line(l).map(|(id, name, paired)| KcDevice { id, name, paired, reachable: false }))
        .collect();

    // Cruza contra los que están accesibles AHORA -- --list-devices trae
    // todos los que conoce (vinculados o no), pero no dice cuáles están
    // prendidos/en la misma red en este momento.
    if let Ok((code2, out2, _)) = run_kc(&app, &["--list-available", "--id-only"], 10).await {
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

// "Buscar dispositivos" -- no devuelve la lista nueva directamente (el
// propio --refresh de la CLI no la imprime), el frontend vuelve a pedir
// kc_list_devices después de esto.
#[tauri::command]
pub async fn kc_refresh(app: AppHandle) -> Result<(), String> {
    ensure_running()?;
    let (code, _out, err) = run_kc(&app, &["--refresh"], 15).await?;
    if code != 0 {
        return Err(if err.trim().is_empty() { "No se pudo actualizar la lista".to_string() } else { err });
    }
    Ok(())
}

#[tauri::command]
pub async fn kc_pair(app: AppHandle, device_id: String) -> Result<(), String> {
    run_simple(&app, &["--pair", "--device", &device_id]).await
}

#[tauri::command]
pub async fn kc_unpair(app: AppHandle, device_id: String) -> Result<(), String> {
    run_simple(&app, &["--unpair", "--device", &device_id]).await
}

#[tauri::command]
pub async fn kc_ring(app: AppHandle, device_id: String) -> Result<(), String> {
    run_simple(&app, &["--ring", "--device", &device_id]).await
}

// NOTA (bug reportado -- "bloquear/desbloquear no parecen hacer nada"):
// --lock/--unlock son flags reales de kdeconnect-cli (confirmado con
// --help) y se invocan igual que cualquier otro comando -- no hay nada raro
// en el wireo. Investigando esto se encontraron varios volcados de choque
// (%LOCALAPPDATA%\CrashDumps\kdeconnectd.exe.*.dmp) de sesiones anteriores,
// el más reciente de la MISMA sesión en la que se probaron estos botones --
// es decir, el motor vendorizado (kdeconnectd.exe) se cae solo de vez en
// cuando, y si se cae justo mientras corre uno de estos comandos, la CLI
// termina con error (o el daemon se reinicia solo a mitad de camino) y
// el efecto visible es exactamente "no pasó nada". No es algo que se pueda
// arreglar desde acá (es un bug del binario de KDE Connect en sí, no de
// este glue code) -- lo que sí se puede hacer es que la UI deje de mentir
// sobre el estado: ver refreshAfter en ui.js, que refresca la lista de
// dispositivos después de estas dos acciones para que una caída del daemon
// se note al toque (el dispositivo pasa a "No disponible ahora") en vez de
// seguir mostrando "Conectado" a pesar de que el motor ya no está.
// NUEVO (sigue sin funcionar, según el usuario -- "puede que mi celular
// siendo un xiaomi de problemas"): --lock/--unlock son "dispara y olvida"
// -- kdeconnect-cli manda el pedido por el canal ya cifrado y sale con
// código 0 en cuanto el ENVÍO salió bien, sin esperar ninguna confirmación
// real de que el celular lo haya ejecutado. Si el celular lo ignora en
// silencio (permiso de "administrador del dispositivo" no otorgado, o algo
// tan común en Xiaomi/MIUI como su gestor de batería matando la app de KDE
// Connect en segundo plano) esta app nunca se entera -- no hay forma de
// saberlo desde acá, es una limitación del protocolo, no de este código.
// Lo único que SÍ se puede hacer es dejar de tirar a la basura cualquier
// texto que kdeconnect-cli haya impreso aunque haya salido con código 0
// (antes se descartaba sin mirar) -- ver run_verbose más abajo y
// data-lockdiag en ui.js, que lo muestra si no viene vacío.
#[tauri::command]
pub async fn kc_lock(app: AppHandle, device_id: String) -> Result<String, String> {
    run_verbose(&app, &["--lock", "--device", &device_id]).await
}

#[tauri::command]
pub async fn kc_unlock(app: AppHandle, device_id: String) -> Result<String, String> {
    run_verbose(&app, &["--unlock", "--device", &device_id]).await
}

#[tauri::command]
pub async fn kc_send_clipboard(app: AppHandle, device_id: String) -> Result<(), String> {
    run_simple(&app, &["--send-clipboard", "--device", &device_id]).await
}

#[tauri::command]
pub async fn kc_ping(app: AppHandle, device_id: String, message: Option<String>) -> Result<(), String> {
    match message.as_deref().filter(|m| !m.trim().is_empty()) {
        Some(m) => run_simple(&app, &["--ping-msg", m, "--device", &device_id]).await,
        None => run_simple(&app, &["--ping", "--device", &device_id]).await,
    }
}

#[tauri::command]
pub async fn kc_share_text(app: AppHandle, device_id: String, text: String) -> Result<(), String> {
    run_simple(&app, &["--share-text", &text, "--device", &device_id]).await
}

#[tauri::command]
pub async fn kc_share_file(app: AppHandle, device_id: String, path: String) -> Result<(), String> {
    run_simple(&app, &["--share", &path, "--device", &device_id]).await
}

#[tauri::command]
pub async fn kc_send_sms(app: AppHandle, device_id: String, destination: String, message: String) -> Result<(), String> {
    if destination.trim().is_empty() {
        return Err("Falta el número de destino".to_string());
    }
    run_simple(&app, &[
        "--send-sms", &message,
        "--destination", &destination,
        "--device", &device_id,
    ])
    .await
}

#[tauri::command]
pub async fn kc_encryption_info(app: AppHandle, device_id: String) -> Result<String, String> {
    let (code, out, err) = run_kc(&app, &["--encryption-info", "--device", &device_id], 10).await?;
    if code != 0 {
        return Err(if err.trim().is_empty() { "No se pudo obtener la información de cifrado".to_string() } else { err });
    }
    Ok(out.trim().to_string())
}

#[tauri::command]
pub async fn kc_list_notifications(app: AppHandle, device_id: String) -> Result<Vec<String>, String> {
    let (code, out, err) = run_kc(&app, &["--list-notifications", "--device", &device_id], 10).await?;
    if code != 0 {
        return Err(if err.trim().is_empty() { "No se pudieron obtener las notificaciones".to_string() } else { err });
    }
    Ok(out.lines().map(|l| l.trim().to_string()).filter(|l| !l.is_empty()).collect())
}

// FIX (bug reportado -- "muere y revive cada 10-15 segundos" incluso
// DESPUÉS de tocar "Apagar"): confirmado con monitoreo en vivo (Get-
// CimInstance cada 2s) que los binarios vendorizados son perfectamente
// estables solos -- 40+ segundos sin caerse ni una vez apenas nada los
// molesta. El problema real: TODOS los comandos de acá abajo (ping,
// listar dispositivos, mi id, etc.) le piden algo a kdeconnect-cli, que
// AUTO-ACTIVA el daemon por D-Bus si no lo encuentra corriendo -- sin
// preguntar si eso es lo que se quiere. Después de un "Apagar" que
// falla en confirmarse a tiempo (kdeconnectd tarda en soltar sus DLLs de
// Qt/KF6), el propio doTogglePower() del frontend vuelve a pedir el
// estado y, si todavía ve "corriendo", encadena kc_my_id + kc_list_devices
// -- y CUALQUIERA de esos dos, si para entonces el kill sí terminó de
// surtir efecto, revive el daemon que el usuario recién apagó a
// propósito. Esta comprobación corta eso de raíz: ningún comando de
// "acción" corre si el motor no está YA confirmado como encendido --
// solo kc_start (y el vigía) tienen permiso de activarlo.
fn ensure_running() -> Result<(), String> {
    if is_running() {
        Ok(())
    } else {
        Err("KDE Connect está apagado -- encendelo primero".to_string())
    }
}

// Helper compartido por los comandos de "acción" (ping, ring, lock, etc.)
// que solo necesitan saber si salió bien o mal, sin nada más que parsear.
async fn run_simple(app: &AppHandle, args: &[&str]) -> Result<(), String> {
    ensure_running()?;
    let (code, _out, err) = run_kc(app, args, 12).await?;
    if code != 0 {
        return Err(if err.trim().is_empty() { "kdeconnect-cli devolvió un error".to_string() } else { err });
    }
    Ok(())
}

// Igual que run_simple, pero en vez de tirar a la basura stdout/stderr
// cuando el código de salida es 0, los devuelve concatenados -- ver la nota
// junto a kc_lock/kc_unlock (los únicos que lo usan hoy): son "dispara y
// olvida", así que cualquier texto que kdeconnect-cli haya impreso pese a
// salir "bien" es la única pista posible de que algo no anduvo del todo.
async fn run_verbose(app: &AppHandle, args: &[&str]) -> Result<String, String> {
    ensure_running()?;
    let (code, out, err) = run_kc(app, args, 12).await?;
    if code != 0 {
        return Err(if err.trim().is_empty() { "kdeconnect-cli devolvió un error".to_string() } else { err });
    }
    let mut combined = String::new();
    if !out.trim().is_empty() {
        combined.push_str(out.trim());
    }
    if !err.trim().is_empty() {
        if !combined.is_empty() {
            combined.push_str(" / ");
        }
        combined.push_str(err.trim());
    }
    Ok(combined)
}

// ══════════════════════════════════════════════════════════════════════════
//  NUEVO (bug reportado -- "aparecen 3 KDE Connect encendidos en la
//  bandeja"): kc_stop/disable_indicator ya se ocupaban de la copia
//  VENDORIZADA propia (matarla, evitar que su indicator arranque), pero
//  nunca tocaban otra instalación de KDE Connect que el usuario pueda
//  tener por su cuenta (Microsoft Store, instalador manual) -- si esa
//  otra copia también está corriendo (por ejemplo, arrancó sola con
//  Windows, o el usuario la abrió en algún momento), levanta SU PROPIO
//  daemon + indicator, con su propio ícono, totalmente ajeno a esta app.
//  Cada instalación corriendo en paralelo es un ícono de bandeja más --
//  de ahí "aparecen 3". Esto mata cualquier proceso de KDE Connect que NO
//  sea el de nuestra copia vendorizada (mismo filtro por ExecutablePath
//  que ya usa kc_stop, pero invertido), para que la única instancia viva
//  en la máquina sea la nuestra. Se llama una vez al arrancar la app
//  (setup() en lib.rs) y en cada tick del ticker de fondo (tray.rs) --
//  así una instalación ajena que se prenda MIENTRAS Alejo Tools ya está
//  corriendo también se atrapa, no solo la que ya estaba corriendo al
//  abrir la app.
// ══════════════════════════════════════════════════════════════════════════
pub async fn kill_foreign_instances(app: &AppHandle) {
    // Ver el comentario grande junto a KC_LAST_LEGIT_START -- se salta esta
    // barrida por un rato después de cualquier (re)arranque propio, para no
    // arriesgarse a confundir el proceso legítimo recién activado con uno
    // ajeno mientras WMI todavía no terminó de exponer su ExecutablePath.
    if within_foreign_sweep_grace() {
        return;
    }
    let dir = kc_bin_dir(app).to_string_lossy().replace('\'', "''");
    let script = format!(
        "Get-CimInstance Win32_Process | Where-Object {{ $_.Name -in @('kdeconnectd.exe','dbus-daemon.exe','kdeconnect-indicator.exe') -and $_.ExecutablePath -and (-not $_.ExecutablePath.StartsWith('{dir}', [System.StringComparison]::OrdinalIgnoreCase)) }} | ForEach-Object {{ Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }}"
    );
    let mut cmd = Command::new("powershell");
    cmd.args(["-NoProfile", "-NonInteractive", "-Command", &script]);
    cmd.stdout(Stdio::null());
    cmd.stderr(Stdio::null());
    cmd.stdin(Stdio::null());
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);
    let _ = cmd.status().await;
}

// ══════════════════════════════════════════════════════════════════════════
//  NUEVO (bug reportado -- "mandé un archivo desde el celular, llega a
//  Descargas pero no avisa nada"): kdeconnect-cli no tiene ningún evento
//  tipo "se recibió un archivo" que se pueda escuchar -- kdeconnectd
//  simplemente lo deja en la carpeta de Descargas configurada (la misma
//  que usa cualquier otra cosa, como el navegador) sin avisar nada del
//  lado de Windows.
//
//  LIMITACIÓN CONOCIDA: sin meterse a parsear/reescribir la config interna
//  de KConfig del plugin kdeconnect_share (arriesgado -- si el formato no
//  es exactamente el esperado podría romper la recepción de archivos), no
//  hay forma de distinguir con certeza "este archivo nuevo vino de KDE
//  Connect" de "el navegador bajó algo justo ahora" -- ambos caen en la
//  misma carpeta. Esto sondea Descargas junto con el resto del ticker de
//  fondo (cada 5s, ver start_background_ticker en tray.rs) y notifica
//  cualquier archivo nuevo mientras KDE Connect esté encendido -- un
//  falso positivo ocasional si algo más descarga a esa carpeta en ese
//  preciso momento, pero mejor que el silencio total de ahora.
// ══════════════════════════════════════════════════════════════════════════
static SEEN_DOWNLOAD_FILES: Lazy<std::sync::Mutex<Option<HashSet<String>>>> =
    Lazy::new(|| std::sync::Mutex::new(None));

fn downloads_dir() -> Option<PathBuf> {
    std::env::var("USERPROFILE").ok().map(|h| PathBuf::from(h).join("Downloads"))
}

// Extensiones de descarga incompleta -- se ignoran para no notificar por
// un archivo que todavía se está bajando (del navegador, no de KDE
// Connect, que no deja archivos parciales visibles con estos sufijos).
fn is_incomplete_download_name(name: &str) -> bool {
    let lower = name.to_lowercase();
    lower.ends_with(".crdownload") || lower.ends_with(".part")
        || lower.ends_with(".tmp") || lower.ends_with(".partial")
}

pub async fn check_incoming_files(app: &AppHandle) {
    use tauri_plugin_notification::NotificationExt;

    let Some(dir) = downloads_dir() else { return };
    let entries = match std::fs::read_dir(&dir) {
        Ok(e) => e,
        Err(_) => return,
    };

    let mut current: HashSet<String> = HashSet::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() { continue; }
        let name = entry.file_name().to_string_lossy().to_string();
        if is_incomplete_download_name(&name) { continue; }
        current.insert(name);
    }

    let mut guard = match SEEN_DOWNLOAD_FILES.lock() {
        Ok(g) => g,
        Err(_) => return,
    };
    if let Some(prev_set) = guard.as_ref() {
        // Solo notifica si KDE Connect está encendido -- si está apagado,
        // igual se actualiza la base más abajo para no acumular "nuevos"
        // atrasados que aparecerían todos juntos la próxima vez que se
        // encienda.
        if is_running() {
            for name in current.difference(prev_set) {
                let _ = app
                    .notification()
                    .builder()
                    .title("KDE Connect")
                    .body(format!("Se recibió un archivo: {name}"))
                    .show();
            }
        }
    }
    // Primera pasada (guard todavía en None): no notifica nada, solo arma
    // la base -- evita avisar de golpe por todo lo que ya estaba en
    // Descargas antes de que la app arrancara.
    *guard = Some(current);
}
