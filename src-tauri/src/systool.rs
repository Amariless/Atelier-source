// systool.rs — herramienta "Sistema": controles del sistema pensados para
// NO dejar nada permanente atrás -- todo lo que activa esta herramienta
// (filtro de color de pantalla, "mantener despierta la PC", pantallas
// suspendidas) se deshace solo si el proceso de Alejo Tools muere, sin
// tocar ninguna configuración de Windows de forma duradera. Ver
// cleanup_on_exit(), llamado desde el handler de cierre de ventana y desde
// "Cerrar" en la bandeja (lib.rs/tray.rs) -- así ni siquiera hace falta
// confiar en que Windows deshaga todo solo al matar el proceso.
//
// Nada de esto vendoriza binarios de terceros (a diferencia de
// kdeconnect.rs/syncthing.rs) -- todo corre contra APIs nativas de Windows
// (algunas con bindings del crate `windows`, otras shelleando PowerShell
// para lo que ese crate no cubre, como WMI o el buscador de actualizaciones
// de Windows Update) o contra el crate `sysinfo` para CPU/RAM/discos.

use serde::{Deserialize, Serialize};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering as AtomicOrdering};
use std::sync::Mutex;
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder};
use tokio::process::Command;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x08000000;

fn decode_console_bytes(bytes: &[u8]) -> String {
    #[cfg(windows)]
    {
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
    {
        String::from_utf8_lossy(bytes).to_string()
    }
}

async fn run_powershell(script: &str) -> Result<String, String> {
    let mut cmd = Command::new("powershell");
    cmd.args(["-NoProfile", "-NonInteractive", "-Command", script]);
    cmd.stdout(Stdio::piped());
    cmd.stderr(Stdio::piped());
    cmd.stdin(Stdio::null());
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);
    let out = cmd.output().await.map_err(|e| format!("No se pudo ejecutar PowerShell: {e}"))?;
    Ok(decode_console_bytes(&out.stdout))
}

// ══════════════════════════════════════════════════════════════════════════
//  Monitor de recursos (CPU / RAM / discos / GPU)
// ══════════════════════════════════════════════════════════════════════════
// sysinfo necesita 2 lecturas separadas por un ratito para calcular % de
// CPU real (la primera siempre da 0) -- se guarda una instancia PERSISTENTE
// en vez de crear una nueva en cada pedido, así cada snapshot ya tiene una
// lectura anterior de referencia (el usuario pide esto cada 1.5s más o
// menos mientras la pestaña está abierta, ver ui.js).
static SYS: Mutex<Option<sysinfo::System>> = Mutex::new(None);

#[derive(Serialize, Clone)]
pub struct DiskInfo {
    pub name: String,
    pub mount: String,
    pub used_gb: f64,
    pub total_gb: f64,
}

#[derive(Serialize)]
pub struct SysSnapshot {
    pub cpu_percent: f32,
    pub cpu_name: String,
    pub cpu_cores: usize,
    pub mem_used_gb: f64,
    pub mem_total_gb: f64,
    pub disks: Vec<DiskInfo>,
    pub gpu_percent: Option<f32>,
    pub gpu_name: Option<String>,
}

#[tauri::command]
pub async fn sys_snapshot() -> Result<SysSnapshot, String> {
    let (cpu_percent, cpu_name, cpu_cores, mem_used_gb, mem_total_gb) = {
        let mut guard = SYS.lock().map_err(|_| "lock envenenado".to_string())?;
        let sys = guard.get_or_insert_with(sysinfo::System::new_all);
        sys.refresh_cpu_usage();
        sys.refresh_memory();
        let cpu_percent = sys.global_cpu_usage();
        let cpu_name = sys.cpus().first().map(|c| c.brand().trim().to_string()).unwrap_or_default();
        let cpu_cores = sys.cpus().len();
        const GB: f64 = 1024.0 * 1024.0 * 1024.0;
        let mem_used_gb = sys.used_memory() as f64 / GB;
        let mem_total_gb = sys.total_memory() as f64 / GB;
        (cpu_percent, cpu_name, cpu_cores, mem_used_gb, mem_total_gb)
    };

    let disks_list = sysinfo::Disks::new_with_refreshed_list();
    const GB: f64 = 1024.0 * 1024.0 * 1024.0;
    let disks: Vec<DiskInfo> = disks_list
        .iter()
        .filter(|d| d.total_space() > 0)
        .map(|d| {
            let total = d.total_space() as f64 / GB;
            let avail = d.available_space() as f64 / GB;
            DiskInfo {
                name: d.name().to_string_lossy().to_string(),
                mount: d.mount_point().to_string_lossy().to_string(),
                used_gb: (total - avail).max(0.0),
                total_gb: total,
            }
        })
        .collect();

    // GPU: no hay ninguna API simple y multi-vendor para "% de uso" --
    // Windows lo expone como contador de rendimiento ("GPU Engine",
    // instancia por proceso+motor), el mismo que usa el Administrador de
    // tareas. Se suma la utilización de las instancias del motor 3D (el
    // que Task Manager muestra como "GPU" por defecto) -- best-effort, se
    // aclara en la UI que es aproximado.
    let (gpu_percent, gpu_name) = gpu_snapshot().await;

    Ok(SysSnapshot { cpu_percent, cpu_name, cpu_cores, mem_used_gb, mem_total_gb, disks, gpu_percent, gpu_name })
}

async fn gpu_snapshot() -> (Option<f32>, Option<String>) {
    let script = r#"
$ErrorActionPreference = 'SilentlyContinue'
$name = (Get-CimInstance Win32_VideoController | Select-Object -First 1 -ExpandProperty Name)
try {
    $samples = (Get-Counter '\GPU Engine(*engtype_3D)\Utilization Percentage' -ErrorAction Stop).CounterSamples
    $sum = ($samples | Measure-Object -Property CookedValue -Sum).Sum
} catch { $sum = -1 }
"$name|$sum"
"#;
    let out = match run_powershell(script).await {
        Ok(s) => s,
        Err(_) => return (None, None),
    };
    let line = out.lines().last().unwrap_or("").trim();
    let mut parts = line.splitn(2, '|');
    let name = parts.next().map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    let percent = parts
        .next()
        .and_then(|s| s.trim().parse::<f32>().ok())
        .filter(|v| *v >= 0.0)
        .map(|v| v.min(100.0));
    (percent, name)
}

// ══════════════════════════════════════════════════════════════════════════
//  Brillo de pantalla -- por monitor, si se puede
// ══════════════════════════════════════════════════════════════════════════
//
// Dos mecanismos totalmente distintos, según el tipo de pantalla:
//  - Monitores EXTERNOS (HDMI/DisplayPort/DVI con DDC/CI habilitado): API
//    de "monitores físicos" de Windows (Dxva2.dll -- GetPhysicalMonitors*/
//    Get/SetMonitorBrightness), vía el crate `windows`. Se cachean los
//    handles la primera vez que se listan los monitores (abrir/cerrar un
//    handle DDC/CI por cada movimiento del slider sería lento) y se
//    liberan en cleanup_on_exit().
//  - El PANEL INTERNO de una laptop casi nunca habla DDC/CI -- su brillo
//    se controla vía WMI (namespace root\wmi, WmiMonitorBrightness /
//    WmiMonitorBrightnessMethods), shelleado por PowerShell porque no hay
//    una forma directa y simple de llamar WMI desde este crate sin sumar
//    una dependencia COM aparte.
// Ninguno de los dos dispara ni un ápice de estado persistente -- es
// literalmente lo mismo que mover el control físico de brillo del monitor,
// no hay ningún archivo de config de por medio.

#[cfg(windows)]
mod ddcci {
    use std::collections::HashMap;
    use std::sync::Mutex;
    use windows::core::BOOL;
    use windows::Win32::Devices::Display::{
        DestroyPhysicalMonitor, GetMonitorBrightness, GetNumberOfPhysicalMonitorsFromHMONITOR,
        GetPhysicalMonitorsFromHMONITOR, SetMonitorBrightness, PHYSICAL_MONITOR,
    };
    use windows::Win32::Foundation::{HANDLE, LPARAM, RECT};
    use windows::Win32::Graphics::Gdi::{
        EnumDisplayMonitors, GetMonitorInfoW, HDC, HMONITOR, MONITORINFOEXW,
    };

    pub struct CachedMonitor {
        // NUEVO: HANDLE envuelve un *mut c_void crudo -- no es Send/Sync
        // por su cuenta, y esto vive en un Mutex `static` (que necesita
        // Sync). Se guarda como isize (mismo bit pattern, un HANDLE de
        // monitor físico no es más que eso por dentro) y se reconstruye el
        // HANDLE recién al usarlo.
        pub handle_raw: isize,
    }

    // id (nombre corto, ej "ddc-0-1") -> handle físico ya abierto.
    static CACHE: Mutex<Option<HashMap<String, CachedMonitor>>> = Mutex::new(None);

    // FIX (bug reportado -- "el brillo da saltos de la nada, a veces no
    // responde ni en 0/100"): DDC/CI habla por un canal I2C físico del
    // cable del monitor -- es un protocolo lento y frágil de verdad, NO
    // pensado para comandos seguidos uno atrás del otro. Dos cosas lo
    // rompían acá: (1) el slider mandaba un pedido por CADA pixel de
    // arrastre sin ningún límite (ver debounce en ui.js, ahora sí lo
    // tiene), y (2) si dos pedidos (a este monitor u otro) le llegaban a
    // la tarjeta gráfica casi al mismo tiempo, alguno se pisaba y fallaba
    // sin ningún reintento. Este mutex serializa TODAS las llamadas DDC/CI
    // (nunca hay dos al mismo tiempo, sin importar a qué monitor), y
    // set_brightness ahora reintenta unas cuantas veces con una pausa
    // corta antes de rendirse -- el mismo enfoque que usan las utilidades
    // de brillo más conocidas (ej. Twinkle Tray) para esta misma frescura
    // del protocolo.
    static DDC_LOCK: Mutex<()> = Mutex::new(());

    unsafe extern "system" fn enum_proc(hmonitor: HMONITOR, _hdc: HDC, _rect: *mut RECT, lparam: LPARAM) -> BOOL {
        let list = &mut *(lparam.0 as *mut Vec<HMONITOR>);
        list.push(hmonitor);
        BOOL(1)
    }

    fn enum_hmonitors() -> Vec<HMONITOR> {
        let mut list: Vec<HMONITOR> = Vec::new();
        unsafe {
            let _ = EnumDisplayMonitors(None, None, Some(enum_proc), LPARAM(&mut list as *mut _ as isize));
        }
        list
    }

    /// Nombre del dispositivo lógico de este HMONITOR (ej. "\\.\DISPLAY1")
    /// -- a diferencia de la descripción DDC/CI (szPhysicalMonitorDescription,
    /// casi siempre el genérico "Generic PnP Monitor" en los DOS monitores
    /// aunque sean modelos distintos -- limitación conocida de esa API,
    /// no algo que se pueda arreglar leyéndola distinto), esto SÍ es
    /// distinto por cada salida de video real.
    fn device_name(hmonitor: HMONITOR) -> Option<String> {
        unsafe {
            let mut mi = MONITORINFOEXW {
                monitorInfo: windows::Win32::Graphics::Gdi::MONITORINFO {
                    cbSize: std::mem::size_of::<MONITORINFOEXW>() as u32,
                    ..Default::default()
                },
                ..Default::default()
            };
            if GetMonitorInfoW(hmonitor, &mut mi as *mut _ as *mut _).as_bool() {
                let name = String::from_utf16_lossy(&mi.szDevice).trim_end_matches('\0').to_string();
                if !name.is_empty() {
                    return Some(name);
                }
            }
            None
        }
    }

    /// (Re)construye la caché de monitores físicos DDC/CI -- se llama una
    /// vez al abrir la herramienta (list_monitors). Cierra los handles
    /// viejos primero para no ir acumulando handles huérfanos si se llama
    /// más de una vez en la misma sesión.
    pub fn refresh() -> Vec<(String, String, Option<u32>)> {
        close_all();
        let _guard = DDC_LOCK.lock();
        let mut map = HashMap::new();
        let mut out = Vec::new();

        for (mi, hmonitor) in enum_hmonitors().into_iter().enumerate() {
            let dev = device_name(hmonitor);
            let mut count: u32 = 0;
            unsafe {
                if GetNumberOfPhysicalMonitorsFromHMONITOR(hmonitor, &mut count).is_err() || count == 0 {
                    continue;
                }
                let mut physical: Vec<PHYSICAL_MONITOR> = vec![PHYSICAL_MONITOR::default(); count as usize];
                if GetPhysicalMonitorsFromHMONITOR(hmonitor, &mut physical).is_err() {
                    continue;
                }
                for (pi, pm) in physical.into_iter().enumerate() {
                    let id = format!("ddc-{mi}-{pi}");
                    // NUEVO: PHYSICAL_MONITOR es un struct "packed" -- una
                    // referencia directa a uno de sus campos puede terminar
                    // desalineada (Rust no lo permite). Se copia el array a
                    // una variable local primero (128 u16, barato) y se
                    // referencia esa copia en cambio.
                    let desc_buf: [u16; 128] = pm.szPhysicalMonitorDescription;
                    let desc = String::from_utf16_lossy(&desc_buf).trim_end_matches('\0').to_string();
                    // FIX (bug reportado -- "detecta las 2 pantallas pero
                    // les da el mismo nombre"): la descripción DDC/CI de
                    // arriba viene genérica casi siempre -- se antepone
                    // "Pantalla N" (siempre distinto) + el nombre de
                    // dispositivo real (\\.\DISPLAY1/2/..., también
                    // siempre distinto) para que dos monitores NUNCA
                    // terminen mostrando el mismo texto, sea cual sea lo
                    // que haya devuelto la descripción.
                    let label = match &dev {
                        Some(d) if !desc.is_empty() => format!("Pantalla {} — {} ({})", mi + 1, desc, d),
                        Some(d) => format!("Pantalla {} ({})", mi + 1, d),
                        None if !desc.is_empty() => format!("Pantalla {} — {}", mi + 1, desc),
                        None => format!("Pantalla {}", mi + 1),
                    };
                    let mut min = 0u32;
                    let mut cur = 0u32;
                    let mut max = 0u32;
                    let supported = GetMonitorBrightness(pm.hPhysicalMonitor, &mut min, &mut cur, &mut max) != 0;
                    let current = if supported && max > min { Some(scale_to_pct(cur, min, max)) } else { None };
                    if supported {
                        map.insert(
                            id.clone(),
                            CachedMonitor { handle_raw: pm.hPhysicalMonitor.0 as isize },
                        );
                        out.push((id, label, current));
                    } else {
                        // No soporta brillo por DDC/CI -- cerrar el handle
                        // de una, no queda nada que cachear para este.
                        let _ = DestroyPhysicalMonitor(pm.hPhysicalMonitor);
                    }
                }
            }
        }

        if let Ok(mut g) = CACHE.lock() {
            *g = Some(map);
        }
        out
    }

    fn scale_to_pct(v: u32, min: u32, max: u32) -> u32 {
        (((v - min) as f64 / (max - min) as f64) * 100.0).round() as u32
    }

    fn try_set_once(handle: HANDLE, pct: u32) -> Result<(), &'static str> {
        unsafe {
            let mut min = 0u32;
            let mut cur = 0u32;
            let mut max = 0u32;
            if GetMonitorBrightness(handle, &mut min, &mut cur, &mut max) == 0 {
                return Err("Este monitor ya no responde a control de brillo");
            }
            let target = min + ((pct.min(100) as f64 / 100.0) * (max - min) as f64).round() as u32;
            if SetMonitorBrightness(handle, target) == 0 {
                return Err("No se pudo cambiar el brillo de este monitor");
            }
        }
        Ok(())
    }

    /// Reintenta unas cuantas veces con una pausa corta -- DDC/CI real
    /// falla de forma intermitente incluso en uso normal, no es una señal
    /// de que algo esté mal configurado.
    pub fn set_brightness(id: &str, pct: u32) -> Result<(), String> {
        let handle = {
            let guard = CACHE.lock().map_err(|_| "lock envenenado".to_string())?;
            let Some(map) = guard.as_ref() else { return Err("Todavía no se listaron los monitores".to_string()) };
            let Some(cm) = map.get(id) else { return Err("Monitor desconocido".to_string()) };
            HANDLE(cm.handle_raw as *mut core::ffi::c_void)
        };
        let _guard = DDC_LOCK.lock();
        let mut last_err = "";
        for attempt in 0..4 {
            if attempt > 0 {
                std::thread::sleep(std::time::Duration::from_millis(60));
            }
            match try_set_once(handle, pct) {
                Ok(()) => return Ok(()),
                Err(e) => last_err = e,
            }
        }
        Err(last_err.to_string())
    }

    pub fn close_all() {
        if let Ok(mut g) = CACHE.lock() {
            if let Some(map) = g.take() {
                for (_, cm) in map {
                    unsafe {
                        let handle = HANDLE(cm.handle_raw as *mut core::ffi::c_void);
                        let _ = DestroyPhysicalMonitor(handle);
                    }
                }
            }
        }
    }
}

#[derive(Serialize)]
pub struct MonitorBrightness {
    pub id: String,
    pub label: String,
    pub brightness: Option<u32>, // None = no soporta control de brillo
}

#[tauri::command]
pub async fn sys_list_monitors() -> Vec<MonitorBrightness> {
    let mut out = Vec::new();

    #[cfg(windows)]
    {
        // NUEVO: refresh() habla DDC/CI (I2C real) -- se manda a un hilo
        // de trabajo bloqueante en vez de correrlo directo en el hilo
        // async, mismo motivo que sys_set_brightness más abajo.
        let entries = tokio::task::spawn_blocking(ddcci::refresh).await.unwrap_or_default();
        for (id, label, current) in entries {
            out.push(MonitorBrightness { id, label, brightness: current });
        }
    }

    // Panel interno (laptop) vía WMI -- aparte de los DDC/CI de arriba
    // porque WMI no dice a qué HMONITOR corresponde, así que se muestra
    // como una entrada propia en vez de tratar de mapearlo a uno de los de
    // arriba.
    let script = r#"
$ErrorActionPreference = 'SilentlyContinue'
$b = Get-CimInstance -Namespace root/wmi -ClassName WmiMonitorBrightness | Select-Object -First 1
if ($b) { $b.CurrentBrightness } else { "" }
"#;
    if let Ok(out_str) = run_powershell(script).await {
        if let Ok(val) = out_str.trim().parse::<u32>() {
            out.push(MonitorBrightness {
                id: "wmi-panel".to_string(),
                label: "Pantalla del portátil".to_string(),
                brightness: Some(val),
            });
        }
    }

    out
}

#[tauri::command]
pub async fn sys_set_brightness(id: String, value: u32) -> Result<(), String> {
    let value = value.min(100);
    if id == "wmi-panel" {
        let script = format!(
            "Invoke-CimMethod -Namespace root/wmi -ClassName WmiMonitorBrightnessMethods -MethodName WmiSetBrightness -Arguments @{{Brightness={value}; Timeout=0}} | Out-Null"
        );
        run_powershell(&script).await?;
        return Ok(());
    }

    #[cfg(windows)]
    {
        // NUEVO: set_brightness reintenta con pausas cortas (std::thread::sleep,
        // ver la nota grande en ddcci) -- correrlo directo bloquearía un
        // hilo async de tokio por hasta ~250ms en el peor caso. spawn_blocking
        // lo manda a un hilo dedicado a trabajo bloqueante en cambio.
        return tokio::task::spawn_blocking(move || ddcci::set_brightness(&id, value))
            .await
            .map_err(|e| e.to_string())?;
    }
    #[cfg(not(windows))]
    {
        Err("No soportado en esta plataforma".to_string())
    }
}

// ══════════════════════════════════════════════════════════════════════════
//  Suspender pantallas -- ventana negra por monitor hasta hacer clic
// ══════════════════════════════════════════════════════════════════════════
// Una ventana Tauri sin bordes, siempre-encima, cubriendo CADA monitor
// conectado -- no es que "apague" el monitor de verdad (eso lo despertaría
// el primer movimiento del mouse, imposible de distinguir de un clic real
// después), es una tapa opaca que absorbe cualquier clic/tecla sin dejar
// que le llegue a lo que estuviera abierto debajo. Sale sola (todas juntas)
// con el primer clic en cualquiera de las pantallas -- ver suspend.html,
// que además espera un colchón breve antes de escuchar el clic para que el
// mismo clic que disparó "Suspender" no la cierre de una.
static SUSPEND_WINDOWS: Mutex<Vec<String>> = Mutex::new(Vec::new());

#[tauri::command]
pub async fn sys_suspend_screens(app: AppHandle) -> Result<(), String> {
    sys_dismiss_suspend(app.clone()).await?; // por si había una tanda vieja sin cerrar

    let monitors = app.available_monitors().map_err(|e| e.to_string())?;
    if monitors.is_empty() {
        return Err("No se encontró ningún monitor".to_string());
    }

    let mut labels = Vec::new();
    for (i, m) in monitors.iter().enumerate() {
        let label = format!("sys-suspend-{i}");
        let sf = m.scale_factor();
        let pos = m.position();
        let size = m.size();
        let win = WebviewWindowBuilder::new(&app, &label, WebviewUrl::App("suspend.html".into()))
            .position(pos.x as f64 / sf, pos.y as f64 / sf)
            .inner_size(size.width as f64 / sf, size.height as f64 / sf)
            .decorations(false)
            .transparent(false)
            .always_on_top(true)
            .skip_taskbar(true)
            .resizable(false)
            .focused(true)
            // Mismo arreglo que capture.rs -- fondo negro NATIVO desde
            // antes de que cargue una sola línea de suspend.html, para que
            // "poner la pantalla en negro" no empiece con un parpadeo
            // blanco de un instante.
            .background_color(tauri::window::Color(0, 0, 0, 255))
            .visible(true)
            .build()
            .map_err(|e| format!("No se pudo crear la ventana de suspensión: {e}"))?;
        let _ = win.set_focus();
        labels.push(label);
    }

    if let Ok(mut g) = SUSPEND_WINDOWS.lock() {
        *g = labels;
    }
    Ok(())
}

#[tauri::command]
pub async fn sys_dismiss_suspend(app: AppHandle) -> Result<(), String> {
    let labels = {
        let mut g = SUSPEND_WINDOWS.lock().map_err(|_| "lock envenenado".to_string())?;
        std::mem::take(&mut *g)
    };
    for label in labels {
        if let Some(w) = app.get_webview_window(&label) {
            let _ = w.close();
        }
    }
    Ok(())
}

// ══════════════════════════════════════════════════════════════════════════
//  Filtros de color de pantalla (escala de grises / lectura / invertir)
// ══════════════════════════════════════════════════════════════════════════
// Usa la API de Magnification de Windows (Magnification.dll --
// MagSetFullscreenColorEffect), la misma que usa el Lupa/Filtros de color
// del sistema por dentro -- aplica una matriz de transformación de color a
// TODA la pantalla, en vivo, sin tocar ningún registro ni configuración de
// Windows. El crate `windows` no trae bindings para esta API (es chica, un
// puñado de funciones), así que se declaran a mano contra la DLL.
#[cfg(windows)]
mod magfx {
    #[repr(C)]
    #[derive(Clone, Copy)]
    pub struct MagColorEffect {
        pub transform: [[f32; 5]; 5],
    }

    #[link(name = "Magnification")]
    extern "system" {
        fn MagInitialize() -> i32;
        fn MagUninitialize() -> i32;
        fn MagSetFullscreenColorEffect(effect: *const MagColorEffect) -> i32;
    }

    fn identity_matrix() -> [[f32; 5]; 5] {
        let mut m = [[0.0f32; 5]; 5];
        for i in 0..5 {
            m[i][i] = 1.0;
        }
        m
    }

    fn identity() -> MagColorEffect {
        MagColorEffect { transform: identity_matrix() }
    }

    fn grayscale() -> MagColorEffect {
        // Pesos de luminancia estándar (Rec. 601) repetidos en las 3
        // columnas de color -- mismo resultado que "Escala de grises" de
        // Filtros de color de Windows.
        let (r, g, b) = (0.3f32, 0.59f32, 0.11f32);
        let mut m = identity_matrix();
        for col in 0..3 {
            m[0][col] = r;
            m[1][col] = g;
            m[2][col] = b;
        }
        MagColorEffect { transform: m }
    }

    fn invert() -> MagColorEffect {
        let mut m = [[0.0f32; 5]; 5];
        m[0][0] = -1.0;
        m[1][1] = -1.0;
        m[2][2] = -1.0;
        m[3][3] = 1.0;
        m[4][4] = 1.0;
        m[4][0] = 1.0;
        m[4][1] = 1.0;
        m[4][2] = 1.0;
        MagColorEffect { transform: m }
    }

    // NUEVO (pedido del usuario -- "añade un modo más de filtro de
    // pantalla"): escala de grises INVERTIDA -- mismo peso de luminancia
    // que grayscale() de arriba, pero además invertido (blanco pasa a
    // negro y viceversa, quedando los grises intermedios dados vuelta).
    // Es uno de los modos que trae de fábrica "Filtros de color" de
    // Windows (por accesibilidad -- reduce fatiga visual en luz baja
    // mucho más que la escala de grises normal), así que no es un
    // capricho: cierra el conjunto de modos con el mismo criterio que ya
    // usa el propio sistema operativo.
    fn grayscale_inverted() -> MagColorEffect {
        let (r, g, b) = (0.3f32, 0.59f32, 0.11f32);
        let mut m = identity_matrix();
        for col in 0..3 {
            m[0][col] = -r;
            m[1][col] = -g;
            m[2][col] = -b;
        }
        m[4][0] = 1.0;
        m[4][1] = 1.0;
        m[4][2] = 1.0;
        MagColorEffect { transform: m }
    }

    fn reading() -> MagColorEffect {
        // "Modo lectura" -- tinte cálido/sepia (baja el azul, sube un poco
        // el rojo) en vez de un color plano encima, para que se sienta
        // parecido a bajar la temperatura de color, no un filtro de
        // Instagram.
        let mut m = identity_matrix();
        m[0][0] = 1.05;
        m[1][1] = 0.95;
        m[2][2] = 0.75;
        MagColorEffect { transform: m }
    }

    // FIX (bug reportado -- "la primera vez me dio una advertencia de que
    // no se pudo aplicar el filtro de color"): MagInitialize/
    // MagSetFullscreenColorEffect son parte de una API con afinidad de
    // hilo -- Microsoft las documenta como pensadas para llamarse siempre
    // desde el mismo hilo que las inicializó. Cada comando Tauri async
    // puede terminar corriendo en CUALQUIERA de los hilos del pool de
    // tokio -- así que la llamada que hacía MagInitialize() y la llamada
    // (en otro momento) que hacía MagSetFullscreenColorEffect() podían
    // terminar en hilos de sistema operativo DISTINTOS, algo que esta API
    // no tolera bien y que explica una falla justo la primera vez (antes
    // de que hubiera "calentado" con algún hilo en particular). La
    // solución: un único hilo del sistema operativo, dedicado, que se
    // crea una sola vez, hace MagInitialize() ahí mismo, y por el que
    // pasan TODOS los pedidos de ahí en más (por un canal) -- así la API
    // siempre ve al mismo hilo, sin importar en qué hilo de tokio haya
    // arrancado el comando de Tauri que lo pidió.
    enum MagCommand {
        Apply(String, tokio::sync::oneshot::Sender<Result<(), String>>),
        Shutdown,
    }

    fn apply_effect(mode: &str) -> Result<(), String> {
        unsafe {
            let effect = match mode {
                "grayscale" => grayscale(),
                "grayscale_inverted" => grayscale_inverted(),
                "reading" => reading(),
                "invert" => invert(),
                _ => identity(),
            };
            if MagSetFullscreenColorEffect(&effect) == 0 {
                return Err("No se pudo aplicar el filtro de color".to_string());
            }
        }
        Ok(())
    }

    static MAG_TX: once_cell::sync::Lazy<std::sync::mpsc::Sender<MagCommand>> = once_cell::sync::Lazy::new(|| {
        let (tx, rx) = std::sync::mpsc::channel::<MagCommand>();
        std::thread::Builder::new()
            .name("alejo-magnification".to_string())
            .spawn(move || {
                let init_ok = unsafe { MagInitialize() != 0 };
                for cmd in rx {
                    match cmd {
                        MagCommand::Apply(mode, respond) => {
                            let result = if init_ok {
                                apply_effect(&mode)
                            } else {
                                Err("No se pudo inicializar la API de Magnification".to_string())
                            };
                            let _ = respond.send(result);
                        }
                        MagCommand::Shutdown => {
                            unsafe {
                                let _ = MagSetFullscreenColorEffect(&identity());
                                let _ = MagUninitialize();
                            }
                            break;
                        }
                    }
                }
            })
            .expect("no se pudo crear el hilo de filtros de color");
        tx
    });

    pub async fn apply(mode: &str) -> Result<(), String> {
        let (tx, rx) = tokio::sync::oneshot::channel();
        MAG_TX
            .send(MagCommand::Apply(mode.to_string(), tx))
            .map_err(|_| "El hilo de filtros de color no está disponible".to_string())?;
        rx.await.map_err(|_| "No se recibió respuesta del hilo de filtros de color".to_string())?
    }

    pub fn shutdown() {
        let _ = MAG_TX.send(MagCommand::Shutdown);
    }
}

static COLOR_MODE: Mutex<String> = Mutex::new(String::new());

#[tauri::command]
pub async fn sys_set_color_mode(mode: String) -> Result<(), String> {
    let mode = if ["grayscale", "grayscale_inverted", "reading", "invert", "off"].contains(&mode.as_str()) { mode } else { "off".to_string() };
    #[cfg(windows)]
    {
        magfx::apply(&mode).await?;
    }
    #[cfg(not(windows))]
    {
        if mode != "off" {
            return Err("No soportado en esta plataforma".to_string());
        }
    }
    if let Ok(mut g) = COLOR_MODE.lock() {
        *g = mode;
    }
    Ok(())
}

#[tauri::command]
pub fn sys_get_color_mode() -> String {
    COLOR_MODE.lock().map(|g| g.clone()).unwrap_or_default()
}

// NUEVO (pedido del usuario -- "un botón para matar todos los cambios en
// caso de que fallen cosas así"): deshace todo lo que esta herramienta
// puede haber dejado activo -- filtro de color, "mantener despierta",
// pantallas suspendidas y cualquier selección de captura en curso -- SIN
// cerrar Alejo Tools (a diferencia de cleanup_on_exit, que hace lo mismo
// pero al salir). Útil como botón de pánico si algo quedó a medias -- no
// hace falta reiniciar la app entera para volver todo a la normalidad.
#[tauri::command]
pub async fn sys_revert_all(app: AppHandle) -> Result<(), String> {
    #[cfg(windows)]
    {
        let _ = magfx::apply("off").await;
    }
    if let Ok(mut g) = COLOR_MODE.lock() {
        *g = "off".to_string();
    }
    sys_set_keep_awake(false);
    let _ = crate::capture::cap_cancel(app.clone()).await;
    for w in app.webview_windows() {
        if w.0.starts_with("sys-suspend-") {
            let _ = w.1.close();
        }
    }
    Ok(())
}

// ══════════════════════════════════════════════════════════════════════════
//  Mantener despierta la PC
// ══════════════════════════════════════════════════════════════════════════
// SetThreadExecutionState -- ni un registro ni una tarea programada, es un
// estado que Windows asocia al HILO que lo pide (no al proceso ni al
// sistema), así que se deshace solo apenas ese hilo termina (o el proceso
// muere) -- exactamente el tipo de "no permanente" que pidió el usuario.
// Se llama de nuevo cada vez que hace falta reafirmarlo (ver
// keep_awake_ticker) porque el estado no es indefinido por sí solo en
// todas las versiones si nadie más lo vuelve a pedir.
static KEEP_AWAKE: AtomicBool = AtomicBool::new(false);

#[cfg(windows)]
fn apply_execution_state(awake: bool) {
    use windows::Win32::System::Power::{SetThreadExecutionState, ES_CONTINUOUS, ES_DISPLAY_REQUIRED, ES_SYSTEM_REQUIRED};
    unsafe {
        if awake {
            let _ = SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED | ES_DISPLAY_REQUIRED);
        } else {
            let _ = SetThreadExecutionState(ES_CONTINUOUS);
        }
    }
}
#[cfg(not(windows))]
fn apply_execution_state(_awake: bool) {}

#[tauri::command]
pub fn sys_set_keep_awake(enabled: bool) {
    KEEP_AWAKE.store(enabled, AtomicOrdering::SeqCst);
    apply_execution_state(enabled);
}

#[tauri::command]
pub fn sys_get_keep_awake() -> bool {
    KEEP_AWAKE.load(AtomicOrdering::SeqCst)
}

/// Ticker de fondo -- reafirma el estado cada minuto mientras esté
/// activado (barato, y evita depender de que nadie más vuelva a pedirlo).
pub fn start_keep_awake_ticker() {
    tauri::async_runtime::spawn(async move {
        let mut interval = tokio::time::interval(std::time::Duration::from_secs(60));
        loop {
            interval.tick().await;
            if KEEP_AWAKE.load(AtomicOrdering::SeqCst) {
                apply_execution_state(true);
            }
        }
    });
}

// ══════════════════════════════════════════════════════════════════════════
//  Buscar drivers desactualizados -- Windows Update Agent (real, no un
//  heurístico por fecha)
// ══════════════════════════════════════════════════════════════════════════
// Usa el mismo mecanismo que "Configuración > Windows Update >
// actualizaciones opcionales > actualizaciones de controladores" --
// COM (Microsoft.Update.Session), shelleado por PowerShell porque no vale
// la pena sumar bindings COM propios en Rust para un comando que se usa una
// vez cada tanto. No instala nada, solo busca y reporta -- instalar
// actualizaciones de controladores sí requiere permisos elevados y queda
// fuera de esto a propósito (el usuario decide desde Windows Update).
// FIX (bug reportado -- "2 cajas de advertencia vacías"): mismo error que
// StartupAppRaw más arriba -- un solo struct sirviendo de ida (leer el
// JSON de PowerShell) y de vuelta (mandarle esto al frontend) hacía que el
// JSON que le llegaba a ui.js tuviera las claves en Mayúscula
// ("Title"/"Description"), pero el JS leía `d.title`/`d.description` en
// minúscula -- undefined los dos, cajas con el ícono de advertencia pero
// sin texto adentro.
#[derive(Deserialize)]
struct DriverUpdatePs {
    #[serde(rename = "Title")]
    title: String,
    #[serde(rename = "Description")]
    description: String,
    #[serde(rename = "UpdateID")]
    update_id: String,
}

#[derive(Serialize)]
pub struct DriverUpdate {
    pub title: String,
    pub description: String,
    pub update_id: String,
}

impl From<DriverUpdatePs> for DriverUpdate {
    fn from(p: DriverUpdatePs) -> Self {
        DriverUpdate { title: p.title, description: p.description, update_id: p.update_id }
    }
}

#[tauri::command]
pub async fn sys_search_driver_updates() -> Result<Vec<DriverUpdate>, String> {
    let script = r#"
$ErrorActionPreference = 'Stop'
try {
    $session = New-Object -ComObject Microsoft.Update.Session
    $searcher = $session.CreateUpdateSearcher()
    $result = $searcher.Search("IsInstalled=0 and Type='Driver'")
    $out = @()
    foreach ($u in $result.Updates) {
        $out += [PSCustomObject]@{ Title = $u.Title; Description = $u.Description; UpdateID = $u.Identity.UpdateID }
    }
    $out | ConvertTo-Json -Compress
} catch {
    "ERROR:" + $_.Exception.Message
}
"#;
    let out = run_powershell(script).await?;
    let trimmed = out.trim();
    if trimmed.starts_with("ERROR:") {
        return Err(trimmed.trim_start_matches("ERROR:").trim().to_string());
    }
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }
    // ConvertTo-Json de un solo elemento devuelve un objeto suelto, no un
    // array -- PowerShell hace eso siempre, así que se contempla acá en vez
    // de forzar "-AsArray" (necesita Windows 10 1809+; sin garantía en
    // todas las instalaciones).
    if trimmed.starts_with('{') {
        let one: DriverUpdatePs = serde_json::from_str(trimmed).map_err(|e| format!("Respuesta inesperada: {e}"))?;
        return Ok(vec![one.into()]);
    }
    let list: Vec<DriverUpdatePs> = serde_json::from_str(trimmed).map_err(|e| format!("Respuesta inesperada: {e}"))?;
    Ok(list.into_iter().map(DriverUpdate::from).collect())
}

// NUEVO (bug reportado -- "encuentra drivers pero no hay botón para
// actualizarlos"): descarga + instala el driver puntual vía la misma API
// COM (Windows Update Agent) que ya se usa para buscarlos -- se vuelve a
// buscar por criterio (una sesión COM no se puede "guardar" entre llamadas
// de PowerShell distintas) y se filtra por UpdateID para instalar SOLO el
// que el usuario eligió, no todo lo pendiente. Instalar un driver requiere
// privilegios de administrador -- si Alejo Tools no corre elevado, la
// propia API COM devuelve un error claro (no hace falta que este código
// intente elevarse él solo); el frontend ofrece igual un botón para abrir
// Windows Update de forma nativa como alternativa siempre disponible (ver
// sys_open_windows_update), donde Windows pide la elevación él mismo.
// FIX (bug reportado -- "no se pudo descargar el driver (código 4)"):
// código 4 es OperationResultCode.orcFailed de la propia API de Windows
// Update -- un número pelado ahí no dice nada útil. La causa más común de
// que la DESCARGA en sí falle (no la instalación, que ya avisaba de la
// elevación) es que instalar/descargar drivers por esta vía necesita
// privilegios de administrador -- si Alejo Tools no corre elevado, WUA
// puede fallar en este paso silenciosamente en vez de tirar una excepción
// clara. Ahora se chequea la elevación ANTES de intentar nada (evita
// perder tiempo en un intento condenado) y, además, cualquier ResultCode
// que sí llegue a devolver se traduce a texto en vez de mostrarse pelado.
#[tauri::command]
pub async fn sys_install_driver_update(update_id: String) -> Result<String, String> {
    let escaped_id = update_id.replace('\'', "''");
    let script = format!(
        r#"
$ErrorActionPreference = 'Stop'
function Describe-Result($code) {{
    switch ($code) {{
        0 {{ "no se empezó" }}
        1 {{ "quedó a medias" }}
        2 {{ "bien" }}
        3 {{ "terminó con avisos" }}
        4 {{ "falló" }}
        5 {{ "se canceló" }}
        default {{ "código $code" }}
    }}
}}
try {{
    $isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
    if (-not $isAdmin) {{
        "ERROR:Esto necesita permisos de administrador y Alejo Tools no está corriendo como tal ahora mismo -- cerrala y volvé a abrirla con 'Ejecutar como administrador', o usá 'Abrir Windows Update' acá al lado (Windows pide el permiso él solo)."
        return
    }}
    $session = New-Object -ComObject Microsoft.Update.Session
    $searcher = $session.CreateUpdateSearcher()
    $result = $searcher.Search("IsInstalled=0 and Type='Driver'")
    $target = $null
    foreach ($u in $result.Updates) {{
        if ($u.Identity.UpdateID -eq '{escaped_id}') {{ $target = $u; break }}
    }}
    if (-not $target) {{
        "ERROR:No se encontró esa actualización -- puede que ya se haya instalado o que la lista haya cambiado, probá 'Buscar' de nuevo."
        return
    }}
    if ($target.EulaAccepted -eq $false) {{ $target.AcceptEula() | Out-Null }}
    $toDownload = New-Object -ComObject Microsoft.Update.UpdateColl
    $toDownload.Add($target) | Out-Null
    $downloader = $session.CreateUpdateDownloader()
    $downloader.Updates = $toDownload
    $dlResult = $downloader.Download()
    if ($dlResult.ResultCode -ne 2) {{
        "ERROR:La descarga $(Describe-Result $dlResult.ResultCode) -- probá 'Abrir Windows Update' en su lugar, ahí Windows maneja la descarga directamente."
        return
    }}
    $toInstall = New-Object -ComObject Microsoft.Update.UpdateColl
    $toInstall.Add($target) | Out-Null
    $installer = $session.CreateUpdateInstaller()
    $installer.Updates = $toInstall
    $instResult = $installer.Install()
    if ($instResult.ResultCode -eq 2) {{
        if ($instResult.RebootRequired) {{ "OK:Instalado -- hace falta reiniciar para que termine de aplicarse." }}
        else {{ "OK:Instalado." }}
    }} else {{
        "ERROR:La instalación $(Describe-Result $instResult.ResultCode) -- probá desde Windows Update directamente."
    }}
}} catch {{
    "ERROR:" + $_.Exception.Message + " -- si Alejo Tools no está corriendo como administrador, probá abrir Windows Update directamente."
}}
"#,
        escaped_id = escaped_id
    );
    let out = run_powershell(&script).await?;
    let trimmed = out.trim();
    if let Some(msg) = trimmed.strip_prefix("ERROR:") {
        return Err(msg.trim().to_string());
    }
    if let Some(msg) = trimmed.strip_prefix("OK:") {
        return Ok(msg.trim().to_string());
    }
    Ok("Listo.".to_string())
}

// Alternativa siempre disponible -- abre la propia página de Windows
// Update (Configuración de Windows), donde el sistema operativo pide la
// elevación de UAC él mismo si hace falta en vez de que esta app tenga que
// lidiar con eso.
#[tauri::command]
pub fn sys_open_windows_update() -> Result<(), String> {
    std::process::Command::new("cmd")
        .args(["/C", "start", "", "ms-settings:windowsupdate"])
        .spawn()
        .map_err(|e| format!("No se pudo abrir Windows Update: {e}"))?;
    Ok(())
}

#[tauri::command]
pub fn sys_is_elevated() -> bool {
    is_process_elevated()
}

#[cfg(windows)]
fn is_process_elevated() -> bool {
    use windows::Win32::Foundation::{CloseHandle, HANDLE};
    use windows::Win32::Security::{GetTokenInformation, TokenElevation, TOKEN_ELEVATION, TOKEN_QUERY};
    use windows::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};
    unsafe {
        let mut token = HANDLE::default();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token).is_err() {
            return false;
        }
        let mut elevation = TOKEN_ELEVATION::default();
        let mut ret_len = 0u32;
        let ok = GetTokenInformation(
            token,
            TokenElevation,
            Some(&mut elevation as *mut _ as *mut std::ffi::c_void),
            std::mem::size_of::<TOKEN_ELEVATION>() as u32,
            &mut ret_len,
        );
        let _ = CloseHandle(token);
        ok.is_ok() && elevation.TokenIsElevated != 0
    }
}
#[cfg(not(windows))]
fn is_process_elevated() -> bool {
    false
}

// NUEVO (pedido implícito -- "actualizar drivers" y "verificar procesos
// sospechosos" fallan silenciosamente sin admin): en vez de que el
// usuario tenga que acordarse de cerrar Alejo Tools y reabrirla a mano con
// "Ejecutar como administrador" cada vez que hace falta, este botón lo
// hace por él -- relanza el mismo .exe con el verbo "runas" (Windows
// muestra el UAC de siempre) y cierra esta instancia. Si el usuario
// cancela el UAC, Windows simplemente no abre la instancia nueva y esta
// sigue como estaba -- no se cierra hasta confirmar que la nueva arrancó.
#[tauri::command]
pub async fn sys_restart_elevated(app: AppHandle) -> Result<(), String> {
    let exe = std::env::current_exe().map_err(|e| format!("No se pudo ubicar el ejecutable: {e}"))?;
    let exe_str = exe.to_string_lossy().replace('\'', "''");
    let script = format!(
        r#"Start-Process -FilePath '{exe_str}' -Verb RunAs"#
    );
    let (code, _out, err) = {
        let mut cmd = Command::new("powershell");
        cmd.args(["-NoProfile", "-NonInteractive", "-Command", &script]);
        cmd.stdout(Stdio::piped());
        cmd.stderr(Stdio::piped());
        cmd.stdin(Stdio::null());
        #[cfg(windows)]
        cmd.creation_flags(CREATE_NO_WINDOW);
        let out = cmd.output().await.map_err(|e| format!("No se pudo relanzar: {e}"))?;
        (out.status.code().unwrap_or(-1), out.stdout, out.stderr)
    };
    if code != 0 {
        let msg = String::from_utf8_lossy(&err).trim().to_string();
        return Err(if msg.is_empty() { "Se canceló el permiso de administrador".to_string() } else { msg });
    }
    // Solo se cierra esta instancia si el relanzamiento elevado arrancó
    // bien -- si el usuario cancela el UAC, Windows hace que Start-Process
    // devuelva error, y esta instancia se queda como estaba.
    app.exit(0);
    Ok(())
}

// ══════════════════════════════════════════════════════════════════════════
//  Info del sistema -- para copiar y pegar en un pedido de soporte
// ══════════════════════════════════════════════════════════════════════════
#[tauri::command]
pub async fn sys_specs_text() -> Result<String, String> {
    let snap = sys_snapshot().await?;
    let script = r#"
$os = Get-CimInstance Win32_OperatingSystem
$cs = Get-CimInstance Win32_ComputerSystem
"$($cs.Manufacturer) $($cs.Model)|$($os.Caption) $($os.OSArchitecture)|$($os.Version)"
"#;
    let out = run_powershell(script).await.unwrap_or_default();
    let line = out.lines().last().unwrap_or("").trim();
    let mut parts = line.splitn(3, '|');
    let model = parts.next().unwrap_or("").trim();
    let os_name = parts.next().unwrap_or("").trim();
    let os_version = parts.next().unwrap_or("").trim();

    let disks_text = snap
        .disks
        .iter()
        .map(|d| format!("  {} ({}): {:.0} GB usados de {:.0} GB", d.name, d.mount, d.used_gb, d.total_gb))
        .collect::<Vec<_>>()
        .join("\n");

    Ok(format!(
        "Equipo: {model}\nSistema: {os_name} (build {os_version})\nCPU: {} ({} núcleos)\nRAM: {:.1} GB totales\nGPU: {}\nDiscos:\n{disks_text}",
        snap.cpu_name,
        snap.cpu_cores,
        snap.mem_total_gb,
        snap.gpu_name.unwrap_or_else(|| "desconocida".to_string()),
    ))
}

// ══════════════════════════════════════════════════════════════════════════
//  Limpieza al cerrar Alejo Tools -- garantiza que nada de esto quede
//  activo más allá de la vida del proceso, sin depender de que Windows lo
//  deshaga solo.
// ══════════════════════════════════════════════════════════════════════════
// ══════════════════════════════════════════════════════════════════════════
//  Administrador de procesos -- lista en vivo + terminar + detectar
//  procesos que se hacen pasar por algo oficial
// ══════════════════════════════════════════════════════════════════════════
static PROC_SYS: Mutex<Option<sysinfo::System>> = Mutex::new(None);

#[derive(Serialize, Clone)]
pub struct ProcInfo {
    pub pid: u32,
    pub name: String,
    pub path: Option<String>,
    pub cpu_percent: f32,
    pub mem_mb: f64,
    // NUEVO (pedido del usuario -- columna de disco): KB/s de lectura+
    // escritura, calculado como la diferencia entre esta lectura y la
    // anterior -- None en la PRIMERA lectura de un proceso (todavía no
    // hay "antes" con qué comparar) o si no se pudo abrir su handle
    // (procesos protegidos del sistema, sin permisos suficientes).
    pub disk_kbps: Option<f64>,
    pub suspicious: bool,
    pub suspicious_reason: Option<String>,
}

// Procesos "sensibles" de Windows/apps comunes -- si alguno de ESTOS
// nombres corre desde una carpeta que no es la esperada, es la señal
// clásica de malware haciéndose pasar por un proceso legítimo (ej. un
// "svchost.exe" corriendo desde AppData\Temp en vez de System32). Esto es
// un chequeo HEURÍSTICO, no un antivirus -- avisa para que el usuario mire
// más de cerca, no afirma "esto es un virus".
const KNOWN_SYSTEM_PROCESSES: &[(&str, &[&str])] = &[
    ("svchost.exe", &["\\windows\\system32", "\\windows\\syswow64"]),
    ("explorer.exe", &["\\windows\\"]),
    ("csrss.exe", &["\\windows\\system32"]),
    ("winlogon.exe", &["\\windows\\system32"]),
    ("wininit.exe", &["\\windows\\system32"]),
    ("services.exe", &["\\windows\\system32"]),
    ("lsass.exe", &["\\windows\\system32"]),
    ("smss.exe", &["\\windows\\system32"]),
    ("spoolsv.exe", &["\\windows\\system32"]),
    ("taskhostw.exe", &["\\windows\\system32"]),
    ("dwm.exe", &["\\windows\\system32"]),
    ("ctfmon.exe", &["\\windows\\system32"]),
    ("conhost.exe", &["\\windows\\system32"]),
    ("runtimebroker.exe", &["\\windows\\system32"]),
    ("searchindexer.exe", &["\\windows\\system32"]),
    ("chrome.exe", &["\\google\\chrome"]),
    ("firefox.exe", &["mozilla firefox"]),
    ("msedge.exe", &["\\microsoft\\edge"]),
];

fn levenshtein(a: &str, b: &str) -> usize {
    let a: Vec<char> = a.chars().collect();
    let b: Vec<char> = b.chars().collect();
    let mut dp = vec![vec![0usize; b.len() + 1]; a.len() + 1];
    for (i, row) in dp.iter_mut().enumerate() { row[0] = i; }
    for j in 0..=b.len() { dp[0][j] = j; }
    for i in 1..=a.len() {
        for j in 1..=b.len() {
            let cost = if a[i - 1] == b[j - 1] { 0 } else { 1 };
            dp[i][j] = (dp[i - 1][j] + 1).min(dp[i][j - 1] + 1).min(dp[i - 1][j - 1] + cost);
        }
    }
    dp[a.len()][b.len()]
}

fn lookalike_reason(name: &str) -> Option<String> {
    let lower = name.to_lowercase();
    if name.chars().any(|c| !c.is_ascii()) {
        return Some("El nombre tiene caracteres no estándar (posibles homoglifos)".to_string());
    }
    for (known, _) in KNOWN_SYSTEM_PROCESSES {
        if lower == *known {
            continue;
        }
        let dist = levenshtein(&lower, known);
        if dist > 0 && dist <= 2 && (lower.len() as i32 - known.len() as i32).abs() <= 2 {
            return Some(format!("El nombre se parece mucho a \"{known}\" pero no es exactamente igual"));
        }
    }
    None
}

fn check_suspicious(name: &str, path: &Option<String>) -> (bool, Option<String>) {
    let lower_name = name.to_lowercase();
    if let Some((_, allowed_fragments)) = KNOWN_SYSTEM_PROCESSES.iter().find(|(n, _)| *n == lower_name) {
        if let Some(p) = path {
            let lower_path = p.to_lowercase();
            if !allowed_fragments.iter().any(|frag| lower_path.contains(frag)) {
                return (true, Some(format!("Se llama \"{name}\" pero corre desde una carpeta inusual: {p}")));
            }
        }
    }
    if let Some(reason) = lookalike_reason(name) {
        return (true, Some(reason));
    }
    (false, None)
}

// FIX (bug reportado -- "la info de CPU da saltos demasiado grandes cuando
// no se ha abierto nada"): sysinfo devuelve cpu_usage() normalizado "a la
// Linux/top" -- 100% es UN núcleo lleno, así que puede llegar a 100 ×
// núcleos. Un proceso de fondo cualquiera (Windows Search, Defender,
// telemetría, lo que sea) que ocupe un núcleo entero por una fracción de
// segundo entre dos sondeos ya pinta un salto a 100% aunque en los hechos
// sea un parpadeo insignificante en una máquina de varios núcleos -- el
// Administrador de tareas de Windows, en cambio, siempre normaliza contra
// el total de núcleos (100% = la máquina entera al palo), que es lo que
// cualquier usuario espera ver y além se ve mucho menos "nervioso" por
// construcción (la misma ráfaga de un núcleo entero se ve como ~8% en una
// máquina de 12 hilos, no como 100%). Se replica esa misma convención acá.
static PROC_CPU_COUNT: once_cell::sync::Lazy<f32> =
    once_cell::sync::Lazy::new(|| sysinfo::System::new_all().cpus().len().max(1) as f32);

#[tauri::command]
pub fn sys_list_processes() -> Vec<ProcInfo> {
    let mut guard = match PROC_SYS.lock() {
        Ok(g) => g,
        Err(_) => return Vec::new(),
    };
    let sys = guard.get_or_insert_with(sysinfo::System::new_all);
    sys.refresh_processes(sysinfo::ProcessesToUpdate::All, true);
    let cpu_count = *PROC_CPU_COUNT;

    let mut out: Vec<ProcInfo> = sys
        .processes()
        .iter()
        .map(|(pid, p)| {
            let name = p.name().to_string_lossy().to_string();
            let pid_u32 = pid.as_u32();
            let path = p.exe()
                .map(|p| p.to_string_lossy().to_string())
                .or_else(|| query_full_image_path(pid_u32));
            let (suspicious, suspicious_reason) = check_suspicious(&name, &path);
            ProcInfo {
                pid: pid_u32,
                name,
                path,
                cpu_percent: p.cpu_usage() / cpu_count,
                mem_mb: p.memory() as f64 / 1024.0 / 1024.0,
                disk_kbps: disk_kbps(pid_u32),
                suspicious,
                suspicious_reason,
            }
        })
        .collect();
    out.sort_by(|a, b| b.cpu_percent.partial_cmp(&a.cpu_percent).unwrap_or(std::cmp::Ordering::Equal));

    // NUEVO: PIDs que ya no aparecieron esta vuelta (proceso cerrado) no
    // tienen sentido dejarlos acumulando en el mapa de "lectura anterior"
    // para siempre -- se podan cada refresco.
    if let Ok(mut prev) = IO_PREV.lock() {
        let alive: std::collections::HashSet<u32> = out.iter().map(|p| p.pid).collect();
        prev.retain(|pid, _| alive.contains(pid));
    }

    out
}

// ══════════════════════════════════════════════════════════════════════════
//  Disco por proceso -- GetProcessIoCounters da bytes ACUMULADOS desde que
//  el proceso arrancó, no una tasa -- se guarda la lectura anterior (y
//  cuándo se tomó) por PID para calcular KB/s como la diferencia entre dos
//  lecturas. Muchos procesos protegidos del sistema no van a dejar
//  abrirles ni siquiera un handle de solo consulta -- se devuelve None
//  para esos en vez de fallar todo el listado.
// ══════════════════════════════════════════════════════════════════════════
static IO_PREV: once_cell::sync::Lazy<Mutex<std::collections::HashMap<u32, (u64, std::time::Instant)>>> =
    once_cell::sync::Lazy::new(|| Mutex::new(std::collections::HashMap::new()));

// FIX (bug reportado -- "VirusTotal dice 'no se reconoce la ruta' en TODOS
// los procesos sospechosos, cuando no habían cerrado"): sysinfo::Process::
// exe() vuelve None bastante seguido en Windows -- no porque el proceso
// haya cerrado, sino porque sysinfo internamente pide más acceso del que
// hace falta (VM_READ) para resolverlo, algo que muchos procesos (sobre
// todo los que corren con otro usuario/privilegio, justo el tipo que más
// interesa poder verificar) no conceden. QueryFullProcessImageNameW es la
// misma API que usa el propio Explorador de Windows para "Abrir ubicación
// del archivo" en el Administrador de tareas -- solo necesita
// PROCESS_QUERY_LIMITED_INFORMATION (el mismo permiso mínimo que ya usa
// process_io_bytes de acá abajo), así que sirve de red de seguridad
// cuando sysinfo se queda corto.
#[cfg(windows)]
fn query_full_image_path(pid: u32) -> Option<String> {
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Threading::{
        OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION,
    };
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
        let mut buf = [0u16; 1024];
        let mut len = buf.len() as u32;
        let ok = QueryFullProcessImageNameW(handle, PROCESS_NAME_WIN32, windows::core::PWSTR(buf.as_mut_ptr()), &mut len);
        let _ = CloseHandle(handle);
        if ok.is_ok() && len > 0 {
            Some(String::from_utf16_lossy(&buf[..len as usize]))
        } else {
            None
        }
    }
}
#[cfg(not(windows))]
fn query_full_image_path(_pid: u32) -> Option<String> {
    None
}

#[cfg(windows)]
fn process_io_bytes(pid: u32) -> Option<u64> {
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Threading::{GetProcessIoCounters, OpenProcess, IO_COUNTERS, PROCESS_QUERY_LIMITED_INFORMATION};
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
        let mut counters = IO_COUNTERS::default();
        let ok = GetProcessIoCounters(handle, &mut counters);
        let _ = CloseHandle(handle);
        if ok.is_ok() {
            Some(counters.ReadTransferCount + counters.WriteTransferCount)
        } else {
            None
        }
    }
}
#[cfg(not(windows))]
fn process_io_bytes(_pid: u32) -> Option<u64> {
    None
}

fn disk_kbps(pid: u32) -> Option<f64> {
    let now_bytes = process_io_bytes(pid)?;
    let now = std::time::Instant::now();
    let mut prev_map = IO_PREV.lock().ok()?;
    let result = match prev_map.get(&pid) {
        Some((prev_bytes, prev_time)) if now_bytes >= *prev_bytes => {
            let dt = now.duration_since(*prev_time).as_secs_f64();
            if dt > 0.05 { Some((now_bytes - prev_bytes) as f64 / 1024.0 / dt) } else { Some(0.0) }
        }
        Some(_) => Some(0.0), // el proceso se reinició/PID reciclado -- contador bajó
        None => None,         // primera lectura -- todavía no hay "antes"
    };
    prev_map.insert(pid, (now_bytes, now));
    result
}

// ══════════════════════════════════════════════════════════════════════════
//  GPU por proceso -- aparte de sys_list_processes a propósito (shellear
//  PowerShell en CADA refresco de la lista, cada 2.5s, le agregaría
//  ~200-400ms de latencia a algo que tiene que sentirse instantáneo al
//  escribir en el filtro). El frontend lo pide en su propio timer, más
//  lento, y lo cruza con la lista por PID del lado de ui.js.
// ══════════════════════════════════════════════════════════════════════════
#[derive(Deserialize)]
struct GpuProcEntry {
    #[serde(rename = "Pid")]
    pid: u32,
    #[serde(rename = "Percent")]
    percent: f32,
}

#[tauri::command]
pub async fn sys_gpu_per_process() -> std::collections::HashMap<u32, f32> {
    let script = r#"
$ErrorActionPreference = 'SilentlyContinue'
try {
    $samples = (Get-Counter '\GPU Engine(*)\Utilization Percentage' -ErrorAction Stop).CounterSamples
    $totals = @{}
    foreach ($s in $samples) {
        if ($s.InstanceName -match 'pid_(\d+)_' -and $s.CookedValue -gt 0) {
            $procId = [int]$matches[1]
            if ($totals.ContainsKey($procId)) { $totals[$procId] += $s.CookedValue } else { $totals[$procId] = $s.CookedValue }
        }
    }
    $result = @()
    foreach ($k in $totals.Keys) { $result += [PSCustomObject]@{ Pid = $k; Percent = [math]::Round($totals[$k], 1) } }
    $result | ConvertTo-Json -Compress
} catch { "[]" }
"#;
    let out = run_powershell(script).await.unwrap_or_default();
    let trimmed = out.trim();
    let mut map = std::collections::HashMap::new();
    if trimmed.is_empty() || trimmed == "[]" {
        return map;
    }
    if trimmed.starts_with('{') {
        if let Ok(e) = serde_json::from_str::<GpuProcEntry>(trimmed) {
            map.insert(e.pid, e.percent);
        }
        return map;
    }
    if let Ok(list) = serde_json::from_str::<Vec<GpuProcEntry>>(trimmed) {
        for e in list {
            map.insert(e.pid, e.percent);
        }
    }
    map
}

// ══════════════════════════════════════════════════════════════════════════
//  Verificar un proceso sospechoso -- hash SHA256 (para buscarlo en
//  VirusTotal, que ya lo tiene indexado por hash sin subir nada nuestro)
//  y abrir su carpeta contenedora para mirarlo a mano.
// ══════════════════════════════════════════════════════════════════════════
#[tauri::command]
pub fn sys_process_file_hash(path: String) -> Result<String, String> {
    use sha2::{Digest, Sha256};
    let bytes = std::fs::read(&path).map_err(|e| format!("No se pudo leer el archivo: {e}"))?;
    let mut hasher = Sha256::new();
    hasher.update(&bytes);
    Ok(format!("{:x}", hasher.finalize()))
}

#[tauri::command]
pub fn sys_open_file_location(path: String) -> Result<(), String> {
    std::process::Command::new("explorer")
        .arg(format!("/select,{path}"))
        .spawn()
        .map_err(|e| format!("No se pudo abrir el explorador: {e}"))?;
    Ok(())
}

#[tauri::command]
pub fn sys_kill_process(pid: u32) -> Result<(), String> {
    let mut guard = PROC_SYS.lock().map_err(|_| "lock envenenado".to_string())?;
    let sys = guard.get_or_insert_with(sysinfo::System::new_all);
    sys.refresh_processes(sysinfo::ProcessesToUpdate::All, true);
    let pid_t = sysinfo::Pid::from_u32(pid);
    match sys.process(pid_t) {
        Some(p) => {
            if p.kill() {
                Ok(())
            } else {
                Err("No se pudo terminar el proceso (¿permisos insuficientes?)".to_string())
            }
        }
        None => Err("El proceso ya no existe".to_string()),
    }
}

// ══════════════════════════════════════════════════════════════════════════
//  "Impulsar" -- limpiar temporales + administrar apps de inicio
// ══════════════════════════════════════════════════════════════════════════

fn temp_dirs() -> Vec<std::path::PathBuf> {
    let mut dirs = Vec::new();
    if let Ok(t) = std::env::var("TEMP") {
        dirs.push(std::path::PathBuf::from(t));
    }
    if let Ok(w) = std::env::var("WINDIR") {
        dirs.push(std::path::PathBuf::from(w).join("Temp"));
    }
    dirs
}

fn scan_dir_size(dir: &std::path::Path) -> (u64, usize) {
    let mut total = 0u64;
    let mut count = 0usize;
    if let Ok(entries) = std::fs::read_dir(dir) {
        for e in entries.flatten() {
            let p = e.path();
            if p.is_dir() {
                let (t, c) = scan_dir_size(&p);
                total += t;
                count += c;
            } else if let Ok(meta) = e.metadata() {
                total += meta.len();
                count += 1;
            }
        }
    }
    (total, count)
}

fn remove_dir_contents_best_effort(dir: &std::path::Path) -> (u64, usize) {
    let mut freed = 0u64;
    let mut removed = 0usize;
    if let Ok(entries) = std::fs::read_dir(dir) {
        for e in entries.flatten() {
            let p = e.path();
            if p.is_dir() {
                let (f, r) = remove_dir_contents_best_effort(&p);
                freed += f;
                removed += r;
                let _ = std::fs::remove_dir(&p); // solo si quedó vacía
            } else if let Ok(meta) = e.metadata() {
                let len = meta.len();
                // best-effort: un archivo bloqueado por otro proceso
                // simplemente falla y se saltea, no corta el resto.
                if std::fs::remove_file(&p).is_ok() {
                    freed += len;
                    removed += 1;
                }
            }
        }
    }
    (freed, removed)
}

#[derive(Serialize)]
pub struct TempScanResult {
    pub total_mb: f64,
    pub file_count: usize,
}

#[tauri::command]
pub async fn sys_scan_temp() -> TempScanResult {
    let dirs = temp_dirs();
    let (total, count) = tokio::task::spawn_blocking(move || {
        let mut t = 0u64;
        let mut c = 0usize;
        for d in dirs {
            let (dt, dc) = scan_dir_size(&d);
            t += dt;
            c += dc;
        }
        (t, c)
    })
    .await
    .unwrap_or((0, 0));
    TempScanResult { total_mb: total as f64 / 1024.0 / 1024.0, file_count: count }
}

#[tauri::command]
pub async fn sys_clean_temp() -> TempScanResult {
    let dirs = temp_dirs();
    let (freed, removed) = tokio::task::spawn_blocking(move || {
        let mut f = 0u64;
        let mut r = 0usize;
        for d in dirs {
            let (df, dr) = remove_dir_contents_best_effort(&d);
            f += df;
            r += dr;
        }
        (f, r)
    })
    .await
    .unwrap_or((0, 0));
    TempScanResult { total_mb: freed as f64 / 1024.0 / 1024.0, file_count: removed }
}

// Apps al iniciar Windows -- "deshabilitar" NO usa el mecanismo interno
// (indocumentado) de Windows (StartupApproved) -- en cambio, se mueve el
// valor de registro a un nombre con prefijo propio ("AlejoToolsDisabled_")
// o el acceso directo a una subcarpeta propia ("Deshabilitado (Alejo
// Tools)") -- así el mecanismo es 100% propio, reversible con solo mirar
// este código, sin depender de un formato binario no documentado de
// Windows que podríamos interpretar mal.
//
// BUG GRAVE (reportado -- "cada vez que enciendo el PC se abre sola una
// carpeta"): esa subcarpeta de "deshabilitados" se creaba DENTRO de la
// carpeta real de Inicio de Windows (Join-Path $startupFolder '...'). Eso
// es exactamente lo que NO había que hacer -- Windows ejecuta CADA
// elemento que encuentra directo adentro de esa carpeta al iniciar
// sesión, sin importar si es un acceso directo, un programa o una
// subcarpeta común -- y "ejecutar" una carpeta significa abrirla en el
// Explorador. O sea: el propio mecanismo pensado para dejar accesos
// directos inertes terminaba siendo, él mismo, una entrada de inicio más
// (que encima no hace nada útil, solo abre una ventana molesta). Ahora la
// carpeta de guardado vive en los datos propios de Alejo Tools
// (app_config_dir, ver disabled_startup_dir) -- afuera por completo de
// cualquier carpeta que Windows recorra al iniciar sesión -- y
// migrate_legacy_disabled_startup_folder() se encarga, una sola vez al
// arrancar la app, de mover lo que haya quedado mal ubicado de instalaciones
// anteriores a la ubicación nueva y correcta.
const STARTUP_DISABLED_PREFIX: &str = "AlejoToolsDisabled_";
const STARTUP_DISABLED_FOLDER: &str = "Deshabilitado (Alejo Tools)";

fn disabled_startup_dir(app: &AppHandle) -> Option<std::path::PathBuf> {
    app.path().app_config_dir().ok().map(|d| d.join(STARTUP_DISABLED_FOLDER))
}

/// Corrige instalaciones donde la carpeta de "deshabilitados" haya
/// quedado (por el bug de arriba) directo adentro de la carpeta de Inicio
/// real de Windows -- mueve cada archivo a la ubicación nueva y correcta,
/// y borra la subcarpeta vieja para que Windows deje de intentar
/// "ejecutarla" (abrirla) en cada inicio de sesión. Se llama una vez al
/// arrancar la app (setup() en lib.rs); no hace nada si no encuentra
/// rastros del problema.
pub fn migrate_legacy_disabled_startup_folder(app: &AppHandle) {
    let Some(startup_dir) = dirs_startup_folder() else { return };
    let legacy = startup_dir.join(STARTUP_DISABLED_FOLDER);
    if !legacy.is_dir() {
        return;
    }
    let Some(new_dir) = disabled_startup_dir(app) else { return };
    let _ = std::fs::create_dir_all(&new_dir);
    if let Ok(entries) = std::fs::read_dir(&legacy) {
        for entry in entries.flatten() {
            let dest = new_dir.join(entry.file_name());
            let _ = std::fs::rename(entry.path(), &dest);
        }
    }
    // Best-effort -- si por lo que sea queda algo adentro (un archivo en
    // uso, permisos raros) se deja la carpeta vieja como está en vez de
    // arriesgarse a un remove_dir_all que se lleve algo por delante; en el
    // peor caso Windows la sigue abriendo una vez más hasta que se pueda
    // vaciar del todo.
    let _ = std::fs::remove_dir(&legacy);
}

fn dirs_startup_folder() -> Option<std::path::PathBuf> {
    std::env::var("APPDATA").ok().map(|a| {
        std::path::PathBuf::from(a).join("Microsoft").join("Windows").join("Start Menu").join("Programs").join("Startup")
    })
}

// FIX (bug reportado -- "2 checks sin descripción, no se activan"): un
// solo struct con #[serde(rename = "...")] en Mayúscula NO es "solo para
// leer el JSON de PowerShell" -- serde aplica el rename en las DOS
// direcciones (deserializar Y serializar), así que al mandarle esto de
// vuelta al frontend por IPC, las claves del JSON que llegaba a ui.js eran
// "Id"/"Name"/"Enabled"/"Source" (mayúscula), pero el JS leía `a.id`/
// `a.name`/`a.enabled` (minúscula) -- todo undefined, de ahí las filas sin
// nombre y los toggles que nunca "prendían" (mandaban `id: undefined` al
// backend). Mismo error exacto se repetía en DriverUpdate e
// InstalledProgram más abajo. Separar en dos structs -- uno solo para leer
// el JSON de PowerShell (mayúscula), otro solo para mandarle al frontend
// (minúscula, como el resto de la app) -- corta el problema de raíz.
#[derive(Deserialize)]
struct StartupAppPs {
    #[serde(rename = "Id")]
    id: String,
    #[serde(rename = "Name")]
    name: String,
    #[serde(rename = "Command")]
    command: String,
    #[serde(rename = "Enabled")]
    enabled: bool,
    #[serde(rename = "Source")]
    source: String,
}

#[derive(Serialize, Clone)]
pub struct StartupApp {
    pub id: String,
    pub name: String,
    pub command: String,
    pub enabled: bool,
    pub source: String,
}

impl From<StartupAppPs> for StartupApp {
    fn from(p: StartupAppPs) -> Self {
        StartupApp { id: p.id, name: p.name, command: p.command, enabled: p.enabled, source: p.source }
    }
}

#[tauri::command]
pub async fn sys_list_startup_apps(app: AppHandle) -> Result<Vec<StartupApp>, String> {
    // FIX (bug reportado -- "solo tiene 2 apps, no las que tengo realmente
    // al iniciar Windows"): esto solo miraba las claves Run de 64 bits
    // (HKCU/HKLM) y la carpeta de Inicio -- se quedaba afuera:
    //   (a) HKLM\...\WOW6432Node\...\Run, donde se registran la MAYORÍA de
    //       apps de 32 bits en un Windows de 64 bits (todavía muy común),
    //   (b) las tareas programadas con un disparador "al iniciar sesión" --
    //       desde hace años, la forma preferida de Windows para que una app
    //       arranque sola (Steam, Discord, NVIDIA, OneDrive, impresoras,
    //       etc. la usan en vez de una clave Run). Esto es justo lo mismo
    //       que junta la pestaña "Aplicaciones de inicio" del Administrador
    //       de tareas real -- se replica ese mismo criterio (tareas con
    //       disparador de tipo logon, afuera de \Microsoft\Windows\ para no
    //       inundar la lista con tareas de mantenimiento del propio sistema
    //       que el usuario no puede ni querría tocar).
    let script = format!(
        r#"
$ErrorActionPreference = 'SilentlyContinue'
$out = @()
function AddRun($path, $srcLabel, $prefix) {{
    $key = Get-Item -Path $path -ErrorAction SilentlyContinue
    if ($key) {{
        foreach ($name in $key.Property) {{
            $enabled = -not $name.StartsWith('{disabled_prefix}')
            $cleanName = if ($enabled) {{ $name }} else {{ $name.Substring({prefix_len}) }}
            $out += [PSCustomObject]@{{ Id = "$prefix|$name"; Name = $cleanName; Command = $key.GetValue($name); Enabled = $enabled; Source = $srcLabel }}
        }}
    }}
}}
AddRun 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run' 'Registro (este usuario)' 'hkcu'
AddRun 'HKLM:\Software\Microsoft\Windows\CurrentVersion\Run' 'Registro (todo el equipo, 64 bits)' 'hklm'
AddRun 'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Run' 'Registro (todo el equipo, 32 bits)' 'hklm32'
$startupFolder = [Environment]::GetFolderPath('Startup')
if (Test-Path $startupFolder) {{
    Get-ChildItem $startupFolder -File | ForEach-Object {{
        $out += [PSCustomObject]@{{ Id = "folder|$($_.Name)"; Name = $_.BaseName; Command = $_.FullName; Enabled = $true; Source = 'Carpeta de inicio' }}
    }}
}}
$disabledFolder = '{disabled_folder}'
if (Test-Path $disabledFolder) {{
    Get-ChildItem $disabledFolder -File | ForEach-Object {{
        $out += [PSCustomObject]@{{ Id = "folder-disabled|$($_.Name)"; Name = $_.BaseName; Command = $_.FullName; Enabled = $false; Source = 'Carpeta de inicio' }}
    }}
}}
Get-ScheduledTask | Where-Object {{
    $_.TaskPath -notlike '\Microsoft\Windows\*' -and
    $_.Triggers -and ($_.Triggers | Where-Object {{ $_.CimClass.CimClassName -eq 'MSFT_TaskLogonTrigger' }})
}} | ForEach-Object {{
    $task = $_
    $action = $task.Actions | Select-Object -First 1
    $cmd = if ($action) {{ "$($action.Execute) $($action.Arguments)".Trim() }} else {{ '' }}
    $out += [PSCustomObject]@{{
        Id = "task|$($task.TaskPath)::$($task.TaskName)"
        Name = $task.TaskName
        Command = $cmd
        Enabled = ($task.State -ne 'Disabled')
        Source = 'Tarea programada'
    }}
}}
$out | ConvertTo-Json -Compress
"#,
        disabled_prefix = STARTUP_DISABLED_PREFIX,
        prefix_len = STARTUP_DISABLED_PREFIX.len(),
        // Ruta ABSOLUTA de verdad (no un nombre relativo a resolver con
        // Join-Path adentro del propio Startup, como pasaba antes -- ver
        // el comentario grande junto a STARTUP_DISABLED_PREFIX) -- vive en
        // los datos propios de Alejo Tools, afuera de cualquier carpeta
        // que Windows recorra al iniciar sesión.
        disabled_folder = disabled_startup_dir(&app)
            .map(|p| p.to_string_lossy().replace('\'', "''"))
            .unwrap_or_default(),
    );
    let out = run_powershell(&script).await?;
    let trimmed = out.trim();
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }
    if trimmed.starts_with('{') {
        let one: StartupAppPs = serde_json::from_str(trimmed).map_err(|e| format!("Respuesta inesperada: {e}"))?;
        return Ok(vec![one.into()]);
    }
    let list: Vec<StartupAppPs> = serde_json::from_str(trimmed).map_err(|e| format!("Respuesta inesperada: {e}"))?;
    Ok(list.into_iter().map(StartupApp::from).collect())
}

#[tauri::command]
pub async fn sys_set_startup_app_enabled(app: AppHandle, id: String, enabled: bool) -> Result<(), String> {
    let mut parts = id.splitn(2, '|');
    let kind = parts.next().unwrap_or("");
    let name = parts.next().unwrap_or("");
    if name.is_empty() {
        return Err("Id inválido".to_string());
    }

    let script = match kind {
        "hkcu" | "hklm" | "hklm32" => {
            let root = if kind == "hkcu" { "HKCU" } else { "HKLM" };
            let path = if kind == "hklm32" {
                format!("{root}:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Run")
            } else {
                format!("{root}:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run")
            };
            if enabled {
                // El nombre guardado tiene el prefijo -- se lee, se
                // reescribe sin prefijo, se borra el viejo.
                format!(
                    r#"$v = Get-ItemProperty -Path '{path}' -Name '{name}' -ErrorAction SilentlyContinue
if ($v) {{
    $clean = '{name}'.Substring({plen})
    Set-ItemProperty -Path '{path}' -Name $clean -Value $v.'{name}'
    Remove-ItemProperty -Path '{path}' -Name '{name}' -ErrorAction SilentlyContinue
}}"#,
                    path = path, name = name, plen = STARTUP_DISABLED_PREFIX.len()
                )
            } else {
                format!(
                    r#"$v = Get-ItemProperty -Path '{path}' -Name '{name}' -ErrorAction SilentlyContinue
if ($v) {{
    Set-ItemProperty -Path '{path}' -Name '{disabled_prefix}{name}' -Value $v.'{name}'
    Remove-ItemProperty -Path '{path}' -Name '{name}' -ErrorAction SilentlyContinue
}}"#,
                    path = path, name = name, disabled_prefix = STARTUP_DISABLED_PREFIX
                )
            }
        }
        "folder" | "folder-disabled" => {
            // FIX (bug reportado -- "se abre sola una carpeta al
            // encender la PC"): $disabledFolder ahora es una ruta
            // absoluta afuera de la carpeta real de Inicio (ver el
            // comentario grande junto a STARTUP_DISABLED_PREFIX) -- ya no
            // se arma con Join-Path adentro de $startupFolder.
            let disabled_folder = disabled_startup_dir(&app)
                .map(|p| p.to_string_lossy().replace('\'', "''"))
                .ok_or_else(|| "No se pudo resolver la carpeta de datos de Alejo Tools".to_string())?;
            format!(
                r#"$startupFolder = [Environment]::GetFolderPath('Startup')
$disabledFolder = '{disabled_folder}'
if (-not (Test-Path $disabledFolder)) {{ New-Item -ItemType Directory -Path $disabledFolder -Force | Out-Null }}
$src = if ('{kind}' -eq 'folder') {{ Join-Path $startupFolder '{name}' }} else {{ Join-Path $disabledFolder '{name}' }}
$dst = if ({enabled_ps}) {{ Join-Path $startupFolder '{name}' }} else {{ Join-Path $disabledFolder '{name}' }}
if (Test-Path $src) {{ Move-Item -Path $src -Destination $dst -Force }}"#,
                disabled_folder = disabled_folder, kind = kind, name = name,
                enabled_ps = if enabled { "$true" } else { "$false" }
            )
        }
        // NUEVO: tareas programadas con disparador de inicio de sesión (ver
        // el comentario grande en sys_list_startup_apps) -- a diferencia de
        // las claves Run, Task Scheduler ya tiene su propio concepto nativo
        // de habilitada/deshabilitada (Enable-ScheduledTask/Disable-
        // ScheduledTask), no hace falta ningún truco de mover/renombrar.
        "task" => {
            let (task_path, task_name) = match name.split_once("::") {
                Some((p, n)) => (p, n),
                None => return Err("Id de tarea programada inválido".to_string()),
            };
            let cmdlet = if enabled { "Enable-ScheduledTask" } else { "Disable-ScheduledTask" };
            format!(
                r#"{cmdlet} -TaskName '{task_name}' -TaskPath '{task_path}' | Out-Null"#,
                cmdlet = cmdlet,
                task_name = task_name.replace('\'', "''"),
                task_path = task_path.replace('\'', "''"),
            )
        }
        _ => return Err("Tipo de entrada de inicio desconocido".to_string()),
    };
    run_powershell(&script).await?;
    Ok(())
}

// ══════════════════════════════════════════════════════════════════════════
//  Chequeo de salud -- resumen rápido, reusa lo de arriba
// ══════════════════════════════════════════════════════════════════════════
#[derive(Serialize)]
pub struct HealthItem {
    pub label: String,
    pub status: String, // "ok" | "warn" | "bad"
    pub detail: String,
    // NUEVO (pedido del usuario -- "que al hacer clic me envíe a la
    // herramienta para arreglar eso"): qué sección de la propia
    // herramienta Sistema atiende este chequeo -- el frontend usa esto
    // para hacer scroll + resaltar esa sección al hacer clic en la fila.
    pub category: String, // "recursos" | "impulsar" | "procesos"
}

#[tauri::command]
pub async fn sys_health_check(app: AppHandle) -> Vec<HealthItem> {
    let mut items = Vec::new();

    if let Ok(snap) = sys_snapshot().await {
        for d in &snap.disks {
            let pct = if d.total_gb > 0.0 { d.used_gb / d.total_gb * 100.0 } else { 0.0 };
            let status = if pct >= 95.0 { "bad" } else if pct >= 85.0 { "warn" } else { "ok" };
            let label = d.mount.trim_end_matches('\\').to_string();
            items.push(HealthItem {
                label: format!("Espacio en {label}"),
                status: status.to_string(),
                detail: format!("{:.0}% usado -- {:.0} GB libres", pct, d.total_gb - d.used_gb),
                category: "recursos".to_string(),
            });
        }
        let mem_pct = if snap.mem_total_gb > 0.0 { snap.mem_used_gb / snap.mem_total_gb * 100.0 } else { 0.0 };
        items.push(HealthItem {
            label: "Memoria RAM".to_string(),
            status: (if mem_pct >= 90.0 { "warn" } else { "ok" }).to_string(),
            detail: format!("{mem_pct:.0}% en uso"),
            category: "recursos".to_string(),
        });
    }

    let temp = sys_scan_temp().await;
    items.push(HealthItem {
        label: "Archivos temporales".to_string(),
        status: (if temp.total_mb >= 2000.0 { "warn" } else { "ok" }).to_string(),
        detail: format!("{:.0} MB en {} archivos", temp.total_mb, temp.file_count),
        category: "impulsar".to_string(),
    });

    if let Ok(apps) = sys_list_startup_apps(app.clone()).await {
        let enabled_count = apps.iter().filter(|a| a.enabled).count();
        items.push(HealthItem {
            label: "Apps al iniciar Windows".to_string(),
            status: (if enabled_count >= 12 { "warn" } else { "ok" }).to_string(),
            detail: format!("{enabled_count} activas"),
            category: "impulsar".to_string(),
        });
    }

    let procs = sys_list_processes();
    let suspicious_count = procs.iter().filter(|p| p.suspicious).count();
    items.push(HealthItem {
        label: "Procesos sospechosos".to_string(),
        status: (if suspicious_count > 0 { "warn" } else { "ok" }).to_string(),
        detail: if suspicious_count > 0 {
            format!("{suspicious_count} proceso(s) para revisar en la pestaña de Procesos")
        } else {
            "Ninguno detectado".to_string()
        },
        category: "procesos".to_string(),
    });

    items
}

// ══════════════════════════════════════════════════════════════════════════
//  Desinstalación profunda -- lista programas instalados, dispara SU
//  desinstalador (nunca uno silencioso propio -- cada instalador tiene su
//  propia UI/pasos, no hay un "modo silencioso universal" seguro), y
//  después busca restos (carpetas con nombre parecido en las ubicaciones
//  típicas) para que el usuario decida qué limpiar.
// ══════════════════════════════════════════════════════════════════════════
// FIX (bug reportado -- "lista vacía, solo la caja gris de desinstalar"):
// mismo error de rename-en-las-dos-direcciones que StartupAppRaw/
// DriverUpdate más arriba.
#[derive(Deserialize)]
struct InstalledProgramPs {
    #[serde(rename = "DisplayName")]
    name: String,
    #[serde(rename = "Publisher")]
    publisher: Option<String>,
    #[serde(rename = "DisplayVersion")]
    version: Option<String>,
    #[serde(rename = "InstallLocation")]
    install_location: Option<String>,
    #[serde(rename = "UninstallString")]
    uninstall_string: Option<String>,
    #[serde(rename = "DisplayIcon")]
    display_icon: Option<String>,
}

#[derive(Serialize, Clone)]
pub struct InstalledProgram {
    pub name: String,
    pub publisher: Option<String>,
    pub version: Option<String>,
    pub install_location: Option<String>,
    pub uninstall_string: Option<String>,
    // NUEVO (pedido del usuario -- "me gustaría que vaya cargando los
    // íconos de cada app"): no se manda el ÍCONO ya extraído acá (sería
    // lento -- 100+ programas, cada uno con su propio .exe/.dll para leer)
    // -- se manda solo esta "pista" de dónde sacarlo, y el frontend pide
    // cada ícono por separado (ver sys_program_icon) a medida que la fila
    // entra en pantalla, para que la lista aparezca al toque y los íconos
    // se vayan viendo después.
    pub icon_source: Option<String>,
}

impl From<InstalledProgramPs> for InstalledProgram {
    fn from(p: InstalledProgramPs) -> Self {
        // DisplayIcon a veces apunta a un .ico/.dll de verdad, pero muchas
        // veces directamente no está -- en ese caso, InstallLocation suele
        // tener el .exe principal ahí mismo (se resuelve del lado del
        // ícono extractor, ver sys_program_icon, para no listar la carpeta
        // acá adentro del parseo).
        let icon_source = p.display_icon.filter(|s| !s.trim().is_empty())
            .or_else(|| p.install_location.clone().filter(|s| !s.trim().is_empty()));
        InstalledProgram {
            name: p.name,
            publisher: p.publisher,
            version: p.version,
            install_location: p.install_location,
            uninstall_string: p.uninstall_string,
            icon_source,
        }
    }
}

// ══════════════════════════════════════════════════════════════════════════
//  Ícono real de un programa instalado -- extraído en el momento del
//  .exe/.ico/.dll que la propia instalación registró (formato "ruta,índice",
//  igual que usa el Panel de Control clásico), nunca descargado de ningún
//  lado. Si lo que hay es una CARPETA (InstallLocation sin DisplayIcon), se
//  busca el primer .exe de nivel superior ahí adentro -- no recursivo, para
//  no tardar en carpetas de instalación enormes.
// ══════════════════════════════════════════════════════════════════════════
#[cfg(windows)]
fn resolve_icon_exe(source: &str) -> Option<String> {
    let trimmed = source.trim().trim_matches('"');
    if trimmed.is_empty() {
        return None;
    }
    let path = std::path::Path::new(trimmed.split(',').next().unwrap_or(trimmed));
    if path.is_dir() {
        let entry = std::fs::read_dir(path).ok()?.filter_map(|e| e.ok()).find(|e| {
            e.path().extension().and_then(|x| x.to_str()).map(|x| x.eq_ignore_ascii_case("exe")).unwrap_or(false)
        })?;
        return Some(entry.path().to_string_lossy().to_string());
    }
    Some(trimmed.to_string())
}

#[cfg(windows)]
fn extract_icon_png(icon_source: &str) -> Option<String> {
    use base64::Engine as _;
    use windows::core::PCWSTR;
    use windows::Win32::Graphics::Gdi::{
        CreateCompatibleDC, DeleteDC, DeleteObject, GetDC, GetDIBits, GetObjectW, ReleaseDC, SelectObject,
        BITMAP, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS, HBITMAP,
    };
    use windows::Win32::UI::Shell::ExtractIconExW;
    use windows::Win32::UI::WindowsAndMessaging::{DestroyIcon, GetIconInfo, HICON, ICONINFO};

    let resolved = resolve_icon_exe(icon_source)?;
    let (path, index) = match resolved.rsplit_once(',') {
        Some((p, idx)) => (p, idx.trim().parse::<i32>().unwrap_or(0)),
        None => (resolved.as_str(), 0),
    };
    if path.trim().is_empty() {
        return None;
    }
    let wide: Vec<u16> = path.encode_utf16().chain(std::iter::once(0)).collect();

    unsafe {
        let mut large: [HICON; 1] = [HICON::default()];
        let extracted = ExtractIconExW(PCWSTR(wide.as_ptr()), index, Some(large.as_mut_ptr()), None, 1);
        if extracted == 0 || large[0].is_invalid() {
            return None;
        }
        let hicon = large[0];

        let mut info = ICONINFO::default();
        if GetIconInfo(hicon, &mut info).is_err() {
            let _ = DestroyIcon(hicon);
            return None;
        }
        // GetIconInfo() devuelve bitmaps propios (copias) que hay que
        // liberar a mano cuando ya no hagan falta -- se guardan acá para
        // borrarlos al final, sea cual sea el resultado.
        let color_bmp = info.hbmColor;
        let mask_bmp = info.hbmMask;
        let cleanup = |color_bmp: HBITMAP, mask_bmp: HBITMAP, hicon: HICON| {
            let _ = DeleteObject(color_bmp.into());
            let _ = DeleteObject(mask_bmp.into());
            let _ = DestroyIcon(hicon);
        };

        if color_bmp.is_invalid() {
            cleanup(color_bmp, mask_bmp, hicon);
            return None;
        }

        let mut bmp = BITMAP::default();
        let got = GetObjectW(color_bmp.into(), std::mem::size_of::<BITMAP>() as i32, Some(&mut bmp as *mut _ as *mut _));
        if got == 0 {
            cleanup(color_bmp, mask_bmp, hicon);
            return None;
        }
        let (w, h) = (bmp.bmWidth, bmp.bmHeight);
        if w <= 0 || h <= 0 {
            cleanup(color_bmp, mask_bmp, hicon);
            return None;
        }

        let hdc_screen = GetDC(None);
        let hdc_mem = CreateCompatibleDC(Some(hdc_screen));
        let old = SelectObject(hdc_mem, color_bmp.into());
        let mut bmi = BITMAPINFO::default();
        bmi.bmiHeader.biSize = std::mem::size_of::<BITMAPINFOHEADER>() as u32;
        bmi.bmiHeader.biWidth = w;
        bmi.bmiHeader.biHeight = -h; // de arriba hacia abajo
        bmi.bmiHeader.biPlanes = 1;
        bmi.bmiHeader.biBitCount = 32;
        bmi.bmiHeader.biCompression = BI_RGB.0;
        let mut buf = vec![0u8; (w as usize) * (h as usize) * 4];
        let lines = GetDIBits(hdc_mem, color_bmp, 0, h as u32, Some(buf.as_mut_ptr() as *mut _), &mut bmi, DIB_RGB_COLORS);
        SelectObject(hdc_mem, old);
        let _ = DeleteDC(hdc_mem);
        ReleaseDC(None, hdc_screen);
        cleanup(color_bmp, mask_bmp, hicon);
        if lines == 0 {
            return None;
        }

        // BGRA -> RGBA. Muchos .ico clásicos de 32 bits no marcan el canal
        // alfa como corresponde (todo en 0) -- si no se detecta ningún
        // píxel con algo de alfa real, se lo trata como opaco en vez de
        // devolver un ícono invisible.
        let mut has_alpha = false;
        let mut rgba = vec![0u8; buf.len()];
        for px in 0..(w as usize * h as usize) {
            let i = px * 4;
            rgba[i] = buf[i + 2];
            rgba[i + 1] = buf[i + 1];
            rgba[i + 2] = buf[i];
            rgba[i + 3] = buf[i + 3];
            if buf[i + 3] != 0 {
                has_alpha = true;
            }
        }
        if !has_alpha {
            for px in 0..(w as usize * h as usize) {
                rgba[px * 4 + 3] = 255;
            }
        }

        let img = image::RgbaImage::from_raw(w as u32, h as u32, rgba)?;
        let mut png_bytes: Vec<u8> = Vec::new();
        image::DynamicImage::ImageRgba8(img)
            .write_to(&mut std::io::Cursor::new(&mut png_bytes), image::ImageFormat::Png)
            .ok()?;
        let b64 = base64::engine::general_purpose::STANDARD.encode(&png_bytes);
        Some(format!("data:image/png;base64,{b64}"))
    }
}
#[cfg(not(windows))]
fn extract_icon_png(_icon_source: &str) -> Option<String> {
    None
}

#[tauri::command]
pub fn sys_program_icon(icon_source: String) -> Option<String> {
    extract_icon_png(&icon_source)
}

#[tauri::command]
pub async fn sys_list_installed_programs() -> Result<Vec<InstalledProgram>, String> {
    let script = r#"
$ErrorActionPreference = 'SilentlyContinue'
$paths = @(
  'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*',
  'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*',
  'HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*'
)
Get-ItemProperty $paths | Where-Object { $_.DisplayName -and -not $_.SystemComponent -and $_.UninstallString } |
  Select-Object DisplayName, Publisher, DisplayVersion, InstallLocation, UninstallString |
  Sort-Object DisplayName -Unique | ConvertTo-Json -Compress
"#;
    let out = run_powershell(script).await?;
    let trimmed = out.trim();
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }
    if trimmed.starts_with('{') {
        let one: InstalledProgramPs = serde_json::from_str(trimmed).map_err(|e| format!("Respuesta inesperada: {e}"))?;
        return Ok(vec![one.into()]);
    }
    let list: Vec<InstalledProgramPs> = serde_json::from_str(trimmed).map_err(|e| format!("Respuesta inesperada: {e}"))?;
    Ok(list.into_iter().map(InstalledProgram::from).collect())
}

// Abre el desinstalador TAL CUAL cada programa lo definió -- ni silencioso
// ni forzado, para que el usuario vea y confirme los pasos propios de ese
// instalador (MSI, InstallShield, NSIS, Inno Setup... cada uno es distinto).
#[tauri::command]
pub fn sys_launch_uninstaller(uninstall_string: String) -> Result<(), String> {
    std::process::Command::new("cmd")
        .args(["/C", "start", "", &uninstall_string])
        .spawn()
        .map_err(|e| format!("No se pudo iniciar el desinstalador: {e}"))?;
    Ok(())
}

fn leftover_roots() -> Vec<String> {
    [
        std::env::var("PROGRAMFILES").ok(),
        std::env::var("PROGRAMFILES(X86)").ok(),
        std::env::var("PROGRAMDATA").ok(),
        std::env::var("APPDATA").ok(),
        std::env::var("LOCALAPPDATA").ok(),
    ]
    .into_iter()
    .flatten()
    .collect()
}

#[tauri::command]
pub fn sys_find_leftovers(program_name: String) -> Vec<String> {
    let needle = program_name.trim().to_lowercase();
    if needle.len() < 3 {
        return Vec::new(); // muy corto -- demasiado ruido, no vale la pena
    }
    let mut candidates = Vec::new();
    for base in leftover_roots() {
        if let Ok(entries) = std::fs::read_dir(&base) {
            for e in entries.flatten() {
                if let Ok(name) = e.file_name().into_string() {
                    if name.to_lowercase().contains(&needle) {
                        candidates.push(e.path().to_string_lossy().to_string());
                    }
                }
            }
        }
    }
    candidates
}

#[tauri::command]
pub fn sys_delete_leftover(path: String) -> Result<(), String> {
    let allowed_roots = leftover_roots();
    let path_lower = path.to_lowercase();
    if !allowed_roots.iter().any(|r| path_lower.starts_with(&r.to_lowercase())) {
        return Err("Ruta fuera de las carpetas esperadas -- no se borra por seguridad".to_string());
    }
    let p = std::path::Path::new(&path);
    if p.is_dir() {
        std::fs::remove_dir_all(p).map_err(|e| e.to_string())
    } else {
        std::fs::remove_file(p).map_err(|e| e.to_string())
    }
}

pub fn cleanup_on_exit(app: &AppHandle) {
    #[cfg(windows)]
    {
        magfx::shutdown();
        ddcci::close_all();
    }
    apply_execution_state(false);
    for w in app.webview_windows() {
        if w.0.starts_with("sys-suspend-") {
            let _ = w.1.close();
        }
    }
}
