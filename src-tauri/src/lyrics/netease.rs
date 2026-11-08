// ══════════════════════════════════════════════════════════════════════════
//  Fuente 2: NetEase Cloud Music (网易云音乐). No tiene API pública oficial
//  para esto, pero los endpoints que usa su propio buscador web
//  (music.163.com) devuelven JSON sin encriptar y sin necesitar token ni
//  login -- mismos endpoints que consume por debajo el proyecto de código
//  abierto "NeteaseCloudMusicApi" (github.com/Binaryify/NeteaseCloudMusicApi).
//  Se pega directo a los endpoints de NetEase aquí en vez de correr ese
//  servidor Node aparte.
//
//  Probado en vivo: /api/search/get/web devuelve un blob encriptado (no
//  sirve sin su cifrado propio, "eapi") -- /api/cloudsearch/pc en cambio
//  responde JSON plano y es el que se usa aquí.
//
//    1. GET /api/cloudsearch/pc?s=<artista+título>&type=1  -> lista de
//       canciones candidatas; se valida artista/título y, si se conoce la
//       duración buscada, se prioriza la candidata cuya duración esté más
//       cerca.
//    2. GET /api/song/lyric?id=<id>&lv=1&kv=1&tv=-1 -> letra en formato LRC.
// ══════════════════════════════════════════════════════════════════════════

use serde::Deserialize;

use super::{clean_query, loose_match, norm, parse_lrc, SourceLyrics, HTTP};

#[derive(Deserialize)]
struct SearchResp {
    result: Option<SearchResult>,
}
#[derive(Deserialize)]
struct SearchResult {
    songs: Option<Vec<SongHit>>,
}
#[derive(Deserialize)]
struct SongHit {
    id: i64,
    name: Option<String>,
    artists: Option<Vec<ArtistHit>>,
    duration: Option<i64>, // milisegundos
}
#[derive(Deserialize)]
struct ArtistHit {
    name: Option<String>,
}

#[derive(Deserialize)]
struct LyricResp {
    lrc: Option<LyricBody>,
}
#[derive(Deserialize)]
struct LyricBody {
    lyric: Option<String>,
}

async fn search_song_id(artist: &str, title: &str, duration_secs: Option<u64>) -> Option<i64> {
    let q = format!("{artist} {title}");
    let url = reqwest::Url::parse_with_params(
        "https://music.163.com/api/cloudsearch/pc",
        &[("s", q.as_str()), ("type", "1"), ("offset", "0"), ("limit", "8")],
    )
    .ok()?;
    let resp: SearchResp = HTTP
        .get(url)
        .header("Referer", "https://music.163.com/")
        .send()
        .await
        .ok()?
        .json()
        .await
        .ok()?;
    let songs = resp.result?.songs?;

    // Entre los candidatos que sí matchean artista+título, se queda con el
    // de menor diferencia de duración contra la buscada (si se conoce) --
    // NetEase devuelve seguido varias versiones (single/álbum/remaster) de
    // la misma canción.
    let mut best: Option<(i64, i64)> = None;
    for song in &songs {
        let name = song.name.as_deref().unwrap_or("");
        if norm(name) != norm(title) && !loose_match(title, name) {
            continue;
        }
        let artist_names = song
            .artists
            .as_ref()
            .map(|a| a.iter().filter_map(|x| x.name.as_deref()).collect::<Vec<_>>().join(" "))
            .unwrap_or_default();
        if !loose_match(artist, &artist_names) {
            continue;
        }

        let delta = match (duration_secs, song.duration) {
            (Some(d), Some(ms)) => (d as i64 - ms / 1000).abs(),
            _ => 0,
        };
        if best.map(|(_, bd)| delta < bd).unwrap_or(true) {
            best = Some((song.id, delta));
        }
    }
    best.map(|(id, _)| id)
}

async fn fetch_lyric_text(id: i64) -> Option<String> {
    let url = format!("https://music.163.com/api/song/lyric?id={id}&lv=1&kv=1&tv=-1");
    let resp: LyricResp = HTTP
        .get(&url)
        .header("Referer", "https://music.163.com/")
        .send()
        .await
        .ok()?
        .json()
        .await
        .ok()?;
    resp.lrc?.lyric.filter(|s| !s.trim().is_empty())
}

pub(crate) async fn fetch(artist: &str, title: &str, _album: Option<&str>, duration_secs: Option<u64>) -> SourceLyrics {
    let (ca, ct) = (clean_query(artist), clean_query(title));
    let attempts: Vec<(String, String)> = if ca != artist || ct != title {
        vec![(artist.to_string(), title.to_string()), (ca, ct)]
    } else {
        vec![(artist.to_string(), title.to_string())]
    };

    for (a, t) in &attempts {
        if let Some(id) = search_song_id(a, t, duration_secs).await {
            if let Some(lrc) = fetch_lyric_text(id).await {
                let lines = parse_lrc(&lrc);
                if !lines.is_empty() {
                    return SourceLyrics::Synced(lines);
                }
                // NetEase devolvió algo pero sin timestamps utilizables
                // (pasa con instrumentales marcados como "纯音乐，请欣赏" en
                // una sola línea) -- no vale tratarlo como texto plano
                // tampoco, se sigue probando el próximo intento.
            }
        }
    }
    SourceLyrics::None
}
