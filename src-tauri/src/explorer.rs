// Recomendaciones de canciones a partir de los artistas de la biblioteca.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use once_cell::sync::Lazy;
use regex::Regex;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};
use tokio::sync::Semaphore;
use tokio::task::JoinSet;

use crate::downloader::{clean_title, fmt_dur, is_probably_video_url, na_or_empty, run_ytdlp, youtube_thumbnail_from_url};

const AUDIO_EXTS: &[&str] = &["mp3", "flac", "m4a", "wav", "ogg", "aac", "opus"];
// Procesos de yt-dlp simultáneos: muchos más saturan la red y van más lento.
const MAX_CONCURRENT_YTDLP: usize = 16;

type LibraryScan = (Vec<(String, u32)>, HashSet<String>, HashSet<String>, HashMap<String, String>);
// Caché en memoria (dura mientras la app sigue corriendo) -- clave: carpeta.
static LIBRARY_CACHE: Lazy<Mutex<Option<(String, String, LibraryScan)>>> = Lazy::new(|| Mutex::new(None));

fn is_audio_file(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|e| AUDIO_EXTS.iter().any(|a| a.eq_ignore_ascii_case(e)))
        .unwrap_or(false)
}

// Mismo criterio de normalización que normalizeForCompare() en el frontend
// del downloader (minúsculas, sin tildes, sin puntuación): así "ya la
// tengo" se detecta igual en los dos lados.
fn normalize_compare(s: &str) -> String {
    let lower = s.to_lowercase();
    let folded: String = lower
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
        .collect();
    let cleaned: String = folded
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { ' ' })
        .collect();
    cleaned.split_whitespace().collect::<Vec<_>>().join(" ")
}

// Ignora relleno como "(official video)" al detectar duplicados.
static JUNK_WORDS_RE: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"\b(video|official|audio|lyrics?|hd|hq|4k|remaster(?:ed)?|live|version|mv|visualizer|clip|explicit|clean)\b").unwrap()
});
pub(crate) fn normalize_title_for_dupe(s: &str) -> String {
    let base = normalize_compare(s);
    let stripped = JUNK_WORDS_RE.replace_all(&base, "");
    stripped.split_whitespace().collect::<Vec<_>>().join(" ")
}
// Una cadena vacía o muy corta nunca cuenta como coincidencia por inclusión.
pub(crate) fn titles_match(a: &str, b: &str) -> bool {
    if a.is_empty() || b.is_empty() {
        return false;
    }
    if a.len() <= 3 || b.len() <= 3 {
        return a == b;
    }
    a == b || a.contains(b) || b.contains(a)
}

fn explorer_cache_path(app: &AppHandle) -> Option<PathBuf> {
    app.path().app_config_dir().ok().map(|d| d.join("explorer_library_cache.json"))
}

// Huella barata de la carpeta (cantidad, tamaño y fecha más reciente) para
// validar la caché.
fn compute_fingerprint(folder: &Path) -> String {
    let mut count: u64 = 0;
    let mut max_mtime: u64 = 0;
    let mut total_size: u64 = 0;
    if let Ok(entries) = std::fs::read_dir(folder) {
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_file() || !is_audio_file(&path) {
                continue;
            }
            count += 1;
            if let Ok(meta) = entry.metadata() {
                total_size += meta.len();
                if let Ok(modified) = meta.modified() {
                    if let Ok(dur) = modified.duration_since(std::time::UNIX_EPOCH) {
                        max_mtime = max_mtime.max(dur.as_secs());
                    }
                }
            }
        }
    }
    format!("{count}:{max_mtime}:{total_size}")
}

#[derive(Serialize, Deserialize)]
struct DiskCacheEntry {
    folder: String,
    fingerprint: String,
    artists: Vec<(String, u32)>,
    existing_full: Vec<String>,
    existing_title_dupe: Vec<String>,
    genre_by_artist: HashMap<String, String>,
}

/// Escanea la carpeta de música: artistas ordenados por frecuencia
/// (más canciones tienes de ese artista = semilla más fuerte), el set de
/// nombres de archivo completos ya existentes (match exacto), el set de
/// solo-títulos ya existentes con relleno sacado (match difuso, evita
/// duplicados con nombres ligeramente distintos), y el género predominante
/// de cada artista (a partir de los tags, canonizado con genre_taxonomy).
fn scan_library(folder: &Path) -> LibraryScan {
    let mut freq: HashMap<String, u32> = HashMap::new();
    let mut genre_votes: HashMap<String, HashMap<String, u32>> = HashMap::new();
    let mut existing_full: HashSet<String> = HashSet::new();
    let mut existing_title_dupe: HashSet<String> = HashSet::new();

    let entries = match std::fs::read_dir(folder) {
        Ok(e) => e,
        Err(_) => return (Vec::new(), existing_full, existing_title_dupe, HashMap::new()),
    };

    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() || !is_audio_file(&path) {
            continue;
        }
        let stem = path.file_stem().and_then(|s| s.to_str()).unwrap_or("").to_string();
        if stem.is_empty() {
            continue;
        }
        existing_full.insert(normalize_compare(&stem));

        // "Artista - Título" es el patrón que el downloader ya usa al
        // guardar -- si el archivo lo sigue, la parte de título se puede
        // aislar para el chequeo difuso; si no, se usa el nombre entero.
        let title_part = match stem.split_once(" - ") {
            Some((_, title)) => title,
            None => stem.as_str(),
        };
        existing_title_dupe.insert(normalize_title_for_dupe(title_part));

        let tag = crate::metadata::md_read_tags(path.to_string_lossy().to_string()).ok();
        let tag_artist = tag
            .as_ref()
            .and_then(|t| t.artist.clone())
            .map(|a| a.trim().to_string())
            .filter(|a| !a.is_empty());
        let artist = tag_artist.or_else(|| {
            stem.split(" - ")
                .next()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
        });

        if let Some(a) = artist {
            *freq.entry(a.clone()).or_insert(0) += 1;
            if let Some(raw_genre) = tag.as_ref().and_then(|t| t.genre.clone()) {
                if let Some(canon) = crate::genre_taxonomy::normalize_genre_tag(&raw_genre, Some(&a)) {
                    *genre_votes.entry(a).or_default().entry(canon).or_insert(0) += 1;
                }
            }
        }
    }

    let mut list: Vec<(String, u32)> = freq.into_iter().collect();
    list.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));

    let genre_by_artist: HashMap<String, String> = genre_votes
        .into_iter()
        .filter_map(|(artist, votes)| votes.into_iter().max_by_key(|(_, c)| *c).map(|(g, _)| (artist, g)))
        .collect();

    (list, existing_full, existing_title_dupe, genre_by_artist)
}

// Caché en disco de la biblioteca; se invalida cuando cambia la huella de la
// carpeta.
fn scan_library_cached(app: &AppHandle, folder: &Path, force: bool) -> LibraryScan {
    let key = folder.to_string_lossy().to_string();
    let fingerprint = compute_fingerprint(folder);

    if !force {
        if let Ok(cache) = LIBRARY_CACHE.lock() {
            if let Some((k, fp, scan)) = cache.as_ref() {
                if k == &key && fp == &fingerprint {
                    return scan.clone();
                }
            }
        }
        if let Some(path) = explorer_cache_path(app) {
            if let Ok(text) = std::fs::read_to_string(&path) {
                if let Ok(entry) = serde_json::from_str::<DiskCacheEntry>(&text) {
                    if entry.folder == key && entry.fingerprint == fingerprint {
                        let scan: LibraryScan = (
                            entry.artists,
                            entry.existing_full.into_iter().collect(),
                            entry.existing_title_dupe.into_iter().collect(),
                            entry.genre_by_artist,
                        );
                        if let Ok(mut mem) = LIBRARY_CACHE.lock() {
                            *mem = Some((key.clone(), fingerprint.clone(), scan.clone()));
                        }
                        return scan;
                    }
                }
            }
        }
    }

    let scan = scan_library(folder);
    if let Ok(mut mem) = LIBRARY_CACHE.lock() {
        *mem = Some((key.clone(), fingerprint.clone(), scan.clone()));
    }
    if let Some(path) = explorer_cache_path(app) {
        let entry = DiskCacheEntry {
            folder: key,
            fingerprint,
            artists: scan.0.clone(),
            existing_full: scan.1.iter().cloned().collect(),
            existing_title_dupe: scan.2.iter().cloned().collect(),
            genre_by_artist: scan.3.clone(),
        };
        if let Ok(json) = serde_json::to_string(&entry) {
            let _ = std::fs::write(&path, json);
        }
    }
    scan
}

async fn lastfm_similar_artists(artist: &str, api_key: &str, limit: u32) -> Vec<String> {
    if api_key.trim().is_empty() || artist.trim().is_empty() {
        return Vec::new();
    }
    let url = match reqwest::Url::parse_with_params(
        "https://ws.audioscrobbler.com/2.0/",
        &[
            ("method", "artist.getsimilar"),
            ("artist", artist),
            ("api_key", api_key),
            ("format", "json"),
            ("limit", &limit.to_string()),
        ],
    ) {
        Ok(u) => u,
        Err(_) => return Vec::new(),
    };
    let json: serde_json::Value = match crate::metadata::HTTP.get(url).send().await {
        Ok(r) => r.json().await.unwrap_or_default(),
        Err(_) => return Vec::new(),
    };
    json["similarartists"]["artist"]
        .as_array()
        .map(|arr| arr.iter().filter_map(|a| a["name"].as_str().map(|s| s.to_string())).collect())
        .unwrap_or_default()
}

async fn spotify_get_token(client_id: &str, client_secret: &str) -> Option<String> {
    if client_id.trim().is_empty() || client_secret.trim().is_empty() {
        return None;
    }
    let resp = crate::metadata::HTTP.clone()
        .post("https://accounts.spotify.com/api/token")
        .header("Content-Type", "application/x-www-form-urlencoded")
        .basic_auth(client_id, Some(client_secret))
        .body("grant_type=client_credentials")
        .send()
        .await
        .ok()?;
    let json: serde_json::Value = resp.json().await.ok()?;
    json["access_token"].as_str().map(|s| s.to_string())
}

// NOTA: el endpoint /related-artists de Spotify quedó restringido para
// apps nuevas desde fines de 2024 -- para muchas API keys devuelve 404.
// Se deja igual porque es gratis intentarlo (best-effort: si falla, esta
// fuente simplemente no aporta nada y el resto sigue funcionando).
async fn spotify_similar_artists(artist: &str, token: &str, limit: u32) -> Vec<String> {
    if token.is_empty() {
        return Vec::new();
    }
    let client = crate::metadata::HTTP.clone();
    let search_url = match reqwest::Url::parse_with_params(
        "https://api.spotify.com/v1/search",
        &[("q", artist), ("type", "artist"), ("limit", "1")],
    ) {
        Ok(u) => u,
        Err(_) => return Vec::new(),
    };
    let search_json: serde_json::Value = match client.get(search_url).bearer_auth(token).send().await {
        Ok(r) => r.json().await.unwrap_or_default(),
        Err(_) => return Vec::new(),
    };
    let artist_id = match search_json["artists"]["items"][0]["id"].as_str() {
        Some(id) => id.to_string(),
        None => return Vec::new(),
    };
    let related_url = format!("https://api.spotify.com/v1/artists/{artist_id}/related-artists");
    let related_json: serde_json::Value = match client.get(&related_url).bearer_auth(token).send().await {
        Ok(r) => r.json().await.unwrap_or_default(),
        Err(_) => return Vec::new(),
    };
    related_json["artists"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .take(limit as usize)
                .filter_map(|a| a["name"].as_str().map(|s| s.to_string()))
                .collect()
        })
        .unwrap_or_default()
}

#[allow(dead_code)]
#[derive(Clone)]
struct YtTrack {
    title: String,
    channel: String,
    duration: String,
    duration_secs: Option<f64>, // ya se usó para validar en parse_yt_flat_line; se conserva por si hace falta mostrarlo
    url: String,
    thumbnail_url: Option<String>,
}

// Podcasts, entrevistas y documentales: hablan del artista pero no son su
// música.
static NON_MUSIC_TITLE_RE: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"(?i)\b(podcast|interview|entrevista|documentary|documental|explained|explicad[oa]s?|breakdown|reaction|reacts?|talks?\s+(about|with)|behind\s+the\s+scenes|full\s+episode|episode\s*#?\d|clip\s+from|q\s*&\s*a|q&a|masterclass|charla|conferencia|discusses|habla(n)?\s+de|revolutioniz|documentary|biograph|biografía)\b").unwrap()
});

// Descarta ensayos, documentales, entrevistas, avances y entradas rotas.
fn looks_like_real_song(clean_title: &str, channel: &str, url: &str, duration_secs: Option<f64>) -> bool {
    let t = clean_title.trim();
    if t.chars().count() <= 2 {
        return false;
    }
    if !channel.trim().is_empty() && t.eq_ignore_ascii_case(channel.trim()) {
        return false;
    }
    if !is_probably_video_url(url) {
        return false;
    }
    if NON_MUSIC_TITLE_RE.is_match(t) {
        return false;
    }
    matches!(duration_secs, Some(d) if (40.0..=900.0).contains(&d))
}

// Un canal «- Topic» u oficial gana frente a reuploads.
fn channel_looks_official(channel: &str, artist: &str) -> bool {
    let c = channel.to_lowercase();
    let a: String = artist.to_lowercase().chars().filter(|ch| !ch.is_whitespace()).collect();
    let c_compact: String = c.chars().filter(|ch| !ch.is_whitespace()).collect();
    c.contains("- topic") || c.contains("vevo") || c_compact == a || c_compact == format!("{a}vevo") || c_compact == format!("{a}official")
}

// Elige entre los candidatos uno que no esté ya en la biblioteca.
fn pick_best_track(
    candidates: Vec<YtTrack>,
    artist: &str,
    existing_full: &HashSet<String>,
    existing_title_dupe: &HashSet<String>,
) -> Option<YtTrack> {
    let not_owned: Vec<YtTrack> = candidates
        .into_iter()
        .filter(|t| {
            let norm_full = normalize_compare(&format!("{artist} {}", t.title));
            let norm_title_dupe = normalize_title_for_dupe(&t.title);
            !existing_full.contains(&norm_full)
                && !existing_title_dupe.iter().any(|e| titles_match(e, &norm_title_dupe))
        })
        .collect();
    let official_idx = not_owned.iter().position(|t| channel_looks_official(&t.channel, artist));
    match official_idx {
        Some(i) => not_owned.into_iter().nth(i),
        None => not_owned.into_iter().next(),
    }
}

// El nombre de un canal puede traer ruido: se limpia antes de usarlo como
// artista.
static CHANNEL_NOISE_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)\s*-?\s*(topic|vevo|official)\s*$").unwrap());
fn clean_artist_label(raw: &str) -> String {
    let cleaned = CHANNEL_NOISE_RE.replace(raw.trim(), "");
    let cleaned = cleaned.trim();
    if cleaned.is_empty() { raw.trim().to_string() } else { cleaned.to_string() }
}

fn parse_yt_flat_line(line: &str) -> Option<YtTrack> {
    let parts: Vec<&str> = line.split("|||").collect();
    let raw_title = parts.first()?.trim().to_string();
    if raw_title.is_empty() || raw_title.eq_ignore_ascii_case("na") {
        return None;
    }
    let raw_duration = na_or_empty(parts.get(1).unwrap_or(&""));
    let duration_secs: Option<f64> = raw_duration.parse().ok();
    let duration = fmt_dur(&raw_duration);
    let channel = na_or_empty(parts.get(2).unwrap_or(&""));
    let url = parts.get(3)?.trim().to_string();
    if url.is_empty() {
        return None;
    }
    let clean = clean_title(&raw_title, &channel);
    if !looks_like_real_song(&clean, &channel, &url, duration_secs) {
        return None;
    }
    Some(YtTrack {
        title: clean,
        channel,
        duration,
        duration_secs,
        thumbnail_url: youtube_thumbnail_from_url(&url),
        url,
    })
}

const YT_FLAT_PRINT_TEMPLATE: &str = "%(title)s|||%(duration)s|||%(channel)s|||%(webpage_url)s";

// Pista más relevante de un artista: entre unos pocos candidatos se prefiere la
// de un canal que parece oficial.
async fn yt_top_track_for_artist(
    artist: &str,
    existing_full: &HashSet<String>,
    existing_title_dupe: &HashSet<String>,
) -> Option<YtTrack> {
    let query = format!("ytsearch5:{artist}");
    let (code, out, _err) = run_ytdlp(
        &["--flat-playlist", "--retries", "2", "--extractor-retries", "2", "--print", YT_FLAT_PRINT_TEMPLATE, &query],
        15,
    )
    .await
    .ok()?;
    if code != 0 {
        return None;
    }
    let candidates: Vec<YtTrack> = out.trim().lines().filter_map(parse_yt_flat_line).collect();
    pick_best_track(candidates, artist, existing_full, existing_title_dupe)
}

// Artistas de un género según Last.fm; las etiquetas propias suelen ser escasas.
async fn lastfm_top_artists_for_tag(tag: &str, api_key: &str, limit: u32, page: u32) -> Vec<String> {
    if api_key.trim().is_empty() || tag.trim().is_empty() {
        return Vec::new();
    }
    let url = match reqwest::Url::parse_with_params(
        "https://ws.audioscrobbler.com/2.0/",
        &[
            ("method", "tag.gettopartists"),
            ("tag", tag),
            ("api_key", api_key),
            ("format", "json"),
            ("limit", &limit.to_string()),
            ("page", &page.to_string()),
        ],
    ) {
        Ok(u) => u,
        Err(_) => return Vec::new(),
    };
    let json: serde_json::Value = match crate::metadata::HTTP.get(url).send().await {
        Ok(r) => r.json().await.unwrap_or_default(),
        Err(_) => return Vec::new(),
    };
    json["topartists"]["artist"]
        .as_array()
        .map(|arr| arr.iter().filter_map(|a| a["name"].as_str().map(|s| s.to_string())).collect())
        .unwrap_or_default()
}

// Búsqueda directa de lo que se escribió: varios resultados en una sola llamada.
async fn yt_search_many(query: &str, n: u32) -> Vec<YtTrack> {
    let search_query = format!("ytsearch{n}:{query}");
    let result = run_ytdlp(
        &["--flat-playlist", "--retries", "2", "--extractor-retries", "2", "--print", YT_FLAT_PRINT_TEMPLATE, &search_query],
        20,
    )
    .await;
    let (code, out, _err) = match result {
        Ok(v) => v,
        Err(_) => return Vec::new(),
    };
    if code != 0 {
        return Vec::new();
    }
    out.trim().lines().filter_map(parse_yt_flat_line).collect()
}

// Una sola llamada sin redundancia: un fallo de red no debe verse como «sin
// resultados», así que se reintenta.
async fn yt_search_many_retrying(query: &str, n: u32, attempts: u32) -> Vec<YtTrack> {
    for i in 0..attempts {
        let results = yt_search_many(query, n).await;
        if !results.is_empty() {
            return results;
        }
        if i + 1 < attempts {
            tokio::time::sleep(Duration::from_millis(600)).await;
        }
    }
    Vec::new()
}

#[derive(Serialize, Clone)]
pub struct ExplorerSuggestion {
    pub title: String,
    pub artist: String,
    pub duration: String,
    pub url: String,
    pub thumbnail_url: Option<String>,
    pub source: String,       // "biblioteca" | "similar" | "genero" | "busqueda"
    pub seed_artist: String,  // artista de tu biblioteca (o buscado) que originó la sugerencia
    pub seed_song_count: u32, // cuántas canciones tienes de seed_artist en tu biblioteca (0 si no está)
    pub seed_genre: Option<String>,
}

#[allow(clippy::too_many_arguments)]
// ── Semillas ──
// Elección de semillas: aleatoria y ponderada; lo usado hace poco pesa casi
// nada.

static RECENT_SEEDS: Lazy<Mutex<std::collections::VecDeque<String>>> =
    Lazy::new(|| Mutex::new(std::collections::VecDeque::new()));

struct Rng(u64);
impl Rng {
    fn new(salt: u64) -> Self {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos() as u64)
            .unwrap_or(0x9E37_79B9_7F4A_7C15);
        Rng((nanos ^ salt.wrapping_mul(0x9E37_79B9_7F4A_7C15)) | 1)
    }
    fn next_f64(&mut self) -> f64 {
        // xorshift64*
        let mut x = self.0;
        x ^= x >> 12;
        x ^= x << 25;
        x ^= x >> 27;
        self.0 = x;
        (x.wrapping_mul(0x2545_F491_4F6C_DD1D) >> 11) as f64 / (1u64 << 53) as f64
    }
}

fn weighted_take(pool: &mut Vec<(String, f64)>, k: usize, rng: &mut Rng) -> Vec<String> {
    let mut out = Vec::new();
    while out.len() < k && !pool.is_empty() {
        let total: f64 = pool.iter().map(|(_, w)| *w).sum();
        let mut roll = rng.next_f64() * total;
        let mut idx = pool.len() - 1;
        for (i, (_, w)) in pool.iter().enumerate() {
            if roll < *w { idx = i; break; }
            roll -= *w;
        }
        out.push(pool.remove(idx).0);
    }
    out
}

fn pick_seeds(eligible: &[(String, u32)], want: usize, salt: u64) -> Vec<String> {
    let want = want.min(eligible.len());
    if want == 0 { return Vec::new(); }
    let recent: HashSet<String> = RECENT_SEEDS.lock().map(|r| r.iter().cloned().collect()).unwrap_or_default();
    let mut rng = Rng::new(salt);

    let mut counts: Vec<u32> = eligible.iter().map(|(_, c)| *c).collect();
    counts.sort_unstable();
    let median = counts[counts.len() / 2];

    let weight = |name: &str, count: u32, flat: bool| -> f64 {
        let base = if flat { 1.0 } else { (count.max(1) as f64).sqrt() };
        if recent.contains(&normalize_compare(name)) { base * 0.08 } else { base }
    };

    let cold_n = if eligible.len() >= 6 { (want + 2) / 3 } else { 0 };
    let mut cold_pool: Vec<(String, f64)> = eligible.iter()
        .filter(|(_, c)| *c <= median)
        .map(|(n, c)| (n.clone(), weight(n, *c, true)))
        .collect();
    let mut picked = weighted_take(&mut cold_pool, cold_n, &mut rng);

    let mut main_pool: Vec<(String, f64)> = eligible.iter()
        .filter(|(n, _)| !picked.contains(n))
        .map(|(n, c)| (n.clone(), weight(n, *c, false)))
        .collect();
    picked.extend(weighted_take(&mut main_pool, want - picked.len(), &mut rng));

    if let Ok(mut r) = RECENT_SEEDS.lock() {
        for n in &picked { r.push_back(normalize_compare(n)); }
        let cap = (eligible.len() / 2).clamp(12, 60);
        while r.len() > cap { r.pop_front(); }
    }
    picked
}

#[tauri::command]
pub async fn expl_get_recommendations(
    app: AppHandle,
    music_folder: Option<String>,
    seed_offset: Option<u32>,
    batch_size: Option<u32>,
    exclude_urls: Option<Vec<String>>,
    exclude_titles: Option<Vec<String>>,
    force_rescan: Option<bool>,
    min_seed_count: Option<u32>,
    max_seed_count: Option<u32>,
    genre_filter: Option<String>,
    genre_page: Option<u32>,
    search_artist: Option<String>,
) -> Result<Vec<ExplorerSuggestion>, String> {
    crate::genre_taxonomy::ensure_loaded(&app);

    let folder = match music_folder.filter(|s| !s.trim().is_empty()) {
        Some(f) => PathBuf::from(f),
        None => PathBuf::from(crate::downloader::dl_default_music_dir()?),
    };
    let seed_offset = seed_offset.unwrap_or(0) as usize;
    let batch_size = batch_size.unwrap_or(20).clamp(6, 40) as usize;
    let exclude_urls: HashSet<String> = exclude_urls.unwrap_or_default().into_iter().collect();
    let exclude_titles_norm: HashSet<String> = exclude_titles
        .unwrap_or_default()
        .iter()
        .map(|t| normalize_title_for_dupe(t))
        .collect();
    let force = force_rescan.unwrap_or(false);
    let search_artist = search_artist.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    let genre_filter = genre_filter.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());

    let app2 = app.clone();
    let folder2 = folder.clone();
    let (library_artists, mut existing_full, mut existing_title_dupe, genre_by_artist) =
        tokio::task::spawn_blocking(move || scan_library_cached(&app2, &folder2, force))
            .await
            .map_err(|e| e.to_string())?;

    let (bl_full, bl_title) = blacklist_as_dupe_sets(&app);
    existing_full.extend(bl_full);
    existing_title_dupe.extend(bl_title);

    let count_by_artist: HashMap<String, u32> = library_artists.iter().cloned().collect();
    // Arc porque se clona una vez por tarea spawneada (ver pick_best_track
    // más abajo) -- son sets potencialmente grandes, no vale la pena
    // clonarlos de verdad en cada una.
    let existing_full = Arc::new(existing_full);
    let existing_title_dupe = Arc::new(existing_title_dupe);

    let stored_keys = crate::api_keys::get_api_keys(app).unwrap_or_default();
    let lastfm_key = stored_keys.get("LASTFM_KEY").cloned().unwrap_or_default();
    let spotify_id = stored_keys.get("SPOTIFY_CLIENT_ID").cloned().unwrap_or_default();
    let spotify_secret = stored_keys.get("SPOTIFY_CLIENT_SECRET").cloned().unwrap_or_default();

    // La búsqueda directa solo filtra lo que ya está en la biblioteca.
    if let Some(query) = &search_artist {
        let n = (batch_size as u32).max(15);
        let tracks = yt_search_many_retrying(query, n, 3).await;
        let mut out: Vec<ExplorerSuggestion> = Vec::new();
        let mut seen_titles_this_batch: HashSet<String> = HashSet::new();
        for track in tracks {
            if exclude_urls.contains(&track.url) {
                continue;
            }
            let norm_title_dupe = normalize_title_for_dupe(&track.title);
            if seen_titles_this_batch.iter().any(|t| titles_match(t, &norm_title_dupe)) {
                continue; // dos resultados de esta misma búsqueda resolvieron a la misma canción
            }
            if exclude_titles_norm.iter().any(|t| titles_match(t, &norm_title_dupe)) {
                continue; // ya se mostró antes en esta misma sesión de búsqueda
            }
            let norm_full = normalize_compare(&format!("{} {}", track.channel, track.title));
            let already_have = existing_full.contains(&norm_full)
                || existing_title_dupe.iter().any(|t| titles_match(t, &norm_title_dupe));
            if already_have {
                continue;
            }
            seen_titles_this_batch.insert(norm_title_dupe);
            // No hay "el artista que buscamos" en modo búsqueda libre -- cada
            // resultado puede venir de un uploader distinto, así que aquí sí
            // hay que limpiar el nombre del canal lo mejor posible.
            let artist = if track.channel.is_empty() { query.clone() } else { clean_artist_label(&track.channel) };
            out.push(ExplorerSuggestion {
                title: track.title,
                seed_song_count: count_by_artist.get(&artist).copied().unwrap_or(0),
                seed_genre: genre_by_artist.get(&artist).cloned(),
                artist,
                duration: track.duration,
                url: track.url,
                thumbnail_url: track.thumbnail_url,
                source: "busqueda".to_string(),
                seed_artist: query.clone(),
            });
        }
        if out.is_empty() {
            return Err(format!(
                "No se encontró nada para \"{query}\" -- puede ser un problema de red pasajero con YouTube, prueba de nuevo en un momento."
            ));
        }
        return Ok(out);
    }

    // Filtrar por género pide artistas a Last.fm, no depende de las semillas.
    if let Some(g) = &genre_filter {
        if lastfm_key.trim().is_empty() {
            return Err("Para filtrar por género hace falta guardar una API key de Last.fm en Settings.".to_string());
        }
        // La paginación por género avanza de a uno, aparte del desplazamiento de
        // semillas.
        let page = genre_page.unwrap_or(1).max(1);
        let want = (batch_size as u32).max(15);
        let artists = lastfm_top_artists_for_tag(g, &lastfm_key, want, page).await;
        if artists.is_empty() {
            return Err(format!("No se encontraron (más) artistas de \"{g}\" en Last.fm."));
        }

        let sem = Arc::new(Semaphore::new(MAX_CONCURRENT_YTDLP));
        let mut set = JoinSet::new();
        for artist in artists {
            let sem2 = sem.clone();
            let existing_full2 = existing_full.clone();
            let existing_title_dupe2 = existing_title_dupe.clone();
            set.spawn(async move {
                let _permit = sem2.acquire_owned().await.ok();
                let track = yt_top_track_for_artist(&artist, &existing_full2, &existing_title_dupe2).await;
                (track, artist)
            });
        }

        let mut out: Vec<ExplorerSuggestion> = Vec::new();
        let mut seen_titles_this_batch: HashSet<String> = HashSet::new();
        while let Some(res) = set.join_next().await {
            let (track, artist) = match res {
                Ok(v) => v,
                Err(_) => continue,
            };
            let Some(track) = track else { continue };
            if exclude_urls.contains(&track.url) {
                continue;
            }
            let norm_title_dupe = normalize_title_for_dupe(&track.title);
            if seen_titles_this_batch.iter().any(|t| titles_match(t, &norm_title_dupe)) {
                continue;
            }
            let norm_full = normalize_compare(&format!("{artist} {}", track.title));
            let already_have = existing_full.contains(&norm_full)
                || existing_title_dupe.iter().any(|t| titles_match(t, &norm_title_dupe));
            if already_have {
                continue;
            }
            seen_titles_this_batch.insert(norm_title_dupe);
            out.push(ExplorerSuggestion {
                title: track.title,
                seed_song_count: count_by_artist.get(&artist).copied().unwrap_or(0),
                artist: artist.clone(),
                duration: track.duration,
                url: track.url,
                thumbnail_url: track.thumbnail_url,
                source: "genero".to_string(),
                seed_artist: g.clone(),
                seed_genre: Some(g.clone()),
            });
        }
        return Ok(out);
    }

    if library_artists.is_empty() {
        return Err(
            "No se encontraron canciones en tu carpeta de música todavía -- descarga algunas primero para que el explorador tenga de dónde partir.".to_string(),
        );
    }

    let spotify_token = spotify_get_token(&spotify_id, &spotify_secret).await.unwrap_or_default();

    let eligible: Vec<(String, u32)> = library_artists
        .iter()
        .filter(|(_name, count)| {
            if let Some(min) = min_seed_count { if *count < min { return false; } }
            if let Some(max) = max_seed_count { if *count > max { return false; } }
            true
        })
        .cloned()
        .collect();
    if eligible.is_empty() {
        return Ok(Vec::new());
    }
    let seeds: Vec<String> = pick_seeds(&eligible, 6, seed_offset as u64);

    // Con filtro por número de canciones se quieren más temas de esos artistas,
    // sin expandir a similares.
    let skip_similar_expansion = min_seed_count.is_some() || max_seed_count.is_some();

    let mut per_seed_similar: HashMap<String, Vec<String>> = HashMap::new();
    if !skip_similar_expansion {
        let mut sim_set = JoinSet::new();
        for seed in seeds.clone() {
            let lastfm_key2 = lastfm_key.clone();
            let spotify_token2 = spotify_token.clone();
            sim_set.spawn(async move {
                let (lfm, spot) = tokio::join!(
                    lastfm_similar_artists(&seed, &lastfm_key2, 5),
                    spotify_similar_artists(&seed, &spotify_token2, 5),
                );
                (seed, lfm, spot)
            });
        }
        while let Some(res) = sim_set.join_next().await {
            if let Ok((seed, lfm, spot)) = res {
                per_seed_similar.insert(seed, lfm.into_iter().chain(spot.into_iter()).collect());
            }
        }
    }

    // Candidatos: cada semilla (más del mismo artista) + sus similares --
    // dedupe por nombre normalizado.
    let mut candidates: Vec<(String, String, bool)> = Vec::new(); // (artista, semilla_origen, es_la_propia_semilla)
    let mut seen_names: HashSet<String> = HashSet::new();
    for seed in &seeds {
        if seen_names.insert(normalize_compare(seed)) {
            candidates.push((seed.clone(), seed.clone(), true));
        }
        if let Some(sims) = per_seed_similar.get(seed) {
            for a in sims {
                if seen_names.insert(normalize_compare(a)) {
                    candidates.push((a.clone(), seed.clone(), false));
                }
            }
        }
    }
    candidates.truncate(batch_size);

    // Track más relevante de YouTube por candidato, acotando cuántos
    // procesos yt-dlp corren a la vez.
    let sem = Arc::new(Semaphore::new(MAX_CONCURRENT_YTDLP));
    let mut set = JoinSet::new();
    for (artist, seed, is_seed) in candidates {
        let sem2 = sem.clone();
        let existing_full2 = existing_full.clone();
        let existing_title_dupe2 = existing_title_dupe.clone();
        set.spawn(async move {
            let _permit = sem2.acquire_owned().await.ok();
            let track = yt_top_track_for_artist(&artist, &existing_full2, &existing_title_dupe2).await;
            (track, artist, seed, is_seed)
        });
    }

    let mut out: Vec<ExplorerSuggestion> = Vec::new();
    let mut seen_titles_this_batch: HashSet<String> = HashSet::new();
    while let Some(res) = set.join_next().await {
        let (track, artist, seed, is_seed) = match res {
            Ok(v) => v,
            Err(_) => continue,
        };
        let Some(track) = track else { continue };
        if exclude_urls.contains(&track.url) {
            continue;
        }

        let norm_title_dupe = normalize_title_for_dupe(&track.title);
        if seen_titles_this_batch.iter().any(|t| titles_match(t, &norm_title_dupe)) {
            continue; // dos artistas candidatos distintos resolvieron a la misma canción
        }
        if exclude_titles_norm.iter().any(|t| titles_match(t, &norm_title_dupe)) {
            continue; // ya se mostró en esta misma tanda con un nombre casi igual
        }

        let effective_artist = artist;
        let norm_full = normalize_compare(&format!("{effective_artist} {}", track.title));
        let already_have = existing_full.contains(&norm_full)
            || existing_title_dupe.iter().any(|t| titles_match(t, &norm_title_dupe));
        if already_have {
            continue;
        }

        seen_titles_this_batch.insert(norm_title_dupe);
        out.push(ExplorerSuggestion {
            title: track.title,
            artist: effective_artist,
            duration: track.duration,
            url: track.url,
            thumbnail_url: track.thumbnail_url,
            source: if is_seed { "biblioteca".to_string() } else { "similar".to_string() },
            seed_song_count: count_by_artist.get(&seed).copied().unwrap_or(0),
            seed_genre: genre_by_artist.get(&seed).cloned(),
            seed_artist: seed,
        });
    }

    Ok(out)
}

// ── Descartadas ──
// «No me interesa»: lista persistente de canciones descartadas.

#[derive(Serialize, Deserialize, Clone)]
struct BlacklistEntry {
    artist: String,
    title: String,
}

fn blacklist_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join("explorer_blacklist.json"))
}

fn load_blacklist_entries(app: &AppHandle) -> Vec<BlacklistEntry> {
    let Ok(path) = blacklist_path(app) else { return Vec::new() };
    let Ok(s) = std::fs::read_to_string(&path) else { return Vec::new() };
    serde_json::from_str(&s).unwrap_or_default()
}

// Mismo formato que existing_full/existing_title_dupe de scan_library_cached
// (ver comentario en expl_get_recommendations) -- así se pueden unir
// directo con `.extend(...)` y reutilizar TODO el filtro de "ya la tienes"
// que ya corre en cada rama de la función, sin duplicar el chequeo.
fn blacklist_as_dupe_sets(app: &AppHandle) -> (HashSet<String>, HashSet<String>) {
    let entries = load_blacklist_entries(app);
    let mut full = HashSet::new();
    let mut title_only = HashSet::new();
    for e in entries {
        full.insert(normalize_compare(&format!("{} {}", e.artist, e.title)));
        title_only.insert(normalize_title_for_dupe(&e.title));
    }
    (full, title_only)
}

#[tauri::command]
pub fn expl_blacklist_song(app: AppHandle, artist: String, title: String) -> Result<(), String> {
    let path = blacklist_path(&app)?;
    let mut entries = load_blacklist_entries(&app);
    let norm_new = normalize_compare(&format!("{artist} {title}"));
    let already_there = entries
        .iter()
        .any(|e| normalize_compare(&format!("{} {}", e.artist, e.title)) == norm_new);
    if !already_there {
        entries.push(BlacklistEntry { artist, title });
        let s = serde_json::to_string_pretty(&entries).map_err(|e| e.to_string())?;
        std::fs::write(&path, s).map_err(|e| e.to_string())?;
    }
    Ok(())
}

// ══════════════════════════════════════════════════════════════════════════
//  expl_get_library_facets: datos rápidos (sin yt-dlp/Last.fm/Spotify)
//  para poblar los filtros del frontend: lista de artistas con cuántas
//  canciones tienes de cada uno, y qué géneros aparecen en tu biblioteca.
// ══════════════════════════════════════════════════════════════════════════

#[derive(Serialize)]
pub struct LibraryArtistFacet {
    pub name: String,
    pub count: u32,
    pub genre: Option<String>,
}

#[derive(Serialize)]
pub struct LibraryFacets {
    pub artists: Vec<LibraryArtistFacet>,
    pub genres: Vec<String>,
}

#[tauri::command]
pub async fn expl_get_library_facets(app: AppHandle, music_folder: Option<String>) -> Result<LibraryFacets, String> {
    crate::genre_taxonomy::ensure_loaded(&app);
    let folder = match music_folder.filter(|s| !s.trim().is_empty()) {
        Some(f) => PathBuf::from(f),
        None => PathBuf::from(crate::downloader::dl_default_music_dir()?),
    };
    let app2 = app.clone();
    let folder2 = folder.clone();
    let (artists, _existing_full, _existing_title_dupe, genre_by_artist) =
        tokio::task::spawn_blocking(move || scan_library_cached(&app2, &folder2, false))
            .await
            .map_err(|e| e.to_string())?;

    let mut genre_set: HashSet<String> = HashSet::new();
    let artist_facets: Vec<LibraryArtistFacet> = artists
        .iter()
        .map(|(name, count)| {
            let genre = genre_by_artist.get(name).cloned();
            if let Some(g) = &genre {
                genre_set.insert(g.clone());
            }
            LibraryArtistFacet { name: name.clone(), count: *count, genre }
        })
        .collect();
    let mut genres: Vec<String> = genre_set.into_iter().collect();
    genres.sort();

    Ok(LibraryFacets { artists: artist_facets, genres })
}

#[cfg(test)]
mod seed_tests {
    use super::*;

    fn lib(n: usize) -> Vec<(String, u32)> {
        (0..n).map(|i| (format!("Artista {i}"), (i as u32 % 9) + 1)).collect()
    }

    #[test]
    fn semillas_sin_repetidos_y_cantidad_correcta() {
        let l = lib(40);
        let s = pick_seeds(&l, 6, 1);
        assert_eq!(s.len(), 6);
        let uniq: HashSet<_> = s.iter().collect();
        assert_eq!(uniq.len(), 6);
    }

    #[test]
    fn biblioteca_chica_devuelve_todo() {
        assert_eq!(pick_seeds(&lib(3), 6, 1).len(), 3);
        assert!(pick_seeds(&[], 6, 1).is_empty());
    }

    #[test]
    fn lotes_seguidos_cambian() {
        let l = lib(60);
        let a: HashSet<_> = pick_seeds(&l, 6, 10).into_iter().collect();
        let b: HashSet<_> = pick_seeds(&l, 6, 11).into_iter().collect();
        // Lo usado hace poco pesa casi nada: casi nunca se repite el lote.
        assert!(a.intersection(&b).count() <= 2);
    }
}
