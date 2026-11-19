// Migración única desde el nombre anterior (Alejo Tools): las preferencias
// guardadas como "alejo-tools-*" pasan a "atelier-*" antes de leerlas.
try {
    for (let i = localStorage.length - 1; i >= 0; i--) {
        const k = localStorage.key(i);
        if (!k || !k.startsWith("alejo-tools-")) continue;
        const nk = "atelier-" + k.slice("alejo-tools-".length);
        if (localStorage.getItem(nk) === null) localStorage.setItem(nk, localStorage.getItem(k));
        localStorage.removeItem(k);
    }
} catch (e) {}

const { invoke, convertFileSrc } = window.__TAURI__.core;
const { listen }  = window.__TAURI__.event;

let tools      = [];
let activeTool = null;
let _appVersion = "";

const toolList      = document.getElementById("tool-list");
const welcome       = document.getElementById("welcome");
const toolView      = document.getElementById("tool-view");
const toolInputArea = document.getElementById("tool-input-area");
const toolOutput    = document.getElementById("tool-output");

// ════════════════════════════════════════════════════════
//  NOTIFICACIONES GLOBALES (junto al título "tools" del sidebar)
// ════════════════════════════════════════════════════════
// NUEVO: pensado para avisos breves de cualquier herramienta sin tener que
// tenerla abierta para verlos -- por ahora lo usa el Explorador de
// Canciones para las descargas que dispara (ver window.AlejoNotify).
// Vive aquí (no en el CSS/DOM de una herramienta puntual) porque el
// indicador tiene que verse sin importar qué herramienta esté activa, y
// styleOverride se pisa por completo cada vez que se cambia de
// herramienta (ver selectTool) -- el CSS de esto va en styles.css, que
// nunca se reemplaza.
(function () {
    const dot   = document.getElementById("global-notif-dot");
    const panel = document.getElementById("global-notif-panel");
    const list  = document.getElementById("global-notif-list");
    // FIX DE VERDAD: "position: fixed" solo escapa de verdad al viewport si
    // NINGÚN ancestro tiene filter/backdrop-filter/transform/will-change/
    // contain -- varios skins le ponen backdrop-filter a #app o #sidebar
    // (windows7, leopard, macos-modern) para el efecto de vidrio esmerilado,
    // lo que "atrapa" cualquier position:fixed adentro sin importar el
    // z-index. Sacar el panel del DOM de la sidebar y colgarlo directo de
    // <body> lo deja fuera del alcance de cualquier skin, actual o futuro.
    if (panel && panel.parentElement !== document.body) {
        document.body.appendChild(panel);
    }
    let seq = 0;
    const notifs = []; // { id, text, status: "pending"|"success"|"error", retry }
    let autoCloseTimer = null;

    function esc(s) {
        return (s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    }
    // FIX: el panel es hijo de #sidebar-header -- si se lo posiciona con
    // "position: absolute" queda atrapado en el stacking context de la
    // sidebar, y cualquier contenido de la herramienta activa con su
    // propio z-index/position (dropdowns, menús, etc.) termina tapándolo.
    // Con "position: fixed" respecto a toda la ventana, calculando aquí su
    // ubicación a partir del puntito, siempre queda por encima de todo.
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
                  <span class="global-notif-icon">${n.status === "pending" ? "⏳" : n.status === "success" ? "✓" : "✕"}</span>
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

    window.AlejoNotify = {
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

// NUEVO (pedido del usuario -- "cuando la herramienta no está abierta
// quiero que se apaguen/suspendan los procesos en segundo plano que
// pueden consumir recursos innecesariamente"): "persistente" siempre
// significó "nunca se destruye, solo se oculta" -- pero nada le avisaba
// a la herramienta oculta que dejó de estar a la vista, así que sus
// setInterval (Sistema sondeando CPU/procesos/GPU cada pocos segundos,
// por ejemplo) seguían corriendo igual de seguido estuviera visible o no.
// onHide/onShow son opcionales -- una herramienta que no los define (Sync,
// Reloj, KDE Connect) sigue funcionando exactamente igual que antes, con
// todo corriendo de fondo sin importar la pestaña activa (a propósito:
// una descarga o una sincronización en curso SÍ tiene que seguir estén
// mirándola o no). Sistema es la única que hoy define estos dos -- ver
// registerRenderer("sistema", ...) en su ui.js.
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

// NUEVO: monta (sin mostrar) una herramienta persistente aunque el usuario
// nunca la haya abierto en esta sesión: para que otra herramienta pueda
// usar su API pública en window (ver window.AlejoDownloaderAPI en
// DescargarMusica/ui.js) desde el arranque. Sin esto, render() de esa
// herramienta nunca corre hasta que el usuario le hace clic en la barra
// lateral, así que su estado/DOM no existiría todavía.
window.ensureToolMounted = async function ensureToolMounted(toolId) {
    const tool = tools.find(t => t.id === toolId);
    if (!tool || !tool.persistent) return false;
    const entry = getOrCreatePersistentContainer(tool);
    if (!entry.initialized) {
        entry.initialized = true;
        getRenderer(tool.input).render(tool, entry.el, toolOutput);
        // FIX: render() de la herramienta pisa TODO el style.cssText de su
        // contenedor para armar su propio layout (ej. "display:flex;..."),
        // lo que sin querer también borra el "display:none" que lo
        // mantenía oculto -- si esta herramienta no es la que está
        // activa, hay que volver a ocultarla después de que termine de
        // armar su DOM. Esto era la causa real de que se viera un pedazo
        // de otra herramienta "flotando" sin estilos dentro de la que sí
        // estaba abierta.
        if (activeTool?.id !== tool.id) {
            entry.el.style.display = "none";
        }
    }
    return true;
};

// ════════════════════════════════════════════════════════
//  SISTEMA DE RENDERERS
// ════════════════════════════════════════════════════════
const RENDERERS = {};
const registerRenderer = (type, r) => RENDERERS[type] = r;
const getRenderer      = (type)    => RENDERERS[type] || RENDERERS["none"];

window._toolCtx = {
    invoke, el, lbl, registerRenderer,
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
    await loadToolStyle(tool);
    for (const [id, pending] of _toolStyles) (await pending).sheet.disabled = id !== tool.id;
}

// ════════════════════════════════════════════════════════
//  CARGA DINÁMICA DE ui.js
// ════════════════════════════════════════════════════════
const _loadedUiScripts = new Set();

async function loadToolUi(tool) {
    if (!tool.has_ui) return;
    if (_loadedUiScripts.has(tool.id)) return;
    let code;
    try { code = await invoke("get_tool_ui", { toolId: tool.id }); }
    catch(e) { console.error(`Error invocando get_tool_ui para ${tool.id}:`, e); return; }
    if (!code || !code.trim()) return;
    try {
        const fn = new Function(
            "ctx","registerRenderer","getRenderer","invoke","el","lbl",
            "toolOutput","toolInputArea",
            code
        );
        // NUEVO (general #1, fusión Audio Downloader + Explorador de
        // Canciones): getRenderer se agrega aquí para que un tool.js pueda
        // delegarle su render() a OTRO renderer ya registrado (ver
        // DescargarMusica/ui-shell.js) -- antes solo se exponía
        // registerRenderer (para dar de alta el propio), nunca el getter.
        fn(window._toolCtx, registerRenderer, getRenderer, invoke, el, lbl,
           toolOutput, toolInputArea);
        _loadedUiScripts.add(tool.id);
    } catch(e) { console.error(`Error ejecutando ui.js de ${tool.id}:`, e); }
}

// ════════════════════════════════════════════════════════
//  CORE
// ════════════════════════════════════════════════════════
async function init() {
    tools = await invoke("list_tools");
    // NUEVO (general #3): ícono propio subido por el usuario (ver
    // set_tool_icon/remove_tool_icon en lib.rs, y el panel "Apariencia" de
    // Configuración) -- list_tools ya manda la ruta absoluta en
    // custom_icon; aquí se convierte a una URL que el <img> pueda cargar.
    // icon_image es lo que renderSidebar()/selectTool() ya esperaban leer.
    tools.forEach(t => { t.icon_image = t.custom_icon ? convertFileSrc(t.custom_icon) : null; });
    // El CSS de cada herramienta se precarga EN PARALELO con su ui.js (no
    // uno después del otro) -- ver loadToolStyle más arriba para el
    // porqué completo.
    await Promise.all([
        ...tools.filter(t => t.has_ui).map(loadToolUi),
        ...tools.filter(t => t.has_style).map(loadToolStyle),
    ]);
    window.AtelierShell.connect({
        tools: () => tools,
        select: id => { const t = tools.find(x => x.id === id); if (t) selectTool(t); },
        checkUpdate: () => (_pendingUpdate && !_pendingUpdate.can_install ? _showUpdateCommand(_pendingUpdate) : checkForUpdate(true)),
        pendingUpdate: () => _pendingUpdate,
        version: () => _appVersion,
    });
    try { _appVersion = await window.__TAURI__.app.getVersion(); } catch (e) { _appVersion = ""; }
    window.AtelierShell.refresh();
    renderSidebar();

    // NUEVO (ícono de bandeja): cuando la app volvió desde la bandeja
    // (clic en el ícono o "Abrir" del menú), el lado Rust manda esto con
    // el id de la herramienta que conviene mostrar (Sync si estaba
    // sincronizando, Reloj si lo único activo era el temporizador -- ver
    // tray.rs). Sin este listener la ventana volvía a aparecer donde sea
    // que haya quedado, sin saltar a lo que en realidad importa ahora.
    await listen("tray-open-tool", e => {
        const toolId = e.payload;
        const tool = tools.find(t => t.id === toolId);
        if (tool) selectTool(tool);
    });

    await restoreSession();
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
            item.title = tool.name; item.dataset.tip = tool.name;
            const iconHtml = tool.icon_image
                ? `<img class="tool-item-icon-img" src="${tool.icon_image}" alt="">`
                : `<span class="tool-item-icon">${shell.icons[meta.icon] || tool.icon}</span>`;
            item.innerHTML = `${iconHtml}<span class="tool-item-name">${tool.name}</span>`;
            item.onclick = () => selectTool(tool);
            item.onkeydown = (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); selectTool(tool); } };
            toolList.appendChild(item);
        });
    });
    document.querySelectorAll(".tool-item").forEach(e => e.classList.toggle("active", e.dataset.id === activeTool?.id));
}

// NUEVO (general #3): Configuración cambia el ícono de una herramienta
// desde su propia pestaña ("Apariencia") -- como esa herramienta corre en
// un contexto separado y `tools` aquí solo se cargó una vez al arrancar,
// necesita un gancho para avisarle a esta vista que se actualizó algo.
window.AlejoRefreshToolIcons = async function() {
    try {
        const fresh = await invoke("list_tools");
        const byId = new Map(fresh.map(t => [t.id, t]));
        tools.forEach(t => {
            const f = byId.get(t.id);
            t.custom_icon = f ? f.custom_icon : null;
            t.icon_image = t.custom_icon ? convertFileSrc(t.custom_icon) : null;
        });
        renderSidebar();
        if (activeTool) {
            const cur = tools.find(t => t.id === activeTool.id);
            if (cur) { activeTool = cur; applyToolChrome(cur); }
        }
    } catch (e) { console.error("AlejoRefreshToolIcons:", e); }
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
        const entry = persistentTools[activeTool.id];
        if (entry) entry.el.style.display = "none";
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
        toolInputArea.style.cssText="";
        getRenderer(tool.input).render(tool, toolInputArea, toolOutput);
    }
    updateTabsHideBtnVisibility();
    saveSession();
}

// La barra de título muestra el nombre de la herramienta una sola vez; el
// color de la herramienta tiñe el riel, la línea superior y los acentos.
function applyToolChrome(tool) {
    const meta = window.AtelierShell.meta(tool);
    document.documentElement.style.setProperty("--tool-color", meta.color);
    const title = document.getElementById("titlebar-title");
    if (title) title.textContent = tool.name;
    const badge = document.getElementById("tb-badge");
    if (badge) {
        badge.style.setProperty("--tool-color", meta.color);
        badge.innerHTML = tool.icon_image
            ? `<img src="${tool.icon_image}" alt="">`
            : (window.AtelierShell.icons[meta.icon] || "");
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
    for (const id of session.open || []) {
        if (id !== session.active) await window.ensureToolMounted(id).catch(() => {});
    }
    const tool = tools.find(t => t.id === session.active);
    if (tool) await selectTool(tool);
    else saveSession();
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
function lbl(text){ return el("div",{className:"input-label",textContent:text}); }
function _fmt(s){ const m=Math.floor(Math.abs(s)/60),sec=Math.abs(s)%60; return`${String(m).padStart(2,"0")}:${String(sec).padStart(2,"0")}`; }

// ── Autocompletado deshabilitado globalmente ────────────
// El webview recuerda lo último escrito en cada <input> y lo sugiere en un
// dropdown nativo al volver a hacer clic. Como cada herramienta inyecta sus
// propios inputs de forma dinámica (ver loadToolUi / persistentTools), un
// autocomplete="off" puesto una sola vez al cargar el documento no alcanza
// para los inputs que aparecen después: hace falta aplicarlo también a
// cualquier input nuevo que se agregue al DOM en cualquier momento, sin que
// cada herramienta tenga que acordarse de ponerlo por su cuenta.
//
// FIX: autocomplete="off" no basta: Chromium/WebView2 lo ignoran a
// propósito para inputs que su heurística interna cree que son de
// nombre/dirección/búsqueda, y siguen mostrando el dropdown con lo último
// escrito ahí. "new-password" es el único valor que Chromium respeta sin
// excepciones (es un workaround ampliamente documentado, se usa aunque el
// campo no sea una contraseña). Además, un atributo name/id estable es lo
// que el navegador usa para "recordar" un campo entre sesiones: como esta
// app no usa <form> reales en ningún lado, quitar el name no rompe nada.
// FIX (punto 3, downloader y "ninguna herramienta"): quitar el "name" del
// todo no alcanzaba -- WebView2 puede seguir mostrando el dropdown de
// "cosas que escribiste antes aquí" (búsquedas pasadas, en el caso del
// downloader) usando alguna otra clave interna (id, placeholder, posición
// en la página) cuando no hay name, y encima ya había historial guardado
// de ANTES de que existiera este fix. La forma a prueba de balas de
// asegurar que nunca aparezca nada guardado, sea cual sea la clave real
// que use el navegador por dentro, es ponerle un name ALEATORIO Y DISTINTO
// cada vez que el input se agrega al DOM -- así nunca puede coincidir con
// ninguna entrada de historial ya guardada.
function _disableAutocomplete(root) {
    const scope = root && root.querySelectorAll ? root : document;
    scope.querySelectorAll('input:not([type="checkbox"]):not([type="radio"]):not([type="range"]):not([type="color"])').forEach(inp => {
        if (inp.getAttribute("autocomplete") !== "new-password") {
            inp.setAttribute("autocomplete", "new-password");
        }
        if (!inp.dataset.mdNoAutofill) {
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

// ── Menú contextual nativo deshabilitado (general #2) ───
// El WebView (Chromium por debajo) muestra su propio menú de clic derecho
// con "Actualizar", "Imprimir", "Inspeccionar", etc.: no tiene sentido en
// una app de escritorio. Se bloquea globalmente aquí; los elementos que sí
// quieren ofrecer un menú propio (ver clic derecho en artista/título/letra
// en MusicMetadataUpdater_ui.js) llaman a su propio preventDefault() en su
// handler de contextmenu, que corre ANTES de que el evento burbujee hasta
// este listener: no hay conflicto entre ambos.
document.addEventListener("contextmenu", e => e.preventDefault());

// ── F5 recarga / F12 abre el inspector (general #3) ─────
// "Actualizar" ya no está disponible en el menú de clic derecho (ver
// arriba): se reasigna al lugar donde cualquier usuario de escritorio
// esperaría encontrarlo. F12 pide al lado de Rust que abra/cierre el
// inspector (toggle_devtools en lib.rs: requiere el feature "devtools"
// habilitado en Cargo.toml).
document.addEventListener("keydown", e => {
    if (e.key === "F5") {
        e.preventDefault();
        location.reload();
    } else if (e.key === "F12") {
        e.preventDefault();
        invoke("toggle_devtools").catch(() => {});
    } else if (e.key === "F11") {
        // NUEVO (Apariencia): pantalla completa nativa -- ver
        // toggle_fullscreen en lib.rs / fullscreen.rs (Win32 a mano, no
        // window.setFullscreen() de Tauri, por un bug real ya resuelto en
        // otro proyecto con el mismo approach).
        e.preventDefault();
        invoke("toggle_fullscreen").then(applyFullscreenVisual).catch(() => {});
    } else if (e.key === "Escape" && _isFullscreen) {
        // NUEVO (Apariencia): Escape también sale de pantalla completa,
        // igual que en cualquier reproductor/navegador. Ojo: esto NO
        // detiene la propagación del evento, así que si hay algo más
        // escuchando Escape en el elemento enfocado (cancelar un renombre,
        // cerrar un modal) sigue disparando igual además de esto -- no
        // debería importar en la práctica, pero es la razón por la que un
        // Escape puede "hacer dos cosas a la vez" si el usuario estaba
        // editando algo mientras estaba en pantalla completa.
        invoke("toggle_fullscreen").then(applyFullscreenVisual).catch(() => {});
    }
});

// NUEVO (Apariencia): la ventana no tiene decoraciones nativas
// (decorations:false en tauri.conf.json) -- #titlebar ES el chrome, así
// que "pantalla completa" tiene que ocultarlo a mano además de pedirle a
// Windows el rectángulo del monitor entero (eso ya lo hace toggle_fullscreen
// del lado de Rust). _isFullscreen se usa para que el Escape de arriba solo
// actúe cuando de verdad hace falta.
let _isFullscreen = false;
function applyFullscreenVisual(isFullscreen) {
    _isFullscreen = !!isFullscreen;
    document.body.classList.toggle("fs-active", _isFullscreen);
}

// FIX (auditoría de diseño -- set de íconos propio): antes cada estado
// pisaba el textContent del botón con un glifo suelto (…, ✓, ✗, ⟳), cada
// uno con su propio grosor. Mismo SVG de refresh que el estado inicial en
// index.html para "recargando"/"al día"/"error" -- solo cambia el ícono
// interno (check/x) y si gira o no, currentColor sigue el color del tema.
const UPDATE_ICON_REFRESH = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" width="15" height="15"><path d="M21 12a9 9 0 1 1-3-6.7"/><path d="M21 3v6h-6"/></svg>';
const UPDATE_ICON_SPIN    = '<svg class="spin" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" width="15" height="15"><path d="M21 12a9 9 0 1 1-3-6.7"/><path d="M21 3v6h-6"/></svg>';
const UPDATE_ICON_CHECK   = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="15" height="15"><path d="M20 6 9 17l-5-5"/></svg>';
const UPDATE_ICON_ERROR   = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="15" height="15"><path d="M18 6 6 18M6 6l12 12"/></svg>';

// Busca la última release publicada y la compara con la versión de esta
// build. `manual` = el usuario apretó el botón (avisa el resultado); si no,
// es el chequeo silencioso de fondo (solo marca el botón).
const _updateBtn = document.getElementById("update-btn");
let _pendingUpdate = null;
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
// Linux sin AppImage (instalado con .deb, desde el código o sin permiso de
// escritura): no puede reemplazarse a sí misma, así que se muestra el
// comando del instalador para pegar en una terminal.
const UPDATE_CMD_LINUX = "curl -fsSL https://raw.githubusercontent.com/Amariless/Atelier-releases/main/install.sh | sh";
function _showUpdateCommand(info) {
    const ov = document.createElement("div");
    ov.className = "update-cmd-overlay";
    ov.innerHTML = `<div class="update-cmd-box" role="dialog" aria-modal="true" aria-labelledby="update-cmd-title">
        <h3 id="update-cmd-title"></h3>
        <p>Esta instalación no se actualiza sola. Pega este comando en una terminal:</p>
        <code></code>
        <div class="update-cmd-row"><button type="button" data-act="copy">Copiar comando</button><button type="button" data-act="close">Cerrar</button></div>
    </div>`;
    ov.querySelector("h3").textContent = `Atelier ${info.version} disponible`;
    ov.querySelector("code").textContent = UPDATE_CMD_LINUX;
    const close = () => { ov.remove(); document.removeEventListener("keydown", onKey); };
    const onKey = e => { if (e.key === "Escape") close(); };
    ov.addEventListener("click", async e => {
        if (e.target === ov) return close();
        const act = e.target.closest("[data-act]")?.dataset.act;
        if (act === "close") close();
        if (act === "copy") {
            try { await window.AtelierClipboard.writeText(UPDATE_CMD_LINUX); e.target.textContent = "Copiado"; }
            catch (_) { e.target.textContent = "Selecciona y copia el texto"; }
        }
    });
    document.addEventListener("keydown", onKey);
    document.body.appendChild(ov);
    ov.querySelector("[data-act=copy]").focus();
}
async function _installUpdate(info) {
    if (!info.can_install) { _showUpdateCommand(info); return; }
    _updateBtn.disabled = true;
    _updateBtn.innerHTML = UPDATE_ICON_SPIN;
    const unlisten = await listen("update-progress", e => {
        _updateBtn.title = e.payload != null ? `Descargando... ${e.payload}%` : "Descargando...";
    });
    try {
        await invoke("install_update");
    } catch (e) {
        unlisten();
        _updateBtn.innerHTML = UPDATE_ICON_ERROR;
        _updateBtn.title = "Error: " + e;
        setTimeout(_resetUpdateBtn, 4000);
    }
}
async function checkForUpdate(manual) {
    if (!_updateBtn || _updateBtn.disabled) return;
    let nid = null;
    if (manual) {
        _updateBtn.disabled = true; _updateBtn.innerHTML = UPDATE_ICON_SPIN; _updateBtn.title = "Buscando...";
        nid = window.AlejoNotify?.push("Buscando actualizaciones…");
    }
    try {
        const info = await invoke("check_update");
        _pendingUpdate = info.available ? info : null;
        if (info.available && manual) {
            window.AlejoNotify?.update(nid, `Versión ${info.version} disponible`, "success");
            _resetUpdateBtn();
            if (!info.can_install) { _showUpdateCommand(info); return; }
            const notes = info.notes ? `\n\n${info.notes}` : "";
            if (confirm(`Versión ${info.version} disponible (tienes la ${info.current}).${notes}\n\n¿Instalar? La app se reinicia al terminar.`)) await _installUpdate(info);
        } else if (manual && !info.available) {
            window.AlejoNotify?.update(nid, `Atelier ya está al día (versión ${info.current})`, "success");
            _updateBtn.innerHTML = UPDATE_ICON_CHECK;
            _updateBtn.title = `Ya está al día (versión ${info.current})`;
            setTimeout(_resetUpdateBtn, 2500);
        } else {
            _resetUpdateBtn();
        }
    } catch (e) {
        if (manual) {
            window.AlejoNotify?.update(nid, "No se pudo buscar actualizaciones: " + e, "error");
            _updateBtn.innerHTML = UPDATE_ICON_ERROR;
            _updateBtn.title = "No se pudo buscar actualizaciones: " + e;
            setTimeout(_resetUpdateBtn, 4000);
        } else {
            _resetUpdateBtn();
        }
    }
}
_updateBtn?.addEventListener("click", () => {
    if (_pendingUpdate && !_updateBtn.disabled) {
        if (!_pendingUpdate.can_install) _showUpdateCommand(_pendingUpdate);
        else if (confirm(`Versión ${_pendingUpdate.version} disponible. ¿Instalar?`)) _installUpdate(_pendingUpdate);
    } else {
        checkForUpdate(true);
    }
});
window.AtelierUpdate = { check: () => checkForUpdate(true), pending: () => _pendingUpdate };
setTimeout(() => checkForUpdate(false), 8000);
setInterval(() => checkForUpdate(false), 6 * 60 * 60 * 1000);

// ── Titlebar ───────────────────────────────────────────
document.getElementById("tb-min")?.addEventListener("click", () => invoke("minimize_window"));
document.getElementById("tb-max")?.addEventListener("click", () => invoke("maximize_window"));
document.getElementById("tb-close")?.addEventListener("click", () => invoke("close_window"));

document.getElementById("titlebar")?.addEventListener("mousedown", e => {
    if (e.target.closest("#titlebar-btns, #tb-actions, #rail-toggle, .tb-nodrag")) return;
    if (e.button !== 0) return;
    invoke("start_dragging");
});

// NUEVO: franjas de redimensión de los bordes (ver #app-resize-zones,
// index.html/styles.css) -- start_resizing (lib.rs) es el mismo patrón que
// start_dragging de arriba, solo que le pasa una dirección.
document.querySelectorAll("#app-resize-zones .rz").forEach(zone => {
    zone.addEventListener("mousedown", e => {
        if (e.button !== 0) return;
        invoke("start_resizing", { direction: zone.dataset.dir });
    });
});

// NUEVO (pedido del usuario -- "que se pueda scrollear con la rueda del
// mouse sobre los sliders"): ningún motor basado en Chromium/WebKit mueve
// un <input type="range"> con la rueda del mouse por su cuenta (a
// diferencia de Firefox, que sí) -- se agrega aquí, UNA sola vez, delegado
// a nivel documento (así aplica a los sliders de CUALQUIER herramienta,
// incluso los que todavía no existen, sin que cada una tenga que
// implementarlo por su cuenta). Dispara "input" Y "change" -- lo mismo que
// ya escucha cada slider existente (varios, como el brillo de pantalla en
// Sistema, debouncean su propio oninput -- eso sigue funcionando igual,
// esto solo simula el mismo evento que ya manejan). Una herramienta puntual
// puede optar afuera con la clase "no-wheel-scroll" si algún slider
// concreto no debería reaccionar a esto.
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