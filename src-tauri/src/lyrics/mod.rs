// ══════════════════════════════════════════════════════════════════════════
//  lyrics/ — Letras SINCRONIZADAS (con timestamp por línea, no solo texto
//  plano) para el reproductor/gestor de música.
//
//  Comando expuesto: get_synced_lyrics(artist, title, album?, duration_secs?)
//  -> prueba varias fuentes EN ORDEN DE PRIORIDAD hasta encontrar una con
//  sincronía REAL, y devuelve la mejor que haya encontrado (o null si
//  ninguna fuente tuvo nada). Corre en el backend de Rust a propósito -- no
//  en el frontend -- para no pelear con CORS/red desde el WebView.
//
//  Fuentes (ver cada archivo para el detalle):
//    1. lrclib.rs      — LRCLIB (api pública, gratis, hecha justo para esto).
//    2. netease.rs     — NetEase Cloud Music (endpoints públicos no
//                         oficiales, pero estables y muy usados).
//    3. musixmatch.rs  — Musixmatch (endpoints PRIVADOS reverse-engineered,
//                         fuera de sus términos de uso -- ver el comentario
//                         grande al principio de ese archivo. Aislado a
//                         propósito en su propio archivo para poder
//                         desactivarlo/borrarlo de un tirón si se rompe).
//
//  DISEÑO IMPORTANTE (aprendido de un bug real en Sonora, la app hermana):
//  una sincronía INVENTADA (repartida pareja a lo largo de la duración
//  porque ninguna fuente tenía timestamps reales) NUNCA debe tratarse con
//  la misma prioridad que una sincronía REAL. Por eso se prueban TODAS las
//  fuentes de la lista antes de resignarse al reparto sintético -- ver el
//  cuerpo de get_synced_lyrics más abajo -- y el resultado siempre trae
//  is_real_sync para que el frontend pueda mostrarlo distinto si hace falta.
// ══════════════════════════════════════════════════════════════════════════

mod lrclib;
mod musixmatch;
mod netease;

use once_cell::sync::Lazy;
use regex::Regex;
use serde::Serialize;

// Cliente HTTP propio de este módulo (separado del de metadata.rs) -- User-
// Agent identificable y timeout por pedido de 8s, como pide el diseño, para
// que una fuente caída no cuelgue la búsqueda entera.
pub(crate) static HTTP: Lazy<reqwest::Client> = Lazy::new(|| {
    reqwest::Client::builder()
        .user_agent("AlejoTools-SyncedLyrics/1.0 (aplicacion de escritorio local)")
        .timeout(std::time::Duration::from_secs(8))
        .build()
        .expect("no se pudo construir el cliente HTTP de lyrics")
});

#[derive(Serialize, Clone)]
pub struct LyricsLine {
    pub time_ms: u64,
    pub text: String,
}

#[derive(Serialize, Clone)]
pub struct SyncedLyricsResult {
    pub source: String,
    // true = timestamps reales de una fuente. false = reparto sintético
    // (última opción, solo si NINGUNA fuente tuvo sincronía real).
    pub is_real_sync: bool,
    pub lines: Vec<LyricsLine>,
    pub plain_text: String,
}

#[derive(Serialize)]
pub struct SyncedLyricsResponse {
    pub result: Option<SyncedLyricsResult>,
    // Avisos tipo "Musixmatch parece haber dejado de funcionar" -- ver
    // musixmatch.rs. Vacío en el caso normal (fuente sin resultado para
    // esta canción puntual no es un warning, es solo "no tenía nada").
    pub warnings: Vec<String>,
}

pub(crate) enum SourceLyrics {
    Synced(Vec<LyricsLine>),
    Plain(String),
    None,
}

// -- Limpieza de sufijos comunes que rompen el match ------------------------
// "(feat. X)", "feat. X" sin paréntesis, "- Remastered 2011", "(Live)",
// "[Live]", "(Radio Edit)", etc. -- cada fuente prueba primero con el texto
// tal cual y, si no da nada, reintenta con esta versión limpia.
static PAREN_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"[\(\[][^\)\]]*[\)\]]").unwrap());
static FEAT_TAIL_RE: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"(?i)\s+(feat\.?|ft\.?|featuring)\s+.*$").unwrap());

pub(crate) fn clean_query(s: &str) -> String {
    let no_paren = PAREN_RE.replace_all(s, " ");
    let no_feat = FEAT_TAIL_RE.replace(&no_paren, "");
    let no_dash_suffix = match no_feat.rfind(" - ") {
        Some(i) => no_feat[..i].to_string(),
        None => no_feat.to_string(),
    };
    no_dash_suffix
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .trim()
        .to_string()
}

pub(crate) fn norm(s: &str) -> String {
    let folded: String = s
        .chars()
        .map(|c| match c {
            'á' | 'à' | 'ä' | 'â' => 'a',
            'é' | 'è' | 'ë' | 'ê' => 'e',
            'í' | 'ì' | 'ï' | 'î' => 'i',
            'ó' | 'ò' | 'ö' | 'ô' => 'o',
            'ú' | 'ù' | 'ü' | 'û' => 'u',
            'ñ' => 'n',
            c => c,
        })
        .collect::<String>()
        .to_lowercase();
    folded
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == ' ' { c } else { ' ' })
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

pub(crate) fn loose_match(a: &str, b: &str) -> bool {
    let na = norm(a);
    let nb = norm(b);
    if na.is_empty() || nb.is_empty() {
        return false;
    }
    if na == nb {
        return true;
    }
    let (shorter, longer) = if na.len() <= nb.len() { (&na, &nb) } else { (&nb, &na) };
    shorter.len() >= 3 && longer.contains(shorter.as_str())
}

// -- Parseo de formato LRC ---------------------------------------------
// Soporta múltiples marcas de tiempo por línea ("[00:12.00][00:45.00]texto",
// típico de coros repetidos) y 1-3 dígitos de fracción de segundo.
static LRC_TS_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]").unwrap());

pub(crate) fn parse_lrc(lrc: &str) -> Vec<LyricsLine> {
    let mut out = Vec::new();
    for line in lrc.lines() {
        // Líneas de metadata LRC ("[ar:...]", "[ti:...]", "[al:...]",
        // "[by:...]", "[re:...]", "[ve:...]") pueden matchear el regex de
        // timestamp por accidente si el campo tiene 2 letras+2 dígitos --
        // se descartan porque no son texto cantado real.
        let tag = line.trim_start().get(1..3);
        if matches!(tag, Some("ar") | Some("ti") | Some("al") | Some("by") | Some("re") | Some("ve") | Some("le")) {
            continue;
        }

        let mut times: Vec<u64> = Vec::new();
        let mut last_end = 0usize;
        for caps in LRC_TS_RE.captures_iter(line) {
            let mm: u64 = caps[1].parse().unwrap_or(0);
            let ss: u64 = caps[2].parse().unwrap_or(0);
            let frac_str = caps.get(3).map(|m| m.as_str()).unwrap_or("0");
            let frac_ms: u64 = match frac_str.len() {
                1 => frac_str.parse::<u64>().unwrap_or(0) * 100,
                2 => frac_str.parse::<u64>().unwrap_or(0) * 10,
                _ => frac_str.parse::<u64>().unwrap_or(0).min(999),
            };
            times.push((mm * 60 + ss) * 1000 + frac_ms);
            last_end = caps.get(0).unwrap().end();
        }
        if times.is_empty() {
            continue;
        }
        let text = line[last_end..].trim().to_string();
        for t in times {
            out.push(LyricsLine { time_ms: t, text: text.clone() });
        }
    }
    out.sort_by_key(|l| l.time_ms);
    out
}

fn lines_to_plain(lines: &[LyricsLine]) -> String {
    lines.iter().map(|l| l.text.as_str()).collect::<Vec<_>>().join("\n")
}

// -- Sincronía sintética (ÚLTIMO recurso) --------------------------------
// Reparte el texto plano parejo a lo largo de la duración. Solo se usa si
// NINGUNA fuente tuvo timestamps de verdad -- ver get_synced_lyrics.
fn synthesize_sync(plain: &str, duration_secs: u64) -> Vec<LyricsLine> {
    let lines: Vec<&str> = plain.lines().filter(|l| !l.trim().is_empty()).collect();
    if lines.is_empty() || duration_secs == 0 {
        return Vec::new();
    }
    let step_ms = (duration_secs * 1000) / (lines.len() as u64).max(1);
    lines
        .iter()
        .enumerate()
        .map(|(i, t)| LyricsLine { time_ms: step_ms * i as u64, text: t.trim().to_string() })
        .collect()
}

async fn with_timeout<F, T>(fut: F) -> Result<T, ()>
where
    F: std::future::Future<Output = T>,
{
    // 12s de margen por fuente (no por pedido -- el cliente HTTP ya limita
    // cada pedido individual a 8s): una fuente puede necesitar 2-3 intentos
    // secuenciales (original -> limpio -> difuso) antes de rendirse.
    tokio::time::timeout(std::time::Duration::from_secs(12), fut).await.map_err(|_| ())
}

// NUEVO (Settings > Metadata Editor -- toggle "letra sincronizada" en
// "enabled_fields"): mismo config.json que ya usa Music Metadata Updater
// (MusicMetadataUpdater/config.json) -- se lee acá en vez de duplicar el
// struct EnabledFields de metadata.rs, para no acoplar este módulo
// (pensado para quedar aislado, ver musixmatch.rs) al resto de la app más
// de lo necesario. Default true si el archivo no existe o el campo no
// está presente (nunca se pidió esto antes de este cambio, así que no hay
// comportamiento previo que romper).
fn lyrics_sync_enabled(app: &tauri::AppHandle) -> bool {
    let path = crate::tools_dir(app).join("MusicMetadataUpdater").join("config.json");
    let Ok(s) = std::fs::read_to_string(&path) else { return true };
    let Ok(json) = serde_json::from_str::<serde_json::Value>(&s) else { return true };
    json.pointer("/enabled_fields/lyrics_sync").and_then(|v| v.as_bool()).unwrap_or(true)
}

#[tauri::command]
pub async fn get_synced_lyrics(
    app: tauri::AppHandle,
    artist: String,
    title: String,
    album: Option<String>,
    duration_secs: Option<u64>,
) -> Result<SyncedLyricsResponse, String> {
    if artist.trim().is_empty() || title.trim().is_empty() {
        return Ok(SyncedLyricsResponse { result: None, warnings: vec![] });
    }
    if !lyrics_sync_enabled(&app) {
        return Ok(SyncedLyricsResponse {
            result: None,
            warnings: vec!["Búsqueda de letra sincronizada desactivada en Configuración > Metadata Editor.".to_string()],
        });
    }

    // Las tres fuentes no dependen una de otra -- se lanzan en paralelo
    // para no sumar la latencia de las tres en cadena.
    let (lrc_r, ne_r, mxm_r) = tokio::join!(
        with_timeout(lrclib::fetch(&artist, &title, album.as_deref(), duration_secs)),
        with_timeout(netease::fetch(&artist, &title, album.as_deref(), duration_secs)),
        with_timeout(musixmatch::fetch(&artist, &title, album.as_deref(), duration_secs)),
    );

    let mut warnings = Vec::new();

    let mxm_source = match mxm_r {
        Ok(musixmatch::MusixmatchOutcome::Found(sl)) => sl,
        Ok(musixmatch::MusixmatchOutcome::NotFound) => SourceLyrics::None,
        Ok(musixmatch::MusixmatchOutcome::Broken(reason)) => {
            warnings.push(format!(
                "Musixmatch parece haber dejado de funcionar ({reason}). Es una fuente no oficial \
                 (endpoints privados) — puede que Musixmatch haya bloqueado el acceso o cambiado el \
                 mecanismo. Revisar src-tauri/src/lyrics/musixmatch.rs."
            ));
            SourceLyrics::None
        }
        // Timeout: no se trata como "roto", solo como "sin resultado esta vez".
        Err(()) => SourceLyrics::None,
    };
    let lrc_source = lrc_r.unwrap_or(SourceLyrics::None);
    let ne_source = ne_r.unwrap_or(SourceLyrics::None);

    let sources: [(&str, SourceLyrics); 3] =
        [("lrclib", lrc_source), ("netease", ne_source), ("musixmatch", mxm_source)];

    // 1) primera fuente (en orden de prioridad) con sincronía REAL.
    for (name, src) in &sources {
        if let SourceLyrics::Synced(lines) = src {
            if !lines.is_empty() {
                return Ok(SyncedLyricsResponse {
                    result: Some(SyncedLyricsResult {
                        source: name.to_string(),
                        is_real_sync: true,
                        plain_text: lines_to_plain(lines),
                        lines: lines.clone(),
                    }),
                    warnings,
                });
            }
        }
    }

    // 2) ninguna tuvo sincronía real -- primera fuente con texto plano.
    for (name, src) in &sources {
        if let SourceLyrics::Plain(text) = src {
            if !text.trim().is_empty() {
                let lines = duration_secs.map(|d| synthesize_sync(text, d)).unwrap_or_default();
                return Ok(SyncedLyricsResponse {
                    result: Some(SyncedLyricsResult {
                        source: name.to_string(),
                        is_real_sync: false,
                        plain_text: text.trim().to_string(),
                        lines,
                    }),
                    warnings,
                });
            }
        }
    }

    // 3) nada en ninguna fuente.
    Ok(SyncedLyricsResponse { result: None, warnings })
}
