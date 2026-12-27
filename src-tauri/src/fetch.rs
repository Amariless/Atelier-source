//! Descarga de programas desde la última versión publicada en GitHub por su
//! propio proyecto: se comprueba la suma SHA-256 que publica y se reintenta
//! cuando la red falla. Nada se ejecuta sin esa comprobación.

use std::time::Duration;

use sha2::{Digest, Sha256};

const ATTEMPTS: u32 = 3;

fn client() -> Result<reqwest::Client, String> {
    // Sin límite total: en una conexión lenta una descarga grande tarda, lo
    // que no se admite es que se quede parada.
    reqwest::Client::builder()
        .user_agent("Atelier")
        .connect_timeout(Duration::from_secs(20))
        .read_timeout(Duration::from_secs(60))
        .build()
        .map_err(|e| e.to_string())
}

/// Errores de red y respuestas del servidor que merecen otro intento.
enum Failure {
    Retry(String),
    Final(String),
}

async fn get_once(client: &reqwest::Client, url: &str) -> Result<Vec<u8>, Failure> {
    let response = client.get(url).send().await.map_err(|e| Failure::Retry(e.to_string()))?;
    let status = response.status();
    if status.is_server_error() || status.as_u16() == 429 {
        return Err(Failure::Retry(format!("el servidor respondió {status}")));
    }
    if !status.is_success() {
        // GitHub limita las consultas sin cuenta y responde 403.
        return Err(Failure::Final(format!("el servidor respondió {status}")));
    }
    response.bytes().await.map(|b| b.to_vec()).map_err(|e| Failure::Retry(e.to_string()))
}

async fn get(client: &reqwest::Client, url: &str) -> Result<Vec<u8>, String> {
    let mut attempt = 1;
    loop {
        match get_once(client, url).await {
            Ok(bytes) => return Ok(bytes),
            Err(Failure::Final(e)) => return Err(e),
            Err(Failure::Retry(e)) if attempt >= ATTEMPTS => return Err(e),
            Err(Failure::Retry(_)) => {
                tokio::time::sleep(Duration::from_secs(u64::from(attempt) * 2)).await;
                attempt += 1;
            }
        }
    }
}

/// Suma de un archivo en una lista con líneas «suma  nombre» (también dentro de
/// un bloque firmado con PGP, como la de Syncthing).
pub fn checksum_for(list: &str, name: &str) -> Option<String> {
    list.lines().find_map(|line| {
        let mut parts = line.split_whitespace();
        let (sum, file) = (parts.next()?, parts.next()?);
        (file.trim_start_matches('*') == name && sum.len() == 64).then(|| sum.to_ascii_lowercase())
    })
}

pub fn verify(bytes: &[u8], expected: &str) -> Result<(), String> {
    if format!("{:x}", Sha256::digest(bytes)) == expected {
        Ok(())
    } else {
        Err("el archivo descargado no coincide con su suma de verificación".to_string())
    }
}

/// Baja de la última versión de `repo` el archivo que elija `pick` y lo
/// comprueba contra la lista `sums` de la misma versión.
pub async fn latest_release_file(repo: &str, pick: impl Fn(&str) -> bool, sums: &str) -> Result<Vec<u8>, String> {
    let client = client()?;
    let release = get(&client, &format!("https://api.github.com/repos/{repo}/releases/latest")).await?;
    let release: serde_json::Value = serde_json::from_slice(&release).map_err(|e| e.to_string())?;
    let assets = release["assets"].as_array().ok_or("la respuesta de GitHub no trae archivos")?;
    let url_of = |wanted: &dyn Fn(&str) -> bool| {
        assets.iter().find_map(|a| {
            let name = a["name"].as_str()?;
            wanted(name).then(|| Some((name.to_string(), a["browser_download_url"].as_str()?.to_string())))?
        })
    };
    let (name, url) = url_of(&pick).ok_or("la última versión no trae un archivo para este sistema")?;
    // Sin lista de sumas (`sums` vacío), vale la que GitHub publica de cada archivo.
    let expected = if sums.is_empty() {
        let digest = assets.iter().find(|a| a["name"].as_str() == Some(&name)).and_then(|a| a["digest"].as_str());
        digest.and_then(|d| d.strip_prefix("sha256:")).ok_or("la versión no publica sumas de verificación")?.to_string()
    } else {
        let (_, sums_url) = url_of(&|n| n == sums).ok_or("la versión no publica sumas de verificación")?;
        let list = String::from_utf8_lossy(&get(&client, &sums_url).await?).into_owned();
        checksum_for(&list, &name).ok_or("la lista de sumas no incluye el archivo")?
    };

    // Una descarga cortada o dañada se vuelve a pedir una vez.
    let bytes = get(&client, &url).await?;
    if verify(&bytes, &expected).is_ok() {
        return Ok(bytes);
    }
    let bytes = get(&client, &url).await?;
    verify(&bytes, &expected)?;
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn checksum_lists() {
        let a = "a".repeat(64);
        let b = "B".repeat(64);
        let list = format!("-----BEGIN PGP SIGNED MESSAGE-----\nHash: SHA256\n\n{a}  syncthing-linux-amd64-v1.tar.gz\n{b} *yt-dlp_linux\n");
        assert_eq!(checksum_for(&list, "syncthing-linux-amd64-v1.tar.gz"), Some(a));
        assert_eq!(checksum_for(&list, "yt-dlp_linux"), Some("b".repeat(64)));
        assert_eq!(checksum_for(&list, "yt-dlp"), None);
        assert_eq!(checksum_for("Hash: SHA256\n", "SHA256"), None);
    }

    #[test]
    fn rejects_a_changed_file() {
        let sum = format!("{:x}", Sha256::digest(b"hola"));
        assert!(verify(b"hola", &sum).is_ok());
        assert!(verify(b"holb", &sum).is_err());
    }

    /// Red real: `cargo test --lib -- --ignored real_release`.
    #[tokio::test]
    #[ignore]
    async fn real_release() {
        let yt = latest_release_file("yt-dlp/yt-dlp", |n| n == "yt-dlp_linux", "SHA2-256SUMS").await.unwrap();
        assert!(yt.len() > 1_000_000);
        let st = latest_release_file(
            "syncthing/syncthing",
            |n| n.starts_with("syncthing-linux-amd64-") && n.ends_with(".tar.gz"),
            "sha256sum.txt.asc",
        )
        .await
        .unwrap();
        assert!(st.len() > 1_000_000);
    }
}
