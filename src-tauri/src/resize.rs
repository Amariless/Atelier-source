//! Cambio de tamaño de imágenes con `fast_image_resize` (instrucciones SIMD, de 4 a 9
//! veces más rápido que `image::imageops::resize` en una imagen de 12 MP).
//!
//! Solo se usa para imágenes de 8 bits por canal, que son casi todas. Las de 16 bits o
//! en coma flotante siguen por `image`, para no perder precisión al reducirlas.

use fast_image_resize::{images::{Image, ImageRef}, FilterType, PixelType, ResizeAlg, ResizeOptions, Resizer};
use image::{DynamicImage, GrayImage, RgbImage, RgbaImage};

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Filter {
    /// El de mejor calidad: ampliar y reducir fotos.
    Lanczos3,
    /// Triángulo: máscaras y miniaturas, donde la calidad máxima no se nota.
    Triangle,
}

impl Filter {
    fn fir(self) -> FilterType {
        match self {
            Filter::Lanczos3 => FilterType::Lanczos3,
            Filter::Triangle => FilterType::Bilinear,
        }
    }
    fn image(self) -> image::imageops::FilterType {
        match self {
            Filter::Lanczos3 => image::imageops::FilterType::Lanczos3,
            Filter::Triangle => image::imageops::FilterType::Triangle,
        }
    }
}

/// Redimensiona un búfer de 8 bits. `None` si la biblioteca no puede (el que llama
/// recurre entonces a `image`).
fn run(raw: &[u8], (w, h): (u32, u32), (nw, nh): (u32, u32), pixel: PixelType, filter: Filter) -> Option<Vec<u8>> {
    let src = ImageRef::new(w, h, raw, pixel).ok()?;
    let mut dst = Image::new(nw, nh, pixel);
    // Con transparencia, la biblioteca premultiplica antes de mezclar los píxeles:
    // el borde de una imagen con alfa no se tiñe del color que hay debajo.
    let options = ResizeOptions::new().resize_alg(ResizeAlg::Convolution(filter.fir()));
    Resizer::new().resize(&src, &mut dst, &options).ok()?;
    Some(dst.into_vec())
}

pub fn resize_rgba(img: &RgbaImage, nw: u32, nh: u32, filter: Filter) -> RgbaImage {
    if (nw, nh) == img.dimensions() { return img.clone(); }
    run(img.as_raw(), img.dimensions(), (nw, nh), PixelType::U8x4, filter)
        .and_then(|v| RgbaImage::from_raw(nw, nh, v))
        .unwrap_or_else(|| image::imageops::resize(img, nw, nh, filter.image()))
}

pub fn resize_gray(img: &GrayImage, nw: u32, nh: u32, filter: Filter) -> GrayImage {
    if (nw, nh) == img.dimensions() { return img.clone(); }
    run(img.as_raw(), img.dimensions(), (nw, nh), PixelType::U8, filter)
        .and_then(|v| GrayImage::from_raw(nw, nh, v))
        .unwrap_or_else(|| image::imageops::resize(img, nw, nh, filter.image()))
}

/// Como `DynamicImage::resize_exact`.
pub fn resize_exact(img: &DynamicImage, nw: u32, nh: u32, filter: Filter) -> DynamicImage {
    let size = (img.width(), img.height());
    let fast = match img {
        DynamicImage::ImageRgba8(i) => run(i.as_raw(), size, (nw, nh), PixelType::U8x4, filter)
            .and_then(|v| RgbaImage::from_raw(nw, nh, v)).map(DynamicImage::ImageRgba8),
        DynamicImage::ImageRgb8(i) => run(i.as_raw(), size, (nw, nh), PixelType::U8x3, filter)
            .and_then(|v| RgbImage::from_raw(nw, nh, v)).map(DynamicImage::ImageRgb8),
        DynamicImage::ImageLuma8(i) => run(i.as_raw(), size, (nw, nh), PixelType::U8, filter)
            .and_then(|v| GrayImage::from_raw(nw, nh, v)).map(DynamicImage::ImageLuma8),
        _ => None,
    };
    fast.unwrap_or_else(|| img.resize_exact(nw, nh, filter.image()))
}

/// Como `DynamicImage::resize`: cabe en `max_w` x `max_h` sin deformarse.
pub fn resize_fit(img: &DynamicImage, max_w: u32, max_h: u32, filter: Filter) -> DynamicImage {
    let (w, h) = (img.width() as u64, img.height() as u64);
    // El lado que más limita manda; el otro sale proporcional, redondeado.
    let (nw, nh) = if w * max_h as u64 >= h * max_w as u64 {
        (max_w as u64, ((h * max_w as u64 + w / 2) / w).max(1))
    } else {
        (((w * max_h as u64 + h / 2) / h).max(1), max_h as u64)
    };
    resize_exact(img, nw as u32, nh as u32, filter)
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::Rgba;

    /// Diferencia media por canal entre dos imágenes del mismo tamaño.
    fn mean_diff(a: &[u8], b: &[u8]) -> f64 {
        assert_eq!(a.len(), b.len());
        a.iter().zip(b).map(|(x, y)| x.abs_diff(*y) as f64).sum::<f64>() / a.len() as f64
    }

    fn photo_like(w: u32, h: u32) -> RgbaImage {
        // Degradado con textura y bordes duros: lo difícil para un reescalador.
        RgbaImage::from_fn(w, h, |x, y| {
            let edge = if (x / 17 + y / 13) % 2 == 0 { 40 } else { 0 };
            Rgba([((x * 255 / w) as u8).saturating_add(edge), ((y * 255 / h) as u8), (((x ^ y) % 64) * 4) as u8, 255])
        })
    }

    #[test]
    fn looks_the_same_as_the_image_crate() {
        let img = photo_like(640, 480);
        for (nw, nh) in [(320, 240), (160, 120), (1280, 960), (333, 211)] {
            for filter in [Filter::Lanczos3, Filter::Triangle] {
                let ours = resize_rgba(&img, nw, nh, filter);
                let reference = image::imageops::resize(&img, nw, nh, filter.image());
                assert_eq!(ours.dimensions(), (nw, nh));
                // Por debajo de 1,5 niveles de 255 no se distingue a simple vista.
                let d = mean_diff(ours.as_raw(), reference.as_raw());
                assert!(d < 1.5, "{filter:?} {nw}x{nh}: diferencia media {d:.3}");
            }
        }
    }

    #[test]
    fn keeps_transparent_edges_clean() {
        // Un círculo opaco rojo sobre fondo transparente "negro": sin premultiplicar,
        // el borde saldría oscuro.
        let img = RgbaImage::from_fn(200, 200, |x, y| {
            let (dx, dy) = (x as i32 - 100, y as i32 - 100);
            if dx * dx + dy * dy < 80 * 80 { Rgba([255, 0, 0, 255]) } else { Rgba([0, 0, 0, 0]) }
        });
        let out = resize_rgba(&img, 100, 100, Filter::Lanczos3);
        for p in out.pixels().filter(|p| p.0[3] > 20) {
            // Donde hay algo visible, el color sigue siendo rojo puro.
            assert!(p.0[0] >= 245 && p.0[1] <= 10 && p.0[2] <= 10, "borde teñido: {:?}", p.0);
        }
    }

    #[test]
    fn fit_matches_image_crate_dimensions() {
        for (w, h, m) in [(4000, 3000, 1600), (3000, 4000, 1600), (1000, 1000, 256), (999, 333, 100), (5, 4000, 256)] {
            let img = DynamicImage::ImageRgb8(RgbImage::new(w, h));
            let ours = resize_fit(&img, m, m, Filter::Lanczos3);
            let reference = img.resize(m, m, image::imageops::FilterType::Lanczos3);
            assert_eq!((ours.width(), ours.height()), (reference.width(), reference.height()), "{w}x{h} -> {m}");
        }
    }

    #[test]
    fn sixteen_bit_images_keep_their_depth() {
        let img = DynamicImage::ImageRgba16(image::ImageBuffer::from_pixel(64, 64, Rgba([40000u16, 20000, 10000, 65535])));
        let out = resize_exact(&img, 32, 32, Filter::Lanczos3);
        assert!(matches!(out, DynamicImage::ImageRgba16(_)));
    }

    #[test]
    fn gray_masks_resize() {
        let mask = GrayImage::from_fn(10, 10, |x, _| image::Luma([if x < 5 { 0 } else { 255 }]));
        let big = resize_gray(&mask, 40, 40, Filter::Triangle);
        assert_eq!(big.dimensions(), (40, 40));
        assert_eq!(big.get_pixel(0, 20).0[0], 0);
        assert_eq!(big.get_pixel(39, 20).0[0], 255);
    }
}
