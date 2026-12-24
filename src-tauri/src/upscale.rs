//! Aumentar la resolución de imágenes: clásico (Lanczos) o con Real-ESRGAN, un
//! programa aparte que solo se descarga si la persona lo pide.
//!
//! La IA mejora mucho ilustraciones y bordes, pero convierte la letra pequeña en
//! garabatos. Por eso su resultado se mezcla con el clásico según la intensidad,
//! vuelve al clásico donde se aparta de la imagen original ("guarda") y en las
//! zonas que la persona marque, y se puede comparar antes.

use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

use base64::Engine as _;
use image::{DynamicImage, GenericImageView, GrayImage, Luma, RgbaImage};
use serde::Serialize;
use tauri::{AppHandle, Emitter};

pub const ENGINE_ID: &str = "realesrgan";
pub const BIN: &str = "realesrgan-ncnn-vulkan";

/// Publicación oficial con el programa y sus modelos: nombre, tamaño y suma
/// SHA-256. GitHub no publica sumas; la de Linux se calculó de la descarga
/// probada. En Windows y macOS solo se comprueba el tamaño.
#[cfg(windows)]
const ASSET: (&str, u64, Option<&str>) = ("realesrgan-ncnn-vulkan-20220424-windows.zip", 45_474_481, None);
#[cfg(target_os = "macos")]
const ASSET: (&str, u64, Option<&str>) = ("realesrgan-ncnn-vulkan-20220424-macos.zip", 51_817_124, None);
#[cfg(not(any(windows, target_os = "macos")))]
const ASSET: (&str, u64, Option<&str>) = (
    "realesrgan-ncnn-vulkan-20220424-ubuntu.zip",
    46_931_474,
    Some("e5aa6eb131234b87c0c51f82b89390f5e3e642b7b70f2b9bbe95b6a285a40c96"),
);
const RELEASE: &str = "https://github.com/xinntao/Real-ESRGAN/releases/download/v0.2.5.0";

const MAX_PIXELS: u64 = 120_000_000;
/// La IA trabaja siempre a ×4: una entrada mayor no cabe en memoria.
const MAX_AI_INPUT: u64 = 9_000_000;

pub struct Settings<'a> {
    pub factor: u32,
    /// Programa de IA; sin él se amplía con el método clásico.
    pub ai: Option<&'a Path>,
    pub model: &'a str,
    /// Cuánto pesa la IA frente al clásico, de 0 a 100.
    pub strength: u8,
    /// Volver al clásico donde la IA deforma lo que había.
    pub guard: bool,
    /// Zonas que la IA no debe tocar: x, y, ancho y alto de 0 a 1.
    pub keep: &'a [[f32; 4]],
}

fn model_file(model: &str) -> &'static str {
    match model {
        "soft" => "realesr-animevideov3",
        "art" => "realesrgan-x4plus-anime",
        _ => "realesrgan-x4plus",
    }
}

// Sin máscara de enfoque: amplificaba el ruido de los JPEG.
fn classic(img: &DynamicImage, factor: u32) -> RgbaImage {
    let (w, h) = img.dimensions();
    crate::resize::resize_rgba(&img.to_rgba8(), w * factor, h * factor, crate::resize::Filter::Lanczos3)
}

fn check_size(img: &DynamicImage, factor: u32, ai: bool) -> Result<(), String> {
    let (w, h) = img.dimensions();
    let pixels = w as u64 * h as u64;
    if pixels * (factor as u64).pow(2) > MAX_PIXELS {
        return Err("El resultado sería demasiado grande. Usa un factor menor.".into());
    }
    if ai && pixels > MAX_AI_INPUT {
        return Err("La imagen es demasiado grande para ampliarla con IA. Usa el método clásico.".into());
    }
    Ok(())
}

/// Carpeta de modelos: junto al programa, o donde la deja un paquete del sistema.
fn models_dir(bin: &Path) -> Option<PathBuf> {
    [bin.parent().map(|p| p.join("models")), Some(PathBuf::from("/usr/share/realesrgan-ncnn-vulkan/models"))]
        .into_iter()
        .flatten()
        .find(|d| d.is_dir())
}

/// Pasa la imagen por la IA a ×4 y la deja al tamaño pedido.
fn ai_pass(
    img: &DynamicImage,
    bin: &Path,
    model: &str,
    factor: u32,
    tmp: &Path,
    run: &dyn Fn(Command) -> Result<(), String>,
) -> Result<RgbaImage, String> {
    std::fs::create_dir_all(tmp).map_err(|e| e.to_string())?;
    let (input, output) = (tmp.join("ia-entrada.png"), tmp.join("ia-salida.png"));
    img.to_rgb8().save(&input).map_err(|e| e.to_string())?;
    let mut cmd = crate::hostenv::std_command(bin);
    cmd.arg("-i").arg(&input).arg("-o").arg(&output).args(["-s", "4", "-n", model_file(model), "-f", "png"]);
    if let Some(dir) = models_dir(bin) {
        cmd.arg("-m").arg(dir);
    }
    run(cmd).map_err(|e| format!("Real-ESRGAN: {e}"))?;
    let out = image::open(&output).map_err(|_| "Real-ESRGAN no generó la imagen. Hace falta una tarjeta gráfica compatible con Vulkan.".to_string())?;
    let (w, h) = img.dimensions();
    Ok(if factor == 4 { out.to_rgba8() } else { crate::resize::resize_rgba(&out.to_rgba8(), w * factor, h * factor, crate::resize::Filter::Lanczos3) })
}

/// Cuánto vuelve cada punto al clásico (0 = IA, 255 = clásico), a la resolución
/// de entrada. `origin` y `full` sitúan un recorte dentro de la imagen entera.
fn protection(img: &DynamicImage, ai: &RgbaImage, guard: bool, keep: &[[f32; 4]], origin: (u32, u32), full: (u32, u32)) -> GrayImage {
    let (w, h) = img.dimensions();
    let mut mask = GrayImage::new(w, h);
    if guard {
        // Si al reducir lo que hizo la IA no sale la imagen original, es que
        // cambió formas: ahí no se le hace caso.
        let small = crate::resize::resize_rgba(ai, w, h, crate::resize::Filter::Lanczos3);
        let original = img.to_rgb8();
        for (x, y, m) in mask.enumerate_pixels_mut() {
            let (a, b) = (small.get_pixel(x, y).0, original.get_pixel(x, y).0);
            let diff = (0..3).map(|c| a[c].abs_diff(b[c]) as f32).sum::<f32>() / 3.0;
            m.0[0] = (((diff - 6.0) / 10.0).clamp(0.0, 1.0) * 255.0) as u8;
        }
    }
    let at = |v: f32, total: u32| (v.clamp(0.0, 1.0) * total as f32).round() as u32;
    for [rx, ry, rw, rh] in keep {
        let xs = at(*rx, full.0).saturating_sub(origin.0)..at(rx + rw, full.0).saturating_sub(origin.0).min(w);
        for y in at(*ry, full.1).saturating_sub(origin.1)..at(ry + rh, full.1).saturating_sub(origin.1).min(h) {
            for x in xs.clone() {
                mask.put_pixel(x, y, Luma([255]));
            }
        }
    }
    mask
}

/// Mezcla los colores; la transparencia sale siempre del método clásico.
/// `mask` tiene el tamaño de la salida.
fn blend(base: &mut RgbaImage, ai: &RgbaImage, strength: u8, mask: &GrayImage) {
    let s = strength.min(100) as u32;
    for ((b, a), m) in base.pixels_mut().zip(ai.pixels()).zip(mask.pixels()) {
        let k = s * (255 - m.0[0] as u32);
        for c in 0..3 {
            b.0[c] = ((b.0[c] as u32 * (25_500 - k) + a.0[c] as u32 * k + 12_750) / 25_500) as u8;
        }
    }
}

pub fn run(img: &DynamicImage, s: &Settings, tmp: &Path, runner: &dyn Fn(Command) -> Result<(), String>) -> Result<DynamicImage, String> {
    let factor = if s.factor >= 4 { 4 } else { 2 };
    check_size(img, factor, s.ai.is_some())?;
    let mut out = classic(img, factor);
    if let Some(bin) = s.ai {
        let ai = ai_pass(img, bin, s.model, factor, tmp, runner)?;
        let mask = protection(img, &ai, s.guard, s.keep, (0, 0), img.dimensions());
        let mask = crate::resize::resize_gray(&mask, out.width(), out.height(), crate::resize::Filter::Triangle);
        blend(&mut out, &ai, s.strength, &mask);
    }
    let out = DynamicImage::ImageRgba8(out);
    // Sin transparencia en el origen no se añade un canal de más.
    Ok(if img.color().has_alpha() { out } else { DynamicImage::ImageRgb8(out.to_rgb8()) })
}

#[derive(Serialize)]
pub struct Preview {
    /// Miniatura de la imagen entera, para elegir la zona.
    thumb: String,
    classic: String,
    ai: String,
}

fn data_url(img: &DynamicImage) -> Result<String, String> {
    let mut buf = Vec::new();
    img.write_to(&mut std::io::Cursor::new(&mut buf), image::ImageFormat::Png).map_err(|e| e.to_string())?;
    Ok(format!("data:image/png;base64,{}", base64::engine::general_purpose::STANDARD.encode(buf)))
}

/// Recorta una zona pequeña y la amplía de las dos formas, para juzgar los
/// artefactos antes de convertir. `x` e `y` van de 0 a 1.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn upscale_preview(path: String, factor: u32, model: String, x: f32, y: f32, guard: bool, keep: Vec<[f32; 4]>) -> Result<Preview, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let bin = crate::engines::find(ENGINE_ID).ok_or("Real-ESRGAN no está instalado")?;
        // Con el mismo giro (EXIF) que al convertir: las zonas marcadas coinciden.
        let img = crate::convert::load_image(Path::new(&path))?;
        let (w, h) = img.dimensions();
        let factor = if factor >= 4 { 4 } else { 2 };
        // Ampliada mide 320 px: se compara a tamaño real.
        let (cw, ch) = (w.min(320 / factor), h.min(320 / factor));
        let at = |p: f32, total: u32, size: u32| ((p.clamp(0.0, 1.0) * total as f32) as u32).saturating_sub(size / 2).min(total - size);
        let origin = (at(x, w, cw), at(y, h, ch));
        let crop = img.crop_imm(origin.0, origin.1, cw, ch);
        let tmp = std::env::temp_dir().join(format!("atelier-upscale-{}", std::process::id()));
        let ai = ai_pass(&crop, &bin, &model, factor, &tmp, &|mut cmd| {
            #[cfg(windows)]
            {
                use std::os::windows::process::CommandExt;
                cmd.creation_flags(0x08000000);
            }
            let out = cmd.output().map_err(|e| e.to_string())?;
            if out.status.success() {
                return Ok(());
            }
            let err = String::from_utf8_lossy(&out.stderr);
            Err(err.lines().rev().take(3).collect::<Vec<_>>().join(" "))
        });
        let _ = std::fs::remove_dir_all(&tmp);
        let ai = ai?;
        let base = classic(&crop, factor);
        // La capa "con IA" lleva ya la protección: mezclarla en pantalla con la
        // intensidad da exactamente el resultado final.
        let mask = protection(&crop, &ai, guard, &keep, origin, (w, h));
        let mask = crate::resize::resize_gray(&mask, base.width(), base.height(), crate::resize::Filter::Triangle);
        let mut with_ai = base.clone();
        blend(&mut with_ai, &ai, 100, &mask);
        Ok(Preview {
            thumb: data_url(&img.thumbnail(360, 260))?,
            classic: data_url(&DynamicImage::ImageRgba8(base))?,
            ai: data_url(&DynamicImage::ImageRgba8(with_ai))?,
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

pub fn download_note() -> String {
    format!("{RELEASE}/{} ({} MB)", ASSET.0, ASSET.1.div_ceil(1_000_000))
}

/// Descarga el paquete oficial en la carpeta de datos de Atelier.
pub async fn install(app: &AppHandle) -> Result<(), String> {
    let client = reqwest::Client::builder()
        .user_agent("Atelier")
        .connect_timeout(Duration::from_secs(20))
        .read_timeout(Duration::from_secs(60))
        .build()
        .map_err(|e| e.to_string())?;
    let mut response = client
        .get(format!("{RELEASE}/{}", ASSET.0))
        .send()
        .await
        .and_then(|r| r.error_for_status())
        .map_err(|e| format!("No se pudo descargar: {e}"))?;
    let mut bytes = Vec::new();
    let mut shown = 0;
    while let Some(chunk) = response.chunk().await.map_err(|e| format!("No se pudo descargar: {e}"))? {
        bytes.extend_from_slice(&chunk);
        if bytes.len() as u64 > ASSET.1 {
            break;
        }
        let percent = bytes.len() as u64 * 100 / ASSET.1;
        if percent != shown {
            shown = percent;
            let _ = app.emit("engine-install", serde_json::json!({ "id": ENGINE_ID, "line": format!("{percent} %") }));
        }
    }
    if bytes.len() as u64 != ASSET.1 {
        return Err("El archivo descargado no tiene el tamaño esperado".into());
    }
    if let Some(expected) = ASSET.2 {
        use sha2::{Digest, Sha256};
        if format!("{:x}", Sha256::digest(&bytes)) != expected {
            return Err("El archivo descargado no coincide con su suma de verificación".into());
        }
    }
    let dest = crate::downloader::ytdlp_data_dir().join(ENGINE_ID);
    tokio::task::spawn_blocking(move || extract(&bytes, &dest)).await.map_err(|e| e.to_string())?
}

/// Saca el programa, sus bibliotecas y los modelos. Los nombres se toman sin
/// sus carpetas, así que nada puede escribirse fuera de `dest`.
fn extract(bytes: &[u8], dest: &Path) -> Result<(), String> {
    let models = dest.join("models");
    std::fs::create_dir_all(&models).map_err(|e| e.to_string())?;
    let mut archive = zip::ZipArchive::new(std::io::Cursor::new(bytes)).map_err(|e| e.to_string())?;
    let exe = format!("{BIN}{}", std::env::consts::EXE_SUFFIX);
    let mut program = None;
    for i in 0..archive.len() {
        let mut file = archive.by_index(i).map_err(|e| e.to_string())?;
        let path = PathBuf::from(file.name().map_err(|e| e.to_string())?.as_ref());
        let Some(name) = path.file_name().and_then(|n| n.to_str()).map(str::to_string) else { continue };
        if !file.is_file() {
            continue;
        }
        let in_models = path.parent().and_then(Path::file_name).is_some_and(|d| d == "models");
        let target = if in_models && (name.ends_with(".bin") || name.ends_with(".param")) {
            models.join(&name)
        } else if name == exe {
            // El programa se coloca al final: una instalación a medias no cuenta.
            let part = dest.join(format!("{name}.part"));
            program = Some((part.clone(), dest.join(&name)));
            part
        } else if name.ends_with(".dll") {
            dest.join(&name)
        } else {
            continue;
        };
        let mut out = std::fs::File::create(&target).map_err(|e| e.to_string())?;
        std::io::copy(&mut file, &mut out).map_err(|e| e.to_string())?;
    }
    let (part, path) = program.ok_or("El archivo descargado no trae el programa")?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&part, std::fs::Permissions::from_mode(0o755)).map_err(|e| e.to_string())?;
    }
    std::fs::rename(part, path).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn gradient(w: u32, h: u32) -> DynamicImage {
        DynamicImage::ImageRgb8(image::RgbImage::from_fn(w, h, |x, y| image::Rgb([(x * 20) as u8, (y * 20) as u8, 90])))
    }

    #[test]
    fn classic_multiplies_the_size() {
        let s = Settings { factor: 4, ai: None, model: "", strength: 0, guard: false, keep: &[] };
        let out = run(&gradient(10, 6), &s, Path::new("/nada"), &|_| Ok(())).unwrap();
        assert_eq!(out.dimensions(), (40, 24));
        assert!(!out.color().has_alpha());
    }

    #[test]
    fn refuses_huge_results() {
        assert!(check_size(&DynamicImage::new_luma8(4000, 4000), 4, false).is_err());
        assert!(check_size(&DynamicImage::new_luma8(4000, 4000), 2, true).is_err());
        assert!(check_size(&DynamicImage::new_luma8(4000, 4000), 2, false).is_ok());
    }

    #[test]
    fn blend_follows_the_strength() {
        let mut base = RgbaImage::from_pixel(1, 1, image::Rgba([0, 100, 200, 128]));
        let ai = RgbaImage::from_pixel(1, 1, image::Rgba([200, 100, 0, 255]));
        blend(&mut base, &ai, 50, &GrayImage::new(1, 1));
        assert_eq!(base.get_pixel(0, 0).0, [100, 100, 100, 128]);
        // Protegido del todo: la IA no cuenta.
        blend(&mut base, &ai, 100, &GrayImage::from_pixel(1, 1, Luma([255])));
        assert_eq!(base.get_pixel(0, 0).0, [100, 100, 100, 128]);
    }

    #[test]
    fn protects_marked_zones_and_changed_shapes() {
        let img = gradient(10, 10);
        let same = img.resize_exact(40, 40, image::imageops::FilterType::Lanczos3).to_rgba8();
        let other = RgbaImage::from_pixel(40, 40, image::Rgba([255, 255, 255, 255]));
        let free = protection(&img, &same, true, &[], (0, 0), (10, 10));
        assert!(free.pixels().all(|p| p.0[0] < 64));
        assert!(protection(&img, &other, true, &[], (0, 0), (10, 10)).get_pixel(0, 0).0[0] == 255);
        let marked = protection(&img, &same, false, &[[0.5, 0.0, 0.5, 1.0]], (0, 0), (10, 10));
        assert_eq!((marked.get_pixel(4, 0).0[0], marked.get_pixel(5, 0).0[0]), (0, 255));
        // En un recorte, la zona se sitúa respecto a la imagen entera.
        let crop = protection(&img, &same, false, &[[0.5, 0.0, 0.5, 1.0]], (5, 0), (20, 10));
        assert_eq!((crop.get_pixel(4, 0).0[0], crop.get_pixel(5, 0).0[0]), (0, 255));
    }

    /// Prueba con el paquete oficial ya descargado:
    /// `ATELIER_ESR_ZIP=/ruta/al.zip cargo test --lib real_esrgan -- --ignored`
    #[test]
    #[ignore]
    fn real_esrgan_from_the_official_package() {
        let zip = std::env::var("ATELIER_ESR_ZIP").expect("falta ATELIER_ESR_ZIP");
        let dir = std::env::temp_dir().join(format!("atelier-esr-test-{}", std::process::id()));
        extract(&std::fs::read(zip).unwrap(), &dir).unwrap();
        let bin = dir.join(format!("{BIN}{}", std::env::consts::EXE_SUFFIX));
        let img = gradient(12, 8);
        let runner = |mut c: Command| {
            let out = c.output().map_err(|e| e.to_string())?;
            out.status.success().then_some(()).ok_or_else(|| String::from_utf8_lossy(&out.stderr).to_string())
        };
        for model in ["photo", "soft", "art"] {
            for factor in [2, 4] {
                let s = Settings { factor, ai: Some(&bin), model, strength: 100, guard: true, keep: &[] };
                let out = run(&img, &s, &dir.join("tmp"), &runner).unwrap_or_else(|e| panic!("{model} x{factor}: {e}"));
                assert_eq!(out.dimensions(), (12 * factor, 8 * factor), "{model}");
            }
        }
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
