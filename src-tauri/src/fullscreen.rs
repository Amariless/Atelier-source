// Pantalla completa con Win32 nativo: setFullscreen() de tao deja una franja sin
// cubrir si la ventana estaba maximizada. Se guarda estilo, posición y estado
// para restaurarlos al salir.

use std::collections::HashMap;
use std::sync::Mutex;
use tauri::WebviewWindow;
use windows::Win32::Foundation::{HWND, RECT};
use windows::Win32::Graphics::Gdi::{
    GetMonitorInfoW, MonitorFromWindow, MONITORINFO, MONITOR_DEFAULTTONEAREST,
};
use windows::Win32::UI::WindowsAndMessaging::{
    GetWindowLongPtrW, GetWindowPlacement, SetWindowLongPtrW, SetWindowPlacement, SetWindowPos,
    GWL_STYLE, SW_SHOWMAXIMIZED, SW_SHOWNORMAL, SWP_FRAMECHANGED, SWP_NOACTIVATE, SWP_NOMOVE,
    SWP_NOOWNERZORDER, SWP_NOSIZE, SWP_NOZORDER, WINDOWPLACEMENT, WS_CAPTION, WS_MAXIMIZEBOX,
    WS_MINIMIZEBOX, WS_SYSMENU, WS_THICKFRAME,
};

struct SavedState {
    style: isize,
    placement: WINDOWPLACEMENT,
}

// Un estado guardado por ventana: varias pueden pedir pantalla completa a la
// vez.
static SAVED: Mutex<Option<HashMap<String, SavedState>>> = Mutex::new(None);

fn get_hwnd(win: &WebviewWindow) -> Result<HWND, String> {
    win.hwnd().map(|h| HWND(h.0)).map_err(|e| e.to_string())
}

pub fn is_fullscreen_for(label: &str) -> bool {
    SAVED
        .lock()
        .map(|g| g.as_ref().map(|m| m.contains_key(label)).unwrap_or(false))
        .unwrap_or(false)
}

pub fn enter(win: &WebviewWindow) -> Result<(), String> {
    let label = win.label().to_string();
    if is_fullscreen_for(&label) {
        return Ok(());
    }
    let hwnd = get_hwnd(win)?;

    unsafe {
        let mut placement = WINDOWPLACEMENT {
            length: std::mem::size_of::<WINDOWPLACEMENT>() as u32,
            ..Default::default()
        };
        GetWindowPlacement(hwnd, &mut placement).map_err(|e| e.to_string())?;

        // Restaura sin animación si estaba maximizada, antes de tocar el estilo.
        if placement.showCmd == SW_SHOWMAXIMIZED.0 as u32 {
            let mut restore = placement;
            restore.showCmd = SW_SHOWNORMAL.0 as u32;
            let _ = SetWindowPlacement(hwnd, &restore);
        }

        // Paso 2: leer el estilo DESPUÉS del restore de arriba.
        let style = GetWindowLongPtrW(hwnd, GWL_STYLE);

        {
            let mut g = SAVED.lock().map_err(|_| "lock envenenado".to_string())?;
            g.get_or_insert_with(HashMap::new).insert(label.clone(), SavedState { style, placement });
        }

        // Paso 3: sacar bordes/título/barra de sistema.
        let border_bits = (WS_CAPTION.0 | WS_THICKFRAME.0 | WS_MINIMIZEBOX.0 | WS_MAXIMIZEBOX.0 | WS_SYSMENU.0) as isize;
        SetWindowLongPtrW(hwnd, GWL_STYLE, style & !border_bits);

        // Paso 4: SetWindowPos contra el monitor COMPLETO (rcMonitor, no
        // rcWork -- ese excluye la barra de tareas).
        let hmonitor = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
        let mut mi = MONITORINFO {
            cbSize: std::mem::size_of::<MONITORINFO>() as u32,
            ..Default::default()
        };
        let _ = GetMonitorInfoW(hmonitor, &mut mi);
        let r: RECT = mi.rcMonitor;
        let _ = SetWindowPos(
            hwnd,
            None,
            r.left,
            r.top,
            r.right - r.left,
            r.bottom - r.top,
            SWP_FRAMECHANGED | SWP_NOZORDER | SWP_NOACTIVATE | SWP_NOOWNERZORDER,
        );
    }
    Ok(())
}

pub fn exit(win: &WebviewWindow) -> Result<(), String> {
    let label = win.label().to_string();
    let saved = {
        let mut g = SAVED.lock().map_err(|_| "lock envenenado".to_string())?;
        g.as_mut().and_then(|m| m.remove(&label))
    };
    let Some(saved) = saved else { return Ok(()) };
    let hwnd = get_hwnd(win)?;

    unsafe {
        SetWindowLongPtrW(hwnd, GWL_STYLE, saved.style);
        // SetWindowPlacement aplica todo de una vez, sin animación.
        let _ = SetWindowPlacement(hwnd, &saved.placement);
        let _ = SetWindowPos(
            hwnd,
            None,
            0,
            0,
            0,
            0,
            SWP_FRAMECHANGED | SWP_NOZORDER | SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE,
        );
    }
    Ok(())
}

pub fn toggle(win: &WebviewWindow) -> Result<bool, String> {
    if is_fullscreen_for(win.label()) {
        exit(win)?;
        Ok(false)
    } else {
        enter(win)?;
        Ok(true)
    }
}
