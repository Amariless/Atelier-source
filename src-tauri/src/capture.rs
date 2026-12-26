// capture.rs: capturas de pantalla directo al portapapeles, texto de una zona
// (OCR) y códigos QR. Nada se guarda en disco salvo el PNG temporal que el
// reconocimiento de texto necesita leer, borrado apenas termina.

use serde::Serialize;
#[cfg(windows)]
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager};
#[cfg(windows)]
use tauri::{WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_clipboard_manager::ClipboardExt;
#[cfg(windows)]
use tokio::process::Command;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x08000000;

// ── Resultado hacia la ventana principal ──
// Todo termina en el evento "sys-capture-result", también al cancelar: la
// interfaz espera ese aviso para volver a habilitar sus botones.
fn emit_result(app: &AppHandle, mode: &str, result: Result<Option<String>, String>) {
    let payload = match result {
        Ok(text) => serde_json::json!({ "ok": true, "mode": mode, "text": text }),
        Err(error) => serde_json::json!({ "ok": false, "mode": mode, "error": error }),
    };
    let _ = app.emit("sys-capture-result", payload);
}

fn emit_cancelled(app: &AppHandle, mode: &str) {
    let _ = app.emit("sys-capture-result", serde_json::json!({ "ok": false, "mode": mode, "cancelled": true }));
}

/// Para quien inicia una captura sin esperar la respuesta (atajo global).
pub fn report_failure(app: &AppHandle, error: String) {
    emit_result(app, "screenshot", Err(error));
}

// Texto reconocido o leído: se copia y se muestra.
fn emit_text(app: &AppHandle, mode: &str, result: Result<String, String>) {
    if let Ok(text) = &result {
        let _ = app.clipboard().write_text(text.clone());
    }
    emit_result(app, mode, result.map(Some));
}

fn copy_image(app: &AppHandle, image: image::RgbaImage) -> Result<(), String> {
    let (w, h) = image.dimensions();
    app.clipboard()
        .write_image(&tauri::image::Image::new_owned(image.into_raw(), w, h))
        .map_err(|e| format!("No se pudo copiar la captura al portapapeles: {e}"))
}

// ── La ventana principal no sale en la captura ──
static MAIN_HIDDEN: AtomicBool = AtomicBool::new(false);

async fn hide_main(app: &AppHandle) {
    let Some(win) = app.get_webview_window("main") else { return };
    if win.is_visible().unwrap_or(false) && !win.is_minimized().unwrap_or(false) && win.hide().is_ok() {
        MAIN_HIDDEN.store(true, Ordering::SeqCst);
        // Deja terminar la animación con la que el sistema la quita.
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    }
}

fn restore_main(app: &AppHandle) {
    if MAIN_HIDDEN.swap(false, Ordering::SeqCst) {
        if let Some(win) = app.get_webview_window("main") {
            let _ = win.show();
            let _ = win.set_focus();
        }
    }
}

// ── Códigos QR ──
/// Reintenta con margen blanco (recortes muy justos), al doble de tamaño
/// (códigos pequeños) y con los colores invertidos (claros sobre fondo oscuro).
fn decode_qr(img: &image::GrayImage) -> Option<String> {
    use image::imageops;
    let read = |img: image::GrayImage| {
        rqrr::PreparedImage::prepare(img)
            .detect_grids()
            .into_iter()
            .find_map(|grid| grid.decode().ok().map(|(_, content)| content))
    };
    let (w, h) = img.dimensions();
    let margin = (w.max(h) / 8).max(16);
    let pad = |src: &image::GrayImage| {
        let mut out = image::GrayImage::from_pixel(w + 2 * margin, h + 2 * margin, image::Luma([255]));
        imageops::replace(&mut out, src, margin as i64, margin as i64);
        out
    };
    let mut inverted = img.clone();
    imageops::invert(&mut inverted);
    for base in [img, &inverted] {
        if let Some(text) = read(base.clone()).or_else(|| read(pad(base))) {
            return Some(text);
        }
        if w.max(h) <= 1200 {
            let big = imageops::resize(&pad(base), (w + 2 * margin) * 2, (h + 2 * margin) * 2, imageops::FilterType::Nearest);
            if let Some(text) = read(big) {
                return Some(text);
            }
        }
    }
    None
}

const NO_QR: &str = "No se encontró ningún código QR en la selección";

// Nombre temporal impredecible, para que otro proceso no pueda anticiparlo.
fn temp_capture_path(prefix: &str) -> std::path::PathBuf {
    use std::time::{SystemTime, UNIX_EPOCH};
    let nanos = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
    std::env::temp_dir().join(format!("{prefix}-{}-{:x}.png", std::process::id(), nanos))
}

#[cfg(windows)]
async fn run_powershell(script: &str) -> Result<String, String> {
    let mut cmd = Command::new("powershell");
    cmd.args(["-NoProfile", "-NonInteractive", "-Command", script]);
    cmd.stdout(Stdio::piped());
    cmd.stderr(Stdio::piped());
    cmd.stdin(Stdio::null());
    cmd.creation_flags(CREATE_NO_WINDOW);
    let out = cmd.output().await.map_err(|e| format!("No se pudo ejecutar PowerShell: {e}"))?;
    Ok(String::from_utf8_lossy(&out.stdout).to_string())
}

// ══════════════════════════════════════════════════════════════════════════
//  Captura cruda vía GDI (BitBlt) -- BGRA, de arriba hacia abajo
// ══════════════════════════════════════════════════════════════════════════
#[cfg(windows)]
mod gdi {
    use windows::Win32::Foundation::{HWND, LPARAM, RECT};
    use windows::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS};
    use windows::Win32::Graphics::Gdi::*;
    use windows::Win32::UI::WindowsAndMessaging::{EnumWindows, GetWindowRect, GetWindowTextW, IsIconic, IsWindowVisible};

    pub fn virtual_screen_bounds() -> (i32, i32, i32, i32) {
        use windows::Win32::UI::WindowsAndMessaging::{
            GetSystemMetrics, SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN,
        };
        unsafe {
            (
                GetSystemMetrics(SM_XVIRTUALSCREEN),
                GetSystemMetrics(SM_YVIRTUALSCREEN),
                GetSystemMetrics(SM_CXVIRTUALSCREEN),
                GetSystemMetrics(SM_CYVIRTUALSCREEN),
            )
        }
    }

    fn dib_header(w: i32, h_top_down: i32) -> BITMAPINFO {
        let mut bmi = BITMAPINFO::default();
        bmi.bmiHeader.biSize = std::mem::size_of::<BITMAPINFOHEADER>() as u32;
        bmi.bmiHeader.biWidth = w;
        bmi.bmiHeader.biHeight = h_top_down; // negativo = de arriba hacia abajo
        bmi.bmiHeader.biPlanes = 1;
        bmi.bmiHeader.biBitCount = 32;
        bmi.bmiHeader.biCompression = BI_RGB.0;
        bmi
    }

    /// Píxeles BGRA de la región, de arriba hacia abajo.
    pub fn capture_region(x: i32, y: i32, w: i32, h: i32) -> Result<Vec<u8>, String> {
        if w <= 0 || h <= 0 {
            return Err("Región vacía".to_string());
        }
        unsafe {
            let hdc_screen = GetDC(None);
            if hdc_screen.is_invalid() {
                return Err("GetDC falló".to_string());
            }
            // Si GDI no pudo crear los objetos, se corta con un error claro.
            let hdc_mem = CreateCompatibleDC(Some(hdc_screen));
            if hdc_mem.is_invalid() {
                ReleaseDC(None, hdc_screen);
                return Err("CreateCompatibleDC falló".to_string());
            }
            let hbitmap = CreateCompatibleBitmap(hdc_screen, w, h);
            if hbitmap.is_invalid() {
                let _ = DeleteDC(hdc_mem);
                ReleaseDC(None, hdc_screen);
                return Err("CreateCompatibleBitmap falló".to_string());
            }
            let old = SelectObject(hdc_mem, hbitmap.into());
            let ok = BitBlt(hdc_mem, 0, 0, w, h, Some(hdc_screen), x, y, SRCCOPY);
            let mut bmi = dib_header(w, -h);
            let mut buf = vec![0u8; (w as usize) * (h as usize) * 4];
            let lines = GetDIBits(hdc_mem, hbitmap, 0, h as u32, Some(buf.as_mut_ptr() as *mut _), &mut bmi, DIB_RGB_COLORS);
            SelectObject(hdc_mem, old);
            let _ = DeleteObject(hbitmap.into());
            let _ = DeleteDC(hdc_mem);
            ReleaseDC(None, hdc_screen);
            if ok.is_err() || lines == 0 {
                return Err("No se pudo capturar la pantalla".to_string());
            }
            Ok(buf)
        }
    }

    #[derive(Clone)]
    pub struct WindowInfo {
        pub title: String,
        pub x: i32,
        pub y: i32,
        pub w: i32,
        pub h: i32,
    }

    unsafe extern "system" fn enum_windows_proc(hwnd: HWND, lparam: LPARAM) -> windows::core::BOOL {
        let out = &mut *(lparam.0 as *mut Vec<WindowInfo>);
        let mut cloaked = 0u32;
        let _ = DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, &mut cloaked as *mut _ as *mut _, 4);
        if IsWindowVisible(hwnd).as_bool() && !IsIconic(hwnd).as_bool() && cloaked == 0 {
            let mut len_buf = [0u16; 256];
            let len = GetWindowTextW(hwnd, &mut len_buf);
            if len > 0 {
                let title = String::from_utf16_lossy(&len_buf[..len as usize]);
                // "Program Manager" es el escritorio.
                if !title.trim().is_empty() && title != "Program Manager" {
                    let mut rect = RECT::default();
                    // Sin el margen invisible que GetWindowRect incluye.
                    let size = std::mem::size_of::<RECT>() as u32;
                    if DwmGetWindowAttribute(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS, &mut rect as *mut _ as *mut _, size).is_err() {
                        let _ = GetWindowRect(hwnd, &mut rect);
                    }
                    let w = rect.right - rect.left;
                    let h = rect.bottom - rect.top;
                    if w > 40 && h > 40 {
                        out.push(WindowInfo { title, x: rect.left, y: rect.top, w, h });
                    }
                }
            }
        }
        windows::core::BOOL(1)
    }

    pub fn list_windows() -> Vec<WindowInfo> {
        let mut out: Vec<WindowInfo> = Vec::new();
        unsafe {
            let _ = EnumWindows(Some(enum_windows_proc), LPARAM(&mut out as *mut _ as isize));
        }
        out
    }

}

// ── Selección libre de pantalla ──
#[derive(Serialize, Clone)]
pub struct WindowInfoOut {
    pub title: String,
    // Coordenadas físicas absolutas: el overlay las usa para resaltar la ventana
    // bajo el puntero.
    pub x: i32,
    pub y: i32,
    pub w: i32,
    pub h: i32,
}

// La pantalla se congela antes de mostrar ninguna ventana propia; la selección se
// recorta de esa foto.
#[cfg(windows)]
struct FrozenCapture {
    raw: Vec<u8>, // BGRA de arriba hacia abajo, toda la pantalla virtual
    origin_x: i32,
    origin_y: i32,
    width: i32,
    height: i32,
    mode: String, // "screenshot" | "ocr" | "qr"
    windows: Vec<WindowInfoOut>,
}

#[cfg(windows)]
static FROZEN: Mutex<Option<FrozenCapture>> = Mutex::new(None);
// En Linux y macOS la lista queda vacía.
static CAPTURE_WINDOWS: Mutex<Vec<String>> = Mutex::new(Vec::new());

/// Ventanas que había abiertas en el momento de la foto.
#[tauri::command]
pub fn cap_list_windows() -> Vec<WindowInfoOut> {
    #[cfg(windows)]
    {
        FROZEN.lock().ok().and_then(|g| g.as_ref().map(|f| f.windows.clone())).unwrap_or_default()
    }
    #[cfg(not(windows))]
    {
        Vec::new()
    }
}

#[cfg(windows)]
fn rgba_from_bgra(bgra: &[u8], w: i32, h: i32) -> Result<image::RgbaImage, String> {
    let rgba: Vec<u8> = bgra.chunks_exact(4).flat_map(|p| [p[2], p[1], p[0], 255]).collect();
    image::RgbaImage::from_raw(w as u32, h as u32, rgba)
        .ok_or_else(|| "La captura no tiene el tamaño esperado".to_string())
}

#[cfg(windows)]
fn gray_from_bgra(bgra: &[u8], w: i32, h: i32) -> Result<image::GrayImage, String> {
    Ok(image::DynamicImage::ImageRgba8(rgba_from_bgra(bgra, w, h)?).to_luma8())
}

// Solo para el fondo de la selección: JPEG se codifica mucho más rápido que PNG.
#[cfg(windows)]
fn jpeg_data_url(bgra: &[u8], w: i32, h: i32) -> Result<String, String> {
    use base64::Engine as _;
    let rgb = image::DynamicImage::ImageRgba8(rgba_from_bgra(bgra, w, h)?).to_rgb8();
    let mut bytes = Vec::new();
    image::codecs::jpeg::JpegEncoder::new_with_quality(&mut bytes, 85)
        .encode_image(&rgb)
        .map_err(|e| format!("No se pudo preparar el fondo de la selección: {e}"))?;
    Ok(format!("data:image/jpeg;base64,{}", base64::engine::general_purpose::STANDARD.encode(&bytes)))
}

#[cfg(windows)]
fn open_overlays(app: &AppHandle, mode: String) -> Result<(), String> {
    static ROUND: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

    let (ox, oy, vw, vh) = gdi::virtual_screen_bounds();
    let raw = gdi::capture_region(ox, oy, vw, vh)?;

    // Si ya hay un código QR a la vista, se lee sin pedir que se seleccione.
    if mode == "qr" {
        if let Some(text) = decode_qr(&gray_from_bgra(&raw, vw, vh)?) {
            restore_main(app);
            emit_text(app, "qr", Ok(text));
            return Ok(());
        }
    }

    // Antes de crear las nuestras, que taparían a todas.
    let windows = gdi::list_windows()
        .into_iter()
        .map(|w| WindowInfoOut { title: w.title, x: w.x, y: w.y, w: w.w, h: w.h })
        .collect();
    let monitors = app.available_monitors().map_err(|e| e.to_string())?;
    // Cada monitor recibe como fondo su parte de la foto.
    let backgrounds = monitors
        .iter()
        .map(|m| {
            let (pos, size) = (m.position(), m.size());
            let (w, h) = (size.width as i32, size.height as i32);
            jpeg_data_url(&crop_bgra(&raw, vw, vh, pos.x - ox, pos.y - oy, w, h), w, h)
        })
        .collect::<Result<Vec<_>, _>>()?;

    if let Ok(mut g) = FROZEN.lock() {
        *g = Some(FrozenCapture { raw, origin_x: ox, origin_y: oy, width: vw, height: vh, mode: mode.clone(), windows });
    }

    // Etiquetas nuevas en cada ronda: las anteriores pueden seguir cerrándose.
    let round = ROUND.fetch_add(1, Ordering::SeqCst);
    for (i, (m, background)) in monitors.iter().zip(backgrounds).enumerate() {
        let (pos, size) = (*m.position(), *m.size());
        let label = format!("sys-capture-{round}-{i}");
        let win = crate::test_window(WebviewWindowBuilder::new(app, &label, WebviewUrl::App("capture.html".into())))
            .title("Atelier: captura")
            .decorations(false)
            .shadow(false)
            .always_on_top(true)
            .skip_taskbar(true)
            .resizable(false)
            .visible(false)
            // Fondo nativo negro: evita un destello blanco antes de cargar.
            .background_color(tauri::window::Color(0, 0, 0, 255))
            .initialization_script(&format!(
                "window.__CAPTURE__={{background:{background:?},x:{},y:{},width:{},height:{},scale:{},mode:{mode:?}}};",
                pos.x, pos.y, size.width, size.height, m.scale_factor()
            ))
            .build()
            .map_err(|e| format!("No se pudo crear la ventana de selección: {e}"))?;
        // En píxeles físicos: con escalas distintas entre monitores, las
        // coordenadas lógicas colocan la ventana donde no es.
        let _ = win.set_position(pos);
        let _ = win.set_size(size);
        let _ = win.show();
        let _ = win.set_focus();
        if let Ok(mut g) = CAPTURE_WINDOWS.lock() {
            g.push(label);
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn cap_start_region_capture(app: AppHandle, mode: String) -> Result<(), String> {
    // El modo llega por IPC: solo se aceptan los valores conocidos.
    if !matches!(mode.as_str(), "screenshot" | "ocr" | "qr") {
        return Err(format!("Modo de captura desconocido: {mode}"));
    }
    discard_capture(&app);
    hide_main(&app).await;
    #[cfg(windows)]
    let result = open_overlays(&app, mode);
    #[cfg(not(windows))]
    let result = external_capture::start(app.clone(), mode).await;
    // En Windows la ventana vuelve al terminar la selección; en el resto, la
    // herramienta del sistema ya terminó aquí.
    if cfg!(not(windows)) || result.is_err() {
        discard_capture(&app);
        restore_main(&app);
    }
    result
}

// ── Capturas en Linux y macOS ──
// La selección de la región se delega en la herramienta de captura del sistema
// (spectacle, grim, screencapture…): ya resuelve bien el dibujo sobre cada
// monitor. El resultado sale por el mismo evento "sys-capture-result" que en
// Windows.
#[cfg(not(windows))]
mod external_capture {
    use std::process::Stdio;
    use super::{copy_image, decode_qr, emit_cancelled, emit_result, emit_text, NO_QR};
    use tauri::AppHandle;
    use tokio::process::Command;

    async fn which(bin: &str) -> bool {
        crate::hostenv::on_path(bin).is_some()
    }

    #[derive(Clone, Copy, PartialEq, Debug)]
    enum Grabber { Screencapture, Spectacle, GnomeScreenshot, Flameshot, GrimSlurp, Maim, Scrot, ImageMagick }

    /// Elige la primera herramienta disponible, empezando por la que
    /// corresponde a la sesión y al escritorio actuales.
    async fn detect_grabber() -> Option<Grabber> {
        // macOS la trae de serie.
        if cfg!(target_os = "macos") {
            return Some(Grabber::Screencapture);
        }
        let wayland = std::env::var("XDG_SESSION_TYPE").map(|v| v == "wayland").unwrap_or(false)
            || std::env::var_os("WAYLAND_DISPLAY").is_some();
        let desktop = std::env::var("XDG_CURRENT_DESKTOP").unwrap_or_default().to_lowercase();
        let mut order: Vec<Grabber> = Vec::new();
        if desktop.contains("kde") { order.push(Grabber::Spectacle); }
        if desktop.contains("gnome") { order.push(Grabber::GnomeScreenshot); }
        if wayland {
            order.extend([Grabber::GrimSlurp, Grabber::Spectacle, Grabber::GnomeScreenshot, Grabber::Flameshot]);
        } else {
            order.extend([Grabber::Spectacle, Grabber::Maim, Grabber::Flameshot, Grabber::GnomeScreenshot, Grabber::Scrot, Grabber::ImageMagick]);
        }
        for g in order {
            let ok = match g {
                Grabber::Screencapture => false,
                Grabber::Spectacle => which("spectacle").await,
                Grabber::GnomeScreenshot => which("gnome-screenshot").await,
                Grabber::Flameshot => which("flameshot").await,
                Grabber::GrimSlurp => which("grim").await && which("slurp").await,
                Grabber::Maim => which("maim").await,
                Grabber::Scrot => which("scrot").await,
                Grabber::ImageMagick => which("import").await,
            };
            if ok { return Some(g); }
        }
        None
    }

    async fn run_quiet(mut cmd: Command) -> bool {
        cmd.stdout(Stdio::null()).stderr(Stdio::null()).stdin(Stdio::null());
        cmd.status().await.map(|s| s.success()).unwrap_or(false)
    }

    /// Deja que el usuario elija una región y la guarda como PNG en `path`.
    async fn grab_region_to_file(g: Grabber, path: &std::path::Path) -> bool {
        match g {
            Grabber::Screencapture => {
                // -i: elegir región; -x: sin sonido. Si se cancela no crea archivo.
                let mut c = Command::new("screencapture");
                c.args(["-i", "-x"]).arg(path);
                run_quiet(c).await
            }
            Grabber::Spectacle => {
                let mut c = crate::hostenv::tokio_command("spectacle");
                c.args(["-b", "-n", "-r", "-o"]).arg(path);
                run_quiet(c).await
            }
            Grabber::GnomeScreenshot => {
                let mut c = crate::hostenv::tokio_command("gnome-screenshot");
                c.args(["-a", "-f"]).arg(path);
                run_quiet(c).await
            }
            Grabber::Maim => {
                let mut c = crate::hostenv::tokio_command("maim");
                c.arg("-s").arg(path);
                run_quiet(c).await
            }
            Grabber::Scrot => {
                let mut c = crate::hostenv::tokio_command("scrot");
                c.args(["-s", "-o"]).arg(path);
                run_quiet(c).await
            }
            Grabber::ImageMagick => {
                let mut c = crate::hostenv::tokio_command("import");
                c.arg(path);
                run_quiet(c).await
            }
            Grabber::Flameshot => {
                // --raw escribe el PNG en la salida estándar al aceptar.
                let out = crate::hostenv::tokio_command("flameshot")
                    .args(["gui", "--raw"])
                    .stdin(Stdio::null())
                    .stderr(Stdio::null())
                    .output()
                    .await;
                match out {
                    Ok(o) if o.status.success() && !o.stdout.is_empty() => std::fs::write(path, &o.stdout).is_ok(),
                    _ => false,
                }
            }
            Grabber::GrimSlurp => {
                let region = crate::hostenv::tokio_command("slurp")
                    .stdin(Stdio::null())
                    .stderr(Stdio::null())
                    .output()
                    .await;
                let Ok(r) = region else { return false };
                let geom = String::from_utf8_lossy(&r.stdout).trim().to_string();
                if !r.status.success() || geom.is_empty() { return false; }
                let mut c = crate::hostenv::tokio_command("grim");
                c.args(["-g", &geom]).arg(path);
                run_quiet(c).await
            }
        }
    }

    /// Foto de toda la pantalla, sin preguntar nada; no todas las herramientas lo
    /// permiten.
    async fn grab_screen_to_file(g: Grabber, path: &std::path::Path) -> bool {
        let (bin, args): (&str, &[&str]) = match g {
            Grabber::Screencapture => ("screencapture", &["-x"]),
            Grabber::Spectacle => ("spectacle", &["-b", "-n", "-f", "-o"]),
            Grabber::GnomeScreenshot => ("gnome-screenshot", &["-f"]),
            Grabber::GrimSlurp => ("grim", &[]),
            Grabber::Maim => ("maim", &[]),
            Grabber::Scrot => ("scrot", &["-o"]),
            Grabber::ImageMagick => ("import", &["-window", "root"]),
            Grabber::Flameshot => return false,
        };
        let mut c = crate::hostenv::tokio_command(bin);
        c.args(args).arg(path);
        run_quiet(c).await && path.exists()
    }

    fn read_qr_file(path: &std::path::Path) -> Result<String, String> {
        let img = image::open(path).map_err(|e| format!("No se pudo leer la captura: {e}"))?.to_luma8();
        decode_qr(&img).ok_or_else(|| NO_QR.to_string())
    }

    pub async fn start(app: AppHandle, mode: String) -> Result<(), String> {
        let Some(grabber) = detect_grabber().await else {
            return Err("No se encontró ninguna herramienta de captura. Instala una: spectacle (KDE), gnome-screenshot (GNOME), grim y slurp (Sway, Hyprland), flameshot, maim o scrot".to_string());
        };
        let tmp_path = super::temp_capture_path("atelier-cap");

        // Si ya hay un código QR a la vista, se lee sin pedir que se seleccione.
        if mode == "qr" && grab_screen_to_file(grabber, &tmp_path).await {
            let found = read_qr_file(&tmp_path);
            let _ = std::fs::remove_file(&tmp_path);
            if let Ok(text) = found {
                emit_text(&app, "qr", Ok(text));
                return Ok(());
            }
        }

        if !grab_region_to_file(grabber, &tmp_path).await || !tmp_path.exists() {
            let _ = std::fs::remove_file(&tmp_path);
            emit_cancelled(&app, &mode);
            return Ok(());
        }

        match mode.as_str() {
            "screenshot" => {
                let copied = image::open(&tmp_path)
                    .map_err(|e| format!("No se pudo leer la captura: {e}"))
                    .and_then(|img| copy_image(&app, img.to_rgba8()));
                emit_result(&app, &mode, copied.map(|_| None));
            }
            "qr" => emit_text(&app, &mode, read_qr_file(&tmp_path)),
            _ => emit_text(&app, &mode, ocr_file(&tmp_path).await),
        }
        let _ = std::fs::remove_file(&tmp_path);
        Ok(())
    }

    async fn ocr_file(path: &std::path::Path) -> Result<String, String> {
        if !which("tesseract").await {
            let hint = if cfg!(target_os = "macos") {
                "con Homebrew: brew install tesseract tesseract-lang"
            } else {
                "con tu gestor de paquetes (se llama «tesseract» o «tesseract-ocr», más el paquete de tu idioma)"
            };
            return Err(format!("Para escanear texto hace falta \"tesseract\". Instálalo {hint}"));
        }
        let out = crate::hostenv::tokio_command("tesseract")
            .arg(path)
            .arg("stdout")
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .stdin(Stdio::null())
            .output()
            .await
            .map_err(|e| format!("No se pudo ejecutar tesseract: {e}"))?;
        let text = String::from_utf8_lossy(&out.stdout).trim().to_string();
        if text.is_empty() {
            return Err("No se reconoció ningún texto en la selección".to_string());
        }
        Ok(text)
    }

    /// El usuario arrastra un recuadro sobre el color y se devuelve el promedio:
    /// tolera mejor la imprecisión que pedir un solo píxel.
    pub async fn pick_color() -> Result<String, String> {
        let grabber = detect_grabber().await.ok_or("No se encontró ninguna herramienta de captura para elegir el color")?;
        let path = super::temp_capture_path("atelier-colorpick");
        if !grab_region_to_file(grabber, &path).await || !path.exists() {
            let _ = std::fs::remove_file(&path);
            return Err("Se canceló la selección".to_string());
        }
        let result = average_color(&path);
        let _ = std::fs::remove_file(&path);
        result
    }

    fn average_color(path: &std::path::Path) -> Result<String, String> {
        let img = image::open(path).map_err(|e| format!("No se pudo leer la captura: {e}"))?.to_rgb8();
        let (mut sum, mut n) = ([0u64; 3], 0u64);
        for px in img.pixels() {
            for (total, value) in sum.iter_mut().zip(px.0) {
                *total += value as u64;
            }
            n += 1;
        }
        if n == 0 {
            return Err("La selección quedó vacía".to_string());
        }
        let [r, g, b] = sum.map(|total| (total / n) as u8);
        Ok(format!("#{r:02x}{g:02x}{b:02x}"))
    }
}

// WebKit (Linux y macOS) no implementa window.EyeDropper.
#[cfg(not(windows))]
#[tauri::command]
pub async fn cap_pick_screen_color() -> Result<String, String> {
    external_capture::pick_color().await
}

#[cfg(windows)]
fn crop_bgra(src: &[u8], src_w: i32, src_h: i32, x: i32, y: i32, w: i32, h: i32) -> Vec<u8> {
    let mut out = vec![0u8; (w.max(0) as usize) * (h.max(0) as usize) * 4];
    for row in 0..h {
        let sy = y + row;
        if sy < 0 || sy >= src_h {
            continue;
        }
        for col in 0..w {
            let sx = x + col;
            if sx < 0 || sx >= src_w {
                continue;
            }
            let si = ((sy as usize * src_w as usize) + sx as usize) * 4;
            let di = ((row as usize * w as usize) + col as usize) * 4;
            if si + 4 <= src.len() && di + 4 <= out.len() {
                out[di..di + 4].copy_from_slice(&src[si..si + 4]);
            }
        }
    }
    out
}

#[tauri::command]
pub async fn cap_finish_region_capture(app: AppHandle, x: i32, y: i32, w: i32, h: i32) -> Result<(), String> {
    #[cfg(windows)]
    {
        let frozen = FROZEN.lock().map_err(|_| "lock envenenado".to_string())?.take();
        close_overlays(&app);
        let Some(frozen) = frozen else { return Err("No hay ninguna captura en curso".to_string()) };
        let crop = crop_bgra(&frozen.raw, frozen.width, frozen.height, x - frozen.origin_x, y - frozen.origin_y, w, h);
        match frozen.mode.as_str() {
            "qr" => {
                let text = gray_from_bgra(&crop, w, h).and_then(|img| decode_qr(&img).ok_or_else(|| NO_QR.to_string()));
                restore_main(&app);
                emit_text(&app, "qr", text);
            }
            "ocr" => {
                // El reconocimiento tarda: la ventana vuelve antes para que se vea.
                restore_main(&app);
                let text = match rgba_from_bgra(&crop, w, h) {
                    Ok(img) => ocr_recognize(img).await,
                    Err(e) => Err(e),
                };
                emit_text(&app, "ocr", text);
            }
            _ => {
                let copied = rgba_from_bgra(&crop, w, h).and_then(|img| copy_image(&app, img));
                restore_main(&app);
                emit_result(&app, "screenshot", copied.map(|_| None));
            }
        }
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let _ = (app, x, y, w, h);
        Err("No soportado en esta plataforma".to_string())
    }
}

#[tauri::command]
pub async fn cap_cancel(app: AppHandle) -> Result<(), String> {
    #[cfg(windows)]
    let mode = FROZEN.lock().ok().and_then(|g| g.as_ref().map(|f| f.mode.clone()));
    discard_capture(&app);
    restore_main(&app);
    #[cfg(windows)]
    if let Some(mode) = mode {
        emit_cancelled(&app, &mode);
    }
    Ok(())
}

fn close_overlays(app: &AppHandle) {
    let labels = CAPTURE_WINDOWS.lock().map(|mut g| std::mem::take(&mut *g)).unwrap_or_default();
    for label in labels {
        if let Some(w) = app.get_webview_window(&label) {
            let _ = w.close();
        }
    }
}

fn discard_capture(app: &AppHandle) {
    #[cfg(windows)]
    if let Ok(mut g) = FROZEN.lock() {
        *g = None;
    }
    close_overlays(app);
}

pub fn cleanup_on_exit(app: &AppHandle) {
    close_overlays(app);
}

// ── Reconocimiento de texto en Windows ──
// Windows.Media.Ocr a través de PowerShell; la API solo lee desde un archivo.
#[cfg(windows)]
async fn ocr_recognize(img: image::RgbaImage) -> Result<String, String> {
    // El motor falla con letra pequeña y rechaza imágenes enormes.
    let (w, h) = img.dimensions();
    let longest = w.max(h);
    let factor = if longest > 2600 { 2600.0 / longest as f32 } else if longest < 1200 { 2.0 } else { 1.0 };
    let img = if factor == 1.0 {
        img
    } else {
        image::imageops::resize(&img, (w as f32 * factor) as u32, (h as f32 * factor) as u32, image::imageops::FilterType::CatmullRom)
    };
    let tmp_path = temp_capture_path("atelier-textcap");
    img.save(&tmp_path).map_err(|e| e.to_string())?;
    let path_str = tmp_path.to_string_lossy().replace('\'', "''");

    let script = format!(
        r#"
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
try {{
    Add-Type -AssemblyName System.Runtime.WindowsRuntime
    $asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {{ $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' }})[0]
    function Await($WinRtTask, $ResultType) {{
        $asTask = $asTaskGeneric.MakeGenericMethod($ResultType)
        $netTask = $asTask.Invoke($null, @($WinRtTask))
        $netTask.Wait(-1) | Out-Null
        $netTask.Result
    }}
    [Windows.Storage.StorageFile,Windows.Storage,ContentType=WindowsRuntime] | Out-Null
    [Windows.Graphics.Imaging.BitmapDecoder,Windows.Graphics.Imaging,ContentType=WindowsRuntime] | Out-Null
    [Windows.Media.Ocr.OcrEngine,Windows.Media.Ocr,ContentType=WindowsRuntime] | Out-Null
    $file = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync('{path_str}')) ([Windows.Storage.StorageFile])
    $stream = Await ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
    $decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
    $bitmap = Await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
    $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
    if (-not $engine) {{ "ERROR:No hay ningún paquete de idioma con reconocimiento de texto instalado (Configuración > Hora e idioma > Idioma y región)"; exit }}
    $result = Await ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
    $result.Lines | ForEach-Object {{ $_.Text }}
    $stream.Dispose()
}} catch {{
    "ERROR:" + $_.Exception.Message
}}
"#
    );
    let out = run_powershell(&script).await;
    let _ = std::fs::remove_file(&tmp_path);
    let out = out?;
    let text = out.trim().trim_start_matches('\u{feff}');
    if let Some(message) = text.strip_prefix("ERROR:") {
        return Err(message.trim().to_string());
    }
    if text.is_empty() {
        return Err("No se reconoció ningún texto en la selección".to_string());
    }
    Ok(text.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn render(text: &str, module: u32, quiet: u32) -> image::GrayImage {
        let code = qrcode::QrCode::new(text).unwrap();
        let side = code.width() as u32;
        let dark = code.to_colors();
        image::GrayImage::from_fn((side + 2 * quiet) * module, (side + 2 * quiet) * module, |x, y| {
            let (mx, my) = ((x / module).wrapping_sub(quiet), (y / module).wrapping_sub(quiet));
            let on = mx < side && my < side && dark[(my * side + mx) as usize] == qrcode::Color::Dark;
            image::Luma([if on { 0 } else { 255 }])
        })
    }

    #[test]
    fn reads_tight_small_and_inverted_codes() {
        let text = "https://example.com/atelier";
        assert_eq!(decode_qr(&render(text, 6, 4)).as_deref(), Some(text));
        assert_eq!(decode_qr(&render(text, 6, 0)).as_deref(), Some(text), "sin margen");
        assert_eq!(decode_qr(&render(text, 2, 1)).as_deref(), Some(text), "pequeño");
        let mut inverted = render(text, 6, 4);
        image::imageops::invert(&mut inverted);
        assert_eq!(decode_qr(&inverted).as_deref(), Some(text), "invertido");
        assert_eq!(decode_qr(&image::GrayImage::from_pixel(200, 200, image::Luma([255]))), None);
    }
}
