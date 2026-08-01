// ==========================================================================
//  genre_taxonomy.rs -- Whitelist de generos musicales reales
//
//  Reemplaza el enfoque anterior de "blacklist" que vivia en metadata.rs
//  (excluir paises, decadas, descriptores tipo "female vocal", nombres de
//  DJs, etc.) por uno de "whitelist": un genero crudo solo se acepta si
//  coincide (exacto, sin importar mayusculas) con el nombre o algun alias
//  de una entrada de tools/MusicMetadataUpdater/genres.json.
//
//  Por que el cambio: con blacklist hay infinitas formas de que un tag este
//  mal (nombres de podcasts, tags de Lidarr como "funk_add_to_lidarr_batch_5",
//  nombres de charts como "billboard hot 100", formatos de audio como
//  "dolby atmos", eventos historicos como "9/11"...) y mantener una lista de
//  "todo lo que no es un genero" nunca alcanza. Con whitelist, si no esta en
//  la lista, no es un genero -- punto.
//
//  El archivo JSON es independiente del binario: se puede editar (agregar
//  generos o alias nuevos) sin recompilar Rust. Se lee una sola vez por
//  ejecucion de la app (cacheado en memoria via OnceCell) la primera vez que
//  se llama a alguno de los comandos de escaneo/actualizacion.
// ==========================================================================

use std::collections::HashMap;
use std::path::PathBuf;

use once_cell::sync::{Lazy, OnceCell};
use regex::{Regex, RegexBuilder};
use serde::Deserialize;
use tauri::AppHandle;

#[derive(Deserialize)]
struct GenreEntry {
    name: String,
    #[serde(default)]
    #[allow(dead_code)]
    category: String,
    #[serde(default)]
    aliases: Vec<String>,
}

#[derive(Deserialize)]
struct GenreFile {
    genres: Vec<GenreEntry>,
}

struct Taxonomy {
    /// clave en minusculas (nombre o alias, con espacios colapsados) ->
    /// nombre canonico tal como debe quedar escrito en el tag.
    lookup: HashMap<String, String>,
}

static TAXONOMY: OnceCell<Taxonomy> = OnceCell::new();

fn clean_key(s: &str) -> String {
    s.trim()
        .to_lowercase()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

fn build_taxonomy(file: GenreFile) -> Taxonomy {
    let mut lookup = HashMap::new();
    for entry in file.genres {
        let canonical = entry.name.trim().to_string();
        if canonical.is_empty() {
            continue;
        }
        lookup.insert(clean_key(&canonical), canonical.clone());
        for alias in &entry.aliases {
            let k = clean_key(alias);
            if !k.is_empty() {
                lookup.insert(k, canonical.clone());
            }
        }
    }
    Taxonomy { lookup }
}

/// Ruta del archivo de generos: vive junto al resto de la herramienta para
/// que se pueda editar (agregar generos/alias) sin tocar Rust ni recompilar.
fn genres_json_path(app: &AppHandle) -> PathBuf {
    crate::tools_dir(app)
        .join("MusicMetadataUpdater")
        .join("genres.json")
}

/// Carga (una sola vez por ejecucion de la app) el archivo de generos.
/// Llamar al inicio de cada comando que vaya a validar generos
/// (md_scan_folder, md_update_folder, md_update_single) -- si ya estaba
/// cargado no hace nada (no vuelve a leer el archivo).
pub fn ensure_loaded(app: &AppHandle) {
    if TAXONOMY.get().is_some() {
        return;
    }
    let path = genres_json_path(app);
    let taxonomy = std::fs::read_to_string(&path)
        .ok()
        .and_then(|s| serde_json::from_str::<GenreFile>(&s).ok())
        .map(build_taxonomy)
        .unwrap_or_else(|| {
            eprintln!(
                "genre_taxonomy: no se pudo leer/parsear {} -- todos los generos se trataran como invalidos hasta reiniciar la app con el archivo en su lugar.",
                path.display()
            );
            Taxonomy { lookup: HashMap::new() }
        });
    let _ = TAXONOMY.set(taxonomy);
}

fn match_single(candidate: &str) -> Option<String> {
    let key = clean_key(candidate);
    if key.is_empty() {
        return None;
    }
    TAXONOMY.get()?.lookup.get(&key).cloned()
}

static SEPARATOR_RE: Lazy<Regex> = Lazy::new(|| {
    // Separadores tipicos de generos compuestos: "Rock y Alternativo",
    // "Disco/Funk", "Pop, Rock", "Folk & Country". Deliberadamente NO se
    // separa por espacio solo ni por "-" -- romperian generos legitimos con
    // guion o espacio en el nombre (ej. "Hip-Hop", "New Age").
    RegexBuilder::new(r"\s*(?:/|,|&|;|\||\+| y | and | e | und | et )\s*")
        .case_insensitive(true)
        .build()
        .expect("SEPARATOR_RE invalido")
});

/// Descompone un tag compuesto en sus fragmentos candidatos, en el mismo
/// orden en que aparecen en el texto original.
fn split_fragments(raw: &str) -> Vec<String> {
    SEPARATOR_RE
        .split(raw)
        .map(|f| f.trim().to_string())
        .filter(|f| !f.is_empty())
        .collect()
}

/// Valida y normaliza un genero crudo contra la taxonomia cargada.
///
/// - Primero intenta el string completo tal cual (para no romper generos
///   que legitimamente llevan "&"/"y" en su propio nombre, ej.
///   "Drum & Bass" no se debe partir en "Drum" + "Bass").
/// - Si no hay match directo, lo descompone por separadores comunes
///   (",", "/", "&", " y ", " and ", etc.) y se queda con el PRIMER
///   fragmento que si sea un genero valido (ej. "Rock y Alternativo" ->
///   "Rock"; el resto del tag se descarta).
/// - Si el resultado coincide con el nombre del artista, se descarta (algun
///   tageador a veces copia el nombre del artista en el campo de genero).
/// - Devuelve None si nada coincide -- el llamador debe tratar eso como
///   "genero faltante", lo cual dispara una re-busqueda online.
pub fn normalize_genre_tag(raw: &str, artist: Option<&str>) -> Option<String> {
    let raw = raw.trim();
    if raw.is_empty() {
        return None;
    }
    let artist_lc = artist
        .map(|a| a.trim().to_lowercase())
        .filter(|a| !a.is_empty());

    let accept = |candidate: &str| -> Option<String> {
        let g = match_single(candidate)?;
        if let Some(a) = &artist_lc {
            if g.to_lowercase() == *a {
                return None;
            }
        }
        Some(g)
    };

    if let Some(g) = accept(raw) {
        return Some(g);
    }
    for frag in split_fragments(raw) {
        if let Some(g) = accept(&frag) {
            return Some(g);
        }
    }
    None
}