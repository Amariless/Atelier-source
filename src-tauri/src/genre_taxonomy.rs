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
//  A esa lista se suman los generos que el usuario crea desde la app, guardados
//  aparte en su carpeta de datos. Se carga la primera vez que hace falta y se
//  vuelve a cargar cuando cambia la lista del usuario.
// ==========================================================================

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::RwLock;

use once_cell::sync::Lazy;
use regex::{Regex, RegexBuilder};
use serde::{Deserialize, Serialize};
use tauri::AppHandle;

#[derive(Deserialize)]
struct GenreEntry {
    name: String,
    #[serde(default)]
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

static TAXONOMY: RwLock<Option<Taxonomy>> = RwLock::new(None);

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

fn read_builtin(app: &AppHandle) -> Vec<GenreEntry> {
    let path = genres_json_path(app);
    let parsed = std::fs::read_to_string(&path)
        .ok()
        .and_then(|s| serde_json::from_str::<GenreFile>(&s).ok());
    match parsed {
        Some(file) => file.genres,
        None => {
            eprintln!("genre_taxonomy: no se pudo leer {}", path.display());
            Vec::new()
        }
    }
}

// ── Géneros del usuario ──
fn custom_path(app: &AppHandle) -> PathBuf {
    crate::user_data_dir(app).join("MusicMetadataUpdater").join("genres_custom.json")
}

fn read_custom(app: &AppHandle) -> Vec<String> {
    std::fs::read_to_string(custom_path(app))
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

fn write_custom(app: &AppHandle, names: &[String]) -> Result<(), String> {
    let path = custom_path(app);
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let text = serde_json::to_string_pretty(names).map_err(|e| e.to_string())?;
    std::fs::write(path, text).map_err(|e| format!("No se pudo guardar la lista de géneros: {e}"))
}

fn load(app: &AppHandle) -> Taxonomy {
    let mut genres = read_builtin(app);
    genres.extend(read_custom(app).into_iter().map(|name| GenreEntry { name, category: String::new(), aliases: Vec::new() }));
    build_taxonomy(GenreFile { genres })
}

fn reload(app: &AppHandle) {
    let taxonomy = load(app);
    if let Ok(mut current) = TAXONOMY.write() {
        *current = Some(taxonomy);
    }
}

/// Carga la lista la primera vez que hace falta. La llaman los comandos que
/// validan géneros.
pub fn ensure_loaded(app: &AppHandle) {
    if TAXONOMY.read().map(|t| t.is_none()).unwrap_or(false) {
        reload(app);
    }
}

#[derive(Serialize)]
pub struct GenreInfo {
    name: String,
    category: String,
    custom: bool,
}

#[tauri::command]
pub fn md_list_genres(app: AppHandle) -> Vec<GenreInfo> {
    let builtin = read_builtin(&app)
        .into_iter()
        .map(|g| GenreInfo { name: g.name, category: g.category, custom: false });
    let custom = read_custom(&app)
        .into_iter()
        .map(|name| GenreInfo { name, category: "Mis géneros".to_string(), custom: true });
    custom.chain(builtin).collect()
}

fn tidy_name(name: &str) -> Result<String, String> {
    let name = name.split_whitespace().collect::<Vec<_>>().join(" ");
    if name.is_empty() || name.chars().count() > 40 || name.chars().any(char::is_control) {
        return Err("El género debe tener entre 1 y 40 caracteres".to_string());
    }
    Ok(name)
}

/// Añade un género propio y devuelve cómo queda escrito: si ya existía (o es un
/// alias), el nombre que ya se usa.
#[tauri::command]
pub fn md_add_genre(app: AppHandle, name: String) -> Result<String, String> {
    let name = tidy_name(&name)?;
    reload(&app);
    if let Some(existing) = match_single(&name) {
        return Ok(existing);
    }
    let mut custom = read_custom(&app);
    custom.push(name.clone());
    custom.sort_by_key(|g| g.to_lowercase());
    write_custom(&app, &custom)?;
    reload(&app);
    Ok(name)
}

#[tauri::command]
pub fn md_remove_genre(app: AppHandle, name: String) -> Result<(), String> {
    let mut custom = read_custom(&app);
    custom.retain(|g| clean_key(g) != clean_key(&name));
    write_custom(&app, &custom)?;
    reload(&app);
    Ok(())
}

fn match_single(candidate: &str) -> Option<String> {
    let key = clean_key(candidate);
    if key.is_empty() {
        return None;
    }
    TAXONOMY.read().ok()?.as_ref()?.lookup.get(&key).cloned()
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