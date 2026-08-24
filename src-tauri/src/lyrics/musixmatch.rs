// ══════════════════════════════════════════════════════════════════════════
//  Fuente 3 (ÚLTIMO recurso): Musixmatch, vía sus endpoints PRIVADOS
//  (apic-desktop.musixmatch.com) -- los mismos que usa su app de escritorio
//  y varios reproductores/extensiones de código abierto para conseguir
//  letra sincronizada, que su API pública GRATUITA no ofrece (eso requiere
//  licencia comercial paga).
//
//  ADVERTENCIA (léela antes de tocar este archivo) -- confirmada
//  explícitamente con Alejo antes de escribir esto:
//  Esto NO es una API soportada para terceros -- es ingeniería inversa de
//  endpoints privados, fuera de los términos de uso de Musixmatch, y puede
//  dejar de funcionar en cualquier momento sin aviso (cambio de contrato,
//  bloqueo de IP, exigencia de captcha, etc.). Se implementa AISLADO A
//  PROPÓSITO en este único archivo -- para sacarlo del todo alcanza con:
//    1. Borrar este archivo.
//    2. Borrar la línea "mod musixmatch;" en lyrics/mod.rs.
//    3. Borrar la rama de musixmatch en get_synced_lyrics (mod.rs) y quitar
//       "musixmatch" del array `sources`.
//  Nada del resto de la app (ni lrclib.rs ni netease.rs) depende de esto.
//
//  PROBADO EN VIVO mientras se escribía este archivo: el endpoint
//  token.get devolvió "hint":"captcha" a los pocos pedidos seguidos desde
//  la misma IP -- así que ES ESPERABLE que esto falle seguido, sobre todo
//  si se usa mucho en poco tiempo, y el resultado puede variar según la
//  red/IP desde la que corra Alejo Tools. Por eso:
//    (a) el token conseguido se cachea en memoria para todo el proceso en
//        vez de pedirse uno nuevo en cada canción (mecanismo pensado justo
//        para no sumar pedidos innecesarios al endpoint que ya vimos que
//        limita), y
//    (b) cualquier respuesta que huela a "esto se rompió" (no a "esta
//        canción puntual no tiene letra") dispara Broken(...) --
//        get_synced_lyrics junta eso en un warning legible para el
//        usuario en vez de fallar en silencio, como pidió Alejo.
//
//  Los nombres de campo usados abajo (has_subtitles/has_lyrics/track_id/
//  subtitle_body/lyrics_body) son los documentados públicamente por varios
//  proyectos de terceros que ya hacen esto mismo -- son el punto más
//  probable de necesitar un ajuste si Musixmatch cambia la forma de sus
//  respuestas.
// ══════════════════════════════════════════════════════════════════════════

use once_cell::sync::Lazy;
use tokio::sync::Mutex as AsyncMutex;

use super::{clean_query, parse_lrc, SourceLyrics, HTTP};

const APP_ID: &str = "web-desktop-app-v1.0";

pub(crate) enum MusixmatchOutcome {
    Found(SourceLyrics),
    NotFound,
    Broken(String),
}

// Token cacheado en memoria mientras corra Alejo Tools -- ver la
// advertencia arriba sobre por qué NO conviene pedir uno nuevo por canción.
static CACHED_TOKEN: Lazy<AsyncMutex<Option<String>>> = Lazy::new(|| AsyncMutex::new(None));

async fn fetch_new_token() -> Result<String, String> {
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let url = format!("https://apic-desktop.musixmatch.com/ws/1.1/token.get?app_id={APP_ID}&t={ts}");
    let json: serde_json::Value = HTTP
        .get(&url)
        .send()
        .await
        .map_err(|e| format!("token.get: error de red ({e})"))?
        .json()
        .await
        .map_err(|e| format!("token.get: respuesta no es JSON ({e})"))?;

    let status = json.pointer("/message/header/status_code").and_then(|v| v.as_i64());
    let hint = json.pointer("/message/header/hint").and_then(|v| v.as_str()).unwrap_or("");

    if status == Some(401) && hint == "captcha" {
        return Err("token.get bloqueado por captcha (demasiados pedidos seguidos desde esta red)".to_string());
    }
    let token = json.pointer("/message/body/user_token").and_then(|v| v.as_str());
    match token {
        Some(t) if !t.is_empty() => Ok(t.to_string()),
        _ => Err(format!("token.get: respuesta inesperada (status={status:?}, hint={hint})")),
    }
}

async fn get_token(force_refresh: bool) -> Result<String, String> {
    let mut guard = CACHED_TOKEN.lock().await;
    if !force_refresh {
        if let Some(t) = guard.as_ref() {
            return Ok(t.clone());
        }
    }
    let fresh = fetch_new_token().await?;
    *guard = Some(fresh.clone());
    Ok(fresh)
}

async fn matcher_track_get(artist: &str, title: &str, token: &str) -> Result<Option<serde_json::Value>, String> {
    let url = reqwest::Url::parse_with_params(
        "https://apic-desktop.musixmatch.com/ws/1.1/matcher.track.get",
        &[("app_id", APP_ID), ("q_artist", artist), ("q_track", title), ("usertoken", token)],
    )
    .map_err(|e| e.to_string())?;
    let json: serde_json::Value = HTTP
        .get(url)
        .send()
        .await
        .map_err(|e| format!("matcher.track.get: error de red ({e})"))?
        .json()
        .await
        .map_err(|e| format!("matcher.track.get: respuesta no es JSON ({e})"))?;

    let status = json.pointer("/message/header/status_code").and_then(|v| v.as_i64());
    match status {
        Some(200) => Ok(json.pointer("/message/body/track").cloned()),
        Some(404) => Ok(None), // ninguna canción matchea -- normal, no roto
        Some(401) => Err("usertoken rechazado (401)".to_string()),
        other => Err(format!("status inesperado en matcher.track.get ({other:?})")),
    }
}

async fn track_subtitle_get(track_id: i64, token: &str) -> Result<Option<String>, String> {
    let url = reqwest::Url::parse_with_params(
        "https://apic-desktop.musixmatch.com/ws/1.1/track.subtitle.get",
        &[
            ("app_id", APP_ID.to_string()),
            ("track_id", track_id.to_string()),
            ("subtitle_format", "lrc".to_string()),
            ("usertoken", token.to_string()),
        ],
    )
    .map_err(|e| e.to_string())?;
    let json: serde_json::Value = HTTP
        .get(url)
        .send()
        .await
        .map_err(|e| format!("track.subtitle.get: error de red ({e})"))?
        .json()
        .await
        .map_err(|e| format!("track.subtitle.get: respuesta no es JSON ({e})"))?;

    let status = json.pointer("/message/header/status_code").and_then(|v| v.as_i64());
    match status {
        Some(200) => Ok(json
            .pointer("/message/body/subtitle/subtitle_body")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string())),
        Some(404) => Ok(None), // esta canción puntual no tiene subtítulo sincronizado -- normal
        Some(401) => Err("usertoken rechazado (401)".to_string()),
        other => Err(format!("status inesperado en track.subtitle.get ({other:?})")),
    }
}

async fn matcher_lyrics_get(artist: &str, title: &str, token: &str) -> Result<Option<String>, String> {
    let url = reqwest::Url::parse_with_params(
        "https://apic-desktop.musixmatch.com/ws/1.1/matcher.lyrics.get",
        &[("app_id", APP_ID), ("q_artist", artist), ("q_track", title), ("usertoken", token)],
    )
    .map_err(|e| e.to_string())?;
    let json: serde_json::Value = HTTP
        .get(url)
        .send()
        .await
        .map_err(|e| format!("matcher.lyrics.get: error de red ({e})"))?
        .json()
        .await
        .map_err(|e| format!("matcher.lyrics.get: respuesta no es JSON ({e})"))?;
    let status = json.pointer("/message/header/status_code").and_then(|v| v.as_i64());
    match status {
        Some(200) => Ok(json
            .pointer("/message/body/lyrics/lyrics_body")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string())),
        Some(404) => Ok(None),
        Some(401) => Err("usertoken rechazado (401)".to_string()),
        other => Err(format!("status inesperado en matcher.lyrics.get ({other:?})")),
    }
}

async fn try_with_token(artist: &str, title: &str, token: &str) -> Result<MusixmatchOutcome, String> {
    let track = match matcher_track_get(artist, title, token).await? {
        Some(t) => t,
        None => return Ok(MusixmatchOutcome::NotFound),
    };

    let has_subtitles = track.get("has_subtitles").and_then(|v| v.as_i64());
    let has_lyrics = track.get("has_lyrics").and_then(|v| v.as_i64());
    let track_id = track.get("track_id").and_then(|v| v.as_i64());
    // Si NINGUNO de los tres campos esperados existe en la respuesta, lo
    // más probable es que Musixmatch haya cambiado la forma del objeto
    // "track" -- eso sí es "roto", no "esta canción no tiene letra".
    if has_subtitles.is_none() && has_lyrics.is_none() && track_id.is_none() {
        return Err(
            "matcher.track.get: no se reconoce ninguno de los campos esperados en 'track' (¿cambió la forma de la respuesta?)"
                .to_string(),
        );
    }
    let has_subtitles = has_subtitles.unwrap_or(0) == 1;
    let has_lyrics = has_lyrics.unwrap_or(0) == 1;

    if has_subtitles {
        if let Some(tid) = track_id {
            if let Some(lrc) = track_subtitle_get(tid, token).await? {
                let lines = parse_lrc(&lrc);
                if !lines.is_empty() {
                    return Ok(MusixmatchOutcome::Found(SourceLyrics::Synced(lines)));
                }
            }
        }
    }
    if has_lyrics {
        if let Some(plain) = matcher_lyrics_get(artist, title, token).await? {
            let trimmed = plain.trim();
            if trimmed.len() > 10 {
                return Ok(MusixmatchOutcome::Found(SourceLyrics::Plain(trimmed.to_string())));
            }
        }
    }
    Ok(MusixmatchOutcome::NotFound)
}

// FIX (mismo bug que en lrclib.rs -- ver el comentario grande junto a
// absorb() ahí): el candidato ORIGINAL (sin limpiar) podía matchear una
// canción con has_lyrics=1 pero has_subtitles=0, y como esto devolvía ese
// resultado de una, el candidato LIMPIO (que podía matchear una entrada
// CON subtítulos sincronizados) nunca llegaba a probarse. Ahora un
// resultado Plain se guarda como respaldo pero no corta el loop -- solo
// un resultado Synced corta de una.
fn absorb(outcome: MusixmatchOutcome, best_plain: &mut Option<SourceLyrics>) -> Option<MusixmatchOutcome> {
    match outcome {
        MusixmatchOutcome::Found(SourceLyrics::Synced(lines)) => Some(MusixmatchOutcome::Found(SourceLyrics::Synced(lines))),
        MusixmatchOutcome::Found(p @ SourceLyrics::Plain(_)) => {
            if best_plain.is_none() {
                *best_plain = Some(p);
            }
            None
        }
        MusixmatchOutcome::Found(SourceLyrics::None) | MusixmatchOutcome::NotFound => None,
        broken @ MusixmatchOutcome::Broken(_) => Some(broken),
    }
}

pub(crate) async fn fetch(artist: &str, title: &str, _album: Option<&str>, _duration_secs: Option<u64>) -> MusixmatchOutcome {
    let (ca, ct) = (clean_query(artist), clean_query(title));
    let mut candidates: Vec<(String, String)> = vec![(artist.to_string(), title.to_string())];
    if ca != artist || ct != title {
        candidates.push((ca, ct));
    }

    let mut token = match get_token(false).await {
        Ok(t) => t,
        Err(reason) => return MusixmatchOutcome::Broken(reason),
    };

    let mut best_plain: Option<SourceLyrics> = None;
    // El token cacheado se reintenta UNA sola vez en total (no por
    // candidato) -- nunca en loop, para no martillar un endpoint que ya
    // sabemos que limita pedidos.
    let mut token_retried = false;

    let mut i = 0;
    while i < candidates.len() {
        let (a, t) = &candidates[i];
        match try_with_token(a, t, &token).await {
            Ok(outcome) => {
                if let Some(result) = absorb(outcome, &mut best_plain) {
                    return result;
                }
                i += 1;
            }
            Err(reason) if reason.contains("401") && !token_retried => {
                token_retried = true;
                token = match get_token(true).await {
                    Ok(t) => t,
                    Err(reason2) => return MusixmatchOutcome::Broken(reason2),
                };
                // No avanza `i` -- reintenta este mismo candidato con el
                // token nuevo antes de pasar al siguiente.
            }
            Err(reason) => return MusixmatchOutcome::Broken(reason),
        }
    }

    match best_plain {
        Some(p) => MusixmatchOutcome::Found(p),
        None => MusixmatchOutcome::NotFound,
    }
}
