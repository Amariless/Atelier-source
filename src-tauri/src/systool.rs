// systool.rs: herramienta "Sistema": controles del sistema pensados para
// NO dejar nada permanente atrás -- todo lo que activa esta herramienta
// (filtro de color de pantalla, "mantener despierta la PC", pantallas
// suspendidas) se deshace solo si el proceso de Atelier muere, sin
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
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder};
#[cfg(windows)]
use tokio::process::Command;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x08000000;

#[cfg(windows)]
use crate::console_encoding::decode_console_bytes;

// PowerShell solo existe en Windows: lo que dependa de él queda tras
// #[cfg(windows)].
#[cfg(windows)]
async fn run_powershell(script: &str) -> Result<String, String> {
    let mut cmd = Command::new("powershell");
    cmd.args(["-NoProfile", "-NonInteractive", "-Command", script]);
    cmd.stdout(Stdio::piped());
    cmd.stderr(Stdio::piped());
    cmd.stdin(Stdio::null());
    cmd.creation_flags(CREATE_NO_WINDOW);
    let out = cmd.output().await.map_err(|e| format!("No se pudo ejecutar PowerShell: {e}"))?;
    Ok(decode_console_bytes(&out.stdout))
}

// ── Monitor de recursos ──
// Instancia persistente: sysinfo necesita dos lecturas separadas para calcular
// el uso de CPU.
static SYS: Mutex<Option<sysinfo::System>> = Mutex::new(None);

// ── Acceso desde la bandeja ──
// Pestaña que la ventana debe abrir cuando se pide desde la bandeja; se consulta
// una vez para evitar la carrera con el arranque de la interfaz.
static PENDING_SISTEMA_TAB: Mutex<Option<String>> = Mutex::new(None);

pub fn set_pending_sistema_tab(tab: &str) {
    if let Ok(mut g) = PENDING_SISTEMA_TAB.lock() {
        *g = Some(tab.to_string());
    }
}

#[tauri::command]
pub fn sys_take_pending_tab() -> Option<String> {
    PENDING_SISTEMA_TAB.lock().ok().and_then(|mut g| g.take())
}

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

// En Linux cada subvolumen btrfs (/, /home, /srv…) aparece como un disco aparte
// del mismo tamaño: queda uno, el del montaje más corto. En Windows el nombre es
// la etiqueta del volumen y dos discos distintos pueden compartirla.
fn dedupe_disks(mut disks: Vec<DiskInfo>) -> Vec<DiskInfo> {
    if cfg!(not(windows)) {
        let mut seen = std::collections::HashSet::new();
        disks.sort_by_key(|d| d.mount.len());
        disks.retain(|d| seen.insert((d.name.clone(), d.total_gb.to_bits())));
    }
    disks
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
        // Los montajes de solo lectura de AppImage/Snap (squashfs) siempre están al 100 %
        // y no son discos del usuario. Un AppImage en marcha (este mismo incluido) se
        // monta además con FUSE en una carpeta «.mount_».
        .filter(|d| d.total_space() > 0 && d.file_system().to_string_lossy() != "squashfs")
        .filter(|d| !d.mount_point().file_name().is_some_and(|n| n.to_string_lossy().starts_with(".mount_")))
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
    let disks = dedupe_disks(disks);

    // GPU: no hay ninguna API simple y multi-vendor para "% de uso" --
    // Windows lo expone como contador de rendimiento ("GPU Engine",
    // instancia por proceso+motor), el mismo que usa el Administrador de
    // tareas. Se suma la utilización de las instancias del motor 3D (el
    // que Task Manager muestra como "GPU" por defecto) -- best-effort, se
    // aclara en la UI que es aproximado.
    let (gpu_percent, gpu_name) = gpu_snapshot().await;

    Ok(SysSnapshot { cpu_percent, cpu_name, cpu_cores, mem_used_gb, mem_total_gb, disks, gpu_percent, gpu_name })
}

#[cfg(windows)]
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

// Uso y temperatura de GPUs NVIDIA vía nvidia-smi. Sin ellas se devuelve (None,
// None).
#[cfg(target_os = "macos")]
use crate::macos::gpu_snapshot;

#[cfg(target_os = "linux")]
async fn gpu_snapshot() -> (Option<f32>, Option<String>) {
    let out = crate::hostenv::tokio_command("nvidia-smi")
        .args(["--query-gpu=utilization.gpu,name", "--format=csv,noheader,nounits"])
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .stdin(Stdio::null())
        .output()
        .await;
    let Ok(out) = out else { return (None, None) };
    if !out.status.success() {
        return (None, None);
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let line = text.lines().next().unwrap_or("").trim();
    let mut parts = line.splitn(2, ',');
    let percent = parts.next().and_then(|s| s.trim().parse::<f32>().ok());
    let name = parts.next().map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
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
        // HANDLE guardado como isize porque no es Send/Sync.
        pub handle_raw: isize,
    }

    // id (nombre corto, ej "ddc-0-1") -> handle físico ya abierto.
    static CACHE: Mutex<Option<HashMap<String, CachedMonitor>>> = Mutex::new(None);

    // DDC/CI es un canal I2C lento y frágil: las operaciones se serializan y se
    // reintentan.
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
                    // PHYSICAL_MONITOR es packed: se copia el campo antes de
                    // referenciarlo.
                    let desc_buf: [u16; 128] = pm.szPhysicalMonitorDescription;
                    let desc = String::from_utf16_lossy(&desc_buf).trim_end_matches('\0').to_string();
                    // El nombre del dispositivo (DISPLAY1, 2…) distingue
                    // monitores con la misma descripción.
                    let label = match &dev {
                        Some(d) if !desc.is_empty() => format!("Pantalla {}: {} ({})", mi + 1, desc, d),
                        Some(d) => format!("Pantalla {} ({})", mi + 1, d),
                        None if !desc.is_empty() => format!("Pantalla {}: {}", mi + 1, desc),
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

// ── Brillo en Linux ──
// Brillo en Linux: panel interno por sysfs (/sys/class/backlight) y monitores
// externos por DDC/CI con ddcutil.
#[cfg(target_os = "linux")]
mod linux_brightness {
    use std::process::Stdio;

    /// Los pedidos a ddcutil se serializan: I2C es lento y frágil.
    static DDC_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

    async fn which(bin: &str) -> bool {
        crate::hostenv::on_path(bin).is_some()
    }

    /// Lista las carpetas de /sys/class/backlight -- panel interno de
    /// notebook, casi siempre una sola ("intel_backlight", "amdgpu_bl0",
    /// etc). Lectura de archivos de texto lisos, sin privilegios.
    pub fn list_backlight() -> Vec<(String, String, Option<u32>)> {
        let mut out = Vec::new();
        let Ok(entries) = std::fs::read_dir("/sys/class/backlight") else { return out };
        for entry in entries.flatten() {
            let dir = entry.path();
            let name = entry.file_name().to_string_lossy().to_string();
            let read_u32 = |file: &str| -> Option<u32> {
                std::fs::read_to_string(dir.join(file)).ok()?.trim().parse().ok()
            };
            let (Some(cur), Some(max)) = (read_u32("brightness"), read_u32("max_brightness")) else { continue };
            if max == 0 {
                continue;
            }
            let pct = ((cur as f64 / max as f64) * 100.0).round() as u32;
            out.push((format!("bl-{name}"), "Pantalla del portátil".to_string(), Some(pct)));
        }
        out
    }

    /// Escribe directo el archivo `brightness` -- funciona sin sudo en la
    /// mayoría de las distros de escritorio (incluida CachyOS) porque traen
    /// una regla udev que le da permiso de escritura al grupo `video` sobre
    /// estos archivos. Si falla por permisos, se avisa con un mensaje claro
    /// en vez de un error crudo de sistema de archivos.
    pub fn set_backlight(name: &str, pct: u32) -> Result<(), String> {
        let dir = std::path::Path::new("/sys/class/backlight").join(name);
        let max: u32 = std::fs::read_to_string(dir.join("max_brightness"))
            .map_err(|e| format!("No se pudo leer el brillo máximo: {e}"))?
            .trim()
            .parse()
            .map_err(|_| "Valor de brillo máximo inválido".to_string())?;
        let target = ((pct.min(100) as f64 / 100.0) * max as f64).round() as u32;
        std::fs::write(dir.join("brightness"), target.to_string()).map_err(|e| {
            format!("No se pudo escribir el brillo ({e}) -- puede que tu usuario no esté en el grupo \"video\"")
        })
    }

    /// Un bloque de la salida de `ddcutil detect` (SIN --brief -- el modo
    /// resumido reporta como "Invalid display" monitores que en realidad
    /// responden bien a getvcp/setvcp, ver comentario de sys_list_monitors).
    async fn detect() -> Vec<(String, String)> {
        let out = crate::hostenv::tokio_command("ddcutil")
            .args(["detect"])
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .stdin(Stdio::null())
            .output()
            .await;
        let Ok(out) = out else { return Vec::new() };
        let text = String::from_utf8_lossy(&out.stdout);
        let mut result = Vec::new();
        let mut cur_bus: Option<String> = None;
        let mut cur_model: Option<String> = None;
        for line in text.lines() {
            let t = line.trim();
            if line.starts_with("Display ") || t == "Invalid display" {
                if let (Some(bus), model) = (cur_bus.take(), cur_model.take()) {
                    result.push((bus, model.unwrap_or_else(|| "Monitor externo".to_string())));
                }
                cur_model = None;
            } else if let Some(rest) = t.strip_prefix("I2C bus:") {
                let rest = rest.trim();
                if let Some(n) = rest.rsplit('-').next() {
                    cur_bus = Some(n.to_string());
                }
            } else if let Some(rest) = t.strip_prefix("Model:") {
                cur_model = Some(rest.trim().to_string());
            }
        }
        if let (Some(bus), model) = (cur_bus.take(), cur_model.take()) {
            result.push((bus, model.unwrap_or_else(|| "Monitor externo".to_string())));
        }
        result
    }

    async fn getvcp_10(bus: &str) -> Option<(u32, u32)> {
        for attempt in 0..3 {
            if attempt > 0 {
                tokio::time::sleep(std::time::Duration::from_millis(150)).await;
            }
            let out = crate::hostenv::tokio_command("ddcutil")
                .args(["getvcp", "10", "--brief", "--bus", bus])
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .stdin(Stdio::null())
                .output()
                .await;
            let Ok(out) = out else { continue };
            let text = String::from_utf8_lossy(&out.stdout);
            // Formato --brief: "VCP 10 C <valor actual> <valor máximo>". El "10" del
            // código de función no es el brillo: hay que leer lo que viene tras la "C".
            let words: Vec<&str> = text.split_whitespace().collect();
            if let Some(pos) = words.iter().position(|w| *w == "C") {
                let cur = words.get(pos + 1).and_then(|w| w.parse::<u32>().ok());
                let max = words.get(pos + 2).and_then(|w| w.parse::<u32>().ok());
                if let (Some(cur), Some(max)) = (cur, max) {
                    return Some((cur, max));
                }
            }
        }
        None
    }

    pub async fn list_ddcutil() -> Vec<(String, String, Option<u32>)> {
        if !which("ddcutil").await {
            return Vec::new();
        }
        let _guard = DDC_LOCK.lock().await;
        let mut out = Vec::new();
        for (i, (bus, model)) in detect().await.into_iter().enumerate() {
            let brightness = getvcp_10(&bus).await.map(|(cur, max)| {
                if max == 0 { 0 } else { ((cur as f64 / max as f64) * 100.0).round() as u32 }
            });
            out.push((format!("lddc-{bus}"), format!("Pantalla {}: {}", i + 1, model), brightness));
        }
        out
    }

    pub async fn set_ddcutil(bus: &str, pct: u32) -> Result<(), String> {
        let _guard = DDC_LOCK.lock().await;
        let mut last_err = String::new();
        for attempt in 0..3 {
            if attempt > 0 {
                tokio::time::sleep(std::time::Duration::from_millis(150)).await;
            }
            let status = crate::hostenv::tokio_command("ddcutil")
                .args(["setvcp", "10", &pct.min(100).to_string(), "--bus", bus])
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .stdin(Stdio::null())
                .status()
                .await;
            match status {
                Ok(s) if s.success() => return Ok(()),
                Ok(s) => last_err = format!("ddcutil devolvió código {}", s.code().unwrap_or(-1)),
                Err(e) => last_err = e.to_string(),
            }
        }
        Err(if last_err.is_empty() { "No se pudo cambiar el brillo de este monitor".to_string() } else { last_err })
    }

    /// Apaga el panel por DDC/CI, sin reintentos largos.
    pub async fn set_power(bus: &str, on: bool) {
        let _guard = DDC_LOCK.lock().await;
        let _ = crate::hostenv::tokio_command("ddcutil")
            .args(["setvcp", "d6", if on { "1" } else { "5" }, "--bus", bus, "--noverify"])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .stdin(Stdio::null())
            .status()
            .await;
    }

    /// Solo los buses detectados -- reutilizado por sys_suspend_screens
    /// para el apagado físico de arriba, sin repetir el parseo de
    /// `ddcutil detect`.
    pub async fn detected_buses() -> Vec<String> {
        if !which("ddcutil").await {
            return Vec::new();
        }
        detect().await.into_iter().map(|(bus, _)| bus).collect()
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
    // En macOS el brillo no se puede cambiar desde aquí: la lista queda vacía.
    #[cfg_attr(target_os = "macos", allow(unused_mut))]
    let mut out = Vec::new();

    #[cfg(windows)]
    {
        // DDC/CI bloquea: va a un hilo de bloqueo.
        let entries = tokio::task::spawn_blocking(ddcci::refresh).await.unwrap_or_default();
        for (id, label, current) in entries {
            out.push(MonitorBrightness { id, label, brightness: current });
        }
    }

    #[cfg(windows)]
    {
        // Panel interno (laptop) vía WMI -- aparte de los DDC/CI de arriba
        // porque WMI no dice a qué HMONITOR corresponde, así que se
        // muestra como una entrada propia en vez de tratar de mapearlo a
        // uno de los de arriba.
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
    }

    #[cfg(target_os = "linux")]
    {
        out.extend(
            linux_brightness::list_backlight()
                .into_iter()
                .map(|(id, label, brightness)| MonitorBrightness { id, label, brightness }),
        );
        out.extend(
            linux_brightness::list_ddcutil()
                .await
                .into_iter()
                .map(|(id, label, brightness)| MonitorBrightness { id, label, brightness }),
        );
    }

    out
}

#[tauri::command]
pub async fn sys_set_brightness(id: String, value: u32) -> Result<(), String> {
    let value = value.min(100);

    #[cfg(windows)]
    {
        if id == "wmi-panel" {
            let script = format!(
                "Invoke-CimMethod -Namespace root/wmi -ClassName WmiMonitorBrightnessMethods -MethodName WmiSetBrightness -Arguments @{{Brightness={value}; Timeout=0}} | Out-Null"
            );
            run_powershell(&script).await?;
            return Ok(());
        }
        // Los reintentos duermen el hilo: va a spawn_blocking.
        return tokio::task::spawn_blocking(move || ddcci::set_brightness(&id, value))
            .await
            .map_err(|e| e.to_string())?;
    }
    #[cfg(target_os = "macos")]
    {
        let _ = (id, value);
        Err("En macOS el brillo se ajusta desde el teclado o los Ajustes del Sistema".to_string())
    }
    #[cfg(target_os = "linux")]
    {
        if let Some(name) = id.strip_prefix("bl-") {
            let name = name.to_string();
            return tokio::task::spawn_blocking(move || linux_brightness::set_backlight(&name, value))
                .await
                .map_err(|e| e.to_string())?;
        }
        if let Some(bus) = id.strip_prefix("lddc-") {
            return linux_brightness::set_ddcutil(bus, value).await;
        }
        Err("Monitor desconocido".to_string())
    }
}

// ── Suspender pantallas ──
// Suspender: ventana negra por monitor hasta hacer clic.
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
        let builder = crate::test_window(WebviewWindowBuilder::new(&app, &label, WebviewUrl::App("suspend.html".into())))
            .position(pos.x as f64 / sf, pos.y as f64 / sf)
            .inner_size(size.width as f64 / sf, size.height as f64 / sf)
            .decorations(false)
            .transparent(false)
            .always_on_top(true)
            .skip_taskbar(true)
            .resizable(false)
            .focused(true)
            // Fondo nativo negro: evita un destello blanco.
            .background_color(tauri::window::Color(0, 0, 0, 255))
            .visible(true);
        // En Linux y macOS hace falta pantalla completa real para quedar por
        // encima de los paneles y la barra de menús.
        #[cfg(not(windows))]
        let builder = builder.fullscreen(true);
        let win = builder.build().map_err(|e| format!("No se pudo crear la ventana de suspensión: {e}"))?;
        let _ = win.set_focus();
        labels.push(label);
    }

    if let Ok(mut g) = SUSPEND_WINDOWS.lock() {
        *g = labels;
    }

    // Además se intenta apagar los monitores externos por DDC/CI, sin esperar.
    #[cfg(target_os = "linux")]
    {
        for bus in linux_brightness::detected_buses().await {
            tauri::async_runtime::spawn(async move { linux_brightness::set_power(&bus, false).await });
        }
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
    // Contraparte de arriba -- reenciende lo que se haya apagado por
    // DDC/CI. Si el clic/tecla que cerró la superposición ya despertó el
    // monitor solo (muchos lo hacen con cualquier actividad, sin esperar
    // este comando), esto es un no-op inofensivo.
    #[cfg(target_os = "linux")]
    {
        for bus in linux_brightness::detected_buses().await {
            tauri::async_runtime::spawn(async move { linux_brightness::set_power(&bus, true).await });
        }
    }
    Ok(())
}

// ── Píxeles muertos ──
// Ventana de ruido para reactivar píxeles muertos. Reutiliza start_dragging,
// close_window y toggle_fullscreen, que actúan sobre la ventana que los invoca.
const DEAD_PIXEL_LABEL: &str = "sys-dead-pixel";

// Tiene que ser async: en Windows, crear una ventana desde un comando síncrono
// bloquea el hilo principal (ventana negra que no cierra, bandeja sin responder).
#[tauri::command]
pub async fn sys_open_dead_pixel_fixer(app: AppHandle) -> Result<(), String> {
    // Si ya está abierta (o minimizada), se trae al frente.
    if let Some(w) = app.get_webview_window(DEAD_PIXEL_LABEL) {
        let _ = w.unminimize();
        let _ = w.set_focus();
        return Ok(());
    }
    crate::test_window(WebviewWindowBuilder::new(&app, DEAD_PIXEL_LABEL, WebviewUrl::App("deadpixel.html".into())))
        .title(crate::i18n::tr("Reparador de píxeles"))
        .inner_size(420.0, 320.0)
        .center()
        .decorations(false)
        .always_on_top(true)
        // Visible en la barra de tareas para poder restaurarla tras minimizar.
        .resizable(true)
        .min_inner_size(160.0, 120.0)
        .focused(true)
        .background_color(tauri::window::Color(0, 0, 0, 255))
        .visible(true)
        .build()
        .map_err(|e| format!("No se pudo abrir el reparador de píxeles: {e}"))?;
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

    // Escala de grises invertida.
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

    // La API de Magnification tiene afinidad de hilo: un hilo dedicado la
    // inicializa y recibe las órdenes por un canal.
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
            .name("atelier-magnification".to_string())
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

// Botón de pánico: deshace lo que la herramienta pueda haber dejado activo
// (filtro de color, mantener despierta, pantallas suspendidas, captura en curso)
// sin cerrar la app.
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
        if w.0.starts_with("sys-suspend-") || w.0 == DEAD_PIXEL_LABEL {
            let _ = w.1.close();
        }
    }
    Ok(())
}

// ── Mantener despierta ──
// Mantener despierta: SetThreadExecutionState es un estado del hilo, se deshace
// solo al terminar y hay que reafirmarlo (ver keep_awake_ticker).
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
// Linux y macOS: un proceso del sistema impide la suspensión y el apagado de
// pantalla por inactividad. Al desactivarlo se mata y todo vuelve a la normalidad.
#[cfg(target_os = "linux")]
const INHIBIT: (&str, &[&str]) = (
    "systemd-inhibit",
    &["--what=idle:sleep", "--who=Atelier", "--why=Mantener despierta la PC", "--mode=block", "sleep", "130"],
);
#[cfg(target_os = "macos")]
const INHIBIT: (&str, &[&str]) = ("caffeinate", &["-d", "-i", "-t", "130"]);
#[cfg(not(windows))]
static INHIBITOR: Mutex<Option<std::process::Child>> = Mutex::new(None);

#[cfg(not(windows))]
fn apply_execution_state(awake: bool) {
    let Ok(mut guard) = INHIBITOR.lock() else { return };
    if awake {
        // Cada llamada relanza un inhibidor corto y retira el anterior: si
        // Atelier se cierra de golpe, el bloqueo caduca solo en un par de minutos.
        let fresh = crate::hostenv::std_command(INHIBIT.0)
            .args(INHIBIT.1)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .ok();
        if let Some(mut old) = std::mem::replace(&mut *guard, fresh) {
            let _ = old.kill();
            let _ = old.wait();
        }
    } else if let Some(mut child) = guard.take() {
        let _ = child.kill();
        let _ = child.wait();
    }
}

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

// ── Drivers ──
// Drivers desactualizados mediante la API de Windows Update (COM) a través de
// PowerShell.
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

// Los drivers de Windows Update solo existen en Windows.
#[cfg(not(windows))]
#[tauri::command]
pub async fn sys_search_driver_updates() -> Result<Vec<DriverUpdate>, String> {
    Err("La búsqueda de drivers solo existe en Windows: aquí se actualizan junto con el sistema".to_string())
}

#[cfg(windows)]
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
    // array -- PowerShell hace eso siempre, así que se contempla aquí en vez
    // de forzar "-AsArray" (necesita Windows 10 1809+; sin garantía en
    // todas las instalaciones).
    if trimmed.starts_with('{') {
        let one: DriverUpdatePs = serde_json::from_str(trimmed).map_err(|e| format!("Respuesta inesperada: {e}"))?;
        return Ok(vec![one.into()]);
    }
    let list: Vec<DriverUpdatePs> = serde_json::from_str(trimmed).map_err(|e| format!("Respuesta inesperada: {e}"))?;
    Ok(list.into_iter().map(DriverUpdate::from).collect())
}

// Descarga e instala un driver con la API de Windows Update. La sesión COM no
// sobrevive entre llamadas, así que se vuelve a buscar.
#[cfg(not(windows))]
#[tauri::command]
pub async fn sys_install_driver_update(_update_id: String) -> Result<String, String> {
    Err("Solo existe en Windows".to_string())
}

#[cfg(windows)]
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
        "ERROR:Esto necesita permisos de administrador y Atelier no está corriendo como tal ahora mismo -- ciérrala y vuelve a abrirla con 'Ejecutar como administrador', o usa 'Abrir Windows Update' aquí al lado (Windows pide el permiso él solo)."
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
        "ERROR:No se encontró esa actualización -- puede que ya se haya instalado o que la lista haya cambiado, prueba 'Buscar' de nuevo."
        return
    }}
    if ($target.EulaAccepted -eq $false) {{ $target.AcceptEula() | Out-Null }}
    $toDownload = New-Object -ComObject Microsoft.Update.UpdateColl
    $toDownload.Add($target) | Out-Null
    $downloader = $session.CreateUpdateDownloader()
    $downloader.Updates = $toDownload
    $dlResult = $downloader.Download()
    if ($dlResult.ResultCode -ne 2) {{
        "ERROR:La descarga $(Describe-Result $dlResult.ResultCode) -- prueba 'Abrir Windows Update' en su lugar, ahí Windows maneja la descarga directamente."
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
        "ERROR:La instalación $(Describe-Result $instResult.ResultCode) -- prueba desde Windows Update directamente."
    }}
}} catch {{
    "ERROR:" + $_.Exception.Message + " -- si Atelier no está corriendo como administrador, prueba abrir Windows Update directamente."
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
#[cfg(windows)]
#[tauri::command]
pub fn sys_open_windows_update() -> Result<(), String> {
    std::process::Command::new("cmd")
        .args(["/C", "start", "", "ms-settings:windowsupdate"])
        .spawn()
        .map_err(|e| format!("No se pudo abrir Windows Update: {e}"))?;
    Ok(())
}
#[cfg(not(windows))]
#[tauri::command]
pub fn sys_open_windows_update() -> Result<(), String> {
    Err("Solo existe en Windows".to_string())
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

// Relanza la app como administrador. Fuera de Windows no se replica: ejecutar
// una app gráfica como root es mala práctica.
#[cfg(not(windows))]
#[tauri::command]
pub async fn sys_restart_elevated(_app: AppHandle) -> Result<(), String> {
    Err("Solo existe en Windows".to_string())
}

// La copia elevada recibe el PID de esta para esperarla antes de arrancar: si no,
// el bloqueo de instancia única la cierra en cuanto nace.
#[cfg(windows)]
const RELAUNCH_ARG: &str = "--despues-de=";

#[cfg(windows)]
#[tauri::command]
pub async fn sys_restart_elevated(app: AppHandle) -> Result<(), String> {
    let exe = std::env::current_exe().map_err(|e| format!("No se pudo ubicar el ejecutable: {e}"))?;
    let exe_str = exe.to_string_lossy().replace('\'', "''");
    let pid = std::process::id();
    let script = format!(
        r#"$ErrorActionPreference = 'Stop'; Start-Process -FilePath '{exe_str}' -ArgumentList '{RELAUNCH_ARG}{pid}' -Verb RunAs"#
    );
    let mut cmd = Command::new("powershell");
    cmd.args(["-NoProfile", "-NonInteractive", "-Command", &script]);
    cmd.stdout(Stdio::null());
    cmd.stderr(Stdio::null());
    cmd.stdin(Stdio::null());
    cmd.creation_flags(CREATE_NO_WINDOW);
    let status = cmd.status().await.map_err(|e| format!("No se pudo relanzar: {e}"))?;
    // Si se cancela el aviso de permisos, Start-Process falla y esta instancia
    // sigue como estaba.
    if !status.success() {
        return Err("No se concedió el permiso de administrador".to_string());
    }
    crate::tray::quit_app(&app);
    Ok(())
}

/// Si esta instancia la lanzó "Reabrir como administrador", espera a que la
/// anterior termine de cerrarse. Se llama antes de crear la app.
#[cfg(windows)]
pub fn wait_for_previous_instance() {
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Threading::{OpenProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE};
    let Some(pid) = std::env::args().find_map(|a| a.strip_prefix(RELAUNCH_ARG)?.parse::<u32>().ok()) else { return };
    unsafe {
        // Si ya terminó, OpenProcess falla y no hay nada que esperar.
        if let Ok(handle) = OpenProcess(PROCESS_SYNCHRONIZE, false, pid) {
            WaitForSingleObject(handle, 15_000);
            let _ = CloseHandle(handle);
        }
    }
    // Los procesos de WebView2 de la anterior tardan un instante más en soltar la
    // carpeta de datos.
    std::thread::sleep(std::time::Duration::from_millis(800));
}

// ── Información del sistema ──
// Información del sistema para copiar en un pedido de soporte.
#[tauri::command]
pub async fn sys_specs_text() -> Result<String, String> {
    let snap = sys_snapshot().await?;

    #[cfg(windows)]
    let (model, os_name, os_version) = {
        let script = r#"
$os = Get-CimInstance Win32_OperatingSystem
$cs = Get-CimInstance Win32_ComputerSystem
"$($cs.Manufacturer) $($cs.Model)|$($os.Caption) $($os.OSArchitecture)|$($os.Version)"
"#;
        let out = run_powershell(script).await.unwrap_or_default();
        let line = out.lines().last().unwrap_or("").trim().to_string();
        let mut parts = line.splitn(3, '|');
        (
            parts.next().unwrap_or("").trim().to_string(),
            parts.next().unwrap_or("").trim().to_string(),
            parts.next().unwrap_or("").trim().to_string(),
        )
    };
    #[cfg(target_os = "macos")]
    let (model, os_name, os_version) = crate::macos::system_info();
    // Linux: DMI por sysfs y uname.
    #[cfg(target_os = "linux")]
    let (model, os_name, os_version) = {
        let read_dmi = |file: &str| -> String {
            std::fs::read_to_string(format!("/sys/class/dmi/id/{file}"))
                .map(|s| s.trim().to_string())
                .unwrap_or_default()
        };
        let vendor = read_dmi("sys_vendor");
        let product = read_dmi("product_name");
        let model = [vendor, product].into_iter().filter(|s| !s.is_empty()).collect::<Vec<_>>().join(" ");

        let os_release = std::fs::read_to_string("/etc/os-release").unwrap_or_default();
        let os_name = os_release
            .lines()
            .find_map(|l| l.strip_prefix("PRETTY_NAME="))
            .map(|v| v.trim_matches('"').to_string())
            .unwrap_or_else(|| "Linux".to_string());

        let kernel = crate::hostenv::tokio_command("uname")
            .arg("-r")
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .stdin(Stdio::null())
            .output()
            .await
            .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
            .unwrap_or_default();

        (model, os_name, format!("kernel {kernel}"))
    };
    let model = model.as_str();
    let os_name = os_name.as_str();
    let os_version = os_version.as_str();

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
//  Limpieza al cerrar Atelier -- garantiza que nada de esto quede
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
    // KB/s de lectura y escritura desde la lectura anterior; None en la primera
    // o si el proceso está protegido.
    pub disk_kbps: Option<f64>,
    pub suspicious: bool,
    pub suspicious_reason: Option<String>,
    pub is_system: bool,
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
    ("dwm.exe", &["\\windows\\system32", "\\windows\\syswow64"]),
    ("ctfmon.exe", &["\\windows\\system32", "\\windows\\syswow64"]),
    ("conhost.exe", &["\\windows\\system32"]),
    ("runtimebroker.exe", &["\\windows\\system32"]),
    ("searchindexer.exe", &["\\windows\\system32"]),
];

// Distancia de edición; intercambiar dos letras vecinas ("scvhost") cuenta como
// un solo cambio.
fn edit_distance(a: &str, b: &str) -> usize {
    let a: Vec<char> = a.chars().collect();
    let b: Vec<char> = b.chars().collect();
    let mut dp = vec![vec![0usize; b.len() + 1]; a.len() + 1];
    for (i, row) in dp.iter_mut().enumerate() { row[0] = i; }
    for j in 0..=b.len() { dp[0][j] = j; }
    for i in 1..=a.len() {
        for j in 1..=b.len() {
            let cost = if a[i - 1] == b[j - 1] { 0 } else { 1 };
            dp[i][j] = (dp[i - 1][j] + 1).min(dp[i][j - 1] + 1).min(dp[i - 1][j - 1] + cost);
            if i > 1 && j > 1 && a[i - 1] == b[j - 2] && a[i - 2] == b[j - 1] {
                dp[i][j] = dp[i][j].min(dp[i - 2][j - 2] + 1);
            }
        }
    }
    dp[a.len()][b.len()]
}

/// Señales de que un proceso de Windows se hace pasar por uno del sistema: se
/// llama igual pero corre desde otra carpeta, o su nombre difiere en un solo
/// cambio. Sin ruta (proceso protegido) no hay nada que comprobar.
fn check_suspicious(name: &str, path: &Option<String>) -> Option<String> {
    let lower_name = name.to_lowercase();
    let lower_path = path.as_ref()?.to_lowercase();
    if let Some((_, allowed)) = KNOWN_SYSTEM_PROCESSES.iter().find(|(n, _)| *n == lower_name) {
        if allowed.iter().any(|frag| lower_path.contains(frag)) {
            return None;
        }
        return Some(format!("Se llama \"{name}\" pero corre desde una carpeta inusual: {}", path.as_deref().unwrap_or_default()));
    }
    // Las carpetas del sistema y de programas piden permisos de administrador
    // para escribir: lo que vive ahí no es un imitador.
    if [":\\windows\\", ":\\program files"].iter().any(|dir| lower_path.contains(dir)) {
        return None;
    }
    KNOWN_SYSTEM_PROCESSES
        .iter()
        .find(|(known, _)| edit_distance(&lower_name, known) == 1)
        .map(|(known, _)| format!("El nombre se parece mucho a \"{known}\" pero no es exactamente igual"))
}

// Heurística de «proceso del sistema», distinta en cada plataforma.
#[cfg(windows)]
fn is_system_process(_pid: u32, name: &str, path: &Option<String>) -> bool {
    let lower_name = name.to_lowercase();
    if KNOWN_SYSTEM_PROCESSES.iter().any(|(n, _)| *n == lower_name) {
        return true;
    }
    match path {
        Some(p) => {
            let lp = p.to_lowercase();
            lp.starts_with("c:\\windows\\") || lp.contains("\\windows\\system32") || lp.contains("\\windows\\syswow64")
        }
        None => false,
    }
}

#[cfg(target_os = "linux")]
fn read_proc_uid(pid_segment: &str) -> Option<u32> {
    let status = std::fs::read_to_string(format!("/proc/{pid_segment}/status")).ok()?;
    for line in status.lines() {
        if let Some(rest) = line.strip_prefix("Uid:") {
            // "Uid:\treal\tefectivo\tguardado\tfs" -- el real alcanza aquí.
            return rest.split_whitespace().next()?.parse().ok();
        }
    }
    None
}

#[cfg(target_os = "macos")]
fn is_system_process(_pid: u32, _name: &str, path: &Option<String>) -> bool {
    crate::macos::is_system_path(path.as_deref())
}

#[cfg(target_os = "linux")]
fn is_system_process(pid: u32, _name: &str, path: &Option<String>) -> bool {
    static MY_UID: once_cell::sync::Lazy<Option<u32>> = once_cell::sync::Lazy::new(|| read_proc_uid("self"));
    if let Some(my_uid) = *MY_UID {
        if let Some(uid) = read_proc_uid(&pid.to_string()) {
            return uid != my_uid;
        }
    }
    match path {
        None => true, // sin ejecutable resoluble -- típico de un thread de kernel
        Some(p) => {
            p.starts_with("/usr/lib") || p.starts_with("/usr/libexec") || p.starts_with("/lib")
                || p.starts_with("/usr/sbin") || p.starts_with("/sbin")
        }
    }
}

// sysinfo da 100% por núcleo; se divide por el número de núcleos, como el
// Administrador de tareas.
static PROC_CPU_COUNT: once_cell::sync::Lazy<f32> =
    once_cell::sync::Lazy::new(|| sysinfo::System::new_all().cpus().len().max(1) as f32);

// En Linux sysinfo lista también cada hilo como si fuera un proceso, repitiendo
// la memoria del proceso al que pertenece.
fn is_thread(process: &sysinfo::Process) -> bool {
    process.thread_kind() == Some(sysinfo::ThreadKind::Userland)
}

// Fuera del hilo de la ventana: recorrer todos los procesos la trabaría.
#[tauri::command]
pub async fn sys_list_processes() -> Vec<ProcInfo> {
    tauri::async_runtime::spawn_blocking(list_processes).await.unwrap_or_default()
}

fn list_processes() -> Vec<ProcInfo> {
    let mut guard = match PROC_SYS.lock() {
        Ok(g) => g,
        Err(_) => return Vec::new(),
    };
    let sys = guard.get_or_insert_with(sysinfo::System::new_all);
    // Los bytes de disco solo salen de aquí en macOS; en los demás se leen aparte
    // (disk_kbps) y pedirlos de más es una lectura por cada hilo del equipo.
    let kind = sysinfo::ProcessRefreshKind::new().with_memory().with_cpu().with_exe(sysinfo::UpdateKind::OnlyIfNotSet);
    let kind = if cfg!(target_os = "macos") { kind.with_disk_usage() } else { kind };
    sys.refresh_processes_specifics(sysinfo::ProcessesToUpdate::All, true, kind);
    let cpu_count = *PROC_CPU_COUNT;

    let mut out: Vec<ProcInfo> = sys
        .processes()
        .iter()
        .filter(|(_, p)| !is_thread(p))
        .map(|(pid, p)| {
            let name = p.name().to_string_lossy().to_string();
            let pid_u32 = pid.as_u32();
            let path = p.exe()
                .map(|p| p.to_string_lossy().to_string())
                .or_else(|| query_full_image_path(pid_u32));
            let suspicious_reason = if cfg!(windows) { check_suspicious(&name, &path) } else { None };
            let is_system = is_system_process(pid_u32, &name, &path);
            ProcInfo {
                pid: pid_u32,
                name,
                path,
                cpu_percent: p.cpu_usage() / cpu_count,
                mem_mb: p.memory() as f64 / 1024.0 / 1024.0,
                disk_kbps: disk_kbps(pid_u32, p),
                suspicious: suspicious_reason.is_some(),
                suspicious_reason,
                is_system,
            }
        })
        .collect();
    out.sort_by(|a, b| b.cpu_percent.partial_cmp(&a.cpu_percent).unwrap_or(std::cmp::Ordering::Equal));

    forget_dead_pids(&out.iter().map(|p| p.pid).collect());

    out
}

// Descarta las lecturas de disco de los PID que ya no existen.
fn forget_dead_pids(alive: &std::collections::HashSet<u32>) {
    if let Ok(mut prev) = IO_PREV.lock() {
        prev.retain(|pid, _| alive.contains(pid));
    }
}

/// KB/s de disco sumando todos los procesos, para la gráfica de Recursos, sin
/// armar la lista completa. Los procesos protegidos no cuentan: es un mínimo.
#[tauri::command]
pub async fn sys_disk_activity() -> f64 {
    tauri::async_runtime::spawn_blocking(disk_activity).await.unwrap_or(0.0)
}

// En Linux basta con /proc: recorrerlo con sysinfo leía además cada hilo.
#[cfg(target_os = "linux")]
fn disk_activity() -> f64 {
    let mut alive = std::collections::HashSet::new();
    let total = linux_pids()
        .filter_map(|pid| {
            alive.insert(pid);
            process_io_bytes_linux(pid).and_then(|bytes| disk_rate(pid, bytes))
        })
        .sum();
    forget_dead_pids(&alive);
    total
}

/// Procesos (no hilos): las carpetas numéricas de /proc.
#[cfg(target_os = "linux")]
fn linux_pids() -> impl Iterator<Item = u32> {
    std::fs::read_dir("/proc").into_iter().flatten().filter_map(|e| e.ok()?.file_name().to_str()?.parse().ok())
}

#[cfg(not(target_os = "linux"))]
fn disk_activity() -> f64 {
    let Ok(mut guard) = SYS.lock() else { return 0.0 };
    let sys = guard.get_or_insert_with(sysinfo::System::new_all);
    // Solo macOS saca los bytes de sysinfo; Windows los lee aparte.
    let kind = sysinfo::ProcessRefreshKind::new();
    let kind = if cfg!(target_os = "macos") { kind.with_disk_usage() } else { kind };
    sys.refresh_processes_specifics(sysinfo::ProcessesToUpdate::All, true, kind);
    let mut alive = std::collections::HashSet::new();
    let total = sys
        .processes()
        .iter()
        .filter(|(_, p)| !is_thread(p))
        .filter_map(|(pid, p)| {
            alive.insert(pid.as_u32());
            disk_kbps(pid.as_u32(), p)
        })
        .sum();
    forget_dead_pids(&alive);
    total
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

// sysinfo::Process::exe() suele devolver None en Windows porque pide más
// permisos de los necesarios; este respaldo usa el acceso limitado.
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
fn process_io_bytes(pid: u32, _process: &sysinfo::Process) -> Option<u64> {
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
// read_bytes y write_bytes son E/S real a disco.
#[cfg(target_os = "macos")]
fn process_io_bytes(_pid: u32, process: &sysinfo::Process) -> Option<u64> {
    let usage = process.disk_usage();
    Some(usage.total_read_bytes + usage.total_written_bytes)
}
#[cfg(target_os = "linux")]
fn process_io_bytes(pid: u32, _process: &sysinfo::Process) -> Option<u64> {
    process_io_bytes_linux(pid)
}
#[cfg(target_os = "linux")]
fn process_io_bytes_linux(pid: u32) -> Option<u64> {
    let text = std::fs::read_to_string(format!("/proc/{pid}/io")).ok()?;
    let mut read_bytes = 0u64;
    let mut write_bytes = 0u64;
    for line in text.lines() {
        if let Some(v) = line.strip_prefix("read_bytes:") {
            read_bytes = v.trim().parse().unwrap_or(0);
        } else if let Some(v) = line.strip_prefix("write_bytes:") {
            write_bytes = v.trim().parse().unwrap_or(0);
        }
    }
    Some(read_bytes + write_bytes)
}

fn disk_kbps(pid: u32, process: &sysinfo::Process) -> Option<f64> {
    disk_rate(pid, process_io_bytes(pid, process)?)
}

/// KB/s desde la lectura anterior de ese proceso; None en la primera.
fn disk_rate(pid: u32, now_bytes: u64) -> Option<f64> {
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
#[cfg(windows)]
#[derive(Deserialize)]
struct GpuProcEntry {
    #[serde(rename = "Pid")]
    pid: u32,
    #[serde(rename = "Percent")]
    percent: f32,
}

// Uso de GPU por proceso con nvidia-smi pmon (una sola muestra). Sin NVIDIA
// devuelve un mapa vacío.
#[cfg(not(windows))]
#[tauri::command]
pub async fn sys_gpu_per_process() -> std::collections::HashMap<u32, f32> {
    let mut map = std::collections::HashMap::new();
    let out = crate::hostenv::tokio_command("nvidia-smi")
        .args(["pmon", "-c", "1", "-s", "u"])
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .stdin(Stdio::null())
        .output()
        .await;
    let Ok(out) = out else { return map };
    if !out.status.success() {
        return map;
    }
    let text = String::from_utf8_lossy(&out.stdout);
    for line in text.lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue; // encabezados/comentarios -- "# gpu pid type sm mem enc dec command"
        }
        let cols: Vec<&str> = line.split_whitespace().collect();
        if cols.len() < 4 {
            continue;
        }
        let Ok(pid) = cols[1].parse::<u32>() else { continue };
        // "sm" viene como "-" en un proceso sin actividad medible en esa
        // muestra puntual -- no parsea como número, se saltea solo (no
        // inserta 0% engañoso, simplemente no hay dato para ese PID).
        let Ok(sm) = cols[3].parse::<f32>() else { continue };
        map.insert(pid, sm);
    }
    map
}

#[cfg(windows)]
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

#[cfg(windows)]
#[tauri::command]
pub fn sys_open_file_location(path: String) -> Result<(), String> {
    std::process::Command::new("explorer")
        .arg(format!("/select,{path}"))
        .spawn()
        .map_err(|e| format!("No se pudo abrir el explorador: {e}"))?;
    Ok(())
}

// FileManager1 (D-Bus) resalta el archivo; si no está disponible, xdg-open abre
// la carpeta.
#[cfg(target_os = "macos")]
#[tauri::command]
pub fn sys_open_file_location(path: String) -> Result<(), String> {
    crate::macos::reveal(&path)
}

#[cfg(target_os = "linux")]
#[tauri::command]
pub fn sys_open_file_location(path: String) -> Result<(), String> {
    let uri = format!("file://{path}");
    // --print-reply hace que dbus-send de verdad ESPERE la respuesta del
    // método (y refleje un error en el código de salida si el servicio no
    // existe) -- sin esto, dbus-send devuelve éxito con solo haber podido
    // ENVIAR el mensaje, sin importar si algo del otro lado lo atendió.
    let via_dbus = crate::hostenv::std_command("dbus-send")
        .args([
            "--session",
            "--print-reply",
            "--dest=org.freedesktop.FileManager1",
            "/org/freedesktop/FileManager1",
            "org.freedesktop.FileManager1.ShowItems",
            &format!("array:string:{uri}"),
            "string:",
        ])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false);
    if via_dbus {
        return Ok(());
    }
    let parent = std::path::Path::new(&path)
        .parent()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or(path);
    crate::user_tools::xdg_open(&parent).map_err(|e| format!("No se pudo abrir la carpeta: {e}"))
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
    #[cfg(windows)]
    {
        if let Ok(t) = std::env::var("TEMP") {
            dirs.push(std::path::PathBuf::from(t));
        }
        if let Ok(w) = std::env::var("WINDIR") {
            dirs.push(std::path::PathBuf::from(w).join("Temp"));
        }
    }
    // Fuera de Windows solo se limpia la carpeta de caché del usuario: borrar
    // otras carpetas temporales con apps abiertas es arriesgado.
    #[cfg(not(windows))]
    {
        if let Some(cache) = dirs::cache_dir() {
            dirs.push(cache);
        }
    }
    dirs
}

// Los enlaces simbólicos se saltan: apuntan fuera de la carpeta que se limpia.
fn scan_dir_size(dir: &std::path::Path) -> (u64, usize) {
    let mut total = 0u64;
    let mut count = 0usize;
    if let Ok(entries) = std::fs::read_dir(dir) {
        for e in entries.flatten() {
            let Ok(kind) = e.file_type() else { continue };
            if kind.is_dir() {
                let (t, c) = scan_dir_size(&e.path());
                total += t;
                count += c;
            } else if let Some(meta) = e.metadata().ok().filter(|_| kind.is_file()) {
                total += meta.len();
                count += 1;
            }
        }
    }
    (total, count)
}

#[derive(Serialize, Clone, Copy, Default, PartialEq, Debug)]
pub struct CleanStats {
    pub freed_bytes: u64,
    pub removed: usize,
    // En uso por otro programa o sin permiso para borrarlos.
    pub skipped: usize,
}

fn clean_dir(dir: &std::path::Path, stats: &mut CleanStats, progress: &mut dyn FnMut(&CleanStats)) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for e in entries.flatten() {
        let Ok(kind) = e.file_type() else { continue };
        let p = e.path();
        if kind.is_dir() {
            clean_dir(&p, stats, progress);
            let _ = std::fs::remove_dir(&p); // solo si quedó vacía
        } else if let Some(meta) = e.metadata().ok().filter(|_| kind.is_file()) {
            if std::fs::remove_file(&p).is_ok() {
                stats.freed_bytes += meta.len();
                stats.removed += 1;
            } else {
                stats.skipped += 1;
            }
            progress(stats);
        }
    }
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

/// Borra los temporales; mientras avanza emite "sys-temp-progress".
#[tauri::command]
pub async fn sys_clean_temp(app: AppHandle) -> Result<CleanStats, String> {
    let dirs = temp_dirs();
    tokio::task::spawn_blocking(move || {
        let mut stats = CleanStats::default();
        let mut last = std::time::Instant::now();
        let mut progress = |s: &CleanStats| {
            if last.elapsed().as_millis() >= 120 {
                last = std::time::Instant::now();
                let _ = app.emit("sys-temp-progress", s);
            }
        };
        for d in dirs {
            clean_dir(&d, &mut stats, &mut progress);
        }
        stats
    })
    .await
    .map_err(|e| e.to_string())
}

// Apps al iniciar Windows. Deshabilitar no usa StartupApproved (sin documentar):
// se renombra el valor de registro o se mueve el acceso directo a una carpeta
// propia, de forma reversible.
#[cfg(windows)]
const STARTUP_DISABLED_PREFIX: &str = "AlejoToolsDisabled_";
const STARTUP_DISABLED_FOLDER: &str = "Deshabilitado (Alejo Tools)";

fn disabled_startup_dir(app: &AppHandle) -> Option<std::path::PathBuf> {
    app.path().app_config_dir().ok().map(|d| d.join(STARTUP_DISABLED_FOLDER))
}

/// Mueve a su ubicación correcta los accesos directos deshabilitados que
/// versiones anteriores dejaron dentro de la carpeta de Inicio (Windows los abría
/// en cada sesión).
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

// Dos structs: serde aplica rename al leer y al escribir; uno lee las mayúsculas
// de PowerShell y otro habla con el frontend.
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
    // Pista para pedir el ícono aparte (sys_program_icon).
    pub icon_source: Option<String>,
}

/// El "Command" de una entrada de inicio de Windows puede venir entre
/// comillas (con espacios en la ruta) o sin ellas -- se queda con el
/// primer token real, el ejecutable en sí, dejando afuera cualquier
/// argumento que lo acompañe.
fn extract_exe_from_command(command: &str) -> Option<String> {
    let trimmed = command.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Some(rest) = trimmed.strip_prefix('"') {
        let end = rest.find('"')?;
        return Some(rest[..end].to_string());
    }
    trimmed.split_whitespace().next().map(|s| s.to_string())
}

impl From<StartupAppPs> for StartupApp {
    fn from(p: StartupAppPs) -> Self {
        let icon_source = extract_exe_from_command(&p.command);
        StartupApp { id: p.id, name: p.name, command: p.command, enabled: p.enabled, source: p.source, icon_source }
    }
}

// ══════════════════════════════════════════════════════════════════════════
//  Apps de inicio en Linux -- estándar freedesktop.org "Desktop Application
//  Autostart Specification": .desktop en /etc/xdg/autostart (del sistema,
//  instalados por paquetes) y ~/.config/autostart (del usuario) -- un
//  archivo del usuario con el MISMO nombre de archivo que uno del sistema
//  lo "tapa" (mismo criterio que usa KDE/GNOME/XFCE para dejar deshabilitar
//  una entrada del sistema sin tocar el paquete que la instaló: se crea una
//  copia en la carpeta del usuario con Hidden=true).
// ══════════════════════════════════════════════════════════════════════════
#[cfg(target_os = "linux")]
mod linux_autostart {
    use std::collections::HashMap;
    use std::path::PathBuf;

    fn system_dir() -> PathBuf {
        PathBuf::from("/etc/xdg/autostart")
    }

    fn user_dir() -> Option<PathBuf> {
        dirs::config_dir().map(|d| d.join("autostart"))
    }

    /// Parseo mínimo de .desktop -- alcanza y sobra para autostart (un solo
    /// grupo [Desktop Entry] en la enorme mayoría de estos archivos, a
    /// diferencia de un .desktop de menú de aplicaciones "completo").
    fn parse(path: &std::path::Path) -> Option<HashMap<String, String>> {
        let text = std::fs::read_to_string(path).ok()?;
        let mut map = HashMap::new();
        for line in text.lines() {
            let line = line.trim();
            if line.is_empty() || line.starts_with('#') || line.starts_with('[') {
                continue;
            }
            if let Some((k, v)) = line.split_once('=') {
                map.entry(k.trim().to_string()).or_insert_with(|| v.trim().to_string());
            }
        }
        Some(map)
    }

    fn is_enabled(fields: &HashMap<String, String>) -> bool {
        let hidden = fields.get("Hidden").map(|v| v == "true").unwrap_or(false);
        let gnome_disabled = fields.get("X-GNOME-Autostart-enabled").map(|v| v == "false").unwrap_or(false);
        !hidden && !gnome_disabled
    }

    pub fn list() -> Vec<super::StartupApp> {
        let mut by_basename: std::collections::BTreeMap<String, (PathBuf, HashMap<String, String>)> = Default::default();

        if let Ok(entries) = std::fs::read_dir(system_dir()) {
            for e in entries.flatten() {
                let path = e.path();
                if path.extension().and_then(|s| s.to_str()) != Some("desktop") {
                    continue;
                }
                if let Some(fields) = parse(&path) {
                    if let Some(basename) = path.file_name().map(|n| n.to_string_lossy().to_string()) {
                        by_basename.insert(basename, (path, fields));
                    }
                }
            }
        }
        // Los del usuario TAPAN a los del sistema con el mismo nombre de
        // archivo -- se procesan después, a propósito, para pisar la
        // entrada si corresponde.
        if let Some(dir) = user_dir() {
            if let Ok(entries) = std::fs::read_dir(&dir) {
                for e in entries.flatten() {
                    let path = e.path();
                    if path.extension().and_then(|s| s.to_str()) != Some("desktop") {
                        continue;
                    }
                    if let Some(fields) = parse(&path) {
                        if let Some(basename) = path.file_name().map(|n| n.to_string_lossy().to_string()) {
                            by_basename.insert(basename, (path, fields));
                        }
                    }
                }
            }
        }

        by_basename
            .into_iter()
            .map(|(basename, (path, fields))| {
                let name = fields.get("Name").cloned().unwrap_or_else(|| {
                    basename.trim_end_matches(".desktop").to_string()
                });
                super::StartupApp {
                    id: format!("desktop|{basename}"),
                    name,
                    command: fields.get("Exec").cloned().unwrap_or_default(),
                    enabled: is_enabled(&fields),
                    source: if path.starts_with(system_dir()) { "Sistema".to_string() } else { "Usuario".to_string() },
                    icon_source: fields.get("Icon").cloned(),
                }
            })
            .collect()
    }

    /// Habilitar/deshabilitar SIEMPRE termina escribiendo (o borrando) el
    /// archivo del usuario -- nunca se toca /etc/xdg/autostart, que
    /// pertenece a paquetes del sistema y se sobreescribiría en la próxima
    /// actualización de ese paquete de todos modos.
    pub fn set_enabled(basename: &str, enabled: bool) -> Result<(), String> {
        let Some(dir) = user_dir() else { return Err("No se pudo resolver ~/.config/autostart".to_string()) };
        let user_path = dir.join(basename);

        let mut fields = if user_path.exists() {
            parse(&user_path).ok_or_else(|| "No se pudo leer el archivo de inicio".to_string())?
        } else {
            let sys_path = system_dir().join(basename);
            parse(&sys_path).ok_or_else(|| "No se encontró esa entrada de inicio".to_string())?
        };

        fields.insert("Hidden".to_string(), (!enabled).to_string());
        fields.remove("X-GNOME-Autostart-enabled"); // Hidden solo alcanza y evita pisarse con esto

        std::fs::create_dir_all(&dir).map_err(|e| format!("No se pudo crear ~/.config/autostart: {e}"))?;
        let mut out = String::from("[Desktop Entry]\n");
        for (k, v) in &fields {
            out.push_str(&format!("{k}={v}\n"));
        }
        std::fs::write(&user_path, out).map_err(|e| format!("No se pudo guardar: {e}"))
    }
}

#[cfg(target_os = "macos")]
#[tauri::command]
pub async fn sys_list_startup_apps(_app: AppHandle) -> Result<Vec<StartupApp>, String> {
    tokio::task::spawn_blocking(crate::macos::startup_apps).await.map_err(|e| e.to_string())
}

#[cfg(target_os = "macos")]
#[tauri::command]
pub async fn sys_set_startup_app_enabled(_app: AppHandle, id: String, enabled: bool) -> Result<(), String> {
    crate::macos::set_startup_enabled(&id, enabled)
}

#[cfg(target_os = "linux")]
#[tauri::command]
pub async fn sys_list_startup_apps(_app: AppHandle) -> Result<Vec<StartupApp>, String> {
    Ok(linux_autostart::list())
}

#[cfg(target_os = "linux")]
#[tauri::command]
pub async fn sys_set_startup_app_enabled(_app: AppHandle, id: String, enabled: bool) -> Result<(), String> {
    let basename = id.strip_prefix("desktop|").ok_or_else(|| "Id de inicio inválido".to_string())?;
    linux_autostart::set_enabled(basename, enabled)
}

#[cfg(windows)]
#[tauri::command]
pub async fn sys_list_startup_apps(app: AppHandle) -> Result<Vec<StartupApp>, String> {
    // Fuentes: claves Run de 64 y 32 bits, carpetas de Inicio y tareas
    // programadas de inicio de sesión fuera de \Microsoft\Windows\.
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
        // Ruta absoluta, fuera de las carpetas que Windows recorre al iniciar
        // sesión.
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

#[cfg(windows)]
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
            let disabled_folder = disabled_startup_dir(&app)
                .map(|p| p.to_string_lossy().replace('\'', "''"))
                .ok_or_else(|| "No se pudo resolver la carpeta de datos de Atelier".to_string())?;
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
#[derive(Serialize, Clone)]
pub struct HealthItem {
    pub label: String,
    pub status: String, // "ok" | "warn" | "bad"
    pub detail: String,
    // Sección de Sistema que atiende este chequeo.
    pub category: String, // "recursos" | "impulsar" | "procesos"
    // Nombre de ícono del set de la interfaz.
    pub icon: &'static str,
}

#[cfg(target_os = "macos")]
use crate::macos::battery_health_check;

// Batería desde /sys/class/power_supply: carga y salud estimada si el driver
// expone los contadores.
#[cfg(target_os = "linux")]
fn battery_health_check() -> Option<HealthItem> {
    let base = std::path::Path::new("/sys/class/power_supply");
    let entries = std::fs::read_dir(base).ok()?;
    for e in entries.flatten() {
        let name = e.file_name().to_string_lossy().to_string();
        if !name.starts_with("BAT") {
            continue;
        }
        let dir = e.path();
        let read_num = |file: &str| -> Option<f64> { std::fs::read_to_string(dir.join(file)).ok()?.trim().parse().ok() };
        let capacity = read_num("capacity"); // 0-100
        let status = std::fs::read_to_string(dir.join("status")).ok().map(|s| s.trim().to_string());
        let health_pct = read_num("energy_full")
            .zip(read_num("energy_full_design"))
            .or_else(|| read_num("charge_full").zip(read_num("charge_full_design")))
            .filter(|(_, design)| *design > 0.0)
            .map(|(full, design)| (full / design * 100.0).min(100.0));

        if let Some(item) = battery_item(capacity, status.filter(|s| !s.is_empty() && s != "Unknown"), health_pct) {
            return Some(item);
        }
    }
    None
}

/// Resumen de la batería a partir de lo que cada sistema sepa de ella.
#[cfg(not(windows))]
pub(crate) fn battery_item(capacity: Option<f64>, state: Option<String>, health_pct: Option<f64>) -> Option<HealthItem> {
    let mut parts = Vec::new();
    if let Some(c) = capacity {
        parts.push(format!("{c:.0}% de carga"));
    }
    parts.extend(state);
    if let Some(h) = health_pct {
        parts.push(format!("{h:.0}% de salud"));
    }
    if parts.is_empty() {
        return None;
    }
    let status = match (capacity, health_pct) {
        (Some(c), _) if c <= 15.0 => "warn",
        (_, Some(h)) if h < 60.0 => "warn",
        _ => "ok",
    };
    Some(HealthItem {
        label: "Batería".to_string(),
        status: status.to_string(),
        detail: parts.join(" · "),
        category: "recursos".to_string(),
        icon: "battery",
    })
}

/// Cada chequeo se emite como "sys-health-item" apenas termina.
#[tauri::command]
pub async fn sys_health_check(app: AppHandle) -> Vec<HealthItem> {
    let mut items = Vec::new();
    let mut push = |item: HealthItem| {
        let _ = app.emit("sys-health-item", &item);
        items.push(item);
    };

    if let Ok(snap) = sys_snapshot().await {
        for d in &snap.disks {
            let pct = if d.total_gb > 0.0 { d.used_gb / d.total_gb * 100.0 } else { 0.0 };
            let status = if pct >= 95.0 { "bad" } else if pct >= 85.0 { "warn" } else { "ok" };
            let label = d.mount.trim_end_matches('\\').to_string();
            push(HealthItem {
                label: format!("Espacio en {label}"),
                status: status.to_string(),
                detail: format!("{:.0}% usado -- {:.0} GB libres", pct, d.total_gb - d.used_gb),
                category: "recursos".to_string(),
                icon: "disk",
            });
        }
        let mem_pct = if snap.mem_total_gb > 0.0 { snap.mem_used_gb / snap.mem_total_gb * 100.0 } else { 0.0 };
        push(HealthItem {
            label: "Memoria RAM".to_string(),
            status: (if mem_pct >= 90.0 { "warn" } else { "ok" }).to_string(),
            detail: format!("{mem_pct:.0}% en uso"),
            category: "recursos".to_string(),
            icon: "cpu",
        });
    }

    // Sin swap configurada no se informa.
    {
        let mut guard = SYS.lock().ok();
        if let Some(guard) = guard.as_mut() {
            let sys = guard.get_or_insert_with(sysinfo::System::new_all);
            sys.refresh_memory();
            let total_swap = sys.total_swap();
            if total_swap > 0 {
                const GB: f64 = 1024.0 * 1024.0 * 1024.0;
                let used_gb = sys.used_swap() as f64 / GB;
                let total_gb = total_swap as f64 / GB;
                let pct = used_gb / total_gb * 100.0;
                push(HealthItem {
                    label: "Memoria de intercambio (swap)".to_string(),
                    status: (if pct >= 80.0 { "warn" } else { "ok" }).to_string(),
                    detail: format!("{pct:.0}% usado ({used_gb:.1} de {total_gb:.1} GB)"),
                    category: "recursos".to_string(),
                    icon: "layers",
                });
            }
        }
    }

    {
        let components = sysinfo::Components::new_with_refreshed_list();
        let hottest = components
            .iter()
            .filter(|c| {
                let l = c.label().to_lowercase();
                l.contains("cpu") || l.contains("core") || l.contains("package") || l.contains("tctl") || l.contains("tdie")
            })
            .filter(|c| !c.temperature().is_nan())
            .max_by(|a, b| a.temperature().partial_cmp(&b.temperature()).unwrap_or(std::cmp::Ordering::Equal));
        if let Some(c) = hottest {
            let t = c.temperature();
            let status = if t >= 90.0 { "bad" } else if t >= 80.0 { "warn" } else { "ok" };
            push(HealthItem {
                label: "Temperatura de CPU".to_string(),
                status: status.to_string(),
                detail: format!("{t:.0}°C ({})", c.label()),
                category: "recursos".to_string(),
                icon: "thermo",
            });
        }
    }

    {
        let uptime_days = sysinfo::System::uptime() as f64 / 86400.0;
        push(HealthItem {
            label: "Tiempo encendido".to_string(),
            status: (if uptime_days >= 14.0 { "warn" } else { "ok" }).to_string(),
            detail: if uptime_days >= 1.0 {
                format!("{uptime_days:.0} días -- {}", if uptime_days >= 14.0 { "un reinicio de vez en cuando no viene mal" } else { "todo en orden" })
            } else {
                format!("{:.0} horas", sysinfo::System::uptime() as f64 / 3600.0)
            },
            category: "recursos".to_string(),
            icon: "clock",
        });
    }

    #[cfg(not(windows))]
    if let Some(item) = battery_health_check() {
        push(item);
    }

    let temp = sys_scan_temp().await;
    push(HealthItem {
        label: "Archivos temporales".to_string(),
        status: (if temp.total_mb >= 2000.0 { "warn" } else { "ok" }).to_string(),
        detail: format!("{:.0} MB en {} archivos", temp.total_mb, temp.file_count),
        category: "impulsar".to_string(),
        icon: "trash",
    });

    if let Ok(apps) = sys_list_startup_apps(app.clone()).await {
        let enabled_count = apps.iter().filter(|a| a.enabled).count();
        push(HealthItem {
            label: "Apps al iniciar el sistema".to_string(),
            status: (if enabled_count >= 12 { "warn" } else { "ok" }).to_string(),
            detail: format!("{enabled_count} activas"),
            category: "impulsar".to_string(),
            icon: "zap",
        });
    }

    // La comprobación de imitadores solo aplica a Windows.
    if cfg!(windows) {
        let procs = sys_list_processes().await;
        let suspicious_count = procs.iter().filter(|p| p.suspicious).count();
        push(HealthItem {
            label: "Procesos sospechosos".to_string(),
            status: (if suspicious_count > 0 { "warn" } else { "ok" }).to_string(),
            detail: if suspicious_count > 0 {
                format!("{suspicious_count} proceso(s) para revisar en la pestaña de Procesos")
            } else {
                "Ninguno detectado".to_string()
            },
            category: "procesos".to_string(),
            icon: "shield",
        });
    }

    items
}

// ── Desinstalación profunda ──
// Desinstalación profunda: lanza el desinstalador del propio programa y después
// busca restos en las ubicaciones típicas.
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
    // Pista para pedir el ícono aparte (sys_program_icon).
    pub icon_source: Option<String>,
}

impl From<InstalledProgramPs> for InstalledProgram {
    fn from(p: InstalledProgramPs) -> Self {
        // DisplayIcon a veces apunta a un .ico/.dll de verdad, pero muchas
        // veces directamente no está -- en ese caso, InstallLocation suele
        // tener el .exe principal ahí mismo (se resuelve del lado del
        // ícono extractor, ver sys_program_icon, para no listar la carpeta
        // aquí adentro del parseo).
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
        // GetIconInfo entrega copias de los bitmaps que hay que liberar.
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

        // Se validan los handles de GDI antes de usarlos.
        let hdc_screen = GetDC(None);
        if hdc_screen.is_invalid() {
            cleanup(color_bmp, mask_bmp, hicon);
            return None;
        }
        let hdc_mem = CreateCompatibleDC(Some(hdc_screen));
        if hdc_mem.is_invalid() {
            ReleaseDC(None, hdc_screen);
            cleanup(color_bmp, mask_bmp, hicon);
            return None;
        }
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
// ── Íconos de apps en Linux ──
// Íconos en Linux: se resuelven desde los archivos .desktop y los temas de
// íconos. El índice se construye una vez; las apps instaladas después aparecen
// al reiniciar.
#[cfg(target_os = "linux")]
mod linux_icon {
    use std::collections::HashMap;
    use std::path::{Path, PathBuf};
    use std::sync::OnceLock;

    static INDEX: OnceLock<HashMap<String, String>> = OnceLock::new();

    fn app_dirs() -> Vec<PathBuf> {
        let mut dirs = vec![
            PathBuf::from("/usr/share/applications"),
            PathBuf::from("/usr/local/share/applications"),
        ];
        if let Some(d) = dirs::data_dir() {
            dirs.push(d.join("applications")); // ~/.local/share/applications
        }
        dirs
    }

    /// Lee SOLO el campo Icon= del grupo [Desktop Entry] -- alcanza para
    /// esto, no hace falta el resto del archivo (acciones, MimeType, etc).
    fn parse_icon_field(path: &Path) -> Option<(String, String)> {
        let text = std::fs::read_to_string(path).ok()?;
        let mut icon = None;
        let mut in_main_group = false;
        for line in text.lines() {
            let line = line.trim();
            if line.starts_with('[') {
                in_main_group = line == "[Desktop Entry]";
                continue;
            }
            if !in_main_group {
                continue;
            }
            if let Some(v) = line.strip_prefix("Icon=") {
                icon = Some(v.trim().to_string());
            }
        }
        let stem = path.file_stem()?.to_str()?.to_string();
        Some((stem, icon?))
    }

    fn build_index() -> HashMap<String, String> {
        let mut map = HashMap::new();
        for dir in app_dirs() {
            let Ok(entries) = std::fs::read_dir(&dir) else { continue };
            for e in entries.flatten() {
                let path = e.path();
                if path.extension().and_then(|s| s.to_str()) != Some("desktop") {
                    continue;
                }
                if let Some((stem, icon)) = parse_icon_field(&path) {
                    map.entry(stem.to_lowercase()).or_insert(icon);
                }
            }
        }
        map
    }

    fn icon_index() -> &'static HashMap<String, String> {
        INDEX.get_or_init(build_index)
    }

    /// De un nombre de paquete/proceso o una ruta cualquiera, a la RUTA
    /// real del archivo de ícono -- coincidencia exacta primero (rápida,
    /// el caso común: el paquete "firefox" tiene "firefox.desktop"),
    /// después una búsqueda "uno contiene al otro" más floja para
    /// paquetes cuyo .desktop no se llama exactamente igual (ej. el
    /// paquete "code" con "visual-studio-code.desktop").
    pub fn resolve_icon_file(app_key: &str) -> Option<PathBuf> {
        // Si vino una ruta completa (ej. el .exe de un proceso), solo
        // importa el nombre de archivo sin extensión para buscarlo.
        let base = Path::new(app_key).file_name().and_then(|s| s.to_str()).unwrap_or(app_key);
        let key = base.trim_end_matches(".desktop").to_lowercase();
        if key.is_empty() {
            return None;
        }
        let index = icon_index();
        let icon_value = index.get(&key).cloned().or_else(|| {
            index.iter().find(|(k, _)| k.contains(&key) || key.contains(k.as_str())).map(|(_, v)| v.clone())
        })?;
        icon_value_to_path(&icon_value)
    }

    /// Valor de Icon= de un .desktop: puede ser una ruta directa.
    pub fn icon_value_to_path(icon_value: &str) -> Option<PathBuf> {
        let p = Path::new(icon_value);
        if p.is_absolute() {
            return p.is_file().then(|| p.to_path_buf());
        }
        // Nombre temático (sin ruta) -- se busca en los directorios de
        // íconos estándar, por tamaño/tema, más el fallback clásico
        // /usr/share/pixmaps que usan bastantes apps más viejas.
        let name = icon_value.trim_end_matches(".png").trim_end_matches(".svg").trim_end_matches(".xpm");
        const SIZES: &[&str] = &["256x256", "128x128", "96x96", "64x64", "48x48", "32x32"];
        const THEMES: &[&str] = &["hicolor", "breeze", "Adwaita", "Papirus"];
        for theme in THEMES {
            for size in SIZES {
                for ext in ["png", "svg"] {
                    let candidate = PathBuf::from(format!("/usr/share/icons/{theme}/{size}/apps/{name}.{ext}"));
                    if candidate.is_file() {
                        return Some(candidate);
                    }
                }
            }
            let scalable = PathBuf::from(format!("/usr/share/icons/{theme}/scalable/apps/{name}.svg"));
            if scalable.is_file() {
                return Some(scalable);
            }
        }
        for ext in ["png", "svg", "xpm"] {
            let candidate = PathBuf::from(format!("/usr/share/pixmaps/{name}.{ext}"));
            if candidate.is_file() {
                return Some(candidate);
            }
        }
        None
    }

    pub fn icon_file_to_data_url(path: &Path) -> Option<String> {
        use base64::Engine as _;
        let ext = path.extension().and_then(|s| s.to_str()).unwrap_or("").to_lowercase();
        let mime = match ext.as_str() {
            "svg" => "image/svg+xml",
            "png" => "image/png",
            _ => return None, // .xpm no vale la pena parsear para esto
        };
        let bytes = std::fs::read(path).ok()?;
        Some(format!("data:{mime};base64,{}", base64::engine::general_purpose::STANDARD.encode(&bytes)))
    }
}

// icon_source puede ser un nombre a buscar en el índice o un valor Icon= de un
// .desktop.
#[cfg(target_os = "linux")]
fn extract_icon_png(icon_source: &str) -> Option<String> {
    let path = linux_icon::icon_value_to_path(icon_source).or_else(|| linux_icon::resolve_icon_file(icon_source))?;
    linux_icon::icon_file_to_data_url(&path)
}

#[cfg(target_os = "macos")]
use crate::macos::icon_data_url as extract_icon_png;

// Fuera del hilo principal: puede leer archivos grandes o convertir imágenes.
#[tauri::command]
pub async fn sys_program_icon(icon_source: String) -> Option<String> {
    tokio::task::spawn_blocking(move || extract_icon_png(&icon_source)).await.ok().flatten()
}

// ══════════════════════════════════════════════════════════════════════════
//  Programas instalados / desinstalar en Linux -- vía el gestor de
//  paquetes de la distro (aquí se implementa `pacman`, el de CachyOS/Arch;
//  otras distros dan un mensaje claro en vez de una lista vacía sin
//  explicación). A diferencia de Windows (donde cada instalador trae el
//  suyo propio y esto solo lo abre, ver sys_launch_uninstaller más abajo),
//  aquí ESTA función ES el desinstalador -- no hay "Uninstall.exe" que
//  abrir por paquete.
// ══════════════════════════════════════════════════════════════════════════
#[cfg(target_os = "linux")]
mod linux_packages {
    use std::process::Stdio;

    async fn which(bin: &str) -> bool {
        crate::hostenv::on_path(bin).is_some()
    }

    /// Detecta qué gestor de paquetes tiene esta distro -- alcanza con el
    /// binario, no hace falta parsear /etc/os-release.
    pub async fn detect() -> Option<&'static str> {
        if which("pacman").await {
            return Some("pacman");
        }
        if which("apt").await {
            return Some("apt");
        }
        if which("dnf").await {
            return Some("dnf");
        }
        None
    }

    pub async fn list_pacman() -> Result<Vec<super::InstalledProgram>, String> {
        // -Qei: paquetes instalados EXPLÍCITAMENTE (no dependencias sueltas
        // que trajo otra cosa -- ruido que el usuario no instaló a mano) +
        // info detallada. LC_ALL=C fuerza los nombres de campo en inglés
        // sin importar el idioma del sistema -- se parsea por nombre de
        // campo más abajo, no puede depender de la localización.
        let out = crate::hostenv::tokio_command("pacman")
            .args(["-Qei"])
            .env("LC_ALL", "C")
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .stdin(Stdio::null())
            .output()
            .await
            .map_err(|e| format!("No se pudo ejecutar pacman: {e}"))?;
        let text = String::from_utf8_lossy(&out.stdout);
        let mut result = Vec::new();
        for block in text.split("\n\n") {
            let mut name = None;
            let mut version = None;
            let mut packager = None;
            for line in block.lines() {
                let Some((k, v)) = line.split_once(':') else { continue };
                let v = v.trim();
                match k.trim() {
                    "Name" => name = Some(v.to_string()),
                    "Version" => version = Some(v.to_string()),
                    "Packager" if v != "Unknown Packager" => packager = Some(v.to_string()),
                    _ => {}
                }
            }
            if let Some(name) = name {
                let icon_source = Some(name.clone());
                result.push(super::InstalledProgram {
                    uninstall_string: Some(format!("pacman:{name}")),
                    name,
                    publisher: packager,
                    version,
                    install_location: None,
                    icon_source,
                });
            }
        }
        result.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
        Ok(result)
    }

    pub async fn uninstall_pacman(name: &str) -> Result<(), String> {
        if !which("pkexec").await {
            return Err("Necesita \"pkexec\" (polkit) para pedir la contraseña de administrador -- no está instalado".to_string());
        }
        // -Rns elimina también dependencias huérfanas y configuración; la
        // interfaz confirma antes.
        let status = crate::hostenv::tokio_command("pkexec")
            .args(["pacman", "-Rns", "--noconfirm", name])
            .status()
            .await
            .map_err(|e| format!("No se pudo ejecutar pacman: {e}"))?;
        if status.success() {
            Ok(())
        } else {
            Err(format!("pacman devolvió el código {} -- ¿cancelaste el diálogo de contraseña?", status.code().unwrap_or(-1)))
        }
    }
}

#[cfg(target_os = "macos")]
#[tauri::command]
pub async fn sys_list_installed_programs() -> Result<Vec<InstalledProgram>, String> {
    tokio::task::spawn_blocking(crate::macos::installed_programs).await.map_err(|e| e.to_string())
}

#[cfg(target_os = "macos")]
#[tauri::command]
pub async fn sys_launch_uninstaller(uninstall_string: String) -> Result<(), String> {
    tokio::task::spawn_blocking(move || crate::macos::uninstall(&uninstall_string))
        .await
        .map_err(|e| e.to_string())?
}

#[cfg(target_os = "linux")]
#[tauri::command]
pub async fn sys_list_installed_programs() -> Result<Vec<InstalledProgram>, String> {
    match linux_packages::detect().await {
        Some("pacman") => linux_packages::list_pacman().await,
        Some(other) => Err(format!("Todavía no soportamos listar/desinstalar paquetes de \"{other}\" aquí -- usa el gestor de paquetes de tu distro directamente")),
        None => Err("No se encontró ningún gestor de paquetes conocido (pacman/apt/dnf)".to_string()),
    }
}

#[cfg(target_os = "linux")]
#[tauri::command]
pub async fn sys_launch_uninstaller(uninstall_string: String) -> Result<(), String> {
    let Some(name) = uninstall_string.strip_prefix("pacman:") else {
        return Err("Entrada de desinstalación inválida".to_string());
    };
    linux_packages::uninstall_pacman(name).await
}

#[cfg(windows)]
#[tauri::command]
pub async fn sys_list_installed_programs() -> Result<Vec<InstalledProgram>, String> {
    // Programas clásicos (registro) y apps de la Microsoft Store, que no figuran
    // en el registro. El prefijo "appx:" marca estas últimas.
    let script = r#"
$ErrorActionPreference = 'SilentlyContinue'
$paths = @(
  'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*',
  'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*',
  'HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*',
  'HKCU:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*'
)
$classic = @(Get-ItemProperty $paths |
  Where-Object { $_.DisplayName -and $_.UninstallString -and $_.SystemComponent -ne 1 -and -not $_.ParentKeyName } |
  Select-Object DisplayName, Publisher, DisplayVersion, InstallLocation, UninstallString, DisplayIcon)
$names = @{}
Get-StartApps | Where-Object { $_.AppID -like '*!*' } | ForEach-Object {
  $family = $_.AppID.Split('!')[0]
  if (-not $names[$family]) { $names[$family] = $_.Name }
}
$store = @(Get-AppxPackage |
  Where-Object { -not $_.IsFramework -and -not $_.NonRemovable -and $_.SignatureKind -ne 'System' -and $names[$_.PackageFamilyName] } |
  ForEach-Object { [pscustomobject]@{
    DisplayName = $names[$_.PackageFamilyName]; Publisher = 'Microsoft Store'; DisplayVersion = "$($_.Version)"
    InstallLocation = $_.InstallLocation; UninstallString = "appx:$($_.PackageFullName)"; DisplayIcon = $null
  } })
@($classic + $store) | Sort-Object DisplayName, DisplayVersion -Unique | ConvertTo-Json -Compress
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

// Los programas clásicos abren su propio desinstalador, sin forzarlo ni
// silenciarlo; las apps de la Store se quitan directamente.
#[cfg(windows)]
#[tauri::command]
pub async fn sys_launch_uninstaller(uninstall_string: String) -> Result<(), String> {
    if let Some(package) = uninstall_string.strip_prefix("appx:") {
        if !package.chars().all(|c| c.is_ascii_alphanumeric() || "._-~".contains(c)) {
            return Err("Nombre de paquete inválido".to_string());
        }
        let script = format!(
            r#"try {{ Remove-AppxPackage -Package '{package}' -ErrorAction Stop }} catch {{ "ERROR:" + $_.Exception.Message }}"#
        );
        let out = run_powershell(&script).await?;
        return match out.trim().strip_prefix("ERROR:") {
            Some(message) => Err(message.trim().to_string()),
            None => Ok(()),
        };
    }
    // Algunas entradas guardan la ruta con espacios y sin comillas.
    let line = if !uninstall_string.starts_with('"') && std::path::Path::new(&uninstall_string).is_file() {
        format!("\"{uninstall_string}\"")
    } else {
        uninstall_string
    };
    // raw_arg: la línea ya trae sus comillas y volver a escaparlas la rompe.
    let mut cmd = Command::new("cmd");
    cmd.raw_arg(format!("/S /C \"start \"\" {line}\""));
    cmd.creation_flags(CREATE_NO_WINDOW);
    cmd.spawn().map_err(|e| format!("No se pudo iniciar el desinstalador: {e}"))?;
    Ok(())
}

fn leftover_roots() -> Vec<String> {
    #[cfg(windows)]
    {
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
    // Carpetas de usuario donde pueden quedar restos. No se incluyen rutas del
    // sistema: de eso se encarga el gestor de paquetes.
    #[cfg(not(windows))]
    {
        #[cfg_attr(not(target_os = "macos"), allow(unused_mut))]
        let mut roots: Vec<std::path::PathBuf> =
            [dirs::config_dir(), dirs::data_dir(), dirs::cache_dir()].into_iter().flatten().collect();
        // En macOS además guardan restos las preferencias y los registros.
        #[cfg(target_os = "macos")]
        if let Some(library) = dirs::home_dir().map(|h| h.join("Library")) {
            roots.extend([library.join("Preferences"), library.join("Logs")]);
        }
        roots.iter().map(|p| p.to_string_lossy().to_string()).collect()
    }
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
    // En macOS dos de las carpetas son la misma.
    candidates.sort();
    candidates.dedup();
    candidates
}

/// Solo lo que `sys_find_leftovers` puede ofrecer: un hijo directo de una de las
/// carpetas revisadas. Así no se borra una carpeta raíz ni se sale de ella con "..".
fn is_leftover_candidate(path: &std::path::Path, roots: &[String]) -> bool {
    let plain = |p: &std::path::Path| p.to_string_lossy().trim_end_matches(['/', '\\']).to_lowercase();
    path.file_name().is_some()
        && path.parent().is_some_and(|parent| roots.iter().any(|r| plain(parent) == plain(std::path::Path::new(r))))
}

#[tauri::command]
pub fn sys_delete_leftover(path: String) -> Result<(), String> {
    let p = std::path::Path::new(&path);
    if !is_leftover_candidate(p, &leftover_roots()) {
        return Err("Ruta fuera de las carpetas esperadas -- no se borra por seguridad".to_string());
    }
    if p.is_dir() {
        std::fs::remove_dir_all(p).map_err(|e| e.to_string())
    } else {
        std::fs::remove_file(p).map_err(|e| e.to_string())
    }
}

// ── Apagado programado ──
// Apagado programado del sistema.
#[cfg(windows)]
#[tauri::command]
pub fn sys_schedule_shutdown(app: AppHandle, minutes: u32) -> Result<(), String> {
    let secs = minutes.saturating_mul(60);
    let status = crate::hostenv::std_command("shutdown")
        .args(["/s", "/t", &secs.to_string()])
        .status()
        .map_err(|e| format!("No se pudo programar el apagado: {e}"))?;
    if status.success() {
        note_shutdown(&app, minutes);
        Ok(())
    } else {
        Err("Windows no aceptó programar el apagado".to_string())
    }
}

#[cfg(windows)]
#[tauri::command]
pub fn sys_cancel_shutdown(app: AppHandle) -> Result<(), String> {
    // 1116: no había ningún apagado pendiente.
    let done = crate::hostenv::std_command("shutdown")
        .arg("/a")
        .status()
        .is_ok_and(|s| s.success() || s.code() == Some(1116));
    if !done {
        return Err("El sistema no permitió cancelar el apagado: sigue programado".to_string());
    }
    let _ = std::fs::remove_file(shutdown_note(&app));
    Ok(())
}

#[cfg(target_os = "macos")]
#[tauri::command]
pub fn sys_schedule_shutdown(app: AppHandle, minutes: u32) -> Result<(), String> {
    crate::macos::schedule_shutdown(minutes)?;
    note_shutdown(&app, minutes);
    Ok(())
}

#[cfg(target_os = "macos")]
#[tauri::command]
pub fn sys_cancel_shutdown(app: AppHandle) -> Result<(), String> {
    let _ = std::fs::remove_file(shutdown_note(&app));
    crate::macos::cancel_shutdown();
    Ok(())
}

// logind permite apagar sin contraseña; «ya» usa "now".
#[cfg(target_os = "linux")]
#[tauri::command]
pub fn sys_schedule_shutdown(minutes: u32) -> Result<(), String> {
    let when = if minutes == 0 { "now".to_string() } else { format!("+{minutes}") };
    let status = crate::hostenv::std_command("shutdown")
        .args(["-h", &when])
        .status()
        .map_err(|e| format!("No se pudo programar el apagado: {e}"))?;
    if status.success() {
        Ok(())
    } else {
        Err("El sistema no aceptó programar el apagado".to_string())
    }
}

#[cfg(target_os = "linux")]
#[tauri::command]
pub fn sys_cancel_shutdown() -> Result<(), String> {
    cancel_with("shutdown", || sys_scheduled_shutdown().is_some())
}

#[cfg(target_os = "linux")]
fn cancel_with(program: &str, still_scheduled: impl Fn() -> bool) -> Result<(), String> {
    let done = crate::hostenv::std_command(program).arg("-c").status().is_ok_and(|s| s.success());
    if done || !still_scheduled() {
        Ok(())
    } else {
        Err("El sistema no permitió cancelar el apagado: sigue programado".to_string())
    }
}

/// Hora (epoch en ms) del apagado que el sistema tiene programado, o nada.
/// Se lo pregunta a logind, así que vale tras reiniciar Atelier y también si lo
/// programó o lo canceló otro programa.
#[cfg(target_os = "linux")]
#[tauri::command(async)]
pub fn sys_scheduled_shutdown() -> Option<u64> {
    let conn = zbus::blocking::Connection::system().ok()?;
    let proxy = zbus::blocking::Proxy::new(&conn, "org.freedesktop.login1", "/org/freedesktop/login1", "org.freedesktop.login1.Manager").ok()?;
    let (kind, usec): (String, u64) = proxy.get_property("ScheduledShutdown").ok()?;
    scheduled_poweroff(&kind, usec)
}

#[cfg(target_os = "linux")]
fn scheduled_poweroff(kind: &str, usec: u64) -> Option<u64> {
    (kind == "poweroff" && usec != 0 && usec != u64::MAX).then_some(usec / 1000)
}

/// Windows y macOS no dicen qué apagado hay pendiente: se recuerda la hora en un
/// archivo, que deja de valer si el equipo arrancó después de escribirlo.
#[cfg(not(target_os = "linux"))]
fn shutdown_note(app: &AppHandle) -> std::path::PathBuf {
    crate::user_data_dir(app).join("shutdown.json")
}

#[cfg(not(target_os = "linux"))]
fn epoch_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

#[cfg(not(target_os = "linux"))]
fn note_shutdown(app: &AppHandle, minutes: u32) {
    let now = epoch_ms();
    let json = serde_json::json!({ "set": now, "at": now + minutes as u64 * 60_000 });
    let _ = std::fs::write(shutdown_note(app), json.to_string());
}

#[cfg(not(target_os = "linux"))]
#[tauri::command(async)]
pub fn sys_scheduled_shutdown(app: AppHandle) -> Option<u64> {
    let text = std::fs::read_to_string(shutdown_note(&app)).ok()?;
    let v: serde_json::Value = serde_json::from_str(&text).ok()?;
    let (set, at) = (v["set"].as_u64()?, v["at"].as_u64()?);
    (at > epoch_ms() && sysinfo::System::boot_time() * 1000 <= set).then_some(at)
}

#[cfg(all(test, target_os = "linux"))]
mod shutdown_tests {
    use super::{cancel_with, scheduled_poweroff};

    // «false» hace de `shutdown` que no puede cancelar: nunca se toca el real.
    #[test]
    fn a_shutdown_that_could_not_be_cancelled_is_reported() {
        assert!(cancel_with("false", || true).is_err());
        assert!(cancel_with("false", || false).is_ok());
        assert!(cancel_with("true", || false).is_ok());
    }

    #[test]
    fn solo_cuenta_un_apagado_de_verdad() {
        assert_eq!(scheduled_poweroff("poweroff", 1_798_159_051_000_000), Some(1_798_159_051_000));
        assert_eq!(scheduled_poweroff("", u64::MAX), None);
        assert_eq!(scheduled_poweroff("reboot", 1_798_159_051_000_000), None);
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
        if w.0.starts_with("sys-suspend-") || w.0 == DEAD_PIXEL_LABEL {
            let _ = w.1.close();
        }
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[cfg(target_os = "linux")]
    #[test]
    fn disk_activity_walks_processes_and_not_threads() {
        let (tid_tx, tid_rx) = std::sync::mpsc::channel();
        let (end_tx, end_rx) = std::sync::mpsc::channel::<()>();
        let thread = std::thread::spawn(move || {
            let link = std::fs::read_link("/proc/thread-self").unwrap();
            tid_tx.send(link.file_name().unwrap().to_str().unwrap().parse::<u32>().unwrap()).unwrap();
            let _ = end_rx.recv();
        });
        let tid = tid_rx.recv().unwrap();
        let pids: std::collections::HashSet<u32> = linux_pids().collect();
        assert!(pids.contains(&std::process::id()));
        assert!(!pids.contains(&tid));
        drop(end_tx);
        thread.join().unwrap();
    }

    #[test]
    fn cleaning_does_not_follow_links() {
        let base = std::env::temp_dir().join(format!("atelier-limpieza-{}", std::process::id()));
        let (cache, outside) = (base.join("cache"), base.join("fuera"));
        std::fs::create_dir_all(cache.join("sub")).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(cache.join("sub/viejo"), "1234").unwrap();
        std::fs::write(outside.join("importante"), "no borrar").unwrap();
        std::os::unix::fs::symlink(&outside, cache.join("enlace")).unwrap();

        assert_eq!(scan_dir_size(&cache), (4, 1));
        let mut stats = CleanStats::default();
        clean_dir(&cache, &mut stats, &mut |_| {});
        assert_eq!(stats, CleanStats { freed_bytes: 4, removed: 1, skipped: 0 });
        assert!(outside.join("importante").exists());
        std::fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn legitimate_windows_processes_are_not_suspicious() {
        let check = |name: &str, path: &str| check_suspicious(name, &Some(path.to_string())).is_some();
        for name in ["csrss.exe", "smss.exe", "lsass.exe", "svchost.exe"] {
            assert!(!check(name, &format!("C:\\Windows\\System32\\{name}")), "{name}");
        }
        assert!(!check("sihost.exe", "C:\\Windows\\System32\\sihost.exe"));
        assert!(!check("LsaIso.exe", "C:\\Windows\\System32\\LsaIso.exe"));
        assert!(!check("Configuración.exe", "C:\\Users\\u\\AppData\\Local\\x\\Configuración.exe"));
        assert!(check_suspicious("csrss.exe", &None).is_none());
        assert!(check("svchost.exe", "C:\\Users\\u\\AppData\\Local\\Temp\\svchost.exe"));
        assert!(check("scvhost.exe", "C:\\Users\\u\\AppData\\Roaming\\scvhost.exe"));
        assert!(check("svch\u{43e}st.exe", "C:\\ProgramData\\svch\u{43e}st.exe"));
    }

    #[test]
    fn btrfs_subvolumes_count_as_one_disk() {
        let disk = |name: &str, mount: &str, total_gb: f64| DiskInfo {
            name: name.into(), mount: mount.into(), used_gb: 1.0, total_gb,
        };
        let out = dedupe_disks(vec![
            disk("/dev/a", "/home", 900.0), disk("/dev/a", "/", 900.0), disk("/dev/b", "/mnt/datos", 400.0),
        ]);
        let mounts: Vec<_> = out.iter().map(|d| d.mount.as_str()).collect();
        if cfg!(windows) {
            assert_eq!(mounts.len(), 3);
        } else {
            assert_eq!(mounts, ["/", "/mnt/datos"]);
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn process_list_has_no_threads() {
        let (tx, rx) = std::sync::mpsc::channel::<()>();
        let thread = std::thread::spawn(move || rx.recv());
        let procs = list_processes();
        assert!(procs.iter().any(|p| p.pid == std::process::id()));
        for p in &procs {
            let Ok(status) = std::fs::read_to_string(format!("/proc/{}/status", p.pid)) else { continue };
            let group = status.lines().find_map(|l| l.strip_prefix("Tgid:")).and_then(|v| v.trim().parse::<u32>().ok());
            assert_eq!(group, Some(p.pid), "{} es un hilo", p.name);
        }
        drop(tx);
        let _ = thread.join();
    }

    #[test]
    fn only_direct_children_are_leftovers() {
        let roots = vec!["/home/u/.config".to_string()];
        let ok = |p: &str| is_leftover_candidate(std::path::Path::new(p), &roots);
        assert!(ok("/home/u/.config/app"));
        assert!(!ok("/home/u/.config"));
        assert!(!ok("/home/u/.config/app/.."));
        assert!(!ok("/home/u/.config/../Documentos"));
        assert!(!ok("/home/u/.configuracion/app"));
    }
}
