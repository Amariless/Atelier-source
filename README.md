<p align="center">
  <img src="docs/banner.png" alt="Atelier" width="100%">
</p>

> **Looking for the app?** Download it from **[Amariless/Atelier](https://github.com/Amariless/Atelier/releases/latest)**. This repository holds the source code.

<p>
  <img src="https://img.shields.io/badge/license-GPL--3.0--or--later-d9822b" alt="GPL-3.0-or-later license">
  <img src="https://img.shields.io/badge/Tauri-2-3d444d" alt="Tauri 2">
  <img src="https://img.shields.io/badge/Rust-backend-3d444d" alt="Rust">
  <img src="https://img.shields.io/badge/JavaScript-no_framework-3d444d" alt="Plain JavaScript">
</p>

Atelier is a desktop app with tools for converting files, PDF, music, pre-production, focus timers, phone sync and system controls. It is built with Tauri 2: a plain JavaScript interface with no framework, and a Rust backend. It runs on Linux and Windows.

## How it works

```mermaid
flowchart LR
  S["Shell · src/<br/>window, themes, welcome,<br/>shared UI kit"]
  T["Tools · src-tauri/tools/&lt;Tool&gt;/<br/>tool.json + ui.js + style.css"]
  U["Your own tools<br/>app data folder"]
  R["Rust backend · src-tauri/src/<br/>convert, PDF, downloads, metadata,<br/>Syncthing, KDE Connect, system"]
  E["External programs<br/>yt-dlp, ffmpeg, Syncthing,<br/>Pandoc, LibreOffice…"]
  S --> T
  S --> U
  T -- "Tauri invoke" --> R
  R -. "downloaded or found on the system" .-> E
```

- **Shell** (`src/`): the main window, themes (`themes.css`, `themes.js`, `theme-shapes.css`; `user-themes.js` imports themes in Sonora's `theme.json` format, as a folder or `.zip`), the welcome guide and shared components (`ui-kit.css`, `ui-controls.js`).
- **Tools** (`src-tauri/tools/<Tool>/`): each tool is a folder with `tool.json`, `ui.js` and `style.css`, loaded when you open it. `tools-order.json` sets the order.
- **Rust backend** (`src-tauri/src/`): one module per area, for example `convert.rs`, `pdfops.rs`, `downloader.rs`, `metadata.rs`, `syncthing.rs`, `kdeconnect.rs`, `systool.rs`.
- **External programs** such as yt-dlp, FFmpeg and Syncthing are downloaded from their own releases when a feature needs them, and checked before use. Others are used only if installed.
- **User data** lives in the app's data folder, never inside `tools/`.

## Build it

You need Node.js, npm and a stable Rust toolchain, plus the [Tauri 2 prerequisites](https://v2.tauri.app/start/prerequisites/) for your system (WebKitGTK on Linux, WebView2 on Windows).

```bash
npm ci
npm run tauri dev       # run with hot reload
npm run tauri build     # installers in src-tauri/target/release/bundle/
```

Checks:

```bash
cargo test --lib --manifest-path src-tauri/Cargo.toml
node scripts/check-themes.mjs
node scripts/check-user-themes.mjs
```

## Project layout

```
src/                         main window, themes, welcome guide, shared components
  lang/                      translations (en.json; Spanish is the source text)
  fonts/                     bundled fonts and their OFL licenses
  crt/                       CRT themes (screen code from cool-retro-term) and their fonts
src-tauri/
  src/                       Rust backend, one module per area
  tools/<Tool>/              one folder per tool
  templates/custom/          templates and guide for your own tools
installers/                  install.sh and install.ps1
scripts/                     release, AppImage fixes, checks
```

## Write your own tool

A custom tool is a folder with a few text files and needs no rebuild. Create one in the app from *Settings → Tools*. The [guide](src-tauri/templates/custom/GUIA.md) (in Spanish, also readable inside the app) covers the structure, the available functions and the `extras/` folder for libraries, scripts and dependencies.

## Translations

The source text is Spanish. English lives in `src/lang/en.json`. [`docs/TRADUCCIONES.md`](docs/TRADUCCIONES.md) (in Spanish) explains how to add a language.

## License

GNU General Public License, version 3 or later: see [LICENSE](LICENSE). You can use, change and share the code; if you distribute a modified version, you must publish its source under the same license. There is no warranty. Versions up to 1.0.0 were released under the MIT license.

The CRT themes use the shaders and theme values of [cool-retro-term](https://github.com/Swordfish90/cool-retro-term) by Filippo Scognamiglio (GPL-3.0-or-later), which is why the whole project moved to the GPL.

Third-party material keeps its own license, listed in [THIRD_PARTY.md](THIRD_PARTY.md): the CRT fonts (each with its own license; four of them are redistributable but not free), the interface fonts (SIL OFL 1.1), Material Symbols icons (Apache 2.0), line icons based on Feather (MIT) and Lucide (ISC), and the WebKitGTK, GTK and GStreamer libraries carried unmodified in the Linux AppImage (LGPL and others). Rust crates and their licenses are in `src-tauri/Cargo.lock`.
