// ui.js: la mesa de trabajo de PDF: barra del documento, páginas (arrastrar,
// seleccionar, teclado), soltar archivos del sistema y estado.
// El documento está en engine.js; las operaciones en ops.js y el editor de
// página en editor.js.

(function () {
"use strict";

const P = window.AtelierPdf;
const { D, invoke, dirName, fmtSize } = P;
const { esc, dialog } = window.AtelierUI;
const ic = (name, cls) => (window.AtelierIcons ? window.AtelierIcons.svg(name, cls) : "");
const calm = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
const EASE = "cubic-bezier(.22,1,.36,1)";

const S = {
    visible: false,
    busy: false,
    progress: null,
    msg: null,          // { type: ok | err | info, text, files }
    sel: new Set(),
    anchor: null,
    focus: null,
    zoom: Math.min(260, Math.max(90, +localStorage.getItem("atelier-pdf-zoom") || 140)),
};

let root = null;
const $ = s => root && root.querySelector(s);
const THUMB = 360;

// ── Armazón ─────────────────────────────────────────────────────────────
const QUICK = [
    ["unir", "layers", "Unir y reordenar", "Junta PDF e imágenes y arrastra las páginas a su lugar"],
    ["firmar", "edit", "Firmar y anotar", "Firma, escribe, resalta u oculta datos sobre la página"],
    ["comprimir", "down", "Comprimir y exportar", "Baja el peso o pásalo a imágenes, texto o Word"],
    ["escaneos", "camera", "Arreglar escaneos", "Limpia fotos de documentos y haz que se pueda buscar en ellas"],
];

function shell() {
    return `<div class="pw">
        <header class="pw-bar">
            <div class="pw-title">
                <b translate="no" data-name></b>
                <span data-meta></span>
            </div>
            <span class="pw-chips" data-chips></span>
            <span class="pw-grow"></span>
            <button type="button" class="ui-ib lg" data-act="undo" title="Deshacer (Ctrl+Z)" aria-label="Deshacer">${ic("undo")}</button>
            <button type="button" class="ui-ib lg" data-act="redo" title="Rehacer (Ctrl+Y)" aria-label="Rehacer">${ic("redo")}</button>
            <span class="pw-zoom">
                <button type="button" class="ui-ib" data-act="zoom-out" title="Miniaturas más pequeñas" aria-label="Miniaturas más pequeñas">${ic("minus")}</button>
                <button type="button" class="ui-ib" data-act="zoom-in" title="Miniaturas más grandes" aria-label="Miniaturas más grandes">${ic("plus")}</button>
            </span>
            <button type="button" class="ui-btn" data-act="add" title="Agregar PDF o imágenes (Ctrl+O)">${ic("plus")}<span>Agregar</span></button>
            <button type="button" class="ui-btn pri" data-act="save" title="Guardar PDF (Ctrl+S)">${ic("save")}<span>Guardar</span></button>
            <button type="button" class="ui-btn pw-toggle" data-act="drawer">${ic("sliders")}<span>Herramientas</span></button>
            <button type="button" class="ui-ib lg" data-act="close" title="Cerrar documento" aria-label="Cerrar documento">${ic("x")}</button>
        </header>
        <div class="pw-main">
            <div class="pw-stage">
                <div class="pw-canvas">
                    <div class="pw-grid" role="listbox" aria-multiselectable="true" aria-label="Páginas del documento"></div>
                    <div class="pw-marquee" hidden></div>
                </div>
                <div class="pw-selbar" hidden></div>
                <div class="pw-editor" hidden></div>
            </div>
            <aside class="pw-panel">
                <div class="pw-panel-ops"></div>
                <div class="pw-panel-edit" hidden></div>
            </aside>
        </div>
        <div class="pw-empty">
            <div class="pw-drop">
                ${ic("pdf")}
                <h2>Suelta aquí tus PDF o imágenes</h2>
                <p>Todo se hace en tu equipo y el original no se toca.</p>
                <button type="button" class="ui-btn pri" data-act="add">${ic("folder")} Elegir archivos</button>
            </div>
            <ul class="pw-quick">
                ${QUICK.map(([id, icon, name, desc]) => `<li><button type="button" data-quick="${id}">${ic(icon)}<span><b>${name}</b><small>${desc}</small></span>${ic("right")}</button></li>`).join("")}
            </ul>
        </div>
        <div class="pw-status" role="status" aria-live="polite"></div>
    </div>`;
}

// ── Barra del documento ─────────────────────────────────────────────────
function renderBar() {
    const has = D.pages.length > 0;
    $(".pw").classList.toggle("has-doc", has);
    if (!has) return;
    const n = D.pages.length;
    const files = new Set(D.pages.map(p => p.src)).size;
    $("[data-name]").textContent = D.name || "documento";
    $("[data-meta]").textContent = `${n === 1 ? "1 página" : `${n} páginas`}${files > 1 ? ` · ${files} archivos` : ""}`;
    $("[data-chips]").innerHTML = [
        D.protect ? `<button type="button" class="pw-chip" data-op="proteger">${ic("lock")}<span>Con contraseña al guardar</span></button>` : "",
        D.metadata ? `<button type="button" class="pw-chip" data-op="propiedades">${ic("tag")}<span>Propiedades editadas</span></button>` : "",
        P.dirty() ? `<span class="pw-chip dim">Sin guardar</span>` : "",
    ].join("");
    $('[data-act="undo"]').disabled = !D.undo.length;
    $('[data-act="redo"]').disabled = !D.redo.length;
}

// ── Páginas ─────────────────────────────────────────────────────────────
const cards = new Map();   // uid -> nodo
let observer = null;

function watch(img) {
    if (!observer) {
        observer = new IntersectionObserver(entries => {
            for (const en of entries) {
                if (!en.isIntersecting) continue;
                const el = en.target;
                observer.unobserve(el);
                const key = el.dataset.key;
                P.thumb(el.dataset.src, +el.dataset.page, THUMB, () => el.isConnected && el.dataset.key === key).then(url => {
                    if (url && el.dataset.key === key) { el.src = url; el.classList.add("ready"); }
                });
            }
        }, { root: $(".pw-canvas"), rootMargin: "400px" });
    }
    observer.observe(img);
}

function newCard() {
    const el = document.createElement("div");
    el.className = "pw-pg";
    el.setAttribute("role", "option");
    el.innerHTML = `<div class="pw-box"><div class="pw-paper"><img alt="" draggable="false"></div>
        <div class="pw-quickact">
            <button type="button" data-card="edit" tabindex="-1" title="Editar esta página" aria-label="Editar esta página">${ic("edit")}</button>
            <button type="button" data-card="rot" tabindex="-1" title="Girar" aria-label="Girar">${ic("refresh")}</button>
            <button type="button" data-card="del" tabindex="-1" title="Quitar" aria-label="Quitar">${ic("trash")}</button>
        </div></div>
        <div class="pw-cap"><b></b><span translate="no"></span></div>`;
    return el;
}

function paintCard(el, p, n, multi) {
    const cw = S.zoom, ch = Math.round(cw * 1.36);
    const [vw, vh] = P.dims(p);
    const k = Math.min((cw - 12) / vw, (ch - 12) / vh);
    const w = Math.max(8, Math.round(vw * k)), h = Math.max(8, Math.round(vh * k));
    const side = p.rot % 180 === 90;
    const paper = el.querySelector(".pw-paper");
    paper.style.width = w + "px";
    paper.style.height = h + "px";
    const img = el.querySelector("img");
    img.style.width = (side ? h : w) + "px";
    img.style.height = (side ? w : h) + "px";
    img.style.transform = `translate(-50%,-50%) rotate(${p.rot}deg)`;
    const key = `${p.src}|${p.page}`;
    if (img.dataset.key !== key) {
        img.dataset.key = key;
        img.dataset.src = p.src;
        img.dataset.page = p.page;
        const ready = P.cachedThumb(p.src, p.page, THUMB);
        if (ready) { img.src = ready; img.classList.add("ready"); }
        else { img.removeAttribute("src"); img.classList.remove("ready"); watch(img); }
    }
    el.dataset.uid = p.uid;
    el.querySelector(".pw-cap b").textContent = n;
    const src = D.sources[p.src];
    el.querySelector(".pw-cap span").textContent = multi ? src?.name.replace(/\.pdf$/i, "") || "" : "";
    el.setAttribute("aria-label", `Página ${n}`);
    el.setAttribute("aria-selected", S.sel.has(p.uid));
    el.tabIndex = S.focus === p.uid ? 0 : -1;
}

// Posiciones antes de un cambio, para animar de dónde viene cada página.
function positions() {
    const map = new Map();
    cards.forEach((el, uid) => { if (el.isConnected && el.offsetParent) map.set(uid, [el.offsetLeft, el.offsetTop]); });
    return map;
}
function glide(before) {
    if (calm()) return;
    const canvas = $(".pw-canvas");
    const top = canvas.scrollTop - 200, bottom = canvas.scrollTop + canvas.clientHeight + 200;
    cards.forEach((el, uid) => {
        const old = before.get(uid);
        if (!old || !el.isConnected) return;
        const dx = old[0] - el.offsetLeft, dy = old[1] - el.offsetTop;
        if ((!dx && !dy) || el.offsetTop > bottom || el.offsetTop < top) return;
        el.animate([{ transform: `translate(${dx}px,${dy}px)` }, { transform: "none" }], { duration: 220, easing: EASE });
    });
}

function renderGrid(animate = true) {
    const grid = $(".pw-grid");
    if (!grid) return;
    const before = animate ? positions() : null;
    grid.style.setProperty("--cw", S.zoom + "px");
    const multi = new Set(D.pages.map(p => p.src)).size > 1;
    const alive = new Set(D.pages.map(p => p.uid));
    cards.forEach((el, uid) => { if (!alive.has(uid)) { el.remove(); cards.delete(uid); } });
    S.sel = new Set([...S.sel].filter(u => alive.has(u)));
    if (!alive.has(S.focus)) S.focus = D.pages[0]?.uid ?? null;
    D.pages.forEach((p, i) => {
        let el = cards.get(p.uid);
        if (!el) { el = newCard(); cards.set(p.uid, el); }
        paintCard(el, p, i + 1, multi);
        if (grid.children[i] !== el) grid.insertBefore(el, grid.children[i] || null);
    });
    if (before) glide(before);
    renderSelection();
}

// ── Selección ───────────────────────────────────────────────────────────
const selectedIndices = () => D.pages.reduce((a, p, i) => (S.sel.has(p.uid) ? (a.push(i), a) : a), []);
const selectedUids = () => D.pages.filter(p => S.sel.has(p.uid)).map(p => p.uid);

function select(uids, { anchor } = {}) {
    S.sel = new Set(uids);
    if (anchor !== undefined) S.anchor = anchor;
    renderSelection();
}

function renderSelection() {
    cards.forEach((el, uid) => {
        el.setAttribute("aria-selected", S.sel.has(uid));
        el.tabIndex = S.focus === uid ? 0 : -1;
    });
    const bar = $(".pw-selbar");
    const n = S.sel.size;
    bar.hidden = !n || P.editor?.isOpen();
    if (!bar.hidden) {
        const b = (act, icon, title) => `<button type="button" class="ui-ib lg" data-act="${act}" title="${title}" aria-label="${title}">${ic(icon)}</button>`;
        bar.innerHTML = `<b>${n === 1 ? "1 seleccionada" : `${n} seleccionadas`}</b>
            ${b("sel-rot-l", "undo", "Girar a la izquierda")}${b("sel-rot-r", "redo", "Girar a la derecha (R)")}
            ${b("sel-dup", "copy", "Duplicar (Ctrl+D)")}${b("sel-first", "up", "Mover al principio")}${b("sel-last", "dn", "Mover al final")}
            ${b("sel-extract", "external", "Guardar solo estas páginas")}${b("sel-del", "trash", "Quitar (Supr)")}
            <span class="pw-sep"></span>${b("sel-none", "x", "Quitar selección (Esc)")}`;
    }
    P.ops?.refresh();
}

function clickSelect(uid, e) {
    const idx = u => D.pages.findIndex(p => p.uid === u);
    if (e.shiftKey && S.anchor != null && idx(S.anchor) >= 0) {
        const [lo, hi] = [idx(S.anchor), idx(uid)].sort((a, b) => a - b);
        const range = D.pages.slice(lo, hi + 1).map(p => p.uid);
        S.sel = new Set(e.ctrlKey || e.metaKey ? [...S.sel, ...range] : range);
    } else if (e.ctrlKey || e.metaKey) {
        S.sel.has(uid) ? S.sel.delete(uid) : S.sel.add(uid);
        S.anchor = uid;
    } else {
        // Un segundo clic sobre la única seleccionada la suelta.
        S.sel = new Set(S.sel.size === 1 && S.sel.has(uid) ? [] : [uid]);
        S.anchor = uid;
    }
    S.focus = uid;
    renderSelection();
}

// ── Acciones sobre páginas ──────────────────────────────────────────────
function rotate(uids, deg) {
    const set = new Set(uids);
    if (!set.size) return;
    P.edit("Girar páginas", () => D.pages.forEach(p => { if (set.has(p.uid)) p.rot = (p.rot + deg + 360) % 360; }));
}
function remove(uids) {
    const set = new Set(uids);
    if (!set.size) return;
    if (set.size >= D.pages.length) return setMsg("info", "Un documento necesita al menos una página. Usa Cerrar documento para empezar de nuevo.");
    P.edit("Quitar páginas", () => { D.pages = D.pages.filter(p => !set.has(p.uid)); });
    setMsg("info", set.size === 1 ? "Página quitada. Ctrl+Z la devuelve." : `${set.size} páginas quitadas. Ctrl+Z las devuelve.`);
}
function duplicate(uids) {
    const set = new Set(uids);
    if (!set.size) return;
    const copies = [];
    P.edit("Duplicar páginas", () => {
        D.pages = D.pages.flatMap(p => {
            if (!set.has(p.uid)) return [p];
            const c = { ...p, uid: D.nextUid++ };
            copies.push(c.uid);
            return [p, c];
        });
    });
    select(copies, { anchor: copies[0] });
}
/** Mueve las páginas a la posición `index` contada sin ellas. */
function moveTo(uids, index) {
    const set = new Set(uids);
    const moving = D.pages.filter(p => set.has(p.uid));
    const rest = D.pages.filter(p => !set.has(p.uid));
    rest.splice(Math.max(0, Math.min(index, rest.length)), 0, ...moving);
    if (rest.every((p, i) => p === D.pages[i])) return false;
    P.edit("Mover páginas", () => { D.pages = rest; });
    return true;
}
async function extract(indices) {
    const pages = indices.map(i => D.pages[i]).filter(Boolean);
    if (!pages.length) return;
    const out = await pickSave(`${D.name}-${window.AtelierI18n.t("páginas")}.pdf`);
    if (!out) return;
    await run("Guardando PDF", async () => {
        const r = await P.save(out, pages, false);
        saved("Páginas guardadas", r);
    });
}

// ── Estado y trabajos ───────────────────────────────────────────────────
let msgTimer = 0;
function setMsg(type, text, files) {
    clearTimeout(msgTimer);
    S.msg = text ? { type, text, files: files || [] } : null;
    renderStatus();
    if (type === "info") msgTimer = setTimeout(() => setMsg(), 6000);
}
function renderStatus() {
    const el = $(".pw-status");
    if (!el) return;
    if (S.busy) {
        const p = S.progress;
        if (el.dataset.mode !== "busy") {
            el.dataset.mode = "busy";
            el.className = "pw-status busy";
            el.innerHTML = `<span class="pw-spin"></span><span data-label></span><div class="ui-progress"><i></i></div><button type="button" class="ui-btn sm" data-act="cancel">Cancelar</button>`;
        }
        el.querySelector("[data-label]").textContent = p?.label || S.label;
        const known = p && p.total > 1;
        el.querySelector(".ui-progress").classList.toggle("indet", !known);
        el.querySelector(".ui-progress i").style.width = known ? Math.round((p.done / p.total) * 100) + "%" : "";
        return;
    }
    el.dataset.mode = "";
    const m = S.msg;
    el.className = m ? `pw-status ${m.type}` : "pw-status";
    el.innerHTML = !m ? "" : `${ic(m.type === "err" ? "alert" : m.type === "ok" ? "check" : "info")}<span class="pw-msg">${esc(m.text)}</span>${
        m.files.length === 1 ? `<button type="button" class="ui-btn sm" data-act="open-out">Abrir</button>` : ""}${
        m.files.length ? `<button type="button" class="ui-btn sm" data-act="show-out">Mostrar carpeta</button>` : ""}
        <button type="button" class="ui-ib" data-act="dismiss" title="Cerrar" aria-label="Cerrar">${ic("x")}</button>`;
}

/** Ejecuta un trabajo con la barra de progreso; la mesa queda en pausa. */
async function run(label, fn) {
    if (S.busy) return;
    S.busy = true;
    S.label = label;
    S.progress = null;
    S.msg = null;
    lock(true);
    // El progreso solo aparece si tarda: así las operaciones rápidas no parpadean.
    const timer = setTimeout(renderStatus, 120);
    try { return await fn(); }
    catch (e) {
        const text = String(e).replace(/^(Error: )?PASSWORD: /, "");
        if (text === "Cancelado") setMsg("info", "Cancelado. El documento quedó como estaba.");
        else setMsg("err", text);
    } finally {
        clearTimeout(timer);
        S.busy = false;
        lock(false);
        renderStatus();
    }
}
function lock(on) {
    $(".pw")?.classList.toggle("busy", on);
    for (const s of [".pw-bar", ".pw-main", ".pw-empty"]) { const el = $(s); if (el) el.inert = on; }
}

// ── Guardar y abrir ─────────────────────────────────────────────────────
async function pickSave(name, ext = "pdf", label = "PDF") {
    return await invoke("pick_save_path", { defaultName: name, filterName: window.AtelierI18n.t(label), exts: [ext], directory: D.dir || null });
}
async function pickFolder() {
    const r = await invoke("pick_paths", { folder: true, multiple: false, mode: "any" });
    return r?.[0] || null;
}
function saved(what, r) {
    const size = r.size ? `, ${fmtSize(r.size)}` : "";
    const pages = r.pages === 1 ? "1 página" : `${r.pages} páginas`;
    setMsg("ok", `${what} (${pages}${size})`, r.files);
}

async function saveDoc() {
    if (!D.pages.length || S.busy) return;
    if (P.editor?.isOpen() && !(await P.editor.finish())) return;
    const t = window.AtelierI18n.t;
    const out = await pickSave(`${D.name || t("documento")}-${t(D.protect ? "protegido" : "editado")}.pdf`);
    if (!out) return;
    await run("Guardando PDF", async () => saved("PDF guardado", await P.save(out)));
    renderBar();
}

async function addPaths(paths, at) {
    if (!paths?.length) return false;
    let added = false;
    await run("Abriendo archivos", async () => {
        const r = await P.addFiles(paths, at, (i, total, name) => {
            S.progress = { done: i, total, label: name };
            if (total > 1) renderStatus();
        });
        added = r.added > 0;
        if (r.uids && at != null) select(r.uids, { anchor: r.uids[0] });
        if (r.errors.length) setMsg("err", r.errors.join(" · "));
        else if (r.skipped.length) setMsg("err", `Aquí solo entran PDF e imágenes. No se agregó: ${r.skipped.join(", ")}. La herramienta Convertir puede pasarlos a PDF.`);
    });
    return added;
}

async function pickAndAdd(at) {
    if (S.busy) return false;
    const r = await invoke("pick_paths", { folder: false, multiple: true, mode: "pdf-add" });
    return addPaths(r, at);
}

async function closeDoc() {
    if (P.dirty()) {
        const ok = await dialog({
            title: "Cerrar sin guardar",
            body: "<p>Los cambios de este documento se perderán. Los archivos originales no se tocan.</p>",
            actions: [{ label: "Seguir editando", value: null }, { label: "Cerrar sin guardar", value: true, kind: "dng" }],
        });
        if (!ok) return;
    }
    P.editor?.close();
    S.sel.clear();
    cards.forEach(el => el.remove());
    cards.clear();
    P.close();
    P.ops.home();
    setMsg();
}

async function quickStart(id) {
    if (!(await pickAndAdd()) || !D.pages.length) return;
    if (id === "firmar") P.editor.open(0, "sign");
    else if (id === "comprimir") openOp("comprimir");
    else if (id === "escaneos") openOp("limpiar");
}

function openOp(id) {
    $(".pw").classList.add("drawer");
    P.ops.open(id);
}

// ── Arrastrar páginas ───────────────────────────────────────────────────
let drag = null;

/** Casilla de la cuadrícula bajo el puntero. Vale en cualquier punto: fuera
 *  de las páginas se toma la fila o columna más cercana, y pasado el final,
 *  el final. */
function slotAt(x, y, count) {
    const grid = $(".pw-grid");
    const first = grid.firstElementChild && [...grid.children].find(c => c.offsetParent);
    if (!first) return 0;
    const cs = getComputedStyle(grid);
    const cols = cs.gridTemplateColumns.split(" ").length;
    const g = grid.getBoundingClientRect();
    const stepX = first.offsetWidth + parseFloat(cs.columnGap || 0);
    const stepY = first.offsetHeight + parseFloat(cs.rowGap || 0);
    const col = Math.max(0, Math.min(cols - 1, Math.floor((x - g.left - first.offsetLeft) / stepX)));
    const row = Math.max(0, Math.floor((y - g.top - first.offsetTop) / stepY));
    return Math.min(row * cols + col, count);
}

function makeGap(label) {
    const gap = document.createElement("div");
    gap.className = "pw-gap";
    gap.innerHTML = `<div>${label ? `${ic("plus")}<span>${label}</span>` : ""}</div>`;
    return gap;
}
function placeGap(gap, index) {
    const grid = $(".pw-grid");
    const others = [...grid.children].filter(c => c !== gap && !c.classList.contains("moving"));
    const ref = others[index] || null;
    if (gap.parentNode === grid && gap.nextElementSibling === ref) return;
    const before = positions();
    grid.insertBefore(gap, ref);
    glide(before);
}

function beginDrag(uid, card, start) {
    if (!S.sel.has(uid)) select([uid], { anchor: uid });
    const uids = selectedUids();
    const rect = card.getBoundingClientRect();
    const ghost = document.createElement("div");
    ghost.className = "pw-ghost" + (uids.length > 1 ? " many" : "");
    ghost.style.setProperty("--cw", S.zoom + "px");
    ghost.appendChild(card.cloneNode(true));
    ghost.firstChild.removeAttribute("aria-selected");
    if (uids.length > 1) ghost.insertAdjacentHTML("beforeend", `<span class="pw-count">${uids.length}</span>`);
    document.body.appendChild(ghost);

    const others = D.pages.filter(p => !uids.includes(p.uid));
    const index = D.pages.slice(0, D.pages.findIndex(p => p.uid === uid)).filter(p => !uids.includes(p.uid)).length;
    const gap = makeGap("");
    uids.forEach(u => cards.get(u).classList.add("moving"));
    $(".pw-grid").insertBefore(gap, cards.get(others[index]?.uid) || null);
    root.querySelector(".pw").classList.add("dragging");
    drag = { uids, ghost, gap, index, count: others.length, dx: start.x - rect.left, dy: start.y - rect.top, x: start.x, y: start.y, raf: 0 };
    autoScroll();
}
function dragMove(x, y) {
    drag.x = x;
    drag.y = y;
    drag.ghost.style.transform = `translate(${x - drag.dx}px,${y - drag.dy}px)`;
    const index = slotAt(x, y, drag.count);
    if (index !== drag.index) {
        drag.index = index;
        placeGap(drag.gap, index);
    }
}
// Cerca del borde superior o inferior la lista avanza sola, más rápido cuanto
// más cerca.
function autoScroll() {
    if (!drag) return;
    const canvas = $(".pw-canvas");
    const r = canvas.getBoundingClientRect();
    const edge = 70;
    let v = 0;
    if (drag.y < r.top + edge) v = -Math.min(1, (r.top + edge - drag.y) / edge);
    else if (drag.y > r.bottom - edge) v = Math.min(1, (drag.y - (r.bottom - edge)) / edge);
    if (v) {
        const before = canvas.scrollTop;
        canvas.scrollTop += v * 18;
        if (canvas.scrollTop !== before) dragMove(drag.x, drag.y);
    }
    drag.raf = requestAnimationFrame(autoScroll);
}
async function endDrag(commit) {
    const d = drag;
    drag = null;
    if (!d) return;
    cancelAnimationFrame(d.raf);
    // La copia flotante aterriza en el hueco antes de soltarla.
    if (commit && !calm()) {
        const g = d.gap.getBoundingClientRect();
        await d.ghost.animate([{ transform: d.ghost.style.transform }, { transform: `translate(${g.left}px,${g.top}px)` }], { duration: 150, easing: EASE, fill: "forwards" }).finished.catch(() => {});
    }
    d.ghost.remove();
    $(".pw").classList.remove("dragging");
    d.uids.forEach(u => cards.get(u)?.classList.remove("moving"));
    d.gap.remove();
    if (!commit || !moveTo(d.uids, d.index)) renderGrid(false);
}

function onPointerDown(e) {
    if (e.button !== 0 || S.busy || e.target.closest("button")) return;
    const card = e.target.closest(".pw-pg");
    if (!card) return startMarquee(e);
    const uid = +card.dataset.uid;
    const start = { x: e.clientX, y: e.clientY };
    const move = ev => {
        if (!drag) {
            if (Math.hypot(ev.clientX - start.x, ev.clientY - start.y) < 5) return;
            beginDrag(uid, card, start);
        }
        dragMove(ev.clientX, ev.clientY);
    };
    const stop = () => {
        removeEventListener("pointermove", move);
        removeEventListener("pointerup", up);
        removeEventListener("pointercancel", cancel);
        removeEventListener("keydown", key, true);
    };
    const up = ev => {
        stop();
        if (drag) return void endDrag(true);
        clickSelect(uid, ev);
        card.focus({ preventScroll: true });
    };
    const cancel = () => { stop(); endDrag(false); };
    const key = ev => { if (ev.key === "Escape") { ev.preventDefault(); ev.stopPropagation(); cancel(); } };
    addEventListener("pointermove", move);
    addEventListener("pointerup", up);
    addEventListener("pointercancel", cancel);
    addEventListener("keydown", key, true);
}

// Selección por recuadro al arrastrar sobre el fondo.
function startMarquee(e) {
    const canvas = $(".pw-canvas"), box = $(".pw-marquee");
    const r = canvas.getBoundingClientRect();
    if (e.clientX > r.left + canvas.clientWidth) return;     // barra de desplazamiento
    const origin = { x: e.clientX - r.left, y: e.clientY - r.top + canvas.scrollTop };
    const keep = e.ctrlKey || e.metaKey || e.shiftKey ? new Set(S.sel) : new Set();
    let moved = false, last = e, raf = 0;
    const draw = () => {
        const x = last.clientX - r.left, y = last.clientY - r.top + canvas.scrollTop;
        const rect = { l: Math.min(x, origin.x), t: Math.min(y, origin.y), r: Math.max(x, origin.x), b: Math.max(y, origin.y) };
        Object.assign(box.style, { left: rect.l + "px", top: rect.t + "px", width: rect.r - rect.l + "px", height: rect.b - rect.t + "px" });
        const grid = $(".pw-grid");
        const next = new Set(keep);
        cards.forEach((el, uid) => {
            const l = grid.offsetLeft + el.offsetLeft, t = grid.offsetTop + el.offsetTop;
            if (l < rect.r && l + el.offsetWidth > rect.l && t < rect.b && t + el.offsetHeight > rect.t) next.add(uid);
        });
        select(next);
    };
    const scroll = () => {
        const edge = 50;
        const v = last.clientY < r.top + edge ? -14 : last.clientY > r.bottom - edge ? 14 : 0;
        if (v && moved) { canvas.scrollTop += v; draw(); }
        raf = requestAnimationFrame(scroll);
    };
    const move = ev => {
        last = ev;
        if (!moved && Math.hypot(ev.clientX - e.clientX, ev.clientY - e.clientY) < 5) return;
        moved = true;
        box.hidden = false;
        draw();
    };
    const up = () => {
        removeEventListener("pointermove", move);
        removeEventListener("pointerup", up);
        cancelAnimationFrame(raf);
        box.hidden = true;
        if (!moved) select(keep);
    };
    addEventListener("pointermove", move);
    addEventListener("pointerup", up);
    raf = requestAnimationFrame(scroll);
}

// ── Archivos soltados desde el sistema ──────────────────────────────────
let fileGap = null, fileAt = null;
const point = pos => ({ x: pos.x / devicePixelRatio, y: pos.y / devicePixelRatio });
const showing = () => S.visible && root.isConnected && root.offsetParent !== null;

function filesOver(payload) {
    if (!showing() || S.busy || document.querySelector("dialog[open]")) return;
    $(".pw").classList.add("files-over");
    if (!D.pages.length || P.editor.isOpen() || !payload?.position) return;
    const { x, y } = point(payload.position);
    const stage = $(".pw-stage").getBoundingClientRect();
    if (x < stage.left || x > stage.right || y < stage.top || y > stage.bottom) return filesGone();
    $(".pw").classList.add("files-over");
    if (!fileGap) fileGap = makeGap("Soltar aquí");
    const index = slotAt(x, y, D.pages.length);
    if (index !== fileAt || !fileGap.isConnected) {
        fileAt = index;
        placeGap(fileGap, index);
    }
    const canvas = $(".pw-canvas");
    if (y < stage.top + 60) canvas.scrollTop -= 14;
    else if (y > stage.bottom - 60) canvas.scrollTop += 14;
}
function filesGone() {
    $(".pw")?.classList.remove("files-over");
    fileGap?.remove();
    fileGap = null;
    fileAt = null;
}
function filesDropped(payload) {
    const at = fileAt;
    filesGone();
    if (!showing() || S.busy || document.querySelector("dialog[open]")) return;
    const paths = payload?.paths || [];
    if (!paths.length) return;
    if (P.editor.isOpen()) return void P.editor.dropped(paths);
    addPaths(paths, at ?? undefined);
}

// ── Clics y teclado ─────────────────────────────────────────────────────
function zoom(delta) {
    S.zoom = Math.min(260, Math.max(90, S.zoom + delta));
    localStorage.setItem("atelier-pdf-zoom", S.zoom);
    renderGrid(false);
}

const ACTIONS = {
    add: () => pickAndAdd(),
    save: () => saveDoc(),
    close: () => closeDoc(),
    undo: () => { if (!P.editor.isOpen()) { const l = P.undo(); if (l) setMsg("info", `Deshecho: ${window.AtelierI18n.t(l)}`); } },
    redo: () => { if (!P.editor.isOpen()) { const l = P.redo(); if (l) setMsg("info", `Rehecho: ${window.AtelierI18n.t(l)}`); } },
    "zoom-in": () => zoom(25),
    "zoom-out": () => zoom(-25),
    drawer: () => $(".pw").classList.toggle("drawer"),
    "sel-rot-l": () => rotate(selectedUids(), -90),
    "sel-rot-r": () => rotate(selectedUids(), 90),
    "sel-dup": () => duplicate(selectedUids()),
    "sel-first": () => moveTo(selectedUids(), 0),
    "sel-last": () => moveTo(selectedUids(), D.pages.length),
    "sel-extract": () => extract(selectedIndices()),
    "sel-del": () => remove(selectedUids()),
    "sel-none": () => select([]),
    cancel: () => invoke("pdf_cancel").catch(() => {}),
    dismiss: () => setMsg(),
    "open-out": () => { const f = S.msg?.files; if (f?.length) invoke("open_url", { url: f[0] }).catch(e => setMsg("err", String(e))); },
    "show-out": () => { const f = S.msg?.files; if (f?.length) invoke("open_url", { url: dirName(f[0]) }).catch(e => setMsg("err", String(e))); },
};

function onClick(e) {
    const card = e.target.closest("[data-card]");
    if (card) {
        const uid = +card.closest(".pw-pg").dataset.uid;
        const uids = S.sel.has(uid) ? selectedUids() : [uid];
        if (card.dataset.card === "rot") return rotate(uids, 90);
        if (card.dataset.card === "del") return remove(uids);
        return P.editor.open(D.pages.findIndex(p => p.uid === uid));
    }
    const quick = e.target.closest("[data-quick]");
    if (quick) return quickStart(quick.dataset.quick);
    const chip = e.target.closest(".pw-chip[data-op]");
    if (chip) return openOp(chip.dataset.op);
    const act = e.target.closest("[data-act]");
    if (act && ACTIONS[act.dataset.act]) return ACTIONS[act.dataset.act]();
}

function onKey(e) {
    if (!showing() || S.busy || !D.pages.length || document.querySelector("dialog[open], .ui-pop")) return;
    const typing = e.target.closest?.("input, textarea, [contenteditable]");
    const ctrl = e.ctrlKey || e.metaKey;
    const k = e.key.toLowerCase();
    if (ctrl && k === "s") { e.preventDefault(); return saveDoc(); }
    if (typing || P.editor.isOpen() || e.defaultPrevented) return;
    if (ctrl && k === "z") { e.preventDefault(); return e.shiftKey ? ACTIONS.redo() : ACTIONS.undo(); }
    if (ctrl && k === "y") { e.preventDefault(); return ACTIONS.redo(); }
    if (ctrl && k === "o") { e.preventDefault(); return pickAndAdd(); }
    if (ctrl && k === "a") { e.preventDefault(); return select(D.pages.map(p => p.uid)); }
    if (e.target.closest?.(".pw-panel, .pw-bar")) return;
    if (ctrl && k === "d") { e.preventDefault(); return duplicate(selectedUids()); }
    if (k === "delete" || k === "backspace") { e.preventDefault(); return remove(selectedUids()); }
    if (k === "escape") return select([]);
    if (k === "r" && !ctrl) return rotate(selectedUids(), e.shiftKey ? -90 : 90);

    const at = D.pages.findIndex(p => p.uid === S.focus);
    if (k === "enter" && at >= 0 && e.target.closest(".pw-pg")) { e.preventDefault(); return P.editor.open(at); }
    if (k === " " && at >= 0) { e.preventDefault(); return clickSelect(S.focus, { ctrlKey: true }); }
    if (!k.startsWith("arrow") && k !== "home" && k !== "end") return;
    e.preventDefault();
    const cols = getComputedStyle($(".pw-grid")).gridTemplateColumns.split(" ").length;
    const step = { arrowleft: -1, arrowright: 1, arrowup: -cols, arrowdown: cols, home: -D.pages.length, end: D.pages.length }[k];
    if (ctrl) {
        const uids = S.sel.size ? selectedUids() : [S.focus];
        const first = D.pages.findIndex(p => uids.includes(p.uid));
        if (!S.sel.size) S.sel = new Set(uids);
        moveTo(uids, first + step);
        cards.get(S.focus)?.focus();
        return;
    }
    const next = D.pages[Math.max(0, Math.min(D.pages.length - 1, at + step))];
    S.focus = next.uid;
    if (e.shiftKey) {
        if (S.anchor == null) S.anchor = D.pages[Math.max(0, at)].uid;
        clickSelect(next.uid, { shiftKey: true });
    } else {
        S.anchor = next.uid;
        select([next.uid]);
    }
    cards.get(next.uid)?.focus({ preventScroll: true });
    cards.get(next.uid)?.scrollIntoView({ block: "nearest" });
}

// ── Montaje ─────────────────────────────────────────────────────────────
function refresh(what) {
    renderBar();
    if (what !== "saved") renderGrid();
}

P.view = {
    S, run, setMsg, saved, select, selectedIndices, selectedUids,
    rotate, remove, duplicate, moveTo, extract, addPaths, pickAndAdd, pickSave, pickFolder, openOp, saveDoc,
    renderSelection,
    get root() { return root; },
    showing,
};

registerRenderer("pdf", {
    render(tool, el) {
        toolOutput.style.display = "none";
        el.style.cssText = "flex:1;min-height:0;overflow:hidden;display:flex;flex-direction:column;padding:0;border:none;";
        root = el;
        S.visible = true;
        el.innerHTML = shell();
        el.addEventListener("click", onClick);
        $(".pw-canvas").addEventListener("pointerdown", onPointerDown);
        $(".pw-grid").addEventListener("dblclick", e => {
            const card = e.target.closest(".pw-pg");
            if (card && !e.target.closest("button")) P.editor.open(D.pages.findIndex(p => p.uid === +card.dataset.uid));
        });
        document.addEventListener("keydown", onKey);
        // En ventanas estrechas el panel pasa a ser un cajón.
        new ResizeObserver(([en]) => { if (en.contentRect.width) $(".pw").classList.toggle("narrow", en.contentRect.width < 780); }).observe($(".pw"));

        const { listen } = window.__TAURI__.event;
        listen("pdf-progress", ev => { if (S.busy) { S.progress = ev.payload; renderStatus(); } });
        listen("tauri://drag-enter", ev => filesOver(ev.payload));
        listen("tauri://drag-over", ev => filesOver(ev.payload));
        listen("tauri://drag-leave", filesGone);
        listen("tauri://drag-drop", ev => filesDropped(ev.payload));

        P.onChange(refresh);
        P.ops.mount($(".pw-panel-ops"));
        P.editor.mount($(".pw-editor"), $(".pw-panel-edit"));
        refresh();
    },
    onShow() { S.visible = true; },
    onHide() { S.visible = false; if (root) filesGone(); },
});
})();
