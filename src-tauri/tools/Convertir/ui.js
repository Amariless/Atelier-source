// ui.js: Convertir (convertidor de archivos; ver convert.rs).
//
// Se sueltan archivos de cualquier tipo, quedan agrupados por familia y cada
// grupo elige su formato de salida en un único selector con búsqueda. Lo que
// necesita un programa aparte se ofrece ahí mismo, con su botón de instalar.

(function () {

const UI = window.AtelierUI;
const { esc } = UI;
const ic = (name, cls) => (window.AtelierIcons ? window.AtelierIcons.svg(name, cls) : "");
const t = s => window.AtelierI18n.t(s);
const baseName = p => String(p).split(/[\\/]/).pop();
const dirName = p => { const m = String(p).match(/^(.*)[\\/][^\\/]*$/); return m ? m[1] || "/" : ""; };

// Lo que se vio al probarla: se enseña antes de instalarla o usarla.
const AI_LIMITS = `<div class="cv-note cv-limits">
    <p><b>Funciona mejor con</b> <span>ilustraciones, dibujos, rostros pintados, bordes y letras grandes. Además limpia el ruido de los JPEG.</span></p>
    <p><b>No funciona bien con</b> <span>letra pequeña en imágenes de baja calidad: puede quedar ilegible. Usa el método Clásico o marca esa zona. Las texturas finas, como el agua o el pelo, pueden quedar lisas, y en fotos de personas conviene revisar las caras.</span></p>
</div>`;

// Tipo de un archivo según su nombre (igual que kind_of en convert.rs).
const SYN = {
    jpeg: "jpg", jpe: "jpg", jfif: "jpg", tif: "tiff", heif: "heic", yml: "yaml", htm: "html", xhtml: "html", markdown: "md", mkd: "md",
    text: "txt", latex: "tex", asciidoc: "adoc", aif: "aiff", oga: "ogg", mpg4: "mp4", mpeg: "mpg", tgz: "tar.gz", tbz: "tar.bz2",
    tbz2: "tar.bz2", txz: "tar.xz", tzst: "tar.zst", j2c: "jp2", jpx: "jp2",
};
function kindOf(path) {
    const name = baseName(path).toLowerCase();
    const compound = name.match(/\.(tar\.(gz|bz2|xz|zst))$/);
    if (compound) return compound[1];
    const i = name.lastIndexOf(".");
    const e = i < 0 ? "" : name.slice(i + 1);
    return SYN[e] || e;
}

const FAMILIES = {
    image: ["Imágenes", "image"], document: ["Documentos", "doc"], sheet: ["Hojas de cálculo", "grid"], slides: ["Presentaciones", "monitor"],
    drawing: ["Dibujos y vectores", "shape"], ebook: ["Libros electrónicos", "book"], data: ["Datos", "list"], audio: ["Audio", "music"],
    video: ["Video", "scene"], subtitle: ["Subtítulos", "text"], archive: ["Comprimidos", "package"], model: ["Modelos 3D", "box"], other: ["Otros archivos", "doc"],
};
const familyName = f => (FAMILIES[f] || FAMILIES.other)[0];

const QUALITY = new Set(["jpg", "webp", "avif", "heic", "jxl", "jp2"]);
const LOSSLESS_AUDIO = new Set(["wav", "flac", "aiff"]);
// Formatos que se pueden ampliar sin cambiarlos.
const SAME_IMAGE = new Set(["png", "jpg", "webp", "bmp", "tiff", "tga", "qoi", "avif", "heic", "jxl", "jp2"]);
const SAME_VIDEO = new Set(["mp4", "mkv", "webm", "avi", "mov", "wmv", "flv", "ogv", "mpg", "ts", "m4v", "3gp"]);
const AI = "realesrgan";
const AI_MODELS = [["photo", "Foto (recomendado)"], ["soft", "Suave y rápido"], ["art", "Ilustración y dibujos"]];

const S = {
    files: [],          // { id, path, name, kind, state, percent, outputs, error }
    nextId: 1,
    formats: [],        // convert_formats
    byExt: {},
    targets: {},        // kind -> convert_targets
    choice: {},         // grupo -> { target, quality, maxSide, dpi, kbps, videoQ, maxHeight, password }
    outMode: "same",
    outdir: "",
    running: false,
    cancelled: false,
    jobs: {},           // job -> archivos del trabajo
    current: null,
    visible: false,
    root: null,
    naming: null,       // regla de nombres para las salidas
    undo: null,         // último renombrado, para deshacerlo
    notice: "",
};

const $ = sel => S.root && S.root.querySelector(sel);
const engineName = id => (S.engineList || []).find(e => e.id === id)?.name || id;

// ── Datos del backend ───────────────────────────────────────────────────
async function loadFormats() {
    const [formats, list] = await Promise.all([invoke("convert_formats").catch(() => []), UI.engines(true)]);
    S.formats = formats;
    S.byExt = Object.fromEntries(formats.map(f => [f.ext, f]));
    S.engineList = list;
}
async function loadTargets() {
    await Promise.all([...new Set(S.files.map(f => f.kind))].filter(k => !S.targets[k]).map(async k => {
        S.targets[k] = await invoke("convert_targets", { ext: k }).catch(() => []);
    }));
}

/** Formatos válidos para todos los tipos del grupo. Un archivo que ya está en
 *  el formato elegido se deja como está. */
function groupTargets(kinds) {
    const found = new Map();
    for (const k of kinds) {
        for (const x of S.targets[k] || []) {
            const cur = found.get(x.ext) || { ext: x.ext, family: x.family, needs: [], popular: null, textOnly: false, from: new Set() };
            cur.from.add(k);
            cur.needs = [...new Set([...cur.needs, ...x.needs])];
            if (x.popular != null) cur.popular = Math.min(cur.popular ?? 99, x.popular);
            cur.textOnly ||= x.textOnly;
            found.set(x.ext, cur);
        }
    }
    return [...found.values()]
        .filter(x => kinds.every(k => k === x.ext || x.from.has(k)))
        .sort((a, b) => (!!a.needs.length - !!b.needs.length) || (a.popular ?? 99) - (b.popular ?? 99) || a.ext.localeCompare(b.ext));
}

/** El formato que se propone: uno de los habituales que conserve el diseño,
 *  aunque pida instalar algo, antes que quedarse solo con el texto. */
function suggest(g) {
    const other = g.targets.filter(x => !g.kinds.includes(x.ext));
    const usual = other.filter(x => x.popular != null && !x.textOnly).sort((a, b) => a.popular - b.popular);
    return usual.find(x => !x.needs.length) || usual[0] || other.find(x => !x.needs.length) || null;
}

/** Los archivos agrupados por familia; si una familia no comparte ningún
 *  formato de salida, se separa por tipo. */
function groups() {
    const fam = new Map();
    for (const f of S.files) {
        const key = S.byExt[f.kind]?.family || "other";
        if (!fam.has(key)) fam.set(key, []);
        fam.get(key).push(f);
    }
    const out = [];
    for (const [family, files] of fam) {
        const kinds = [...new Set(files.map(f => f.kind))];
        const targets = groupTargets(kinds);
        if (targets.length || kinds.length === 1) out.push({ id: family, family, files, targets, kinds });
        else for (const k of kinds) out.push({ id: `${family}:${k}`, family, files: files.filter(f => f.kind === k), targets: groupTargets([k]), kinds: [k] });
    }
    return out.map(g => {
        const c = (S.choice[g.id] ||= { target: null, quality: 85, maxSide: 0, dpi: 150, kbps: 192, videoQ: "media", maxHeight: 0, password: "", upscale: 1, method: "classic", model: "photo", strength: 80, guard: true, keep: {} });
        const own = g.kinds.length === 1 && g.kinds[0];
        const sameSet = g.family === "image" ? SAME_IMAGE : g.family === "video" ? SAME_VIDEO : null;
        if (sameSet?.has(own) && S.byExt[own]?.write && !g.targets.some(x => x.ext === own)) {
            g.targets = [...g.targets, { ext: own, family: g.family, needs: [], popular: null, textOnly: false, same: true }];
        }
        if (!g.targets.some(x => x.ext === c.target)) c.target = suggest(g)?.ext || null;
        g.choice = c;
        g.target = g.targets.find(x => x.ext === c.target) || null;
        g.todo = g.files.filter(f => f.kind !== c.target || enlarging(g));
        return g;
    });
}
const ready = () => groups().filter(g => g.target && !g.target.needs.length && g.todo.length && !aiMissing(g));
const enlarging = g => !!g?.target && +g.choice.upscale > 1 && ["image", "video"].includes(g.family) && g.target.family === g.family;
const aiInstalled = () => !!(S.engineList || []).find(e => e.id === AI)?.available;
const aiMissing = g => enlarging(g) && g.family === "image" && g.choice.method === "ai" && !aiInstalled();

// ── Archivos ────────────────────────────────────────────────────────────
async function addFiles(paths) {
    if (S.running || !paths?.length) return;
    const known = new Set(S.files.map(f => f.path));
    const fresh = paths.filter(p => !known.has(p));
    if (!fresh.length) return;
    if (!S.formats.length) await loadFormats();
    S.files.push(...fresh.map(p => ({ id: S.nextId++, path: p, name: baseName(p), kind: kindOf(p), state: "wait", percent: 0, outputs: [], error: "" })));
    await loadTargets();
    render();
}
async function pickFiles() {
    addFiles(await invoke("pick_paths", { folder: false, multiple: true, mode: "any" }));
}
async function pickOutdir() {
    const r = await invoke("pick_paths", { folder: true, multiple: false, mode: "any" });
    if (!r?.[0]) return false;
    S.outdir = r[0];
    S.outMode = "folder";
    render();
    return true;
}
const reset = f => Object.assign(f, { state: "wait", percent: 0, outputs: [], error: "" });

// ── Conversión ──────────────────────────────────────────────────────────
function pendingCount(list) {
    const pending = list.reduce((n, g) => n + g.todo.filter(f => f.state !== "done").length, 0);
    return { pending, total: list.reduce((n, g) => n + g.todo.length, 0) };
}

async function start() {
    const list = ready();
    if (S.running || !list.length) return;
    if (S.outMode === "folder" && !S.outdir && !(await pickOutdir())) return;
    // Si todo estaba hecho, se repite; si no, solo lo que falta.
    const again = pendingCount(list).pending === 0;
    S.running = true;
    S.cancelled = false;
    const work = list.map(g => ({ g, files: g.todo.filter(f => again || f.state !== "done") })).filter(w => w.files.length);
    work.forEach(w => w.files.forEach(reset));
    const names = S.naming && newStems(S.files, S.naming);
    S.batch = { files: work.flatMap(w => w.files) };
    render();
    for (const [n, w] of work.entries()) {
        if (S.cancelled) { w.files.forEach(f => (f.state = "cancelled")); continue; }
        const job = `cv-${Date.now()}-${n}`;
        S.current = job;
        S.jobs[job] = w.files;
        const { target, choice: c } = w.g;
        const options = {
            quality: QUALITY.has(target.ext) ? +c.quality : null,
            maxSide: target.family === "image" && +c.maxSide ? +c.maxSide : null,
            dpi: +c.dpi,
            audioKbps: +c.kbps,
            videoQuality: c.videoQ,
            maxHeight: +c.maxHeight || null,
            outdir: S.outMode === "folder" ? S.outdir : null,
            pdfPassword: c.password || null,
            upscale: enlarging(w.g) ? +c.upscale : null,
            upscaleAi: w.g.family === "image" && c.method === "ai",
            upscaleModel: c.model,
            upscaleStrength: +c.strength,
            upscaleGuard: c.guard,
            upscaleKeep: w.files.map(f => c.keep[f.id] || []),
            names: names ? w.files.map(f => names.get(f.id)) : null,
        };
        try {
            const results = await invoke("convert_run", { job, files: w.files.map(f => f.path), target: target.ext, options });
            results.forEach((r, i) => Object.assign(w.files[i], {
                state: r.ok ? "done" : r.cancelled ? "cancelled" : "error",
                percent: r.ok ? 1 : 0, outputs: r.outputs || [], error: r.error || "",
            }));
        } catch (e) {
            w.files.forEach(f => Object.assign(f, { state: "error", error: String(e) }));
        }
        delete S.jobs[job];
        render();
    }
    S.running = false;
    S.current = S.batch = null;
    render();
}

function cancel() {
    S.cancelled = true;
    if (S.current) invoke("convert_cancel", { job: S.current });
}

function onProgress(p) {
    const f = S.jobs[p.job]?.[p.index];
    if (!f || p.state !== "running") return;
    f.state = "run";
    f.percent = p.percent ?? null;
    const row = $(`[data-file="${f.id}"]`);
    if (row) row.outerHTML = rowHtml(f, groups().find(g => g.files.includes(f)));
    drawFoot();
}

// ── Dibujo ──────────────────────────────────────────────────────────────
function shell() {
    return `<div class="cv">
        <header class="cv-bar">
            <b data-count></b>
            <span class="cv-grow"></span>
            <button type="button" class="ui-btn" data-act="rename">${ic("edit")}<span>Renombrar</span></button>
            <button type="button" class="ui-btn" data-act="formats">${ic("list")}<span>Formatos admitidos</span></button>
            <button type="button" class="ui-btn" data-act="clear">${ic("x")}<span>Vaciar</span></button>
            <button type="button" class="ui-btn" data-act="add">${ic("plus")}<span>Agregar</span></button>
        </header>
        <div class="cv-strip" hidden></div>
        <div class="cv-main"></div>
        <footer class="cv-foot"></footer>
        <div class="cv-empty">
            <div class="cv-drop">
                ${ic("swap")}
                <h2>Suelta aquí lo que quieras convertir</h2>
                <p>Imágenes, documentos, hojas de cálculo, audio, video, datos, comprimidos y más. Varios a la vez y de tipos distintos.</p>
                <button type="button" class="ui-btn pri" data-act="add">${ic("folder")} Elegir archivos</button>
                <button type="button" class="cv-link" data-act="formats">Ver todos los formatos admitidos</button>
            </div>
        </div>
    </div>`;
}

function rowHtml(f, g) {
    const same = g?.choice.target === f.kind && !enlarging(g);
    let tail = "";
    if (same) tail = `<span class="cv-quiet">Ya está en ${esc(f.kind.toUpperCase())}</span>`;
    else if (f.state === "run") {
        const known = f.percent != null && f.percent > 0;
        tail = `<div class="ui-progress${known ? "" : " indet"}"><i style="width:${known ? Math.round(f.percent * 100) : 0}%"></i></div>`;
    } else if (f.state === "done") {
        const many = f.outputs.length > 1;
        tail = `<span class="cv-done">${ic("check")}<span translate="no" title="${esc(f.outputs[0] || "")}">${esc(many ? baseName(dirName(f.outputs[0])) : baseName(f.outputs[0] || ""))}</span></span>
            ${many ? `<span class="cv-quiet">${f.outputs.length} archivos</span>` : `<button type="button" class="ui-btn sm" data-open="${f.id}">Abrir</button>`}
            <button type="button" class="ui-ib" data-folder="${f.id}" title="Mostrar carpeta" aria-label="Mostrar carpeta">${ic("folder")}</button>`;
    } else if (f.state === "cancelled") tail = `<span class="cv-quiet">Cancelado</span>`;
    return `<li class="cv-file ${same ? "same" : f.state}" data-file="${f.id}">
        <span class="cv-ext" translate="no">${esc((f.kind || "?").toUpperCase())}</span>
        <span class="cv-name" translate="no" title="${esc(f.path)}">${esc(f.name)}</span>
        <span class="cv-tail">${tail}</span>
        <button type="button" class="ui-ib" data-remove="${f.id}" title="Quitar de la lista" aria-label="Quitar de la lista" ${S.running ? "disabled" : ""}>${ic("x")}</button>
        ${f.state === "error" ? `<p class="cv-error">${esc(f.error)}</p>` : ""}
    </li>`;
}

function optionsHtml(g) {
    const { target, choice: c } = g;
    if (!target || target.needs.length) return "";
    const field = (label, control, cls = "") => `<div class="cv-opt ${cls}"><span>${label}</span>${control}</div>`;
    const bind = k => `${g.id}|${k}`;
    const out = [];
    const toImage = target.family === "image";
    const vector = g.family === "document" || g.family === "drawing" || g.family === "slides" || g.family === "sheet" || g.family === "ebook";
    if (QUALITY.has(target.ext)) out.push(field("Calidad", UI.slider({ bind: bind("quality"), value: c.quality, min: 30, max: 100, unit: "%", label: "Calidad" }), "wide"));
    const big = enlarging(g);
    const canEnlarge = (g.family === "image" && toImage) || (g.family === "video" && target.family === "video");
    if (canEnlarge) out.push(field("Ampliar", UI.select({ bind: bind("upscale"), value: c.upscale, label: "Ampliar", options: [[1, "No ampliar"], [2, "Al doble (×2)"], [4, "Cuatro veces (×4)"]] })));
    if (big && toImage) {
        out.push(field("Método", UI.select({ bind: bind("method"), value: c.method, label: "Método", options: [["classic", "Clásico"], ["ai", "IA (Real-ESRGAN)"]] })));
        if (c.method === "ai" && aiInstalled()) {
            out.push(field("Modelo", UI.select({ bind: bind("model"), value: c.model, label: "Modelo", options: AI_MODELS })));
            out.push(field("Intensidad de la IA", UI.slider({ bind: bind("strength"), value: c.strength, min: 10, max: 100, unit: "%", label: "Intensidad de la IA" }), "wide"));
            out.push(UI.check({ bind: bind("guard"), checked: c.guard, label: "Proteger lo que la IA deforma" }));
            out.push(`<button type="button" class="ui-btn" data-compare="${esc(g.id)}">${ic("eye")}<span>Comparar y marcar zonas</span></button>`);
        }
    }
    if (toImage && g.family === "image" && !big) out.push(field("Tamaño máximo", UI.select({ bind: bind("maxSide"), value: c.maxSide, label: "Tamaño máximo", options: [[0, "El original"], [3840, "3840 px"], [2560, "2560 px"], [1920, "1920 px"], [1280, "1280 px"], [800, "800 px"]] })));
    if (toImage && vector) out.push(field("Detalle", UI.select({ bind: bind("dpi"), value: c.dpi, label: "Detalle", options: [[96, "96 ppp"], [150, "150 ppp"], [300, "300 ppp"]] })));
    if (target.family === "audio" && !LOSSLESS_AUDIO.has(target.ext)) out.push(field("Calidad", UI.select({ bind: bind("kbps"), value: c.kbps, label: "Calidad", options: [[128, "128 kbps"], [192, "192 kbps"], [256, "256 kbps"], [320, "320 kbps"]] })));
    if (target.family === "video") {
        out.push(field("Calidad", UI.select({ bind: bind("videoQ"), value: c.videoQ, label: "Calidad", options: [["alta", "Alta"], ["media", "Media"], ["baja", "Liviana"]] })));
        if (!big) out.push(field("Resolución máxima", UI.select({ bind: bind("maxHeight"), value: c.maxHeight, label: "Resolución máxima", options: [[0, "La original"], [2160, "4K"], [1080, "1080p"], [720, "720p"], [480, "480p"]] })));
    }
    if (g.kinds.includes("pdf") && g.files.some(f => /contrase|PASSWORD/i.test(f.error))) {
        out.push(field("Contraseña del PDF", `<div class="ui-inp"><input type="password" data-bind="${bind("password")}" value="${esc(c.password)}" aria-label="Contraseña del PDF" autocomplete="off"></div>`));
    }
    const say = text => `<p class="cv-note">${ic("info")}<span>${text}</span></p>`;
    let note = target.textOnly ? say("De este archivo solo se conserva el texto, sin su diseño.") : "";
    if (target.same && !big) note += say("Elige cuánto ampliar para subir la resolución sin cambiar de formato.");
    if (big && g.family === "image" && c.method === "ai") note += AI_LIMITS;
    if (big && g.family === "video") note += say("El video se amplía con el método clásico: define mejor los bordes, pero no crea detalle nuevo.");
    if (aiMissing(g)) note += `<div class="cv-need">${ic("info")}<span>La IA es un programa gratuito aparte que no viene instalado.</span><button type="button" class="ui-btn sm" data-install="${AI}">Instalar Real-ESRGAN</button></div>`;
    return (out.length ? `<div class="cv-opts">${out.join("")}</div>` : "") + note;
}

function groupHtml(g) {
    const [name, icon] = FAMILIES[g.family] || FAMILIES.other;
    const needs = g.target?.needs || [];
    return `<section class="cv-group" data-group="${esc(g.id)}">
        <header>
            ${ic(icon)}
            <h3><span>${name}</span><em>${g.files.length}</em></h3>
            <span class="cv-grow"></span>
            ${g.targets.length ? `<span class="cv-to">Convertir a</span>
                <button type="button" class="ui-dd cv-target${g.target ? "" : " empty"}" data-target="${esc(g.id)}" aria-haspopup="listbox" ${S.running ? "disabled" : ""}>
                    <span>${g.target ? `<b translate="no">${esc(g.target.ext.toUpperCase())}</b>` : "Elegir formato"}</span>${ic("dn")}</button>`
            : `<span class="cv-quiet">No se puede convertir este tipo de archivo</span>`}
        </header>
        ${needs.length ? `<div class="cv-need">${ic("info")}<span>Para convertir a ${esc(g.target.ext.toUpperCase())} hace falta ${esc(needs.map(engineName).join(" y "))}, un programa gratuito aparte.</span>
            ${needs.map(id => `<button type="button" class="ui-btn sm" data-install="${esc(id)}">Instalar ${esc(engineName(id))}</button>`).join("")}</div>` : ""}
        ${optionsHtml(g)}
        <ul>${g.files.map(f => rowHtml(f, g)).join("")}</ul>
    </section>`;
}

function render() {
    if (!S.root) return;
    const has = S.files.length > 0;
    $(".cv").classList.toggle("has-files", has);
    if (!has) return;
    const n = S.files.length;
    $("[data-count]").textContent = n === 1 ? "1 archivo" : `${n} archivos`;
    $('[data-act="clear"]').disabled = $('[data-act="add"]').disabled = $('[data-act="rename"]').disabled = S.running;
    drawStrip();
    const main = $(".cv-main");
    const top = main.scrollTop;
    main.innerHTML = groups().map(groupHtml).join("");
    // Mientras convierte no se pueden cambiar las opciones.
    main.querySelectorAll(".cv-opts").forEach(el => (el.inert = S.running));
    main.scrollTop = top;
    drawFoot();
}

function drawFoot() {
    const foot = $(".cv-foot");
    if (!foot) return;
    if (S.running) {
        const files = S.batch?.files || [];
        const done = files.reduce((n, f) => n + (f.state === "wait" ? 0 : f.state === "run" ? f.percent || 0 : 1), 0);
        const finished = files.filter(f => f.state !== "wait" && f.state !== "run").length;
        if (foot.dataset.mode !== "run") {
            foot.dataset.mode = "run";
            foot.innerHTML = `<span data-step></span><div class="ui-progress"><i></i></div><button type="button" class="ui-btn" data-act="cancel">Cancelar</button>`;
        }
        foot.querySelector("[data-step]").textContent = window.AtelierI18n.t("{s1} de {s2} listos").replace("{s1}", finished).replace("{s2}", files.length);
        foot.querySelector(".ui-progress i").style.width = (files.length ? (done / files.length) * 100 : 0) + "%";
        return;
    }
    foot.dataset.mode = "";
    const list = ready();
    const { pending, total } = pendingCount(list);
    const errors = S.files.filter(f => f.state === "error").length;
    const done = S.files.filter(f => f.state === "done").length;
    const label = !total ? "Convertir" : !pending ? "Volver a convertir" : pending === 1 ? "Convertir 1 archivo" : `Convertir ${pending} archivos`;
    foot.innerHTML = `<span class="cv-dest-label">Guardar</span>
        <div class="ui-seg">
            <button type="button" data-dest="same" aria-pressed="${S.outMode === "same"}">Junto al original</button>
            <button type="button" data-dest="folder" aria-pressed="${S.outMode === "folder"}">En otra carpeta</button>
        </div>
        ${S.outMode === "folder" && S.outdir ? `<button type="button" class="cv-link" data-act="folder" title="${esc(S.outdir)}" translate="no">${esc(baseName(S.outdir) || S.outdir)}</button>` : ""}
        <span class="cv-grow"></span>
        ${done || errors ? `<span class="cv-summary${errors ? " bad" : ""}">${errors ? `${errors} con error` : `${done} listos`}</span>` : ""}
        <button type="button" class="ui-btn pri" data-act="start" ${total ? "" : "disabled"}>${ic("swap")}<span>${label}</span></button>`;
}

// ── Elegir formato ──────────────────────────────────────────────────────
async function chooseTarget(button, id) {
    const g = groups().find(x => x.id === id);
    if (!g) return;
    const item = (x, group) => ({
        value: x.ext, group, label: x.ext.toUpperCase(),
        keywords: familyName(x.family) + " " + t(familyName(x.family)),
        badge: x.needs.length ? `Requiere ${x.needs.map(engineName).join(" y ")}` : "",
    });
    const usable = g.targets.filter(x => x.same || !(g.kinds.length === 1 && x.ext === g.kinds[0]));
    const popular = usable.filter(x => x.popular != null).sort((a, b) => (!!a.needs.length - !!b.needs.length) || a.popular - b.popular).slice(0, 7);
    const rest = usable.filter(x => !popular.includes(x) && !x.same)
        .sort((a, b) => familyName(a.family).localeCompare(familyName(b.family)) || (!!a.needs.length - !!b.needs.length) || a.ext.localeCompare(b.ext));
    const items = [...popular.map(x => item(x, "Más usados")), ...usable.filter(x => x.same).map(x => item(x, "Sin cambiar el formato")), ...rest.map(x => item(x, familyName(x.family)))];
    const choice = await UI.pop(button, items, { value: g.choice.target, search: items.length > 8, placeholder: "Buscar formato", width: 260 });
    if (!choice || choice === g.choice.target) return;
    g.choice.target = choice;
    g.files.forEach(reset);
    render();
}

// ── Renombrado en masa ──────────────────────────────────────────────────
const stemOf = name => {
    const compound = name.match(/\.tar\.(gz|bz2|xz|zst)$/i);
    const cut = compound ? compound.index : name.lastIndexOf(".");
    return cut > 0 ? name.slice(0, cut) : name;
};
const badName = s => !s || /[\\/<>:"|?*\x00-\x1f]|[. ]$/.test(s);
const CASES = {
    lower: s => s.toLowerCase(),
    upper: s => s.toUpperCase(),
    title: s => s.toLowerCase().replace(/(^|[\s_\-(\[])(\p{L})/gu, (m, a, b) => a + b.toUpperCase()),
};

/** El nombre (sin extensión) que tendría cada archivo, por id. */
function newStems(files, rule) {
    const width = Math.max(2, String(rule.start + files.length - 1).length);
    return new Map(files.map((f, i) => {
        let name = stemOf(f.name);
        if (rule.find) name = name.split(rule.find).join(rule.replace);
        let out = rule.pattern
            .replace(/\{nombre\}/g, () => name)
            .replace(/\{carpeta\}/g, () => baseName(dirName(f.path)))
            .replace(/\{n\}/g, () => String(rule.start + i).padStart(width, "0"));
        if (CASES[rule.caseMode]) out = CASES[rule.caseMode](out);
        return [f.id, out.trim()];
    }));
}

/** Filas de la vista previa; `error` dice por qué no se puede aplicar. */
function renamePlan(rule) {
    const stems = newStems(S.files, rule);
    const seen = new Set();
    let error = "";
    const rows = S.files.map(f => {
        const stem = stems.get(f.id);
        const next = stem + f.name.slice(stemOf(f.name).length);
        const key = `${dirName(f.path)}/${next}`;
        const bad = badName(stem) || seen.has(key);
        if (bad) error = badName(stem) ? "Algún nombre queda vacío o tiene caracteres no permitidos." : "Dos archivos quedarían con el mismo nombre. Agrega {n} al patrón.";
        seen.add(key);
        return { from: f.name, to: next, bad };
    });
    return { rows, error };
}

async function showRename() {
    const rule = { pattern: "{nombre}", find: "", replace: "", start: 1, caseMode: "", ...S.naming };
    const input = (key, label, placeholder = "") => `<label class="cv-opt"><span>${label}</span><span class="ui-inp"><input type="text" data-r="${key}" value="${esc(rule[key])}" placeholder="${placeholder}" spellcheck="false" autocomplete="off"></span></label>`;
    const read = () => (renamePlan(rule).error ? undefined : { rule });
    const choice = await UI.dialog({
        title: "Renombrar en masa",
        wide: true,
        body: `${input("pattern", "Nombre nuevo")}
            <p class="ui-dlg-note"><span translate="no">{nombre}</span> <span>es el nombre actual,</span> <span translate="no">{n}</span> <span>un número y</span> <span translate="no">{carpeta}</span> <span>la carpeta. La extensión no cambia.</span></p>
            <div class="cv-ren-row">${input("find", "Buscar en el nombre")}${input("replace", "Reemplazar por")}${input("start", "Numerar desde")}
                <div class="cv-opt"><span>Mayúsculas</span>${UI.select({ bind: "caseMode", value: rule.caseMode, label: "Mayúsculas", options: [["", "Como están"], ["lower", "minúsculas"], ["upper", "MAYÚSCULAS"], ["title", "Tipo Título"]] })}</div></div>
            <ul class="cv-ren" translate="no"></ul>
            <p class="ui-dlg-bad" role="alert" hidden></p>`,
        actions: [
            { label: "Cancelar", value: null },
            { label: "Usar al convertir", read: () => read() && { ...read(), later: true } },
            { label: "Renombrar archivos", kind: "pri", read },
        ],
        onOpen: dlg => {
            const draw = () => {
                const { rows, error } = renamePlan(rule);
                dlg.querySelector(".cv-ren").innerHTML = rows.slice(0, 60).map(r =>
                    `<li class="${r.bad ? "bad" : ""}"><span title="${esc(r.from)}">${esc(r.from)}</span>${ic("right")}<b title="${esc(r.to)}">${esc(r.to)}</b></li>`).join("")
                    + (rows.length > 60 ? `<li>+ ${rows.length - 60}</li>` : "");
                const p = dlg.querySelector(".ui-dlg-bad");
                p.hidden = !error;
                p.textContent = error;
            };
            const read = e => {
                const key = e.target.dataset.r || e.target.dataset.bind;
                if (!key) return;
                rule[key] = key === "start" ? Math.max(0, parseInt(e.target.value, 10) || 0) : e.target.value;
                draw();
            };
            dlg.addEventListener("input", read);
            dlg.addEventListener("change", read);
            draw();
        },
    });
    if (!choice) return;
    if (choice.later) {
        S.naming = choice.rule;
        S.notice = "";
        return render();
    }
    renameNow(choice.rule);
}

async function renameNow(rule) {
    const stems = newStems(S.files, rule);
    const files = [...S.files];
    try {
        const paths = await invoke("rename_files", { items: files.map(f => ({ path: f.path, stem: stems.get(f.id) })) });
        S.undo = files.map((f, i) => ({ id: f.id, path: paths[i], stem: stemOf(f.name), same: paths[i] === f.path })).filter(u => !u.same);
        files.forEach((f, i) => Object.assign(f, { path: paths[i], name: baseName(paths[i]) }));
        S.naming = null;
        S.notice = S.undo.length === 1 ? "Se renombró 1 archivo" : `Se renombraron ${S.undo.length} archivos`;
    } catch (e) {
        S.notice = String(e);
    }
    render();
}

async function undoRename() {
    const undo = S.undo;
    if (!undo?.length) return;
    try {
        const paths = await invoke("rename_files", { items: undo.map(u => ({ path: u.path, stem: u.stem })) });
        undo.forEach((u, i) => {
            const f = S.files.find(x => x.id === u.id);
            if (f) Object.assign(f, { path: paths[i], name: baseName(paths[i]) });
        });
        S.undo = null;
        S.notice = "Se devolvieron los nombres anteriores";
    } catch (e) {
        S.notice = String(e);
    }
    render();
}

function drawStrip() {
    const strip = $(".cv-strip");
    const naming = S.naming
        ? `<span><span>Al convertir, los archivos se llamarán</span> <b translate="no">${esc(S.naming.pattern)}</b></span>
           <button type="button" class="ui-btn sm" data-act="rename">Cambiar</button><button type="button" class="ui-btn sm" data-act="naming-off">Quitar</button>` : "";
    const notice = S.notice
        ? `<span>${esc(S.notice)}</span>${S.undo?.length ? `<button type="button" class="ui-btn sm" data-act="undo">Deshacer</button>` : ""}` : "";
    strip.innerHTML = notice + naming;
    strip.hidden = !strip.innerHTML || S.running;
}

// ── Comparar la ampliación con IA ───────────────────────────────────────
async function compare(id) {
    const g = groups().find(x => x.id === id);
    if (!g) return;
    const c = g.choice;
    const at = { id: g.files[0].id, x: 0.5, y: 0.5 };
    const file = () => g.files.find(f => f.id === +at.id);
    const zones = () => (c.keep[at.id] ||= []);
    await UI.dialog({
        title: "Comparar la ampliación",
        wide: true,
        body: `<div class="cv-cmp">
                <figure><figcaption>Clásico</figcaption><div class="cv-cmp-view"><img data-img="classic" alt="Ampliación clásica"></div></figure>
                <figure><figcaption>Con IA</figcaption><div class="cv-cmp-view"><img data-img="base" alt=""><img data-img="ai" alt="Ampliación con IA"></div></figure>
            </div>
            <div class="cv-cmp-tools">
                <div class="cv-cmp-thumb" title="Pulsa para revisar una zona; arrastra para protegerla"><img data-img="thumb" alt="Imagen completa" draggable="false"></div>
                <div class="cv-cmp-set">
                    ${g.files.length > 1 ? `<div class="cv-opt"><span>Archivo</span>${UI.select({ bind: "file", value: at.id, label: "Archivo", options: g.files.slice(0, 60).map(f => [f.id, f.name]) })}</div>` : ""}
                    <div class="cv-opt"><span>Modelo</span>${UI.select({ bind: "model", value: c.model, label: "Modelo", options: AI_MODELS })}</div>
                    <div class="cv-opt wide"><span>Intensidad de la IA</span>${UI.slider({ bind: "strength", value: c.strength, min: 10, max: 100, unit: "%", label: "Intensidad de la IA" })}</div>
                    ${UI.check({ bind: "guard", checked: c.guard, label: "Proteger lo que la IA deforma" })}
                    <p class="ui-dlg-note">Pulsa la imagen pequeña para revisar otra parte. Arrastra sobre un texto o una cara para que la IA no lo toque.</p>
                    <button type="button" class="ui-btn sm" data-unmark hidden>Quitar las zonas marcadas</button>
                </div>
            </div>
            <p class="ui-dlg-note" data-status role="status"></p>`,
        actions: [{ label: "Listo", value: true, kind: "pri" }],
        onOpen: dlg => {
            const img = name => dlg.querySelector(`[data-img="${name}"]`);
            let turn = 0;
            const thumb = dlg.querySelector(".cv-cmp-thumb");
            const drawZones = () => {
                thumb.querySelectorAll("i").forEach(i => i.remove());
                for (const [x, y, w, h] of zones()) {
                    thumb.insertAdjacentHTML("beforeend", `<i style="left:${x * 100}%;top:${y * 100}%;width:${w * 100}%;height:${h * 100}%"></i>`);
                }
                dlg.querySelector("[data-unmark]").hidden = !zones().length;
            };
            const load = async () => {
                const mine = ++turn;
                const status = dlg.querySelector("[data-status]");
                status.textContent = "Ampliando la zona elegida...";
                try {
                    const p = await invoke("upscale_preview", { path: file().path, factor: +c.upscale, model: c.model, x: at.x, y: at.y, guard: c.guard, keep: zones() });
                    if (mine !== turn) return;
                    img("classic").src = img("base").src = p.classic;
                    img("ai").src = p.ai;
                    img("thumb").src = p.thumb;
                    status.textContent = "";
                } catch (e) {
                    if (mine === turn) status.textContent = String(e);
                }
            };
            const mix = () => (img("ai").style.opacity = c.strength / 100);
            dlg.addEventListener("input", e => {
                const key = e.target.dataset.bind;
                if (key === "strength") { c.strength = +e.target.value; mix(); }
            });
            dlg.addEventListener("change", e => {
                const key = e.target.dataset.bind;
                if (key === "model") { c.model = e.target.value; load(); }
                if (key === "guard") { c.guard = e.target.checked; load(); }
                if (key === "file") { at.id = e.target.value; drawZones(); load(); }
            });
            // Un toque mueve la vista; arrastrar marca una zona protegida.
            let from = null, box = null;
            const point = e => {
                const r = thumb.getBoundingClientRect();
                const clamp = v => Math.min(1, Math.max(0, v));
                return [clamp((e.clientX - r.left) / r.width), clamp((e.clientY - r.top) / r.height)];
            };
            const area = (a, b) => [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1])];
            thumb.addEventListener("pointerdown", e => {
                e.preventDefault();
                thumb.setPointerCapture(e.pointerId);
                from = point(e);
            });
            thumb.addEventListener("pointermove", e => {
                if (!from) return;
                const [x, y, w, h] = area(from, point(e));
                if (!box) { box = document.createElement("i"); thumb.append(box); }
                box.style.cssText = `left:${x * 100}%;top:${y * 100}%;width:${w * 100}%;height:${h * 100}%`;
            });
            thumb.addEventListener("pointerup", e => {
                if (!from) return;
                const end = point(e);
                const zone = area(from, end);
                from = box = null;
                if (zone[2] > 0.03 && zone[3] > 0.02) {
                    zones().push(zone);
                    [at.x, at.y] = [zone[0] + zone[2] / 2, zone[1] + zone[3] / 2];
                } else [at.x, at.y] = end;
                drawZones();
                load();
            });
            dlg.querySelector("[data-unmark]").addEventListener("click", () => { zones().length = 0; drawZones(); load(); });
            drawZones();
            mix();
            load();
        },
    });
    render();
}

// ── Todos los formatos ──────────────────────────────────────────────────
function formatsBody() {
    const byFamily = {};
    for (const f of S.formats) (byFamily[f.family] ||= []).push(f);
    const chip = f => {
        const needs = [...new Set([...(f.read ? [] : f.readNeeds), ...(f.write ? [] : f.writeNeeds)])];
        const can = f.read && f.write ? "Se abre y se crea" : f.read ? "Solo se abre" : f.write ? "Solo se crea" : "Requiere instalar un programa";
        const title = needs.length ? `${t(can)}. ${t("Falta")}: ${needs.map(engineName).join(", ")}` : t(can);
        return `<span class="cv-fmt${f.read || f.write ? "" : " off"}${f.read && !f.write ? " in" : ""}" title="${esc(title)}" data-q="${esc(`${f.ext} ${needs.map(engineName).join(" ")}`.toLowerCase())}" translate="no">${esc(f.ext)}</span>`;
    };
    const families = Object.keys(FAMILIES).filter(k => byFamily[k])
        .map(k => {
            // Cada familia separa, con una etiqueta visible, lo que solo se abre y lo que necesita un programa.
            const list = byFamily[k];
            const full = list.filter(f => (f.read && f.write) || (!f.read && f.write));
            const onlyOpen = list.filter(f => f.read && !f.write);
            const needs = list.filter(f => !f.read && !f.write);
            const part = (items, label) => items.length
                ? `${label ? `<small class="cv-sub">${label}</small>` : ""}<div>${items.map(chip).join("")}</div>` : "";
            return `<section><h4>${familyName(k)}</h4>${part(full, "")}${part(onlyOpen, "Solo se abren")}${part(needs, "Necesitan un programa")}</section>`;
        }).join("");
    const engines = (S.engineList || []).map(e => `<li>
        <span><b translate="no">${esc(e.name)}</b><small>${esc(e.adds)}</small></span>
        ${e.available ? `<span class="cv-ok">${ic("check")}<span>Instalado</span></span>` : `<button type="button" class="ui-btn sm" data-install="${esc(e.id)}">Instalar</button>`}</li>`).join("");
    return `<div class="ui-inp">${ic("search")}<input type="text" placeholder="Buscar un formato" aria-label="Buscar un formato" autocomplete="off" spellcheck="false"></div>
        <p class="ui-dlg-note">Cada familia separa los formatos que se abren y se crean de los que solo se abren y de los que necesitan un programa aparte. Pasa el cursor para ver el detalle.</p>
        <div class="cv-fmts">${families}</div>
        <h4 class="cv-h4">Programas que amplían la lista</h4>
        <ul class="cv-engines">${engines}</ul>`;
}

async function showFormats() {
    await loadFormats();
    await UI.dialog({
        title: "Formatos admitidos",
        wide: true,
        body: formatsBody(),
        actions: [{ label: "Cerrar", value: true }],
        onOpen: dlg => {
            dlg.addEventListener("input", e => {
                const q = e.target.value.trim().toLowerCase();
                dlg.querySelectorAll(".cv-fmts section").forEach(sec => {
                    let any = false;
                    sec.querySelectorAll(".cv-fmt").forEach(c => { c.hidden = !!q && !c.dataset.q.includes(q); any ||= !c.hidden; });
                    sec.hidden = !any;
                });
            });
            dlg.addEventListener("click", async e => {
                const b = e.target.closest("[data-install]");
                if (b && (await UI.installEngine(b.dataset.install))) dlg.querySelector(".ui-dlg-body").innerHTML = formatsBody();
            });
        },
    });
}

// ── Eventos ─────────────────────────────────────────────────────────────
async function onClick(e) {
    const b = e.target.closest("button");
    if (!b || !S.root.contains(b) || b.closest("dialog")) return;
    const fileOf = id => S.files.find(f => f.id === +id);
    if (b.dataset.target !== undefined) return chooseTarget(b, b.dataset.target);
    if (b.dataset.install) return void UI.installEngine(b.dataset.install);
    if (b.dataset.compare) return compare(b.dataset.compare);
    if (b.dataset.remove) { S.files = S.files.filter(f => f.id !== +b.dataset.remove); return render(); }
    if (b.dataset.open) return invoke("open_url", { url: fileOf(b.dataset.open).outputs[0] }).catch(() => {});
    if (b.dataset.folder) return invoke("open_url", { url: dirName(fileOf(b.dataset.folder).outputs[0]) }).catch(() => {});
    if (b.dataset.dest) {
        if (b.dataset.dest === "folder" && !S.outdir) return pickOutdir();
        S.outMode = b.dataset.dest;
        return drawFoot();
    }
    switch (b.dataset.act) {
        case "add": return pickFiles();
        case "clear": S.files = []; S.choice = {}; S.naming = S.undo = null; S.notice = ""; return render();
        case "rename": return showRename();
        case "naming-off": S.naming = null; return render();
        case "undo": return undoRename();
        case "formats": return showFormats();
        case "folder": return pickOutdir();
        case "start": return start();
        case "cancel": return cancel();
    }
}

function onBind(e) {
    const k = e.target.dataset?.bind;
    if (!k || !k.includes("|") || e.target.closest("dialog")) return;
    const [id, key] = k.split("|");
    if (!S.choice[id]) return;
    S.choice[id][key] = e.target.type === "checkbox" ? e.target.checked : e.target.value;
    // Estas opciones muestran u ocultan otras.
    if (key === "upscale" || key === "method") render();
}

const showing = () => S.visible && S.root?.isConnected && S.root.offsetParent !== null;
const hover = on => $(".cv")?.classList.toggle("files-over", on);

registerRenderer("convertir", {
    render(tool, el) {
        toolOutput.style.display = "none";
        el.style.cssText = "flex:1;min-height:0;overflow:hidden;display:flex;flex-direction:column;padding:0;border:none;";
        S.root = el;
        S.visible = true;
        el.innerHTML = shell();
        el.addEventListener("click", onClick);
        el.addEventListener("input", onBind);
        el.addEventListener("change", onBind);

        const { listen } = window.__TAURI__.event;
        listen("convert-progress", ev => onProgress(ev.payload));
        listen("tauri://drag-enter", () => { if (showing() && !S.running) hover(true); });
        listen("tauri://drag-leave", () => hover(false));
        listen("tauri://drag-drop", ev => {
            hover(false);
            if (showing() && !document.querySelector("dialog[open]")) addFiles(ev.payload?.paths || []);
        });
        // Un programa recién instalado abre formatos nuevos.
        document.addEventListener("atelier-engines", async () => {
            await loadFormats();
            S.targets = {};
            await loadTargets();
            render();
        });
        loadFormats();
        render();
    },
    onShow() { S.visible = true; },
    onHide() { S.visible = false; hover(false); },
});
})();
