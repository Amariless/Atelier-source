use std::{fs, io, path::Path, process::Command};

fn main() {
    if let Err(e) = stage_tools(Path::new("tools"), Path::new("bundle-tools")) {
        panic!("No se pudieron preparar las herramientas para el paquete: {e}");
    }
    test_manifest();
    tauri_build::build()
}

// tauri-build mete su manifiesto solo en la app. El ejecutable de pruebas importa igual los diálogos de
// Common Controls 6 y sin él Windows no lo carga (0xc0000139). Solo con ATELIER_TEST_MANIFEST y para
// `cargo test --lib`: en la app habría dos manifiestos.
fn test_manifest() {
    println!("cargo:rerun-if-env-changed=ATELIER_TEST_MANIFEST");
    let msvc = std::env::var("CARGO_CFG_TARGET_ENV").is_ok_and(|e| e == "msvc");
    if std::env::var_os("ATELIER_TEST_MANIFEST").is_none() || !msvc {
        return;
    }
    let path = Path::new(&std::env::var("OUT_DIR").unwrap()).join("pruebas.manifest");
    fs::write(&path, r#"<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0">
  <dependency><dependentAssembly>
    <assemblyIdentity type="win32" name="Microsoft.Windows.Common-Controls" version="6.0.0.0"
      processorArchitecture="*" publicKeyToken="6595b64144ccf1df" language="*"/>
  </dependentAssembly></dependency>
</assembly>"#).unwrap();
    println!("cargo:rustc-link-arg=/MANIFEST:EMBED");
    println!("cargo:rustc-link-arg=/MANIFESTINPUT:{}", path.display());
}

// El paquete no toma tools/ sino bundle-tools/, que lleva solo lo que git conoce: lo que haya quedado
// suelto en la carpeta (configuraciones, cachés, registros, proyectos) no puede colarse en un instalador.
fn stage_tools(tools: &Path, out: &Path) -> io::Result<()> {
    println!("cargo:rerun-if-changed={}", tools.display());
    let files = match tracked(tools)? {
        Some(files) => files,
        // Sin repositorio (un .tar.gz del código): todo lo que hay es el código.
        None => walk(tools)?,
    };
    let mut wanted = std::collections::HashSet::new();
    for rel in files {
        let Ok(inside) = Path::new(&rel).strip_prefix(tools) else { continue };
        let from = tools.join(inside);
        if !from.is_file() {
            continue; // Sigue en el índice, pero ya no en la carpeta.
        }
        let to = out.join(inside);
        // Solo se escribe lo que cambió, para no invalidar la compilación.
        if fs::read(&to).ok() != Some(fs::read(&from)?) {
            fs::create_dir_all(to.parent().unwrap_or(out))?;
            fs::copy(&from, &to)?;
        }
        wanted.insert(to);
    }
    if out.is_dir() {
        for stale in walk(out)? {
            if !wanted.contains(Path::new(&stale)) {
                fs::remove_file(stale)?;
            }
        }
    }
    Ok(())
}

/// Archivos de la carpeta que están en git; None si no hay repositorio.
fn tracked(dir: &Path) -> io::Result<Option<Vec<String>>> {
    if !Path::new("../.git").exists() {
        return Ok(None);
    }
    // Lo que se añade o se quita del índice cambia el contenido del paquete.
    if let Ok(o) = Command::new("git").args(["rev-parse", "--git-path", "index"]).output() {
        println!("cargo:rerun-if-changed={}", String::from_utf8_lossy(&o.stdout).trim());
    }
    let o = Command::new("git").args(["ls-files", "-z", "--"]).arg(dir).output()
        .map_err(|e| io::Error::other(format!("no se pudo ejecutar git, que hace falta para saber qué archivos empaquetar: {e}")))?;
    if !o.status.success() || o.stdout.is_empty() {
        // Con repositorio pero sin poder consultarlo no se adivina: falla la compilación.
        return Err(io::Error::other(format!("git ls-files falló: {}", String::from_utf8_lossy(&o.stderr).trim())));
    }
    Ok(Some(o.stdout.split(|&b| b == 0).filter(|p| !p.is_empty()).map(|p| String::from_utf8_lossy(p).into_owned()).collect()))
}

fn walk(dir: &Path) -> io::Result<Vec<String>> {
    let mut found = Vec::new();
    for entry in fs::read_dir(dir)? {
        let path = entry?.path();
        if path.is_dir() {
            found.extend(walk(&path)?);
        } else {
            found.push(path.to_string_lossy().into_owned());
        }
    }
    Ok(found)
}
