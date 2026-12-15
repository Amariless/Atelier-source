// engine.js: el documento de la mesa de trabajo de PDF.
//
// Hay un solo documento: una lista de páginas, cada una apuntando a un archivo
// de origen. Reordenar, girar o borrar solo cambia esa lista. Las operaciones
// que reescriben el contenido (marcas, firmar, comprimir...) arman primero una
// copia temporal con lo que se ve, la procesan y la lista pasa a apuntar al
// resultado. El original no se toca nunca; se escribe al pulsar Guardar.

(function () {
"use strict";

const invoke = (cmd, args) => window.__TAURI__.core.invoke(cmd, args);
const baseName = p => String(p).split(/[\\/]/).pop();
const dirName = p => { const m = String(p).match(/^(.*)[\\/][^\\/]*$/); return m ? m[1] || "/" : ""; };
const stemOf = p => baseName(p).replace(/\.[^.]*$/, "");
const isPdf = p => /\.pdf$/i.test(p);
const isImage = p => /\.(png|jpe?g|jfif|webp|bmp|gif|tiff?|tga|qoi|ppm|pgm|pbm|pnm)$/i.test(p);
function fmtSize(n) {
    if (n < 1024) return `${n} B`;
    if (n < 1048576) return `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`;
    return `${(n / 1048576).toFixed(n < 10485760 ? 2 : 1)} MB`;
}

const D = {
    pages: [],          // { uid, src, page, rot }
    sources: {},        // ruta -> { name, sizes, bytes, temp }
    passwords: {},
    protect: null,      // se aplica al guardar
    metadata: null,     // se aplica al guardar
    name: "",           // nombre sugerido
    dir: "",
    nextUid: 1,
    undo: [],
    redo: [],
    rev: 0,             // cambia con cada edición
    savedRev: 0,
};

const listeners = new Set();
const onChange = fn => listeners.add(fn);
function emit(what) { listeners.forEach(fn => fn(what)); }

// ── Historial ───────────────────────────────────────────────────────────
const snap = label => ({ label, pages: D.pages.map(p => ({ ...p })), protect: D.protect, metadata: D.metadata, name: D.name, dir: D.dir, rev: D.rev });
function restore(s) {
    D.pages = s.pages.map(p => ({ ...p }));
    D.protect = s.protect;
    D.metadata = s.metadata;
    D.name = s.name;
    D.dir = s.dir;
    D.rev = s.rev;
}
let revSeq = 0;
/** Registra un cambio: guarda el estado anterior y avisa. */
function edit(label, fn) {
    const before = snap(label);
    fn();
    D.undo.push(before);
    if (D.undo.length > 80) D.undo.shift();
    D.redo = [];
    D.rev = ++revSeq;
    emit("doc");
}
function undo() {
    const s = D.undo.pop();
    if (!s) return null;
    D.redo.push(snap(s.label));
    restore(s);
    emit("doc");
    return s.label;
}
function redo() {
    const s = D.redo.pop();
    if (!s) return null;
    D.undo.push(snap(s.label));
    restore(s);
    emit("doc");
    return s.label;
}
const dirty = () => D.pages.length > 0 && D.rev !== D.savedRev;

function close() {
    D.pages = [];
    D.sources = {};
    D.passwords = {};
    D.protect = D.metadata = null;
    D.name = D.dir = "";
    D.undo = [];
    D.redo = [];
    D.rev = D.savedRev = 0;
    clearThumbs();
    invoke("pdf_session_clear").catch(() => {});
    emit("doc");
}

// ── Abrir archivos ──────────────────────────────────────────────────────
// Abre un PDF pidiendo la contraseña si hace falta. null si se cancela.
async function openSource(path, temp = false) {
    if (D.sources[path]) return D.sources[path];
    let wrong = false;
    for (;;) {
        try {
            const info = await invoke("pdf_info", { path, password: D.passwords[path] || "" });
            return (D.sources[path] = {
                name: baseName(path), sizes: info.sizes, bytes: info.fileSize, temp,
                meta: { title: info.title, author: info.author, subject: info.subject, keywords: info.keywords },
            });
        } catch (e) {
            if (!String(e).startsWith("PASSWORD")) throw e;
            const pw = await askPassword(baseName(path), wrong);
            if (pw === null) return null;
            D.passwords[path] = pw;
            wrong = true;
        }
    }
}

function askPassword(name, wrong) {
    const { esc, dialog } = window.AtelierUI;
    return dialog({
        title: "Este PDF tiene contraseña",
        body: `<p translate="no">${esc(name)}</p>${wrong ? '<p class="ui-dlg-bad">La contraseña no es correcta.</p>' : ""}
            <div class="ui-inp"><input type="password" autocomplete="off" placeholder="Contraseña" aria-label="Contraseña"></div>`,
        actions: [
            { label: "Cancelar", value: null },
            { label: "Abrir", kind: "pri", read: d => d.querySelector("input").value },
        ],
    });
}

/**
 * Añade PDF e imágenes en la posición `at` (al final si no se indica).
 * Devuelve { added, skipped, errors }.
 */
async function addFiles(paths, at, onProgress) {
    const out = { added: 0, skipped: [], errors: [] };
    const pieces = [];
    const list = paths.slice();
    const firstDoc = D.pages.length === 0;
    let first = null;
    for (let i = 0; i < list.length;) {
        const path = list[i];
        onProgress?.(i, list.length, baseName(path));
        try {
            if (isImage(path)) {
                // Imágenes seguidas se convierten juntas en un solo PDF.
                const run = [];
                while (i < list.length && isImage(list[i])) run.push(list[i++]);
                const temp = await invoke("pdf_temp_path", { name: `${stemOf(run[0])}.pdf` });
                await invoke("pdf_images_to_pdf", { images: run, output: temp, options: { page: "auto", margin: 0 } });
                const src = await openSource(temp, true);
                src.name = run.length > 1 ? `${run.length} imágenes` : baseName(run[0]);
                src.sizes.forEach((_, n) => pieces.push({ src: temp, page: n }));
                first ||= run[0];
                continue;
            }
            i++;
            if (!isPdf(path)) { out.skipped.push(baseName(path)); continue; }
            const src = await openSource(path);
            if (!src) continue;
            src.sizes.forEach((_, n) => pieces.push({ src: path, page: n }));
            first ||= path;
        } catch (e) {
            if (isImage(path)) i = Math.max(i, list.indexOf(path) + 1);
            out.errors.push(`${baseName(path)}: ${e}`);
        }
    }
    if (!pieces.length) return out;
    const added = pieces.map(p => ({ uid: D.nextUid++, src: p.src, page: p.page, rot: 0 }));
    edit("Agregar archivos", () => {
        const pos = at == null ? D.pages.length : Math.max(0, Math.min(at, D.pages.length));
        D.pages.splice(pos, 0, ...added);
        if (firstDoc) {
            D.name = stemOf(first);
            D.dir = dirName(first);
        }
    });
    out.added = added.length;
    out.uids = added.map(p => p.uid);
    return out;
}

// ── Tamaños y miniaturas ────────────────────────────────────────────────
/** Tamaño visible de una página del documento, en puntos. */
function dims(p) {
    const [w, h] = D.sources[p.src]?.sizes[p.page] || [595, 842];
    return p.rot % 180 === 90 ? [h, w] : [w, h];
}

const cache = new Map();
const pending = new Map();
const queue = [];
let active = 0;
function thumb(src, page, width = 320, alive) {
    const key = `${src}|${page}|${width}`;
    if (cache.has(key)) return Promise.resolve(cache.get(key));
    if (pending.has(key)) return pending.get(key);
    const p = new Promise(resolve => { queue.push({ key, src, page, width, alive, resolve }); pump(); });
    pending.set(key, p);
    return p;
}
const cachedThumb = (src, page, width = 320) => cache.get(`${src}|${page}|${width}`);
function pump() {
    while (active < 3 && queue.length) {
        const j = queue.shift();
        if (j.alive && !j.alive()) { pending.delete(j.key); j.resolve(null); continue; }
        active++;
        invoke("pdf_render", { path: j.src, page: j.page, width: j.width, password: D.passwords[j.src] || "" })
            .then(buf => {
                const url = URL.createObjectURL(new Blob([buf], { type: "image/png" }));
                cache.set(j.key, url);
                if (cache.size > 500) {
                    const [k, u] = cache.entries().next().value;
                    cache.delete(k);
                    URL.revokeObjectURL(u);
                }
                j.resolve(url);
            })
            .catch(() => j.resolve(null))
            .finally(() => { active--; pending.delete(j.key); pump(); });
    }
}
function clearThumbs() {
    cache.forEach(u => URL.revokeObjectURL(u));
    cache.clear();
}

// ── Escribir ────────────────────────────────────────────────────────────
const pieceOf = p => ({ src: p.src, page: p.page, rotate: p.rot });

/** Un archivo con exactamente las páginas dadas (todo el documento por defecto). */
async function materialize(pages = D.pages) {
    const first = pages[0];
    const whole = first && D.sources[first.src]?.sizes.length === pages.length
        && pages.every((p, i) => p.src === first.src && p.page === i && p.rot === 0);
    if (whole) return { path: first.src, password: D.passwords[first.src] || "" };
    const path = await invoke("pdf_temp_path", { name: `${D.name || "documento"}.pdf` });
    await invoke("pdf_assemble", { pieces: pages.map(pieceOf), passwords: D.passwords, output: path, compress: false });
    return { path, password: "" };
}

async function adopt(path) {
    const src = await openSource(path, true);
    return src.sizes.map((_, n) => ({ uid: D.nextUid++, src: path, page: n, rot: 0 }));
}

/**
 * Aplica una o varias operaciones de contenido sobre el documento y deja el
 * resultado en la mesa como un solo paso del historial.
 */
async function apply(label, ops) {
    let { path, password } = await materialize();
    let last = null;
    for (const op of ops) {
        const output = await invoke("pdf_temp_path", { name: `${D.name || "documento"}.pdf` });
        last = await invoke("pdf_apply", { path, password, output, op });
        path = output;
        password = "";
    }
    const pages = await adopt(path);
    // Se conservan los identificadores para que la selección no se pierda.
    if (pages.length === D.pages.length) pages.forEach((p, i) => { p.uid = D.pages[i].uid; });
    edit(label, () => { D.pages = pages; });
    return last;
}

async function save(output, pages = D.pages, extras = true) {
    const rev = D.rev;
    const r = await invoke("pdf_assemble", {
        pieces: pages.map(pieceOf),
        passwords: D.passwords,
        output,
        compress: false,
        protect: extras ? D.protect : null,
        metadata: extras ? D.metadata : null,
    });
    if (pages === D.pages) { D.savedRev = rev; emit("saved"); }
    return r;
}

/** "1-3, 7" -> [0,1,2,6]. null si no se entiende. */
function parseRanges(text, total) {
    const out = new Set();
    for (const part of String(text).split(/[,;]/).map(s => s.trim()).filter(Boolean)) {
        const m = part.match(/^(\d+)?\s*(-)?\s*(\d+)?$/);
        if (!m || (!m[1] && !m[3])) return null;
        const a = m[1] ? +m[1] : 1;
        const b = m[3] ? +m[3] : m[2] ? total : a;
        if (a < 1 || b < 1 || a > total || b > total) return null;
        for (let i = Math.min(a, b); i <= Math.max(a, b); i++) out.add(i - 1);
    }
    return out.size ? [...out].sort((x, y) => x - y) : null;
}

window.AtelierPdf = Object.assign(window.AtelierPdf || {}, {
    D, invoke, baseName, dirName, stemOf, isPdf, isImage, fmtSize,
    onChange, edit, undo, redo, dirty, close,
    openSource, addFiles, dims, thumb, cachedThumb,
    materialize, adopt, apply, save, parseRanges,
});
})();
