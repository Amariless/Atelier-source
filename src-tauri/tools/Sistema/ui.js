// ui.js: Sistema (monitor de recursos, brillo, pantallas, filtros de
// color, mantener despierta, buscar drivers -- ver systool.rs).
//
// Pensada para que nada de lo que activa quede pegado: cerrar Atelier
// deshace el filtro de color, "mantener despierta" y cualquier pantalla
// suspendida (ver systool::cleanup_on_exit) -- aquí del lado del frontend
// solo hay que reflejar el estado real que el backend ya tiene, no guardar
// nada aparte.

(function () {

// NUEVO: varias secciones de esta herramienta (drivers, "reabrir como
// administrador") son específicas de Windows -- no hay forma de detectarlo
// desde un comando Tauri dedicado sin agregar uno solo para esto, así que
// se usa el mismo criterio que ya usa KdeConnect/ui.js (navigator.platform/
// userAgent, siempre disponibles del lado del frontend).
function isWindows() {
    return /win/i.test(navigator.platform || navigator.userAgent || "");
}

const S = {
    tool: null,
    pollTimer: null,
    procPollTimer: null,
    monitors: [],
    colorMode: "off",
    keepAwake: false,
    driverResults: null,   // null = todavía no se buscó
    searchingDrivers: false,
    suspending: false,
    processes: [],
    procFilter: "",
    procColumns: ["name", "cpu", "gpu", "ram", "disk"],
    gpuPerProcess: {},
    gpuPollTimer: null,
    suspiciousOnly: false,
    // NUEVO (pedido del usuario -- "que yo pueda hacer clic en cada
    // columna para poder filtrar por esa columna en orden alfabético/
    // menor a mayor o viceversa"): reemplaza el arrastrar-para-reordenar
    // de antes (esa "mano" que aparecía al pasar el mouse era el cursor
    // "grab" de esa función) -- un clic en un encabezado ordena por esa
    // columna, otro clic invierte el sentido.
    procSortCol: "cpu",
    procSortDir: "desc", // "asc" | "desc"
    // NUEVO (pedido del usuario -- "separa los procesos del sistema en
    // una pestaña separada"): sub-pestaña DENTRO de "Procesos" -- ver
    // p.is_system (systool.rs).
    procSubTab: "user", // "user" | "system"
    // NUEVO (pedido del usuario -- "un panel visual que me permita ver
    // los procesos en tiempo real... como el de Windows"): historial en
    // memoria (últimos N puntos) de cada snapshot para dibujar las
    // gráficas de Recursos -- se descarta al cerrar la app, no hace
    // falta persistirlo en ningún lado.
    perfHistory: { cpu: [], mem: [], gpu: [], disk: [] },
    tempInfo: null,
    cleaningTemp: false,
    startupApps: [],
    health: null,
    checkingHealth: false,
    installedPrograms: null,
    selectedProgram: null,
    leftovers: null,
    hotkey: "Ctrl+Alt+S",
    // NUEVO (pedido del usuario -- "ordena las opciones en pestañas"):
    // pestaña activa del panel principal -- se guarda en localStorage
    // para que la próxima vez que se abra esta herramienta arranque
    // donde el usuario la dejó, salvo que la bandeja pida una puntual
    // (ver wireTraySectionListener).
    activeTab: "recursos",
};

const q = id => document.getElementById(id);
function escHtml(s) {
    return (s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

// ══════════════════════════════════════════════════════════════════════════
//  NUEVO (pedido del usuario -- "Impulsar" -- "haz que no funcione con esas
//  notificaciones web"): alert()/confirm() son diálogos nativos del propio
//  navegador -- en una app empaquetada con WebView2 se ven exactamente como
//  lo que son, una alerta de página web (con su propio chrome, título,
//  bloquea toda la ventana). toast()/confirmModal() son el reemplazo propio
//  de la app -- una notificación chica en la esquina que aparece/desaparece
//  con una animación, y un modal propio para confirmar, ambos con la
//  misma paleta/estilo del resto de Atelier en vez de la del sistema
//  operativo. Se usan primero en "Impulsar" (limpiar temporales, apps de
//  inicio) que es donde se pidió explícitamente.
// ══════════════════════════════════════════════════════════════════════════
function toast(message, kind) {
    let host = document.getElementById("sis-toast-host");
    if (!host) {
        host = document.createElement("div");
        host.id = "sis-toast-host";
        host.className = "sis-toast-host";
        document.body.appendChild(host);
    }
    const el = document.createElement("div");
    el.className = `sis-toast sis-toast--${kind === "error" ? "error" : "ok"}`;
    el.innerHTML = `${icon(kind === "error" ? "warning" : "check_circle")}<span>${escHtml(message)}</span>`;
    host.appendChild(el);
    // Fuerza un reflow antes de agregar la clase "show" -- si no, el
    // navegador puede fusionar el estado inicial y el final en un solo
    // frame y la transición de entrada nunca se ve.
    void el.offsetWidth;
    el.classList.add("sis-toast--show");
    setTimeout(() => {
        el.classList.remove("sis-toast--show");
        setTimeout(() => el.remove(), 220);
    }, 3200);
}

function confirmModal(message) {
    return new Promise(resolve => {
        const overlay = document.createElement("div");
        overlay.className = "sis-modal-overlay";
        overlay.innerHTML = `
            <div class="sis-modal">
                <div class="sis-modal-msg">${escHtml(message)}</div>
                <div class="sis-modal-actions">
                    <button type="button" class="sis-btn" data-act="cancel">Cancelar</button>
                    <button type="button" class="sis-btn sis-btn-primary" data-act="ok">Continuar</button>
                </div>
            </div>`;
        document.body.appendChild(overlay);
        void overlay.offsetWidth;
        overlay.classList.add("sis-modal-overlay--show");
        const finish = ok => {
            overlay.classList.remove("sis-modal-overlay--show");
            setTimeout(() => overlay.remove(), 180);
            resolve(ok);
        };
        overlay.querySelector('[data-act="ok"]').onclick = () => finish(true);
        overlay.querySelector('[data-act="cancel"]').onclick = () => finish(false);
        overlay.onclick = e => { if (e.target === overlay) finish(false); };
    });
}

// ── Íconos reales (mismo patrón que Sync/KDE Connect) ────────────────────
const ICON_NAMES = [
    "developer_board", "memory", "storage", "monitor", "brightness_6",
    "visibility_off", "contrast", "menu_book", "invert_colors", "local_cafe",
    "system_update", "content_copy", "refresh", "check_circle", "warning", "close",
    "photo_camera", "text_fields", "qr_code_scanner", "keyboard", "list",
    "cleaning_services", "toggle_off", "toggle_on", "health_and_safety",
    "delete_sweep", "delete", "rocket_launch", "bug_report", "apps", "window",
    "link", "tune", "power_settings_new", "stop_circle",
];
const _iconCache = {};
let _toolsDirCache = null;
async function loadIcon(name) {
    if (_iconCache[name]) return _iconCache[name];
    const _a = window.AtelierIcons && window.AtelierIcons.legacy(name);
    if (_a) return (_iconCache[name] = _a);
    try {
        if (!_toolsDirCache) _toolsDirCache = await invoke("get_tools_dir");
        const path = `${_toolsDirCache}/Sistema/icons/${name}.svg`;
        const bytes = await invoke("fs_read_file", { path });
        const svg = new TextDecoder().decode(new Uint8Array(bytes));
        _iconCache[name] = svg;
        return svg;
    } catch (e) { return ""; }
}
async function preloadIcons() { await Promise.all(ICON_NAMES.map(loadIcon)); }
function icon(name) { return `<span class="sis-icon">${_iconCache[name] || ""}</span>`; }

function debounce(fn, ms) {
    let t = null;
    return (...args) => {
        clearTimeout(t);
        t = setTimeout(() => fn(...args), ms);
    };
}

// ══════════════════════════════════════════════════════════════════════════
//  Pestañas -- NUEVO (pedido del usuario -- "hay tantas opciones en la
//  herramienta de sistema, ordénalas en pestañas, como administrador de
//  tareas, apariencia y demás"): todas las secciones existentes siguen
//  siendo las mismas (mismos ids, mismo renderizado) -- lo único nuevo aquí
//  es un panel por pestaña que las agrupa y un selector arriba, en vez de
//  una sola columna larguísima con todo junto. Los íconos de las 8
//  pestañas son todos reciclados de ICON_NAMES -- ya existía uno para cada
//  tema (developer_board para recursos, list para procesos, etc.), no
//  hizo falta agregar ninguno nuevo.
// ══════════════════════════════════════════════════════════════════════════
const TABS = [
    { id: "recursos", label: "Recursos", icon: "developer_board" },
    { id: "procesos", label: "Administrador de tareas", icon: "list" },
    { id: "pantalla", label: "Pantalla", icon: "monitor" },
    { id: "energia", label: "Energía", icon: "power_settings_new" },
    { id: "impulsar", label: "Impulsar", icon: "rocket_launch" },
    { id: "salud", label: "Salud", icon: "health_and_safety" },
    { id: "desinstalar", label: "Desinstalar", icon: "delete_sweep" },
    { id: "capturas", label: "Capturas", icon: "photo_camera" },
];
const TAB_STORAGE_KEY = "sis-active-tab";

function renderTabBar() {
    const wrap = q("sis-tabs");
    if (!wrap) return;
    wrap.innerHTML = TABS.map(t => `
        <button type="button" class="sis-tab-btn${S.activeTab === t.id ? " active" : ""}" data-tab-btn="${t.id}">
            ${icon(t.icon)}<span>${t.label}</span>
        </button>`).join("");
    wrap.querySelectorAll("[data-tab-btn]").forEach(btn => {
        btn.onclick = () => switchTab(btn.dataset.tabBtn);
    });
}

function switchTab(tabId) {
    if (!TABS.some(t => t.id === tabId)) return;
    S.activeTab = tabId;
    try { localStorage.setItem(TAB_STORAGE_KEY, tabId); } catch (e) { /* modo privado, sin acceso a localStorage -- no pasa nada, simplemente no se recuerda para la próxima */ }
    document.querySelectorAll("[data-tab-panel]").forEach(panel => {
        panel.classList.toggle("sis-tab-panel--active", panel.dataset.tabPanel === tabId);
    });
    document.querySelectorAll("[data-tab-btn]").forEach(btn => {
        btn.classList.toggle("active", btn.dataset.tabBtn === tabId);
    });
}

// NUEVO ("Administrador de tareas" desde la bandeja): consulta (PULL, no
// evento) si tray.rs dejó pedida una pestaña puntual -- ver
// sys_take_pending_tab/PENDING_SISTEMA_TAB en systool.rs para el porqué
// de este mecanismo en vez de un segundo evento Tauri. Se llama en los
// tres momentos en que Sistema puede volver a quedar a la vista (ver los
// call sites), así no importa si ya estaba abierta, si estaba oculta, o
// si es la primerísima vez que se abre esta sesión.
async function applyPendingTabJump() {
    try {
        const pending = await invoke("sys_take_pending_tab");
        if (pending && TABS.some(t => t.id === pending)) switchTab(pending);
    } catch (e) { /* no debería fallar nunca -- si pasa, simplemente se queda en la pestaña que ya tenía */ }
}
// Cubre el caso "Sistema YA era la herramienta activa cuando se clickeó
// el acceso directo de la bandeja" -- ahí main.js corta camino en
// selectTool() (activeTool?.id===tool.id) y ni render() ni onShow()
// llegan a correr de nuevo, así que la única señal que SÍ llega es este
// mismo evento que tray.rs ya manda para CUALQUIER "Abrir panel".
let _trayTabListenerWired = false;
function wireTrayTabListener() {
    if (_trayTabListenerWired) return;
    _trayTabListenerWired = true;
    window.__TAURI__.event.listen("tray-open-tool", e => {
        if (e.payload === "Sistema") applyPendingTabJump();
    });
}

// ── Monitor de recursos ───────────────────────────────────────────────────
function fmtGb(v) { return `${v.toFixed(1)} GB`; }
function pctClass(p) { return p >= 90 ? "danger" : p >= 70 ? "warn" : ""; }

// ══════════════════════════════════════════════════════════════════════════
//  Gráficas en vivo -- NUEVO (pedido del usuario -- "un panel visual que me
//  permita ver los procesos en tiempo real de cosas como la GPU (y su % de
//  uso total), CPU, discos, etc. (Como el de Windows)"). Historial chico en
//  memoria (S.perfHistory, ver arriba) -- se pierde al cerrar la pestaña,
//  no hace falta guardarlo en ningún lado, es solo "los últimos minutos".
//  Canvas simple a mano (sin ninguna librería de gráficos) -- una sola
//  línea rellena por gráfica, exactamente lo que hace falta aquí.
// ══════════════════════════════════════════════════════════════════════════
const PERF_HISTORY_MAX = 60; // ~90s a 1.5s por muestra (CPU/RAM/GPU) -- de sobra para ver una tendencia reciente
const PERF_SERIES = [
    { key: "cpu", label: "CPU", color: "#4da3ff", fixedMax: 100, fmt: v => `${v.toFixed(0)}%` },
    { key: "mem", label: "RAM", color: "#22c55e", fixedMax: 100, fmt: v => `${v.toFixed(0)}%` },
    { key: "gpu", label: "GPU", color: "#f59e0b", fixedMax: 100, fmt: v => `${v.toFixed(0)}%` },
    { key: "disk", label: "Disco", color: "#a78bfa", fixedMax: null, fmt: v => fmtKbps(v) },
];

function pushPerfSample(key, value) {
    if (value === null || value === undefined || Number.isNaN(value)) return;
    const arr = S.perfHistory[key];
    if (!arr) return;
    arr.push(value);
    if (arr.length > PERF_HISTORY_MAX) arr.shift();
    renderPerfGraphs();
}

function drawPerfGraph(canvas, data, color, fixedMax) {
    if (!canvas) return;
    const dpr = window.devicePixelRatio || 1;
    const cw = canvas.clientWidth || 1, ch = canvas.clientHeight || 1;
    canvas.width = cw * dpr;
    canvas.height = ch * dpr;
    const ctx = canvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cw, ch);
    // Grilla de referencia (25/50/75%) -- mismo criterio visual que
    // cualquier monitor de recursos real, ayuda a leer la escala de un
    // vistazo sin números encima de la línea.
    ctx.strokeStyle = "rgba(255,255,255,.08)";
    ctx.lineWidth = 1;
    [0.25, 0.5, 0.75].forEach(f => {
        const y = Math.round(ch - f * ch) + 0.5;
        ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(cw, y); ctx.stroke();
    });
    if (!data.length) return;
    const max = fixedMax !== null && fixedMax !== undefined ? fixedMax : Math.max(1, ...data) * 1.15;
    const stepX = data.length > 1 ? cw / (PERF_HISTORY_MAX - 1) : 0;
    // Se dibuja alineado a la DERECHA (la muestra más nueva pegada al
    // borde derecho, como cualquier gráfica de actividad en vivo) -- si
    // todavía hay menos de PERF_HISTORY_MAX muestras, el trazo arranca
    // más adentro en vez de estirarse para ocupar todo el ancho.
    const offsetX = cw - (data.length - 1) * stepX;
    ctx.beginPath();
    data.forEach((v, i) => {
        const x = offsetX + i * stepX;
        const y = ch - Math.min(1, v / max) * ch;
        if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    });
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.75;
    ctx.lineJoin = "round";
    ctx.stroke();
    ctx.lineTo(offsetX + (data.length - 1) * stepX, ch);
    ctx.lineTo(offsetX, ch);
    ctx.closePath();
    ctx.fillStyle = color + "26"; // mismo color, alpha bajo -- relleno sutil debajo de la línea
    ctx.fill();
}

function renderPerfGraphs() {
    PERF_SERIES.forEach(s => {
        const data = S.perfHistory[s.key] || [];
        drawPerfGraph(q(`sis-perf-${s.key}`), data, s.color, s.fixedMax);
        const valEl = q(`sis-perf-${s.key}-val`);
        if (valEl) valEl.textContent = data.length ? s.fmt(data[data.length - 1]) : "-";
    });
}

function renderSnapshot(snap) {
    const grid = q("sis-stat-grid");
    if (!grid) return;
    const memPct = snap.mem_total_gb > 0 ? (snap.mem_used_gb / snap.mem_total_gb) * 100 : 0;
    const gpuKnown = snap.gpu_percent !== null && snap.gpu_percent !== undefined;
    pushPerfSample("cpu", snap.cpu_percent);
    pushPerfSample("mem", memPct);
    if (gpuKnown) pushPerfSample("gpu", snap.gpu_percent);

    grid.innerHTML = `
        <div class="sis-stat">
            <div class="sis-stat-label">${icon("developer_board")} CPU</div>
            <div class="sis-stat-value">${snap.cpu_percent.toFixed(0)}%</div>
            <div class="sis-bar"><div class="sis-bar-fill ${pctClass(snap.cpu_percent)}" style="width:${Math.min(100, snap.cpu_percent)}%"></div></div>
            <div class="sis-stat-sub">${escHtml(snap.cpu_name) || "-"} · ${snap.cpu_cores} núcleos</div>
        </div>
        <div class="sis-stat">
            <div class="sis-stat-label">${icon("memory")} RAM</div>
            <div class="sis-stat-value">${memPct.toFixed(0)}%</div>
            <div class="sis-bar"><div class="sis-bar-fill ${pctClass(memPct)}" style="width:${Math.min(100, memPct)}%"></div></div>
            <div class="sis-stat-sub">${fmtGb(snap.mem_used_gb)} de ${fmtGb(snap.mem_total_gb)}</div>
        </div>
        <div class="sis-stat">
            <div class="sis-stat-label">${icon("monitor")} GPU</div>
            <div class="sis-stat-value">${gpuKnown ? snap.gpu_percent.toFixed(0) + "%" : "-"}</div>
            <div class="sis-bar"><div class="sis-bar-fill ${gpuKnown ? pctClass(snap.gpu_percent) : ""}" style="width:${gpuKnown ? Math.min(100, snap.gpu_percent) : 0}%"></div></div>
            <div class="sis-stat-sub">${escHtml(snap.gpu_name) || "-"}${gpuKnown ? " · aproximado" : " · no disponible"}</div>
        </div>`;

    const disksWrap = q("sis-disks");
    if (disksWrap) {
        disksWrap.innerHTML = snap.disks.length
            ? snap.disks.map(d => {
                const pct = d.total_gb > 0 ? (d.used_gb / d.total_gb) * 100 : 0;
                const label = (d.mount || d.name || "?").replace(/\\+$/, "");
                return `
                <div class="sis-disk-row">
                    <div class="sis-disk-name">${escHtml(label)}</div>
                    <div class="sis-disk-bar-wrap"><div class="sis-bar"><div class="sis-bar-fill ${pctClass(pct)}" style="width:${Math.min(100, pct)}%"></div></div></div>
                    <div class="sis-disk-nums">${fmtGb(d.used_gb)} / ${fmtGb(d.total_gb)}</div>
                </div>`;
            }).join("")
            : `<div class="sis-empty">Sin discos detectados</div>`;
    }
}

async function refreshSnapshot() {
    let snap;
    try { snap = await invoke("sys_snapshot"); } catch (e) { return; }
    renderSnapshot(snap);
}

function startPolling() {
    clearInterval(S.pollTimer);
    refreshSnapshot();
    S.pollTimer = setInterval(refreshSnapshot, 1500);
}

// NUEVO (pedido del usuario -- "que se apaguen/suspendan estos procesos en
// segundo plano cuando la herramienta no está abierta"): solo para el par
// de en vivo -- el monitor de recursos y la lista de procesos/GPU --, que
// son los dos que sondean cada 1.3-5s SIN que el usuario los esté mirando.
// A propósito NO toca el filtro de color, "mantener despierta" ni el
// brillo: esos SÍ tienen que seguir activos aunque la pestaña esté oculta
// (son el efecto que el usuario pidió, no un costo de fondo accidental).
function stopPolling() {
    clearInterval(S.pollTimer);
    S.pollTimer = null;
}

// ── Brillo de pantalla ───────────────────────────────────────────────────
async function loadMonitors() {
    const wrap = q("sis-monitors");
    if (wrap) wrap.innerHTML = `<div class="sis-empty">Buscando monitores…</div>`;
    try { S.monitors = await invoke("sys_list_monitors"); } catch (e) { S.monitors = []; }
    renderMonitors();
}

function renderMonitors() {
    const wrap = q("sis-monitors");
    if (!wrap) return;
    if (!S.monitors.length) {
        wrap.innerHTML = `<div class="sis-empty">No se encontró ningún monitor con control de brillo.</div>`;
        return;
    }
    wrap.innerHTML = S.monitors.map(m => `
        <div class="sis-monitor-row" data-mid="${escHtml(m.id)}">
            <div class="sis-monitor-label">
                <span>${escHtml(m.label)}</span>
                ${m.brightness !== null && m.brightness !== undefined ? `<span class="pct" data-pctlabel>${m.brightness}%</span>` : ""}
            </div>
            ${m.brightness !== null && m.brightness !== undefined
                ? `<input type="range" class="sis-slider" min="0" max="100" value="${m.brightness}" data-slider>`
                : `<div class="sis-unsupported">Este monitor no responde a control de brillo por software (¿DDC/CI apagado en el propio monitor?).</div>`
            }
        </div>`).join("");

    wrap.querySelectorAll("[data-mid]").forEach(row => {
        const id = row.dataset.mid;
        const slider = row.querySelector("[data-slider]");
        const pctLabel = row.querySelector("[data-pctlabel]");
        if (!slider) return;
        // FIX (bug reportado -- "el brillo da saltos de la nada"): DDC/CI
        // habla por un canal I2C físico -- mandarle un pedido por CADA
        // pixel de arrastre (lo que hacía esto antes, "en vivo") lo
        // satura y lo hace fallar/saltar. Ahora TODOS los sliders se
        // debouncean -- el panel interno (WMI) un poco más relajado (cada
        // llamada shellea PowerShell, ~200ms), el DDC/CI más ajustado
        // (llamada Win32 directa, pero igual necesita respiro entre
        // pedidos -- ver la nota grande junto a DDC_LOCK en systool.rs).
        // "wmi-panel" (Windows) y "lddc-" (Linux, ddcutil) shellean un
        // proceso externo por pedido -- necesitan más respiro que un
        // llamado Win32 directo (los "ddc-" de Windows) o una escritura de
        // archivo sysfs (los "bl-" de Linux).
        const isSlow = id === "wmi-panel" || id.startsWith("lddc-");
        const send = debounce(v => invoke("sys_set_brightness", { id, value: v }).catch(() => {}), isSlow ? 150 : 90);
        slider.addEventListener("input", () => {
            const v = parseInt(slider.value, 10);
            if (pctLabel) pctLabel.textContent = `${v}%`;
            send(v);
        });
    });
}

// NUEVO (pedido del usuario -- botón de pánico): deshace filtro de color,
// "mantener despierta", pantallas suspendidas y cualquier captura en
// curso -- sin tener que cerrar y reabrir Atelier.
async function doRevertAll() {
    const btn = q("sis-revert-btn");
    if (btn) { btn.disabled = true; btn.innerHTML = `${icon("close")} Revirtiendo…`; }
    try {
        await invoke("sys_revert_all");
        S.colorMode = "off";
        renderColorMode();
        S.keepAwake = false;
        const chk = q("sis-keep-awake");
        if (chk) chk.checked = false;
    } catch (e) {
        alert("No se pudo revertir todo: " + (e.message || e));
    }
    if (btn) { btn.disabled = false; btn.innerHTML = `${icon("close")} Revertir todo`; }
}

// NUEVO: chequea una sola vez al abrir la herramienta -- si no está
// elevada, muestra la franja con el botón para reabrir como admin.
// NUEVO: "reabrir como administrador" es un mecanismo de Windows (UAC) que
// no tiene sentido en Linux -- relanzar TODA la interfaz gráfica como root
// vía pkexec es mala práctica ahí (rompe temas/XDG_RUNTIME_DIR, riesgo de
// seguridad innecesario) y de todos modos lo único que dependía de esto
// (instalar drivers) ya no existe en Linux -- ver sys_restart_elevated en
// systool.rs. La franja directamente no se muestra en esta plataforma.
async function checkElevation() {
    const bar = q("sis-elevate-bar");
    if (!bar) return;
    if (!isWindows()) { bar.classList.add("hidden"); return; }
    try {
        const elevated = await invoke("sys_is_elevated");
        bar.classList.toggle("hidden", !!elevated);
    } catch (e) {
        bar.classList.add("hidden");
    }
}

async function doRestartElevated() {
    const btn = q("sis-elevate-btn");
    if (btn) { btn.disabled = true; btn.textContent = "Abriendo…"; }
    try {
        await invoke("sys_restart_elevated");
        // Si esto sigue corriendo es porque el usuario canceló el UAC --
        // sys_restart_elevated solo cierra esta instancia si la nueva
        // arrancó bien.
    } catch (e) {
        alert("No se pudo reabrir como administrador: " + (e.message || e));
    }
    if (btn) { btn.disabled = false; btn.textContent = "Reabrir como administrador"; }
}

// ── Suspender pantallas ─────────────────────────────────────────────────
async function doSuspend() {
    const btn = q("sis-suspend-btn");
    if (S.suspending) return;
    S.suspending = true;
    if (btn) { btn.disabled = true; }
    try {
        await invoke("sys_suspend_screens");
    } catch (e) {
        alert("No se pudieron suspender las pantallas: " + (e.message || e));
    }
    S.suspending = false;
    if (btn) { btn.disabled = false; }
}

// ── Filtros de color de pantalla ────────────────────────────────────────
const COLOR_MODES = [
    { id: "off", label: "Ninguno", icon: "close" },
    { id: "grayscale", label: "Escala de grises", icon: "contrast" },
    // NUEVO (pedido del usuario -- "añade un modo más de filtro de
    // pantalla"): mismo modo que trae de fábrica "Filtros de color" de
    // Windows -- escala de grises pero invertida (blanco↔negro), pensado
    // para reducir fatiga visual con poca luz más que la escala de grises
    // normal.
    { id: "grayscale_inverted", label: "Escala de grises invertida", icon: "tune" },
    { id: "reading", label: "Modo lectura", icon: "menu_book" },
    { id: "invert", label: "Invertir colores", icon: "invert_colors" },
];

async function loadColorMode() {
    try { S.colorMode = await invoke("sys_get_color_mode"); } catch (e) { S.colorMode = "off"; }
    if (!S.colorMode) S.colorMode = "off";
    renderColorMode();
}

function renderColorMode() {
    const wrap = q("sis-color-modes");
    if (!wrap) return;
    // El filtro de color usa la API de lupa de Windows; en Linux no existe equivalente universal.
    if (!isWindows()) { wrap.classList.add("hidden"); wrap.previousElementSibling?.classList.add("hidden"); return; }
    wrap.innerHTML = COLOR_MODES.map(m => `
        <button type="button" class="sis-btn sis-btn-toggle${S.colorMode === m.id ? " active" : ""}" data-mode="${m.id}">
            ${icon(m.icon)} ${m.label}
        </button>`).join("");
    wrap.querySelectorAll("[data-mode]").forEach(btn => {
        btn.onclick = () => setColorMode(btn.dataset.mode);
    });
}

async function setColorMode(mode) {
    if (mode === S.colorMode) return;
    const prev = S.colorMode;
    S.colorMode = mode;
    renderColorMode();
    try {
        await invoke("sys_set_color_mode", { mode });
    } catch (e) {
        S.colorMode = prev;
        renderColorMode();
        alert("No se pudo aplicar el filtro de color: " + (e.message || e));
    }
}

// ── Mantener despierta la PC ────────────────────────────────────────────
async function loadKeepAwake() {
    try { S.keepAwake = await invoke("sys_get_keep_awake"); } catch (e) { S.keepAwake = false; }
    const chk = q("sis-keep-awake");
    if (chk) chk.checked = !!S.keepAwake;
}

// ── Apagar el equipo en X tiempo ─────────────────────────────────────────
// NUEVO (pedido del usuario). shutdownTargetTs es la hora (epoch ms) contra
// la que se calcula el contador visual en cada tick -- así el número
// mostrado siempre es exacto sin importar cuánto haya durado el último
// setInterval (los timers del navegador se atrasan solos con la pestaña
// oculta), y sigue corriendo aunque S.busy/onHide pausen otros sondeos de
// esta misma herramienta (ver onHide más abajo, a propósito NO lo toca).
const SHUTDOWN_PRESETS = [5, 15, 30, 60, 120];
let shutdownInterval = null;
let shutdownTargetTs = null;

function shutdownPresetLabel(min) {
    return min < 60 ? `${min} min` : `${min / 60} h`;
}

function renderShutdownPresets() {
    const wrap = q("sis-shutdown-presets");
    if (!wrap) return;
    wrap.innerHTML = SHUTDOWN_PRESETS.map(m =>
        `<button type="button" class="sis-btn sis-btn-toggle" data-min="${m}">${shutdownPresetLabel(m)}</button>`
    ).join("");
    wrap.querySelectorAll("[data-min]").forEach(btn => {
        btn.onclick = () => startShutdownTimer(parseInt(btn.dataset.min, 10));
    });
}

async function startShutdownTimer(minutes) {
    if (!minutes || minutes <= 0 || !Number.isFinite(minutes)) return;
    try {
        await invoke("sys_schedule_shutdown", { minutes });
    } catch (e) {
        alert("No se pudo programar el apagado: " + (e.message || e));
        return;
    }
    shutdownTargetTs = Date.now() + minutes * 60000;
    q("sis-shutdown-idle").classList.add("hidden");
    q("sis-shutdown-active").classList.remove("hidden");
    if (shutdownInterval) clearInterval(shutdownInterval);
    tickShutdownCountdown();
    shutdownInterval = setInterval(tickShutdownCountdown, 1000);
}

function tickShutdownCountdown() {
    const el = q("sis-shutdown-countdown");
    if (!el || shutdownTargetTs == null) return;
    const remainMs = shutdownTargetTs - Date.now();
    if (remainMs <= 0) {
        el.textContent = "Apagando…";
        clearInterval(shutdownInterval);
        shutdownInterval = null;
        return;
    }
    const totalSec = Math.round(remainMs / 1000);
    const h = Math.floor(totalSec / 3600);
    const m = Math.floor((totalSec % 3600) / 60);
    const s = totalSec % 60;
    el.textContent = h > 0
        ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`
        : `${m}:${String(s).padStart(2, "0")}`;
}

async function cancelShutdownTimer() {
    try {
        await invoke("sys_cancel_shutdown");
    } catch (e) {
        alert("No se pudo cancelar el apagado: " + (e.message || e));
        return;
    }
    if (shutdownInterval) { clearInterval(shutdownInterval); shutdownInterval = null; }
    shutdownTargetTs = null;
    q("sis-shutdown-active").classList.add("hidden");
    q("sis-shutdown-idle").classList.remove("hidden");
}

// ── Buscar drivers desactualizados ──────────────────────────────────────
async function doSearchDrivers() {
    const btn = q("sis-driver-search-btn");
    const list = q("sis-driver-list");
    if (S.searchingDrivers) return;
    S.searchingDrivers = true;
    if (btn) { btn.disabled = true; btn.innerHTML = `${icon("refresh")} Buscando… (puede tardar hasta un minuto)`; }
    if (list) list.innerHTML = "";
    try {
        S.driverResults = await invoke("sys_search_driver_updates");
    } catch (e) {
        S.driverResults = null;
        alert("No se pudo buscar actualizaciones de drivers: " + (e.message || e));
    }
    S.searchingDrivers = false;
    if (btn) { btn.disabled = false; btn.innerHTML = `${icon("system_update")} Buscar actualizaciones`; }
    renderDrivers();
}

function renderDrivers() {
    const list = q("sis-driver-list");
    if (!list) return;
    if (S.driverResults === null) {
        list.innerHTML = "";
        return;
    }
    if (!S.driverResults.length) {
        list.innerHTML = `<div class="sis-empty">${icon("check_circle")} No se encontró ninguna actualización de driver pendiente según Windows Update.</div>`;
        return;
    }
    // NUEVO (bug reportado -- "encuentra drivers pero no hay botón para
    // actualizarlos"): botón "Instalar" por cada uno (ver
    // sys_install_driver_update en systool.rs) + un link siempre visible a
    // Windows Update de verdad como alternativa, ya que instalar un driver
    // necesita permisos de administrador que Atelier puede no tener.
    list.innerHTML = S.driverResults.map(d => `
        <div class="sis-driver-item" data-updateid="${escHtml(d.update_id)}">
            <div class="sis-driver-body">
                <div class="sis-driver-title">${icon("warning")} ${escHtml(d.title)}</div>
                ${d.description ? `<div class="sis-driver-desc">${escHtml(d.description)}</div>` : ""}
            </div>
            <button type="button" class="sis-btn sis-btn-primary sis-btn-small" data-install>${icon("system_update")} Instalar</button>
        </div>`).join("");

    list.querySelectorAll("[data-install]").forEach(btn => {
        btn.onclick = async () => {
            const item = btn.closest("[data-updateid]");
            const updateId = item && item.dataset.updateid;
            if (!updateId) return;
            btn.disabled = true;
            btn.innerHTML = "Instalando… (puede tardar)";
            try {
                const msg = await invoke("sys_install_driver_update", { updateId });
                btn.textContent = "✓ " + (msg || "Instalado");
                setTimeout(() => { if (item) item.remove(); }, 2000);
            } catch (e) {
                alert("No se pudo instalar: " + (e.message || e));
                btn.disabled = false;
                btn.innerHTML = `${icon("system_update")} Instalar`;
            }
        };
    });
}

// ── Actualizaciones en Linux ────────────────────────────────────────────
// Detecta el gestor de la distro (sys_linux_updates_info), revisa cada
// fuente en paralelo sin permisos (sys_linux_updates_check) y ejecuta las
// marcadas en la terminal del usuario (sys_linux_updates_run).
async function doCheckLinuxUpdates() {
    const btn = q("sis-upd-check-btn");
    const list = q("sis-upd-list");
    if (S.checkingUpd) return;
    S.checkingUpd = true;
    btn.disabled = true;
    btn.innerHTML = `${icon("refresh")} Revisando…`;
    q("sis-upd-run-btn").classList.add("hidden");
    let info;
    try {
        info = await invoke("sys_linux_updates_info");
    } catch (e) {
        list.innerHTML = `<div class="sis-empty">${escHtml(String(e.message || e))}</div>`;
        S.checkingUpd = false;
        btn.disabled = false;
        btn.innerHTML = `${icon("system_update")} Revisar actualizaciones`;
        return;
    }
    S.updInfo = info;
    q("sis-upd-reboot").classList.toggle("hidden", !info.reboot_required);
    const termTxt = info.terminal ? `Terminal: ${escHtml(info.terminal)}` : "No se encontró ninguna terminal, no se podrá actualizar desde aquí";
    list.innerHTML = `<div class="sis-hint">${escHtml(info.distro)} · ${termTxt}</div>` + info.sources.map(src => `
        <div class="sis-upd-item" data-upd="${escHtml(src.id)}">
            <label class="sis-upd-head">
                <input type="checkbox" data-upd-check ${src.default_on ? "checked" : ""} ${info.terminal ? "" : "disabled"}/>
                <span class="sis-upd-title">${escHtml(src.label)}</span>
                <span class="sis-badge" data-upd-badge>${src.run_only ? "Sin revisión previa" : "Revisando…"}</span>
            </label>
            <div class="sis-upd-detail">${escHtml(src.detail)}</div>
            ${src.command.length < 90 ? `<div class="sis-upd-cmd"><code>${escHtml(src.command)}</code></div>` : ""}
            <div data-upd-extra></div>
        </div>`).join("");
    q("sis-upd-run-btn").classList.toggle("hidden", !info.terminal);

    await Promise.all(info.sources.filter(s => !s.run_only).map(async src => {
        const item = list.querySelector(`[data-upd="${src.id}"]`);
        if (!item) return;
        const badge = item.querySelector("[data-upd-badge]");
        const extra = item.querySelector("[data-upd-extra]");
        const box = item.querySelector("[data-upd-check]");
        try {
            const r = await invoke("sys_linux_updates_check", { id: src.id });
            const n = r.count;
            if (r.status === "uptodate") {
                badge.textContent = "Al día";
                badge.classList.add("ok");
                if (box) box.checked = false;
            } else {
                badge.textContent = n == null ? "Hay novedades" : (n === 1 ? "1 pendiente" : `${n} pendientes`);
                badge.classList.add("warn");
                if (box && src.default_on) box.checked = true;
            }
            let html = "";
            if (r.items && r.items.length) {
                html += `<details class="sis-upd-more"><summary>Ver lista</summary><div class="sis-upd-pkgs">${r.items.map(i => `<div>${escHtml(i)}</div>`).join("")}</div></details>`;
            }
            if (r.note) html += `<div class="sis-upd-note">${escHtml(r.note)}</div>`;
            extra.innerHTML = html;
        } catch (e) {
            badge.textContent = "No se pudo revisar";
            badge.classList.add("err");
            extra.innerHTML = `<div class="sis-upd-note">${escHtml(String(e.message || e))}</div>`;
        }
    }));
    S.checkingUpd = false;
    btn.disabled = false;
    btn.innerHTML = `${icon("refresh")} Volver a revisar`;
}

async function doRunLinuxUpdates() {
    const ids = Array.from(document.querySelectorAll("#sis-upd-list [data-upd]"))
        .filter(it => it.querySelector("[data-upd-check]")?.checked)
        .map(it => it.dataset.upd);
    if (!ids.length) { alert("Marca al menos una fuente para actualizar."); return; }
    const hint = q("sis-upd-hint");
    try {
        const term = await invoke("sys_linux_updates_run", { ids });
        hint.textContent = `Se abrió ${term}. Ahí te pide la contraseña y verás el avance. Cuando termine, pulsa "Volver a revisar".`;
    } catch (e) {
        alert("No se pudo abrir la terminal: " + (e.message || e));
    }
}

// ── Info del sistema ─────────────────────────────────────────────────────
async function doCopySpecs() {
    const btn = q("sis-copy-specs-btn");
    const box = q("sis-specs-box");
    if (!btn) return;
    const original = btn.innerHTML;
    btn.disabled = true;
    try {
        const text = await invoke("sys_specs_text");
        if (box) box.textContent = text;
        await window.AtelierClipboard.writeText(text);
        btn.innerHTML = `${icon("check_circle")} ¡Copiado!`;
    } catch (e) {
        alert("No se pudo obtener la info del sistema: " + (e.message || e));
    }
    setTimeout(() => { btn.innerHTML = original; btn.disabled = false; }, 1600);
}

// ── Procesos ──────────────────────────────────────────────────────────────
// NUEVO: lista tipo administrador de tareas -- refresco liviano cada 2.5s
// mientras la sección esté visible, con un filtro heurístico (no es un
// antivirus) que marca procesos que se hacen pasar por algo oficial (ver
// check_suspicious en systool.rs) para que el usuario mire más de cerca.
// GPU por proceso viaja en su PROPIO timer, más lento (ver
// refreshGpuPerProcess) -- pedirlo shelleando PowerShell en cada refresco
// de 2.5s metería demasiada latencia justo donde tiene que sentirse
// instantáneo (escribir en el filtro, por ejemplo).
const PROC_COLUMN_LABELS = { name: "Nombre", cpu: "CPU", gpu: "GPU", ram: "RAM", disk: "Disco" };

function fmtMb(v) { return v >= 1024 ? `${(v / 1024).toFixed(1)} GB` : `${v.toFixed(0)} MB`; }
function fmtKbps(v) {
    if (v === null || v === undefined) return "-";
    return v >= 1024 ? `${(v / 1024).toFixed(1)} MB/s` : `${v.toFixed(0)} KB/s`;
}

async function refreshProcesses() {
    let procs = [];
    try { procs = await invoke("sys_list_processes"); } catch (e) { return; }
    S.processes = procs;
    // NUEVO (pedido del usuario -- panel visual de disco en tiempo real):
    // no hay un contador de "disco total del sistema" del lado del
    // backend (sysinfo no lo expone) -- se aproxima sumando el KB/s de
    // CADA proceso, que ya se pedía de todos modos para la columna de
    // Disco de esta misma lista. No cuenta actividad de procesos sin
    // permiso para leer su E/S (ver disk_kbps en systool.rs), así que es
    // un piso, no un número exacto -- aun así, sirve perfecto como
    // indicador de actividad relativa en el tiempo.
    const totalDiskKbps = procs.reduce((sum, p) => sum + (p.disk_kbps || 0), 0);
    pushPerfSample("disk", totalDiskKbps);
    renderProcesses();
}

async function refreshGpuPerProcess() {
    try { S.gpuPerProcess = await invoke("sys_gpu_per_process"); } catch (e) { return; }
    renderProcesses();
}

// NUEVO (bug reportado -- "demora alrededor de 2s entre cada
// actualización"): bajado de 2500 a 1300ms -- se puede achicar sin miedo
// porque el otro lado (sys_list_processes) ahora normaliza el % de CPU
// contra el total de núcleos en vez de por núcleo individual (ver el
// comentario junto a PROC_CPU_COUNT en systool.rs), así que sondear más
// seguido ya no amplifica ruido, solo hace que la lista se sienta más viva.
function startProcessPolling() {
    clearInterval(S.procPollTimer);
    clearInterval(S.gpuPollTimer);
    refreshProcesses();
    refreshGpuPerProcess();
    S.procPollTimer = setInterval(refreshProcesses, 1300);
    S.gpuPollTimer = setInterval(refreshGpuPerProcess, 5000);
}

function stopProcessPolling() {
    clearInterval(S.procPollTimer);
    clearInterval(S.gpuPollTimer);
    S.procPollTimer = null;
    S.gpuPollTimer = null;
}

// FIX (bug reportado -- "sale una mano al poner el mouse encima de un
// proceso"): eso era el cursor "grab" del arrastrar-para-reordenar
// columnas -- reemplazado por lo que el usuario pidió en su lugar: un
// clic en un encabezado ordena la lista por esa columna (alfabético para
// Nombre, numérico para el resto), otro clic invierte el sentido. El
// orden de las columnas en sí queda fijo (ya no hace falta arrastrar
// nada).
function setProcSort(col) {
    if (S.procSortCol === col) {
        S.procSortDir = S.procSortDir === "asc" ? "desc" : "asc";
    } else {
        S.procSortCol = col;
        S.procSortDir = col === "name" ? "asc" : "desc"; // texto arranca A-Z, números arrancan de mayor a menor (lo más útil de entrada)
    }
    renderProcessHeader();
    renderProcesses();
}

function renderProcessHeader() {
    const head = q("sis-proc-head");
    if (!head) return;
    head.innerHTML = S.procColumns.map(col => {
        const active = S.procSortCol === col;
        const arrow = active ? (S.procSortDir === "asc" ? "▲" : "▼") : "";
        return `<div class="sis-proc-col-head${active ? " sis-proc-col-head--active" : ""}" data-col="${col}" title="Ordenar por ${escHtml((PROC_COLUMN_LABELS[col] || col).toLowerCase())}">
            <span>${escHtml(PROC_COLUMN_LABELS[col] || col)}</span>${arrow ? `<span class="sis-proc-sort-arrow">${arrow}</span>` : ""}
        </div>`;
    }).join("") + `<div class="sis-proc-col-head sis-proc-col-head--actions">Acciones</div>`;
    head.querySelectorAll("[data-col]").forEach(el => {
        el.onclick = () => setProcSort(el.dataset.col);
    });
}

// NUEVO (pedido del usuario -- "añádele los iconos a cada proceso"):
// mismo mecanismo "pista + caché compartida" que ya usaba Desinstalación
// profunda (_programIconCache, ver renderInstalledPrograms) -- p.path si
// se pudo resolver (más preciso), si no p.name como respaldo. Reusar la
// MISMA caché entre las dos secciones es a propósito: si "firefox" está
// instalado Y corriendo a la vez, el ícono ya extraído para una sirve
// gratis para la otra.
function paintProcessIcons(wrap) {
    wrap.querySelectorAll("[data-proc-icon]").forEach(slot => {
        const key = slot.dataset.procIcon;
        if (!key) return;
        const paint = dataUrl => { if (dataUrl) slot.innerHTML = `<img src="${dataUrl}" alt="">`; };
        if (_programIconCache[key] !== undefined) { paint(_programIconCache[key]); return; }
        invoke("sys_program_icon", { iconSource: key })
            .then(dataUrl => { _programIconCache[key] = dataUrl || null; paint(dataUrl); })
            .catch(() => { _programIconCache[key] = null; });
    });
}

function procCellHtml(p, col) {
    switch (col) {
        case "name":
            // FIX (bug reportado -- "dice 'se parece mucho a' pero no dice a
            // qué"): antes el motivo vivía DENTRO del mismo contenedor que ya
            // tenía white-space:nowrap + text-overflow:ellipsis para el
            // nombre -- con un nombre largo, apenas quedaba lugar y el texto
            // del motivo se cortaba a los pocos caracteres (a veces justo
            // después de la comilla de apertura, pareciendo vacío). Ahora
            // nombre y motivo son dos líneas separadas, cada una con su
            // propio recorte + el texto completo siempre disponible al
            // pasar el mouse (title=), en vez de compartir una sola línea
            // angosta entre los dos.
            return `<div class="sis-proc-name-cell">
                <span class="sis-proc-icon" data-proc-icon="${escHtml(p.path || p.name)}">${icon("apps")}</span>
                <div class="sis-proc-name-text">
                    <div class="sis-proc-name" title="${escHtml(p.path || "")}">
                        ${p.suspicious ? icon("warning") : ""}${escHtml(p.name)}
                    </div>
                    ${p.suspicious ? `<div class="sis-proc-reason" title="${escHtml(p.suspicious_reason || "")}">${escHtml(p.suspicious_reason || "")}</div>` : ""}
                </div>
            </div>`;
        case "cpu":
            return `<div class="sis-proc-num">${p.cpu_percent.toFixed(0)}%</div>`;
        case "gpu": {
            const g = S.gpuPerProcess[p.pid];
            return `<div class="sis-proc-num">${g !== undefined ? g.toFixed(0) + "%" : "-"}</div>`;
        }
        case "ram":
            return `<div class="sis-proc-num">${fmtMb(p.mem_mb)}</div>`;
        case "disk":
            return `<div class="sis-proc-num">${fmtKbps(p.disk_kbps)}</div>`;
        default:
            return "";
    }
}

// NUEVO (pedido del usuario -- click-to-sort): compara dos procesos por
// la columna/sentido activos -- texto se compara como texto, todo lo
// demás como número (GPU/Disco sin dato -- undefined/null -- se tratan
// como -1, así quedan siempre al final sea cual sea el sentido).
function compareProcesses(a, b) {
    const col = S.procSortCol;
    const dir = S.procSortDir === "asc" ? 1 : -1;
    let va, vb;
    switch (col) {
        case "name": va = a.name.toLowerCase(); vb = b.name.toLowerCase(); break;
        case "cpu": va = a.cpu_percent; vb = b.cpu_percent; break;
        case "gpu": va = S.gpuPerProcess[a.pid] ?? -1; vb = S.gpuPerProcess[b.pid] ?? -1; break;
        case "ram": va = a.mem_mb; vb = b.mem_mb; break;
        case "disk": va = a.disk_kbps ?? -1; vb = b.disk_kbps ?? -1; break;
        default: return 0;
    }
    if (va < vb) return -1 * dir;
    if (va > vb) return 1 * dir;
    return 0;
}

function renderProcesses() {
    const wrap = q("sis-proc-list");
    if (!wrap) return;
    const filter = S.procFilter.trim().toLowerCase();
    let rows = S.processes.filter(p => !filter || p.name.toLowerCase().includes(filter));
    if (S.suspiciousOnly) rows = rows.filter(p => p.suspicious);
    // NUEVO (pedido del usuario -- "separa los procesos del sistema en
    // una pestaña separada"): sub-pestaña DENTRO de esta sección -- ver
    // p.is_system (systool.rs) y el selector "Mis procesos"/"Procesos
    // del sistema" en el HTML (render()).
    rows = rows.filter(p => (S.procSubTab === "system") === !!p.is_system);
    rows = [...rows].sort(compareProcesses);
    const susCount = rows.filter(p => p.suspicious).length;
    const badge = q("sis-proc-susbadge");
    if (badge) {
        badge.textContent = susCount > 0 ? `${susCount} para revisar` : "";
        badge.classList.toggle("hidden", susCount === 0);
    }
    const userCount = S.processes.filter(p => !p.is_system).length;
    const systemCount = S.processes.filter(p => p.is_system).length;
    const userBtn = q("sis-procsub-user"), sysBtn = q("sis-procsub-system");
    if (userBtn) userBtn.textContent = `Mis procesos (${userCount})`;
    if (sysBtn) sysBtn.textContent = `Procesos del sistema (${systemCount})`;
    if (!rows.length) {
        wrap.innerHTML = `<div class="sis-empty">Sin procesos que coincidan.</div>`;
        return;
    }
    wrap.innerHTML = rows.slice(0, 200).map(p => `
        <div class="sis-proc-row${p.suspicious ? " sis-proc-row--sus" : ""}" data-pid="${p.pid}">
            ${S.procColumns.map(col => procCellHtml(p, col)).join("")}
            <div class="sis-proc-actions">
                ${p.suspicious ? `<button type="button" class="sis-btn sis-btn-small" data-verifypid="${p.pid}" title="Buscar el hash de este archivo en VirusTotal">${icon("bug_report")}</button>` : ""}
                <button type="button" class="sis-btn sis-btn-small" data-locatepid="${p.pid}" title="Abrir la carpeta que lo contiene">${icon("apps")}</button>
                <button type="button" class="sis-btn sis-btn-danger sis-btn-small" data-killpid="${p.pid}">Terminar</button>
            </div>
        </div>`).join("");

    paintProcessIcons(wrap);

    wrap.querySelectorAll("[data-killpid]").forEach(btn => {
        btn.onclick = async () => {
            const pid = parseInt(btn.dataset.killpid, 10);
            if (!confirm("¿Terminar este proceso? Puedes perder trabajo sin guardar en ese programa.")) return;
            btn.disabled = true;
            try { await invoke("sys_kill_process", { pid }); await refreshProcesses(); }
            catch (e) { alert("No se pudo terminar: " + (e.message || e)); btn.disabled = false; }
        };
    });

    // NUEVO (pedido del usuario -- "alguna herramienta para verificar si
    // ese proceso es real o no"): calcula el hash SHA256 del ejecutable
    // aquí mismo (sin mandar el archivo a ningún lado) y abre su ficha en
    // VirusTotal, que YA lo tiene indexado por hash si alguna vez lo vio
    // -- si no lo conoce, VirusTotal ofrece subirlo ahí mismo, decisión
    // del usuario, no algo que dispare esta app sola.
    wrap.querySelectorAll("[data-verifypid]").forEach(btn => {
        btn.onclick = async () => {
            const pid = parseInt(btn.dataset.verifypid, 10);
            const p = S.processes.find(x => x.pid === pid);
            if (!p || !p.path) { alert("No se pudo obtener la ruta de este proceso -- puede ser un proceso protegido del sistema (prueba abrir Atelier como administrador), o puede que ya haya cerrado."); return; }
            const original = btn.innerHTML;
            btn.disabled = true;
            btn.textContent = "…";
            try {
                const hash = await invoke("sys_process_file_hash", { path: p.path });
                await invoke("open_url", { url: `https://www.virustotal.com/gui/file/${hash}` });
            } catch (e) {
                alert("No se pudo verificar: " + (e.message || e));
            }
            btn.disabled = false;
            btn.innerHTML = original;
        };
    });

    wrap.querySelectorAll("[data-locatepid]").forEach(btn => {
        btn.onclick = async () => {
            const pid = parseInt(btn.dataset.locatepid, 10);
            const p = S.processes.find(x => x.pid === pid);
            if (!p || !p.path) { alert("No se pudo obtener la ruta de este proceso -- puede ser un proceso protegido del sistema (prueba abrir Atelier como administrador), o puede que ya haya cerrado."); return; }
            try { await invoke("sys_open_file_location", { path: p.path }); }
            catch (e) { alert("No se pudo abrir la carpeta: " + (e.message || e)); }
        };
    });
}

// ── Impulsar (temporales + apps de inicio) ──────────────────────────────
async function refreshTempInfo() {
    const box = q("sis-temp-info");
    if (box) box.textContent = "Calculando…";
    try { S.tempInfo = await invoke("sys_scan_temp"); } catch (e) { S.tempInfo = null; }
    if (box) {
        box.textContent = S.tempInfo
            ? `${S.tempInfo.total_mb.toFixed(0)} MB en ${S.tempInfo.file_count} archivos temporales`
            : "No se pudo calcular";
    }
}

async function doCleanTemp() {
    const btn = q("sis-clean-temp-btn");
    if (S.cleaningTemp) return;
    if (!(await confirmModal("¿Borrar los archivos temporales? Los que estén en uso por otro programa se saltean solos."))) return;
    S.cleaningTemp = true;
    // NUEVO (pedido del usuario -- "dale animaciones"): el ícono gira
    // mientras limpia (misma clase que ya usa el spinner de refresh de
    // otras secciones) en vez de quedarse estático con solo el texto
    // cambiando.
    if (btn) { btn.disabled = true; btn.classList.add("sis-btn--busy"); btn.innerHTML = `${icon("cleaning_services")} Limpiando…`; }
    try {
        const result = await invoke("sys_clean_temp");
        toast(`Se liberaron ${result.total_mb.toFixed(0)} MB (${result.file_count} archivos).`, "ok");
    } catch (e) {
        toast("No se pudo limpiar: " + (e.message || e), "error");
    }
    S.cleaningTemp = false;
    if (btn) { btn.disabled = false; btn.classList.remove("sis-btn--busy"); btn.innerHTML = `${icon("cleaning_services")} Limpiar temporales`; }
    refreshTempInfo();
}

async function loadStartupApps() {
    const wrap = q("sis-startup-list");
    if (wrap) wrap.innerHTML = `<div class="sis-empty">Cargando…</div>`;
    try { S.startupApps = await invoke("sys_list_startup_apps"); } catch (e) { S.startupApps = []; }
    renderStartupApps();
}

function renderStartupApps() {
    const wrap = q("sis-startup-list");
    if (!wrap) return;
    if (!S.startupApps.length) {
        wrap.innerHTML = `<div class="sis-empty">No se encontró ninguna app configurada para iniciar junto con el sistema.</div>`;
        return;
    }
    // NUEVO (pedido del usuario -- "añade un icono frente a cada app que
    // inicia junto al sistema"): mismo mecanismo de siempre -- pista +
    // caché compartida con Desinstalación/Procesos (_programIconCache).
    wrap.innerHTML = S.startupApps.map(a => `
        <div class="sis-startup-row">
            <button type="button" class="sis-toggle-btn" data-toggle-id="${escHtml(a.id)}" title="${a.enabled ? "Deshabilitar" : "Habilitar"}">
                ${icon(a.enabled ? "toggle_on" : "toggle_off")}
            </button>
            <span class="sis-startup-icon" data-proc-icon="${escHtml(a.icon_source || a.name)}">${icon("apps")}</span>
            <div class="sis-startup-info">
                <div class="sis-startup-name">${escHtml(a.name)}</div>
                <div class="sis-startup-source">${escHtml(a.source)}</div>
            </div>
        </div>`).join("");
    paintProcessIcons(wrap);
    wrap.querySelectorAll("[data-toggle-id]").forEach(btn => {
        btn.onclick = async () => {
            const id = btn.dataset.toggleId;
            const app = S.startupApps.find(a => a.id === id);
            if (!app) return;
            const newEnabled = !app.enabled;
            btn.disabled = true;
            try {
                await invoke("sys_set_startup_app_enabled", { id, enabled: newEnabled });
                app.enabled = newEnabled;
                renderStartupApps();
            } catch (e) {
                toast("No se pudo cambiar: " + (e.message || e), "error");
            }
            btn.disabled = false;
        };
    });
}

// ── Chequeo de salud ─────────────────────────────────────────────────────
async function doHealthCheck() {
    const btn = q("sis-health-btn");
    const wrap = q("sis-health-list");
    if (S.checkingHealth) return;
    S.checkingHealth = true;
    if (btn) { btn.disabled = true; btn.innerHTML = `${icon("health_and_safety")} Revisando…`; }
    if (wrap) wrap.innerHTML = `<div class="sis-empty">Revisando…</div>`;
    try { S.health = await invoke("sys_health_check"); } catch (e) { S.health = null; }
    S.checkingHealth = false;
    if (btn) { btn.disabled = false; btn.innerHTML = `${icon("health_and_safety")} Revisar todo`; }
    renderHealth();
}

// NUEVO (pedido del usuario -- "que al hacer clic me envíe a la
// herramienta para arreglar eso"): cada fila lleva la "category" que
// manda el backend (ver HealthItem en systool.rs) -- clickearla hace
// scroll suave hasta esa sección y la resalta un instante para que quede
// claro adónde saltó.
function jumpToSection(sectionId) {
    // NUEVO (pestañas): "sectionId" (recursos/impulsar/procesos) coincide
    // 1 a 1 con el id de la pestaña que contiene esa sección -- primero
    // hay que cambiar a esa pestaña (si no, el panel está oculto y
    // scrollIntoView no tiene ningún efecto visible), y RECIÉN AHÍ medir
    // la posición para el scroll -- de ahí el requestAnimationFrame, para
    // esperar a que el cambio de pestaña ya haya pintado.
    switchTab(sectionId);
    requestAnimationFrame(() => {
        const el = q(`sis-section-${sectionId}`);
        if (!el) return;
        el.scrollIntoView({ behavior: "smooth", block: "start" });
        el.classList.add("sis-section--flash");
        setTimeout(() => el.classList.remove("sis-section--flash"), 1500);
    });
}

function renderHealth() {
    const wrap = q("sis-health-list");
    if (!wrap) return;
    if (!S.health) { wrap.innerHTML = ""; return; }
    const statusIcon = s => s === "bad" ? "warning" : s === "warn" ? "warning" : "check_circle";
    wrap.innerHTML = S.health.map((h, i) => `
        <div class="sis-health-row sis-health-row--${h.status}${h.category ? " sis-health-row--clickable" : ""}" data-health-i="${i}">
            ${icon(statusIcon(h.status))}
            <div>
                <div class="sis-health-label">${escHtml(h.label)}</div>
                <div class="sis-health-detail">${escHtml(h.detail)}</div>
            </div>
        </div>`).join("");
    wrap.querySelectorAll("[data-health-i]").forEach(row => {
        const h = S.health[parseInt(row.dataset.healthI, 10)];
        if (!h || !h.category) return;
        row.onclick = () => jumpToSection(h.category);
    });
}

// ── Desinstalación profunda ──────────────────────────────────────────────
async function loadInstalledPrograms() {
    const wrap = q("sis-uninstall-list");
    if (wrap) wrap.innerHTML = `<div class="sis-empty">Cargando programas instalados…</div>`;
    try { S.installedPrograms = await invoke("sys_list_installed_programs"); } catch (e) { S.installedPrograms = []; }
    renderInstalledPrograms();
}

// NUEVO (pedido del usuario -- "que vaya cargando los íconos de cada app,
// además de que cada línea tenga intercalado un color ligeramente distinto
// para que sea más fácil reconocerlo"): caché en memoria por "icon_source"
// -- si dos programas apuntan al mismo .exe (poco común, pero pasa con
// suites que instalan varios accesos directos desde el mismo lanzador), no
// hace falta volver a leer el archivo dos veces; y si el usuario reabre
// esta sección de nuevo en la misma sesión, los íconos ya extraídos no se
// vuelven a pedir.
const _programIconCache = {};

function renderInstalledPrograms() {
    const wrap = q("sis-uninstall-list");
    if (!wrap || !S.installedPrograms) return;
    if (!S.installedPrograms.length) {
        wrap.innerHTML = `<div class="sis-empty">No se encontró la lista de programas instalados.</div>`;
        return;
    }
    // "sis-uninstall-row--alt" en las filas pares -- franjas de color
    // apenas distinto para que sea más fácil seguir una fila con la vista
    // en una lista larga, mismo recurso que cualquier tabla densa.
    wrap.innerHTML = S.installedPrograms.map((p, i) => `
        <div class="sis-uninstall-row${i % 2 ? " sis-uninstall-row--alt" : ""}">
            <div class="sis-uninstall-icon" data-icon-slot="${i}">${icon("apps")}</div>
            <div class="sis-uninstall-info">
                <div class="sis-uninstall-name">${escHtml(p.name)}</div>
                <div class="sis-uninstall-sub">${escHtml(p.publisher || "")}${p.version ? " · " + escHtml(p.version) : ""}</div>
            </div>
            <button type="button" class="sis-btn sis-btn-danger sis-btn-small" data-uninstall-i="${i}" ${p.uninstall_string ? "" : "disabled"}>${icon("delete")} Desinstalar</button>
        </div>`).join("");

    // Los íconos se piden DESPUÉS de pintar la lista (no antes) -- así la
    // lista aparece al toque con el ícono genérico de relleno, y cada
    // ícono real se va reemplazando solo, uno por uno, a medida que
    // termina de extraerse (nunca bloquea el resto de la fila).
    S.installedPrograms.forEach((p, i) => {
        if (!p.icon_source) return;
        const paint = dataUrl => {
            const slot = wrap.querySelector(`[data-icon-slot="${i}"]`);
            if (slot && dataUrl) slot.innerHTML = `<img src="${dataUrl}" alt="">`;
        };
        if (_programIconCache[p.icon_source] !== undefined) {
            paint(_programIconCache[p.icon_source]);
            return;
        }
        invoke("sys_program_icon", { iconSource: p.icon_source })
            .then(dataUrl => { _programIconCache[p.icon_source] = dataUrl || null; paint(dataUrl); })
            .catch(() => { _programIconCache[p.icon_source] = null; });
    });

    wrap.querySelectorAll("[data-uninstall-i]").forEach(btn => {
        btn.onclick = async () => {
            const p = S.installedPrograms[parseInt(btn.dataset.uninstallI, 10)];
            if (!p || !p.uninstall_string) return;
            // NUEVO: en Linux esto no abre un instalador propio con sus
            // pasos (no existe tal cosa para un paquete de pacman) -- se
            // desinstala DIRECTO aquí mismo (pkexec pide la contraseña), así
            // que el aviso de confirmación tiene que ser honesto sobre eso
            // en vez de prometer un desinstalador que nunca aparece.
            const confirmMsg = isWindows()
                ? `Se va a abrir el desinstalador de "${p.name}" -- sigue sus propios pasos. ¿Continuar?`
                : `Se va a desinstalar "${p.name}" con tu gestor de paquetes (te va a pedir la contraseña). Esto no se puede deshacer. ¿Continuar?`;
            if (!confirm(confirmMsg)) return;
            btn.disabled = true;
            try {
                await invoke("sys_launch_uninstaller", { uninstallString: p.uninstall_string });
                S.selectedProgram = p.name;
                if (isWindows()) {
                    // El desinstalador de Windows sigue corriendo por su
                    // cuenta después de que esto vuelve -- hay que darle
                    // tiempo antes de preguntar si ya terminó.
                    setTimeout(() => {
                        if (confirm(`¿Ya terminaste de desinstalar "${p.name}"? Si confirmas, busco restos que haya dejado (carpetas con nombre parecido).`)) {
                            doFindLeftovers(p.name);
                        }
                    }, 1500);
                } else {
                    // En Linux, para cuando la promesa de arriba resuelve
                    // pacman YA terminó (esto corrió bloqueado hasta el
                    // final) -- no hace falta esperar ni preguntar "¿ya
                    // terminaste?".
                    S.installedPrograms = S.installedPrograms.filter(x => x !== p);
                    renderInstalledPrograms();
                    if (confirm(`Se desinstaló "${p.name}". ¿Buscar restos de configuración que haya dejado (~/.config, ~/.local/share, ~/.cache)?`)) {
                        doFindLeftovers(p.name);
                    }
                }
            } catch (e) {
                btn.disabled = false;
                alert("No se pudo desinstalar: " + (e.message || e));
            }
        };
    });
}

async function doFindLeftovers(programName) {
    const wrap = q("sis-leftovers");
    if (wrap) wrap.innerHTML = `<div class="sis-empty">Buscando restos de "${escHtml(programName)}"…</div>`;
    let found = [];
    try { found = await invoke("sys_find_leftovers", { programName }); } catch (e) { found = []; }
    S.leftovers = found;
    renderLeftovers();
}

function renderLeftovers() {
    const wrap = q("sis-leftovers");
    if (!wrap) return;
    if (S.leftovers === null) { wrap.innerHTML = ""; return; }
    if (!S.leftovers.length) {
        wrap.innerHTML = `<div class="sis-empty">${icon("check_circle")} No se encontraron restos.</div>`;
        return;
    }
    wrap.innerHTML = `<div class="sis-hint">Revisa antes de borrar -- son coincidencias por nombre, no una confirmación de que pertenecen al programa desinstalado.</div>` +
        S.leftovers.map((path, i) => `
        <div class="sis-leftover-row">
            <div class="sis-leftover-path">${escHtml(path)}</div>
            <button type="button" class="sis-btn sis-btn-danger sis-btn-small" data-leftover-i="${i}">${icon("delete_sweep")} Borrar</button>
        </div>`).join("");
    wrap.querySelectorAll("[data-leftover-i]").forEach(btn => {
        btn.onclick = async () => {
            const path = S.leftovers[parseInt(btn.dataset.leftoverI, 10)];
            if (!confirm(`¿Borrar "${path}"? No se puede deshacer.`)) return;
            btn.disabled = true;
            try {
                await invoke("sys_delete_leftover", { path });
                S.leftovers = S.leftovers.filter(p => p !== path);
                renderLeftovers();
            } catch (e) {
                alert("No se pudo borrar: " + (e.message || e));
                btn.disabled = false;
            }
        };
    });
}

// ── Capturas / OCR / QR ──────────────────────────────────────────────────
function setCaptureBusy(busy, label) {
    document.querySelectorAll("[data-capbtn]").forEach(b => { b.disabled = busy; });
    const status = q("sis-capture-status");
    if (status) status.textContent = busy ? (label || "Selecciona una región…") : "";
}

async function doCapture(mode) {
    setCaptureBusy(true, mode === "ocr" ? "Arrastra sobre el texto…" : mode === "qr" ? "Arrastra sobre el código QR…" : "Arrastra para elegir la zona…");
    try {
        await invoke("cap_start_region_capture", { mode });
    } catch (e) {
        setCaptureBusy(false);
        alert("No se pudo iniciar la captura: " + (e.message || e));
    }
}

async function loadHotkey() {
    try { S.hotkey = await invoke("get_screenshot_hotkey_cmd"); } catch (e) { S.hotkey = "Ctrl+Alt+S"; }
    const span = q("sis-hotkey-current");
    if (span) span.textContent = S.hotkey;
}

// NUEVO (pedido del usuario -- "no hagas que el usuario escriba el atajo a
// mano, agrega un botón que detecte lo que presiona y sobreescriba el
// binding viejo solo"): en vez de un campo de texto libre (que dejaba
// escribir cualquier cosa, incluyendo combinaciones inválidas que recién se
// descubrían al fallar el guardado), este botón escucha la PRÓXIMA
// combinación de teclas real que el usuario presione y la guarda sola, sin
// un paso de "Guardar" aparte -- exactamente como graban el atajo la
// mayoría de los programas (OBS, Discord, etc).
const HOTKEY_MODIFIER_KEYS = new Set(["Control", "Alt", "Shift", "Meta", "OS"]);
function keyEventToHotkeyPart(e) {
    if (e.key.length === 1) return e.key.toUpperCase();
    const named = { " ": "Space", "Escape": "Esc", "ArrowUp": "Up", "ArrowDown": "Down", "ArrowLeft": "Left", "ArrowRight": "Right" };
    return named[e.key] || e.key;
}

let _recordingHotkey = false;
function startRecordingHotkey() {
    if (_recordingHotkey) return;
    _recordingHotkey = true;
    const btn = q("sis-hotkey-record-btn");
    const span = q("sis-hotkey-current");
    const msg = q("sis-hotkey-msg");
    const prevText = span ? span.textContent : "";
    if (span) span.textContent = "Presiona una combinación… (Esc para cancelar)";
    if (btn) btn.classList.add("sis-btn-recording");
    if (msg) msg.textContent = "";

    const finish = combo => {
        document.removeEventListener("keydown", onKeyDown, true);
        _recordingHotkey = false;
        if (btn) btn.classList.remove("sis-btn-recording");
        if (!combo) {
            if (span) span.textContent = prevText;
            return;
        }
        if (span) span.textContent = "Guardando…";
        invoke("set_screenshot_hotkey", { hotkey: combo })
            .then(() => {
                S.hotkey = combo;
                if (span) span.textContent = combo;
                if (msg) { msg.textContent = "✓ Guardado"; setTimeout(() => { msg.textContent = ""; }, 2000); }
            })
            .catch(e => {
                if (span) span.textContent = prevText;
                alert("No se pudo guardar el atajo: " + (e.message || e));
            });
    };

    function onKeyDown(e) {
        e.preventDefault();
        e.stopPropagation();
        if (e.key === "Escape") { finish(null); return; }
        // Todavía solo se apretó un modificador -- sigue esperando la
        // tecla "real" que lo acompañe.
        if (HOTKEY_MODIFIER_KEYS.has(e.key)) return;
        const parts = [];
        if (e.ctrlKey) parts.push("Ctrl");
        if (e.altKey) parts.push("Alt");
        if (e.shiftKey) parts.push("Shift");
        if (e.metaKey) parts.push("Super");
        if (!parts.length) {
            if (msg) { msg.textContent = "Necesita al menos una tecla modificadora (Ctrl/Alt/Shift/Super)"; }
            return; // sigue escuchando -- no se cancela solo por esto
        }
        parts.push(keyEventToHotkeyPart(e));
        finish(parts.join("+"));
    }

    document.addEventListener("keydown", onKeyDown, true);
}

// NUEVO: el resultado de OCR/QR llega por evento (ver la nota en
// cap_finish_region_capture, capture.rs) -- la ventanita de selección ya
// se cerró para cuando esto llega, así que se escucha aquí, en la
// herramienta Sistema (que sigue montada).
let _captureListenerWired = false;
function wireCaptureResultListener() {
    if (_captureListenerWired) return;
    _captureListenerWired = true;
    // NUEVO: "listen" no viene entre los parámetros fijos que main.js le
    // inyecta a cada ui.js (a diferencia de "invoke") -- se toma directo
    // de window.__TAURI__, mismo patrón que usan otras herramientas para
    // convertFileSrc.
    window.__TAURI__.event.listen("sys-capture-result", e => {
        setCaptureBusy(false);
        const { ok, mode, text, error } = e.payload || {};
        if (!ok) {
            if (mode !== "screenshot" || error) alert("No se pudo completar: " + (error || "error desconocido"));
            return;
        }
        if (mode === "screenshot") {
            const status = q("sis-capture-status");
            if (status) { status.textContent = "✓ Copiado al portapapeles"; setTimeout(() => { status.textContent = ""; }, 2000); }
            return;
        }
        // ocr / qr -- ya se copió el texto solo (ver capture.rs), aquí solo
        // se muestra qué se encontró.
        const box = q("sis-capture-result-box");
        if (box) {
            box.textContent = text || "";
            box.classList.remove("hidden");
        }
    });
}

// ── Renderer ─────────────────────────────────────────────────────────────
registerRenderer("sistema", {

    async render(tool, area) {
        S.tool = tool;
        toolOutput.style.display = "none";
        area.style.cssText = "flex:1;min-height:0;overflow:hidden;display:flex;flex-direction:column;padding:0;border:none;";

        await preloadIcons();

        area.innerHTML = `
<div class="sis-root">
  <div class="sis-panel">

    <div class="sis-revert-bar">
      <span class="sis-hint">Si algo de aquí abajo queda a medias (filtro de color trabado, pantalla que no vuelve a la normalidad…):</span>
      <button type="button" class="sis-btn sis-btn-danger" id="sis-revert-btn">${icon("close")} Revertir todo</button>
    </div>

    <!-- NUEVO (pedido del usuario -- "actualizar drivers" y "verificar
         procesos sospechosos" fallaban sin decir por qué): Windows le
         niega esas dos cosas a cualquier app que no corra elevada, sin
         avisar con claridad -- esta franja aparece SOLO si hace falta
         (sys_is_elevated devuelve false) y ofrece reabrir con un clic en
         vez de que el usuario tenga que acordarse de hacerlo a mano cada
         vez. -->
    <div class="sis-elevate-bar hidden" id="sis-elevate-bar">
      <span class="sis-hint">${icon("warning")} Atelier no está corriendo como administrador -- "Instalar" (drivers) y verificar algunos procesos protegidos no van a funcionar hasta que lo esté.</span>
      <button type="button" class="sis-btn" id="sis-elevate-btn">Reabrir como administrador</button>
    </div>

    <!-- NUEVO (pedido del usuario -- "hay tantas opciones en la
         herramienta de sistema, ordénalas en pestañas, como administrador
         de tareas, apariencia y demás"): selector de pestañas + un panel
         por pestaña (ver TABS/switchTab más arriba) -- las secciones de
         aquí abajo son las mismas de siempre, solo agrupadas. -->
    <div class="sis-tabs" id="sis-tabs"></div>

    <div class="sis-tab-panel" data-tab-panel="recursos">
      <div class="sis-section" id="sis-section-recursos">
        <div class="sis-section-header">${icon("developer_board")} Recursos del sistema</div>
        <div class="sis-section-body">
          <div class="sis-stat-grid" id="sis-stat-grid"></div>
          <div class="sis-disks" id="sis-disks"></div>
        </div>
      </div>

      <!-- NUEVO (pedido del usuario -- "un panel visual que me permita ver
           los procesos en tiempo real de cosas como la GPU (y su % total
           de uso), CPU, discos, etc. (Como el de Windows)"): cuatro
           gráficas en vivo, mismos datos que ya se pedían de todos modos
           (sys_snapshot + la suma de disk_kbps de cada proceso) -- ver
           pushPerfSample/renderPerfGraphs más arriba. -->
      <div class="sis-section">
        <div class="sis-section-header">${icon("monitor")} Actividad en tiempo real</div>
        <div class="sis-section-body">
          <div class="sis-perf-grid" id="sis-perf-grid">
            ${PERF_SERIES.map(s => `
              <div class="sis-perf-graph">
                <div class="sis-perf-graph-head">
                  <span class="sis-perf-graph-label" style="--sis-perf-color:${s.color}">${s.label}</span>
                  <span class="sis-perf-graph-val" id="sis-perf-${s.key}-val">-</span>
                </div>
                <canvas class="sis-perf-canvas" id="sis-perf-${s.key}"></canvas>
              </div>`).join("")}
          </div>
        </div>
      </div>

      <div class="sis-section" id="sis-section-drivers">
        <div class="sis-section-header">${icon("system_update")} Actualizaciones de drivers</div>
        <div class="sis-section-body">
          <div class="sis-hint">Busca de verdad contra Windows Update (lo mismo que "Actualizaciones opcionales" en Configuración) -- "Instalar" necesita permisos de administrador; si Atelier no corre elevado, usa "Abrir Windows Update" como alternativa (Windows pide el permiso él mismo).</div>
          <div class="sis-row">
            <button type="button" class="sis-btn sis-btn-primary" id="sis-driver-search-btn">${icon("system_update")} Buscar actualizaciones</button>
            <button type="button" class="sis-btn" id="sis-driver-winupdate-btn">${icon("link")} Abrir Windows Update</button>
          </div>
          <div class="sis-driver-list" id="sis-driver-list"></div>
        </div>
      </div>

      <!-- Linux: los drivers van junto con el resto del sistema, así que en
           vez de la sección de Windows Update se muestra esta, que revisa y
           ejecuta las actualizaciones con el gestor real de la distro. -->
      <div class="sis-section hidden" id="sis-section-drivers-linux">
        <div class="sis-section-header">${icon("system_update")} Actualizaciones</div>
        <div class="sis-section-body">
          <div class="sis-hint" id="sis-upd-hint">Revisa lo pendiente en el sistema, las apps y el firmware. Revisar no pide contraseña; al actualizar se abre tu terminal y ahí se la pide sudo.</div>
          <div class="sis-row">
            <button type="button" class="sis-btn sis-btn-primary" id="sis-upd-check-btn">${icon("system_update")} Revisar actualizaciones</button>
            <button type="button" class="sis-btn hidden" id="sis-upd-run-btn">${icon("system_update")} Actualizar lo marcado</button>
          </div>
          <div class="sis-upd-banner hidden" id="sis-upd-reboot">${icon("warning")} Hay que reiniciar para terminar una actualización anterior.</div>
          <div class="sis-driver-list" id="sis-upd-list"></div>
        </div>
      </div>

      <div class="sis-section">
        <div class="sis-section-header">${icon("content_copy")} Info del sistema</div>
        <div class="sis-section-body">
          <div class="sis-row">
            <button type="button" class="sis-btn" id="sis-copy-specs-btn">${icon("content_copy")} Copiar info del sistema</button>
          </div>
          <div class="sis-specs-box" id="sis-specs-box">Toca "Copiar info del sistema" para verla aquí.</div>
        </div>
      </div>
    </div>

    <div class="sis-tab-panel" data-tab-panel="procesos">
      <div class="sis-section" id="sis-section-procesos">
        <div class="sis-section-header">${icon("list")} Procesos activos <span class="sis-badge hidden" id="sis-proc-susbadge"></span></div>
        <div class="sis-section-body">
          <!-- NUEVO (pedido del usuario -- "separa los procesos del
               sistema en una pestaña separada más abajo, para que no se
               mezclen con los procesos con los que uno sí suele
               trabajar"): sub-selector -- ver p.is_system (systool.rs). -->
          <div class="sis-segmented" id="sis-proc-subtabs">
            <button type="button" class="sis-btn sis-btn-toggle active" id="sis-procsub-user" data-procsub="user">Mis procesos</button>
            <button type="button" class="sis-btn sis-btn-toggle" id="sis-procsub-system" data-procsub="system">Procesos del sistema</button>
          </div>
          <div class="sis-row">
            <input type="text" class="sis-input" id="sis-proc-filter" placeholder="Filtrar por nombre…" style="flex:1;">
            <label class="sis-check" style="white-space:nowrap;">
              <input type="checkbox" id="sis-proc-sus-only">
              <span>Solo sospechosos</span>
            </label>
          </div>
          <div class="sis-hint">Los marcados en amarillo tienen un nombre o una ruta inusual para lo que dicen ser -- no es un antivirus, es una señal para mirar más de cerca. Haz clic en un encabezado para ordenar por esa columna (de nuevo invierte el sentido).</div>
          <div class="sis-proc-table">
            <div class="sis-proc-head" id="sis-proc-head"></div>
            <div class="sis-proc-list" id="sis-proc-list"></div>
          </div>
        </div>
      </div>
    </div>

    <div class="sis-tab-panel" data-tab-panel="pantalla">
      <div class="sis-section">
        <div class="sis-section-header">${icon("brightness_6")} Brillo de pantalla</div>
        <div class="sis-section-body" id="sis-monitors"></div>
      </div>

      <div class="sis-section">
        <div class="sis-section-header">${icon("visibility_off")} Pantallas</div>
        <div class="sis-section-body">
          <div class="sis-hint">Pone todas las pantallas en negro hasta que hagas clic o toques una tecla -- ningún clic accidental le llega a lo que tengas abierto debajo.</div>
          <div class="sis-row">
            <button type="button" class="sis-btn sis-btn-primary" id="sis-suspend-btn">${icon("visibility_off")} Suspender pantallas</button>
          </div>
          <div class="sis-hint" style="margin-top:6px;">Filtro de color de pantalla (se apaga solo al cerrar Atelier):</div>
          <div class="sis-segmented" id="sis-color-modes"></div>
          <!-- NUEVO (pedido del usuario -- "arreglar píxeles muertos"): abre
               una ventanita aparte, sin bordes y siempre encima (ver
               sys_open_dead_pixel_fixer, systool.rs), con ruido de colores
               cambiando todo el tiempo -- se arrastra tomándola de
               cualquier punto (no solo un borde) para ponerla justo sobre
               el píxel sospechoso, y con doble clic pasa a pantalla
               completa de verdad (un clic, espacio o Enter la vuelve a
               bajar). Ver deadpixel.html para el detalle. -->
          <div class="sis-hint" style="margin-top:6px;">Ruido de colores para intentar destrabar un píxel muerto/pegado:</div>
          <div class="sis-row">
            <button type="button" class="sis-btn" id="sis-deadpixel-btn">${icon("monitor")} Arreglar píxeles muertos</button>
          </div>
        </div>
      </div>
    </div>

    <div class="sis-tab-panel" data-tab-panel="energia">
      <div class="sis-section">
        <div class="sis-section-header">${icon("local_cafe")} Energía</div>
        <div class="sis-section-body">
          <label class="sis-check">
            <input type="checkbox" id="sis-keep-awake">
            <span>Mantener la PC despierta (no suspender ni apagar la pantalla) mientras Atelier esté abierto</span>
          </label>
        </div>
      </div>

      <!-- NUEVO (pedido del usuario -- botón para apagar el PC en X tiempo,
           con contador y opción de cancelar desde aquí mismo). A propósito
           programa el apagado REAL del sistema operativo (ver
           sys_schedule_shutdown, systool.rs) en vez de un timer interno de
           esta app -- así sigue en pie aunque cierres Atelier antes de
           que llegue la hora, que es todo el sentido de "programar" un
           apagado. El contador de aquí es solo visual. -->
      <div class="sis-section">
        <div class="sis-section-header">${icon("power_settings_new")} Apagar el equipo</div>
        <div class="sis-section-body">
          <div class="sis-hint">Programa un apagado real -- sigue en pie aunque cierres Atelier. Se puede cancelar en cualquier momento desde aquí.</div>

          <div id="sis-shutdown-idle">
            <div class="sis-segmented" id="sis-shutdown-presets"></div>
            <div class="sis-row" style="margin-top:8px;">
              <input type="number" min="1" step="1" class="sis-input" id="sis-shutdown-custom" placeholder="Minutos" style="max-width:110px;">
              <button type="button" class="sis-btn sis-btn-primary" id="sis-shutdown-start-btn">${icon("power_settings_new")} Programar apagado</button>
            </div>
          </div>

          <div id="sis-shutdown-active" class="hidden">
            <div class="sis-shutdown-countdown" id="sis-shutdown-countdown">--:--</div>
            <div class="sis-row">
              <button type="button" class="sis-btn sis-btn-danger" id="sis-shutdown-cancel-btn">${icon("stop_circle")} Cancelar apagado</button>
            </div>
          </div>
        </div>
      </div>
    </div>

    <div class="sis-tab-panel" data-tab-panel="impulsar">
      <div class="sis-section" id="sis-section-impulsar">
        <div class="sis-section-header">${icon("rocket_launch")} Impulsar</div>
        <div class="sis-section-body">
          <div class="sis-field">
            <label class="sis-label">Archivos temporales</label>
            <div class="sis-row">
              <span class="sis-hint" id="sis-temp-info">Calculando…</span>
            </div>
            <div class="sis-row">
              <button type="button" class="sis-btn sis-btn-primary" id="sis-clean-temp-btn">${icon("cleaning_services")} Limpiar temporales</button>
            </div>
          </div>
          <div class="sis-field">
            <label class="sis-label">Apps al iniciar el sistema</label>
            <!-- NUEVO (pedido del usuario -- "no sé si esto realmente se
                 aplica a mi Linux, pues cuando enciendo el PC se reabren
                 todas las apps que ya tenía abiertas"): esa reapertura es
                 la RESTAURACIÓN DE SESIÓN de tu escritorio (KDE/GNOME/etc
                 recuerdan qué tenías abierto y lo vuelven a abrir solos) --
                 un mecanismo TOTALMENTE distinto de esta lista, que son
                 las apps registradas para arrancar SOLAS vía el estándar
                 de "autostart" (.desktop en autostart) sin depender de
                 qué tenías abierto la vez anterior. Por eso esta lista
                 puede verse corta/vacía aunque tu PC "abra todo de
                 nuevo" -- son dos cosas separadas, no un error de aquí. -->
            <div class="sis-hint">Estas son las apps registradas para iniciar SOLAS junto con el sistema (el estándar "autostart" de Linux) -- si además notas que se reabren las apps que tenías abiertas la última vez, eso es la RESTAURACIÓN DE SESIÓN de tu escritorio (KDE/GNOME/etc.), un mecanismo aparte que no se controla desde aquí.</div>
            <div class="sis-startup-list" id="sis-startup-list"></div>
          </div>
        </div>
      </div>
    </div>

    <div class="sis-tab-panel" data-tab-panel="salud">
      <div class="sis-section">
        <div class="sis-section-header">${icon("health_and_safety")} Chequeo de salud</div>
        <div class="sis-section-body">
          <div class="sis-row">
            <button type="button" class="sis-btn sis-btn-primary" id="sis-health-btn">${icon("health_and_safety")} Revisar todo</button>
          </div>
          <div class="sis-health-list" id="sis-health-list"></div>
        </div>
      </div>
    </div>

    <div class="sis-tab-panel" data-tab-panel="desinstalar">
      <div class="sis-section">
        <div class="sis-section-header">${icon("delete_sweep")} Desinstalación profunda</div>
        <div class="sis-section-body">
          <div class="sis-hint">Abre el desinstalador propio de cada programa (nunca uno silencioso) y, si quieres, busca después carpetas que le hayan quedado sueltas.</div>
          <div class="sis-uninstall-list" id="sis-uninstall-list"></div>
          <div class="sis-leftovers" id="sis-leftovers"></div>
        </div>
      </div>
    </div>

    <div class="sis-tab-panel" data-tab-panel="capturas">
      <div class="sis-section">
        <div class="sis-section-header">${icon("photo_camera")} Capturas, texto y códigos QR</div>
        <div class="sis-section-body">
          <div class="sis-hint">Todo va directo al portapapeles -- nunca se guarda un archivo en el disco (salvo un PNG temporal y efímero que el reconocimiento de texto necesita para leer la imagen, borrado apenas termina).</div>
          <!-- NUEVO (pedido del usuario -- "no quiero tener que ir hasta la
               herramienta para capturar una ventana"): la selección de
               ventana ahora vive DENTRO de la superposición oscura misma
               (capture.html) -- pasas el mouse por encima y se resalta, clic
               para capturarla -- así que el desplegable aparte que había aquí
               (elegir de una lista + botón "Copiar") quedó redundante, era
               una segunda forma de hacer lo mismo pero más lenta. Se sacó. -->
          <div class="sis-row">
            <button type="button" class="sis-btn sis-btn-primary" id="sis-cap-screenshot-btn" data-capbtn>${icon("photo_camera")} Capturar pantalla</button>
            <button type="button" class="sis-btn" id="sis-cap-ocr-btn" data-capbtn>${icon("text_fields")} Escanear texto (OCR)</button>
            <button type="button" class="sis-btn" id="sis-cap-qr-btn" data-capbtn>${icon("qr_code_scanner")} Escanear código QR</button>
          </div>
          <div class="sis-hint">Cada botón abre la misma superposición oscura, con un selector arriba para elegir entre región (arrastrar) o ventana (pasar el mouse y hacer clic).</div>
          <span class="sis-hint" id="sis-capture-status"></span>
          <div class="sis-specs-box hidden" id="sis-capture-result-box"></div>

          <div class="sis-field">
            <label class="sis-label">${icon("keyboard")} Atajo global para "Capturar región"</label>
            <div class="sis-row">
              <button type="button" class="sis-btn" id="sis-hotkey-record-btn">${icon("keyboard")} <span id="sis-hotkey-current">Ctrl+Alt+S</span></button>
              <span class="sis-hint" id="sis-hotkey-msg"></span>
            </div>
            <div class="sis-hint">Funciona aunque Atelier no tenga el foco. Toca el botón y presiona la combinación que quieras usar (con al menos una tecla modificadora -- Ctrl, Alt, Shift o Super).</div>
          </div>
        </div>
      </div>
    </div>

  </div>
</div>`;

        // NUEVO (pestañas): arranca en la última pestaña que el usuario
        // dejó abierta (localStorage).
        let initialTab = "recursos";
        try {
            const saved = localStorage.getItem(TAB_STORAGE_KEY);
            if (saved && TABS.some(t => t.id === saved)) initialTab = saved;
        } catch (e) { /* sin acceso a localStorage -- se queda con el default */ }
        S.activeTab = initialTab;
        renderTabBar();
        switchTab(initialTab);
        // NUEVO ("Administrador de tareas" desde la bandeja): Sistema es
        // una herramienta "persistente" -- este render() corre UNA sola
        // vez por sesión, después de eso mostrar el panel de vuelta pasa
        // por onShow() (ver más abajo), o directamente por NADA si ya
        // estaba a la vista cuando se clickeó la bandeja (main.js corta
        // camino ahí, ver selectTool). applyPendingTabJump() se llama
        // aquí Y en esos otros dos casos para cubrir los tres -- es un
        // PULL (sys_take_pending_tab), no un evento más, así que no
        // importa el orden de llegada ni si esto corre antes de que la
        // pestaña siquiera exista.
        applyPendingTabJump();
        wireTrayTabListener();

        q("sis-revert-btn").onclick = doRevertAll;
        q("sis-elevate-btn").onclick = doRestartElevated;
        checkElevation();
        q("sis-suspend-btn").onclick = doSuspend;
        q("sis-deadpixel-btn").onclick = () => {
            invoke("sys_open_dead_pixel_fixer").catch(e => alert("No se pudo abrir la ventana de píxeles muertos: " + (e.message || e)));
        };
        // NUEVO: la sección de drivers de Windows Update no aplica en
        // Linux (ver sys_search_driver_updates, systool.rs) -- se muestra
        // el aviso corto en su lugar en vez de dejar botones que siempre
        // van a fallar.
        q("sis-section-drivers").classList.toggle("hidden", !isWindows());
        q("sis-section-drivers-linux").classList.toggle("hidden", isWindows());
        q("sis-upd-check-btn").onclick = doCheckLinuxUpdates;
        q("sis-upd-run-btn").onclick = doRunLinuxUpdates;
        q("sis-driver-search-btn").onclick = doSearchDrivers;
        q("sis-driver-winupdate-btn").onclick = () => invoke("sys_open_windows_update").catch(e => alert("No se pudo abrir Windows Update: " + (e.message || e)));
        q("sis-copy-specs-btn").onclick = doCopySpecs;
        q("sis-keep-awake").onchange = e => {
            S.keepAwake = e.target.checked;
            invoke("sys_set_keep_awake", { enabled: S.keepAwake }).catch(() => {});
        };
        renderShutdownPresets();
        q("sis-shutdown-start-btn").onclick = () => {
            const v = parseInt(q("sis-shutdown-custom").value, 10);
            if (!v || v <= 0) { alert("Ingresa una cantidad de minutos válida."); return; }
            startShutdownTimer(v);
        };
        q("sis-shutdown-cancel-btn").onclick = cancelShutdownTimer;
        q("sis-proc-filter").oninput = e => { S.procFilter = e.target.value; renderProcesses(); };
        q("sis-proc-sus-only").onchange = e => { S.suspiciousOnly = e.target.checked; renderProcesses(); };
        q("sis-proc-subtabs").querySelectorAll("[data-procsub]").forEach(btn => {
            btn.onclick = () => {
                S.procSubTab = btn.dataset.procsub;
                q("sis-proc-subtabs").querySelectorAll("[data-procsub]").forEach(b => b.classList.toggle("active", b === btn));
                renderProcesses();
            };
        });
        renderProcessHeader();
        q("sis-clean-temp-btn").onclick = doCleanTemp;
        q("sis-health-btn").onclick = doHealthCheck;
        q("sis-cap-screenshot-btn").onclick = () => doCapture("screenshot");
        q("sis-cap-ocr-btn").onclick = () => doCapture("ocr");
        q("sis-cap-qr-btn").onclick = () => doCapture("qr");
        q("sis-hotkey-record-btn").onclick = startRecordingHotkey;

        wireCaptureResultListener();

        startPolling();
        startProcessPolling();
        loadMonitors();
        loadColorMode();
        loadKeepAwake();
        renderDrivers();
        refreshTempInfo();
        loadStartupApps();
        loadInstalledPrograms();
        loadHotkey();
    },

    onOutput() {},
    onDone() {},

    // NUEVO (pedido del usuario -- "que se apaguen/suspendan estos
    // procesos en segundo plano cuando la herramienta no está abierta"):
    // Sistema es una herramienta "persistente" (nunca se destruye al
    // cambiar de pestaña, ver main.js), así que sin este par sus sondeos
    // en vivo (CPU/RAM/disco cada 1.5s, procesos+GPU cada 1.3-5s) seguían
    // corriendo de fondo estuviera a la vista o no. Se cortan aquí y se
    // retoman al volver -- el resto (filtro de color, "mantener
    // despierta", brillo) sigue como está, a propósito: eso SÍ tiene que
    // seguir activo con la pestaña oculta.
    onHide() {
        stopPolling();
        stopProcessPolling();
    },
    onShow() {
        startPolling();
        startProcessPolling();
        applyPendingTabJump();
    },
});

})();
