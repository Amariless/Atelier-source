//! Convertidor de archivos.
//!
//! Idea central: un grafo de conversiones. Cada motor declara qué formatos
//! sabe leer y escribir y eso genera "aristas" (de -> a). Para convertir A en
//! B se busca la ruta más barata (hasta 3 pasos), por ejemplo docx -> pdf -> png.
//!
//! Motores propios (sin instalar nada): imágenes, SVG, PDF (a imágenes y a
//! texto), hojas de cálculo, datos, subtítulos, contactos, calendarios,
//! Markdown y ZIP / TAR.GZ. Los programas opcionales (ver `engines.rs`) suman
//! el resto cuando están instalados.

use std::collections::{BinaryHeap, HashMap, HashSet};
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Emitter};

type R<T> = Result<T, String>;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x08000000;

// ══════════════════════════════════════════════════════
//  Formatos
// ══════════════════════════════════════════════════════

fn words(s: &'static str) -> impl Iterator<Item = &'static str> {
    s.split_whitespace()
}

/// Familias de formatos, para agrupar archivos y destinos en la interfaz.
/// El primer grupo que contiene un formato gana.
const FAMILIES: &[(&str, &str)] = &[
    ("image", "png jpg webp gif avif heic jxl bmp tiff ico svg psd psb xcf tga dds exr hdr pcx ppm pgm pbm pnm qoi ff jp2 j2k dpx sgi xpm xbm wmf emf apng miff fits pict wbmp eps ps cr2 cr3 nef arw dng orf rw2 raf pef srw"),
    ("document", "pdf docx doc docm dotx dot odt ott fodt rtf txt md html tex rst org adoc typ man wiki textile dbk ipynb opml wpd wps pages"),
    ("sheet", "xlsx xls xlsm xlsb ods ots numbers csv tsv"),
    ("slides", "pptx ppt pps ppsx odp key"),
    ("drawing", "odg vsd vsdx pub cdr"),
    ("ebook", "epub mobi azw azw3 fb2 lit pdb lrf rb tcr cbz cbr"),
    ("data", "json yaml toml xml ini vcf ics"),
    ("audio", "mp3 wav flac ogg opus m4a aac wma aiff ac3 mp2 mka m4b caf wv au tta amr ape dts mpc spx voc weba ra"),
    ("video", "mp4 mkv webm avi mov wmv flv ogv mpg ts m4v 3gp mts m2ts mxf vob asf divx f4v rm rmvb"),
    ("subtitle", "srt vtt ass ssa sub lrc"),
    ("archive", "zip 7z tar tar.gz tar.bz2 tar.xz tar.zst rar iso cab arj lzh wim dmg deb rpm cpio xar"),
    ("model", "glb gltf obj stl fbx dae ply 3ds blend off x"),
];

pub fn family(ext: &str) -> &'static str {
    FAMILIES.iter().find(|(_, list)| list.split_whitespace().any(|e| e == ext)).map(|(f, _)| *f).unwrap_or("other")
}

/// Los destinos más pedidos según la familia de origen, en orden.
fn popular(from: &str) -> &'static str {
    match family(from) {
        "image" => "jpg png webp pdf gif avif ico",
        "document" => "pdf docx txt md html epub png jpg",
        "sheet" => "xlsx csv pdf ods json",
        "slides" => "pdf pptx png odp",
        "drawing" => "pdf png svg",
        "ebook" => "epub pdf mobi azw3 txt",
        "data" => "json yaml csv xlsx xml toml",
        "audio" => "mp3 wav flac m4a ogg opus",
        "video" => "mp4 webm mkv mov gif mp3 wav",
        "subtitle" => "srt vtt ass txt",
        "archive" => "zip 7z tar.gz tar.xz",
        "model" => "glb obj stl fbx",
        _ => "",
    }
}

/// Normaliza una extensión: minúsculas y sinónimos.
pub fn norm_ext(e: &str) -> String {
    let e = e.trim().trim_start_matches('.').to_lowercase();
    match e.as_str() {
        "jpeg" | "jpe" | "jfif" => "jpg",
        "tif" => "tiff",
        "heif" => "heic",
        "yml" => "yaml",
        "htm" | "xhtml" => "html",
        "markdown" | "mkd" => "md",
        "text" => "txt",
        "latex" => "tex",
        "asciidoc" => "adoc",
        "aif" => "aiff",
        "oga" => "ogg",
        "mpg4" => "mp4",
        "mpeg" => "mpg",
        "tgz" => "tar.gz",
        "tbz" | "tbz2" => "tar.bz2",
        "txz" => "tar.xz",
        "tzst" => "tar.zst",
        "j2c" | "jpx" => "jp2",
        _ => return e,
    }
    .to_string()
}

const COMPOUND: &[(&str, &str)] = &[
    (".tar.gz", "tar.gz"), (".tar.bz2", "tar.bz2"), (".tar.xz", "tar.xz"), (".tar.zst", "tar.zst"),
];

/// Tipo de un archivo según su nombre (maneja ".tar.gz" y compañía).
pub fn kind_of(path: &Path) -> String {
    let name = path.file_name().map(|n| n.to_string_lossy().to_lowercase()).unwrap_or_default();
    for (suffix, kind) in COMPOUND {
        if name.ends_with(suffix) {
            return (*kind).into();
        }
    }
    norm_ext(path.extension().map(|e| e.to_string_lossy().to_string()).unwrap_or_default().as_str())
}

pub(crate) fn stem_of(path: &Path) -> String {
    let name = path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
    let lower = name.to_lowercase();
    for suffix in [".tar.gz", ".tar.bz2", ".tar.xz", ".tar.zst", ".tgz", ".tbz2", ".txz"] {
        if lower.ends_with(suffix) {
            return name[..name.len() - suffix.len()].to_string();
        }
    }
    path.file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_else(|| "archivo".into())
}

// ══════════════════════════════════════════════════════
//  Motores y aristas
// ══════════════════════════════════════════════════════

#[derive(Clone, Copy, PartialEq, Eq, Hash, Debug)]
pub enum Engine {
    Image,
    Svg,
    Pdf,
    PdfText,
    Data,
    Sheet,
    Subtitle,
    Markdown,
    Archive,
    Ffmpeg,
    Magick,
    Ghostscript,
    SevenZip,
    Assimp,
    Pandoc,
    Calibre,
    Office,
}

impl Engine {
    /// Prioridad: menor = se prefiere cuando hay empate.
    fn priority(self) -> u32 {
        match self {
            Engine::Image | Engine::Svg | Engine::Pdf | Engine::Data | Engine::Sheet | Engine::Subtitle
            | Engine::Markdown | Engine::Archive => 0,
            Engine::PdfText => 3,
            Engine::Ffmpeg => 5,
            Engine::Magick => 6,
            Engine::Ghostscript | Engine::SevenZip | Engine::Assimp => 7,
            Engine::Pandoc => 10,
            Engine::Calibre => 12,
            Engine::Office => 15,
        }
    }
    /// Identificador del programa externo (ver engines.rs); None si es propio.
    pub fn external(self) -> Option<&'static str> {
        match self {
            Engine::Ffmpeg => Some("ffmpeg"),
            Engine::Magick => Some("magick"),
            Engine::Ghostscript => Some("ghostscript"),
            Engine::SevenZip => Some("sevenzip"),
            Engine::Assimp => Some("assimp"),
            Engine::Pandoc => Some("pandoc"),
            Engine::Calibre => Some("calibre"),
            Engine::Office => Some("office"),
            _ => None,
        }
    }
    fn label(self) -> &'static str {
        match self {
            Engine::Ffmpeg => "FFmpeg",
            Engine::Magick => "ImageMagick",
            Engine::Ghostscript => "Ghostscript",
            Engine::SevenZip => "7-Zip",
            Engine::Assimp => "Assimp",
            Engine::Pandoc => "Pandoc",
            Engine::Calibre => "Calibre",
            Engine::Office => "LibreOffice",
            _ => "Atelier",
        }
    }
}

#[derive(Clone, Debug)]
struct Edge {
    from: &'static str,
    to: &'static str,
    engine: Engine,
    /// Genera varios archivos (una página por imagen). Solo puede ser el último paso.
    multi: bool,
}

#[derive(Clone, Default)]
struct Avail {
    paths: HashMap<&'static str, PathBuf>,
    /// Formatos que el ImageMagick instalado dice leer y escribir.
    magick_read: Option<HashSet<String>>,
    magick_write: Option<HashSet<String>>,
}

impl Avail {
    fn has(&self, e: Engine) -> bool {
        e.external().map_or(true, |id| self.paths.contains_key(id))
    }
}

/// "      HEIC  HEIC      rw+   ..." -> qué se lee y qué se escribe.
fn parse_magick_formats(text: &str) -> (HashSet<String>, HashSet<String>) {
    let (mut r, mut w) = (HashSet::new(), HashSet::new());
    for line in text.lines() {
        let mut it = line.split_whitespace();
        let (Some(name), Some(_), Some(mode)) = (it.next(), it.next(), it.next()) else { continue };
        let name = name.trim_end_matches('*').to_lowercase();
        let mode = mode.as_bytes();
        if mode.len() == 3 && matches!(mode[0], b'r' | b'-') {
            if mode[0] == b'r' {
                r.insert(name.clone());
            }
            if mode[1] == b'w' {
                w.insert(name);
            }
        }
    }
    (r, w)
}

fn magick_formats(bin: &Path) -> (HashSet<String>, HashSet<String>) {
    static CACHE: Mutex<Option<(PathBuf, HashSet<String>, HashSet<String>)>> = Mutex::new(None);
    if let Ok(g) = CACHE.lock() {
        if let Some((p, r, w)) = g.as_ref() {
            if p == bin {
                return (r.clone(), w.clone());
            }
        }
    }
    let mut cmd = crate::hostenv::std_command(bin);
    cmd.args(["-list", "format"]).stdin(Stdio::null()).stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let text = cmd.output().map(|o| String::from_utf8_lossy(&o.stdout).to_string()).unwrap_or_default();
    let (r, w) = parse_magick_formats(&text);
    if let Ok(mut g) = CACHE.lock() {
        *g = Some((bin.to_path_buf(), r.clone(), w.clone()));
    }
    (r, w)
}

/// Nombre que ImageMagick da a cada extensión.
fn magick_name(ext: &str) -> &str {
    match ext {
        "jpg" => "jpeg",
        "tif" => "tiff",
        "pgm" | "pbm" | "ppm" | "pnm" => ext,
        "wbmp" => "wbmp",
        "j2k" => "j2k",
        other => other,
    }
}

fn detect() -> Avail {
    let mut av = Avail::default();
    for s in crate::engines::ENGINES {
        if let Some(p) = crate::engines::find(s.id) {
            av.paths.insert(s.id, p);
        }
    }
    if let Some(bin) = av.paths.get("magick") {
        let (r, w) = magick_formats(bin);
        // Si el programa no contesta, se usan las listas conocidas.
        if !r.is_empty() {
            av.magick_read = Some(r);
            av.magick_write = Some(w);
        }
    }
    av
}

const IMG_READ: &str = "png jpg webp bmp gif tiff ico tga dds qoi ppm pgm pbm pnm exr hdr ff";
const IMG_WRITE: &str = "png jpg webp bmp gif tiff ico tga qoi ppm exr";
const MAGICK_IN: &str = "png jpg webp bmp gif tiff ico heic avif jxl psd psb xcf tga dds exr hdr pcx ppm pgm pbm pnm qoi jp2 j2k dpx sgi xpm xbm wmf emf apng miff fits pict wbmp cr2 cr3 nef arw dng orf rw2 raf pef srw";
const MAGICK_OUT: &str = "png jpg webp bmp gif tiff ico avif heic jxl psd tga dds exr hdr jp2 pcx ppm qoi xpm pdf";

const AUDIO_IN: &str = "mp3 wav flac ogg opus m4a aac wma aiff ac3 mp2 mka m4b caf wv au tta amr ape dts mpc spx voc weba ra";
const AUDIO_OUT: &str = "mp3 wav flac ogg opus m4a aac wma aiff ac3 mp2 mka m4b caf wv au tta";
const VIDEO_IN: &str = "mp4 mkv webm avi mov wmv flv ogv mpg ts m4v 3gp mts m2ts mxf vob asf divx f4v rm rmvb";
const VIDEO_OUT: &str = "mp4 mkv webm avi mov wmv flv ogv mpg ts m4v 3gp";

const DATA: &str = "json yaml toml xml ini csv tsv";
const TABLE: &str = "csv tsv json";
const SHEET_BINARY: &str = "xlsx xls xlsm xlsb ods";

const PANDOC_IN: &str = "docx odt rtf epub html md tex rst org txt ipynb dbk textile wiki fb2 opml man typ";
const PANDOC_OUT: &str = "docx odt rtf epub html md tex rst org txt adoc pptx typ man wiki textile dbk ipynb";

const WRITER_IN: &str = "doc docx docm dot dotx odt ott fodt rtf txt wpd wps pages html";
const WRITER_OUT: &str = "pdf docx odt rtf txt html doc";
const CALC_IN: &str = "xls xlsx xlsm xlsb ods ots numbers csv";
const CALC_OUT: &str = "pdf xlsx ods csv html xls";
const IMPRESS_IN: &str = "ppt pptx pps ppsx odp key";
const IMPRESS_OUT: &str = "pdf pptx odp ppt";
const DRAW_IN: &str = "odg vsd vsdx pub cdr";
const DRAW_OUT: &str = "pdf png svg";

const CALIBRE_IN: &str = "epub mobi azw azw3 fb2 lit pdb lrf rb tcr cbz cbr";
const CALIBRE_OUT: &str = "epub mobi azw3 fb2 pdf txt docx";

const ARCHIVE_IN: &str = "zip 7z rar tar tar.gz tar.bz2 tar.xz tar.zst iso cab arj lzh wim dmg deb rpm cpio xar";
const ARCHIVE_OUT: &str = "zip 7z tar tar.gz tar.bz2 tar.xz";

const MODEL_IN: &str = "obj fbx gltf glb stl ply dae 3ds blend off x";
const MODEL_OUT: &str = "obj stl ply gltf glb dae 3ds";

/// Todas las conversiones posibles con lo que hay. Con `everything`, también las
/// que necesitarían un programa sin instalar (para poder ofrecerlo).
fn all_edges(av: &Avail, everything: bool) -> Vec<Edge> {
    let mut e: Vec<Edge> = Vec::new();
    let mut seen: HashSet<(&'static str, &'static str, Engine)> = HashSet::new();
    let mut add = |from: &'static str, to: &'static str, engine: Engine, multi: bool| {
        if from != to && (everything || av.has(engine)) && seen.insert((from, to, engine)) {
            e.push(Edge { from, to, engine, multi });
        }
    };
    macro_rules! cross {
        ($from:expr, $to:expr, $engine:expr) => {
            for a in words($from) {
                for b in words($to) {
                    add(a, b, $engine, false);
                }
            }
        };
    }

    cross!(IMG_READ, IMG_WRITE, Engine::Image);
    cross!("png jpg webp bmp gif tiff ico", "pdf", Engine::Pdf);
    for w in ["png", "jpg", "webp"] {
        add("svg", w, Engine::Svg, false);
        add("pdf", w, Engine::Pdf, true);
    }
    cross!("pdf", "txt md html", Engine::PdfText);

    cross!(DATA, DATA, Engine::Data);
    cross!(SHEET_BINARY, TABLE, Engine::Sheet);
    cross!(TABLE, "xlsx", Engine::Sheet);
    cross!("vcf", "csv json", Engine::Data);
    cross!("ics", "csv json", Engine::Data);
    add("csv", "vcf", Engine::Data, false);
    cross!("srt vtt", "srt vtt txt", Engine::Subtitle);
    add("md", "html", Engine::Markdown, false);
    add("md", "txt", Engine::Markdown, false);
    add("zip", "tar.gz", Engine::Archive, false);
    add("tar.gz", "zip", Engine::Archive, false);

    cross!(AUDIO_IN, AUDIO_OUT, Engine::Ffmpeg);
    cross!(VIDEO_IN, VIDEO_OUT, Engine::Ffmpeg);
    cross!(VIDEO_IN, AUDIO_OUT, Engine::Ffmpeg);
    cross!(VIDEO_IN, "gif apng webp srt", Engine::Ffmpeg);
    cross!("gif apng", "mp4 webm mkv mov", Engine::Ffmpeg);
    cross!("srt vtt ass ssa sub lrc", "srt vtt ass lrc", Engine::Ffmpeg);

    let readable = |ext: &str| av.magick_read.as_ref().map_or(true, |s| s.contains(magick_name(ext)));
    let writable = |ext: &str| av.magick_write.as_ref().map_or(true, |s| s.contains(magick_name(ext)));
    for a in words(MAGICK_IN).filter(|a| everything || readable(a)) {
        for b in words(MAGICK_OUT).filter(|b| everything || writable(b)) {
            add(a, b, Engine::Magick, false);
        }
    }

    cross!("eps ps", "pdf png jpg", Engine::Ghostscript);
    add("pdf", "ps", Engine::Ghostscript, false);

    cross!(PANDOC_IN, PANDOC_OUT, Engine::Pandoc);

    cross!(WRITER_IN, WRITER_OUT, Engine::Office);
    cross!(CALC_IN, CALC_OUT, Engine::Office);
    cross!(IMPRESS_IN, IMPRESS_OUT, Engine::Office);
    cross!(DRAW_IN, DRAW_OUT, Engine::Office);

    cross!(CALIBRE_IN, CALIBRE_OUT, Engine::Calibre);
    cross!("pdf docx", "epub mobi azw3", Engine::Calibre);

    cross!(ARCHIVE_IN, ARCHIVE_OUT, Engine::SevenZip);
    cross!(MODEL_IN, MODEL_OUT, Engine::Assimp);
    e
}

// ══════════════════════════════════════════════════════
//  Rutas
// ══════════════════════════════════════════════════════

/// Formatos que tienen sentido como paso intermedio.
const PIVOTS: &str = "png pdf html docx odt md json csv";

/// Nodos por los que conviene no pasar si hay otra opción (pierden calidad).
fn lossy_node(n: &str) -> bool {
    matches!(n, "jpg" | "gif" | "webp" | "mp3" | "ogg" | "aac" | "wma" | "opus" | "ico" | "txt" | "md" | "csv")
}

/// Rutas más baratas desde `from` a todos los formatos alcanzables (máx. 3 pasos).
fn routes_from(edges: &[Edge], from: &str) -> HashMap<&'static str, Vec<Edge>> {
    let mut by_from: HashMap<&str, Vec<usize>> = HashMap::new();
    for (i, e) in edges.iter().enumerate() {
        by_from.entry(e.from).or_default().push(i);
    }
    let mut best: HashMap<&'static str, Vec<Edge>> = HashMap::new();
    // Menor profundidad con la que ya se expandió cada nodo.
    let mut expanded: HashMap<&str, usize> = HashMap::new();
    let mut heap = BinaryHeap::new();
    let mut paths: Vec<Vec<usize>> = vec![Vec::new()];
    heap.push(std::cmp::Reverse((0u32, 0usize)));
    while let Some(std::cmp::Reverse((cost, idx))) = heap.pop() {
        let path = paths[idx].clone();
        let node: &str = path.last().map(|i| edges[*i].to).unwrap_or(from);
        if let Some(i) = path.last() {
            let to = edges[*i].to;
            if to != from && !best.contains_key(to) {
                best.insert(to, path.iter().map(|i| edges[*i].clone()).collect());
            }
            if edges[*i].multi || path.len() >= 3 || !words(PIVOTS).any(|p| p == to) {
                continue;
            }
        }
        if expanded.get(node).is_some_and(|d| *d <= path.len()) {
            continue;
        }
        expanded.insert(node, path.len());
        for &i in by_from.get(node).map(|v| v.as_slice()).unwrap_or(&[]) {
            let e = &edges[i];
            // El texto solo se puede sacar de un PDF original, no de uno hecho con imágenes.
            if e.to == from || (e.engine == Engine::PdfText && !path.is_empty()) {
                continue;
            }
            let mut c = cost + 100 + e.engine.priority();
            if let Some(last) = path.last() {
                if lossy_node(edges[*last].to) {
                    c += 60;
                }
            }
            let mut next = path.clone();
            next.push(i);
            paths.push(next);
            heap.push(std::cmp::Reverse((c, paths.len() - 1)));
        }
    }
    best
}

fn find_route(edges: &[Edge], from: &str, to: &str) -> Option<Vec<Edge>> {
    routes_from(edges, from).remove(to)
}

// ══════════════════════════════════════════════════════
//  Consultas para la interfaz
// ══════════════════════════════════════════════════════

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Target {
    pub ext: String,
    pub family: String,
    /// Formatos por los que pasa, incluido el de origen y el de destino.
    pub route: Vec<String>,
    pub engines: Vec<String>,
    /// Genera varios archivos (uno por página).
    pub multi: bool,
    /// Programas que faltan para poder hacerlo (vacío = disponible).
    pub needs: Vec<String>,
    /// Posición entre los destinos habituales (null = no lo es).
    pub popular: Option<usize>,
    /// Del documento solo se conserva el texto.
    pub text_only: bool,
}

fn describe(from: &str, to: &'static str, route: &[Edge], needs: Vec<String>) -> Target {
    let mut engines: Vec<String> = Vec::new();
    for e in route {
        let l = e.engine.label().to_string();
        if !engines.contains(&l) {
            engines.push(l);
        }
    }
    let mut r = vec![from.to_string()];
    r.extend(route.iter().map(|e| e.to.to_string()));
    Target {
        ext: to.to_string(),
        family: family(to).to_string(),
        route: r,
        engines,
        multi: route.last().map(|e| e.multi).unwrap_or(false),
        needs,
        popular: words(popular(from)).position(|p| p == to),
        text_only: route.iter().any(|e| e.engine == Engine::PdfText),
    }
}

fn targets_for(av: &Avail, from: &str) -> Vec<Target> {
    let now = routes_from(&all_edges(av, false), from);
    let ever = routes_from(&all_edges(av, true), from);
    let mut out: Vec<Target> = now.iter().map(|(to, r)| describe(from, to, r, Vec::new())).collect();
    for (to, route) in &ever {
        if now.contains_key(to) {
            continue;
        }
        let mut needs: Vec<String> = route.iter().filter(|e| !av.has(e.engine)).filter_map(|e| e.engine.external().map(String::from)).collect();
        needs.dedup();
        // Instalado pero sin soporte para ese formato: no se ofrece.
        if !needs.is_empty() {
            out.push(describe(from, to, route, needs));
        }
    }
    out.sort_by(|a, b| (a.needs.len(), a.popular.unwrap_or(99), &a.ext).cmp(&(b.needs.len(), b.popular.unwrap_or(99), &b.ext)));
    out
}

/// Formatos a los que se puede convertir un archivo del tipo `ext`.
#[tauri::command]
pub async fn convert_targets(ext: String) -> Vec<Target> {
    tauri::async_runtime::spawn_blocking(move || targets_for(&detect(), &norm_ext(&ext))).await.unwrap_or_default()
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Format {
    pub ext: String,
    pub family: String,
    /// Se puede abrir / se puede crear con lo instalado.
    pub read: bool,
    pub write: bool,
    /// Programas que añadirían lo que falta.
    pub read_needs: Vec<String>,
    pub write_needs: Vec<String>,
}

fn catalog(av: &Avail) -> Vec<Format> {
    let edges = all_edges(av, true);
    let mut map: HashMap<&'static str, (bool, bool, Vec<&'static str>, Vec<&'static str>)> = HashMap::new();
    for e in &edges {
        // Con ImageMagick instalado, lo que no sabe hacer no cuenta.
        let unsupported = e.engine == Engine::Magick
            && av.has(Engine::Magick)
            && (av.magick_read.as_ref().is_some_and(|s| !s.contains(magick_name(e.from)))
                || av.magick_write.as_ref().is_some_and(|s| !s.contains(magick_name(e.to))));
        if unsupported {
            continue;
        }
        let ok = av.has(e.engine);
        let from = map.entry(e.from).or_default();
        from.0 |= ok;
        if let (false, Some(id)) = (ok, e.engine.external()) {
            from.2.push(id);
        }
        let to = map.entry(e.to).or_default();
        to.1 |= ok;
        if let (false, Some(id)) = (ok, e.engine.external()) {
            to.3.push(id);
        }
    }
    let uniq = |mut v: Vec<&str>| {
        v.sort_unstable();
        v.dedup();
        v.into_iter().map(String::from).collect::<Vec<_>>()
    };
    let mut out: Vec<Format> = map
        .into_iter()
        .map(|(ext, (read, write, rn, wn))| {
            let read_used = edges.iter().any(|e| e.from == ext);
            let write_used = edges.iter().any(|e| e.to == ext);
            Format {
                ext: ext.into(),
                family: family(ext).into(),
                read,
                write,
                read_needs: if read || !read_used { Vec::new() } else { uniq(rn) },
                write_needs: if write || !write_used { Vec::new() } else { uniq(wn) },
            }
        })
        .collect();
    out.sort_by(|a, b| a.ext.cmp(&b.ext));
    out
}

/// Lista de todo lo que se admite, para consultarla.
#[tauri::command]
pub async fn convert_formats() -> Vec<Format> {
    tauri::async_runtime::spawn_blocking(|| catalog(&detect())).await.unwrap_or_default()
}

// ══════════════════════════════════════════════════════
//  Trabajos, progreso y cancelación
// ══════════════════════════════════════════════════════

struct Job {
    cancel: AtomicBool,
}

static JOBS: Mutex<Option<HashMap<String, Arc<Job>>>> = Mutex::new(None);

fn register_job(id: &str) -> Arc<Job> {
    let job = Arc::new(Job { cancel: AtomicBool::new(false) });
    let mut g = JOBS.lock().unwrap_or_else(|e| e.into_inner());
    g.get_or_insert_with(HashMap::new).insert(id.to_string(), job.clone());
    job
}

/// Al salir de la app: cancela lo que esté convirtiendo y espera a que cierre sus
/// programas y borre lo que dejó a medias.
pub(crate) fn cancel_all(limit: Duration) {
    let started = std::time::Instant::now();
    loop {
        {
            let g = JOBS.lock().unwrap_or_else(|e| e.into_inner());
            let Some(jobs) = g.as_ref().filter(|m| !m.is_empty()) else { return };
            jobs.values().for_each(|j| j.cancel.store(true, Ordering::SeqCst));
        }
        if started.elapsed() >= limit {
            return;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
}

fn drop_job(id: &str) {
    let mut g = JOBS.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(m) = g.as_mut() {
        m.remove(id);
    }
}

#[tauri::command]
pub fn convert_cancel(job: String) {
    let g = JOBS.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(j) = g.as_ref().and_then(|m| m.get(&job)) {
        j.cancel.store(true, Ordering::SeqCst);
    }
}

#[derive(Deserialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct ConvertOptions {
    /// Calidad de imagen 1..100 (JPG, WEBP).
    pub quality: Option<u8>,
    /// Lado mayor máximo en píxeles al convertir imágenes.
    pub max_side: Option<u32>,
    /// Resolución al pasar un PDF a imágenes.
    pub dpi: Option<f32>,
    /// Calidad de audio en kbps.
    pub audio_kbps: Option<u32>,
    /// "alta", "media" o "baja".
    pub video_quality: Option<String>,
    /// Carpeta de salida; si falta, junto al original.
    pub outdir: Option<String>,
    /// Alto máximo del video (0 o vacío = el original).
    pub max_height: Option<u32>,
    /// Contraseña si el PDF de origen está cifrado.
    pub pdf_password: Option<String>,
    /// Aumentar la resolución de imágenes y video: 2 o 4.
    pub upscale: Option<u32>,
    /// Ampliar imágenes con Real-ESRGAN en vez del método clásico.
    pub upscale_ai: Option<bool>,
    /// "photo", "soft" o "art".
    pub upscale_model: Option<String>,
    /// Peso de la IA frente al clásico, 0..100.
    pub upscale_strength: Option<u8>,
    /// Volver al clásico donde la IA deforma la imagen (activo si no se dice).
    pub upscale_guard: Option<bool>,
    /// Zonas sin IA de cada archivo, en el orden de los archivos.
    pub upscale_keep: Option<Vec<Vec<[f32; 4]>>>,
    /// Nombre (sin extensión) de cada salida, en el orden de los archivos.
    pub names: Option<Vec<String>>,
}

impl ConvertOptions {
    fn factor(&self) -> Option<u32> {
        self.upscale.filter(|f| *f == 2 || *f == 4)
    }
}

#[derive(Serialize, Clone)]
pub struct FileResult {
    pub input: String,
    pub ok: bool,
    pub outputs: Vec<String>,
    pub route: Vec<String>,
    pub error: Option<String>,
    pub cancelled: bool,
}

struct Ctx<'a> {
    app: Option<&'a AppHandle>,
    job: &'a Job,
    job_id: &'a str,
    opts: &'a ConvertOptions,
    av: &'a Avail,
    /// Nombres de salida ya repartidos en este lote, para que dos conversiones a la vez no se pisen.
    claimed: Mutex<HashSet<String>>,
}

impl Ctx<'_> {
    fn emit(&self, index: usize, count: usize, name: &str, percent: Option<f32>, state: &str) {
        if let Some(app) = self.app {
            let _ = app.emit(
                "convert-progress",
                serde_json::json!({
                    "job": self.job_id, "index": index, "count": count,
                    "name": name, "percent": percent, "state": state,
                }),
            );
        }
    }
    fn cancelled(&self) -> bool {
        self.job.cancel.load(Ordering::SeqCst)
    }
    /// Como unique_path, y además aparta el nombre hasta que termine el lote.
    fn claim(&self, dir: &Path, stem: &str, ext: &str) -> PathBuf {
        let mut claimed = self.claimed.lock().unwrap_or_else(|e| e.into_inner());
        // En minúsculas: en Windows y macOS «Foto.jpg» y «foto.jpg» son el mismo archivo.
        let key = |p: &Path| p.to_string_lossy().to_lowercase();
        let path = free_path(dir, stem, ext, |p| !p.exists() && !claimed.contains(&key(p)));
        claimed.insert(key(&path));
        path
    }
}

// ══════════════════════════════════════════════════════
//  Ejecutar procesos externos
// ══════════════════════════════════════════════════════

/// Corre un programa vigilando la cancelación. `on_line` recibe cada línea de
/// su salida estándar. Devuelve el final de su salida de error si falla.
fn run_cmd(job: &Job, mut cmd: Command, mut on_line: impl FnMut(&str)) -> R<()> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = cmd.spawn().map_err(|e| format!("No se pudo iniciar el programa: {e}"))?;
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let (tx, rx) = mpsc::channel::<String>();
    if let Some(out) = stdout {
        std::thread::spawn(move || {
            for line in BufReader::new(out).lines().map_while(Result::ok) {
                if tx.send(line).is_err() {
                    break;
                }
            }
        });
    }
    let err_thread = std::thread::spawn(move || {
        let mut s = String::new();
        if let Some(mut e) = stderr {
            let mut buf = Vec::new();
            let _ = e.read_to_end(&mut buf);
            s = String::from_utf8_lossy(&buf).to_string();
        }
        s
    });
    loop {
        if job.cancel.load(Ordering::SeqCst) {
            let _ = child.kill();
            let _ = child.wait();
            return Err("Cancelado".into());
        }
        match rx.recv_timeout(Duration::from_millis(100)) {
            Ok(l) => on_line(&l),
            Err(mpsc::RecvTimeoutError::Timeout) => {
                if let Ok(Some(_)) = child.try_wait() {
                    // El proceso terminó; se vacía lo que quede en el canal.
                    while let Ok(l) = rx.try_recv() {
                        on_line(&l);
                    }
                    break;
                }
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
        }
    }
    let status = child.wait().map_err(|e| e.to_string())?;
    let err = err_thread.join().unwrap_or_default();
    if status.success() {
        Ok(())
    } else {
        let tail: String = {
            let t = err.trim();
            let start = t.char_indices().rev().nth(600).map(|(i, _)| i).unwrap_or(0);
            t[start..].to_string()
        };
        Err(if tail.is_empty() { format!("El programa terminó con error ({status})") } else { tail })
    }
}

// ══════════════════════════════════════════════════════
//  Imágenes y SVG
// ══════════════════════════════════════════════════════

pub(crate) fn load_image(path: &Path) -> R<image::DynamicImage> {
    use image::{ImageDecoder, ImageReader};
    let mut dec = ImageReader::open(path)
        .map_err(|e| format!("No se pudo abrir {}: {e}", path.display()))?
        .with_guessed_format()
        .map_err(|e| e.to_string())?
        .into_decoder()
        .map_err(|e| format!("Formato de imagen no compatible: {e}"))?;
    let orient = dec.orientation().unwrap_or(image::metadata::Orientation::NoTransforms);
    let mut img = image::DynamicImage::from_decoder(dec).map_err(|e| e.to_string())?;
    img.apply_orientation(orient);
    Ok(img)
}

/// Pone la imagen sobre fondo blanco (para formatos sin transparencia).
fn flatten_white(img: &image::DynamicImage) -> image::RgbImage {
    let rgba = img.to_rgba8();
    let mut out = image::RgbImage::new(rgba.width(), rgba.height());
    for (x, y, p) in rgba.enumerate_pixels() {
        let a = p.0[3] as u32;
        let mix = |c: u8| ((c as u32 * a + 255 * (255 - a)) / 255) as u8;
        out.put_pixel(x, y, image::Rgb([mix(p.0[0]), mix(p.0[1]), mix(p.0[2])]));
    }
    out
}

fn save_image(img: &image::DynamicImage, out: &Path, ext: &str, quality: u8) -> R<()> {
    let q = quality.clamp(1, 100);
    // HDR y EXR traen decimales: los demás formatos solo guardan enteros.
    let narrowed;
    let img = match img {
        image::DynamicImage::ImageRgb32F(_) | image::DynamicImage::ImageRgba32F(_) if ext != "exr" => {
            narrowed = image::DynamicImage::ImageRgba8(img.to_rgba8());
            &narrowed
        }
        image::DynamicImage::ImageRgb16(_) | image::DynamicImage::ImageRgba16(_) if matches!(ext, "ico" | "bmp" | "gif" | "tga" | "qoi") => {
            narrowed = image::DynamicImage::ImageRgba8(img.to_rgba8());
            &narrowed
        }
        _ => img,
    };
    let mut buf: Vec<u8> = Vec::new();
    match ext {
        "png" => img.write_to(&mut std::io::Cursor::new(&mut buf), image::ImageFormat::Png).map_err(|e| e.to_string())?,
        "jpg" => {
            let rgb = flatten_white(img);
            image::DynamicImage::ImageRgb8(rgb)
                .write_with_encoder(image::codecs::jpeg::JpegEncoder::new_with_quality(&mut buf, q))
                .map_err(|e| e.to_string())?;
        }
        "webp" => {
            let rgba = img.to_rgba8();
            let enc = webp::Encoder::from_rgba(rgba.as_raw(), rgba.width(), rgba.height());
            buf = if q >= 100 { enc.encode_lossless().to_vec() } else { enc.encode(q as f32).to_vec() };
        }
        "bmp" => {
            image::DynamicImage::ImageRgb8(flatten_white(img))
                .write_to(&mut std::io::Cursor::new(&mut buf), image::ImageFormat::Bmp)
                .map_err(|e| e.to_string())?;
        }
        "gif" => img.write_to(&mut std::io::Cursor::new(&mut buf), image::ImageFormat::Gif).map_err(|e| e.to_string())?,
        "tiff" => img.write_to(&mut std::io::Cursor::new(&mut buf), image::ImageFormat::Tiff).map_err(|e| e.to_string())?,
        "tga" => img.to_rgba8().write_to(&mut std::io::Cursor::new(&mut buf), image::ImageFormat::Tga).map_err(|e| e.to_string())?,
        "qoi" => img.to_rgba8().write_to(&mut std::io::Cursor::new(&mut buf), image::ImageFormat::Qoi).map_err(|e| e.to_string())?,
        "ppm" => flatten_white(img).write_to(&mut std::io::Cursor::new(&mut buf), image::ImageFormat::Pnm).map_err(|e| e.to_string())?,
        "exr" => img.to_rgba32f().write_to(&mut std::io::Cursor::new(&mut buf), image::ImageFormat::OpenExr).map_err(|e| e.to_string())?,
        "ico" => {
            // Los íconos llegan a 256 x 256.
            let small = if img.width() > 256 || img.height() > 256 {
                crate::resize::resize_fit(img, 256, 256, crate::resize::Filter::Lanczos3)
            } else {
                img.clone()
            };
            small.write_to(&mut std::io::Cursor::new(&mut buf), image::ImageFormat::Ico).map_err(|e| e.to_string())?;
        }
        other => return Err(format!("No se puede escribir el formato {other}")),
    }
    write_atomic(out, &buf)
}

fn write_atomic(path: &Path, bytes: &[u8]) -> R<()> {
    let mut tmp = path.as_os_str().to_owned();
    tmp.push(".atelier-tmp");
    let tmp = PathBuf::from(tmp);
    std::fs::write(&tmp, bytes).map_err(|e| format!("No se pudo escribir {}: {e}", path.display()))?;
    std::fs::rename(&tmp, path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("No se pudo guardar {}: {e}", path.display())
    })
}

fn resize_max(img: image::DynamicImage, max_side: Option<u32>) -> image::DynamicImage {
    match max_side {
        Some(m) if m >= 16 && img.width().max(img.height()) > m => {
            crate::resize::resize_fit(&img, m, m, crate::resize::Filter::Lanczos3)
        }
        _ => img,
    }
}

fn convert_image(input: &Path, output: &Path, to: &str, o: &ConvertOptions) -> R<()> {
    let img = resize_max(load_image(input)?, o.max_side);
    save_image(&img, output, to, o.quality.unwrap_or(85))
}

fn convert_svg(input: &Path, output: &Path, to: &str, o: &ConvertOptions) -> R<()> {
    let data = std::fs::read(input).map_err(|e| format!("No se pudo leer {}: {e}", input.display()))?;
    let opt = resvg::usvg::Options::default();
    // Las fuentes del sistema se cargan solo si el SVG tiene texto.
    let fonts = resvg::usvg::FontdbResolver::system();
    let resolvers = resvg::usvg::Resolvers { font: &fonts, ..Default::default() };
    let tree = resvg::usvg::Tree::from_data(&data, &opt, &resolvers).map_err(|e| format!("SVG no válido: {e}"))?;
    let size = tree.size();
    let (nw, nh) = (size.width().max(1.0), size.height().max(1.0));
    let longest = nw.max(nh);
    let target = o.max_side.map(|m| m as f32).unwrap_or(longest.max(1024.0)).clamp(16.0, 8000.0);
    let scale = target / longest;
    let (w, h) = (((nw * scale).round() as u32).max(1), ((nh * scale).round() as u32).max(1));
    let mut pix = resvg::tiny_skia::Pixmap::new(w, h).ok_or("Tamaño de imagen no válido")?;
    resvg::render(&tree, resvg::tiny_skia::Transform::from_scale(scale, scale), &mut pix.as_mut());
    let mut raw = Vec::with_capacity((w * h * 4) as usize);
    for p in pix.pixels() {
        let c = p.demultiply();
        raw.extend_from_slice(&[c.red(), c.green(), c.blue(), c.alpha()]);
    }
    let rgba = image::RgbaImage::from_raw(w, h, raw).ok_or("No se pudo armar la imagen")?;
    save_image(&image::DynamicImage::ImageRgba8(rgba), output, to, o.quality.unwrap_or(90))
}

// ══════════════════════════════════════════════════════
//  Datos: JSON, YAML, TOML, CSV, TSV
// ══════════════════════════════════════════════════════

fn infer_scalar(s: &str) -> Value {
    if s.is_empty() {
        return Value::String(String::new());
    }
    match s {
        "true" => return Value::Bool(true),
        "false" => return Value::Bool(false),
        _ => {}
    }
    // Solo números que se escriben igual al volver a convertirlos (sin perder "007" ni "1e3").
    if let Ok(i) = s.parse::<i64>() {
        if i.to_string() == s {
            return Value::from(i);
        }
    }
    if let Ok(f) = s.parse::<f64>() {
        if f.is_finite() && f.to_string() == s {
            return serde_json::Number::from_f64(f).map(Value::Number).unwrap_or_else(|| Value::String(s.into()));
        }
    }
    Value::String(s.to_string())
}

fn read_data(path: &Path, kind: &str) -> R<Value> {
    let text = std::fs::read_to_string(path).map_err(|e| format!("No se pudo leer {}: {e}", path.display()))?;
    let text = text.trim_start_matches('\u{feff}');
    match kind {
        "json" => serde_json::from_str(text).map_err(|e| format!("JSON no válido: {e}")),
        "yaml" => serde_yaml_ng::from_str(text).map_err(|e| format!("YAML no válido: {e}")),
        "toml" => toml::from_str::<Value>(text).map_err(|e| format!("TOML no válido: {e}")),
        "csv" | "tsv" => {
            let delim = if kind == "tsv" { b'\t' } else { detect_delimiter(text) };
            let mut rdr = csv::ReaderBuilder::new().delimiter(delim).flexible(true).from_reader(text.as_bytes());
            let headers: Vec<String> = rdr.headers().map_err(|e| e.to_string())?.iter().map(|s| s.to_string()).collect();
            let mut rows = Vec::new();
            for rec in rdr.records() {
                let rec = rec.map_err(|e| format!("CSV no válido: {e}"))?;
                let mut obj = serde_json::Map::new();
                for (i, v) in rec.iter().enumerate() {
                    let key = headers.get(i).cloned().unwrap_or_else(|| format!("columna{}", i + 1));
                    obj.insert(key, infer_scalar(v));
                }
                rows.push(Value::Object(obj));
            }
            Ok(Value::Array(rows))
        }
        other => Err(format!("Formato de datos desconocido: {other}")),
    }
}

/// Los CSV de Excel en español usan «;». Se elige el separador más frecuente en la primera línea.
fn detect_delimiter(text: &str) -> u8 {
    let first = text.lines().next().unwrap_or("");
    let count = |c: char| first.matches(c).count();
    let (comma, semi, tab) = (count(','), count(';'), count('\t'));
    if semi > comma && semi >= tab {
        b';'
    } else if tab > comma {
        b'\t'
    } else {
        b','
    }
}

fn strip_nulls(v: &mut Value) {
    match v {
        Value::Object(m) => {
            m.retain(|_, x| !x.is_null());
            for x in m.values_mut() {
                strip_nulls(x);
            }
        }
        Value::Array(a) => {
            a.retain(|x| !x.is_null());
            for x in a.iter_mut() {
                strip_nulls(x);
            }
        }
        _ => {}
    }
}

fn cell_text(v: &Value) -> String {
    match v {
        Value::Null => String::new(),
        Value::String(s) => s.clone(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => n.to_string(),
        other => other.to_string(),
    }
}

fn to_table(v: &Value) -> R<(Vec<String>, Vec<Vec<String>>)> {
    let rows: Vec<&Value> = match v {
        Value::Array(a) => a.iter().collect(),
        Value::Object(_) => vec![v],
        _ => return Err("Para pasar a CSV el archivo debe tener una lista de registros".into()),
    };
    // Si todo son listas, la primera es el encabezado.
    if !rows.is_empty() && rows.iter().all(|r| r.is_array()) {
        let mut it = rows.iter().map(|r| r.as_array().unwrap());
        let head: Vec<String> = it.next().unwrap().iter().map(cell_text).collect();
        let body = it.map(|r| r.iter().map(cell_text).collect()).collect();
        return Ok((head, body));
    }
    let mut headers: Vec<String> = Vec::new();
    for r in &rows {
        if let Value::Object(m) = r {
            for k in m.keys() {
                if !headers.contains(k) {
                    headers.push(k.clone());
                }
            }
        }
    }
    if headers.is_empty() {
        // Lista de valores sueltos.
        let body = rows.iter().map(|r| vec![cell_text(r)]).collect();
        return Ok((vec!["valor".into()], body));
    }
    let body = rows
        .iter()
        .map(|r| {
            headers
                .iter()
                .map(|h| r.get(h).map(cell_text).unwrap_or_default())
                .collect::<Vec<String>>()
        })
        .collect();
    Ok((headers, body))
}

// ══════════════════════════════════════════════════════
//  Markdown
// ══════════════════════════════════════════════════════

fn md_options() -> pulldown_cmark::Options {
    use pulldown_cmark::Options;
    Options::ENABLE_TABLES | Options::ENABLE_STRIKETHROUGH | Options::ENABLE_TASKLISTS | Options::ENABLE_FOOTNOTES
}

fn convert_markdown(input: &Path, output: &Path, to: &str) -> R<()> {
    use pulldown_cmark::{Event, Parser, Tag, TagEnd};
    let src = std::fs::read_to_string(input).map_err(|e| format!("No se pudo leer {}: {e}", input.display()))?;
    let src = src.trim_start_matches('\u{feff}');
    if to == "html" {
        let mut body = String::new();
        pulldown_cmark::html::push_html(&mut body, Parser::new_ext(src, md_options()));
        let title = stem_of(input).replace('&', "&amp;").replace('<', "&lt;");
        let page = format!(
            "<!doctype html>\n<html lang=\"es\">\n<head>\n<meta charset=\"utf-8\">\n\
<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n<title>{title}</title>\n\
<style>body{{font:16px/1.65 system-ui,sans-serif;max-width:46rem;margin:2.5rem auto;padding:0 1rem;color:#1b1b1f}}\
pre,code{{font-family:ui-monospace,monospace;background:#f2f2f5;border-radius:4px}}code{{padding:.1em .3em}}\
pre{{padding:.8em 1em;overflow:auto}}pre code{{padding:0;background:none}}\
blockquote{{margin-left:0;padding-left:1em;border-left:3px solid #ccc;color:#555}}\
table{{border-collapse:collapse}}td,th{{border:1px solid #ccc;padding:.3em .7em}}img{{max-width:100%}}</style>\n\
</head>\n<body>\n{body}</body>\n</html>\n"
        );
        return write_atomic(output, page.as_bytes());
    }
    // Texto plano.
    let mut out = String::new();
    for ev in Parser::new_ext(src, md_options()) {
        match ev {
            Event::Text(t) | Event::Code(t) => out.push_str(&t),
            Event::SoftBreak | Event::HardBreak => out.push('\n'),
            Event::Start(Tag::Item) => out.push_str("- "),
            Event::End(TagEnd::Paragraph) | Event::End(TagEnd::Heading(_)) | Event::End(TagEnd::CodeBlock) => {
                out.push_str("\n\n")
            }
            Event::End(TagEnd::Item) => out.push('\n'),
            Event::Rule => out.push_str("----\n\n"),
            _ => {}
        }
    }
    write_atomic(output, out.trim_end().as_bytes())
}

// ══════════════════════════════════════════════════════
//  Archivos comprimidos: ZIP <-> TAR.GZ
// ══════════════════════════════════════════════════════

fn convert_archive(input: &Path, output: &Path, from: &str) -> R<()> {
    let tmp = {
        let mut t = output.as_os_str().to_owned();
        t.push(".atelier-tmp");
        PathBuf::from(t)
    };
    let res = (|| -> R<()> {
        if from == "zip" {
            let mut zip = zip::ZipArchive::new(std::fs::File::open(input).map_err(|e| e.to_string())?)
                .map_err(|e| format!("ZIP no válido: {e}"))?;
            let gz = flate2::write::GzEncoder::new(
                std::fs::File::create(&tmp).map_err(|e| e.to_string())?,
                flate2::Compression::default(),
            );
            let mut tar = tar::Builder::new(gz);
            for i in 0..zip.len() {
                let mut f = zip.by_index(i).map_err(|e| e.to_string())?;
                let Some(name) = f.enclosed_name() else { continue };
                if f.is_dir() {
                    let mut h = tar::Header::new_gnu();
                    h.set_entry_type(tar::EntryType::Directory);
                    h.set_mode(0o755);
                    h.set_size(0);
                    tar.append_data(&mut h, &name, std::io::empty()).map_err(|e| e.to_string())?;
                    continue;
                }
                let mut data = Vec::with_capacity(f.size() as usize);
                f.read_to_end(&mut data).map_err(|e| e.to_string())?;
                let mut h = tar::Header::new_gnu();
                h.set_size(data.len() as u64);
                h.set_mode(f.unix_mode().unwrap_or(0o644));
                h.set_mtime(0);
                tar.append_data(&mut h, &name, data.as_slice()).map_err(|e| e.to_string())?;
            }
            tar.into_inner().map_err(|e| e.to_string())?.finish().map_err(|e| e.to_string())?;
        } else {
            let gz = flate2::read::GzDecoder::new(std::fs::File::open(input).map_err(|e| e.to_string())?);
            let mut tar = tar::Archive::new(gz);
            let mut zw = zip::ZipWriter::new(std::fs::File::create(&tmp).map_err(|e| e.to_string())?);
            for entry in tar.entries().map_err(|e| format!("TAR.GZ no válido: {e}"))? {
                let mut entry = entry.map_err(|e| e.to_string())?;
                let path = entry.path().map_err(|e| e.to_string())?.to_string_lossy().replace('\\', "/");
                if path.split('/').any(|p| p == "..") || path.starts_with('/') {
                    continue;
                }
                let mode = entry.header().mode().unwrap_or(0o644);
                let opts = zip::write::SimpleFileOptions::default()
                    .compression_method(zip::CompressionMethod::Deflated)
                    .unix_permissions(mode);
                match entry.header().entry_type() {
                    tar::EntryType::Directory => {
                        zw.add_directory(path.trim_end_matches('/'), opts).map_err(|e| e.to_string())?;
                    }
                    tar::EntryType::Regular => {
                        zw.start_file(path, opts).map_err(|e| e.to_string())?;
                        std::io::copy(&mut entry, &mut zw).map_err(|e| e.to_string())?;
                    }
                    _ => {}
                }
            }
            zw.finish().map_err(|e| e.to_string())?;
        }
        std::fs::rename(&tmp, output).map_err(|e| format!("No se pudo guardar {}: {e}", output.display()))
    })();
    if res.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    res
}

// ══════════════════════════════════════════════════════
//  Datos propios: XML, INI, contactos, calendarios, hojas y subtítulos
// ══════════════════════════════════════════════════════

fn read_text(path: &Path) -> R<String> {
    let bytes = std::fs::read(path).map_err(|e| format!("No se pudo leer {}: {e}", path.display()))?;
    // Los archivos antiguos de Windows suelen venir en Latin-1.
    let text = String::from_utf8(bytes).unwrap_or_else(|e| e.into_bytes().iter().map(|&b| b as char).collect());
    Ok(text.trim_start_matches('\u{feff}').to_string())
}

fn add_child(map: &mut serde_json::Map<String, Value>, key: String, v: Value) {
    match map.get_mut(&key) {
        None => {
            map.insert(key, v);
        }
        Some(Value::Array(a)) => a.push(v),
        Some(old) => {
            let first = old.take();
            *old = Value::Array(vec![first, v]);
        }
    }
}

/// XML -> JSON: los atributos llevan "@", el texto suelto va en "#text".
fn xml_to_value(text: &str) -> R<Value> {
    use quick_xml::events::{BytesStart, Event};
    let mut reader = quick_xml::Reader::from_str(text);
    let bad = |e: String| format!("XML no válido: {e}");
    let start = |e: &BytesStart| -> R<(String, serde_json::Map<String, Value>)> {
        let name = e.name().as_ref().to_string();
        let mut map = serde_json::Map::new();
        for a in e.attributes() {
            let a = a.map_err(|e| bad(e.to_string()))?;
            let key = format!("@{}", a.key.as_ref());
            let value = a.normalized_value(quick_xml::XmlVersion::Implicit1_0).map_err(|e| bad(e.to_string()))?.to_string();
            map.insert(key, infer_scalar(&value));
        }
        Ok((name, map))
    };
    let finish = |map: serde_json::Map<String, Value>, text: String| -> Value {
        let text = text.trim();
        if map.is_empty() {
            return infer_scalar(text);
        }
        let mut map = map;
        if !text.is_empty() {
            map.insert("#text".into(), infer_scalar(text));
        }
        Value::Object(map)
    };
    let mut stack: Vec<(String, serde_json::Map<String, Value>, String)> =
        vec![(String::new(), serde_json::Map::new(), String::new())];
    loop {
        match reader.read_event().map_err(|e| bad(e.to_string()))? {
            Event::Start(e) => {
                if stack.len() > 200 {
                    return Err(bad("demasiados niveles".into()));
                }
                let (name, map) = start(&e)?;
                stack.push((name, map, String::new()));
            }
            Event::Empty(e) => {
                let (name, map) = start(&e)?;
                if let Some(top) = stack.last_mut() {
                    add_child(&mut top.1, name, finish(map, String::new()));
                }
            }
            Event::End(_) => {
                let Some((name, map, text)) = stack.pop() else { break };
                match stack.last_mut() {
                    Some(top) => add_child(&mut top.1, name, finish(map, text)),
                    None => return Err(bad("etiquetas sin pareja".into())),
                }
            }
            Event::Text(t) => {
                if let Some(top) = stack.last_mut() {
                    top.2.push_str(&t.xml10_content());
                }
            }
            Event::CData(t) => {
                if let Some(top) = stack.last_mut() {
                    top.2.push_str(&t.xml10_content());
                }
            }
            Event::GeneralRef(r) => {
                let name = r.xml10_content();
                let ch = match name.strip_prefix('#') {
                    Some(n) => {
                        let code = match n.strip_prefix('x') {
                            Some(h) => u32::from_str_radix(h, 16).ok(),
                            None => n.parse().ok(),
                        };
                        code.and_then(char::from_u32).map(String::from)
                    }
                    None => quick_xml::escape::resolve_predefined_entity(&name).map(String::from),
                };
                if let (Some(top), Some(ch)) = (stack.last_mut(), ch) {
                    top.2.push_str(&ch);
                }
            }
            Event::Eof => break,
            _ => {}
        }
    }
    match stack.pop() {
        Some((_, map, _)) if stack.is_empty() && !map.is_empty() => Ok(Value::Object(map)),
        _ => Err(bad("el documento está incompleto".into())),
    }
}

fn xml_name(key: &str) -> String {
    let mut s: String = key.chars().map(|c| if c.is_alphanumeric() || "_-.:".contains(c) { c } else { '_' }).collect();
    if !s.starts_with(|c: char| c.is_alphabetic() || c == '_') {
        s.insert(0, '_');
    }
    s
}

fn xml_escape(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;")
}

fn write_xml(out: &mut String, name: &str, v: &Value, depth: usize) {
    let pad = "  ".repeat(depth);
    let name = xml_name(name);
    match v {
        Value::Array(a) => {
            for x in a {
                write_xml(out, &name, x, depth);
            }
        }
        Value::Object(m) => {
            out.push_str(&format!("{pad}<{name}"));
            for (k, x) in m.iter().filter(|(k, _)| k.starts_with('@')) {
                out.push_str(&format!(" {}=\"{}\"", xml_name(&k[1..]), xml_escape(&cell_text(x))));
            }
            let children: Vec<_> = m.iter().filter(|(k, _)| !k.starts_with('@') && *k != "#text").collect();
            let text = m.get("#text").map(cell_text).unwrap_or_default();
            if children.is_empty() {
                out.push_str(&format!(">{}</{name}>\n", xml_escape(&text)));
                return;
            }
            out.push_str(">\n");
            if !text.is_empty() {
                out.push_str(&format!("{pad}  {}\n", xml_escape(&text)));
            }
            for (k, x) in children {
                write_xml(out, k, x, depth + 1);
            }
            out.push_str(&format!("{pad}</{name}>\n"));
        }
        Value::Null => out.push_str(&format!("{pad}<{name}/>\n")),
        other => out.push_str(&format!("{pad}<{name}>{}</{name}>\n", xml_escape(&cell_text(other)))),
    }
}

fn value_to_xml(v: &Value) -> String {
    let mut out = String::from("<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n");
    match v {
        // Una sola clave que no es una lista ya es la raíz.
        Value::Object(m) if m.len() == 1 && !m.values().next().is_some_and(Value::is_array) => {
            let (k, x) = m.iter().next().expect("una clave");
            write_xml(&mut out, k, x, 0);
        }
        Value::Array(_) => write_xml(&mut out, "root", &serde_json::json!({ "item": v }), 0),
        other => write_xml(&mut out, "root", other, 0),
    }
    out
}

fn ini_to_value(text: &str) -> Value {
    let mut root = serde_json::Map::new();
    let mut section: Option<String> = None;
    for line in text.lines().map(str::trim) {
        if line.is_empty() || line.starts_with(';') || line.starts_with('#') {
            continue;
        }
        if let Some(name) = line.strip_prefix('[').and_then(|l| l.strip_suffix(']')) {
            section = Some(name.to_string());
            root.entry(name.to_string()).or_insert_with(|| Value::Object(Default::default()));
            continue;
        }
        let Some((k, v)) = line.split_once('=') else { continue };
        let v = v.trim().trim_matches('"');
        let target = match &section {
            Some(s) => root.get_mut(s).and_then(Value::as_object_mut),
            None => Some(&mut root),
        };
        if let Some(t) = target {
            t.insert(k.trim().to_string(), infer_scalar(v));
        }
    }
    Value::Object(root)
}

fn value_to_ini(v: &Value) -> R<String> {
    let Value::Object(m) = v else { return Err("Para pasar a INI el archivo debe ser un objeto con claves".into()) };
    let line = |k: &str, v: &Value| format!("{k}={}\n", cell_text(v).replace('\n', "\\n"));
    let mut top = String::new();
    let mut sections = String::new();
    for (k, v) in m {
        match v {
            Value::Object(inner) => {
                sections.push_str(&format!("\n[{k}]\n"));
                for (k, v) in inner {
                    sections.push_str(&line(k, v));
                }
            }
            other => top.push_str(&line(k, other)),
        }
    }
    Ok(format!("{top}{sections}").trim_start().to_string())
}

/// Las líneas de vCard / iCalendar pueden venir partidas con un espacio.
fn unfold(text: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for line in text.lines() {
        match line.strip_prefix(' ').or_else(|| line.strip_prefix('\t')) {
            Some(rest) if !out.is_empty() => out.last_mut().expect("hay línea").push_str(rest),
            _ => out.push(line.trim_end().to_string()),
        }
    }
    out
}

/// Cada bloque BEGIN:kind … END:kind como un registro.
fn cards(text: &str, kind: &str) -> Value {
    let mut out = Vec::new();
    let mut current: Option<serde_json::Map<String, Value>> = None;
    for line in unfold(text) {
        let Some((key, value)) = line.split_once(':') else { continue };
        let key = key.split(';').next().unwrap_or(key).rsplit('.').next().unwrap_or(key).to_uppercase();
        if key == "BEGIN" && value.eq_ignore_ascii_case(kind) {
            current = Some(Default::default());
        } else if key == "END" && value.eq_ignore_ascii_case(kind) {
            if let Some(m) = current.take() {
                out.push(Value::Object(m));
            }
        } else if let Some(m) = current.as_mut() {
            if matches!(key.as_str(), "VERSION" | "BEGIN" | "END" | "PHOTO" | "PRODID") {
                continue;
            }
            let value = value.replace("\\n", "\n").replace("\\,", ",").replace("\\;", ";");
            let value = if key == "N" || key == "ADR" {
                value.split(';').filter(|s| !s.is_empty()).collect::<Vec<_>>().join(" ")
            } else {
                value
            };
            let name = match key.as_str() {
                "FN" => "name", "N" => "full_name", "TEL" => "phone", "EMAIL" => "email", "ORG" => "organization",
                "TITLE" => "title", "ADR" => "address", "BDAY" => "birthday", "NOTE" => "note", "URL" => "url",
                "SUMMARY" => "summary", "DTSTART" => "start", "DTEND" => "end", "LOCATION" => "location",
                "DESCRIPTION" => "description", "UID" => "uid",
                other => other,
            }
            .to_string();
            match m.get_mut(&name) {
                // Varios teléfonos o correos en la misma celda.
                Some(Value::String(s)) => {
                    s.push_str("; ");
                    s.push_str(&value);
                }
                _ => {
                    m.insert(name, Value::String(value));
                }
            }
        }
    }
    Value::Array(out)
}

fn csv_to_vcf(v: &Value) -> R<String> {
    let (head, body) = to_table(v)?;
    let find = |names: &[&str]| head.iter().position(|h| names.iter().any(|n| h.trim().to_lowercase() == *n));
    let name = find(&["name", "nombre", "full name", "full_name", "fn", "nombre completo"])
        .ok_or("Se necesita una columna de nombre (nombre o name)")?;
    let fields = [
        ("TEL", find(&["phone", "telefono", "teléfono", "tel", "celular", "mobile"])),
        ("EMAIL", find(&["email", "correo", "e-mail", "mail"])),
        ("ORG", find(&["organization", "empresa", "organizacion", "organización", "company"])),
        ("TITLE", find(&["title", "cargo"])),
        ("NOTE", find(&["note", "nota", "notas"])),
    ];
    let esc = |s: &str| s.replace('\\', "\\\\").replace('\n', "\\n").replace(',', "\\,").replace(';', "\\;");
    let mut out = String::new();
    for row in body {
        let cell = |i: usize| row.get(i).map(|s| s.trim()).unwrap_or("");
        if cell(name).is_empty() {
            continue;
        }
        out.push_str(&format!("BEGIN:VCARD\r\nVERSION:3.0\r\nFN:{}\r\nN:{};;;;\r\n", esc(cell(name)), esc(cell(name))));
        for (key, col) in fields {
            for value in col.map(cell).unwrap_or("").split("; ").filter(|s| !s.is_empty()) {
                out.push_str(&format!("{key}:{}\r\n", esc(value)));
            }
        }
        out.push_str("END:VCARD\r\n");
    }
    Ok(out)
}

fn convert_data(input: &Path, output: &Path, from: &str, to: &str) -> R<()> {
    let value = match from {
        "xml" => xml_to_value(&read_text(input)?)?,
        "ini" => ini_to_value(&read_text(input)?),
        "vcf" => cards(&read_text(input)?, "VCARD"),
        "ics" => cards(&read_text(input)?, "VEVENT"),
        other => read_data(input, other)?,
    };
    let text = write_value(&value, to)?;
    write_atomic(output, text.as_bytes())
}

/// Una lista de registros escondida bajo una o varias claves (XML, TOML).
fn unwrap_list(v: &Value) -> &Value {
    match v {
        Value::Object(m) if m.len() == 1 => match m.values().next() {
            Some(inner @ (Value::Array(_) | Value::Object(_))) => unwrap_list(inner),
            _ => v,
        },
        _ => v,
    }
}

fn write_value(value: &Value, to: &str) -> R<String> {
    Ok(match to {
        "json" => serde_json::to_string_pretty(value).map_err(|e| e.to_string())?,
        "yaml" => serde_yaml_ng::to_string(value).map_err(|e| e.to_string())?,
        "toml" => {
            let mut v = value.clone();
            strip_nulls(&mut v);
            // TOML exige un objeto en la raíz.
            let v = if v.is_object() { v } else { serde_json::json!({ "items": v }) };
            toml::to_string_pretty(&v).map_err(|e| format!("No se pudo escribir TOML: {e}"))?
        }
        "xml" => value_to_xml(value),
        "ini" => value_to_ini(value)?,
        "vcf" => csv_to_vcf(value)?,
        "csv" | "tsv" => {
            let (head, body) = to_table(unwrap_list(value))?;
            let delim = if to == "tsv" { b'\t' } else { b',' };
            let mut w = csv::WriterBuilder::new().delimiter(delim).from_writer(Vec::new());
            w.write_record(&head).map_err(|e| e.to_string())?;
            for r in body {
                w.write_record(&r).map_err(|e| e.to_string())?;
            }
            String::from_utf8(w.into_inner().map_err(|e| e.to_string())?).map_err(|e| e.to_string())?
        }
        other => return Err(format!("No se puede escribir {other}")),
    })
}

fn sheet_cell(d: &calamine::Data) -> Value {
    use calamine::Data;
    match d {
        Data::Empty => Value::String(String::new()),
        Data::Int(i) => Value::from(*i),
        Data::Float(f) if f.fract() == 0.0 && f.abs() < 9e15 => Value::from(*f as i64),
        Data::Float(f) => serde_json::Number::from_f64(*f).map(Value::Number).unwrap_or(Value::Null),
        Data::Bool(b) => Value::Bool(*b),
        Data::DateTime(t) => {
            let (y, mo, d, h, mi, s, _) = t.to_ymd_hms_milli();
            Value::String(if h == 0 && mi == 0 && s == 0 {
                format!("{y:04}-{mo:02}-{d:02}")
            } else {
                format!("{y:04}-{mo:02}-{d:02} {h:02}:{mi:02}:{s:02}")
            })
        }
        other => Value::String(other.to_string()),
    }
}

/// Hojas de cálculo: se leen sin LibreOffice. A CSV pasa la primera hoja; a JSON
/// todas, si hay más de una.
fn convert_sheet(input: &Path, output: &Path, from: &str, to: &str) -> R<()> {
    use calamine::{open_workbook_auto, Reader};
    if to == "xlsx" {
        let value = read_data(input, from)?;
        let (head, body) = to_table(unwrap_list(&value))?;
        let mut book = rust_xlsxwriter::Workbook::new();
        let sheet = book.add_worksheet();
        let bold = rust_xlsxwriter::Format::new().set_bold();
        let err = |e: rust_xlsxwriter::XlsxError| format!("No se pudo crear la hoja: {e}");
        for (c, h) in head.iter().enumerate() {
            sheet.write_string_with_format(0, c as u16, h, &bold).map_err(err)?;
        }
        for (r, row) in body.iter().enumerate() {
            for (c, v) in row.iter().enumerate() {
                let (r, c) = (r as u32 + 1, c as u16);
                match infer_scalar(v) {
                    Value::Number(n) => sheet.write_number(r, c, n.as_f64().unwrap_or(0.0)).map_err(err)?,
                    Value::Bool(b) => sheet.write_boolean(r, c, b).map_err(err)?,
                    _ => sheet.write_string(r, c, v).map_err(err)?,
                };
            }
        }
        sheet.autofit();
        let bytes = book.save_to_buffer().map_err(err)?;
        return write_atomic(output, &bytes);
    }
    let mut book = open_workbook_auto(input).map_err(|e| format!("No se pudo abrir la hoja de cálculo: {e}"))?;
    let names = book.sheet_names();
    let mut sheets: Vec<(String, Value)> = Vec::new();
    for name in names {
        let range = book.worksheet_range(&name).map_err(|e| format!("No se pudo leer la hoja «{name}»: {e}"))?;
        let mut rows = range.rows();
        let Some(first) = rows.next() else { continue };
        let head: Vec<String> = first
            .iter()
            .enumerate()
            .map(|(i, c)| {
                let t = cell_text(&sheet_cell(c));
                if t.is_empty() { format!("columna{}", i + 1) } else { t }
            })
            .collect();
        let list: Vec<Value> = rows
            .map(|r| Value::Object(head.iter().cloned().zip(r.iter().map(sheet_cell)).collect()))
            .collect();
        // Sin filas de datos, el encabezado igual se conserva.
        let value = if list.is_empty() { serde_json::json!([head]) } else { Value::Array(list) };
        sheets.push((name, value));
    }
    if sheets.is_empty() {
        return Err("La hoja de cálculo está vacía".into());
    }
    let value = if to == "json" && sheets.len() > 1 {
        Value::Object(sheets.into_iter().collect())
    } else {
        sheets.remove(0).1
    };
    write_atomic(output, write_value(&value, to)?.as_bytes())
}

fn convert_subtitle(input: &Path, output: &Path, to: &str) -> R<()> {
    let text = read_text(input)?.replace("\r\n", "\n");
    let mut cues: Vec<(String, String, String)> = Vec::new();
    for block in text.split("\n\n") {
        let mut lines = block.lines().skip_while(|l| !l.contains("-->"));
        let Some(timing) = lines.next() else { continue };
        let Some((a, b)) = timing.split_once("-->") else { continue };
        let time = |s: &str| {
            let t = s.split_whitespace().next().unwrap_or("").replace(',', ".");
            if t.matches(':').count() == 1 { format!("00:{t}") } else { t }
        };
        let body = lines.collect::<Vec<_>>().join("\n").trim().to_string();
        if !body.is_empty() {
            cues.push((time(a), time(b), body));
        }
    }
    if cues.is_empty() {
        return Err("No se encontraron subtítulos en el archivo".into());
    }
    let out = match to {
        "vtt" => {
            let list: String = cues.iter().map(|(a, b, t)| format!("{a} --> {b}\n{t}\n\n")).collect();
            format!("WEBVTT\n\n{list}")
        }
        "srt" => cues
            .iter()
            .enumerate()
            .map(|(i, (a, b, t))| format!("{}\n{} --> {}\n{t}\n\n", i + 1, a.replace('.', ","), b.replace('.', ",")))
            .collect(),
        _ => cues.iter().map(|c| format!("{}\n", c.2)).collect(),
    };
    write_atomic(output, out.as_bytes())
}

// ══════════════════════════════════════════════════════
//  Programas externos
// ══════════════════════════════════════════════════════

fn tool<'a>(ctx: &'a Ctx, id: &str, name: &str) -> R<&'a PathBuf> {
    ctx.av.paths.get(id).ok_or_else(|| format!("{name} no está instalado"))
}

fn labelled(name: &str, res: R<()>) -> R<()> {
    res.map_err(|e| if e == "Cancelado" { e } else { format!("{name}: {e}") })
}

/// Crea una carpeta que solo puede leer quien ejecuta la app.
fn private_dir(d: &Path) -> R<()> {
    std::fs::create_dir_all(d).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(d, std::fs::Permissions::from_mode(0o700));
    }
    Ok(())
}

/// Una carpeta de trabajo privada dentro de la temporal.
fn workdir(tmp: &Path, name: &str) -> R<PathBuf> {
    private_dir(tmp)?;
    let d = tmp.join(name);
    let _ = std::fs::remove_dir_all(&d);
    private_dir(&d)?;
    Ok(d)
}

/// Copia (o enlaza) la entrada con un nombre sencillo, para que ningún programa
/// interprete caracteres especiales del nombre original.
fn staged(tmp: &Path, input: &Path, ext: &str) -> R<PathBuf> {
    let d = workdir(tmp, "entrada")?;
    let to = d.join(format!("in.{ext}"));
    std::fs::hard_link(input, &to)
        .or_else(|_| std::fs::copy(input, &to).map(|_| ()))
        .map_err(|e| format!("No se pudo leer {}: {e}", input.display()))?;
    Ok(to)
}

fn probe_duration(ffmpeg: &Path, input: &Path) -> Option<f64> {
    let dir = ffmpeg.parent()?;
    let probe = dir.join(format!("ffprobe{}", std::env::consts::EXE_SUFFIX));
    let probe = if probe.is_file() { probe } else { PathBuf::from("ffprobe") };
    let mut cmd = crate::hostenv::std_command(probe);
    cmd.args(["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0"]).arg(input);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let out = cmd.stdin(Stdio::null()).stderr(Stdio::null()).output().ok()?;
    String::from_utf8_lossy(&out.stdout).trim().parse::<f64>().ok().filter(|d| *d > 0.0)
}

fn ffmpeg_codec_args(to: &str, from: &str, o: &ConvertOptions) -> Vec<String> {
    let kbps = format!("{}k", o.audio_kbps.unwrap_or(192).clamp(32, 512));
    let crf = match o.video_quality.as_deref() {
        Some("alta") => "19",
        Some("baja") => "30",
        _ => "23",
    };
    let q = match o.video_quality.as_deref() {
        Some("alta") => "3",
        Some("baja") => "9",
        _ => "5",
    };
    let silent = matches!(from, "gif" | "apng");
    let mut a: Vec<&str> = Vec::new();
    // El alto máximo solo reduce; ampliar se pide aparte. Los lados deben ser pares.
    let height = o.max_height.filter(|h| *h >= 120);
    let scale = match (o.factor(), height) {
        (Some(f), _) => format!("scale=trunc(iw*{f}/2)*2:trunc(ih*{f}/2)*2:flags=lanczos,unsharp=5:5:0.6:5:5:0"),
        (None, Some(h)) => format!("scale=-2:'min({h},trunc(ih/2)*2)'"),
        (None, None) => "scale=trunc(iw/2)*2:trunc(ih/2)*2".to_string(),
    };
    let animated = format!("fps=12,scale='min({},iw)':-1:flags=lanczos", height.map(|h| h * 16 / 9).unwrap_or(640));
    let gif = format!("{animated},split[s0][s1];[s0]palettegen[p];[s1][p]paletteuse");
    let video = matches!(family(to), "video");
    if family(to) == "audio" {
        a.extend(["-vn", "-map_metadata", "0"]);
        match to {
            "mp3" => a.extend(["-c:a", "libmp3lame", "-b:a", &kbps]),
            "wav" | "caf" => a.extend(["-c:a", "pcm_s16le"]),
            "flac" | "mka" => a.extend(["-c:a", "flac"]),
            "ogg" => a.extend(["-c:a", "libvorbis", "-q:a", "5"]),
            "opus" => a.extend(["-c:a", "libopus", "-b:a", &kbps]),
            "m4a" => a.extend(["-c:a", "aac", "-b:a", &kbps]),
            "m4b" => a.extend(["-c:a", "aac", "-b:a", &kbps, "-f", "mp4"]),
            "aac" => a.extend(["-c:a", "aac", "-b:a", &kbps, "-f", "adts"]),
            "wma" => a.extend(["-c:a", "wmav2", "-b:a", &kbps]),
            "aiff" | "au" => a.extend(["-c:a", "pcm_s16be"]),
            "ac3" => a.extend(["-c:a", "ac3", "-b:a", &kbps]),
            "mp2" => a.extend(["-c:a", "mp2", "-b:a", &kbps]),
            "wv" => a.extend(["-c:a", "wavpack"]),
            "tta" => a.extend(["-c:a", "tta"]),
            _ => {}
        }
    } else if video {
        match to {
            "mp4" | "mov" | "mkv" | "m4v" | "ts" | "flv" | "3gp" => {
                a.extend(["-c:v", "libx264", "-preset", "veryfast", "-crf", crf, "-pix_fmt", "yuv420p", "-vf", &scale]);
                if silent {
                    a.push("-an");
                } else {
                    a.extend(["-c:a", "aac", "-b:a", "160k"]);
                }
                if matches!(to, "mp4" | "mov" | "m4v" | "3gp") {
                    a.extend(["-movflags", "+faststart"]);
                }
                if to == "3gp" {
                    a.extend(["-profile:v", "baseline"]);
                }
                if to == "m4v" {
                    a.extend(["-f", "mp4"]);
                }
            }
            "webm" => {
                a.extend(["-c:v", "libvpx-vp9", "-b:v", "0", "-crf", "32", "-row-mt", "1", "-deadline", "good", "-cpu-used", "4", "-pix_fmt", "yuv420p", "-vf", &scale]);
                if silent {
                    a.push("-an");
                } else {
                    a.extend(["-c:a", "libopus", "-b:a", "128k"]);
                }
            }
            "avi" => a.extend(["-c:v", "mpeg4", "-q:v", q, "-vf", &scale, "-c:a", "libmp3lame", "-b:a", "160k"]),
            "wmv" => a.extend(["-c:v", "wmv2", "-q:v", q, "-vf", &scale, "-c:a", "wmav2", "-b:a", "160k"]),
            "ogv" => a.extend(["-c:v", "libtheora", "-q:v", "7", "-vf", &scale, "-c:a", "libvorbis", "-q:a", "5"]),
            "mpg" => a.extend(["-c:v", "mpeg2video", "-q:v", q, "-vf", &scale, "-c:a", "mp2", "-b:a", "192k"]),
            _ => {}
        }
    } else {
        match to {
            "gif" => a.extend(["-an", "-vf", &gif, "-loop", "0"]),
            "webp" => a.extend(["-an", "-vf", &animated, "-c:v", "libwebp", "-quality", "75", "-loop", "0"]),
            "apng" => a.extend(["-an", "-vf", &animated, "-plays", "0", "-f", "apng"]),
            "srt" if family(from) == "video" => a.extend(["-map", "0:s:0"]),
            _ => {}
        }
    }
    a.into_iter().map(String::from).collect()
}

fn run_ffmpeg(ctx: &Ctx, input: &Path, output: &Path, from: &str, to: &str, frac: &dyn Fn(f32)) -> R<()> {
    let ffmpeg = tool(ctx, "ffmpeg", "FFmpeg")?;
    let duration = probe_duration(ffmpeg, input);
    let mut cmd = crate::hostenv::std_command(ffmpeg);
    cmd.args(["-y", "-hide_banner", "-loglevel", "error", "-nostdin", "-progress", "pipe:1", "-nostats", "-i"])
        .arg(input)
        .args(ffmpeg_codec_args(to, from, ctx.opts))
        .arg(output);
    let mut last = Instant::now() - Duration::from_secs(1);
    let res = run_cmd(ctx.job, cmd, |line| {
        let us = line
            .strip_prefix("out_time_us=")
            .or_else(|| line.strip_prefix("out_time_ms="))
            .and_then(|v| v.trim().parse::<f64>().ok());
        if let (Some(us), Some(d)) = (us, duration) {
            if last.elapsed() > Duration::from_millis(200) {
                last = Instant::now();
                frac(((us / 1_000_000.0) / d).clamp(0.0, 1.0) as f32);
            }
        }
    });
    labelled("FFmpeg", res)
}

fn run_magick(ctx: &Ctx, input: &Path, output: &Path, from: &str, to: &str, tmp: &Path) -> R<()> {
    let magick = tool(ctx, "magick", "ImageMagick")?;
    let src = staged(tmp, input, from)?;
    // El prefijo "formato:" fija el lector: no se adivina por el contenido.
    let mut first = format!("{}:{}", magick_name(from), src.to_string_lossy());
    // En formatos por capas o páginas se toma la imagen compuesta.
    let animated_ok = matches!(from, "gif" | "apng" | "webp") && matches!(to, "gif" | "webp" | "apng");
    if !animated_ok && matches!(from, "psd" | "psb" | "gif" | "tiff" | "ico" | "apng" | "webp" | "heic" | "avif") {
        first.push_str("[0]");
    }
    let mut cmd = crate::hostenv::std_command(magick);
    cmd.arg(first);
    if from == "xcf" {
        cmd.args(["-background", "none", "-flatten"]);
    }
    cmd.arg("-auto-orient");
    if let Some(m) = ctx.opts.max_side.filter(|m| *m >= 16) {
        cmd.arg("-resize").arg(format!("{m}x{m}>"));
    }
    if to == "ico" {
        cmd.args(["-resize", "256x256>"]);
    }
    if matches!(to, "jpg" | "bmp" | "pdf") {
        cmd.args(["-background", "white", "-flatten"]);
    }
    if matches!(to, "jpg" | "webp" | "avif" | "heic" | "jxl" | "jp2") {
        cmd.arg("-quality").arg(ctx.opts.quality.unwrap_or(85).clamp(1, 100).to_string());
    }
    let out = workdir(tmp, "salida")?.join(format!("out.{to}"));
    cmd.arg(format!("{}:{}", magick_name(to), out.to_string_lossy()));
    labelled("ImageMagick", run_cmd(ctx.job, cmd, |_| {}))?;
    move_file(&out, output)
}

fn move_file(from: &Path, to: &Path) -> R<()> {
    std::fs::rename(from, to)
        .or_else(|_| std::fs::copy(from, to).map(|_| ()))
        .map_err(|e| format!("No se pudo guardar {}: {e}", to.display()))
}

fn run_ghostscript(ctx: &Ctx, input: &Path, output: &Path, from: &str, to: &str) -> R<()> {
    let gs = tool(ctx, "ghostscript", "Ghostscript")?;
    let mut cmd = crate::hostenv::std_command(gs);
    cmd.args(["-dNOPAUSE", "-dBATCH", "-dSAFER", "-dQUIET"]);
    match to {
        "pdf" => cmd.arg("-sDEVICE=pdfwrite"),
        "ps" => cmd.arg("-sDEVICE=ps2write"),
        "png" => cmd.arg("-sDEVICE=png16m"),
        _ => cmd.arg("-sDEVICE=jpeg").arg(format!("-dJPEGQ={}", ctx.opts.quality.unwrap_or(88))),
    };
    if matches!(to, "png" | "jpg") {
        cmd.arg(format!("-r{}", ctx.opts.dpi.unwrap_or(150.0).clamp(36.0, 600.0)));
        cmd.args(["-dFirstPage=1", "-dLastPage=1", "-dTextAlphaBits=4", "-dGraphicsAlphaBits=4"]);
    }
    if from == "eps" {
        cmd.arg("-dEPSCrop");
    }
    cmd.arg("-o").arg(output).arg(input);
    labelled("Ghostscript", run_cmd(ctx.job, cmd, |_| {}))
}

/// Quita los enlaces simbólicos: al volver a comprimir, seguirlos metería en el
/// resultado archivos del equipo que no venían en el original.
fn drop_links(dir: &Path) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for e in entries.flatten() {
        let Ok(kind) = e.file_type() else { continue };
        if kind.is_symlink() {
            let _ = std::fs::remove_file(e.path()).or_else(|_| std::fs::remove_dir(e.path()));
        } else if kind.is_dir() {
            drop_links(&e.path());
        }
    }
}

fn run_7z(ctx: &Ctx, input: &Path, output: &Path, from: &str, to: &str, tmp: &Path) -> R<()> {
    let seven = tool(ctx, "sevenzip", "7-Zip")?;
    let run = |args: &[&str], cwd: Option<&Path>| -> R<()> {
        let mut cmd = crate::hostenv::std_command(seven);
        // "-p" con algo evita que se quede esperando una contraseña.
        cmd.args(args);
        if let Some(c) = cwd {
            cmd.current_dir(c);
        }
        labelled("7-Zip", run_cmd(ctx.job, cmd, |_| {}))
    };
    let src = input.to_string_lossy().to_string();
    let dir = workdir(tmp, "contenido")?;
    let out_flag = format!("-o{}", dir.to_string_lossy());
    run(&["x", "-y", "-bd", "-psin-clave", &out_flag, &src], None)?;
    // Un .tar.gz (o .bz2, .xz) primero se abre a .tar.
    if from.starts_with("tar.") {
        let inner = std::fs::read_dir(&dir).map_err(|e| e.to_string())?.flatten().map(|e| e.path()).find(|p| p.is_file());
        if let Some(tar) = inner {
            let kept = tmp.join("interno.tar");
            move_file(&tar, &kept)?;
            run(&["x", "-y", "-bd", "-ttar", &out_flag, &kept.to_string_lossy()], None)?;
            let _ = std::fs::remove_file(kept);
        }
    }
    drop_links(&dir);
    let packed = workdir(tmp, "salida")?;
    let result = packed.join(format!("out.{to}"));
    let result_s = result.to_string_lossy().to_string();
    match to {
        "zip" => run(&["a", "-y", "-bd", "-tzip", &result_s, "."], Some(&dir))?,
        "7z" => run(&["a", "-y", "-bd", "-t7z", &result_s, "."], Some(&dir))?,
        "tar" => run(&["a", "-y", "-bd", "-ttar", &result_s, "."], Some(&dir))?,
        _ => {
            let tar = packed.join("out.tar").to_string_lossy().to_string();
            run(&["a", "-y", "-bd", "-ttar", &tar, "."], Some(&dir))?;
            let kind = match to {
                "tar.gz" => "-tgzip",
                "tar.bz2" => "-tbzip2",
                _ => "-txz",
            };
            run(&["a", "-y", "-bd", kind, &result_s, &tar], None)?;
        }
    }
    move_file(&result, output)
}

fn run_assimp(ctx: &Ctx, input: &Path, output: &Path, to: &str) -> R<()> {
    let assimp = tool(ctx, "assimp", "Assimp")?;
    let mut cmd = crate::hostenv::std_command(assimp);
    cmd.arg("export").arg(input).arg(output);
    match to {
        "gltf" => {
            cmd.arg("-fgltf2");
        }
        "glb" => {
            cmd.arg("-fglb2");
        }
        _ => {}
    }
    labelled("Assimp", run_cmd(ctx.job, cmd, |_| {}))
}

fn run_calibre(ctx: &Ctx, input: &Path, output: &Path) -> R<()> {
    let calibre = tool(ctx, "calibre", "Calibre")?;
    let mut cmd = crate::hostenv::std_command(calibre);
    cmd.arg(input).arg(output);
    labelled("Calibre", run_cmd(ctx.job, cmd, |_| {}))
}

fn pandoc_format(ext: &str, writing: bool) -> &str {
    match ext {
        "md" => if writing { "gfm" } else { "markdown" },
        "tex" => "latex",
        "txt" => if writing { "plain" } else { "markdown" },
        "typ" => "typst",
        "wiki" => "mediawiki",
        "dbk" => "docbook",
        "adoc" => "asciidoc",
        other => other,
    }
}

fn run_pandoc(ctx: &Ctx, input: &Path, output: &Path, from: &str, to: &str) -> R<()> {
    let pandoc = tool(ctx, "pandoc", "Pandoc")?;
    let mut cmd = crate::hostenv::std_command(pandoc);
    cmd.arg("-f").arg(pandoc_format(from, false)).arg("-t").arg(pandoc_format(to, true));
    if matches!(to, "html" | "tex" | "typ" | "man" | "adoc") {
        cmd.arg("--standalone");
    }
    if matches!(to, "html" | "epub") {
        cmd.arg("--metadata").arg(format!("title={}", stem_of(input)));
    }
    cmd.arg("-o").arg(output).arg(input);
    labelled("Pandoc", run_cmd(ctx.job, cmd, |_| {}))
}

fn run_office(ctx: &Ctx, input: &Path, output: &Path, to: &str, tmp_root: &Path) -> R<()> {
    let soffice = tool(ctx, "office", "LibreOffice")?;
    // Carpeta de trabajo y perfil propios: así no choca con un LibreOffice abierto.
    let work = workdir(tmp_root, "office")?;
    let profile = work.join("perfil");
    let outdir = work.join("salida");
    std::fs::create_dir_all(&outdir).map_err(|e| e.to_string())?;
    let path = profile.to_string_lossy().replace('\\', "/");
    let profile_url = format!("-env:UserInstallation=file://{}{path}", if path.starts_with('/') { "" } else { "/" });
    let filter = match to {
        "txt" => "txt:Text (encoded):UTF8",
        "csv" => "csv:Text - txt - csv (StarCalc):44,34,76",
        other => other,
    };
    let mut cmd = crate::hostenv::std_command(soffice);
    cmd.arg(profile_url)
        .args(["--headless", "--norestore", "--convert-to", filter, "--outdir"])
        .arg(&outdir)
        .arg(input);
    labelled("LibreOffice", run_cmd(ctx.job, cmd, |_| {}))?;
    let produced = outdir.join(format!("{}.{}", stem_of(input), to));
    if !produced.is_file() {
        return Err("LibreOffice no generó el archivo".into());
    }
    move_file(&produced, output)
}

// ══════════════════════════════════════════════════════
//  Ejecutar la conversión de un archivo
// ══════════════════════════════════════════════════════

fn unique_path(dir: &Path, stem: &str, ext: &str) -> PathBuf {
    free_path(dir, stem, ext, |p| !p.exists())
}

fn free_path(dir: &Path, stem: &str, ext: &str, free: impl Fn(&Path) -> bool) -> PathBuf {
    let first = dir.join(format!("{stem}.{ext}"));
    if free(&first) {
        return first;
    }
    for n in 2..10_000 {
        let p = dir.join(format!("{stem} ({n}).{ext}"));
        if free(&p) {
            return p;
        }
    }
    first
}

fn run_edge(ctx: &Ctx, e: &Edge, input: &Path, output: &Path, tmp_root: &Path, frac: &dyn Fn(f32)) -> R<()> {
    let o = ctx.opts;
    match e.engine {
        Engine::Image => convert_image(input, output, e.to, o),
        Engine::Svg => convert_svg(input, output, e.to, o),
        Engine::Pdf => {
            // Imagen -> PDF (el PDF -> imágenes se maneja aparte).
            let img = input.to_string_lossy().to_string();
            let out = output.to_string_lossy().to_string();
            crate::pdftools::images_to_pdf_sync(
                ctx.app,
                &[img],
                &out,
                &crate::pdftools::ImagesToPdfOptions { page: "auto".into(), margin: 0.0 },
            )
            .map(|_| ())
        }
        Engine::PdfText => {
            let pages = crate::pdfops::page_texts(&input.to_string_lossy(), o.pdf_password.as_deref().unwrap_or(""))?;
            if pages.iter().all(|p| p.is_empty()) {
                return Err("El PDF no tiene texto: parece un escaneo. Reconócelo primero con OCR en la herramienta PDF.".into());
            }
            write_atomic(output, crate::pdfops::text_document(&pages, e.to, &stem_of(input)).as_bytes())
        }
        Engine::Data => convert_data(input, output, e.from, e.to),
        Engine::Sheet => convert_sheet(input, output, e.from, e.to),
        Engine::Subtitle => convert_subtitle(input, output, e.to),
        Engine::Markdown => convert_markdown(input, output, e.to),
        Engine::Archive => convert_archive(input, output, e.from),
        Engine::Ffmpeg => run_ffmpeg(ctx, input, output, e.from, e.to, frac),
        Engine::Magick => run_magick(ctx, input, output, e.from, e.to, tmp_root),
        Engine::Ghostscript => run_ghostscript(ctx, input, output, e.from, e.to),
        Engine::SevenZip => run_7z(ctx, input, output, e.from, e.to, tmp_root),
        Engine::Assimp => run_assimp(ctx, input, output, e.to),
        Engine::Pandoc => run_pandoc(ctx, input, output, e.from, e.to),
        Engine::Calibre => run_calibre(ctx, input, output),
        Engine::Office => run_office(ctx, input, output, e.to, tmp_root),
    }
}

/// Lleva una imagen de cualquier formato al destino, ampliándola por el camino.
#[allow(clippy::too_many_arguments)]
fn enlarge(ctx: &Ctx, index: usize, input: &Path, output: &Path, from: &str, to: &str, edges: &[Edge], tmp: &Path) -> R<()> {
    if matches!(from, "gif" | "apng") {
        return Err("Las animaciones no se pueden ampliar sin perder el movimiento".into());
    }
    private_dir(tmp)?;
    let chain = |from: &str, to: &str, input: &Path, output: &Path| -> R<()> {
        let route = find_route(edges, from, to).ok_or_else(|| format!("No hay forma de convertir «{from}» a «{to}» con lo que hay instalado"))?;
        let mut current = input.to_path_buf();
        for (h, e) in route.iter().enumerate() {
            let out = if h + 1 == route.len() { output.to_path_buf() } else { tmp.join(format!("paso-{h}.{}", e.to)) };
            run_edge(ctx, e, &current, &out, tmp, &|_| {})?;
            current = out;
        }
        Ok(())
    };
    let img = match load_image(input) {
        Ok(img) => img,
        // RAW, HEIC, PSD y similares: primero a PNG con el programa que sepa.
        Err(e) => {
            let png = tmp.join("origen.png");
            if from == "png" {
                return Err(e);
            }
            chain(from, "png", input, &png)?;
            load_image(&png)?
        }
    };
    let ai = if ctx.opts.upscale_ai == Some(true) {
        Some(crate::engines::find(crate::upscale::ENGINE_ID).ok_or("Real-ESRGAN no está instalado")?)
    } else {
        None
    };
    let settings = crate::upscale::Settings {
        factor: ctx.opts.factor().unwrap_or(2),
        ai: ai.as_deref(),
        model: ctx.opts.upscale_model.as_deref().unwrap_or("photo"),
        strength: ctx.opts.upscale_strength.unwrap_or(80),
        guard: ctx.opts.upscale_guard.unwrap_or(true),
        keep: ctx.opts.upscale_keep.as_ref().and_then(|k| k.get(index)).map(Vec::as_slice).unwrap_or(&[]),
    };
    let big = crate::upscale::run(&img, &settings, tmp, &|cmd| run_cmd(ctx.job, cmd, |_| {}))?;
    let quality = ctx.opts.quality.unwrap_or(90);
    if matches!(to, "png" | "jpg" | "webp" | "bmp" | "tiff" | "tga" | "qoi" | "ppm" | "exr") {
        save_image(&big, output, to, quality)
    } else {
        let png = tmp.join("ampliada.png");
        save_image(&big, &png, "png", quality)?;
        chain("png", to, &png, output)
    }
}

fn convert_one(ctx: &Ctx, index: usize, count: usize, input: &str, target: &str, edges: &[Edge]) -> FileResult {
    let path = PathBuf::from(input);
    let name = path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
    let mut result = FileResult {
        input: input.to_string(),
        ok: false,
        outputs: Vec::new(),
        route: Vec::new(),
        error: None,
        cancelled: false,
    };
    let fail = |mut r: FileResult, msg: String| {
        if msg == "Cancelado" {
            r.cancelled = true;
        }
        let msg = if msg.starts_with("PASSWORD") {
            "El PDF tiene contraseña. Ábrelo en la herramienta PDF y quítasela antes.".to_string()
        } else {
            msg
        };
        r.error = Some(msg);
        r
    };
    if !path.is_file() {
        return fail(result, "El archivo no existe".into());
    }
    let from = kind_of(&path);
    let factor = ctx.opts.factor();
    let enlarge_image = factor.is_some() && family(&from) == "image" && family(target) == "image";
    let enlarge_video = factor.is_some() && family(&from) == "video" && family(target) == "video";
    if from == target && !enlarge_image && !enlarge_video {
        return fail(result, "El archivo ya está en ese formato".into());
    }
    let route = if enlarge_image {
        Some(Vec::new()) // tiene su propio camino, más abajo
    } else if from == target {
        // Mismo formato de video: solo se vuelve a codificar, más grande.
        words(VIDEO_OUT).find(|w| *w == target).map(|w| vec![Edge { from: w, to: w, engine: Engine::Ffmpeg, multi: false }])
    } else {
        find_route(edges, &from, target)
    };
    let Some(route) = route else {
        return fail(result, format!("No hay forma de convertir «{from}» a «{target}» con lo que hay instalado"));
    };
    result.route = std::iter::once(from.clone()).chain(route.iter().map(|e| e.to.to_string())).collect();
    let final_dir = ctx
        .opts
        .outdir
        .as_ref()
        .filter(|d| !d.trim().is_empty())
        .map(PathBuf::from)
        .or_else(|| path.parent().map(|p| p.to_path_buf()))
        .unwrap_or_else(|| PathBuf::from("."));
    if !final_dir.is_dir() {
        return fail(result, "La carpeta de salida no existe".into());
    }
    let chosen = ctx.opts.names.as_ref().and_then(|n| n.get(index)).filter(|n| crate::rename::valid_stem(n));
    let stem = match (chosen, factor) {
        (Some(name), _) => name.clone(),
        // Que se distinga del original sin tener que mirar el tamaño.
        (None, Some(f)) if enlarge_image || enlarge_video => format!("{} {f}x", stem_of(&path)),
        _ => stem_of(&path),
    };
    static SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let tmp = std::env::temp_dir().join(format!(
        "atelier-convert-{}-{}-{index}",
        std::process::id(),
        SEQ.fetch_add(1, Ordering::Relaxed)
    ));
    let total_steps = route.len();
    let mut current = path.clone();
    let mut outcome: R<Vec<String>> = Ok(Vec::new());
    // Se escribe con un nombre provisional: el definitivo solo aparece entero.
    let partial = |ext: &str| {
        final_dir.join(format!("atelier-incompleto-{}-{}.{ext}", std::process::id(), SEQ.fetch_add(1, Ordering::Relaxed)))
    };
    let publish = |part: &Path, claimed: PathBuf, ext: &str| -> R<Vec<String>> {
        // Otro lote pudo crear ese nombre mientras tanto: no se pisa.
        let dest = if claimed.exists() { ctx.claim(&final_dir, &stem, ext) } else { claimed };
        std::fs::rename(part, &dest).map_err(|e| {
            let _ = std::fs::remove_file(part);
            format!("No se pudo guardar {}: {e}", dest.display())
        })?;
        Ok(vec![dest.to_string_lossy().to_string()])
    };

    if enlarge_image {
        ctx.emit(index, count, &name, None, "running");
        let claimed = ctx.claim(&final_dir, &stem, target);
        let part = partial(target);
        outcome = enlarge(ctx, index, &path, &part, &from, target, edges, &tmp)
            .inspect_err(|_| {
                let _ = std::fs::remove_file(&part);
            })
            .and_then(|()| publish(&part, claimed, target));
    }

    for (h, e) in route.iter().enumerate() {
        if ctx.cancelled() {
            outcome = Err("Cancelado".into());
            break;
        }
        let last = h + 1 == total_steps;
        let step_name = if total_steps > 1 {
            format!("{name} ({}/{})", h + 1, total_steps)
        } else {
            name.clone()
        };
        let base = h as f32 / total_steps as f32;
        let span = 1.0 / total_steps as f32;
        ctx.emit(index, count, &step_name, Some(base), "running");
        let frac = |f: f32| ctx.emit(index, count, &step_name, Some(base + f * span), "running");

        if e.multi {
            // PDF -> varias imágenes (siempre es el último paso).
            let r = crate::pdftools::to_images_sync(
                ctx.app,
                &current.to_string_lossy(),
                ctx.opts.pdf_password.as_deref().unwrap_or(""),
                &final_dir.to_string_lossy(),
                e.to,
                ctx.opts.dpi.unwrap_or(150.0),
                None,
                Some(&stem),
                ctx.opts.quality.unwrap_or(88),
            );
            outcome = r.map(|s| s.files);
            break;
        }
        // Los modelos 3D pueden venir en varios archivos: su carpeta propia.
        let mut claimed = None;
        let out = if last && e.engine == Engine::Assimp && matches!(e.to, "obj" | "gltf") {
            let folder = unique_path(&final_dir, &format!("{stem}-{}", e.to), "d").with_extension("");
            if let Err(err) = std::fs::create_dir_all(&folder) {
                outcome = Err(err.to_string());
                break;
            }
            folder.join(format!("{stem}.{}", e.to))
        } else if last {
            claimed = Some(ctx.claim(&final_dir, &stem, e.to));
            partial(e.to)
        } else {
            if let Err(err) = private_dir(&tmp) {
                outcome = Err(err);
                break;
            }
            tmp.join(format!("{stem}-{h}.{}", e.to))
        };
        match run_edge(ctx, e, &current, &out, &tmp, &frac) {
            Ok(()) => {
                if last {
                    outcome = match claimed {
                        Some(dest) => publish(&out, dest, e.to),
                        None => Ok(vec![out.to_string_lossy().to_string()]),
                    };
                } else {
                    current = out;
                }
            }
            Err(msg) => {
                let _ = std::fs::remove_file(&out);
                outcome = Err(msg);
                break;
            }
        }
    }
    let _ = std::fs::remove_dir_all(&tmp);
    match outcome {
        Ok(files) if !files.is_empty() => {
            result.ok = true;
            result.outputs = files;
            result
        }
        Ok(_) => fail(result, "No se generó ningún archivo".into()),
        Err(msg) => fail(result, msg),
    }
}

pub(crate) fn run_batch(
    app: Option<&AppHandle>,
    job_id: &str,
    files: &[String],
    target: &str,
    opts: &ConvertOptions,
) -> Vec<FileResult> {
    let job = register_job(job_id);
    let av = detect();
    let edges = all_edges(&av, false);
    let target = norm_ext(target);
    let ctx = Ctx { app, job: &job, job_id, opts, av: &av, claimed: Mutex::default() };
    let count = files.len();
    let one = |i: usize, f: &String| {
        if ctx.cancelled() {
            return FileResult {
                input: f.clone(),
                ok: false,
                outputs: vec![],
                route: vec![],
                error: Some("Cancelado".into()),
                cancelled: true,
            };
        }
        let r = convert_one(&ctx, i, count, f, &target, &edges);
        let name = Path::new(f).file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
        ctx.emit(i, count, &name, Some(1.0), if r.ok { "done" } else if r.cancelled { "cancelled" } else { "error" });
        r
    };
    let next = std::sync::atomic::AtomicUsize::new(0);
    let slots: Vec<Mutex<Option<FileResult>>> = files.iter().map(|_| Mutex::new(None)).collect();
    std::thread::scope(|s| {
        for _ in 0..workers_for(files, &target, &edges, opts) {
            s.spawn(|| loop {
                let i = next.fetch_add(1, Ordering::Relaxed);
                let Some(f) = files.get(i) else { break };
                *slots[i].lock().unwrap_or_else(|e| e.into_inner()) = Some(one(i, f));
            });
        }
    });
    drop_job(job_id);
    slots.into_iter().filter_map(|r| r.into_inner().unwrap_or_else(|e| e.into_inner())).collect()
}

/// Cuántos archivos se convierten a la vez. Solo las imágenes que convierte Atelier mismo, que usan un
/// núcleo cada una; FFmpeg ya reparte su trabajo y LibreOffice no admite dos copias.
fn workers_for(files: &[String], target: &str, edges: &[Edge], opts: &ConvertOptions) -> usize {
    let native = opts.factor().is_none()
        && files.iter().all(|f| {
            find_route(edges, &kind_of(Path::new(f)), target).is_some_and(|r| r.len() == 1 && r[0].engine == Engine::Image)
        });
    if !native {
        return 1;
    }
    // La mitad de los núcleos y como mucho cuatro: cada foto descomprimida ocupa decenas de MB.
    let cores = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(2);
    (cores / 2).clamp(1, 4).min(files.len())
}

#[tauri::command]
pub async fn convert_run(
    app: AppHandle,
    job: String,
    files: Vec<String>,
    target: String,
    options: ConvertOptions,
) -> R<Vec<FileResult>> {
    tauri::async_runtime::spawn_blocking(move || {
        let results = run_batch(Some(&app), &job, &files, &target, &options);
        release_free_memory();
        results
    })
    .await
    .map_err(|e| format!("La conversión falló: {e}"))
}

/// glibc se guarda lo liberado: tras pasar un CSV grande a Excel la app seguía
/// ocupando cientos de MB hasta cerrarla.
fn release_free_memory() {
    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    {
        extern "C" {
            fn malloc_trim(pad: usize) -> std::os::raw::c_int;
        }
        // Seguro desde cualquier hilo: solo devuelve páginas libres al sistema.
        unsafe { malloc_trim(0) };
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn put(dir: &Path, name: &str, text: &str) -> PathBuf {
        let p = dir.join(name);
        std::fs::File::create(&p).unwrap().write_all(text.as_bytes()).unwrap();
        p
    }

    #[test]
    fn parallel_batch_never_reuses_an_output_name() {
        let d = tmpdir("claim");
        std::fs::create_dir_all(d.join("out")).unwrap();
        let img = image::RgbImage::from_pixel(64, 64, image::Rgb([10, 200, 30]));
        let files: Vec<String> = ["a.png", "a.bmp", "a (2).png", "A.tiff", "b.png", "b.bmp"]
            .iter()
            .map(|n| {
                let p = d.join(n);
                img.save(&p).unwrap();
                p.to_string_lossy().to_string()
            })
            .collect();
        let opts = ConvertOptions { outdir: Some(d.join("out").to_string_lossy().to_string()), ..Default::default() };
        let out = run_batch(None, "claim", &files, "jpg", &opts);
        assert!(out.iter().all(|r| r.ok), "{:?}", out.iter().find_map(|r| r.error.clone()));
        assert_eq!(out.iter().map(|r| r.input.clone()).collect::<Vec<_>>(), files);
        let names: HashSet<String> = out.iter().map(|r| r.outputs[0].to_lowercase()).collect();
        assert_eq!(names.len(), files.len());
        assert_eq!(std::fs::read_dir(d.join("out")).unwrap().count(), files.len());
        let _ = std::fs::remove_dir_all(&d);
    }

    // Medida: `cargo test --release -- --ignored bulk_images_speed --nocapture`.
    #[test]
    #[ignore]
    fn bulk_images_speed() {
        let d = tmpdir("bulk");
        let files: Vec<String> = (0..40u32)
            .map(|i| {
                let img = image::RgbImage::from_fn(2400, 1600, |x, y| {
                    image::Rgb([((x + i * 7) % 256) as u8, ((y * 3) % 256) as u8, ((x * y / 97) % 256) as u8])
                });
                let p = d.join(format!("foto{i}.png"));
                img.save(&p).unwrap();
                p.to_string_lossy().to_string()
            })
            .collect();
        for target in ["jpg", "webp"] {
            let start = std::time::Instant::now();
            let out = run_batch(None, "bulk", &files, target, &ConvertOptions::default());
            assert!(out.iter().all(|r| r.ok), "{:?}", out.iter().find(|r| !r.ok).and_then(|r| r.error.clone()));
            println!("40 imágenes de 2400x1600 a {target}: {:.2} s", start.elapsed().as_secs_f32());
        }
        let _ = std::fs::remove_dir_all(&d);
    }

    fn tmpdir(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("atelier-convtest-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn run(file: &Path, to: &str, opts: ConvertOptions) -> FileResult {
        run_batch(None, "test", &[file.to_string_lossy().to_string()], to, &opts).remove(0)
    }

    fn ok(file: &Path, to: &str) -> PathBuf {
        let r = run(file, to, ConvertOptions::default());
        assert!(r.ok, "{} -> {to}: {:?}", file.display(), r.error);
        PathBuf::from(&r.outputs[0])
    }

    fn everything() -> Avail {
        let mut av = Avail::default();
        for s in crate::engines::ENGINES {
            av.paths.insert(s.id, PathBuf::from(s.id));
        }
        av
    }

    #[test]
    fn enlarges_images_in_the_same_format_with_a_new_name() {
        let d = tmpdir("enlarge");
        let src = d.join("foto.jpg");
        image::RgbImage::from_pixel(12, 8, image::Rgb([200, 30, 30])).save(&src).unwrap();
        let r = run(&src, "jpg", ConvertOptions { upscale: Some(2), ..Default::default() });
        assert!(r.ok, "{:?}", r.error);
        assert!(r.outputs[0].ends_with("foto 2x.jpg"), "{}", r.outputs[0]);
        assert_eq!(image::image_dimensions(&r.outputs[0]).unwrap(), (24, 16));
        let named = run(&src, "png", ConvertOptions { upscale: Some(4), names: Some(vec!["portada".into()]), ..Default::default() });
        assert!(named.outputs[0].ends_with("portada.png"), "{:?}", named.error);
        // Un nombre que intenta salir de la carpeta se ignora.
        let bad = run(&src, "png", ConvertOptions { names: Some(vec!["../fuera".into()]), ..Default::default() });
        assert!(bad.outputs[0].ends_with("foto.png"), "{:?}", bad.outputs);
        std::fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn video_filter_enlarges_only_when_asked() {
        let args = |o: ConvertOptions| ffmpeg_codec_args("mp4", "mp4", &o).join(" ");
        assert!(args(ConvertOptions { upscale: Some(2), max_height: Some(480), ..Default::default() }).contains("iw*2/2"));
        assert!(!args(ConvertOptions { upscale: Some(3), ..Default::default() }).contains("lanczos"));
    }

    #[test]
    fn extensions_normalize() {
        assert_eq!(norm_ext(".JPEG"), "jpg");
        assert_eq!(norm_ext("TIF"), "tiff");
        assert_eq!(kind_of(Path::new("/x/y/back.up.tar.gz")), "tar.gz");
        assert_eq!(kind_of(Path::new("a.tar.xz")), "tar.xz");
        assert_eq!(stem_of(Path::new("/x/y/back.up.tar.gz")), "back.up");
        assert_eq!(kind_of(Path::new("a.YML")), "yaml");
        assert_eq!(family("heic"), "image");
        assert_eq!(family("pdf"), "document");
    }

    #[test]
    fn routes_make_sense() {
        let edges = all_edges(&everything(), false);
        let names = |r: Vec<Edge>| r.iter().map(|e| e.to).collect::<Vec<_>>();
        assert_eq!(find_route(&edges, "png", "jpg").unwrap().len(), 1);
        // Lo propio gana a un programa externo.
        assert_eq!(find_route(&edges, "png", "jpg").unwrap()[0].engine, Engine::Image);
        assert_eq!(find_route(&edges, "md", "html").unwrap()[0].engine, Engine::Markdown);
        assert_eq!(find_route(&edges, "docx", "pdf").unwrap().len(), 1);
        // docx -> png pasa por pdf y el último paso genera varias imágenes.
        let r = find_route(&edges, "docx", "png").unwrap();
        assert!(r.last().unwrap().multi);
        assert_eq!(names(r), ["pdf", "png"]);
        // Una imagen nunca pasa por PDF para "sacar texto".
        assert!(find_route(&edges, "png", "txt").is_none());
        // Un audio no se convierte en imagen.
        assert!(find_route(&edges, "mp3", "png").is_none());
        // Un PDF puede volverse Word conservando solo el texto.
        let r = find_route(&edges, "pdf", "docx").unwrap();
        assert_eq!(r[0].engine, Engine::PdfText);
        assert!(find_route(&edges, "heic", "jpg").is_some());
        assert!(find_route(&edges, "rar", "zip").is_some());
        // Sin programas externos.
        let none = all_edges(&Avail::default(), false);
        assert!(find_route(&none, "docx", "pdf").is_none());
        assert_eq!(names(find_route(&none, "svg", "pdf").unwrap()), ["png", "pdf"]);
        assert!(find_route(&none, "xlsx", "csv").is_some());
    }

    #[test]
    fn targets_say_what_is_missing() {
        let t = targets_for(&Avail::default(), "docx");
        let pdf = t.iter().find(|t| t.ext == "pdf").expect("se ofrece");
        assert!(!pdf.needs.is_empty(), "{:?}", pdf.needs);
        assert_eq!(pdf.popular, Some(0));
        let t = targets_for(&Avail::default(), "png");
        assert!(t.iter().find(|t| t.ext == "jpg").unwrap().needs.is_empty());
        assert!(t.iter().find(|t| t.ext == "avif").unwrap().needs.contains(&"magick".to_string()));
        // Los disponibles van primero.
        assert!(t.first().unwrap().needs.is_empty());
        let c = catalog(&Avail::default());
        assert!(c.len() > 150, "{}", c.len());
        let heic = c.iter().find(|f| f.ext == "heic").unwrap();
        assert!(!heic.read && heic.read_needs == ["magick"]);
    }

    #[test]
    fn magick_list_is_read() {
        let (r, w) = parse_magick_formats("   Format  Module    Mode  Description\n------\n      3FR  DNG       r--   Hasselblad\n     AVIF* HEIC      rw+   AV1 (1.2)\n");
        assert!(r.contains("3fr") && !w.contains("3fr"));
        assert!(r.contains("avif") && w.contains("avif"));
    }

    #[test]
    fn data_conversions_roundtrip() {
        let d = tmpdir("data");
        let csv = put(&d, "a.csv", "nombre,edad,activo,codigo\nAna,30,true,007\nLuis,25,false,010\n");
        let json = ok(&csv, "json");
        let v: Value = serde_json::from_str(&std::fs::read_to_string(&json).unwrap()).unwrap();
        assert_eq!(v[0]["edad"], 30);
        assert_eq!(v[0]["codigo"], "007");
        let yaml = ok(&json, "yaml");
        let toml = ok(&yaml, "toml");
        let back = ok(&toml, "json");
        let b: Value = serde_json::from_str(&std::fs::read_to_string(&back).unwrap()).unwrap();
        assert_eq!(b["items"][1]["nombre"], "Luis");
        let es = put(&d, "es.csv", "a;b\n1;2\n");
        let v: Value = serde_json::from_str(&std::fs::read_to_string(ok(&es, "json")).unwrap()).unwrap();
        assert_eq!(v[0]["b"], 2);
        let j = put(&d, "m.json", r#"[{"a":1},{"b":"x, y"}]"#);
        assert_eq!(std::fs::read_to_string(ok(&j, "csv")).unwrap(), "a,b\n1,\n,\"x, y\"\n");
        assert!(ok(&j, "csv").to_string_lossy().ends_with("m (2).csv"));
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn spreadsheets_without_libreoffice() {
        let d = tmpdir("sheet");
        let csv = put(&d, "h.csv", "nombre,total,codigo\nAna,12.5,007\n");
        let xlsx = ok(&csv, "xlsx");
        std::fs::remove_file(&csv).unwrap();
        let back = ok(&xlsx, "csv");
        assert_eq!(std::fs::read_to_string(back).unwrap(), "nombre,total,codigo\nAna,12.5,007\n");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn xml_ini_cards_and_subtitles() {
        let d = tmpdir("misc");
        let xml = put(&d, "a.xml", "<?xml version=\"1.0\"?><lista><p id=\"1\">Ana &amp; Co</p><p id=\"2\">Luis</p></lista>");
        let v: Value = serde_json::from_str(&std::fs::read_to_string(ok(&xml, "json")).unwrap()).unwrap();
        assert_eq!(v["lista"]["p"][0]["@id"], 1);
        assert_eq!(v["lista"]["p"][0]["#text"], "Ana & Co");
        let csv = std::fs::read_to_string(ok(&xml, "csv")).unwrap();
        assert!(csv.contains("Luis"), "{csv}");
        let json = put(&d, "b.json", r#"{"cfg":{"nombre":"x < y","n":[1,2]}}"#);
        let x = std::fs::read_to_string(ok(&json, "xml")).unwrap();
        assert!(x.contains("<cfg>") && x.contains("x &lt; y") && x.matches("<n>").count() == 2, "{x}");
        let ini = put(&d, "c.ini", "; nota\nraiz=1\n[red]\npuerto = 8080\n");
        let v: Value = serde_json::from_str(&std::fs::read_to_string(ok(&ini, "json")).unwrap()).unwrap();
        assert_eq!(v["red"]["puerto"], 8080);
        let vcf = put(&d, "d.vcf", "BEGIN:VCARD\nVERSION:3.0\nFN:Ana Pérez\nTEL;TYPE=CELL:123\nTEL:456\nEND:VCARD\n");
        let c = ok(&vcf, "csv");
        let text = std::fs::read_to_string(&c).unwrap();
        assert!(text.contains("Ana Pérez") && text.contains("123; 456"), "{text}");
        let v2 = std::fs::read_to_string(ok(&c, "vcf")).unwrap();
        assert!(v2.contains("FN:Ana Pérez") && v2.matches("TEL:").count() == 2, "{v2}");
        let srt = put(&d, "e.srt", "1\n00:00:01,000 --> 00:00:02,500\nHola\n\n2\n00:00:03,000 --> 00:00:04,000\nChao\n");
        let vtt = ok(&srt, "vtt");
        assert!(std::fs::read_to_string(&vtt).unwrap().starts_with("WEBVTT\n\n00:00:01.000 --> 00:00:02.500\nHola"));
        assert_eq!(std::fs::read_to_string(ok(&vtt, "txt")).unwrap(), "Hola\nChao\n");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn markdown_to_html_and_text() {
        let d = tmpdir("md");
        let md = put(&d, "n.md", "# Título\n\nHola **mundo** y `código`.\n\n- uno\n- dos\n\n| a | b |\n|---|---|\n| 1 | 2 |\n");
        let h = std::fs::read_to_string(ok(&md, "html")).unwrap();
        assert!(h.contains("<h1>Título</h1>") && h.contains("<strong>mundo</strong>") && h.contains("<table>"));
        let t = std::fs::read_to_string(ok(&md, "txt")).unwrap();
        assert!(t.contains("Hola mundo y código.") && t.contains("- uno"), "{t}");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn images_between_all_formats_and_svg() {
        let d = tmpdir("img");
        let src = d.join("o.png");
        image::RgbaImage::from_fn(300, 200, |x, y| image::Rgba([(x % 256) as u8, (y % 256) as u8, 120, if x < 150 { 255 } else { 90 }]))
            .save(&src)
            .unwrap();
        for to in words(IMG_WRITE).filter(|t| *t != "png") {
            let out = ok(&src, to);
            let back = image::open(&out).unwrap_or_else(|e| panic!("{to}: {e}"));
            let expect = if to == "ico" { (256, 171) } else { (300, 200) };
            assert_eq!((back.width(), back.height()), expect, "{to}");
            ok(&out, "png");
        }
        let r = run(&src, "jpg", ConvertOptions { max_side: Some(100), quality: Some(50), ..Default::default() });
        assert_eq!(image::open(&r.outputs[0]).unwrap().width(), 100);
        let svg = put(&d, "f.svg", r##"<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20"><rect width="40" height="20" fill="#f00"/></svg>"##);
        let s = image::open(ok(&svg, "png")).unwrap().to_rgba8();
        assert_eq!(s.width(), 1024);
        assert_eq!(s.get_pixel(10, 10).0, [255, 0, 0, 255]);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn image_to_pdf_to_images_and_chain() {
        let d = tmpdir("pdf");
        let src = d.join("foto.png");
        image::RgbImage::from_fn(120, 80, |x, y| image::Rgb([x as u8 * 2, y as u8 * 3, 200])).save(&src).unwrap();
        let pdf = ok(&src, "pdf");
        let p = run(&pdf, "png", ConvertOptions { dpi: Some(100.0), ..Default::default() });
        assert!(p.ok, "{:?}", p.error);
        assert_eq!(p.outputs.len(), 1);
        let svg = put(&d, "g.svg", r##"<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20"><circle cx="10" cy="10" r="8" fill="#00f"/></svg>"##);
        let s = run(&svg, "pdf", ConvertOptions::default());
        assert!(s.ok, "{:?}", s.error);
        assert_eq!(s.route, ["svg", "png", "pdf"]);
        let left = std::fs::read_dir(std::env::temp_dir())
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().starts_with(&format!("atelier-convert-{}-", std::process::id())))
            // Otras pruebas corren a la vez: solo cuentan los restos de esta.
            .filter(|e| std::fs::read_dir(e.path()).into_iter().flatten().flatten().any(|f| f.file_name().to_string_lossy().starts_with("g-")))
            .count();
        assert_eq!(left, 0);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn archives_roundtrip() {
        let d = tmpdir("arc");
        let zipf = d.join("a.zip");
        {
            let mut z = zip::ZipWriter::new(std::fs::File::create(&zipf).unwrap());
            let o = zip::write::SimpleFileOptions::default();
            z.add_directory("carpeta", o).unwrap();
            z.start_file("carpeta/hola.txt", o).unwrap();
            z.write_all(b"hola mundo").unwrap();
            z.finish().unwrap();
        }
        let tgz = ok(&zipf, "tar.gz");
        assert!(tgz.to_string_lossy().ends_with("a.tar.gz"));
        let back = ok(&tgz, "zip");
        let mut z = zip::ZipArchive::new(std::fs::File::open(&back).unwrap()).unwrap();
        let mut s = String::new();
        z.by_name("carpeta/hola.txt").unwrap().read_to_string(&mut s).unwrap();
        assert_eq!(s, "hola mundo");
        let _ = std::fs::remove_dir_all(&d);
    }

    /// Con 7-Zip instalado: otros formatos, y los enlaces simbólicos no se siguen.
    #[cfg(unix)]
    #[test]
    fn sevenzip_formats_and_links_if_installed() {
        if crate::engines::find("sevenzip").is_none() {
            return;
        }
        let d = tmpdir("7z");
        let secret = put(&d, "secreto.txt", "no debe salir");
        let src = d.join("m.tar.gz");
        {
            let gz = flate2::write::GzEncoder::new(std::fs::File::create(&src).unwrap(), flate2::Compression::default());
            let mut t = tar::Builder::new(gz);
            let mut h = tar::Header::new_gnu();
            h.set_size(2);
            h.set_mode(0o644);
            t.append_data(&mut h, "ok.txt", &b"ok"[..]).unwrap();
            let mut h = tar::Header::new_gnu();
            h.set_entry_type(tar::EntryType::Symlink);
            h.set_size(0);
            t.append_link(&mut h, "enlace", &secret).unwrap();
            t.into_inner().unwrap().finish().unwrap();
        }
        let seven = ok(&src, "7z");
        let zip = ok(&seven, "zip");
        let mut z = zip::ZipArchive::new(std::fs::File::open(zip).unwrap()).unwrap();
        let names: Vec<String> = (0..z.len()).map(|i| z.by_index(i).unwrap().name().unwrap().into_owned()).collect();
        assert!(names.iter().any(|n| n.ends_with("ok.txt")), "{names:?}");
        assert!(!names.iter().any(|n| n.contains("enlace")), "{names:?}");
        for to in ["tar", "tar.xz", "tar.bz2"] {
            ok(&seven, to);
        }
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn imagemagick_if_installed() {
        let av = detect();
        if !av.paths.contains_key("magick") {
            return;
        }
        let d = tmpdir("magick");
        let src = d.join("con [corchetes].png");
        image::RgbaImage::from_pixel(64, 48, image::Rgba([200, 30, 30, 255])).save(&src).unwrap();
        for to in ["avif", "jxl", "psd", "jp2"] {
            if av.magick_write.as_ref().is_some_and(|w| !w.contains(to)) {
                continue;
            }
            let out = ok(&src, to);
            if av.magick_read.as_ref().is_some_and(|r| r.contains(to)) {
                let back = image::open(ok(&out, "png")).unwrap();
                assert_eq!((back.width(), back.height()), (64, 48), "{to}");
            }
        }
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn errors_are_clear() {
        let d = tmpdir("err");
        let bad = put(&d, "x.json", "{no es json");
        let r = run(&bad, "yaml", ConvertOptions::default());
        assert!(!r.ok && r.error.unwrap().contains("JSON no válido"));
        assert!(!d.join("x.yaml").exists());
        let r = run(&bad, "json", ConvertOptions::default());
        assert!(r.error.unwrap().contains("ya está"));
        let r = run(&d.join("no-existe.png"), "jpg", ConvertOptions::default());
        assert!(!r.ok);
        let weird = put(&d, "x.qqq", "a");
        let r = run(&weird, "png", ConvertOptions::default());
        assert!(r.error.unwrap().contains("No hay forma"));
        let _ = std::fs::remove_dir_all(&d);
    }

    /// Convierte de verdad con FFmpeg si está instalado.
    #[test]
    fn ffmpeg_audio_and_video_if_installed() {
        let Some(ff) = crate::engines::find("ffmpeg") else { return };
        let d = tmpdir("ff");
        let wav = d.join("t.wav");
        let made = Command::new(&ff)
            .args(["-y", "-loglevel", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=1"])
            .arg(&wav)
            .status()
            .unwrap()
            .success();
        assert!(made);
        for to in words(AUDIO_OUT).filter(|t| *t != "wav") {
            let out = ok(&wav, to);
            assert!(std::fs::metadata(&out).unwrap().len() > 200, "{to}");
        }
        let mp4 = d.join("v.mp4");
        let made = Command::new(&ff)
            .args(["-y", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc=duration=1:size=176x144:rate=10",
                   "-f", "lavfi", "-i", "sine=frequency=300:duration=1", "-shortest", "-pix_fmt", "yuv420p"])
            .arg(&mp4)
            .status()
            .unwrap()
            .success();
        assert!(made);
        for to in words(VIDEO_OUT).filter(|t| *t != "mp4").chain(["gif", "webp", "apng", "mp3"]) {
            ok(&mp4, to);
        }
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn cancel_stops_external_process() {
        let Some(ff) = crate::engines::find("ffmpeg") else { return };
        let job = register_job("cancel-test");
        let mut cmd = crate::hostenv::std_command(ff);
        cmd.args(["-re", "-f", "lavfi", "-i", "sine=duration=600", "-f", "null", "-"]);
        let j2 = job.clone();
        let t = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(400));
            j2.cancel.store(true, Ordering::SeqCst);
        });
        let started = Instant::now();
        let r = run_cmd(&job, cmd, |_| {});
        t.join().unwrap();
        assert_eq!(r.unwrap_err(), "Cancelado");
        assert!(started.elapsed() < Duration::from_secs(5));
        drop_job("cancel-test");
    }

    // Si la app se cierra a mitad, no puede quedar un archivo cortado con el nombre bueno.
    #[test]
    fn the_final_name_appears_only_when_the_file_is_complete() {
        let Some(ff) = crate::engines::find("ffmpeg") else { return };
        let d = tmpdir("atomico");
        let wav = d.join("t.wav");
        assert!(Command::new(&ff)
            .args(["-y", "-loglevel", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=900"])
            .arg(&wav).status().unwrap().success());
        let files = [wav.to_string_lossy().to_string()];
        let run = std::thread::spawn(move || run_batch(None, "atomico", &files, "mp3", &ConvertOptions::default()));
        let started = Instant::now();
        while std::fs::read_dir(&d).unwrap().count() < 2 {
            assert!(started.elapsed() < Duration::from_secs(20), "FFmpeg no llegó a escribir");
            std::thread::sleep(Duration::from_millis(10));
        }
        let early = d.join("t.mp3").exists();
        convert_cancel("atomico".into());
        let result = run.join().unwrap();
        let left = std::fs::read_dir(&d).unwrap().count();
        let _ = std::fs::remove_dir_all(&d);
        assert!(!early, "el nombre definitivo apareció a media conversión");
        assert!(result[0].cancelled && left == 1, "{left}");
    }
}

