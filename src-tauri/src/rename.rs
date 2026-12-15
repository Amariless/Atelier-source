//! Renombrado en masa: cambia el nombre de los archivos sin tocar su extensión.

use std::path::{Path, PathBuf};

use serde::Deserialize;

#[derive(Deserialize)]
pub struct Rename {
    pub path: String,
    /// Nombre nuevo, sin extensión.
    pub stem: String,
}

/// Un nombre que sirve en Windows, macOS y Linux.
pub(crate) fn valid_stem(s: &str) -> bool {
    !s.trim().is_empty()
        && !matches!(s, "." | "..")
        && !s.ends_with(['.', ' '])
        && s.len() <= 200
        && !s.chars().any(|c| c.is_control() || "/\\<>:\"|?*".contains(c))
}

fn key(p: &Path) -> String {
    let s = p.to_string_lossy().to_string();
    if cfg!(any(windows, target_os = "macos")) {
        s.to_lowercase()
    } else {
        s
    }
}

/// Renombra todos o ninguno. Admite intercambios (a -> b mientras b -> a),
/// porque primero aparta cada archivo a un nombre temporal.
#[tauri::command]
pub fn rename_files(items: Vec<Rename>) -> Result<Vec<String>, String> {
    let mut plan: Vec<(PathBuf, PathBuf)> = Vec::new();
    for item in &items {
        let src = PathBuf::from(&item.path);
        let name = src.file_name().and_then(|n| n.to_str()).ok_or("Nombre de archivo no válido")?;
        if !src.is_file() {
            return Err(format!("El archivo ya no existe: {name}"));
        }
        if !valid_stem(&item.stem) {
            return Err(format!("Nombre no válido: «{}»", item.stem));
        }
        // La extensión es lo que sobra tras el nombre (incluye .tar.gz).
        let suffix = &name[crate::convert::stem_of(&src).len()..];
        let dst = src.with_file_name(format!("{}{suffix}", item.stem));
        plan.push((src, dst));
    }

    let sources: std::collections::HashSet<String> = plan.iter().map(|(s, _)| key(s)).collect();
    let mut targets = std::collections::HashSet::new();
    for (src, dst) in &plan {
        let name = dst.file_name().unwrap_or_default().to_string_lossy();
        if !targets.insert(key(dst)) {
            return Err(format!("Dos archivos quedarían con el mismo nombre: {name}"));
        }
        if dst != src && dst.exists() && !sources.contains(&key(dst)) {
            return Err(format!("Ya existe un archivo llamado {name}"));
        }
    }

    let moving: Vec<usize> = (0..plan.len()).filter(|&i| plan[i].0 != plan[i].1).collect();
    let temp = |i: usize| plan[i].0.with_file_name(format!(".atelier-ren-{}-{i}", std::process::id()));
    // Cada paso hecho se anota para poder volver atrás.
    let mut done: Vec<(PathBuf, PathBuf)> = Vec::new();
    let steps = moving
        .iter()
        .map(|&i| (plan[i].0.clone(), temp(i)))
        .chain(moving.iter().map(|&i| (temp(i), plan[i].1.clone())));
    for (from, to) in steps {
        if let Err(e) = std::fs::rename(&from, &to) {
            for (a, b) in done.iter().rev() {
                let _ = std::fs::rename(b, a);
            }
            return Err(format!("No se pudo renombrar: {e}"));
        }
        done.push((from, to));
    }
    Ok(plan.into_iter().map(|(_, d)| d.to_string_lossy().to_string()).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dir(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("atelier-ren-test-{}-{tag}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }
    fn item(p: &Path, stem: &str) -> Rename {
        Rename { path: p.to_string_lossy().to_string(), stem: stem.into() }
    }

    #[test]
    fn swaps_and_keeps_extensions() {
        let d = dir("swap");
        let (a, b, c) = (d.join("a.txt"), d.join("b.txt"), d.join("c.tar.gz"));
        std::fs::write(&a, "A").unwrap();
        std::fs::write(&b, "B").unwrap();
        std::fs::write(&c, "C").unwrap();
        let out = rename_files(vec![item(&a, "b"), item(&b, "a"), item(&c, "copia")]).unwrap();
        assert_eq!(std::fs::read_to_string(d.join("b.txt")).unwrap(), "A");
        assert_eq!(std::fs::read_to_string(d.join("a.txt")).unwrap(), "B");
        assert!(out[2].ends_with("copia.tar.gz"));
        std::fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn refuses_to_overwrite_and_leaves_everything() {
        let d = dir("over");
        let (a, b) = (d.join("a.txt"), d.join("otro.txt"));
        std::fs::write(&a, "A").unwrap();
        std::fs::write(&b, "B").unwrap();
        assert!(rename_files(vec![item(&a, "otro")]).is_err());
        assert!(rename_files(vec![item(&a, "../fuera")]).is_err());
        assert!(rename_files(vec![item(&a, "x"), item(&b, "x")]).is_err());
        assert_eq!(std::fs::read_to_string(&a).unwrap(), "A");
        assert_eq!(std::fs::read_to_string(&b).unwrap(), "B");
        std::fs::remove_dir_all(&d).unwrap();
    }
}
