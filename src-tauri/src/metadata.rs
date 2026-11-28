// ══════════════════════════════════════════════════════════════════════════
//  metadata.rs: Music Metadata Updater, motor 100% Rust
//
//  NOTA IMPORTANTE PARA ALEJO:
//  Este archivo se escribió sin poder compilarlo en el entorno donde lo
//  redacté (no hay rustc disponible ahí). Si `cargo check` tira errores,
//  pégamelos tal cual y los arreglo: casi seguro son ajustes menores de
//  nombres de métodos, no de lógica.
//
//  NUEVO (segunda ronda de auditoría: velocidad del escaneo, punto 2):
//  Tanto md_scan_folder como md_analyze_spectrum usaban un límite de
//  concurrencia fijo (12 y 4 respectivamente) sin importar la máquina. Ahora
//  ambos se calculan según los núcleos disponibles:
//  - md_scan_folder: es una tarea de I/O + parsing ligero (no satura CPU),
//    así que usar bastante más paralelismo que núcleos físicos sigue
//    ayudando (los hilos bloqueantes de spawn_blocking pasan la mayor parte
//    del tiempo esperando disco, no computando) -> cpus * 6.
//  - md_analyze_spectrum: SÍ es CPU-bound (decodificación + FFT), así que
//    ahí no tiene sentido pasarse de los núcleos físicos -> cpus.
//  Nota honesta: la otra fuente real de lentitud en el escaneo es que, para
//  cada MP3, se lee el archivo completo DOS veces (una vez con `lofty` para
//  tags/portada, otra con la crate `id3` solo para detectar la letra --
//  ver comentario junto a read_mp3_lyrics más abajo, es una limitación
//  conocida de lofty con USLT). Ese doble-parseo por archivo es inherente a
//  mantener la detección de letra correcta y no lo quité; el aumento de
//  concurrencia es lo que compensa el costo total en la práctica.
// ══════════════════════════════════════════════════════════════════════════

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

use once_cell::sync::Lazy;
use regex::{Regex, RegexBuilder};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter};
use tokio::sync::{Mutex, Semaphore};
use tokio::task::JoinSet;

use rustfft::{num_complex::Complex, FftPlanner};
use symphonia::core::audio::SampleBuffer;
use symphonia::core::codecs::{DecoderOptions, CODEC_TYPE_NULL};
use symphonia::core::formats::FormatOptions;
use symphonia::core::io::MediaSourceStream;
use symphonia::core::meta::MetadataOptions;
use symphonia::core::probe::Hint;

use lofty::config::WriteOptions;
use lofty::picture::{MimeType, Picture, PictureType};
use lofty::prelude::*;
use lofty::probe::Probe;
use lofty::tag::{ItemKey, Tag};
use lofty::tag::items::Timestamp;

// ══════════════════════════════════════════════════════════════════════════
//  TIPOS COMPARTIDOS (serializados a JSON hacia ui.js)
// ══════════════════════════════════════════════════════════════════════════

#[derive(Serialize, Clone, Default)]
pub struct SongTag {
    pub artist: Option<String>,
    pub album: Option<String>,
    pub title: Option<String>,
    pub genre: Option<String>,
    pub year: Option<String>,
    pub track: Option<String>,
    pub has_lyrics: bool,
    pub has_cover: bool,
    // NUEVO (letra sincronizada -- ver lyrics/): true si el mp3 ya tiene un
    // frame SYLT (letra con timestamp por línea). Solo se detecta/escribe
    // en mp3 -- ID3v2 es el único de los formatos soportados aquí que tiene
    // un concepto de "letra sincronizada" real (SYLT); flac/m4a/ogg no
    // tienen un equivalente estándar, así que se quedan siempre en false.
    pub has_lyrics_sync: bool,
}

#[derive(Serialize, Clone)]
pub struct SongEntry {
    pub file: String,
    pub path: String,
    pub artist: Option<String>,
    pub album: Option<String>,
    pub title: Option<String>,
    pub genre: Option<String>,
    pub genre_canonical: Option<String>,
    pub year: Option<String>,
    pub track: Option<String>,
    pub has_lyrics: bool,
    pub has_cover: bool,
    pub has_lyrics_sync: bool,
    pub size_kb: u64,
    pub bitrate_kbps: Option<u32>,
    pub quality_flag: bool,
    // NUEVO (metadata #1): se usa para filtrar candidatos de redescarga
    // por duración antes de rankearlos por bitrate: sin esto no había
    // forma de detectar que una fuente encontrada en línea no tenía nada
    // que ver con la canción real (ej. un cover de 1 minuto).
    pub duration_secs: Option<u64>,
}

#[derive(Serialize, Default)]
pub struct FieldStats {
    pub counts: HashMap<String, usize>,
    pub missing: usize,
}

#[derive(Serialize, Default)]
pub struct HaveMissing {
    pub have: usize,
    pub missing: usize,
}

#[derive(Serialize, Default)]
pub struct ScanStats {
    pub total: usize,
    pub artist: FieldStats,
    pub album: FieldStats,
    pub genre: FieldStats,
    pub year: FieldStats,
    pub lyrics: HaveMissing,
    pub cover: HaveMissing,
    pub lyrics_sync: HaveMissing,
}

#[derive(Serialize)]
pub struct ScanResult {
    pub songs: Vec<SongEntry>,
    pub stats: ScanStats,
}

#[derive(Serialize, Default, Clone)]
pub struct UpdateCounters {
    pub updated: usize,
    pub skipped: usize,
    pub error: usize,
    // RENOMBRADO (actualizador #2/#3): antes "from_cache": ese dato no le
    // servía al usuario (no distingue si algo se saltó por caché o por
    // "sin cambios"). Ahora cuenta canciones para las que SÍ se hizo una
    // búsqueda en línea pero no se encontró nada aplicable: antes esto se
    // mezclaba silenciosamente dentro de "skipped".
    pub not_found: usize,
}

#[derive(Deserialize, Default)]
pub struct CoverInput {
    pub mime: String,
    pub data: String,
}

#[derive(Deserialize, Default)]
pub struct TagUpdates {
    pub artist: Option<String>,
    pub title: Option<String>,
    pub album: Option<String>,
    pub genre: Option<String>,
    pub year: Option<String>,
    pub tracknumber: Option<String>,
    pub lyrics: Option<String>,
    // NUEVO: letra SINCRONIZADA -- (timestamp en ms, texto) por línea. Solo
    // se escribe en mp3 (frame ID3v2 SYLT, ver write_mp3_synced_lyrics) --
    // en cualquier otro formato este campo se ignora en silencio, igual
    // que ya pasa con "lyrics" para el caso mp3-especial de más abajo.
    pub lyrics_sync: Option<Vec<(u64, String)>>,
    pub cover: Option<CoverInput>,
}

#[derive(Serialize)]
pub struct CoverOutput {
    pub mime: String,
    pub data: String,
}

// ══════════════════════════════════════════════════════════════════════════
//  HELPERS DE EXTENSIÓN / RUTA
// ══════════════════════════════════════════════════════════════════════════

const EXT_SOPORTADAS: [&str; 4] = ["mp3", "flac", "m4a", "ogg"];

fn ext_of(path: &Path) -> String {
    path.extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_lowercase()
}

fn is_supported(path: &Path) -> bool {
    EXT_SOPORTADAS.contains(&ext_of(path).as_str())
}

/// Núcleos lógicos disponibles, con fallback conservador de 4 si la
/// consulta al sistema operativo falla por cualquier razón.
fn available_cpus() -> usize {
    std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4)
}

// ══════════════════════════════════════════════════════════════════════════
//  LECTURA / ESCRITURA DE TAGS (lofty)
// ══════════════════════════════════════════════════════════════════════════

fn mime_from_str(s: &str) -> MimeType {
    match s {
        "image/png" => MimeType::Png,
        "image/jpeg" | "image/jpg" => MimeType::Jpeg,
        "image/gif" => MimeType::Gif,
        "image/bmp" => MimeType::Bmp,
        "image/tiff" => MimeType::Tiff,
        other => MimeType::Unknown(other.to_string()),
    }
}

fn mime_to_str(m: &MimeType) -> String {
    match m {
        MimeType::Png => "image/png".to_string(),
        MimeType::Jpeg => "image/jpeg".to_string(),
        MimeType::Gif => "image/gif".to_string(),
        MimeType::Bmp => "image/bmp".to_string(),
        MimeType::Tiff => "image/tiff".to_string(),
        MimeType::Unknown(s) if !s.trim().is_empty() => s.clone(),
        _ => "image/jpeg".to_string(),
    }
}

fn sniff_image_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.len() < 12 { return None; }
    if bytes[0] == 0xFF && bytes[1] == 0xD8 && bytes[2] == 0xFF { return Some("image/jpeg"); }
    if bytes[0] == 0x89 && &bytes[1..4] == b"PNG" { return Some("image/png"); }
    if &bytes[0..3] == b"GIF" { return Some("image/gif"); }
    if &bytes[0..4] == b"RIFF" && bytes.len() > 12 && &bytes[8..12] == b"WEBP" { return Some("image/webp"); }
    if bytes[0] == 0x42 && bytes[1] == 0x4D { return Some("image/bmp"); }
    None
}

fn read_song_tag(path: &Path) -> SongTag {
    let tagged_file = match Probe::open(path).and_then(|p| p.read()) {
        Ok(f) => f,
        Err(_) => return SongTag::default(),
    };
    let tag = match tagged_file.primary_tag().or_else(|| tagged_file.first_tag()) {
        Some(t) => t,
        None => return SongTag::default(),
    };
    let mut song_tag = tag_to_song_tag(tag);
    if ext_of(path) == "mp3" {
        let lyrics = read_mp3_lyrics(path);
        song_tag.has_lyrics = lyrics.map(|s| !s.trim().is_empty()).unwrap_or(false);
        song_tag.has_lyrics_sync = read_mp3_has_synced_lyrics(path);
    }
    song_tag
}

const STANDARD_BITRATES: [u32; 9] = [64, 96, 112, 128, 160, 192, 224, 256, 320];

fn bitrate_is_standard(b: u32) -> bool {
    STANDARD_BITRATES.iter().any(|&s| (b as i32 - s as i32).abs() <= 4)
}

fn read_song_full(path: &Path) -> (SongTag, Option<u32>, Option<u64>) {
    let tagged_file = match Probe::open(path).and_then(|p| p.read()) {
        Ok(f) => f,
        Err(_) => return (SongTag::default(), None, None),
    };
    let props = tagged_file.properties();
    let bitrate = props.audio_bitrate();
    let duration_secs = Some(props.duration().as_secs());
    let tag = match tagged_file.primary_tag().or_else(|| tagged_file.first_tag()) {
        Some(t) => t,
        None => return (SongTag::default(), bitrate, duration_secs),
    };
    let mut song_tag = tag_to_song_tag(tag);
    if ext_of(path) == "mp3" {
        let lyrics = read_mp3_lyrics(path);
        song_tag.has_lyrics = lyrics.map(|s| !s.trim().is_empty()).unwrap_or(false);
        song_tag.has_lyrics_sync = read_mp3_has_synced_lyrics(path);
    }
    (song_tag, bitrate, duration_secs)
}

fn find_lyrics(tag: &Tag) -> Option<String> {
    tag.get_string(ItemKey::Lyrics)
        .map(|s| s.to_string())
        .filter(|s| !s.trim().is_empty())
}

fn read_mp3_lyrics(path: &Path) -> Option<String> {
    let tag = id3::partial_tag_ok(id3::Tag::read_from_path(path)).ok()?;
    let found = tag
        .lyrics()
        .map(|l| l.text.clone())
        .find(|t| !t.trim().is_empty());
    found
}

/// Aplica una edición a un archivo del usuario sin tocarlo hasta que termine
/// bien: copia a un temporal junto al original, edita el temporal y recién
/// entonces lo renombra encima. Si la edición falla o entra en pánico, el
/// original queda intacto. Respeta los enlaces simbólicos (edita el destino).
fn atomic_edit<F>(path: &Path, edit: F) -> Result<(), String>
where
    F: FnOnce(&Path) -> Result<(), String>,
{
    let real = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let ext = real.extension().and_then(|e| e.to_str()).unwrap_or("mp3").to_string();
    let tmp = real.with_extension(format!("atelier-tmp.{ext}"));
    std::fs::copy(&real, &tmp)
        .map_err(|e| format!("No se pudo preparar la escritura de {}: {e}", path.display()))?;
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| edit(&tmp)));
    let outcome: Result<(), String> = match result {
        Ok(r) => r,
        Err(payload) => {
            let msg = payload
                .downcast_ref::<&str>().map(|s| s.to_string())
                .or_else(|| payload.downcast_ref::<String>().cloned())
                .unwrap_or_else(|| "panic desconocido".to_string());
            Err(format!("La librería de tags falló internamente escribiendo {} ({msg})", path.display()))
        }
    };
    if outcome.is_ok() {
        if let Err(e) = std::fs::rename(&tmp, &real) {
            let _ = std::fs::remove_file(&tmp);
            return Err(format!("No se pudo reemplazar {} con la versión nueva: {e}", path.display()));
        }
    } else {
        let _ = std::fs::remove_file(&tmp);
    }
    outcome
}

fn write_mp3_lyrics(path: &Path, value: &str) -> Result<(), String> {
    use id3::TagLike;
    // FIX (ver el comentario grande junto a write_mp3_tags -- partial_tag_ok):
    // un tag parcialmente corrupto (un solo frame raro en medio de otros
    // válidos) antes tiraba abajo la lectura ENTERA -- esto usa lo que se
    // haya podido rescatar en vez de rendirse.
    let mut tag = match id3::partial_tag_ok(id3::Tag::read_from_path(path)) {
        Ok(t) => t,
        Err(id3::Error { kind: id3::ErrorKind::NoTag, .. }) => id3::Tag::new(),
        Err(e) => return Err(format!("No se pudo leer ID3v2 de {}: {e}", path.display())),
    };
    tag.remove_all_lyrics();
    if !value.trim().is_empty() {
        tag.add_frame(id3::frame::Lyrics {
            lang: "und".to_string(),
            description: String::new(),
            text: value.to_string(),
        });
    }
    atomic_edit(path, |p| {
        tag.write_to_path(p, id3::Version::Id3v24)
            .map_err(|e| format!("No se pudo guardar letra ID3v2 en {}: {e}", path.display()))
    })
}

// NUEVO (letra sincronizada -- "Actualizar" ahora también la busca/guarda,
// ver process_file/md_update_single más abajo). El frame ID3v2 pensado
// exactamente para esto es SYLT (SYnchronised LyrTics) -- a diferencia de
// USLT (letra plana, ver read/write_mp3_lyrics arriba), SYLT guarda una
// lista de (timestamp, texto) por línea. Solo existe en ID3v2, así que
// esto es 100% exclusivo de mp3 -- flac/m4a/ogg no tienen un frame
// equivalente estandarizado.
// FIX (bug reportado -- "cada vez que le doy a buscar metadata, le vuelve a
// poner la letra sincronizada a cientos de canciones"): el frame SYLT no
// tiene ningún ItemKey equivalente en el modelo genérico de lofty (ver
// ItemKey en la crate lofty -- solo existen Lyrics/UnsyncLyrics, nada para
// letra CON timestamp). Guardar el tag vía ese modelo genérico (como hacía
// antes write_song_tags, sin distinguir mp3 de otros formatos) lo pisaba en
// silencio con un ID3v2 que NO lo tiene, sin importar que el archivo ya lo
// tuviera -- cualquier guardado que tocara SOLO otro campo (género, año,
// portada...) borraba la sincronía que ya estaba, dejando needs_lyrics_sync
// en true la próxima vez, así que "buscar metadata" la volvía a buscar y
// reescribir sí o sí en la corrida siguiente. Ver write_mp3_tags (más
// abajo) para la solución de fondo -- mp3 ya no pasa por lofty para nada.
// FIX DE FONDO #4 (bug reportado -- "sigue actualizando la letra sincronizada
// cada vez" + "actualizó 574 canciones pero el escáner ve 11"): la causa real
// NO estaba en esta app -- estaba en Sonora (la app hermana que reproduce la
// música), que corría al mismo tiempo. Sonora trata el .lrc como la ÚNICA
// fuente de verdad de sincronía apenas existe uno -- y por diseño (ver
// strip_embedded_synced_lyrics/load_local_lyrics en sonora/src-tauri/src/
// lyrics/mod.rs) BORRA el frame SYLT embebido de CUALQUIER mp3 que ya tenga
// un .lrc al lado, cada vez que lo toca (no es una migración de una sola vez:
// pasa en cada lectura de letra, para que .lrc y SYLT nunca puedan
// desincronizarse entre sí). Esta app YA escribe el .lrc junto con el SYLT al
// encontrar sincronía real (ver write_mp3_tags) -- pero como esta función
// solo miraba el SYLT, en cuanto Sonora (corriendo en paralelo, indexando la
// biblioteca) le tocaba el turno a una canción y le sacaba el SYLT, esta app
// volvía a verla como "sin sincronía" y la volvía a buscar y escribir en la
// próxima corrida -- para siempre, sin que ninguna de las dos apps hiciera
// nada "mal" por separado. La solución: un .lrc real al lado del archivo
// cuenta EXACTAMENTE igual que un SYLT embebido -- es la misma sincronía,
// solo que Sonora prefirió guardarla afuera. Mismo criterio que ya usa
// write_song_tags para flac/m4a/ogg (que nunca tuvieron SYLT para empezar).
fn has_valid_lrc_sidecar(audio_path: &Path) -> bool {
    let lrc_path = audio_path.with_extension("lrc");
    match std::fs::read_to_string(&lrc_path) {
        Ok(text) => text.lines().any(|l| !l.trim().is_empty()),
        Err(_) => false,
    }
}

fn read_mp3_has_synced_lyrics(path: &Path) -> bool {
    let has_sylt = id3::partial_tag_ok(id3::Tag::read_from_path(path))
        .map(|t| t.synchronised_lyrics().next().is_some())
        .unwrap_or(false);
    has_sylt || has_valid_lrc_sidecar(path)
}

fn write_mp3_synced_lyrics(path: &Path, lines: &[(u64, String)]) -> Result<(), String> {
    use id3::TagLike;
    let mut tag = match id3::partial_tag_ok(id3::Tag::read_from_path(path)) {
        Ok(t) => t,
        Err(id3::Error { kind: id3::ErrorKind::NoTag, .. }) => id3::Tag::new(),
        Err(e) => return Err(format!("No se pudo leer ID3v2 de {}: {e}", path.display())),
    };
    tag.remove_all_synchronised_lyrics();
    if !lines.is_empty() {
        let content: Vec<(u32, String)> = lines
            .iter()
            .map(|(ms, text)| (u32::try_from(*ms).unwrap_or(u32::MAX), text.clone()))
            .collect();
        tag.add_frame(id3::frame::SynchronisedLyrics {
            lang: "und".to_string(),
            timestamp_format: id3::frame::TimestampFormat::Ms,
            content_type: id3::frame::SynchronisedLyricsType::Lyrics,
            description: String::new(),
            content,
        });
    }
    atomic_edit(path, |p| {
        tag.write_to_path(p, id3::Version::Id3v24)
            .map_err(|e| format!("No se pudo guardar letra sincronizada ID3v2 en {}: {e}", path.display()))
    })
}

fn format_lrc_timestamp(ms: u64) -> String {
    let mm = ms / 60_000;
    let ss = (ms % 60_000) / 1000;
    let cs = (ms % 1000) / 10;
    format!("{mm:02}:{ss:02}.{cs:02}")
}

/// Escribe/pisa el .lrc real al lado del archivo de audio (mismo nombre,
/// extensión .lrc): ver el comentario grande junto a donde se llama, en
/// write_song_tags, sobre por qué esto es lo que unifica la sincronía
/// entre Atelier y Sonora (y cualquier otro reproductor que respete
/// el estándar).
fn write_lrc_sidecar(audio_path: &Path, lines: &[(u64, String)]) -> Result<(), String> {
    if lines.is_empty() {
        return Ok(());
    }
    let lrc_path = audio_path.with_extension("lrc");
    let text = lines
        .iter()
        .map(|(ms, text)| format!("[{}]{text}", format_lrc_timestamp(*ms)))
        .collect::<Vec<_>>()
        .join("\n");
    std::fs::write(&lrc_path, text)
        .map_err(|e| format!("No se pudo guardar {}: {e}", lrc_path.display()))
}

fn tag_to_song_tag(tag: &Tag) -> SongTag {
    let lyrics = find_lyrics(tag);
    SongTag {
        artist: tag.artist().map(|c| c.to_string()).filter(|s| !s.is_empty()),
        album: tag.album().map(|c| c.to_string()).filter(|s| !s.is_empty()),
        title: tag.title().map(|c| c.to_string()).filter(|s| !s.is_empty()),
        genre: tag.genre().map(|c| c.to_string()).filter(|s| !s.is_empty()),
        year: tag.date().map(|ts| ts.year.to_string()),
        track: tag.track().map(|t| t.to_string()),
        has_lyrics: lyrics.map(|s| !s.trim().is_empty()).unwrap_or(false),
        has_cover: !tag.pictures().is_empty(),
        // Se completa aparte para mp3 (ver read_song_tag/read_song_full) --
        // lofty no expone SYLT, así que aquí siempre arranca en false.
        has_lyrics_sync: false,
    }
}

// pub(crate) (antes privada): downloader.rs la reutiliza para dejar
// artista/título/portada ya escritos apenas termina una descarga, en vez de
// que el usuario tenga que pasar por Music Metadata Updater para tener algo
// básico en las etiquetas (ver embed_basic_tags en downloader.rs).
// FIX DE FONDO (bug reportado -- "cada vez que le doy a buscar metadata, le
// vuelve a poner la letra sincronizada a cientos de canciones" + "es la
// primera vez que metadata muestra errores" + "puede que haya corrompido
// algún archivo"): una primera versión de este fix leía el SYLT existente
// ANTES del guardado de lofty y lo reescribía DESPUÉS con la crate id3 --
// funcionaba, pero significaba que dos libretas de tags distintas escribían
// el mismo archivo mp3 una atrás de la otra en la misma pasada, lo que abre
// la puerta a que la segunda escritura (id3, en el hueco de padding del
// archivo -- ver su propia documentación) choque con lo que la primera
// (lofty, reescritura completa) recién dejó, sobre todo en archivos con un
// tag ID3v2 ya inusual. La solución de fondo es no usar dos libretas para
// el mismo archivo: para mp3 (el único formato con este problema --
// SYLT es pura ID3v2, sin equivalente en flac/m4a/ogg), TODO el tag se lee,
// modifica y escribe con la crate id3 en una sola pasada -- una sola
// lectura, una sola escritura, y cualquier frame que esta función no
// toque (SYLT incluido, si no llegó sincronía nueva esta vez) queda tal
// cual estaba, porque nunca se lo tocó. lofty se sigue usando tal cual
// para flac/m4a/ogg, donde el problema de origen no existe.
// FIX (bug reportado -- "sigue dando errores diciendo que no puede escribir
// el tag"): los 3 call sites de write_song_tags en el flujo de búsqueda
// masiva descartaban el error de verdad y mostraban siempre el mismo
// "No se pudo escribir el tag" genérico -- útil para saber que algo falló,
// inútil para saber QUÉ. Esto extrae el mensaje real (el que ya arma
// write_mp3_tags/write_song_tags con el motivo puntual) para que el
// usuario -- y cualquiera mirando el log después -- pueda ver la causa de
// verdad en vez de tener que adivinarla a ciegas.
fn describe_write_failure(res: &Result<Result<(), String>, tokio::task::JoinError>) -> String {
    match res {
        Ok(Err(msg)) => msg.clone(),
        Err(e) => format!("Error interno procesando el archivo: {e}"),
        Ok(Ok(())) => "Error desconocido".to_string(), // no debería llegar aquí -- ver los call sites
    }
}

pub(crate) fn write_song_tags(path: &Path, updates: &TagUpdates) -> Result<(), String> {
    if ext_of(path) == "mp3" {
        return write_mp3_tags(path, updates);
    }

    let mut tagged_file = Probe::open(path)
        .map_err(|e| format!("No se pudo abrir {}: {e}", path.display()))?
        .read()
        .map_err(|e| format!("No se pudo leer {}: {e}", path.display()))?;

    if tagged_file.primary_tag().is_none() {
        let tag_type = tagged_file.primary_tag_type();
        tagged_file.insert_tag(Tag::new(tag_type));
    }
    let tag = tagged_file
        .primary_tag_mut()
        .ok_or_else(|| "No se pudo obtener/crear el tag primario".to_string())?;

    if let Some(v) = &updates.artist {
        if v.trim().is_empty() { tag.remove_artist(); } else { tag.set_artist(v.clone()); }
    }
    if let Some(v) = &updates.title {
        if v.trim().is_empty() { tag.remove_title(); } else { tag.set_title(v.clone()); }
    }
    if let Some(v) = &updates.album {
        if v.trim().is_empty() { tag.remove_album(); } else { tag.set_album(v.clone()); }
    }
    if let Some(v) = &updates.genre {
        if v.trim().is_empty() { tag.remove_genre(); } else { tag.set_genre(v.clone()); }
    }
    if let Some(v) = &updates.year {
        if v.trim().is_empty() {
            tag.remove_date();
        } else if let Some(y) = parse_leading_number(v) {
            tag.set_date(Timestamp {
                year: y as u16,
                month: None, day: None, hour: None, minute: None, second: None,
            });
        }
    }
    if let Some(v) = &updates.tracknumber {
        if v.trim().is_empty() {
            tag.remove_track();
        } else if let Some(t) = parse_leading_number(v) {
            tag.set_track(t);
        }
    }
    if let Some(v) = &updates.lyrics {
        if v.trim().is_empty() {
            tag.remove_key(ItemKey::Lyrics);
        } else {
            tag.insert_text(ItemKey::Lyrics, v.clone());
        }
    }
    if let Some(cover) = &updates.cover {
        use base64::Engine as _;
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(&cover.data)
            .map_err(|e| format!("Portada inválida (base64): {e}"))?;
        if let Some(idx) = tag
            .pictures()
            .iter()
            .position(|p| p.pic_type() == PictureType::CoverFront)
        {
            tag.remove_picture(idx);
        }
        let pic = Picture::unchecked(bytes)
            .pic_type(PictureType::CoverFront)
            .mime_type(mime_from_str(&cover.mime))
            .build();
        tag.push_picture(pic);
    }

    atomic_edit(path, |p| {
        tag.save_to_path(p, WriteOptions::default())
            .map_err(|e| format!("No se pudo guardar {}: {e}", path.display()))
    })?;

    // Unificación de letras (pedido del usuario, del lado de Sonora: la
    // app hermana que reproduce la música): la letra sincronizada de
    // flac/m4a/ogg (que ni tienen un SYLT equivalente) solo puede vivir en
    // el .lrc al lado del archivo -- el estándar real que sí entienden
    // foobar2000, MusicBee, Poweramp, Sonora, etc.
    if let Some(lines) = &updates.lyrics_sync {
        write_lrc_sidecar(path, lines)?;
    }

    Ok(())
}

// FIX DE FONDO #2 (bug reportado -- panic real "assertion failed:
// n < 0x1000_0000" que dejó decenas de canciones sin un solo metadato):
// esa aserción vive en la crate id3, en el codificador del tamaño del tag
// -- un entero "syncsafe" de 28 bits, tope ~256MB -- y salta si el tag ya
// serializado supera ese tamaño. La versión anterior de esta función leía
// el tag ENTERO tal cual estaba (para no perder ningún frame que no
// tocáramos, SYLT incluido) y lo volvía a escribir completo -- pero eso
// significa que CUALQUIER basura ya acumulada en el archivo a lo largo de
// los años (de otras herramientas, versiones viejas de esta misma app,
// frames no estándar, lo que sea) se arrastraba sin ningún control. En
// algunos archivos reales del usuario esa basura ya pasaba los 256MB --
// lofty, antes de este cambio, la descartaba en silencio al no
// reconocerla (el mismo comportamiento que le borraba el SYLT visto desde
// el otro lado: sin querer, mantenía el tamaño a salvo).
//
// La solución de fondo: en vez de "leer todo, tocar unos campos, escribir
// todo de nuevo", esta función arma un tag DESDE CERO con SOLO los 9
// campos que esta app maneja de verdad (ver TagUpdates) -- lee el valor
// actual de cada uno para conservarlo si `updates` no lo toca (mismo
// espíritu que el fix anterior, generalizado a los 9 campos en vez de
// solo lyrics_sync), y descarta cualquier otro frame que hubiera. El
// tamaño resultante queda acotado por texto + una portada -- nunca puede
// volver a pasar ese límite por basura heredada.
//
// Además, la escritura en sí ahora es atómica (a un archivo temporal +
// rename) y atrapa un panic si vuelve a pasar uno (std::panic::catch_unwind)
// -- así, pase lo que pase adentro de la crate, el archivo REAL del
// usuario nunca queda a medio escribir.

// Header ID3v2 crudo (10 bytes: "ID3" + versión + flags + 4 bytes de
// tamaño syncsafe) leído A MANO, sin pasar por ninguna crate -- ver el
// comentario grande en write_mp3_tags sobre por qué no hay que confiar en
// que la librería lo interprete por nosotros aquí. Devuelve el tamaño
// TOTAL (header de 10 bytes + cuerpo declarado), o None si no hay un
// ID3v2 real al principio del archivo.
fn existing_id3v2_len(path: &Path) -> Option<u64> {
    use std::io::Read as _;
    let mut f = std::fs::File::open(path).ok()?;
    let mut header = [0u8; 10];
    f.read_exact(&mut header).ok()?;
    if &header[0..3] != b"ID3" {
        return None;
    }
    let s = &header[6..10];
    if s.iter().any(|b| b & 0x80 != 0) {
        return None; // no es un entero syncsafe válido -- header raro, no arriesgar
    }
    let body_size = ((s[0] as u32) << 21) | ((s[1] as u32) << 14) | ((s[2] as u32) << 7) | (s[3] as u32);
    Some(10u64 + body_size as u64)
}

fn write_mp3_tags(path: &Path, updates: &TagUpdates) -> Result<(), String> {
    use id3::TagLike;
    // FIX DE FONDO #3 (bug reportado -- "sigue actualizando la letra
    // sincronizada cada vez", con daño real confirmado: 157 canciones que
    // perdieron el AUDIO, no solo la etiqueta -- de varios MB a ~1-3KB).
    // La causa: un tag ID3v2 con el campo de tamaño ya corrompido de una
    // corrida anterior (de antes del fix del panic). Ese campo le dice a
    // CUALQUIER herramienta "el tag ocupa tantos bytes" -- si esa cifra es
    // una mentira que abarca casi todo el archivo, la próxima escritura
    // "reemplaza el tag viejo" reemplazando en los hechos el AUDIO real
    // que creía que era parte del tag. Cada escritura posterior sobre un
    // archivo así perpetúa el daño (por eso "nunca se guarda" la
    // sincronía desde afuera: el archivo ya casi no tiene audio real para
    // acompañarla). Se lee la cabecera ID3v2 de 10 bytes A MANO -- sin
    // pasar por la crate, que confía ciegamente en ese campo -- para
    // detectar la mentira ANTES de tocar nada, y cortar con un error
    // claro en vez de perpetuar el daño.
    if let Ok(meta) = std::fs::metadata(path) {
        let file_len = meta.len();
        if let Some(tag_len) = existing_id3v2_len(path) {
            let audio_remainder = file_len.saturating_sub(tag_len);
            // FIX: la primera versión de este chequeo solo miraba archivos
            // TODAVÍA grandes (file_len > 100_000) -- pero un archivo que
            // YA perdió el audio en una corrida anterior queda CHICO (unos
            // pocos KB), así que esa condición nunca se cumplía justo para
            // los archivos que más lo necesitan. Lo que importa es el
            // remanente de audio en sí, sin importar cuánto mida el
            // archivo ahora -- 2KB es menos de un segundo de audio real a
            // cualquier bitrate razonable, ninguna canción de verdad
            // termina ahí salvo que ya esté dañada.
            if audio_remainder < 2_000 {
                return Err(format!(
                    "{} ya tiene un tag ID3v2 dañado (dice ocupar {tag_len} de {file_len} bytes totales, dejando ~{audio_remainder} de audio real) -- no se va a tocar más para no perder lo poco que quede. Hay que restaurar este archivo desde otra fuente (otro dispositivo sincronizado, una copia) antes de poder actualizarle la etiqueta.",
                    path.display()
                ));
            }
        }
    }
    // NoTag (el archivo de verdad no tiene ID3v2 todavía) es el único caso
    // donde "no hay nada que conservar" es la respuesta correcta -- para
    // cualquier OTRO error de lectura (uno que ni partial_tag_ok pudo
    // rescatar) se corta aquí, en vez de seguir con una base vacía que
    // haría desaparecer artista/título/etc. de campos que esta corrida ni
    // pensaba tocar.
    let existing = match id3::partial_tag_ok(id3::Tag::read_from_path(path)) {
        Ok(t) => t,
        Err(id3::Error { kind: id3::ErrorKind::NoTag, .. }) => id3::Tag::new(),
        Err(e) => return Err(format!("No se pudo leer ID3v2 de {}: {e}", path.display())),
    };

    fn resolve_text(update: &Option<String>, current: Option<&str>) -> Option<String> {
        match update {
            Some(v) if v.trim().is_empty() => None,
            Some(v) => Some(v.clone()),
            None => current.map(|s| s.to_string()),
        }
    }

    let artist = resolve_text(&updates.artist, existing.artist());
    let title = resolve_text(&updates.title, existing.title());
    let album = resolve_text(&updates.album, existing.album());
    let genre = resolve_text(&updates.genre, existing.genre());
    let year: Option<i32> = match &updates.year {
        Some(v) if v.trim().is_empty() => None,
        Some(v) => parse_leading_number(v)
            .map(|y| y as i32)
            .or_else(|| existing.date_recorded().map(|t| t.year)),
        None => existing.date_recorded().map(|t| t.year),
    };
    let track: Option<u32> = match &updates.tracknumber {
        Some(v) if v.trim().is_empty() => None,
        Some(v) => parse_leading_number(v).or_else(|| existing.track()),
        None => existing.track(),
    };
    let lyrics_plain: Option<String> = match &updates.lyrics {
        Some(v) if v.trim().is_empty() => None,
        Some(v) => Some(v.clone()),
        None => existing.lyrics().map(|l| l.text.clone()).find(|s| !s.trim().is_empty()),
    };
    // Mismo criterio de siempre: solo se persiste si hay contenido real.
    let sync_lines: Vec<(u64, String)> = match &updates.lyrics_sync {
        Some(lines) => lines.clone(),
        None => existing
            .synchronised_lyrics()
            .next()
            .map(|sl| sl.content.iter().map(|(ms, t)| (*ms as u64, t.clone())).collect())
            .unwrap_or_default(),
    };
    let cover: Option<(String, Vec<u8>)> = match &updates.cover {
        Some(cover) => {
            use base64::Engine as _;
            let bytes = base64::engine::general_purpose::STANDARD
                .decode(&cover.data)
                .map_err(|e| format!("Portada inválida (base64): {e}"))?;
            Some((cover.mime.clone(), bytes))
        }
        None => existing
            .pictures()
            .find(|p| p.picture_type == id3::frame::PictureType::CoverFront)
            .map(|p| (p.mime_type.clone(), p.data.clone())),
    };

    let mut tag = id3::Tag::new();
    if let Some(v) = &artist { tag.set_artist(v.clone()); }
    if let Some(v) = &title { tag.set_title(v.clone()); }
    if let Some(v) = &album { tag.set_album(v.clone()); }
    if let Some(v) = &genre { tag.set_genre(v.clone()); }
    if let Some(y) = year {
        tag.set_date_recorded(id3::Timestamp { year: y, month: None, day: None, hour: None, minute: None, second: None });
    }
    if let Some(t) = track { tag.set_track(t); }
    if let Some(v) = &lyrics_plain {
        tag.add_frame(id3::frame::Lyrics { lang: "und".to_string(), description: String::new(), text: v.clone() });
    }
    if !sync_lines.is_empty() {
        let content: Vec<(u32, String)> = sync_lines
            .iter()
            .map(|(ms, text)| (u32::try_from(*ms).unwrap_or(u32::MAX), text.clone()))
            .collect();
        tag.add_frame(id3::frame::SynchronisedLyrics {
            lang: "und".to_string(),
            timestamp_format: id3::frame::TimestampFormat::Ms,
            content_type: id3::frame::SynchronisedLyricsType::Lyrics,
            description: String::new(),
            content,
        });
    }
    if let Some((mime, bytes)) = &cover {
        tag.add_frame(id3::frame::Picture {
            mime_type: mime.clone(),
            picture_type: id3::frame::PictureType::CoverFront,
            description: String::new(),
            data: bytes.clone(),
        });
    }

    write_mp3_tag_atomic(path, &tag)?;

    if let Some(lines) = &updates.lyrics_sync {
        write_lrc_sidecar(path, lines)?;
    }
    Ok(())
}

// Ver el comentario grande junto a write_mp3_tags sobre por qué esta
// escritura es a un archivo temporal + rename (nunca in-place) y por qué
// atrapa un panic en vez de dejarlo propagarse: el archivo REAL del
// usuario no se toca hasta que la escritura completa haya funcionado de
// verdad -- si algo sale mal a mitad de camino (error o panic), lo único
// que queda a medio escribir es el .tmp, nunca la canción de verdad.
fn write_mp3_tag_atomic(path: &Path, tag: &id3::Tag) -> Result<(), String> {
    let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("mp3");
    let tmp_path = path.with_extension(format!("{ext}.atelier-tmp"));
    std::fs::copy(path, &tmp_path)
        .map_err(|e| format!("No se pudo preparar la escritura de {}: {e}", path.display()))?;

    let tag_owned = tag.clone();
    let tmp_for_write = tmp_path.clone();
    let write_result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(move || {
        tag_owned.write_to_path(&tmp_for_write, id3::Version::Id3v24)
    }));

    let outcome: Result<(), String> = match write_result {
        Ok(Ok(())) => Ok(()),
        Ok(Err(e)) => Err(format!("No se pudo escribir el tag de {}: {e}", path.display())),
        Err(panic_payload) => {
            let msg = panic_payload
                .downcast_ref::<&str>()
                .map(|s| s.to_string())
                .or_else(|| panic_payload.downcast_ref::<String>().cloned())
                .unwrap_or_else(|| "panic desconocido".to_string());
            Err(format!(
                "La librería de tags falló internamente escribiendo {} ({msg})",
                path.display()
            ))
        }
    };

    if outcome.is_ok() {
        std::fs::rename(&tmp_path, path)
            .map_err(|e| format!("No se pudo reemplazar {} con la versión nueva: {e}", path.display()))?;
    } else {
        let _ = std::fs::remove_file(&tmp_path);
    }
    outcome
}

fn parse_leading_number(s: &str) -> Option<u32> {
    let digits: String = s.trim().chars().take_while(|c| c.is_ascii_digit()).collect();
    digits.parse::<u32>().ok()
}

fn get_cover_bytes(path: &Path) -> Result<Option<(String, Vec<u8>)>, String> {
    let tagged_file = Probe::open(path)
        .map_err(|e| e.to_string())?
        .read()
        .map_err(|e| e.to_string())?;
    let tag = match tagged_file.primary_tag().or_else(|| tagged_file.first_tag()) {
        Some(t) => t,
        None => return Ok(None),
    };
    let pic = tag
        .pictures()
        .iter()
        .find(|p| p.pic_type() == PictureType::CoverFront)
        .or_else(|| tag.pictures().first());
    Ok(pic.map(|p| {
        let bytes = p.data().to_vec();
        let mime = sniff_image_mime(&bytes)
            .map(|s| s.to_string())
            .unwrap_or_else(|| p.mime_type().map(mime_to_str).unwrap_or_else(|| "image/jpeg".to_string()));
        (mime, bytes)
    }))
}

fn get_lyrics_text(path: &Path) -> Result<Option<String>, String> {
    if ext_of(path) == "mp3" {
        return Ok(read_mp3_lyrics(path));
    }
    let tagged_file = Probe::open(path)
        .map_err(|e| e.to_string())?
        .read()
        .map_err(|e| e.to_string())?;
    let tag = match tagged_file.primary_tag().or_else(|| tagged_file.first_tag()) {
        Some(t) => t,
        None => return Ok(None),
    };
    Ok(find_lyrics(tag))
}

// ══════════════════════════════════════════════════════════════════════════
//  VALIDEZ DE GÉNERO / ÁLBUM / MATCH DE ARTISTA
// ══════════════════════════════════════════════════════════════════════════

fn genero_es_valido(g: Option<&str>, artist: Option<&str>) -> bool {
    match g {
        Some(g) => crate::genre_taxonomy::normalize_genre_tag(g, artist).is_some(),
        None => false,
    }
}

const ALBUM_EXCLUIR: &[&str] = &[
    "live", "en vivo", "en directo", "concert", "concierto", "tour", "gira",
    "unplugged", "acoustic", "greatest hits", "best of", "collection",
    "anthology", "karaoke", "tribute", "cover", "instrumental",
    "radio edit", "remix", "remixes", "extended", "deluxe edition",
    "anniversary", "remastered", "now that's what i call", "now!",
    "single", "ep ", "b-sides", "festival", "fest ", "live at", "live from",
    "in concert", "sesión en vivo", "sesion en vivo",
    // NUEVO (metadata #1): compilaciones genéricas / de varios artistas -
    // no tienen nada que ver con el álbum real de la canción.
    "exitos", "éxitos", "hits", "various artists", "varios artistas",
    "va - ", "sampler", "mixtape", "compilado", "recopilación", "recopilacion",
    "recopilatorio", "lo mejor de", "the very best",
    // NUEVO (punto 4): dos patrones reales que llegaron sin filtrar --
    // bandas sonoras de películas ("Original Soundtrack"/"Motion Picture",
    // que traen la canción de un artista pero el álbum es de la peli, no
    // del artista) y listas tipo "Las 101 mejores canciones de X" (variante
    // de "lo mejor de" que no usaba exactamente esas palabras).
    "soundtrack", "motion picture", "mejores canciones", "mejores temas",
];

// NUEVO (metadata #4): la blacklist de arriba nunca puede cubrir todos los
// patrones de basura posibles -- nombres de concierto con fecha y ciudad
// pegadas, listas enormes de "feat. A, B, C..." coladas en el campo de
// álbum, textos de otro sitio que no tienen nada que ver. En vez de tratar
// de enumerar cada caso, se detectan patrones ESTRUCTURALES típicos de
// esos errores (igual de espíritu al cambio de blacklist->whitelist que ya
// se hizo para género, pero aquí una whitelist cerrada no es viable porque
// los álbumes son un universo abierto).
fn looks_like_junk_album(s: &str) -> bool {
    let trimmed = s.trim();

    // Un álbum cuyo título ES literalmente un año (ej. "1989") es
    // legítimo -- se descarta ANTES de aplicar la sospecha de "año suelto"
    // de más abajo, que si no lo rechazaría por error.
    if !trimmed.is_empty() && trimmed.chars().all(|c| c.is_ascii_digit()) {
        return false;
    }

    // Los nombres de álbum reales casi nunca son este largos -- esto es lo
    // típico de una descripción de concierto/festival con fecha y ciudad
    // pegadas, o de una lista de "feat." gigantesca.
    if trimmed.chars().count() > 90 { return true; }

    let low = trimmed.to_lowercase();
    // "feat."/"ft."/"featuring" no pertenece al campo de álbum bajo ningún
    // caso legítimo -- si aparece ahí es casi siempre un error de la
    // fuente de datos (el nombre del álbum real va sin eso).
    if low.contains("feat.") || low.contains(" ft.") || low.contains("featuring") {
        return true;
    }

    // 3+ segmentos separados por coma suele ser una lista de nombres o de
    // "ciudad, país" en vez de un título de álbum real.
    if trimmed.matches(',').count() >= 2 { return true; }

    // NUEVO (metadata #1): el mismo tipo de "lista de nombres" también
    // aparece sin comas, separada por "x", "/" o "&": típico de un cartel
    // de festival ("Artista A x Artista B x Artista C").
    let lineup_seps = trimmed.matches(" x ").count()
        + trimmed.matches(" X ").count()
        + trimmed.matches(" / ").count()
        + trimmed.matches(" & ").count();
    if lineup_seps >= 2 { return true; }

    // Un año de 4 dígitos SUELTO (no entre paréntesis, que sí es normal en
    // reediciones tipo "(2019 Remaster)") sugiere una fecha de concierto
    // pegada al nombre.
    static BARE_YEAR_RE: Lazy<Regex> = Lazy::new(|| {
        Regex::new(r"(?:^|[^(\d])((?:19|20)\d{2})(?:[^)\d]|$)").expect("BARE_YEAR_RE inválido")
    });
    if BARE_YEAR_RE.is_match(trimmed) { return true; }

    // NUEVO (metadata #1): título compuesto mayormente de símbolos/decoración
    // en vez de letras o números reales: típico de metadata corrupta o de
    // adornos tipo "★•¸.•*´`*•.¸¸.•*". Un título de álbum real, aunque tenga
    // puntuación normal, siempre es mayormente alfanumérico.
    let alnum = trimmed.chars().filter(|c| c.is_alphanumeric()).count();
    let total = trimmed.chars().count();
    if total >= 3 && (alnum as f64 / total as f64) < 0.5 { return true; }

    false
}

fn album_valido(s: Option<&str>, artist: Option<&str>, title: Option<&str>) -> bool {
    let s = match s { Some(s) if !s.trim().is_empty() => s, _ => return false };
    let trimmed = s.trim();
    let low = trimmed.to_lowercase();
    if low == "single" { return true; }
    if let Some(a) = artist {
        // NUEVO (metadata #1): comparación normalizada (sin mayúsculas,
        // acentos ni puntuación) en vez de comparar el string crudo: así
        // "LA MODA" vs "La Moda!" o con espacios extra también se detectan
        // como el mismo nombre, no solo una coincidencia carácter a
        // carácter exacta.
        if norm_artist_for_match(trimmed) == norm_artist_for_match(a) { return false; }
    }
    // NUEVO (punto 4): un "álbum" cuyo nombre es (una vez sacadas
    // decoraciones tipo "(Kids Choir version)", "(Amazon original)") el
    // MISMO texto que el título de la canción no es un álbum real -- es el
    // patrón de un sencillo autotitulado que algunas fuentes devuelven como
    // si fuera "el álbum" de esa canción ("bbno$ - Check" con álbum
    // "check", o "Glue Song" con álbum "Glue Song (Kids Choir version)
    // (Amazon original)", casos reales encontrados). El dato correcto ahí
    // es "Single" (ver el fallback is_single en search_all), no repetir el
    // título como si fuera un álbum distinto.
    if let Some(t) = title {
        if title_match(t, trimmed) { return false; }
    }
    if looks_like_junk_album(trimmed) { return false; }
    !ALBUM_EXCLUIR.iter().any(|p| low.contains(p))
}

fn norm_artist_for_match(s: &str) -> String {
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
    let cleaned: String = folded
        .chars()
        .map(|c| if c.is_alphanumeric() { c } else { ' ' })
        .collect();
    cleaned.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn artist_match(a: &str, b: &str) -> bool {
    let na = norm_artist_for_match(a);
    let nb = norm_artist_for_match(b);
    if na.is_empty() || nb.is_empty() { return false; }
    if na == nb { return true; }
    let (shorter, longer) = if na.len() <= nb.len() { (&na, &nb) } else { (&nb, &na) };
    if shorter.len() >= 4 && longer.contains(shorter.as_str()) { return true; }
    false
}

// NUEVO (metadata #2): las funciones de búsqueda (mb_search, itunes_search,
// deezer_search, spotify_search, audiodb_search, discogs_search) antes solo
// comprobaban que el ARTISTA coincidiera y aceptaban el primer resultado tal
// cual -- sin verificar que fuera siquiera la MISMA CANCIÓN. Si el ranking
// de relevancia de la API devolvía otra canción del mismo artista primero
// (la más popular, por ejemplo, en vez de la buscada), el álbum/género/
// portada de una canción totalmente distinta terminaba pegado al archivo
// equivocado, en silencio -- exactamente el tipo de error que "verificar
// que la metadata es correcta" busca evitar. title_match tolera las
// diferencias típicas entre fuentes (remaster, radio edit, feat., texto
// entre paréntesis) pero rechaza canciones genuinamente distintas.
fn strip_title_decorations(s: &str) -> String {
    static PAREN_STRIP: Lazy<Regex> = Lazy::new(|| Regex::new(r"[\(\[][^\)\]]*[\)\]]").unwrap());
    let no_paren = PAREN_STRIP.replace_all(s, " ");
    match no_paren.rfind(" - ") {
        Some(i) => no_paren[..i].to_string(),
        None => no_paren.to_string(),
    }
}

fn title_match(requested: &str, candidate: &str) -> bool {
    let a = norm_artist_for_match(&strip_title_decorations(requested));
    let b = norm_artist_for_match(&strip_title_decorations(candidate));
    if a.is_empty() || b.is_empty() { return false; }
    if a == b { return true; }
    let (shorter, longer) = if a.len() <= b.len() { (&a, &b) } else { (&b, &a) };
    if shorter.len() >= 3 && longer.contains(shorter.as_str()) { return true; }
    // Tolerancia extra: superposición de palabras (al menos 60% de las
    // palabras del título más corto aparecen en el más largo) -- cubre
    // reordenamientos o separadores distintos entre fuentes.
    let words_a: std::collections::HashSet<&str> = a.split_whitespace().collect();
    let words_b: std::collections::HashSet<&str> = b.split_whitespace().collect();
    if words_a.is_empty() || words_b.is_empty() { return false; }
    let (small, big) = if words_a.len() <= words_b.len() { (&words_a, &words_b) } else { (&words_b, &words_a) };
    let overlap = small.iter().filter(|w| big.contains(*w)).count();
    (overlap as f64 / small.len() as f64) >= 0.6
}

// ══════════════════════════════════════════════════════════════════════════
//  VERIFICACIÓN DE ARTISTA Y TÍTULO (Deezer e iTunes)
// ══════════════════════════════════════════════════════════════════════════

struct CatalogHit {
    artist: String,
    title: String,
}

/// Compara el par (a, b) en los dos órdenes con lo que publica el catálogo y
/// devuelve (artista, título) en el orden correcto. Exige que título y artista
/// coincidan por completo para no invertir ni renombrar por un parecido.
fn match_catalog(a: &str, b: &str, hits: &[CatalogHit]) -> Option<(String, String)> {
    let base = |s: &str| norm_artist_for_match(&strip_title_decorations(s));
    // `ours` puede añadir colaboradores ("Artista feat. Otro").
    let same_artist = |ours: &str, hit: &str| {
        let (ours, hit) = (norm_artist_for_match(ours), norm_artist_for_match(hit));
        !hit.is_empty() && (ours == hit || ours.starts_with(&format!("{hit} ")))
    };
    let name = |artist: &str, title: &str| -> Option<(String, String)> {
        let wanted = base(title);
        if wanted.is_empty() { return None; }
        let same: Vec<&CatalogHit> = hits
            .iter()
            .filter(|h| same_artist(artist, &h.artist) && base(&h.title) == wanted)
            .collect();
        let first = same.first()?;
        // Se toma la grafía del catálogo solo donde dice exactamente lo mismo,
        // para no perder "(Live)" ni los colaboradores.
        let artist_out = if norm_artist_for_match(artist) == norm_artist_for_match(&first.artist) {
            first.artist.clone()
        } else {
            artist.to_string()
        };
        let title_out = same
            .iter()
            .find(|h| norm_artist_for_match(&h.title) == norm_artist_for_match(title))
            .map_or_else(|| title.to_string(), |h| h.title.clone());
        Some((artist_out, title_out))
    };
    name(a, b).or_else(|| name(b, a))
}

async fn catalog_json(url: &str, params: &[(&str, &str)]) -> Option<serde_json::Value> {
    let url = reqwest::Url::parse_with_params(url, params).ok()?;
    HTTP.get(url).send().await.ok()?.json().await.ok()
}

fn catalog_hits(json: Option<serde_json::Value>, list: &str, artist: &str, title: &str) -> Vec<CatalogHit> {
    let Some(items) = json.as_ref().and_then(|j| j[list].as_array()) else { return Vec::new() };
    items
        .iter()
        .filter_map(|t| {
            Some(CatalogHit {
                artist: t.pointer(artist)?.as_str()?.to_string(),
                title: t.pointer(title)?.as_str()?.to_string(),
            })
        })
        .collect()
}

/// Confirma en un catálogo musical cuál de los dos textos es el artista.
/// None si ninguno la reconoce o no responden a tiempo.
pub(crate) async fn verify_song_name(a: &str, b: &str) -> Option<(String, String)> {
    if a.trim().is_empty() || b.trim().is_empty() { return None; }
    let query = format!("{a} {}", strip_title_decorations(b));
    let lookup = async {
        let deezer = catalog_json("https://api.deezer.com/search", &[("q", &query), ("limit", "15")]).await;
        if let Some(found) = match_catalog(a, b, &catalog_hits(deezer, "data", "/artist/name", "/title")) {
            return Some(found);
        }
        let itunes = catalog_json(
            "https://itunes.apple.com/search",
            &[("term", &query), ("media", "music"), ("entity", "song"), ("limit", "15")],
        )
        .await;
        match_catalog(a, b, &catalog_hits(itunes, "results", "/artistName", "/trackName"))
    };
    tokio::time::timeout(std::time::Duration::from_secs(6), lookup).await.ok().flatten()
}

#[cfg(test)]
mod verify_tests {
    use super::{match_catalog, CatalogHit};

    fn hits() -> Vec<CatalogHit> {
        [("Daft Punk", "One More Time"), ("Eagles", "Hotel California (2013 Remaster)")]
            .iter()
            .map(|(a, t)| CatalogHit { artist: a.to_string(), title: t.to_string() })
            .collect()
    }

    fn pair(a: &str, t: &str) -> Option<(String, String)> {
        Some((a.to_string(), t.to_string()))
    }

    #[test]
    fn keeps_or_swaps_according_to_catalog() {
        assert_eq!(match_catalog("daft punk", "one more time", &hits()), pair("Daft Punk", "One More Time"));
        assert_eq!(match_catalog("One More Time", "Daft Punk", &hits()), pair("Daft Punk", "One More Time"));
        assert_eq!(match_catalog("Hotel California", "Eagles", &hits()), pair("Eagles", "Hotel California"));
    }

    #[test]
    fn keeps_versions_and_collaborators() {
        assert_eq!(
            match_catalog("Daft Punk feat. Romanthony", "One More Time (Live)", &hits()),
            pair("Daft Punk feat. Romanthony", "One More Time (Live)")
        );
    }

    #[test]
    fn rejects_partial_matches() {
        assert_eq!(match_catalog("Daft", "One More Time", &hits()), None);
        assert_eq!(match_catalog("Daft Punk", "One More", &hits()), None);
        assert_eq!(match_catalog("", "", &hits()), None);
    }
}

// ══════════════════════════════════════════════════════════════════════════
//  CACHÉ EN DISCO (.alejo_metadata_cache/cache.json + covers/<hash>.jpg)
// ══════════════════════════════════════════════════════════════════════════

#[derive(Serialize, Deserialize, Clone, Default)]
pub struct CacheEntry {
    pub artist: Option<String>,
    pub title: Option<String>,
    pub album: Option<String>,
    pub year: Option<u32>,
    pub genre: Option<String>,
    pub track: Option<u32>,
    pub cover_hash: Option<String>,
    pub lyrics: Option<String>,
    pub lyrics_ok: bool,
    // NUEVO (letra sincronizada): a diferencia de lyrics/álbum/género/año,
    // el contenido en sí NUNCA se cachea aquí -- una vez encontrada se
    // escribe directo al frame SYLT del mp3, que pasa a ser la única
    // fuente de verdad (ver has_lyrics_sync). Este flag solo evita
    // reintentar la búsqueda en cada corrida cuando YA se intentó y
    // ninguna fuente tenía sincronía real.
    //
    // FIX (bug real: "sigue sin actualizar nada" con una biblioteca que ya
    // tenía caché de antes de este campo): esto es Option<bool>, NO bool, a
    // propósito. Con bool, cualquier entrada de caché escrita ANTES de que
    // este campo existiera deserializaba con el default de bool (false) --
    // indistinguible de "se intentó de verdad y no se encontró nada real".
    // El código de amortiguación (ver process_file) leía ese false y
    // apagaba la búsqueda para SIEMPRE en cada canción ya cacheada, sin
    // haberla intentado ni una vez -- confirmado con una biblioteca real de
    // 960 canciones, las 960 con lyrics_sync_ok en false sin haberse
    // buscado. None = "todavía no se intentó" (el estado real de cualquier
    // caché viejo, y de una entrada nueva antes del primer intento);
    // Some(true)/Some(false) = "se intentó, se encontró/no se encontró".
    // Solo Some(false) debe frenar reintentos.
    #[serde(default)]
    pub lyrics_sync_ok: Option<bool>,
}

// NUEVO (velocidad de "saltar canciones ya correctas"): antes de esto, CADA
// corrida volvía a leer y parsear los tags de TODOS los archivos con
// lofty, tengan o no tengan ya todo correcto -- para una biblioteca grande
// eso es I/O + parseo real por cada canción, cada vez, aunque nada haya
// cambiado desde la corrida anterior. Ahora se guarda, por archivo, la
// fecha de modificación + tamaño en el momento en que se confirmó "está
// completo" (ver mark_file_complete) -- si en la próxima corrida el
// archivo tiene EXACTAMENTE esa misma fecha+tamaño, se salta ANTES de
// siquiera abrirlo (is_file_verified_complete), sin gastar nada de I/O. Si
// el archivo cambió (se re-tageó a mano, se reemplazó, etc.) la marca ya
// no coincide y vuelve a pasar por la verificación completa como siempre.
// FIX (bug real, segunda vuelta -- "solo 185/942 con letra sincronizada"
// tras una corrida entera): esta marca es COMPLETAMENTE aparte de
// CacheEntry/lyrics_sync_ok (vive en file_state.json, no en cache.json) y
// se revisa ANTES que nada -- si el mtime+tamaño de un archivo coincide
// con lo que ya se había marcado "completo" en una corrida anterior, la
// canción se salta de una, sin abrir el archivo, sin leer tags, sin
// siquiera llegar a los checks de needs_lyrics_sync/enabled.lyrics_sync
// más abajo. Una biblioteca que ya se había pasado por "Actualizar" antes
// de que existiera la letra sincronizada tiene esta marca puesta para
// casi todas sus canciones (mtime/tamaño no cambian solos) -- resultado:
// esas canciones nunca llegaban ni siquiera a intentarse, sin importar
// cuántas veces se corriera "Actualizar" después de agregar la función.
// `version` resuelve esto de raíz (y para cualquier campo nuevo que se
// agregue en el futuro): una marca vieja, sin este campo, deserializa con
// version=0 (default) -- como PartialEq compara TODOS los campos, ya no
// coincide con la marca actual (version=COMPLETE_MARK_VERSION) y deja de
// contar como "verificado", forzando una re-evaluación real una única vez.
const COMPLETE_MARK_VERSION: u32 = 1;

#[derive(Serialize, Deserialize, Clone, Copy, Default, PartialEq)]
struct FileCompleteMark {
    mtime_secs: u64,
    size_bytes: u64,
    #[serde(default)]
    version: u32,
}

fn file_mark(path: &Path) -> Option<FileCompleteMark> {
    let meta = std::fs::metadata(path).ok()?;
    let mtime_secs = meta
        .modified()
        .ok()?
        .duration_since(std::time::UNIX_EPOCH)
        .ok()?
        .as_secs();
    Some(FileCompleteMark { mtime_secs, size_bytes: meta.len(), version: COMPLETE_MARK_VERSION })
}

pub struct Cache {
    dir: PathBuf,
    covers_dir: PathBuf,
    file: PathBuf,
    data: HashMap<String, CacheEntry>,
    complete_file: PathBuf,
    complete: HashMap<String, FileCompleteMark>,
}

fn sha256_hex(input: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(input.as_bytes());
    format!("{:x}", hasher.finalize())
}

impl Cache {
    fn new(root: &Path) -> Self {
        let dir = root.join(".alejo_metadata_cache");
        let covers_dir = dir.join("covers");
        let file = dir.join("cache.json");
        let complete_file = dir.join("file_state.json");
        Cache { dir, covers_dir, file, data: HashMap::new(), complete_file, complete: HashMap::new() }
    }

    fn load(&mut self) -> std::io::Result<()> {
        std::fs::create_dir_all(&self.dir)?;
        std::fs::create_dir_all(&self.covers_dir)?;
        if self.file.exists() {
            if let Ok(s) = std::fs::read_to_string(&self.file) {
                if let Ok(parsed) = serde_json::from_str(&s) {
                    self.data = parsed;
                }
            }
        }
        if self.complete_file.exists() {
            if let Ok(s) = std::fs::read_to_string(&self.complete_file) {
                if let Ok(parsed) = serde_json::from_str(&s) {
                    self.complete = parsed;
                }
            }
        }
        Ok(())
    }

    fn save(&self) -> std::io::Result<()> {
        let s = serde_json::to_string(&self.data).unwrap_or_default();
        std::fs::write(&self.file, s)?;
        let s2 = serde_json::to_string(&self.complete).unwrap_or_default();
        std::fs::write(&self.complete_file, s2)
    }

    // Path completo (no artista/título -- esto es sobre el ARCHIVO en sí,
    // no sobre una búsqueda) -- ver comentario grande junto a
    // FileCompleteMark más arriba.
    fn is_file_verified_complete(&self, path: &Path) -> bool {
        let Some(mark) = file_mark(path) else { return false };
        self.complete
            .get(&path.to_string_lossy().to_string())
            .map(|m| *m == mark)
            .unwrap_or(false)
    }

    fn mark_file_complete(&mut self, path: &Path) {
        if let Some(mark) = file_mark(path) {
            self.complete.insert(path.to_string_lossy().to_string(), mark);
        }
    }

    fn key(artist: &str, title: &str) -> String {
        sha256_hex(&format!("{}|{}", artist.to_lowercase().trim(), title.to_lowercase().trim()))
    }

    fn get(&self, artist: &str, title: &str) -> Option<&CacheEntry> {
        self.data.get(&Self::key(artist, title))
    }

    fn is_complete(&self, artist: &str, title: &str) -> bool {
        match self.get(artist, title) {
            None => false,
            Some(e) => {
                if let Some(a) = &e.album {
                    if !album_valido(Some(a.as_str()), Some(artist), Some(title)) { return false; }
                }
                if let Some(g) = &e.genre {
                    if !genero_es_valido(Some(g.as_str()), Some(artist)) { return false; }
                }
                true
            }
        }
    }

    fn set(&mut self, artist: &str, title: &str, entry: CacheEntry) {
        self.data.insert(Self::key(artist, title), entry);
    }

    fn save_cover(&self, bytes: &[u8]) -> std::io::Result<String> {
        let mut hasher = Sha256::new();
        hasher.update(bytes);
        let hash = format!("{:x}", hasher.finalize())[..16].to_string();
        let p = self.covers_dir.join(format!("{hash}.jpg"));
        if !p.exists() {
            std::fs::write(&p, bytes)?;
        }
        Ok(hash)
    }

    fn load_cover(&self, hash: &str) -> Option<Vec<u8>> {
        let p = self.covers_dir.join(format!("{hash}.jpg"));
        std::fs::read(p).ok()
    }
}

// ══════════════════════════════════════════════════════════════════════════
//  BÚSQUEDA ONLINE (MusicBrainz, iTunes, TheAudioDB, Discogs, Last.fm, letras)
// ══════════════════════════════════════════════════════════════════════════

#[derive(Clone, Default)]
struct ApiKeys {
    discogs_token: String,
    lastfm_key: String,
    spotify_token: String,
}

pub(crate) static HTTP: Lazy<reqwest::Client> = Lazy::new(|| {
    reqwest::Client::builder()
        .user_agent("Atelier-MetadataUpdater/1.0 (aplicacion de escritorio local)")
        .timeout(std::time::Duration::from_secs(15))
        .build()
        .expect("no se pudo construir el cliente HTTP")
});

#[derive(Default, Clone)]
struct OnlineInfo {
    album: Option<String>,
    year: Option<u32>,
    genre: Option<String>,
    track: Option<u32>,
    cover_url: Option<String>,
    mb_release_id: Option<String>,
    is_single: bool,
}

fn looks_like_image(bytes: &[u8]) -> bool {
    if bytes.len() < 12 { return false; }
    (bytes[0] == 0xFF && bytes[1] == 0xD8 && bytes[2] == 0xFF)
        || (bytes[0] == 0x89 && bytes[1] == 0x50 && bytes[2] == 0x4E && bytes[3] == 0x47)
        || (&bytes[0..4] == b"RIFF" && bytes.len() > 12 && &bytes[8..12] == b"WEBP")
        || (&bytes[0..3] == b"GIF")
}

async fn fetch_cover_url(url: &str) -> Option<Vec<u8>> {
    let resp = HTTP.get(url).send().await.ok()?;
    if !resp.status().is_success() { return None; }
    let bytes = resp.bytes().await.ok()?.to_vec();
    if bytes.len() > 1000 && looks_like_image(&bytes) { Some(bytes) } else { None }
}

async fn fetch_cover_mb(release_id: &str) -> Option<Vec<u8>> {
    let url = format!("https://coverartarchive.org/release/{release_id}/front");
    fetch_cover_url(&url).await
}

async fn mb_genre(recording_id: &str, artist: &str) -> Option<String> {
    let url = format!(
        "https://musicbrainz.org/ws/2/recording/{recording_id}?inc=genres+tags&fmt=json"
    );
    let json: serde_json::Value = HTTP.get(&url).send().await.ok()?.json().await.ok()?;
    let mut cand: Vec<(String, i64)> = Vec::new();
    for arr_key in ["genres", "tags"] {
        if let Some(arr) = json.get(arr_key).and_then(|v| v.as_array()) {
            for item in arr {
                let name = item.get("name")?.as_str()?.to_string();
                let count = item.get("count").and_then(|c| c.as_i64()).unwrap_or(0);
                cand.push((name, count));
            }
        }
    }
    cand.sort_by(|a, b| b.1.cmp(&a.1));
    for (name, _) in cand {
        if let Some(gn) = crate::genre_taxonomy::normalize_genre_tag(&name, Some(artist)) {
            return Some(gn);
        }
    }
    None
}

async fn mb_release_is_single(release_id: &str) -> bool {
    if release_id.is_empty() { return false; }
    let url = format!("https://musicbrainz.org/ws/2/release/{release_id}?inc=release-groups&fmt=json");
    let json: serde_json::Value = match HTTP.get(&url).send().await {
        Ok(r) => match r.json().await { Ok(j) => j, Err(_) => return false },
        Err(_) => return false,
    };
    json.get("release-group")
        .and_then(|rg| rg.get("primary-type"))
        .and_then(|v| v.as_str())
        .map(|s| s.eq_ignore_ascii_case("single"))
        .unwrap_or(false)
}

async fn mb_search(artist: &str, title: &str) -> OnlineInfo {
    let query = format!("artist:\"{artist}\" AND recording:\"{title}\"");
    let url = match reqwest::Url::parse_with_params(
        "https://musicbrainz.org/ws/2/recording/",
        &[("query", query.as_str()), ("fmt", "json"), ("limit", "5")],
    ) {
        Ok(u) => u,
        Err(_) => return OnlineInfo::default(),
    };
    let json: serde_json::Value = match HTTP.get(url).send().await {
        Ok(r) => match r.json().await { Ok(j) => j, Err(_) => return OnlineInfo::default() },
        Err(_) => return OnlineInfo::default(),
    };
    let recordings = match json.get("recordings").and_then(|v| v.as_array()) {
        Some(r) => r,
        None => return OnlineInfo::default(),
    };
    for rec in recordings {
        let rec_artist = rec
            .get("artist-credit")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|ac| {
                        ac.get("name")
                            .and_then(|n| n.as_str())
                            .or_else(|| ac.get("artist").and_then(|a| a.get("name")).and_then(|n| n.as_str()))
                    })
                    .collect::<Vec<_>>()
                    .join(" ")
            })
            .unwrap_or_default();
        if !artist_match(artist, &rec_artist) { continue; }
        let rec_title = rec.get("title").and_then(|v| v.as_str()).unwrap_or("");
        if !title_match(title, rec_title) { continue; }

        let rec_id = rec.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
        if let Some(releases) = rec.get("releases").and_then(|v| v.as_array()) {
            for rel in releases {
                let rel_title = rel.get("title").and_then(|v| v.as_str()).unwrap_or("");
                if !album_valido(Some(rel_title), Some(artist), Some(title)) { continue; }
                let release_id = rel.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
                let date = rel.get("date").and_then(|v| v.as_str()).unwrap_or("");
                let year = date.get(0..4).and_then(|y| y.parse::<u32>().ok());

                let mut track = None;
                if let Some(media) = rel.get("media").and_then(|v| v.as_array()) {
                    for med in media {
                        if let Some(tracks) = med.get("tracks").and_then(|v| v.as_array()) {
                            for tr in tracks {
                                let tr_rec_id = tr
                                    .get("recording")
                                    .and_then(|r| r.get("id"))
                                    .and_then(|v| v.as_str());
                                if tr_rec_id == Some(rec_id.as_str()) {
                                    track = tr.get("number").and_then(|v| v.as_str()).and_then(|s| s.parse::<u32>().ok());
                                }
                            }
                        }
                    }
                }

                let genre = mb_genre(&rec_id, artist).await;
                let is_single = mb_release_is_single(&release_id).await;
                return OnlineInfo {
                    album: Some(rel_title.to_string()),
                    year,
                    genre,
                    track,
                    cover_url: None,
                    mb_release_id: Some(release_id),
                    is_single,
                };
            }
        }
    }
    OnlineInfo::default()
}

// NUEVO (metadata #3): "clic derecho en un valor -> abrir el sitio ya
// ubicado en esa canción específica" en vez de una lista de resultados de
// búsqueda genérica (que era lo que pasaba antes, y en la que había que
// adivinar cuál resultado era el correcto). Reutiliza la misma búsqueda de
// recordings que ya hace mb_search, pero en vez de aplicarles todas las
// reglas de validación de álbum/género, simplemente devuelve las URLs
// directas del primer recording cuyo artista coincide, y de su primer
// release asociado -- así el usuario cae directo en la página de
// MusicBrainz de ESA canción (con género/tags) y de ESE álbum (con año),
// sin tener que buscar a mano en una lista.
#[derive(Serialize)]
pub struct MbLookup {
    pub recording_url: Option<String>,
    pub release_url: Option<String>,
}

async fn mb_search_recordings(query: &str) -> Vec<serde_json::Value> {
    let url = match reqwest::Url::parse_with_params(
        "https://musicbrainz.org/ws/2/recording/",
        &[("query", query), ("fmt", "json"), ("limit", "8")],
    ) { Ok(u) => u, Err(_) => return Vec::new() };
    let json: serde_json::Value = match HTTP.get(url).send().await {
        Ok(r) => match r.json().await { Ok(j) => j, Err(_) => return Vec::new() },
        Err(_) => return Vec::new(),
    };
    json.get("recordings").and_then(|v| v.as_array()).cloned().unwrap_or_default()
}

#[tauri::command]
pub async fn mb_lookup_urls(artist: String, title: String) -> Result<MbLookup, String> {
    // FIX (punto 3): la query original usaba frase exacta entre comillas
    // (artist:"X" AND recording:"Y"), que en la sintaxis Lucene de
    // MusicBrainz exige coincidencia bastante literal -- cualquier
    // variación menor entre el tag y como MusicBrainz tiene catalogada la
    // canción hacía fallar la búsqueda entera, aunque la canción sí
    // existiera ahí. Si la query estricta no encuentra nada, se reintenta
    // una vez con términos sueltos (sin comillas ni AND), más tolerante,
    // antes de rendirse.
    let strict_query = format!("artist:\"{artist}\" AND recording:\"{title}\"");
    let mut recordings = mb_search_recordings(&strict_query).await;
    if recordings.is_empty() {
        let loose_query = format!("{artist} {title}");
        recordings = mb_search_recordings(&loose_query).await;
    }

    for rec in &recordings {
        let rec_artist = rec.get("artist-credit").and_then(|v| v.as_array()).map(|arr| {
            arr.iter()
                .filter_map(|ac| {
                    ac.get("name").and_then(|n| n.as_str())
                        .or_else(|| ac.get("artist").and_then(|a| a.get("name")).and_then(|n| n.as_str()))
                })
                .collect::<Vec<_>>().join(" ")
        }).unwrap_or_default();
        if !artist_match(&artist, &rec_artist) { continue; }

        let rec_title = rec.get("title").and_then(|v| v.as_str()).unwrap_or("");
        if !title_match(&title, rec_title) { continue; }

        let rec_id = rec.get("id").and_then(|v| v.as_str()).unwrap_or("");
        let recording_url = if rec_id.is_empty() {
            None
        } else {
            Some(format!("https://musicbrainz.org/recording/{rec_id}"))
        };

        let release_url = rec.get("releases").and_then(|v| v.as_array())
            .and_then(|rels| rels.first())
            .and_then(|rel| rel.get("id"))
            .and_then(|v| v.as_str())
            .map(|id| format!("https://musicbrainz.org/release/{id}"));

        return Ok(MbLookup { recording_url, release_url });
    }
    Ok(MbLookup { recording_url: None, release_url: None })
}

// ══════════════════════════════════════════════════════════════════════════
//  BUSCADOR DE PÁGINA EXTERNA (escáner: clic derecho en cualquier metadato)
// ══════════════════════════════════════════════════════════════════════════
// NUEVO (reconstrucción completa del sistema de mini-ventanas): antes había
// un solo sitio fijo por tipo de dato (MusicBrainz para todo, una búsqueda
// de Google para letra) que se abría a ciegas, sin comprobar si en verdad
// tenía algo de ESTA canción. Ahora cada tipo de dato tiene una cadena de
// fuentes candidatas, ordenadas de MENOS a MÁS publicidad, y cada una se
// consulta de verdad (nunca se abre "a ciegas") antes de decidir usarla: si
// no hay coincidencia de artista/título ahí, se prueba la siguiente, y solo
// si ninguna de la cadena tiene nada se avisa al usuario en vez de abrir
// una página vacía o de la canción equivocada.
#[derive(Serialize)]
pub struct SourceLink {
    pub url: String,
    pub source: String,
}

// DuckDuckGo no tiene API oficial gratuita, pero su endpoint /html/ (el que
// usa cuando JavaScript está desactivado) es simple HTML del lado del
// servidor pensado justamente para poder leerse sin ejecutar nada -- lo
// usan muchísimas herramientas de scraping por ser estable y no bloquear
// bots agresivamente (a diferencia de, por ejemplo, azlyrics.com, que sí
// bloquea este tipo de acceso automatizado por completo). Ojo: probado en
// vivo, DuckDuckGo NO devuelve "sin resultados" para una búsqueda sin
// coincidencias reales -- en su lugar muestra resultados "relacionados" de
// cualquier cosa. Por eso el resultado siempre se valida con
// artist_match/title_match antes de aceptarlo; si no matchea, se trata
// exactamente igual que "esta fuente no tiene nada".
static DDG_RESULT_RE: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r#"(?s)class="result__a"[^>]*href="([^"]*)"[^>]*>(.*?)</a>"#).unwrap()
});

fn strip_html_tags(s: &str) -> String {
    static TAG_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"<[^>]+>").unwrap());
    TAG_RE
        .replace_all(s, "")
        .replace("&amp;", "&")
        .replace("&#x27;", "'")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .trim()
        .to_string()
}

// Los links de resultado de /html/ pasan por un redirector propio
// ("//duckduckgo.com/l/?uddg=<url-real-codificada>&..."), no son la URL
// real directamente -- hay que decodificar el parámetro "uddg".
fn extract_ddg_target(href: &str) -> Option<String> {
    let full = if href.starts_with("//") {
        format!("https:{href}")
    } else if href.starts_with('/') {
        format!("https://duckduckgo.com{href}")
    } else {
        href.to_string()
    };
    let u = reqwest::Url::parse(&full).ok()?;
    u.query_pairs().find(|(k, _)| k == "uddg").map(|(_, v)| v.into_owned())
}

async fn ddg_first_result(query: &str) -> Option<(String, String)> {
    let url = reqwest::Url::parse_with_params("https://html.duckduckgo.com/html/", &[("q", query)]).ok()?;
    let html = HTTP.get(url).send().await.ok()?.text().await.ok()?;
    let caps = DDG_RESULT_RE.captures(&html)?;
    let href = caps.get(1)?.as_str();
    let title = strip_html_tags(caps.get(2)?.as_str());
    let target = extract_ddg_target(href)?;
    Some((title, target))
}

// -- Letra --------------------------------------------------------------
// 1) Genius: reutiliza el mismo endpoint de búsqueda ya probado en
//    fetch_lyrics_genius (ver más abajo), pero solo para resolver la URL de
//    la página, sin scrapear el texto de la letra.
// 2) Letras.com: catálogo enorme para música en español/latina (que es la
//    mayoría de lo que pasa por este scanner), publicidad moderada,
//    resuelto vía búsqueda en DuckDuckGo acotada al sitio y verificada.
async fn find_genius_url(artist: &str, title: &str) -> Option<String> {
    let q = format!("{artist} {title}");
    let url = reqwest::Url::parse_with_params("https://genius.com/api/search/song", &[("q", q.as_str())]).ok()?;
    let json: serde_json::Value = HTTP.get(url).send().await.ok()?.json().await.ok()?;
    let sections = json.get("response")?.get("sections")?.as_array()?;
    let hits = sections
        .iter()
        .find(|s| s.get("type").and_then(|v| v.as_str()) == Some("song"))?
        .get("hits")?
        .as_array()?;
    for hit in hits {
        let Some(result) = hit.get("result") else { continue };
        let r_title = result.get("title").and_then(|v| v.as_str()).unwrap_or("");
        let r_artist = result
            .get("primary_artist_names")
            .or_else(|| result.get("artist_names"))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        if !artist_match(artist, r_artist) { continue; }
        if !title_match(title, r_title) { continue; }
        if let Some(path) = result.get("path").and_then(|v| v.as_str()) {
            return Some(format!("https://genius.com{path}"));
        }
    }
    None
}

async fn find_letras_com_url(artist: &str, title: &str) -> Option<String> {
    let q = format!("site:letras.com {artist} {title} letra");
    let (result_title, url) = ddg_first_result(&q).await?;
    if !url.contains("letras.com") { return None; }
    if !artist_match(artist, &result_title) { return None; }
    if !title_match(title, &result_title) { return None; }
    Some(url)
}

// NUEVO (punto 2 del usuario): si NINGUNA fuente real tiene resultados, en
// vez de solo avisar "no se encontró nada" se abre una búsqueda de Google
// con "{artista} - {título} {campo}" -- así el usuario nunca se queda sin
// nada que abrir, aunque sea una búsqueda genérica en vez de una página
// verificada.
//
// FIX (Escáner: mejores resultados de Google): esto mandaba la palabra
// clave en español -- Google da resultados sensiblemente mejores en inglés
// (mismo cambio hecho en el frontend, ver fieldKeywordEn en ui.js).
fn field_keyword_en(field: &str) -> &'static str {
    match field {
        "album" => "album",
        "year" => "year",
        "genre" => "genre",
        "cover" => "album cover",
        "title" => "title",
        "letra" | "lyrics" => "lyrics",
        _ => "artist",
    }
}

fn google_fallback_link(artist: &str, title: &str, field: &str) -> SourceLink {
    let q = format!("{artist} - {title} {}", field_keyword_en(field)).trim().to_string();
    let url = format!("https://www.google.com/search?q={}", urlencoding_component(&q));
    SourceLink { url, source: "Google (búsqueda)".to_string() }
}

#[tauri::command]
pub async fn find_lyrics_page(artist: String, title: String) -> Result<SourceLink, String> {
    // FIX (punto 3): los títulos que vienen del tag/nombre de archivo real
    // suelen traer basura que no está en el catálogo de ninguna fuente tal
    // cual -- "(Official Video)", "(Remastered 2011)", "feat. Fulano", etc.
    // Buscar con eso pegado hacía fallar la búsqueda en la fuente aunque la
    // canción sí estuviera ahí, cayendo al respaldo de Google más seguido
    // de lo necesario. Se limpia ANTES de armar cualquier query (no afecta
    // la verificación final, que ya normalizaba esto por su cuenta).
    let query_title = strip_title_decorations(&title);
    if let Some(url) = find_genius_url(&artist, &query_title).await {
        return Ok(SourceLink { url, source: "Genius".to_string() });
    }
    if let Some(url) = find_letras_com_url(&artist, &query_title).await {
        return Ok(SourceLink { url, source: "Letras.com".to_string() });
    }
    Ok(google_fallback_link(&artist, &query_title, "letra"))
}

// NUEVO (Escáner: doble/triple clic -> páginas alternativas): a diferencia
// de find_lyrics_page (que se queda con la PRIMERA fuente que tenga algo),
// esto consulta la cadena entera y devuelve TODAS las que encontraron algo,
// en el mismo orden -- el frontend va abriendo una por doble clic (ver
// openAlternateSource en ui.js) y recién cuando se acaban cae a Google.
#[tauri::command]
pub async fn find_lyrics_page_all(artist: String, title: String) -> Result<Vec<SourceLink>, String> {
    let query_title = strip_title_decorations(&title);
    let mut out = Vec::new();
    if let Some(url) = find_genius_url(&artist, &query_title).await {
        out.push(SourceLink { url, source: "Genius".to_string() });
    }
    if let Some(url) = find_letras_com_url(&artist, &query_title).await {
        out.push(SourceLink { url, source: "Letras.com".to_string() });
    }
    Ok(out)
}

// -- Artista / título / álbum / año / género -----------------------------
// 1) MusicBrainz: sin publicidad, ya integrado (mb_lookup_urls arriba).
// 2) Wikipedia (es, luego en): sin publicidad, API oficial. Primero intenta
//    la página específica de la canción; si no matchea, cae a la página
//    del artista.
// 3) Discogs: tiene algo de publicidad, pero cubre discografía/ediciones
//    con mucho detalle -- último recurso. Funciona sin token (con límite de
//    tasa más estricto) o con el token de Settings si el usuario ya lo
//    configuró para otras funciones de esta misma herramienta.
async fn wiki_search_one(lang: &str, query: &str) -> Option<(String, String)> {
    let api = format!("https://{lang}.wikipedia.org/w/api.php");
    let url = reqwest::Url::parse_with_params(
        &api,
        &[("action", "query"), ("list", "search"), ("srsearch", query), ("format", "json"), ("srlimit", "1")],
    ).ok()?;
    let json: serde_json::Value = HTTP.get(url).send().await.ok()?.json().await.ok()?;
    let hit = json.get("query")?.get("search")?.as_array()?.first()?;
    let page_title = hit.get("title")?.as_str()?.to_string();
    let page_url = format!("https://{lang}.wikipedia.org/wiki/{}", urlencoding_component(&page_title.replace(' ', "_")));
    Some((page_title, page_url))
}

async fn find_wikipedia_url(artist: &str, title: &str, field: &str) -> Option<String> {
    // FIX (punto 2): antes se aceptaba la página con artist_match O
    // title_match -- pero una búsqueda "{artista} {título}" casi siempre
    // devuelve la página DEL ARTISTA primero (menciona todas sus
    // canciones), y esa página YA matchea por artist_match aunque no diga
    // nada de ESTA canción en particular. Resultado: nunca se llegaba a
    // encontrar el artículo específico de la canción, solo el del artista
    // -- que es exactamente la queja. Ahora esta primera pasada exige
    // título (title_match), no artista, para contar como "es la página de
    // la canción" -- la página del artista se reserva para el segundo
    // intento de abajo.
    let song_query = format!("{artist} {title}");
    for lang in ["es", "en"] {
        if let Some((page_title, url)) = wiki_search_one(lang, &song_query).await {
            if title_match(title, &page_title) {
                return Some(url);
            }
        }
    }
    // FIX (bug reportado -- "wikipedia no es una fuente buena para
    // encontrar esa info, busca es a la banda"): este segundo intento
    // caía al artículo del ARTISTA cuando no había página específica de
    // la canción (el caso más común -- la inmensa mayoría de canciones no
    // tienen su propio artículo) -- útil de verdad solo si lo que se
    // busca ES el artista/banda; una biografía genérica del artista no
    // sirve para encontrar el género/año/álbum de UNA canción puntual, y
    // terminaba devolviéndose como si fuera un resultado válido para esos
    // campos. Ahora ese respaldo solo cuenta cuando field=="artist" --
    // para género/año/álbum, no encontrar la página específica de la
    // canción hace que esta función directamente no tenga nada útil que
    // ofrecer, y el llamador (find_metadata_page/_all) sigue de largo a
    // Discogs/Google en vez de conformarse con la página de la banda.
    if field == "artist" {
        for lang in ["es", "en"] {
            if let Some((page_title, url)) = wiki_search_one(lang, artist).await {
                if artist_match(artist, &page_title) {
                    return Some(url);
                }
            }
        }
    }
    None
}

async fn find_discogs_url(artist: &str, title: &str, token: &str) -> Option<String> {
    let url = reqwest::Url::parse_with_params(
        "https://api.discogs.com/database/search",
        &[("artist", artist), ("track", title), ("type", "release"), ("per_page", "5")],
    ).ok()?;
    let mut req = HTTP.get(url);
    if !token.is_empty() {
        req = req.header("Authorization", format!("Discogs token={token}"));
    }
    let json: serde_json::Value = req.send().await.ok()?.json().await.ok()?;
    let results = json.get("results")?.as_array()?;
    for item in results {
        let full = item.get("title").and_then(|v| v.as_str()).unwrap_or("");
        if !artist_match(artist, full) { continue; }
        if let Some(uri) = item.get("uri").and_then(|v| v.as_str()) {
            return Some(format!("https://www.discogs.com{uri}"));
        }
    }
    None
}

#[tauri::command]
pub async fn find_metadata_page(app: AppHandle, artist: String, title: String, field: String) -> Result<SourceLink, String> {
    // FIX (punto 3): mismo motivo que en find_lyrics_page -- limpiar
    // "(Official Video)"/"(Remastered)"/etc. del título ANTES de consultar
    // cada fuente sube bastante la tasa de aciertos real.
    let query_title = strip_title_decorations(&title);
    let is_album_field = field == "album" || field == "year";

    if let Ok(mb) = mb_lookup_urls(artist.clone(), query_title.clone()).await {
        let url = if is_album_field {
            mb.release_url.or(mb.recording_url)
        } else {
            mb.recording_url.or(mb.release_url)
        };
        if let Some(url) = url {
            return Ok(SourceLink { url, source: "MusicBrainz".to_string() });
        }
    }

    if let Some(url) = find_wikipedia_url(&artist, &query_title, &field).await {
        return Ok(SourceLink { url, source: "Wikipedia".to_string() });
    }

    let stored_keys = crate::api_keys::get_api_keys(app).unwrap_or_default();
    let discogs_token = stored_keys.get("DISCOGS_TOKEN").cloned().unwrap_or_default();
    if let Some(url) = find_discogs_url(&artist, &query_title, &discogs_token).await {
        return Ok(SourceLink { url, source: "Discogs".to_string() });
    }

    Ok(google_fallback_link(&artist, &query_title, &field))
}

// NUEVO (Escáner: doble/triple clic -> páginas alternativas): igual que
// find_lyrics_page_all, pero para artista/título/álbum/año/género --
// consulta la cadena entera (sin parar en la primera) y devuelve todas las
// que encontraron algo, en el mismo orden que ya usa find_metadata_page.
#[tauri::command]
pub async fn find_metadata_page_all(app: AppHandle, artist: String, title: String, field: String) -> Result<Vec<SourceLink>, String> {
    let query_title = strip_title_decorations(&title);
    let is_album_field = field == "album" || field == "year";
    let mut out = Vec::new();

    if let Ok(mb) = mb_lookup_urls(artist.clone(), query_title.clone()).await {
        let url = if is_album_field {
            mb.release_url.or(mb.recording_url)
        } else {
            mb.recording_url.or(mb.release_url)
        };
        if let Some(url) = url {
            out.push(SourceLink { url, source: "MusicBrainz".to_string() });
        }
    }

    if let Some(url) = find_wikipedia_url(&artist, &query_title, &field).await {
        out.push(SourceLink { url, source: "Wikipedia".to_string() });
    }

    let stored_keys = crate::api_keys::get_api_keys(app).unwrap_or_default();
    let discogs_token = stored_keys.get("DISCOGS_TOKEN").cloned().unwrap_or_default();
    if let Some(url) = find_discogs_url(&artist, &query_title, &discogs_token).await {
        out.push(SourceLink { url, source: "Discogs".to_string() });
    }

    // FIX (pedido del usuario -- "que siempre busque en Google la artista -
    // canción y metadata"): antes Google solo aparecía como último recurso
    // en find_metadata_page (cuando NINGUNA otra fuente encontraba nada) --
    // aquí, en la lista completa de alternativas (clic doble/triple), nunca
    // aparecía para nada. Ahora se agrega siempre, al final -- las fuentes
    // de arriba siguen siendo las "verificadas" (de verdad encontraron algo
    // sobre esta canción puntual), Google queda como una opción más para
    // comparar, no un reemplazo de ellas.
    out.push(google_fallback_link(&artist, &query_title, &field));

    Ok(out)
}

// NUEVO (punto 3 del usuario): clic derecho en la portada -- en vez de
// resolver UNA página, consulta en paralelo varias fuentes que ya usa el
// resto de la herramienta (iTunes/Deezer/Spotify/TheAudioDB/Discogs, todas
// gratis o ya integradas con las llaves de Settings) y devuelve TODAS las
// portadas que encontró para que el usuario elija -- ninguna se abre "a
// ciegas". Si ninguna fuente tiene nada, el frontend cae al punto 2
// (búsqueda de Google) llamando a find_metadata_page con field="cover".
#[derive(Serialize)]
pub struct CoverCandidate {
    pub source: String,
    pub image_url: String,
    // NUEVO (punto 4): bytes ya descargados como data: URI -- evita que el
    // frontend tenga que volver a pedir la imagen (más rápido, y no
    // depende de que el navegador embebido pueda hacer fetch() a cada
    // dominio externo sin problemas de CORS). None si la descarga falló;
    // el frontend cae a usar image_url directo en ese caso.
    pub data_uri: Option<String>,
    pub width: Option<u32>,
    pub height: Option<u32>,
}

async fn fetch_cover_bytes(source: String, image_url: String) -> CoverCandidate {
    let mut candidate = CoverCandidate { source, image_url: image_url.clone(), data_uri: None, width: None, height: None };
    let Ok(resp) = HTTP.get(&image_url).send().await else { return candidate };
    let content_type = resp.headers().get("content-type")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.split(';').next())
        .unwrap_or("image/jpeg")
        .to_string();
    let Ok(bytes) = resp.bytes().await else { return candidate };
    if bytes.is_empty() { return candidate; }
    if let Ok(dim) = imagesize::blob_size(&bytes) {
        candidate.width = Some(dim.width as u32);
        candidate.height = Some(dim.height as u32);
    }
    use base64::Engine as _;
    let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
    candidate.data_uri = Some(format!("data:{content_type};base64,{b64}"));
    candidate
}

#[tauri::command]
pub async fn find_cover_candidates(app: AppHandle, artist: String, title: String) -> Result<Vec<CoverCandidate>, String> {
    // FIX (punto 1): antes solo se pedía el PRIMER resultado de cada fuente
    // -- con iTunes/Deezer/TheAudioDB casi siempre alcanzando (y Spotify/
    // Discogs necesitando llaves que no todos tienen configuradas), en la
    // práctica terminaban apareciendo siempre las mismas 2-3 portadas. Ahora
    // se piden VARIAS candidatas de cada fuente que las tiene (no solo la
    // primera coincidencia) y se suman dos fuentes nuevas que no dependen
    // de ninguna llave -- MusicBrainz vía Cover Art Archive y Last.fm (esta
    // última sí necesita LASTFM_KEY, ya usada en Settings para otra cosa).
    let query_title = strip_title_decorations(&title);
    let stored_keys = crate::api_keys::get_api_keys(app).unwrap_or_default();
    let discogs_token = stored_keys.get("DISCOGS_TOKEN").cloned().unwrap_or_default();
    let spotify_id = stored_keys.get("SPOTIFY_CLIENT_ID").cloned().unwrap_or_default();
    let spotify_secret = stored_keys.get("SPOTIFY_CLIENT_SECRET").cloned().unwrap_or_default();
    let lastfm_key = stored_keys.get("LASTFM_KEY").cloned().unwrap_or_default();
    let spotify_token = spotify_get_token(&spotify_id, &spotify_secret).await.unwrap_or_default();

    let (itunes_multi, deezer_multi, mb_multi, lastfm_one, spotify, audiodb, discogs) = tokio::join!(
        itunes_covers(&artist, &query_title),
        deezer_covers(&artist, &query_title),
        mb_covers(&artist, &query_title),
        lastfm_cover(&artist, &query_title, &lastfm_key),
        spotify_search(&artist, &query_title, &spotify_token),
        audiodb_search(&artist, &query_title),
        discogs_search(&artist, &query_title, &discogs_token),
    );

    let mut seen = std::collections::HashSet::new();
    let mut urls: Vec<(String, String)> = Vec::new();
    let push_labeled = |seen: &mut std::collections::HashSet<String>, urls: &mut Vec<(String, String)>, base_label: &str, list: Vec<String>| {
        for (i, url) in list.into_iter().enumerate() {
            if !seen.insert(url.clone()) { continue; }
            let label = if i == 0 { base_label.to_string() } else { format!("{base_label} #{}", i + 1) };
            urls.push((label, url));
        }
    };
    push_labeled(&mut seen, &mut urls, "iTunes", itunes_multi);
    push_labeled(&mut seen, &mut urls, "Deezer", deezer_multi);
    push_labeled(&mut seen, &mut urls, "MusicBrainz", mb_multi);
    if let Some(url) = lastfm_one {
        if seen.insert(url.clone()) { urls.push(("Last.fm".to_string(), url)); }
    }
    for (label, info) in [
        ("Spotify", spotify),
        ("TheAudioDB", audiodb),
        ("Discogs", discogs),
    ] {
        if let Some(url) = info.cover_url {
            if seen.insert(url.clone()) { urls.push((label.to_string(), url)); }
        }
    }

    // Descarga los bytes de cada candidata EN PARALELO (para dimensiones
    // reales + data: URI) en vez de una por una.
    let handles: Vec<_> = urls.into_iter()
        .map(|(label, url)| tokio::spawn(fetch_cover_bytes(label, url)))
        .collect();
    let mut out = Vec::new();
    for h in handles {
        if let Ok(candidate) = h.await {
            // Si la descarga falló (URL muerta, 404, etc.) no se muestra --
            // mejor una candidata menos que una miniatura rota en la grilla.
            if candidate.data_uri.is_some() {
                out.push(candidate);
            }
        }
    }
    Ok(out)
}

async fn itunes_covers(artist: &str, title: &str) -> Vec<String> {
    let term = format!("{artist} {title}");
    let url = match reqwest::Url::parse_with_params(
        "https://itunes.apple.com/search",
        &[("term", term.as_str()), ("media", "music"), ("entity", "song"), ("limit", "15")],
    ) { Ok(u) => u, Err(_) => return Vec::new() };
    let json: serde_json::Value = match HTTP.get(url).send().await {
        Ok(r) => match r.json().await { Ok(j) => j, Err(_) => return Vec::new() },
        Err(_) => return Vec::new(),
    };
    let results = match json.get("results").and_then(|v| v.as_array()) { Some(r) => r, None => return Vec::new() };
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::new();
    for t in results {
        if out.len() >= 3 { break; }
        if t.get("wrapperType").and_then(|v| v.as_str()) != Some("track") { continue; }
        let t_artist = t.get("artistName").and_then(|v| v.as_str()).unwrap_or("");
        if !artist_match(artist, t_artist) { continue; }
        let t_title = t.get("trackName").and_then(|v| v.as_str()).unwrap_or("");
        if !title_match(title, t_title) { continue; }
        let mut art = t.get("artworkUrl100").and_then(|v| v.as_str()).unwrap_or("").to_string();
        if art.is_empty() { continue; }
        art = art.replace("100x100bb", "600x600bb").replace("100x100", "600x600");
        if seen.insert(art.clone()) { out.push(art); }
    }
    out
}

async fn deezer_covers(artist: &str, title: &str) -> Vec<String> {
    let q = format!("{artist} {title}");
    let url = match reqwest::Url::parse_with_params(
        "https://api.deezer.com/search",
        &[("q", q.as_str()), ("limit", "10")],
    ) { Ok(u) => u, Err(_) => return Vec::new() };
    let json: serde_json::Value = match HTTP.get(url).send().await {
        Ok(r) => match r.json().await { Ok(j) => j, Err(_) => return Vec::new() },
        Err(_) => return Vec::new(),
    };
    let items = match json.get("data").and_then(|v| v.as_array()) { Some(a) => a, None => return Vec::new() };
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::new();
    for t in items {
        if out.len() >= 2 { break; }
        let t_artist = t.get("artist").and_then(|a| a.get("name")).and_then(|v| v.as_str()).unwrap_or("");
        if !artist_match(artist, t_artist) { continue; }
        let t_title = t.get("title").and_then(|v| v.as_str()).unwrap_or("");
        if !title_match(title, t_title) { continue; }
        let cover = t.get("album")
            .and_then(|a| a.get("cover_xl").or_else(|| a.get("cover_big")).or_else(|| a.get("cover_medium")))
            .and_then(|v| v.as_str());
        if let Some(cover) = cover {
            if seen.insert(cover.to_string()) { out.push(cover.to_string()); }
        }
    }
    out
}

// Cover Art Archive (coverartarchive.org) aloja las portadas que la propia
// comunidad de MusicBrainz sube por release -- no depende de ninguna llave,
// y suele tener ediciones/versiones que iTunes o Deezer no indexan. Se
// buscan hasta 3 releases distintos entre los recordings que matchean
// artista+título, y se arma la URL directa de la Cover Art Archive para
// cada uno -- si un release en particular no tiene portada subida, esa URL
// específica da 404 y esa candidata se descarta más adelante (al fallar la
// descarga en fetch_cover_bytes), sin que haga falta comprobarlo antes.
async fn mb_covers(artist: &str, title: &str) -> Vec<String> {
    let query = format!("{artist} {title}");
    let recordings = mb_search_recordings(&query).await;
    let mut seen_release = std::collections::HashSet::new();
    let mut release_ids = Vec::new();
    for rec in &recordings {
        if release_ids.len() >= 3 { break; }
        let rec_artist = rec.get("artist-credit").and_then(|v| v.as_array()).map(|arr| {
            arr.iter().filter_map(|ac| {
                ac.get("name").and_then(|n| n.as_str())
                    .or_else(|| ac.get("artist").and_then(|a| a.get("name")).and_then(|n| n.as_str()))
            }).collect::<Vec<_>>().join(" ")
        }).unwrap_or_default();
        if !artist_match(artist, &rec_artist) { continue; }
        let rec_title = rec.get("title").and_then(|v| v.as_str()).unwrap_or("");
        if !title_match(title, rec_title) { continue; }
        if let Some(rel_id) = rec.get("releases").and_then(|v| v.as_array())
            .and_then(|r| r.first())
            .and_then(|rel| rel.get("id"))
            .and_then(|v| v.as_str())
        {
            if seen_release.insert(rel_id.to_string()) {
                release_ids.push(rel_id.to_string());
            }
        }
    }
    release_ids.into_iter().map(|id| format!("https://coverartarchive.org/release/{id}/front-500")).collect()
}

async fn lastfm_cover(artist: &str, title: &str, key: &str) -> Option<String> {
    if key.is_empty() { return None; }
    let url = reqwest::Url::parse_with_params(
        "https://ws.audioscrobbler.com/2.0/",
        &[("method", "track.getInfo"), ("artist", artist), ("track", title), ("api_key", key), ("format", "json")],
    ).ok()?;
    let json: serde_json::Value = HTTP.get(url).send().await.ok()?.json().await.ok()?;
    let images = json.get("track")?.get("album")?.get("image")?.as_array()?;
    images.iter().rev().find_map(|img| {
        let url = img.get("#text").and_then(|v| v.as_str())?;
        if url.is_empty() { None } else { Some(url.to_string()) }
    })
}

async fn itunes_search(artist: &str, title: &str) -> OnlineInfo {
    let term = format!("{artist} {title}");
    let url = match reqwest::Url::parse_with_params(
        "https://itunes.apple.com/search",
        &[("term", term.as_str()), ("media", "music"), ("entity", "song"), ("limit", "15")],
    ) {
        Ok(u) => u,
        Err(_) => return OnlineInfo::default(),
    };
    let json: serde_json::Value = match HTTP.get(url).send().await {
        Ok(r) => match r.json().await { Ok(j) => j, Err(_) => return OnlineInfo::default() },
        Err(_) => return OnlineInfo::default(),
    };
    let results = match json.get("results").and_then(|v| v.as_array()) { Some(r) => r, None => return OnlineInfo::default() };
    for t in results {
        if t.get("wrapperType").and_then(|v| v.as_str()) != Some("track") { continue; }
        let t_artist = t.get("artistName").and_then(|v| v.as_str()).unwrap_or("");
        if !artist_match(artist, t_artist) { continue; }
        let t_title = t.get("trackName").and_then(|v| v.as_str()).unwrap_or("");
        if !title_match(title, t_title) { continue; }
        let album = t.get("collectionName").and_then(|v| v.as_str()).unwrap_or("");
        let album_ok = album_valido(Some(album), Some(artist), Some(title));
        let genre = t.get("primaryGenreName").and_then(|v| v.as_str()).and_then(|g| crate::genre_taxonomy::normalize_genre_tag(g, Some(artist)));
        let year = t.get("releaseDate").and_then(|v| v.as_str()).and_then(|d| d.get(0..4)).and_then(|y| y.parse::<u32>().ok());
        let mut art_url = t.get("artworkUrl100").and_then(|v| v.as_str()).unwrap_or("").to_string();
        if !art_url.is_empty() {
            art_url = art_url.replace("100x100bb", "600x600bb").replace("100x100", "600x600");
        }
        let track = t.get("trackNumber").and_then(|v| v.as_u64()).map(|n| n as u32);
        let is_single = album.to_lowercase().trim_end().ends_with(" - single");
        return OnlineInfo {
            album: if album_ok && !album.is_empty() { Some(album.to_string()) } else { None },
            year: if album_ok { year } else { None },
            genre,
            track,
            cover_url: if art_url.is_empty() { None } else { Some(art_url) },
            mb_release_id: None,
            is_single,
        };
    }
    OnlineInfo::default()
}

async fn deezer_search(artist: &str, title: &str) -> OnlineInfo {
    let q = format!("{artist} {title}");
    let url = match reqwest::Url::parse_with_params(
        "https://api.deezer.com/search",
        &[("q", q.as_str()), ("limit", "10")],
    ) { Ok(u) => u, Err(_) => return OnlineInfo::default() };
    let json: serde_json::Value = match HTTP.get(url).send().await {
        Ok(r) => match r.json().await { Ok(j) => j, Err(_) => return OnlineInfo::default() },
        Err(_) => return OnlineInfo::default(),
    };
    let items = match json.get("data").and_then(|v| v.as_array()) { Some(a) => a, None => return OnlineInfo::default() };
    for t in items {
        let t_artist = t.get("artist").and_then(|a| a.get("name")).and_then(|v| v.as_str()).unwrap_or("");
        if !artist_match(artist, t_artist) { continue; }
        let t_title = t.get("title").and_then(|v| v.as_str()).unwrap_or("");
        if !title_match(title, t_title) { continue; }
        let album_obj = t.get("album");
        let album = album_obj.and_then(|a| a.get("title")).and_then(|v| v.as_str()).unwrap_or("");
        let album_ok = album_valido(Some(album), Some(artist), Some(title));
        let cover_url = album_obj
            .and_then(|a| a.get("cover_xl").or_else(|| a.get("cover_big")).or_else(|| a.get("cover_medium")))
            .and_then(|v| v.as_str())
            .map(|s| s.to_string());
        let track = t.get("track_position").and_then(|v| v.as_u64()).map(|n| n as u32);
        let is_single = !album.is_empty() && norm_artist_for_match(album) == norm_artist_for_match(title);
        return OnlineInfo {
            album: if album_ok && !album.is_empty() { Some(album.to_string()) } else { None },
            year: None,
            genre: None,
            track,
            cover_url,
            mb_release_id: None,
            is_single,
        };
    }
    OnlineInfo::default()
}

async fn spotify_get_token(client_id: &str, client_secret: &str) -> Option<String> {
    if client_id.is_empty() || client_secret.is_empty() { return None; }
    use base64::Engine as _;
    let basic = base64::engine::general_purpose::STANDARD.encode(format!("{client_id}:{client_secret}"));
    let resp = HTTP.post("https://accounts.spotify.com/api/token")
        .header("Authorization", format!("Basic {basic}"))
        .header("Content-Type", "application/x-www-form-urlencoded")
        .body("grant_type=client_credentials")
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() { return None; }
    let json: serde_json::Value = resp.json().await.ok()?;
    json.get("access_token").and_then(|v| v.as_str()).map(|s| s.to_string())
}

async fn spotify_search(artist: &str, title: &str, token: &str) -> OnlineInfo {
    if token.is_empty() { return OnlineInfo::default(); }
    let q = format!("track:{title} artist:{artist}");
    let url = match reqwest::Url::parse_with_params(
        "https://api.spotify.com/v1/search",
        &[("q", q.as_str()), ("type", "track"), ("limit", "10")],
    ) { Ok(u) => u, Err(_) => return OnlineInfo::default() };
    let json: serde_json::Value = match HTTP.get(url).bearer_auth(token).send().await {
        Ok(r) => match r.json().await { Ok(j) => j, Err(_) => return OnlineInfo::default() },
        Err(_) => return OnlineInfo::default(),
    };
    let items = match json.get("tracks").and_then(|t| t.get("items")).and_then(|v| v.as_array()) {
        Some(a) => a, None => return OnlineInfo::default(),
    };
    for t in items {
        let t_artists = t.get("artists").and_then(|v| v.as_array()).map(|arr| {
            arr.iter().filter_map(|a| a.get("name").and_then(|n| n.as_str())).collect::<Vec<_>>().join(" ")
        }).unwrap_or_default();
        if !artist_match(artist, &t_artists) { continue; }
        let t_title = t.get("name").and_then(|v| v.as_str()).unwrap_or("");
        if !title_match(title, t_title) { continue; }
        let album_obj = t.get("album");
        let album = album_obj.and_then(|a| a.get("name")).and_then(|v| v.as_str()).unwrap_or("");
        let album_ok = album_valido(Some(album), Some(artist), Some(title));
        let year = album_obj
            .and_then(|a| a.get("release_date")).and_then(|v| v.as_str())
            .and_then(|d| d.get(0..4)).and_then(|y| y.parse::<u32>().ok());
        let cover_url = album_obj
            .and_then(|a| a.get("images")).and_then(|v| v.as_array())
            .and_then(|imgs| imgs.first())
            .and_then(|img| img.get("url")).and_then(|v| v.as_str())
            .map(|s| s.to_string());
        let track = t.get("track_number").and_then(|v| v.as_u64()).map(|n| n as u32);
        let is_single = album_obj
            .and_then(|a| a.get("album_type"))
            .and_then(|v| v.as_str())
            .map(|s| s.eq_ignore_ascii_case("single"))
            .unwrap_or(false);
        return OnlineInfo {
            album: if album_ok && !album.is_empty() { Some(album.to_string()) } else { None },
            year: if album_ok { year } else { None },
            genre: None,
            track,
            cover_url,
            mb_release_id: None,
            is_single,
        };
    }
    OnlineInfo::default()
}

async fn audiodb_search(artist: &str, title: &str) -> OnlineInfo {
    let url = match reqwest::Url::parse_with_params(
        "https://www.theaudiodb.com/api/v1/json/2/searchtrack.php",
        &[("s", artist), ("t", title)],
    ) { Ok(u) => u, Err(_) => return OnlineInfo::default() };
    let json: serde_json::Value = match HTTP.get(url).send().await {
        Ok(r) => match r.json().await { Ok(j) => j, Err(_) => return OnlineInfo::default() },
        Err(_) => return OnlineInfo::default(),
    };
    let tracks = match json.get("track").and_then(|v| v.as_array()) { Some(t) => t, None => return OnlineInfo::default() };
    for t in tracks {
        let t_artist = t.get("strArtist").and_then(|v| v.as_str()).unwrap_or("");
        if !artist_match(artist, t_artist) { continue; }
        let t_title = t.get("strTrack").and_then(|v| v.as_str()).unwrap_or("");
        if !title_match(title, t_title) { continue; }
        let album = t.get("strAlbum").and_then(|v| v.as_str()).unwrap_or("");
        if !album_valido(Some(album), Some(artist), Some(title)) { continue; }
        let genre = t.get("strGenre").and_then(|v| v.as_str()).and_then(|g| crate::genre_taxonomy::normalize_genre_tag(g, Some(artist)));
        let year = t.get("intYearReleased").and_then(|v| v.as_str()).and_then(|s| s.parse::<u32>().ok());
        return OnlineInfo {
            album: if album.is_empty() { None } else { Some(album.to_string()) },
            year, genre, track: None, cover_url: None, mb_release_id: None, is_single: false,
        };
    }
    OnlineInfo::default()
}

async fn discogs_search(artist: &str, title: &str, token: &str) -> OnlineInfo {
    if token.is_empty() { return OnlineInfo::default(); }
    let url = match reqwest::Url::parse_with_params(
        "https://api.discogs.com/database/search",
        &[("artist", artist), ("track", title), ("type", "release"), ("per_page", "10")],
    ) { Ok(u) => u, Err(_) => return OnlineInfo::default() };
    let json: serde_json::Value = match HTTP
        .get(url)
        .header("Authorization", format!("Discogs token={token}"))
        .send()
        .await
    {
        Ok(r) => match r.json().await { Ok(j) => j, Err(_) => return OnlineInfo::default() },
        Err(_) => return OnlineInfo::default(),
    };
    let results = match json.get("results").and_then(|v| v.as_array()) { Some(r) => r, None => return OnlineInfo::default() };
    for item in results {
        let full = item.get("title").and_then(|v| v.as_str()).unwrap_or("");
        let idx = match full.find(" - ") { Some(i) => i, None => continue };
        let a_part = &full[..idx];
        let album = full[idx + 3..].trim();
        if !artist_match(artist, a_part) { continue; }
        if !album_valido(Some(album), Some(artist), Some(title)) { continue; }
        let year = item.get("year").and_then(|v| v.as_str()).and_then(|s| s.parse::<u32>().ok());
        let mut genre = None;
        for key in ["style", "genre"] {
            if let Some(arr) = item.get(key).and_then(|v| v.as_array()) {
                for g in arr {
                    if let Some(gs) = g.as_str() {
                        if let Some(gn) = crate::genre_taxonomy::normalize_genre_tag(gs, Some(artist)) { genre = Some(gn); break; }
                    }
                }
            }
            if genre.is_some() { break; }
        }
        let cover_url = item.get("cover_image").or_else(|| item.get("thumb")).and_then(|v| v.as_str()).map(|s| s.to_string());
        return OnlineInfo {
            album: Some(album.to_string()), year, genre, track: None, cover_url, mb_release_id: None, is_single: false,
        };
    }
    OnlineInfo::default()
}

async fn lfm_genre(artist: &str, title: &str, key: &str) -> Option<String> {
    if key.is_empty() { return None; }
    let url = reqwest::Url::parse_with_params(
        "https://ws.audioscrobbler.com/2.0/",
        &[("method", "track.getInfo"), ("artist", artist), ("track", title), ("api_key", key), ("format", "json")],
    ).ok()?;
    let json: serde_json::Value = HTTP.get(url).send().await.ok()?.json().await.ok()?;
    let tags = json.get("track")?.get("toptags")?.get("tag")?.as_array()?;
    for t in tags {
        if let Some(name) = t.get("name").and_then(|v| v.as_str()) {
            if let Some(gn) = crate::genre_taxonomy::normalize_genre_tag(name, Some(artist)) { return Some(gn); }
        }
    }
    None
}

async fn lfm_artist_genre(artist: &str, key: &str) -> Option<String> {
    if key.is_empty() { return None; }
    let url = reqwest::Url::parse_with_params(
        "https://ws.audioscrobbler.com/2.0/",
        &[("method", "artist.getInfo"), ("artist", artist), ("api_key", key), ("format", "json")],
    ).ok()?;
    let json: serde_json::Value = HTTP.get(url).send().await.ok()?.json().await.ok()?;
    let tags = json.get("artist")?.get("tags")?.get("tag")?.as_array()?;
    for t in tags {
        if let Some(name) = t.get("name").and_then(|v| v.as_str()) {
            if let Some(gn) = crate::genre_taxonomy::normalize_genre_tag(name, Some(artist)) { return Some(gn); }
        }
    }
    None
}

async fn fetch_lyrics_ovh(artist: &str, title: &str) -> Option<String> {
    let url = format!(
        "https://api.lyrics.ovh/v1/{}/{}",
        urlencoding_component(artist),
        urlencoding_component(title)
    );
    let json: serde_json::Value = HTTP.get(&url).send().await.ok()?.json().await.ok()?;
    let l = json.get("lyrics")?.as_str()?.trim().to_string();
    if l.len() > 10 { Some(l) } else { None }
}

// NUEVO (metadata #3): quita las marcas de tiempo tipo "[00:12.34]" del
// formato LRC (letra sincronizada), dejando solo el texto de cada línea
// con su salto de línea real: sin esto, cuando lrclib solo tenía
// syncedLyrics (sin plainLyrics), la letra quedaba con un timestamp pegado
// al inicio de cada renglón.
static LRC_TIMESTAMP_RE: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"^\[\d{1,3}:\d{2}(?:\.\d{1,3})?\]\s*").expect("LRC_TIMESTAMP_RE inválido")
});

fn strip_lrc_timestamps(s: &str) -> String {
    s.lines()
        .map(|line| LRC_TIMESTAMP_RE.replace(line, "").trim_end().to_string())
        .collect::<Vec<_>>()
        .join("\n")
}

// NUEVO (metadata #3): normaliza saltos de línea (\r\n / \r sueltos ->
// \n), recorta espacios sobrantes al final de cada línea y quita
// espacio en blanco extra al principio/final del texto completo: esto
// se aplica a CUALQUIER letra encontrada, sin importar la fuente, para
// que el resultado final sea consistente.
fn normalize_lyrics(raw: &str) -> String {
    raw.replace("\r\n", "\n")
        .replace('\r', "\n")
        .lines()
        .map(|l| l.trim_end())
        .collect::<Vec<_>>()
        .join("\n")
        .trim()
        .to_string()
}

async fn fetch_lyrics_lrclib(artist: &str, title: &str) -> Option<String> {
    let url = reqwest::Url::parse_with_params(
        "https://lrclib.net/api/search",
        &[("artist_name", artist), ("track_name", title)],
    ).ok()?;
    let json: serde_json::Value = HTTP.get(url).send().await.ok()?.json().await.ok()?;
    let arr = json.as_array()?;
    for item in arr {
        let item_artist = item.get("artistName").and_then(|v| v.as_str()).unwrap_or("");
        let item_title = item.get("trackName").and_then(|v| v.as_str()).unwrap_or("");
        if !artist_match(artist, item_artist) { continue; }
        let title_ok = norm_artist_for_match(item_title) == norm_artist_for_match(title)
            || norm_artist_for_match(item_title).contains(&norm_artist_for_match(title))
            || norm_artist_for_match(title).contains(&norm_artist_for_match(item_title));
        if !title_ok { continue; }

        // FIX (metadata #3): plainLyrics ya viene bien formateado (letra
        // real, línea por línea): se prioriza explícitamente en vez de
        // aceptar lo primero que exista entre plainLyrics/syncedLyrics.
        // Solo si NO hay plainLyrics se usa syncedLyrics, y en ese caso se
        // le quitan las marcas de tiempo LRC.
        let plain = item.get("plainLyrics").and_then(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty());
        if let Some(l) = plain {
            if l.len() > 10 { return Some(l.to_string()); }
        }
        let synced = item.get("syncedLyrics").and_then(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty());
        if let Some(l) = synced {
            let cleaned = strip_lrc_timestamps(l);
            if cleaned.len() > 10 { return Some(cleaned); }
        }
    }
    None
}

// NUEVO (metadata #3): Genius como tercera fuente de letras: antes solo
// había lyrics.ovh y lrclib.net, que entre las dos cubren bastante menos
// catálogo que Genius (con diferencia, la base de letras más grande y
// mejor curada que existe). No hay una API pública oficial sin token, pero
// el mismo endpoint de búsqueda que usa genius.com para su propio buscador
// (genius.com/api/search/song) es de acceso libre, y la letra en sí se
// extrae de la página pública de la canción (los mismos data que
// cualquier visitante ve en el navegador).
async fn fetch_lyrics_genius(artist: &str, title: &str) -> Option<String> {
    let q = format!("{artist} {title}");
    let url = reqwest::Url::parse_with_params(
        "https://genius.com/api/search/song",
        &[("q", q.as_str())],
    ).ok()?;
    let json: serde_json::Value = HTTP.get(url).send().await.ok()?.json().await.ok()?;
    let sections = json.get("response")?.get("sections")?.as_array()?;
    let hits = sections
        .iter()
        .find(|s| s.get("type").and_then(|v| v.as_str()) == Some("song"))?
        .get("hits")?
        .as_array()?;

    for hit in hits {
        let Some(result) = hit.get("result") else { continue };
        let r_title = result.get("title").and_then(|v| v.as_str()).unwrap_or("");
        let r_artist = result
            .get("primary_artist_names")
            .or_else(|| result.get("artist_names"))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        if !artist_match(artist, r_artist) { continue; }
        if !title_match(title, r_title) { continue; }
        let Some(path) = result.get("path").and_then(|v| v.as_str()) else { continue };
        let page_url = format!("https://genius.com{path}");
        if let Some(lyrics) = fetch_genius_lyrics_page(&page_url).await {
            return Some(lyrics);
        }
    }
    None
}

// Extrae el contenido de un <div ...> balanceando aperturas/cierres de
// <div> anidados (no alcanza con buscar el primer </div>: Genius mete
// cajas de créditos/traducción DENTRO del propio contenedor de letra).
// Devuelve (contenido_interno, posición justo después del </div> de cierre).
// Trabaja a nivel de bytes para las comparaciones de tags (ASCII, nunca
// parte un carácter multibyte) pero SIEMPRE avanza `i` un carácter UTF-8
// completo por vez en el resto de los casos, así el slice final cae en un
// límite de carácter válido.
fn extract_balanced_div(html: &str, tag_start: usize) -> Option<(String, usize)> {
    let bytes = html.as_bytes();
    let open_end = html[tag_start..].find('>')? + tag_start + 1;
    let mut depth: i32 = 1;
    let mut i = open_end;
    while i < html.len() {
        if bytes[i..].starts_with(b"<div") && matches!(bytes.get(i + 4), Some(b' ') | Some(b'>')) {
            depth += 1;
            i += 4;
        } else if bytes[i..].starts_with(b"</div>") {
            depth -= 1;
            i += 6;
            if depth == 0 {
                return Some((html[open_end..i - 6].to_string(), i));
            }
        } else {
            let step = html[i..].chars().next().map(|c| c.len_utf8()).unwrap_or(1);
            i += step;
        }
    }
    None
}

// Quita las cajas de créditos/traducción (data-exclude-from-selection) que
// Genius mete DENTRO del contenedor de letra, para que no terminen
// pegadas al texto real de la canción.
fn strip_excluded_blocks(inner: &str) -> String {
    let mut out = String::new();
    let mut pos = 0usize;
    loop {
        match inner[pos..].find("data-exclude-from-selection") {
            None => { out.push_str(&inner[pos..]); break; }
            Some(rel) => {
                let idx = pos + rel;
                let tag_start = inner[pos..idx].rfind("<div").map(|i| pos + i).unwrap_or(idx);
                out.push_str(&inner[pos..tag_start]);
                match extract_balanced_div(inner, tag_start) {
                    Some((_, end)) => pos = end,
                    None => { pos = idx + 1; }
                }
            }
        }
    }
    out
}

fn decode_html_entities(s: &str) -> String {
    static ENTITY_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);").unwrap());
    ENTITY_RE.replace_all(s, |caps: &regex::Captures| {
        let ent = &caps[1];
        let ch: Option<char> = if let Some(hex) = ent.strip_prefix("#x").or_else(|| ent.strip_prefix("#X")) {
            u32::from_str_radix(hex, 16).ok().and_then(char::from_u32)
        } else if let Some(dec) = ent.strip_prefix('#') {
            dec.parse::<u32>().ok().and_then(char::from_u32)
        } else {
            match ent.as_ref() {
                "amp" => Some('&'), "lt" => Some('<'), "gt" => Some('>'),
                "quot" => Some('"'), "apos" | "#39" => Some('\''), "nbsp" => Some(' '),
                "mdash" => Some('—'), "ndash" => Some('–'),
                "eacute" => Some('é'), "aacute" => Some('á'), "iacute" => Some('í'),
                "oacute" => Some('ó'), "uacute" => Some('ú'), "ntilde" => Some('ñ'),
                "Eacute" => Some('É'), "Aacute" => Some('Á'), "Iacute" => Some('Í'),
                "Oacute" => Some('Ó'), "Uacute" => Some('Ú'), "Ntilde" => Some('Ñ'),
                _ => None,
            }
        };
        ch.map(|c| c.to_string()).unwrap_or_else(|| caps[0].to_string())
    }).to_string()
}

async fn fetch_genius_lyrics_page(url: &str) -> Option<String> {
    let html = HTTP.get(url).send().await.ok()?.text().await.ok()?;

    let mut sections: Vec<String> = Vec::new();
    let mut search_pos = 0usize;
    loop {
        let marker = "data-lyrics-container=\"true\"";
        let Some(rel) = html[search_pos..].find(marker) else { break };
        let marker_idx = search_pos + rel;
        let tag_start = html[search_pos..marker_idx].rfind("<div").map(|i| search_pos + i).unwrap_or(marker_idx);
        match extract_balanced_div(&html, tag_start) {
            Some((inner, end)) => { sections.push(inner); search_pos = end; }
            None => break,
        }
    }
    if sections.is_empty() { return None; }

    let joined = sections.join("\n");
    let cleaned = strip_excluded_blocks(&joined);
    static BR_RE: Lazy<Regex> = Lazy::new(|| RegexBuilder::new(r"<br\s*/?>").case_insensitive(true).build().unwrap());
    let with_breaks = BR_RE.replace_all(&cleaned, "\n");
    static TAG_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"<[^>]+>").unwrap());
    let no_tags = TAG_RE.replace_all(&with_breaks, "");
    let decoded = decode_html_entities(&no_tags);
    let text = normalize_lyrics(&decoded);
    if text.len() > 20 { Some(text) } else { None }
}

fn urlencoding_component(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => out.push(b as char),
            _ => out.push_str(&format!("%{:02X}", b)),
        }
    }
    out
}

struct SearchAllResult {
    album: Option<String>,
    year: Option<u32>,
    genre: Option<String>,
    track: Option<u32>,
    cover: Option<Vec<u8>>,
    lyrics: Option<String>,
    from_cache: bool,
}

async fn search_all(artist: &str, title: &str, cache: Arc<Mutex<Cache>>, force: bool, keys: &ApiKeys) -> SearchAllResult {
    if !force {
        let c = cache.lock().await;
        if c.is_complete(artist, title) {
            if let Some(entry) = c.get(artist, title) {
                let cover = entry.cover_hash.as_ref().and_then(|h| c.load_cover(h));
                return SearchAllResult {
                    album: entry.album.clone(),
                    year: entry.year,
                    genre: entry.genre.clone(),
                    track: entry.track,
                    cover,
                    lyrics: entry.lyrics.clone(),
                    from_cache: true,
                };
            }
        }
    }

    // FIX (punto 5): el título que llega aquí sale directo del nombre de
    // archivo (ver process_file, "Artista - Título.mp3"), que muy seguido
    // trae basura pegada -- "(Official Video)", "[Prod. X]", "(Lyric
    // Video)", etc. Buscar con eso pegado le hace fallar la búsqueda a
    // TODAS las fuentes por igual, álbum incluido, aunque la canción sí
    // esté catalogada en todas ellas. Se limpia solo para las queries de
    // aquí abajo -- el cache y el resultado final siguen usando el título
    // real tal cual, sin tocar.
    let query_title = strip_title_decorations(title);
    let (mb, it, adb, disc, dz, sp, ly1, ly2, ly3, g_lfm, g_lfm_a) = tokio::join!(
        mb_search(artist, &query_title),
        itunes_search(artist, &query_title),
        audiodb_search(artist, &query_title),
        discogs_search(artist, &query_title, &keys.discogs_token),
        deezer_search(artist, &query_title),
        spotify_search(artist, &query_title, &keys.spotify_token),
        fetch_lyrics_ovh(artist, &query_title),
        fetch_lyrics_lrclib(artist, &query_title),
        fetch_lyrics_genius(artist, &query_title),
        lfm_genre(artist, &query_title, &keys.lastfm_key),
        lfm_artist_genre(artist, &keys.lastfm_key),
    );
    // FIX (metadata #3): ly1 = lyrics.ovh, ly2 = lrclib.net. Antes se
    // priorizaba ly1 (lyrics.ovh) si respondía algo, cayendo a lrclib solo
    // si lyrics.ovh fallaba del todo: pero lyrics.ovh es la fuente menos
    // confiable en cuanto a formato (a veces devuelve el texto entero
    // pegado, sin saltos de línea reales). lrclib.net normalmente trae
    // datos estructurados línea por línea, así que ahora se prioriza esa.
    // NUEVO (metadata #3): ly3 = Genius, agregado como tercera fuente --
    // por lejos el catálogo más grande, se prioriza sobre lyrics.ovh (pero
    // después de lrclib, que da texto ya perfectamente formateado sin
    // parsear HTML). Cualquiera que gane se normaliza (saltos de línea
    // consistentes, sin espacios sobrantes).
    let ly = ly2.or(ly3).or(ly1).map(|l| normalize_lyrics(&l));

    let mut album = None;
    let mut year = None;
    let mut track = None;
    let mut cover: Option<Vec<u8>> = None;

    for src in [&mb, &it, &disc, &adb, &dz, &sp] {
        if let Some(a) = &src.album {
            if album_valido(Some(a.as_str()), Some(artist), Some(title)) {
                album = Some(a.clone());
                year = year.or(src.year);
                track = track.or(src.track);
                if cover.is_none() {
                    if let Some(rid) = &src.mb_release_id {
                        cover = fetch_cover_mb(rid).await;
                    }
                    if cover.is_none() {
                        if let Some(cu) = &src.cover_url {
                            cover = fetch_cover_url(cu).await;
                        }
                    }
                }
                break;
            }
        }
    }
    if cover.is_none() {
        for src in [&mb, &it, &disc, &adb, &dz, &sp] {
            if let Some(rid) = &src.mb_release_id {
                cover = fetch_cover_mb(rid).await;
                if cover.is_some() { break; }
            }
            if let Some(cu) = &src.cover_url {
                cover = fetch_cover_url(cu).await;
                if cover.is_some() { break; }
            }
        }
    }
    if year.is_none() {
        year = it.year.or(disc.year).or(adb.year).or(sp.year);
    }
    let mut genre = None;
    for g in [&mb.genre, &disc.genre, &it.genre, &adb.genre, &g_lfm, &g_lfm_a] {
        if let Some(g) = g {
            if let Some(gn) = crate::genre_taxonomy::normalize_genre_tag(g, Some(artist)) { genre = Some(gn); break; }
        }
    }

    if album.is_none() {
        let any_single = [&mb, &it, &disc, &adb, &dz, &sp].iter().any(|s| s.is_single);
        if any_single {
            album = Some("Single".to_string());
        }
    }

    let cover_hash = if let Some(bytes) = &cover {
        let c = cache.lock().await;
        c.save_cover(bytes).ok()
    } else { None };

    {
        let mut c = cache.lock().await;
        // NUEVO (letra sincronizada): search_all() no sabe nada de esto --
        // se busca por una vía totalmente aparte (ver process_file, DESPUÉS
        // de este await). Para no perder lo que esa otra búsqueda ya haya
        // confirmado, se preserva el valor cacheado anterior en vez de
        // resetearlo a "false" cada vez que search_all vuelve a escribir
        // esta misma entrada (lo cual pasa en CADA corrida que necesite
        // cualquier otro campo, no solo letra sincronizada).
        let prev_sync_ok = c.get(artist, title).and_then(|e| e.lyrics_sync_ok);
        c.set(artist, title, CacheEntry {
            artist: Some(artist.to_string()),
            title: Some(title.to_string()),
            album: album.clone(),
            year, genre: genre.clone(), track,
            cover_hash,
            lyrics: ly.clone(),
            lyrics_ok: ly.is_some(),
            lyrics_sync_ok: prev_sync_ok,
        });
        let _ = c.save();
    }

    SearchAllResult { album, year, genre, track, cover, lyrics: ly, from_cache: false }
}

// ══════════════════════════════════════════════════════════════════════════
//  ESCANEAR CARPETA
// ══════════════════════════════════════════════════════════════════════════

fn collect_audio_files(folder: &Path) -> std::io::Result<Vec<PathBuf>> {
    let mut files = Vec::new();
    for entry in std::fs::read_dir(folder)? {
        let entry = entry?;
        let path = entry.path();
        let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
        // Temporal de una escritura atómica que quedó a medias (cierre
        // forzado, corte de luz): no es una canción, se limpia.
        if name.contains(".atelier-tmp.") || name.ends_with(".atelier-tmp") {
            let _ = std::fs::remove_file(&path);
            continue;
        }
        if path.is_file() && is_supported(&path) {
            files.push(path);
        }
    }
    files.sort();
    Ok(files)
}

#[tauri::command]
pub async fn md_scan_folder(app: AppHandle, folder: String) -> Result<ScanResult, String> {
    crate::genre_taxonomy::ensure_loaded(&app);

    let folder_path = PathBuf::from(&folder);
    let files = collect_audio_files(&folder_path).map_err(|e| format!("No se pudo leer la carpeta: {e}"))?;
    let total = files.len();
    let done = Arc::new(AtomicUsize::new(0));

    // NUEVO (punto 2: velocidad): antes fijo en 12. El escaneo es I/O +
    // parsing ligero, no CPU-bound (los hilos de spawn_blocking pasan la
    // mayor parte del tiempo esperando disco), así que un paralelismo
    // notablemente mayor a los núcleos físicos sigue dando ganancia real.
    let cpus = available_cpus();
    let concurrency = (cpus * 6).min(total.max(1)).max(1);
    let sem = Arc::new(Semaphore::new(concurrency));
    let mut set = JoinSet::new();

    for path in files {
        let permit = sem.clone().acquire_owned().await.map_err(|e| e.to_string())?;
        let done2 = done.clone();
        let app2 = app.clone();
        set.spawn(async move {
            let _permit = permit;
            let p2 = path.clone();
            let (tag, bitrate, duration_secs) = tokio::task::spawn_blocking(move || read_song_full(&p2))
                .await
                .unwrap_or_else(|_| (SongTag::default(), None, None));
            let size_kb = std::fs::metadata(&path).map(|m| m.len() / 1024).unwrap_or(0);
            let file_name = path.file_name().and_then(|n| n.to_str()).unwrap_or("").to_string();
            let genre_canonical = tag.genre
                .as_deref()
                .and_then(|g| crate::genre_taxonomy::normalize_genre_tag(g, tag.artist.as_deref()));
            let entry = SongEntry {
                file: file_name,
                path: path.to_string_lossy().to_string(),
                artist: tag.artist, album: tag.album, title: tag.title,
                genre: tag.genre, genre_canonical, year: tag.year, track: tag.track,
                has_lyrics: tag.has_lyrics, has_cover: tag.has_cover, has_lyrics_sync: tag.has_lyrics_sync,
                size_kb,
                bitrate_kbps: bitrate,
                quality_flag: bitrate.map(|b| !bitrate_is_standard(b)).unwrap_or(false),
                duration_secs,
            };
            let n = done2.fetch_add(1, Ordering::SeqCst) + 1;
            if n % 20 == 0 || n == total {
                let _ = app2.emit("md-scan-progress", serde_json::json!({"done": n, "total": total}));
            }
            entry
        });
    }

    let mut songs = Vec::with_capacity(total);
    while let Some(res) = set.join_next().await {
        if let Ok(entry) = res { songs.push(entry); }
    }
    songs.sort_by(|a, b| a.file.cmp(&b.file));

    let stats = compute_stats(&songs);
    Ok(ScanResult { songs, stats })
}

fn compute_stats(songs: &[SongEntry]) -> ScanStats {
    fn group(songs: &[SongEntry], f: impl Fn(&SongEntry) -> Option<String>) -> FieldStats {
        let mut counts = HashMap::new();
        let mut missing = 0;
        for s in songs {
            match f(s) {
                Some(v) if !v.is_empty() => *counts.entry(v).or_insert(0) += 1,
                _ => missing += 1,
            }
        }
        FieldStats { counts, missing }
    }

    let artist = group(songs, |s| s.artist.clone());
    let album = group(songs, |s| s.album.clone());
    // FIX (escáner #1): antes se agrupaba solo por genre_canonical, así que
    // una canción con género escrito pero no reconocido por la whitelist
    // caía en "sin dato" aunque al hacer clic sí se viera un valor. Ahora
    // se usa el canónico si existe, y si no, el crudo: "sin dato" real
    // solo cuando NINGUNO de los dos existe.
    let genre = group(songs, |s| s.genre_canonical.clone().or_else(|| s.genre.clone()));
    let year = group(songs, |s| s.year.clone());

    let lyrics_have = songs.iter().filter(|s| s.has_lyrics).count();
    let cover_have = songs.iter().filter(|s| s.has_cover).count();
    let lyrics_sync_have = songs.iter().filter(|s| s.has_lyrics_sync).count();

    ScanStats {
        total: songs.len(),
        artist, album, genre, year,
        lyrics: HaveMissing { have: lyrics_have, missing: songs.len() - lyrics_have },
        cover: HaveMissing { have: cover_have, missing: songs.len() - cover_have },
        lyrics_sync: HaveMissing { have: lyrics_sync_have, missing: songs.len() - lyrics_sync_have },
    }
}

#[tauri::command]
pub fn md_clear_cache(folder: String) -> Result<(), String> {
    let cache_dir = PathBuf::from(&folder).join(".alejo_metadata_cache");
    if cache_dir.exists() {
        std::fs::remove_dir_all(&cache_dir)
            .map_err(|e| format!("No se pudo borrar el caché en {}: {e}", cache_dir.display()))?;
    }
    Ok(())
}

// NUEVO (Settings > Metadata Editor -- "al darle a la X de un metadato, que
// pregunte si quiero borrarlo en todas mis canciones"): antes "sacar" un
// campo de la lista de Settings solo apagaba la búsqueda/actualización
// automática de ESE campo hacia adelante -- las canciones que YA tenían
// ese dato en sus tags no se tocaban para nada. Esto es la otra mitad que
// pedía el usuario: de verdad borrar ese metadato de cada archivo de la
// carpeta, no solo dejar de buscarlo. No pasa por TagUpdates/
// write_song_tags de arriba porque esas dos cosas están armadas alrededor
// de "el usuario está editando UNA canción puntual con valores nuevos",
// no "recorrer una carpeta entera borrando un campo fijo" -- más simple
// tener esto aparte que forzar ese otro camino a un caso que no es el
// suyo.
#[derive(Serialize)]
pub struct ClearFieldResult {
    pub cleared: usize,
    pub total: usize,
    pub errors: Vec<String>,
}

fn clear_one_field(path: &Path, field: &str) -> Result<(), String> {
    let is_mp3 = ext_of(path) == "mp3";
    match field {
        // NUEVO (letra sincronizada): además del frame SYLT del propio
        // mp3, hay un .lrc al lado del archivo (ver write_lrc_sidecar) --
        // "borrar del todo" tiene que sacar los dos, no solo uno.
        "lyrics_sync" => {
            if is_mp3 { write_mp3_synced_lyrics(path, &[])?; }
            // write_lrc_sidecar(path, &[]) NO borra un .lrc ya existente a
            // propósito (ver su comentario -- "no encontré letra
            // sincronizada esta vez" durante una actualización normal no
            // debería borrar una que alguien puso a mano) -- aquí SÍ es lo
            // que se pidió de verdad ("borrar este metadato"), así que se
            // borra el archivo directo.
            let lrc_path = path.with_extension("lrc");
            if lrc_path.exists() {
                std::fs::remove_file(&lrc_path)
                    .map_err(|e| format!("No se pudo borrar {}: {e}", lrc_path.display()))?;
            }
            return Ok(());
        }
        "lyrics" if is_mp3 => return write_mp3_lyrics(path, ""),
        "cover" => {
            let mut tagged_file = Probe::open(path)
                .map_err(|e| format!("No se pudo abrir {}: {e}", path.display()))?
                .read()
                .map_err(|e| format!("No se pudo leer {}: {e}", path.display()))?;
            let Some(tag) = tagged_file.primary_tag_mut() else { return Ok(()) };
            // Todas las portadas, no solo CoverFront -- "borrar portada"
            // tiene que dejar el archivo sin ninguna imagen embebida.
            while !tag.pictures().is_empty() { tag.remove_picture(0); }
            return atomic_edit(path, |p| {
                tag.save_to_path(p, WriteOptions::default())
                    .map_err(|e| format!("No se pudo guardar {}: {e}", path.display()))
            });
        }
        _ => {}
    }
    let mut updates = TagUpdates::default();
    let empty = Some(String::new());
    match field {
        "artist" => updates.artist = empty,
        "title" => updates.title = empty,
        "album" => updates.album = empty,
        "genre" => updates.genre = empty,
        "year" => updates.year = empty,
        "track" | "tracknumber" => updates.tracknumber = empty,
        "lyrics" => updates.lyrics = empty, // aquí solo llega el caso no-mp3 (mp3 ya volvió arriba)
        other => return Err(format!("Campo desconocido: {other}")),
    }
    write_song_tags(path, &updates)
}

/// Recorre (sin bajar a subcarpetas, mismo alcance que el resto de
/// Metadata Editor) todos los archivos soportados de `folder` borrando
/// `field` de cada uno. Best-effort: un archivo que falle no frena a los
/// demás -- se junta en `errors` para que el usuario vea qué no se pudo
/// tocar (permisos, archivo en uso, etc.) sin perder el resto del trabajo.
#[tauri::command]
pub async fn md_clear_field_in_folder(folder: String, field: String) -> Result<ClearFieldResult, String> {
    let folder_path = PathBuf::from(&folder);
    let files = collect_audio_files(&folder_path).map_err(|e| format!("No se pudo leer la carpeta: {e}"))?;
    let total = files.len();
    let mut cleared = 0usize;
    let mut errors = Vec::new();
    for path in files {
        let field2 = field.clone();
        let result = tokio::task::spawn_blocking(move || clear_one_field(&path, &field2))
            .await
            .map_err(|e| e.to_string())?;
        match result {
            Ok(()) => cleared += 1,
            Err(e) => errors.push(e),
        }
    }
    Ok(ClearFieldResult { cleared, total, errors })
}

// ══════════════════════════════════════════════════════════════════════════
//  ACTUALIZAR CARPETA
// ══════════════════════════════════════════════════════════════════════════

// NUEVO (Settings > Metadata Editor -- "qué metadatos quiero"): antes la
// búsqueda/actualización online SIEMPRE intentaba los siete campos
// (álbum/año/género/pista/portada/letra), sin forma de apagar ninguno. Se
// lee UNA vez por corrida desde MusicMetadataUpdater/config.json (mismo
// archivo que ya usa Settings para todo lo demás de esta herramienta) --
// si el archivo no existe o el campo no está presente, el default es
// "activado" (comportamiento idéntico al de siempre) para no romper
// configuraciones guardadas antes de este cambio. "lyrics_sync" vive aquí
// también (mismo config.json) aunque hoy no lo usa esta canalización --
// lo consume get_synced_lyrics en lyrics/mod.rs, ver el comentario ahí.
#[derive(Deserialize, Clone, Copy)]
#[serde(default)]
pub(crate) struct EnabledFields {
    pub album: bool,
    pub year: bool,
    pub genre: bool,
    pub track: bool,
    pub cover: bool,
    pub lyrics: bool,
    pub lyrics_sync: bool,
}

impl Default for EnabledFields {
    fn default() -> Self {
        EnabledFields { album: true, year: true, genre: true, track: true, cover: true, lyrics: true, lyrics_sync: true }
    }
}

pub(crate) fn read_enabled_fields(app: &AppHandle) -> EnabledFields {
    let path = crate::user_data_dir(app).join("MusicMetadataUpdater").join("config.json");
    let Ok(s) = std::fs::read_to_string(&path) else { return EnabledFields::default() };
    let Ok(json) = serde_json::from_str::<serde_json::Value>(&s) else { return EnabledFields::default() };
    let Some(obj) = json.get("enabled_fields") else { return EnabledFields::default() };
    serde_json::from_value(obj.clone()).unwrap_or_default()
}

// NUEVO (diagnóstico -- "el texto pasa muy rápido, se eliminan las de
// arriba en cierto punto, y no puedo seleccionar el texto"): el panel de
// la interfaz solo guarda 200 líneas en el DOM y no es seleccionable (a
// propósito, ver .md-update-log) -- para diagnosticar un bug de verdad
// hace falta algo que sobreviva a la corrida COMPLETA. Esto duplica cada
// evento a un archivo de texto plano en disco, uno por línea con
// timestamp -- se va acumulando (append), nunca se borra solo. No cambia
// nada de lo que ya hacía esta función, es puro efecto secundario para
// poder leer el historial real después.
fn emit_update(app: &AppHandle, payload: serde_json::Value) {
    if let Ok(line) = serde_json::to_string(&payload) {
        let path = crate::user_data_dir(app).join("MusicMetadataUpdater").join("debug_log.txt");
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(&path) {
            use std::io::Write as _;
            let ts = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_millis())
                .unwrap_or(0);
            let _ = writeln!(f, "{ts} {line}");
        }
    }
    let _ = app.emit("md-update-event", payload);
}

async fn process_file(
    app: &AppHandle,
    path: &Path,
    online: bool,
    cache: Arc<Mutex<Cache>>,
    counters: Arc<Mutex<UpdateCounters>>,
    force_fields: &HashSet<String>,
    keys: &ApiKeys,
    enabled: &EnabledFields,
) {
    let file_name = path.file_name().and_then(|n| n.to_str()).unwrap_or("").to_string();
    let stem = Path::new(&file_name)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or(&file_name)
        .to_string();

    let Some(idx) = stem.find(" - ") else {
        emit_update(app, serde_json::json!({"type": "skip", "file": file_name, "reason": "formato incorrecto"}));
        counters.lock().await.skipped += 1;
        return;
    };
    let new_artist = stem[..idx].trim().to_string();
    let new_title = stem[idx + 3..].trim().to_string();

    // FIX (velocidad de "saltar canciones ya correctas"): antes de tocar
    // el archivo para nada, si ya se había confirmado "completo" en una
    // corrida anterior Y no cambió desde entonces (mismo mtime+tamaño
    // exactos, ver is_file_verified_complete), se salta aquí mismo -- sin
    // leer ni parsear tags con lofty. Solo aplica en modo online sin
    // forzar ningún campo (offline reescribe artista/título siempre que
    // haga falta, y forzar un campo implica que SÍ hay que revisar de
    // nuevo pase lo que pase).
    if online && force_fields.is_empty() {
        let verified = { cache.lock().await.is_file_verified_complete(path) };
        if verified {
            emit_update(app, serde_json::json!({"type": "skip", "file": file_name, "reason": "completo (sin cambios)"}));
            counters.lock().await.skipped += 1;
            return;
        }
    }

    let is_mp3 = ext_of(path) == "mp3";
    let p2 = path.to_path_buf();
    // FIX (letra sincronizada): antes se usaba read_song_tag (sin
    // duración) -- se cambia a read_song_full para tener duration_secs
    // disponible aquí mismo, sin abrir el archivo una tercera vez más
    // abajo (get_synced_lyrics lo usa para desambiguar candidatos y para
    // el reparto sintético de último recurso).
    let (tag, _bitrate, duration_secs) = match tokio::task::spawn_blocking(move || read_song_full(&p2)).await {
        Ok(t) => t, Err(_) => (SongTag::default(), None, None),
    };

    if !online {
        // Mismo bug/arreglo que el modo online (ver el comentario grande
        // más abajo, junto a needs_artist/needs_title): esto pisaba
        // artista/título con lo que dijera el nombre de archivo cada vez
        // que no coincidiera EXACTO con la etiqueta: sin mirar si la
        // etiqueta ya tenía algo bueno (el caso real que rompió 61
        // canciones: archivos viejos con el nombre "saneado", apóstrofe
        // cambiado por "_", mientras la etiqueta sí tenía el título
        // correcto). Ahora el nombre de archivo solo rellena lo que esté
        // vacío en la etiqueta.
        let artist_missing = tag.artist.as_deref().unwrap_or("").trim().is_empty();
        let title_missing = tag.title.as_deref().unwrap_or("").trim().is_empty();
        if !artist_missing && !title_missing {
            emit_update(app, serde_json::json!({"type": "skip", "file": file_name, "reason": "ya tiene artista/título"}));
            counters.lock().await.skipped += 1;
            return;
        }
        emit_update(app, serde_json::json!({"type": "processing", "file": file_name}));
        let updates = TagUpdates {
            artist: if artist_missing { Some(new_artist.clone()) } else { None },
            title: if title_missing { Some(new_title.clone()) } else { None },
            ..Default::default()
        };
        let p3 = path.to_path_buf();
        let res = tokio::task::spawn_blocking(move || write_song_tags(&p3, &updates)).await;
        match &res {
            Ok(Ok(())) => {
                emit_update(app, serde_json::json!({"type": "updated", "file": file_name, "artist": new_artist, "title": new_title, "details": {}, "from_cache": false}));
                counters.lock().await.updated += 1;
            }
            _ => {
                emit_update(app, serde_json::json!({"type": "error", "file": file_name, "message": describe_write_failure(&res)}));
                counters.lock().await.error += 1;
            }
        }
        return;
    }

    let cur_genre_valid = genero_es_valido(tag.genre.as_deref(), Some(&new_artist));
    let cur_album_valid = album_valido(tag.album.as_deref(), Some(&new_artist), Some(&new_title));

    // NUEVO (letra sincronizada): si el toggle está activo y el archivo es
    // mp3 pero todavía no tiene SYLT, esto YA NO cuenta como "completo" --
    // sin este chequeo, cualquier canción que ya tuviera el resto de los
    // campos (caso muy común en una biblioteca que ya se había pasado por
    // esta herramienta antes) se marcaba "completo" en la primerísima
    // línea de este bloque y la letra sincronizada nunca se llegaba ni
    // siquiera a intentar buscar, ni ahora ni en ninguna corrida futura.
    let sync_satisfied = !enabled.lyrics_sync || !is_mp3 || tag.has_lyrics_sync;

    if force_fields.is_empty()
        && tag.artist.as_deref() == Some(new_artist.as_str())
        && tag.title.as_deref() == Some(new_title.as_str())
        && cur_album_valid && cur_genre_valid
        && tag.year.is_some() && tag.has_lyrics && tag.has_cover
        && sync_satisfied
    {
        {
            let mut c = cache.lock().await;
            if c.get(&new_artist, &new_title).is_none() {
                c.set(&new_artist, &new_title, CacheEntry {
                    artist: Some(new_artist.clone()), title: Some(new_title.clone()),
                    album: tag.album.clone(),
                    year: tag.year.as_deref().and_then(|y| y.parse().ok()),
                    genre: tag.genre.clone(),
                    track: tag.track.as_deref().and_then(|t| t.parse().ok()),
                    cover_hash: None, lyrics: None, lyrics_ok: true, lyrics_sync_ok: Some(true),
                });
            }
            // NUEVO: marca este archivo puntual como "verificado completo
            // ahora mismo" -- la próxima corrida lo salta de una si sigue
            // con el mismo mtime+tamaño, ver is_file_verified_complete.
            c.mark_file_complete(path);
        }
        emit_update(app, serde_json::json!({"type": "skip", "file": file_name, "reason": "completo"}));
        counters.lock().await.skipped += 1;
        return;
    }

    // Bug real (reporte del usuario, con daño de verdad: 61 canciones con
    // el apóstrofe reemplazado por "_" en el título): esto comparaba
    // "¿la etiqueta coincide EXACTO con lo que dice el nombre de
    // archivo?" y, si no, pisaba la etiqueta con la versión parseada del
    // archivo: sin importar si la etiqueta ya tenía algo bueno. Muchos
    // archivos vienen de descargas viejas con el nombre "saneado" (el
    // apóstrofe cambiado por "_" porque en algún momento alguna
    // herramienta lo sacó del nombre de archivo), mientras la ETIQUETA sí
    // tenía el título real con apóstrofe: esto los igualaba pisando la
    // etiqueta buena con la versión rota del nombre de archivo. El nombre
    // de archivo ahora solo RELLENA artista/título si la etiqueta está
    // vacía: nunca pisa una que ya tiene algo. Para forzar el resync
    // desde el nombre de archivo a mano en un caso puntual, sigue estando
    // el checkbox de "forzar campos".
    let needs_artist = tag.artist.as_deref().unwrap_or("").trim().is_empty()
        || force_fields.contains("artist");
    let needs_title = tag.title.as_deref().unwrap_or("").trim().is_empty()
        || force_fields.contains("title");
    let mut needs_album = !cur_album_valid || force_fields.contains("album");
    let mut needs_genre = !cur_genre_valid || force_fields.contains("genre");
    let mut needs_year = tag.year.is_none() || force_fields.contains("year");
    let mut needs_cover = !tag.has_cover || force_fields.contains("cover");
    let mut needs_lyrics = !tag.has_lyrics || force_fields.contains("lyrics");
    // NUEVO (letra sincronizada): mismo patrón que needs_lyrics -- "hace
    // falta" si el mp3 todavía no tiene SYLT (o si se fuerza a mano). Nunca
    // se activa en formatos que no sean mp3 (SYLT no existe ahí).
    let mut needs_lyrics_sync = is_mp3 && (!tag.has_lyrics_sync || force_fields.contains("lyrics_sync"));

    // NUEVO (Settings > Metadata Editor -- "poder desactivar la letra o lo
    // que sea si quiero"): un campo desactivado en Configuración se
    // respeta SIEMPRE, incluso si el usuario lo marcó en "forzar campos"
    // para esta corrida puntual -- desactivarlo en Configuración es la
    // señal más explícita ("nunca busques esto"), así que gana.
    if !enabled.album { needs_album = false; }
    if !enabled.genre { needs_genre = false; }
    if !enabled.year { needs_year = false; }
    if !enabled.cover { needs_cover = false; }
    if !enabled.lyrics { needs_lyrics = false; }
    if !enabled.lyrics_sync { needs_lyrics_sync = false; }

    // FIX (metadata #1, ronda nueva): "sigue diciendo sin encontrar los
    // mismos en cada ronda, como si no se guardara el cache" -- pasaba de
    // verdad. search_all() SIEMPRE escribe su resultado en el cache, tenga
    // lo que tenga (ver más abajo, c.set(...) con album/genre/year en None
    // si de verdad no se encontró nada) -- pero álbum/género/año solo
    // apagaban su "needs_X" cuando el campo cacheado tenía VALOR
    // (c.album.is_some()). Si una búsqueda anterior ya había confirmado
    // que esa canción no tiene álbum/género/año en ninguna fuente, el
    // campo seguía en None para siempre, "needs_X" nunca se apagaba, y
    // cada ronda volvía a llamar a search_all() de cero para la MISMA
    // canción -- mismo resultado, mismo "sin encontrar", sin parar nunca.
    // lyrics y portada YA evitaban esto bien (lyrics_ok / cover_hash como
    // señal de "esto ya se intentó", sin importar si encontró algo) --
    // álbum/género/año ahora usan la misma idea: CUALQUIER entrada de
    // cache para este artista+título ya significa "esto se buscó de
    // verdad", así que no hace falta repetirlo salvo que el usuario fuerce
    // ese campo a mano (forceFields).
    let cached = { cache.lock().await.get(&new_artist, &new_title).cloned() };
    if let Some(c) = &cached {
        if needs_lyrics && !force_fields.contains("lyrics") && !c.lyrics_ok { needs_lyrics = false; }
        if needs_cover && !force_fields.contains("cover") && c.cover_hash.is_none() { needs_cover = false; }
        if needs_album && !force_fields.contains("album") { needs_album = false; }
        if needs_genre && !force_fields.contains("genre") { needs_genre = false; }
        if needs_year && !force_fields.contains("year") { needs_year = false; }
        if needs_lyrics_sync && !force_fields.contains("lyrics_sync") && c.lyrics_sync_ok == Some(false) { needs_lyrics_sync = false; }
    }

    let nothing_to_do = !(needs_artist || needs_title || needs_album || needs_genre || needs_year || needs_cover || needs_lyrics || needs_lyrics_sync);
    if nothing_to_do {
        let better_album = if enabled.album { cached.as_ref().and_then(|c| c.album.clone()) } else { None };
        let better_genre = if enabled.genre { cached.as_ref().and_then(|c| c.genre.clone()) } else { None };
        let better_year = if enabled.year { cached.as_ref().and_then(|c| c.year) } else { None };
        let will_write = (better_album.is_some() && tag.album != better_album)
            || (better_genre.is_some() && !cur_genre_valid)
            || (better_year.is_some() && tag.year.is_none());
        if will_write {
            emit_update(app, serde_json::json!({"type": "processing", "file": file_name}));
            let updates = TagUpdates {
                artist: Some(new_artist.clone()), title: Some(new_title.clone()),
                album: better_album.or(tag.album.clone()),
                genre: better_genre.or(tag.genre.clone()),
                year: better_year.map(|y| y.to_string()).or(tag.year.clone()),
                tracknumber: cached.as_ref().and_then(|c| c.track).map(|t| t.to_string()).or(tag.track.clone()),
                ..Default::default()
            };
            let p3 = path.to_path_buf();
            let res = tokio::task::spawn_blocking(move || write_song_tags(&p3, &updates)).await;
            match &res {
                Ok(Ok(())) => {
                    emit_update(app, serde_json::json!({"type": "updated", "file": file_name, "artist": new_artist, "title": new_title, "details": {}, "from_cache": true}));
                    let mut c = counters.lock().await;
                    c.updated += 1;
                }
                _ => {
                    emit_update(app, serde_json::json!({"type": "error", "file": file_name, "message": describe_write_failure(&res)}));
                    counters.lock().await.error += 1;
                }
            }
        } else {
            emit_update(app, serde_json::json!({"type": "skip", "file": file_name, "reason": "sin cambios"}));
            counters.lock().await.skipped += 1;
        }
        return;
    }

    emit_update(app, serde_json::json!({"type": "processing", "file": file_name}));
    // NUEVO (letra sincronizada): no depende de search_all (fuentes
    // totalmente distintas -- ver lyrics/) así que se lanza en paralelo con
    // ella en vez de en cadena, para no sumar su latencia a la de las
    // otras ocho fuentes que ya corre search_all.
    let (info, sync_resp) = tokio::join!(
        search_all(&new_artist, &new_title, cache.clone(), !force_fields.is_empty(), keys),
        async {
            if !needs_lyrics_sync {
                return None;
            }
            Some(
                crate::lyrics::get_synced_lyrics(
                    app.clone(),
                    new_artist.clone(),
                    new_title.clone(),
                    tag.album.clone(),
                    duration_secs,
                )
                .await,
            )
        }
    );

    let apply_album = if needs_album { info.album.clone() } else { None };
    let apply_genre = if needs_genre { info.genre.clone() } else { None };
    let apply_year = if needs_year { info.year } else { None };
    let apply_track = if needs_album && enabled.track { info.track } else { None };
    let apply_cover = if needs_cover { info.cover.clone() } else { None };
    let apply_lyrics = if needs_lyrics { info.lyrics.clone() } else { None };

    // Solo se escribe sincronía REAL en el archivo -- si únicamente hay
    // reparto sintético (o nada), no se persiste nada aquí (ver el
    // comentario de diseño en lyrics/mod.rs sobre por qué eso nunca debe
    // tratarse igual que sincronía real).
    let mut apply_lyrics_sync: Option<Vec<(u64, String)>> = None;
    if needs_lyrics_sync {
        let mut found_real = false;
        if let Some(Ok(resp)) = &sync_resp {
            for w in &resp.warnings {
                emit_update(app, serde_json::json!({"type": "warning", "file": file_name, "message": w}));
            }
            if let Some(r) = &resp.result {
                if r.is_real_sync && !r.lines.is_empty() {
                    found_real = true;
                    apply_lyrics_sync = Some(r.lines.iter().map(|l| (l.time_ms, l.text.clone())).collect());
                }
            }
        }
        // Se marca como "ya intentado" en el caché tanto si se encontró
        // como si no -- así una canción sin sincronía real disponible en
        // ninguna fuente no se vuelve a intentar en cada corrida (mismo
        // trato que lyrics_ok). Se hace DESPUÉS del join de arriba a
        // propósito, para no pisar lo que search_all() ya haya guardado en
        // esta misma entrada de caché (ver el comentario junto a
        // prev_sync_ok dentro de search_all).
        let mut c = cache.lock().await;
        if let Some(mut entry) = c.get(&new_artist, &new_title).cloned() {
            entry.lyrics_sync_ok = Some(found_real);
            c.set(&new_artist, &new_title, entry);
            let _ = c.save();
        }
    }

    let changed = needs_artist || needs_title || apply_album.is_some() || apply_genre.is_some()
        || apply_year.is_some() || apply_cover.is_some() || apply_lyrics.is_some() || apply_lyrics_sync.is_some();
    if !changed {
        // FIX (actualizador #3): esta rama solo se alcanza DESPUÉS de haber
        // llamado a search_all (líneas arriba): es decir, sí se buscó en
        // línea y no se encontró nada aplicable. Antes esto se reportaba
        // como "skip"/"sin cambios", indistinguible de una canción que ni
        // siquiera necesitaba búsqueda. Ahora se distingue como "sin
        // encontrar" para que el usuario sepa que sí se intentó.
        emit_update(app, serde_json::json!({"type": "not_found", "file": file_name}));
        counters.lock().await.not_found += 1;
        return;
    }

    let cover_b64 = apply_cover.as_ref().map(|bytes| {
        use base64::Engine as _;
        base64::engine::general_purpose::STANDARD.encode(bytes)
    });

    let updates = TagUpdates {
        artist: Some(new_artist.clone()),
        title: Some(new_title.clone()),
        album: apply_album.clone().or(tag.album.clone()),
        genre: apply_genre.clone().or(tag.genre.clone()),
        year: apply_year.map(|y| y.to_string()).or(tag.year.clone()),
        tracknumber: apply_track.map(|t| t.to_string()).or(tag.track.clone()),
        lyrics: apply_lyrics.clone(),
        lyrics_sync: apply_lyrics_sync.clone(),
        cover: cover_b64.map(|data| CoverInput { mime: "image/jpeg".to_string(), data }),
    };

    let p3 = path.to_path_buf();
    let res = tokio::task::spawn_blocking(move || write_song_tags(&p3, &updates)).await;
    match &res {
        Ok(Ok(())) => {
            let mut details = serde_json::Map::new();
            if let Some(a) = &apply_album { details.insert("album".into(), serde_json::json!(a)); }
            if let Some(g) = &apply_genre { details.insert("genre".into(), serde_json::json!(g)); }
            if let Some(y) = apply_year { details.insert("year".into(), serde_json::json!(y)); }
            if apply_cover.is_some() { details.insert("cover".into(), serde_json::json!(true)); }
            if apply_lyrics.is_some() { details.insert("lyrics".into(), serde_json::json!(true)); }
            if apply_lyrics_sync.is_some() { details.insert("lyrics_sync".into(), serde_json::json!(true)); }
            emit_update(app, serde_json::json!({
                "type": "updated", "file": file_name, "artist": new_artist, "title": new_title,
                "details": details, "from_cache": info.from_cache
            }));
            let mut c = counters.lock().await;
            c.updated += 1;
        }
        _ => {
            emit_update(app, serde_json::json!({"type": "error", "file": file_name, "message": describe_write_failure(&res)}));
            counters.lock().await.error += 1;
        }
    }
}

#[tauri::command]
pub async fn md_update_folder(
    app: AppHandle,
    folder: String,
    mode: String,
    workers: u32,
    force_fields: Option<Vec<String>>,
) -> Result<UpdateCounters, String> {
    crate::genre_taxonomy::ensure_loaded(&app);

    let folder_path = PathBuf::from(&folder);
    let files = collect_audio_files(&folder_path).map_err(|e| format!("No se pudo leer la carpeta: {e}"))?;
    let total = files.len();

    {
        // Lee las etiquetas de todos los archivos: trabajo de disco, fuera del runtime async.
        let (fp, fl) = (folder_path.clone(), files.clone());
        let _ = tauri::async_runtime::spawn_blocking(move || snapshot_tags(&fp, &fl)).await;
    }

    let mut cache = Cache::new(&folder_path);
    cache.load().map_err(|e| e.to_string())?;
    let cache = Arc::new(Mutex::new(cache));

    let online = mode == "online";
    let workers = workers.clamp(1, 12) as usize;
    let force: Arc<HashSet<String>> = Arc::new(force_fields.unwrap_or_default().into_iter().collect());
    let enabled: Arc<EnabledFields> = Arc::new(read_enabled_fields(&app));
    let counters = Arc::new(Mutex::new(UpdateCounters::default()));
    let done = Arc::new(AtomicUsize::new(0));

    let stored_keys = crate::api_keys::get_api_keys(app.clone()).unwrap_or_default();
    let spotify_id = stored_keys.get("SPOTIFY_CLIENT_ID").cloned().unwrap_or_default();
    let spotify_secret = stored_keys.get("SPOTIFY_CLIENT_SECRET").cloned().unwrap_or_default();
    let spotify_token = spotify_get_token(&spotify_id, &spotify_secret).await.unwrap_or_default();
    let keys: Arc<ApiKeys> = Arc::new(ApiKeys {
        discogs_token: stored_keys.get("DISCOGS_TOKEN").cloned().unwrap_or_default(),
        lastfm_key: stored_keys.get("LASTFM_KEY").cloned().unwrap_or_default(),
        spotify_token,
    });

    emit_update(&app, serde_json::json!({"type": "start", "total": total}));

    let sem = Arc::new(Semaphore::new(workers.max(1)));
    let mut set = JoinSet::new();

    for path in files {
        let permit = sem.clone().acquire_owned().await.map_err(|e| e.to_string())?;
        let app2 = app.clone();
        let cache2 = cache.clone();
        let counters2 = counters.clone();
        let done2 = done.clone();
        let force2 = force.clone();
        let keys2 = keys.clone();
        let enabled2 = enabled.clone();
        set.spawn(async move {
            let _permit = permit;
            process_file(&app2, &path, online, cache2.clone(), counters2, &force2, &keys2, &enabled2).await;
            let n = done2.fetch_add(1, Ordering::SeqCst) + 1;
            emit_update(&app2, serde_json::json!({"type": "progress", "done": n, "total": total}));
            // FIX (velocidad): esto guardaba el cache ENTERO (que solo
            // crece) después de CADA archivo -- para una biblioteca grande
            // son miles de reescrituras completas del mismo JSON, la mayor
            // parte del tiempo total se iba en esto y no en trabajo real.
            // Ahora se guarda cada 25 canciones (más el guardado final de
            // siempre) -- suficiente para no perder demasiado si el
            // proceso se corta a mitad, sin pagar el costo en cada una.
            if n % 25 == 0 {
                let _ = cache2.lock().await.save();
            }
        });
    }
    while set.join_next().await.is_some() {}

    {
        let c = cache.lock().await;
        let _ = c.save();
    }

    let final_counters = counters.lock().await.clone();
    emit_update(&app, serde_json::json!({"type": "done", "counters": final_counters}));
    Ok(final_counters)
}


// ══════════════════════════════════════════════════════════════════════════
//  COPIA DE SEGURIDAD DE ETIQUETAS + "DESHACER ÚLTIMA ACTUALIZACIÓN"
//  Antes de cada actualización de carpeta se guardan las etiquetas de texto
//  (artista, álbum, título, género, año, pista) de todos sus archivos. Solo
//  se conserva la última por carpeta. No cubre portadas ni letras (son
//  datos grandes); la interfaz lo dice.
// ══════════════════════════════════════════════════════════════════════════

#[derive(Serialize, Deserialize, Clone)]
struct TagSnap {
    path: String,
    artist: Option<String>,
    album: Option<String>,
    title: Option<String>,
    genre: Option<String>,
    year: Option<String>,
    track: Option<String>,
}

#[derive(Serialize, Deserialize)]
struct TagBackup {
    created: u64,
    files: Vec<TagSnap>,
}

#[derive(Serialize)]
pub struct BackupInfo {
    pub created: u64,
    pub count: usize,
}

#[derive(Serialize)]
pub struct UndoResult {
    pub restored: usize,
    pub unchanged: usize,
    pub failed: usize,
}

fn backup_path_for(folder: &Path) -> PathBuf {
    // FNV-1a: estable entre versiones de Rust (DefaultHasher no lo garantiza).
    let mut h: u64 = 0xcbf29ce484222325;
    for b in folder.to_string_lossy().bytes() {
        h ^= b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    let base = dirs::data_dir().unwrap_or_else(std::env::temp_dir);
    base.join("atelier").join("tag-backups").join(format!("{h:016x}.json"))
}

fn snapshot_tags(folder: &Path, files: &[PathBuf]) {
    let snaps: Vec<TagSnap> = files.iter().map(|f| {
        let t = read_song_tag(f);
        TagSnap {
            path: f.to_string_lossy().to_string(),
            artist: t.artist, album: t.album, title: t.title,
            genre: t.genre, year: t.year, track: t.track,
        }
    }).collect();
    let created = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    let bk = TagBackup { created, files: snaps };
    let path = backup_path_for(folder);
    if let Some(dir) = path.parent() { let _ = std::fs::create_dir_all(dir); }
    if let Ok(json) = serde_json::to_string(&bk) {
        let tmp = path.with_extension("json.tmp");
        if std::fs::write(&tmp, json).is_ok() { let _ = std::fs::rename(&tmp, &path); }
    }
}

fn load_backup(folder: &Path) -> Option<TagBackup> {
    let s = std::fs::read_to_string(backup_path_for(folder)).ok()?;
    serde_json::from_str(&s).ok()
}

#[tauri::command]
pub fn md_backup_info(folder: String) -> Option<BackupInfo> {
    load_backup(Path::new(&folder)).map(|b| BackupInfo { created: b.created, count: b.files.len() })
}

#[tauri::command]
pub async fn md_undo_last_update(folder: String) -> Result<UndoResult, String> {
    let folder_path = PathBuf::from(&folder);
    let bk = load_backup(&folder_path).ok_or("No hay una actualización anterior que deshacer en esta carpeta")?;
    tauri::async_runtime::spawn_blocking(move || {
        let mut res = UndoResult { restored: 0, unchanged: 0, failed: 0 };
        for snap in &bk.files {
            let p = Path::new(&snap.path);
            if !p.is_file() { res.failed += 1; continue; }
            let cur = read_song_tag(p);
            let same = cur.artist == snap.artist && cur.album == snap.album && cur.title == snap.title
                && cur.genre == snap.genre && cur.year == snap.year && cur.track == snap.track;
            if same { res.unchanged += 1; continue; }
            // Some("") vacía el campo: así también se deshace "se agregó un dato que no había".
            let blank = |o: &Option<String>| Some(o.clone().unwrap_or_default());
            let up = TagUpdates {
                artist: blank(&snap.artist), title: blank(&snap.title), album: blank(&snap.album),
                genre: blank(&snap.genre), year: blank(&snap.year), tracknumber: blank(&snap.track),
                ..Default::default()
            };
            match write_song_tags(p, &up) { Ok(()) => res.restored += 1, Err(_) => res.failed += 1 }
        }
        if res.failed == 0 {
            let _ = std::fs::remove_file(backup_path_for(&folder_path));
        }
        // Lo marcado como "completo" ya no es cierto: la próxima actualización revisa todo de nuevo.
        let _ = std::fs::remove_file(folder_path.join(".alejo_metadata_cache").join("file_state.json"));
        res
    }).await.map_err(|e| e.to_string())
}

// ══════════════════════════════════════════════════════════════════════════
//  COMANDOS SUELTOS
// ══════════════════════════════════════════════════════════════════════════

#[tauri::command]
pub fn md_read_tags(path: String) -> Result<SongTag, String> {
    Ok(read_song_tag(Path::new(&path)))
}

#[tauri::command]
pub fn md_write_tags(path: String, updates: TagUpdates) -> Result<(), String> {
    write_song_tags(Path::new(&path), &updates)
}

#[tauri::command]
pub fn md_get_cover(path: String) -> Result<Option<CoverOutput>, String> {
    use base64::Engine as _;
    let cover = get_cover_bytes(Path::new(&path))?;
    Ok(cover.map(|(mime, bytes)| CoverOutput {
        mime,
        data: base64::engine::general_purpose::STANDARD.encode(bytes),
    }))
}

#[tauri::command]
pub fn md_get_lyrics(path: String) -> Result<Option<String>, String> {
    get_lyrics_text(Path::new(&path))
}

#[derive(Serialize)]
pub struct RenameResult {
    pub success: bool,
    pub new_path: Option<String>,
    pub message: Option<String>,
}

// ══════════════════════════════════════════════════════════════════════════
//  NOMBRE DE ARCHIVO ≠ ETIQUETAS
// ══════════════════════════════════════════════════════════════════════════
// El flujo de actualización toma "Artista - Título" del nombre del archivo.
// Si alguien renombró un archivo desde el explorador (o cambió sus etiquetas
// con otro programa), nombre y etiquetas dejan de coincidir. Esto lo detecta
// antes de actualizar para que se decida qué manda, sin aplicar nada solo.

#[derive(Serialize)]
pub struct NameMismatch {
    pub path: String,
    pub file: String,
    pub name_artist: String,
    pub name_title: String,
    pub tag_artist: String,
    pub tag_title: String,
}

/// Forma comparable: solo letras y números en minúscula. Ignora signos,
/// espacios y los caracteres que el sistema de archivos no admite.
fn fold_cmp(s: &str) -> String {
    s.chars().filter(|c| c.is_alphanumeric()).flat_map(|c| c.to_lowercase()).collect()
}

#[tauri::command]
pub async fn md_name_mismatches(folder: String) -> Result<Vec<NameMismatch>, String> {
    tokio::task::spawn_blocking(move || {
        let files = collect_audio_files(Path::new(&folder)).map_err(|e| format!("No se pudo leer la carpeta: {e}"))?;
        let mut out = Vec::new();
        for path in files {
            let file = path.file_name().and_then(|n| n.to_str()).unwrap_or("").to_string();
            let stem = path.file_stem().and_then(|s| s.to_str()).unwrap_or("").to_string();
            let Some(idx) = stem.find(" - ") else { continue };
            let name_artist = stem[..idx].trim().to_string();
            let name_title = stem[idx + 3..].trim().to_string();
            let tag = read_song_tag(&path);
            let tag_artist = tag.artist.clone().unwrap_or_default();
            let tag_title = tag.title.clone().unwrap_or_default();
            // Sin etiquetas de artista ni título no hay nada con qué comparar:
            // la actualización las llena desde el nombre.
            if tag_artist.trim().is_empty() && tag_title.trim().is_empty() { continue; }
            let name_key = fold_cmp(&format!("{name_artist}{name_title}"));
            let tag_key = fold_cmp(&format!("{tag_artist}{tag_title}"));
            if name_key != tag_key {
                out.push(NameMismatch {
                    path: path.to_string_lossy().to_string(),
                    file, name_artist, name_title, tag_artist, tag_title,
                });
            }
        }
        Ok(out)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Resuelve un desacuerdo: `name` escribe en las etiquetas lo que dice el
/// nombre del archivo; `tag` renombra el archivo según las etiquetas.
/// Devuelve la ruta final del archivo.
#[tauri::command]
pub async fn md_apply_name_choice(path: String, choice: String) -> Result<String, String> {
    tokio::task::spawn_blocking(move || -> Result<String, String> {
        let p = PathBuf::from(&path);
        match choice.as_str() {
            "name" => {
                let stem = p.file_stem().and_then(|s| s.to_str()).unwrap_or("").to_string();
                let idx = stem.find(" - ").ok_or("El nombre no tiene el formato 'Artista - Título'")?;
                let mut up = TagUpdates::default();
                up.artist = Some(stem[..idx].trim().to_string());
                up.title = Some(stem[idx + 3..].trim().to_string());
                write_song_tags(&p, &up)?;
                Ok(path)
            }
            "tag" => {
                let tag = read_song_tag(&p);
                let (a, t) = (tag.artist.unwrap_or_default(), tag.title.unwrap_or_default());
                if a.trim().is_empty() || t.trim().is_empty() {
                    return Err("Las etiquetas no tienen artista y título completos".to_string());
                }
                let r = rename_file_impl(&path, &format!("{} - {}", a.trim(), t.trim()))?;
                if r.success { Ok(r.new_path.unwrap_or(path)) } else { Err(r.message.unwrap_or_else(|| "No se pudo renombrar".to_string())) }
            }
            _ => Ok(path),
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn md_rename_file(path: String, new_name: String) -> Result<RenameResult, String> {
    tokio::task::spawn_blocking(move || rename_file_impl(&path, &new_name))
        .await
        .map_err(|e| e.to_string())?
}

fn rename_file_impl(path: &str, new_name: &str) -> Result<RenameResult, String> {
    let old = Path::new(path);
    let parent = match old.parent() {
        Some(p) => p,
        None => {
            return Ok(RenameResult {
                success: false,
                new_path: None,
                message: Some("Ruta inválida".to_string()),
            })
        }
    };

    const WIN_INVALID: &[char] = &['<', '>', ':', '"', '/', '\\', '|', '?', '*'];
    let clean: String = new_name
        .chars()
        .filter(|c| !WIN_INVALID.contains(c) && !c.is_control())
        .collect();
    let clean = clean.trim().to_string();
    if clean.is_empty() {
        return Ok(RenameResult {
            success: false,
            new_path: None,
            message: Some("Nombre vacío".to_string()),
        });
    }

    let ext = old.extension().and_then(|e| e.to_str()).unwrap_or("");
    let mut new_path = parent.join(format!("{clean}.{ext}"));

    if new_path == old {
        return Ok(RenameResult {
            success: true,
            new_path: Some(old.to_string_lossy().to_string()),
            message: None,
        });
    }

    // En sistemas de archivos case-insensitive (Windows/macOS), un renombrado
    // que solo cambia mayúsculas/minúsculas hace que `new_path.exists()` dé
    // true contra el propio archivo -- sin este chequeo, eso disparaba el
    // "(1)" de más abajo aunque no exista ninguna otra copia real.
    let is_same_file = new_path.exists()
        && std::fs::canonicalize(&new_path)
            .and_then(|a| std::fs::canonicalize(old).map(|b| a == b))
            .unwrap_or(false);

    if !is_same_file {
        let mut counter = 1;
        while new_path.exists() {
            new_path = parent.join(format!("{clean} ({counter}).{ext}"));
            counter += 1;
        }
    }

    match std::fs::rename(old, &new_path) {
        Ok(()) => Ok(RenameResult {
            success: true,
            new_path: Some(new_path.to_string_lossy().to_string()),
            message: None,
        }),
        Err(e) => Ok(RenameResult {
            success: false,
            new_path: None,
            message: Some(e.to_string()),
        }),
    }
}

#[tauri::command]
pub async fn md_update_single(app: AppHandle, path: String) -> Result<SongEntry, String> {
    crate::genre_taxonomy::ensure_loaded(&app);

    let p = PathBuf::from(&path);
    let file_name = p
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("")
        .to_string();
    let stem = Path::new(&file_name)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or(&file_name)
        .to_string();

    let idx = stem.find(" - ").ok_or_else(|| {
        "El archivo debe tener el formato 'Artista - Título' antes de re-buscar. Renómbralo primero.".to_string()
    })?;
    let artist = stem[..idx].trim().to_string();
    let title = stem[idx + 3..].trim().to_string();

    if artist.is_empty() || title.is_empty() {
        return Err("No se pudo extraer artista/título del nombre del archivo.".to_string());
    }

    let folder = p
        .parent()
        .ok_or_else(|| "Ruta inválida".to_string())?
        .to_path_buf();
    let mut cache_obj = Cache::new(&folder);
    cache_obj.load().map_err(|e| e.to_string())?;
    let cache = Arc::new(Mutex::new(cache_obj));

    let stored_keys = crate::api_keys::get_api_keys(app.clone()).unwrap_or_default();
    let spotify_id = stored_keys.get("SPOTIFY_CLIENT_ID").cloned().unwrap_or_default();
    let spotify_secret = stored_keys
        .get("SPOTIFY_CLIENT_SECRET")
        .cloned()
        .unwrap_or_default();
    let spotify_token = spotify_get_token(&spotify_id, &spotify_secret)
        .await
        .unwrap_or_default();
    let keys = ApiKeys {
        discogs_token: stored_keys.get("DISCOGS_TOKEN").cloned().unwrap_or_default(),
        lastfm_key: stored_keys.get("LASTFM_KEY").cloned().unwrap_or_default(),
        spotify_token,
    };

    let enabled = read_enabled_fields(&app);
    let is_mp3 = ext_of(&p) == "mp3";
    let (pre_tag, _pre_bitrate, duration_secs) = read_song_full(&p);
    let want_sync = enabled.lyrics_sync && is_mp3;

    let (info, sync_resp) = tokio::join!(
        search_all(&artist, &title, cache.clone(), true, &keys),
        async {
            if !want_sync {
                return None;
            }
            Some(
                crate::lyrics::get_synced_lyrics(app.clone(), artist.clone(), title.clone(), pre_tag.album.clone(), duration_secs)
                    .await,
            )
        }
    );

    // Mismo criterio que en process_file: solo se escribe sincronía REAL.
    let mut apply_lyrics_sync: Option<Vec<(u64, String)>> = None;
    if want_sync {
        if let Some(Ok(resp)) = &sync_resp {
            for w in &resp.warnings {
                let _ = app.emit("md-update-event", serde_json::json!({"type": "warning", "file": file_name, "message": w}));
            }
            if let Some(r) = &resp.result {
                if r.is_real_sync && !r.lines.is_empty() {
                    apply_lyrics_sync = Some(r.lines.iter().map(|l| (l.time_ms, l.text.clone())).collect());
                }
            }
        }
    }

    let cover_b64 = if enabled.cover {
        info.cover.as_ref().map(|bytes| {
            use base64::Engine as _;
            base64::engine::general_purpose::STANDARD.encode(bytes)
        })
    } else {
        None
    };

    // Mismo criterio que process_file (ver el comentario grande junto a
    // needs_artist/needs_title ahí): el nombre de archivo solo rellena
    // artista/título si la etiqueta está vacía, nunca pisa uno que ya
    // tiene algo -- ni siquiera aquí, en el "re-buscar esta canción
    // puntual", donde antes se pisaba siempre sin excepción.
    let updates = TagUpdates {
        artist: if pre_tag.artist.as_deref().unwrap_or("").trim().is_empty() { Some(artist.clone()) } else { None },
        title: if pre_tag.title.as_deref().unwrap_or("").trim().is_empty() { Some(title.clone()) } else { None },
        album: if enabled.album { info.album.clone() } else { None },
        genre: if enabled.genre { info.genre.clone() } else { None },
        year: if enabled.year { info.year.map(|y| y.to_string()) } else { None },
        tracknumber: if enabled.track { info.track.map(|t| t.to_string()) } else { None },
        lyrics: if enabled.lyrics { info.lyrics.clone() } else { None },
        lyrics_sync: apply_lyrics_sync,
        cover: cover_b64.map(|data| CoverInput {
            mime: "image/jpeg".to_string(),
            data,
        }),
    };

    write_song_tags(&p, &updates)?;

    let (tag, bitrate, duration_secs) = read_song_full(&p);
    let size_kb = std::fs::metadata(&p).map(|m| m.len() / 1024).unwrap_or(0);
    let genre_canonical = tag.genre
        .as_deref()
        .and_then(|g| crate::genre_taxonomy::normalize_genre_tag(g, tag.artist.as_deref()));

    Ok(SongEntry {
        file: p
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("")
            .to_string(),
        path: p.to_string_lossy().to_string(),
        artist: tag.artist,
        album: tag.album,
        title: tag.title,
        genre: tag.genre,
        genre_canonical,
        year: tag.year,
        track: tag.track,
        has_lyrics: tag.has_lyrics,
        has_cover: tag.has_cover,
        has_lyrics_sync: tag.has_lyrics_sync,
        size_kb,
        bitrate_kbps: bitrate,
        quality_flag: bitrate.map(|b| !bitrate_is_standard(b)).unwrap_or(false),
        duration_secs,
    })
}

// ══════════════════════════════════════════════════════════════════════════
//  análisis de espectro de audio: OPCIONAL, bajo demanda.
// ══════════════════════════════════════════════════════════════════════════

#[derive(Serialize, Clone)]
pub struct SpectrumResult {
    pub path: String,
    pub cutoff_hz: u32,
    pub estimated_bitrate_kbps: u32,
    pub reported_bitrate_kbps: Option<u32>,
    pub mismatch: bool,
}

fn estimate_bitrate_from_cutoff(cutoff_hz: u32) -> u32 {
    match cutoff_hz {
        0..=11_000 => 64,
        11_001..=15_000 => 96,
        15_001..=16_500 => 128,
        16_501..=18_000 => 160,
        18_001..=19_500 => 192,
        19_501..=20_500 => 224,
        20_501..=21_500 => 256,
        _ => 320,
    }
}

fn spectrum_max_samples() -> usize {
    480_000
}

fn decode_center_samples(path: &Path, max_samples: usize) -> Result<(Vec<f32>, u32), String> {
    let file = std::fs::File::open(path).map_err(|e| e.to_string())?;
    let mss = MediaSourceStream::new(Box::new(file), Default::default());

    let mut hint = Hint::new();
    if let Some(ext) = path.extension().and_then(|e| e.to_str()) {
        hint.with_extension(ext);
    }

    let probed = symphonia::default::get_probe()
        .format(&hint, mss, &FormatOptions::default(), &MetadataOptions::default())
        .map_err(|e| format!("No se pudo abrir {}: {e}", path.display()))?;

    let mut format = probed.format;
    let (track_id, sample_rate, mut decoder) = {
        let track = format
            .tracks()
            .iter()
            .find(|t| t.codec_params.codec != CODEC_TYPE_NULL)
            .ok_or_else(|| "No se encontró ninguna pista de audio decodificable".to_string())?;
        let track_id = track.id;
        let sample_rate = track.codec_params.sample_rate.unwrap_or(44100);
        let decoder = symphonia::default::get_codecs()
            .make(&track.codec_params, &DecoderOptions::default())
            .map_err(|e| e.to_string())?;
        (track_id, sample_rate, decoder)
    };

    let mut all_samples: Vec<f32> = Vec::new();
    loop {
        let packet = match format.next_packet() {
            Ok(p) => p,
            Err(_) => break,
        };
        if packet.track_id() != track_id { continue; }
        match decoder.decode(&packet) {
            Ok(decoded) => {
                let spec = *decoded.spec();
                let mut buf = SampleBuffer::<f32>::new(decoded.capacity() as u64, spec);
                buf.copy_interleaved_ref(decoded);
                let channels = spec.channels.count().max(1);
                let samples = buf.samples();
                let mut i = 0;
                while i + channels <= samples.len() {
                    let mut sum = 0.0f32;
                    for c in 0..channels {
                        sum += samples[i + c];
                    }
                    all_samples.push(sum / channels as f32);
                    i += channels;
                }
                if all_samples.len() >= max_samples * 3 {
                    break;
                }
            }
            Err(_) => continue,
        }
    }

    if all_samples.is_empty() {
        return Err(format!("No se pudo decodificar audio de {}", path.display()));
    }

    let start = all_samples.len().saturating_sub(max_samples) / 2;
    let end = (start + max_samples).min(all_samples.len());
    Ok((all_samples[start..end].to_vec(), sample_rate))
}

fn detect_cutoff_hz(samples: &[f32], sample_rate: u32) -> u32 {
    const FFT_SIZE: usize = 8192;
    if samples.len() < FFT_SIZE {
        return sample_rate / 2;
    }

    let mut planner = FftPlanner::<f32>::new();
    let fft = planner.plan_fft_forward(FFT_SIZE);

    let mut avg_mag = vec![0.0f64; FFT_SIZE / 2];
    let mut frames = 0u32;
    let step = FFT_SIZE / 2;
    let mut pos = 0;

    while pos + FFT_SIZE <= samples.len() {
        let mut buffer: Vec<Complex<f32>> = samples[pos..pos + FFT_SIZE]
            .iter()
            .enumerate()
            .map(|(i, &s)| {
                let w = 0.5
                    - 0.5 * (2.0 * std::f32::consts::PI * i as f32 / (FFT_SIZE as f32 - 1.0)).cos();
                Complex::new(s * w, 0.0)
            })
            .collect();
        fft.process(&mut buffer);
        for (i, bin) in buffer.iter().take(FFT_SIZE / 2).enumerate() {
            avg_mag[i] += bin.norm() as f64;
        }
        frames += 1;
        pos += step;
    }

    if frames == 0 { return sample_rate / 2; }
    for m in avg_mag.iter_mut() { *m /= frames as f64; }

    let peak = avg_mag.iter().cloned().fold(0.0f64, f64::max).max(1e-9);
    let noise_floor = peak * 10f64.powf(-50.0 / 20.0);

    for i in (0..avg_mag.len()).rev() {
        if avg_mag[i] > noise_floor {
            let freq = i as f64 * sample_rate as f64 / FFT_SIZE as f64;
            return freq as u32;
        }
    }
    0
}

#[tauri::command]
pub async fn md_analyze_spectrum(app: AppHandle, paths: Vec<String>) -> Result<Vec<SpectrumResult>, String> {
    let total = paths.len();
    let done = Arc::new(AtomicUsize::new(0));
    // NUEVO (punto 2: velocidad): antes fijo en 4. Esta tarea SÍ es
    // CPU-bound (decodificación + FFT), así que aquí el límite correcto es
    // el número de núcleos físicos disponibles, no un múltiplo -- pasarse
    // de los núcleos aquí solo generaría cambios de contexto sin beneficio.
    let cpus = available_cpus();
    let sem = Arc::new(Semaphore::new(cpus.min(total.max(1)).max(1)));
    let mut set = JoinSet::new();

    for path_str in paths {
        let permit = sem.clone().acquire_owned().await.map_err(|e| e.to_string())?;
        let app2 = app.clone();
        let done2 = done.clone();
        set.spawn(async move {
            let _permit = permit;
            let p = PathBuf::from(&path_str);
            let result: Result<SpectrumResult, String> = tokio::task::spawn_blocking(move || {
                let (samples, sr) = decode_center_samples(&p, spectrum_max_samples())?;
                let cutoff = detect_cutoff_hz(&samples, sr);
                let estimated = estimate_bitrate_from_cutoff(cutoff);
                let (_, reported, _) = read_song_full(&p);
                let mismatch = reported.map(|r| estimated + 32 < r).unwrap_or(false);
                Ok(SpectrumResult {
                    path: p.to_string_lossy().to_string(),
                    cutoff_hz: cutoff,
                    estimated_bitrate_kbps: estimated,
                    reported_bitrate_kbps: reported,
                    mismatch,
                })
            })
            .await
            .unwrap_or_else(|e| Err(e.to_string()));

            let n = done2.fetch_add(1, Ordering::SeqCst) + 1;
            let _ = app2.emit("md-spectrum-progress", serde_json::json!({"done": n, "total": total}));
            result
        });
    }

    let mut results = Vec::with_capacity(total);
    while let Some(res) = set.join_next().await {
        if let Ok(Ok(r)) = res { results.push(r); }
    }
    Ok(results)
}



#[cfg(test)]
mod backup_tests {
    use super::*;

    fn make_mp3(path: &Path, title: &str) {
        let st = std::process::Command::new("ffmpeg")
            .args(["-v", "quiet", "-y", "-f", "lavfi", "-i", "anullsrc=r=22050:cl=mono", "-t", "10",
                   "-metadata", &format!("title={title}"), "-metadata", "artist=Original"])
            .arg(path).status();
        assert!(st.map(|s| s.success()).unwrap_or(false), "ffmpeg no disponible");
    }

    // Necesita ffmpeg: se corre a mano con `cargo test backup_tests -- --ignored`.
    #[test]
    #[ignore]
    fn undo_restores_previous_tags() {
        let dir = std::env::temp_dir().join(format!("atelier-bk-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let f = dir.join("a.mp3");
        make_mp3(&f, "Cancion A");
        snapshot_tags(&dir, &[f.clone()]);
        assert_eq!(md_backup_info(dir.to_string_lossy().to_string()).unwrap().count, 1);

        let up = TagUpdates { title: Some("Cambiado".into()), artist: Some("Otro".into()), genre: Some("Rock".into()), ..Default::default() };
        write_song_tags(&f, &up).unwrap();
        assert_eq!(read_song_tag(&f).title.as_deref(), Some("Cambiado"));

        let r = tauri::async_runtime::block_on(md_undo_last_update(dir.to_string_lossy().to_string())).unwrap();
        assert_eq!(r.restored, 1);
        let t = read_song_tag(&f);
        assert_eq!(t.title.as_deref(), Some("Cancion A"));
        assert_eq!(t.artist.as_deref(), Some("Original"));
        assert!(t.genre.is_none(), "el género agregado debía quedar vacío: {:?}", t.genre);
        assert!(md_backup_info(dir.to_string_lossy().to_string()).is_none());
        let _ = std::fs::remove_file(backup_path_for(&dir));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
