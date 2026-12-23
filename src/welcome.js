// Bienvenida de la primera vez: corta y siempre omitible. Cuatro pasos (idioma y
// tema, qué hay, carpeta y programas opcionales, conexión con otros equipos).
// Se abre sola solo en una instalación nueva; la paleta la ofrece cuando se quiera.
(function () {

const SEEN = "atelier-welcome";
const t = s => (window.AtelierI18n ? window.AtelierI18n.t(s) : s);
const esc = s => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const invoke = (cmd, args) => window.__TAURI__.core.invoke(cmd, args);

// Una línea por herramienta; el nombre sale de la propia herramienta.
const BLURB = {
    DescargarMusica: "Descarga audio, importa tus listas de Spotify y descubre música nueva.",
    MusicMetadataUpdater: "Completa portada, álbum, año y letra de tus MP3.",
    GeneradorEscenas: "Ideas de escenas 3D con ambiente y atmósfera.",
    GeneradorGDD: "Documento de diseño, guion y storyboard para tus proyectos.",
    Convertir: "Cambia el formato de imágenes, documentos, audio y video, en masa.",
    Pdf: "Une, ordena, firma, comprime y exporta PDF.",
    Reloj: "Pomodoro, cronómetro y temporizador.",
    Sistema: "Recursos, brillo y pantallas del equipo.",
    SyncManager: "Sincroniza carpetas con otros equipos y con tu teléfono.",
    KdeConnect: "Notificaciones y archivos entre tu teléfono y este equipo.",
};
const GROUP_NAME = { Crear: "Crear", Archivos: "Archivos", Utilidades: "Utilidades", Conectar: "Conectar" };

let dialog = null;

async function musicFolder() {
    const dir = await invoke("get_user_data_dir");
    const path = `${dir}/DescargarMusica/config.json`;
    let cfg = {};
    try {
        if (await invoke("fs_exists", { path })) cfg = JSON.parse(new TextDecoder().decode(new Uint8Array(await invoke("fs_read_file", { path }))));
    } catch (e) { cfg = {}; }
    const fallback = await invoke("dl_default_music_dir").catch(() => "");
    return { path, cfg, folder: (cfg.music_folder || "").trim() || fallback };
}

async function saveMusicFolder(folder) {
    const { path, cfg } = await musicFolder();
    const data = Array.from(new TextEncoder().encode(JSON.stringify({ ...cfg, music_folder: folder }, null, 2)));
    await invoke("fs_write_file", { path, data });
}

function toolsByGroup(tools) {
    const shell = window.AtelierShell;
    const groups = new Map();
    for (const tool of tools) {
        const g = shell.meta(tool).group;
        if (!GROUP_NAME[g] || !BLURB[tool.id]) continue;
        if (!groups.has(g)) groups.set(g, []);
        groups.get(g).push(tool);
    }
    return [...groups].sort((a, b) => shell.groupOrder.indexOf(a[0]) - shell.groupOrder.indexOf(b[0]));
}

// ── Pasos ───────────────────────────────────────────────────────────────
function stepLook() {
    const I18n = window.AtelierI18n;
    const dark = window.AtelierThemes.resolve(window.AtelierPrefs.get("atelier-theme")) !== "atelier-light";
    return {
        title: "Bienvenido a Atelier",
        html: `<p class="wl-lead">Herramientas de escritorio para música, archivos, PDF y más. Todo ocurre en tu equipo, sin cuentas.</p>
            <div class="wl-field"><label for="wl-lang">Idioma</label>
                <select class="ui-inp" id="wl-lang">
                    <option value="auto"${I18n.choice === "auto" ? " selected" : ""}>${esc(t("Como el sistema"))}</option>
                    ${Object.entries(I18n.languages).map(([c, n]) => `<option value="${c}" translate="no"${I18n.choice === c ? " selected" : ""}>${esc(n)}</option>`).join("")}
                </select></div>
            <div class="wl-field"><span class="wl-label" id="wl-theme-label">Tema</span>
                <div class="ui-seg" role="group" aria-labelledby="wl-theme-label">
                    <button type="button" data-theme="atelier-dark" aria-pressed="${dark}">Oscuro</button>
                    <button type="button" data-theme="atelier-light" aria-pressed="${!dark}">Claro</button>
                </div>
                <small>Hay más temas en Configuración.</small></div>`,
        wire(box) {
            box.querySelector("#wl-lang").onchange = e => {
                I18n.set(e.target.value);
                location.reload();
            };
            box.querySelectorAll("[data-theme]").forEach(b => b.onclick = () => {
                window.AtelierPrefs.set("atelier-theme", b.dataset.theme);
                box.querySelectorAll("[data-theme]").forEach(x => x.setAttribute("aria-pressed", String(x === b)));
            });
        },
    };
}

function stepTools(tools) {
    return {
        title: "Qué hay en Atelier",
        html: `<div class="wl-groups">${toolsByGroup(tools).map(([g, list]) => `
            <section><h3>${esc(GROUP_NAME[g])}</h3>
                <ul>${list.map(tool => `<li><span class="wl-ic" style="--tool-color:${esc(window.AtelierShell.meta(tool).color)}">${window.AtelierShell.glyph(tool)}</span>
                    <span><b translate="no">${esc(tool.name)}</b><small>${esc(t(BLURB[tool.id]))}</small></span></li>`).join("")}</ul>
            </section>`).join("")}</div>`,
    };
}

function stepFiles() {
    const light = document.documentElement.dataset.light === "1";
    return {
        title: "Tu música y programas opcionales",
        html: `<div class="wl-field"><span class="wl-label">Carpeta de música</span>
                <div class="wl-row"><code class="wl-path" translate="no" data-folder>...</code><button type="button" class="ui-btn sm" data-pick>Elegir otra</button></div>
                <small>Aquí se guardan las canciones que descargues.</small></div>
            <div class="wl-field"><span class="wl-label">Programas opcionales</span>
                <ul class="wl-engines" data-engines><li class="wl-note">Buscando...</li></ul>
                <small>El descargador de música baja yt-dlp solo la primera vez que lo uses. Nada se instala sin que lo pidas.</small></div>
            ${light ? `<p class="wl-note">Atelier detectó un equipo modesto y activó el modo ligero: cada herramienta se carga al abrirla para usar menos memoria.</p>` : ""}`,
        async wire(box) {
            const show = async () => { box.querySelector("[data-folder]").innerHTML = `<bdi dir="ltr">${esc((await musicFolder()).folder || t("Carpeta Música del usuario"))}</bdi>`; };
            show().catch(() => {});
            box.querySelector("[data-pick]").onclick = async () => {
                const picked = await invoke("pick_paths", { folder: true, multiple: false, mode: "folder" }).catch(() => []);
                if (!picked?.[0]) return;
                await saveMusicFolder(picked[0]).catch(() => {});
                show();
            };
            const list = box.querySelector("[data-engines]");
            const paint = async refresh => {
                const all = await window.AtelierUI.engines(refresh);
                const missing = all.filter(e => !e.available);
                list.innerHTML = missing.length
                    ? missing.map(e => `<li><span><b translate="no">${esc(e.name)}</b><small>${esc(t(e.adds))}</small></span><button type="button" class="ui-btn sm" data-install="${esc(e.id)}">Instalar</button></li>`).join("")
                    : `<li class="wl-note">Todo lo opcional ya está instalado.</li>`;
            };
            paint(false).catch(() => { list.innerHTML = ""; });
            list.onclick = async e => {
                const b = e.target.closest("[data-install]");
                if (b) { await window.AtelierUI.installEngine(b.dataset.install); paint(true).catch(() => {}); }
            };
        },
    };
}

function stepConnect(tools) {
    const has = id => tools.some(x => x.id === id);
    const card = (id, name, text) => has(id) ? `<li><span><b translate="no">${esc(name)}</b><small>${esc(t(text))}</small></span><button type="button" class="ui-btn sm" data-open="${id}">Abrir</button></li>` : "";
    return {
        title: "Opcional: conecta tus equipos",
        html: `<p class="wl-lead">Si usas otro equipo o tu teléfono, aquí puedes enlazarlos. Nada de esto se activa solo.</p>
            <ul class="wl-engines">
                ${card("SyncManager", "Sincronización", "Mantiene carpetas iguales entre equipos con Syncthing.")}
                ${card("KdeConnect", "KDE Connect", "Notificaciones, portapapeles y archivos con tu teléfono.")}
            </ul>
            <p class="wl-note">Puedes volver a ver esta guía desde la paleta de comandos (Ctrl K).</p>`,
        wire(box, finish) {
            box.querySelectorAll("[data-open]").forEach(b => b.onclick = () => { finish(); window.AtelierShell.open(b.dataset.open); });
        },
    };
}

// ── Ventana ─────────────────────────────────────────────────────────────
function open(tools) {
    if (dialog) return;
    const steps = [stepLook(), stepTools(tools), stepFiles(), stepConnect(tools)];
    let index = 0;
    dialog = document.createElement("dialog");
    dialog.className = "welcome";
    dialog.setAttribute("aria-labelledby", "wl-title");
    document.body.appendChild(dialog);

    const finish = () => {
        window.AtelierPrefs.set(SEEN, "1");
        dialog.close();
        dialog.remove();
        dialog = null;
    };
    const paint = () => {
        const step = steps[index];
        const last = index === steps.length - 1;
        dialog.innerHTML = `<header><ol class="wl-dots" aria-label="${esc(t("Pasos"))}">${steps.map((_, i) => `<li class="${i === index ? "on" : i < index ? "done" : ""}"${i === index ? ' aria-current="step"' : ""}></li>`).join("")}</ol>
                <button type="button" class="ui-btn sm" data-skip>Omitir</button></header>
            <h2 id="wl-title">${esc(t(step.title))}</h2>
            <div class="wl-body">${step.html}</div>
            <footer>${index ? `<button type="button" class="ui-btn" data-back>Atrás</button>` : ""}<span class="wl-grow"></span>
                <button type="button" class="ui-btn pri" data-next>${last ? "Empezar" : "Siguiente"}</button></footer>`;
        step.wire?.(dialog.querySelector(".wl-body"), finish);
        dialog.querySelector("[data-next]").focus();
    };
    dialog.addEventListener("click", e => {
        const b = e.target.closest("button");
        if (!b) return;
        if (b.dataset.skip !== undefined) return finish();
        if (b.dataset.back !== undefined) { index--; return paint(); }
        if (b.dataset.next !== undefined) { if (index === steps.length - 1) return finish(); index++; paint(); }
    });
    // Escape cierra igual que Omitir.
    dialog.addEventListener("cancel", e => { e.preventDefault(); finish(); });
    paint();
    dialog.showModal();
    dialog.querySelector("[data-next]")?.focus();
}

window.AtelierWelcome = {
    open,
    // Solo en una instalación nueva: sin bandera de vista y sin sesión guardada.
    maybeShow(tools) {
        const P = window.AtelierPrefs;
        if (P.get(SEEN) || P.get("atelier-session") || P.get("atelier-theme")) return;
        open(tools);
    },
};

})();
