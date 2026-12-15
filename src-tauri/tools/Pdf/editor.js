// editor.js: editar una página con las manos: firmar, escribir, insertar
// imágenes, resaltar, formas, dibujar, tachar y recortar. Los elementos se
// dibujan en un SVG en puntos de la página, con las mismas medidas que usa
// pdfops.rs al estamparlos.

(function () {
"use strict";

const P = window.AtelierPdf;
const { D, invoke } = P;
const UI = window.AtelierUI;
const { esc } = UI;
const V = () => P.view;
const ic = (name, cls) => (window.AtelierIcons ? window.AtelierIcons.svg(name, cls) : "");
const clamp = (n, a, b) => Math.min(b, Math.max(a, n));

const TOOLS = [
    ["select", "hand", "Mover y ajustar"],
    ["sign", "edit", "Firma"],
    ["text", "type", "Texto"],
    ["image", "image", "Imagen"],
    ["highlight", "brush", "Resaltar"],
    ["rect", "square", "Rectángulo"],
    ["ellipse", "circle", "Elipse"],
    ["arrow", "arrow", "Flecha"],
    ["line", "minus", "Línea"],
    ["ink", "lasso", "Dibujar a mano"],
    ["redact", "eyeoff", "Tachar para siempre"],
    ["crop", "crop", "Recortar"],
];
const HINTS = {
    select: "Haz clic en algo que hayas puesto para moverlo, cambiar su tamaño o borrarlo.",
    sign: "Haz clic en la página donde va la firma.",
    text: "Haz clic donde quieras escribir.",
    image: "Elige una imagen y haz clic donde quieras ponerla.",
    highlight: "Arrastra sobre lo que quieras resaltar.",
    rect: "Arrastra para dibujar un rectángulo.",
    ellipse: "Arrastra para dibujar una elipse.",
    arrow: "Arrastra desde el inicio hasta donde apunta.",
    line: "Arrastra de un extremo al otro.",
    ink: "Dibuja sobre la página.",
    redact: "Arrastra sobre lo que debe desaparecer.",
    crop: "Arrastra para marcar lo que se queda.",
};
const FAMILY = { sans: "Helvetica, Arial, sans-serif", serif: "'Times New Roman', Times, serif", mono: "'Courier New', Courier, monospace" };
const MARKERS = [["#ffe14d", "Amarillo"], ["#7ee787", "Verde"], ["#8fd3ff", "Celeste"], ["#ffb3c7", "Rosa"], ["#ffb454", "Naranja"]];
const INKS = [["#10204a", "Azul oscuro"], ["#111111", "Negro"], ["#1d4ed8", "Azul"]];

const defaults = {
    text: { size: 14, font: "sans", bold: false, color: "#111111" },
    rect: { color: "#d92d20", stroke: 2, fill: false, opacity: 100 },
    ellipse: { color: "#d92d20", stroke: 2, fill: false, opacity: 100 },
    highlight: { color: "#ffe14d", opacity: 60 },
    arrow: { color: "#d92d20", stroke: 2.5, opacity: 100 },
    line: { color: "#111111", stroke: 1.5, opacity: 100 },
    ink: { color: "#10204a", stroke: 1.8, opacity: 100 },
    sign: { opacity: 100 },
    image: { opacity: 100 },
};

let host = null, side = null;
let E = null;       // sesión de edición abierta

// ── Firmas guardadas ────────────────────────────────────────────────────
const SIGN_KEY = "atelier-firmas";
function signatures() {
    try { return JSON.parse(localStorage.getItem(SIGN_KEY)) || []; } catch { return []; }
}
function storeSignatures(list) {
    try { localStorage.setItem(SIGN_KEY, JSON.stringify(list.slice(0, 4))); } catch { /* sin almacenamiento */ }
}

function loadImage(src) {
    return new Promise((resolve, reject) => {
        const img = new Image();
        img.crossOrigin = "anonymous";
        img.onload = () => resolve(img);
        img.onerror = reject;
        img.src = src;
    });
}
const srcOf = image => (image.startsWith("data:") ? image : window.__TAURI__.core.convertFileSrc(image));

// Recorta a lo dibujado; con `paper`, además vuelve transparente el fondo claro
// de una foto de la firma.
function trimmed(source, paper) {
    const w = source.width, h = source.height;
    const c = document.createElement("canvas");
    c.width = w;
    c.height = h;
    const g = c.getContext("2d");
    g.drawImage(source, 0, 0);
    const data = g.getImageData(0, 0, w, h);
    const px = data.data;
    let x0 = w, y0 = h, x1 = 0, y1 = 0;
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            const i = (y * w + x) * 4;
            if (paper) {
                const light = 0.3 * px[i] + 0.59 * px[i + 1] + 0.11 * px[i + 2];
                if (light > 150) px[i + 3] = Math.max(0, px[i + 3] * (1 - (light - 150) / 40));
            }
            if (px[i + 3] > 20) {
                if (x < x0) x0 = x;
                if (x > x1) x1 = x;
                if (y < y0) y0 = y;
                if (y > y1) y1 = y;
            }
        }
    }
    if (x1 <= x0 || y1 <= y0) return null;
    g.putImageData(data, 0, 0);
    const out = document.createElement("canvas");
    out.width = x1 - x0 + 9;
    out.height = y1 - y0 + 9;
    out.getContext("2d").drawImage(c, x0 - 4, y0 - 4, out.width, out.height, 0, 0, out.width, out.height);
    return out.toDataURL("image/png");
}

async function newSignature() {
    let color = INKS[0][0];
    let canvas, strokes = [];
    const paint = () => {
        const g = canvas.getContext("2d");
        g.clearRect(0, 0, canvas.width, canvas.height);
        g.strokeStyle = g.fillStyle = color;
        g.lineWidth = 5;
        g.lineCap = g.lineJoin = "round";
        for (const s of strokes) {
            g.beginPath();
            if (s.length < 2) { g.arc(s[0][0], s[0][1], 2.5, 0, 7); g.fill(); continue; }
            g.moveTo(s[0][0], s[0][1]);
            for (let i = 1; i < s.length - 1; i++) {
                const [x, y] = s[i], [nx, ny] = s[i + 1];
                g.quadraticCurveTo(x, y, (x + nx) / 2, (y + ny) / 2);
            }
            g.lineTo(...s[s.length - 1]);
            g.stroke();
        }
    };
    const result = await UI.dialog({
        title: "Nueva firma",
        wide: true,
        body: `<canvas class="pw-signpad" width="1000" height="360" aria-label="Dibuja tu firma"></canvas>
            <div class="pw-signbar">${UI.swatches({ bind: "ink", value: color, colors: INKS })}
                <span class="pw-grow"></span>
                <button type="button" class="ui-btn sm" data-clear>${ic("refresh")} Borrar</button>
                <button type="button" class="ui-btn sm" data-photo>${ic("image")} Usar una foto</button></div>
            <p class="ui-dlg-note">La firma se guarda solo en este equipo. Es una firma dibujada, no un certificado digital.</p>`,
        actions: [
            { label: "Cancelar", value: null },
            { label: "Guardar firma", kind: "pri", read: () => (strokes.length ? trimmed(canvas, false) || undefined : undefined) },
        ],
        onOpen: (dlg, close) => {
            canvas = dlg.querySelector("canvas");
            const at = e => {
                const r = canvas.getBoundingClientRect();
                return [((e.clientX - r.left) / r.width) * canvas.width, ((e.clientY - r.top) / r.height) * canvas.height];
            };
            canvas.addEventListener("pointerdown", e => {
                canvas.setPointerCapture(e.pointerId);
                strokes.push([at(e)]);
                paint();
            });
            canvas.addEventListener("pointermove", e => {
                if (!canvas.hasPointerCapture(e.pointerId)) return;
                strokes[strokes.length - 1].push(at(e));
                paint();
            });
            dlg.addEventListener("click", async e => {
                const swatch = e.target.closest("[data-swatch]");
                if (swatch) { color = swatch.value; paint(); }
                if (e.target.closest("[data-clear]")) { strokes = []; paint(); }
                if (e.target.closest("[data-photo]")) {
                    const r = await invoke("pick_paths", { folder: false, multiple: false, mode: "images" });
                    if (!r?.[0]) return;
                    try {
                        const img = await loadImage(srcOf(r[0]));
                        const k = Math.min(1, 1200 / img.width);
                        const c = document.createElement("canvas");
                        c.width = img.width * k;
                        c.height = img.height * k;
                        c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
                        close(trimmed(c, true) || r[0]);
                    } catch { close(r[0]); }
                }
            });
        },
    });
    if (!result) return;
    storeSignatures([result, ...signatures()]);
    if (E) { E.signature = result; renderSide(); }
}

// ── Abrir y cerrar ──────────────────────────────────────────────────────
const isOpen = () => !!E;
const changed = () => E && (E.items.length > 0 || !!E.crop);

async function open(index = 0, tool = "select") {
    if (E) { setTool(tool); return; }
    let m = null;
    await V().run("Preparando la página", async () => { m = await P.materialize(); });
    if (!m) return;
    const src = await P.openSource(m.path, m.path !== D.pages[0]?.src);
    E = {
        path: m.path, password: m.password, sizes: src.sizes,
        index: clamp(index, 0, D.pages.length - 1), tool, items: [], crop: null, cropAll: false,
        sel: null, signature: signatures()[0] || null, image: null, history: [], future: [], wide: false, pageW: 0,
    };
    const pw = host.closest(".pw");
    pw.classList.add("editing");
    if (tool !== "select") pw.classList.add("drawer");
    pw.querySelector(".pw-canvas").hidden = true;
    pw.querySelector(".pw-selbar").hidden = true;
    pw.querySelector(".pw-panel-ops").hidden = true;
    host.hidden = side.hidden = false;
    host.innerHTML = `
        <div class="pw-edbar">
            <div class="pw-tools" role="toolbar" aria-label="Herramientas de edición">${TOOLS.map(([id, icon, name], i) => `${i === 1 || i === 10 ? '<span class="pw-sep"></span>' : ""}<button type="button" class="ui-ib" data-tool="${id}" title="${name}" aria-label="${name}">${ic(icon)}</button>`).join("")}</div>
            <span class="pw-grow"></span>
            <span class="pw-narrow-act"><button type="button" class="ui-btn sm" data-ed="cancel">Cancelar</button>
            <button type="button" class="ui-btn sm pri" data-ed="apply">${ic("check")} Aplicar</button></span>
        </div>
        <div class="pw-pager">
            <button type="button" class="ui-ib" data-undo title="Deshacer (Ctrl+Z)" aria-label="Deshacer">${ic("undo")}</button>
            <button type="button" class="ui-ib" data-redo title="Rehacer (Ctrl+Y)" aria-label="Rehacer">${ic("redo")}</button>
            <span class="pw-sep"></span>
            <button type="button" class="ui-ib" data-page="-1" title="Página anterior" aria-label="Página anterior">${ic("left")}</button>
            <span data-num></span>
            <button type="button" class="ui-ib" data-page="1" title="Página siguiente" aria-label="Página siguiente">${ic("right")}</button>
            <span class="pw-sep"></span>
            <button type="button" class="ui-ib" data-wide title="Ajustar al ancho" aria-label="Ajustar al ancho">${ic("fit")}</button>
        </div>
        <div class="pw-edview"><div class="pw-sheet"><img alt=""><svg xmlns="http://www.w3.org/2000/svg" preserveAspectRatio="none"></svg></div></div>`;
    host.querySelector(".pw-sheet svg").addEventListener("pointerdown", onDown);
    let queued = 0;
    E.observer = new ResizeObserver(() => { cancelAnimationFrame(queued); queued = requestAnimationFrame(fit); });
    E.observer.observe(host.querySelector(".pw-edview"));
    setTool(tool);
    fit();
    if (tool === "sign" && !E.signature) newSignature();
}

function close() {
    if (!E) return;
    E.observer.disconnect();
    E = null;
    const pw = host.closest(".pw");
    pw.classList.remove("editing", "drawer");
    pw.querySelector(".pw-canvas").hidden = false;
    pw.querySelector(".pw-panel-ops").hidden = false;
    host.hidden = side.hidden = true;
    host.innerHTML = side.innerHTML = "";
    V().renderSelection();
}

async function cancel() {
    if (changed()) {
        const ok = await UI.dialog({
            title: "Descartar los cambios de la página",
            body: "<p>Lo que pusiste sobre las páginas se perderá.</p>",
            actions: [{ label: "Seguir editando", value: null }, { label: "Descartar", value: true, kind: "dng" }],
        });
        if (!ok) return;
    }
    close();
}

/** Aplica lo hecho al documento. Devuelve false si no se pudo. */
async function finish() {
    if (!E) return true;
    const items = E.items.filter(i => i.kind !== "redact" && (i.kind !== "text" || i.text.trim()));
    const regions = E.items.filter(i => i.kind === "redact").map(({ page, x, y, w, h }) => ({ page, x, y, w, h }));
    const ops = [];
    if (items.length) {
        ops.push({ kind: "overlay", items: items.map(i => ({ ...i, opacity: (i.opacity ?? 100) / 100 })) });
    }
    if (regions.length) ops.push({ kind: "redact", regions });
    if (E.crop) {
        const { page, x, y, w, h } = E.crop;
        ops.push({ kind: "crop", x, y, w, h, pages: E.cropAll ? undefined : [page] });
    }
    if (!ops.length) { close(); return true; }
    let ok = false;
    await V().run("Aplicando cambios", async () => {
        await P.apply(regions.length ? "Tachar" : "Editar página", ops);
        ok = true;
    });
    if (ok) {
        close();
        V().setMsg("ok", regions.length ? "Cambios aplicados. Lo tachado ya no existe en el documento." : "Cambios aplicados");
    }
    return ok;
}

// ── Dibujo ──────────────────────────────────────────────────────────────
const dim = () => E.sizes[E.index] || [595, 842];

function fit() {
    if (!E) return;
    const view = host.querySelector(".pw-edview");
    const [w, h] = dim();
    const aw = view.clientWidth - 40, ah = view.clientHeight - 80;
    if (aw <= 0 || ah <= 0) return;
    const k = E.wide ? aw / w : Math.min(aw / w, ah / h);
    const sheet = host.querySelector(".pw-sheet");
    sheet.style.width = Math.round(w * k) + "px";
    sheet.style.height = Math.round(h * k) + "px";
    E.pageW = w * k;
    // Se pide la imagen al tamaño de pantalla, en pasos para reutilizarla.
    const px = Math.min(2400, Math.ceil((w * k * devicePixelRatio) / 200) * 200);
    const img = sheet.querySelector("img");
    const key = `${E.index}|${px}`;
    if (img.dataset.key !== key) {
        img.dataset.key = key;
        const old = P.cachedThumb(E.path, E.index);
        if (!img.src && old) img.src = old;
        P.thumb(E.path, E.index, px).then(url => { if (url && img.dataset.key === key) img.src = url; });
    }
    draw();
}

function goto(index) {
    E.index = clamp(index, 0, D.pages.length - 1);
    E.sel = null;
    const img = host.querySelector(".pw-sheet img");
    img.removeAttribute("src");
    fit();
    renderSide();
    renderBarState();
}

function bounds(it) {
    if (it.points) {
        const xs = it.points.map(p => p[0]), ys = it.points.map(p => p[1]);
        return { x: Math.min(...xs), y: Math.min(...ys), w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys) };
    }
    return { x: it.x, y: it.y, w: it.w, h: it.h };
}

// La caja de un texto sale de medirlo.
const meter = document.createElement("canvas").getContext("2d");
function measureText(it) {
    const [W, H] = dim();
    meter.font = `${it.bold ? "bold " : ""}${it.size}px ${FAMILY[it.font]}`;
    const lines = (it.text || " ").split("\n");
    it.w = Math.max(...lines.map(l => meter.measureText(l || " ").width), it.size) / W;
    it.h = (lines.length * it.size * 1.2) / H;
}

function shape(it, i) {
    const [W, H] = dim();
    const x = it.x * W, y = it.y * H, w = it.w * W, h = it.h * H;
    const op = (it.opacity ?? 100) / 100;
    const id = `data-i="${i}"`;
    switch (it.kind) {
        case "text": return `<text ${id} translate="no" font-family="${esc(FAMILY[it.font])}" font-size="${it.size}" font-weight="${it.bold ? 700 : 400}" fill="${it.color}" xml:space="preserve">${
            (it.text || "Escribe aquí").split("\n").map((l, n) => `<tspan x="${x}" y="${y + it.size * (0.93 + 1.2 * n)}"${it.text ? "" : ' opacity="0.45"'}>${esc(l) || " "}</tspan>`).join("")}</text>
            <rect ${id} x="${x}" y="${y}" width="${w}" height="${h}" fill="transparent"/>`;
        case "image": return `<image ${id} href="${esc(srcOf(it.image))}" x="${x}" y="${y}" width="${w}" height="${h}" opacity="${op}" preserveAspectRatio="none"/>`;
        case "highlight": return `<rect ${id} x="${x}" y="${y}" width="${w}" height="${h}" fill="${it.color}" opacity="${op}" style="mix-blend-mode:multiply"/>`;
        case "redact": return `<rect ${id} x="${x}" y="${y}" width="${w}" height="${h}" fill="#000"/>`;
        case "rect": return `<rect ${id} x="${x}" y="${y}" width="${w}" height="${h}" opacity="${op}" ${it.fill ? `fill="${it.color}"` : `fill="transparent" stroke="${it.color}" stroke-width="${it.stroke}"`}/>`;
        case "ellipse": return `<ellipse ${id} cx="${x + w / 2}" cy="${y + h / 2}" rx="${w / 2}" ry="${h / 2}" opacity="${op}" ${it.fill ? `fill="${it.color}"` : `fill="transparent" stroke="${it.color}" stroke-width="${it.stroke}"`}/>`;
        default: {
            const pts = it.points.map(p => `${p[0] * W},${p[1] * H}`).join(" ");
            let head = "";
            if (it.kind === "arrow" && it.points.length > 1) {
                const a = it.points[it.points.length - 2], b = it.points[it.points.length - 1];
                const ang = Math.atan2((b[1] - a[1]) * H, (b[0] - a[0]) * W), len = 6 + it.stroke * 3;
                head = [2.6, -2.6].map(s => `<line x1="${b[0] * W}" y1="${b[1] * H}" x2="${b[0] * W + len * Math.cos(ang - s)}" y2="${b[1] * H + len * Math.sin(ang - s)}"/>`).join("");
            }
            return `<g opacity="${op}" stroke="${it.color}" stroke-width="${it.stroke}" stroke-linecap="round" stroke-linejoin="round" fill="none"><polyline points="${pts}"/>${head}</g>
                <polyline ${id} points="${pts}" fill="none" stroke="transparent" stroke-width="${Math.max(12, it.stroke)}"/>`;
        }
    }
}

function draw() {
    if (!E) return;
    const svg = host.querySelector(".pw-sheet svg");
    const [W, H] = dim();
    svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
    const unit = W / (E.pageW || W);   // un píxel de pantalla, en puntos
    let html = E.items.map((it, i) => (it.page === E.index ? shape(it, i) : "")).join("");
    const crop = E.crop && (E.cropAll || E.crop.page === E.index) ? E.crop : null;
    if (crop) {
        const x = crop.x * W, y = crop.y * H, w = crop.w * W, h = crop.h * H;
        html += `<path class="pw-shade" fill-rule="evenodd" d="M0 0H${W}V${H}H0ZM${x} ${y}h${w}v${h}h${-w}Z"/>
            <rect class="pw-selbox" data-crop x="${x}" y="${y}" width="${w}" height="${h}" stroke-width="${1.5 * unit}"/>
            <circle class="pw-handle" data-crop data-handle="se" cx="${x + w}" cy="${y + h}" r="${7 * unit}" stroke-width="${2 * unit}"/>`;
    }
    const it = E.items[E.sel];
    if (it && it.page === E.index) {
        const handle = (cx, cy, name) => `<circle class="pw-handle" data-handle="${name}" cx="${cx}" cy="${cy}" r="${7 * unit}" stroke-width="${2 * unit}"/>`;
        if (it.kind === "line" || it.kind === "arrow") {
            html += it.points.map((p, n) => handle(p[0] * W, p[1] * H, n)).join("");
        } else {
            const b = bounds(it);
            html += `<rect class="pw-selbox" x="${b.x * W - 3 * unit}" y="${b.y * H - 3 * unit}" width="${b.w * W + 6 * unit}" height="${b.h * H + 6 * unit}" stroke-width="${1.5 * unit}" pointer-events="none"/>`;
            // En un texto el tirador va un poco por fuera para no tapar las letras.
            const out = it.kind === "text" ? 9 * unit : 0;
            if (it.kind !== "ink") html += handle((b.x + b.w) * W + out, (b.y + b.h) * H + out, "se");
        }
    }
    svg.innerHTML = html;
}

// ── Puntero ─────────────────────────────────────────────────────────────
function remember() {
    E.history.push(JSON.stringify({ items: E.items, crop: E.crop }));
    if (E.history.length > 60) E.history.shift();
    E.future = [];
    historyState();
}
function historyState() {
    const u = host.querySelector("[data-undo]"), r = host.querySelector("[data-redo]");
    if (u) u.disabled = !E.history.length;
    if (r) r.disabled = !E.future.length;
}
function travel(from, to) {
    const s = from.pop();
    if (!s) return;
    to.push(JSON.stringify({ items: E.items, crop: E.crop }));
    Object.assign(E, JSON.parse(s));
    E.sel = null;
    historyState();
    draw();
    renderSide();
}
const undoStep = () => travel(E.history, E.future);
const redoStep = () => travel(E.future, E.history);

function drag(svg, e, move, up) {
    const r = svg.getBoundingClientRect();
    const at = ev => [clamp((ev.clientX - r.left) / r.width, 0, 1), clamp((ev.clientY - r.top) / r.height, 0, 1)];
    const onMove = ev => { move(at(ev), ev); draw(); };
    const onUp = ev => {
        removeEventListener("pointermove", onMove);
        removeEventListener("pointerup", onUp);
        up?.(at(ev));
        draw();
        renderSide();
    };
    addEventListener("pointermove", onMove);
    addEventListener("pointerup", onUp);
    return at(e);
}

function onDown(e) {
    if (e.button !== 0) return;
    e.preventDefault();
    host.closest(".pw").classList.remove("drawer");
    document.activeElement?.blur?.();
    const svg = e.currentTarget;
    const r = svg.getBoundingClientRect();
    const start = [(e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height];
    const handle = e.target.dataset.handle;
    const isCrop = e.target.dataset.crop !== undefined;

    // Ajustar el recorte.
    if (isCrop && E.crop) {
        remember();
        const c = { ...E.crop };
        drag(svg, e, ([x, y]) => {
            if (handle) {
                E.crop.w = clamp(x - c.x, 0.02, 1 - c.x);
                E.crop.h = clamp(y - c.y, 0.02, 1 - c.y);
            } else {
                E.crop.x = clamp(c.x + x - start[0], 0, 1 - c.w);
                E.crop.y = clamp(c.y + y - start[1], 0, 1 - c.h);
            }
        });
        return;
    }

    // Cambiar el tamaño del elemento elegido.
    const picked = E.items[E.sel];
    if (handle !== undefined && picked) {
        remember();
        const o = JSON.parse(JSON.stringify(picked));
        drag(svg, e, ([x, y]) => {
            if (picked.points) { picked.points[+handle] = [x, y]; return; }
            if (picked.kind === "text") {
                picked.size = Math.round(clamp(o.size * ((y - o.y) / o.h || 1), 6, 200));
                measureText(picked);
                return;
            }
            picked.w = Math.max(0.01, x - o.x);
            picked.h = picked.aspect ? (picked.w * dim()[0]) / picked.aspect / dim()[1] : Math.max(0.006, y - o.y);
        });
        return;
    }

    // Mover algo que ya está puesto (las herramientas de trazo dibujan encima).
    const hit = e.target.dataset.i;
    if (hit !== undefined && E.tool !== "ink") {
        remember();
        E.sel = +hit;
        const it = E.items[E.sel];
        const o = JSON.parse(JSON.stringify(it));
        const b = bounds(o);
        drag(svg, e, ([x, y]) => {
            const dx = clamp(x - start[0], -b.x, 1 - b.x - b.w), dy = clamp(y - start[1], -b.y, 1 - b.y - b.h);
            if (it.points) it.points = o.points.map(p => [p[0] + dx, p[1] + dy]);
            else { it.x = o.x + dx; it.y = o.y + dy; }
        });
        draw();
        renderSide();
        return;
    }

    const tool = E.tool;
    const style = { ...(defaults[tool] || {}) };
    E.sel = null;

    if (tool === "text") {
        remember();
        const it = { page: E.index, kind: "text", x: start[0], y: start[1], text: "", ...style };
        measureText(it);
        it.y = clamp(it.y - it.h / 2, 0, 1 - it.h);
        E.sel = E.items.push(it) - 1;
        draw();
        renderSide();
        side.closest(".pw").classList.add("drawer");
        side.querySelector("textarea")?.focus();
        return;
    }
    if (tool === "sign" || tool === "image") {
        const image = tool === "sign" ? E.signature : E.image;
        if (!image) return void (tool === "sign" ? newSignature() : chooseImage());
        return void place(image, start, tool);
    }
    if (tool === "ink") {
        remember();
        const it = { page: E.index, kind: "ink", points: [start], ...style };
        E.items.push(it);
        drag(svg, e, p => {
            const last = it.points[it.points.length - 1];
            if (Math.hypot(p[0] - last[0], p[1] - last[1]) > 0.002) it.points.push(p);
        }, () => { if (it.points.length < 2) it.points.push([start[0] + 0.001, start[1]]); });
        return;
    }
    if (tool === "line" || tool === "arrow") {
        remember();
        const it = { page: E.index, kind: tool, points: [start, start], ...style };
        E.items.push(it);
        drag(svg, e, p => { it.points[1] = p; }, () => {
            const [a, b] = it.points;
            if (Math.hypot(a[0] - b[0], a[1] - b[1]) < 0.01) E.items.pop();
            else E.sel = E.items.length - 1;
        });
        return;
    }
    if (["rect", "ellipse", "highlight", "redact", "crop"].includes(tool)) {
        remember();
        const it = { page: E.index, kind: tool, x: start[0], y: start[1], w: 0, h: 0, ...style };
        if (tool === "crop") E.crop = it; else E.items.push(it);
        drag(svg, e, ([x, y]) => {
            it.x = Math.min(x, start[0]);
            it.y = Math.min(y, start[1]);
            it.w = Math.abs(x - start[0]);
            it.h = Math.abs(y - start[1]);
        }, () => {
            if (it.w > 0.01 && it.h > 0.005) {
                if (tool !== "crop") E.sel = E.items.length - 1;
                return;
            }
            if (tool === "crop") E.crop = null; else E.items.pop();
            E.history.pop();
        });
        return;
    }
    draw();
    renderSide();
}

async function place(image, at, tool) {
    let aspect = 3;
    try {
        const img = await loadImage(srcOf(image));
        aspect = img.naturalWidth / img.naturalHeight || 3;
    } catch { /* se queda la proporción por defecto */ }
    if (!E) return;
    remember();
    const [W, H] = dim();
    const w = tool === "sign" ? 0.28 : 0.4;
    const h = (w * W) / aspect / H;
    E.sel = E.items.push({
        page: E.index, kind: "image", image, aspect, ...defaults[tool],
        x: clamp(at[0] - w / 2, 0, Math.max(0, 1 - w)), y: clamp(at[1] - h / 2, 0, Math.max(0, 1 - h)), w, h,
    }) - 1;
    draw();
    renderSide();
}

async function chooseImage() {
    const r = await invoke("pick_paths", { folder: false, multiple: false, mode: "images" });
    if (!r?.[0] || !E) return;
    E.image = r[0];
    renderSide();
}

function dropped(paths) {
    const image = paths.find(P.isImage);
    if (!image) return V().setMsg("info", "Termina de editar la página antes de agregar más archivos");
    E.image = image;
    setTool("image");
    place(image, [0.5, 0.5], "image");
}

// ── Panel de opciones ───────────────────────────────────────────────────
const kindOfSelection = () => {
    const it = E.items[E.sel];
    return it ? it.kind : E.tool;
};

function renderSide() {
    if (!E) return;
    const it = E.items[E.sel];
    const kind = kindOfSelection();
    const v = it || defaults[kind] || {};
    const name = TOOLS.find(t => t[0] === (kind === "image" && E.tool === "sign" ? "sign" : kind))?.[2] || "Edición";
    const field = (label, control) => `<div class="pw-field"><span class="pw-label">${label}</span>${control}</div>`;
    const color = colors => field("Color", UI.swatches({ bind: "color", value: v.color, colors }));
    const stroke = () => field("Grosor", UI.slider({ bind: "stroke", value: v.stroke, min: 0.5, max: 14, step: 0.5, unit: "pt", label: "Grosor" }));
    const opacity = () => field("Opacidad", UI.slider({ bind: "opacity", value: v.opacity ?? 100, min: 10, max: 100, unit: "%", label: "Opacidad" }));
    let body = "";
    if (kind === "text") {
        body = (it ? field("Texto", `<textarea class="ui-inp" data-bind="text" rows="3" placeholder="Escribe aquí">${esc(it.text)}</textarea>`) : "")
            + field("Tamaño", UI.slider({ bind: "size", value: v.size, min: 6, max: 96, unit: "pt", label: "Tamaño" }))
            + field("Letra", UI.select({ bind: "font", value: v.font, label: "Letra", options: [["sans", "Sin remates"], ["serif", "Con remates"], ["mono", "Ancho fijo"]] }))
            + UI.check({ bind: "bold", checked: v.bold, label: "Negrita" }) + color(UI.COLORS);
    } else if (kind === "rect" || kind === "ellipse") {
        body = color(UI.COLORS) + UI.check({ bind: "fill", checked: v.fill, label: "Relleno" }) + stroke() + opacity();
    } else if (kind === "highlight") {
        body = color(MARKERS) + opacity();
    } else if (kind === "line" || kind === "arrow" || kind === "ink") {
        body = color(UI.COLORS) + stroke() + opacity();
    } else if (kind === "redact") {
        body = `<p class="pw-note">La página tachada se convierte en imagen, así que lo tapado deja de existir en el archivo. También pierde el texto que se podía copiar.</p>`;
    } else if (kind === "crop") {
        body = UI.check({ bind: "cropAll", checked: E.cropAll, label: "Recortar igual todas las páginas" })
            + `<p class="pw-note">Recortar oculta lo de fuera, pero no lo borra. Para eliminar datos usa Tachar.</p>`;
    } else if (kind === "image" && E.tool !== "sign") {
        body = `<button type="button" class="ui-btn" data-ed="image">${ic("folder")} Elegir imagen</button>`
            + (E.image ? `<small translate="no">${esc(P.baseName(E.image))}</small>` : "") + (it ? opacity() : "");
    }
    if (E.tool === "sign" && (!it || it.kind === "image")) {
        const list = signatures();
        body = `<div class="pw-signs">${list.map((s, n) => `<div class="pw-sign${s === E.signature ? " on" : ""}">
                <button type="button" data-sign="${n}" aria-pressed="${s === E.signature}" aria-label="Usar esta firma"><img src="${esc(srcOf(s))}" alt=""></button>
                <button type="button" class="ui-ib dng" data-forget="${n}" title="Borrar esta firma" aria-label="Borrar esta firma">${ic("trash")}</button></div>`).join("")}</div>
            <button type="button" class="ui-btn" data-ed="newsign">${ic("plus")} Nueva firma</button>` + (it ? opacity() : "");
    }
    side.innerHTML = `<div class="pw-form"><h3>${name}</h3><p class="pw-note">${HINTS[E.tool]}</p>${body}
        ${it ? `<button type="button" class="ui-btn dng" data-ed="remove">${ic("trash")} Quitar este elemento</button>` : ""}</div>
        <div class="pw-edfoot">
            <button type="button" class="ui-btn" data-ed="cancel">Cancelar</button>
            <button type="button" class="ui-btn pri" data-ed="apply">${ic("check")} Aplicar</button>
        </div>`;
}

function onSideInput(e) {
    if (!E) return;
    const k = e.target.dataset.bind;
    if (!k) return;
    const raw = e.target.dataset.bool !== undefined ? e.target.checked : e.target.value;
    const value = e.target.dataset.num !== undefined ? +raw : raw;
    if (k === "cropAll") { E.cropAll = value; return draw(); }
    const it = E.items[E.sel];
    const kind = kindOfSelection();
    if (it) {
        it[k] = value;
        if (it.kind === "text") measureText(it);
    }
    // Lo elegido queda como punto de partida para lo siguiente.
    const base = defaults[kind === "image" ? E.tool : kind];
    if (base && k in base) base[k] = value;
    draw();
}

function setTool(tool) {
    if (!E) return;
    E.tool = tool;
    E.sel = null;
    renderBarState();
    renderSide();
    draw();
}

function renderBarState() {
    host.querySelectorAll("[data-tool]").forEach(b => { b.classList.toggle("on", b.dataset.tool === E.tool); b.setAttribute("aria-pressed", b.dataset.tool === E.tool); });
    host.querySelector("[data-num]").textContent = `${E.index + 1} de ${D.pages.length}`;
    host.querySelector('[data-page="-1"]').disabled = E.index === 0;
    host.querySelector('[data-page="1"]').disabled = E.index >= D.pages.length - 1;
    host.querySelector("[data-wide]").classList.toggle("on", E.wide);
    host.querySelector(".pw-sheet").dataset.tool = E.tool;
    historyState();
}

function onClick(e) {
    if (!E) return;
    const b = e.target.closest("button");
    if (!b) return;
    if (b.dataset.tool) {
        setTool(b.dataset.tool);
        if (b.dataset.tool === "sign" && !E.signature) newSignature();
        if (b.dataset.tool === "image" && !E.image) chooseImage();
        return;
    }
    if (b.dataset.undo !== undefined) return undoStep();
    if (b.dataset.redo !== undefined) return redoStep();
    if (b.dataset.page) return goto(E.index + +b.dataset.page);
    if (b.dataset.wide !== undefined) { E.wide = !E.wide; renderBarState(); return fit(); }
    if (b.dataset.sign) { E.signature = signatures()[+b.dataset.sign]; E.sel = null; draw(); return renderSide(); }
    if (b.dataset.forget) {
        const list = signatures();
        const [gone] = list.splice(+b.dataset.forget, 1);
        storeSignatures(list);
        if (E.signature === gone) E.signature = list[0] || null;
        return renderSide();
    }
    const act = b.dataset.ed;
    if (act === "cancel") return cancel();
    if (act === "apply") return finish();
    if (act === "newsign") return newSignature();
    if (act === "image") return chooseImage();
    if (act === "remove") return removeSelected();
}

function removeSelected() {
    if (E.sel == null) return;
    remember();
    E.items.splice(E.sel, 1);
    E.sel = null;
    draw();
    renderSide();
}

function onKey(e) {
    if (!E || !V().showing() || V().S.busy || document.querySelector("dialog[open], .ui-pop")) return;
    const typing = e.target.closest?.("input, textarea");
    const k = e.key.toLowerCase();
    const ctrl = e.ctrlKey || e.metaKey;
    if (ctrl && k === "enter") { e.preventDefault(); return finish(); }
    if (typing) { if (k === "escape") e.target.blur(); return; }
    if (ctrl && k === "z") { e.preventDefault(); return e.shiftKey ? redoStep() : undoStep(); }
    if (ctrl && k === "y") { e.preventDefault(); return redoStep(); }
    if (k === "escape") {
        e.preventDefault();
        if (E.sel != null) { E.sel = null; draw(); return renderSide(); }
        return cancel();
    }
    if (k === "delete" || k === "backspace") {
        e.preventDefault();
        if (E.sel != null) return removeSelected();
        if (E.crop && E.tool === "crop") { remember(); E.crop = null; return draw(); }
        return;
    }
    if (k === "pagedown") { e.preventDefault(); return goto(E.index + 1); }
    if (k === "pageup") { e.preventDefault(); return goto(E.index - 1); }
    const it = E.items[E.sel];
    if (it && k.startsWith("arrow")) {
        e.preventDefault();
        const step = (e.shiftKey ? 10 : 1) / 600;
        const dx = k === "arrowleft" ? -step : k === "arrowright" ? step : 0, dy = k === "arrowup" ? -step : k === "arrowdown" ? step : 0;
        if (it.points) it.points = it.points.map(p => [p[0] + dx, p[1] + dy]);
        else { it.x = clamp(it.x + dx, 0, 1 - it.w); it.y = clamp(it.y + dy, 0, 1 - it.h); }
        draw();
    }
}

P.editor = {
    mount(hostNode, sideNode) {
        host = hostNode;
        side = sideNode;
        host.addEventListener("click", onClick);
        side.addEventListener("click", onClick);
        side.addEventListener("input", onSideInput);
        side.addEventListener("change", onSideInput);
        document.addEventListener("keydown", onKey);
    },
    open, close, finish, isOpen, dropped,
};
})();
