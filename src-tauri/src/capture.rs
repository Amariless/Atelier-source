// capture.rs: capturas de pantalla DIRECTO al portapapeles (nunca se
// guardan como archivo en el disco -- la única excepción es un archivo
// TEMPORAL efímero que el OCR necesita para poder leer la imagen, borrado
// apenas termina de usarlo, ver ocr_recognize), selector de ventana
// abierta, "escanear texto" (OCR vía Windows.Media.Ocr) y "escanear código
// QR" (decodificado en el propio proceso, sin mandar nada afuera) sobre
// una selección libre de pantalla.

use serde::Serialize;
#[cfg(windows)]
use std::process::Stdio;
use std::sync::Mutex;
#[cfg(windows)]
use tauri::{Emitter, WebviewUrl, WebviewWindowBuilder};
use tauri::{AppHandle, Manager};
#[cfg(windows)]
use tokio::process::Command;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x08000000;

// FIX (auditoría -- nombres de archivo temporal predecibles): antes cada
// llamador armaba su propio nombre con SOLO el pid (ej.
// "alejo-ocr-{pid}.png") -- predecible de punta a punta, así que en un
// sistema multiusuario cualquier otro proceso podía adelantarse a crear
// (o symlinkear) ese mismo nombre antes de que esta app llegara a
// escribirlo. Mismo patrón que ya usa downloader.rs (temp_suffix, nanosegundos
// del reloj en hexa) -- sin sumar una dependencia nueva (tempfile/rand)
// solo para esto -- combinado con el pid para que dos llamados en el mismo
// nanosegundo (improbable pero gratis de cubrir) tampoco choquen.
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
//  Captura cruda vía GDI (BitBlt / PrintWindow) -- BGRA, de arriba hacia abajo
// ══════════════════════════════════════════════════════════════════════════
#[cfg(windows)]
mod gdi {
    use windows::Win32::Foundation::{HWND, LPARAM, RECT};
    use windows::Win32::Graphics::Gdi::*;
    use windows::Win32::UI::WindowsAndMessaging::{EnumWindows, GetWindowRect, GetWindowTextW, IsWindowVisible};
    use windows::Win32::Storage::Xps::{PrintWindow, PRINT_WINDOW_FLAGS};

    pub struct RawCapture {
        pub bgra: Vec<u8>,
        pub width: i32,
        pub height: i32,
    }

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

    pub fn capture_region(x: i32, y: i32, w: i32, h: i32) -> Result<RawCapture, String> {
        if w <= 0 || h <= 0 {
            return Err("Región vacía".to_string());
        }
        unsafe {
            let hdc_screen = GetDC(None);
            if hdc_screen.is_invalid() {
                return Err("GetDC falló".to_string());
            }
            // FIX (auditoría -- robustez, no memory-unsafe pero silencioso):
            // antes se seguía de largo con hdc_mem/hbitmap sin chequear si
            // GDI de verdad los pudo crear -- en el caso normal siempre los
            // crea, pero si alguna vez fallan (memoria agotada, límite de
            // handles GDI del proceso...) esto seguía intentando dibujar
            // sobre un handle inválido en vez de cortar aquí con un error
            // claro.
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
            Ok(RawCapture { bgra: buf, width: w, height: h })
        }
    }

    #[derive(Clone)]
    pub struct WindowInfo {
        pub hwnd: isize,
        pub title: String,
        pub x: i32,
        pub y: i32,
        pub w: i32,
        pub h: i32,
    }

    unsafe extern "system" fn enum_windows_proc(hwnd: HWND, lparam: LPARAM) -> windows::core::BOOL {
        let out = &mut *(lparam.0 as *mut Vec<WindowInfo>);
        if IsWindowVisible(hwnd).as_bool() {
            let mut len_buf = [0u16; 256];
            let len = GetWindowTextW(hwnd, &mut len_buf);
            if len > 0 {
                let title = String::from_utf16_lossy(&len_buf[..len as usize]);
                if !title.trim().is_empty() {
                    let mut rect = RECT::default();
                    let _ = GetWindowRect(hwnd, &mut rect);
                    let w = rect.right - rect.left;
                    let h = rect.bottom - rect.top;
                    if w > 40 && h > 40 {
                        out.push(WindowInfo { hwnd: hwnd.0 as isize, title, x: rect.left, y: rect.top, w, h });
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

    pub fn capture_window(hwnd_raw: isize) -> Result<RawCapture, String> {
        unsafe {
            let hwnd = HWND(hwnd_raw as *mut core::ffi::c_void);
            let mut rect = RECT::default();
            let _ = GetWindowRect(hwnd, &mut rect);
            let w = rect.right - rect.left;
            let h = rect.bottom - rect.top;
            if w <= 0 || h <= 0 {
                return Err("La ventana no tiene un tamaño válido".to_string());
            }
            let hdc_window = GetWindowDC(Some(hwnd));
            if hdc_window.is_invalid() {
                return Err("GetWindowDC falló".to_string());
            }
            let hdc_mem = CreateCompatibleDC(Some(hdc_window));
            if hdc_mem.is_invalid() {
                ReleaseDC(Some(hwnd), hdc_window);
                return Err("CreateCompatibleDC falló".to_string());
            }
            let hbitmap = CreateCompatibleBitmap(hdc_window, w, h);
            if hbitmap.is_invalid() {
                let _ = DeleteDC(hdc_mem);
                ReleaseDC(Some(hwnd), hdc_window);
                return Err("CreateCompatibleBitmap falló".to_string());
            }
            let old = SelectObject(hdc_mem, hbitmap.into());
            // PW_RENDERFULLCONTENT (2) -- captura el contenido real aunque
            // la ventana esté tapada por otra, a diferencia de un BitBlt
            // común contra la pantalla.
            let ok = PrintWindow(hwnd, hdc_mem, PRINT_WINDOW_FLAGS(2));
            let mut bmi = dib_header(w, -h);
            let mut buf = vec![0u8; (w as usize) * (h as usize) * 4];
            let lines = GetDIBits(hdc_mem, hbitmap, 0, h as u32, Some(buf.as_mut_ptr() as *mut _), &mut bmi, DIB_RGB_COLORS);
            SelectObject(hdc_mem, old);
            let _ = DeleteObject(hbitmap.into());
            let _ = DeleteDC(hdc_mem);
            ReleaseDC(Some(hwnd), hdc_window);
            if ok.as_bool() == false || lines == 0 {
                return Err("No se pudo capturar la ventana".to_string());
            }
            Ok(RawCapture { bgra: buf, width: w, height: h })
        }
    }
}

// ══════════════════════════════════════════════════════════════════════════
//  Portapapeles -- imagen (CF_DIB) y texto (CF_UNICODETEXT)
// ══════════════════════════════════════════════════════════════════════════
#[cfg(windows)]
mod clip {
    use windows::Win32::Foundation::HANDLE;
    use windows::Win32::Graphics::Gdi::{BITMAPINFOHEADER, BI_RGB};
    use windows::Win32::System::DataExchange::{CloseClipboard, EmptyClipboard, OpenClipboard, SetClipboardData};
    use windows::Win32::System::Memory::{GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE};

    const CF_DIB: u32 = 8;
    const CF_UNICODETEXT: u32 = 13;

    /// `bgra_topdown`: píxeles de ARRIBA hacia abajo (como los deja
    /// GetDIBits con biHeight negativo) -- CF_DIB clásico los espera de
    /// ABAJO hacia arriba, así que se invierten fila por fila al copiar.
    pub fn copy_image(bgra_topdown: &[u8], w: i32, h: i32) -> Result<(), String> {
        unsafe {
            let header_size = std::mem::size_of::<BITMAPINFOHEADER>();
            let row_bytes = (w as usize) * 4;
            let data_size = row_bytes * (h as usize);
            let total = header_size + data_size;
            let hmem = GlobalAlloc(GMEM_MOVEABLE, total).map_err(|e| e.to_string())?;
            let ptr = GlobalLock(hmem) as *mut u8;
            if ptr.is_null() {
                return Err("GlobalLock falló".to_string());
            }
            let header = BITMAPINFOHEADER {
                biSize: header_size as u32,
                biWidth: w,
                biHeight: h,
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                biSizeImage: data_size as u32,
                ..Default::default()
            };
            std::ptr::copy_nonoverlapping(&header as *const _ as *const u8, ptr, header_size);
            for row in 0..h as usize {
                let src = &bgra_topdown[row * row_bytes..row * row_bytes + row_bytes];
                let dst_row = h as usize - 1 - row;
                std::ptr::copy_nonoverlapping(src.as_ptr(), ptr.add(header_size + dst_row * row_bytes), row_bytes);
            }
            let _ = GlobalUnlock(hmem);

            OpenClipboard(None).map_err(|e| e.to_string())?;
            let _ = EmptyClipboard();
            let result = SetClipboardData(CF_DIB, Some(HANDLE(hmem.0 as *mut core::ffi::c_void)));
            let _ = CloseClipboard();
            result.map_err(|e| e.to_string())?;
        }
        Ok(())
    }

    pub fn copy_text(text: &str) -> Result<(), String> {
        unsafe {
            let mut wide: Vec<u16> = text.encode_utf16().collect();
            wide.push(0);
            let byte_len = wide.len() * 2;
            let hmem = GlobalAlloc(GMEM_MOVEABLE, byte_len).map_err(|e| e.to_string())?;
            let ptr = GlobalLock(hmem) as *mut u16;
            if ptr.is_null() {
                return Err("GlobalLock falló".to_string());
            }
            std::ptr::copy_nonoverlapping(wide.as_ptr(), ptr, wide.len());
            let _ = GlobalUnlock(hmem);

            OpenClipboard(None).map_err(|e| e.to_string())?;
            let _ = EmptyClipboard();
            let result = SetClipboardData(CF_UNICODETEXT, Some(HANDLE(hmem.0 as *mut core::ffi::c_void)));
            let _ = CloseClipboard();
            result.map_err(|e| e.to_string())?;
        }
        Ok(())
    }
}

// ══════════════════════════════════════════════════════════════════════════
//  Selector de ventana abierta -- captura directa, sin overlay
// ══════════════════════════════════════════════════════════════════════════
#[derive(Serialize)]
pub struct WindowInfoOut {
    pub hwnd: i64,
    pub title: String,
    // NUEVO (selector "pasa el mouse por encima para resaltar" en el modo
    // de captura): coordenadas físicas absolutas -- el overlay de
    // selección las usa para saber, mientras el mouse se mueve, sobre qué
    // ventana está encima, y dibujar un resalte ahí mismo.
    pub x: i32,
    pub y: i32,
    pub w: i32,
    pub h: i32,
}

#[tauri::command]
pub fn cap_list_windows() -> Vec<WindowInfoOut> {
    #[cfg(windows)]
    {
        gdi::list_windows()
            .into_iter()
            .map(|w| WindowInfoOut { hwnd: w.hwnd as i64, title: w.title, x: w.x, y: w.y, w: w.w, h: w.h })
            .collect()
    }
    #[cfg(not(windows))]
    {
        Vec::new()
    }
}

#[tauri::command]
pub fn cap_capture_window_to_clipboard(hwnd: i64) -> Result<(), String> {
    #[cfg(windows)]
    {
        let raw = gdi::capture_window(hwnd as isize)?;
        clip::copy_image(&raw.bgra, raw.width, raw.height)
    }
    #[cfg(not(windows))]
    {
        Err("No soportado en esta plataforma".to_string())
    }
}

// ══════════════════════════════════════════════════════════════════════════
//  Selección libre de pantalla -- overlay por monitor + recorte de un
//  buffer congelado en el momento de "Suspender pantallas" (captura ANTES
//  de mostrar cualquier overlay, para no terminar fotografiando nuestras
//  propias ventanas negras/de selección por error).
// ══════════════════════════════════════════════════════════════════════════
#[cfg(windows)]
struct FrozenCapture {
    raw: Vec<u8>, // BGRA top-down de TODA la pantalla virtual
    origin_x: i32,
    origin_y: i32,
    width: i32,
    height: i32,
    mode: String, // "screenshot" | "ocr" | "qr"
}

#[cfg(windows)]
static FROZEN: Mutex<Option<FrozenCapture>> = Mutex::new(None);
// NUEVO: sigue siendo genérico (no gateado a Windows) -- cap_close_windows
// (llamada desde cap_cancel y cleanup_on_exit, ambas corren en cualquier
// plataforma) la usa para saber qué ventanas cerrar. En Linux esta lista
// simplemente nunca se llena (linux_capture::start no usa ventanas propias,
// ver el módulo más abajo), así que cerrarla no hace nada -- inofensivo.
static CAPTURE_WINDOWS: Mutex<Vec<String>> = Mutex::new(Vec::new());

#[cfg(windows)]
// FIX (auditoría -- fallaba en silencio): esto devolvía un String siempre,
// incluso cuando from_raw()/write_to() fallaban -- el resultado era una
// data-URL con el payload VACÍO, sin ningún indicio de que la codificación
// en sí había fallado. Como esto alimenta directo al OCR (ver
// ocr_recognize, el único llamador), un fallo silencioso aquí terminaba en
// un PNG vacío escrito a disco y OCR devolviendo "no se reconoció ningún
// texto" -- un mensaje que no tiene nada que ver con la causa real. Ahora
// devuelve Result<String, String> y el llamador ve el error de verdad.
fn png_data_url(bgra_topdown: &[u8], w: i32, h: i32) -> Result<String, String> {
    use base64::Engine as _;
    let mut rgba = vec![0u8; bgra_topdown.len()];
    for px in 0..(w as usize * h as usize) {
        let i = px * 4;
        rgba[i] = bgra_topdown[i + 2];
        rgba[i + 1] = bgra_topdown[i + 1];
        rgba[i + 2] = bgra_topdown[i];
        rgba[i + 3] = 255;
    }
    let img = image::RgbaImage::from_raw(w as u32, h as u32, rgba)
        .ok_or_else(|| "El buffer capturado no tiene el tamaño esperado para este ancho/alto".to_string())?;
    let mut png_bytes: Vec<u8> = Vec::new();
    image::DynamicImage::ImageRgba8(img)
        .write_to(&mut std::io::Cursor::new(&mut png_bytes), image::ImageFormat::Png)
        .map_err(|e| format!("No se pudo codificar el PNG: {e}"))?;
    let b64 = base64::engine::general_purpose::STANDARD.encode(&png_bytes);
    Ok(format!("data:image/png;base64,{b64}"))
}

// NUEVO (bug reportado -- "abrir las capturas se demora y abre como
// página negra, hazlo instantáneo"): SOLO para la imagen de fondo de la
// superposición de selección (nunca para lo que se termina guardando/
// reconociendo -- eso sigue viniendo del buffer BGRA crudo, ver FROZEN).
// JPEG codifica muchísimo más rápido que PNG para algo del tamaño de una
// pantalla entera, y el resultado pesa una fracción -- ambas cosas
// importan aquí porque esto corre ANTES del primer pintado de la ventana
// (va adentro del script de inicialización), así que cuanto más chico y
// más rápido de generar, antes se ve algo que no sea negro liso.
#[cfg(windows)]
// FIX (auditoría -- fallaba en silencio): a diferencia de png_data_url
// (arriba), esto solo alimenta el fondo cosmético de la superposición de
// selección -- no vale la pena propagar un Result por toda la cadena de
// creación de esa ventana solo por esto. Se deja el mismo "mejor esfuerzo"
// de siempre (una data-URL vacía en el peor caso no rompe nada, la
// superposición simplemente se ve negra en vez de mostrar la captura de
// fondo), pero ahora al menos queda un rastro en la consola en vez de
// desaparecer sin dejar ninguna pista de qué falló.
fn jpeg_data_url(bgra_topdown: &[u8], w: i32, h: i32) -> String {
    use base64::Engine as _;
    let mut rgb = vec![0u8; w as usize * h as usize * 3];
    for px in 0..(w as usize * h as usize) {
        let si = px * 4;
        let di = px * 3;
        rgb[di] = bgra_topdown[si + 2];
        rgb[di + 1] = bgra_topdown[si + 1];
        rgb[di + 2] = bgra_topdown[si];
    }
    let mut jpeg_bytes: Vec<u8> = Vec::new();
    match image::RgbImage::from_raw(w as u32, h as u32, rgb) {
        Some(img) => {
            let mut encoder = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut jpeg_bytes, 85);
            if let Err(e) = encoder.encode_image(&img) {
                eprintln!("capture: no se pudo codificar el JPEG de fondo de la superposición: {e}");
            }
        }
        None => {
            eprintln!("capture: el buffer capturado no tiene el tamaño esperado para el fondo JPEG de la superposición ({w}x{h})");
        }
    }
    let b64 = base64::engine::general_purpose::STANDARD.encode(&jpeg_bytes);
    format!("data:image/jpeg;base64,{b64}")
}

#[tauri::command]
pub async fn cap_start_region_capture(app: AppHandle, mode: String) -> Result<(), String> {
    #[cfg(windows)]
    {
        cap_cancel(app.clone()).await?;

        let (ox, oy, vw, vh) = gdi::virtual_screen_bounds();
        let raw = gdi::capture_region(ox, oy, vw, vh)?;

        let mode_for_ui = mode.clone();
        if let Ok(mut g) = FROZEN.lock() {
            *g = Some(FrozenCapture { raw: raw.bgra.clone(), origin_x: ox, origin_y: oy, width: vw, height: vh, mode });
        }

        let monitors = app.available_monitors().map_err(|e| e.to_string())?;
        let mut labels = Vec::new();
        for (i, m) in monitors.iter().enumerate() {
            let sf = m.scale_factor();
            let pos = m.position();
            let size = m.size();
            // Recorta del buffer congelado la porción que corresponde a
            // ESTE monitor, para que el fondo de su ventana de selección
            // muestre exactamente lo que había ahí (una foto fija, no una
            // vista en vivo -- comportamiento estándar de cualquier
            // herramienta de recorte).
            let local_x = pos.x - ox;
            let local_y = pos.y - oy;
            let crop = crop_bgra(&raw.bgra, vw, vh, local_x, local_y, size.width as i32, size.height as i32);
            let data_url = jpeg_data_url(&crop, size.width as i32, size.height as i32);

            let label = format!("sys-capture-{i}");
            let win = WebviewWindowBuilder::new(&app, &label, WebviewUrl::App("capture.html".into()))
                .position(pos.x as f64 / sf, pos.y as f64 / sf)
                .inner_size(size.width as f64 / sf, size.height as f64 / sf)
                .decorations(false)
                .always_on_top(true)
                .skip_taskbar(true)
                .resizable(false)
                .focused(true)
                // FIX (bug reportado -- "se abre una pestaña en blanco por
                // un segundo, como si se estuviera abriendo una app"): sin
                // esto, WebView2 pinta un blanco liso hasta que termina de
                // cargar capture.html y recién ahí aplica el fondo negro
                // del <body> -- ese blanco de un instante es justo lo que
                // se veía como "se abre una app". background_color fija el
                // color de fondo NATIVO de la ventana (a nivel del propio
                // WebView2, antes de que cargue una sola línea de HTML/CSS),
                // así el primer frame que se llega a ver ya es negro, no
                // blanco -- sin depender de ningún permiso ni de JS.
                .background_color(tauri::window::Color(0, 0, 0, 255))
                .visible(true)
                .initialization_script(&format!(
                    // NUEVO: se manda la posición ABSOLUTA del monitor (en
                    // píxeles físicos, mismo espacio que usa GDI/GetSystemMetrics)
                    // + su factor de escala -- capture.html arrastra en
                    // píxeles CSS (lógicos), así que necesita el factor
                    // para reconvertir a físicos antes de mandarle las
                    // coordenadas de vuelta a cap_finish_region_capture.
                    "window.__ALEJO_CAPTURE_BG__={:?};window.__ALEJO_CAPTURE_POS__={{x:{},y:{}}};window.__ALEJO_CAPTURE_SF__={};window.__ALEJO_CAPTURE_MODE__={:?};",
                    data_url, pos.x, pos.y, sf, mode_for_ui
                ))
                .build()
                .map_err(|e| format!("No se pudo crear la ventana de selección: {e}"))?;
            let _ = win.set_focus();
            labels.push(label);
        }
        if let Ok(mut g) = CAPTURE_WINDOWS.lock() {
            *g = labels;
        }
        Ok(())
    }
    #[cfg(not(windows))]
    {
        linux_capture::start(app, mode).await
    }
}

// ══════════════════════════════════════════════════════════════════════════
//  Capturas en Linux -- a diferencia de Windows (overlay propio dibujado a
//  mano sobre un buffer BitBlt congelado, ver gdi/FROZEN arriba), aquí se
//  delega la SELECCIÓN en sí a `spectacle` (siempre presente en KDE, que es
//  el entorno de este usuario -- reimplementar un selector de región propio
//  encima de X11/Wayland desde cero sería reinventar exactamente lo que
//  spectacle ya resuelve bien, con overlay nativo por monitor incluido).
//  Esta llamada queda corriendo hasta que el usuario termina de arrastrar
//  (o cancela con Escape) -- no hace falta ninguna ventana propia ni el
//  comando aparte cap_finish_region_capture que sí necesita Windows: el
//  resultado se arma completo aquí mismo y se manda por el mismo evento
//  "sys-capture-result" que el frontend ya escucha (ver wireCaptureResultListener,
//  Sistema/ui.js) sin importarle si vino de una ventana de selección o de aquí.
#[cfg(not(windows))]
mod linux_capture {
    use std::process::Stdio;
    use tauri::{AppHandle, Emitter};
    use tokio::process::Command;

    async fn which(bin: &str) -> bool {
        Command::new("which")
            .arg(bin)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .await
            .map(|s| s.success())
            .unwrap_or(false)
    }

    #[derive(Clone, Copy, PartialEq, Debug)]
    enum Grabber { Spectacle, GnomeScreenshot, Flameshot, GrimSlurp, Maim, Scrot, ImageMagick }

    /// Elige la primera herramienta disponible, empezando por la que
    /// corresponde a la sesión y al escritorio actuales.
    async fn detect_grabber() -> Option<Grabber> {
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
            Grabber::Spectacle => {
                let mut c = Command::new("spectacle");
                c.args(["-b", "-n", "-r", "-o"]).arg(path);
                run_quiet(c).await
            }
            Grabber::GnomeScreenshot => {
                let mut c = Command::new("gnome-screenshot");
                c.args(["-a", "-f"]).arg(path);
                run_quiet(c).await
            }
            Grabber::Maim => {
                let mut c = Command::new("maim");
                c.arg("-s").arg(path);
                run_quiet(c).await
            }
            Grabber::Scrot => {
                let mut c = Command::new("scrot");
                c.args(["-s", "-o"]).arg(path);
                run_quiet(c).await
            }
            Grabber::ImageMagick => {
                let mut c = Command::new("import");
                c.arg(path);
                run_quiet(c).await
            }
            Grabber::Flameshot => {
                // --raw escribe el PNG en la salida estándar al aceptar.
                let out = Command::new("flameshot")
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
                let region = Command::new("slurp")
                    .stdin(Stdio::null())
                    .stderr(Stdio::null())
                    .output()
                    .await;
                let Ok(r) = region else { return false };
                let geom = String::from_utf8_lossy(&r.stdout).trim().to_string();
                if !r.status.success() || geom.is_empty() { return false; }
                let mut c = Command::new("grim");
                c.args(["-g", &geom]).arg(path);
                run_quiet(c).await
            }
        }
    }

    fn copy_image_file_to_clipboard(app: &AppHandle, path: &std::path::Path) -> bool {
        use tauri_plugin_clipboard_manager::ClipboardExt;
        let Ok(img) = image::open(path) else { return false };
        let rgba = img.to_rgba8();
        let (w, h) = (rgba.width(), rgba.height());
        let tauri_img = tauri::image::Image::new_owned(rgba.into_raw(), w, h);
        app.clipboard().write_image(&tauri_img).is_ok()
    }

    fn emit_result(app: &AppHandle, ok: bool, mode: &str, text: Option<String>, error: Option<String>) {
        let _ = app.emit(
            "sys-capture-result",
            serde_json::json!({ "ok": ok, "mode": mode, "text": text, "error": error }),
        );
    }

    pub async fn start(app: AppHandle, mode: String) -> Result<(), String> {
        // FIX (auditoría -- `mode` sin validar antes de usarlo para armar
        // una ruta de archivo): el frontend siempre manda uno de estos tres
        // valores (ver doCapture, Sistema/ui.js), pero cualquier comando
        // Tauri es superficie de IPC -- nada obliga a que solo llegue lo
        // que el frontend actual manda. Antes `mode` se pegaba tal cual en
        // el nombre del archivo temporal; ahora se valida aquí, antes de
        // tocar nada, y ya ni siquiera se usa para el nombre (ver
        // temp_capture_path, arriba) -- doble cierre del mismo hueco.
        if !matches!(mode.as_str(), "screenshot" | "ocr" | "qr") {
            return Err(format!("Modo de captura desconocido: {mode}"));
        }
        let Some(grabber) = detect_grabber().await else {
            let err = "No se encontró ninguna herramienta de captura. Instala una: spectacle (KDE), gnome-screenshot (GNOME), grim y slurp (Sway, Hyprland), flameshot, maim o scrot".to_string();
            emit_result(&app, false, &mode, None, Some(err.clone()));
            return Err(err);
        };

        if mode == "screenshot" && grabber == Grabber::Spectacle {
            // -c: copiar directo al portapapeles, sin pasar por archivo.
            let status = Command::new("spectacle")
                .args(["-b", "-n", "-r", "-c"])
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .stdin(Stdio::null())
                .status()
                .await;
            let ok = status.map(|s| s.success()).unwrap_or(false);
            // Si se canceló (Escape) no hay "error" real que mostrar: mismo
            // criterio que el frontend usa para Windows.
            emit_result(&app, ok, "screenshot", None, None);
            return Ok(());
        }

        // El resto de casos necesita el archivo de verdad: OCR y QR lo leen,
        // y con las demás herramientas la captura se copia desde él.
        let tmp_path = super::temp_capture_path("alejo-cap");
        let spawned_ok = grab_region_to_file(grabber, &tmp_path).await;
        if !spawned_ok || !tmp_path.exists() {
            let _ = std::fs::remove_file(&tmp_path);
            emit_result(&app, false, &mode, None, Some("Se canceló la selección".to_string()));
            return Ok(());
        }

        if mode == "screenshot" {
            let copied = copy_image_file_to_clipboard(&app, &tmp_path);
            let _ = std::fs::remove_file(&tmp_path);
            emit_result(&app, copied, "screenshot", None, if copied { None } else { Some("No se pudo copiar la captura al portapapeles".to_string()) });
            return Ok(());
        }

        let result: Result<String, String> =
            if mode == "qr" { decode_qr_file(&tmp_path) } else { ocr_file(&tmp_path).await };
        let _ = std::fs::remove_file(&tmp_path);

        match result {
            Ok(text) => {
                use tauri_plugin_clipboard_manager::ClipboardExt;
                let _ = app.clipboard().write_text(text.clone());
                emit_result(&app, true, &mode, Some(text), None);
            }
            Err(e) => emit_result(&app, false, &mode, None, Some(e)),
        }
        Ok(())
    }

    fn decode_qr_file(path: &std::path::Path) -> Result<String, String> {
        let img = image::open(path).map_err(|e| format!("No se pudo leer la captura: {e}"))?.to_luma8();
        let mut prepared = rqrr::PreparedImage::prepare(img);
        for grid in prepared.detect_grids() {
            if let Ok((_, content)) = grid.decode() {
                return Ok(content);
            }
        }
        Err("No se encontró ningún código QR en la selección".to_string())
    }

    async fn ocr_file(path: &std::path::Path) -> Result<String, String> {
        if !which("tesseract").await {
            return Err("No se encontró \"tesseract\" -- instálalo con tu gestor de paquetes (ej. sudo pacman -S tesseract tesseract-data-spa) para poder escanear texto".to_string());
        }
        let out = Command::new("tesseract")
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
}

// ══════════════════════════════════════════════════════════════════════════
//  Selector de color de pantalla en Linux -- reemplazo de `window.EyeDropper`
//  (API nativa del navegador que SOLO existe en Chromium/WebView2, ver el
//  bug reportado "tu WebView no soporta el selector de color de pantalla"
//  en GeneradorGDD/storyboard.js). WebKitGTK (el motor real detrás del
//  WebView en Linux) no la implementa y no tiene fecha para hacerlo.
// ══════════════════════════════════════════════════════════════════════════
#[cfg(not(windows))]
#[tauri::command]
pub async fn cap_pick_screen_color() -> Result<String, String> {
    use std::process::Stdio;
    use tokio::process::Command;

    let which_ok = Command::new("which")
        .arg("spectacle")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .await
        .map(|s| s.success())
        .unwrap_or(false);
    if !which_ok {
        return Err("No se encontró \"spectacle\" -- instálalo con tu gestor de paquetes para poder elegir un color de la pantalla".to_string());
    }

    // Reutiliza el mismo mecanismo que OCR/QR (ver linux_capture::start) --
    // el usuario arrastra un recuadro CHIQUITO sobre el color que quiere
    // (no hace falta un clic de un solo píxel exacto, ver por qué abajo).
    let tmp_path = temp_capture_path("alejo-colorpick");
    let status = Command::new("spectacle")
        .args(["-b", "-n", "-r", "-o"])
        .arg(&tmp_path)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .stdin(Stdio::null())
        .status()
        .await;
    let spawned_ok = status.map(|s| s.success()).unwrap_or(false);
    if !spawned_ok || !tmp_path.exists() {
        let _ = std::fs::remove_file(&tmp_path);
        return Err("Se canceló la selección".to_string());
    }

    // Promedio de TODOS los píxeles del recuadro elegido, no un único
    // píxel -- a diferencia de un EyeDropper de verdad (que sigue al mouse
    // en vivo hasta el clic), aquí lo único que se puede pedirle a
    // spectacle en modo de fondo es un recuadro arrastrado -- promediar es
    // más tolerante a que el recuadro no haya quedado perfecto que exigir
    // un arrastre de un solo píxel exacto.
    let result = (|| -> Result<String, String> {
        let img = image::open(&tmp_path).map_err(|e| format!("No se pudo leer la captura: {e}"))?.to_rgb8();
        let (mut r, mut g, mut b, mut n) = (0u64, 0u64, 0u64, 0u64);
        for px in img.pixels() {
            r += px[0] as u64;
            g += px[1] as u64;
            b += px[2] as u64;
            n += 1;
        }
        if n == 0 {
            return Err("La selección quedó vacía".to_string());
        }
        Ok(format!("#{:02x}{:02x}{:02x}", (r / n) as u8, (g / n) as u8, (b / n) as u8))
    })();
    let _ = std::fs::remove_file(&tmp_path);
    result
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

#[derive(Serialize)]
pub struct CaptureResult {
    pub mode: String,
    pub text: Option<String>, // resultado de OCR/QR, si aplica
}

#[tauri::command]
pub async fn cap_finish_region_capture(app: AppHandle, x: i32, y: i32, w: i32, h: i32) -> Result<CaptureResult, String> {
    #[cfg(windows)]
    {
        let frozen = {
            let mut g = FROZEN.lock().map_err(|_| "lock envenenado".to_string())?;
            g.take()
        };
        cap_close_windows(&app);
        let Some(frozen) = frozen else { return Err("No hay ninguna captura en curso".to_string()) };
        if w < 4 || h < 4 {
            return Err("La selección es demasiado chica".to_string());
        }
        let local_x = x - frozen.origin_x;
        let local_y = y - frozen.origin_y;
        let crop = crop_bgra(&frozen.raw, frozen.width, frozen.height, local_x, local_y, w, h);

        // NUEVO: la ventana de selección (la que originó este comando) ya
        // se cerró un par de líneas más arriba (cap_close_windows) -- así
        // que su propia promesa de invoke() puede no sobrevivir para
        // mostrar el resultado. Se manda TAMBIÉN por evento, que la
        // herramienta Sistema (ventana principal, sigue viva) escucha
        // mientras está montada -- así el resultado de OCR/QR llega pase
        // lo que pase con la ventanita de selección.
        let result: Result<CaptureResult, String> = match frozen.mode.as_str() {
            "qr" => {
                let text = decode_qr(&crop, w, h);
                if let Some(t) = &text {
                    let _ = clip::copy_text(t);
                }
                match text {
                    Some(t) => Ok(CaptureResult { mode: "qr".to_string(), text: Some(t) }),
                    None => Err("No se encontró ningún código QR en la selección".to_string()),
                }
            }
            "ocr" => match ocr_recognize(&crop, w, h).await {
                Ok(text) => {
                    let _ = clip::copy_text(&text);
                    Ok(CaptureResult { mode: "ocr".to_string(), text: Some(text) })
                }
                Err(e) => Err(e),
            },
            _ => match clip::copy_image(&crop, w, h) {
                Ok(()) => Ok(CaptureResult { mode: "screenshot".to_string(), text: None }),
                Err(e) => Err(e),
            },
        };
        let _ = app.emit(
            "sys-capture-result",
            match &result {
                Ok(r) => serde_json::json!({ "ok": true, "mode": r.mode, "text": r.text }),
                Err(e) => serde_json::json!({ "ok": false, "mode": frozen.mode, "error": e }),
            },
        );
        result
    }
    #[cfg(not(windows))]
    {
        Err("No soportado en esta plataforma".to_string())
    }
}

#[tauri::command]
pub async fn cap_cancel(app: AppHandle) -> Result<(), String> {
    #[cfg(windows)]
    if let Ok(mut g) = FROZEN.lock() {
        *g = None;
    }
    cap_close_windows(&app);
    Ok(())
}

fn cap_close_windows(app: &AppHandle) {
    let labels = { CAPTURE_WINDOWS.lock().map(|mut g| std::mem::take(&mut *g)).unwrap_or_default() };
    for label in labels {
        if let Some(w) = app.get_webview_window(&label) {
            let _ = w.close();
        }
    }
}

pub fn cleanup_on_exit(app: &AppHandle) {
    cap_close_windows(app);
}

// ══════════════════════════════════════════════════════════════════════════
//  Código QR -- decodificado en el propio proceso (crate `rqrr`), nada sale
//  de la máquina.
// ══════════════════════════════════════════════════════════════════════════
#[cfg(windows)]
fn decode_qr(bgra_topdown: &[u8], w: i32, h: i32) -> Option<String> {
    let mut luma = image::GrayImage::new(w as u32, h as u32);
    for y in 0..h as u32 {
        for x in 0..w as u32 {
            let i = ((y as usize * w as usize) + x as usize) * 4;
            if i + 3 >= bgra_topdown.len() {
                continue;
            }
            let (b, g, r) = (bgra_topdown[i] as f32, bgra_topdown[i + 1] as f32, bgra_topdown[i + 2] as f32);
            let l = (0.11 * b + 0.59 * g + 0.3 * r).round() as u8;
            luma.put_pixel(x, y, image::Luma([l]));
        }
    }
    let mut img = rqrr::PreparedImage::prepare(luma);
    let grids = img.detect_grids();
    for grid in grids {
        if let Ok((_, content)) = grid.decode() {
            return Some(content);
        }
    }
    None
}

// ══════════════════════════════════════════════════════════════════════════
//  OCR -- Windows.Media.Ocr vía PowerShell (WinRT). Escribe la selección a
//  un PNG TEMPORAL (único intermedio que toca el disco en toda esta
//  herramienta) solo porque la API de OCR necesita un StorageFile/stream
//  para leer la imagen -- se borra apenas termina, éxito o error.
// ══════════════════════════════════════════════════════════════════════════
#[cfg(windows)]
async fn ocr_recognize(bgra_topdown: &[u8], w: i32, h: i32) -> Result<String, String> {
    let data_url = png_data_url(bgra_topdown, w, h)?;
    let b64 = data_url.trim_start_matches("data:image/png;base64,");
    let png_bytes = {
        use base64::Engine as _;
        base64::engine::general_purpose::STANDARD.decode(b64).map_err(|e| e.to_string())?
    };
    let tmp_path = temp_capture_path("alejo-ocr");
    std::fs::write(&tmp_path, &png_bytes).map_err(|e| e.to_string())?;
    let path_str = tmp_path.to_string_lossy().replace('\'', "''");

    let script = format!(
        r#"
$ErrorActionPreference = 'Stop'
try {{
    Add-Type -AssemblyName System.Runtime.WindowsRuntime
    $asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {{ $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetGenericArguments().Count -eq 1 }})[0]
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
    if (-not $engine) {{ "ERROR:No hay ningún paquete de idioma de OCR instalado (Configuración > Hora e idioma > Idioma y región)"; exit }}
    $result = Await ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
    $result.Text
}} catch {{
    "ERROR:" + $_.Exception.Message
}}
"#
    );
    let out = run_powershell(&script).await;
    let _ = std::fs::remove_file(&tmp_path);
    let out = out?;
    let trimmed = out.trim();
    if trimmed.starts_with("ERROR:") {
        return Err(trimmed.trim_start_matches("ERROR:").trim().to_string());
    }
    if trimmed.is_empty() {
        return Err("No se reconoció ningún texto en la selección".to_string());
    }
    Ok(trimmed.to_string())
}
