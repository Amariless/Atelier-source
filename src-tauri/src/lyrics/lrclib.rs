// ══════════════════════════════════════════════════════════════════════════
//  Fuente 1 (máxima prioridad): LRCLIB (https://lrclib.net) -- API pública,
//  gratis, sin login, pensada exactamente para esto. Devuelve syncedLyrics
//  (formato LRC, con timestamp real por línea) y/o plainLyrics.
//
//  Orden de intentos (cada uno solo se prueba si el anterior no dio nada):
//    1. GET /api/get    con artist/title tal cual (+ album/duración si hay)
//       -- búsqueda EXACTA, la más confiable cuando matchea.
//    2. GET /api/get    con artist/title LIMPIOS (sin "(feat...)"/"-
//       Remastered 2011"/etc.)
//    3. GET /api/search con artist/title tal cual -- búsqueda DIFUSA,
//       valida cada resultado antes de aceptarlo.
//    4. GET /api/search con artist/title LIMPIOS
// ══════════════════════════════════════════════════════════════════════════

use serde::Deserialize;

use super::{clean_query, loose_match, norm, parse_lrc, SourceLyrics, HTTP};

#[derive(Deserialize)]
struct LrcLibItem {
    #[serde(rename = "artistName")]
    artist_name: Option<String>,
    #[serde(rename = "trackName")]
    track_name: Option<String>,
    #[serde(rename = "plainLyrics")]
    plain_lyrics: Option<String>,
    #[serde(rename = "syncedLyrics")]
    synced_lyrics: Option<String>,
}

fn item_to_result(item: &LrcLibItem) -> Option<SourceLyrics> {
    // FIX (mismo criterio que metadata.rs con lyrics.ovh/genius): se
    // prioriza syncedLyrics aquí -- a diferencia del buscador de letra
    // PLANA de Music Metadata Updater, este comando existe justamente para
    // conseguir sincronía real, así que si hay syncedLyrics se usa esa
    // aunque también exista plainLyrics.
    if let Some(s) = item.synced_lyrics.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let lines = parse_lrc(s);
        if !lines.is_empty() {
            return Some(SourceLyrics::Synced(lines));
        }
    }
    if let Some(p) = item.plain_lyrics.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        return Some(SourceLyrics::Plain(p.to_string()));
    }
    None
}

async fn try_get(artist: &str, title: &str, album: Option<&str>, duration_secs: Option<u64>) -> Option<SourceLyrics> {
    let mut params = vec![("artist_name", artist.to_string()), ("track_name", title.to_string())];
    if let Some(a) = album {
        if !a.trim().is_empty() {
            params.push(("album_name", a.to_string()));
        }
    }
    if let Some(d) = duration_secs {
        params.push(("duration", d.to_string()));
    }
    let url = reqwest::Url::parse_with_params("https://lrclib.net/api/get", &params).ok()?;
    let resp = HTTP.get(url).send().await.ok()?;
    if !resp.status().is_success() {
        // 404 = sin match exacto para esta combinación -- no es un error,
        // solo "aquí no hay nada", se sigue con el próximo intento.
        return None;
    }
    let item: LrcLibItem = resp.json().await.ok()?;
    item_to_result(&item)
}

async fn try_search(artist: &str, title: &str) -> Option<SourceLyrics> {
    let url = reqwest::Url::parse_with_params(
        "https://lrclib.net/api/search",
        &[("artist_name", artist), ("track_name", title)],
    )
    .ok()?;
    let items: Vec<LrcLibItem> = HTTP.get(url).send().await.ok()?.json().await.ok()?;
    for item in &items {
        let ia = item.artist_name.as_deref().unwrap_or("");
        let it = item.track_name.as_deref().unwrap_or("");
        if !loose_match(artist, ia) {
            continue;
        }
        if norm(it) != norm(title) && !loose_match(title, it) {
            continue;
        }
        if let Some(r) = item_to_result(item) {
            return Some(r);
        }
    }
    None
}

// FIX (bug real -- ej. "Michael Jackson - You Rock My World" con letra
// sincronizada de sobra en LRCLIB, pero el comando no la encontraba):
// LRCLIB tiene submissions de la comunidad, y puede haber más de una
// entrada para la misma canción -- algunas solo con plainLyrics, otras con
// syncedLyrics real. El primer intento en devolver ALGO (aunque sea solo
// texto plano) cortaba la cadena aquí antes, sin darle nunca la
// oportunidad a /api/search (que sí encontraba la entrada CON sincronía)
// de correr. Ahora un resultado sólo-texto-plano se GUARDA como candidato
// de respaldo pero NO corta la búsqueda -- se sigue probando el resto de
// los intentos, y solo se vuelve al texto plano si NINGUNO de los cuatro
// encontró sincronía real. Un resultado con sincronía sí corta de una,
// porque no hay nada mejor que buscar después de eso.
fn absorb(candidate: Option<SourceLyrics>, best_plain: &mut Option<SourceLyrics>) -> Option<SourceLyrics> {
    match candidate {
        Some(SourceLyrics::Synced(lines)) => Some(SourceLyrics::Synced(lines)),
        Some(p @ SourceLyrics::Plain(_)) => {
            if best_plain.is_none() {
                *best_plain = Some(p);
            }
            None
        }
        _ => None,
    }
}

pub(crate) async fn fetch(artist: &str, title: &str, album: Option<&str>, duration_secs: Option<u64>) -> SourceLyrics {
    let mut best_plain: Option<SourceLyrics> = None;

    if let Some(r) = absorb(try_get(artist, title, album, duration_secs).await, &mut best_plain) {
        return r;
    }

    let (ca, ct) = (clean_query(artist), clean_query(title));
    let cleaned_differs = ca != artist || ct != title;
    if cleaned_differs {
        if let Some(r) = absorb(try_get(&ca, &ct, album, duration_secs).await, &mut best_plain) {
            return r;
        }
    }

    if let Some(r) = absorb(try_search(artist, title).await, &mut best_plain) {
        return r;
    }
    if cleaned_differs {
        if let Some(r) = absorb(try_search(&ca, &ct).await, &mut best_plain) {
            return r;
        }
    }

    best_plain.unwrap_or(SourceLyrics::None)
}
