# Third-party material

Atelier's own code is licensed under the GNU General Public License, version 3 or
later (see `LICENSE`). The following material comes from other projects and keeps
its own license.

## CRT screen (the themes in the CRT family)

cool-retro-term, Copyright (c) 2013-2021 Filippo Scognamiglio, GPL-3.0-or-later,
https://github.com/Swordfish90/cool-retro-term. Modified: the shaders, the render
passes, the theme values and the noise texture in `src/crt/` were ported to
WebGL 2 and JavaScript (through Sonora) in December 2026; themes named after
trademarks were renamed with descriptions.

## CRT fonts

In `src/crt/fonts/`, each with its license next to it.

- Terminess, SIL OFL 1.1
- BigBlue Terminal, by VileR, CC BY-SA 4.0 (subset)
- Departure Mono, SIL OFL 1.1
- 3270 font, BSD 3-Clause
- Iosevka, SIL OFL 1.1
- JetBrains Mono, SIL OFL 1.1
- Fira Code, SIL OFL 1.1
- Hack, MIT and Bitstream Vera
- Px IBM VGA 8x16, by VileR (int10h.org), CC BY-SA 4.0 (unmodified)

Four fonts are **not free software**, although their authors allow free
redistribution. They are included unmodified, as separate data files that the GPL
does not cover, and must stay unmodified:

- Pet Me, by Kreative Korporation, Kreative Software Relay Fonts Free Use License 1.2f
- Pet Me 64, by Kreative Korporation, same license
- Print Char 21, by Kreative Korporation, same license
- Atari Classic, by Mark Simonson: freeware that may be redistributed with its
  documentation (`atari-classic.LICENSE.pdf`), and may not be sold or included
  with software that is sold

To build a version with only free material, delete those four: the themes that
use them fall back to JetBrains Mono.

## Interface fonts (SIL Open Font License 1.1)

License texts are in `src/fonts/`.

- Bricolage Grotesque, The Bricolage Grotesque Project Authors
- Hanken Grotesk, The Hanken Grotesk Project Authors
- DM Mono, The DM Mono Project Authors
- JetBrains Mono, The JetBrains Mono Project Authors

## Themes shared with Sonora

The Sonora, Traza, Coral, Musgo, 1-bit and Turbo themes, and the `theme.json`
format Atelier can import, come from Sonora, by the same author. Their fonts are
in `src/fonts/temas/`, each with its license (Turbo reuses the IBM VGA font
listed above):

- Inter, The Inter Project Authors, SIL OFL 1.1
- Space Grotesk, The Space Grotesk Project Authors, SIL OFL 1.1
- Fraunces, The Fraunces Project Authors, SIL OFL 1.1
- Comfortaa, The Comfortaa Project Authors, SIL OFL 1.1
- Outfit, The Outfit Project Authors, SIL OFL 1.1
- IBM Plex Mono, IBM Corp., SIL OFL 1.1
- ChicagoFLF, by Robin Casady, public domain (from @sakun/system.css 0.1.11)

## App icon (not covered by the GPL)

The application icon (`src-tauri/icons/`) comes from Flaticon and keeps its own
terms under the Flaticon license. It is not part of
the GPL grant in `LICENSE`; do not reuse it for another project without getting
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
