// linux_updates.rs: revisar y ejecutar actualizaciones en Linux desde la
// herramienta Sistema.
//
// Idea general:
//   * Revisar NO necesita permisos de administrador: cada gestor tiene una
//     forma de listar lo pendiente como usuario normal (checkupdates,
//     apt list --upgradable, dnf check-update, flatpak remote-ls...).
//   * Ejecutar abre la terminal del usuario con un script que corre los
//     comandos elegidos. La contraseña la pide sudo/doas en esa terminal,
//     Atelier nunca la ve ni la guarda.
//   * La distro se detecta por los gestores que existen de verdad en el
//     PATH (no solo por /etc/os-release), así funciona igual en derivadas
//     (CachyOS, Manjaro, Mint, Pop!_OS, Nobara...) y en cualquier mezcla.
//
// En otros sistemas los comandos existen pero devuelven un error claro.

use serde::Serialize;

#[derive(Serialize, Clone)]
pub struct UpdSource {
    pub id: String,
    pub label: String,
    pub detail: String,
    /// Comando que se va a ejecutar (solo para mostrarlo al usuario).
    pub command: String,
    /// true = no hay forma de revisar antes, solo ejecutar (limpieza, Gentoo...).
    pub run_only: bool,
    /// true = viene marcado por defecto.
    pub default_on: bool,
}

#[derive(Serialize)]
pub struct UpdInfo {
    pub distro: String,
    pub terminal: Option<String>,
    pub reboot_required: bool,
    pub sources: Vec<UpdSource>,
}

#[derive(Serialize)]
pub struct UpdCheck {
    /// "updates" | "uptodate"
    pub status: String,
    pub count: Option<u32>,
    pub items: Vec<String>,
    pub note: Option<String>,
}

#[cfg(not(target_os = "linux"))]
const SOLO_LINUX: &str = "Las actualizaciones por gestor de paquetes solo existen en Linux";

#[cfg(not(target_os = "linux"))]
#[tauri::command]
pub async fn sys_linux_updates_info() -> Result<UpdInfo, String> { Err(SOLO_LINUX.to_string()) }
#[cfg(not(target_os = "linux"))]
#[tauri::command]
pub async fn sys_linux_updates_check(_id: String) -> Result<UpdCheck, String> { Err(SOLO_LINUX.to_string()) }
#[cfg(not(target_os = "linux"))]
#[tauri::command]
pub fn sys_linux_updates_run(_ids: Vec<String>) -> Result<String, String> { Err(SOLO_LINUX.to_string()) }

#[cfg(target_os = "linux")]
pub use imp::*;

#[cfg(target_os = "linux")]
mod imp {
    use super::*;
    use std::process::Stdio;
    use std::time::Duration;

    #[derive(Clone, Copy)]
    enum Parse { Pacman, Apt, Dnf, Zypper, Apk, Lines, Flatpak, Snap, Fwupd, RpmOstree }

    struct Check {
        cmd: Vec<String>,
        parse: Parse,
        note: Option<&'static str>,
    }

    struct Def {
        id: &'static str,
        label: String,
        detail: String,
        check: Option<Check>,
        run: String,
        run_only: bool,
        default_on: bool,
    }

    fn sv(v: &[&str]) -> Vec<String> { v.iter().map(|s| s.to_string()).collect() }

    // ── Entorno: AppImage ─────────────────────────────────────────────
    // Un AppImage deja variables (LD_LIBRARY_PATH, GIO_*, GDK_PIXBUF_*...)
    // apuntando a sus librerías internas. Si un proceso hijo (terminal,
    // flatpak, dnf...) las hereda puede romperse. Se quita de TODA variable
    // cualquier entrada que apunte dentro de APPDIR.
    fn clean_env() -> (Vec<String>, Vec<(String, String)>) {
        let appdir = match std::env::var("APPDIR") {
            Ok(v) if !v.is_empty() => v,
            _ => return (vec![], vec![]),
        };
        let mut rm: Vec<String> = ["APPDIR", "APPIMAGE", "ARGV0", "OWD"].iter().map(|s| s.to_string()).collect();
        let mut set = vec![];
        for (k, v) in std::env::vars() {
            if rm.contains(&k) { continue; }
            if v.contains(&appdir) {
                let kept: Vec<&str> = v.split(':').filter(|p| !p.contains(&appdir)).collect();
                if kept.is_empty() { rm.push(k); } else { set.push((k, kept.join(":"))); }
            }
        }
        (rm, set)
    }

    // ── Utilidades de detección ───────────────────────────────────────
    fn path_dirs() -> Vec<std::path::PathBuf> {
        let mut dirs: Vec<std::path::PathBuf> = std::env::var("PATH")
            .unwrap_or_default()
            .split(':')
            .filter(|p| !p.is_empty())
            .map(std::path::PathBuf::from)
            .collect();
        for extra in ["/usr/local/bin", "/usr/bin", "/bin", "/usr/local/sbin", "/usr/sbin", "/sbin"] {
            let p = std::path::PathBuf::from(extra);
            if !dirs.contains(&p) { dirs.push(p); }
        }
        if let Ok(home) = std::env::var("HOME") {
            dirs.push(std::path::PathBuf::from(home).join(".local/bin"));
        }
        dirs
    }

    fn have(bin: &str) -> bool {
        path_dirs().iter().any(|d| {
            let p = d.join(bin);
            p.is_file()
        })
    }

    fn os_release() -> std::collections::HashMap<String, String> {
        let mut m = std::collections::HashMap::new();
        let text = std::fs::read_to_string("/etc/os-release")
            .or_else(|_| std::fs::read_to_string("/usr/lib/os-release"))
            .unwrap_or_default();
        for line in text.lines() {
            if let Some((k, v)) = line.split_once('=') {
                m.insert(k.trim().to_string(), v.trim().trim_matches('"').to_string());
            }
        }
        m
    }

    fn is_root() -> bool {
        std::fs::read_to_string("/proc/self/status")
            .ok()
            .and_then(|s| s.lines().find(|l| l.starts_with("Uid:")).map(|l| l.to_string()))
            .map(|l| l.split_whitespace().nth(2) == Some("0"))
            .unwrap_or(false)
    }

    fn priv_prefix() -> String {
        if is_root() { String::new() }
        else if have("sudo") { "sudo ".to_string() }
        else if have("doas") { "doas ".to_string() }
        else { "sudo ".to_string() }
    }

    fn reboot_required() -> bool {
        if std::path::Path::new("/var/run/reboot-required").exists() { return true; }
        // Arch y derivadas: si el kernel en uso ya no tiene su carpeta de
        // módulos, es que se actualizó por encima y falta reiniciar.
        if have("pacman") {
            if let Ok(rel) = std::fs::read_to_string("/proc/sys/kernel/osrelease") {
                let rel = rel.trim();
                if !rel.is_empty() && !std::path::Path::new("/usr/lib/modules").join(rel).exists() {
                    return std::path::Path::new("/usr/lib/modules").exists();
                }
            }
        }
        false
    }

    // ── Definición de fuentes según lo que haya instalado ─────────────
    fn defs() -> (String, Vec<Def>) {
        let osr = os_release();
        let id = osr.get("ID").cloned().unwrap_or_default().to_lowercase();
        let distro = osr.get("PRETTY_NAME").or_else(|| osr.get("NAME")).cloned().unwrap_or_else(|| "Linux".to_string());
        let p = priv_prefix();
        let ostree = std::path::Path::new("/run/ostree-booted").exists();
        let mut v: Vec<Def> = vec![];
        let mut cleanup: Vec<String> = vec![];

        if have("pacman") {
            let (cmd, note) = if have("checkupdates") {
                (sv(&["checkupdates"]), None)
            } else {
                (sv(&["pacman", "-Qu"]), Some("Revisión local: no sincroniza las bases de datos. Instala pacman-contrib para un resultado exacto."))
            };
            v.push(Def {
                id: "system", label: "Sistema (pacman)".into(),
                detail: "Paquetes oficiales y kernel. Mira las noticias de Arch antes de una actualización grande.".into(),
                check: Some(Check { cmd, parse: Parse::Pacman, note }),
                run: format!("{p}pacman -Syu"), run_only: false, default_on: true,
            });
            let helper = if have("paru") { Some("paru") } else if have("yay") { Some("yay") } else { None };
            if let Some(h) = helper {
                v.push(Def {
                    id: "aur", label: format!("Paquetes AUR ({h})"),
                    detail: "Paquetes del AUR instalados. Se compilan, puede tardar.".into(),
                    check: Some(Check { cmd: sv(&[h, "-Qua"]), parse: Parse::Pacman, note: None }),
                    run: format!("{h} -Sua"), run_only: false, default_on: true,
                });
            }
            cleanup.push(format!(
                "orphans=$(pacman -Qdtq 2>/dev/null); if [ -n \"$orphans\" ]; then {p}pacman -Rns $orphans; else echo 'Sin paquetes huerfanos'; fi; if command -v paccache >/dev/null 2>&1; then {p}paccache -r; fi"
            ));
        } else if have("apt") {
            v.push(Def {
                id: "system", label: "Sistema (apt)".into(),
                detail: "Paquetes del sistema. La lista se refresca al ejecutar.".into(),
                check: Some(Check { cmd: sv(&["apt", "list", "--upgradable"]), parse: Parse::Apt, note: Some("Usa la lista local de apt; puede haber más al refrescarla.") }),
                run: format!("{p}apt update && {p}apt upgrade"), run_only: false, default_on: true,
            });
            cleanup.push(format!("{p}apt autoremove && {p}apt autoclean"));
        } else if ostree && have("rpm-ostree") {
            v.push(Def {
                id: "system", label: "Sistema (rpm-ostree)".into(),
                detail: "Imagen del sistema. Los cambios se aplican al reiniciar.".into(),
                check: Some(Check { cmd: sv(&["rpm-ostree", "upgrade", "--check"]), parse: Parse::RpmOstree, note: None }),
                run: "rpm-ostree upgrade".into(), run_only: false, default_on: true,
            });
        } else if have("dnf") {
            v.push(Def {
                id: "system", label: "Sistema (dnf)".into(),
                detail: "Paquetes del sistema.".into(),
                check: Some(Check { cmd: sv(&["dnf", "check-update", "-q"]), parse: Parse::Dnf, note: None }),
                run: format!("{p}dnf upgrade --refresh"), run_only: false, default_on: true,
            });
            cleanup.push(format!("{p}dnf autoremove"));
        } else if have("zypper") {
            let tumbleweed = id.contains("tumbleweed");
            v.push(Def {
                id: "system", label: "Sistema (zypper)".into(),
                detail: if tumbleweed { "Tumbleweed usa dup, que puede cambiar más paquetes que la lista.".into() } else { "Paquetes del sistema.".into() },
                check: Some(Check { cmd: sv(&["zypper", "--non-interactive", "--quiet", "list-updates"]), parse: Parse::Zypper, note: if tumbleweed { Some("En Tumbleweed el conteo puede quedar corto.") } else { None } }),
                run: if tumbleweed { format!("{p}zypper refresh && {p}zypper dup") } else { format!("{p}zypper refresh && {p}zypper update") },
                run_only: false, default_on: true,
            });
        } else if have("apk") {
            v.push(Def {
                id: "system", label: "Sistema (apk)".into(),
                detail: "Paquetes del sistema.".into(),
                check: Some(Check { cmd: sv(&["apk", "version", "-l", "<"]), parse: Parse::Apk, note: Some("Usa el índice local; se refresca al ejecutar.") }),
                run: format!("{p}apk update && {p}apk upgrade"), run_only: false, default_on: true,
            });
        } else if have("xbps-install") {
            v.push(Def {
                id: "system", label: "Sistema (xbps)".into(),
                detail: "Paquetes del sistema.".into(),
                check: Some(Check { cmd: sv(&["xbps-install", "-un"]), parse: Parse::Lines, note: Some("Usa el índice local; se refresca al ejecutar.") }),
                run: format!("{p}xbps-install -Su"), run_only: false, default_on: true,
            });
        } else if have("eopkg") {
            v.push(Def {
                id: "system", label: "Sistema (eopkg)".into(),
                detail: "Paquetes del sistema.".into(),
                check: Some(Check { cmd: sv(&["eopkg", "list-upgrades"]), parse: Parse::Lines, note: None }),
                run: format!("{p}eopkg upgrade"), run_only: false, default_on: true,
            });
        } else if have("emerge") {
            v.push(Def {
                id: "system", label: "Sistema (portage)".into(),
                detail: "Sincroniza el árbol y recompila lo cambiado. Puede tardar mucho.".into(),
                check: None,
                run: format!("{p}emerge --sync && {p}emerge -uDN @world"), run_only: true, default_on: false,
            });
        } else if id == "nixos" && have("nixos-rebuild") {
            v.push(Def {
                id: "system", label: "Sistema (NixOS)".into(),
                detail: "Reconstruye el sistema con los canales actualizados.".into(),
                check: None,
                run: format!("{p}nixos-rebuild switch --upgrade"), run_only: true, default_on: false,
            });
        }

        if have("flatpak") {
            v.push(Def {
                id: "flatpak", label: "Apps Flatpak".into(),
                detail: "Aplicaciones y runtimes de Flatpak.".into(),
                check: Some(Check { cmd: sv(&["flatpak", "remote-ls", "--updates", "--columns=application,version"]), parse: Parse::Flatpak, note: None }),
                run: "flatpak update".into(), run_only: false, default_on: true,
            });
            cleanup.push("flatpak uninstall --unused".to_string());
        }
        if have("snap") {
            v.push(Def {
                id: "snap", label: "Apps Snap".into(),
                detail: "Aplicaciones instaladas con snap.".into(),
                check: Some(Check { cmd: sv(&["snap", "refresh", "--list"]), parse: Parse::Snap, note: None }),
                run: format!("{p}snap refresh"), run_only: false, default_on: true,
            });
        }
        if have("fwupdmgr") {
            v.push(Def {
                id: "firmware", label: "Firmware (fwupd)".into(),
                detail: "BIOS/UEFI y firmware de dispositivos compatibles con LVFS. Algunos piden reiniciar.".into(),
                check: Some(Check { cmd: sv(&["fwupdmgr", "get-updates"]), parse: Parse::Fwupd, note: Some("Usa los metadatos locales de fwupd.") }),
                run: "fwupdmgr refresh --force; fwupdmgr update".into(), run_only: false, default_on: false,
            });
        }
        if !cleanup.is_empty() {
            v.push(Def {
                id: "cleanup", label: "Limpieza de paquetes".into(),
                detail: "Quita dependencias huérfanas y caché vieja. Cada paso pide confirmación en la terminal.".into(),
                check: None,
                run: cleanup.join("; "), run_only: true, default_on: false,
            });
        }
        (distro, v)
    }

    // ── Terminal ──────────────────────────────────────────────────────
    #[derive(Clone, Copy, PartialEq)]
    enum Args { Rest, Str }

    const TERMS: &[(&str, &[&str], Args)] = &[
        ("konsole", &["-e"], Args::Rest),
        ("ptyxis", &["--"], Args::Rest),
        ("gnome-terminal", &["--"], Args::Rest),
        ("kgx", &["-e"], Args::Str),
        ("xfce4-terminal", &["-x"], Args::Rest),
        ("mate-terminal", &["-x"], Args::Rest),
        ("qterminal", &["-e"], Args::Str),
        ("lxterminal", &["-e"], Args::Str),
        ("tilix", &["-e"], Args::Str),
        ("terminator", &["-x"], Args::Rest),
        ("kitty", &[], Args::Rest),
        ("alacritty", &["-e"], Args::Rest),
        ("foot", &[], Args::Rest),
        ("wezterm", &["start", "--"], Args::Rest),
        ("deepin-terminal", &["-e"], Args::Str),
        ("terminology", &["-e"], Args::Str),
        ("st", &["-e"], Args::Rest),
        ("urxvt", &["-e"], Args::Rest),
        ("xterm", &["-e"], Args::Rest),
    ];

    fn desktop_pref() -> Vec<&'static str> {
        let d = std::env::var("XDG_CURRENT_DESKTOP").unwrap_or_default().to_lowercase();
        if d.contains("kde") { vec!["konsole"] }
        else if d.contains("gnome") || d.contains("budgie") || d.contains("cinnamon") || d.contains("unity") { vec!["ptyxis", "gnome-terminal", "kgx"] }
        else if d.contains("xfce") { vec!["xfce4-terminal"] }
        else if d.contains("mate") { vec!["mate-terminal"] }
        else if d.contains("lxqt") { vec!["qterminal"] }
        else if d.contains("lxde") { vec!["lxterminal"] }
        else { vec![] }
    }

    /// (binario, argumentos previos, forma de pasar el comando)
    fn pick_terminal() -> Option<(String, Vec<String>, Args)> {
        // 1) La que el usuario declara con $TERMINAL (si es conocida).
        if let Ok(t) = std::env::var("TERMINAL") {
            let name = t.rsplit('/').next().unwrap_or("").to_string();
            if !name.is_empty() && have(&name) {
                if let Some((_, pre, kind)) = TERMS.iter().find(|(n, _, _)| *n == name) {
                    return Some((name, pre.iter().map(|s| s.to_string()).collect(), *kind));
                }
            }
        }
        // 2) Estándar freedesktop y alternativas de Debian/Ubuntu.
        if have("xdg-terminal-exec") { return Some(("xdg-terminal-exec".into(), vec![], Args::Rest)); }
        // 3) La del escritorio actual, luego el resto en orden.
        let mut order: Vec<&str> = desktop_pref();
        if have("x-terminal-emulator") && order.is_empty() {
            return Some(("x-terminal-emulator".into(), sv(&["-e"]), Args::Rest));
        }
        for (n, _, _) in TERMS { if !order.contains(n) { order.push(n); } }
        for name in order {
            if have(name) {
                if let Some((_, pre, kind)) = TERMS.iter().find(|(n, _, _)| *n == name) {
                    return Some((name.to_string(), pre.iter().map(|s| s.to_string()).collect(), *kind));
                }
            }
        }
        None
    }

    #[cfg(test)]
    pub fn parse_test(kind: &str, code: i32, out: &str, err: &str) -> Result<Vec<String>, String> {
        let k = match kind {
            "pacman" => Parse::Pacman, "apt" => Parse::Apt, "dnf" => Parse::Dnf, "zypper" => Parse::Zypper,
            "flatpak" => Parse::Flatpak, "snap" => Parse::Snap, "fwupd" => Parse::Fwupd, _ => Parse::Lines,
        };
        parse_out(k, code, out, err)
    }

    fn shq(s: &str) -> String { format!("'{}'", s.replace('\'', "'\\''")) }

    // ── Revisión: salida de cada gestor → lista de paquetes ───────────
    fn clean_lines(out: &str) -> Vec<String> {
        out.lines().map(|l| l.trim()).filter(|l| !l.is_empty()).map(|l| l.to_string()).collect()
    }

    fn parse_out(kind: Parse, code: i32, out: &str, err: &str) -> Result<Vec<String>, String> {
        let fail = |e: &str| -> Result<Vec<String>, String> {
            let e = e.trim();
            Err(if e.is_empty() { format!("el comando terminó con código {code}") } else { e.lines().take(3).collect::<Vec<_>>().join(" ") })
        };
        match kind {
            Parse::Pacman => match code {
                0 => Ok(clean_lines(out)),
                2 => Ok(vec![]),
                1 if err.trim().is_empty() => Ok(vec![]),
                _ => fail(err),
            },
            Parse::Apt => {
                if code != 0 { return fail(err); }
                Ok(out.lines().filter(|l| l.contains('/') && l.contains("upgradable")).map(|l| {
                    let name = l.split('/').next().unwrap_or("").trim();
                    let newv = l.split_whitespace().nth(1).unwrap_or("");
                    let old = l.split("upgradable from:").nth(1).map(|s| s.trim().trim_end_matches(']').trim()).unwrap_or("");
                    if old.is_empty() { format!("{name} {newv}") } else { format!("{name} {old} -> {newv}") }
                }).collect())
            }
            Parse::Dnf => match code {
                0 => Ok(vec![]),
                100 => {
                    let mut items = vec![];
                    for l in out.lines() {
                        let l = l.trim();
                        if l.is_empty() { continue; }
                        if l.starts_with("Obsoleting") { break; }
                        let toks: Vec<&str> = l.split_whitespace().collect();
                        if toks.len() >= 3 && toks[0].contains('.') && !l.contains("metadata") {
                            items.push(format!("{} {}", toks[0], toks[1]));
                        }
                    }
                    Ok(items)
                }
                _ => fail(err),
            },
            Parse::Zypper => {
                if code != 0 { return fail(err); }
                Ok(out.lines().filter(|l| l.starts_with("v |") || l.starts_with("v|")).filter_map(|l| {
                    let c: Vec<&str> = l.split('|').map(|s| s.trim()).collect();
                    if c.len() >= 5 { Some(format!("{} {} -> {}", c[2], c[3], c[4])) } else { None }
                }).collect())
            }
            Parse::Apk => {
                if code != 0 { return fail(err); }
                Ok(clean_lines(out).into_iter().filter(|l| !l.starts_with("Installed")).collect())
            }
            Parse::Lines => {
                if code != 0 && out.trim().is_empty() { return fail(err); }
                Ok(clean_lines(out).into_iter().filter(|l| !l.contains("No packages")).collect())
            }
            Parse::Flatpak => {
                if code != 0 { return fail(err); }
                Ok(clean_lines(out).into_iter().map(|l| l.split('\t').map(|s| s.trim()).filter(|s| !s.is_empty()).collect::<Vec<_>>().join(" ")).collect())
            }
            Parse::Snap => {
                if code != 0 { return fail(err); }
                Ok(clean_lines(out).into_iter().skip(1).map(|l| l.split_whitespace().take(2).collect::<Vec<_>>().join(" ")).collect())
            }
            Parse::Fwupd => match code {
                2 => Ok(vec![]),
                0 => {
                    let items: Vec<String> = out.lines()
                        .filter(|l| l.starts_with("├─") || l.starts_with("└─"))
                        .map(|l| l.trim_start_matches(['├', '└', '─']).trim().trim_end_matches(':').to_string())
                        .filter(|l| !l.is_empty())
                        .collect();
                    Ok(if items.is_empty() { vec!["Hay firmware nuevo disponible".to_string()] } else { items })
                }
                _ => fail(err),
            },
            Parse::RpmOstree => {
                let all = format!("{out}\n{err}");
                if all.contains("No updates available") { Ok(vec![]) }
                else if code == 0 { Ok(vec!["Hay una versión nueva del sistema".to_string()]) }
                else { fail(err) }
            }
        }
    }

    async fn run_capture(cmd: &[String]) -> Result<(i32, String, String), String> {
        let (rm, set) = clean_env();
        let mut c = tokio::process::Command::new(&cmd[0]);
        c.args(&cmd[1..])
            .env("LC_ALL", "C")
            .env("LANG", "C")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        for k in &rm { c.env_remove(k); }
        for (k, v) in &set { c.env(k, v); }
        let run = c.output();
        match tokio::time::timeout(Duration::from_secs(90), run).await {
            Err(_) => Err("tardó demasiado en responder".to_string()),
            Ok(Err(e)) => Err(format!("no se pudo ejecutar {}: {e}", cmd[0])),
            Ok(Ok(o)) => Ok((
                o.status.code().unwrap_or(-1),
                String::from_utf8_lossy(&o.stdout).to_string(),
                String::from_utf8_lossy(&o.stderr).to_string(),
            )),
        }
    }

    // ── Comandos Tauri ─────────────────────────────────────────────────
    #[tauri::command]
    pub async fn sys_linux_updates_info() -> Result<UpdInfo, String> {
        let (distro, defs) = defs();
        if defs.is_empty() {
            return Err("No se encontró ningún gestor de paquetes conocido en esta distro".to_string());
        }
        Ok(UpdInfo {
            distro,
            terminal: pick_terminal().map(|t| t.0),
            reboot_required: reboot_required(),
            sources: defs.iter().map(|d| UpdSource {
                id: d.id.to_string(),
                label: d.label.clone(),
                detail: d.detail.clone(),
                command: d.run.clone(),
                run_only: d.run_only,
                default_on: d.default_on,
            }).collect(),
        })
    }

    #[tauri::command]
    pub async fn sys_linux_updates_check(id: String) -> Result<UpdCheck, String> {
        let (_, defs) = defs();
        let def = defs.into_iter().find(|d| d.id == id).ok_or("Fuente desconocida")?;
        let chk = def.check.ok_or("Esta fuente no se puede revisar antes de ejecutarla")?;
        let (code, out, err) = run_capture(&chk.cmd).await?;
        let items = parse_out(chk.parse, code, &out, &err)?;
        let total = items.len() as u32;
        let known = !matches!(chk.parse, Parse::Fwupd | Parse::RpmOstree);
        let shown: Vec<String> = items.into_iter().take(300).collect();
        Ok(UpdCheck {
            status: if total == 0 { "uptodate".into() } else { "updates".into() },
            count: if total == 0 { Some(0) } else if known { Some(total) } else { None },
            items: shown,
            note: chk.note.map(|s| s.to_string()),
        })
    }

    #[tauri::command]
    pub fn sys_linux_updates_run(ids: Vec<String>) -> Result<String, String> {
        let (_, defs) = defs();
        let picked: Vec<&Def> = ids.iter().filter_map(|i| defs.iter().find(|d| d.id == i.as_str())).collect();
        if picked.is_empty() { return Err("No hay nada seleccionado".to_string()); }

        let mut script = String::from("fails=0\n");
        for d in &picked {
            script.push_str(&format!("printf '\\n\\033[1m== %s ==\\033[0m\\n' {}\n", shq(&d.label)));
            script.push_str(&format!("printf '$ %s\\n' {}\n", shq(&d.run)));
            script.push_str(&format!("{}\n[ $? -ne 0 ] && fails=$((fails+1))\n", d.run));
        }
        script.push_str("echo\nif [ \"$fails\" -gt 0 ]; then echo \"Terminó con $fails paso(s) con errores.\"; else echo 'Todo terminó bien.'; fi\n");
        script.push_str("read -n1 -s -r -p 'Pulsa una tecla para cerrar esta ventana.'\n");

        let (bin, pre, kind) = pick_terminal().ok_or("No se encontró ninguna terminal. Instala una (konsole, gnome-terminal, kitty...) o define $TERMINAL.")?;
        let (rm, set) = clean_env();
        let mut c = std::process::Command::new(&bin);
        c.args(&pre);
        match kind {
            Args::Rest => { c.arg("bash").arg("-c").arg(&script); }
            Args::Str => { c.arg(format!("bash -c {}", shq(&script))); }
        }
        c.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
        for k in &rm { c.env_remove(k); }
        for (k, v) in &set { c.env(k, v); }
        {
            use std::os::unix::process::CommandExt;
            c.process_group(0);
        }
        c.spawn().map_err(|e| format!("No se pudo abrir {bin}: {e}"))?;
        Ok(bin)
    }
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::imp::*;

    #[test]
    fn apt_lista_pendientes() {
        let out = "Listing...\nlibc6/jammy-updates 2.35-0ubuntu3.8 amd64 [upgradable from: 2.35-0ubuntu3.7]\ncurl/jammy-security 7.81.0-1ubuntu1.18 amd64 [upgradable from: 7.81.0-1ubuntu1.16]\n";
        let r = parse_test("apt", 0, out, "").unwrap();
        assert_eq!(r.len(), 2);
        assert_eq!(r[0], "libc6 2.35-0ubuntu3.7 -> 2.35-0ubuntu3.8");
    }

    #[test]
    fn dnf_codigo_100_y_sin_pendientes() {
        let out = "\nkernel.x86_64   6.8.9-300.fc40   updates\nvim-minimal.x86_64   9.1.393-1.fc40   updates\n\nObsoleting Packages\nfoo.x86_64  1  updates\n";
        let r = parse_test("dnf", 100, out, "").unwrap();
        assert_eq!(r, vec!["kernel.x86_64 6.8.9-300.fc40", "vim-minimal.x86_64 9.1.393-1.fc40"]);
        assert!(parse_test("dnf", 0, "", "").unwrap().is_empty());
        assert!(parse_test("dnf", 1, "", "Error: sin red").is_err());
    }

    #[test]
    fn pacman_codigos() {
        assert_eq!(parse_test("pacman", 0, "linux 6.1-1 -> 6.2-1\n", "").unwrap().len(), 1);
        assert!(parse_test("pacman", 2, "", "").unwrap().is_empty());
        assert!(parse_test("pacman", 1, "", "").unwrap().is_empty());
        assert!(parse_test("pacman", 1, "", "error: no se pudo").is_err());
    }

    #[test]
    fn zypper_tabla() {
        let out = "S | Repository | Name | Current Version | Available Version | Arch\n--+------------+------+-----------------+-------------------+------\nv | Main       | curl | 8.0-1           | 8.1-1             | x86_64\n";
        let r = parse_test("zypper", 0, out, "").unwrap();
        assert_eq!(r, vec!["curl 8.0-1 -> 8.1-1"]);
    }

    #[test]
    fn flatpak_y_snap() {
        assert_eq!(parse_test("flatpak", 0, "org.gimp.GIMP\t2.10.38\n", "").unwrap(), vec!["org.gimp.GIMP 2.10.38"]);
        assert_eq!(parse_test("snap", 0, "Name  Version  Rev  Size  Publisher  Notes\ncore22  20240111  1122  77MB  canonical✓  base\n", "").unwrap(), vec!["core22 20240111"]);
        assert!(parse_test("snap", 0, "", "All snaps up to date.").unwrap().is_empty());
    }

    #[test]
    fn firmware() {
        assert!(parse_test("fwupd", 2, "", "").unwrap().is_empty());
        let out = "Devices with firmware updates available:\n├─Samsung SSD 990:\n│ └─Update (v2):\n└─System Firmware:\n  └─Update (v3):\n";
        assert_eq!(parse_test("fwupd", 0, out, "").unwrap(), vec!["Samsung SSD 990", "System Firmware"]);
    }

    // Prueba contra el sistema real (no corre en CI): cargo test real_system -- --ignored --nocapture
    #[tokio::test]
    #[ignore]
    async fn real_system() {
        let info = sys_linux_updates_info().await.unwrap();
        println!("distro={} terminal={:?} reboot={}", info.distro, info.terminal, info.reboot_required);
        for s in &info.sources {
            println!("- {} [{}] run_only={} cmd={}", s.id, s.label, s.run_only, s.command);
            if !s.run_only {
                match sys_linux_updates_check(s.id.clone()).await {
                    Ok(c) => println!("   {} count={:?} note={:?} first={:?}", c.status, c.count, c.note, c.items.iter().take(3).collect::<Vec<_>>()),
                    Err(e) => println!("   ERROR {e}"),
                }
            }
        }
    }
}
