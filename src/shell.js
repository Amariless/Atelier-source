// Ventana base de Atelier: íconos y colores por herramienta, riel, paleta de
// comandos y barra inferior configurable. main.js la usa a través de
// window.AtelierShell; las herramientas publican su estado en la barra con
// window.AtelierStatus.

(function () {
// Los íconos vienen de icons.js; estos alias conservan los nombres que usa
// este archivo.
const ALIAS = { film: "scene", chip: "cpu", download: "down", tune: "sliders", chevup: "up", chevdown: "dn" };
const ICONS = new Proxy({}, {
    get: (_, k) => (typeof k === "string" && window.AtelierIcons ? window.AtelierIcons.svg(ALIAS[k] || k) : ""),
});

// Color de etiqueta, grupo del riel e ícono de cada herramienta. Una
// herramienta que no esté aquí cae en gris y en el grupo "Más".
const TOOL_META = {
    DescargarMusica:      { color: "#ff6a4d", group: "Crear",    icon: "music" },
    MusicMetadataUpdater: { color: "#14b8a6", group: "Crear",    icon: "tag" },
    GeneradorEscenas:     { color: "#a371f7", group: "Crear",    icon: "film" },
    GeneradorGDD:         { color: "#4c8dff", group: "Crear",    icon: "doc" },
    Convertir:            { color: "#e5589b", group: "Archivos", icon: "swap" },
    Pdf:                  { color: "#ef5350", group: "Archivos", icon: "pdf" },
    Reloj:                { color: "#f5a524", group: "Utilidades",   icon: "clock" },
    SyncManager:          { color: "#3fb950", group: "Conectar", icon: "sync" },
    KdeConnect:           { color: "#29b6f6", group: "Conectar", icon: "phone" },
    Sistema:              { color: "#8aa4c8", group: "Utilidades",   icon: "chip" },
    Settings:             { color: "#a0a8b8", group: "__fondo",   icon: "sliders" },
};
const GROUP_ORDER = ["Crear", "Archivos", "Utilidades", "Conectar", "Propias", "Más", "__fondo"];

// El aspecto que elija el usuario (tool.look) pisa el de fábrica.
function metaFor(tool) {
    const base = TOOL_META[tool.id] || { color: "#98a1b3", group: tool.custom ? "Propias" : "Más", icon: window.AtelierIcons.has(tool.icon) ? tool.icon : "box" };
    const look = tool.look || {};
    return { group: base.group, color: look.color || base.color, icon: look.icon || base.icon, ownColor: !!look.color };
}

// Dibujo del ícono de una herramienta: su imagen propia o uno del set. Un SVG
// propio con color elegido se usa como máscara para poder teñirlo.
function glyphFor(tool) {
    const look = tool.look || {};
    if (look.svg && look.color) return `<span class="tool-glyph tool-glyph--mask" style="--src:url('${look.svg}')" aria-hidden="true"></span>`;
    if (look.file) return `<img class="tool-glyph" src="${esc(look.svg || window.__TAURI__.core.convertFileSrc(look.file))}" alt="">`;
    return ICONS[metaFor(tool).icon] || ICONS.box;
}

function lsGet(key, fallback) {
    try { const v = localStorage.getItem(key); return v === null ? fallback : v; } catch (e) { return fallback; }
}
function lsSet(key, value) {
    try { localStorage.setItem(key, value); } catch (e) { /* sin almacenamiento */ }
}
function esc(s) {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
function invoke(cmd, args) {
    return window.__TAURI__.core.invoke(cmd, args);
}

// ════════════════════════════════════════════════════════
//  RIEL
// ════════════════════════════════════════════════════════
const sidebar = document.getElementById("sidebar");

function applyRail(open) {
    sidebar.classList.toggle("rail-mini", !open);
    lsSet("atelier-rail", open ? "open" : "mini");
}
applyRail(lsGet("atelier-rail", "mini") === "open");
document.getElementById("rail-toggle")?.addEventListener("click", () => applyRail(sidebar.classList.contains("rail-mini")));

// ════════════════════════════════════════════════════════
//  ESTADO DE LA BARRA INFERIOR
// ════════════════════════════════════════════════════════
const data = {};                // key -> datos publicados por cada herramienta
const contextByTool = {};       // id de herramienta -> texto del widget de contexto
const contextMenus = {};        // id de herramienta -> menú del widget de contexto
let activeToolId = null;
let bridge = { tools: () => [], select: () => {}, checkUpdate: () => {}, version: () => "", pendingUpdate: () => null };
let renderQueued = false;

const WIDGETS = {
    ctx:   { name: "Contexto de la herramienta", icon: "folder",   side: "l", hideIn: [] },
    paste: { name: "Pegar enlace copiado",       icon: "link",     side: "l", hideIn: [] },
    dl:    { name: "Descargas",                  icon: "download", side: "l", hideIn: ["DescargarMusica"] },
    sync:  { name: "Sincronización",             icon: "sync",     side: "l", hideIn: ["SyncManager"] },
    pomo:  { name: "Pomodoro",                   icon: "clock",    side: "l", hideIn: ["Reloj"] },
    res:   { name: "Recursos",                   icon: "chip",     side: "r", hideIn: ["Sistema"] },
    phone: { name: "Teléfono",                   icon: "phone",    side: "r", hideIn: ["KdeConnect"] },
    notif: { name: "Avisos",                     icon: "bell",     side: "r", hideIn: [] },
    disk:  { name: "Espacio en disco",           icon: "folder",   side: "r", hideIn: [] },
    clock: { name: "Hora",                       icon: "clock",    side: "r", hideIn: [] },
    ver:   { name: "Versión",                    icon: "tag",      side: "r", hideIn: [] },
};
const WIDGET_IDS = Object.keys(WIDGETS);
const PRESETS = {
    min:   { label: "Mínima",      on: ["ctx", "notif", "ver"] },
    equil: { label: "Equilibrada", on: ["ctx", "paste", "dl", "sync", "pomo", "notif", "ver"] },
    full:  { label: "Completa",    on: WIDGET_IDS },
};

function defaultConfig() {
    return {
        order: WIDGET_IDS.slice(),
        on: Object.fromEntries(WIDGET_IDS.map(id => [id, PRESETS.equil.on.includes(id)])),
        side: Object.fromEntries(WIDGET_IDS.map(id => [id, WIDGETS[id].side])),
        dense: false,
        labels: true,
        preset: "equil",
    };
}
function loadConfig() {
    const base = defaultConfig();
    try {
        const saved = JSON.parse(lsGet("atelier-statusbar", "null"));
        if (!saved) return base;
        const order = (saved.order || []).filter(id => WIDGETS[id]);
        WIDGET_IDS.forEach(id => { if (!order.includes(id)) order.push(id); });
        return {
            order,
            on: { ...base.on, ...(saved.on || {}) },
            side: { ...base.side, ...(saved.side || {}) },
            dense: !!saved.dense,
            labels: saved.labels !== false,
            preset: saved.preset || "custom",
        };
    } catch (e) { return base; }
}
let cfg = loadConfig();
function saveConfig() { lsSet("atelier-statusbar", JSON.stringify(cfg)); }

const bar = document.getElementById("statusbar");
let openPopover = null;     // { id, el }

function fmtClock(ms) {
    const s = Math.max(0, Math.round(ms / 1000));
    return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}

// Devuelve { label, value, hot, mini } o null si el widget no debe verse ahora.
function widgetView(id) {
    switch (id) {
        case "ctx": {
            const t = contextByTool[activeToolId];
            return t ? { value: t, menu: !!contextMenus[activeToolId] } : null;
        }
        case "paste": {
            if (activeToolId !== "DescargarMusica" || !data.clip) return null;
            return { label: "Pegar enlace", value: data.clip.replace(/^https?:\/\/(www\.)?/, "").slice(0, 38), hot: true };
        }
        case "dl": {
            const d = data.dl;
            if (!d || (!d.active && !d.queued)) return null;
            const parts = [];
            if (d.active) parts.push(`${d.active} en curso`);
            if (d.queued) parts.push(`${d.queued} en cola`);
            return { label: "Descargas", value: parts.map(window.AtelierI18n.t).join(" · "), mini: d.active ? d.pct : null };
        }
        case "sync": {
            const d = data.sync;
            if (!d || !d.running) return null;
            return { label: "Sync", value: !d.devices ? "activa" : d.devices === 1 ? "1 equipo" : `${d.devices} equipos`, dot: true };
        }
        case "pomo": {
            const d = data.pomo;
            if (!d) return null;
            return { label: d.label || "Pomodoro", value: fmtClock(d.end - Date.now()) };
        }
        case "res": {
            const d = data.res;
            if (!d) return null;
            return { label: "CPU", value: `${Math.round(d.cpu)}%  ·  RAM ${Math.round(d.mem / d.memTotal * 100)}%` };
        }
        case "disk": {
            const ds = (data.res && data.res.disks || []).filter(k => k.total > 0);
            if (!ds.length) return null;
            const worst = ds.reduce((a, k) => (k.used / k.total > a.used / a.total ? k : a));
            const pct = Math.round(worst.used / worst.total * 100);
            return { label: "Disco", value: `${pct}% usado`, hot: pct >= 90 };
        }
        case "clock":
            return { label: "", value: new Date().toLocaleTimeString(window.AtelierI18n.locale, { hour: "2-digit", minute: "2-digit" }) };
        case "phone": {
            const d = data.phone;
            if (!d || !d.devices) return null;
            return { label: "Teléfono", value: d.names[0] + (d.devices > 1 ? ` +${d.devices - 1}` : ""), dot: true };
        }
        case "notif": {
            const n = data.notifCount || 0;
            return n ? { label: "Avisos", value: String(n), count: true } : null;
        }
        case "ver":
            return { label: "", value: bridge.version() ? `v${bridge.version()}` : "", update: !!bridge.pendingUpdate() };
    }
    return null;
}

function widgetHtml(id, v) {
    const w = WIDGETS[id];
    // El widget de contexto solo es un botón cuando la herramienta le da un menú.
    const plain = id === "ctx" && !v.menu;
    const tag = plain ? "div" : "button type=\"button\"";
    const close = plain ? "div" : "button";
    const cls = ["wg", id === "ctx" ? "ctxw" : "", v.hot ? "hot" : ""].join(" ").trim();
    let inner = ICONS[w.icon];
    if (v.dot) inner = `<span class="dotk"></span>`;
    if (v.label) inner += `<span class="lb">${esc(v.label)}</span>`;
    if (v.mini != null) inner += `<span class="mini"><i style="width:${Math.max(2, Math.min(100, v.mini))}%"></i></span>`;
    if (v.count) inner += `<span class="cnt">${esc(v.value)}</span>`;
    else if (v.value) inner += `<b class="ctxt">${esc(v.value)}</b>`;
    if (v.update) inner += `<span class="dotk upd"></span>`;
    if (v.menu) inner += ICONS.chevup;
    const title = v.menu ? contextMenus[activeToolId]().title : w.name;
    const aria = esc(v.value ? `${title}: ${v.value}` : title);
    return `<${tag} class="${cls}" data-w="${id}" title="${esc(title)}" aria-label="${aria}">${inner}</${close}>`;
}

function renderBar() {
    renderQueued = false;
    if (!bar) return;
    bar.classList.toggle("compact", cfg.dense);
    bar.classList.toggle("nolb", !cfg.labels);
    const zones = { l: [], r: [] };
    cfg.order.forEach(id => {
        if (!cfg.on[id]) return;
        if (WIDGETS[id].hideIn.includes(activeToolId)) return;
        const v = widgetView(id);
        if (!v) return;
        zones[cfg.side[id] === "r" ? "r" : "l"].push(widgetHtml(id, v));
    });
    bar.innerHTML =
        `<div class="zone l">${zones.l.join("")}</div>` +
        `<div class="zone r">${zones.r.join("")}<span class="zsep"></span>` +
        `<button type="button" class="wg" data-w="cust" title="Personalizar la barra inferior" aria-label="Personalizar la barra inferior">${ICONS.tune}</button></div>`;
    if (openPopover && openPopover.id !== "cust") refreshPopover();
}
function requestRender() {
    if (renderQueued) return;
    renderQueued = true;
    requestAnimationFrame(renderBar);
}

// ── Popovers ───────────────────────────────────────
function closePopover() {
    if (!openPopover) return;
    openPopover.el.remove();
    bar.querySelector(".wg.open")?.classList.remove("open");
    openPopover = null;
}

let ctxItems = [];
function popoverBody(id) {
    // El atajo a una herramienta desactivada no se ofrece.
    const open = (toolId, label) => bridge.tools().some(t => t.id === toolId)
        ? `<button type="button" class="btn" data-open="${toolId}">${esc(label)}</button>` : "";
    switch (id) {
        case "dl": {
            const d = data.dl || {};
            return `<h6>Descargas</h6>
                <div class="kv"><span>En curso</span><b>${d.active || 0}</b></div>
                <div class="kv"><span>En cola</span><b>${d.queued || 0}</b></div>
                <div class="gauge"><div class="prog"><i style="width:${d.pct || 0}%"></i></div><span><span>Progreso medio</span><b>${Math.round(d.pct || 0)}%</b></span></div>
                ${open("DescargarMusica", "Abrir Música")}`;
        }
        case "sync": {
            const d = data.sync || {};
            return `<h6>Sincronización</h6>
                <div class="kv"><span>Estado</span><b>${d.running ? "Activa" : "Apagada"}</b></div>
                <div class="kv"><span>Equipos</span><b>${d.devices || 0}</b></div>
                ${open("SyncManager", "Abrir Sincronización")}`;
        }
        case "pomo": {
            const d = data.pomo;
            if (!d) return "";
            return `<h6>${esc(d.label || "Pomodoro")}</h6><div class="big">${fmtClock(d.end - Date.now())}</div>${open("Reloj", "Abrir Reloj")}`;
        }
        case "res": {
            const d = data.res;
            if (!d) return "";
            const gauge = (name, pct, extra) => `<div class="gauge"><span><span>${name}</span><b>${extra}</b></span><div class="prog"><i style="width:${Math.min(100, pct)}%"></i></div></div>`;
            const disk = (d.disks || []).slice(0, 3).map(k => gauge(esc(k.mount || k.name || "Disco"), k.used / k.total * 100, `${k.used.toFixed(0)} / ${k.total.toFixed(0)} GB`)).join("");
            return `<h6>Recursos</h6>${gauge("CPU", d.cpu, Math.round(d.cpu) + "%")}${gauge("RAM", d.mem / d.memTotal * 100, `${d.mem.toFixed(1)} / ${d.memTotal.toFixed(1)} GB`)}${disk}${open("Sistema", "Abrir Sistema")}`;
        }
        case "disk": {
            const ds = (data.res && data.res.disks || []).filter(k => k.total > 0);
            if (!ds.length) return "";
            const gauge = (name, pct, extra) => `<div class="gauge"><span><span>${name}</span><b>${extra}</b></span><div class="prog"><i style="width:${Math.min(100, pct)}%"></i></div></div>`;
            return `<h6>Espacio en disco</h6>${ds.slice(0, 5).map(k => gauge(esc(k.mount || k.name || "Disco"), k.used / k.total * 100, `${k.used.toFixed(0)} / ${k.total.toFixed(0)} GB`)).join("")}${open("Sistema", "Abrir Sistema")}`;
        }
        case "clock": {
            const now = new Date();
            return `<h6>${esc(now.toLocaleDateString(window.AtelierI18n.locale, { weekday: "long", day: "numeric", month: "long" }))}</h6><div class="big">${esc(now.toLocaleTimeString(window.AtelierI18n.locale, { hour: "2-digit", minute: "2-digit" }))}</div>${open("Reloj", "Abrir Reloj")}`;
        }
        case "phone": {
            const d = data.phone || { names: [] };
            return `<h6>Teléfono</h6>${d.names.map(n => `<div class="kv"><span>${esc(n)}</span><b>Conectado</b></div>`).join("")}${open("KdeConnect", "Abrir KDE Connect")}`;
        }
        case "ver": {
            const p = bridge.pendingUpdate();
            return `<h6>Atelier ${esc(bridge.version())}</h6>
                <div class="kv"><span>Actualización</span><b>${p ? esc(p.version) + " disponible" : "Al día"}</b></div>
                <button type="button" class="btn" data-act="update">${p ? "Ver actualización" : "Buscar actualizaciones"}</button>`;
        }
        case "paste":
            return "";
        case "ctx": {
            const build = contextMenus[activeToolId];
            if (!build) return "";
            const menu = build();
            ctxItems = menu.items;
            return `<h6>${esc(menu.title)}</h6>` + menu.items.map((it, i) =>
                `<button type="button" class="mi${it.active ? " on" : ""}" data-ctx="${i}" ${it.active ? 'aria-current="true"' : ""}>
                    ${ICONS[it.active ? "check" : it.icon || "folder"]}
                    <span><b>${esc(it.label)}</b>${it.detail ? `<small>${esc(it.detail)}</small>` : ""}</span>
                </button>`).join("");
        }
    }
    return "";
}

function refreshPopover() {
    if (!openPopover) return;
    const html = popoverBody(openPopover.id);
    if (!html) { closePopover(); return; }
    openPopover.el.innerHTML = html;
}

function placePopover(el, anchor) {
    const r = anchor.getBoundingClientRect();
    el.style.bottom = `${window.innerHeight - r.top + 6}px`;
    const left = Math.min(Math.max(8, r.left), window.innerWidth - el.offsetWidth - 8);
    el.style.left = `${left}px`;
}

function togglePopover(id, anchor) {
    const same = openPopover && openPopover.id === id;
    closePopover();
    if (same) return;
    const el = document.createElement("div");
    el.className = id === "cust" ? "cust" : "pop";
    document.body.appendChild(el);
    openPopover = { id, el };
    anchor.classList.add("open");
    if (id === "cust") renderCustomizer(); else el.innerHTML = popoverBody(id);
    placePopover(el, anchor);
}

function renderCustomizer() {
    if (!openPopover || openPopover.id !== "cust") return;
    const rows = cfg.order.map((id, i) => `
        <div class="crow${cfg.on[id] ? "" : " off"}" data-id="${id}">
            ${ICONS[WIDGETS[id].icon]}
            <span class="nm">${esc(WIDGETS[id].name)}</span>
            <span class="zt" title="Lado de la barra"><button type="button" data-side="l" class="${cfg.side[id] === "l" ? "on" : ""}">Izq.</button><button type="button" data-side="r" class="${cfg.side[id] === "r" ? "on" : ""}">Der.</button></span>
            <button type="button" class="ib" data-mv="-1" title="Subir" ${i === 0 ? "disabled" : ""}>${ICONS.chevup}</button>
            <button type="button" class="ib" data-mv="1" title="Bajar" ${i === cfg.order.length - 1 ? "disabled" : ""}>${ICONS.chevdown}</button>
            <button type="button" class="sw" role="switch" aria-checked="${cfg.on[id]}" data-on title="Mostrar u ocultar"></button>
        </div>`).join("");
    openPopover.el.innerHTML = `
        <h6>Barra inferior</h6>
        <div class="opts"><span class="lbl">Preajuste</span>
            <span class="zt">${Object.entries(PRESETS).map(([k, p]) => `<button type="button" data-preset="${k}" class="${cfg.preset === k ? "on" : ""}">${p.label}</button>`).join("")}</span></div>
        <div class="list">${rows}</div>
        <div class="opts"><span class="lbl">Densidad</span>
            <span class="zt"><button type="button" data-dense="0" class="${cfg.dense ? "" : "on"}">Cómoda</button><button type="button" data-dense="1" class="${cfg.dense ? "on" : ""}">Compacta</button></span>
            <span class="lbl" style="margin-left:8px">Etiquetas</span>
            <button type="button" class="sw" role="switch" aria-checked="${cfg.labels}" data-labels title="Mostrar etiquetas"></button></div>
        <div class="opts"><button type="button" class="btn sm" data-reset>Restablecer</button></div>`;
}

document.addEventListener("click", e => {
    const t = e.target;
    // Clics dentro del personalizador
    const cust = t.closest(".cust");
    if (cust) {
        const row = t.closest(".crow");
        const id = row?.dataset.id;
        if (t.closest("[data-preset]")) {
            const k = t.closest("[data-preset]").dataset.preset;
            WIDGET_IDS.forEach(w => { cfg.on[w] = PRESETS[k].on.includes(w); });
            cfg.preset = k;
        } else if (id && t.closest("[data-on]")) {
            cfg.on[id] = !cfg.on[id]; cfg.preset = "custom";
        } else if (id && t.closest("[data-side]")) {
            cfg.side[id] = t.closest("[data-side]").dataset.side; cfg.preset = "custom";
        } else if (id && t.closest("[data-mv]")) {
            const i = cfg.order.indexOf(id), j = i + Number(t.closest("[data-mv]").dataset.mv);
            if (j >= 0 && j < cfg.order.length) { [cfg.order[i], cfg.order[j]] = [cfg.order[j], cfg.order[i]]; }
            cfg.preset = "custom";
        } else if (t.closest("[data-dense]")) {
            cfg.dense = t.closest("[data-dense]").dataset.dense === "1";
        } else if (t.closest("[data-labels]")) {
            cfg.labels = !cfg.labels;
        } else if (t.closest("[data-reset]")) {
            cfg = defaultConfig();
        } else return;
        saveConfig(); renderCustomizer(); requestRender(); syncPollers();
        return;
    }
    // Clics dentro de un popover de widget
    const pop = t.closest(".pop");
    if (pop) {
        const open = t.closest("[data-open]");
        const item = t.closest("[data-ctx]");
        if (item) { const run = ctxItems[Number(item.dataset.ctx)]?.run; closePopover(); run?.(); }
        else if (open) { bridge.select(open.dataset.open); closePopover(); }
        else if (t.closest("[data-act=update]")) { closePopover(); bridge.checkUpdate(); }
        return;
    }
    // Clics en la barra
    const wg = t.closest("#statusbar [data-w]");
    if (wg) {
        const id = wg.dataset.w;
        if (id === "cust") return togglePopover("cust", wg);
        if (id === "paste") { pasteClip(); return; }
        if (id === "notif") { closePopover(); document.getElementById("global-notif-dot")?.click(); return; }
        if (id === "ctx" && !contextMenus[activeToolId]) return;
        return togglePopover(id, wg);
    }
    closePopover();
});
document.addEventListener("keydown", e => { if (e.key === "Escape") closePopover(); });

// ── Enlace copiado (solo Música) ───────────────────
const LINK_RE = /^https?:\/\/(www\.|m\.|music\.)?(youtube\.com|youtu\.be|soundcloud\.com|[\w-]+\.bandcamp\.com|open\.spotify\.com)\//i;
// Lectura del portapapeles para toda la app. navigator.clipboard.readText no
// funciona en WebKitGTK, así que se usa el plugin de Tauri (permiso
// clipboard-manager:allow-read-text en capabilities/default.json).
async function readClipboard() {
    try {
        const cm = window.__TAURI__?.clipboardManager;
        const txt = cm ? await cm.readText() : await navigator.clipboard.readText();
        return (txt || "").trim();
    } catch (e) { return ""; }
}
async function writeClipboard(text) {
    const cm = window.__TAURI__?.clipboardManager;
    if (cm?.writeText) return cm.writeText(String(text));
    return navigator.clipboard.writeText(String(text));
}
// Imagen copiada -> Blob PNG (o null si no hay ninguna).
async function readClipboardImage() {
    const cm = window.__TAURI__?.clipboardManager;
    if (cm?.readImage) {
        try {
            const img = await cm.readImage();
            const { width, height } = await img.size();
            const rgba = await img.rgba();
            const canvas = document.createElement("canvas");
            canvas.width = width; canvas.height = height;
            canvas.getContext("2d").putImageData(new ImageData(new Uint8ClampedArray(rgba), width, height), 0, 0);
            return await new Promise(res => canvas.toBlob(res, "image/png"));
        } catch (e) { return null; }
    }
    for (const item of (await navigator.clipboard.read?.().catch(() => [])) || []) {
        const type = item.types.find(t => t.startsWith("image/"));
        if (type) return item.getType(type);
    }
    return null;
}
window.AtelierClipboard = { readText: readClipboard, writeText: writeClipboard, readImage: readClipboardImage };
async function refreshClip() {
    const txt = await readClipboard();
    const next = LINK_RE.test(txt) ? txt : null;
    if (next !== (data.clip || null)) { data.clip = next; requestRender(); }
}
function pasteClip() {
    const url = data.clip;
    if (!url) return;
    bridge.select("DescargarMusica");
    setTimeout(() => {
        const input = document.getElementById("yd-url");
        if (!input) return;
        input.value = url;
        input.dispatchEvent(new Event("input", { bubbles: true }));
        document.getElementById("yd-fetch-btn")?.click();
    }, 150);
}
window.addEventListener("focus", refreshClip);

// ── Sondeos de fondo (solo con el widget activo y la ventana visible) ──
async function pollOnce(kind) {
    try {
        if (kind === "res") {
            const s = await invoke("sys_snapshot");
            data.res = { cpu: s.cpu_percent, mem: s.mem_used_gb, memTotal: s.mem_total_gb || 1, disks: (s.disks || []).map(d => ({ name: d.name, mount: d.mount, used: d.used_gb, total: d.total_gb })) };
        } else if (kind === "sync") {
            const st = await invoke("st_status");
            let devices = data.sync?.devices || 0;
            if (st.running) {
                try {
                    const conns = await invoke("st_connections");
                    devices = Object.values((conns && conns.connections) || {}).filter(c => c && c.connected).length;
                } catch (e) { /* queda el último valor */ }
            }
            if (!timers.sync) return; // se apagó mientras contestaba
            data.sync = { running: !!st.running, devices };
        } else if (kind === "phone") {
            const alive = await invoke("kc_status");
            if (!alive) { data.phone = null; }
            else {
                const list = await invoke("kc_list_devices");
                const ok = (list || []).filter(d => d.reachable && d.paired);
                data.phone = { devices: ok.length, names: ok.map(d => d.name) };
            }
        }
    } catch (e) {
        if (kind !== "res") data[kind] = null;
    }
    requestRender();
}
const POLL = { res: 3000, sync: 10000, phone: 12000 };
// Widgets que solo tienen sentido con su herramienta activada.
const NEEDS_TOOL = { sync: "SyncManager", phone: "KdeConnect" };
const timers = {};
function syncPollers() {
    for (const kind of Object.keys(POLL)) {
        // "disk" vive de los mismos datos que "res": si está activo, el sondeo de recursos corre aunque "res" esté oculto.
        const own = cfg.on[kind] && !WIDGETS[kind].hideIn.includes(activeToolId);
        const off = NEEDS_TOOL[kind] && !bridge.tools().some(t => t.id === NEEDS_TOOL[kind]);
        if (off && data[kind]) { delete data[kind]; requestRender(); }
        const wanted = !off && (own || (kind === "res" && cfg.on.disk)) && !document.hidden;
        if (wanted && !timers[kind]) {
            pollOnce(kind);
            timers[kind] = setInterval(() => pollOnce(kind), POLL[kind]);
        } else if (!wanted && timers[kind]) {
            clearInterval(timers[kind]); delete timers[kind];
        }
    }
}
document.addEventListener("visibilitychange", () => { syncPollers(); if (!document.hidden) refreshClip(); });
setInterval(() => { if (cfg.on.clock && !document.hidden) requestRender(); }, 20000);
setInterval(() => { if (data.pomo) { if (data.pomo.end <= Date.now()) data.pomo = null; requestRender(); } }, 1000);

// ════════════════════════════════════════════════════════
//  PALETA DE COMANDOS (Ctrl+K)
// ════════════════════════════════════════════════════════
const pal = document.getElementById("palette");
const palInput = document.getElementById("palette-input");
const palList = document.getElementById("palette-list");
let palItems = [], palSel = 0;

function paletteEntries() {
    const toolEntries = bridge.tools().map(t => {
        const m = metaFor(t);
        return { group: "Herramientas", name: t.name, hint: t.description || "", color: m.color, glyph: glyphFor(t), run: () => bridge.select(t.id) };
    });
    const actions = [
        { group: "Acciones", name: "Expandir o contraer el riel", icon: "menu", run: () => document.getElementById("rail-toggle")?.click() },
        { group: "Acciones", name: "Personalizar la barra inferior", icon: "tune", run: () => { const b = bar.querySelector('[data-w="cust"]'); if (b) togglePopover("cust", b); } },
        { group: "Acciones", name: "Buscar actualizaciones", icon: "sync", run: () => bridge.checkUpdate() },
        { group: "Acciones", name: "Ver la bienvenida", icon: "info", run: () => window.AtelierWelcome?.open(bridge.tools?.() || []) },
    ];
    if (window.AtelierCrt?.home?.available()) actions.push({ group: "Acciones", name: "Inicio CRT", icon: "monitor", run: () => window.AtelierCrt.home.open() });
    return [...toolEntries, ...actions];
}
function renderPalette() {
    const q = palInput.value.trim().toLowerCase();
    // Se busca en lo que se ve, que puede estar traducido.
    const has = text => window.AtelierI18n.t(text || "").toLowerCase().includes(q);
    palItems = paletteEntries().filter(e => !q || has(e.name) || has(e.hint));
    palSel = Math.min(palSel, Math.max(0, palItems.length - 1));
    let last = "";
    palList.innerHTML = palItems.map((e, i) => {
        const head = e.group !== last ? `<div class="grp">${e.group}</div>` : "";
        last = e.group;
        const style = ` style="--c:${e.color || "var(--accent)"}"`;
        return `${head}<div class="r${i === palSel ? " on" : ""}" data-i="${i}"${style}>${e.glyph || ICONS[e.icon] || ""}<span>${esc(e.name)}</span></div>`;
    }).join("") || `<div class="grp">Sin resultados</div>`;
    palList.querySelector(".r.on")?.scrollIntoView({ block: "nearest" });
}
function openPalette() {
    closePopover();
    pal.classList.remove("hidden");
    palInput.value = "";
    palSel = 0;
    renderPalette();
    palInput.focus();
}
function closePalette() { pal.classList.add("hidden"); }
function runPalette(i) {
    const e = palItems[i];
    closePalette();
    if (e) e.run();
}
document.getElementById("palette-pill")?.addEventListener("click", openPalette);
palInput.addEventListener("input", () => { palSel = 0; renderPalette(); });
palInput.addEventListener("keydown", e => {
    if (e.key === "ArrowDown") { palSel = Math.min(palItems.length - 1, palSel + 1); renderPalette(); e.preventDefault(); }
    else if (e.key === "ArrowUp") { palSel = Math.max(0, palSel - 1); renderPalette(); e.preventDefault(); }
    else if (e.key === "Enter") { runPalette(palSel); e.preventDefault(); }
    else if (e.key === "Escape") { closePalette(); e.preventDefault(); }
});
palList.addEventListener("click", e => {
    const r = e.target.closest(".r");
    if (r) runPalette(Number(r.dataset.i));
});
pal.addEventListener("mousedown", e => { if (e.target === pal) closePalette(); });
document.addEventListener("keydown", e => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        pal.classList.contains("hidden") ? openPalette() : closePalette();
    }
});

// ════════════════════════════════════════════════════════
//  API PÚBLICA
// ════════════════════════════════════════════════════════
window.AtelierStatus = {
    // Una herramienta publica su estado: set("dl", {...}), set("pomo", {...}).
    set(key, value) { data[key] = value; requestRender(); },
    // Texto del widget de contexto de una herramienta (carpeta, zoom, palabras...).
    // "menu" es opcional: una función que devuelve { title, items: [{ label,
    // detail, icon, active, run }] } y hace clicable el widget.
    setContext(toolId, text, menu) {
        contextByTool[toolId] = text || "";
        if (menu) contextMenus[toolId] = menu; else delete contextMenus[toolId];
        requestRender();
    },
    // Cantidad de avisos pendientes (la publica el sistema de notificaciones).
    setNotifCount(n) { data.notifCount = n; requestRender(); },
    config: () => JSON.parse(JSON.stringify(cfg)),
    widgets: () => WIDGETS,
    presets: () => PRESETS,
    // Configuración usa estos tres para editar la barra desde su pantalla.
    update(mutator) { mutator(cfg); saveConfig(); requestRender(); syncPollers(); if (openPopover?.id === "cust") renderCustomizer(); },
    reset() { cfg = defaultConfig(); saveConfig(); requestRender(); syncPollers(); },
    applyPreset(k) { if (!PRESETS[k]) return; WIDGET_IDS.forEach(w => { cfg.on[w] = PRESETS[k].on.includes(w); }); cfg.preset = k; saveConfig(); requestRender(); syncPollers(); },
};

window.AtelierShell = {
    icons: ICONS,
    meta: metaFor,
    glyph: glyphFor,
    groupOrder: GROUP_ORDER,
    // main.js entrega aquí lo que la barra y la paleta necesitan de él.
    connect(b) { bridge = { ...bridge, ...b }; syncPollers(); requestRender(); },
    open: id => bridge.select?.(id),
    tools: () => bridge.tools(),
    toolChanged(tool) {
        activeToolId = tool ? tool.id : null;
        syncPollers();
        requestRender();
    },
    refresh() { syncPollers(); requestRender(); },
    isRailOpen: () => !sidebar.classList.contains("rail-mini"),
    setRail: applyRail,
};

requestRender();
syncPollers();
refreshClip();

})();
