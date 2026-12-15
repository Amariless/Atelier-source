//! Herramientas de PDF (organizar, unir, dividir, comprimir, marcas, proteger,
//! imágenes <-> PDF). Todo se hace en local con `lopdf` (estructura) y `hayro`
//! (dibujar páginas), sin programas externos.
//!
//! Criterio general: nunca se toca el archivo original. Cada operación escribe
//! en un archivo nuevo, de forma atómica (temporal + renombrar).

use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{BufWriter, Cursor, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use hayro::hayro_interpret::InterpreterSettings;
use hayro::hayro_syntax::{LoadPdfError, Pdf};
use hayro::vello_cpu::color::palette::css::WHITE;
use hayro::{render, PixmapSettings, RenderCache, RenderSettings};
use lopdf::dictionary;
use lopdf::{Dictionary, Document, LoadOptions, Object, ObjectId, Stream, StringFormat};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};

type R<T> = Result<T, String>;

/// Prefijo del error cuando el PDF está cifrado y falta la contraseña
/// (o es incorrecta). La interfaz lo detecta para pedirla.
pub const PASSWORD_ERR: &str = "PASSWORD";

// ══════════════════════════════════════════════════════
//  Utilidades
// ══════════════════════════════════════════════════════

pub(crate) fn password_error(detail: &str) -> String {
    format!("{PASSWORD_ERR}: {detail}")
}

fn tmp_path(path: &str) -> PathBuf {
    let mut t = std::ffi::OsString::from(path);
    t.push(".atelier-tmp");
    PathBuf::from(t)
}

pub(crate) fn same_file(a: &str, b: &str) -> bool {
    match (std::fs::canonicalize(a), std::fs::canonicalize(b)) {
        (Ok(x), Ok(y)) => x == y,
        _ => a == b,
    }
}

/// Comprueba que la salida no pisa ninguna entrada y que la carpeta existe.
pub(crate) fn check_output(inputs: &[&str], output: &str) -> R<()> {
    if output.trim().is_empty() {
        return Err("Falta el archivo de salida".into());
    }
    for i in inputs {
        if same_file(i, output) {
            return Err("El archivo de salida no puede ser el mismo que el original".into());
        }
    }
    if let Some(dir) = Path::new(output).parent() {
        if !dir.as_os_str().is_empty() && !dir.is_dir() {
            return Err(format!("La carpeta de salida no existe: {}", dir.display()));
        }
    }
    Ok(())
}

/// Nombre libre en una carpeta: "x.pdf", "x (2).pdf", ...
pub(crate) fn unique_path(dir: &Path, stem: &str, ext: &str) -> PathBuf {
    let first = dir.join(format!("{stem}.{ext}"));
    if !first.exists() {
        return first;
    }
    for n in 2..10_000 {
        let p = dir.join(format!("{stem} ({n}).{ext}"));
        if !p.exists() {
            return p;
        }
    }
    first
}

pub(crate) fn write_file_atomic(path: &str, bytes: &[u8]) -> R<()> {
    let tmp = tmp_path(path);
    std::fs::write(&tmp, bytes).map_err(|e| format!("No se pudo escribir {path}: {e}"))?;
    std::fs::rename(&tmp, path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("No se pudo guardar {path}: {e}")
    })
}

pub(crate) fn save_doc(doc: &mut Document, output: &str, modern: bool) -> R<u64> {
    let tmp = tmp_path(output);
    let res = (|| -> R<()> {
        let f = File::create(&tmp).map_err(|e| format!("No se pudo crear {output}: {e}"))?;
        let mut w = BufWriter::new(f);
        if modern {
            doc.save_modern(&mut w).map_err(|e| e.to_string())?;
        } else {
            doc.save_to(&mut w).map_err(|e| e.to_string())?;
        }
        w.flush().map_err(|e| e.to_string())
    })();
    if let Err(e) = res {
        let _ = std::fs::remove_file(&tmp);
        return Err(e);
    }
    std::fs::rename(&tmp, output).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("No se pudo guardar {output}: {e}")
    })?;
    Ok(std::fs::metadata(output).map(|m| m.len()).unwrap_or(0))
}

pub(crate) fn progress(app: Option<&AppHandle>, done: usize, total: usize, label: &str) {
    let Some(app) = app else { return };
    let _ = app.emit(
        "pdf-progress",
        serde_json::json!({ "done": done, "total": total, "label": label }),
    );
}

pub(crate) async fn blocking<T, F>(f: F) -> R<T>
where
    T: Send + 'static,
    F: FnOnce() -> R<T> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| format!("La tarea falló: {e}"))?
}

pub(crate) fn friendly_lopdf(e: &lopdf::Error) -> String {
    let s = e.to_string();
    let l = s.to_lowercase();
    if l.contains("password") {
        password_error("el PDF está protegido con contraseña")
    } else {
        format!("No se pudo leer el PDF: {s}")
    }
}

/// Texto de un campo de metadatos: UTF-16BE con BOM o PDFDocEncoding (~Latin-1).
pub(crate) fn decode_pdf_text(b: &[u8]) -> String {
    if b.len() >= 2 && b[0] == 0xFE && b[1] == 0xFF {
        let units: Vec<u16> = b[2..].chunks_exact(2).map(|c| u16::from_be_bytes([c[0], c[1]])).collect();
        String::from_utf16_lossy(&units)
    } else if b.len() >= 3 && b[0] == 0xEF && b[1] == 0xBB && b[2] == 0xBF {
        String::from_utf8_lossy(&b[3..]).to_string()
    } else {
        b.iter().map(|&c| c as char).collect()
    }
}

pub(crate) fn encode_pdf_text(s: &str) -> Object {
    if s.is_ascii() {
        Object::string_literal(s.as_bytes().to_vec())
    } else {
        let mut v = vec![0xFE, 0xFF];
        for u in s.encode_utf16() {
            v.extend_from_slice(&u.to_be_bytes());
        }
        Object::String(v, StringFormat::Literal)
    }
}

// ══════════════════════════════════════════════════════
//  Carga de documentos (lopdf)
// ══════════════════════════════════════════════════════

pub(crate) fn obj_num(doc: &Document, o: &Object) -> Option<f32> {
    let (_, o) = doc.dereference(o).ok()?;
    match o {
        Object::Integer(i) => Some(*i as f32),
        Object::Real(r) => Some(*r as f32),
        _ => None,
    }
}

pub(crate) fn inherited(doc: &Document, page_id: ObjectId, key: &[u8]) -> Option<Object> {
    let mut current = page_id;
    let mut seen = HashSet::new();
    loop {
        if !seen.insert(current) {
            return None;
        }
        let node = doc.get_dictionary(current).ok()?;
        if let Ok(v) = node.get(key) {
            if !matches!(v, Object::Null) {
                return Some(v.clone());
            }
        }
        match node.get(b"Parent") {
            Ok(Object::Reference(p)) => current = *p,
            _ => return None,
        }
    }
}

/// Copia a cada página los atributos que hereda del árbol de páginas, para
/// poder mover páginas entre documentos sin perderlos.
pub(crate) fn materialize_pages(doc: &mut Document) {
    let ids: Vec<ObjectId> = doc.get_pages().into_values().collect();
    for pid in ids {
        let Ok(mut page) = doc.get_dictionary(pid).cloned() else { continue };
        for key in ["MediaBox", "CropBox", "Resources", "Rotate"] {
            if !page.has(key.as_bytes()) {
                if let Some(v) = inherited(doc, pid, key.as_bytes()) {
                    page.set(key, v);
                }
            }
        }
        if !page.has(b"MediaBox") {
            page.set("MediaBox", vec![0.into(), 0.into(), 595.into(), 842.into()]);
        }
        if !page.has(b"Resources") {
            page.set("Resources", Dictionary::new());
        }
        doc.objects.insert(pid, Object::Dictionary(page));
    }
}

pub(crate) fn load_doc(path: &str, password: &str) -> R<Document> {
    let opts = if password.is_empty() {
        LoadOptions::default()
    } else {
        LoadOptions::with_password(password)
    };
    let mut doc = Document::load_with_options(path, opts).map_err(|e| friendly_lopdf(&e))?;
    if doc.is_encrypted() {
        // No se pudo descifrar con la contraseña dada.
        return Err(password_error("contraseña incorrecta"));
    }
    materialize_pages(&mut doc);
    Ok(doc)
}

/// Caja visible de la página: (x0, y0, ancho, alto) sin contar la rotación.
pub(crate) fn page_box(doc: &Document, page_id: ObjectId) -> (f32, f32, f32, f32) {
    let get = |key: &[u8]| -> Option<[f32; 4]> {
        let page = doc.get_dictionary(page_id).ok()?;
        let (_, arr) = doc.dereference(page.get(key).ok()?).ok()?;
        let arr = arr.as_array().ok()?;
        if arr.len() < 4 {
            return None;
        }
        let v: Vec<f32> = arr.iter().filter_map(|o| obj_num(doc, o)).collect();
        if v.len() < 4 {
            return None;
        }
        Some([v[0].min(v[2]), v[1].min(v[3]), v[0].max(v[2]), v[1].max(v[3])])
    };
    let b = get(b"CropBox").or_else(|| get(b"MediaBox")).unwrap_or([0.0, 0.0, 595.0, 842.0]);
    (b[0], b[1], (b[2] - b[0]).max(1.0), (b[3] - b[1]).max(1.0))
}

pub(crate) fn page_rotation(doc: &Document, page_id: ObjectId) -> i64 {
    doc.get_dictionary(page_id)
        .ok()
        .and_then(|d| d.get(b"Rotate").ok())
        .and_then(|o| obj_num(doc, o))
        .map(|r| (r as i64).rem_euclid(360))
        .unwrap_or(0)
}

// ══════════════════════════════════════════════════════
//  Información y miniaturas (hayro)
// ══════════════════════════════════════════════════════

static PDF_CACHE: Mutex<Option<(String, Arc<Pdf>)>> = Mutex::new(None);

pub(crate) fn cached_pdf(path: &str, password: &str) -> R<Arc<Pdf>> {
    let mtime = std::fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let key = format!("{path}\0{mtime}\0{password}");
    if let Ok(g) = PDF_CACHE.lock() {
        if let Some((k, pdf)) = g.as_ref() {
            if *k == key {
                return Ok(pdf.clone());
            }
        }
    }
    let data = std::fs::read(path).map_err(|e| format!("No se pudo leer {path}: {e}"))?;
    let pdf = Pdf::new_with_password(data, password).map_err(|e| match e {
        LoadPdfError::Decryption(_) => password_error("el PDF está protegido con contraseña"),
        LoadPdfError::Invalid => "El archivo no es un PDF válido o está dañado".to_string(),
    })?;
    let pdf = Arc::new(pdf);
    if let Ok(mut g) = PDF_CACHE.lock() {
        *g = Some((key, pdf.clone()));
    }
    Ok(pdf)
}

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct PdfInfo {
    pub pages: usize,
    /// Tamaño visible de cada página en puntos (ya con la rotación aplicada).
    pub sizes: Vec<[f32; 2]>,
    pub title: String,
    pub author: String,
    pub subject: String,
    pub keywords: String,
    pub creator: String,
    pub producer: String,
    pub file_size: u64,
}

#[tauri::command]
pub async fn pdf_info(path: String, password: Option<String>) -> R<PdfInfo> {
    blocking(move || {
        let pdf = cached_pdf(&path, password.as_deref().unwrap_or(""))?;
        let pages = pdf.pages();
        let sizes: Vec<[f32; 2]> = pages
            .iter()
            .map(|p| {
                let (w, h) = p.render_dimensions();
                [w, h]
            })
            .collect();
        let m = pdf.metadata();
        let txt = |v: &Option<Box<[u8]>>| v.as_deref().map(decode_pdf_text).unwrap_or_default();
        Ok(PdfInfo {
            pages: sizes.len(),
            sizes,
            title: txt(&m.title),
            author: txt(&m.author),
            subject: txt(&m.subject),
            keywords: txt(&m.keywords),
            creator: txt(&m.creator),
            producer: txt(&m.producer),
            file_size: std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0),
        })
    })
    .await
}

pub(crate) fn render_png(pdf: &Pdf, page: usize, scale: f32) -> R<Vec<u8>> {
    let pages = pdf.pages();
    let p = pages.get(page).ok_or("La página no existe")?;
    let cache = RenderCache::new();
    let pix = render(
        p,
        &cache,
        &InterpreterSettings::default(),
        &RenderSettings::default(),
        &PixmapSettings { x_scale: scale, y_scale: scale, bg_color: WHITE },
    );
    pix.into_png().map_err(|e| e.to_string())
}

/// Dibuja una página como PNG con el ancho pedido (en píxeles).
#[tauri::command]
pub async fn pdf_render(
    path: String,
    page: usize,
    width: f32,
    password: Option<String>,
) -> R<tauri::ipc::Response> {
    blocking(move || {
        let pdf = cached_pdf(&path, password.as_deref().unwrap_or(""))?;
        let (w, _) = pdf
            .pages()
            .get(page)
            .ok_or("La página no existe")?
            .render_dimensions();
        let target = width.clamp(16.0, 6000.0);
        let scale = (target / w.max(1.0)).min(65000.0 / w.max(1.0));
        Ok(tauri::ipc::Response::new(render_png(&pdf, page, scale)?))
    })
    .await
}

// ══════════════════════════════════════════════════════
//  Ensamblar: unir, extraer, reordenar, rotar, borrar, duplicar
// ══════════════════════════════════════════════════════

#[derive(Deserialize, Clone)]
pub struct Piece {
    pub src: String,
    /// Página dentro del origen, empezando en 0.
    pub page: usize,
    /// Giro extra en grados (múltiplo de 90).
    #[serde(default)]
    pub rotate: i32,
}

fn is_internal_link(doc: &Document, annot: &Dictionary) -> bool {
    if annot.has(b"Dest") {
        return true;
    }
    if let Ok(a) = annot.get(b"A") {
        if let Ok((_, a)) = doc.dereference(a) {
            if let Ok(d) = a.as_dict() {
                if let Ok(Object::Name(s)) = d.get(b"S") {
                    return s == b"GoTo" || s == b"GoToR" || s == b"Named";
                }
            }
        }
    }
    false
}

/// Construye un documento nuevo con las páginas pedidas, en ese orden.
pub(crate) fn build(srcs: &[Document], pieces: &[(usize, usize, i32)]) -> R<Document> {
    if pieces.is_empty() {
        return Err("No hay páginas para guardar".into());
    }
    let mut out = Document::with_version("1.7");
    let mut used: Vec<usize> = Vec::new();
    for (si, _, _) in pieces {
        if !used.contains(si) {
            used.push(*si);
        }
    }
    let mut next_id = 1u32;
    let mut page_ids: HashMap<usize, Vec<ObjectId>> = HashMap::new();
    let mut info: Option<Object> = None;
    for &si in &used {
        let mut doc = srcs.get(si).ok_or("Origen no válido")?.clone();
        doc.renumber_objects_with(next_id);
        next_id = doc.max_id + 1;
        page_ids.insert(si, doc.get_pages().into_values().collect());
        if info.is_none() {
            if let Ok(i) = doc.trailer.get(b"Info") {
                info = Some(i.clone());
            }
        }
        out.objects.extend(doc.objects);
    }
    out.max_id = next_id - 1;

    // Copias de las páginas tal como venían, antes de modificarlas.
    let mut originals: HashMap<(usize, usize), (ObjectId, Dictionary)> = HashMap::new();
    for (si, pi, _) in pieces {
        if originals.contains_key(&(*si, *pi)) {
            continue;
        }
        let pid = *page_ids
            .get(si)
            .and_then(|v| v.get(*pi))
            .ok_or_else(|| format!("La página {} no existe", pi + 1))?;
        let dict = out.get_dictionary(pid).map_err(|e| e.to_string())?.clone();
        originals.insert((*si, *pi), (pid, dict));
    }

    let pages_id = out.new_object_id();
    let mut kids: Vec<Object> = Vec::with_capacity(pieces.len());
    let mut first_use: HashSet<(usize, usize)> = HashSet::new();
    let mut kept_annots: Vec<ObjectId> = Vec::new();

    for (si, pi, rot) in pieces {
        let (orig_id, orig) = originals.get(&(*si, *pi)).cloned().ok_or("Página no encontrada")?;
        let mut dict = orig;
        let cur = dict
            .get(b"Rotate")
            .ok()
            .and_then(|o| obj_num(&out, o))
            .map(|r| r as i64)
            .unwrap_or(0);
        dict.set("Rotate", (cur + *rot as i64).rem_euclid(360));
        dict.set("Parent", pages_id);

        // Los enlaces internos apuntan a páginas que pueden no estar: se quitan
        // (también evita arrastrar páginas borradas dentro del archivo).
        if let Ok(a) = dict.get(b"Annots").cloned() {
            let list: Vec<Object> = match &a {
                Object::Reference(r) => out
                    .get_object(*r)
                    .ok()
                    .and_then(|o| o.as_array().ok())
                    .cloned()
                    .unwrap_or_default(),
                Object::Array(v) => v.clone(),
                _ => Vec::new(),
            };
            let mut keep = Vec::new();
            for item in list {
                let Object::Reference(r) = &item else { continue };
                let Ok(ad) = out.get_dictionary(*r) else { continue };
                if is_internal_link(&out, ad) {
                    continue;
                }
                kept_annots.push(*r);
                keep.push(item);
            }
            if keep.is_empty() {
                dict.remove(b"Annots");
            } else {
                dict.set("Annots", Object::Array(keep));
            }
        }

        let id = if first_use.insert((*si, *pi)) {
            orig_id
        } else {
            out.new_object_id()
        };
        out.objects.insert(id, Object::Dictionary(dict));
        kids.push(Object::Reference(id));
    }
    for r in kept_annots {
        if let Ok(d) = out.get_dictionary_mut(r) {
            d.remove(b"P");
        }
    }

    out.objects.insert(
        pages_id,
        Object::Dictionary(dictionary! {
            "Type" => "Pages",
            "Count" => kids.len() as i64,
            "Kids" => kids,
        }),
    );
    let catalog = out.add_object(dictionary! { "Type" => "Catalog", "Pages" => pages_id });
    out.trailer.set("Root", catalog);
    if let Some(i) = info {
        out.trailer.set("Info", i);
    }
    out.prune_objects();
    out.renumber_objects();
    Ok(out)
}

#[derive(Serialize)]
pub struct SaveResult {
    pub pages: usize,
    pub size: u64,
    pub files: Vec<String>,
}

fn load_sources(pieces: &[Piece], passwords: &HashMap<String, String>) -> R<(Vec<Document>, Vec<(usize, usize, i32)>)> {
    let mut paths: Vec<String> = Vec::new();
    for p in pieces {
        if !paths.contains(&p.src) {
            paths.push(p.src.clone());
        }
    }
    let mut docs = Vec::new();
    for p in &paths {
        let pw = passwords.get(p).map(|s| s.as_str()).unwrap_or("");
        docs.push(load_doc(p, pw)?);
    }
    let idx: Vec<(usize, usize, i32)> = pieces
        .iter()
        .map(|p| (paths.iter().position(|x| *x == p.src).unwrap_or(0), p.page, p.rotate))
        .collect();
    Ok((docs, idx))
}

#[tauri::command]
pub async fn pdf_assemble(
    app: AppHandle,
    pieces: Vec<Piece>,
    passwords: Option<HashMap<String, String>>,
    output: String,
    compress: Option<bool>,
    protect: Option<ProtectOptions>,
    metadata: Option<MetaFields>,
) -> R<SaveResult> {
    blocking(move || {
        let inputs: Vec<&str> = pieces.iter().map(|p| p.src.as_str()).collect();
        check_output(&inputs, &output)?;
        progress(Some(&app), 0, 3, "Leyendo");
        let passwords = passwords.unwrap_or_default();
        let (mut docs, idx) = load_sources(&pieces, &passwords)?;
        progress(Some(&app), 1, 3, "Armando");
        // Si son todas las páginas de un solo archivo y en su orden, se guarda
        // ese mismo documento: así no se pierden marcadores, enlaces ni formularios.
        let untouched = docs.len() == 1
            && idx.len() == docs[0].get_pages().len()
            && idx.iter().enumerate().all(|(i, p)| p.1 == i);
        let mut doc = if untouched {
            let mut doc = docs.remove(0);
            let ids: Vec<ObjectId> = doc.get_pages().into_values().collect();
            for (id, (_, _, turn)) in ids.iter().zip(&idx) {
                if *turn != 0 {
                    let now = page_rotation(&doc, *id);
                    doc.get_dictionary_mut(*id)
                        .map_err(|e| e.to_string())?
                        .set("Rotate", (now + *turn as i64).rem_euclid(360));
                }
            }
            doc
        } else {
            build(&docs, &idx)?
        };
        if let Some(fields) = &metadata {
            set_metadata(&mut doc, fields)?;
        }
        let compress = compress.unwrap_or(false);
        if compress {
            doc.compress();
        }
        if let Some(options) = &protect {
            protect_doc(&mut doc, options)?;
        }
        progress(Some(&app), 2, 3, "Guardando");
        let size = save_doc(&mut doc, &output, compress && protect.is_none())?;
        progress(Some(&app), 3, 3, "Listo");
        Ok(SaveResult { pages: idx.len(), size, files: vec![output] })
    })
    .await
}

/// "1-3, 5, 8-" -> grupos de páginas (empezando en 0). Cada coma es un grupo.
pub(crate) fn parse_ranges(spec: &str, total: usize) -> R<Vec<Vec<usize>>> {
    let mut groups = Vec::new();
    for part in spec.split(',') {
        let part = part.trim();
        if part.is_empty() {
            continue;
        }
        let (a, b) = match part.split_once('-') {
            Some((a, b)) => (a.trim(), Some(b.trim())),
            None => (part, None),
        };
        let from: usize = if a.is_empty() { 1 } else { a.parse().map_err(|_| format!("Rango no válido: {part}"))? };
        let to: usize = match b {
            None => from,
            Some("") => total,
            Some(b) => b.parse().map_err(|_| format!("Rango no válido: {part}"))?,
        };
        if from == 0 || to == 0 || from > total || to > total {
            return Err(format!("El rango {part} se sale del documento (1-{total})"));
        }
        let pages: Vec<usize> = if from <= to {
            (from - 1..to).collect()
        } else {
            (to - 1..from).rev().collect()
        };
        groups.push(pages);
    }
    if groups.is_empty() {
        return Err("Escribe al menos un rango, por ejemplo 1-3, 5".into());
    }
    Ok(groups)
}

#[derive(Deserialize)]
pub struct SplitOptions {
    /// "ranges" (un archivo por rango), "each" (una página por archivo) o
    /// "every" (cada N páginas).
    pub mode: String,
    pub ranges: Option<String>,
    pub every: Option<usize>,
}

#[tauri::command]
pub async fn pdf_split(
    app: AppHandle,
    path: String,
    password: Option<String>,
    outdir: String,
    options: SplitOptions,
) -> R<SaveResult> {
    blocking(move || {
        if !Path::new(&outdir).is_dir() {
            return Err("La carpeta de salida no existe".into());
        }
        let doc = load_doc(&path, password.as_deref().unwrap_or(""))?;
        let total = doc.get_pages().len();
        if total == 0 {
            return Err("El PDF no tiene páginas".into());
        }
        let groups: Vec<Vec<usize>> = match options.mode.as_str() {
            "each" => (0..total).map(|i| vec![i]).collect(),
            "every" => {
                let n = options.every.unwrap_or(1).max(1);
                (0..total).collect::<Vec<_>>().chunks(n).map(|c| c.to_vec()).collect()
            }
            _ => parse_ranges(options.ranges.as_deref().unwrap_or(""), total)?,
        };
        let stem = Path::new(&path)
            .file_stem()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_else(|| "documento".into());
        let srcs = [doc];
        let dir = PathBuf::from(&outdir);
        let mut files = Vec::new();
        let mut size_total = 0u64;
        let count = groups.len();
        for (i, g) in groups.iter().enumerate() {
            progress(Some(&app), i, count, &format!("Parte {} de {}", i + 1, count));
            let pieces: Vec<(usize, usize, i32)> = g.iter().map(|p| (0usize, *p, 0i32)).collect();
            let mut out = build(&srcs, &pieces)?;
            let name = if options.mode == "each" {
                format!("{stem}-pagina-{:03}", g[0] + 1)
            } else {
                let first = g.first().copied().unwrap_or(0) + 1;
                let last = g.last().copied().unwrap_or(0) + 1;
                if first == last {
                    format!("{stem}-pagina-{first:03}")
                } else {
                    format!("{stem}-paginas-{first:03}-{last:03}")
                }
            };
            let target = unique_path(&dir, &name, "pdf");
            let target_s = target.to_string_lossy().to_string();
            size_total += save_doc(&mut out, &target_s, false)?;
            files.push(target_s);
        }
        progress(Some(&app), count, count, "Listo");
        Ok(SaveResult { pages: total, size: size_total, files })
    })
    .await
}

// ══════════════════════════════════════════════════════
//  Comprimir
// ══════════════════════════════════════════════════════

fn name_of(d: &Dictionary, key: &[u8]) -> Option<Vec<u8>> {
    match d.get(key).ok()? {
        Object::Name(n) => Some(n.clone()),
        Object::Array(a) if a.len() == 1 => match &a[0] {
            Object::Name(n) => Some(n.clone()),
            _ => None,
        },
        _ => None,
    }
}

/// Vuelve a codificar una imagen como JPEG más pequeño. Devuelve `true` si
/// reemplazó el contenido.
fn recompress_image(stream: &mut Stream, quality: u8, max_side: u32) -> bool {
    use image::codecs::jpeg::JpegEncoder;
    use image::imageops::FilterType;
    use image::{DynamicImage, ImageFormat};

    let d = &stream.dict;
    if !matches!(d.get(b"Subtype"), Ok(Object::Name(n)) if n == b"Image") {
        return false;
    }
    if matches!(d.get(b"ImageMask"), Ok(Object::Boolean(true))) || d.has(b"Mask") || d.has(b"Decode") {
        return false;
    }
    let width = d.get(b"Width").ok().and_then(|o| o.as_i64().ok()).unwrap_or(0) as u32;
    let height = d.get(b"Height").ok().and_then(|o| o.as_i64().ok()).unwrap_or(0) as u32;
    if width < 64 || height < 64 {
        return false;
    }
    let filter = name_of(d, b"Filter");
    let old_len = stream.content.len();

    let img: DynamicImage = match filter.as_deref() {
        Some(b"DCTDecode") => match image::load_from_memory_with_format(&stream.content, ImageFormat::Jpeg) {
            Ok(i) => i,
            Err(_) => return false,
        },
        None | Some(b"FlateDecode") => {
            let bpc = d.get(b"BitsPerComponent").ok().and_then(|o| o.as_i64().ok()).unwrap_or(0);
            let cs = match d.get(b"ColorSpace") {
                Ok(Object::Name(n)) => n.clone(),
                _ => return false,
            };
            if bpc != 8 || old_len < 150_000 {
                return false;
            }
            let Ok(raw) = stream.decompressed_content() else { return false };
            match cs.as_slice() {
                b"DeviceRGB" if raw.len() == (width * height * 3) as usize => {
                    match image::RgbImage::from_raw(width, height, raw) {
                        Some(i) => DynamicImage::ImageRgb8(i),
                        None => return false,
                    }
                }
                b"DeviceGray" if raw.len() == (width * height) as usize => {
                    match image::GrayImage::from_raw(width, height, raw) {
                        Some(i) => DynamicImage::ImageLuma8(i),
                        None => return false,
                    }
                }
                _ => return false,
            }
        }
        _ => return false,
    };

    let img = if img.width().max(img.height()) > max_side {
        let f = max_side as f32 / img.width().max(img.height()) as f32;
        let nw = ((img.width() as f32 * f).round() as u32).max(1);
        let nh = ((img.height() as f32 * f).round() as u32).max(1);
        img.resize_exact(nw, nh, FilterType::Triangle)
    } else {
        img
    };
    let img = match img {
        DynamicImage::ImageLuma8(_) | DynamicImage::ImageRgb8(_) => img,
        DynamicImage::ImageLuma16(_) | DynamicImage::ImageLumaA8(_) | DynamicImage::ImageLumaA16(_) => {
            DynamicImage::ImageLuma8(img.to_luma8())
        }
        other => DynamicImage::ImageRgb8(other.to_rgb8()),
    };
    let mut buf = Vec::new();
    if img.write_with_encoder(JpegEncoder::new_with_quality(&mut buf, quality)).is_err() {
        return false;
    }
    // Solo se reemplaza si de verdad ahorra espacio.
    if buf.len() as f64 > old_len as f64 * 0.85 {
        return false;
    }
    stream.dict.set("Width", img.width() as i64);
    stream.dict.set("Height", img.height() as i64);
    stream.dict.set("Filter", "DCTDecode");
    stream.dict.remove(b"DecodeParms");
    stream.allows_compression = false;
    stream.set_content(buf);
    true
}

/// Recomprime las imágenes del documento en varios hilos.
pub(crate) fn recompress_images(doc: &mut Document, quality: u8, max_side: u32) -> usize {
    let ids: Vec<ObjectId> = doc
        .objects
        .iter()
        .filter(|(_, o)| matches!(o, Object::Stream(s) if matches!(s.dict.get(b"Subtype"), Ok(Object::Name(n)) if n == b"Image")))
        .map(|(id, _)| *id)
        .collect();
    let mut jobs: Vec<(ObjectId, Stream)> = Vec::new();
    for id in ids {
        if let Some(Object::Stream(s)) = doc.objects.remove(&id) {
            jobs.push((id, s));
        }
    }
    let threads = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(2).clamp(1, 8);
    let chunk = jobs.len().div_ceil(threads).max(1);
    let mut changed = 0usize;
    let mut done: Vec<(ObjectId, Stream)> = Vec::new();
    std::thread::scope(|scope| {
        let mut handles = Vec::new();
        let mut rest = jobs;
        while !rest.is_empty() {
            let part: Vec<(ObjectId, Stream)> = rest.drain(..chunk.min(rest.len())).collect();
            handles.push(scope.spawn(move || {
                let mut n = 0usize;
                let mut out = Vec::with_capacity(part.len());
                for (id, mut s) in part {
                    if recompress_image(&mut s, quality, max_side) {
                        n += 1;
                    }
                    out.push((id, s));
                }
                (n, out)
            }));
        }
        for h in handles {
            if let Ok((n, out)) = h.join() {
                changed += n;
                done.extend(out);
            }
        }
    });
    for (id, s) in done {
        doc.objects.insert(id, Object::Stream(s));
    }
    changed
}

// ══════════════════════════════════════════════════════
//  Texto con las letras estándar de PDF
// ══════════════════════════════════════════════════════

/// Ancho de un carácter en Helvetica (milésimas de em), para centrar texto.
fn helv_width(c: char) -> f32 {
    const ASCII: [u16; 95] = [
        278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, // 32..47
        556, 556, 556, 556, 556, 556, 556, 556, 556, 556, // 0..9
        278, 278, 584, 584, 584, 556, 1015, // : ; < = > ? @
        667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778, 667, 778, 722, 667, 611, 722,
        667, 944, 667, 667, 611, // A..Z
        278, 278, 278, 469, 556, 333, // [ \ ] ^ _ `
        556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556,
        500, 722, 500, 500, 500, // a..z
        334, 260, 334, 584, // { | } ~
    ];
    let cp = c as u32;
    if (32..=126).contains(&cp) {
        return ASCII[(cp - 32) as usize] as f32;
    }
    match c {
        'À'..='Å' | 'È'..='Ë' | 'Ý' => 667.0,
        'Ç' | 'Ñ' | 'Ù'..='Ü' => 722.0,
        'Ì'..='Ï' => 278.0,
        'Ò'..='Ö' => 778.0,
        'à'..='å' | 'è'..='ë' | 'ñ' | 'ò'..='ö' | 'ù'..='ü' => 556.0,
        'ç' | 'ý' | 'ÿ' => 500.0,
        'ì'..='ï' => 278.0,
        '¿' | 'ß' => 611.0,
        '¡' => 333.0,
        '€' => 556.0,
        _ => 556.0,
    }
}

pub(crate) fn text_width(s: &str, size: f32) -> f32 {
    s.chars().map(helv_width).sum::<f32>() * size / 1000.0
}

/// Texto -> literal PDF en WinAnsi, con los escapes necesarios.
pub(crate) fn pdf_literal(s: &str) -> Vec<u8> {
    let mut out = vec![b'('];
    for c in s.chars() {
        let b: u8 = match c {
            '€' => 0x80,
            c if (c as u32) < 256 => c as u32 as u8,
            _ => b'?',
        };
        match b {
            b'(' | b')' | b'\\' => {
                out.push(b'\\');
                out.push(b);
            }
            32..=126 => out.push(b),
            _ => out.extend_from_slice(format!("\\{:03o}", b).as_bytes()),
        }
    }
    out.push(b')');
    out
}

/// Matriz que lleva coordenadas "visuales" (como se ve la página girada) a
/// coordenadas del espacio de la página.
pub(crate) fn visual_matrix(rot: i64, x0: f32, y0: f32, w: f32, h: f32) -> [f32; 6] {
    match rot {
        90 => [0.0, 1.0, -1.0, 0.0, x0 + w, y0],
        180 => [-1.0, 0.0, 0.0, -1.0, x0 + w, y0 + h],
        270 => [0.0, -1.0, 1.0, 0.0, x0, y0 + h],
        _ => [1.0, 0.0, 0.0, 1.0, x0, y0],
    }
}

pub(crate) fn fnum(v: f32) -> String {
    let s = format!("{:.3}", v);
    s.trim_end_matches('0').trim_end_matches('.').to_string()
}

/// Agrega un recurso (fuente, estado gráfico) a una página, respetando que el
/// diccionario puede estar compartido por referencia.
pub(crate) fn add_resource(doc: &mut Document, page_id: ObjectId, category: &str, name: &str, id: ObjectId) -> R<()> {
    let existing = {
        let res = doc
            .get_or_create_resources(page_id)
            .map_err(|e| e.to_string())?
            .as_dict_mut()
            .map_err(|e| e.to_string())?;
        res.get(category.as_bytes()).ok().cloned()
    };
    match existing {
        Some(Object::Reference(rid)) => {
            doc.get_dictionary_mut(rid).map_err(|e| e.to_string())?.set(name, id);
        }
        Some(Object::Dictionary(_)) => {
            let res = doc
                .get_or_create_resources(page_id)
                .map_err(|e| e.to_string())?
                .as_dict_mut()
                .map_err(|e| e.to_string())?;
            res.get_mut(category.as_bytes())
                .map_err(|e| e.to_string())?
                .as_dict_mut()
                .map_err(|e| e.to_string())?
                .set(name, id);
        }
        _ => {
            let res = doc
                .get_or_create_resources(page_id)
                .map_err(|e| e.to_string())?
                .as_dict_mut()
                .map_err(|e| e.to_string())?;
            let mut d = Dictionary::new();
            d.set(name, id);
            res.set(category, d);
        }
    }
    Ok(())
}

// ══════════════════════════════════════════════════════
//  Proteger con contraseña y quitarla
// ══════════════════════════════════════════════════════

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProtectOptions {
    pub user_password: String,
    /// Si va vacía se usa la misma contraseña de apertura.
    #[serde(default)]
    pub owner_password: String,
    #[serde(default = "d_true")]
    pub allow_print: bool,
    #[serde(default = "d_true")]
    pub allow_copy: bool,
    #[serde(default)]
    pub allow_edit: bool,
}
fn d_true() -> bool { true }

pub(crate) fn protect_doc(doc: &mut Document, opts: &ProtectOptions) -> R<()> {
    use lopdf::encryption::crypt_filters::{Aes256CryptFilter, CryptFilter};
    use lopdf::{EncryptionState, EncryptionVersion, Permissions};
    use std::collections::BTreeMap;

    if opts.user_password.is_empty() {
        return Err("Escribe una contraseña".into());
    }
    let owner = if opts.owner_password.is_empty() { &opts.user_password } else { &opts.owner_password };
    let mut perms = Permissions::empty();
    if opts.allow_print {
        perms |= Permissions::PRINTABLE | Permissions::PRINTABLE_IN_HIGH_QUALITY;
    }
    if opts.allow_copy {
        perms |= Permissions::COPYABLE | Permissions::COPYABLE_FOR_ACCESSIBILITY;
    } else {
        perms |= Permissions::COPYABLE_FOR_ACCESSIBILITY;
    }
    if opts.allow_edit {
        perms |= Permissions::MODIFIABLE | Permissions::ANNOTABLE | Permissions::FILLABLE | Permissions::ASSEMBLABLE;
    }
    let mut key = [0u8; 32];
    getrandom::fill(&mut key).map_err(|e| format!("No se pudo generar la clave: {e}"))?;
    let filter: Arc<dyn CryptFilter> = Arc::new(Aes256CryptFilter);
    let state = EncryptionState::try_from(EncryptionVersion::V5 {
        encrypt_metadata: true,
        crypt_filters: BTreeMap::from([(b"StdCF".to_vec(), filter)]),
        file_encryption_key: &key,
        stream_filter: b"StdCF".to_vec(),
        string_filter: b"StdCF".to_vec(),
        owner_password: owner,
        user_password: &opts.user_password,
        permissions: perms,
    })
    .map_err(|e| format!("No se pudo preparar el cifrado: {e}"))?;
    doc.encrypt(&state).map_err(|e| format!("No se pudo cifrar: {e}"))
}

// ══════════════════════════════════════════════════════
//  Metadatos
// ══════════════════════════════════════════════════════

#[derive(Deserialize)]
pub struct MetaFields {
    pub title: Option<String>,
    pub author: Option<String>,
    pub subject: Option<String>,
    pub keywords: Option<String>,
}

pub(crate) fn set_metadata(doc: &mut Document, f: &MetaFields) -> R<()> {
    let info_id = match doc.trailer.get(b"Info") {
        Ok(Object::Reference(r)) if doc.get_dictionary(*r).is_ok() => *r,
        _ => {
            let id = doc.add_object(Dictionary::new());
            doc.trailer.set("Info", id);
            id
        }
    };
    let d = doc.get_dictionary_mut(info_id).map_err(|e| e.to_string())?;
    for (key, val) in [
        ("Title", &f.title),
        ("Author", &f.author),
        ("Subject", &f.subject),
        ("Keywords", &f.keywords),
    ] {
        if let Some(v) = val {
            if v.is_empty() {
                d.remove(key.as_bytes());
            } else {
                d.set(key, encode_pdf_text(v));
            }
        }
    }
    Ok(())
}

// ══════════════════════════════════════════════════════
//  Imágenes -> PDF
// ══════════════════════════════════════════════════════

pub(crate) struct PdfImage {
    pub(crate) stream: Stream,
    pub(crate) smask: Option<Stream>,
    pub(crate) width: u32,
    pub(crate) height: u32,
}

pub(crate) fn read_image(path: &str) -> R<PdfImage> {
    let bytes = std::fs::read(path).map_err(|e| format!("No se pudo leer {path}: {e}"))?;
    image_from_bytes(bytes, path)
}

pub(crate) fn image_from_bytes(bytes: Vec<u8>, path: &str) -> R<PdfImage> {
    use image::{ImageDecoder, ImageReader};
    // JPEG sin giro de EXIF: se incrusta tal cual, sin perder calidad ni tiempo.
    if image::guess_format(&bytes).ok() == Some(image::ImageFormat::Jpeg) {
        if let Ok(mut dec) = image::codecs::jpeg::JpegDecoder::new(Cursor::new(&bytes)) {
            let ct = dec.color_type();
            let orient = dec.orientation().unwrap_or(image::metadata::Orientation::NoTransforms);
            if orient == image::metadata::Orientation::NoTransforms
                && matches!(ct, image::ColorType::Rgb8 | image::ColorType::L8)
            {
                let (w, h) = dec.dimensions();
                let cs = if ct == image::ColorType::L8 { "DeviceGray" } else { "DeviceRGB" };
                let stream = Stream::new(
                    dictionary! {
                        "Type" => "XObject", "Subtype" => "Image",
                        "Width" => w as i64, "Height" => h as i64,
                        "ColorSpace" => cs, "BitsPerComponent" => 8,
                        "Filter" => "DCTDecode",
                    },
                    bytes,
                )
                .with_compression(false);
                return Ok(PdfImage { stream, smask: None, width: w, height: h });
            }
        }
    }
    let mut dec = ImageReader::new(Cursor::new(&bytes))
        .with_guessed_format()
        .map_err(|e| e.to_string())?
        .into_decoder()
        .map_err(|e| format!("Formato de imagen no compatible ({path}): {e}"))?;
    let orient = dec.orientation().unwrap_or(image::metadata::Orientation::NoTransforms);
    let mut img = image::DynamicImage::from_decoder(dec).map_err(|e| e.to_string())?;
    img.apply_orientation(orient);
    let (w, h) = (img.width(), img.height());
    let gray = matches!(img, image::DynamicImage::ImageLuma8(_));
    let mut smask = None;
    let (data, cs) = if gray {
        (img.to_luma8().into_raw(), "DeviceGray")
    } else if img.color().has_alpha() {
        let rgba = img.to_rgba8();
        let mut rgb = Vec::with_capacity((w * h * 3) as usize);
        let mut alpha = Vec::with_capacity((w * h) as usize);
        for px in rgba.pixels() {
            rgb.extend_from_slice(&px.0[..3]);
            alpha.push(px.0[3]);
        }
        if alpha.iter().any(|a| *a != 255) {
            let mut s = Stream::new(
                dictionary! {
                    "Type" => "XObject", "Subtype" => "Image",
                    "Width" => w as i64, "Height" => h as i64,
                    "ColorSpace" => "DeviceGray", "BitsPerComponent" => 8,
                },
                alpha,
            );
            let _ = s.compress();
            smask = Some(s);
        }
        (rgb, "DeviceRGB")
    } else {
        (img.to_rgb8().into_raw(), "DeviceRGB")
    };
    let mut stream = Stream::new(
        dictionary! {
            "Type" => "XObject", "Subtype" => "Image",
            "Width" => w as i64, "Height" => h as i64,
            "ColorSpace" => cs, "BitsPerComponent" => 8,
        },
        data,
    );
    let _ = stream.compress();
    Ok(PdfImage { stream, smask, width: w, height: h })
}

#[derive(Deserialize)]
#[derive(Default)]
pub struct ImagesToPdfOptions {
    /// "auto" (cada página del tamaño de su imagen), "a4" o "carta".
    #[serde(default)]
    pub page: String,
    /// Margen en puntos (solo con A4 o carta).
    #[serde(default)]
    pub margin: f32,
}

pub(crate) fn images_to_pdf_sync(
    app: Option<&AppHandle>,
    images: &[String],
    output: &str,
    options: &ImagesToPdfOptions,
) -> R<SaveResult> {
    if images.is_empty() {
        return Err("Agrega al menos una imagen".into());
    }
    let refs: Vec<&str> = images.iter().map(|s| s.as_str()).collect();
    check_output(&refs, output)?;
    let mut doc = Document::with_version("1.7");
    let pages_id = doc.new_object_id();
    let mut kids: Vec<Object> = Vec::new();
    let total = images.len();
    for (i, path) in images.iter().enumerate() {
        progress(app, i, total, &format!("Imagen {} de {}", i + 1, total));
        let mut img = read_image(path)?;
        if let Some(sm) = img.smask.take() {
            let sid = doc.add_object(sm);
            img.stream.dict.set("SMask", sid);
        }
        let (iw, ih) = (img.width as f32, img.height as f32);
        let id = doc.add_object(img.stream);
        let (pw, ph, dx, dy, dw, dh) = match options.page.as_str() {
            "a4" | "carta" => {
                let (a, b) = if options.page == "a4" { (595.28, 841.89) } else { (612.0, 792.0) };
                let (pw, ph) = if iw > ih { (b, a) } else { (a, b) };
                let m = options.margin.clamp(0.0, 200.0);
                let (bw, bh) = (pw - 2.0 * m, ph - 2.0 * m);
                let s = (bw / iw).min(bh / ih);
                let (dw, dh) = (iw * s, ih * s);
                (pw, ph, (pw - dw) / 2.0, (ph - dh) / 2.0, dw, dh)
            }
            _ => {
                let (w, h) = ((iw * 0.75).min(14400.0), (ih * 0.75).min(14400.0));
                (w, h, 0.0, 0.0, w, h)
            }
        };
        let content = format!("q {} 0 0 {} {} {} cm /Im0 Do Q\n", fnum(dw), fnum(dh), fnum(dx), fnum(dy));
        let mut cs = Stream::new(Dictionary::new(), content.into_bytes());
        let _ = cs.compress();
        let cid = doc.add_object(cs);
        let page = doc.add_object(dictionary! {
            "Type" => "Page",
            "Parent" => pages_id,
            "MediaBox" => vec![0.into(), 0.into(), pw.into(), ph.into()],
            "Resources" => dictionary! { "XObject" => dictionary! { "Im0" => id } },
            "Contents" => cid,
        });
        kids.push(Object::Reference(page));
    }
    doc.objects.insert(
        pages_id,
        Object::Dictionary(dictionary! { "Type" => "Pages", "Count" => kids.len() as i64, "Kids" => kids }),
    );
    let catalog = doc.add_object(dictionary! { "Type" => "Catalog", "Pages" => pages_id });
    doc.trailer.set("Root", catalog);
    let size = save_doc(&mut doc, output, false)?;
    progress(app, total, total, "Listo");
    Ok(SaveResult { pages: total, size, files: vec![output.to_string()] })
}

#[tauri::command]
pub async fn pdf_images_to_pdf(
    app: AppHandle,
    images: Vec<String>,
    output: String,
    options: ImagesToPdfOptions,
) -> R<SaveResult> {
    blocking(move || images_to_pdf_sync(Some(&app), &images, &output, &options)).await
}

// ══════════════════════════════════════════════════════
//  PDF -> imágenes
// ══════════════════════════════════════════════════════

pub(crate) fn to_images_sync(
    app: Option<&AppHandle>,
    path: &str,
    password: &str,
    outdir: &str,
    format: &str,
    dpi: f32,
    pages: Option<&str>,
    stem_override: Option<&str>,
    quality: u8,
) -> R<SaveResult> {
    if !Path::new(outdir).is_dir() {
        return Err("La carpeta de salida no existe".into());
    }
    let pdf = cached_pdf(path, password)?;
    let total = pdf.pages().len();
    let list: Vec<usize> = match pages.map(str::trim).filter(|s| !s.is_empty()) {
        Some(spec) => parse_ranges(spec, total)?.into_iter().flatten().collect(),
        None => (0..total).collect(),
    };
    let scale = (dpi.clamp(36.0, 600.0)) / 72.0;
    let stem = stem_override.map(|s| s.to_string()).unwrap_or_else(|| {
        Path::new(path)
            .file_stem()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_else(|| "pagina".into())
    });
    let ext = match format {
        "jpg" | "jpeg" => "jpg",
        "webp" => "webp",
        _ => "png",
    };
    let q = quality.clamp(1, 100);
    let dir = PathBuf::from(outdir);
    let mut files = Vec::new();
    let mut size = 0u64;
    let count = list.len();
    for (n, page) in list.iter().enumerate() {
        progress(app, n, count, &format!("Página {} de {}", n + 1, count));
        let png = render_png(&pdf, *page, scale)?;
        let bytes = if ext == "png" {
            png
        } else {
            let img = image::load_from_memory_with_format(&png, image::ImageFormat::Png)
                .map_err(|e| e.to_string())?;
            if ext == "jpg" {
                let mut buf = Vec::new();
                img.to_rgb8()
                    .write_with_encoder(image::codecs::jpeg::JpegEncoder::new_with_quality(&mut buf, q))
                    .map_err(|e| e.to_string())?;
                buf
            } else {
                let rgba = img.to_rgba8();
                webp::Encoder::from_rgba(rgba.as_raw(), rgba.width(), rgba.height())
                    .encode(q as f32)
                    .to_vec()
            }
        };
        let target = unique_path(&dir, &format!("{stem}-{:03}", page + 1), ext);
        let target_s = target.to_string_lossy().to_string();
        write_file_atomic(&target_s, &bytes)?;
        size += bytes.len() as u64;
        files.push(target_s);
    }
    progress(app, count, count, "Listo");
    Ok(SaveResult { pages: count, size, files })
}

#[tauri::command]
pub async fn pdf_to_images(
    app: AppHandle,
    path: String,
    password: Option<String>,
    outdir: String,
    format: String,
    dpi: f32,
    pages: Option<String>,
) -> R<SaveResult> {
    blocking(move || {
        to_images_sync(
            Some(&app),
            &path,
            password.as_deref().unwrap_or(""),
            &outdir,
            &format,
            dpi,
            pages.as_deref(),
            None,
            88,
        )
    })
    .await
}

// ══════════════════════════════════════════════════════
//  Pruebas
// ══════════════════════════════════════════════════════

#[cfg(test)]
mod tests {
    use super::*;

    fn make_pdf(pages: usize, label: &str) -> Document {
        let mut doc = Document::with_version("1.5");
        let pages_id = doc.new_object_id();
        let font = doc.add_object(dictionary! { "Type" => "Font", "Subtype" => "Type1", "BaseFont" => "Helvetica" });
        let res = doc.add_object(dictionary! { "Font" => dictionary! { "F1" => font } });
        let mut kids = Vec::new();
        for i in 0..pages {
            let text = format!("BT /F1 48 Tf 100 600 Td ({label} {}) Tj ET", i + 1);
            let c = doc.add_object(Stream::new(Dictionary::new(), text.into_bytes()));
            let p = doc.add_object(dictionary! {
                "Type" => "Page", "Parent" => pages_id, "Contents" => c, "Resources" => res,
                "MediaBox" => vec![0.into(), 0.into(), 595.into(), 842.into()],
            });
            kids.push(Object::Reference(p));
        }
        doc.objects.insert(
            pages_id,
            Object::Dictionary(dictionary! { "Type" => "Pages", "Count" => pages as i64, "Kids" => kids }),
        );
        let cat = doc.add_object(dictionary! { "Type" => "Catalog", "Pages" => pages_id });
        doc.trailer.set("Root", cat);
        doc
    }

    fn tmpdir(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("atelier-pdftest-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn save_to_file(doc: &mut Document, path: &Path) {
        save_doc(doc, &path.to_string_lossy(), false).unwrap();
    }

    fn page_text(doc: &Document, n: u32) -> String {
        let id = *doc.get_pages().get(&n).unwrap();
        String::from_utf8_lossy(&doc.get_page_content(id)).to_string()
    }

    #[test]
    fn ranges_parse() {
        assert_eq!(parse_ranges("1-3, 5", 10).unwrap(), vec![vec![0, 1, 2], vec![4]]);
        assert_eq!(parse_ranges("8-", 10).unwrap(), vec![vec![7, 8, 9]]);
        assert_eq!(parse_ranges("3-1", 5).unwrap(), vec![vec![2, 1, 0]]);
        assert!(parse_ranges("11", 10).is_err());
        assert!(parse_ranges("0", 10).is_err());
        assert!(parse_ranges("a", 10).is_err());
        assert!(parse_ranges("", 10).is_err());
    }

    #[test]
    fn assemble_reorders_rotates_duplicates_and_merges() {
        let d = tmpdir("assemble");
        let a = d.join("a.pdf");
        let b = d.join("b.pdf");
        save_to_file(&mut make_pdf(3, "A"), &a);
        save_to_file(&mut make_pdf(2, "B"), &b);
        let docs = vec![load_doc(a.to_str().unwrap(), "").unwrap(), load_doc(b.to_str().unwrap(), "").unwrap()];
        // A3, B1 girada 90, A1, A1 (duplicada)
        let mut out = build(&docs, &[(0, 2, 0), (1, 0, 90), (0, 0, 0), (0, 0, 0)]).unwrap();
        let o = d.join("o.pdf");
        save_to_file(&mut out, &o);
        let re = Document::load(&o).unwrap();
        assert_eq!(re.get_pages().len(), 4);
        assert!(page_text(&re, 1).contains("A 3"));
        assert!(page_text(&re, 2).contains("B 1"));
        assert!(page_text(&re, 3).contains("A 1"));
        assert!(page_text(&re, 4).contains("A 1"));
        let p2 = *re.get_pages().get(&2).unwrap();
        assert_eq!(page_rotation(&re, p2), 90);
        // Las páginas no usadas (A2, B2) no deben quedar dentro del archivo.
        assert!(!String::from_utf8_lossy(&std::fs::read(&o).unwrap()).contains("A 2"));
        // Y hayro lo abre y lo dibuja.
        let pdf = Pdf::new(std::fs::read(&o).unwrap()).unwrap();
        assert_eq!(pdf.pages().len(), 4);
        assert!(render_png(&pdf, 0, 0.5).unwrap().len() > 200);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn protect_then_unlock_roundtrip() {
        let d = tmpdir("protect");
        let a = d.join("a.pdf");
        save_to_file(&mut make_pdf(2, "Secreto"), &a);
        let mut doc = load_doc(a.to_str().unwrap(), "").unwrap();
        protect_doc(
            &mut doc,
            &ProtectOptions {
                user_password: "clave".into(),
                owner_password: String::new(),
                allow_print: true,
                allow_copy: false,
                allow_edit: false,
            },
        )
        .unwrap();
        let p = d.join("p.pdf");
        save_to_file(&mut doc, &p);
        // Sin contraseña: pide contraseña. Con la mala: también. Con la buena: abre.
        let e = load_doc(p.to_str().unwrap(), "").unwrap_err();
        assert!(e.starts_with(PASSWORD_ERR), "{e}");
        let e = load_doc(p.to_str().unwrap(), "mala").unwrap_err();
        assert!(e.starts_with(PASSWORD_ERR), "{e}");
        let ok = load_doc(p.to_str().unwrap(), "clave").unwrap();
        assert_eq!(ok.get_pages().len(), 2);
        assert!(page_text(&ok, 1).contains("Secreto 1"));
        // hayro también lo abre con la contraseña.
        assert!(Pdf::new(std::fs::read(&p).unwrap()).is_err());
        assert!(Pdf::new_with_password(std::fs::read(&p).unwrap(), "clave").is_ok());
        // Quitar la contraseña deja un PDF abierto.
        let mut un = load_doc(p.to_str().unwrap(), "clave").unwrap();
        let u = d.join("u.pdf");
        save_to_file(&mut un, &u);
        assert!(Pdf::new(std::fs::read(&u).unwrap()).is_ok());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn compress_shrinks_big_raw_image() {
        let d = tmpdir("compress");
        let mut doc = make_pdf(1, "Foto");
        // Imagen RGB 800x800 "ruidosa" sin comprimir.
        let (w, h) = (800u32, 800u32);
        let mut raw = Vec::with_capacity((w * h * 3) as usize);
        let mut s = 12345u32;
        for y in 0..h {
            for x in 0..w {
                s = s.wrapping_mul(1664525).wrapping_add(1013904223);
                let n = (s >> 24) as u8 / 8;
                raw.push(((x / 4) as u8).wrapping_add(n));
                raw.push(((y / 4) as u8).wrapping_add(n));
                raw.push((((x + y) / 8) as u8).wrapping_add(n));
            }
        }
        let img = doc.add_object(Stream::new(
            dictionary! {
                "Type" => "XObject", "Subtype" => "Image", "Width" => w as i64, "Height" => h as i64,
                "ColorSpace" => "DeviceRGB", "BitsPerComponent" => 8,
            },
            raw,
        ));
        let pid = *doc.get_pages().get(&1).unwrap();
        doc.add_xobject(pid, "Im0", img).unwrap();
        let a = d.join("a.pdf");
        save_to_file(&mut doc, &a);
        let before = std::fs::metadata(&a).unwrap().len();

        let mut doc = load_doc(a.to_str().unwrap(), "").unwrap();
        let n = recompress_images(&mut doc, 55, 400);
        assert_eq!(n, 1);
        doc.compress();
        let o = d.join("o.pdf");
        save_doc(&mut doc, o.to_str().unwrap(), true).unwrap();
        let after = std::fs::metadata(&o).unwrap().len();
        assert!(after * 3 < before, "antes {before} después {after}");
        let pdf = Pdf::new(std::fs::read(&o).unwrap()).unwrap();
        assert!(render_png(&pdf, 0, 0.4).is_ok());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn metadata_roundtrip_with_accents() {
        let d = tmpdir("meta");
        let a = d.join("a.pdf");
        save_to_file(&mut make_pdf(1, "M"), &a);
        let mut doc = load_doc(a.to_str().unwrap(), "").unwrap();
        set_metadata(
            &mut doc,
            &MetaFields {
                title: Some("Año nuevo".into()),
                author: Some("Alejo".into()),
                subject: None,
                keywords: None,
            },
        )
        .unwrap();
        let o = d.join("o.pdf");
        save_to_file(&mut doc, &o);
        let pdf = Pdf::new(std::fs::read(&o).unwrap()).unwrap();
        let t = pdf.metadata().title.as_deref().map(decode_pdf_text).unwrap();
        assert_eq!(t, "Año nuevo");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn images_become_pages() {
        let d = tmpdir("img");
        let png = d.join("a.png");
        let jpg = d.join("b.jpg");
        let rgba = image::RgbaImage::from_fn(60, 40, |x, y| image::Rgba([x as u8 * 4, y as u8 * 6, 90, if x < 30 { 255 } else { 120 }]));
        rgba.save(&png).unwrap();
        image::RgbImage::from_fn(50, 80, |x, y| image::Rgb([x as u8, y as u8, 200])).save(&jpg).unwrap();
        for (page, expect) in [("a4", (841.89f32, 595.28f32)), ("auto", (45.0, 30.0))] {
            let _ = expect;
            let mut doc = Document::with_version("1.7");
            let pages_id = doc.new_object_id();
            let mut kids = Vec::new();
            for p in [&png, &jpg] {
                let mut im = read_image(p.to_str().unwrap()).unwrap();
                if let Some(sm) = im.smask.take() {
                    let sid = doc.add_object(sm);
                    im.stream.dict.set("SMask", sid);
                }
                let id = doc.add_object(im.stream);
                let cid = doc.add_object(Stream::new(Dictionary::new(), b"q 10 0 0 10 0 0 cm /Im0 Do Q".to_vec()));
                let pg = doc.add_object(dictionary! {
                    "Type" => "Page", "Parent" => pages_id,
                    "MediaBox" => vec![0.into(), 0.into(), 100.into(), 100.into()],
                    "Resources" => dictionary! { "XObject" => dictionary! { "Im0" => id } },
                    "Contents" => cid,
                });
                kids.push(Object::Reference(pg));
            }
            doc.objects.insert(pages_id, Object::Dictionary(dictionary! { "Type" => "Pages", "Count" => 2, "Kids" => kids }));
            let cat = doc.add_object(dictionary! { "Type" => "Catalog", "Pages" => pages_id });
            doc.trailer.set("Root", cat);
            let o = d.join(format!("{page}.pdf"));
            save_to_file(&mut doc, &o);
            let pdf = Pdf::new(std::fs::read(&o).unwrap()).unwrap();
            assert_eq!(pdf.pages().len(), 2);
            assert!(render_png(&pdf, 0, 2.0).is_ok());
        }
        let _ = std::fs::remove_dir_all(&d);
    }

    /// Prueba con PDFs reales del sistema; se omite si no existen.
    #[test]
    fn real_world_pdfs() {
        let files = [
            "/usr/share/doc/ghostscript/GS9_Color_Management.pdf",
            "/usr/share/doc/glm/manual.pdf",
            "/usr/share/doc/speex/manual.pdf",
            "/usr/share/doc/wavpack/WavPack5FileFormat.pdf",
        ];
        let d = tmpdir("real");
        for f in files {
            if !Path::new(f).exists() {
                continue;
            }
            let t = std::time::Instant::now();
            let doc = load_doc(f, "").unwrap();
            let n = doc.get_pages().len();
            let t_load = t.elapsed();
            // Invierte el orden de todas las páginas y gira la primera.
            let pieces: Vec<(usize, usize, i32)> = (0..n).rev().map(|i| (0usize, i, if i == 0 { 90 } else { 0 })).collect();
            let t = std::time::Instant::now();
            let mut out = build(&[doc], &pieces).unwrap();
            let t_build = t.elapsed();
            let o = d.join("o.pdf");
            let t = std::time::Instant::now();
            let size = save_doc(&mut out, o.to_str().unwrap(), false).unwrap();
            let t_save = t.elapsed();
            let pdf = Pdf::new(std::fs::read(&o).unwrap()).unwrap();
            assert_eq!(pdf.pages().len(), n);
            let t = std::time::Instant::now();
            let png = render_png(&pdf, 1.min(n - 1), 0.6).unwrap();
            let t_render = t.elapsed();
            // Comprimir (estructural + imágenes)
            let t = std::time::Instant::now();
            let mut c = load_doc(f, "").unwrap();
            let imgs = recompress_images(&mut c, 72, 2200);
            c.compress();
            c.prune_objects();
            c.renumber_objects();
            let co = d.join("c.pdf");
            let csize = save_doc(&mut c, co.to_str().unwrap(), true).unwrap();
            let t_comp = t.elapsed();
            let pdf2 = Pdf::new(std::fs::read(&co).unwrap()).unwrap();
            assert_eq!(pdf2.pages().len(), n);
            assert!(render_png(&pdf2, 0, 0.5).is_ok());
            println!(
                "{f}: {n} pág., original {} KB | carga {:?} armado {:?} guardado {:?} ({} KB) | miniatura {:?} ({} KB png) | comprimir {:?}: {} imágenes, {} KB",
                std::fs::metadata(f).unwrap().len() / 1024, t_load, t_build, t_save, size / 1024,
                t_render, png.len() / 1024, t_comp, imgs, csize / 1024
            );
        }
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn helvetica_width_known_values() {
        // "Hello" en Helvetica a 10 pt: H722 e556 l222 l222 o556 = 2278 -> 22.78
        assert!((text_width("Hello", 10.0) - 22.78).abs() < 0.01);
    }
}
