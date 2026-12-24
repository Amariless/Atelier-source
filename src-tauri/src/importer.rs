//! Importar una biblioteca de música: leer listas exportadas por otros
//! servicios (Spotify, Apple Music, CSV, M3U, PLS, MusicBee, texto pegado o un
//! enlace público de Deezer) y escribir las listas resultantes para Sonora u
//! otro reproductor.
//!
//! Aquí solo se leen nombres de canciones: el audio se busca y se baja aparte
//! (ver `downloader.rs`).

use std::collections::{BTreeMap, HashMap};
use std::io::Read;
use std::path::{Component, Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Song {
    pub artist: String,
    pub title: String,
    #[serde(default)]
    pub album: String,
    /// Duración en segundos; 0 si no se sabe.
    #[serde(default)]
    pub duration: u64,
    /// Año de publicación, si la exportación lo trae.
    #[serde(default)]
    pub year: String,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct List {
    pub name: String,
    pub songs: Vec<Song>,
}

#[derive(Serialize, Default, Debug)]
pub struct Library {
    pub lists: Vec<List>,
    /// Lo que no se pudo leer, en palabras.
    pub warnings: Vec<String>,
}

const AUDIO: &[&str] = &["mp3", "flac", "wav", "aac", "m4a", "ogg", "opus", "wma", "alac", "aiff", "ape"];
/// Tope de lectura por archivo: una exportación real no llega ni de lejos.
const MAX_BYTES: u64 = 80 * 1024 * 1024;

/// Spotify añade la edición al título ("… - Remastered 2011"). Con eso puesto no
/// coincide con casi nada al buscar y ensucia el nombre del archivo. Las
/// versiones distintas de verdad (Live, Remix…) se dejan.
static EDITION: once_cell::sync::Lazy<regex::Regex> = once_cell::sync::Lazy::new(|| {
    regex::Regex::new(r"(?i)\s+-\s+(\d{4}\s+)?(digital(ly)?\s+)?(remaster(ed|izad[oa])?|versi[oó]n remasterizada|single version|album version|mono|stereo)(\s+(version|mix))?(\s+\d{4})?\s*$").unwrap()
});

fn song(artist: &str, title: &str, album: &str, duration: u64) -> Option<Song> {
    let (artist, mut title) = (artist.trim(), title.trim());
    while let Some(m) = EDITION.find(title).filter(|m| m.start() > 0) {
        title = title[..m.start()].trim_end();
    }
    if title.is_empty() {
        return None;
    }
    Some(Song { artist: artist.to_string(), title: title.to_string(), album: album.trim().to_string(), duration, year: String::new() })
}

/// "Artista - Título" (admite guion largo). Sin separador, todo es título.
fn split_line(line: &str) -> Option<Song> {
    let line = line.trim().replace(" – ", " - ").replace(" — ", " - ");
    if line.is_empty() || line.starts_with('#') {
        return None;
    }
    match line.split_once(" - ") {
        Some((a, t)) => song(a, t, "", 0),
        None => song("", &line, "", 0),
    }
}

fn decode_text(bytes: &[u8]) -> String {
    if let Some(rest) = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]) {
        return String::from_utf8_lossy(rest).into_owned();
    }
    for (bom, le) in [([0xFFu8, 0xFE], true), ([0xFE, 0xFF], false)] {
        if let Some(rest) = bytes.strip_prefix(&bom) {
            let units: Vec<u16> = rest
                .chunks_exact(2)
                .map(|c| if le { u16::from_le_bytes([c[0], c[1]]) } else { u16::from_be_bytes([c[0], c[1]]) })
                .collect();
            return String::from_utf16_lossy(&units);
        }
    }
    String::from_utf8_lossy(bytes).into_owned()
}

// ── Exportación de datos de Spotify ─────────────────────────────────────

fn str_of<'a>(v: &'a Value, key: &str) -> &'a str {
    v.get(key).and_then(Value::as_str).unwrap_or("")
}

/// `Playlist*.json` y `YourLibrary.json`.
fn spotify_json(json: &Value, lib: &mut Library) -> bool {
    let mut found = false;
    if let Some(lists) = json.get("playlists").and_then(Value::as_array) {
        for p in lists {
            let songs: Vec<Song> = p
                .get("items")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(|i| {
                    let t = i.get("track")?;
                    song(str_of(t, "artistName"), str_of(t, "trackName"), str_of(t, "albumName"), 0)
                })
                .collect();
            found = true;
            if !songs.is_empty() {
                let name = str_of(p, "name");
                lib.lists.push(List { name: if name.is_empty() { "Lista".into() } else { name.into() }, songs });
            }
        }
    }
    if let Some(tracks) = json.get("tracks").and_then(Value::as_array) {
        let songs: Vec<Song> = tracks
            .iter()
            .filter_map(|t| song(str_of(t, "artist"), str_of(t, "track"), str_of(t, "album"), 0))
            .collect();
        if !songs.is_empty() {
            found = true;
            lib.lists.push(List { name: LIKED.into(), songs });
        }
    }
    found
}

/// El ZIP de Exportify ("Export All": un CSV por lista) o el de datos de Spotify.
fn spotify_zip(path: &Path, lib: &mut Library) -> Result<(), String> {
    let file = std::fs::File::open(path).map_err(|e| e.to_string())?;
    let mut zip = zip::ZipArchive::new(file).map_err(|e| format!("No es un ZIP válido: {e}"))?;
    let mut any = false;
    for i in 0..zip.len() {
        let entry = zip.by_index(i).map_err(|e| e.to_string())?;
        let Ok(path) = entry.name() else { continue };
        let name = path.rsplit('/').next().unwrap_or("").to_string();
        let json = name.ends_with(".json") && (name.starts_with("Playlist") || name.starts_with("YourLibrary"));
        // Los álbumes guardados de exportify.app no traen canciones y parse_csv
        // los descarta solo; los de exportify.net sí las traen.
        let csv = name.ends_with(".csv");
        if !json && !csv {
            continue;
        }
        let mut bytes = Vec::new();
        entry.take(MAX_BYTES).read_to_end(&mut bytes).map_err(|e| e.to_string())?;
        if csv {
            // Una lista vacía o un CSV ajeno no estropea los demás.
            any |= parse_csv(&decode_text(&bytes), name.trim_end_matches(".csv"), lib).is_ok();
        } else if let Ok(json) = serde_json::from_slice::<Value>(&bytes) {
            any |= spotify_json(&json, lib);
        }
    }
    if any {
        Ok(())
    } else {
        Err("El ZIP no trae listas: se esperaba el de Exportify o el de tus datos de Spotify".into())
    }
}

// ── CSV (Exportify, TuneMyMusic, Soundiiz y similares) ──────────────────

/// Para buscar basta el primer artista. Exportify los separa con ", " y escribe
/// las comas de un nombre como "\,"; otros usan ";".
fn first_artist(field: &str, comma_list: bool) -> String {
    let field = field.split(';').next().unwrap_or("");
    if !comma_list {
        return field.to_string();
    }
    let kept = field.replace("\\,", "\u{1}");
    kept.split(", ").next().unwrap_or("").replace('\u{1}', ",")
}

/// Hay una importación bajando canciones: cerrar la app pide confirmación.
pub static IMPORT_ACTIVE: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

#[tauri::command]
pub fn import_set_active(active: bool) {
    IMPORT_ACTIVE.store(active, std::sync::atomic::Ordering::Relaxed);
}

pub(crate) fn import_active() -> bool {
    IMPORT_ACTIVE.load(std::sync::atomic::Ordering::Relaxed)
}

/// La lista de "Me gusta": así la nombra Atelier venga de donde venga.
const LIKED: &str = "Me gusta";

/// Exportify nombra los archivos "mi_lista.csv". Los "Me gusta" son "liked.csv"
/// (exportify.app) o "Liked_Songs.csv" (exportify.net).
fn exportify_name(stem: &str) -> String {
    // El navegador añade " (1)" si el archivo ya existía.
    let stem = stem.split(" (").next().unwrap_or(stem).trim();
    match stem.to_lowercase().as_str() {
        "liked" | "liked_songs" => return LIKED.into(),
        "saved_albums" => return "Álbumes guardados".into(),
        _ => {}
    }
    let text = stem.replace('_', " ");
    let mut chars = text.trim().chars();
    chars.next().map(|c| c.to_uppercase().chain(chars).collect()).unwrap_or_else(|| "Lista".into())
}

fn parse_csv(text: &str, default_name: &str, lib: &mut Library) -> Result<(), String> {
    let delimiter = if text.lines().next().is_some_and(|l| l.matches(';').count() > l.matches(',').count()) { b';' } else { b',' };
    let mut rd = csv::ReaderBuilder::new().delimiter(delimiter).flexible(true).from_reader(text.as_bytes());
    let headers: Vec<String> = rd.headers().map_err(|e| e.to_string())?.iter().map(|h| h.trim().to_lowercase()).collect();
    let col = |names: &[&str]| names.iter().find_map(|n| headers.iter().position(|h| h == n));
    let title = col(&["track name", "title", "track title", "track", "song", "name", "canción", "cancion", "título", "titulo"])
        .ok_or(if headers.iter().any(|h| h == "album uri") {
            "Es la lista de álbumes, sin sus canciones: usa \"Export All\" en Exportify"
        } else {
            "El CSV no tiene una columna con el título de la canción"
        })?;
    let artist = col(&["artist name(s)", "artist name", "artist", "artists", "artista"]);
    let album = col(&["album name", "album", "álbum"]);
    let ms = col(&["duration (ms)", "track duration (ms)", "duration_ms"]);
    let list = col(&["playlist name", "playlist"]);
    let date = col(&["release date", "album release date"]);
    let exportify = headers.iter().any(|h| h == "artist name(s)");
    let default_name = if exportify { exportify_name(default_name) } else { default_name.to_string() };

    let mut lists: BTreeMap<String, Vec<Song>> = BTreeMap::new();
    for row in rd.records().flatten() {
        let get = |i: Option<usize>| i.and_then(|i| row.get(i)).unwrap_or("");
        let who = first_artist(get(artist), exportify);
        let secs = get(ms).trim().parse::<u64>().map(|v| v / 1000).unwrap_or(0);
        if let Some(mut s) = song(&who, get(Some(title)), get(album), secs) {
            s.year = get(date).trim().chars().take(4).collect();
            if s.year.len() != 4 || !s.year.bytes().all(|b| b.is_ascii_digit()) {
                s.year.clear();
            }
            let name = get(list).trim();
            lists.entry(if name.is_empty() { default_name.clone() } else { name.to_string() }).or_default().push(s);
        }
    }
    if lists.is_empty() {
        return Err("El archivo solo trae los títulos de las columnas, sin canciones. Revisa que en Exportify hayas entrado con la cuenta correcta".into());
    }
    lib.lists.extend(lists.into_iter().map(|(name, songs)| List { name, songs }));
    Ok(())
}

// ── Apple Music / iTunes (Library.xml, formato plist) ───────────────────

enum Plist {
    Text(String),
    Bool(bool),
    Dict(HashMap<String, Plist>),
    Array(Vec<Plist>),
}

impl Plist {
    fn get(&self, key: &str) -> Option<&Plist> {
        match self {
            Plist::Dict(d) => d.get(key),
            _ => None,
        }
    }
    fn text(&self, key: &str) -> &str {
        match self.get(key) {
            Some(Plist::Text(t)) => t,
            _ => "",
        }
    }
}

fn parse_plist(xml: &str) -> Option<Plist> {
    use quick_xml::events::Event;
    let mut reader = quick_xml::Reader::from_str(xml);
    // Pila de contenedores abiertos, cada uno con la clave pendiente.
    let mut stack: Vec<(Plist, Option<String>)> = Vec::new();
    let mut tag = String::new();
    let mut text = String::new();
    let mut root = None;
    fn push(stack: &mut [(Plist, Option<String>)], root: &mut Option<Plist>, v: Plist) {
        match stack.last_mut() {
            Some((Plist::Dict(d), key)) => {
                if let Some(k) = key.take() {
                    d.insert(k, v);
                }
            }
            Some((Plist::Array(a), _)) => a.push(v),
            _ => *root = Some(v),
        }
    }
    loop {
        match reader.read_event().ok()? {
            Event::Start(e) => {
                tag = e.name().as_ref().to_string();
                text.clear();
                match tag.as_str() {
                    "dict" => stack.push((Plist::Dict(HashMap::new()), None)),
                    "array" => stack.push((Plist::Array(Vec::new()), None)),
                    _ => {}
                }
                if stack.len() > 64 {
                    return None;
                }
            }
            Event::Empty(e) => match e.name().as_ref() {
                "true" => push(&mut stack, &mut root, Plist::Bool(true)),
                "false" => push(&mut stack, &mut root, Plist::Bool(false)),
                _ => {}
            },
            Event::Text(t) => text.push_str(&t.xml10_content()),
            // Las entidades (&amp; y similares) llegan como evento aparte.
            Event::GeneralRef(r) => {
                let name = r.xml10_content();
                match name.strip_prefix('#') {
                    Some(n) => {
                        let code = match n.strip_prefix('x') {
                            Some(h) => u32::from_str_radix(h, 16).ok(),
                            None => n.parse().ok(),
                        };
                        text.extend(code.and_then(char::from_u32));
                    }
                    None => text.push_str(quick_xml::escape::resolve_predefined_entity(&name).unwrap_or("")),
                }
            }
            Event::End(e) => {
                let name = e.name().as_ref().to_string();
                match name.as_str() {
                    "dict" | "array" => {
                        let (v, _) = stack.pop()?;
                        push(&mut stack, &mut root, v);
                    }
                    "key" => {
                        if let Some((_, key)) = stack.last_mut() {
                            *key = Some(text.clone());
                        }
                    }
                    "string" | "integer" | "date" | "real" if name == tag => {
                        push(&mut stack, &mut root, Plist::Text(text.clone()));
                    }
                    _ => {}
                }
                text.clear();
                tag.clear();
            }
            Event::Eof => break,
            _ => {}
        }
    }
    root
}

fn itunes_xml(xml: &str, lib: &mut Library) -> Result<(), String> {
    let root = parse_plist(xml).ok_or("No se pudo leer el XML")?;
    let Some(Plist::Dict(tracks)) = root.get("Tracks") else {
        return Err("No es una biblioteca de Apple Music o iTunes".into());
    };
    let song_of = |t: &Plist| {
        song(t.text("Artist"), t.text("Name"), t.text("Album"), t.text("Total Time").parse::<u64>().unwrap_or(0) / 1000)
    };
    let mut in_lists = false;
    if let Some(Plist::Array(lists)) = root.get("Playlists") {
        for p in lists {
            // La biblioteca completa y las carpetas del programa no son listas propias.
            let skip = matches!(p.get("Master"), Some(Plist::Bool(true))) || p.get("Distinguished Kind").is_some();
            if skip {
                continue;
            }
            let Some(Plist::Array(items)) = p.get("Playlist Items") else { continue };
            let songs: Vec<Song> = items.iter().filter_map(|i| tracks.get(i.text("Track ID")).and_then(song_of)).collect();
            if !songs.is_empty() {
                in_lists = true;
                lib.lists.push(List { name: p.text("Name").to_string(), songs });
            }
        }
    }
    if !in_lists {
        let mut ids: Vec<&String> = tracks.keys().collect();
        ids.sort_by_key(|k| k.parse::<u64>().unwrap_or(0));
        let songs: Vec<Song> = ids.iter().filter_map(|id| song_of(&tracks[*id])).collect();
        lib.lists.push(List { name: "Biblioteca".into(), songs });
    }
    Ok(())
}

// ── Listas de reproducción ya existentes ────────────────────────────────

fn file_name_of(path: &str) -> &str {
    path.rsplit(['/', '\\']).next().unwrap_or(path)
}

fn is_audio_path(s: &str) -> bool {
    s.rsplit_once('.').is_some_and(|(_, e)| AUDIO.contains(&e.to_ascii_lowercase().as_str()))
}

fn song_from_path(path: &str) -> Option<Song> {
    let name = file_name_of(path);
    split_line(name.rsplit_once('.').map_or(name, |(s, _)| s))
}

fn m3u_songs(text: &str) -> Vec<Song> {
    let mut out = Vec::new();
    let mut info: Option<(u64, String)> = None;
    for line in text.lines().map(str::trim).filter(|l| !l.is_empty()) {
        if let Some(rest) = line.strip_prefix("#EXTINF:") {
            if let Some((d, t)) = rest.split_once(',') {
                info = Some((d.trim().parse::<f64>().unwrap_or(0.0).max(0.0) as u64, t.trim().to_string()));
            }
            continue;
        }
        if line.starts_with('#') {
            continue;
        }
        let found = match info.take() {
            Some((d, t)) if t.contains(" - ") => split_line(&t).map(|s| Song { duration: d, ..s }),
            Some((d, _)) => song_from_path(line).map(|s| Song { duration: d, ..s }),
            None => song_from_path(line),
        };
        out.extend(found);
    }
    out
}

fn pls_songs(text: &str) -> Vec<Song> {
    let mut files: BTreeMap<u32, String> = BTreeMap::new();
    let mut titles: HashMap<u32, String> = HashMap::new();
    for line in text.lines() {
        let Some((k, v)) = line.trim().split_once('=') else { continue };
        let k = k.to_ascii_lowercase();
        if let Some(n) = k.strip_prefix("file").and_then(|n| n.parse().ok()) {
            files.insert(n, v.to_string());
        } else if let Some(n) = k.strip_prefix("title").and_then(|n| n.parse().ok()) {
            titles.insert(n, v.to_string());
        }
    }
    files
        .into_iter()
        .filter_map(|(n, f)| match titles.get(&n) {
            Some(t) if t.contains(" - ") => split_line(t),
            _ => song_from_path(&f),
        })
        .collect()
}

/// `.mbp` de MusicBee: XML, o el formato binario de .NET (largo en 7 bits + texto).
fn mbp_songs(bytes: &[u8]) -> Vec<Song> {
    let text = decode_text(bytes);
    let mut paths: Vec<String> = Vec::new();
    if text.trim_start().starts_with('<') {
        for token in text.split(|c: char| "<>\"\r\n\t".contains(c)) {
            let t = token.trim();
            if is_audio_path(t) {
                paths.push(t.replace("&amp;", "&").replace("&apos;", "'").replace("&quot;", "\"").replace("&lt;", "<").replace("&gt;", ">"));
            }
        }
    } else {
        let mut i = 0;
        while i < bytes.len() {
            let (mut len, mut shift, mut used) = (0usize, 0, 0);
            for &b in bytes[i..].iter().take(5) {
                len |= ((b & 0x7F) as usize) << shift;
                used += 1;
                shift += 7;
                if b & 0x80 == 0 {
                    break;
                }
            }
            let (start, end) = (i + used, i + used + len);
            if len > 0 && len < 2048 && end <= bytes.len() {
                if let Ok(s) = std::str::from_utf8(&bytes[start..end]) {
                    if is_audio_path(s) {
                        paths.push(s.to_string());
                        i = end;
                        continue;
                    }
                }
            }
            i += 1;
        }
    }
    paths.iter().filter_map(|p| song_from_path(p)).collect()
}

// ── Lectura ─────────────────────────────────────────────────────────────

fn parse_one(path: &Path, lib: &mut Library) -> Result<(), String> {
    let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
    let stem = path.file_stem().and_then(|s| s.to_str()).unwrap_or("Lista").to_string();
    if ext == "zip" {
        return spotify_zip(path, lib);
    }
    let len = std::fs::metadata(path).map_err(|e| e.to_string())?.len();
    if len > MAX_BYTES {
        return Err("El archivo es demasiado grande".into());
    }
    let bytes = std::fs::read(path).map_err(|e| e.to_string())?;
    let songs = match ext.as_str() {
        "json" => {
            let json: Value = serde_json::from_str(&decode_text(&bytes)).map_err(|e| format!("JSON no válido: {e}"))?;
            return if spotify_json(&json, lib) { Ok(()) } else { Err("No es un archivo de listas o biblioteca de Spotify".into()) };
        }
        "csv" => return parse_csv(&decode_text(&bytes), &stem, lib),
        "xml" => return itunes_xml(&decode_text(&bytes), lib),
        "m3u" | "m3u8" => m3u_songs(&decode_text(&bytes)),
        "pls" => pls_songs(&decode_text(&bytes)),
        "mbp" => mbp_songs(&bytes),
        "txt" => decode_text(&bytes).lines().filter_map(split_line).collect(),
        _ => return Err("Ese tipo de archivo no es una lista".into()),
    };
    if songs.is_empty() {
        return Err("No se encontraron canciones".into());
    }
    lib.lists.push(List { name: stem, songs });
    Ok(())
}

#[tauri::command]
pub async fn lib_parse(paths: Vec<String>) -> Result<Library, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut lib = Library::default();
        for p in paths {
            let path = PathBuf::from(&p);
            if let Err(e) = parse_one(&path, &mut lib) {
                lib.warnings.push(format!("{}: {e}", file_name_of(&p)));
            }
        }
        lib
    })
    .await
    .map_err(|e| e.to_string())
}

fn deezer_id(url: &str) -> Option<String> {
    let u = url::Url::parse(url).ok()?;
    if !u.host_str()?.ends_with("deezer.com") {
        return None;
    }
    let mut parts = u.path_segments()?;
    parts.find(|p| *p == "playlist")?;
    parts.next().filter(|id| !id.is_empty() && id.chars().all(|c| c.is_ascii_digit())).map(str::to_string)
}

async fn deezer_list(url: &str) -> Result<List, String> {
    let client = reqwest::Client::builder().timeout(std::time::Duration::from_secs(20)).build().map_err(|e| e.to_string())?;
    let mut id = deezer_id(url);
    if id.is_none() {
        // Los enlaces cortos redirigen a la dirección completa.
        let res = client.get(url).send().await.map_err(|e| e.to_string())?;
        id = deezer_id(res.url().as_str());
    }
    let id = id.ok_or("No reconozco ese enlace de Deezer como una lista")?;
    let get = |u: String| {
        let client = client.clone();
        async move { client.get(u).send().await.map_err(|e| e.to_string())?.json::<Value>().await.map_err(|e| e.to_string()) }
    };
    let head = get(format!("https://api.deezer.com/playlist/{id}")).await?;
    if head.get("error").is_some() {
        return Err("Deezer no deja ver esa lista (¿es privada?)".into());
    }
    let name = str_of(&head, "title").to_string();
    let mut songs = Vec::new();
    let mut next = Some(format!("https://api.deezer.com/playlist/{id}/tracks?limit=200"));
    let mut pages = 0;
    while let Some(u) = next.take() {
        let page = get(u).await?;
        for t in page.get("data").and_then(Value::as_array).into_iter().flatten() {
            let artist = t.get("artist").map(|a| str_of(a, "name")).unwrap_or("");
            let album = t.get("album").map(|a| str_of(a, "title")).unwrap_or("");
            songs.extend(song(artist, str_of(t, "title"), album, t.get("duration").and_then(Value::as_u64).unwrap_or(0)));
        }
        pages += 1;
        next = page.get("next").and_then(Value::as_str).filter(|n| n.starts_with("https://api.deezer.com/") && pages < 100).map(str::to_string);
    }
    if songs.is_empty() {
        return Err("La lista de Deezer está vacía".into());
    }
    Ok(List { name: if name.is_empty() { "Deezer".into() } else { name }, songs })
}

/// Texto pegado: un enlace de Deezer o líneas "Artista - Título".
#[tauri::command]
pub async fn lib_parse_text(text: String) -> Result<Library, String> {
    let mut lib = Library::default();
    let trimmed = text.trim();
    if trimmed.starts_with("http") && !trimmed.contains('\n') {
        if trimmed.contains("spotify.com") {
            return Err("Spotify no deja leer sus listas desde un enlace. Usa Exportify para traer toda tu biblioteca de una vez.".into());
        }
        lib.lists.push(deezer_list(trimmed).await?);
        return Ok(lib);
    }
    let songs: Vec<Song> = trimmed.lines().filter_map(split_line).collect();
    if songs.is_empty() {
        return Err("No hay canciones en el texto".into());
    }
    lib.lists.push(List { name: "Lista pegada".into(), songs });
    Ok(lib)
}

// ── Lo que ya se tiene ──────────────────────────────────────────────────

fn key_of(artist: &str, title: &str) -> String {
    let full = if artist.trim().is_empty() { title.to_string() } else { format!("{artist} - {title}") };
    crate::explorer::normalize_title_for_dupe(&full)
}

/// Para cada canción, la ruta de la que ya está en la carpeta de música.
#[tauri::command]
pub async fn lib_lookup(folder: String, songs: Vec<Song>) -> Result<Vec<Option<String>>, String> {
    let root = PathBuf::from(folder.trim());
    tauri::async_runtime::spawn_blocking(move || {
        let mut have: HashMap<String, String> = HashMap::new();
        if root.is_dir() {
            let mut pending = vec![(root, 0)];
            while let Some((dir, depth)) = pending.pop() {
                let Ok(entries) = std::fs::read_dir(dir) else { continue };
                for e in entries.flatten() {
                    let Ok(kind) = e.file_type() else { continue };
                    let p = e.path();
                    if kind.is_dir() && depth < 8 {
                        pending.push((p, depth + 1));
                    } else if kind.is_file() && is_audio_path(&p.to_string_lossy()) {
                        if let Some(stem) = p.file_stem().and_then(|s| s.to_str()) {
                            let key = crate::explorer::normalize_title_for_dupe(stem);
                            if !key.is_empty() {
                                have.insert(key, p.to_string_lossy().into_owned());
                            }
                        }
                    }
                }
            }
        }
        songs.iter().map(|s| have.get(&key_of(&s.artist, &s.title)).cloned()).collect()
    })
    .await
    .map_err(|e| e.to_string())
}

// ── Escribir listas ─────────────────────────────────────────────────────

#[derive(Deserialize)]
pub struct Entry {
    pub path: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub duration: u64,
}

#[derive(Deserialize)]
pub struct OutList {
    pub name: String,
    pub entries: Vec<Entry>,
}

/// Marca de las listas escritas por Atelier: solo esas se vuelven a pisar.
const MARK: &str = "ATELIER";

fn safe_name(name: &str) -> String {
    let clean: String = name.chars().filter(|c| !"<>:\"/\\|?*".contains(*c) && !c.is_control()).collect();
    let clean: String = clean.trim().trim_matches('.').chars().take(100).collect();
    if clean.trim().is_empty() { "Lista".into() } else { clean.trim().to_string() }
}

/// Ruta de `target` vista desde la carpeta `base`, con "/" en todos los sistemas.
fn relative(target: &Path, base: &Path) -> String {
    let (t, b): (Vec<Component>, Vec<Component>) = (target.components().collect(), base.components().collect());
    let same = t.iter().zip(&b).take_while(|(x, y)| x == y).count();
    // Sin nada en común (otra unidad en Windows) se deja la ruta completa.
    if same == 0 || (same == 1 && matches!(t[0], Component::RootDir)) {
        return target.to_string_lossy().into_owned();
    }
    let mut parts: Vec<String> = vec!["..".into(); b.len() - same];
    parts.extend(t[same..].iter().map(|c| c.as_os_str().to_string_lossy().into_owned()));
    parts.join("/")
}

fn xml_escape(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;")
}

/// Elige dónde escribir sin pisar una lista que no haya hecho Atelier.
fn free_target(folder: &Path, name: &str, ext: &str) -> PathBuf {
    for n in 1..1000 {
        let file = if n == 1 { format!("{name}.{ext}") } else { format!("{name} ({n}).{ext}") };
        let p = folder.join(file);
        match std::fs::read(&p) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return p,
            Ok(bytes) if String::from_utf8_lossy(&bytes[..bytes.len().min(300)]).contains(MARK) => return p,
            _ => {}
        }
    }
    folder.join(format!("{name} ({MARK}).{ext}"))
}

fn write_text(path: &Path, text: &str) -> Result<(), String> {
    let tmp = path.with_extension(format!("atelier-{}", std::process::id()));
    std::fs::write(&tmp, text).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        e.to_string()
    })
}

fn write_lists(folder: &Path, lists: &[OutList], formats: &[String]) -> Result<Vec<String>, String> {
    std::fs::create_dir_all(folder).map_err(|e| e.to_string())?;
    let mut written = Vec::new();
    for list in lists.iter().filter(|l| !l.entries.is_empty()) {
        let name = safe_name(&list.name);
        let clean = |s: &str| s.replace(['\n', '\r'], " ");
        for format in formats {
            let (path, text) = match format.as_str() {
                "m3u8" => {
                    let mut out = format!("#EXTM3U\n#{MARK}\n");
                    // Sonora marca como favoritas las canciones de esta lista;
                    // los demás reproductores ignoran la línea.
                    if list.name == LIKED {
                        out.push_str("#SONORA:FAVORITES\n");
                    }
                    for e in &list.entries {
                        let duration = if e.duration == 0 { -1 } else { e.duration as i64 };
                        out.push_str(&format!("#EXTINF:{duration},{}\n{}\n", clean(&e.title), clean(&relative(Path::new(&e.path), folder))));
                    }
                    (free_target(folder, &name, "m3u8"), out)
                }
                "mbp" => {
                    let mut out = format!(
                        "<?xml version=\"1.0\" encoding=\"utf-8\"?>\n<MusicBeePlaylist SchemaVersion=\"1\" Generator=\"{MARK}\" Name=\"{}\">\n",
                        xml_escape(&list.name)
                    );
                    for e in &list.entries {
                        out.push_str(&format!("  <Track>{}</Track>\n", xml_escape(&e.path)));
                    }
                    out.push_str("</MusicBeePlaylist>\n");
                    (free_target(folder, &name, "mbp"), out)
                }
                other => return Err(format!("Formato de lista desconocido: {other}")),
            };
            write_text(&path, &text)?;
            written.push(path.to_string_lossy().into_owned());
        }
    }
    Ok(written)
}

#[tauri::command]
pub async fn lib_write_lists(folder: String, lists: Vec<OutList>, formats: Vec<String>) -> Result<Vec<String>, String> {
    if folder.trim().is_empty() {
        return Err("Elige una carpeta para las listas".into());
    }
    tauri::async_runtime::spawn_blocking(move || write_lists(Path::new(folder.trim()), &lists, &formats))
        .await
        .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("atelier-lib-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn parse(dir: &Path, name: &str, body: &str) -> Library {
        let p = dir.join(name);
        std::fs::write(&p, body).unwrap();
        let mut lib = Library::default();
        parse_one(&p, &mut lib).unwrap();
        lib
    }

    #[test]
    fn reads_every_source() {
        let d = tmp("parse");
        let lib = parse(&d, "Playlist1.json", r#"{"playlists":[{"name":"Viaje","items":[{"track":{"trackName":"Yellow","artistName":"Coldplay","albumName":"Parachutes"}},{"episode":{}}]}]}"#);
        assert_eq!((lib.lists[0].name.as_str(), lib.lists[0].songs.len()), ("Viaje", 1));
        let lib = parse(&d, "YourLibrary.json", r#"{"tracks":[{"artist":"Queen","album":"Jazz","track":"Jealousy"}]}"#);
        assert_eq!(lib.lists[0].name, "Me gusta");

        let lib = parse(&d, "exportify.csv", "\"Track URI\",\"Track Name\",\"Album Name\",\"Artist Name(s)\",\"Track Duration (ms)\"\n\"x\",\"One More Time\",\"Discovery\",\"Daft Punk;Romanthony\",\"320357\"\n");
        assert_eq!(lib.lists[0].songs[0], Song { artist: "Daft Punk".into(), title: "One More Time".into(), album: "Discovery".into(), duration: 320, year: String::new() });
        let lib = parse(&d, "tmm.csv", "Track name,Artist name,Album,Playlist name\nA,B,,Uno\nC,D,,Dos\n");
        assert_eq!(lib.lists.len(), 2);

        let xml = r#"<?xml version="1.0"?><plist version="1.0"><dict><key>Tracks</key><dict><key>7</key><dict><key>Name</key><string>Rock &amp; Roll</string><key>Artist</key><string>Led Zeppelin</string><key>Total Time</key><integer>220000</integer></dict></dict><key>Playlists</key><array><dict><key>Name</key><string>Biblioteca</string><key>Master</key><true/><key>Playlist Items</key><array><dict><key>Track ID</key><integer>7</integer></dict></array></dict><dict><key>Name</key><string>Favoritas</string><key>Playlist Items</key><array><dict><key>Track ID</key><integer>7</integer></dict></array></dict></array></dict></plist>"#;
        let lib = parse(&d, "Library.xml", xml);
        assert_eq!(lib.lists.len(), 1);
        assert_eq!((lib.lists[0].name.as_str(), lib.lists[0].songs[0].title.as_str(), lib.lists[0].songs[0].duration), ("Favoritas", "Rock & Roll", 220));

        let lib = parse(&d, "a.m3u8", "#EXTM3U\n#EXTINF:200,Muse - Uprising\n../x/uprising.mp3\nC:\\m\\Blur - Song 2.flac\n");
        assert_eq!(lib.lists[0].songs.iter().map(|s| s.title.as_str()).collect::<Vec<_>>(), ["Uprising", "Song 2"]);
        let lib = parse(&d, "a.pls", "[playlist]\nFile1=/m/Air - La Femme.mp3\nTitle1=Air - La Femme d'Argent\n");
        assert_eq!(lib.lists[0].songs[0].title, "La Femme d'Argent");
        let lib = parse(&d, "a.mbp", "<MusicBeePlaylist><Track>D:\\m\\Simon &amp; Garfunkel - America.mp3</Track></MusicBeePlaylist>");
        assert_eq!(lib.lists[0].songs[0].artist, "Simon & Garfunkel");
        let lib = parse(&d, "a.txt", "Beck – Loser\n\n# nota\n");
        assert_eq!(lib.lists[0].songs, vec![Song { artist: "Beck".into(), title: "Loser".into(), album: String::new(), duration: 0, year: String::new() }]);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn reads_exportify_net_files() {
        let d = tmp("net");
        let head = "Track URI,ISRC,Track Name,Album Name,Artist Name(s),Release Date,Duration (ms),Popularity\n";
        let row = "\"u\",\"i\",\"Burbujas de Amor\",\"Bachata Rosa\",\"Juan Luis Guerra 4.40\",\"1990-12-11\",\"251000\",\"60\"\n";
        for (file, list) in [("Liked_Songs.csv", "Me gusta"), ("Saved_Albums (1).csv", "Álbumes guardados")] {
            let lib = parse(&d, file, &format!("\u{feff}{head}{row}"));
            assert_eq!(lib.lists[0].name, list);
            assert_eq!((lib.lists[0].songs[0].album.as_str(), lib.lists[0].songs[0].year.as_str()), ("Bachata Rosa", "1990"));
        }
        for (raw, clean) in [
            ("Bohemian Rhapsody - Remastered 2011", "Bohemian Rhapsody"),
            ("Hotel California - 2013 Remaster", "Hotel California"),
            ("De Música Ligera - Remasterizado 2007", "De Música Ligera"),
            ("Help! - Mono - 2009 Remaster", "Help!"),
            ("Creep - Live", "Creep - Live"),
            ("Mono", "Mono"),
        ] {
            assert_eq!(song("x", raw, "", 0).unwrap().title, clean);
        }
        // Como llega cuando la cuenta no tiene nada: solo los títulos.
        let p = d.join("Liked_Songs.csv");
        std::fs::write(&p, format!("\u{feff}{head}")).unwrap();
        assert!(parse_one(&p, &mut Library::default()).unwrap_err().contains("sin canciones"));

        let entry = || vec![Entry { path: d.join("a.mp3").to_string_lossy().into_owned(), title: "a".into(), duration: 1 }];
        let lists = [OutList { name: "Me gusta".into(), entries: entry() }, OutList { name: "Otra".into(), entries: entry() }];
        let out = write_lists(&d, &lists, &["m3u8".to_string()]).unwrap();
        assert!(std::fs::read_to_string(&out[0]).unwrap().starts_with("#EXTM3U\n#ATELIER\n#SONORA:FAVORITES\n"));
        assert!(!std::fs::read_to_string(&out[1]).unwrap().contains("SONORA"));
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn reads_the_whole_exportify_zip() {
        use std::io::Write;
        let d = tmp("zip");
        let p = d.join("spotify_playlists.zip");
        let mut zip = zip::ZipWriter::new(std::fs::File::create(&p).unwrap());
        let head = "\"Track URI\",\"Track Name\",\"Artist Name(s)\",\"Track Duration (ms)\"\n";
        for (name, body) in [
            ("liked.csv", format!("{head}\"u\",\"See You Again\",\"Tyler\\, The Creator, Kali Uchis\",\"180000\"\n")),
            ("para_correr.csv", format!("{head}\"u\",\"Uprising\",\"Muse\",\"305000\"\n")),
            ("vacia.csv", head.to_string()),
            ("saved_albums.csv", "\"Album Name\"\n\"Jazz\"\n".to_string()),
        ] {
            zip.start_file(name, zip::write::SimpleFileOptions::default()).unwrap();
            zip.write_all(body.as_bytes()).unwrap();
        }
        zip.finish().unwrap();
        let mut lib = Library::default();
        parse_one(&p, &mut lib).unwrap();
        assert_eq!(lib.lists.iter().map(|l| l.name.as_str()).collect::<Vec<_>>(), ["Me gusta", "Para correr"]);
        assert_eq!(lib.lists[0].songs[0].artist, "Tyler, The Creator");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn writes_lists_without_clobbering_foreign_ones() {
        let d = tmp("write");
        let music = d.join("Música");
        std::fs::create_dir_all(&music).unwrap();
        let folder = music.join("Listas");
        std::fs::create_dir_all(&folder).unwrap();
        std::fs::write(folder.join("Viaje.m3u8"), "#EXTM3U\nmia.mp3\n").unwrap();
        let lists = [OutList {
            name: "Viaje".into(),
            entries: vec![Entry { path: music.join("A & B - C.mp3").to_string_lossy().into_owned(), title: "A & B - C".into(), duration: 10 }],
        }];
        let formats = ["m3u8".to_string(), "mbp".to_string()];
        let out = write_lists(&folder, &lists, &formats).unwrap();
        assert!(out[0].ends_with("Viaje (2).m3u8"), "{out:?}");
        assert_eq!(std::fs::read_to_string(folder.join("Viaje.m3u8")).unwrap(), "#EXTM3U\nmia.mp3\n");
        assert!(std::fs::read_to_string(&out[0]).unwrap().contains("\n../A & B - C.mp3\n"));
        assert!(std::fs::read_to_string(&out[1]).unwrap().contains("A &amp; B - C.mp3</Track>"));
        // Volver a escribir reemplaza la propia, no acumula copias.
        assert_eq!(write_lists(&folder, &lists, &formats).unwrap(), out);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn recognises_deezer_links() {
        assert_eq!(deezer_id("https://www.deezer.com/es/playlist/908622995").as_deref(), Some("908622995"));
        assert_eq!(deezer_id("https://evil.example/playlist/1"), None);
    }
}
