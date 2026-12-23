//! Programas externos opcionales: dónde están, qué aportan y cómo instalarlos
//! sin tener que escribir comandos.
//!
//! Atelier no incluye ni descarga estos programas por su cuenta: usa los que
//! encuentre y, cuando alguien pulsa "Instalar" y lo confirma, se lo pide al
//! instalador del sistema (winget en Windows, Homebrew en macOS, el gestor de
//! paquetes en Linux). Siempre queda la página oficial como alternativa.

use std::io::{BufRead, BufReader};
use std::path::PathBuf;
use std::process::Stdio;

use serde::Serialize;
use tauri::{AppHandle, Emitter};

pub struct Spec {
    pub id: &'static str,
    pub name: &'static str,
    /// Nombres del ejecutable, en orden de preferencia.
    bins: &'static [&'static str],
    /// Subcarpetas de "Archivos de programa" donde suele quedar en Windows.
    /// Un "*" al final de un tramo admite la versión (p. ej. "ImageMagick-*").
    windows_dirs: &'static [&'static str],
    winget: &'static str,
    brew: &'static str,
    pacman: &'static [&'static str],
    apt: &'static [&'static str],
    dnf: &'static [&'static str],
    pub url: &'static str,
    /// Qué añade, en una línea.
    pub adds: &'static str,
}

pub const ENGINES: &[Spec] = &[
    Spec {
        id: "ffmpeg", name: "FFmpeg", bins: &["ffmpeg"], windows_dirs: &["ffmpeg/bin"],
        winget: "Gyan.FFmpeg", brew: "ffmpeg", pacman: &["ffmpeg"], apt: &["ffmpeg"], dnf: &["ffmpeg-free"],
        url: "https://ffmpeg.org/download.html", adds: "Audio, video y subtítulos",
    },
    Spec {
        id: "magick", name: "ImageMagick", bins: &["magick", "convert"], windows_dirs: &["ImageMagick-*"],
        winget: "ImageMagick.ImageMagick", brew: "imagemagick", pacman: &["imagemagick"], apt: &["imagemagick"], dnf: &["ImageMagick"],
        url: "https://imagemagick.org/script/download.php", adds: "Fotos RAW, HEIC, AVIF, PSD, JPEG XL y cientos de imágenes más",
    },
    Spec {
        id: "office", name: "LibreOffice", bins: &["soffice", "libreoffice"], windows_dirs: &["LibreOffice/program"],
        winget: "TheDocumentFoundation.LibreOffice", brew: "libreoffice", pacman: &["libreoffice-fresh"], apt: &["libreoffice"], dnf: &["libreoffice"],
        url: "https://www.libreoffice.org/download/download-libreoffice/", adds: "Word, Excel, PowerPoint, Visio y más, a PDF y entre sí",
    },
    Spec {
        id: "pandoc", name: "Pandoc", bins: &["pandoc"], windows_dirs: &["Pandoc"],
        winget: "JohnMacFarlane.Pandoc", brew: "pandoc", pacman: &["pandoc-cli"], apt: &["pandoc"], dnf: &["pandoc"],
        url: "https://pandoc.org/installing.html", adds: "Documentos de texto: Markdown, DOCX, EPUB, LaTeX y similares",
    },
    Spec {
        id: "calibre", name: "Calibre", bins: &["ebook-convert"], windows_dirs: &["Calibre2"],
        winget: "calibre.calibre", brew: "calibre", pacman: &["calibre"], apt: &["calibre"], dnf: &["calibre"],
        url: "https://calibre-ebook.com/download", adds: "Libros electrónicos: MOBI, AZW3, FB2, cómics",
    },
    Spec {
        id: "sevenzip", name: "7-Zip", bins: &["7z", "7zz", "7za"], windows_dirs: &["7-Zip"],
        winget: "7zip.7zip", brew: "sevenzip", pacman: &["7zip"], apt: &["7zip"], dnf: &["7zip"],
        url: "https://www.7-zip.org/download.html", adds: "7Z, RAR, ISO, CAB y otros comprimidos",
    },
    Spec {
        id: "ghostscript", name: "Ghostscript", bins: &["gs", "gswin64c", "gswin32c"], windows_dirs: &["gs/gs*/bin"],
        winget: "ArtifexSoftware.GhostScript", brew: "ghostscript", pacman: &["ghostscript"], apt: &["ghostscript"], dnf: &["ghostscript"],
        url: "https://ghostscript.com/releases/gsdnld.html", adds: "EPS y PostScript; escala de grises sin perder el texto",
    },
    Spec {
        id: "tesseract", name: "Tesseract OCR", bins: &["tesseract"], windows_dirs: &["Tesseract-OCR"],
        winget: "UB-Mannheim.TesseractOCR", brew: "tesseract tesseract-lang",
        pacman: &["tesseract", "tesseract-data-eng", "tesseract-data-spa"],
        apt: &["tesseract-ocr", "tesseract-ocr-spa"], dnf: &["tesseract", "tesseract-langpack-spa"],
        url: "https://tesseract-ocr.github.io/tessdoc/Installation.html", adds: "Reconocer el texto de escaneos y fotos",
    },
    Spec {
        id: "assimp", name: "Assimp", bins: &["assimp"], windows_dirs: &["Assimp/bin/x64"],
        winget: "", brew: "assimp", pacman: &["assimp"], apt: &["assimp-utils"], dnf: &["assimp"],
        url: "https://github.com/assimp/assimp/releases", adds: "Modelos 3D: FBX, OBJ, glTF, STL y más",
    },
    // No está en los gestores de paquetes: Atelier descarga el paquete oficial.
    Spec {
        id: crate::upscale::ENGINE_ID, name: "Real-ESRGAN", bins: &[crate::upscale::BIN], windows_dirs: &[],
        winget: "", brew: "", pacman: &[], apt: &[], dnf: &[],
        url: "https://github.com/xinntao/Real-ESRGAN", adds: "Aumentar la resolución de imágenes con inteligencia artificial",
    },
];

fn spec(id: &str) -> Option<&'static Spec> {
    ENGINES.iter().find(|e| e.id == id)
}

/// Carpetas donde buscar además del PATH.
fn extra_dirs(s: &Spec) -> Vec<PathBuf> {
    #[allow(unused_mut)]
    let mut dirs = vec![crate::downloader::ytdlp_data_dir()];
    if s.id == crate::upscale::ENGINE_ID {
        dirs.push(crate::downloader::ytdlp_data_dir().join(s.id));
    }
    #[cfg(windows)]
    {
        // Lo recién instalado con winget aparece aquí sin reiniciar la app.
        if let Some(local) = std::env::var_os("LOCALAPPDATA") {
            let local = PathBuf::from(local);
            dirs.push(local.join("Microsoft").join("WinGet").join("Links"));
            dirs.push(local.join("Pandoc"));
        }
        for var in ["ProgramFiles", "ProgramFiles(x86)"] {
            let Some(base) = std::env::var_os(var) else { continue };
            for pattern in s.windows_dirs {
                let mut found = vec![PathBuf::from(&base)];
                for part in pattern.split('/') {
                    if let Some(prefix) = part.strip_suffix('*') {
                        found = found
                            .iter()
                            .flat_map(|d| std::fs::read_dir(d).into_iter().flatten().flatten())
                            .filter(|e| e.file_name().to_string_lossy().starts_with(prefix))
                            .map(|e| e.path())
                            .collect();
                    } else {
                        found = found.into_iter().map(|d| d.join(part)).collect();
                    }
                }
                dirs.extend(found);
            }
        }
    }
    #[cfg(target_os = "macos")]
    {
        dirs.push(PathBuf::from("/opt/homebrew/bin"));
        dirs.push(PathBuf::from("/usr/local/bin"));
        dirs.push(PathBuf::from("/Applications/LibreOffice.app/Contents/MacOS"));
        dirs.push(PathBuf::from("/Applications/calibre.app/Contents/MacOS"));
    }
    let _ = s.windows_dirs;
    dirs
}

fn find_bin(names: &[&str], extra: &[PathBuf]) -> Option<PathBuf> {
    let mut dirs: Vec<PathBuf> = std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default()).collect();
    dirs.extend(extra.iter().cloned());
    for name in names {
        // En Windows, "convert.exe" es una utilidad del sistema, no ImageMagick.
        if cfg!(windows) && *name == "convert" {
            continue;
        }
        let file = format!("{name}{}", std::env::consts::EXE_SUFFIX);
        for d in &dirs {
            let p = d.join(&file);
            if p.is_file() {
                return Some(p);
            }
        }
    }
    None
}

pub fn find(id: &str) -> Option<PathBuf> {
    let s = spec(id)?;
    find_bin(s.bins, &extra_dirs(s))
}

#[derive(Clone, Copy, PartialEq)]
enum Manager {
    Winget,
    Brew,
    Pacman,
    Apt,
    Dnf,
}

fn manager() -> Option<(Manager, PathBuf)> {
    let list: &[(Manager, &str)] = if cfg!(windows) {
        &[(Manager::Winget, "winget")]
    } else if cfg!(target_os = "macos") {
        &[(Manager::Brew, "brew")]
    } else {
        &[(Manager::Pacman, "pacman"), (Manager::Apt, "apt-get"), (Manager::Dnf, "dnf")]
    };
    let extra = if cfg!(target_os = "macos") {
        vec![PathBuf::from("/opt/homebrew/bin"), PathBuf::from("/usr/local/bin")]
    } else if cfg!(windows) {
        std::env::var_os("LOCALAPPDATA")
            .map(|l| vec![PathBuf::from(l).join("Microsoft").join("WindowsApps")])
            .unwrap_or_default()
    } else {
        Vec::new()
    };
    list.iter().find_map(|(m, bin)| find_bin(&[bin], &extra).map(|p| (*m, p)))
}

/// La orden exacta que instalaría el programa, para enseñarla antes de nada.
fn install_command(s: &Spec) -> Option<Vec<String>> {
    let (m, bin) = manager()?;
    // Sin paquete conocido en winget: solo queda la página oficial.
    if m == Manager::Winget && s.winget.is_empty() {
        return None;
    }
    let bin = bin.to_string_lossy().to_string();
    let own = |v: &[&str]| v.iter().map(|x| x.to_string()).collect::<Vec<_>>();
    let mut cmd = match m {
        Manager::Winget => vec![bin, "install".into(), "--exact".into(), "--id".into(), s.winget.into(),
            "--accept-source-agreements".into(), "--accept-package-agreements".into()],
        Manager::Brew => {
            let mut v = vec![bin, "install".into()];
            v.extend(s.brew.split(' ').map(String::from));
            v
        }
        // En Linux hace falta permiso de administrador: lo pide el sistema.
        Manager::Pacman => [own(&["pkexec"]), vec![bin], own(&["-S", "--needed", "--noconfirm"]), own(s.pacman)].concat(),
        Manager::Apt => [own(&["pkexec"]), vec![bin], own(&["install", "-y"]), own(s.apt)].concat(),
        Manager::Dnf => [own(&["pkexec"]), vec![bin], own(&["install", "-y"]), own(s.dnf)].concat(),
    };
    if cmd.first().map(String::as_str) == Some("pkexec") {
        cmd[0] = find_bin(&["pkexec"], &[])?.to_string_lossy().to_string();
    }
    Some(cmd)
}

/// La orden tal como la escribiría una persona (sin rutas completas).
fn readable(cmd: &[String]) -> String {
    cmd.iter()
        .map(|part| {
            std::path::Path::new(part)
                .file_stem()
                .filter(|_| part.contains(std::path::MAIN_SEPARATOR))
                .map(|s| s.to_string_lossy().to_string())
                .unwrap_or_else(|| part.clone())
        })
        .collect::<Vec<_>>()
        .join(" ")
}

#[derive(Serialize)]
pub struct EngineStatus {
    pub id: String,
    pub name: String,
    pub available: bool,
    pub path: Option<String>,
    pub adds: String,
    /// Se puede instalar con un botón.
    pub installable: bool,
    /// Lo descarga Atelier (no un gestor de paquetes); `command` es el archivo.
    pub download: bool,
    pub command: String,
    pub url: String,
}

#[tauri::command]
pub fn engine_list() -> Vec<EngineStatus> {
    ENGINES
        .iter()
        .map(|s| {
            let path = find(s.id);
            let download = s.id == crate::upscale::ENGINE_ID;
            let command = if download { None } else { install_command(s) };
            let note = if download { crate::upscale::download_note() } else { command.as_deref().map(readable).unwrap_or_default() };
            EngineStatus {
                id: s.id.into(),
                name: s.name.into(),
                available: path.is_some(),
                path: path.map(|p| p.to_string_lossy().to_string()),
                adds: s.adds.into(),
                installable: download || command.is_some(),
                download,
                command: note,
                url: s.url.into(),
            }
        })
        .collect()
}

/// Instala un motor. Solo se llama después de que la persona lo confirme en la
/// interfaz; va avisando el avance con el evento "engine-install".
#[tauri::command]
pub async fn engine_install(app: AppHandle, id: String) -> Result<(), String> {
    if id == crate::upscale::ENGINE_ID {
        return crate::upscale::install(&app).await;
    }
    tauri::async_runtime::spawn_blocking(move || {
        let s = spec(&id).ok_or("Motor desconocido")?;
        let parts = install_command(s).ok_or("No se encontró un instalador en este equipo. Usa la página oficial.")?;
        let mut cmd = crate::hostenv::std_command(&parts[0]);
        cmd.args(&parts[1..]).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x08000000);
        }
        let mut child = cmd.spawn().map_err(|e| format!("No se pudo iniciar el instalador: {e}"))?;
        let stderr = child.stderr.take();
        let errors = std::thread::spawn(move || {
            stderr
                .map(|e| BufReader::new(e).lines().map_while(Result::ok).collect::<Vec<_>>())
                .unwrap_or_default()
        });
        if let Some(out) = child.stdout.take() {
            for line in BufReader::new(out).lines().map_while(Result::ok) {
                let line = line.trim();
                // winget dibuja barras con retornos de carro: solo interesa texto.
                if line.chars().filter(|c| c.is_alphabetic()).count() > 3 {
                    let _ = app.emit("engine-install", serde_json::json!({ "id": id, "line": line }));
                }
            }
        }
        let status = child.wait().map_err(|e| e.to_string())?;
        let errors = errors.join().unwrap_or_default();
        if status.success() {
            return Ok(());
        }
        let tail = errors.iter().rev().take(3).rev().cloned().collect::<Vec<_>>().join("\n");
        Err(match status.code() {
            // pkexec: la persona cerró la ventana de contraseña o no tiene permiso.
            Some(126) | Some(127) if cfg!(target_os = "linux") => "No se concedió el permiso de administrador".to_string(),
            _ if tail.is_empty() => "El instalador terminó con error".to_string(),
            _ => tail,
        })
    })
    .await
    .map_err(|e| format!("La instalación falló: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_engine_has_a_way_to_install() {
        for s in ENGINES.iter().filter(|s| s.id != crate::upscale::ENGINE_ID) {
            assert!(!s.brew.is_empty() && !s.pacman.is_empty() && !s.apt.is_empty() && !s.dnf.is_empty(), "{}", s.id);
            assert!(s.url.starts_with("https://"), "{}", s.id);
        }
    }

    #[test]
    fn command_is_readable() {
        let sep = std::path::MAIN_SEPARATOR;
        let cmd = vec![format!("{sep}usr{sep}bin{sep}pkexec"), format!("{sep}usr{sep}bin{sep}pacman"), "-S".into(), "ffmpeg".into()];
        assert_eq!(readable(&cmd), "pkexec pacman -S ffmpeg");
    }
}
