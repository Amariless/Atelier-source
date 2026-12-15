// Pestaña «Importar»: traer una biblioteca de otro servicio (exportaciones,
// listas o enlaces), bajar cada canción a la carpeta de música y dejar las
// listas listas para Sonora.
(function () {

const UI = window.AtelierUI;
const esc = UI.esc;
const ic = (n, cls = "") => (window.AtelierIcons ? window.AtelierIcons.svg(n, cls) : "");
const t = s => (window.AtelierI18n ? window.AtelierI18n.t(s) : s);

const JOB_FILE = "DescargarMusica/biblioteca.json";
const WORKERS = 2;
const ROWS = 150;               // tope de filas pintadas; el resto se ve filtrando
const EXTS = ["zip", "json", "csv", "xml", "m3u", "m3u8", "pls", "mbp", "txt"];

let root = null;
let job = null;                 // biblioteca en curso (se guarda en disco)
let running = false;
let filter = "review";
let saveTimer = 0, paintQueued = false, failures = 0, notice = "";
const busy = new Set();         // claves que un trabajador tiene entre manos
const EXPORTIFY = "https://exportify.net/";
const ZIP = /^spotify_playlists( ?\(\d+\))?\.zip$/;
const PAUSE = 10 * 60 * 1000;   // descanso cuando la fuente frena las peticiones
let cooldownUntil = 0, cooldowns = 0, missingRun = 0;
let watching = 0;
let watch = null;               // { old: había ya un archivo } mientras se espera

// ── Modelo ──────────────────────────────────────────────────────────────
const fold = s => String(s).toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/\s+/g, " ").trim();
const keyOf = s => `${fold(s.artist)}|${fold(s.title)}`;
const nameOf = s => (s.artist ? `${s.artist} - ${s.title}` : s.title);
const PENDING = ["pending", "searching", "downloading", "completing"];

function selectedKeys() {
    const out = new Set();
    for (const l of job.lists) if (l.on) l.keys.forEach(k => out.add(k));
    return [...out];
}

function counts() {
    const c = { total: 0, have: 0, done: 0, review: 0, missing: 0, error: 0, skipped: 0, pending: 0 };
    for (const k of selectedKeys()) {
        const st = job.songs[k].status;
        c.total++;
        if (PENDING.includes(st)) c.pending++;
        else c[st]++;
    }
    return c;
}

// Canciones repetidas en varias listas se bajan una sola vez.
function addLists(lists) {
    let added = 0;
    // Volver a traer la biblioteca completa la lista que ya existe, no la duplica.
    const before = new Map(job.lists.map(l => [l.name, l]));
    for (const list of lists) {
        const keys = [];
        for (const s of list.songs) {
            const k = keyOf(s);
            if (!job.songs[k]) { job.songs[k] = { ...s, status: "pending" }; added++; }
            else if (s.url && !job.songs[k].url) job.songs[k].url = s.url;
            if (!keys.includes(k)) keys.push(k);
        }
        const known = before.get(list.name);
        if (known) {
            known.keys = [...new Set([...known.keys, ...keys])];
            continue;
        }
        let name = list.name;
        for (let n = 2; job.lists.some(l => l.name === name); n++) name = `${list.name} (${n})`;
        job.lists.push({ name, keys, on: true });
    }
    return added;
}

async function dataPath() {
    return `${await invoke("get_user_data_dir")}/${JOB_FILE}`;
}

async function readJson(path) {
    if (!(await invoke("fs_exists", { path }))) return null;
    return JSON.parse(new TextDecoder().decode(new Uint8Array(await invoke("fs_read_file", { path }))));
}

function save(now = false) {
    clearTimeout(saveTimer);
    const write = async () => {
        try {
            const data = Array.from(new TextEncoder().encode(JSON.stringify(job)));
            await invoke("fs_write_file", { path: await dataPath(), data });
        } catch (e) { console.warn("Importar: no se pudo guardar el progreso:", e); }
    };
    if (now) return write();
    saveTimer = setTimeout(write, 800);
}

async function defaults() {
    let cfg = {};
    try { cfg = (await readJson(`${await invoke("get_user_data_dir")}/DescargarMusica/config.json`)) || {}; } catch (e) { /* sin configuración */ }
    const folder = (cfg.music_folder || "").trim() || await invoke("dl_default_music_dir").catch(() => "");
    return {
        folder, listsFolder: folder ? `${folder.replace(/[\\/]+$/, "")}/Listas` : "",
        format: "mp3", quality: String(cfg.default_quality || "320"),
        m3u8: true, mbp: false, complete: true, started: false, lists: [], songs: {},
    };
}

// ── Traer canciones ─────────────────────────────────────────────────────
async function refreshHave() {
    const keys = Object.keys(job.songs).filter(k => ["pending", "have", "missing", "error"].includes(job.songs[k].status));
    if (!job.folder || !keys.length) return;
    const found = await invoke("lib_lookup", { folder: job.folder, songs: keys.map(k => job.songs[k]) });
    keys.forEach((k, i) => {
        const s = job.songs[k];
        if (found[i]) { s.status = "have"; s.path = found[i]; }
        else if (s.status === "have") { s.status = "pending"; delete s.path; }
    });
}

async function take(library) {
    const warnings = library.warnings || [];
    if (library.lists.length) {
        job ||= await defaults();
        addLists(library.lists);
        await refreshHave();
        save();
    }
    // Cada aviso es "archivo: motivo"; se traduce el motivo.
    notice = warnings.map(w => { const i = w.indexOf(": "); return i < 0 ? t(w) : `${w.slice(0, i)}: ${t(w.slice(i + 2))}`; }).join(". ");
    paint();
}

async function fromFiles(paths) {
    const usable = paths.filter(p => EXTS.includes(p.split(".").pop().toLowerCase()));
    if (!usable.length) { notice = t("Ese tipo de archivo no es una lista"); return paint(); }
    working(true);
    try { await take(await invoke("lib_parse", { paths: usable })); }
    catch (e) { notice = String(e); paint(); }
    working(false);
}

// YouTube, YouTube Music y SoundCloud se leen con el mismo lector de Descargas.
async function fromMediaLink(url) {
    const info = await invoke("dl_fetch_info", { url, smartSearch: false, job: "library" });
    const toSong = tr => {
        const title = tr.title || tr.title_raw || "";
        const cut = title.indexOf(" - ");
        const [a, b] = cut > 0 ? [title.slice(0, cut), title.slice(cut + 3)] : [tr.channel || "", title];
        const secs = String(tr.duration || "").split(":").reduce((n, p) => n * 60 + (+p || 0), 0);
        return { artist: a.trim(), title: b.trim(), album: "", duration: secs, url: tr.url || tr.track_url || url };
    };
    const tracks = info.is_playlist ? info.tracks : [{ ...info, url: info.track_url }];
    return { lists: [{ name: info.playlist_title || info.title || "Lista", songs: tracks.map(toSong).filter(s => s.title) }], warnings: [] };
}

async function fromText(text) {
    const value = text.trim();
    if (!value) return;
    working(true);
    try {
        const media = /^https?:\/\/\S+$/.test(value) && /(youtube\.com|youtu\.be|soundcloud\.com)/i.test(value);
        await take(media ? await fromMediaLink(value) : await invoke("lib_parse_text", { text: value }));
    } catch (e) { notice = String(e); paint(); }
    working(false);
}

function working(on) {
    root.querySelector(".im-load")?.toggleAttribute("disabled", on);
    root.querySelector(".im-wait")?.toggleAttribute("hidden", !on);
}

// ── Buscar y bajar ──────────────────────────────────────────────────────
function nextSong() {
    return selectedKeys().find(k => job.songs[k].status === "pending" && !busy.has(k));
}

async function download(k) {
    const s = job.songs[k];
    s.status = "downloading"; delete s.error; schedulePaint();
    const path = await invoke("dl_download", {
        url: s.url, quality: job.quality, titleClean: nameOf(s), tracks: [], indices: null, sourceAbr: null,
        customFolder: job.folder, artist: s.artist, thumbnailUrl: null, token: `lib-${Math.random().toString(36).slice(2)}`,
        format: job.format, keepExisting: true,
    });
    s.path = path;
    if (job.complete) {
        s.status = "completing"; schedulePaint();
        // Portada, álbum, letra: si no hay datos, la canción se queda como está.
        await invoke("md_update_single", { path }).catch(() => {});
    }
    // El álbum y el año que venían en la exportación mandan sobre lo que se
    // adivine en internet (que suele salir de un recopilatorio).
    const known = {};
    if (s.album) known.album = s.album;
    if (s.year) known.year = s.year;
    if (s.album || s.year) await invoke("md_write_tags", { path, updates: known }).catch(() => {});
    if (job.complete && s.album) await invoke("md_album_cover", { path, artist: s.artist, album: s.album }).catch(() => {});
    s.status = "done";
    delete s.candidates;
}

async function handle(k) {
    const s = job.songs[k];
    try {
        if (!s.url) {
            s.status = "searching"; schedulePaint();
            const found = await invoke("lib_match", { artist: s.artist, title: s.title, duration: s.duration || null });
            if (!found.length) {
                s.status = "missing";
                // Muchas seguidas sin un solo resultado: casi seguro es la red o
                // que la fuente dejó de responder, no las canciones.
                if (++missingRun >= 8) rest();
                return;
            }
            missingRun = 0;
            s.candidates = found;
            if (found[0].confidence !== "ok") { s.status = "review"; return; }
            s.url = found[0].url;
        }
        await download(k);
        failures = missingRun = cooldowns = 0;
    } catch (e) {
        s.status = "error"; s.error = String(e);
        if (++failures >= 6) rest();
    }
}

// Con miles de canciones nadie va a estar pendiente: se descansa y se sigue solo.
function rest() {
    failures = missingRun = 0;
    if (++cooldowns <= 3) {
        cooldownUntil = Date.now() + PAUSE;
        notice = t("Varios fallos seguidos; puede que la fuente esté limitando las peticiones. Atelier espera 10 minutos y sigue solo.");
    } else {
        running = false;
        notice = t("Los fallos continúan. Revisa tu conexión y pulsa Continuar más tarde.");
    }
    paint();
}

async function worker() {
    while (running) {
        if (Date.now() < cooldownUntil) { await new Promise(r => setTimeout(r, 2000)); continue; }
        if (cooldownUntil) { cooldownUntil = 0; notice = ""; paint(); }
        const k = nextSong();
        if (!k) return;
        busy.add(k);
        try { await handle(k); } finally { busy.delete(k); }
        save();
        schedulePaint();
    }
}

let pool = null;
async function start() {
    if (running) return;
    if (!job.folder) { notice = t("Elige la carpeta de música"); return paint(); }
    running = true; failures = missingRun = cooldowns = cooldownUntil = 0; notice = ""; job.started = true;
    paint();
    await pool;                  // los que aún terminan de una pausa
    pool = Promise.all(Array.from({ length: WORKERS }, worker));
    await pool;
    running = false;
    await writeLists();
    save(true);
    paint();
    if (!nextSong()) askToReview();
}

// Al terminar, lo dudoso y lo que no apareció se pregunta, no se queda callado.
async function askToReview() {
    const c = counts();
    if (!c.review && !c.missing) return;
    filter = "review";
    paint();
    const parts = [c.review && `Dudosas: ${c.review}`, c.missing && `No encontradas: ${c.missing}`].filter(Boolean).map(t).join(" · ");
    window.AlejoNotify?.push(`${t("Importación terminada. Faltan por revisar.")} ${parts}`);
    if (!root.offsetParent || document.querySelector("dialog[open]")) return;
    await UI.dialog({
        title: "Faltan canciones por revisar",
        body: `<p>${esc(parts)}</p><p>En las dudosas eliges cuál bajar. En las que no aparecieron puedes corregir el nombre y buscar otra vez, o pegar un enlace.</p>`,
        actions: [{ label: "Revisar", value: true, kind: "pri" }],
    });
}

async function writeLists() {
    const formats = [job.m3u8 && "m3u8", job.mbp && "mbp"].filter(Boolean);
    if (!formats.length || !job.listsFolder) return;
    const lists = job.lists.filter(l => l.on).map(l => ({
        name: l.name,
        entries: l.keys.map(k => job.songs[k]).filter(s => s.path).map(s => ({ path: s.path, title: nameOf(s), duration: s.duration || 0 })),
    }));
    try {
        const files = await invoke("lib_write_lists", { folder: job.listsFolder, lists, formats });
        job.written = files.length;
    } catch (e) { notice = String(e); }
}

// ── Pintado ─────────────────────────────────────────────────────────────
function schedulePaint() {
    if (paintQueued) return;
    paintQueued = true;
    requestAnimationFrame(() => { paintQueued = false; paintProgress(); });
}

const HELP = `<details class="im-help"><summary>Cómo sacar tus listas de cada servicio</summary>
    <ul>
        <li><b translate="no">Spotify</b> <span>Usa el botón de arriba. También sirve el ZIP de "Descargar tus datos" de tu cuenta, que tarda unos días en llegar.</span></li>
        <li><b translate="no">Apple Music</b> <span>Archivo, Biblioteca, Exportar biblioteca. Genera un XML.</span></li>
        <li><b translate="no">YouTube, SoundCloud, Deezer</b> <span>Pega el enlace de una lista pública.</span></li>
        <li><b translate="no">MusicBee, foobar2000, VLC</b> <span>Sirven sus listas M3U, PLS o MBP.</span></li>
    </ul>
</details>`;

// El mismo botón en las tres vistas: se puede volver a traer la biblioteca.
function exportifyHtml(kind) {
    return `<button type="button" class="ui-btn ${kind}" data-act="spotify">${ic("link")} Abrir Exportify</button>
        <span class="im-watch" hidden>Esperando el archivo en Descargas...</span>
        <button type="button" class="ui-btn sm im-found" data-act="found" hidden>Usar el que ya está en Descargas</button>`;
}

function showWatch() {
    const wait = root.querySelector(".im-watch");
    if (wait) wait.hidden = !watch;
    const old = root.querySelector(".im-found");
    if (old) old.hidden = !watch?.old;
}

function sourceHtml() {
    return `<div class="im-source">
        <section class="im-spotify">
            <h3>Toda tu biblioteca de Spotify de una vez</h3>
            <ol>
                <li><span>Abre Exportify y entra con tu cuenta. Es un sitio de terceros, de código abierto, que solo pide permiso de lectura.</span></li>
                <li><span>Pulsa "Export All". Baja un archivo con todas tus listas y tus "Me gusta".</span></li>
                <li><span>Vuelve aquí: Atelier lo recoge solo de tu carpeta de descargas.</span></li>
            </ol>
            <div class="im-spotify-go">${exportifyHtml("pri")}</div>
        </section>
        <button type="button" class="im-drop" data-act="files">${ic("upload")}<b>Suelta aquí tu exportación o tus listas</b><span translate="no">ZIP, JSON, CSV, XML, M3U, PLS, MBP, TXT</span></button>
        <div class="im-paste">
            <textarea class="ui-inp im-text" rows="3" placeholder="O pega un enlace de una lista, o líneas Artista - Título" aria-label="Enlace o lista de canciones"></textarea>
            <button type="button" class="ui-btn im-load" data-act="text">Leer</button>
        </div>
        <p class="im-wait" hidden>Leyendo la lista...</p>
        ${HELP}
        <p class="im-legal">Atelier no descarga desde Spotify ni Apple Music: lee los nombres y busca cada canción en YouTube, SoundCloud o Bandcamp. Baja solo lo que tengas derecho a tener.</p>
    </div>`;
}

function folderRow(label, key) {
    return `<div class="im-field"><span class="im-label">${label}</span>
        <button type="button" class="ui-btn sm im-folder" data-folder="${key}" title="${esc(job[key])}">${ic("folder")}<span translate="no"><bdi dir="ltr">${esc(job[key] || t("Elegir"))}</bdi></span></button></div>`;
}

function setupHtml() {
    return `<div class="im-setup">
        <div class="im-lists">
            <div class="im-head"><h3>Tus listas</h3>${exportifyHtml("sm")}<button type="button" class="ui-btn sm" data-act="files">${ic("plus")} Agregar</button></div>
            <ul>${job.lists.map((l, i) => {
                const have = l.keys.filter(k => job.songs[k].status === "have").length;
                return `<li><label class="ui-check"><input type="checkbox" data-list="${i}" ${l.on ? "checked" : ""}><span><b translate="no">${esc(l.name)}</b><small>${l.keys.length === 1 ? "1 canción" : `${l.keys.length} canciones`}${have ? `<span> · Ya tienes: ${have}</span>` : ""}</small></span></label></li>`;
            }).join("")}</ul>
        </div>
        <div class="im-options">
            ${folderRow("Guardar la música en", "folder")}
            <div class="im-field"><span class="im-label">Formato</span>${UI.select({ bind: "format", value: job.format, label: "Formato", options: [["mp3", "MP3"], ["m4a", "M4A"], ["opus", "Opus"]] })}</div>
            <div class="im-field"><span class="im-label">Calidad</span>${UI.select({ bind: "quality", value: job.quality, label: "Calidad", options: ["320", "256", "192", "128"].map(q => [q, `${q} kbps`]) })}</div>
            ${UI.check({ bind: "complete", checked: job.complete, label: "Completar portada, álbum, año y letra" })}
            <div class="im-field"><span class="im-label">Crear listas</span><div class="im-checks">
                ${UI.check({ bind: "m3u8", checked: job.m3u8, label: "M3U8 (Sonora y casi todos)" })}
                ${UI.check({ bind: "mbp", checked: job.mbp, label: "MBP (MusicBee)" })}</div></div>
            ${job.m3u8 || job.mbp ? folderRow("Guardar las listas en", "listsFolder") : ""}
        </div>
    </div>
    <div class="im-foot">
        <button type="button" class="ui-btn" data-act="clear">Vaciar</button>
        <span class="im-grow"></span>
        <button type="button" class="ui-btn pri" data-act="start"></button>
    </div>`;
}

const STATUS = {
    pending: "En cola", searching: "Buscando", downloading: "Bajando", completing: "Completando datos",
    done: "Bajada", have: "Ya la tenías", review: "Dudosa", missing: "No encontrada", error: "Falló", skipped: "Omitida",
};
const FILTERS = [["review", "Por revisar"], ["error", "Fallidas"], ["active", "En curso"], ["all", "Todas"]];

function progressHtml() {
    return `<div class="im-run">
        <div class="im-status"><b data-sum></b><span data-sub></span></div>
        <div class="ui-progress"><i data-bar></i></div>
        <div class="ui-tabs im-filters">${FILTERS.map(([id, label]) => `<button type="button" class="ui-tab${filter === id ? " active" : ""}" data-filter="${id}">${label} <em data-n="${id}"></em></button>`).join("")}</div>
        <div class="im-bulk">
            <button type="button" class="ui-btn sm" data-act="accept" hidden>Bajar la primera opción en todas las dudosas</button>
            <button type="button" class="ui-btn sm" data-act="again" hidden>Buscar otra vez las no encontradas</button>
        </div>
        <ul class="im-songs"></ul>
    </div>
    <div class="im-foot">
        <button type="button" class="ui-btn" data-act="back">Cambiar opciones</button>
        <button type="button" class="ui-btn" data-act="clear">Vaciar</button>
        <span class="im-grow"></span>
        ${exportifyHtml("")}
        <button type="button" class="ui-btn" data-act="lists">${ic("list")} Actualizar listas</button>
        <button type="button" class="ui-btn pri" data-act="toggle"></button>
    </div>`;
}

function rowHtml(k) {
    const s = job.songs[k];
    const editable = ["review", "missing", "error", "pending"].includes(s.status);
    const asking = s.status === "review" || s.status === "missing";
    const length = secs => (secs ? `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, "0")}` : "");
    const choices = s.status === "review" && s.candidates ? `<ul class="im-cands">${s.candidates.slice(0, 3).map((c, i) => `<li>
            <span translate="no"><b>${esc(c.label)}</b><small>${esc([c.source, c.channel, length(c.duration_secs)].filter(Boolean).join(" · "))}</small></span>
            <button type="button" class="ui-btn sm" data-pick="${i}">Bajar esta</button></li>`).join("")}</ul>` : "";
    const link = asking ? `<div class="im-link">
            <input class="ui-inp im-url" placeholder="O pega un enlace de la canción" aria-label="Enlace de la canción" spellcheck="false">
            <button type="button" class="ui-btn sm" data-song="link">Usar enlace</button></div>` : "";
    const actions = asking ? `<button type="button" class="ui-btn sm" data-song="retry">Buscar de nuevo</button><button type="button" class="ui-btn sm" data-song="skip">Omitir</button>`
        : s.status === "error" || s.status === "skipped" ? `<button type="button" class="ui-btn sm" data-song="retry">Reintentar</button>` : "";
    return `<li class="im-song" data-key="${esc(k)}" data-status="${s.status}">
        <div class="im-line">
            ${editable ? `<input class="ui-inp im-name" value="${esc(nameOf(s))}" aria-label="Nombre del archivo" spellcheck="false">`
                : `<span class="im-title" translate="no">${esc(nameOf(s))}</span>`}
            ${s.status === "review" && s.duration ? `<span class="im-len" translate="no">${length(s.duration)}</span>` : ""}
            <span class="im-badge">${STATUS[s.status]}</span>
            ${actions}
        </div>
        ${s.error ? `<p class="im-error">${esc(s.error)}</p>` : ""}
        ${choices}
        ${link}
    </li>`;
}

let shownRows = "";
function paintProgress() {
    if (!job) return;
    const run = root.querySelector(".im-run");
    if (!run) {
        const go = root.querySelector('[data-act="start"]');
        if (go) {
            const n = counts().pending;
            go.textContent = n === 1 ? t("Buscar y bajar 1 canción") : t("Buscar y bajar {n} canciones").replace("{n}", n);
            go.disabled = !selectedKeys().length;
        }
        return;
    }
    const c = counts();
    const finished = c.total - c.pending;
    run.querySelector("[data-sum]").textContent = `${finished} de ${c.total} canciones`;
    run.querySelector("[data-sub]").textContent = [
        `Bajadas: ${c.done}`, `Ya estaban: ${c.have}`, c.review && `Dudosas: ${c.review}`, c.missing && `No encontradas: ${c.missing}`, c.error && `Fallidas: ${c.error}`,
        !running && job.written && `Listas escritas: ${job.written}`,
    ].filter(Boolean).map(t).join(" · ");
    run.querySelector("[data-bar]").style.width = `${c.total ? (finished / c.total) * 100 : 0}%`;
    run.querySelector('[data-act="accept"]').hidden = filter !== "review" || !c.review;
    run.querySelector('[data-act="again"]').hidden = filter !== "review" || !c.missing;
    const groups = { review: ["review", "missing"], error: ["error"], active: ["searching", "downloading", "completing"], all: Object.keys(STATUS) };
    for (const [id] of FILTERS) run.querySelector(`[data-n="${id}"]`).textContent = selectedKeys().filter(k => groups[id].includes(job.songs[k].status)).length;
    const toggle = root.querySelector('[data-act="toggle"]');
    toggle.textContent = running ? "Pausar" : "Continuar";
    toggle.hidden = !running && !c.pending;

    const keys = selectedKeys().filter(k => groups[filter].includes(job.songs[k].status));
    const list = run.querySelector(".im-songs");
    const stamp = filter + keys.slice(0, ROWS).map(k => k + job.songs[k].status).join() + keys.length;
    // No se repinta mientras se escribe un nombre.
    if (stamp === shownRows || list.contains(document.activeElement) && document.activeElement.matches("input")) return;
    shownRows = stamp;
    list.innerHTML = keys.length
        ? keys.slice(0, ROWS).map(rowHtml).join("") + (keys.length > ROWS ? `<li class="im-more">Hay ${keys.length - ROWS} más.</li>` : "")
        : `<li class="im-more">${filter === "review" ? "Nada por revisar." : filter === "error" ? "Ningún fallo." : "Nada aquí."}</li>`;
}

function paint() {
    if (!root) return;
    shownRows = "";
    const view = !job ? "source" : job.started ? "run" : "setup";
    root.innerHTML = `${notice ? `<p class="im-notice" role="alert">${esc(notice)}</p>` : ""}${view === "source" ? sourceHtml() : view === "setup" ? setupHtml() : progressHtml()}`;
    paintProgress();
    showWatch();
}

// ── Recoger el archivo de Exportify ─────────────────────────────────────
async function exportsInDownloads() {
    const dir = await invoke("dl_default_downloads_dir").catch(() => "");
    if (!dir) return { dir, names: [] };
    const entries = await invoke("fs_read_dir", { path: dir }).catch(() => []);
    const all = new Set(entries.map(e => e.name));
    // Con su ".part" al lado, el navegador todavía lo está bajando.
    return { dir, names: entries.map(e => e.name).filter(n => ZIP.test(n) && !all.has(`${n}.part`)) };
}

const joined = (dir, name) => `${dir.replace(/[\\/]+$/, "")}/${name}`;

async function watchSpotify() {
    const before = await exportsInDownloads();
    await invoke("open_url", { url: EXPORTIFY }).catch(e => { notice = String(e); paint(); });
    const mine = ++watching;
    const known = new Set(before.names);
    watch = { old: before.names.length > 0 };
    showWatch();
    let seen = "";
    for (let i = 0; i < 300 && mine === watching; i++) {
        await new Promise(r => setTimeout(r, 3000));
        const fresh = (await exportsInDownloads()).names.find(n => !known.has(n));
        // Se espera una vuelta más por si el navegador aún lo está escribiendo.
        if (fresh && fresh === seen && mine === watching) {
            watching++;
            watch = null;
            showWatch();
            return fromFiles([joined(before.dir, fresh)]);
        }
        seen = fresh || "";
    }
    if (mine === watching) { watch = null; showWatch(); }
}

async function useFound() {
    const { dir, names } = await exportsInDownloads();
    const rank = n => +(n.match(/\((\d+)\)/)?.[1] || 0);
    const latest = names.sort((a, b) => rank(b) - rank(a))[0];
    watching++;
    watch = null;
    showWatch();
    if (latest) await fromFiles([joined(dir, latest)]);
}

// ── Acciones ────────────────────────────────────────────────────────────
async function pickFiles() {
    const paths = await invoke("pick_paths", { folder: false, multiple: true, mode: "lists" }).catch(() => []);
    if (paths?.length) await fromFiles(paths);
}

async function clearJob() {
    const go = await UI.dialog({
        title: "Vaciar la importación",
        body: "<p>Se olvidan las listas y el progreso. La música ya bajada y las listas escritas se quedan.</p>",
        actions: [{ label: "Cancelar", value: null }, { label: "Vaciar", value: true, kind: "dng" }],
    });
    if (!go) return;
    running = false;
    job = null; notice = "";
    clearTimeout(saveTimer);
    await invoke("dl_delete_file", { filePath: await dataPath() }).catch(() => {});
    paint();
}

function rename(input) {
    const k = input.closest(".im-song").dataset.key;
    const s = job.songs[k];
    const value = input.value.trim();
    if (!value || value === nameOf(s)) return;
    const cut = value.indexOf(" - ");
    s.artist = cut > 0 ? value.slice(0, cut).trim() : "";
    s.title = cut > 0 ? value.slice(cut + 3).trim() : value;
    save();
}

async function onClick(e) {
    const b = e.target.closest("button");
    if (!b) return;
    if (b.dataset.act === "files") return pickFiles();
    if (b.dataset.act === "spotify") return watchSpotify();
    if (b.dataset.act === "found") return useFound();
    if (b.dataset.act === "again" || b.dataset.act === "accept") {
        const from = b.dataset.act === "again" ? "missing" : "review";
        const keys = selectedKeys().filter(k => job.songs[k].status === from);
        if (from === "review") {
            const go = await UI.dialog({
                title: "Bajar la primera opción",
                body: "<p>Se bajará la primera coincidencia de cada canción dudosa. Algunas pueden ser en vivo, versiones o no ser la que buscas.</p>",
                actions: [{ label: "Cancelar", value: null }, { label: "Bajar", value: true, kind: "pri" }],
            });
            if (!go) return;
        }
        for (const k of keys) {
            const s = job.songs[k];
            if (from === "review") s.url = s.candidates?.[0]?.url;
            s.status = "pending";
        }
        save();
        shownRows = "";
        paintProgress();
        return start();
    }
    if (b.dataset.act === "text") return fromText(root.querySelector(".im-text").value);
    if (b.dataset.act === "clear") return clearJob();
    if (b.dataset.act === "start") return start();
    if (b.dataset.act === "back") { running = false; job.started = false; return paint(); }
    if (b.dataset.act === "lists") { await writeLists(); return paint(); }
    if (b.dataset.act === "toggle") {
        if (running) { running = false; return paintProgress(); }
        return start();
    }
    if (b.dataset.filter) {
        filter = b.dataset.filter;
        root.querySelectorAll("[data-filter]").forEach(x => x.classList.toggle("active", x === b));
        shownRows = "";
        return paintProgress();
    }
    if (b.dataset.folder) {
        const picked = await invoke("pick_paths", { folder: true, multiple: false, mode: "folder" }).catch(() => []);
        if (!picked?.[0]) return;
        job[b.dataset.folder] = picked[0];
        if (b.dataset.folder === "folder") {
            job.listsFolder = `${picked[0].replace(/[\\/]+$/, "")}/Listas`;
            await refreshHave();
        }
        save();
        return paint();
    }
    const row = b.closest(".im-song");
    if (!row) return;
    const s = job.songs[row.dataset.key];
    if (b.dataset.pick !== undefined) { s.url = s.candidates[+b.dataset.pick].url; s.status = "pending"; }
    else if (b.dataset.song === "skip") s.status = "skipped";
    else if (b.dataset.song === "retry") { s.status = "pending"; delete s.url; delete s.error; delete s.candidates; }
    else if (b.dataset.song === "link") {
        const url = row.querySelector(".im-url").value.trim();
        if (!/^https?:\/\/\S+$/.test(url)) return row.querySelector(".im-url").focus();
        s.url = url; s.status = "pending"; delete s.error;
    }
    save();
    shownRows = "";
    paintProgress();
    // Lo que se acaba de decidir se baja sin tener que pulsar nada más.
    if (!running && s.status === "pending") start();
}

function onChange(e) {
    const el = e.target;
    if (el.classList.contains("im-name")) return rename(el);
    if (!job) return;
    if (el.dataset.list !== undefined) { job.lists[+el.dataset.list].on = el.checked; save(); return paintProgress(); }
    const k = el.dataset.bind;
    if (!k) return;
    job[k] = el.dataset.bool !== undefined ? el.checked : el.value;
    save();
    if (k === "m3u8" || k === "mbp") paint();
}

registerRenderer("importar", {
    async render(tool, area) {
        root = area;
        area.innerHTML = "";
        area.classList.add("im-root");
        area.addEventListener("click", onClick);
        area.addEventListener("change", onChange);
        area.addEventListener("input", e => { if (e.target.dataset.bind) onChange(e); });

        // Archivos soltados sobre la ventana, solo con esta pestaña a la vista.
        window.__TAURI__.event.listen("tauri://drag-drop", ev => {
            if (area.offsetParent && ev.payload?.paths?.length) fromFiles(ev.payload.paths);
        });

        try {
            job = await readJson(await dataPath());
            // Lo que quedó a medias al cerrar vuelve a la cola.
            for (const s of Object.values(job?.songs || {})) if (["searching", "downloading", "completing"].includes(s.status)) s.status = "pending";
        } catch (e) { job = null; }
        paint();
    },
    onOutput() {},
    onDone() {},
});

})();
