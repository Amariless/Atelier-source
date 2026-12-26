// Las preferencias del nombre anterior ("alejo-tools-*") pasan a "atelier-*"
// antes de leerlas.
try {
    for (let i = localStorage.length - 1; i >= 0; i--) {
        const k = localStorage.key(i);
        if (!k || !k.startsWith("alejo-tools-")) continue;
        const nk = "atelier-" + k.slice("alejo-tools-".length);
        if (localStorage.getItem(nk) === null) localStorage.setItem(nk, localStorage.getItem(k));
        localStorage.removeItem(k);
    }
} catch (e) {}

const { invoke } = window.__TAURI__.core;
const { listen }  = window.__TAURI__.event;

let allTools   = [];        // incluye las desactivadas
let tools      = [];        // las que se muestran
let activeTool = null;
let _appVersion = "";

const toolList      = document.getElementById("tool-list");
const welcome       = document.getElementById("welcome");
const toolView      = document.getElementById("tool-view");
const toolInputArea = document.getElementById("tool-input-area");
const toolOutput    = document.getElementById("tool-output");

// ── Notificaciones globales ──
// Notificaciones globales (window.AtelierNotify): avisos breves de cualquier
// herramienta sin tenerla abierta.
(function () {
    const dot   = document.getElementById("global-notif-dot");
    const panel = document.getElementById("global-notif-panel");
    const list  = document.getElementById("global-notif-list");
    // El panel cuelga de <body>: ningún ancestro con filtro o transformación puede recortarlo.
    if (panel && panel.parentElement !== document.body) {
        document.body.appendChild(panel);
    }
    let seq = 0;
    const notifs = []; // { id, text, status: "pending"|"success"|"error", retry }
    let autoCloseTimer = null;

    function esc(s) {
        return (s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    }
    // El panel es "fixed" y se coloca aquí a partir del puntito, así que queda por encima de cualquier herramienta.
    function positionPanel() {
        if (!panel || !dot) return;
        const rect = dot.getBoundingClientRect();
        if (rect.width === 0) {
            // El punto está oculto (sin avisos): el panel sale de la esquina de la barra de título.
            panel.style.top  = "40px";
            panel.style.left = `${Math.max(8, window.innerWidth - 280)}px`;
            return;
        }
        panel.style.top  = `${rect.bottom + 10}px`;
        panel.style.left = `${Math.max(8, Math.min(rect.left - 8, window.innerWidth - 276))}px`;
    }
    function openPanelBriefly() {
        if (!panel) return;
        positionPanel();
        panel.classList.add("open");
        clearTimeout(autoCloseTimer);
        autoCloseTimer = setTimeout(() => panel.classList.remove("open"), 4000);
    }
    function render() {
        if (!list) return;
        list.innerHTML = notifs.length
            ? notifs.slice().reverse().map(n => `
                <div class="global-notif-item global-notif-item--${n.status}" data-id="${n.id}">
                  <span class="global-notif-icon">${window.AtelierIcons.svg(n.status === "pending" ? "clock" : n.status === "success" ? "check" : "x")}</span>
                  <span class="global-notif-text">${esc(n.text)}</span>
                  ${n.status === "error" && n.retry ? `<button type="button" class="global-notif-retry" data-id="${n.id}">Reintentar</button>` : ""}
                </div>`).join("")
            : `<div class="global-notif-empty">Sin notificaciones</div>`;
        list.querySelectorAll(".global-notif-retry").forEach(b => {
            b.addEventListener("click", () => {
                const n = notifs.find(x => String(x.id) === b.dataset.id);
                if (n && n.retry) n.retry();
            });
        });
        window.AtelierStatus?.setNotifCount(notifs.length);
        if (dot) {
            const hasAny = notifs.length > 0;
            dot.classList.toggle("hidden", !hasAny);
            dot.classList.toggle("has-pending", notifs.some(n => n.status === "pending"));
            dot.classList.toggle("has-error", notifs.some(n => n.status === "error"));
        }
    }

    window.AtelierNotify = {
        push(text) {
            const id = ++seq;
            notifs.push({ id, text, status: "pending", retry: null });
            if (notifs.length > 20) notifs.shift();
            render();
            openPanelBriefly();
            return id;
        },
        update(id, text, status, retry) {
            const n = notifs.find(x => x.id === id);
            if (!n) return;
            n.text = text;
            n.status = status || "success";
            n.retry = retry || null;
            render();
            openPanelBriefly();
        },
    };

    if (dot) dot.addEventListener("click", () => {
        if (!panel) return;
        positionPanel();
        panel.classList.toggle("open");
    });
    document.addEventListener("click", e => {
        if (panel && panel.classList.contains("open") && !e.target.closest("#global-notif-wrap")) {
            panel.classList.remove("open");
        }
    });
    render();
})();

// ════════════════════════════════════════════════════════
//  HERRAMIENTAS PERSISTENTES
// ════════════════════════════════════════════════════════
// Herramientas marcadas con "persistent": true en su tool.json (por ahora:
// descargarMusica, musicMetadataUpdater, Reloj) reciben un contenedor propio
// que NUNCA se destruye al cambiar de herramienta: solo se oculta. Su
// render() se ejecuta una única vez (la primera vez que se abren); cambiar
// de pestaña y volver simplemente muestra/oculta ese contenedor, así que
// cualquier descarga, escaneo o cronómetro en curso sigue vivo de fondo.
const persistentTools = {}; // id -> { el, initialized }

function getOrCreatePersistentContainer(tool) {
    let entry = persistentTools[tool.id];
    if (!entry) {
        const el = document.createElement("div");
        el.style.cssText = "flex:1;display:none;flex-direction:column;overflow:hidden;min-height:0;";
        toolView.appendChild(el);
        entry = { el, initialized: false, tool };
        persistentTools[tool.id] = entry;
    }
    return entry;
}

// Las herramientas persistentes solo se ocultan. onHide/onShow son opcionales:
// sirven para pausar sondeos sin cortar descargas ni sincronizaciones.
function hideAllPersistentContainersExcept(keepId) {
    Object.entries(persistentTools).forEach(([id, entry]) => {
        if (id === keepId) return;
        const wasVisible = entry.el.style.display !== "none";
        entry.el.style.display = "none";
        if (wasVisible && entry.initialized && entry.tool) {
            const r = getRenderer(entry.tool.input);
            if (r && r.onHide) { try { r.onHide(); } catch (e) { console.error(e); } }
        }
    });
}

// Con la ventana minimizada o en la bandeja la herramienta a la vista tampoco se
// ve: se avisa igual que al cambiar de herramienta.
document.addEventListener("visibilitychange", () => {
    if (!activeTool?.persistent || !persistentTools[activeTool.id]?.initialized) return;
    const r = getRenderer(activeTool.input);
    try { (document.hidden ? r?.onHide : r?.onShow)?.call(r); } catch (e) { console.error(e); }
});

// Monta (sin mostrar) una herramienta persistente aunque no se haya abierto:
// otra herramienta puede necesitar su API en window, o se está restaurando la
// sesión.
window.ensureToolMounted = async function ensureToolMounted(toolId) {
    const tool = tools.find(t => t.id === toolId);
    if (!tool || !tool.persistent) return false;
    const entry = getOrCreatePersistentContainer(tool);
    if (entry.initialized) return true;
    entry.initialized = true;
    await ensureAssets(tool);
    const renderer = getRenderer(tool.input);
    // render() reescribe el style del contenedor: hay que volver a ocultarlo
    // tanto al empezar como cuando termina su parte asíncrona.
    const hideIfInactive = () => {
        if (activeTool?.id !== tool.id) entry.el.style.display = "none";
    };
    const rendering = renderer.render(tool, entry.el, toolOutput);
    hideIfInactive();
    await rendering;
    if (activeTool?.id !== tool.id) {
        hideIfInactive();
        renderer.onHide?.();
    }
    saveSession();
    return true;
};

// Recuerda la pestaña elegida dentro de una herramienta y la vuelve a abrir.
window.AtelierTabs = {
    remember(key, tabs) {
        const storageKey = `atelier-tab-${key}`;
        const id = t => t.dataset.tab || t.dataset.mode;
        const list = [...tabs];
        list.forEach(t => t.addEventListener("click", () => {
            try { localStorage.setItem(storageKey, id(t)); } catch (_) { /* sin almacenamiento */ }
        }));
        if (localStorage.getItem("atelier-restore-session") === "0") return;
        const saved = localStorage.getItem(storageKey);
        list.find(t => id(t) === saved && !t.classList.contains("active"))?.click();
    },
};

// El pellizco del touchpad y Ctrl + rueda acercan toda la página en el webview:
// en una app de escritorio rompe el diseño y no hay cómo volver. Las herramientas
// que acercan algo (el visor de PDF, el lienzo) lo hacen con sus propios controles.
addEventListener("wheel", e => { if (e.ctrlKey) e.preventDefault(); }, { passive: false, capture: true });
for (const type of ["gesturestart", "gesturechange", "gestureend"]) addEventListener(type, e => e.preventDefault());

// ════════════════════════════════════════════════════════
//  SISTEMA DE RENDERERS
// ════════════════════════════════════════════════════════
const RENDERERS = {};
const registerRenderer = (type, r) => RENDERERS[type] = r;
const getRenderer      = (type)    => type?.startsWith("custom:") ? window.AtelierCustomTools.renderer : RENDERERS[type] || RENDERERS["none"];

window._toolCtx = {
    invoke, el, registerRenderer,
    get activeTool()    { return activeTool; },
    get toolOutput()    { return toolOutput; },
    get toolInputArea() { return toolInputArea; },
};

// Las herramientas registran su propio renderer desde su ui.js. Este es el
// de reserva para una herramienta sin ui.js: no muestra nada.
registerRenderer("none", { render() {} });

// ════════════════════════════════════════════════════════
//  CSS POR HERRAMIENTA
// ════════════════════════════════════════════════════════
// El style.css de cada herramienta se lee y se analiza una sola vez, al
// arrancar y en paralelo, en su propio <style>. Cambiar de herramienta solo
// activa su hoja y desactiva las demás: no hay nada que volver a leer ni a
// analizar al abrirla. Como el CSS de una herramienta no está acotado, las
// hojas inactivas se mantienen apagadas para que no se pisen entre sí.
const _toolStyles = new Map(); // tool.id -> Promise<HTMLStyleElement>

function loadToolStyle(tool) {
    if (!tool.has_style) return Promise.resolve(null);
    if (!_toolStyles.has(tool.id)) {
        _toolStyles.set(tool.id, (async () => {
            let css = "";
            try { css = await invoke("get_tool_style", { toolId: tool.id }); }
            catch (e) { console.error(`Error cargando el CSS de ${tool.id}:`, e); }
            const style = document.createElement("style");
            style.dataset.tool = tool.id;
            style.textContent = css || "";
            document.head.appendChild(style);
            style.sheet.disabled = tool.id !== activeTool?.id;
            return style;
        })());
    }
    return _toolStyles.get(tool.id);
}

async function activateToolStyle(tool) {
    await ensureAssets(tool);
    for (const [id, pending] of _toolStyles) (await pending).sheet.disabled = id !== tool.id;
}

// ════════════════════════════════════════════════════════
//  CARGA DINÁMICA DE ui.js
// ════════════════════════════════════════════════════════
const _loadedUiScripts = new Set();
const _loadingUi = new Map(); // tool.id -> Promise: dos aperturas seguidas no ejecutan el código dos veces

function loadToolUi(tool) {
    if (!tool.has_ui || _loadedUiScripts.has(tool.id)) return Promise.resolve();
    if (!_loadingUi.has(tool.id)) _loadingUi.set(tool.id, runToolUi(tool).finally(() => _loadingUi.delete(tool.id)));
    return _loadingUi.get(tool.id);
}

async function runToolUi(tool) {
    let code;
    try { code = await invoke("get_tool_ui", { toolId: tool.id }); }
    catch(e) { console.error(`Error invocando get_tool_ui para ${tool.id}:`, e); return; }
    if (!code || !code.trim()) return;
    try {
        const fn = new Function(
            "ctx","registerRenderer","getRenderer","invoke","el",
            "toolOutput","toolInputArea",
            code
        );
        // getRenderer permite que una herramienta delegue en otra ya registrada
        // (ver DescargarMusica/ui-shell.js).
        fn(window._toolCtx, registerRenderer, getRenderer, invoke, el,
           toolOutput, toolInputArea);
        _loadedUiScripts.add(tool.id);
    } catch(e) { console.error(`Error ejecutando ui.js de ${tool.id}:`, e); }
}

// ════════════════════════════════════════════════════════
//  CORE
// ════════════════════════════════════════════════════════
const isShown = (tool) => tool.enabled !== false;

// El código y el estilo de cada herramienta se leen y se analizan al abrirla
// por primera vez, no todos al arrancar: son más de un megabyte de JavaScript y
// 300 KB de CSS que en un equipo modesto retrasan la primera pantalla y se
// quedan en memoria aunque nunca se usen. Las propias del usuario leen su código
// cada vez que se abren.
function ensureAssets(tool) {
    return Promise.all([tool.custom ? null : loadToolUi(tool), loadToolStyle(tool)]);
}

// Equipos de dos núcleos o poca memoria: modo ligero. No se precargan las demás
// herramientas ni se vuelven a montar las que estaban abiertas en la sesión
// anterior; cada una se monta cuando se abre. Se puede forzar con
// localStorage "atelier-light" = "1" o "0".
const LIGHT = (() => {
    const forced = localStorage.getItem("atelier-light");
    if (forced === "1" || forced === "0") return forced === "1";
    return (navigator.hardwareConcurrency || 4) <= 2 || (navigator.deviceMemory || 8) <= 4;
})();
document.documentElement.dataset.light = LIGHT ? "1" : "0";

// En equipos con recursos, ya con la ventana a la vista, se van leyendo las demás
// en los ratos libres para que abrirlas sea inmediato.
function prefetchAssets() {
    if (LIGHT) return;
    const idle = window.requestIdleCallback || (f => setTimeout(f, 400));
    const queue = tools.filter(t => !t.custom && !(_loadedUiScripts.has(t.id) && _toolStyles.has(t.id)));
    const next = () => {
        const tool = queue.shift();
        if (!tool) return;
        ensureAssets(tool).catch(() => {}).finally(() => idle(next, { timeout: 4000 }));
    };
    idle(next, { timeout: 4000 });
}

// Tras crear, editar o activar herramientas, sin reiniciar. Una
// herramienta que ya estaba montada y se desactiva queda oculta.
window.AtelierReloadTools = async function () {
    const known = new Map(allTools.map(t => [t.id, t]));
    // Se conservan los objetos: lo que ya está montado guarda su referencia.
    allTools = (await invoke("list_tools")).map(t => Object.assign(known.get(t.id) || {}, t));
    tools = allTools.filter(isShown);
    // El CSS de las propias pudo cambiar: se vuelve a leer.
    for (const [id, pending] of [..._toolStyles]) {
        const tool = allTools.find(t => t.id === id);
        if (tool && !tool.custom) continue;
        _toolStyles.delete(id);
        (await pending)?.remove();
    }
    // Solo lo que ya se había leído, más la herramienta a la vista.
    await Promise.all(tools.filter(t => t.id === activeTool?.id || _loadedUiScripts.has(t.id) || _toolStyles.has(t.id)).map(ensureAssets));
    renderSidebar();
    window.AtelierShell.refresh();
    if (activeTool) await activateToolStyle(activeTool);
};

async function init() {
    window.AtelierIcons.hydrate();
    // La bandeja y los diálogos los dibuja Rust.
    invoke("set_ui_strings", { strings: window.AtelierI18n.strings }).catch(() => {});
    allTools = await invoke("list_tools");
    tools = allTools.filter(isShown);
    window.AtelierShell.connect({
        tools: () => tools,
        select: id => { const t = tools.find(x => x.id === id); if (t) selectTool(t); },
        checkUpdate: openUpdate,
        pendingUpdate: () => _pendingUpdate,
        version: () => _appVersion,
    });
    try { _appVersion = await window.__TAURI__.app.getVersion(); } catch (e) { _appVersion = ""; }
    window.AtelierShell.refresh();
    renderSidebar();

    // La bandeja pide abrir una herramienta concreta.
    await listen("tray-open-tool", e => {
        const toolId = e.payload;
        const tool = tools.find(t => t.id === toolId);
        if (tool) selectTool(tool);
    });

    await restoreSession();
    // Con un tema CRT se arranca en su inicio, salvo que toque la bienvenida.
    Promise.resolve(window.AtelierWelcome?.maybeShow(tools)).catch(() => {}).then(() => {
        if (!document.querySelector(".wl")) window.AtelierCrt?.home?.open();
    });
    prefetchAssets();
}

function renderSidebar() {
    toolList.innerHTML="";
    if(!tools.length){
        toolList.innerHTML=`<p style="padding:16px;color:var(--text-muted);font-size:.8rem;">Sin herramientas</p>`;
        return;
    }
    const shell = window.AtelierShell;
    const byGroup = new Map();
    tools.forEach(tool => {
        const g = shell.meta(tool).group;
        if (!byGroup.has(g)) byGroup.set(g, []);
        byGroup.get(g).push(tool);
    });
    const groups = [...byGroup.keys()].sort((a, b) => shell.groupOrder.indexOf(a) - shell.groupOrder.indexOf(b));
    groups.forEach((g, gi) => {
        if (g === "__fondo") {
            toolList.appendChild(el("div", { className: "rail-gap" }));
        } else {
            const sep = el("div", { className: gi === 0 ? "tool-group first" : "tool-group" });
            sep.dataset.label = g;
            toolList.appendChild(sep);
        }
        byGroup.get(g).forEach(tool => {
            // Tab alcanza cada herramienta y Enter o Espacio la abre.
            const meta = shell.meta(tool);
            const item = el("div", { className: "tool-item" }); item.dataset.id = tool.id;
            item.setAttribute("role", "button"); item.tabIndex = 0;
            item.style.setProperty("--tool-color", meta.color);
            item.classList.toggle("own-color", meta.ownColor);
            item.title = tool.name; item.dataset.tip = tool.name;
            item.innerHTML = `<span class="tool-item-icon">${shell.glyph(tool)}</span><span class="tool-item-name">${tool.name}</span>`;
            item.onclick = () => selectTool(tool);
            item.onkeydown = (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); selectTool(tool); } };
            toolList.appendChild(item);
        });
    });
    document.querySelectorAll(".tool-item").forEach(e => e.classList.toggle("active", e.dataset.id === activeTool?.id));
}

// Permite que Configuración refresque los íconos del riel sin reiniciar.
window.AtelierRefreshToolIcons = async function() {
    try {
        const fresh = await invoke("list_tools");
        const byId = new Map(fresh.map(t => [t.id, t]));
        tools.forEach(t => { t.look = byId.get(t.id)?.look; });
        renderSidebar();
        if (activeTool) {
            const cur = tools.find(t => t.id === activeTool.id);
            if (cur) { activeTool = cur; applyToolChrome(cur); }
        }
    } catch (e) { console.error("AtelierRefreshToolIcons:", e); }
};

async function selectTool(tool) {
    if(activeTool?.id===tool.id) return;

    if (activeTool && !activeTool.persistent) {
        const prev = getRenderer(activeTool.input);
        if(prev?.onLeave) prev.onLeave();
        await new Promise(r => setTimeout(r, 150));
    } else if (activeTool && activeTool.persistent) {
        // Solo se oculta: nunca se destruye ni se llama onLeave/kill_tool,
        // así descargas/escaneos/cronómetros en curso siguen vivos de fondo.
        hideAllPersistentContainersExcept(null);
    }

    activeTool=tool;
    document.querySelectorAll(".tool-item").forEach(e=>e.classList.toggle("active",e.dataset.id===tool.id));
    welcome.classList.add("hidden"); toolView.classList.remove("hidden");

    applyToolChrome(tool);
    await activateToolStyle(tool);

    hideAllPersistentContainersExcept(tool.persistent ? tool.id : null);

    if (tool.persistent) {
        toolInputArea.style.display = "none";
        toolOutput.style.display = "none";
        const entry = getOrCreatePersistentContainer(tool);
        entry.el.style.display = "flex";
        if (!entry.initialized) {
            entry.initialized = true;
            getRenderer(tool.input).render(tool, entry.el, toolOutput);
        } else {
            // Ya estaba montada -- se está volviendo a mostrar después de
            // haber estado oculta (ver onHide/onShow en
            // hideAllPersistentContainersExcept más arriba).
            const r = getRenderer(tool.input);
            if (r && r.onShow) { try { r.onShow(); } catch (e) { console.error(e); } }
        }
    } else {
        toolInputArea.style.display = "";
        toolOutput.style.display = "";
        toolOutput.innerHTML=""; toolInputArea.innerHTML="";
        // La herramienta anterior pudo dejar estilos propios en las dos áreas.
        toolInputArea.style.cssText=""; toolOutput.style.cssText="";
        getRenderer(tool.input).render(tool, toolInputArea, toolOutput);
    }
    updateTabsHideBtnVisibility();
    saveSession();
    window.AtelierFx?.enter();
}

function isLight(hex) {
    const [r, g, b] = [1, 3, 5].map(i => {
        const c = parseInt(hex.slice(i, i + 2), 16) / 255;
        return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.19;
}

// La barra de título muestra el nombre de la herramienta una sola vez; el
// color de la herramienta tiñe el riel, la línea superior y los acentos.
function applyToolChrome(tool) {
    const meta = window.AtelierShell.meta(tool);
    const root = document.documentElement;
    root.style.setProperty("--tool-color", meta.color);
    // Un color elegido por el usuario manda en cualquier tema; el texto que va
    // encima se elige según su luminosidad.
    root.classList.toggle("own-tool-color", meta.ownColor);
    root.style.setProperty("--tool-color-fg", isLight(meta.color) ? "#0c0f14" : "#ffffff");
    const title = document.getElementById("titlebar-title");
    if (title) title.textContent = tool.name;
    const badge = document.getElementById("tb-badge");
    if (badge) {
        badge.style.setProperty("--tool-color", meta.color);
        badge.classList.toggle("own-color", meta.ownColor);
        badge.innerHTML = window.AtelierShell.glyph(tool);
    }
    document.title = `${tool.name} · Atelier`;
    window.AtelierShell.toolChanged(tool);
}

// Sesión: herramienta activa y herramientas persistentes ya abiertas. Se
// guarda en cada cambio y se repone al arrancar (ver restoreSession).
const SESSION_KEY = "atelier-session";

function saveSession() {
    try {
        const open = Object.entries(persistentTools)
            .filter(([, e]) => e.initialized)
            .map(([id]) => id);
        localStorage.setItem(SESSION_KEY, JSON.stringify({ active: activeTool?.id ?? null, open }));
    } catch (e) { /* sin almacenamiento: no se restaura nada */ }
}

async function restoreSession() {
    if (localStorage.getItem("atelier-restore-session") === "0") return;
    let session;
    try { session = JSON.parse(localStorage.getItem(SESSION_KEY) || "null"); } catch (e) { return; }
    if (!session) return;
    // Primero la que estaba a la vista; el resto se monta detrás.
    const active = tools.find(t => t.id === session.active);
    if (active) await selectTool(active);
    // En modo ligero las demás se montan cuando se abren.
    const others = LIGHT ? [] : (session.open || []).filter(id => id !== session.active);
    await Promise.all(others.map(id => window.ensureToolMounted(id)
        .catch(e => console.error(`No se pudo reabrir ${id}:`, e))));
    saveSession();
}

// El botón de plegar las pestañas solo tiene sentido mientras Preproducción
// (la única herramienta con una tira de pestañas propia) está a la vista.
function updateTabsHideBtnVisibility() {
    const tabsRoot = document.getElementById("gdd-tabs-root");
    document.getElementById("tabs-hide-btn")?.classList.toggle("hidden", !(tabsRoot && tabsRoot.getClientRects().length));
}
document.getElementById("tabs-hide-btn")?.addEventListener("click", () => {
    const tabsRoot = document.getElementById("gdd-tabs-root");
    if (!tabsRoot) return;
    tabsRoot.classList.toggle("tabs-collapsed");
    try { localStorage.setItem("alejo-gdd-tabs-collapsed", tabsRoot.classList.contains("tabs-collapsed") ? "1" : "0"); } catch (e) {}
});


// ── Helpers ────────────────────────────────────────────
function el(tag,props={}){ const e=document.createElement(tag); Object.assign(e,props); return e; }

// ── Autocompletado desactivado ──
// Autocompletado: el webview ignora autocomplete="off"; se usa "new-password" y
// un name aleatorio en cada input que aparezca en el DOM.
function _disableAutocomplete(root) {
    const scope = root && root.querySelectorAll ? root : document;
    scope.querySelectorAll('input:not([type="checkbox"]):not([type="radio"]):not([type="range"]):not([type="color"])').forEach(inp => {
        if (inp.getAttribute("autocomplete") !== "new-password") {
            inp.setAttribute("autocomplete", "new-password");
        }
        // Las herramientas propias conservan sus "name": su código puede usarlos.
        if (!inp.dataset.mdNoAutofill && !inp.closest(".ct-root")) {
            inp.setAttribute("name", `f_${Math.random().toString(36).slice(2)}`);
            inp.dataset.mdNoAutofill = "1";
        }
    });
}
_disableAutocomplete(document);
new MutationObserver(mutations => {
    for (const m of mutations) {
        m.addedNodes.forEach(node => {
            if (node.nodeType !== 1) return; // solo elementos
            if (node.tagName === "INPUT") _disableAutocomplete(node.parentNode);
            else if (node.querySelectorAll) _disableAutocomplete(node);
        });
    }
}).observe(document.documentElement, { childList: true, subtree: true });

// ── Menú contextual nativo desactivado ──
// Sin menú contextual del webview (Actualizar, Inspeccionar...).
document.addEventListener("contextmenu", e => e.preventDefault());

// ── Teclas de navegador ──
// F5 recarga y F12 abre el inspector solo en compilaciones de desarrollo (dev_key). Lo demás que
// WebView2 trae de fábrica (recargar, imprimir, buscar en la página, cursor de texto) no hace nada.
document.addEventListener("keydown", e => {
    const ctrl = e.ctrlKey && ["r", "p", "f", "g"].includes(e.key.toLowerCase());
    if (ctrl || e.key === "F3" || e.key === "F7") {
        e.preventDefault();
    } else if (e.key === "F5" || e.key === "F12") {
        e.preventDefault();
        invoke("dev_key", { key: e.key }).catch(() => {});
    } else if (e.key === "F11") {
        // Pantalla completa propia (ver toggle_fullscreen en lib.rs).
        e.preventDefault();
        invoke("toggle_fullscreen").then(applyFullscreenVisual).catch(() => {});
    } else if (e.key === "Escape" && _isFullscreen) {
        // Escape también sale de pantalla completa (sin detener la propagación).
        invoke("toggle_fullscreen").then(applyFullscreenVisual).catch(() => {});
    }
});

// Sin decoraciones nativas, en pantalla completa también hay que ocultar la
// barra de título.
let _isFullscreen = false;
function applyFullscreenVisual(isFullscreen) {
    _isFullscreen = !!isFullscreen;
    document.body.classList.toggle("fs-active", _isFullscreen);
    updateWindowCorners();
}

// Ventana emergente de la app: texto, un comando para copiar y acciones.
// La usan también las herramientas (window.AtelierDialog).
//  - commandSummary: el comando queda plegado bajo ese rótulo.
//  - focusClose: para ventanas que aparecen solas, así una tecla que ya iba
//    en camino no dispara la acción principal.
// Cada acción recibe (botón, ventana); open() devuelve la misma ventana.
window.AtelierDialog = {
    open({ title, text = [], command = null, commandSummary = null, actions = [], closeLabel = "Cerrar", focusClose = false }) {
        document.querySelector(".app-dialog-overlay")?.remove();
        const node = (tag, className, content) => Object.assign(document.createElement(tag), { className, textContent: content || "" });
        const overlay = node("div", "app-dialog-overlay");
        const box = node("div", "app-dialog");
        box.setAttribute("role", "dialog");
        box.setAttribute("aria-modal", "true");
        const heading = node("h3", "", title);
        heading.id = "app-dialog-title";
        box.setAttribute("aria-labelledby", heading.id);
        box.append(heading, ...text.filter(Boolean).map(t => node("p", "", t)));

        const onKey = e => { if (e.key === "Escape") close(); };
        const close = () => { overlay.remove(); document.removeEventListener("keydown", onKey); };
        const row = node("div", "app-dialog-row");
        const handle = { close };
        const button = (parent, label, primary, run) => {
            const b = node("button", primary ? "ui-btn pri" : "ui-btn", label);
            b.type = "button";
            b.onclick = () => run(b, handle);
            parent.append(b);
            return b;
        };
        const copy = async b => {
            try { await window.AtelierClipboard.writeText(command); b.textContent = "Copiado"; }
            catch (_) { b.textContent = "Selecciona y copia el texto"; }
        };

        let details = null;
        if (command && commandSummary) {
            details = node("details", "app-dialog-more");
            details.append(node("summary", "", commandSummary), node("code", "", command));
            button(details, "Copiar comando", false, copy);
            box.append(details);
        } else if (command) {
            box.append(node("code", "", command));
        }

        const status = node("p", "app-dialog-status");
        status.setAttribute("role", "status");
        const bar = node("progress", "");
        bar.max = 100;
        status.hidden = bar.hidden = true;
        box.append(status, bar);

        handle.closeButton = button(row, closeLabel, false, close);
        actions.forEach(a => button(row, a.label, a.primary, a.run));
        if (command && !commandSummary) button(row, "Copiar comando", !actions.some(a => a.primary), copy);
        // percent: null = en curso sin porcentaje; undefined = sin barra.
        handle.status = (message, percent) => {
            status.textContent = message;
            status.hidden = false;
            bar.hidden = percent === undefined;
            if (percent == null) bar.removeAttribute("value"); else bar.value = percent;
        };
        handle.showCommand = () => { if (details) details.open = true; };

        box.append(row);
        overlay.append(box);
        overlay.onclick = e => { if (e.target === overlay) close(); };
        document.addEventListener("keydown", onKey);
        document.body.append(overlay);
        ((!focusClose && row.querySelector(".pri")) || handle.closeButton).focus();
        return handle;
    },
};

const UPDATE_ICON_REFRESH = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" width="15" height="15"><path d="M21 12a9 9 0 1 1-3-6.7"/><path d="M21 3v6h-6"/></svg>';
const UPDATE_ICON_SPIN    = '<svg class="spin" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" width="15" height="15"><path d="M21 12a9 9 0 1 1-3-6.7"/><path d="M21 3v6h-6"/></svg>';
const UPDATE_ICON_CHECK   = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="15" height="15"><path d="M20 6 9 17l-5-5"/></svg>';
const UPDATE_ICON_ERROR   = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="15" height="15"><path d="M18 6 6 18M6 6l12 12"/></svg>';

// Busca la última release publicada y la compara con la versión de esta
// build. `manual` = el usuario apretó el botón (avisa el resultado); el
// chequeo de fondo solo abre la ventana la primera vez que ve cada versión.
const _updateBtn = document.getElementById("update-btn");
let _pendingUpdate = null;
let _announcedVersion = null;
function _resetUpdateBtn() {
    if (!_updateBtn) return;
    _updateBtn.innerHTML = UPDATE_ICON_REFRESH;
    // El botón solo aparece cuando hay una versión nueva; la búsqueda manual
    // vive en la paleta, en la barra inferior y en Configuración.
    _updateBtn.classList.toggle("hidden", !_pendingUpdate);
    _updateBtn.classList.toggle("has-update", !!_pendingUpdate);
    window.AtelierShell?.refresh();
    _updateBtn.title = _pendingUpdate ? `Actualización disponible: ${_pendingUpdate.version}` : "Buscar actualizaciones";
    _updateBtn.disabled = false;
}
// Aviso de versión nueva: instalar desde la app si la instalación puede
// reemplazarse sola; el comando de terminal queda como alternativa.
function _showUpdate(info, automatic = false) {
    _announcedVersion = info.version;
    const title = `Atelier ${info.version} disponible`;
    if (info.from_package) {
        window.AtelierDialog.open({
            title,
            text: [
                [`Tienes la ${info.current}.`, info.notes].filter(Boolean).join(" "),
                "Esta copia se instaló con un paquete. Descarga el nuevo de la página de versiones e instálalo.",
            ],
            closeLabel: "Más tarde",
            focusClose: automatic,
            actions: [{ label: "Abrir la página", primary: true, run: () => invoke("open_url", { url: "https://github.com/Amariless/Atelier/releases/latest" }).catch(e => { const id = window.AtelierNotify?.push(""); window.AtelierNotify?.update(id, String(e), "error"); }) }],
        });
        return;
    }
    const self = info.can_install;
    window.AtelierDialog.open({
        title,
        text: [
            [`Tienes la ${info.current}.`, info.notes].filter(Boolean).join(" "),
            self ? "Se descarga, se instala y la app se reinicia sola."
                : `Pega este comando en ${info.terminal} para actualizar. Al terminar, abre Atelier de nuevo si no se reabre sola.`,
        ],
        command: info.command,
        commandSummary: self ? `Actualizar desde ${info.terminal}` : null,
        closeLabel: "Más tarde",
        focusClose: automatic,
        actions: self ? [{ label: "Actualizar ahora", primary: true, run: _installUpdate }] : [],
    });
}
async function _installUpdate(button, dialog) {
    button.disabled = true;
    // Cerrar la ventana no detiene la descarga.
    dialog.closeButton.textContent = "Ocultar";
    dialog.status("Descargando…", null);
    _updateBtn.disabled = true;
    _updateBtn.innerHTML = UPDATE_ICON_SPIN;
    _updateBtn.title = "Descargando…";
    const unlisten = await listen("update-progress", e => {
        const pct = e.payload;
        const message = pct == null ? "Descargando…" : pct >= 100 ? "Instalando…" : `Descargando… ${pct}%`;
        _updateBtn.title = message;
        dialog.status(message, pct >= 100 ? null : pct);
    });
    try {
        await invoke("install_update");
    } catch (e) {
        unlisten();
        // La firma falla si la descarga llegó alterada o incompleta: no se toca la instalación actual.
        const bad = /signature/i.test(String(e));
        dialog.status(bad
            ? "La firma de la descarga no es válida, así que no se instaló nada. Tu versión actual sigue intacta."
            : `No se pudo actualizar: ${e}`);
        dialog.showCommand();
        dialog.closeButton.textContent = "Cerrar";
        button.textContent = "Reintentar";
        button.disabled = false;
        _resetUpdateBtn();
    }
}
async function checkForUpdate(manual) {
    if (!_updateBtn || _updateBtn.disabled) return;
    let nid = null;
    if (manual) {
        _updateBtn.disabled = true; _updateBtn.innerHTML = UPDATE_ICON_SPIN; _updateBtn.title = "Buscando...";
        nid = window.AtelierNotify?.push("Buscando actualizaciones…");
    }
    try {
        const info = await invoke("check_update");
        _pendingUpdate = info.available ? info : null;
        if (info.available && manual) {
            window.AtelierNotify?.update(nid, `Versión ${info.version} disponible`, "success");
            _resetUpdateBtn();
            _showUpdate(info);
        } else if (manual) {
            window.AtelierNotify?.update(nid, `Atelier ya está al día (versión ${info.current})`, "success");
            _updateBtn.innerHTML = UPDATE_ICON_CHECK;
            _updateBtn.title = `Ya está al día (versión ${info.current})`;
            setTimeout(_resetUpdateBtn, 2500);
        } else {
            _resetUpdateBtn();
            // La ventana no pisa otra que esté abierta: queda para el
            // siguiente chequeo.
            const busy = document.querySelector(".app-dialog-overlay, dialog[open]");
            if (info.available && info.version !== _announcedVersion && !busy) _showUpdate(info, true);
        }
    } catch (e) {
        if (manual) {
            window.AtelierNotify?.update(nid, "No se pudo buscar actualizaciones: " + e, "error");
            _updateBtn.innerHTML = UPDATE_ICON_ERROR;
            _updateBtn.title = "No se pudo buscar actualizaciones: " + e;
            setTimeout(_resetUpdateBtn, 4000);
        } else {
            _resetUpdateBtn();
        }
    }
}
// Con una versión ya encontrada se muestra directamente; si no, se busca.
function openUpdate() {
    if (_pendingUpdate && !_updateBtn?.disabled) _showUpdate(_pendingUpdate);
    else checkForUpdate(true);
}
_updateBtn?.addEventListener("click", openUpdate);
window.AtelierUpdate = { check: openUpdate, pending: () => _pendingUpdate };
setTimeout(() => checkForUpdate(false), 8000);
setInterval(() => checkForUpdate(false), 6 * 60 * 60 * 1000);

// ── Esquinas de la ventana ─────────────────────────────
// Maximizada o en pantalla completa la ventana llega hasta los bordes del
// monitor y va con esquinas rectas.
if (navigator.userAgent.includes("Windows")) document.documentElement.dataset.os = "windows";
else if (navigator.userAgent.includes("Linux")) document.documentElement.dataset.os = "linux";
// Ventana creada sin transparencia (ver lib.rs): sin esquinas que recortar.
if (window.__ATELIER_OPAQUE__) document.documentElement.dataset.opaque = "1";
let _cornerTimer = null;
function updateWindowCorners() {
    clearTimeout(_cornerTimer);
    _cornerTimer = setTimeout(async () => {
        // En Windows la pantalla completa es propia y el sistema no la reporta.
        let full = _isFullscreen;
        try { full = full || await invoke("window_fills_screen"); } catch (e) {}
        document.documentElement.dataset.window = full ? "full" : "";
    }, 80);
}
window.addEventListener("resize", updateWindowCorners);
updateWindowCorners();

// ── Titlebar ───────────────────────────────────────────
document.getElementById("tb-min")?.addEventListener("click", () => invoke("minimize_window"));
document.getElementById("tb-max")?.addEventListener("click", () => invoke("maximize_window"));
document.getElementById("tb-close")?.addEventListener("click", () => invoke("close_window"));

document.getElementById("titlebar")?.addEventListener("mousedown", e => {
    if (e.target.closest("#titlebar-btns, #tb-actions, #rail-toggle, .tb-nodrag")) return;
    if (e.button !== 0) return;
    invoke("start_dragging");
});

document.querySelectorAll("#app-resize-zones .rz").forEach(zone => {
    zone.addEventListener("mousedown", e => {
        if (e.button !== 0) return;
        invoke("start_resizing", { direction: zone.dataset.dir });
    });
});

// Rueda del mouse sobre los sliders (el motor no lo hace solo). La clase
// "no-wheel-scroll" lo desactiva.
document.addEventListener("wheel", e => {
    const el = e.target.closest('input[type="range"]');
    if (!el || el.disabled || el.classList.contains("no-wheel-scroll")) return;
    e.preventDefault();
    const min = parseFloat(el.min) || 0;
    const max = parseFloat(el.max) || 100;
    const step = parseFloat(el.step) || 1;
    const dir = e.deltaY < 0 ? 1 : -1; // rueda hacia arriba = subir el valor
    const next = Math.min(max, Math.max(min, (parseFloat(el.value) || 0) + dir * step));
    if (next === parseFloat(el.value)) return;
    el.value = String(next);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
}, { passive: false });

window.addEventListener("DOMContentLoaded", init);