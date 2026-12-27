// Bienvenida: una hoja que ocupa la ventana, con cinco pasos (idioma y tema, qué
// herramientas, carpeta de música, conexión con otros equipos y un resumen).
// Se abre sola en una instalación nueva y desde la paleta cuando se quiera.
//
// Lo que se elige se aplica al terminar y solo si cambió; el tema se ve al
// elegirlo y el idioma al instante (necesita recargar). Omitir o Esc dejan las
// herramientas como estaban y devuelven el tema. Si la página se recarga a mitad
// (cambio de idioma), el paso y las elecciones se conservan en STATE.
(function () {

const SEEN = "atelier-welcome";
const STATE = "atelier-welcome-state";
const t = s => (window.AtelierI18n ? window.AtelierI18n.t(s) : s);
const esc = s => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const invoke = (cmd, args) => window.__TAURI__.core.invoke(cmd, args);
const icon = name => window.AtelierIcons.svg(name);

// Una línea por herramienta incluida; el nombre sale de la propia herramienta.
const BLURB = {
    DescargarMusica: "Descarga audio, importa tus listas de Spotify y descubre música nueva.",
    MusicMetadataUpdater: "Completa portada, álbum, año y letra de tus MP3.",
    GeneradorEscenas: "Ideas de escenas 3D con ambiente y atmósfera.",
    GeneradorGDD: "Documento de diseño, guion y storyboard para tus proyectos.",
    Convertir: "Cambia el formato de imágenes, documentos, audio y video, en masa.",
    Pdf: "Une, ordena, firma, comprime y exporta PDF.",
    Reloj: "Pomodoro, cronómetro y temporizador.",
    Sistema: "Recursos, brillo, pantallas y el atajo de captura.",
    SyncManager: "Sincroniza carpetas con otros equipos y con tu teléfono.",
    KdeConnect: "Notificaciones y archivos entre tu teléfono y este equipo.",
};

// Atajos según para qué se va a usar; después se ajusta una por una.
const PROFILES = [
    { id: "all", name: "Todo", hint: "Todas las herramientas", ids: null },
    { id: "music", name: "Música", hint: "Descargar, etiquetar y convertir audio", ids: ["DescargarMusica", "MusicMetadataUpdater", "Convertir"] },
    { id: "docs", name: "Documentos", hint: "PDF, conversión de archivos y un reloj para trabajar", ids: ["Pdf", "Convertir", "Reloj"] },
    { id: "make", name: "Creación", hint: "Escenas, guiones y conversión de medios", ids: ["GeneradorEscenas", "GeneradorGDD", "Convertir", "Reloj"] },
    { id: "link", name: "Mis equipos", hint: "Sincronizar y conectar con el teléfono", ids: ["SyncManager", "KdeConnect", "Sistema"] },
    { id: "none", name: "Ninguna", hint: "Empezar vacío y activar después", ids: [] },
];

// Los que más se ven primero; el resto está detrás de "Ver todos".
const FEATURED = ["atelier-dark", "atelier-light", "system", "industrial-dark", "catppuccin-mocha", "nord", "solarized-light", "rosepine-dark", "crt-default-amber", "crt-green-phosphor"];

const STEP_NAME = { look: "Idioma y tema", tools: "Herramientas", music: "Música", connect: "Conexión", done: "Listo" };

let root = null;     // el elemento de la bienvenida
let S = null;        // lo elegido hasta ahora
let all = [];        // herramientas incluidas (con su estado real)
let tint = "";       // color que acompaña al paso

// ── Música: carpeta guardada en la configuración de la propia herramienta ──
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

// ── Temas ────────────────────────────────────────────────────────────────
function themeName(id) {
    const fam = window.AtelierThemes.families.find(f => f.themes.some(x => x.id === id));
    const th = fam?.themes.find(x => x.id === id);
    if (!th) return id;
    return fam.themes.length > 1 ? `${fam.name} ${t(th.label)}` : fam.name;
}
const currentTheme = () => window.AtelierThemes.resolve(window.AtelierPrefs.get("atelier-theme"));

// ── Estado entre recargas ────────────────────────────────────────────────
function save() {
    try {
        localStorage.setItem(STATE, JSON.stringify({ step: S.step, picks: [...S.picks], theme0: S.theme0, manual: S.manual, all: S.showAllThemes }));
    } catch (e) { /* sin almacenamiento: vale esta sesión */ }
}
function readState() {
    try {
        const v = JSON.parse(localStorage.getItem(STATE) || "null");
        return v && typeof v === "object" ? v : null;
    } catch (e) { return null; }
}
function clearState() { try { localStorage.removeItem(STATE); } catch (e) { /* nada */ } }

// ── Pasos disponibles según lo elegido ───────────────────────────────────
function stepKeys() {
    const keys = ["look", "tools"];
    if (S.picks.has("DescargarMusica")) keys.push("music");
    if (S.picks.has("SyncManager") || S.picks.has("KdeConnect")) keys.push("connect");
    keys.push("done");
    return keys;
}
const toolOf = id => all.find(x => x.id === id);
const colorOf = tool => window.AtelierShell.meta(tool).color;

// ── Piezas que se repintan sin rehacer el paso ───────────────────────────
function paintStrip() {
    root.querySelector(".wl-strip").innerHTML = all.map(x => `<i class="${S.picks.has(x.id) ? "on" : ""}" style="--tc:${esc(colorOf(x))}"></i>`).join("");
}
function paintMock() {
    const on = all.filter(x => S.picks.has(x.id));
    root.querySelector(".wl-mock .mk-rail").innerHTML = on.length
        ? on.map(x => `<span class="mk-t" style="--tc:${esc(colorOf(x))}">${window.AtelierShell.glyph(x)}</span>`).join("")
        : `<span class="mk-empty"></span>`;
}
function paintSteps() {
    const keys = stepKeys();
    const at = keys.indexOf(S.step);
    root.querySelector(".wl-steps").innerHTML = keys.map((k, i) => `<li><button type="button" class="${i === at ? "on" : i < at ? "done" : ""}" data-go="${k}"${i === at ? ' aria-current="step"' : ""}${i > at ? " disabled" : ""}>
        <span class="wl-num">${i < at ? icon("check") : i + 1}</span><span>${esc(t(STEP_NAME[k]))}</span></button></li>`).join("");
    root.querySelector(".wl-kicker").textContent = t(`Paso ${at + 1} de ${keys.length}`);
}
function setTint(color) {
    tint = color || "";
    if (tint) root.style.setProperty("--wl-tint", tint); else root.style.removeProperty("--wl-tint");
}

// ── Pasos ────────────────────────────────────────────────────────────────
function stepLook() {
    const I18n = window.AtelierI18n;
    const cur = currentTheme();
    // Una tarjeta por colección, como en Configuración; delante, las que llevan un tema destacado.
    const card = ({ family, themes, solo }) => window.AtelierThemes.card({
        name: t(solo ? themes[0].label : family.name), current: cur,
        // Aquí no hay título de sección: una pantalla CRT lo dice en su etiqueta. "Sistema" ya se explica con su nombre.
        slices: themes.map(x => ({ theme: x, text: solo ? "CRT" : family.id === "sistema" ? "" : t(x.label), aria: themeName(x.id) })),
    });
    const rank = c => Math.min(...c.themes.map(x => (FEATURED.indexOf(x.id) + 1) || Infinity));
    const cards = window.AtelierThemes.cards();
    const featured = cards.filter(c => rank(c) < Infinity).sort((a, b) => rank(a) - rank(b));
    const rest = cards.filter(c => rank(c) === Infinity);
    return {
        title: "Bienvenido a Atelier",
        tint: "#ff6a4d",
        html: `<p class="wl-lead">Un taller de herramientas para tu equipo: música, archivos, PDF y más. Todo ocurre aquí, sin cuentas.</p>
            <div class="wl-field"><label for="wl-lang">Idioma</label>
                <select class="ui-inp" id="wl-lang">
                    <option value="auto"${I18n.choice === "auto" ? " selected" : ""}>${esc(t("Automático"))} (${esc(I18n.autoName)})</option>
                    ${Object.entries(I18n.languages).map(([c, n]) => `<option value="${c}" translate="no"${I18n.choice === c ? " selected" : ""}>${esc(n)}</option>`).join("")}
                </select>
                <small>Cambia al instante.</small></div>
            <div class="wl-field"><span class="wl-label" id="wl-theme-label">Tema</span>
                <div class="tcards" role="group" aria-labelledby="wl-theme-label">${featured.map(card).join("")}</div>
                <div class="tcards wl-more" data-more${S.showAllThemes ? "" : " hidden"}>${rest.map(card).join("")}</div>
                <button type="button" class="ui-btn sm wl-toggle" data-more-toggle aria-expanded="${!!S.showAllThemes}">${esc(t(S.showAllThemes ? "Ver menos temas" : "Ver todos los temas"))}</button>
                <small>Se ve al elegirlo. Puedes cambiarlo cuando quieras en Configuración.</small></div>`,
        wire(box) {
            box.querySelector("#wl-lang").onchange = e => {
                // Recargar reinicia la página: se guarda dónde íbamos y lo elegido.
                save();
                I18n.set(e.target.value);
                location.reload();
            };
            const slices = box.querySelectorAll(".tslice");
            slices.forEach(b => b.onclick = () => {
                window.AtelierPrefs.set("atelier-theme", b.dataset.themeId);
                slices.forEach(x => x.setAttribute("aria-pressed", String(x === b)));
            });
            const more = box.querySelector("[data-more]");
            const toggle = box.querySelector("[data-more-toggle]");
            toggle.onclick = () => {
                S.showAllThemes = more.hidden;
                more.hidden = !S.showAllThemes;
                toggle.setAttribute("aria-expanded", String(S.showAllThemes));
                toggle.textContent = t(S.showAllThemes ? "Ver menos temas" : "Ver todos los temas");
                save();
            };
        },
    };
}

function profileOn(p) {
    const ids = p.ids === null ? all.map(x => x.id) : p.ids.filter(id => toolOf(id));
    return ids.length === S.picks.size && ids.every(id => S.picks.has(id));
}

function stepTools() {
    const card = x => `<button type="button" class="wl-card" role="switch" aria-checked="${S.picks.has(x.id)}" data-tool="${esc(x.id)}" style="--tc:${esc(colorOf(x))}">
            <span class="wl-ic">${window.AtelierShell.glyph(x)}</span>
            <span class="wl-ct"><b>${esc(x.name)}</b><small>${esc(t(BLURB[x.id]))}</small></span>
            <span class="wl-box" aria-hidden="true">${icon("check")}</span></button>`;
    return {
        title: "Elige tus herramientas",
        html: `<div class="wl-field"><span class="wl-label" id="wl-prof-label">Para qué la vas a usar</span>
                <div class="wl-profiles" role="group" aria-labelledby="wl-prof-label">
                    ${PROFILES.map(p => `<button type="button" class="wl-chip" data-profile="${p.id}" title="${esc(t(p.hint))}" aria-pressed="${profileOn(p)}">${esc(t(p.name))}</button>`).join("")}
                </div></div>
            <div class="wl-count" aria-live="polite"><span data-count></span><small data-empty hidden>Con todo apagado, Atelier muestra solo Configuración. Puedes activar cualquiera cuando quieras en Configuración, en Herramientas.</small></div>
            <div class="wl-cards">${all.map(card).join("")}</div>`,
        wire(box) {
            const sync = () => {
                box.querySelectorAll("[data-tool]").forEach(b => b.setAttribute("aria-checked", String(S.picks.has(b.dataset.tool))));
                box.querySelectorAll("[data-profile]").forEach(b => b.setAttribute("aria-pressed", String(profileOn(PROFILES.find(p => p.id === b.dataset.profile)))));
                box.querySelector("[data-count]").textContent = t(`${S.picks.size} de ${all.length} activas`);
                box.querySelector("[data-empty]").hidden = S.picks.size > 0;
                paintStrip(); paintMock(); paintSteps(); save();
            };
            box.onclick = e => {
                const card = e.target.closest("[data-tool]");
                if (card) {
                    const id = card.dataset.tool;
                    if (S.picks.has(id)) S.picks.delete(id); else S.picks.add(id);
                    setTint(S.picks.has(id) ? colorOf(toolOf(id)) : tint);
                    return sync();
                }
                const chip = e.target.closest("[data-profile]");
                if (chip) {
                    const p = PROFILES.find(x => x.id === chip.dataset.profile);
                    S.picks = new Set(p.ids === null ? all.map(x => x.id) : p.ids.filter(id => toolOf(id)));
                    sync();
                }
            };
            // Con el puntero o el teclado sobre una herramienta, el color de la hoja la sigue.
            const follow = e => { const c = e.target.closest?.("[data-tool]"); if (c && S.picks.has(c.dataset.tool)) setTint(colorOf(toolOf(c.dataset.tool))); };
            box.addEventListener("mouseover", follow);
            box.addEventListener("focusin", follow);
            sync();
        },
    };
}

function stepMusic() {
    const light = document.documentElement.dataset.light === "1";
    return {
        title: "Tu música",
        html: `<div class="wl-panel" style="--tc:${esc(colorOf(toolOf("DescargarMusica") || all[0]))}"><span class="wl-label">Carpeta de música</span>
                <div class="wl-row"><code class="wl-path" translate="no" data-folder>...</code><button type="button" class="ui-btn sm" data-pick>Elegir otra</button></div>
                <small>Aquí se guardan las canciones que descargues.</small></div>
            <div class="wl-panel"><span class="wl-label">Programa opcional</span>
                <ul class="wl-engines" data-engines><li class="wl-note">Buscando...</li></ul>
                <small>El descargador baja yt-dlp solo la primera vez que lo uses. Convertir, PDF y las demás herramientas piden lo que necesiten cuando las abras. Nada se instala sin que lo pidas.</small></div>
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
                const engines = await window.AtelierUI.engines(refresh);
                // Solo lo que usa la música; lo demás lo ofrece cada herramienta al abrirla.
                const missing = engines.filter(e => e.id === "ffmpeg" && !e.available);
                list.innerHTML = missing.length
                    ? missing.map(e => `<li><span><b translate="no">${esc(e.name)}</b><small>${esc(t(e.adds))}</small></span><button type="button" class="ui-btn sm" data-install="${esc(e.id)}">Instalar</button></li>`).join("")
                    : `<li class="wl-note">FFmpeg ya está instalado.</li>`;
            };
            paint(false).catch(() => { list.innerHTML = ""; });
            list.onclick = async e => {
                const b = e.target.closest("[data-install]");
                if (b) { await window.AtelierUI.installEngine(b.dataset.install); paint(true).catch(() => {}); }
            };
        },
    };
}

function stepConnect() {
    const card = (id, text) => S.picks.has(id) && toolOf(id) ? `<li style="--tc:${esc(colorOf(toolOf(id)))}"><span class="wl-ic">${window.AtelierShell.glyph(toolOf(id))}</span>
        <span class="wl-ct"><b>${esc(toolOf(id).name)}</b><small>${esc(t(text))}</small></span>
        <button type="button" class="ui-btn sm" data-open="${id}">Abrir</button></li>` : "";
    return {
        title: "Conecta tus equipos",
        html: `<p class="wl-lead">Si usas otro equipo o tu teléfono, aquí puedes enlazarlos. Nada de esto se activa solo; ábrelo cuando quieras.</p>
            <ul class="wl-links">
                ${card("SyncManager", "Mantiene carpetas iguales entre equipos con Syncthing. Atelier solo detiene el Syncthing que él mismo inició.")}
                ${card("KdeConnect", "Notificaciones, portapapeles y archivos con tu teléfono.")}
            </ul>`,
        wire(box) {
            box.querySelectorAll("[data-open]").forEach(b => b.onclick = async () => {
                const id = b.dataset.open;
                await finish();
                window.AtelierShell.open(id);
            });
        },
    };
}

function stepDone() {
    const on = all.filter(x => S.picks.has(x.id));
    const off = all.filter(x => !S.picks.has(x.id));
    const music = S.picks.has("DescargarMusica");
    return {
        title: on.length ? "Todo listo" : "Atelier empieza vacío",
        html: `${on.length ? `<ul class="wl-tiles">${on.map(x => `<li style="--tc:${esc(colorOf(x))}"><span class="wl-ic">${window.AtelierShell.glyph(x)}</span><span>${esc(x.name)}</span></li>`).join("")}</ul>`
                : `<p class="wl-lead">No elegiste ninguna herramienta. Atelier mostrará solo Configuración.</p>`}
            <dl class="wl-sum wl-panel">
                <div><dt>Tema</dt><dd>${esc(themeName(currentTheme()))}</dd></div>
                ${off.length ? `<div><dt>Apagadas</dt><dd>${esc(off.map(x => x.name).join(", "))}</dd></div>` : ""}
                ${music ? `<div><dt>Carpeta de música</dt><dd translate="no" data-folder>...</dd></div>` : ""}
            </dl>
            <p class="wl-hint">Para activar o apagar herramientas después: Configuración, Herramientas. Esta guía vuelve con Ctrl K y "Ver la bienvenida".</p>`,
        wire(box) {
            if (music) musicFolder().then(m => { const el = box.querySelector("[data-folder]"); if (el) el.textContent = m.folder; }).catch(() => {});
        },
    };
}

const STEPS = { look: stepLook, tools: stepTools, music: stepMusic, connect: stepConnect, done: stepDone };

// ── Cierre ───────────────────────────────────────────────────────────────
function close() {
    if (!root) return;
    document.removeEventListener("keydown", onKey, true);
    document.getElementById("app")?.removeAttribute("inert");
    document.getElementById("palette-pill")?.removeAttribute("inert");
    root.remove();
    root = null; S = null;
    clearState();
}

// Omitir: las herramientas no cambian y el tema vuelve a como estaba.
function skip() {
    const before = S.theme0 || "";
    if (before !== (window.AtelierPrefs.get("atelier-theme") || "")) {
        if (before) window.AtelierPrefs.set("atelier-theme", before);
        else {
            try { localStorage.removeItem("atelier-theme"); } catch (e) { /* nada */ }
            window.AtelierThemes.apply(window.AtelierThemes.defaultId());
        }
    }
    if (!S.manual) window.AtelierPrefs.set(SEEN, "1");
    close();
}

// Empezar: se cambia solo lo que difiere y la barra lateral se actualiza sin reiniciar.
async function finish() {
    if (!root) return;
    const failed = [];
    for (const x of all) {
        const want = S.picks.has(x.id);
        if (want === x.enabled) continue;
        try { await invoke("tool_set_enabled", { id: x.id, enabled: want }); x.enabled = want; }
        catch (e) { failed.push(`${x.name}: ${e}`); }
    }
    window.AtelierPrefs.set(SEEN, "1");
    window.AtelierShell.setRail(true); // que se vean los nombres de lo que se acaba de elegir
    close();
    try { await window.AtelierReloadTools?.(); } catch (e) { /* la lista se vuelve a leer al reiniciar */ }
    if (failed.length) {
        const n = window.AtelierNotify;
        n?.update(n.push("Cambiando herramientas…"), t(`No se pudo cambiar: ${failed.join("; ")}`), "error");
    }
}

// ── Pintado ──────────────────────────────────────────────────────────────
function paint(first) {
    const keys = stepKeys();
    if (!keys.includes(S.step)) S.step = keys[keys.length - 1];
    const step = STEPS[S.step]();
    const at = keys.indexOf(S.step);
    const last = at === keys.length - 1;
    setTint(step.tint || (S.step === "music" ? colorOf(toolOf("DescargarMusica") || all[0] || {}) : ""));
    const stage = root.querySelector(".wl-stage");
    stage.innerHTML = `<h2 id="wl-title" tabindex="-1">${esc(t(step.title))}</h2><div class="wl-body">${step.html}</div>`;
    stage.classList.remove("enter"); void stage.offsetWidth; stage.classList.add("enter");
    root.querySelector(".wl-back").hidden = at === 0;
    root.querySelector(".wl-next").textContent = t(last ? "Empezar" : "Siguiente");
    paintSteps(); paintStrip(); paintMock();
    step.wire?.(stage.querySelector(".wl-body"));
    if (!first) stage.querySelector("h2").focus({ preventScroll: true });
    else root.querySelector(".wl-next").focus({ preventScroll: true });
    save();
}

function go(delta) {
    const keys = stepKeys();
    const next = keys[keys.indexOf(S.step) + delta];
    if (!next) return;
    S.step = next;
    paint();
}

// Escape sale; Tab no se sale de la hoja.
function onKey(e) {
    if (!root) return;
    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); return skip(); }
    // La paleta de comandos quedaría encima de la guía.
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") { e.preventDefault(); e.stopPropagation(); return; }
    // Enter avanza desde cualquier parte que no sea un control (el título recibe el foco al cambiar de paso).
    if (e.key === "Enter" && !e.target.closest?.("button, select, a, input, textarea")) {
        e.preventDefault();
        return root.querySelector(".wl-next").click();
    }
    if (e.key !== "Tab") return;
    const focusable = [...root.querySelectorAll("button:not([disabled]), select, [href]")].filter(x => x.offsetParent !== null);
    if (!focusable.length) return;
    const first = focusable[0], last = focusable[focusable.length - 1];
    if (e.shiftKey && (document.activeElement === first || !root.contains(document.activeElement))) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && (document.activeElement === last || !root.contains(document.activeElement))) { e.preventDefault(); first.focus(); }
}

async function open(options = {}) {
    if (root) return;
    all = (await invoke("list_tools")).filter(x => BLURB[x.id]);
    const resume = options.resume || null;
    const picks = resume?.picks ? resume.picks.filter(id => all.some(x => x.id === id)) : all.filter(x => x.enabled !== false).map(x => x.id);
    S = {
        step: resume?.step || "look",
        picks: new Set(picks),
        theme0: resume ? resume.theme0 : (window.AtelierPrefs.get("atelier-theme") || ""),
        manual: resume ? !!resume.manual : !!options.manual,
        showAllThemes: !!resume?.all,
    };
    root = document.createElement("div");
    root.className = "wl" + (resume || options.manual ? "" : " first");
    root.setAttribute("role", "dialog");
    root.setAttribute("aria-modal", "true");
    root.setAttribute("aria-labelledby", "wl-title");
    root.innerHTML = `<div class="wl-sheet">
        <div class="wl-strip" aria-hidden="true"></div>
        <aside class="wl-aside">
            <div class="wl-brand"><b>Atelier</b><small>Un taller para tu equipo</small></div>
            <ol class="wl-steps" aria-label="${esc(t("Pasos"))}"></ol>
            <div class="wl-mock" aria-hidden="true"><div class="mk-bar"><i></i><i></i><i></i></div><div class="mk-body"><div class="mk-rail"></div><div class="mk-sheet"><span></span><span></span><span></span></div></div></div>
        </aside>
        <section class="wl-main">
            <header><span class="wl-kicker"></span></header>
            <div class="wl-stage"></div>
            <footer><button type="button" class="ui-btn wl-back">Atrás</button><button type="button" class="ui-btn wl-skip" data-skip>Omitir</button><span class="wl-grow"></span><button type="button" class="ui-btn pri wl-next">Siguiente</button></footer>
        </section>
    </div>`;
    document.body.appendChild(root);
    document.getElementById("app")?.setAttribute("inert", "");
    document.getElementById("palette-pill")?.setAttribute("inert", "");
    root.addEventListener("click", e => {
        const b = e.target.closest("button");
        if (!b || !root) return;
        if (b.dataset.skip !== undefined) return skip();
        if (b.classList.contains("wl-back")) return go(-1);
        if (b.classList.contains("wl-next")) { if (S.step === "done") return finish(); return go(1); }
        if (b.dataset.go) { S.step = b.dataset.go; paint(); }
    });
    document.addEventListener("keydown", onKey, true);
    paint(true);
}

window.AtelierWelcome = {
    // Desde la paleta: muestra el estado real de las herramientas.
    open: () => open({ manual: true }),
    // Solo en una instalación nueva, o para seguir donde se quedó tras recargar.
    async maybeShow() {
        const P = window.AtelierPrefs;
        const pending = readState();
        if (pending) return open({ resume: pending });
        if (P.get(SEEN) || P.get("atelier-session") || P.get("atelier-theme")) return;
        return open();
    },
};

})();
