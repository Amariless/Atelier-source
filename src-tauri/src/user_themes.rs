//! Temas importados: una carpeta o un `.zip` con `theme.json`, el formato de temas vivos de Sonora. Solo se
//! copian la ficha y archivos de imagen, cursor y sonido, todos sueltos: un tema no puede traer código ni
//! escribir fuera de su carpeta. Qué valores de la ficha se usan lo decide user-themes.js.

use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};

use base64::Engine as _;
use tauri::AppHandle;

use crate::i18n::{tr, tr_with};

// Sonora admite también sonidos: se aceptan para que su zip instale igual, aunque aquí no suenen.
const ALLOWED: [&str; 10] = ["json", "png", "jpg", "jpeg", "webp", "cur", "ogg", "wav", "mp3", "flac"];
const MAX_MANIFEST: u64 = 64 * 1024;
const MAX_FILE: u64 = 5 * 1024 * 1024;
const MAX_TOTAL: u64 = 20 * 1024 * 1024;
const MAX_FILES: usize = 40;

#[derive(serde::Serialize)]
pub struct InstallResult {
    id: String,
    /// El tema ya estaba: no se tocó nada y la interfaz pregunta si reemplazarlo.
    exists: Option<String>,
}

#[derive(serde::Serialize)]
pub struct Stored {
    id: String,
    manifest: String,
}

type Files = Vec<(String, Vec<u8>)>;

fn not_a_theme() -> String {
    tr("No hay un theme.json: esto no es un tema.")
}

fn too_big() -> String {
    tr("El tema es demasiado grande (máximo 5 MB por archivo y 20 MB en total).")
}

fn wanted(name: &str) -> bool {
    !name.starts_with('.')
        && !name.contains(['/', '\\'])
        && Path::new(name)
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|e| ALLOWED.contains(&e.to_ascii_lowercase().as_str()))
}

fn valid_id(id: &str) -> bool {
    (1..=41).contains(&id.len())
        && !id.starts_with('-')
        && id.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
}

fn take(files: &mut Files, total: &mut u64, name: &str, reader: impl Read) -> Result<(), String> {
    let mut data = Vec::new();
    reader.take(MAX_FILE + 1).read_to_end(&mut data).map_err(|e| e.to_string())?;
    *total += data.len() as u64;
    if data.len() as u64 > MAX_FILE || *total > MAX_TOTAL || files.len() >= MAX_FILES {
        return Err(too_big());
    }
    files.push((name.to_string(), data));
    Ok(())
}

fn read_folder(folder: &Path) -> Result<Files, String> {
    if !folder.join("theme.json").is_file() {
        return Err(not_a_theme());
    }
    let (mut files, mut total) = (Files::new(), 0);
    for entry in fs::read_dir(folder).map_err(|e| e.to_string())?.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        // `file_type` no sigue enlaces: un enlace a un archivo de fuera no entra.
        if !entry.file_type().is_ok_and(|t| t.is_file()) || !wanted(&name) {
            continue;
        }
        let file = fs::File::open(entry.path()).map_err(|e| e.to_string())?;
        take(&mut files, &mut total, &name, file)?;
    }
    Ok(files)
}

fn read_zip(path: &Path) -> Result<Files, String> {
    let bad = |e: zip::result::ZipError| tr_with("No se pudo leer el zip: {s1}", &[&e.to_string()]);
    let mut archive = zip::ZipArchive::new(fs::File::open(path).map_err(|e| e.to_string())?).map_err(bad)?;
    // La ficha puede estar en la raíz o dentro de una sola carpeta (como queda al comprimir una carpeta).
    let prefix = archive
        .file_names()
        .filter_map(Result::ok)
        .filter_map(|n| n.strip_suffix("theme.json").map(str::to_string))
        .filter(|p| p.is_empty() || (p.ends_with('/') && p.matches('/').count() == 1))
        .min_by_key(String::len)
        .ok_or_else(not_a_theme)?;
    let (mut files, mut total) = (Files::new(), 0);
    for i in 0..archive.len() {
        let entry = archive.by_index(i).map_err(bad)?;
        let full = entry.name().map_err(bad)?.into_owned();
        let Some(name) = full.strip_prefix(&prefix) else { continue };
        if !entry.is_file() || !wanted(name) {
            continue;
        }
        take(&mut files, &mut total, name, entry)?;
    }
    Ok(files)
}

/// Copia el tema a `root/<id>`. Si ya estaba y `replace` es falso, no toca nada.
fn install(source: &Path, root: &Path, replace: bool) -> Result<InstallResult, String> {
    let files = if source.is_dir() { read_folder(source)? } else { read_zip(source)? };
    let manifest = &files.iter().find(|(n, _)| n == "theme.json").ok_or_else(not_a_theme)?.1;
    if manifest.len() as u64 > MAX_MANIFEST {
        return Err(tr("La ficha del tema (theme.json) es demasiado grande."));
    }
    let value: serde_json::Value = serde_json::from_slice(manifest)
        .map_err(|e| tr_with("theme.json no es válido: {s1}", &[&e.to_string()]))?;
    let name = value["name"].as_str().map(str::trim).unwrap_or("");
    let id = value["id"]
        .as_str()
        .filter(|id| valid_id(id) && !name.is_empty())
        .ok_or_else(|| tr("La ficha del tema necesita «id» (minúsculas, números y guiones) y «name»."))?;
    let dir = root.join(id);
    if dir.exists() {
        if !replace {
            return Ok(InstallResult { id: id.to_string(), exists: Some(name.to_string()) });
        }
        fs::remove_dir_all(&dir).map_err(|e| e.to_string())?;
    }
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    for (name, data) in &files {
        fs::write(dir.join(name), data).map_err(|e| e.to_string())?;
    }
    Ok(InstallResult { id: id.to_string(), exists: None })
}

fn list(root: &Path) -> Vec<Stored> {
    let mut out: Vec<Stored> = fs::read_dir(root)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|e| {
            let id = e.file_name().to_string_lossy().to_string();
            let manifest = fs::read_to_string(e.path().join("theme.json")).ok()?;
            valid_id(&id).then_some(Stored { id, manifest })
        })
        .collect();
    out.sort_by(|a, b| a.id.cmp(&b.id));
    out
}

fn theme_dir(root: &Path, id: &str) -> Result<PathBuf, String> {
    valid_id(id).then(|| root.join(id)).ok_or_else(|| tr("Ese tema no está instalado."))
}

/// Una imagen o un cursor del tema como `data:`, que es lo que admite la hoja de estilos.
fn data_url(root: &Path, id: &str, name: &str) -> Result<String, String> {
    let kind = match Path::new(name).extension().and_then(|e| e.to_str()).map(str::to_ascii_lowercase).as_deref() {
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("webp") => "image/webp",
        Some("cur") => "image/x-icon",
        _ => return Err(tr("Ese tema no está instalado.")),
    };
    if !wanted(name) {
        return Err(tr("Ese tema no está instalado."));
    }
    let data = fs::read(theme_dir(root, id)?.join(name)).map_err(|e| e.to_string())?;
    Ok(format!("data:{kind};base64,{}", base64::engine::general_purpose::STANDARD.encode(data)))
}

fn root(app: &AppHandle) -> PathBuf {
    crate::user_data_dir(app).join("temas")
}

#[tauri::command(async)]
pub fn theme_install(app: AppHandle, source: String, replace: bool) -> Result<InstallResult, String> {
    install(Path::new(&source), &root(&app), replace)
}

#[tauri::command(async)]
pub fn theme_list(app: AppHandle) -> Vec<Stored> {
    list(&root(&app))
}

#[tauri::command(async)]
pub fn theme_file(app: AppHandle, id: String, name: String) -> Result<String, String> {
    data_url(&root(&app), &id, &name)
}

#[tauri::command(async)]
pub fn theme_remove(app: AppHandle, id: String) -> Result<(), String> {
    fs::remove_dir_all(theme_dir(&root(&app), &id)?).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn temp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("atelier-tema-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn zip_with(path: &Path, entries: &[(&str, &[u8])]) {
        let mut zip = zip::ZipWriter::new(fs::File::create(path).unwrap());
        for (name, data) in entries {
            zip.start_file(*name, zip::write::SimpleFileOptions::default()).unwrap();
            zip.write_all(data).unwrap();
        }
        zip.finish().unwrap();
    }

    #[test]
    fn a_folder_installs_only_allowed_files_and_asks_before_replacing() {
        let base = temp("carpeta");
        let (source, themes) = (base.join("origen"), base.join("temas"));
        fs::create_dir_all(&source).unwrap();
        fs::write(source.join("theme.json"), r#"{"id":"mi-tema","name":"Mío"}"#).unwrap();
        fs::write(source.join("fondo.png"), b"png").unwrap();
        fs::write(source.join("script.js"), b"alert(1)").unwrap();
        assert!(install(&source, &themes, false).unwrap().exists.is_none());
        let dir = themes.join("mi-tema");
        assert!(dir.join("fondo.png").is_file() && !dir.join("script.js").exists());
        assert_eq!(install(&source, &themes, false).unwrap().exists.as_deref(), Some("Mío"));
        assert!(install(&source, &themes, true).unwrap().exists.is_none());
        assert_eq!(list(&themes).len(), 1);
        assert!(data_url(&themes, "mi-tema", "fondo.png").unwrap().starts_with("data:image/png;base64,"));
        assert!(data_url(&themes, "mi-tema", "../fondo.png").is_err());
        assert!(theme_dir(&themes, "../origen").is_err());
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn a_zip_cannot_write_outside_its_folder() {
        let base = temp("zip");
        let file = base.join("t.zip");
        zip_with(&file, &[("tema/theme.json", br#"{"id":"zipeado","name":"Z"}"#), ("tema/../../fuera.png", b"x"), ("tema/ok.wav", b"x")]);
        install(&file, &base.join("temas"), false).unwrap();
        assert!(base.join("temas/zipeado/ok.wav").is_file());
        assert!(!base.join("fuera.png").exists() && !base.parent().unwrap().join("fuera.png").exists());
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn what_is_not_a_theme_is_rejected() {
        let base = temp("malo");
        let file = base.join("t.zip");
        zip_with(&file, &[("fondo.png", b"x")]);
        assert!(install(&file, &base.join("temas"), false).is_err());
        zip_with(&file, &[("theme.json", br#"{"id":"../x","name":"Z"}"#)]);
        assert!(install(&file, &base.join("temas"), false).is_err());
        zip_with(&file, &[("theme.json", br#"{"id":"sin-nombre"}"#)]);
        assert!(install(&file, &base.join("temas"), false).is_err());
        // Un zip pequeño puede desplegar un archivo enorme: se corta al pasar del límite.
        let big = vec![0u8; MAX_FILE as usize + 1];
        zip_with(&file, &[("theme.json", br#"{"id":"gordo","name":"Z"}"#), ("fondo.png", &big)]);
        assert!(install(&file, &base.join("temas"), false).is_err());
        assert!(!base.join("temas").exists());
        fs::remove_dir_all(base).unwrap();
    }
}
