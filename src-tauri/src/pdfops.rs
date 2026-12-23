//! Operaciones de la mesa de trabajo de PDF.
//!
//! La interfaz trabaja sobre un documento: cada operación recibe un PDF y
//! escribe otro, normalmente en la carpeta temporal de la sesión. Así se pueden
//! encadenar y deshacer, y el original nunca se toca. Todo ocurre en el equipo.
//!
//! Las posiciones llegan en coordenadas "visuales": de 0 a 1 sobre la página tal
//! como se ve (ya girada y recortada), con el origen arriba a la izquierda.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

use hayro::hayro_interpret::font::{GlyphRun, Glyph};
use hayro::hayro_interpret::{
    interpret_page, BlendMode, ClipPath, Context, Device, DrawMode, DrawProps, Image,
    ImageDrawProps, InterpreterCache, InterpreterSettings, SoftMask, TransformExt,
};
use hayro::hayro_interpret::hayro_cmap::BfString;
use hayro::hayro_interpret::kurbo::{BezPath, Point, Rect};
use lopdf::dictionary;
use lopdf::{Dictionary, Document, Object, ObjectId, Stream};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

use crate::pdftools::*;

type R<T> = Result<T, String>;

static CANCEL: AtomicBool = AtomicBool::new(false);

#[tauri::command]
pub fn pdf_cancel() {
    CANCEL.store(true, Ordering::SeqCst);
}

fn cancelled() -> R<()> {
    if CANCEL.load(Ordering::SeqCst) {
        Err("Cancelado".into())
    } else {
        Ok(())
    }
}

// ══════════════════════════════════════════════════════
//  Carpeta temporal de la sesión
// ══════════════════════════════════════════════════════

fn session_dir(app: &AppHandle) -> R<PathBuf> {
    let root = app.path().app_cache_dir().map_err(|e| e.to_string())?.join("pdf-sesion");
    let mine = root.join(std::process::id().to_string());
    if !mine.is_dir() {
        // Restos de sesiones anteriores (copias sin cifrar): fuera.
        if let Ok(entries) = std::fs::read_dir(&root) {
            for e in entries.flatten() {
                let _ = std::fs::remove_dir_all(e.path());
            }
        }
        std::fs::create_dir_all(&mine).map_err(|e| format!("No se pudo crear la carpeta temporal: {e}"))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&mine, std::fs::Permissions::from_mode(0o700));
        }
    }
    Ok(mine)
}

/// Una ruta libre dentro de la carpeta de la sesión.
#[tauri::command]
pub fn pdf_temp_path(app: AppHandle, name: String) -> R<String> {
    static SEQ: AtomicUsize = AtomicUsize::new(1);
    let dir = session_dir(&app)?.join(SEQ.fetch_add(1, Ordering::SeqCst).to_string());
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let name: String = name.chars().map(|c| if matches!(c, '/' | '\\' | ':') { '_' } else { c }).collect();
    Ok(dir.join(name).to_string_lossy().to_string())
}

/// Borra las copias temporales (al empezar un documento nuevo o al salir).
#[tauri::command]
pub fn pdf_session_clear(app: AppHandle) {
    if let Ok(dir) = session_dir(&app) {
        let _ = std::fs::remove_dir_all(dir);
    }
}

pub fn clear_on_exit(app: &AppHandle) {
    pdf_session_clear(app.clone());
}

// ══════════════════════════════════════════════════════
//  Utilidades de página
// ══════════════════════════════════════════════════════

#[derive(Clone, Copy)]
struct View {
    /// Tamaño visible (ya con el giro).
    vw: f32,
    vh: f32,
    /// Matriz de coordenadas visuales (origen abajo a la izquierda) a la página.
    m: [f32; 6],
}

fn view_of(doc: &Document, pid: ObjectId) -> View {
    let (x0, y0, w, h) = page_box(doc, pid);
    let rot = page_rotation(doc, pid);
    let (vw, vh) = if rot % 180 == 90 { (h, w) } else { (w, h) };
    View { vw, vh, m: visual_matrix(rot, x0, y0, w, h) }
}

fn cm(m: [f32; 6]) -> String {
    format!("{} {} {} {} {} {} cm", fnum(m[0]), fnum(m[1]), fnum(m[2]), fnum(m[3]), fnum(m[4]), fnum(m[5]))
}

fn page_ids(doc: &Document) -> Vec<ObjectId> {
    doc.get_pages().into_values().collect()
}

/// Índices (desde 0) a los que se aplica una operación. Sin lista, todos.
fn targets(pages: &Option<Vec<usize>>, total: usize) -> Vec<usize> {
    match pages {
        Some(list) => {
            let mut v: Vec<usize> = list.iter().copied().filter(|i| *i < total).collect();
            v.sort_unstable();
            v.dedup();
            v
        }
        None => (0..total).collect(),
    }
}

/// Añade operaciones a una página, por encima o por debajo de lo que ya tiene.
fn append_ops(doc: &mut Document, pid: ObjectId, ops: Vec<u8>, behind: bool) -> R<()> {
    let old = doc.get_page_contents(pid);
    let mut arr: Vec<Object> = Vec::new();
    if behind {
        let first = doc.add_object(Stream::new(Dictionary::new(), ops));
        arr.push(Object::Reference(first));
        arr.extend(old.into_iter().map(Object::Reference));
    } else {
        let pre = doc.add_object(Stream::new(Dictionary::new(), b"q\n".to_vec()));
        let mut post_bytes = b"\nQ\n".to_vec();
        post_bytes.extend(ops);
        let post = doc.add_object(Stream::new(Dictionary::new(), post_bytes));
        arr.push(Object::Reference(pre));
        arr.extend(old.into_iter().map(Object::Reference));
        arr.push(Object::Reference(post));
    }
    doc.get_dictionary_mut(pid).map_err(|e| e.to_string())?.set("Contents", Object::Array(arr));
    Ok(())
}

fn hex_rgb(color: &str) -> (f32, f32, f32) {
    let c = color.trim_start_matches('#');
    let part = |i: usize| c.get(i..i + 2).and_then(|h| u8::from_str_radix(h, 16).ok()).map(|v| v as f32 / 255.0);
    match (part(0), part(2), part(4)) {
        (Some(r), Some(g), Some(b)) => (r, g, b),
        _ => (0.0, 0.0, 0.0),
    }
}

/// Las letras estándar de PDF: no hace falta incrustar nada.
fn base_font(font: &str, bold: bool) -> &'static str {
    match (font, bold) {
        ("serif", false) => "Times-Roman",
        ("serif", true) => "Times-Bold",
        ("mono", false) => "Courier",
        ("mono", true) => "Courier-Bold",
        (_, true) => "Helvetica-Bold",
        _ => "Helvetica",
    }
}

fn font_resource(doc: &mut Document, cache: &mut HashMap<&'static str, ObjectId>, name: &'static str) -> ObjectId {
    *cache.entry(name).or_insert_with(|| {
        doc.add_object(dictionary! {
            "Type" => "Font", "Subtype" => "Type1", "BaseFont" => name, "Encoding" => "WinAnsiEncoding",
        })
    })
}

fn measure(text: &str, size: f32, font: &str, bold: bool) -> f32 {
    match font {
        "mono" => text.chars().count() as f32 * 0.6 * size,
        "serif" => text_width(text, size) * 0.92,
        _ => text_width(text, size) * if bold { 1.06 } else { 1.0 },
    }
}

fn gs_state(doc: &mut Document, opacity: f32, multiply: bool) -> ObjectId {
    let o = opacity.clamp(0.02, 1.0);
    let mut d = dictionary! { "Type" => "ExtGState", "CA" => o, "ca" => o };
    if multiply {
        d.set("BM", "Multiply");
    }
    doc.add_object(d)
}

/// Texto de color en una posición visual (origen abajo a la izquierda).
#[allow(clippy::too_many_arguments)]
fn text_op(res: &str, gs: Option<&str>, size: f32, rgb: (f32, f32, f32), text: &str, x: f32, y: f32, angle: f32) -> Vec<u8> {
    let (s, c) = angle.to_radians().sin_cos();
    let gs = gs.map(|g| format!("/{g} gs ")).unwrap_or_default();
    let mut v = format!(
        "q {gs}{} {} {} rg BT /{res} {} Tf {} {} {} {} {} {} Tm ",
        fnum(rgb.0), fnum(rgb.1), fnum(rgb.2), fnum(size), fnum(c), fnum(s), fnum(-s), fnum(c), fnum(x), fnum(y)
    )
    .into_bytes();
    v.extend(pdf_literal(text));
    v.extend_from_slice(b" Tj ET Q\n");
    v
}

fn data_url_bytes(src: &str) -> R<Vec<u8>> {
    use base64::Engine;
    if let Some(rest) = src.strip_prefix("data:") {
        let b64 = rest.split_once(',').map(|x| x.1).ok_or("Imagen no válida")?;
        base64::engine::general_purpose::STANDARD.decode(b64).map_err(|_| "Imagen no válida".to_string())
    } else {
        std::fs::read(src).map_err(|e| format!("No se pudo leer {src}: {e}"))
    }
}

fn add_image(doc: &mut Document, src: &str) -> R<(ObjectId, f32, f32)> {
    let mut img = image_from_bytes(data_url_bytes(src)?, "imagen")?;
    if let Some(sm) = img.smask.take() {
        let sid = doc.add_object(sm);
        img.stream.dict.set("SMask", sid);
    }
    let (w, h) = (img.width as f32, img.height as f32);
    Ok((doc.add_object(img.stream), w, h))
}

// ══════════════════════════════════════════════════════
//  Marca de agua
// ══════════════════════════════════════════════════════

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Mark {
    pub text: String,
    /// Imagen (ruta o data URL). Si viene, se usa en vez del texto.
    pub image: String,
    /// Tamaño del texto en puntos.
    pub size: f32,
    /// Ancho de la imagen como fracción del ancho de la página.
    pub scale: f32,
    pub opacity: f32,
    pub angle: f32,
    pub color: String,
    pub tile: bool,
    pub behind: bool,
    /// Posición del centro (0..1). Solo sin mosaico.
    pub x: f32,
    pub y: f32,
    pub pages: Option<Vec<usize>>,
}
impl Default for Mark {
    fn default() -> Self {
        Mark {
            text: String::new(), image: String::new(), size: 72.0, scale: 0.4, opacity: 0.25, angle: 45.0,
            color: "#808080".into(), tile: false, behind: false, x: 0.5, y: 0.5, pages: None,
        }
    }
}

fn watermark(doc: &mut Document, w: &Mark) -> R<()> {
    if w.image.is_empty() && w.text.trim().is_empty() {
        return Err("Escribe el texto de la marca o elige una imagen".into());
    }
    let ids = page_ids(doc);
    let mut fonts = HashMap::new();
    let font = font_resource(doc, &mut fonts, "Helvetica-Bold");
    let gs = gs_state(doc, w.opacity, false);
    let image = if w.image.is_empty() { None } else { Some(add_image(doc, &w.image)?) };
    let rgb = hex_rgb(&w.color);
    for i in targets(&w.pages, ids.len()) {
        let pid = ids[i];
        let v = view_of(doc, pid);
        let size = w.size.clamp(6.0, 600.0);
        let (iw, ih) = match image {
            Some((_, a, b)) => {
                let width = (w.scale.clamp(0.03, 1.5)) * v.vw;
                (width, width * b / a.max(1.0))
            }
            None => (measure(&w.text, size, "sans", true), size),
        };
        let mut centers = Vec::new();
        if w.tile {
            let (sx, sy) = ((iw + 90.0).max(120.0), (ih + 120.0).max(120.0));
            let mut y = sy / 2.0;
            let mut row = 0;
            while y < v.vh + sy / 2.0 {
                let mut x = if row % 2 == 0 { sx / 2.0 } else { 0.0 };
                while x < v.vw + sx / 2.0 {
                    centers.push((x, y));
                    x += sx;
                }
                y += sy;
                row += 1;
            }
        } else {
            centers.push((w.x.clamp(0.0, 1.0) * v.vw, (1.0 - w.y.clamp(0.0, 1.0)) * v.vh));
        }
        let (s, c) = w.angle.to_radians().sin_cos();
        let mut ops: Vec<u8> = format!("q {}\n", cm(v.m)).into_bytes();
        for (cx, cy) in centers {
            if image.is_some() {
                ops.extend_from_slice(
                    format!(
                        "q /AtlGS gs 1 0 0 1 {} {} cm {} {} {} {} 0 0 cm {} 0 0 {} {} {} cm /AtlIm Do Q\n",
                        fnum(cx), fnum(cy), fnum(c), fnum(s), fnum(-s), fnum(c),
                        fnum(iw), fnum(ih), fnum(-iw / 2.0), fnum(-ih / 2.0)
                    )
                    .as_bytes(),
                );
            } else {
                let (px, py) = (-iw / 2.0, -0.3 * size);
                ops.extend(text_op("AtlB", Some("AtlGS"), size, rgb, &w.text, cx + px * c - py * s, cy + px * s + py * c, w.angle));
            }
        }
        ops.extend_from_slice(b"Q\n");
        append_ops(doc, pid, ops, w.behind)?;
        add_resource(doc, pid, "Font", "AtlB", font)?;
        add_resource(doc, pid, "ExtGState", "AtlGS", gs)?;
        if let Some((id, _, _)) = image {
            add_resource(doc, pid, "XObject", "AtlIm", id)?;
        }
    }
    Ok(())
}

// ══════════════════════════════════════════════════════
//  Numeración, encabezado y pie
// ══════════════════════════════════════════════════════

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Headers {
    /// Claves "tl", "tc", "tr", "bl", "bc", "br" (arriba/abajo, izquierda/centro/derecha).
    pub slots: HashMap<String, String>,
    pub size: f32,
    pub margin: f32,
    pub color: String,
    pub font: String,
    pub start: i64,
    pub skip_first: bool,
    /// Para {archivo} y {fecha}.
    pub filename: String,
    pub date: String,
    pub pages: Option<Vec<usize>>,
}
impl Default for Headers {
    fn default() -> Self {
        Headers {
            slots: HashMap::new(), size: 10.0, margin: 28.0, color: "#333333".into(), font: "sans".into(),
            start: 1, skip_first: false, filename: String::new(), date: String::new(), pages: None,
        }
    }
}

/// "{n}", "{n:6}" (con ceros, para numeración Bates), "{total}", "{fecha}", "{archivo}".
fn fill(template: &str, n: i64, total: i64, h: &Headers) -> String {
    let mut out = template.to_string();
    while let Some(a) = out.find("{n:") {
        let Some(len) = out[a..].find('}') else { break };
        let width: usize = out[a + 3..a + len].parse().unwrap_or(1).min(12);
        out.replace_range(a..a + len + 1, &format!("{n:0width$}"));
    }
    out.replace("{n}", &n.to_string())
        .replace("{total}", &total.to_string())
        .replace("{fecha}", &h.date)
        .replace("{archivo}", &h.filename)
}

fn headers(doc: &mut Document, h: &Headers) -> R<()> {
    if h.slots.values().all(|s| s.trim().is_empty()) {
        return Err("Escribe al menos un texto".into());
    }
    let ids = page_ids(doc);
    let list: Vec<usize> = targets(&h.pages, ids.len()).into_iter().filter(|i| !(h.skip_first && *i == 0)).collect();
    let total = h.start + list.len() as i64 - 1;
    let mut fonts = HashMap::new();
    let font = font_resource(doc, &mut fonts, base_font(&h.font, false));
    let size = h.size.clamp(5.0, 48.0);
    let rgb = hex_rgb(&h.color);
    for (k, i) in list.iter().enumerate() {
        let pid = ids[*i];
        let v = view_of(doc, pid);
        let n = h.start + k as i64;
        let mut ops: Vec<u8> = format!("q {}\n", cm(v.m)).into_bytes();
        let margin = h.margin.clamp(0.0, 200.0);
        for (slot, template) in &h.slots {
            if template.trim().is_empty() {
                continue;
            }
            let text = fill(template, n, total, h);
            let tw = measure(&text, size, &h.font, false);
            let x = match slot.chars().nth(1) {
                Some('l') => margin,
                Some('r') => v.vw - margin - tw,
                _ => (v.vw - tw) / 2.0,
            };
            let y = if slot.starts_with('t') { v.vh - margin - size * 0.8 } else { margin - size * 0.2 };
            ops.extend(text_op("AtlH", None, size, rgb, &text, x, y, 0.0));
        }
        ops.extend_from_slice(b"Q\n");
        append_ops(doc, pid, ops, false)?;
        add_resource(doc, pid, "Font", "AtlH", font)?;
    }
    Ok(())
}

// ══════════════════════════════════════════════════════
//  Elementos colocados a mano: texto, firma, imagen, formas, dibujo
// ══════════════════════════════════════════════════════

#[derive(Deserialize, Clone, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Item {
    pub page: usize,
    pub kind: String,
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
    pub color: String,
    pub opacity: f32,
    pub text: String,
    pub size: f32,
    pub font: String,
    pub bold: bool,
    pub image: String,
    pub stroke: f32,
    pub fill: bool,
    /// Trazo a mano (puntos 0..1 sobre la página).
    pub points: Vec<[f32; 2]>,
}

fn overlay(doc: &mut Document, items: &[Item]) -> R<()> {
    if items.is_empty() {
        return Err("No hay nada que agregar".into());
    }
    let ids = page_ids(doc);
    let mut fonts = HashMap::new();
    let mut images: HashMap<String, ObjectId> = HashMap::new();
    let mut pages: Vec<usize> = items.iter().map(|i| i.page).filter(|p| *p < ids.len()).collect();
    pages.sort_unstable();
    pages.dedup();
    let mut seq = 0usize;
    for p in pages {
        let pid = ids[p];
        let v = view_of(doc, pid);
        let mut ops: Vec<u8> = format!("q {}\n", cm(v.m)).into_bytes();
        let mut res: Vec<(&'static str, String, ObjectId)> = Vec::new();
        for it in items.iter().filter(|i| i.page == p) {
            seq += 1;
            let x = it.x * v.vw;
            let w = it.w * v.vw;
            let h = it.h * v.vh;
            // Esquina inferior izquierda en coordenadas de PDF.
            let y = (1.0 - it.y) * v.vh - h;
            let rgb = hex_rgb(&it.color);
            let opacity = if it.opacity <= 0.0 { 1.0 } else { it.opacity };
            let gs_name = format!("AtlG{seq}");
            let gs = gs_state(doc, opacity, it.kind == "highlight");
            res.push(("ExtGState", gs_name.clone(), gs));
            let stroke = if it.stroke <= 0.0 { 2.0 } else { it.stroke };
            let color = format!("{} {} {}", fnum(rgb.0), fnum(rgb.1), fnum(rgb.2));
            match it.kind.as_str() {
                "text" => {
                    let name = base_font(&it.font, it.bold);
                    let font = font_resource(doc, &mut fonts, name);
                    let res_name = format!("AtlF{seq}");
                    res.push(("Font", res_name.clone(), font));
                    let size = it.size.clamp(4.0, 400.0);
                    let top = (1.0 - it.y) * v.vh;
                    for (n, line) in it.text.lines().enumerate() {
                        ops.extend(text_op(&res_name, Some(&gs_name), size, rgb, line, x, top - size * (0.93 + 1.2 * n as f32), 0.0));
                    }
                }
                "image" => {
                    let id = match images.get(&it.image) {
                        Some(id) => *id,
                        None => {
                            let (id, _, _) = add_image(doc, &it.image)?;
                            images.insert(it.image.clone(), id);
                            id
                        }
                    };
                    let name = format!("AtlI{seq}");
                    res.push(("XObject", name.clone(), id));
                    ops.extend_from_slice(
                        format!("q /{gs_name} gs {} 0 0 {} {} {} cm /{name} Do Q\n", fnum(w), fnum(h), fnum(x), fnum(y)).as_bytes(),
                    );
                }
                "rect" | "highlight" => {
                    let paint = if it.fill || it.kind == "highlight" {
                        format!("{color} rg {} {} {} {} re f", fnum(x), fnum(y), fnum(w), fnum(h))
                    } else {
                        format!("{color} RG {} w {} {} {} {} re S", fnum(stroke), fnum(x), fnum(y), fnum(w), fnum(h))
                    };
                    ops.extend_from_slice(format!("q /{gs_name} gs {paint} Q\n").as_bytes());
                }
                "ellipse" => {
                    let (cx, cy, rx, ry) = (x + w / 2.0, y + h / 2.0, w / 2.0, h / 2.0);
                    let k = 0.5523;
                    let path = format!(
                        "{} {} m {} {} {} {} {} {} c {} {} {} {} {} {} c {} {} {} {} {} {} c {} {} {} {} {} {} c h",
                        fnum(cx + rx), fnum(cy),
                        fnum(cx + rx), fnum(cy + ry * k), fnum(cx + rx * k), fnum(cy + ry), fnum(cx), fnum(cy + ry),
                        fnum(cx - rx * k), fnum(cy + ry), fnum(cx - rx), fnum(cy + ry * k), fnum(cx - rx), fnum(cy),
                        fnum(cx - rx), fnum(cy - ry * k), fnum(cx - rx * k), fnum(cy - ry), fnum(cx), fnum(cy - ry),
                        fnum(cx + rx * k), fnum(cy - ry), fnum(cx + rx), fnum(cy - ry * k), fnum(cx + rx), fnum(cy)
                    );
                    let paint = if it.fill { format!("{color} rg {path} f") } else { format!("{color} RG {} w {path} S", fnum(stroke)) };
                    ops.extend_from_slice(format!("q /{gs_name} gs {paint} Q\n").as_bytes());
                }
                "line" | "arrow" | "ink" => {
                    let pts: Vec<(f32, f32)> = it.points.iter().map(|p| (p[0] * v.vw, (1.0 - p[1]) * v.vh)).collect();
                    if pts.len() < 2 {
                        continue;
                    }
                    let mut path = format!("q /{gs_name} gs {color} RG {} w 1 J 1 j {} {} m ", fnum(stroke), fnum(pts[0].0), fnum(pts[0].1));
                    for (px, py) in &pts[1..] {
                        path.push_str(&format!("{} {} l ", fnum(*px), fnum(*py)));
                    }
                    path.push_str("S ");
                    if it.kind == "arrow" {
                        let (a, b) = (pts[pts.len() - 2], pts[pts.len() - 1]);
                        let ang = (b.1 - a.1).atan2(b.0 - a.0);
                        let len = 6.0 + stroke * 3.0;
                        for side in [2.6_f32, -2.6] {
                            path.push_str(&format!(
                                "{} {} m {} {} l S ",
                                fnum(b.0), fnum(b.1), fnum(b.0 + len * (ang + side).cos()), fnum(b.1 + len * (ang + side).sin())
                            ));
                        }
                    }
                    path.push_str("Q\n");
                    ops.extend_from_slice(path.as_bytes());
                }
                _ => {}
            }
        }
        ops.extend_from_slice(b"Q\n");
        append_ops(doc, pid, ops, false)?;
        for (cat, name, id) in res {
            add_resource(doc, pid, cat, &name, id)?;
        }
    }
    Ok(())
}

// ══════════════════════════════════════════════════════
//  Aplanar y limpiar
// ══════════════════════════════════════════════════════

fn num_array(doc: &Document, o: &Object) -> Option<Vec<f32>> {
    let (_, o) = doc.dereference(o).ok()?;
    let v: Vec<f32> = o.as_array().ok()?.iter().filter_map(|x| obj_num(doc, x)).collect();
    Some(v)
}

fn annot_ids(doc: &Document, pid: ObjectId) -> Vec<ObjectId> {
    let Ok(page) = doc.get_dictionary(pid) else { return Vec::new() };
    let Ok(a) = page.get(b"Annots") else { return Vec::new() };
    let Ok((_, a)) = doc.dereference(a) else { return Vec::new() };
    a.as_array().map(|v| v.iter().filter_map(|o| o.as_reference().ok()).collect()).unwrap_or_default()
}

/// La apariencia normal de una anotación, si es un formulario dibujable.
fn appearance(doc: &Document, annot: &Dictionary) -> Option<ObjectId> {
    let (_, ap) = doc.dereference(annot.get(b"AP").ok()?).ok()?;
    let n = ap.as_dict().ok()?.get(b"N").ok()?;
    let (nid, nobj) = doc.dereference(n).ok()?;
    match nobj {
        Object::Stream(_) => nid,
        Object::Dictionary(states) => {
            let state = annot.get(b"AS").ok().and_then(|o| o.as_name().ok()).unwrap_or(b"Off");
            states.get(state).ok()?.as_reference().ok()
        }
        _ => None,
    }
}

/// Dibuja las anotaciones visibles sobre la página y las quita. Los enlaces se
/// conservan.
fn flatten(doc: &mut Document) -> R<usize> {
    let mut done = 0;
    for pid in page_ids(doc) {
        let mut ops: Vec<u8> = Vec::new();
        let mut res: Vec<(String, ObjectId)> = Vec::new();
        let mut keep: Vec<Object> = Vec::new();
        let ids = annot_ids(doc, pid);
        if ids.is_empty() {
            continue;
        }
        for aid in ids {
            let Ok(annot) = doc.get_dictionary(aid).cloned() else { continue };
            let sub = annot.get(b"Subtype").ok().and_then(|o| o.as_name().ok()).unwrap_or(b"").to_vec();
            if sub == b"Link" {
                keep.push(Object::Reference(aid));
                continue;
            }
            let flags = annot.get(b"F").ok().and_then(|o| o.as_i64().ok()).unwrap_or(0);
            // Ocultas (2) o que no se ven en pantalla (32).
            if sub == b"Popup" || flags & (2 | 32) != 0 {
                continue;
            }
            let (Some(rect), Some(form)) = (annot.get(b"Rect").ok().and_then(|o| num_array(doc, o)), appearance(doc, &annot)) else {
                continue;
            };
            if rect.len() < 4 {
                continue;
            }
            let (bbox, matrix) = match doc.get_object(form).and_then(|o| o.as_stream()) {
                Ok(s) => (
                    s.dict.get(b"BBox").ok().and_then(|o| num_array(doc, o)).unwrap_or_else(|| vec![0.0, 0.0, 1.0, 1.0]),
                    s.dict.get(b"Matrix").ok().and_then(|o| num_array(doc, o)).unwrap_or_else(|| vec![1.0, 0.0, 0.0, 1.0, 0.0, 0.0]),
                ),
                Err(_) => continue,
            };
            if bbox.len() < 4 || matrix.len() < 6 {
                continue;
            }
            // Caja que ocupa el BBox una vez aplicada la matriz del formulario.
            let corners = [(bbox[0], bbox[1]), (bbox[2], bbox[1]), (bbox[0], bbox[3]), (bbox[2], bbox[3])]
                .map(|(x, y)| (matrix[0] * x + matrix[2] * y + matrix[4], matrix[1] * x + matrix[3] * y + matrix[5]));
            let xs = corners.map(|c| c.0);
            let ys = corners.map(|c| c.1);
            let (x0, x1) = (xs.iter().cloned().fold(f32::MAX, f32::min), xs.iter().cloned().fold(f32::MIN, f32::max));
            let (y0, y1) = (ys.iter().cloned().fold(f32::MAX, f32::min), ys.iter().cloned().fold(f32::MIN, f32::max));
            if x1 - x0 <= 0.0 || y1 - y0 <= 0.0 {
                continue;
            }
            let sx = (rect[2] - rect[0]).abs() / (x1 - x0);
            let sy = (rect[3] - rect[1]).abs() / (y1 - y0);
            let name = format!("AtlA{done}");
            ops.extend_from_slice(
                format!(
                    "q {} 0 0 {} {} {} cm /{name} Do Q\n",
                    fnum(sx), fnum(sy), fnum(rect[0].min(rect[2]) - sx * x0), fnum(rect[1].min(rect[3]) - sy * y0)
                )
                .as_bytes(),
            );
            if let Ok(s) = doc.get_object_mut(form).and_then(|o| o.as_stream_mut()) {
                s.dict.set("Type", "XObject");
                s.dict.set("Subtype", "Form");
            }
            res.push((name, form));
            done += 1;
        }
        if !ops.is_empty() {
            append_ops(doc, pid, ops, false)?;
            for (name, id) in res {
                add_resource(doc, pid, "XObject", &name, id)?;
            }
        }
        let page = doc.get_dictionary_mut(pid).map_err(|e| e.to_string())?;
        if keep.is_empty() {
            page.remove(b"Annots");
        } else {
            page.set("Annots", Object::Array(keep));
        }
    }
    if let Ok(root) = doc.trailer.get(b"Root").and_then(|o| o.as_reference()) {
        if let Ok(c) = doc.get_dictionary_mut(root) {
            c.remove(b"AcroForm");
        }
    }
    doc.prune_objects();
    Ok(done)
}

#[derive(Deserialize, Default)]
#[serde(default)]
pub struct Sanitize {
    pub metadata: bool,
    pub annotations: bool,
    pub links: bool,
    pub scripts: bool,
    pub attachments: bool,
}

fn sanitize(doc: &mut Document, o: &Sanitize) -> R<()> {
    let root = doc.trailer.get(b"Root").and_then(|r| r.as_reference()).map_err(|_| "PDF sin catálogo")?;
    if o.metadata {
        doc.trailer.remove(b"Info");
        if let Ok(c) = doc.get_dictionary_mut(root) {
            c.remove(b"Metadata");
            c.remove(b"PieceInfo");
        }
    }
    if o.scripts || o.attachments {
        let names = doc.get_dictionary(root).ok().and_then(|c| c.get(b"Names").ok().cloned());
        let strip = |d: &mut Dictionary| {
            if o.scripts {
                d.remove(b"JavaScript");
            }
            if o.attachments {
                d.remove(b"EmbeddedFiles");
            }
        };
        match names {
            Some(Object::Reference(r)) => {
                if let Ok(d) = doc.get_dictionary_mut(r) {
                    strip(d);
                }
            }
            Some(Object::Dictionary(mut d)) => {
                strip(&mut d);
                if let Ok(c) = doc.get_dictionary_mut(root) {
                    c.set("Names", Object::Dictionary(d));
                }
            }
            _ => {}
        }
    }
    if let Ok(c) = doc.get_dictionary_mut(root) {
        if o.scripts {
            c.remove(b"OpenAction");
            c.remove(b"AA");
        }
        if o.attachments {
            c.remove(b"AF");
        }
    }
    for pid in page_ids(doc) {
        let ids = annot_ids(doc, pid);
        let mut keep = Vec::new();
        for aid in ids {
            let Ok(a) = doc.get_dictionary(aid) else { continue };
            let sub = a.get(b"Subtype").ok().and_then(|o| o.as_name().ok()).unwrap_or(b"").to_vec();
            let is_link = sub == b"Link";
            let drop = (is_link && o.links)
                || (!is_link && o.annotations)
                || (sub == b"FileAttachment" && o.attachments);
            if drop {
                continue;
            }
            if o.scripts {
                if let Ok(d) = doc.get_dictionary_mut(aid) {
                    d.remove(b"AA");
                    let script = d
                        .get(b"A")
                        .ok()
                        .and_then(|x| x.as_dict().ok())
                        .and_then(|x| x.get(b"S").ok())
                        .and_then(|x| x.as_name().ok())
                        .is_some_and(|n| n == b"JavaScript" || n == b"Launch");
                    if script {
                        d.remove(b"A");
                    }
                }
            }
            keep.push(Object::Reference(aid));
        }
        let page = doc.get_dictionary_mut(pid).map_err(|e| e.to_string())?;
        if o.metadata {
            page.remove(b"Metadata");
            page.remove(b"PieceInfo");
            page.remove(b"Thumb");
        }
        if o.scripts {
            page.remove(b"AA");
        }
        if keep.is_empty() {
            page.remove(b"Annots");
        } else {
            page.set("Annots", Object::Array(keep));
        }
    }
    doc.prune_objects();
    Ok(())
}

// ══════════════════════════════════════════════════════
//  Geometría: recortar, tamaño, varias por hoja, folleto, partir
// ══════════════════════════════════════════════════════

#[derive(Deserialize, Default)]
#[serde(default)]
pub struct Crop {
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
    pub pages: Option<Vec<usize>>,
}

fn crop(doc: &mut Document, c: &Crop) -> R<()> {
    if c.w <= 0.01 || c.h <= 0.01 {
        return Err("El recorte es demasiado pequeño".into());
    }
    let ids = page_ids(doc);
    for i in targets(&c.pages, ids.len()) {
        let pid = ids[i];
        let v = view_of(doc, pid);
        let to_page = |x: f32, y: f32| (v.m[0] * x + v.m[2] * y + v.m[4], v.m[1] * x + v.m[3] * y + v.m[5]);
        let a = to_page(c.x * v.vw, (1.0 - c.y - c.h) * v.vh);
        let b = to_page((c.x + c.w) * v.vw, (1.0 - c.y) * v.vh);
        let rect: Vec<Object> = vec![a.0.min(b.0).into(), a.1.min(b.1).into(), a.0.max(b.0).into(), a.1.max(b.1).into()];
        doc.get_dictionary_mut(pid).map_err(|e| e.to_string())?.set("CropBox", Object::Array(rect));
    }
    Ok(())
}

/// Convierte una página en un formulario reutilizable, ya en coordenadas
/// visuales (origen en la esquina inferior izquierda).
fn page_form(doc: &mut Document, pid: ObjectId) -> R<(ObjectId, f32, f32)> {
    let v = view_of(doc, pid);
    let (x0, y0, w, h) = page_box(doc, pid);
    let content = doc.get_page_content(pid);
    let resources = doc
        .get_dictionary(pid)
        .ok()
        .and_then(|d| d.get(b"Resources").ok().cloned())
        .unwrap_or_else(|| Object::Dictionary(Dictionary::new()));
    // Inversa de la matriz visual (es un giro de 90 en 90 más un desplazamiento).
    let m = v.m;
    let det = m[0] * m[3] - m[1] * m[2];
    let inv = [
        m[3] / det, -m[1] / det, -m[2] / det, m[0] / det,
        (m[2] * m[5] - m[3] * m[4]) / det, (m[1] * m[4] - m[0] * m[5]) / det,
    ];
    let mut s = Stream::new(
        dictionary! {
            "Type" => "XObject", "Subtype" => "Form",
            "BBox" => vec![x0.into(), y0.into(), (x0 + w).into(), (y0 + h).into()],
            "Matrix" => inv.iter().map(|n| Object::from(*n)).collect::<Vec<_>>(),
            "Resources" => resources,
        },
        content,
    );
    let _ = s.compress();
    Ok((doc.add_object(s), v.vw, v.vh))
}

/// Sustituye el árbol de páginas por una lista nueva.
fn set_page_list(doc: &mut Document, ids: &[ObjectId]) -> R<()> {
    let root = doc.trailer.get(b"Root").and_then(|r| r.as_reference()).map_err(|_| "PDF sin catálogo")?;
    let pages_id = doc.new_object_id();
    for id in ids {
        doc.get_dictionary_mut(*id).map_err(|e| e.to_string())?.set("Parent", pages_id);
    }
    doc.objects.insert(
        pages_id,
        Object::Dictionary(dictionary! {
            "Type" => "Pages",
            "Count" => ids.len() as i64,
            "Kids" => ids.iter().map(|i| Object::Reference(*i)).collect::<Vec<_>>(),
        }),
    );
    let c = doc.get_dictionary_mut(root).map_err(|e| e.to_string())?;
    c.set("Pages", pages_id);
    // Los marcadores apuntan a páginas que ya no están donde estaban.
    c.remove(b"Outlines");
    doc.prune_objects();
    doc.renumber_objects();
    Ok(())
}

fn paper(name: &str) -> (f32, f32) {
    match name {
        "a3" => (841.89, 1190.55),
        "a5" => (419.53, 595.28),
        "carta" => (612.0, 792.0),
        "oficio" => (612.0, 1008.0),
        _ => (595.28, 841.89),
    }
}

struct Placed {
    form: ObjectId,
    scale: f32,
    x: f32,
    y: f32,
}

fn new_sheet(doc: &mut Document, w: f32, h: f32, placed: &[Placed], extra: &str) -> ObjectId {
    let mut content = String::new();
    let mut xobjects = Dictionary::new();
    for (i, p) in placed.iter().enumerate() {
        content.push_str(&format!("q {} 0 0 {} {} {} cm /P{i} Do Q\n", fnum(p.scale), fnum(p.scale), fnum(p.x), fnum(p.y)));
        xobjects.set(format!("P{i}"), p.form);
    }
    content.push_str(extra);
    let mut cs = Stream::new(Dictionary::new(), content.into_bytes());
    let _ = cs.compress();
    let cid = doc.add_object(cs);
    doc.add_object(dictionary! {
        "Type" => "Page",
        "MediaBox" => vec![0.into(), 0.into(), w.into(), h.into()],
        "Resources" => dictionary! { "XObject" => xobjects },
        "Contents" => cid,
    })
}

#[derive(Deserialize)]
#[serde(default)]
pub struct Resize {
    pub paper: String,
    pub margin: f32,
    pub pages: Option<Vec<usize>>,
}
impl Default for Resize {
    fn default() -> Self {
        Resize { paper: "a4".into(), margin: 0.0, pages: None }
    }
}

/// Cambia el tamaño de página (o le añade margen) encajando el contenido.
/// Con `paper` = "mismo" se conserva el tamaño y solo se aplica el margen.
fn resize(doc: &mut Document, r: &Resize) -> R<()> {
    flatten(doc)?;
    let mut ids = page_ids(doc);
    for i in targets(&r.pages, ids.len()) {
        let (form, vw, vh) = page_form(doc, ids[i])?;
        let (mut w, mut h) = if r.paper == "mismo" { (vw, vh) } else { paper(&r.paper) };
        if r.paper != "mismo" && (vw > vh) != (w > h) {
            std::mem::swap(&mut w, &mut h);
        }
        let m = r.margin.clamp(0.0, w.min(h) / 2.5);
        let scale = ((w - 2.0 * m) / vw).min((h - 2.0 * m) / vh);
        let placed = [Placed { form, scale, x: (w - vw * scale) / 2.0, y: (h - vh * scale) / 2.0 }];
        ids[i] = new_sheet(doc, w, h, &placed, "");
    }
    set_page_list(doc, &ids)
}

#[derive(Deserialize)]
#[serde(default)]
pub struct Nup {
    pub per: usize,
    pub paper: String,
    pub border: bool,
    pub margin: f32,
}
impl Default for Nup {
    fn default() -> Self {
        Nup { per: 2, paper: "a4".into(), border: false, margin: 18.0 }
    }
}

fn grid_for(per: usize) -> (usize, usize, bool) {
    // (columnas, filas, hoja apaisada)
    match per {
        4 => (2, 2, false),
        6 => (3, 2, true),
        9 => (3, 3, false),
        16 => (4, 4, false),
        _ => (2, 1, true),
    }
}

fn lay_out(doc: &mut Document, forms: &[Option<(ObjectId, f32, f32)>], cols: usize, rows: usize, w: f32, h: f32, margin: f32, border: bool) -> ObjectId {
    let (cw, ch) = ((w - margin * (cols as f32 + 1.0)) / cols as f32, (h - margin * (rows as f32 + 1.0)) / rows as f32);
    let mut placed = Vec::new();
    let mut lines = String::new();
    for (i, f) in forms.iter().enumerate() {
        let Some((form, vw, vh)) = f else { continue };
        let (col, row) = (i % cols, i / cols);
        let scale = (cw / vw).min(ch / vh);
        let cx = margin + col as f32 * (cw + margin);
        let cy = h - margin - (row as f32 + 1.0) * ch - row as f32 * margin;
        let x = cx + (cw - vw * scale) / 2.0;
        let y = cy + (ch - vh * scale) / 2.0;
        if border {
            lines.push_str(&format!("q 0.6 G 0.5 w {} {} {} {} re S Q\n", fnum(x), fnum(y), fnum(vw * scale), fnum(vh * scale)));
        }
        placed.push(Placed { form: *form, scale, x, y });
    }
    new_sheet(doc, w, h, &placed, &lines)
}

fn nup(doc: &mut Document, n: &Nup) -> R<()> {
    flatten(doc)?;
    let ids = page_ids(doc);
    let mut forms = Vec::new();
    for id in &ids {
        forms.push(Some(page_form(doc, *id)?));
    }
    let (cols, rows, landscape) = grid_for(n.per);
    let (mut w, mut h) = paper(&n.paper);
    if landscape {
        std::mem::swap(&mut w, &mut h);
    }
    let sheets: Vec<ObjectId> = forms
        .chunks(cols * rows)
        .map(|c| lay_out(doc, c, cols, rows, w, h, n.margin.clamp(0.0, 72.0), n.border))
        .collect();
    set_page_list(doc, &sheets)
}

/// Imposición para folleto: se imprime a doble cara (volteando por el borde
/// corto), se dobla por la mitad y queda en orden.
fn booklet(doc: &mut Document, paper_name: &str) -> R<()> {
    flatten(doc)?;
    let ids = page_ids(doc);
    let mut forms = Vec::new();
    for id in &ids {
        forms.push(Some(page_form(doc, *id)?));
    }
    while forms.len() % 4 != 0 {
        forms.push(None);
    }
    let (a, b) = paper(paper_name);
    let (w, h) = (b, a);
    let n = forms.len();
    let mut sheets = Vec::new();
    for i in 0..n / 2 {
        let pair = if i % 2 == 0 { [forms[n - 1 - i], forms[i]] } else { [forms[i], forms[n - 1 - i]] };
        sheets.push(lay_out(doc, &pair, 2, 1, w, h, 0.0, false));
    }
    set_page_list(doc, &sheets)
}

/// Parte cada página en dos mitades (escaneos de libro abierto).
fn spread(doc: &mut Document, pages: &Option<Vec<usize>>) -> R<()> {
    let ids = page_ids(doc);
    let which: HashSet<usize> = targets(pages, ids.len()).into_iter().collect();
    let mut out = Vec::new();
    for (i, id) in ids.iter().enumerate() {
        if !which.contains(&i) {
            out.push(*id);
            continue;
        }
        let v = view_of(doc, *id);
        let wide = v.vw >= v.vh;
        let dict = doc.get_dictionary(*id).map_err(|e| e.to_string())?.clone();
        for half in 0..2 {
            let (x0, y0, x1, y1) = if wide {
                (half as f32 * v.vw / 2.0, 0.0, (half + 1) as f32 * v.vw / 2.0, v.vh)
            } else {
                (0.0, (1 - half) as f32 * v.vh / 2.0, v.vw, (2 - half) as f32 * v.vh / 2.0)
            };
            let to_page = |x: f32, y: f32| (v.m[0] * x + v.m[2] * y + v.m[4], v.m[1] * x + v.m[3] * y + v.m[5]);
            let (a, b) = (to_page(x0, y0), to_page(x1, y1));
            let mut d = dict.clone();
            d.set(
                "CropBox",
                vec![a.0.min(b.0).into(), a.1.min(b.1).into(), a.0.max(b.0).into(), a.1.max(b.1).into()] as Vec<Object>,
            );
            d.remove(b"Annots");
            out.push(doc.add_object(d));
        }
    }
    set_page_list(doc, &out)
}

// ══════════════════════════════════════════════════════
//  Páginas como imagen: escaneos, censura y rasterizado
// ══════════════════════════════════════════════════════

fn draw_page(path: &str, password: &str, page: usize, dpi: f32) -> R<(image::RgbImage, f32, f32)> {
    let pdf = cached_pdf(path, password)?;
    let p = pdf.pages().get(page).ok_or("La página no existe")?;
    let (w, h) = p.render_dimensions();
    let scale = (dpi.clamp(36.0, 600.0) / 72.0).min(9000.0 / w.max(h).max(1.0));
    let png = render_png(&pdf, page, scale)?;
    let img = image::load_from_memory_with_format(&png, image::ImageFormat::Png).map_err(|e| e.to_string())?;
    Ok((img.to_rgb8(), w, h))
}

/// "color", "gray", "bw" o "limpio" (gris con el fondo blanqueado).
fn picture_stream(img: image::RgbImage, mode: &str, quality: u8) -> R<Stream> {
    use image::codecs::jpeg::JpegEncoder;
    use image::DynamicImage;
    let (w, h) = (img.width(), img.height());
    let mut dict = dictionary! { "Type" => "XObject", "Subtype" => "Image", "Width" => w as i64, "Height" => h as i64 };
    if mode == "bw" {
        let gray = DynamicImage::ImageRgb8(img).to_luma8();
        let row = (w as usize).div_ceil(8);
        let mut bits = vec![0u8; row * h as usize];
        for (x, y, p) in gray.enumerate_pixels() {
            if p.0[0] > 160 {
                bits[y as usize * row + x as usize / 8] |= 0x80 >> (x % 8);
            }
        }
        dict.set("ColorSpace", "DeviceGray");
        dict.set("BitsPerComponent", 1);
        let mut s = Stream::new(dict, bits);
        let _ = s.compress();
        return Ok(s);
    }
    let mut buf = Vec::new();
    let enc = JpegEncoder::new_with_quality(&mut buf, quality.clamp(20, 95));
    match mode {
        "gray" | "limpio" => {
            let mut gray = DynamicImage::ImageRgb8(img).to_luma8();
            if mode == "limpio" {
                // El papel (claro) pasa a blanco y la tinta gana contraste.
                for p in gray.pixels_mut() {
                    let v = p.0[0] as f32;
                    p.0[0] = (((v - 40.0) / (195.0 - 40.0)).clamp(0.0, 1.0) * 255.0) as u8;
                }
            }
            DynamicImage::ImageLuma8(gray).write_with_encoder(enc).map_err(|e| e.to_string())?;
            dict.set("ColorSpace", "DeviceGray");
        }
        _ => {
            DynamicImage::ImageRgb8(img).write_with_encoder(enc).map_err(|e| e.to_string())?;
            dict.set("ColorSpace", "DeviceRGB");
        }
    }
    dict.set("BitsPerComponent", 8);
    dict.set("Filter", "DCTDecode");
    Ok(Stream::new(dict, buf).with_compression(false))
}

/// Deja la página convertida en una sola imagen del tamaño visible.
fn replace_with_picture(doc: &mut Document, pid: ObjectId, stream: Stream, w: f32, h: f32) -> R<()> {
    let img = doc.add_object(stream);
    let content = format!("q {} 0 0 {} 0 0 cm /Im0 Do Q\n", fnum(w), fnum(h));
    let cid = doc.add_object(Stream::new(Dictionary::new(), content.into_bytes()));
    let page = doc.get_dictionary_mut(pid).map_err(|e| e.to_string())?;
    for key in [&b"Annots"[..], b"CropBox", b"BleedBox", b"TrimBox", b"ArtBox", b"Thumb", b"Metadata", b"PieceInfo", b"StructParents", b"Group", b"AA"] {
        page.remove(key);
    }
    page.set("Rotate", 0);
    page.set("MediaBox", vec![0.into(), 0.into(), w.into(), h.into()] as Vec<Object>);
    page.set("Resources", dictionary! { "XObject" => dictionary! { "Im0" => img } });
    page.set("Contents", cid);
    Ok(())
}

#[derive(Deserialize)]
#[serde(default)]
pub struct Raster {
    pub dpi: f32,
    pub mode: String,
    pub quality: u8,
    pub pages: Option<Vec<usize>>,
}
impl Default for Raster {
    fn default() -> Self {
        Raster { dpi: 150.0, mode: "color".into(), quality: 82, pages: None }
    }
}

fn raster(app: Option<&AppHandle>, doc: &mut Document, path: &str, password: &str, r: &Raster) -> R<()> {
    let ids = page_ids(doc);
    let list = targets(&r.pages, ids.len());
    for (n, i) in list.iter().enumerate() {
        cancelled()?;
        progress(app, n, list.len(), &format!("Página {} de {}", n + 1, list.len()));
        let (img, w, h) = draw_page(path, password, *i, r.dpi)?;
        let stream = picture_stream(img, &r.mode, r.quality)?;
        replace_with_picture(doc, ids[*i], stream, w, h)?;
    }
    doc.prune_objects();
    Ok(())
}

#[derive(Deserialize, Clone)]
pub struct Region {
    pub page: usize,
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
}

/// Censura de verdad: la página afectada se vuelve una imagen con las zonas
/// pintadas de negro, así que lo tapado deja de existir en el archivo.
fn redact(app: Option<&AppHandle>, doc: &mut Document, path: &str, password: &str, regions: &[Region]) -> R<()> {
    if regions.is_empty() {
        return Err("Marca al menos una zona".into());
    }
    let ids = page_ids(doc);
    let mut list: Vec<usize> = regions.iter().map(|r| r.page).filter(|p| *p < ids.len()).collect();
    list.sort_unstable();
    list.dedup();
    for (n, i) in list.iter().enumerate() {
        cancelled()?;
        progress(app, n, list.len(), &format!("Página {} de {}", n + 1, list.len()));
        let (mut img, w, h) = draw_page(path, password, *i, 200.0)?;
        let (iw, ih) = (img.width() as f32, img.height() as f32);
        for r in regions.iter().filter(|r| r.page == *i) {
            let x0 = (r.x * iw).floor().clamp(0.0, iw) as u32;
            let y0 = (r.y * ih).floor().clamp(0.0, ih) as u32;
            let x1 = ((r.x + r.w) * iw).ceil().clamp(0.0, iw) as u32;
            let y1 = ((r.y + r.h) * ih).ceil().clamp(0.0, ih) as u32;
            for y in y0..y1 {
                for x in x0..x1 {
                    img.put_pixel(x, y, image::Rgb([0, 0, 0]));
                }
            }
        }
        let stream = picture_stream(img, "color", 85)?;
        replace_with_picture(doc, ids[*i], stream, w, h)?;
    }
    // Otras copias del texto que podrían sobrevivir.
    sanitize(doc, &Sanitize { metadata: true, scripts: true, attachments: true, ..Default::default() })?;
    if let Ok(root) = doc.trailer.get(b"Root").and_then(|r| r.as_reference()) {
        if let Ok(c) = doc.get_dictionary_mut(root) {
            for key in [&b"StructTreeRoot"[..], b"MarkInfo", b"AcroForm", b"Outlines"] {
                c.remove(key);
            }
        }
    }
    doc.prune_objects();
    Ok(())
}

// ══════════════════════════════════════════════════════
//  Texto
// ══════════════════════════════════════════════════════

#[derive(Default)]
struct TextGrab {
    /// (x, y, tamaño, dónde acaba, texto), en el orden en que la página los dibuja.
    glyphs: Vec<(f64, f64, f64, f64, String)>,
}

impl<'a> Device<'a> for TextGrab {
    fn draw_path(&mut self, _: &BezPath, _: DrawProps<'a>, _: &DrawMode) {}
    fn push_clip_path(&mut self, _: &ClipPath) {}
    fn push_transparency_group(&mut self, _: f32, _: Option<SoftMask<'a>>, _: BlendMode, _: bool, _: bool) {}
    fn draw_image(&mut self, _: Image<'a, '_>, _: ImageDrawProps<'a>) {}
    fn pop_clip(&mut self) {}
    fn pop_transparency_group(&mut self) {}
    fn draw_glyph_run(&mut self, run: &GlyphRun<'_, 'a>, props: DrawProps<'a>, _: &DrawMode) {
        for g in run.glyphs() {
            let glyph: &Glyph = g;
            let Some(u) = glyph.as_unicode() else { continue };
            let text = match u {
                BfString::Char(c) => c.to_string(),
                BfString::String(s) => s,
            };
            let t = props.transform * g.transform();
            let o = t * Point::ZERO;
            // El contorno está en milésimas de em: un em mide esto.
            let size = ((t * Point::new(0.0, 1000.0)) - o).hypot();
            // Ancho real si la fuente lo declara; si no, el de Helvetica.
            let advance = match glyph {
                Glyph::Outline(g) => g.advance_width().filter(|a| *a > 0.0),
                Glyph::Type3(_) => None,
            }
            .map(|a| ((t * Point::new(a as f64, 0.0)) - o).hypot())
            .unwrap_or_else(|| text.chars().map(|c| text_width(&c.to_string(), 1000.0) as f64 / 1000.0 * size).sum());
            self.glyphs.push((o.x, o.y, size, o.x + advance, text));
        }
    }
}

fn assemble_text(glyphs: &[(f64, f64, f64, f64, String)]) -> String {
    let mut out = String::new();
    let mut last: Option<(f64, f64, f64)> = None; // fin estimado x, y, tamaño
    for (x, y, size, end_x, t) in glyphs {
        let size = size.abs().max(1.0);
        if let Some((end, ly, ls)) = last {
            let s = size.max(ls);
            if (y - ly).abs() > s * 0.6 {
                let blank = (y - ly).abs() > s * 1.8;
                while out.ends_with(' ') {
                    out.pop();
                }
                out.push_str(if blank { "\n\n" } else { "\n" });
            } else if *x - end > s * 0.18 || *x < end - s * 1.5 {
                if !out.ends_with(' ') && !t.starts_with(' ') {
                    out.push(' ');
                }
            }
        }
        out.push_str(t);
        last = Some((*end_x, *y, size));
    }
    out.trim().to_string()
}

/// El texto de cada página.
pub(crate) fn page_texts(path: &str, password: &str) -> R<Vec<String>> {
    let pdf = cached_pdf(path, password)?;
    let cache = InterpreterCache::new();
    let mut out = Vec::new();
    for page in pdf.pages().iter() {
        let (w, h) = page.render_dimensions();
        let mut ctx = Context::new(
            page.initial_transform(true).to_kurbo(),
            Rect::new(0.0, 0.0, w as f64, h as f64),
            &cache,
            page.xref(),
            InterpreterSettings::default(),
        );
        let mut grab = TextGrab::default();
        interpret_page(page, &mut ctx, &mut grab);
        out.push(assemble_text(&grab.glyphs));
    }
    Ok(out)
}

pub(crate) fn text_document(pages: &[String], format: &str, title: &str) -> String {
    match format {
        "html" => {
            let esc = |s: &str| s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;");
            let body: String = pages
                .iter()
                .map(|p| {
                    let paras: String = p.split("\n\n").filter(|s| !s.trim().is_empty()).map(|s| format!("<p>{}</p>\n", esc(s).replace('\n', "<br>\n"))).collect();
                    format!("<section>\n{paras}</section>\n")
                })
                .collect();
            format!("<!doctype html>\n<html>\n<head>\n<meta charset=\"utf-8\">\n<title>{}</title>\n</head>\n<body>\n{body}</body>\n</html>\n", esc(title))
        }
        "md" => pages.join("\n\n---\n\n"),
        _ => pages.join("\n\n\u{c}\n"),
    }
}

// ══════════════════════════════════════════════════════
//  OCR (Tesseract, opcional)
// ══════════════════════════════════════════════════════

#[derive(Deserialize)]
#[serde(default)]
pub struct Ocr {
    pub lang: String,
    /// No tocar las páginas que ya tienen texto.
    pub skip_text: bool,
}
impl Default for Ocr {
    fn default() -> Self {
        Ocr { lang: "eng".into(), skip_text: true }
    }
}

fn run_quiet(mut cmd: Command) -> R<std::process::Output> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    cmd.stdin(std::process::Stdio::null()).output().map_err(|e| format!("No se pudo iniciar el programa: {e}"))
}

#[tauri::command]
pub async fn pdf_ocr_languages() -> Vec<String> {
    tauri::async_runtime::spawn_blocking(|| {
        let Some(bin) = crate::engines::find("tesseract") else { return Vec::new() };
        let mut cmd = crate::hostenv::std_command(bin);
        cmd.arg("--list-langs");
        let Ok(out) = run_quiet(cmd) else { return Vec::new() };
        String::from_utf8_lossy(&out.stdout)
            .lines()
            .skip(1)
            .map(str::trim)
            .filter(|l| !l.is_empty() && *l != "osd")
            .map(String::from)
            .collect()
    })
    .await
    .unwrap_or_default()
}

fn ocr(app: Option<&AppHandle>, doc: &mut Document, path: &str, password: &str, o: &Ocr) -> R<()> {
    let bin = crate::engines::find("tesseract").ok_or("Tesseract no está instalado")?;
    if !o.lang.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '+') {
        return Err("Idioma no válido".into());
    }
    let ids = page_ids(doc);
    let texts = if o.skip_text { page_texts(path, password)? } else { Vec::new() };
    let list: Vec<usize> = (0..ids.len()).filter(|i| texts.get(*i).map(|t| t.chars().count() < 8).unwrap_or(true)).collect();
    if list.is_empty() {
        return Err("Todas las páginas ya tienen texto que se puede buscar".into());
    }
    let work = std::env::temp_dir().join(format!("atelier-ocr-{}", std::process::id()));
    std::fs::create_dir_all(&work).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&work, std::fs::Permissions::from_mode(0o700));
    }
    let done = AtomicUsize::new(0);
    let workers = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(2).clamp(1, 4);
    // Cada hilo reconoce páginas sueltas; Tesseract usa un solo núcleo por proceso.
    let results: Vec<R<(usize, PathBuf, f32, f32)>> = std::thread::scope(|scope| {
        let handles: Vec<_> = (0..workers)
            .map(|k| {
                let (list, work, bin, done) = (&list, &work, &bin, &done);
                scope.spawn(move || {
                    let mut out = Vec::new();
                    for i in list.iter().skip(k).step_by(workers) {
                        out.push((|| {
                            cancelled()?;
                            let (img, w, h) = draw_page(path, password, *i, 300.0)?;
                            let png = work.join(format!("p{i}.png"));
                            img.save(&png).map_err(|e| e.to_string())?;
                            let base = work.join(format!("t{i}"));
                            let mut cmd = crate::hostenv::std_command(bin);
                            cmd.arg(&png).arg(&base).args(["-l", &o.lang, "--dpi", "300", "-c", "textonly_pdf=1", "pdf"]);
                            cmd.env("OMP_THREAD_LIMIT", "1");
                            let res = run_quiet(cmd)?;
                            let _ = std::fs::remove_file(&png);
                            if !res.status.success() {
                                return Err(format!("Tesseract: {}", String::from_utf8_lossy(&res.stderr).trim()));
                            }
                            let n = done.fetch_add(1, Ordering::SeqCst) + 1;
                            progress(app, n, list.len(), &format!("Reconociendo texto: {n} de {}", list.len()));
                            Ok((*i, base.with_extension("pdf"), w, h))
                        })());
                    }
                    out
                })
            })
            .collect();
        handles.into_iter().flat_map(|h| h.join().unwrap_or_default()).collect()
    });

    let merged = (|| -> R<()> {
        for r in results {
            let (i, file, w, h) = r?;
            let mut layer = Document::load(&file).map_err(|e| e.to_string())?;
            layer.renumber_objects_with(doc.max_id + 1);
            let page = layer.get_pages().into_values().next().ok_or("Tesseract no generó la página")?;
            doc.max_id = layer.max_id;
            let lw = page_box(&layer, page).2.max(1.0);
            let content = layer.get_page_content(page);
            let resources = layer
                .get_dictionary(page)
                .ok()
                .and_then(|d| d.get(b"Resources").ok().cloned())
                .ok_or("Capa de texto sin recursos")?;
            let lh = page_box(&layer, page).3.max(1.0);
            doc.objects.extend(layer.objects);
            let mut form = Stream::new(
                dictionary! {
                    "Type" => "XObject", "Subtype" => "Form",
                    "BBox" => vec![0.into(), 0.into(), lw.into(), lh.into()],
                    "Resources" => resources,
                },
                content,
            );
            let _ = form.compress();
            let fid = doc.add_object(form);
            let pid = ids[i];
            let v = view_of(doc, pid);
            let ops = format!("q {} {} 0 0 {} 0 0 cm /AtlOcr Do Q\n", cm(v.m), fnum(w / lw), fnum(h / lh));
            append_ops(doc, pid, ops.into_bytes(), false)?;
            add_resource(doc, pid, "XObject", "AtlOcr", fid)?;
        }
        Ok(())
    })();
    let _ = std::fs::remove_dir_all(&work);
    merged?;
    doc.prune_objects();
    Ok(())
}

// ══════════════════════════════════════════════════════
//  Escala de grises y reparación (con Ghostscript si está)
// ══════════════════════════════════════════════════════

fn ghostscript(input: &str, output: &str, extra: &[&str]) -> R<()> {
    let bin = crate::engines::find("ghostscript").ok_or("Ghostscript no está instalado")?;
    let mut cmd = crate::hostenv::std_command(bin);
    cmd.args(["-sDEVICE=pdfwrite", "-dNOPAUSE", "-dBATCH", "-dQUIET", "-dSAFER"])
        .args(extra)
        .arg("-o")
        .arg(output)
        .arg(input);
    let res = run_quiet(cmd)?;
    if res.status.success() && Path::new(output).is_file() {
        Ok(())
    } else {
        Err(format!("Ghostscript: {}", String::from_utf8_lossy(&res.stderr).trim()))
    }
}

// ══════════════════════════════════════════════════════
//  La orden única de transformación
// ══════════════════════════════════════════════════════

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum Op {
    Watermark(Mark),
    Headers(Headers),
    Overlay { items: Vec<Item> },
    Redact { regions: Vec<Region> },
    Crop(Crop),
    Resize(Resize),
    Nup(Nup),
    Booklet { paper: String },
    Spread { pages: Option<Vec<usize>> },
    Compress { level: String },
    Raster(Raster),
    Grayscale,
    Ocr(Ocr),
    Repair,
    Flatten,
    Sanitize(Sanitize),
}

#[derive(Serialize)]
pub struct Applied {
    pub pages: usize,
    pub before: u64,
    pub size: u64,
    pub files: Vec<String>,
    /// Aclaración sobre cómo se hizo, para mostrarla tal cual.
    pub note: Option<String>,
}

pub(crate) fn apply_sync(app: Option<&AppHandle>, path: &str, password: &str, output: &str, op: Op) -> R<Applied> {
    CANCEL.store(false, Ordering::SeqCst);
    check_output(&[path], output)?;
    let before = std::fs::metadata(path).map(|m| m.len()).unwrap_or(0);
    progress(app, 0, 1, "Leyendo");
    let mut note = None;
    let finish = |note: Option<String>| -> R<Applied> {
        let size = std::fs::metadata(output).map(|m| m.len()).unwrap_or(0);
        let pages = cached_pdf(output, "")?.pages().len();
        Ok(Applied { pages, before, size, files: vec![output.to_string()], note })
    };

    // Estas dos pueden resolverse reescribiendo el archivo entero con Ghostscript.
    if matches!(op, Op::Grayscale) && password.is_empty() && crate::engines::find("ghostscript").is_some() {
        ghostscript(path, output, &["-sColorConversionStrategy=Gray", "-dProcessColorModel=/DeviceGray"])?;
        return finish(None);
    }
    if matches!(op, Op::Repair) {
        match load_doc(path, password) {
            Ok(mut doc) => {
                doc.prune_objects();
                doc.renumber_objects();
                doc.compress();
                save_doc(&mut doc, output, false)?;
                return finish(Some("Se reescribió la estructura del archivo".into()));
            }
            Err(e) if e.starts_with(PASSWORD_ERR) => return Err(e),
            Err(e) => {
                if crate::engines::find("ghostscript").is_some() {
                    ghostscript(path, output, &[])?;
                    return finish(Some("Se recuperó con Ghostscript".into()));
                }
                // Último recurso: dibujar las páginas que se puedan leer.
                let pdf = cached_pdf(path, password).map_err(|_| e)?;
                let total = pdf.pages().len();
                let mut doc = Document::with_version("1.7");
                let mut ids = Vec::new();
                for i in 0..total {
                    cancelled()?;
                    progress(app, i, total, &format!("Página {} de {}", i + 1, total));
                    let (img, w, h) = draw_page(path, password, i, 150.0)?;
                    let pid = doc.add_object(dictionary! { "Type" => "Page" });
                    replace_with_picture(&mut doc, pid, picture_stream(img, "color", 85)?, w, h)?;
                    ids.push(pid);
                }
                let catalog = doc.add_object(dictionary! { "Type" => "Catalog" });
                doc.trailer.set("Root", catalog);
                set_page_list(&mut doc, &ids)?;
                save_doc(&mut doc, output, false)?;
                return finish(Some("El archivo estaba dañado: se recuperó como imágenes".into()));
            }
        }
    }

    let mut doc = load_doc(path, password)?;
    let mut modern = false;
    match op {
        Op::Watermark(w) => watermark(&mut doc, &w)?,
        Op::Headers(h) => headers(&mut doc, &h)?,
        Op::Overlay { items } => overlay(&mut doc, &items)?,
        Op::Redact { regions } => redact(app, &mut doc, path, password, &regions)?,
        Op::Crop(c) => crop(&mut doc, &c)?,
        Op::Resize(r) => resize(&mut doc, &r)?,
        Op::Nup(n) => nup(&mut doc, &n)?,
        Op::Booklet { paper } => booklet(&mut doc, &paper)?,
        Op::Spread { pages } => spread(&mut doc, &pages)?,
        Op::Compress { level } => {
            let images = match level.as_str() {
                "alta" => recompress_images(&mut doc, 55, 1400),
                "media" => recompress_images(&mut doc, 72, 2200),
                _ => 0,
            };
            if images > 0 {
                note = Some(format!("Imágenes recomprimidas: {images}"));
            }
            doc.compress();
            doc.prune_objects();
            doc.renumber_objects();
            modern = true;
        }
        Op::Raster(r) => raster(app, &mut doc, path, password, &r)?,
        Op::Grayscale => {
            raster(app, &mut doc, path, password, &Raster { mode: "gray".into(), ..Default::default() })?;
            note = Some("Sin Ghostscript, las páginas quedaron como imágenes".into());
        }
        Op::Ocr(o) => ocr(app, &mut doc, path, password, &o)?,
        Op::Flatten => {
            let n = flatten(&mut doc)?;
            note = Some(format!("Elementos aplanados: {n}"));
        }
        Op::Sanitize(s) => sanitize(&mut doc, &s)?,
        Op::Repair => unreachable!(),
    }
    cancelled()?;
    progress(app, 1, 1, "Guardando");
    save_doc(&mut doc, output, modern)?;
    finish(note)
}

#[tauri::command]
pub async fn pdf_apply(app: AppHandle, path: String, password: Option<String>, output: String, op: Op) -> R<Applied> {
    blocking(move || apply_sync(Some(&app), &path, password.as_deref().unwrap_or(""), &output, op)).await
}

// ══════════════════════════════════════════════════════
//  Exportar y analizar
// ══════════════════════════════════════════════════════

#[tauri::command]
pub async fn pdf_export_text(path: String, password: Option<String>, output: String, format: String) -> R<SaveResult> {
    blocking(move || {
        check_output(&[&path], &output)?;
        let pages = page_texts(&path, password.as_deref().unwrap_or(""))?;
        if pages.iter().all(|p| p.is_empty()) {
            return Err("El PDF no tiene texto que se pueda copiar. Si es un escaneo, reconócelo primero con OCR.".into());
        }
        let title = Path::new(&path).file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
        let text = text_document(&pages, &format, &title);
        write_file_atomic(&output, text.as_bytes())?;
        Ok(SaveResult { pages: pages.len(), size: text.len() as u64, files: vec![output] })
    })
    .await
}

/// Páginas (desde 0) que están prácticamente en blanco.
#[tauri::command]
pub async fn pdf_blank_pages(app: AppHandle, path: String, password: Option<String>) -> R<Vec<usize>> {
    blocking(move || {
        let password = password.unwrap_or_default();
        let total = cached_pdf(&path, &password)?.pages().len();
        let mut out = Vec::new();
        for i in 0..total {
            progress(Some(&app), i, total, &format!("Revisando {} de {}", i + 1, total));
            let (img, _, _) = draw_page(&path, &password, i, 36.0)?;
            let ink = img.pixels().filter(|p| p.0.iter().any(|c| *c < 235)).count();
            if (ink as f64) < (img.width() * img.height()) as f64 * 0.002 {
                out.push(i);
            }
        }
        Ok(out)
    })
    .await
}

/// Guarda las imágenes que el PDF lleva dentro, tal como están.
#[tauri::command]
pub async fn pdf_extract_images(path: String, password: Option<String>, outdir: String) -> R<SaveResult> {
    blocking(move || {
        if !Path::new(&outdir).is_dir() {
            return Err("La carpeta de salida no existe".into());
        }
        let doc = load_doc(&path, password.as_deref().unwrap_or(""))?;
        let stem = Path::new(&path).file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_else(|| "imagen".into());
        let dir = PathBuf::from(&outdir);
        let mut files = Vec::new();
        let mut size = 0u64;
        for obj in doc.objects.values() {
            let Object::Stream(s) = obj else { continue };
            let d = &s.dict;
            if !matches!(d.get(b"Subtype"), Ok(Object::Name(t)) if t == b"Image") {
                continue;
            }
            let int = |k: &[u8]| d.get(k).ok().and_then(|o| o.as_i64().ok()).unwrap_or(0) as u32;
            let (w, h) = (int(b"Width"), int(b"Height"));
            if w < 16 || h < 16 {
                continue;
            }
            let filter = match d.get(b"Filter") {
                Ok(Object::Name(f)) => Some(f.clone()),
                Ok(Object::Array(a)) if a.len() == 1 => a[0].as_name().ok().map(|n| n.to_vec()),
                _ => None,
            };
            let (bytes, ext): (Vec<u8>, &str) = match filter.as_deref() {
                Some(b"DCTDecode") => (s.content.clone(), "jpg"),
                Some(b"JPXDecode") => (s.content.clone(), "jp2"),
                _ => {
                    let Ok(raw) = s.decompressed_content() else { continue };
                    let img = if raw.len() == (w * h * 3) as usize {
                        image::RgbImage::from_raw(w, h, raw).map(image::DynamicImage::ImageRgb8)
                    } else if raw.len() == (w * h) as usize {
                        image::GrayImage::from_raw(w, h, raw).map(image::DynamicImage::ImageLuma8)
                    } else {
                        None
                    };
                    let Some(img) = img else { continue };
                    let mut buf = Vec::new();
                    if img.write_to(&mut std::io::Cursor::new(&mut buf), image::ImageFormat::Png).is_err() {
                        continue;
                    }
                    (buf, "png")
                }
            };
            let target = unique_path(&dir, &format!("{stem}-imagen-{:03}", files.len() + 1), ext);
            let target = target.to_string_lossy().to_string();
            write_file_atomic(&target, &bytes)?;
            size += bytes.len() as u64;
            files.push(target);
        }
        if files.is_empty() {
            return Err("No se encontraron imágenes que se puedan sacar".into());
        }
        Ok(SaveResult { pages: files.len(), size, files })
    })
    .await
}

/// Divide por tamaño máximo (en MB) o por los marcadores del documento.
#[tauri::command]
pub async fn pdf_split_smart(app: AppHandle, path: String, password: Option<String>, outdir: String, mode: String, max_mb: Option<f32>) -> R<SaveResult> {
    blocking(move || {
        if !Path::new(&outdir).is_dir() {
            return Err("La carpeta de salida no existe".into());
        }
        let doc = load_doc(&path, password.as_deref().unwrap_or(""))?;
        let total = doc.get_pages().len();
        let stem = Path::new(&path).file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_else(|| "documento".into());
        let srcs = [doc];
        let part = |from: usize, to: usize| -> R<Vec<u8>> {
            let pieces: Vec<(usize, usize, i32)> = (from..to).map(|p| (0, p, 0)).collect();
            let mut d = build(&srcs, &pieces)?;
            let mut buf = Vec::new();
            d.save_to(&mut buf).map_err(|e| e.to_string())?;
            Ok(buf)
        };
        let mut cuts: Vec<(usize, usize, String)> = Vec::new();
        if mode == "bookmarks" {
            let toc = srcs[0].get_toc().map_err(|_| "El PDF no tiene marcadores")?;
            let mut marks: Vec<(usize, String)> = toc
                .toc
                .iter()
                .filter(|t| t.level == 1 && t.page >= 1 && t.page <= total)
                .map(|t| (t.page - 1, t.title.clone()))
                .collect();
            marks.sort_by_key(|m| m.0);
            marks.dedup_by_key(|m| m.0);
            if marks.is_empty() {
                return Err("El PDF no tiene marcadores".into());
            }
            if marks[0].0 > 0 {
                marks.insert(0, (0, "inicio".into()));
            }
            for (i, (from, title)) in marks.iter().enumerate() {
                let to = marks.get(i + 1).map(|m| m.0).unwrap_or(total);
                let clean: String = title.chars().filter(|c| !c.is_control() && !"/\\:*?\"<>|".contains(*c)).take(60).collect();
                cuts.push((*from, to, format!("{stem}-{:02}-{}", i + 1, clean.trim())));
            }
        } else {
            let limit = (max_mb.unwrap_or(5.0).max(0.1) * 1_048_576.0) as usize;
            let mut from = 0;
            while from < total {
                progress(Some(&app), from, total, "Midiendo las partes");
                // Se busca la mayor cantidad de páginas que cabe en el límite.
                let (mut lo, mut hi) = (from + 1, total);
                while lo < hi {
                    let mid = (lo + hi).div_ceil(2);
                    if part(from, mid)?.len() <= limit {
                        lo = mid;
                    } else {
                        hi = mid - 1;
                    }
                }
                cuts.push((from, lo, format!("{stem}-parte-{:02}", cuts.len() + 1)));
                from = lo;
            }
        }
        let dir = PathBuf::from(&outdir);
        let mut files = Vec::new();
        let mut size = 0u64;
        for (i, (from, to, name)) in cuts.iter().enumerate() {
            progress(Some(&app), i, cuts.len(), &format!("Parte {} de {}", i + 1, cuts.len()));
            let bytes = part(*from, *to)?;
            let target = unique_path(&dir, name, "pdf").to_string_lossy().to_string();
            write_file_atomic(&target, &bytes)?;
            size += bytes.len() as u64;
            files.push(target);
        }
        Ok(SaveResult { pages: total, size, files })
    })
    .await
}

/// Un PDF con una sola página en blanco.
#[tauri::command]
pub async fn pdf_blank(output: String, width: f32, height: f32) -> R<SaveResult> {
    blocking(move || {
        check_output(&[], &output)?;
        let mut doc = Document::with_version("1.7");
        let page = doc.add_object(dictionary! {
            "Type" => "Page",
            "MediaBox" => vec![0.into(), 0.into(), width.clamp(36.0, 14400.0).into(), height.clamp(36.0, 14400.0).into()],
            "Resources" => Dictionary::new(),
        });
        let catalog = doc.add_object(dictionary! { "Type" => "Catalog" });
        doc.trailer.set("Root", catalog);
        set_page_list(&mut doc, &[page])?;
        let size = save_doc(&mut doc, &output, false)?;
        Ok(SaveResult { pages: 1, size, files: vec![output] })
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("atelier-pdfops-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    /// PDF de prueba con una línea de texto por página.
    fn make(dir: &Path, pages: usize, rotate: i64) -> String {
        let mut doc = Document::with_version("1.5");
        let font = doc.add_object(dictionary! { "Type" => "Font", "Subtype" => "Type1", "BaseFont" => "Helvetica", "Encoding" => "WinAnsiEncoding" });
        let mut ids = Vec::new();
        for i in 0..pages {
            let content = format!("BT /F1 24 Tf 72 700 Td (Secreto numero {}) Tj ET\nBT /F1 12 Tf 72 100 Td (Pie visible) Tj ET\n", i + 1);
            let cid = doc.add_object(Stream::new(Dictionary::new(), content.into_bytes()));
            ids.push(doc.add_object(dictionary! {
                "Type" => "Page",
                "MediaBox" => vec![0.into(), 0.into(), 595.into(), 842.into()],
                "Rotate" => rotate,
                "Resources" => dictionary! { "Font" => dictionary! { "F1" => font } },
                "Contents" => cid,
            }));
        }
        let catalog = doc.add_object(dictionary! { "Type" => "Catalog" });
        doc.trailer.set("Root", catalog);
        set_page_list(&mut doc, &ids).unwrap();
        let p = dir.join(format!("in-{pages}-{rotate}.pdf")).to_string_lossy().to_string();
        doc.save(&p).unwrap();
        p
    }

    fn apply(dir: &Path, input: &str, name: &str, op: Op) -> String {
        let out = dir.join(name).to_string_lossy().to_string();
        apply_sync(None, input, "", &out, op).unwrap_or_else(|e| panic!("{name}: {e}"));
        out
    }

    fn all_streams(path: &str) -> Vec<u8> {
        let doc = Document::load(path).unwrap();
        let mut out = Vec::new();
        for o in doc.objects.values() {
            if let Object::Stream(s) = o {
                out.extend(s.decompressed_content().unwrap_or_else(|_| s.content.clone()));
            }
        }
        out
    }

    #[test]
    fn reads_text_in_order() {
        let d = tmp("text");
        let src = make(&d, 2, 0);
        let t = page_texts(&src, "").unwrap();
        assert_eq!(t.len(), 2);
        assert_eq!(t[0], "Secreto numero 1\n\nPie visible", "{:?}", t[0]);
        assert!(t[1].contains("Secreto numero 2"));
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn redaction_removes_the_content() {
        let d = tmp("redact");
        let src = make(&d, 2, 0);
        // Zona alta de la primera página, donde está el texto grande.
        let out = apply(&d, &src, "r.pdf", Op::Redact { regions: vec![Region { page: 0, x: 0.05, y: 0.12, w: 0.8, h: 0.08 }] });
        let t = page_texts(&out, "").unwrap();
        assert!(t[0].is_empty(), "queda texto: {}", t[0]);
        assert!(t[1].contains("Secreto numero 2"));
        let raw = all_streams(&out);
        assert!(!raw.windows(16).any(|w| w == b"Secreto numero 1"), "el texto censurado sigue en el archivo");
        // La zona quedó negra al dibujar la página.
        let (img, _, _) = draw_page(&out, "", 0, 72.0).unwrap();
        assert!(img.get_pixel(200, 130).0.iter().all(|c| *c < 30), "{:?}", img.get_pixel(200, 130));
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn overlay_places_things_where_asked_even_when_rotated() {
        let d = tmp("overlay");
        for rot in [0i64, 90, 180, 270] {
            let src = make(&d, 1, rot);
            let item = Item { page: 0, kind: "rect".into(), x: 0.1, y: 0.1, w: 0.2, h: 0.1, color: "#ff0000".into(), fill: true, opacity: 1.0, ..Default::default() };
            let out = apply(&d, &src, &format!("o{rot}.pdf"), Op::Overlay { items: vec![item] });
            let (img, _, _) = draw_page(&out, "", 0, 72.0).unwrap();
            let (w, h) = (img.width(), img.height());
            let p = img.get_pixel(w / 5, h * 15 / 100);
            assert!(p.0[0] > 200 && p.0[1] < 60, "giro {rot}: {:?}", p);
            let q = img.get_pixel(w / 2, h / 2);
            assert!(q.0[1] > 200, "giro {rot}: {:?}", q);
        }
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn layout_operations_change_page_count_and_size() {
        let d = tmp("layout");
        let src = make(&d, 5, 0);
        let count = |p: &str| cached_pdf(p, "").unwrap().pages().len();
        let size = |p: &str| cached_pdf(p, "").unwrap().pages()[0].render_dimensions();
        let n = apply(&d, &src, "n.pdf", Op::Nup(Nup { per: 4, ..Default::default() }));
        assert_eq!(count(&n), 2);
        assert!(page_texts(&n, "").unwrap()[0].contains("Secreto numero 4"));
        let b = apply(&d, &src, "b.pdf", Op::Booklet { paper: "a4".into() });
        assert_eq!(count(&b), 4);
        assert!(size(&b).0 > size(&b).1);
        let s = apply(&d, &src, "s.pdf", Op::Spread { pages: Some(vec![0]) });
        assert_eq!(count(&s), 6);
        assert!((size(&s).1 - 421.0).abs() < 1.0, "{:?}", size(&s));
        let r = apply(&d, &src, "z.pdf", Op::Resize(Resize { paper: "carta".into(), ..Default::default() }));
        assert!((size(&r).0 - 612.0).abs() < 0.5);
        assert!(page_texts(&r, "").unwrap()[4].contains("Secreto numero 5"));
        let c = apply(&d, &src, "c.pdf", Op::Crop(Crop { x: 0.0, y: 0.0, w: 0.5, h: 0.5, pages: None }));
        assert!((size(&c).0 - 297.5).abs() < 0.5);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn stamps_headers_marks_and_scan_modes() {
        let d = tmp("stamp");
        let src = make(&d, 3, 0);
        let mut slots = HashMap::new();
        slots.insert("br".to_string(), "DOC-{n:5} de {total}".to_string());
        let h = apply(&d, &src, "h.pdf", Op::Headers(Headers { slots, skip_first: true, ..Default::default() }));
        let t = page_texts(&h, "").unwrap();
        assert!(!t[0].contains("DOC-"));
        assert!(t[2].contains("DOC-00002 de 2"), "{}", t[2]);
        let w = apply(&d, &src, "w.pdf", Op::Watermark(Mark { text: "BORRADOR".into(), tile: true, ..Default::default() }));
        assert!(page_texts(&w, "").unwrap()[1].matches("BORRADOR").count() > 3);
        for mode in ["color", "gray", "bw", "limpio"] {
            let r = apply(&d, &src, &format!("{mode}.pdf"), Op::Raster(Raster { mode: mode.into(), dpi: 72.0, ..Default::default() }));
            assert!(page_texts(&r, "").unwrap()[0].is_empty());
            let (img, _, _) = draw_page(&r, "", 0, 72.0).unwrap();
            assert!(img.pixels().any(|p| p.0[0] < 120), "{mode}: no se ve el texto");
            assert!(img.get_pixel(5, 5).0[0] > 240, "{mode}: fondo");
        }
        for (name, op) in [
            ("f.pdf", Op::Flatten),
            ("p.pdf", Op::Repair),
            ("g.pdf", Op::Grayscale),
            ("l.pdf", Op::Sanitize(Sanitize { metadata: true, annotations: true, links: true, scripts: true, attachments: true })),
            ("k.pdf", Op::Compress { level: "media".into() }),
        ] {
            let o = apply(&d, &src, name, op);
            assert_eq!(cached_pdf(&o, "").unwrap().pages().len(), 3, "{name}");
        }
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn ocr_adds_searchable_text_if_tesseract_is_installed() {
        if crate::engines::find("tesseract").is_none() {
            return;
        }
        let d = tmp("ocr");
        let src = make(&d, 1, 0);
        let scan = apply(&d, &src, "scan.pdf", Op::Raster(Raster { dpi: 150.0, ..Default::default() }));
        assert!(page_texts(&scan, "").unwrap()[0].is_empty());
        let out = apply(&d, &scan, "ocr.pdf", Op::Ocr(Ocr { lang: "eng".into(), skip_text: true }));
        let t = page_texts(&out, "").unwrap()[0].to_lowercase();
        assert!(t.contains("secreto") && t.contains("visible"), "{t:?}");
        let _ = std::fs::remove_dir_all(&d);
    }
}
