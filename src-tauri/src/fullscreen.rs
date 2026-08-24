// fullscreen.rs — pantalla completa "a mano" con Win32 nativo, en vez de
// window.setFullscreen() de Tauri/tao.
//
// Por qué no usar el de Tauri: probado en vivo en otro proyecto (Sonora,
// reproductor de música con Tauri 2 + Rust) — al pedir fullscreen mientras
// la ventana ya estaba MAXIMIZADA, quedaba una franja negra del alto de la
// barra de tareas en un borde del monitor. Causa raíz: tao intenta
// "desmaximizar" primero llamando a unmaximize() (ShowWindow(SW_RESTORE)
// por dentro) — esa llamada devuelve el control de inmediato, pero DWM
// sigue animando la restauración en otro hilo un instante más. El pedido
// de fullscreen llegaba antes de que esa animación terminara, así que
// Windows todavía tenía datos viejos del tamaño/posición real y calculaba
// mal el rectángulo final.
//
// Solución (la misma que se aplicó en Sonora):
//   1. Si la ventana está maximizada, restaurarla con SetWindowPlacement
//      (no ShowWindow(SW_RESTORE)) — cambia el estado de una sola vez, de
//      forma síncrona y SIN ninguna animación de por medio (es lo mismo
//      que usa Windows para restaurar sesiones o en Alt+Tab).
//   2. Leer el estilo de la ventana (GWL_STYLE) DESPUÉS de ese restore, no
//      antes — si se reusara el estilo capturado antes, todavía tendría el
//      bit WS_MAXIMIZE prendido, y al sacarle los bordes se "reintroduce"
//      el estado maximizado justo en ese momento: Windows termina
//      corrigiendo la ventana al área de trabajo (rcWork, que excluye la
//      barra de tareas) en vez de al monitor completo.
//   3. Sacarle a mano los bits de estilo de bordes/título/barra de sistema
//      (WS_CAPTION, WS_THICKFRAME, WS_MINIMIZEBOX, WS_MAXIMIZEBOX,
//      WS_SYSMENU).
//   4. SetWindowPos contra el rectángulo COMPLETO del monitor (rcMonitor),
//      no el área de trabajo (rcWork) — así cubre la barra de tareas de
//      verdad en vez de depender de que Windows/tao decidan bien el
//      tamaño.
// El estado anterior (estilo, posición/tamaño, si estaba maximizada) se
// guarda para devolver la ventana exactamente a como estaba al salir.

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

static SAVED: Mutex<Option<SavedState>> = Mutex::new(None);

fn get_hwnd(win: &WebviewWindow) -> Result<HWND, String> {
    win.hwnd().map(|h| HWND(h.0)).map_err(|e| e.to_string())
}

pub fn is_fullscreen() -> bool {
    SAVED.lock().map(|g| g.is_some()).unwrap_or(false)
}

pub fn enter(win: &WebviewWindow) -> Result<(), String> {
    if is_fullscreen() {
        return Ok(());
    }
    let hwnd = get_hwnd(win)?;

    unsafe {
        let mut placement = WINDOWPLACEMENT {
            length: std::mem::size_of::<WINDOWPLACEMENT>() as u32,
            ..Default::default()
        };
        GetWindowPlacement(hwnd, &mut placement).map_err(|e| e.to_string())?;

        // Paso 1: restaurar SÍNCRONO (sin animación) si estaba maximizada,
        // ANTES de tocar nada de estilo.
        if placement.showCmd == SW_SHOWMAXIMIZED.0 as u32 {
            let mut restore = placement;
            restore.showCmd = SW_SHOWNORMAL.0 as u32;
            let _ = SetWindowPlacement(hwnd, &restore);
        }

        // Paso 2: leer el estilo DESPUÉS del restore de arriba.
        let style = GetWindowLongPtrW(hwnd, GWL_STYLE);

        {
            let mut g = SAVED.lock().map_err(|_| "lock envenenado".to_string())?;
            *g = Some(SavedState { style, placement });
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
    let saved = {
        let mut g = SAVED.lock().map_err(|_| "lock envenenado".to_string())?;
        g.take()
    };
    let Some(saved) = saved else { return Ok(()) };
    let hwnd = get_hwnd(win)?;

    unsafe {
        SetWindowLongPtrW(hwnd, GWL_STYLE, saved.style);
        // SetWindowPlacement (no ShowWindow) -- misma razón que al entrar:
        // cambia todo de una, sin animación, evitando que un pedido
        // posterior (ej. el usuario vuelve a pedir fullscreen enseguida)
        // encuentre a Windows a mitad de una restauración.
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
    if is_fullscreen() {
        exit(win)?;
        Ok(false)
    } else {
        enter(win)?;
        Ok(true)
    }
}
