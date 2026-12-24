# Third-party material

Atelier's own code is MIT licensed (see `LICENSE`). The following material comes
from other projects and keeps its own license.

## Fonts (SIL Open Font License 1.1)

License texts are in `src/fonts/`.

- Bricolage Grotesque, The Bricolage Grotesque Project Authors
- Hanken Grotesk, The Hanken Grotesk Project Authors
- DM Mono, The DM Mono Project Authors
- JetBrains Mono, The JetBrains Mono Project Authors
- Orbitron, The Orbitron Project Authors

## App icon (not covered by the MIT license)

The application icon (`src-tauri/icons/`) comes from Flaticon and keeps its own
terms under the Flaticon license. It is not part of
the MIT grant in `LICENSE`; do not reuse it for another project without getting
it from the source under those terms.

[Graphic design icons created by Magnific - Flaticon](https://www.flaticon.es/iconos-gratis/diseno-grafico)

Original: https://www.flaticon.es/icono-gratis/disenador-grafico_2779775

## Icons

- Material Symbols by Google, Apache License 2.0 (`licenses/Apache-2.0.txt`).
  Used by the SVG files under `src-tauri/tools/*/icons/` and
  `src-tauri/tools/_shared_icons/`.
- Some line icons in `src/icons.js` follow the shapes of Feather (MIT,
  Copyright Cole Bemis) and Lucide (ISC, Lucide Contributors).

## Programs that are downloaded or used, not bundled

yt-dlp, FFmpeg, Syncthing and Real-ESRGAN are fetched from their own releases
when a feature needs them, or taken from the system. ImageMagick, LibreOffice,
Pandoc, Calibre, 7-Zip, Ghostscript, Tesseract, Assimp and KDE Connect are used
only if installed. Each one is under its own license.

## Libraries

Rust crates and their licenses are listed in `src-tauri/Cargo.lock`.

The Linux AppImage also carries unmodified libraries from Ubuntu 22.04, so that
audio and video previews work on any distribution: WebKitGTK, GTK and GStreamer
(LGPL and others). Their license texts are inside the AppImage under
`usr/share/doc/`, and their source code is in the Ubuntu archive
(https://launchpad.net/ubuntu/jammy).

Its FFmpeg libraries are built from the FFmpeg 4.4.8 release with decoders only
(`scripts/ffmpeg-minimal.sh` has the exact options), under LGPL 2.1 or later.
Source: https://ffmpeg.org/releases/ffmpeg-4.4.8.tar.xz

The AppImage starts with the runtime from
https://github.com/AppImage/type2-runtime (MIT, with libfuse under LGPL 2.1 and
squashfuse under BSD), release 20251108.
