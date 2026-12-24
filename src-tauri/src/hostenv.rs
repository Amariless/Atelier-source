//! Programas del sistema lanzados desde Atelier.
//!
//! El lanzador del AppImage apunta LD_LIBRARY_PATH, PYTHONHOME, QT_PLUGIN_PATH y
//! otras variables hacia dentro del paquete. Heredadas por un programa del
//! sistema (LibreOffice, yt-dlp, KDE Connect...) lo hacen fallar, así que se
//! quitan antes de lanzarlo. Fuera de un AppImage no cambia nada.

#[cfg(not(windows))]
use std::path::PathBuf;

pub trait HostEnv {
    fn host_env(&mut self) -> &mut Self;
}

macro_rules! host_env {
    ($command:ty) => {
        impl HostEnv for $command {
            fn host_env(&mut self) -> &mut Self {
                let (remove, set) = crate::user_tools::appimage_env();
                for key in remove {
                    self.env_remove(key);
                }
                self.envs(set)
            }
        }
    };
}
host_env!(std::process::Command);
host_env!(tokio::process::Command);

pub fn std_command(program: impl AsRef<std::ffi::OsStr>) -> std::process::Command {
    let mut c = std::process::Command::new(program);
    c.host_env();
    c
}

pub fn tokio_command(program: impl AsRef<std::ffi::OsStr>) -> tokio::process::Command {
    let mut c = tokio::process::Command::new(program);
    c.host_env();
    c
}

/// Dónde está un programa del sistema. No usa `which`, que no viene en todas
/// las distribuciones, ni mira dentro del AppImage.
#[cfg(not(windows))]
pub fn on_path(name: &str) -> Option<PathBuf> {
    let appdir = std::env::var("APPDIR").ok().filter(|d| !d.is_empty());
    let file = format!("{name}{}", std::env::consts::EXE_SUFFIX);
    std::env::split_paths(&std::env::var_os("PATH")?)
        .filter(|dir| !appdir.as_deref().is_some_and(|a| dir.starts_with(a)))
        .map(|dir| dir.join(&file))
        .find(|path| runnable(path))
}

#[cfg(not(windows))]
fn runnable(path: &std::path::Path) -> bool {
    let Ok(meta) = std::fs::metadata(path) else { return false };
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.is_file() && meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    meta.is_file()
}

#[cfg(all(test, unix))]
mod tests {
    #[test]
    fn finds_programs_without_which() {
        assert!(super::on_path("sh").is_some_and(|p| p.ends_with("sh")));
        assert!(super::on_path("atelier-no-existe").is_none());
    }
}
