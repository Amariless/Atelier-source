// Descarga de audio y video con yt-dlp.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

use once_cell::sync::Lazy;
use regex::{Regex, RegexBuilder};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, BufReader};
use tokio::process::Command;
use tokio::sync::Semaphore;
use tokio::task::JoinSet;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x08000000;

// ══════════════════════════════════════════════════════════════════════════
//  REGEX ESTÁTICAS (portadas 1:1 de tool.py)
// ══════════════════════════════════════════════════════════════════════════

/// Texto que no dice nada de la canción: se borra junto con su paréntesis.
static NOISE: Lazy<Regex> = Lazy::new(|| {
    RegexBuilder::new(concat!(
        r"\b(",
        r"hd|hq|4k|8k|2k|720p|1080p|2160p|uhd|fhd|",
        r"official|oficial|music\s*video|lyric\s*video|video|vídeo|videoclip|audio|visualizer|",
        r"letra|lyrics?|subtitulado|subtitles?|sub\s*español|closed\s*captions?|",
        r"remaster(?:ed|izado)?|m/?v|color\s*coded|rom\s*\+?\s*(?:han\s*\+?\s*)?eng|",
        r"auto[-\s]?generated|provided\s*to\s*youtube|topic|vevo|",
        r"full\s*(?:song|album)|completo|stereo|mono|hifi|explicit|",
        r"prod(?:uced)?\.?\s*(?:by)?|premiere|estreno|free\s*(?:download|dl)|out\s*now",
        r")\b"
    ))
    .case_insensitive(true)
    .build()
    .expect("NOISE regex inválido")
});

/// Texto que distingue una versión de otra: su paréntesis se conserva.
static VERSION_MARK: Lazy<Regex> = Lazy::new(|| {
    RegexBuilder::new(concat!(
        r"\b(feat(?:uring)?|ft|con|remix|mix|edit|live|en\s*vivo|directo|acoustic|ac[uú]stic[oa]|",
        r"unplugged|cover|instrumental|karaoke|version|versión|ver|demo|session|sesión|",
        r"extended|slowed|sped\s*up|nightcore|reprise|interlude)\b"
    ))
    .case_insensitive(true)
    .build()
    .expect("VERSION_MARK regex inválido")
});

/// Dentro de un paréntesis de versión, estas palabras sobran ("Official Live Video" → "Live").
static NOISE_IN_VERSION: Lazy<Regex> = Lazy::new(|| {
    RegexBuilder::new(r"\b(official|oficial|music\s*video|video|vídeo|videoclip|audio|lyrics?|letra|hd|hq|4k)\b")
        .case_insensitive(true)
        .build()
        .expect("NOISE_IN_VERSION regex inválido")
});

/// Ruido suelto al final del título, sin paréntesis ("Canción - Official Video").
static TRAILING_NOISE: Lazy<Regex> = Lazy::new(|| {
    RegexBuilder::new(concat!(
        r"[\s\-:]+(?:",
        r"official\s+(?:music\s+|lyrics?\s+)?(?:video|audio|visualizer|mv|clip)|",
        r"(?:video|audio|clip)\s+(?:oficial|lyrics?)|",
        r"lyrics?\s+video|official\s+lyrics?|(?:con\s+)?letra|lyrics|official|oficial|",
        r"music\s+video|visualizer|m/v|mv|hd|hq|4k",
        r")\s*$"
    ))
    .case_insensitive(true)
    .build()
    .expect("TRAILING_NOISE regex inválido")
});

/// `Artista "Canción"` (habitual en videoclips) sin guion que los separe.
static QUOTED_TITLE: Lazy<Regex> =
    Lazy::new(|| Regex::new(r#"^(.{2,}?)\s+["']([^"']{2,})["']$"#).unwrap());

static CHANNEL_SUFFIX: Lazy<Regex> = Lazy::new(|| {
    RegexBuilder::new(concat!(
        r"\s*[-–—]\s*(",
        r"vevo|records?|music|entertainment|official|tv|channel|",
        r"productions?|label|discos?|media|sounds?|audio|",
        r"hybe\s*labels?|sm\s*entertainment|yg\s*entertainment|",
        r"jyp\s*entertainment|big\s*hit|starship|stone\s*music|",
        r"loen|kakao|stone|ktmg|",
        r"emi|sony|universal|warner|island|columbia|atlantic|",
        r"republic|interscope|def\s*jam|epic|rca|virgin",
        r")\s*$"
    ))
    .case_insensitive(true)
    .build()
    .expect("CHANNEL_SUFFIX regex inválido")
});

static TOPIC_CHANNEL: Lazy<Regex> = Lazy::new(|| {
    RegexBuilder::new(r"^(.+?)\s*-\s*Topic$")
        .case_insensitive(true)
        .build()
        .expect("TOPIC_CHANNEL regex inválido")
});

// En %(artist)s YouTube Music lista a todos los participantes; solo el primero
// es el principal.
static MULTI_ARTIST_SEP: Lazy<Regex> = Lazy::new(|| Regex::new(r"\s*[,;]\s*|\s+/\s+").unwrap());

fn primary_artist(s: &str) -> String {
    MULTI_ARTIST_SEP
        .splitn(s.trim(), 2)
        .next()
        .unwrap_or(s)
        .trim()
        .to_string()
}

static ALT_SEP: Lazy<Regex> = Lazy::new(|| Regex::new(r"\s*[|｜·•／/]\s*").unwrap());
static NUM_PREFIX: Lazy<Regex> = Lazy::new(|| Regex::new(r"^\d{1,3}[\s.:\-–]+").unwrap());
static MULTI_SPACE: Lazy<Regex> = Lazy::new(|| Regex::new(r"\s{2,}").unwrap());
static TRAILING_DASH: Lazy<Regex> = Lazy::new(|| Regex::new(r"\s*-\s*$").unwrap());
static LEADING_DASH: Lazy<Regex> = Lazy::new(|| Regex::new(r"^\s*-\s*").unwrap());
static WIN_INVALID: Lazy<Regex> = Lazy::new(|| Regex::new(r#"[<>:"/\\|?*\x00-\x1f]"#).unwrap());
static BRACKET_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"\[([^\[\]]*)\]").unwrap());
static PAREN_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"\(([^\(\)]*)\)").unwrap());
static LIST_PARAM: Lazy<Regex> = Lazy::new(|| Regex::new(r"[&?]list=([^&]+)").unwrap());
static SPOTIFY_ALBUM_PL: Lazy<Regex> = Lazy::new(|| Regex::new(r"spotify\.com/(album|playlist)/").unwrap());
static START_RADIO: Lazy<Regex> = Lazy::new(|| Regex::new(r"[&?]start_radio=\d+").unwrap());
static INDEX_PARAM: Lazy<Regex> = Lazy::new(|| Regex::new(r"[&?]index=\d+").unwrap());
static SEED_VIDEO_RADIO: Lazy<Regex> = Lazy::new(|| Regex::new(r"^RD[A-Za-z0-9_-]{11}$").unwrap());

fn is_throwaway_radio_id(list_id: &str) -> bool {
    SEED_VIDEO_RADIO.is_match(list_id)
        || list_id.starts_with("LL")
        || list_id.starts_with("WL")
        || list_id.starts_with("FL")
}

static CHAR_MAP: &[(&str, &str)] = &[
    ("？", "?"), ("！", "!"), ("～", "~"), ("：", ":"), ("；", ";"),
    ("，", ","), ("。", "."), ("「", "\""), ("」", "\""), ("『", "'"),
    ("』", "'"), ("【", "["), ("】", "]"), ("《", "<"), ("》", ">"),
    ("·", "-"), ("•", "-"), ("‧", "-"),
    ("\u{200b}", ""), ("\u{200c}", ""), ("\u{200d}", ""), ("\u{feff}", ""),
    ("\u{2019}", "'"), ("\u{2018}", "'"), ("\u{201c}", "\""), ("\u{201d}", "\""),
    ("\u{2013}", "-"), ("\u{2014}", "-"), ("\u{2026}", "..."),
];

// ══════════════════════════════════════════════════════════════════════════
//  LIMPIEZA DE TÍTULO (portado de tool.py)
// ══════════════════════════════════════════════════════════════════════════

fn normalize_chars(t: &str) -> String {
    let mut s = t.to_string();
    for (bad, good) in CHAR_MAP.iter() {
        s = s.replace(bad, good);
    }
    s.chars()
        .filter(|&c| c as u32 >= 0x20 || c == '\t' || c == '\n')
        .collect()
}

fn remove_noisy_brackets(t: &str) -> String {
    fn rewrite(open: char, close: char, whole: &str, inner: &str) -> String {
        if VERSION_MARK.is_match(inner) {
            let kept = NOISE_IN_VERSION.replace_all(inner, "");
            let kept = MULTI_SPACE.replace_all(kept.trim(), " ").to_string();
            format!("{open}{kept}{close}")
        } else if NOISE.is_match(inner) {
            String::new()
        } else {
            whole.to_string()
        }
    }
    let t = BRACKET_RE.replace_all(t, |c: &regex::Captures| rewrite('[', ']', &c[0], &c[1]));
    PAREN_RE.replace_all(&t, |c: &regex::Captures| rewrite('(', ')', &c[0], &c[1])).to_string()
}

fn strip_trailing_noise(t: &str) -> String {
    let mut cur = t.trim().to_string();
    loop {
        let next = TRAILING_NOISE.replace(&cur, "").trim().to_string();
        // Nunca se come un lado entero de "Artista - Canción".
        if next == cur || next.is_empty() || (cur.contains(" - ") && !next.contains(" - ")) {
            return cur;
        }
        cur = next;
    }
}

fn extract_artist_from_channel(channel: &str) -> Option<String> {
    TOPIC_CHANNEL
        .captures(channel.trim())
        .map(|c| c[1].trim().to_string())
}

fn is_emoji_or_symbol(c: char) -> bool {
    let cp = c as u32;
    (0x1F300..=0x1FAFF).contains(&cp) || (0x2600..=0x27BF).contains(&cp) || (0xFE00..=0xFE0F).contains(&cp)
}

pub fn clean_title(raw: &str, channel: &str) -> String {
    let mut t = normalize_chars(raw.trim());
    t = ALT_SEP.replace_all(&t, " - ").to_string();
    t = t.chars().filter(|&c| !is_emoji_or_symbol(c)).collect();
    t = remove_noisy_brackets(&t);
    t = strip_trailing_noise(&MULTI_SPACE.replace_all(&t, " "));
    t = CHANNEL_SUFFIX.replace(&t, "").to_string();
    t = NUM_PREFIX.replace(&t, "").to_string();
    t = MULTI_SPACE.replace_all(&t, " ").to_string();
    t = TRAILING_DASH.replace(&t, "").to_string();
    t = LEADING_DASH.replace(&t, "").to_string();
    t = t.trim_matches(|c: char| c == '.' || c == ' ').to_string();
    if !t.contains(" - ") {
        t = QUOTED_TITLE.replace(&t, "$1 - $2").to_string();
    }
    t = WIN_INVALID.replace_all(&t, "").to_string();
    t = t.trim().to_string();

    if !channel.is_empty() && !t.contains(" - ") {
        if let Some(artist) = extract_artist_from_channel(channel) {
            t = format!("{artist} - {t}");
        }
    }

    if t.chars().count() > 2 { t } else { raw.to_string() }
}

fn channel_is_generic(s: &str) -> bool {
    let k = name_key(s);
    k.is_empty() || k == "variousartists" || k == "unknownartist"
}

fn name_key(s: &str) -> String {
    s.chars().filter(|c| c.is_alphanumeric()).flat_map(|c| c.to_lowercase()).collect()
}

fn same_name(a: &str, b: &str) -> bool {
    let (a, b) = (name_key(a), name_key(b));
    if a.is_empty() || b.is_empty() { return false; }
    a == b || (a.len() >= 4 && b.contains(&a)) || (b.len() >= 4 && a.contains(&b))
}

/// Quita el prefijo "Artista - " de un título, sin importar mayúsculas ni signos.
fn strip_artist_prefix<'a>(title: &'a str, artist: &str) -> &'a str {
    match title.split_once(" - ") {
        Some((left, right)) if !artist.is_empty() && name_key(left) == name_key(artist) => right.trim(),
        _ => title,
    }
}

/// Artista y canción deducidos de lo que publica el sitio, antes de confirmarlos
/// contra un catálogo. `confident` indica si se puede confiar en «Artista -
/// Canción» aunque ningún catálogo la reconozca.
#[derive(Debug, PartialEq)]
struct NameGuess {
    artist: String,
    title: String,
    confident: bool,
}

fn uploader_name(artist_field: &str, channel: &str) -> String {
    let base = if artist_field.is_empty() { channel } else { artist_field };
    let name = primary_artist(base);
    if let Some(c) = TOPIC_CHANNEL.captures(&name) {
        return c[1].trim().to_string();
    }
    CHANNEL_SUFFIX.replace(&name, "").trim().to_string()
}

fn guess_names(raw: &str, track: &str, artist_field: &str, channel: &str, platform: &str) -> NameGuess {
    let uploader = uploader_name(artist_field, channel);
    // Metadatos de YouTube Music (artist + track) son la fuente más fiable.
    if !uploader.is_empty() && !track.is_empty() && !channel_is_generic(&uploader) {
        let title = clean_title(track, "");
        let title = strip_artist_prefix(&title, &uploader).to_string();
        return NameGuess { artist: uploader, title, confident: true };
    }
    let cleaned = orient_artist_title(&clean_title(raw, ""), &uploader);
    if let Some((left, right)) = cleaned.split_once(" - ") {
        return NameGuess { artist: left.trim().to_string(), title: right.trim().to_string(), confident: true };
    }
    // Sin separador: en YouTube Music, canales "Topic", SoundCloud y Bandcamp
    // quien publica es el artista; en un canal cualquiera no se puede suponer.
    let confident = !channel_is_generic(&uploader)
        && (matches!(platform, "YouTube Music" | "SoundCloud" | "Bandcamp") || TOPIC_CHANNEL.is_match(channel.trim()));
    NameGuess { artist: uploader, title: cleaned, confident }
}

fn join_names(artist: &str, title: &str) -> String {
    format!("{} - {}", sanitize_filename(artist), sanitize_filename(title))
}

/// Muchos títulos vienen como "Canción - Artista" en vez de "Artista - Canción".
/// Si el lado derecho coincide con el artista conocido (campo artist o canal) y
/// el izquierdo no, se invierte. Sin pista de artista, o con ambigüedad, se
/// deja tal cual.
pub(crate) fn orient_artist_title(title: &str, artist_hint: &str) -> String {
    if artist_hint.trim().is_empty() { return title.to_string(); }
    let Some((left, right)) = title.split_once(" - ") else { return title.to_string(); };
    let (left, right) = (left.trim(), right.trim());
    if left.is_empty() || right.is_empty() { return title.to_string(); }
    if same_name(right, artist_hint) && !same_name(left, artist_hint) {
        format!("{right} - {left}")
    } else {
        title.to_string()
    }
}

pub(crate) fn fmt_dur(s: &str) -> String {
    let secs: f64 = match s.trim().parse() {
        Ok(v) => v,
        Err(_) => return String::new(),
    };
    let secs = secs.round() as i64;
    if secs <= 0 {
        return String::new();
    }
    let h = secs / 3600;
    let m = (secs % 3600) / 60;
    let sec = secs % 60;
    if h > 0 {
        format!("{h}:{m:02}:{sec:02}")
    } else {
        format!("{m}:{sec:02}")
    }
}

fn detect_platform(url: &str) -> String {
    let u = url.to_lowercase();
    if u.contains("spotify.com") { return "Spotify".into(); }
    if u.contains("music.youtube.com") { return "YouTube Music".into(); }
    if u.contains("youtube.com") || u.contains("youtu.be") { return "YouTube".into(); }
    if u.contains("soundcloud.com") { return "SoundCloud".into(); }
    if u.contains("bandcamp.com") { return "Bandcamp".into(); }
    if u.contains("deezer.com") { return "Deezer".into(); }
    if u.contains("tidal.com") { return "Tidal".into(); }
    if u.contains("twitch.tv") { return "Twitch".into(); }
    "Web".into()
}

fn is_playlist_url(url: &str) -> bool {
    let u = url.to_lowercase();
    if let Some(caps) = LIST_PARAM.captures(url) {
        let list_id = &caps[1];
        if !is_throwaway_radio_id(list_id) {
            return true;
        }
    }
    if u.contains("/playlist") { return true; }
    if SPOTIFY_ALBUM_PL.is_match(&u) { return true; }
    if u.contains("/album/") && u.contains("bandcamp") { return true; }
    false
}

fn clean_url(url: &str) -> String {
    if let Some(caps) = LIST_PARAM.captures(url) {
        let list_id = &caps[1];
        if is_throwaway_radio_id(list_id) {
            let mut u = LIST_PARAM.replace(url, "").to_string();
            u = START_RADIO.replace(&u, "").to_string();
            u = INDEX_PARAM.replace(&u, "").to_string();
            return u.trim_end_matches(|c| c == '?' || c == '&').to_string();
        }
    }
    url.trim_end_matches(|c| c == '?' || c == '&').to_string()
}

/// Los sistemas de archivos admiten 255 bytes: se deja margen para la marca
/// temporal, el sufijo « (2)» y la extensión.
const MAX_STEM_BYTES: usize = 180;

fn sanitize_filename(name: &str) -> String {
    let mut clean = WIN_INVALID.replace_all(name.trim(), "").trim().to_string();
    let mut end = clean.len().min(MAX_STEM_BYTES);
    while !clean.is_char_boundary(end) { end -= 1; }
    clean.truncate(end);
    clean.trim_end().to_string()
}

fn tail_chars(s: &str, n: usize) -> String {
    let chars: Vec<char> = s.chars().collect();
    let start = chars.len().saturating_sub(n);
    chars[start..].iter().collect()
}

pub(crate) fn na_or_empty(s: &str) -> String {
    let t = s.trim();
    if t.is_empty() || t.eq_ignore_ascii_case("na") {
        String::new()
    } else {
        t.to_string()
    }
}

// ══════════════════════════════════════════════════════════════════════════
//  RUTAS DE USUARIO
// ══════════════════════════════════════════════════════════════════════════

fn user_home() -> Result<PathBuf, String> {
    dirs::home_dir().ok_or_else(|| "No se pudo determinar la carpeta de usuario".to_string())
}

fn downloads_dir() -> Result<PathBuf, String> {
    // Carpeta de descargas del sistema (XDG en Linux), con ~/Downloads de
    // respaldo.
    Ok(dirs::download_dir().unwrap_or(user_home()?.join("Downloads")))
}

fn music_dir() -> Result<PathBuf, String> {
    // Mismo caso que downloads_dir() -- dirs::audio_dir() ya da la carpeta
    // de música TRADUCIDA (ej. "~/Música" en un Linux en español vía
    // XDG_MUSIC_DIR), no un "Music" en inglés que en muchas instalaciones
    // ni existe.
    Ok(dirs::audio_dir().unwrap_or(user_home()?.join("Music")))
}

// ── yt-dlp ──
// yt-dlp: se descarga y actualiza en una carpeta de datos propia; si no está, se
// usa el del PATH.
pub(crate) fn ytdlp_data_dir() -> PathBuf {
    let base = dirs::data_dir().unwrap_or_else(std::env::temp_dir);
    let dir = base.join("atelier");
    // La carpeta se llamaba "alejo-tools": se mueve una vez para no volver a
    // descargar yt-dlp.
    let legacy = base.join("alejo-tools");
    if !dir.exists() && legacy.exists() {
        let _ = std::fs::rename(&legacy, &dir);
    }
    dir.join("bin")
}
#[cfg(windows)]
const YTDLP_BIN_NAME: &str = "yt-dlp.exe";
#[cfg(not(windows))]
const YTDLP_BIN_NAME: &str = "yt-dlp";

fn our_ytdlp_path() -> PathBuf {
    ytdlp_data_dir().join(YTDLP_BIN_NAME)
}

// Si el usuario (o su distro) ya tiene yt-dlp instalado de verdad (pacman/
// apt/pip/etc.), se prefiere ESE -- evita una descarga redundante y de
// paso queda al día solo con las actualizaciones normales del sistema.
// Solo se cae a nuestra propia copia (nunca al revés) si esto no encuentra
// nada.
#[cfg(windows)]
fn system_ytdlp_path() -> Option<PathBuf> {
    None
}
#[cfg(not(windows))]
fn system_ytdlp_path() -> Option<PathBuf> {
    crate::hostenv::on_path("yt-dlp")
}

/// Navegador del que yt-dlp toma las cookies. Apagado por defecto: usarlas puede
/// hacer que el sitio bloquee la cuenta de ese navegador.
static COOKIES_BROWSER: std::sync::Mutex<Option<String>> = std::sync::Mutex::new(None);

#[tauri::command]
pub fn dl_set_cookies(browser: Option<String>) -> Result<(), String> {
    let browser = browser.map(|b| b.trim().to_lowercase()).filter(|b| !b.is_empty());
    if let Some(b) = &browser {
        if !["firefox", "chrome", "chromium", "brave", "edge", "opera", "vivaldi", "safari"].contains(&b.as_str()) {
            return Err("Navegador no admitido".into());
        }
    }
    *COOKIES_BROWSER.lock().map_err(|e| e.to_string())? = browser;
    Ok(())
}

/// Evita que dos descargas simultáneas del binario se pisen.
static YTDLP_DOWNLOAD_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

async fn download_ytdlp() -> Result<PathBuf, String> {
    let dest_dir = ytdlp_data_dir();
    std::fs::create_dir_all(&dest_dir).map_err(|e| format!("No se pudo crear {}: {e}", dest_dir.display()))?;
    let dest = dest_dir.join(YTDLP_BIN_NAME);

    // Compilaciones autocontenidas: no necesitan Python aparte.
    #[cfg(windows)]
    let asset_name = "yt-dlp.exe";
    #[cfg(target_os = "linux")]
    let asset_name = "yt-dlp_linux";
    #[cfg(target_os = "macos")]
    let asset_name = "yt-dlp_macos";

    let bytes = crate::fetch::latest_release_file("yt-dlp/yt-dlp", |n| n == asset_name, "SHA2-256SUMS")
        .await
        .map_err(|e| format!("No se pudo descargar yt-dlp: {e}"))?;

    // A un temporal y luego renombrar: un binario a medias quedaría como instalado.
    let partial = dest.with_extension("part");
    std::fs::write(&partial, &bytes).map_err(|e| format!("No se pudo guardar {}: {e}", partial.display()))?;

    #[cfg(not(windows))]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&partial, std::fs::Permissions::from_mode(0o755)).map_err(|e| e.to_string())?;
    }
    std::fs::rename(&partial, &dest).map_err(|e| format!("No se pudo guardar {}: {e}", dest.display()))?;

    Ok(dest)
}

/// Los sitios cambian a menudo: un yt-dlp de hace meses deja de funcionar.
const SYSTEM_MAX_AGE_DAYS: i64 = 120;
const OWN_REFRESH_AFTER: Duration = Duration::from_secs(14 * 24 * 60 * 60);

/// Días desde 1970 de una versión «AAAA.MM.DD» de yt-dlp.
fn version_day(version: &str) -> Option<i64> {
    let mut n = version.trim().split('.').map(|p| p.parse::<i64>().ok());
    let (y, m, d) = (n.next()??, n.next()??, n.next()??);
    if !(1..=12).contains(&m) || !(1..=31).contains(&d) {
        return None;
    }
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let doy = (153 * ((m + 9) % 12) + 2) / 5 + d - 1;
    Some(era * 146_097 + yoe * 365 + yoe / 4 - yoe / 100 + doy - 719_468)
}

/// ¿El yt-dlp del sistema está atrasado? Se pregunta una vez por sesión.
async fn system_is_stale(bin: &Path) -> bool {
    static STALE: tokio::sync::OnceCell<bool> = tokio::sync::OnceCell::const_new();
    *STALE
        .get_or_init(|| async {
            let Ok(out) = ytdlp_command(bin.to_path_buf()).arg("--version").output().await else { return false };
            let today = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map_or(0, |d| d.as_secs() as i64 / 86_400);
            version_day(&String::from_utf8_lossy(&out.stdout)).is_some_and(|day| today - day > SYSTEM_MAX_AGE_DAYS)
        })
        .await
}

/// La copia propia se pone al día sola, sin hacer esperar a quien la usa.
fn refresh_own_if_old(path: &Path) {
    static ASKED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
    let old = std::fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.elapsed().ok())
        .is_some_and(|age| age > OWN_REFRESH_AFTER);
    if old && !ASKED.swap(true, Ordering::SeqCst) {
        tokio::spawn(async {
            let _guard = YTDLP_DOWNLOAD_LOCK.lock().await;
            // Si falla (sin red, o en Windows con el programa en uso) queda la anterior.
            let _ = download_ytdlp().await;
        });
    }
}

/// El yt-dlp a usar: el del sistema si está al día y, si no, la copia propia,
/// que se descarga la primera vez que hace falta.
pub(crate) async fn ensure_ytdlp() -> Result<PathBuf, String> {
    find_ytdlp().await
}

/// Para descargar de YouTube hace falta un motor de JavaScript: sin él faltan formatos o
/// responde 403. Buscar y sondear no lo usan: arrancarlo en cada búsqueda la volvía lenta y,
/// al cortarla, Windows avisaba de que el programa no se pudo iniciar (0xc0000142).
async fn js_runtime_args() -> Vec<String> {
    ensure_deno().await;
    let mut args = Vec::new();
    let deno = ytdlp_data_dir().join(DENO_BIN_NAME);
    if deno.exists() {
        args.extend(["--js-runtimes".to_string(), format!("deno:{}", deno.display())]);
    }
    args.extend(["--js-runtimes".to_string(), "node".to_string()]);
    args
}

const DENO_BIN_NAME: &str = if cfg!(windows) { "deno.exe" } else { "deno" };
static DENO_DOWNLOAD_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

// En Windows se usa siempre la copia propia, como con yt-dlp.
#[cfg(windows)]
fn has_system_deno() -> bool {
    false
}
#[cfg(not(windows))]
fn has_system_deno() -> bool {
    crate::hostenv::on_path("deno").is_some()
}

/// Si no hay un Deno instalado, se baja una copia junto a yt-dlp. Sin red se sigue sin él.
async fn ensure_deno() {
    if has_system_deno() {
        return;
    }
    let dest = ytdlp_data_dir().join(DENO_BIN_NAME);
    let _guard = DENO_DOWNLOAD_LOCK.lock().await;
    if !dest.exists() {
        if let Err(e) = download_deno(&dest).await {
            eprintln!("No se pudo descargar Deno: {e}");
        }
    }
}

async fn download_deno(dest: &Path) -> Result<(), String> {
    let os = if cfg!(windows) { "pc-windows-msvc" } else if cfg!(target_os = "macos") { "apple-darwin" } else { "unknown-linux-gnu" };
    let asset = format!("deno-{}-{os}.zip", std::env::consts::ARCH);
    let bytes = crate::fetch::latest_release_file("denoland/deno", |n| n == asset, "").await?;
    let mut zip = zip::ZipArchive::new(std::io::Cursor::new(bytes)).map_err(|e| e.to_string())?;
    let mut entry = zip.by_name(DENO_BIN_NAME).map_err(|e| e.to_string())?;
    std::fs::create_dir_all(dest.parent().ok_or("ruta sin carpeta")?).map_err(|e| e.to_string())?;
    let partial = dest.with_extension("part");
    let mut out = std::fs::File::create(&partial).map_err(|e| e.to_string())?;
    std::io::copy(&mut entry, &mut out).map_err(|e| e.to_string())?;
    drop(out);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&partial, std::fs::Permissions::from_mode(0o755)).map_err(|e| e.to_string())?;
    }
    std::fs::rename(&partial, dest).map_err(|e| e.to_string())
}

async fn find_ytdlp() -> Result<PathBuf, String> {
    let system = system_ytdlp_path();
    if let Some(bin) = &system {
        if !system_is_stale(bin).await {
            return Ok(bin.clone());
        }
    }
    let ours = our_ytdlp_path();
    if ours.exists() {
        refresh_own_if_old(&ours);
        return Ok(ours);
    }
    let _guard = YTDLP_DOWNLOAD_LOCK.lock().await;
    if ours.exists() {
        return Ok(ours); // se descargó mientras esperábamos
    }
    // Sin red, un programa atrasado es mejor que ninguno.
    match (download_ytdlp().await, system) {
        (Err(_), Some(bin)) => Ok(bin),
        (result, _) => result,
    }
}


// ══════════════════════════════════════════════════════════════════════════
//  TRABAJOS CANCELABLES
//  Cada búsqueda/descarga corre como tarea propia con una clave; `dl_cancel`
//  la aborta y, como yt-dlp se lanza con kill_on_drop, el proceso muere con
//  ella. Un pánico dentro del trabajo se devuelve como error en vez de dejar
//  la llamada sin respuesta.
// ══════════════════════════════════════════════════════════════════════════

static JOBS: Lazy<std::sync::Mutex<std::collections::HashMap<String, (u64, tokio::task::AbortHandle)>>> =
    Lazy::new(Default::default);
static JOB_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

async fn run_job<T, F>(key: String, fut: F) -> Result<T, String>
where
    T: Send + 'static,
    F: std::future::Future<Output = Result<T, String>> + Send + 'static,
{
    let seq = JOB_SEQ.fetch_add(1, Ordering::SeqCst);
    let handle = tokio::spawn(fut);
    if let Ok(mut jobs) = JOBS.lock() {
        // Si ya había uno con esa clave (reintento), se cancela el anterior.
        if let Some((_, old)) = jobs.insert(key.clone(), (seq, handle.abort_handle())) { old.abort(); }
    }
    let res = handle.await;
    if let Ok(mut jobs) = JOBS.lock() {
        if jobs.get(&key).is_some_and(|(s, _)| *s == seq) { jobs.remove(&key); }
    }
    match res {
        Ok(r) => r,
        Err(e) if e.is_cancelled() => Err("Cancelado".to_string()),
        Err(e) => Err(format!("Error interno: {e}")),
    }
}

/// Cancela una búsqueda o descarga en curso. Devuelve false si ya no estaba.
#[tauri::command]
pub fn dl_cancel(job: String) -> bool {
    let handle = JOBS.lock().ok().and_then(|mut jobs| jobs.remove(&job));
    match handle {
        Some((_, h)) => { h.abort(); true }
        None => false,
    }
}

// ══════════════════════════════════════════════════════════════════════════
//  EJECUCIÓN DE yt-dlp
// ══════════════════════════════════════════════════════════════════════════

/// Proceso de yt-dlp listo para lanzar: salida capturada, sin entrada, UTF-8
/// forzado (el binario congelado decide su codificación antes de leer el entorno,
/// de ahí también `--encoding` en cada llamada), sin ventana en Windows y en su
/// propio grupo de procesos para poder matarlo entero.
fn ytdlp_command(bin: PathBuf) -> Command {
    let mut cmd = crate::hostenv::tokio_command(bin);
    cmd.arg("--no-warnings").arg("--encoding").arg("utf-8");
    // Sin motor de JavaScript, salvo que quien descarga lo pida (js_runtime_args).
    cmd.arg("--no-js-runtimes");
    if let Some(browser) = COOKIES_BROWSER.lock().ok().and_then(|g| g.clone()) {
        cmd.arg("--cookies-from-browser").arg(browser);
    }
    cmd.stdout(Stdio::piped()).stderr(Stdio::piped()).stdin(Stdio::null());
    cmd.env("PYTHONIOENCODING", "utf-8").env("PYTHONUTF8", "1");
    cmd.kill_on_drop(true);
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);
    #[cfg(unix)]
    cmd.process_group(0);
    cmd
}

/// Mata un proceso y todo lo que lanzó. yt-dlp es un ejecutable de PyInstaller:
/// su arrancador crea un proceso hijo con Python y `kill_on_drop` solo alcanza
/// al primero, así que sin esto una descarga cancelada seguiría bajando.
fn kill_process_tree(pid: u32) {
    #[cfg(unix)]
    {
        let _ = crate::hostenv::std_command("kill")
            .args(["-KILL", "--", &format!("-{pid}")])
            .stdout(Stdio::null()).stderr(Stdio::null()).stdin(Stdio::null())
            .status();
    }
    #[cfg(windows)]
    {
        let mut cmd = std::process::Command::new("taskkill");
        cmd.args(["/PID", &pid.to_string(), "/F", "/T"]);
        cmd.stdout(Stdio::null()).stderr(Stdio::null()).stdin(Stdio::null());
        std::os::windows::process::CommandExt::creation_flags(&mut cmd, CREATE_NO_WINDOW);
        let _ = cmd.status();
    }
}

/// Procesos y archivos a medias en curso. Al salir de la app las tareas no llegan
/// a soltar sus guardas, así que se limpian desde aquí.
static LIVE_TREES: std::sync::Mutex<Vec<u32>> = std::sync::Mutex::new(Vec::new());
static LIVE_TEMPS: std::sync::Mutex<Vec<(PathBuf, String)>> = std::sync::Mutex::new(Vec::new());

fn live<T>(list: &std::sync::Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    list.lock().unwrap_or_else(|e| e.into_inner())
}

pub(crate) fn stop_all_on_exit() {
    for pid in std::mem::take(&mut *live(&LIVE_TREES)) {
        kill_process_tree(pid);
    }
    for (dir, stem) in std::mem::take(&mut *live(&LIVE_TEMPS)) {
        remove_files_with_stem(&dir, &stem);
    }
}

/// Al soltarse (cancelación, tiempo agotado, error) mata el árbol de procesos.
/// `disarm` cuando el proceso terminó solo, para no tocar un pid reutilizado.
pub(crate) struct TreeGuard(Option<u32>);
impl TreeGuard {
    pub(crate) fn new(pid: Option<u32>) -> Self {
        live(&LIVE_TREES).extend(pid);
        TreeGuard(pid)
    }
    pub(crate) fn disarm(&mut self) { self.release(); }
    fn release(&mut self) -> Option<u32> {
        let pid = self.0.take()?;
        live(&LIVE_TREES).retain(|p| *p != pid);
        Some(pid)
    }
}
impl Drop for TreeGuard {
    fn drop(&mut self) {
        if let Some(pid) = self.release() { kill_process_tree(pid); }
    }
}

pub(crate) async fn run_ytdlp(args: &[&str], timeout_secs: u64) -> Result<(i32, String, String), String> {
    let mut cmd = ytdlp_command(ensure_ytdlp().await?);
    cmd.args(args);
    let child = cmd
        .spawn()
        .map_err(|e| format!("No se pudo iniciar yt-dlp: {e}. ¿Está instalado y en PATH?"))?;
    let mut guard = TreeGuard::new(child.id());

    let output = tokio::time::timeout(Duration::from_secs(timeout_secs), child.wait_with_output())
        .await
        .map_err(|_| "yt-dlp: tiempo de espera agotado".to_string())?
        .map_err(|e| format!("Error ejecutando yt-dlp: {e}"))?;
    guard.disarm();

    let code = output.status.code().unwrap_or(-1);
    let stdout = String::from_utf8_lossy(&output.stdout).to_string();
    let stderr = String::from_utf8_lossy(&output.stderr).to_string();
    Ok((code, stdout, stderr))
}

/// Contexto para reportar avance real (%) de una descarga en curso: ver
/// run_ytdlp_download_streaming. None cuando la descarga no necesita
/// reportar progreso (p. ej. dl_redownload_and_replace, que no tiene un
/// AppHandle a mano ni una card en la UI a la que actualizar).
struct ProgressCtx<'a> {
    app: &'a AppHandle,
    idx: usize,
    token: &'a str,
    title: &'a str,
    current: usize,
    total: usize,
}

impl ProgressCtx<'_> {
    fn emit(&self, status: &str, percent: Option<f32>, eta: Option<String>) {
        emit_progress_tok(
            self.app, self.idx, self.token, self.title, status,
            self.current, self.total, None, None, percent, eta, None,
        );
    }
}

/// Sin ninguna línea de salida durante este tiempo, la descarga se da por atascada.
const STALL_SECS: u64 = 90;

/// Tiempo restante tal como lo escribe yt-dlp; "NA" o "Unknown" no se muestran.
fn parse_eta(s: &str) -> Option<String> {
    let s = s.trim();
    (!s.is_empty() && s.chars().all(|c| c.is_ascii_digit() || c == ':')).then(|| s.to_string())
}

/// Líneas con las que yt-dlp anuncia el trabajo posterior a la descarga, que
/// puede tardar sin escribir nada más (convertir una mezcla de una hora).
fn is_postprocessing_line(line: &str) -> bool {
    ["[ExtractAudio]", "[Merger]", "[VideoConvertor]", "[Fixup"].iter().any(|p| line.starts_with(p))
}

/// Corre yt-dlp leyendo su salida línea a línea para emitir el avance real
/// ("dl-progress"). Corta si deja de avanzar.
async fn run_ytdlp_download_streaming(
    progress: &ProgressCtx<'_>,
    args: &[String],
    timeout_secs: u64,
) -> Result<(i32, String), String> {
    let mut cmd = ytdlp_command(ensure_ytdlp().await?);
    cmd.args(args);
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("No se pudo iniciar yt-dlp: {e}. ¿Está instalado y en PATH?"))?;
    let mut guard = TreeGuard::new(child.id());

    let stdout = child.stdout.take().ok_or("no se pudo leer la salida de yt-dlp")?;
    let stderr = child.stderr.take().ok_or("no se pudo leer la salida de yt-dlp")?;

    let stderr_task = tokio::spawn(async move {
        let mut reader = BufReader::new(stderr);
        let mut buf = String::new();
        let _ = reader.read_to_string(&mut buf).await;
        buf
    });

    let run = async {
        let mut lines = BufReader::new(stdout).lines();
        let mut limit = STALL_SECS;
        loop {
            let line = match tokio::time::timeout(Duration::from_secs(limit), lines.next_line()).await {
                Err(_) => return Err("La descarga dejó de avanzar.".to_string()),
                Ok(Ok(Some(line))) => line,
                Ok(_) => break,
            };
            if let Some(rest) = line.strip_prefix("PROGRESS|") {
                limit = STALL_SECS;
                let (pct, eta) = rest.split_once('|').unwrap_or((rest, ""));
                if let Ok(pct) = pct.trim().trim_end_matches('%').parse::<f32>() {
                    progress.emit("downloading", Some(pct), parse_eta(eta));
                }
            } else if is_postprocessing_line(&line) {
                limit = timeout_secs;
                progress.emit("processing", None, None);
            }
        }
        child.wait().await.map_err(|e| format!("Error ejecutando yt-dlp: {e}"))
    };

    let status = tokio::time::timeout(Duration::from_secs(timeout_secs), run)
        .await
        .map_err(|_| "yt-dlp: tiempo de espera agotado".to_string())??;
    guard.disarm();
    let stderr_text = stderr_task.await.unwrap_or_default();

    Ok((status.code().unwrap_or(-1), stderr_text))
}

/// Audio que entregaría una fuente.
#[derive(Clone, Debug, Default)]
struct Probe {
    abr: u32,
    codec: String,
    /// Fragmento de muestra (SoundCloud Go+), no la canción completa.
    preview: bool,
}

/// Rendimiento de un códec respecto a MP3 a igual bitrate.
fn codec_efficiency(codec: &str) -> f64 {
    let c = codec.to_ascii_lowercase();
    if c.starts_with("opus") { 1.45 }
    else if c.starts_with("mp4a") || c.starts_with("aac") || c == "m4a" { 1.25 }
    else if c.starts_with("vorbis") { 1.2 }
    else { 1.0 }
}

/// Calidad comparable entre códecs, en "kbps equivalentes de MP3".
fn quality_score(p: &Probe) -> u32 {
    let c = p.codec.to_ascii_lowercase();
    if ["flac", "alac", "pcm", "wav"].iter().any(|l| c.starts_with(l)) { return 1000; }
    (p.abr as f64 * codec_efficiency(&c)).round() as u32
}

/// Bitrate de salida: el pedido, sin pasar del que hace falta para conservar la
/// calidad de la fuente en el formato de destino (subir más solo engorda el
/// archivo).
fn target_bitrate(requested: u32, source: Option<&Probe>, format: &str) -> u32 {
    let Some(source) = source.filter(|p| p.abr > 0) else { return requested };
    let needed = quality_score(source) as f64 / codec_efficiency(format);
    // Margen de 4 kbps: un origen de 129 kbps no debe saltar al escalón siguiente.
    let step = [64u32, 96, 128, 160, 192, 224, 256, 320]
        .into_iter()
        .find(|s| *s as f64 + 4.0 >= needed)
        .unwrap_or(320);
    requested.min(step)
}

/// Campos que describen el audio, en el orden que espera `parse_probe`.
const PROBE_FIELDS: &str = "%(abr,tbr)s|||%(acodec)s|||%(format_id)s %(format_note)s";

fn parse_probe(line: &str) -> Option<Probe> {
    let mut parts = line.trim().split("|||");
    let abr: f64 = parts.next()?.trim().parse().ok()?;
    if abr <= 0.0 { return None; }
    let codec = na_or_empty(parts.next().unwrap_or(""));
    let preview = parts.next().unwrap_or("").to_ascii_lowercase().contains("preview");
    Some(Probe { abr: abr.round() as u32, codec, preview })
}

async fn probe_source(url: &str) -> Option<Probe> {
    let (code, out, _err) = run_ytdlp(
        &["--no-playlist", "-f", "bestaudio/best", "--print", PROBE_FIELDS, url],
        30,
    )
    .await
    .ok()?;
    if code != 0 { return None; }
    parse_probe(out.lines().next()?)
}

/// Busca hasta `count` candidatos en un extractor de yt-dlp (ytsearch,
/// scsearch, etc.) y devuelve (url_de_la_página, duración_en_segundos) de
/// cada uno. Se usa %(webpage_url)s en vez de armar la URL a mano con el id
/// para que funcione igual sin importar el sitio de origen.
async fn search_candidates(extractor_prefix: &str, count: u32, artist: &str, title: &str) -> Vec<(String, Option<u64>)> {
    search_candidates_meta(extractor_prefix, count, artist, title)
        .await
        .into_iter()
        .map(|c| (c.url, c.duration))
        .collect()
}

// En Windows cada arranque de yt-dlp tarda varios segundos más (antivirus incluido).
const SEARCH_SECS: u64 = if cfg!(windows) { 25 } else { 12 };
const SUGGEST_SECS: u64 = if cfg!(windows) { 25 } else { 15 };

/// Candidato con el título y canal del sitio, para puntuar el parecido antes de
/// sondear la calidad.
#[derive(Clone, Default)]
struct RawCandidate {
    url: String,
    duration: Option<u64>,
    title: String,
    channel: String,
    /// Reproducciones, si el sitio las da.
    views: Option<u64>,
    /// Canal verificado por el sitio.
    verified: bool,
    /// Directo o estreno en vivo.
    live: bool,
}

async fn search_candidates_meta(extractor_prefix: &str, count: u32, artist: &str, title: &str) -> Vec<RawCandidate> {
    let query = format!("{extractor_prefix}{count}:{artist} {title}");
    let result = run_ytdlp(
        &["--flat-playlist", "--print", "%(webpage_url)s|||%(duration)s|||%(view_count)s|||%(channel_is_verified)s|||%(live_status)s|||%(title)s|||%(channel,uploader)s", &query],
        SEARCH_SECS,
    ).await;
    let (code, out, _err) = match result {
        Ok(v) => v,
        Err(_) => return Vec::new(),
    };
    if code != 0 { return Vec::new(); }

    out.trim()
        .lines()
        .filter_map(|line| {
            let mut parts = line.splitn(7, "|||");
            let url = parts.next()?.trim().to_string();
            if url.is_empty() || url.eq_ignore_ascii_case("na") { return None; }
            let duration = parts.next()
                .and_then(|d| d.trim().parse::<f64>().ok())
                .map(|d| d.round() as u64);
            let views = parts.next().and_then(|v| v.trim().parse::<u64>().ok());
            let verified = parts.next().is_some_and(|v| v.trim().eq_ignore_ascii_case("true"));
            let live = parts.next().is_some_and(|v| matches!(v.trim(), "is_live" | "is_upcoming"));
            let title = na_or_empty(parts.next().unwrap_or(""));
            let channel = na_or_empty(parts.next().unwrap_or(""));
            Some(RawCandidate { url, duration, title, channel, views, verified, live })
        })
        .collect()
}

/// Versiones alternativas que casi nunca son lo que se quiere descargar. Solo
/// penalizan si el título pedido no las menciona también.
const UNWANTED_MARKERS: &[&str] = &[
    "cover", "karaoke", "instrumental", "nightcore", "slowed", "sped up", "speed up",
    "8d", "reverb", "tutorial", "reaction", "mashup", "remix", "live", "en vivo", "acoustic", "acustico",
];

/// Palabras sueltas en minúsculas, rodeadas de espacios, para buscar frases
/// completas ("live" no debe aparecer dentro de "Oliver" ni de "Alive").
fn padded_words(s: &str) -> String {
    let words: Vec<String> = s
        .to_lowercase()
        .split(|c: char| !c.is_alphanumeric())
        .filter(|w| !w.is_empty())
        .map(str::to_string)
        .collect();
    format!(" {} ", words.join(" "))
}

/// Título sin paréntesis: "(feat. X)" o "(Remastered)" no cambian cuál es la canción.
fn base_title(title: &str) -> String {
    let t = BRACKET_RE.replace_all(title, "");
    PAREN_RE.replace_all(&t, "").trim().to_string()
}

fn candidate_score(c: &RawCandidate, artist: &str, wanted_title: &str) -> i32 {
    let mut score = 0;
    let cand_key = name_key(&c.title);
    let base = base_title(wanted_title);
    let wanted_key = name_key(if base.is_empty() { wanted_title } else { &base });
    if !wanted_key.is_empty() && cand_key.contains(&wanted_key) { score += 2; }
    let artist_key = name_key(artist);
    if same_name(&c.channel, artist) || (!artist_key.is_empty() && cand_key.contains(&artist_key)) { score += 2; }
    if c.title.to_lowercase().contains("official audio") || c.channel.ends_with("- Topic") { score += 1; }
    let cand_words = padded_words(&c.title);
    let wanted_words = padded_words(wanted_title);
    for m in UNWANTED_MARKERS {
        let m = format!(" {m} ");
        if cand_words.contains(&m) != wanted_words.contains(&m) { score -= 3; }
    }
    score
}

/// Puntuación a partir de la cual un resultado es la canción pedida: coinciden
/// título y artista y no es otra versión.
const SAME_SONG_SCORE: i32 = 4;

/// Marcas de cosas que no son la canción: noticias y entrevistas, doblajes,
/// homenajes, bucles y discos enteros. Penalizan salvo que se hayan pedido.
/// (marcas, penalización, impide bajarla sin preguntar). Un remaster es la misma
/// grabación: solo resta.
const OTHER_THINGS: &[(&[&str], i32, bool)] = &[
    (&["noticias", "noticiero", "telemedellin", "news", "entrevista", "interview", "reportaje", "documental", "documentary"], 5, true),
    (&["doblaje", "doblada", "dubbed", "dub", "fandub"], 4, true),
    (&["tribute", "tributo", "homenaje", "reaccion", "reaction", "originally performed", "made famous", "in the style of", "full vocal version"], 4, true),
    (&["loop", "1 hour", "1 hora", "10 hours", "full album", "album completo", "greatest hits", "mix"], 3, true),
    (&["unplugged", "concert", "concierto", "festival", "grammys", "tiny desk", "session", "sessions", "performance", "performs", "ao vivo", "directo"], 3, true),
    (&["remaster", "remastered", "remasterizado", "remasterizada"], 2, false),
];

/// Clave para comparar títulos sin acentos ni artículos iniciales ("La Rebelión" = "Rebelion").
fn fold_key(s: &str) -> String {
    let folded: String = s
        .chars()
        .flat_map(|c| c.to_lowercase())
        .map(|c| match c {
            'á' | 'à' | 'ä' | 'â' | 'ã' => 'a',
            'é' | 'è' | 'ë' | 'ê' => 'e',
            'í' | 'ì' | 'ï' | 'î' => 'i',
            'ó' | 'ò' | 'ö' | 'ô' | 'õ' => 'o',
            'ú' | 'ù' | 'ü' | 'û' => 'u',
            'ñ' => 'n',
            'ç' => 'c',
            c => c,
        })
        .collect();
    let words: Vec<&str> = folded.split(|c: char| !c.is_alphanumeric()).filter(|w| !w.is_empty()).collect();
    let skip = usize::from(words.len() > 1 && matches!(words[0], "la" | "el" | "los" | "las" | "the" | "a" | "un" | "una"));
    words[skip..].concat()
}

/// Puntuación para elegir la fuente de una canción de una biblioteca importada:
/// la de `candidate_score` más lo que dicen la duración, el canal y las
/// reproducciones. `expected` es la duración que dice el servicio de origen.
fn library_score(c: &RawCandidate, artist: &str, title: &str, expected: Option<u64>) -> i32 {
    let mut score = candidate_score(c, artist, title);
    let cand_words = padded_words(&c.title);
    let wanted_words = padded_words(title);
    let mut other_version = c.live;
    // El título pedido tiene que aparecer en el del resultado (sin acentos ni artículo).
    let wanted_base = base_title(title);
    let want = fold_key(if wanted_base.is_empty() { title } else { &wanted_base });
    let title_hit = !want.is_empty() && fold_key(&c.title).contains(&want);
    let counted = !name_key(&wanted_base).is_empty() && name_key(&c.title).contains(&name_key(&wanted_base));
    if title_hit && !counted { score += 2; }
    if !title_hit {
        score -= 3;
        other_version = true;
    }
    for (markers, penalty, hard) in OTHER_THINGS {
        if markers.iter().any(|m| {
            let m = format!(" {m} ");
            cand_words.contains(&m) && !wanted_words.contains(&m)
        }) {
            score -= penalty;
            other_version |= hard;
        }
    }
    // Una versión en vivo, un cover, un remix...: aunque todo lo demás encaje, se pregunta.
    other_version |= UNWANTED_MARKERS.iter().any(|m| {
        let m = format!(" {m} ");
        cand_words.contains(&m) != wanted_words.contains(&m)
    });
    if c.live { score -= 4; }
    // Canal oficial: verificado, o la cuenta que YouTube genera con el catálogo del artista.
    if c.verified { score += 1; }
    if c.channel.ends_with("- Topic") { score += 1; }
    for m in ["official video", "video oficial", "videoclip oficial", "audio oficial"] {
        if cand_words.contains(&format!(" {m} ")) { score += 1; break; }
    }
    // Una canción con muy pocas reproducciones suele ser una subida cualquiera.
    match c.views {
        Some(v) if v >= 5_000_000 => score += 2,
        Some(v) if v >= 500_000 => score += 1,
        Some(v) if v < 2_000 => score -= 1,
        _ => {}
    }
    if let Some(want) = expected {
        match c.duration {
            Some(d) => {
                let off = d.abs_diff(want) as f64;
                let w = want as f64;
                score += if off <= 3.0_f64.max(w * 0.02) { 2 }
                    else if off <= 6.0_f64.max(w * 0.05) { 1 }
                    else if off <= 15.0_f64.max(w * 0.12) { 0 }
                    else if off <= w * 0.25 { -2 }
                    else { -4 };
            }
            None => score -= 1,
        }
    }
    if other_version { score = score.min(LIBRARY_OK_SCORE - 1); }
    score
}

/// Puntuación (con `library_score`) desde la que se baja sin preguntar, si además
/// la duración encaja.
const LIBRARY_OK_SCORE: i32 = 6;

fn duration_close(c: &RawCandidate, expected: u64, ratio: f64, floor: u64) -> bool {
    let tolerance = ((expected as f64 * ratio) as u64).max(floor);
    c.duration.is_some_and(|d| d.abs_diff(expected) <= tolerance)
}

// La búsqueda de Bandcamp exige JavaScript, pero las URL de sus pistas son
// predecibles (artista.bandcamp.com/track/titulo): se prueba esa.
fn bandcamp_slug(s: &str) -> String {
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
    let cleaned: String = folded.chars().map(|c| if c.is_ascii_alphanumeric() { c } else { ' ' }).collect();
    cleaned.split_whitespace().collect::<Vec<_>>().join("-")
}

async fn bandcamp_guess_candidate(artist: &str, title: &str) -> Option<(String, Option<u64>)> {
    let artist_slug = bandcamp_slug(artist);
    let title_slug = bandcamp_slug(title);
    if artist_slug.is_empty() || title_slug.is_empty() { return None; }
    let url = format!("https://{artist_slug}.bandcamp.com/track/{title_slug}");
    let (code, out, _err) = run_ytdlp(&["--no-playlist", "--print", "%(duration)s", &url], 15).await.ok()?;
    if code != 0 { return None; }
    let dur = out.trim().lines().next()
        .and_then(|d| d.trim().parse::<f64>().ok())
        .map(|d| d.round() as u64);
    Some((url, dur))
}

/// Resultados de YouTube, SoundCloud y Bandcamp (este adivinado por su URL),
/// pedidos en paralelo.
async fn gather_candidates(artist: &str, title: &str) -> Vec<RawCandidate> {
    let (yt, sc, bc) = tokio::join!(
        search_candidates_meta("ytsearch", 8, artist, title),
        search_candidates_meta("scsearch", 5, artist, title),
        bandcamp_guess_candidate(artist, title),
    );
    let mut candidates = yt;
    candidates.extend(sc);
    if let Some((url, duration)) = bc {
        candidates.push(RawCandidate { url, duration, title: title.to_string(), channel: artist.to_string(), ..Default::default() });
    }
    candidates
}

/// Sondea los candidatos más parecidos en paralelo y devuelve los que respondan
/// antes del plazo, sin las muestras.
async fn probe_candidates(mut pool: Vec<RawCandidate>, artist: &str, title: &str, secs: u64) -> Vec<(RawCandidate, i32, Probe)> {
    pool.sort_by_cached_key(|c| std::cmp::Reverse(candidate_score(c, artist, title)));
    let mut set = JoinSet::new();
    for c in pool.into_iter().take(8) {
        let score = candidate_score(&c, artist, title);
        set.spawn(async move {
            let probe = probe_source(&c.url).await;
            probe.map(|p| (c, score, p))
        });
    }
    let mut out = Vec::new();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(secs);
    while let Ok(Some(res)) = tokio::time::timeout_at(deadline, set.join_next()).await {
        if let Ok(Some(r)) = res {
            if !r.2.preview { out.push(r); }
        }
    }
    out
}

/// Entre los que están a menos de un 10 % de la mejor calidad (diferencia
/// inaudible) gana el que más se parece a la canción pedida.
fn pick_best(probed: Vec<(RawCandidate, i32, Probe)>) -> Option<(RawCandidate, i32, Probe)> {
    let max = probed.iter().map(|(_, _, p)| quality_score(p)).max()?;
    let floor = (max as f64 * 0.9) as u32;
    probed
        .into_iter()
        .filter(|(_, _, p)| quality_score(p) >= floor)
        .max_by_key(|(_, score, p)| (*score, quality_score(p)))
}

/// Búsqueda inteligente: otra fuente de la MISMA canción con audio claramente
/// mejor que el de la elegida por el usuario. Sin una mejora real devuelve None
/// y se respeta la original.
async fn find_better_source(
    artist: &str,
    title: &str,
    duration: Option<u64>,
    original_url: &str,
    original: Option<&Probe>,
) -> Option<(RawCandidate, Probe)> {
    // Sin saber qué calidad tiene la original no hay forma de decir que otra es mejor.
    let original = original?;
    let mut pool = gather_candidates(artist, title).await;
    pool.retain(|c| {
        c.url != original_url
            && candidate_score(c, artist, title) >= SAME_SONG_SCORE
            // Un fragmento no sirve de referencia de duración.
            && (original.preview || duration.map_or(true, |d| duration_close(c, d, 0.04, 7)))
    });
    let (cand, _, probe) = pick_best(probe_candidates(pool, artist, title, 12).await)?;
    let better = original.preview || quality_score(&probe) as f64 >= quality_score(original) as f64 * 1.15;
    better.then_some((cand, probe))
}

/// Mejor fuente para volver a descargar una canción. `exclude_url` descarta la
/// que ya se probó.
async fn find_best_candidate(artist: &str, title: &str, expected_duration_secs: Option<u64>, exclude_url: Option<&str>) -> Option<(String, Probe)> {
    let mut pool = gather_candidates(artist, title).await;
    pool.retain(|c| Some(c.url.as_str()) != exclude_url);
    // Primero se descartan duraciones imposibles y versiones alternativas; si
    // un filtro dejara la lista vacía, no se aplica.
    if let Some(expected) = expected_duration_secs {
        if pool.iter().any(|c| duration_close(c, expected, 0.25, 20)) {
            pool.retain(|c| duration_close(c, expected, 0.25, 20));
        }
    }
    for min in [SAME_SONG_SCORE, 0] {
        if pool.iter().any(|c| candidate_score(c, artist, title) >= min) {
            pool.retain(|c| candidate_score(c, artist, title) >= min);
            break;
        }
    }
    pick_best(probe_candidates(pool, artist, title, 25).await).map(|(c, _, p)| (c.url, p))
}

// ── Coincidencia para importar una biblioteca ──
#[derive(Serialize)]
pub struct LibraryMatch {
    pub url: String,
    pub label: String,
    pub channel: String,
    pub source: String,
    pub duration_secs: Option<u64>,
    /// "ok": la misma canción casi con seguridad. "doubt": conviene revisarla.
    pub confidence: &'static str,
    /// Puntuación de parecido: sirve para repartir entre fuentes casi igual de buenas.
    pub score: i32,
}

/// Puntuación y margen de duración que se exigen para bajarla sin preguntar.
fn confidence_of(c: &RawCandidate, score: i32, expected: Option<u64>) -> &'static str {
    let timed = expected.map_or(true, |d| duration_close(c, d, 0.05, 8));
    if score >= LIBRARY_OK_SCORE && timed { "ok" } else { "doubt" }
}

fn rank_for_library(pool: &[RawCandidate], artist: &str, title: &str, expected: Option<u64>) -> Vec<LibraryMatch> {
    let mut ranked: Vec<(&RawCandidate, i32)> = pool.iter().map(|c| (c, library_score(c, artist, title, expected))).collect();
    let off = |c: &RawCandidate| match (expected, c.duration) {
        (Some(e), Some(d)) => d.abs_diff(e),
        (Some(_), None) => u64::MAX,
        _ => 0,
    };
    // Primero las seguras; entre ellas, la de mejor puntuación y duración más cercana.
    ranked.sort_by_key(|(c, score)| (confidence_of(c, *score, expected) != "ok", -*score, off(c)));
    ranked
        .into_iter()
        .take(6)
        .map(|(c, score)| LibraryMatch {
            url: c.url.clone(),
            label: c.title.clone(),
            channel: c.channel.clone(),
            source: source_label(&c.url),
            duration_secs: c.duration,
            confidence: confidence_of(c, score, expected),
            score,
        })
        .collect()
}

/// Dirección directa del audio de una fuente, para escucharla antes de elegir.
/// Pide un formato que el reproductor del sistema sepa abrir (nada de HLS).
#[tauri::command]
pub async fn dl_preview_url(url: String) -> Result<String, String> {
    let sel = "bestaudio[protocol^=http][ext=m4a]/bestaudio[protocol^=http][ext=mp3]/bestaudio[protocol^=http]/bestaudio";
    let (code, out, err) = run_ytdlp(&["--no-playlist", "-f", sel, "-g", &url], 30).await?;
    let line = out.lines().map(str::trim).find(|l| l.starts_with("http"));
    match (code, line) {
        (0, Some(l)) => Ok(l.to_string()),
        _ => Err(tail_chars(err.trim(), 200)),
    }
}

/// Candidatas para una canción de una lista importada, la mejor primero. No
/// descarga ni analiza el audio: con miles de canciones hay que ser ligero.
#[tauri::command]
pub async fn lib_match(artist: String, title: String, duration: Option<u64>) -> Result<Vec<LibraryMatch>, String> {
    let pool = gather_candidates(&artist, &title).await;
    let mut seen = std::collections::HashSet::new();
    let pool: Vec<RawCandidate> = pool.into_iter().filter(|c| seen.insert(c.url.clone())).collect();
    Ok(rank_for_library(&pool, &artist, &title, duration.filter(|d| *d > 0)))
}

#[cfg(test)]
mod library_tests {
    use super::*;

    fn cand(title: &str, channel: &str, duration: u64) -> RawCandidate {
        RawCandidate { url: format!("https://youtu.be/{title}{duration}"), duration: Some(duration), title: title.into(), channel: channel.into(), ..Default::default() }
    }

    /// Búsquedas de verdad contra YouTube/SoundCloud (hace falta yt-dlp en el PATH y red):
    /// imprime cada candidato con su puntuación. `cargo test --lib real_matches -- --ignored --nocapture`
    #[tokio::test]
    #[ignore]
    async fn real_matches() {
        let cases: &[(&str, &str, u64)] = &[
            ("Puerto Candelaria", "¿Qué pasará mañana?", 247),
            ("Soda Stereo", "De Música Ligera", 212),
            ("Queen", "Bohemian Rhapsody", 355),
            ("Juan Luis Guerra 4.40", "Rosalía", 206),
            ("Carlos Vives", "La Gota Fría", 214),
            ("Joe Arroyo", "La Rebelión", 368),
            ("Eagles", "Hotel California", 391),
            ("Rosalía", "Malamente", 150),
            ("Shakira", "Hips Don't Lie", 218),
            ("Coldplay", "Yellow", 267),
            ("Bad Bunny", "Dákiti", 205),
            ("Gustavo Cerati", "Crimen", 260),
            ("Los Hermanos Zuleta", "El Hijo de Tuta", 250),
        ];
        for (artist, title, secs) in cases {
            let pool = gather_candidates(artist, title).await;
            let mut seen = std::collections::HashSet::new();
            let pool: Vec<RawCandidate> = pool.into_iter().filter(|c| seen.insert(c.url.clone())).collect();
            println!("\n== {artist} - {title} ({secs} s)");
            let ranked = rank_for_library(&pool, artist, title, Some(*secs));
            for m in ranked.iter().take(4) {
                let c = pool.iter().find(|c| c.url == m.url).unwrap();
                println!("  {:>3} {:5} {:>4}s {:>9} {} | {} | {}", library_score(c, artist, title, Some(*secs)), m.confidence,
                    m.duration_secs.unwrap_or(0), c.views.map_or("?".into(), |v| v.to_string()), if c.verified { "V" } else { " " }, c.channel, c.title);
            }
        }
    }

    #[test]
    fn matches_titles_without_accents_and_flags_other_songs() {
        let mut right = cand("Joe Arroyo - Rebelion (Audio Oficial)", "Joe Arroyo", 379);
        right.verified = true;
        right.views = Some(2_800_000);
        let mut other = cand("Puerto Candelaria - Love Trail (Official video)", "Puerto Candelaria", 236);
        other.verified = true;
        other.views = Some(17_000_000);
        assert!(library_score(&right, "Joe Arroyo", "La Rebelión", Some(368)) >= LIBRARY_OK_SCORE);
        assert!(library_score(&other, "Puerto Candelaria", "¿Qué pasará mañana?", Some(247)) < LIBRARY_OK_SCORE);
        let mut news = cand("Puerto Candelaria en Telemedellín noticias", "Telemedellin", 61);
        news.views = Some(900);
        assert!(library_score(&news, "Puerto Candelaria", "Cumbia", Some(240)) < 0);
        assert_eq!(fold_key("La Rebelión"), fold_key("Rebelion"));
    }

    #[test]
    fn recovers_interrupted_downloads() {
        let dir = std::env::temp_dir().join(format!("atelier-recover-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        // Los temporales de la descarga cortada se borran.
        std::fs::write(dir.join("Queen - Bohemian Rhapsody.atelier-1.mp3"), b"x").unwrap();
        std::fs::write(dir.join("Queen - Bohemian Rhapsody.atelier-1.webm"), b"x").unwrap();
        // Otra canción que no estaba en curso: no se toca.
        std::fs::write(dir.join("Coldplay - Yellow.atelier-2.webm"), b"x").unwrap();
        let a = recover_one(&dir, &RecoverItem { title: "Queen - Bohemian Rhapsody".into(), duration: 355 });
        assert_eq!(a.state, "missing");
        let left: Vec<_> = std::fs::read_dir(&dir).unwrap().map(|e| e.unwrap().file_name()).collect();
        std::fs::remove_dir_all(&dir).unwrap();
        assert_eq!(left, ["Coldplay - Yellow.atelier-2.webm"]);
    }

    /// Red real: `cargo test --lib -- --ignored real_youtube`.
    #[tokio::test]
    #[ignore]
    async fn real_youtube_download() {
        let dir = std::env::temp_dir().join("atelier-real-youtube");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let bin = ensure_ytdlp().await.unwrap();
        let runtime = js_runtime_args().await;
        assert!(has_system_deno() || ytdlp_data_dir().join(DENO_BIN_NAME).exists(), "sin Deno");
        let out = ytdlp_command(bin)
            .args(runtime)
            .args(["--no-playlist", "-f", "bestaudio/best", "--verbose", "-o"])
            .arg(dir.join("a.%(ext)s"))
            .arg("https://www.youtube.com/watch?v=dQw4w9WgXcQ")
            .output().await.unwrap();
        let log = String::from_utf8_lossy(&out.stderr);
        for line in log.lines().filter(|l| l.contains("JS runtimes") || l.contains("ERROR")) {
            println!("{line}");
        }
        assert!(log.contains("JS runtimes: deno"), "yt-dlp no vio Deno");
        assert!(out.status.success(), "{}", tail_chars(&log, 600));

        // La búsqueda por nombre, como la hace la app.
        for query in ["daft punk one more time", "queen bohemian rhapsody"] {
            let t = std::time::Instant::now();
            let n = dl_search_suggestions(query.into()).await.unwrap().len();
            println!("sugerencias '{query}': {n} en {:?}", t.elapsed());
            assert!(n > 0, "búsqueda sin resultados");
        }
        let t = std::time::Instant::now();
        let n = gather_candidates("queen", "bohemian rhapsody").await.len();
        println!("candidatos: {n} en {:?}", t.elapsed());
        assert!(n > 0, "sin candidatos");
    }

    #[test]
    fn does_not_retry_failures_that_will_not_change() {
        for e in [
            "ERROR: [soundcloud] x: This video is DRM protected",
            "ERROR: [youtube] x: Sign in to confirm you're not a bot",
            "ERROR: unable to download video data: HTTP Error 403: Forbidden",
            "ERROR: [youtube] x: Video unavailable. This video is not available in your country",
        ] {
            assert!(is_final_failure(e), "{e}");
        }
        assert!(!is_final_failure("ERROR: unable to download video data: Connection reset by peer"));
        assert!(!is_final_failure("La descarga dejó de avanzar."));
        assert!(!is_final_failure("ERROR: unable to write message to a page: Connection reset"));
    }

    #[test]
    fn prefers_the_original_and_flags_doubts() {
        let pool = [
            cand("Coldplay - Yellow (Live)", "Fan", 269),
            cand("Yellow", "Coldplay - Topic", 266),
            cand("Coldplay - Yellow (cover)", "Someone", 266),
        ];
        let out = rank_for_library(&pool, "Coldplay", "Yellow", Some(267));
        assert_eq!((out[0].channel.as_str(), out[0].confidence), ("Coldplay - Topic", "ok"));
        // Sin nada parecido, se ofrece pero marcada para revisar.
        let out = rank_for_library(&[cand("Otra cosa", "Nadie", 100)], "Coldplay", "Yellow", Some(267));
        assert_eq!(out[0].confidence, "doubt");
    }
}

// ── Fuentes alternativas ──
// Candidatas para elegir a mano la fuente de una redescarga.
#[derive(Serialize, Clone)]
pub struct SongCandidate {
    pub source: String,
    pub label: String,
    pub url: String,
    pub duration_secs: Option<u64>,
    pub abr: Option<u32>,
}

fn source_label(url: &str) -> String {
    if url.contains("youtube.com") || url.contains("youtu.be") {
        "YouTube".to_string()
    } else if url.contains("soundcloud.com") {
        "SoundCloud".to_string()
    } else if url.contains("bandcamp.com") {
        "Bandcamp".to_string()
    } else {
        "Otra fuente".to_string()
    }
}

async fn probe_candidate_meta(url: &str) -> (Option<u32>, Option<String>, Option<u64>) {
    let result = run_ytdlp(
        &[
            "--no-playlist", "-f", "bestaudio/best",
            "--print", "%(abr,tbr)s|||%(title)s|||%(duration)s",
            url,
        ],
        30,
    )
    .await;
    let (code, out, _err) = match result {
        Ok(v) => v,
        Err(_) => return (None, None, None),
    };
    if code != 0 {
        return (None, None, None);
    }
    let Some(first) = out.trim().lines().next() else { return (None, None, None) };
    let mut parts = first.splitn(3, "|||");
    let abr = parts.next()
        .and_then(|s| s.trim().parse::<f64>().ok())
        .filter(|v| *v > 0.0)
        .map(|v| v.round() as u32);
    let title = parts.next()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("na"));
    let dur = parts.next()
        .and_then(|s| s.trim().parse::<f64>().ok())
        .map(|d| d.round() as u64);
    (abr, title, dur)
}

#[tauri::command]
pub async fn dl_find_song_candidates(
    artist: String,
    title: String,
    expected_duration_secs: Option<u64>,
) -> Result<Vec<SongCandidate>, String> {
    let (yt, sc, bc) = tokio::join!(
        search_candidates("ytsearch", 8, &artist, &title),
        search_candidates("scsearch", 5, &artist, &title),
        bandcamp_guess_candidate(&artist, &title),
    );
    let mut candidates: Vec<(String, Option<u64>)> = yt;
    candidates.extend(sc);
    if let Some(c) = bc {
        candidates.push(c);
    }

    let mut seen = std::collections::HashSet::new();
    candidates.retain(|(u, _)| seen.insert(u.clone()));
    if candidates.is_empty() {
        return Ok(Vec::new());
    }

    let mut set = JoinSet::new();
    for (url, search_dur) in candidates.into_iter().take(14) {
        set.spawn(async move {
            let (abr, probed_title, probed_dur) = probe_candidate_meta(&url).await;
            SongCandidate {
                source: source_label(&url),
                label: probed_title.unwrap_or_else(|| url.clone()),
                url,
                duration_secs: probed_dur.or(search_dur),
                abr,
            }
        });
    }

    let mut out = Vec::new();
    while let Some(res) = set.join_next().await {
        if let Ok(c) = res {
            out.push(c);
        }
    }

    // Igual que find_best_candidate: si se conoce la duración original, las
    // candidatas con una duración muy distinta no se descartan (aquí el
    // usuario elige a mano, así que mejor mostrarle todo) pero se mandan al
    // final de la lista -- las plausibles primero, ordenadas por mejor
    // bitrate real.
    if let Some(expected) = expected_duration_secs {
        let tolerance = ((expected as f64) * 0.25).max(20.0) as u64;
        out.sort_by(|a, b| {
            let a_ok = a.duration_secs.map(|d| d.abs_diff(expected) <= tolerance).unwrap_or(false);
            let b_ok = b.duration_secs.map(|d| d.abs_diff(expected) <= tolerance).unwrap_or(false);
            b_ok.cmp(&a_ok).then_with(|| b.abr.unwrap_or(0).cmp(&a.abr.unwrap_or(0)))
        });
    } else {
        out.sort_by(|a, b| b.abr.unwrap_or(0).cmp(&a.abr.unwrap_or(0)));
    }

    Ok(out)
}

// mp3 se recodifica; m4a y opus suelen copiarse sin pérdida desde el origen.
fn audio_format_flag(format: &str) -> &'static str {
    match format {
        "m4a" => "m4a",
        "opus" => "opus",
        _ => "mp3",
    }
}

// ── ffmpeg ──
// yt-dlp necesita ffmpeg y ffprobe para convertir y unir; los busca en el PATH
// y junto a su propio ejecutable. Windows no los trae: Atelier los descarga la
// primera vez en la carpeta de yt-dlp.

fn ffmpeg_installed() -> bool {
    let mut dirs: Vec<PathBuf> =
        std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default()).collect();
    dirs.push(ytdlp_data_dir());
    let found = |name: &str| {
        let file = format!("{name}{}", std::env::consts::EXE_SUFFIX);
        dirs.iter().any(|d| d.join(&file).is_file())
    };
    found("ffmpeg") && found("ffprobe")
}

#[cfg(not(windows))]
async fn ensure_ffmpeg(_progress: Option<&ProgressCtx<'_>>) -> Result<(), String> {
    if ffmpeg_installed() {
        return Ok(());
    }
    let how = if cfg!(target_os = "macos") {
        "Instálalo desde la Terminal con «brew install ffmpeg» y vuelve a abrir Atelier."
    } else {
        "Instala el paquete «ffmpeg» con tu gestor de paquetes y vuelve a intentarlo."
    };
    Err(format!("Falta ffmpeg, necesario para convertir la descarga. {how}"))
}

#[cfg(windows)]
async fn ensure_ffmpeg(progress: Option<&ProgressCtx<'_>>) -> Result<(), String> {
    static LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    if ffmpeg_installed() {
        return Ok(());
    }
    let _guard = LOCK.lock().await;
    if ffmpeg_installed() {
        return Ok(()); // otra descarga lo instaló mientras se esperaba
    }
    let report = |percent: f32| {
        if let Some(p) = progress {
            p.emit("preparing", Some(percent), None);
        }
    };
    download_ffmpeg(&ytdlp_data_dir(), report)
        .await
        .map_err(|e| format!("No se pudo instalar ffmpeg, necesario para convertir la descarga: {e}"))
}

/// Compilaciones que mantiene el propio proyecto yt-dlp.
#[cfg(windows)]
const FFMPEG_RELEASE: &str = "https://github.com/yt-dlp/FFmpeg-Builds/releases/download/latest";
#[cfg(windows)]
const FFMPEG_ASSET: &str = "ffmpeg-master-latest-win64-gpl-shared.zip";

#[cfg(windows)]
async fn download_ffmpeg(dest: &Path, report: impl Fn(f32)) -> Result<(), String> {
    let client = reqwest::Client::builder()
        .user_agent("Atelier-DescargarMusica/1.0")
        .connect_timeout(Duration::from_secs(20))
        .read_timeout(Duration::from_secs(60))
        .build()
        .map_err(|e| e.to_string())?;
    let get = |name: &str| {
        let request = client.get(format!("{FFMPEG_RELEASE}/{name}"));
        async move { request.send().await.and_then(|r| r.error_for_status()).map_err(|e| e.to_string()) }
    };

    report(0.0);
    let sums = get("checksums.sha256").await?.text().await.map_err(|e| e.to_string())?;
    let expected = crate::fetch::checksum_for(&sums, FFMPEG_ASSET).ok_or("la lista de sumas no incluye el archivo")?;

    let mut response = get(FFMPEG_ASSET).await?;
    let total = response.content_length().filter(|t| *t > 0);
    let mut bytes = Vec::new();
    let mut shown = 0;
    while let Some(chunk) = response.chunk().await.map_err(|e| e.to_string())? {
        bytes.extend_from_slice(&chunk);
        let percent = total.map_or(0, |t| bytes.len() as u64 * 100 / t);
        if percent != shown {
            shown = percent;
            report(percent as f32);
        }
    }
    crate::fetch::verify(&bytes, &expected)?;

    let dest = dest.to_path_buf();
    tokio::task::spawn_blocking(move || extract_ffmpeg(&bytes, &dest))
        .await
        .map_err(|e| e.to_string())?
}


/// Saca de la carpeta bin/ del zip ffmpeg, ffprobe y sus bibliotecas. Los
/// ejecutables se colocan al final: una instalación a medias no cuenta.
#[cfg(any(windows, test))]
fn extract_ffmpeg(bytes: &[u8], dest: &Path) -> Result<(), String> {
    std::fs::create_dir_all(dest).map_err(|e| e.to_string())?;
    let mut archive = zip::ZipArchive::new(std::io::Cursor::new(bytes)).map_err(|e| e.to_string())?;
    let mut names: Vec<String> = Vec::new();
    for i in 0..archive.len() {
        let mut file = archive.by_index(i).map_err(|e| e.to_string())?;
        let path = PathBuf::from(file.name().map_err(|e| e.to_string())?.as_ref());
        let in_bin = path.parent().and_then(Path::file_name).is_some_and(|d| d == "bin");
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else { continue };
        if !file.is_file() || !in_bin || !(name == "ffmpeg.exe" || name == "ffprobe.exe" || name.ends_with(".dll")) {
            continue;
        }
        let mut out = std::fs::File::create(dest.join(format!("{name}.part"))).map_err(|e| e.to_string())?;
        std::io::copy(&mut file, &mut out).map_err(|e| e.to_string())?;
        names.push(name.to_string());
    }
    if !["ffmpeg.exe", "ffprobe.exe"].iter().all(|n| names.iter().any(|found| found == n)) {
        return Err("el archivo descargado no trae ffmpeg y ffprobe".to_string());
    }
    names.sort_by_key(|n| n.ends_with(".exe"));
    for name in names {
        std::fs::rename(dest.join(format!("{name}.part")), dest.join(&name)).map_err(|e| e.to_string())?;
    }
    Ok(())
}

async fn run_download(
    progress: Option<&ProgressCtx<'_>>,
    url: &str,
    quality: &str,
    known: Option<Probe>,
    out_tpl: &Path,
    format: &str,
) -> Result<(), String> {
    ensure_ffmpeg(progress).await?;
    if format == "mp4" {
        return run_download_video(progress, url, out_tpl).await;
    }

    let requested: Option<u32> = if quality.is_empty() || quality == "0" {
        None
    } else {
        quality.parse().ok()
    };

    let effective_quality: Option<u32> = match requested {
        Some(req) => {
            // Sin el códec no se puede comparar: se sondea de nuevo.
            let source = match known {
                Some(p) if !p.codec.is_empty() => Some(p),
                other => probe_source(url).await.or(other),
            };
            Some(target_bitrate(req, source.as_ref(), audio_format_flag(format)))
        }
        None => None,
    };

    let mut args: Vec<String> = vec![
        "--no-playlist".into(),
        "-f".into(), "bestaudio/best".into(),
        "-x".into(),
        "--audio-format".into(), audio_format_flag(format).into(),
    ];
    if progress.is_some() {
        // Una línea por actualización, aunque no haya terminal.
        args.push("--newline".into());
        args.push("--progress-template".into());
        args.push("download:PROGRESS|%(progress._percent_str)s|%(progress._eta_str)s".into());
    } else {
        args.push("--no-progress".into());
    }
    args.extend([
        "--no-part".into(),
        // Reintentos propios de yt-dlp ante fallos puntuales de red.
        "--retries".into(), "6".into(),
        "--fragment-retries".into(), "6".into(),
        "--retry-sleep".into(), "3".into(),
        "--socket-timeout".into(), "20".into(),
        "--output".into(), out_tpl.to_string_lossy().to_string(),
        "--audio-quality".into(),
        match effective_quality {
            Some(q) => format!("{q}K"),
            None => "0".to_string(),
        },
    ]);
    args.push(url.to_string());
    run_ytdlp_with_retry(progress, args).await
}

// Video: mejor imagen y audio unidos en mp4; "best" cubre fuentes con un solo
// flujo.
async fn run_download_video(
    progress: Option<&ProgressCtx<'_>>,
    url: &str,
    out_tpl: &Path,
) -> Result<(), String> {
    let mut args: Vec<String> = vec![
        "--no-playlist".into(),
        "-f".into(), "bestvideo+bestaudio/best".into(),
        "--merge-output-format".into(), "mp4".into(),
    ];
    if progress.is_some() {
        args.push("--newline".into());
        args.push("--progress-template".into());
        args.push("download:PROGRESS|%(progress._percent_str)s|%(progress._eta_str)s".into());
    } else {
        args.push("--no-progress".into());
    }
    args.extend([
        "--no-part".into(),
        "--retries".into(), "6".into(),
        "--fragment-retries".into(), "6".into(),
        "--retry-sleep".into(), "3".into(),
        "--socket-timeout".into(), "20".into(),
        "--output".into(), out_tpl.to_string_lossy().to_string(),
    ]);
    args.push(url.to_string());
    run_ytdlp_with_retry(progress, args).await
}

// --retries no cubre fallos previos a la descarga (extraer la página): se
// reintenta la invocación entera.
/// Fallos que repetir no arregla (DRM, vídeo bloqueado o retirado, edad) o que
/// empeoran con la insistencia (403, 429, "no eres un robot"): se devuelven al
/// primer intento para que quien llama cambie de fuente o espere.
fn is_final_failure(err: &str) -> bool {
    let e = err.to_lowercase();
    ["drm", "not a bot", "not available", "unavailable", "blocked", "copyright", "private video", "has been removed",
     "confirm your age", "age-restricted", "age restricted", "inappropriate for some", "http error 403", "http error 429",
     "too many requests", "sign in", "members-only", "geo restrict", "geo-block", "in your country"]
        .iter()
        .any(|k| e.contains(k))
}

async fn run_ytdlp_with_retry(progress: Option<&ProgressCtx<'_>>, mut args: Vec<String>) -> Result<(), String> {
    args.splice(0..0, js_runtime_args().await);
    let mut last_err = String::new();
    for attempt in 0..3 {
        if attempt > 0 {
            if is_final_failure(&last_err) { break; }
            tokio::time::sleep(Duration::from_secs(3)).await;
        }
        let result = if let Some(p) = progress {
            // Plazo amplio: las descargas atascadas ya las corta STALL_SECS.
            run_ytdlp_download_streaming(p, &args, 3600).await
        } else {
            let arg_refs: Vec<&str> = args.iter().map(|s| s.as_str()).collect();
            run_ytdlp(&arg_refs, 600).await.map(|(code, _out, err)| (code, err))
        };
        match result {
            Ok((0, _)) => return Ok(()),
            Ok((_, err)) => last_err = err,
            Err(e) => last_err = e,
        }
    }

    for line in last_err.trim().lines().rev() {
        let line = line.trim();
        if !line.is_empty() && !line.starts_with('[') {
            return Err(line.to_string());
        }
    }
    Err(tail_chars(last_err.trim(), 300))
}

// ══════════════════════════════════════════════════════════════════════════
//  dl_fetch_info
// ══════════════════════════════════════════════════════════════════════════

// La búsqueda de otra fuente se puede desactivar: a veces trae una versión
// distinta de la elegida.
#[tauri::command]
pub async fn dl_fetch_info(url: String, smart_search: Option<bool>, job: Option<String>) -> Result<serde_json::Value, String> {
    run_job(job.unwrap_or_else(|| "fetch".to_string()), fetch_info(url, smart_search)).await
}

async fn fetch_info(url: String, smart_search: Option<bool>) -> Result<serde_json::Value, String> {
    let smart_search = smart_search.unwrap_or(true);
    let url = clean_url(&url);
    let plat = detect_platform(&url);

    if is_playlist_url(&url) {
        let (code, out, err) = run_ytdlp(
            &[
                "--flat-playlist",
                "--print",
                "%(playlist_title)s|||%(channel)s|||%(title)s|||%(duration)s|||%(url)s|||%(abr,tbr)s",
                &url,
            ],
            120,
        )
        .await?;

        if code != 0 || out.trim().is_empty() {
            return Err(format!("No se pudo leer la playlist: {}", tail_chars(err.trim(), 200)));
        }

        let mut pl_title = String::new();
        let mut pl_channel = String::new();
        let mut tracks: Vec<serde_json::Value> = Vec::new();

        for line in out.trim().lines() {
            let parts: Vec<&str> = line.split("|||").collect();
            if pl_title.is_empty() {
                pl_title = parts.first().unwrap_or(&"").trim().to_string();
                pl_channel = na_or_empty(parts.get(1).unwrap_or(&""));
            }
            let raw_title = parts.get(2).unwrap_or(&"Sin título").trim().to_string();
            let channel = na_or_empty(parts.get(1).unwrap_or(&""));
            let duration = na_or_empty(parts.get(3).unwrap_or(&""));
            let entry_url = parts.get(4).map(|s| s.trim().to_string()).unwrap_or_else(|| url.clone());
            let source_abr: Option<f64> = na_or_empty(parts.get(5).unwrap_or(&"")).parse().ok();
            let clean = orient_artist_title(&clean_title(&raw_title, &channel), &uploader_name("", &channel));
            tracks.push(serde_json::json!({
                "idx": tracks.len(),
                "title_raw": raw_title,
                "title": clean,
                "channel": channel,
                "duration": fmt_dur(&duration),
                "url": entry_url,
                "source_abr": source_abr,
            }));
        }

        verify_playlist_names(&mut tracks).await;

        if tracks.len() == 1 {
            let t = &tracks[0];
            return Ok(serde_json::json!({
                "is_playlist": false,
                "platform": plat,
                "title_raw": t["title_raw"],
                "title": t["title"],
                "channel": t["channel"],
                "duration": t["duration"],
                "track_url": t["url"],
                "source_abr": t["source_abr"],
            }));
        }

        let pl_title_clean = clean_title(&pl_title, &pl_channel);
        return Ok(serde_json::json!({
            "is_playlist": true,
            "platform": plat,
            "playlist_title": if pl_title_clean.is_empty() { "Playlist".to_string() } else { pl_title_clean },
            "playlist_channel": pl_channel,
            "count": tracks.len(),
            "tracks": tracks,
        }));
    }

    let (code, out, err) = run_ytdlp(
        &[
            "--no-playlist",
            "-f", "bestaudio/best",
            "--print",
            &format!("%(title)s|||%(duration)s|||%(channel)s|||%(artist)s|||%(thumbnail)s|||%(track)s|||%(webpage_url)s|||{PROBE_FIELDS}"),
            &url,
        ],
        30,
    )
    .await?;

    if code != 0 || out.trim().is_empty() {
        return Err(format!("No se pudo leer la URL: {}", tail_chars(err.trim(), 200)));
    }

    let first_line = out.trim().lines().next().unwrap_or("");
    let parts: Vec<&str> = first_line.splitn(8, "|||").collect();
    let raw = parts.first().unwrap_or(&"").trim().to_string();
    let duration = na_or_empty(parts.get(1).unwrap_or(&""));
    let channel = na_or_empty(parts.get(2).unwrap_or(&""));
    let artist_field = na_or_empty(parts.get(3).unwrap_or(&""));
    let thumbnail = na_or_empty(parts.get(4).unwrap_or(&""));
    let track = na_or_empty(parts.get(5).unwrap_or(&""));
    // Con una búsqueda ("ytsearch1:…") lo que se descarga es el resultado ya
    // analizado, no una búsqueda nueva que podría traer otro.
    let page = na_or_empty(parts.get(6).unwrap_or(&""));
    let url = if page.is_empty() { url } else { page };
    let plat = detect_platform(&url);
    let original = parts.get(7).and_then(|p| parse_probe(p));

    let guess = guess_names(&raw, &track, &artist_field, &channel, &plat);
    // El catálogo decide cuál es el artista y cuál la canción cuando vienen al revés.
    let verified = crate::metadata::verify_song_name(&guess.artist, &guess.title).await;
    let (artist_name, bare_title, confident) = match verified {
        Some((a, t)) => (a, t, true),
        None => (guess.artist, guess.title, guess.confident),
    };
    let cleaned = if confident && !artist_name.is_empty() {
        join_names(&artist_name, &bare_title)
    } else {
        bare_title.clone()
    };

    let mut duration_secs: Option<u64> = duration.parse::<f64>().ok().filter(|d| *d > 0.0).map(|d| d.round() as u64);
    let mut final_url = url.clone();
    let mut final_platform = plat.clone();
    let mut source = original.clone();
    if smart_search && !artist_name.is_empty() {
        // Tope de tiempo: pasado este plazo se usa la fuente original.
        let better = tokio::time::timeout(
            Duration::from_secs(26),
            find_better_source(&artist_name, &bare_title, duration_secs, &url, original.as_ref()),
        )
        .await
        .ok()
        .flatten();
        if let Some((found, probe)) = better {
            final_platform = detect_platform(&found.url);
            // La duración de una muestra no es la de la canción que se bajará.
            if original.as_ref().is_some_and(|o| o.preview) { duration_secs = found.duration; }
            final_url = found.url;
            source = Some(probe);
        }
    }

    Ok(serde_json::json!({
        "is_playlist": false,
        "platform": final_platform,
        "title_raw": raw,
        "title": cleaned,
        "channel": if artist_name.is_empty() { channel } else { artist_name },
        "duration": duration_secs.map(|d| fmt_dur(&d.to_string())).unwrap_or_default(),
        "track_url": final_url,
        "source_abr": source.as_ref().map(|p| p.abr),
        "source_codec": source.as_ref().map(|p| p.codec.clone()),
        "thumbnail_url": if thumbnail.is_empty() { serde_json::Value::Null } else { serde_json::Value::String(thumbnail) },
    }))
}

/// Corrige "Canción - Artista" en las pistas de una lista, hasta donde dé
/// tiempo: las que no se alcancen a confirmar quedan como estaban.
async fn verify_playlist_names(tracks: &mut [serde_json::Value]) {
    let sem = Arc::new(Semaphore::new(4));
    let mut set = JoinSet::new();
    for (i, t) in tracks.iter().enumerate().take(100) {
        let Some((a, b)) = t["title"].as_str().and_then(|s| s.split_once(" - ")) else { continue };
        let (a, b, sem) = (a.to_string(), b.to_string(), sem.clone());
        set.spawn(async move {
            let _permit = sem.acquire_owned().await.ok()?;
            let (artist, title) = crate::metadata::verify_song_name(&a, &b).await?;
            Some((i, artist, title))
        });
    }
    let deadline = tokio::time::Instant::now() + Duration::from_secs(12);
    while let Ok(Some(res)) = tokio::time::timeout_at(deadline, set.join_next()).await {
        if let Ok(Some((i, artist, title))) = res {
            tracks[i]["title"] = serde_json::Value::String(join_names(&artist, &title));
            tracks[i]["channel"] = serde_json::Value::String(artist);
        }
    }
}

// ── Sugerencias de búsqueda ──
// Sugerencias mientras se escribe «Artista - Canción».

// --flat-playlist no trae miniaturas; las de YouTube se deducen del id del
// video.
pub(crate) fn youtube_thumbnail_from_url(url: &str) -> Option<String> {
    let id = if let Some(idx) = url.find("watch?v=") {
        url[idx + 8..].split(['&', '?']).next()?.to_string()
    } else if let Some(idx) = url.find("youtu.be/") {
        url[idx + 9..].split(['&', '?']).next()?.to_string()
    } else if let Some(idx) = url.find("/shorts/") {
        url[idx + 8..].split(['&', '?']).next()?.to_string()
    } else {
        return None;
    };
    if id.len() < 8 || !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
        return None;
    }
    Some(format!("https://i.ytimg.com/vi/{id}/hqdefault.jpg"))
}

// Descarta URLs de canales o listas que --flat-playlist mezcla con videos.
pub(crate) fn is_probably_video_url(url: &str) -> bool {
    url.contains("watch?v=") || url.contains("youtu.be/") || url.contains("/shorts/")
}

// Solo una búsqueda de sugerencias viva: al lanzar otra se mata la anterior.
static SEARCH_SUGGEST_PID: Lazy<std::sync::Mutex<Option<u32>>> = Lazy::new(|| std::sync::Mutex::new(None));

#[tauri::command]
pub async fn dl_search_suggestions(query: String) -> Result<Vec<serde_json::Value>, String> {
    let q = query.trim();
    if q.is_empty() {
        return Ok(vec![]);
    }
    // Seis candidatos: más tardan notablemente más y casi no se miran.
    let search_query = format!("ytsearch6:{q}");

    if let Ok(mut guard) = SEARCH_SUGGEST_PID.lock() {
        if let Some(old_pid) = guard.take() {
            kill_process_tree(old_pid);
        }
    }

    let mut cmd = ytdlp_command(ensure_ytdlp().await?);
    // Sin reintentos: es preferible fallar rápido y que la siguiente pulsación
    // busque de nuevo.
    cmd.args([
        "--flat-playlist",
        "--socket-timeout", "5",
        "--retries", "1",
        "--extractor-retries", "1",
        "--print",
        "%(title)s|||%(duration)s|||%(channel)s|||%(webpage_url)s|||%(thumbnail)s",
        &search_query,
    ]);

    let child = match cmd.spawn() {
        Ok(c) => c,
        Err(_) => return Ok(vec![]),
    };
    let my_pid = child.id();
    if let (Some(pid), Ok(mut guard)) = (my_pid, SEARCH_SUGGEST_PID.lock()) {
        *guard = Some(pid);
    }

    let mut tree = TreeGuard::new(my_pid);
    let awaited = tokio::time::timeout(Duration::from_secs(SUGGEST_SECS), child.wait_with_output()).await;
    if matches!(awaited, Ok(Ok(_))) { tree.disarm(); }

    // Limpia el PID solo si ninguna búsqueda más nueva lo reemplazó.
    if let (Some(pid), Ok(mut guard)) = (my_pid, SEARCH_SUGGEST_PID.lock()) {
        if *guard == Some(pid) { *guard = None; }
    }

    let (code, out, _err) = match awaited {
        Ok(Ok(output)) => {
            let code = output.status.code().unwrap_or(-1);
            let stdout = String::from_utf8_lossy(&output.stdout).to_string();
            let stderr = String::from_utf8_lossy(&output.stderr).to_string();
            (code, stdout, stderr)
        }
        // Timeout, o el proceso murió porque lo mató una búsqueda más nueva
        // -- en ambos casos no hay nada que mostrar, mejor esfuerzo.
        _ => return Ok(vec![]),
    };
    if code != 0 {
        return Ok(vec![]);
    }

    let mut results = Vec::new();
    for line in out.trim().lines() {
        let parts: Vec<&str> = line.split("|||").collect();
        let raw_title = parts.first().unwrap_or(&"").trim().to_string();
        if raw_title.is_empty() || raw_title.eq_ignore_ascii_case("na") {
            continue;
        }
        let duration = na_or_empty(parts.get(1).unwrap_or(&""));
        let channel = na_or_empty(parts.get(2).unwrap_or(&""));
        let url = parts.get(3).map(|s| s.trim().to_string()).unwrap_or_default();
        let raw_thumbnail = na_or_empty(parts.get(4).unwrap_or(&""));
        if url.is_empty() {
            continue;
        }
        let thumbnail = youtube_thumbnail_from_url(&url)
            .or_else(|| if raw_thumbnail.is_empty() { None } else { Some(raw_thumbnail) });
        let clean = clean_title(&raw_title, &channel);
        results.push(serde_json::json!({
            "title": clean,
            "title_raw": raw_title,
            "channel": channel,
            "duration": fmt_dur(&duration),
            "url": url,
            "thumbnail_url": thumbnail,
        }));
    }
    Ok(results)
}

// URL directa del audio para escuchar un resultado sin descargarlo.
#[tauri::command]
pub async fn dl_get_stream_url(url: String) -> Result<String, String> {
    let url = clean_url(&url);
    let (code, out, err) = run_ytdlp(
        &["--no-playlist", "-f", "bestaudio/best", "-g", &url],
        20,
    )
    .await?;
    if code != 0 {
        return Err(format!("No se pudo obtener el audio: {}", tail_chars(err.trim(), 200)));
    }
    let stream_url = out.trim().lines().next().unwrap_or("").trim().to_string();
    if stream_url.is_empty() {
        return Err("No se encontró una fuente de audio reproducible.".to_string());
    }
    Ok(stream_url)
}

// ══════════════════════════════════════════════════════════════════════════
//  dl_download (single + playlist, con progreso vía eventos)
// ══════════════════════════════════════════════════════════════════════════

#[derive(Deserialize, Clone, Default)]
#[allow(dead_code)]
pub struct PlaylistTrackIn {
    pub idx: usize,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub title_raw: String,
    #[serde(default)]
    pub channel: String,
    #[serde(default)]
    pub duration: String,
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub source_abr: Option<f64>,
}

#[allow(clippy::too_many_arguments)]
fn emit_progress(
    app: &AppHandle,
    idx: usize,
    title: &str,
    status: &str,
    current: usize,
    total: usize,
    file_path: Option<String>,
    message: Option<String>,
    percent: Option<f32>,
    eta: Option<String>,
) {
    emit_progress_tok(app, idx, "", title, status, current, total, file_path, message, percent, eta, None);
}

// El token identifica la tarjeta de cada descarga suelta.
#[allow(clippy::too_many_arguments)]
fn emit_progress_tok(
    app: &AppHandle,
    idx: usize,
    token: &str,
    title: &str,
    status: &str,
    current: usize,
    total: usize,
    file_path: Option<String>,
    message: Option<String>,
    percent: Option<f32>,
    eta: Option<String>,
    source_url: Option<String>,
) {
    let _ = app.emit(
        "dl-progress",
        serde_json::json!({
            "idx": idx,
            "token": token,
            "title": title,
            "status": status,
            "current": current,
            "total": total,
            "filePath": file_path,
            "message": message,
            "percent": percent,
            "eta": eta,
            "sourceUrl": source_url,
        }),
    );
}

// Escribe artista, título y portada. Es opcional: un fallo aquí no anula la
// descarga.
async fn embed_basic_tags(path: &Path, artist: &str, title_full: &str, thumbnail_url: Option<&str>) {
    let bare_title = strip_artist_prefix(title_full, artist).to_string();

    let cover = match thumbnail_url {
        Some(u) if !u.is_empty() => fetch_thumbnail_as_cover(u).await,
        _ => None,
    };

    if artist.is_empty() && bare_title.is_empty() && cover.is_none() {
        return;
    }

    let updates = crate::metadata::TagUpdates {
        artist: if artist.is_empty() { None } else { Some(artist.to_string()) },
        title: if bare_title.is_empty() { None } else { Some(bare_title) },
        cover,
        ..Default::default()
    };
    let path = path.to_path_buf();
    let _ = tokio::task::spawn_blocking(move || crate::metadata::write_song_tags(&path, &updates)).await;
}

async fn fetch_thumbnail_as_cover(url: &str) -> Option<crate::metadata::CoverInput> {
    use base64::Engine as _;
    let resp = crate::metadata::HTTP.get(url).send().await.ok()?;
    if !resp.status().is_success() { return None; }
    let bytes = resp.bytes().await.ok()?;
    if bytes.len() < 200 { return None; }
    let mime = if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        "image/jpeg"
    } else if bytes.starts_with(&[0x89, 0x50, 0x4E, 0x47]) {
        "image/png"
    } else if bytes.len() > 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        "image/webp"
    } else {
        "image/jpeg"
    };
    Some(crate::metadata::CoverInput {
        mime: mime.to_string(),
        data: base64::engine::general_purpose::STANDARD.encode(&bytes),
    })
}

/// Marca de los archivos que todavía se están bajando: el nombre definitivo
/// solo aparece cuando el archivo está entero.
const TEMP_TAG: &str = ".atelier-";

/// Borra lo que quede de descargas sin terminar de `safe`. Dice si había algo.
fn remove_temp_files(dir: &Path, safe: &str) -> bool {
    let prefix = format!("{safe}{TEMP_TAG}");
    let Ok(rd) = std::fs::read_dir(dir) else { return false };
    let mut found = false;
    for e in rd.flatten() {
        if e.file_name().to_string_lossy().starts_with(&prefix) {
            found = true;
            let _ = std::fs::remove_file(e.path());
        }
    }
    found
}

/// Se limpia al soltarse: descarga fallida, cancelada o ya renombrada.
struct TempFiles(PathBuf, String);
impl TempFiles {
    fn new(dir: PathBuf, stem: String) -> Self {
        live(&LIVE_TEMPS).push((dir.clone(), stem.clone()));
        TempFiles(dir, stem)
    }
}
impl Drop for TempFiles {
    fn drop(&mut self) {
        live(&LIVE_TEMPS).retain(|(d, s)| !(d == &self.0 && s == &self.1));
        remove_files_with_stem(&self.0, &self.1);
    }
}

/// Da al archivo terminado su nombre, sin pisar nunca otro que ya exista.
fn publish(temp: &Path, dir: &Path, safe: &str, ext: &str) -> Result<PathBuf, String> {
    static NAMING: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _guard = NAMING.lock().map_err(|e| e.to_string())?;
    let mut dest = dir.join(format!("{safe}.{ext}"));
    let mut n = 2;
    while dest.exists() {
        dest = dir.join(format!("{safe} ({n}).{ext}"));
        n += 1;
    }
    std::fs::rename(temp, &dest).map_err(|e| format!("No se pudo guardar {}: {e}", dest.display()))?;
    Ok(dest)
}

/// El archivo que dejó yt-dlp: con vídeo, una fuente de un solo flujo puede no
/// venir en mp4.
fn produced_file(dir: &Path, stem: &str, ext: &str) -> Option<PathBuf> {
    let wanted = dir.join(format!("{stem}.{ext}"));
    if wanted.is_file() {
        return Some(wanted);
    }
    std::fs::read_dir(dir).ok()?.flatten().map(|e| e.path()).find(|p| {
        p.file_stem().is_some_and(|s| s.to_str() == Some(stem))
            && !p.extension().is_some_and(|e| e == "part" || e == "ytdl")
    })
}

#[allow(clippy::too_many_arguments)]
async fn download_one(
    progress: Option<&ProgressCtx<'_>>,
    downloads: &Path,
    url: &str,
    quality: &str,
    title: &str,
    source: Option<Probe>,
    artist: &str,
    thumbnail_url: Option<&str>,
    format: &str,
) -> Result<Option<String>, String> {
    let safe = sanitize_filename(title);
    if safe.is_empty() {
        let tpl = downloads.join("%(title)s.%(ext)s");
        run_download(progress, url, quality, source, &tpl, format).await?;
        return Ok(None);
    }
    let ext = if format == "mp4" { "mp4" } else { audio_format_flag(format) };
    let stem = format!("{safe}{TEMP_TAG}{}", temp_suffix());
    let _leftovers = TempFiles::new(downloads.to_path_buf(), stem.clone());
    // «%» es especial en las plantillas de yt-dlp.
    let tpl = downloads.join(format!("{}.%(ext)s", stem.replace('%', "%%")));
    run_download(progress, url, quality, source, &tpl, format).await?;
    let temp = produced_file(downloads, &stem, ext).ok_or("La descarga no produjo ningún archivo")?;
    // Las etiquetas solo aplican al audio.
    if format != "mp4" {
        embed_basic_tags(&temp, artist, title, thumbnail_url).await;
    }
    let ext = temp.extension().and_then(|e| e.to_str()).unwrap_or(ext).to_string();
    let saved = publish(&temp, downloads, &safe, &ext)?;
    Ok(Some(saved.to_string_lossy().to_string()))
}

/// Lo que ya se sondeó de la fuente al analizar el enlace, si llegó.
fn known_source(abr: Option<f64>, codec: Option<String>) -> Option<Probe> {
    let abr = abr.filter(|v| *v > 0.0)?.round() as u32;
    Some(Probe { abr, codec: codec.unwrap_or_default(), preview: false })
}

fn resolve_downloads_dir(custom_folder: &Option<String>) -> Result<PathBuf, String> {
    match custom_folder.as_deref().map(|s| s.trim()).filter(|s| !s.is_empty()) {
        Some(p) => Ok(PathBuf::from(p)),
        None => downloads_dir(),
    }
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn dl_download(
    app: AppHandle,
    url: String,
    quality: String,
    title_clean: String,
    tracks: Vec<PlaylistTrackIn>,
    indices: Option<Vec<usize>>,
    source_abr: Option<f64>,
    custom_folder: Option<String>,
    artist: Option<String>,
    thumbnail_url: Option<String>,
    token: Option<String>,
    format: Option<String>,
    source_codec: Option<String>,
) -> Result<String, String> {
    // Las playlists comparten una sola clave; cada descarga suelta usa su token.
    // Lo que quede a medias al cancelar lo borra cada descarga al soltarse.
    let key = if tracks.is_empty() { token.clone().unwrap_or_default() } else { "playlist".to_string() };
    run_job(
        format!("dl:{key}"),
        download_inner(app, url, quality, title_clean, tracks, indices, known_source(source_abr, source_codec), custom_folder, artist, thumbnail_url, token, format),
    )
    .await
}

/// Artista para las etiquetas de una pista de lista: el del título si lo trae.
fn artist_of<'a>(title: &'a str, channel: &'a str) -> &'a str {
    title.split_once(" - ").map_or(channel, |(a, _)| a.trim())
}

#[derive(Deserialize)]
pub struct RecoverItem {
    pub title: String,
    #[serde(default)]
    pub duration: u64,
}

#[derive(Serialize)]
pub struct Recovered {
    /// "ok" (archivo entero) o "missing" (hay que volver a bajarlo).
    pub state: &'static str,
    pub path: Option<String>,
}

/// Revisa las canciones que estaban bajándose cuando se cerró la app: borra los
/// temporales y da por buena la que ya tenga su archivo entero. Nunca borra un
/// archivo con nombre definitivo, que puede ser uno que ya estaba.
#[tauri::command]
pub async fn lib_recover(folder: String, items: Vec<RecoverItem>) -> Result<Vec<Recovered>, String> {
    let dir = PathBuf::from(folder.trim());
    tauri::async_runtime::spawn_blocking(move || {
        items.iter().map(|it| recover_one(&dir, it)).collect()
    })
    .await
    .map_err(|e| e.to_string())
}

fn recover_one(dir: &Path, it: &RecoverItem) -> Recovered {
    let safe = sanitize_filename(&it.title);
    let none = Recovered { state: "missing", path: None };
    if safe.is_empty() || remove_temp_files(dir, &safe) { return none; }
    let Some(path) = ["mp3", "m4a", "opus"].iter()
        .map(|ext| dir.join(format!("{safe}.{ext}")))
        .find(|p| p.is_file())
    else { return none };
    let (_, _, secs) = crate::metadata::read_song_full(&path);
    let size = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
    let secs = secs.unwrap_or(0);
    // Entera: se lee, dura algo y no mucho menos de lo esperado.
    let whole = size > 50_000 && secs >= 10 && (it.duration == 0 || secs as f64 >= it.duration as f64 * 0.6);
    if !whole { return none; }
    Recovered { state: "ok", path: Some(path.to_string_lossy().into_owned()) }
}

#[allow(clippy::too_many_arguments)]
async fn download_inner(
    app: AppHandle,
    url: String,
    quality: String,
    title_clean: String,
    tracks: Vec<PlaylistTrackIn>,
    indices: Option<Vec<usize>>,
    source: Option<Probe>,
    custom_folder: Option<String>,
    artist: Option<String>,
    thumbnail_url: Option<String>,
    token: Option<String>,
    format: Option<String>,
) -> Result<String, String> {
    let downloads = resolve_downloads_dir(&custom_folder)?;
    std::fs::create_dir_all(&downloads).map_err(|e| e.to_string())?;
    let artist = artist.unwrap_or_default();
    let format = format.unwrap_or_else(|| "mp3".to_string());

    if tracks.is_empty() {
        let tok = token.unwrap_or_default();
        emit_progress_tok(&app, 0, &tok, &title_clean, "downloading", 0, 1, None, None, None, None, None);
        let ctx = ProgressCtx { app: &app, idx: 0, token: &tok, title: &title_clean, current: 0, total: 1 };
        match download_one(
            Some(&ctx), &downloads, &clean_url(&url), &quality, &title_clean, source,
            &artist, thumbnail_url.as_deref(), &format,
        ).await {
            Ok(final_path) => {
                emit_progress_tok(&app, 0, &tok, &title_clean, "done", 1, 1, final_path.clone(), None, None, None, Some(url.clone()));
                // Devuelve la ruta real, por si se pierde el evento dl-progress.
                Ok(final_path.unwrap_or_else(|| downloads.to_string_lossy().to_string()))
            }
            Err(e) => {
                emit_progress_tok(&app, 0, &tok, &title_clean, "error", 0, 1, None, Some(e.clone()), None, None, None);
                Err(e)
            }
        }
    } else {
        let idx_set: HashSet<usize> = match indices {
            Some(v) => v.into_iter().collect(),
            None => tracks.iter().map(|t| t.idx).collect(),
        };
        let to_dl: Vec<PlaylistTrackIn> = tracks.into_iter().filter(|t| idx_set.contains(&t.idx)).collect();
        let total = to_dl.len();
        let done_counter = Arc::new(AtomicUsize::new(0));

        let sem = Arc::new(Semaphore::new(3.min(total.max(1))));
        let mut set = JoinSet::new();

        for track in to_dl {
            let permit = sem.clone().acquire_owned().await.map_err(|e| e.to_string())?;
            let app2 = app.clone();
            let quality2 = quality.clone();
            let downloads2 = downloads.clone();
            let url2 = url.clone();
            let done2 = done_counter.clone();
            let format2 = format.clone();

            set.spawn(async move {
                let _permit = permit;
                let t_title = if !track.title.is_empty() {
                    track.title.clone()
                } else if !track.title_raw.is_empty() {
                    track.title_raw.clone()
                } else {
                    format!("Track {}", track.idx + 1)
                };
                let t_url = if !track.url.is_empty() { track.url.clone() } else { url2.clone() };
                let t_source = known_source(track.source_abr, None);
                let current_now = done2.load(Ordering::SeqCst);

                emit_progress(&app2, track.idx, &t_title, "downloading", current_now, total, None, None, None, None);

                let ctx = ProgressCtx { app: &app2, idx: track.idx, token: "", title: &t_title, current: current_now, total };
                match download_one(
                    Some(&ctx), &downloads2, &t_url, &quality2, &t_title, t_source,
                    artist_of(&t_title, &track.channel), None, &format2,
                ).await {
                    Ok(final_path) => {
                        let n = done2.fetch_add(1, Ordering::SeqCst) + 1;
                        emit_progress(&app2, track.idx, &t_title, "done", n, total, final_path, None, None, None);
                    }
                    Err(e) => {
                        let n = done2.fetch_add(1, Ordering::SeqCst) + 1;
                        emit_progress(&app2, track.idx, &t_title, "error", n, total, None, Some(e), None, None);
                    }
                }
            });
        }

        while set.join_next().await.is_some() {}
        Ok(downloads.to_string_lossy().to_string())
    }
}

// Carpeta de descargas del sistema, destino cuando no se ha elegido otro.
#[tauri::command]
pub fn dl_default_downloads_dir() -> Result<String, String> {
    Ok(downloads_dir()?.to_string_lossy().to_string())
}

// Carpeta Música del usuario, valor por defecto de la carpeta de música.
#[tauri::command]
pub fn dl_default_music_dir() -> Result<String, String> {
    Ok(music_dir()?.to_string_lossy().to_string())
}


// ══════════════════════════════════════════════════════════════════════════
//  dl_find_duplicate: ¿ya está esta canción en la carpeta de música?
//  Se hace aquí (no en la UI) para que descargar, mover y descarga directa
//  usen exactamente el mismo criterio, y recorre subcarpetas (Artista/Álbum).
// ══════════════════════════════════════════════════════════════════════════

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DupHit {
    pub name: String,
    pub path: String,
    pub size: u64,
    /// true = mismo "artista - título" o mismo título; false = solo parecido.
    pub exact: bool,
}

fn scan_for_duplicate(root: &Path, want_full: &str, want_title: &str) -> Option<DupHit> {
    const EXTS: [&str; 7] = ["mp3", "flac", "m4a", "wav", "ogg", "aac", "opus"];
    let mut stack = vec![(root.to_path_buf(), 0u8)];
    let mut seen = 0usize;
    let mut probable: Option<DupHit> = None;
    while let Some((dir, depth)) = stack.pop() {
        let Ok(rd) = std::fs::read_dir(&dir) else { continue };
        for e in rd.flatten() {
            seen += 1;
            if seen > 30_000 { return probable; }
            let path = e.path();
            let Ok(ft) = e.file_type() else { continue };
            if ft.is_dir() {
                if depth < 4 { stack.push((path, depth + 1)); }
                continue;
            }
            let ext_ok = path.extension().and_then(|x| x.to_str())
                .map(|x| EXTS.contains(&x.to_ascii_lowercase().as_str())).unwrap_or(false);
            if !ext_ok { continue; }
            let stem = path.file_stem().and_then(|x| x.to_str()).unwrap_or("");
            let norm = crate::explorer::normalize_title_for_dupe(stem);
            if norm.is_empty() { continue; }
            let hit = |exact| DupHit {
                name: path.file_name().and_then(|n| n.to_str()).unwrap_or("").to_string(),
                path: path.to_string_lossy().to_string(),
                size: e.metadata().map(|m| m.len()).unwrap_or(0),
                exact,
            };
            if norm == want_full || norm == want_title {
                return Some(hit(true));
            }
            if probable.is_none() && crate::explorer::titles_match(&norm, want_title) {
                probable = Some(hit(false));
            }
        }
    }
    probable
}

#[tauri::command]
pub async fn dl_find_duplicate(folder: String, artist: Option<String>, title: String) -> Result<Option<DupHit>, String> {
    let root = PathBuf::from(folder.trim());
    if folder.trim().is_empty() || title.trim().is_empty() || !root.is_dir() {
        return Ok(None);
    }
    let want_title = crate::explorer::normalize_title_for_dupe(&title);
    let want_full = crate::explorer::normalize_title_for_dupe(&format!("{} - {}", artist.unwrap_or_default(), title));
    tauri::async_runtime::spawn_blocking(move || scan_for_duplicate(&root, &want_full, &want_title))
        .await
        .map_err(|e| e.to_string())
}

// ══════════════════════════════════════════════════════════════════════════
//  dl_move_file: mover a la carpeta Música del usuario
// ══════════════════════════════════════════════════════════════════════════

#[tauri::command]
pub fn dl_move_file(file_path: String) -> Result<String, String> {
    let src = PathBuf::from(&file_path);
    if !src.exists() {
        return Err(format!("Archivo no encontrado: {file_path}"));
    }
    let music = music_dir()?;
    std::fs::create_dir_all(&music).map_err(|e| e.to_string())?;

    let stem = src.file_stem().and_then(|s| s.to_str()).unwrap_or("archivo").to_string();
    let ext = src.extension().and_then(|s| s.to_str()).unwrap_or("mp3").to_string();
    let file_name = src.file_name().ok_or_else(|| "Nombre de archivo inválido".to_string())?;

    let mut dest = music.join(file_name);
    let mut counter = 1;
    while dest.exists() {
        dest = music.join(format!("{stem} ({counter}).{ext}"));
        counter += 1;
    }

    move_file_any(&src, &dest)?;
    Ok(dest.to_string_lossy().to_string())
}

/// Papelera propia de Atelier: el archivo no se borra, se aparta en una carpeta
/// de datos de la app para poder restaurarlo con "Deshacer". Funciona igual en
/// Windows y Linux (la papelera del sistema no tiene API común sin dependencias)
/// y se vacía sola de lo que lleve más de 7 días.
fn app_trash_dir() -> PathBuf {
    ytdlp_data_dir().join("papelera")
}

/// La antigüedad se cuenta desde que se borró (va al principio del nombre): la
/// fecha del archivo es la de cuando se creó y sigue igual al moverlo.
fn purge_old_trash(dir: &Path) {
    let limit = std::time::Duration::from_secs(7 * 24 * 3600);
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    for e in rd.flatten() {
        let name = e.file_name().to_string_lossy().to_string();
        let deleted = name.split_once('-')
            .and_then(|(hex, _)| u128::from_str_radix(hex, 16).ok())
            .and_then(|nanos| u64::try_from(nanos).ok())
            .map(|nanos| std::time::UNIX_EPOCH + std::time::Duration::from_nanos(nanos));
        let Some(deleted) = deleted else { continue };
        if deleted.elapsed().is_ok_and(|age| age > limit) { let _ = std::fs::remove_file(e.path()); }
    }
}

fn move_file_any(src: &Path, dest: &Path) -> Result<(), String> {
    if std::fs::rename(src, dest).is_ok() { return Ok(()); }
    if let Err(e) = std::fs::copy(src, dest) {
        // Con el disco lleno quedaría una copia a medias con el nombre bueno.
        let _ = std::fs::remove_file(dest);
        return Err(format!("No se pudo mover: {e}"));
    }
    std::fs::remove_file(src).map_err(|e| format!("No se pudo quitar el original: {e}"))
}

#[tauri::command]
pub fn dl_delete_file(file_path: String) -> Result<String, String> {
    let path = PathBuf::from(&file_path);
    if !path.is_file() {
        return Ok(String::new());
    }
    let dir = app_trash_dir();
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    purge_old_trash(&dir);
    let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("archivo");
    let dest = dir.join(format!("{}-{}", temp_suffix(), name));
    move_file_any(&path, &dest).map_err(|e| format!("No se pudo eliminar el archivo: {e}"))?;
    Ok(dest.to_string_lossy().to_string())
}

/// Deshace `dl_delete_file`: devuelve el archivo a su sitio. Si el sitio ya
/// está ocupado por otro archivo, el restaurado recibe un sufijo en vez de pisarlo.
#[tauri::command]
pub fn dl_restore_file(trash_path: String, original_path: String) -> Result<String, String> {
    let src = PathBuf::from(&trash_path);
    if !src.starts_with(app_trash_dir()) || !src.is_file() {
        return Err("Ya no está en la papelera".into());
    }
    let orig = PathBuf::from(&original_path);
    if let Some(parent) = orig.parent() { let _ = std::fs::create_dir_all(parent); }
    let mut dest = orig.clone();
    if dest.exists() {
        let stem = orig.file_stem().and_then(|s| s.to_str()).unwrap_or("archivo").to_string();
        let ext = orig.extension().and_then(|s| s.to_str()).map(|e| format!(".{e}")).unwrap_or_default();
        let mut n = 1;
        while dest.exists() {
            dest = orig.with_file_name(format!("{stem} (restaurado {n}){ext}"));
            n += 1;
        }
    }
    move_file_any(&src, &dest)?;
    Ok(dest.to_string_lossy().to_string())
}

// ══════════════════════════════════════════════════════════════════════════
//  dl_rename_file: renombrar el MP3 ya descargado
// ══════════════════════════════════════════════════════════════════════════

fn temp_suffix() -> String {
    use std::time::{SystemTime, UNIX_EPOCH};
    let nanos = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
    format!("{nanos:x}")
}

#[cfg(windows)]
fn shell_notify_rename(old: &Path, new: &Path) {
    use std::ffi::c_void;
    use std::os::windows::ffi::OsStrExt;

    #[link(name = "shell32")]
    extern "system" {
        fn SHChangeNotify(event_id: i32, flags: u32, item1: *const c_void, item2: *const c_void);
    }

    const SHCNE_RENAMEITEM: i32 = 0x0000_0001;
    const SHCNF_PATHW: u32 = 0x0005;

    let old_wide: Vec<u16> = old.as_os_str().encode_wide().chain(std::iter::once(0)).collect();
    let new_wide: Vec<u16> = new.as_os_str().encode_wide().chain(std::iter::once(0)).collect();

    unsafe {
        SHChangeNotify(
            SHCNE_RENAMEITEM,
            SHCNF_PATHW,
            old_wide.as_ptr() as *const c_void,
            new_wide.as_ptr() as *const c_void,
        );
    }
}

#[cfg(not(windows))]
fn shell_notify_rename(_old: &Path, _new: &Path) {}

#[tauri::command]
pub async fn dl_rename_file(old_path: String, new_title: String) -> Result<String, String> {
    tokio::task::spawn_blocking(move || rename_file_impl(&old_path, &new_title))
        .await
        .map_err(|e| e.to_string())?
}

fn rename_file_impl(old_path: &str, new_title: &str) -> Result<String, String> {
    let mut old = PathBuf::from(old_path);
    let parent = old
        .parent()
        .ok_or_else(|| "Ruta inválida".to_string())?
        .to_path_buf();

    let existing_names: Vec<String> = std::fs::read_dir(&parent)
        .map_err(|e| format!("No se pudo leer la carpeta: {e}"))?
        .flatten()
        .filter_map(|e| e.file_name().to_str().map(|s| s.to_string()))
        .collect();

    let old_name = old.file_name().and_then(|n| n.to_str()).unwrap_or_default().to_string();
    if !existing_names.iter().any(|n| n == &old_name) {
        match existing_names.iter().find(|n| n.eq_ignore_ascii_case(&old_name)) {
            Some(m) => old = parent.join(m),
            None => return Err(format!("Archivo no encontrado: {old_name}")),
        }
    }

    let safe_name = sanitize_filename(new_title);
    if safe_name.is_empty() {
        return Err("Nombre vacío".to_string());
    }

    let ext = old.extension().and_then(|e| e.to_str()).unwrap_or("mp3").to_string();
    let mut new_path = old.with_file_name(format!("{safe_name}.{ext}"));

    if new_path == old {
        return Ok(old.to_string_lossy().to_string());
    }

    let old_name_lower = old.file_name().and_then(|n| n.to_str()).unwrap_or_default().to_lowercase();
    let new_name_lower = new_path.file_name().and_then(|n| n.to_str()).unwrap_or_default().to_lowercase();
    let case_only_change = old_name_lower == new_name_lower;

    if case_only_change {
        let tmp = parent.join(format!("__tmp_{}.{ext}", temp_suffix()));
        std::fs::rename(&old, &tmp).map_err(|e| format!("No se pudo renombrar: {e}"))?;
        std::fs::rename(&tmp, &new_path).map_err(|e| format!("No se pudo renombrar: {e}"))?;
    } else {
        let mut counter = 1;
        while new_path.exists() {
            new_path = old.with_file_name(format!("{safe_name} ({counter}).{ext}"));
            counter += 1;
        }
        std::fs::rename(&old, &new_path).map_err(|e| format!("No se pudo renombrar: {e}"))?;
    }

    shell_notify_rename(&old, &new_path);
    Ok(new_path.to_string_lossy().to_string())
}

// ── Redescarga ──
// Sustituye un archivo por una descarga nueva; el anterior se conserva hasta que
// la nueva está completa.

#[derive(Serialize)]
pub struct RedownloadResult {
    pub new_path: String,
    /// Mejor bitrate (kbps) que se pudo encontrar entre los candidatos
    /// sondeados en línea -- None si ninguna fuente resolvió bitrate. La UI
    /// lo compara contra la calidad configurada para avisar al usuario
    /// cuando ni la mejor fuente disponible alcanza el objetivo.
    pub source_abr: Option<u32>,
    pub source_url: String,
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn dl_redownload_and_replace(
    app: AppHandle,
    old_path: String,
    artist: String,
    title: String,
    quality: String,
    duration_secs: Option<u64>,
    // URL descartada al «probar otra fuente».
    exclude_url: Option<String>,
    token: Option<String>,
    // Si llega una URL elegida, se usa tal cual: reemplaza con lo que se
    // previsualizó.
    chosen_url: Option<String>,
    // Bitrate ya sondeado de la URL elegida, para no volver a sondear.
    chosen_abr: Option<u32>,
) -> Result<RedownloadResult, String> {
    let tok = token.unwrap_or_default();
    let parent = PathBuf::from(&old_path)
        .parent()
        .ok_or_else(|| "Ruta inválida".to_string())?
        .to_path_buf();
    let tmp_stem = format!("__redl_{}", temp_suffix());
    let key = if tok.is_empty() { tmp_stem.clone() } else { tok.clone() };
    let res = run_job(
        format!("dl:{key}"),
        redownload(app, PathBuf::from(old_path), parent.clone(), tmp_stem.clone(), artist, title, quality, duration_secs, exclude_url, tok, chosen_url, chosen_abr),
    )
    .await;
    if res.is_err() {
        remove_files_with_stem(&parent, &tmp_stem);
    }
    res
}

fn remove_files_with_stem(dir: &Path, stem: &str) {
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    for e in rd.flatten() {
        if e.file_name().to_string_lossy().starts_with(&format!("{stem}.")) {
            let _ = std::fs::remove_file(e.path());
        }
    }
}

/// Descarga la sustituta a un archivo temporal y solo cuando está completa
/// reemplaza al anterior.
#[allow(clippy::too_many_arguments)]
async fn redownload(
    app: AppHandle,
    old: PathBuf,
    parent: PathBuf,
    tmp_stem: String,
    artist: String,
    title: String,
    quality: String,
    duration_secs: Option<u64>,
    exclude_url: Option<String>,
    tok: String,
    chosen_url: Option<String>,
    chosen_abr: Option<u32>,
) -> Result<RedownloadResult, String> {
    let title = strip_artist_prefix(&title, &artist).to_string();
    let safe = sanitize_filename(&format!("{artist} - {title}"));
    if safe.is_empty() {
        return Err("Nombre de archivo inválido (¿faltan artista/título?)".to_string());
    }
    let fail = |msg: String| {
        emit_progress_tok(&app, 0, &tok, &title, "error", 0, 1, None, Some(msg.clone()), None, None, None);
        msg
    };
    emit_progress_tok(&app, 0, &tok, &title, "downloading", 0, 1, None, None, None, None, None);

    let (source_url, source) = match chosen_url {
        Some(chosen) => (chosen, known_source(chosen_abr.map(f64::from), None)),
        None => match find_best_candidate(&artist, &title, duration_secs, exclude_url.as_deref()).await {
            Some((url, probe)) => (url, Some(probe)),
            None => return Err(fail("No se encontró ninguna fuente en línea para esta canción.".to_string())),
        },
    };
    let source_abr = source.as_ref().map(|p| p.abr);

    let tmp_tpl = parent.join(format!("{tmp_stem}.%(ext)s"));
    let ctx = ProgressCtx { app: &app, idx: 0, token: &tok, title: &title, current: 0, total: 1 };
    // Reemplaza un archivo de la biblioteca: siempre mp3.
    run_download(Some(&ctx), &source_url, &quality, source, &tmp_tpl, "mp3").await.map_err(&fail)?;

    let tmp_final = parent.join(format!("{tmp_stem}.mp3"));
    if !tmp_final.exists() {
        return Err(fail("La descarga no produjo un archivo .mp3".to_string()));
    }

    let mut final_path = parent.join(format!("{safe}.mp3"));
    let mut counter = 1;
    while final_path.exists() && final_path != old {
        final_path = parent.join(format!("{safe} ({counter}).mp3"));
        counter += 1;
    }
    std::fs::rename(&tmp_final, &final_path)
        .map_err(|e| fail(format!("No se pudo renombrar el archivo descargado: {e}")))?;
    if old != final_path && old.exists() {
        std::fs::remove_file(&old).map_err(|e| fail(format!("No se pudo eliminar el archivo anterior: {e}")))?;
    }

    let new_path_str = final_path.to_string_lossy().to_string();
    emit_progress_tok(&app, 0, &tok, &title, "done", 1, 1, Some(new_path_str.clone()), None, None, None, Some(source_url.clone()));

    Ok(RedownloadResult {
        new_path: new_path_str,
        source_abr,
        source_url,
    })
}

#[cfg(test)]
mod orient_tests {
    use super::orient_artist_title;

    #[test]
    fn swaps_when_right_side_is_artist() {
        assert_eq!(orient_artist_title("Hotel California - Eagles", "Eagles"), "Eagles - Hotel California");
        assert_eq!(orient_artist_title("Bohemian Rhapsody - Queen Official", "Queen"), "Queen Official - Bohemian Rhapsody");
    }

    #[test]
    fn keeps_correct_or_unknown() {
        assert_eq!(orient_artist_title("Eagles - Hotel California", "Eagles"), "Eagles - Hotel California");
        assert_eq!(orient_artist_title("A - B", ""), "A - B");
        assert_eq!(orient_artist_title("A - B", "C"), "A - B");
    }
}

#[cfg(test)]
mod name_tests {
    use super::*;

    #[test]
    fn removes_noise_and_keeps_versions() {
        assert_eq!(clean_title("Eagles - Hotel California (Official Video) [HD]", ""), "Eagles - Hotel California");
        assert_eq!(clean_title("Eagles - Hotel California | Official Music Video", ""), "Eagles - Hotel California");
        assert_eq!(clean_title("Eagles - Hotel California Lyrics", ""), "Eagles - Hotel California");
        assert_eq!(clean_title("Eagles - Hotel California (Official Live Video)", ""), "Eagles - Hotel California (Live)");
        assert_eq!(clean_title("Calvin Harris - This Is What You Came For (feat. Rihanna)", ""), "Calvin Harris - This Is What You Came For (feat. Rihanna)");
        assert_eq!(clean_title("BTS (방탄소년단) 'Dynamite' Official MV", ""), "BTS (방탄소년단) - Dynamite");
        assert_eq!(clean_title("Guns N' Roses Sweet Child O' Mine", ""), "Guns N' Roses Sweet Child O' Mine");
        assert_eq!(clean_title("The Buggles - Video Killed the Radio Star", ""), "The Buggles - Video Killed the Radio Star");
    }

    #[test]
    fn guesses_artist_from_whatever_the_site_gives() {
        let g = |raw, track, artist, channel, plat| {
            let n = guess_names(raw, track, artist, channel, plat);
            (n.artist, n.title, n.confident)
        };
        let t = |a: &str, b: &str, c: bool| (a.to_string(), b.to_string(), c);
        assert_eq!(g("Hotel California - Eagles", "", "", "Eagles", "YouTube"), t("Eagles", "Hotel California", true));
        assert_eq!(g("x", "One More Time", "Daft Punk, Romanthony", "Daft Punk - Topic", "YouTube"), t("Daft Punk", "One More Time", true));
        assert_eq!(g("Bella Ciao", "", "", "Manu Pilas", "SoundCloud"), t("Manu Pilas", "Bella Ciao", true));
        assert_eq!(g("Bella Ciao", "", "", "Un canal", "YouTube"), t("Un canal", "Bella Ciao", false));
    }

    #[test]
    fn strips_artist_prefix_without_splitting_characters() {
        assert_eq!(strip_artist_prefix("Rosalía - Despechá", "ROSALÍA"), "Despechá");
        assert_eq!(strip_artist_prefix("Canción sola", "Beyoncé"), "Canción sola");
    }
}

#[cfg(test)]
mod quality_tests {
    use super::*;

    fn p(abr: u32, codec: &str) -> Probe {
        Probe { abr, codec: codec.into(), preview: false }
    }

    #[test]
    fn compares_across_codecs() {
        assert!(quality_score(&p(130, "opus")) > quality_score(&p(160, "mp3")));
        assert!(quality_score(&p(96, "mp4a.40.2")) < quality_score(&p(128, "opus")));
        assert_eq!(quality_score(&p(900, "flac")), 1000);
    }

    #[test]
    fn target_keeps_source_quality_without_inflating() {
        assert_eq!(target_bitrate(320, Some(&p(129, "opus")), "mp3"), 192);
        assert_eq!(target_bitrate(320, Some(&p(128, "mp3")), "mp3"), 128);
        assert_eq!(target_bitrate(128, Some(&p(160, "opus")), "mp3"), 128);
        assert_eq!(target_bitrate(320, Some(&p(129, "mp4a.40.2")), "m4a"), 128);
        assert_eq!(target_bitrate(320, None, "mp3"), 320);
    }

    #[test]
    fn reads_probe_lines() {
        let a = parse_probe("129.5|||opus|||251 medium").unwrap();
        assert_eq!((a.abr, a.codec.as_str(), a.preview), (130, "opus", false));
        assert!(parse_probe("128|||mp3|||http_mp3_128 preview").unwrap().preview);
        assert!(parse_probe("NA|||NA|||x").is_none());
        assert_eq!(parse_eta(" 00:12 ").as_deref(), Some("00:12"));
        assert_eq!(parse_eta("Unknown"), None);
        assert_eq!(parse_eta("NA"), None);
    }
}

#[cfg(test)]
mod score_tests {
    use super::{candidate_score, RawCandidate};

    fn c(title: &str, channel: &str) -> RawCandidate {
        RawCandidate { url: "https://x".into(), duration: None, title: title.into(), channel: channel.into(), ..Default::default() }
    }

    #[test]
    fn official_beats_cover_and_live() {
        let official = candidate_score(&c("Eagles - Hotel California (Official Audio)", "Eagles"), "Eagles", "Hotel California");
        let cover = candidate_score(&c("Hotel California cover by Joe", "Joe"), "Eagles", "Hotel California");
        let live = candidate_score(&c("Eagles - Hotel California Live", "Eagles"), "Eagles", "Hotel California");
        assert!(official > cover && official > live);
        assert!(cover < 0 && live < official);
        assert!(official >= super::SAME_SONG_SCORE && live < super::SAME_SONG_SCORE);
    }

    #[test]
    fn markers_match_whole_words() {
        let song = candidate_score(&c("Oliver Tree - Alive", "Oliver Tree"), "Oliver Tree", "Alive");
        assert!(song >= super::SAME_SONG_SCORE, "{song}");
    }
}

#[cfg(test)]
mod dup_tests {
    use super::*;

    #[test]
    fn finds_in_subfolders_and_ignores_unrelated() {
        let root = std::env::temp_dir().join(format!("atelier-dup-{}", temp_suffix()));
        let sub = root.join("Artista").join("Álbum");
        std::fs::create_dir_all(&sub).unwrap();
        std::fs::write(sub.join("Daft Punk - One More Time (Official Video).mp3"), b"x").unwrap();
        std::fs::write(root.join("otra cosa.mp3"), b"x").unwrap();
        std::fs::write(root.join("notas.txt"), b"x").unwrap();
        let t = crate::explorer::normalize_title_for_dupe("One More Time");
        let f = crate::explorer::normalize_title_for_dupe("Daft Punk - One More Time");
        let hit = scan_for_duplicate(&root, &f, &t).expect("debe encontrarla");
        assert!(hit.exact);
        assert!(scan_for_duplicate(&root, "x - nada", "nada de nada").is_none());
        let _ = std::fs::remove_dir_all(&root);
    }
}

#[cfg(test)]
mod net_tests {
    use super::*;

    // Necesita red y yt-dlp: se corre a mano con `cargo test net_tests -- --ignored --nocapture`.
    #[test]
    #[ignore]
    fn fetch_info_search_returns() {
        let t = std::time::Instant::now();
        let r = tauri::async_runtime::block_on(dl_fetch_info("ytsearch1:daft punk one more time".into(), Some(true), None));
        println!("fetch_info tardó {:?}: {:?}", t.elapsed(), r.as_ref().map(|v| v["title"].clone()));
        assert!(r.is_ok(), "{r:?}");
    }

    #[test]
    #[ignore]
    fn smart_search_names_and_source() {
        for q in ["ytsearch1:hotel california eagles", "scsearch1:daft punk one more time"] {
            let t = std::time::Instant::now();
            let r = tauri::async_runtime::block_on(dl_fetch_info(q.into(), Some(true), Some(q.into())));
            println!("{q} -> {:?} {r:#?}", t.elapsed());
        }
    }

    #[test]
    #[ignore]
    fn cancel_aborts_fetch_and_kills_ytdlp() {
        tauri::async_runtime::block_on(async {
            let job = tokio::spawn(dl_fetch_info("ytsearch1:daft punk around the world".into(), Some(true), Some("t-cancel".into())));
            tokio::time::sleep(Duration::from_millis(1500)).await;
            assert!(dl_cancel("t-cancel".into()), "el trabajo debía estar activo");
            let r = job.await.unwrap();
            assert_eq!(r.unwrap_err(), "Cancelado");
            tokio::time::sleep(Duration::from_millis(500)).await;
            let alive = std::process::Command::new("pgrep").args(["-f", "ytsearch1:daft punk around the world"]).status().map(|s| s.success()).unwrap_or(false);
            assert!(!alive, "yt-dlp quedó vivo tras cancelar");
        });
    }

    #[test]
    fn cancel_unknown_job_is_false() {
        assert!(!dl_cancel("no-existe".into()));
    }
}

#[cfg(test)]
mod ffmpeg_tests {
    use super::*;
    use std::io::Write;

    fn zip_with(files: &[&str]) -> Vec<u8> {
        let mut zip = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
        for name in files {
            zip.start_file(*name, zip::write::SimpleFileOptions::default()).unwrap();
            zip.write_all(name.as_bytes()).unwrap();
        }
        zip.finish().unwrap().into_inner()
    }

    #[test]
    fn extracts_only_what_bin_needs() {
        let dir = std::env::temp_dir().join(format!("atelier-ffmpeg-test-{}", std::process::id()));
        let zip = zip_with(&["pkg/bin/ffmpeg.exe", "pkg/bin/ffprobe.exe", "pkg/bin/ffplay.exe", "pkg/bin/avcodec.dll", "pkg/lib/x.dll"]);
        extract_ffmpeg(&zip, &dir).unwrap();
        let mut found: Vec<_> = std::fs::read_dir(&dir).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
        found.sort();
        std::fs::remove_dir_all(&dir).unwrap();
        assert_eq!(found, ["avcodec.dll", "ffmpeg.exe", "ffprobe.exe"]);
    }

    #[test]
    fn rejects_a_package_without_ffprobe() {
        let dir = std::env::temp_dir().join(format!("atelier-ffmpeg-bad-{}", std::process::id()));
        let result = extract_ffmpeg(&zip_with(&["pkg/bin/ffmpeg.exe"]), &dir);
        let installed = dir.join("ffmpeg.exe").exists();
        let _ = std::fs::remove_dir_all(&dir);
        assert!(result.is_err() && !installed);
    }
}

#[cfg(test)]
mod safety_tests {
    use super::*;

    fn folder(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("atelier-safe-{tag}-{}", temp_suffix()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    // Aparte de las demás: cierra todo lo que haya en curso, también lo de otras pruebas.
    #[cfg(unix)]
    #[test]
    #[ignore]
    fn quitting_leaves_no_process_or_partial_file() {
        use std::os::unix::process::CommandExt;
        let dir = folder("exit");
        std::fs::write(dir.join("cancion.atelier-1.part"), b"a medias").unwrap();
        std::fs::write(dir.join("otra.mp3"), b"no se toca").unwrap();
        let mut child = std::process::Command::new("sleep").arg("30").process_group(0).spawn().unwrap();
        // Como al salir: las guardas siguen vivas, nadie las suelta.
        std::mem::forget(TreeGuard::new(Some(child.id())));
        std::mem::forget(TempFiles::new(dir.clone(), "cancion.atelier-1".into()));

        let started = std::time::Instant::now();
        stop_all_on_exit();

        assert!(!child.wait().unwrap().success());
        assert!(started.elapsed() < Duration::from_secs(10));
        assert!(!dir.join("cancion.atelier-1.part").exists());
        assert!(dir.join("otra.mp3").exists());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn recovery_never_deletes_a_song_that_was_already_there() {
        let dir = folder("recover");
        std::fs::write(dir.join("A - B.mp3"), b"mi version corta").unwrap();
        std::fs::write(dir.join("A - B.webm"), b"mi video").unwrap();
        recover_one(&dir, &RecoverItem { title: "A - B".into(), duration: 200 });
        let kept = (dir.join("A - B.mp3").exists(), dir.join("A - B.webm").exists());
        std::fs::remove_dir_all(&dir).unwrap();
        assert_eq!(kept, (true, true));
    }

    #[test]
    fn the_trash_keeps_old_files_for_a_week_from_when_they_were_deleted() {
        let dir = folder("trash");
        let file = dir.join(format!("{}-vieja.mp3", temp_suffix()));
        std::fs::write(&file, b"x").unwrap();
        let long_ago = std::time::SystemTime::now() - Duration::from_secs(90 * 24 * 3600);
        std::fs::File::options().write(true).open(&file).unwrap().set_modified(long_ago).unwrap();
        purge_old_trash(&dir);
        let kept = file.exists();
        std::fs::remove_dir_all(&dir).unwrap();
        assert!(kept);
    }

    // /proc/self/mem se deja abrir pero no leer: la copia falla a medio camino.
    #[test]
    #[cfg(target_os = "linux")]
    fn a_failed_move_leaves_no_half_file() {
        let dir = folder("move");
        let dest = dir.join("cancion.mp3");
        let failed = move_file_any(Path::new("/proc/self/mem"), &dest).is_err();
        let left = dest.exists();
        std::fs::remove_dir_all(&dir).unwrap();
        assert!(failed && !left);
    }

    // Recorrido completo con un yt-dlp de mentira. Cambia PATH, así que se corre
    // solo: `cargo test fake_ytdlp -- --ignored`.
    #[test]
    #[ignore]
    #[cfg(unix)]
    fn fake_ytdlp_never_leaves_or_overwrites_a_file() {
        use std::os::unix::fs::PermissionsExt;
        let bin = folder("bin");
        let script = bin.join("yt-dlp");
        // La dirección decide lo que pasa: «ok», «slow» (se cancela) o «full».
        std::fs::write(&script, r#"#!/bin/sh
for a; do [ "$a" = --version ] && { echo 2099.01.01; exit 0; }; [ "$prev" = --output ] && out=$a; prev=$a; url=$a; done
base=$(printf '%s' "$out" | sed 's/\.%(ext)s$//; s/%%/%/g')
printf partial > "$base.webm"
case $url in
  ok) printf nueva > "$base.mp3"; rm "$base.webm" ;;
  slow) printf half > "$base.mp3"; sleep 30 ;;
  full) printf half > "$base.mp3"; echo 'ERROR: No space left on device' >&2; exit 1 ;;
esac
"#).unwrap();
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
        std::env::set_var("PATH", format!("{}:{}", bin.display(), std::env::var("PATH").unwrap()));
        let dir = folder("dl");
        let list = |dir: &Path| {
            let mut n: Vec<String> = std::fs::read_dir(dir).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
            n.sort();
            n
        };
        let get = |url: &'static str, dir: PathBuf| async move {
            download_one(None, &dir, url, "0", "A - 100% B", None, "", None, "mp3").await
        };
        tauri::async_runtime::block_on(async {
            let job = tokio::spawn(get("slow", dir.clone()));
            tokio::time::sleep(Duration::from_millis(1500)).await;
            job.abort();
            let _ = job.await;
            tokio::time::sleep(Duration::from_millis(300)).await;
            assert!(list(&dir).is_empty(), "al cancelar quedó {:?}", list(&dir));

            assert!(get("full", dir.clone()).await.is_err());
            assert!(list(&dir).is_empty(), "al fallar quedó {:?}", list(&dir));

            std::fs::write(dir.join("A - 100% B.mp3"), b"mia").unwrap();
            for _ in 0..2 {
                get("ok", dir.clone()).await.unwrap().unwrap();
            }
            assert_eq!(std::fs::read(dir.join("A - 100% B.mp3")).unwrap(), b"mia");
            assert_eq!(list(&dir), ["A - 100% B (2).mp3", "A - 100% B (3).mp3", "A - 100% B.mp3"]);
        });
        std::fs::remove_dir_all(&dir).unwrap();
        std::fs::remove_dir_all(&bin).unwrap();
    }

    #[test]
    fn very_long_titles_still_fit_in_a_file_name() {
        let name = sanitize_filename(&"曲".repeat(200));
        assert!(name.len() <= 180 && !name.is_empty(), "{}", name.len());
    }
}

