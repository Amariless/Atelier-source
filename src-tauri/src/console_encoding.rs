// console_encoding.rs — decodificar la salida de un subproceso de consola.
//
// FIX (auditoría -- código duplicado): esto vivía copiado literal en
// kdeconnect.rs Y systool.rs, cada uno con su propia versión (windows y
// not(windows)) de exactamente la misma función. Se mueve aquí una sola vez
// -- ambos ahora llaman a console_encoding::decode_console_bytes.
//
// kdeconnect-cli/tasklist/etc. son apps de consola en Windows -- su salida
// sale en el codepage OEM activo (CP850 en una instalación en español, por
// ejemplo -- confirmado a mano con `chcp` en esta máquina), NO UTF-8.
// Decodificar eso como UTF-8 a lo bruto (String::from_utf8_lossy) rompe
// cualquier nombre con tilde/ñ (símbolo de reemplazo) -- se decodifica a
// mano con el codepage real que Windows está usando (GetOEMCP +
// MultiByteToWideChar).

#[cfg(windows)]
pub(crate) fn decode_console_bytes(bytes: &[u8]) -> String {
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
pub(crate) fn decode_console_bytes(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes).to_string()
}
