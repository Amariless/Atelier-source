// ui.js: Sistema (monitor de recursos, brillo, pantallas, filtros de
// color, mantener despierta, buscar drivers -- ver systool.rs).
//
// Pensada para que nada de lo que activa quede pegado: cerrar Atelier
// deshace el filtro de color, "mantener despierta" y cualquier pantalla
// suspendida (ver systool::cleanup_on_exit) -- aquí del lado del frontend
// solo hay que reflejar el estado real que el backend ya tiene, no guardar
// nada aparte.

(function () {

// Varias secciones de esta herramienta (drivers, "reabrir como
// administrador") son específicas de Windows -- no hay forma de detectarlo
// desde un comando Tauri dedicado sin agregar uno solo para esto, así que
// se usa el mismo criterio que ya usa KdeConnect/ui.js (navigator.platform/
// userAgent, siempre disponibles del lado del frontend).
function isWindows() {
    return /win/i.test(navigator.platform || navigator.userAgent || "");
}

function isMac() {
    return /mac/i.test(navigator.platform || navigator.userAgent || "");
}

// Textos que cambian según el sistema.
const OS_TEXT = {
    windows: {
        noBrightness: "No se encontró ningún monitor con control de brillo.",
        startupHint: "Estas son las apps registradas para iniciarse solas con Windows.",
        uninstallHint: "Abre el desinstalador propio de cada programa (nunca uno silencioso) y, si quieres, busca después carpetas que le hayan quedado sueltas.",
        confirmUninstall: name => `Se va a abrir el desinstalador de "${name}" -- sigue sus propios pasos. ¿Continuar?`,
    },
    linux: {
        noBrightness: "No se encontró ningún monitor con control de brillo.",
        startupHint: 'Estas son las apps registradas para iniciar SOLAS junto con el sistema (el estándar "autostart" de Linux) -- si además notas que se reabren las apps que tenías abiertas la última vez, eso es la RESTAURACIÓN DE SESIÓN de tu escritorio (KDE/GNOME/etc.), un mecanismo aparte que no se controla desde aquí.',
        uninstallHint: "Desinstala con el gestor de paquetes de tu distribución (pide la contraseña) y, si quieres, busca después carpetas que hayan quedado sueltas.",
        confirmUninstall: name => `Se va a desinstalar "${name}" con tu gestor de paquetes (te va a pedir la contraseña). Esto no se puede deshacer. ¿Continuar?`,
        askLeftovers: name => `Se desinstaló "${name}". ¿Buscar restos de configuración que haya dejado (~/.config, ~/.local/share, ~/.cache)?`,
    },
    mac: {
        noBrightness: "En macOS el brillo se ajusta desde el teclado o los Ajustes del Sistema.",
        startupHint: "Estos son los agentes que macOS arranca al iniciar sesión. Los ítems de inicio de los Ajustes del Sistema se gestionan allí. Un cambio vale desde el próximo inicio de sesión.",
        uninstallHint: "Mueve la app a la Papelera (macOS puede pedir permiso para controlar el Finder) y, si quieres, busca después los archivos que haya dejado.",
        confirmUninstall: name => `Se va a mover "${name}" a la Papelera. ¿Continuar?`,
        askLeftovers: name => `"${name}" está en la Papelera. ¿Buscar restos que haya dejado en la carpeta Librería?`,
    },
}[isWindows() ? "windows" : isMac() ? "mac" : "linux"];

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
    procSortCol: "cpu",
    procSortDir: "desc", // "asc" | "desc"
    procSubTab: "user", // "user" | "system"
    // Historial para las gráficas; no se guarda.
    perfHistory: { cpu: [], mem: [], gpu: [], disk: [] },
    tempInfo: null,
    cleaningTemp: false,
    startupApps: [],
    health: null,
    healthAt: null,
    healthError: "",
    checkingHealth: false,
    installedPrograms: null,
    programFilter: "",
    programsError: "",
    selectedProgram: null,
    leftovers: null,
    hotkey: "Ctrl+Alt+S",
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

// ── Avisos y confirmaciones ──
// Avisos propios en lugar de alert()/confirm() del webview.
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
    // Fuerza un reflow para que la transición de entrada se vea.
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
                    <button type="button" class="ui-btn sm sis-btn" data-act="cancel">Cancelar</button>
                    <button type="button" class="ui-btn pri sm sis-btn sis-btn-primary" data-act="ok">Continuar</button>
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
    "link", "tune", "power_settings_new", "stop_circle", "folder",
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

// ── Pestañas ──
// Una pestaña por grupo de secciones.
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
        <button type="button" class="ui-tab sis-tab-btn${S.activeTab === t.id ? " active" : ""}" data-tab-btn="${t.id}">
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
    syncPolling();
}

// Consulta (PULL, no evento) si tray.rs dejó pedida una pestaña puntual -- ver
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
// También se atiende si Sistema ya era la herramienta activa.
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

// ── Gráficas en vivo ──
// Gráficas en canvas con un historial corto en memoria.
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
                    <div class="sis-disk-name" title="${escHtml(label)}">${escHtml(label)}</div>
                    <div class="sis-bar"><div class="sis-bar-fill ${pctClass(pct)}" style="width:${Math.min(100, pct)}%"></div></div>
                    <div class="sis-disk-nums">${fmtGb(d.used_gb)} / ${fmtGb(d.total_gb)}</div>
                </div>`;
            }).join("")
            : `<div class="sis-empty">Sin discos detectados</div>`;
    }
}

async function refreshSnapshot() {
    let snap, disk;
    try { [snap, disk] = await Promise.all([invoke("sys_snapshot"), invoke("sys_disk_activity")]); } catch (e) { return; }
    renderSnapshot(snap);
    pushPerfSample("disk", disk);
}

function startPolling() {
    clearInterval(S.pollTimer);
    refreshSnapshot();
    S.pollTimer = setInterval(refreshSnapshot, 1500);
}

function stopPolling() {
    clearInterval(S.pollTimer);
    S.pollTimer = null;
}

// Solo se consulta lo que está a la vista: cada pestaña lo suyo, y nada con la
// herramienta oculta o la ventana minimizada o en la bandeja. El filtro de color,
// mantener despierta y el brillo siguen activos.
function syncPolling() {
    const visible = !document.hidden && !!q("sis-tabs")?.getClientRects().length;
    const resources = visible && S.activeTab === "recursos";
    const processes = visible && S.activeTab === "procesos";
    if (!resources) stopPolling();
    else if (!S.pollTimer) startPolling();
    if (!processes) stopProcessPolling();
    else if (!S.procPollTimer) startProcessPolling();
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
        wrap.innerHTML = `<div class="sis-empty">${OS_TEXT.noBrightness}</div>`;
        return;
    }
    wrap.innerHTML = S.monitors.map(m => `
        <div class="sis-monitor-row" data-mid="${escHtml(m.id)}">
            <div class="sis-monitor-label">
                <span>${escHtml(m.label)}</span>
                ${m.brightness !== null && m.brightness !== undefined ? `<span class="pct" data-pctlabel>${m.brightness}%</span>` : ""}
            </div>
            ${m.brightness !== null && m.brightness !== undefined
                ? `<input type="range" class="sis-slider" aria-label="Brillo" min="0" max="100" value="${m.brightness}" data-slider>`
                : `<div class="sis-unsupported">Este monitor no responde a control de brillo por software (¿DDC/CI apagado en el propio monitor?).</div>`
            }
        </div>`).join("");

    wrap.querySelectorAll("[data-mid]").forEach(row => {
        const id = row.dataset.mid;
        const slider = row.querySelector("[data-slider]");
        const pctLabel = row.querySelector("[data-pctlabel]");
        if (!slider) return;
        // Los sliders se aplican con retardo: DDC/CI se satura con un pedido por
        // cada píxel; WMI y ddcutil necesitan más margen.
        const isSlow = id === "wmi-panel" || id.startsWith("lddc-");
        const send = debounce(v => invoke("sys_set_brightness", { id, value: v }).catch(() => {}), isSlow ? 150 : 90);
        slider.addEventListener("input", () => {
            const v = parseInt(slider.value, 10);
            if (pctLabel) pctLabel.textContent = `${v}%`;
            send(v);
        });
    });
}

// Deshace filtro de color,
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

// Elevar permisos solo aplica a Windows.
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
        // Si el permiso se concede, esta instancia se cierra y arranca la
        // elevada; si se rechaza, el comando devuelve el error.
        await invoke("sys_restart_elevated");
    } catch (e) {
        alert("No se pudo reabrir como administrador: " + (e.message || e));
        if (btn) { btn.disabled = false; btn.textContent = "Reabrir como administrador"; }
    }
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
    // El filtro de color usa la API de lupa de Windows; en Linux no se ofrece.
    const wrap = q("sis-color-modes");
    if (!wrap) return;
    wrap.innerHTML = COLOR_MODES.map(m => `
        <button type="button" class="ui-btn sm sis-btn sis-btn-toggle${S.colorMode === m.id ? " active" : ""}" data-mode="${m.id}">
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
// shutdownTargetTs es la hora (epoch ms) contra
// la que se calcula el contador visual en cada tick -- así el número
// mostrado siempre es exacto sin importar cuánto haya durado el último
// setInterval (los timers del navegador se atrasan solos con la pestaña
// oculta), y sigue corriendo aunque S.busy/onHide pausen otros sondeos de
// esta misma herramienta (ver onHide más abajo, a propósito NO lo toca).
const SHUTDOWN_PRESETS = [15, 30, 60, 120, 240, 360];
let shutdownInterval = null;
let shutdownTargetTs = null;

function shutdownPresetLabel(min) {
    return min < 60 ? `${min} min` : `${min / 60} h`;
}

function renderShutdownPresets() {
    const wrap = q("sis-shutdown-presets");
    if (!wrap) return;
    wrap.innerHTML = SHUTDOWN_PRESETS.map(m =>
        `<button type="button" class="ui-btn sm sis-btn sis-btn-toggle" data-min="${m}">${shutdownPresetLabel(m)}</button>`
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
    showShutdown(Date.now() + minutes * 60000);
    syncShutdown();
}

// targetTs null = no hay ningún apagado pendiente.
function showShutdown(targetTs) {
    shutdownTargetTs = targetTs;
    const active = targetTs != null;
    q("sis-shutdown-idle").classList.toggle("hidden", active);
    q("sis-shutdown-active").classList.toggle("hidden", !active);
    if (shutdownInterval) { clearInterval(shutdownInterval); shutdownInterval = null; }
    if (!active) return;
    const at = new Date(targetTs).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    q("sis-shutdown-at").textContent = `El equipo se apagará a las ${at}`;
    tickShutdownCountdown();
    shutdownInterval = setInterval(tickShutdownCountdown, 1000);
}

// El sistema manda: así el contador sigue bien al reabrir Atelier, y también si
// el apagado lo programó o lo canceló otro programa.
async function syncShutdown() {
    let at;
    try { at = await invoke("sys_scheduled_shutdown"); } catch (e) { return; }
    if (!q("sis-shutdown-idle")) return;
    if (at == null) { if (shutdownTargetTs != null) showShutdown(null); }
    else if (shutdownTargetTs == null || Math.abs(at - shutdownTargetTs) > 1500) showShutdown(at);
}

function tickShutdownCountdown() {
    const el = q("sis-shutdown-countdown");
    if (!el || shutdownTargetTs == null) return;
    const remainMs = shutdownTargetTs - Date.now();
    if (remainMs <= 0) {
        el.textContent = "Apagando…";
        clearInterval(shutdownInterval);
        shutdownInterval = null;
        // Si a los 90 s sigue encendido, algo lo canceló.
        setTimeout(syncShutdown, 90000);
        return;
    }
    const totalSec = Math.round(remainMs / 1000);
    if (totalSec % 15 === 0) syncShutdown();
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
    showShutdown(null);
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
    // Botón por driver y enlace a Windows Update: instalar requiere
    // administrador.
    list.innerHTML = S.driverResults.map(d => `
        <div class="sis-driver-item" data-updateid="${escHtml(d.update_id)}">
            <div class="sis-driver-body">
                <div class="sis-driver-title">${icon("warning")} ${escHtml(d.title)}</div>
                ${d.description ? `<div class="sis-driver-desc">${escHtml(d.description)}</div>` : ""}
            </div>
            <button type="button" class="ui-btn pri sm sis-btn sis-btn-primary sis-btn-small" data-install>${icon("system_update")} Instalar</button>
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
                btn.innerHTML = `${icon("check_circle")} ${escHtml(msg || "Instalado")}`;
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
// Lista tipo administrador de tareas -- refresco liviano cada 2.5s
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
    renderProcesses();
}

async function refreshGpuPerProcess() {
    try { S.gpuPerProcess = await invoke("sys_gpu_per_process"); } catch (e) { return; }
    renderProcesses();
}

// El porcentaje de CPU ya llega normalizado por número de núcleos.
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
        const arrow = active ? AtelierIcons.svg(S.procSortDir === "asc" ? "up" : "dn", "in") : "";
        return `<div class="sis-proc-col-head${active ? " sis-proc-col-head--active" : ""}" tabindex="0" role="button" data-kbd data-col="${col}" title="Ordenar por ${escHtml((PROC_COLUMN_LABELS[col] || col).toLowerCase())}">
            <span>${escHtml(PROC_COLUMN_LABELS[col] || col)}</span>${arrow ? `<span class="sis-proc-sort-arrow">${arrow}</span>` : ""}
        </div>`;
    }).join("") + `<div class="sis-proc-col-head sis-proc-col-head--actions">Acciones</div>`;
    head.querySelectorAll("[data-col]").forEach(el => {
        el.onclick = () => setProcSort(el.dataset.col);
    });
}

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

// Compara dos procesos por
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
    // Los sospechosos se muestran todos juntos, sean del usuario o del sistema.
    rows = rows.filter(p => S.suspiciousOnly ? p.suspicious : (S.procSubTab === "system") === !!p.is_system);
    rows = [...rows].sort(compareProcesses);
    const susCount = S.processes.filter(p => p.suspicious).length;
    q("sis-proc-subtabs")?.classList.toggle("hidden", S.suspiciousOnly);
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
        wrap.innerHTML = `<div class="sis-empty">${S.suspiciousOnly && !filter ? "Ningún proceso sospechoso ahora mismo." : "Sin procesos que coincidan."}</div>`;
        return;
    }
    paintProcRows(wrap, rows.slice(0, 200), p => `
        <div class="sis-proc-row${p.suspicious ? " sis-proc-row--sus" : ""}" data-pid="${p.pid}">
            ${S.procColumns.map(col => procCellHtml(p, col)).join("")}
            <div class="sis-proc-actions">
                ${p.suspicious ? `<button type="button" class="ui-btn sm sis-btn sis-btn-small" data-verifypid="${p.pid}" title="Buscar el hash de este archivo en VirusTotal">${icon("bug_report")}</button>` : ""}
                <button type="button" class="ui-btn sm sis-btn sis-btn-small" data-locatepid="${p.pid}" title="Abrir la carpeta que lo contiene" aria-label="Abrir la carpeta que lo contiene">${icon("folder")}</button>
                <button type="button" class="ui-btn sm dng sis-btn sis-btn-danger sis-btn-small" data-killpid="${p.pid}">Terminar</button>
            </div>
        </div>`);
}

// La lista se refresca cada 1,3 s y casi todas las filas siguen igual: solo se
// sustituyen las que cambiaron. Rehacer las 200 con sus íconos gastaba un 40 %
// de un núcleo.
function paintProcRows(wrap, rows, html) {
    const old = new Map([...wrap.children].map(el => [el.dataset.pid, el]));
    const holder = document.createElement("template");
    rows.forEach((p, i) => {
        const markup = html(p);
        let el = old.get(String(p.pid));
        if (!el || el._markup !== markup) {
            holder.innerHTML = markup.trim();
            el = holder.content.firstElementChild;
            el._markup = markup;
            paintProcessIcons(el);
            bindProcRow(el);
        }
        if (wrap.children[i] !== el) wrap.insertBefore(el, wrap.children[i] || null);
    });
    while (wrap.children.length > rows.length) wrap.lastElementChild.remove();
}

function bindProcRow(row) {
    row.querySelectorAll("[data-killpid]").forEach(btn => {
        btn.onclick = async () => {
            const pid = parseInt(btn.dataset.killpid, 10);
            if (!confirm("¿Terminar este proceso? Puedes perder trabajo sin guardar en ese programa.")) return;
            btn.disabled = true;
            try { await invoke("sys_kill_process", { pid }); await refreshProcesses(); }
            catch (e) { alert("No se pudo terminar: " + (e.message || e)); btn.disabled = false; }
        };
    });

    // Abre la ficha del archivo en VirusTotal por su hash; no se sube nada.
    row.querySelectorAll("[data-verifypid]").forEach(btn => {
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

    row.querySelectorAll("[data-locatepid]").forEach(btn => {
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

function fmtBytes(b) {
    if (b >= 1024 ** 3) return `${(b / 1024 ** 3).toFixed(2)} GB`;
    if (b >= 1024 ** 2) return `${(b / 1024 ** 2).toFixed(1)} MB`;
    return `${Math.round(b / 1024)} KB`;
}
// Cada forma es una frase entera, para que se pueda traducir.
const plural = (n, one, many) => (n === 1 ? one : many);
const num = n => n.toLocaleString(window.AtelierI18n.locale);

// Estado de la limpieza: en marcha (con avance), terminada o fallida. El
// resultado queda a la vista hasta la próxima.
function renderCleanStatus(state, stats, detail) {
    const box = q("sis-clean-status");
    if (!box) return;
    let name = "check_circle", title, text = "", bar = "";
    if (state === "running") {
        name = "refresh";
        title = "Limpiando archivos temporales…";
        const total = S.tempInfo?.file_count || 0;
        const t = window.AtelierI18n.t;
        if (stats) text = `${t(`${fmtBytes(stats.freed_bytes)} liberados`)} · ${t(plural(stats.removed, "1 archivo borrado", `${num(stats.removed)} archivos borrados`))}`;
        const pct = stats && total ? Math.min(99, ((stats.removed + stats.skipped) / total) * 100) : 0;
        bar = `<div class="sis-bar"><div class="sis-bar-fill" style="width:${pct}%"></div></div>`;
    } else if (state === "done") {
        title = stats.removed ? `Listo: se liberaron ${fmtBytes(stats.freed_bytes)}` : "Listo: no había nada que se pudiera borrar";
        const parts = [];
        if (stats.removed) parts.push(plural(stats.removed, "1 archivo borrado.", `${num(stats.removed)} archivos borrados.`));
        if (stats.skipped) parts.push(plural(stats.skipped, "1 se conservó porque está en uso.", `${num(stats.skipped)} se conservaron porque están en uso.`));
        parts.push(`Terminado a las ${new Date().toLocaleTimeString(window.AtelierI18n.locale, { hour: "2-digit", minute: "2-digit" })}.`);
        // Se traduce frase por frase: juntas no son una frase fija.
        text = parts.map(window.AtelierI18n.t).join(" ");
    } else {
        name = "warning";
        title = "No se pudo limpiar";
        text = detail;
    }
    box.className = `sis-clean sis-clean--${state}`;
    box.innerHTML = `<span class="sis-clean-icon">${icon(name)}</span>
        <div class="sis-clean-body"><div class="sis-clean-title">${title}</div><div class="sis-clean-detail">${escHtml(text)}</div>${bar}</div>`;
}

async function doCleanTemp() {
    const btn = q("sis-clean-temp-btn");
    if (S.cleaningTemp) return;
    if (!(await confirmModal("¿Borrar los archivos temporales? Los que otro programa esté usando se conservan."))) return;
    S.cleaningTemp = true;
    if (btn) { btn.disabled = true; btn.classList.add("sis-btn--busy"); btn.innerHTML = `${icon("refresh")} Limpiando…`; }
    renderCleanStatus("running");
    const unlisten = await window.__TAURI__.event.listen("sys-temp-progress", e => {
        if (S.cleaningTemp) renderCleanStatus("running", e.payload);
    });
    try {
        const stats = await invoke("sys_clean_temp");
        S.cleaningTemp = false;
        renderCleanStatus("done", stats);
        toast(`Temporales limpios: ${fmtBytes(stats.freed_bytes)} liberados.`, "ok");
    } catch (e) {
        S.cleaningTemp = false;
        renderCleanStatus("error", null, String(e.message || e));
    }
    unlisten();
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
    wrap.innerHTML = S.startupApps.map(a => `
        <div class="sis-startup-row">
            <button type="button" class="ui-btn sm sis-toggle-btn" data-toggle-id="${escHtml(a.id)}" title="${a.enabled ? "Deshabilitar" : "Habilitar"}">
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

// ── Revisión de salud ─────────────────────────────────────────────────────
async function doHealthCheck() {
    const btn = q("sis-health-btn");
    if (S.checkingHealth) return;
    S.checkingHealth = true;
    S.health = [];
    S.healthError = "";
    if (btn) { btn.disabled = true; btn.classList.add("sis-btn--busy"); btn.innerHTML = `${icon("refresh")} Revisando…`; }
    renderHealth();
    // Cada chequeo aparece apenas termina.
    const unlisten = await window.__TAURI__.event.listen("sys-health-item", e => {
        if (!S.checkingHealth) return;
        S.health.push(e.payload);
        renderHealth();
    });
    try {
        S.health = await invoke("sys_health_check");
        S.healthAt = new Date();
    } catch (e) {
        S.healthError = String(e.message || e);
    }
    unlisten();
    S.checkingHealth = false;
    if (btn) { btn.disabled = false; btn.classList.remove("sis-btn--busy"); btn.innerHTML = `${icon("health_and_safety")} Volver a revisar`; }
    renderHealth();
}

function jumpToSection(sectionId) {
    // El id de la sección coincide con el de su pestaña: primero se cambia de
    // pestaña y recién entonces se puede medir para desplazarse.
    switchTab(sectionId);
    requestAnimationFrame(() => {
        const el = q(`sis-section-${sectionId}`);
        if (!el) return;
        el.scrollIntoView({ behavior: "smooth", block: "start" });
        el.classList.add("sis-section--flash");
        setTimeout(() => el.classList.remove("sis-section--flash"), 1500);
    });
}

function showSuspicious() {
    const chk = q("sis-proc-sus-only");
    if (!chk) return;
    chk.checked = S.suspiciousOnly = true;
    renderProcesses();
}

const HEALTH_STATE = { ok: "Bien", warn: "Revisar", bad: "Problema" };

function renderHealth() {
    const wrap = q("sis-health-list");
    if (!wrap || !S.health) return;
    const pending = S.health.filter(h => h.status !== "ok").length;
    let head = "";
    if (S.healthError) {
        head = `<div class="sis-health-summary sis-health-summary--bad">${icon("warning")} No se pudo revisar: ${escHtml(S.healthError)}</div>`;
    } else if (!S.checkingHealth) {
        const when = S.healthAt.toLocaleTimeString(window.AtelierI18n.locale, { hour: "2-digit", minute: "2-digit" });
        head = `<div class="sis-health-summary sis-health-summary--${pending ? "warn" : "ok"}">${icon(pending ? "warning" : "check_circle")} ${window.AtelierI18n.t(pending ? plural(pending, "1 punto para revisar", `${num(pending)} puntos para revisar`) : "Todo en orden")} · ${when}</div>`;
    }
    wrap.innerHTML = head + S.health.map((h, i) => `
        <div class="sis-health-row sis-health-row--${h.status}${h.category ? " sis-health-row--clickable" : ""}" data-health-i="${i}"${h.category ? ' role="button" tabindex="0"' : ""}>
            <span class="sis-health-mark"><span class="sis-icon">${AtelierIcons.svg(h.icon)}</span></span>
            <div class="sis-health-text">
                <div class="sis-health-label">${escHtml(h.label)}</div>
                <div class="sis-health-detail">${escHtml(h.detail)}</div>
            </div>
            <span class="sis-health-state">${HEALTH_STATE[h.status] || ""}</span>
        </div>`).join("")
        + (S.checkingHealth ? `<div class="sis-health-row sis-health-row--pending" role="status"><span class="sis-health-mark sis-btn--busy">${icon("refresh")}</span><div class="sis-health-text"><div class="sis-health-detail">Revisando…</div></div></div>` : "");
    wrap.querySelectorAll("[data-health-i]").forEach(row => {
        const h = S.health[parseInt(row.dataset.healthI, 10)];
        if (!h || !h.category) return;
        row.onclick = () => {
            jumpToSection(h.category);
            if (h.icon === "shield" && h.status !== "ok") showSuspicious();
        };
        row.onkeydown = e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); row.click(); } };
    });
}

// ── Desinstalación profunda ──────────────────────────────────────────────
async function loadInstalledPrograms() {
    const wrap = q("sis-uninstall-list");
    if (wrap) wrap.innerHTML = `<div class="sis-empty">Cargando programas instalados…</div>`;
    q("sis-uninstall-count").textContent = "";
    S.programsError = "";
    try { S.installedPrograms = await invoke("sys_list_installed_programs"); }
    catch (e) { S.installedPrograms = []; S.programsError = String(e.message || e); }
    renderInstalledPrograms();
}

// Caché de íconos de la sesión.
const _programIconCache = {};

function renderInstalledPrograms() {
    const wrap = q("sis-uninstall-list");
    if (!wrap || !S.installedPrograms) return;
    const filter = S.programFilter.trim().toLowerCase();
    const rows = S.installedPrograms.map((p, i) => ({ p, i }))
        .filter(({ p }) => !filter || `${p.name} ${p.publisher || ""}`.toLowerCase().includes(filter));
    const total = S.installedPrograms.length;
    q("sis-uninstall-count").textContent = !total ? "" : filter ? `${rows.length} de ${total}` : plural(total, "1 programa", `${num(total)} programas`);
    if (!rows.length) {
        wrap.innerHTML = `<div class="sis-empty">${total ? "Ningún programa coincide." : escHtml(S.programsError || "No se encontró la lista de programas instalados.")}</div>`;
        return;
    }
    wrap.innerHTML = rows.map(({ p, i }) => `
        <div class="sis-uninstall-row">
            <div class="sis-uninstall-icon" data-icon-slot="${i}">${icon("apps")}</div>
            <div class="sis-uninstall-info">
                <div class="sis-uninstall-name">${escHtml(p.name)}</div>
                <div class="sis-uninstall-sub">${escHtml(p.publisher || "")}${p.version ? " · " + escHtml(p.version) : ""}</div>
            </div>
            <button type="button" class="ui-btn sm dng sis-btn sis-btn-danger sis-btn-small" data-uninstall-i="${i}" ${p.uninstall_string ? "" : "disabled"}>${icon("delete")} Desinstalar</button>
        </div>`).join("");

    // Los íconos se cargan después de pintar la lista.
    rows.forEach(({ p, i }) => {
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
            // Las apps de la Microsoft Store se quitan sin abrir ningún asistente.
            const store = p.uninstall_string.startsWith("appx:");
            const question = store
                ? `Se va a quitar "${p.name}", una app de la Microsoft Store. ¿Continuar?`
                : OS_TEXT.confirmUninstall(p.name);
            if (!confirm(question)) return;
            btn.disabled = true;
            if (store) btn.textContent = "Quitando…";
            const forget = () => {
                S.installedPrograms = S.installedPrograms.filter(x => x !== p);
                renderInstalledPrograms();
            };
            try {
                await invoke("sys_launch_uninstaller", { uninstallString: p.uninstall_string });
                S.selectedProgram = p.name;
                if (store) {
                    forget();
                    toast(`Se desinstaló "${p.name}".`, "ok");
                } else if (isWindows()) {
                    // El desinstalador sigue en marcha al volver: se espera
                    // antes de preguntar.
                    setTimeout(() => {
                        btn.disabled = false;
                        if (confirm(`¿Ya terminaste de desinstalar "${p.name}"? Si confirmas, busco restos que haya dejado (carpetas con nombre parecido).`)) {
                            loadInstalledPrograms();
                            doFindLeftovers(p.name);
                        }
                    }, 1500);
                } else {
                    // Fuera de Windows, al volver ya terminó.
                    forget();
                    if (confirm(OS_TEXT.askLeftovers(p.name))) {
                        doFindLeftovers(p.name);
                    }
                }
            } catch (e) {
                renderInstalledPrograms();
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
            <button type="button" class="ui-btn sm dng sis-btn sis-btn-danger sis-btn-small" data-leftover-i="${i}">${icon("delete_sweep")} Borrar</button>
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
const CAPTURES = [
    { mode: "screenshot", id: "screenshot", icon: "photo_camera", title: "Capturar imagen", action: "Capturar",
      desc: isWindows() ? "Marca una región, una ventana o toda la pantalla. La imagen queda en el portapapeles." : "Marca la zona con la herramienta de captura del sistema. La imagen queda en el portapapeles.", busy: "Elige qué capturar…" },
    { mode: "ocr", id: "ocr", icon: "text_fields", title: "Leer texto de la pantalla", action: "Leer texto",
      desc: "Marca la zona que tiene texto. Lo reconocido queda copiado.", busy: "Marca la zona con el texto…" },
    { mode: "qr", id: "qr", icon: "qr_code_scanner", title: "Escanear código QR", action: "Escanear",
      desc: "Si hay un código a la vista, lo lee al momento; si no lo encuentra, márcalo tú.", busy: "Buscando el código…" },
];

function setCaptureStatus(kind, message) {
    const status = q("sis-capture-status");
    if (!status) return;
    status.className = `sis-cap-status sis-cap-status--${kind}${message ? "" : " hidden"}`;
    const name = kind === "ok" ? "check_circle" : kind === "error" ? "warning" : "photo_camera";
    status.innerHTML = message ? `${icon(name)} <span>${escHtml(message)}</span>` : "";
}

function setCaptureBusy(busy) {
    document.querySelectorAll("[data-capbtn]").forEach(b => { b.disabled = busy; });
}

async function doCapture(mode) {
    setCaptureBusy(true);
    q("sis-capture-result").classList.add("hidden");
    setCaptureStatus("busy", CAPTURES.find(c => c.mode === mode).busy);
    try {
        await invoke("cap_start_region_capture", { mode });
    } catch (e) {
        setCaptureBusy(false);
        setCaptureStatus("error", "No se pudo iniciar la captura: " + (e.message || e));
    }
}

// Texto reconocido o contenido del código, con las acciones que admite.
function showCaptureText(mode, text) {
    const box = q("sis-capture-result");
    if (!box) return;
    const link = /^https?:\/\/\S+$/i.test(text.trim()) ? text.trim() : "";
    box.innerHTML = `
        <div class="sis-cap-result-head">${mode === "qr" ? "Contenido del código QR" : "Texto reconocido"}</div>
        <div class="sis-specs-box">${escHtml(text)}</div>
        <div class="sis-cap-actions">
            <button type="button" class="ui-btn sm sis-btn" data-copy>${icon("content_copy")} Copiar otra vez</button>
            ${link ? `<button type="button" class="ui-btn pri sm sis-btn" data-open>${icon("link")} Abrir enlace</button>` : ""}
        </div>`;
    box.querySelector("[data-copy]").onclick = () => window.AtelierClipboard.writeText(text)
        .then(() => setCaptureStatus("ok", "Copiado al portapapeles."))
        .catch(e => setCaptureStatus("error", "No se pudo copiar: " + (e.message || e)));
    box.querySelector("[data-open]")?.addEventListener("click", () => invoke("open_url", { url: link })
        .catch(e => setCaptureStatus("error", "No se pudo abrir el enlace: " + (e.message || e))));
    box.classList.remove("hidden");
}

async function loadHotkey() {
    try { S.hotkey = await invoke("get_screenshot_hotkey_cmd"); } catch (e) { S.hotkey = "Ctrl+Alt+S"; }
    const span = q("sis-hotkey-current");
    if (span) span.textContent = S.hotkey;
}

// Captura la siguiente combinación de teclas y la guarda.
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
                if (msg) { msg.innerHTML = `${icon("check_circle")} Guardado`; setTimeout(() => { msg.textContent = ""; }, 2000); }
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

// El resultado de OCR/QR llega por evento (ver la nota en
// cap_finish_region_capture, capture.rs) -- la ventanita de selección ya
// se cerró para cuando esto llega, así que se escucha aquí, en la
// herramienta Sistema (que sigue montada).
let _captureListenerWired = false;
function wireCaptureResultListener() {
    if (_captureListenerWired) return;
    _captureListenerWired = true;
    // "listen" no viene entre los parámetros fijos que main.js le
    // inyecta a cada ui.js (a diferencia de "invoke") -- se toma directo
    // de window.__TAURI__, mismo patrón que usan otras herramientas para
    // convertFileSrc.
    window.__TAURI__.event.listen("sys-capture-result", e => {
        setCaptureBusy(false);
        const { ok, mode, text, error, cancelled } = e.payload || {};
        if (cancelled) { setCaptureStatus("busy", ""); return; }
        if (!ok) {
            switchTab("capturas");
            setCaptureStatus("error", error || "No se pudo completar la captura.");
            return;
        }
        if (mode === "screenshot") { setCaptureStatus("ok", "Captura copiada al portapapeles."); return; }
        setCaptureStatus("ok", "Copiado al portapapeles.");
        switchTab("capturas");
        showCaptureText(mode, text || "");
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
      <span class="sis-hint">Si algo de aquí abajo queda a medias (${isWindows() ? "filtro de color atascado, " : ""}pantalla que no vuelve a la normalidad…):</span>
      <button type="button" class="ui-btn sm dng sis-btn sis-btn-danger" id="sis-revert-btn">${icon("close")} Revertir todo</button>
    </div>

    <div class="sis-elevate-bar hidden" id="sis-elevate-bar">
      <span class="sis-hint">${icon("warning")} Atelier no está corriendo como administrador -- "Instalar" (drivers) y verificar algunos procesos protegidos no van a funcionar hasta que lo esté.</span>
      <button type="button" class="ui-btn sm sis-btn" id="sis-elevate-btn">Reabrir como administrador</button>
    </div>

    <div class="ui-tabs sis-tabs" id="sis-tabs"></div>

    <div class="sis-tab-panel" data-tab-panel="recursos">
      <div class="sis-section" id="sis-section-recursos">
        <div class="sis-section-header">${icon("developer_board")} Recursos del sistema</div>
        <div class="sis-section-body">
          <div class="sis-stat-grid" id="sis-stat-grid"></div>
          <div class="sis-disks" id="sis-disks"></div>
        </div>
      </div>

      <!-- Gráficas en vivo con los datos de sys_snapshot y el disco por proceso. -->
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
            <button type="button" class="ui-btn pri sm sis-btn sis-btn-primary" id="sis-driver-search-btn">${icon("system_update")} Buscar actualizaciones</button>
            <button type="button" class="ui-btn sm sis-btn" id="sis-driver-winupdate-btn">${icon("link")} Abrir Windows Update</button>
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
            <button type="button" class="ui-btn pri sm sis-btn sis-btn-primary" id="sis-upd-check-btn">${icon("system_update")} Revisar actualizaciones</button>
            <button type="button" class="ui-btn sm sis-btn hidden" id="sis-upd-run-btn">${icon("system_update")} Actualizar lo marcado</button>
          </div>
          <div class="sis-upd-banner hidden" id="sis-upd-reboot">${icon("warning")} Hay que reiniciar para terminar una actualización anterior.</div>
          <div class="sis-driver-list" id="sis-upd-list"></div>
        </div>
      </div>

      <div class="sis-section">
        <div class="sis-section-header">${icon("content_copy")} Info del sistema</div>
        <div class="sis-section-body">
          <div class="sis-row">
            <button type="button" class="ui-btn sm sis-btn" id="sis-copy-specs-btn">${icon("content_copy")} Copiar info del sistema</button>
          </div>
          <div class="sis-specs-box" id="sis-specs-box">Toca "Copiar info del sistema" para verla aquí.</div>
        </div>
      </div>
    </div>

    <div class="sis-tab-panel" data-tab-panel="procesos">
      <div class="sis-section" id="sis-section-procesos">
        <div class="sis-section-header">${icon("list")} Procesos activos <span class="sis-badge hidden" id="sis-proc-susbadge"></span></div>
        <div class="sis-section-body">
          <div class="sis-segmented" id="sis-proc-subtabs">
            <button type="button" class="ui-btn sm sis-btn sis-btn-toggle active" id="sis-procsub-user" data-procsub="user">Mis procesos</button>
            <button type="button" class="ui-btn sm sis-btn sis-btn-toggle" id="sis-procsub-system" data-procsub="system">Procesos del sistema</button>
          </div>
          <div class="sis-row">
            <input type="text" class="ui-inp sis-input" id="sis-proc-filter" placeholder="Filtrar por nombre…" style="flex:1;">
            ${isWindows() ? `
            <label class="sis-check" style="white-space:nowrap;">
              <input type="checkbox" id="sis-proc-sus-only">
              <span>Solo sospechosos</span>
            </label>` : ""}
          </div>
          <div class="sis-hint">${isWindows() ? "Los marcados en amarillo tienen un nombre o una ruta inusual para lo que dicen ser. No es un antivirus, es una señal para mirar más de cerca. " : ""}Haz clic en un encabezado para ordenar por esa columna; otro clic invierte el sentido.</div>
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
            <button type="button" class="ui-btn pri sm sis-btn sis-btn-primary" id="sis-suspend-btn">${icon("visibility_off")} Suspender pantallas</button>
          </div>
          ${isWindows() ? `
          <div class="sis-hint">Filtro de color de pantalla (se apaga solo al cerrar Atelier):</div>
          <div class="sis-segmented" id="sis-color-modes"></div>` : ""}
          <div class="sis-hint" style="margin-top:6px;">Ruido de colores para intentar destrabar un píxel muerto/pegado:</div>
          <div class="sis-row">
            <button type="button" class="ui-btn sm sis-btn" id="sis-deadpixel-btn">${icon("monitor")} Arreglar píxeles muertos</button>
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

      <!-- El apagado lo programa el sistema operativo y sigue aunque se cierre la
           app; el contador es informativo. -->
      <div class="sis-section">
        <div class="sis-section-header">${icon("power_settings_new")} Apagar el equipo</div>
        <div class="sis-section-body">
          <div class="sis-hint">Programa un apagado real -- sigue en pie aunque cierres Atelier. Se puede cancelar en cualquier momento desde aquí.</div>

          <div id="sis-shutdown-idle">
            <div class="sis-segmented" id="sis-shutdown-presets"></div>
            <div class="sis-row" style="margin-top:8px;">
              <input type="number" min="1" step="1" class="ui-inp sis-input" id="sis-shutdown-custom" placeholder="Minutos" style="max-width:110px;">
              <button type="button" class="ui-btn pri sm sis-btn sis-btn-primary" id="sis-shutdown-start-btn">${icon("power_settings_new")} Programar apagado</button>
            </div>
          </div>

          <div id="sis-shutdown-active" class="hidden">
            <div class="sis-shutdown-countdown" id="sis-shutdown-countdown">--:--</div>
            <div class="sis-hint" id="sis-shutdown-at"></div>
            <div class="sis-row">
              <button type="button" class="ui-btn sm dng sis-btn sis-btn-danger" id="sis-shutdown-cancel-btn">${icon("stop_circle")} Cancelar apagado</button>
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
              <button type="button" class="ui-btn pri sm sis-btn sis-btn-primary" id="sis-clean-temp-btn">${icon("cleaning_services")} Limpiar temporales</button>
            </div>
            <div class="sis-clean hidden" id="sis-clean-status" role="status" aria-live="polite"></div>
          </div>
          <div class="sis-field">
            <label class="sis-label">Apps al iniciar el sistema</label>
            <div class="sis-hint">${OS_TEXT.startupHint}</div>
            <div class="sis-startup-list" id="sis-startup-list"></div>
          </div>
        </div>
      </div>
    </div>

    <div class="sis-tab-panel" data-tab-panel="salud">
      <div class="sis-section">
        <div class="sis-section-header">${icon("health_and_safety")} Revisión de salud</div>
        <div class="sis-section-body">
          <div class="sis-row">
            <button type="button" class="ui-btn pri sm sis-btn sis-btn-primary" id="sis-health-btn">${icon("health_and_safety")} Revisar todo</button>
          </div>
          <div class="sis-health-list" id="sis-health-list"></div>
        </div>
      </div>
    </div>

    <div class="sis-tab-panel" data-tab-panel="desinstalar">
      <div class="sis-section">
        <div class="sis-section-header">${icon("delete_sweep")} Desinstalación profunda</div>
        <div class="sis-section-body">
          <div class="sis-hint">${OS_TEXT.uninstallHint}</div>
          <div class="sis-uninstall-tools">
            <input type="search" class="ui-inp sis-input" id="sis-uninstall-filter" placeholder="Buscar programa…" autocomplete="off" spellcheck="false">
            <span class="sis-hint" id="sis-uninstall-count"></span>
            <button type="button" class="ui-btn sm sis-btn" id="sis-uninstall-reload">${icon("refresh")} Actualizar lista</button>
          </div>
          <div class="sis-uninstall-list" id="sis-uninstall-list"></div>
          <div class="sis-leftovers" id="sis-leftovers"></div>
        </div>
      </div>
    </div>

    <div class="sis-tab-panel" data-tab-panel="capturas">
      <div class="sis-section">
        <div class="sis-section-header">${icon("photo_camera")} Capturas, texto y códigos QR</div>
        <div class="sis-section-body">
          <div class="sis-hint">Todo va directo al portapapeles; en tu disco no queda ningún archivo.</div>
          <div class="sis-cap-list">
            ${CAPTURES.map(c => `
              <div class="sis-cap-row">
                <span class="sis-cap-mark">${icon(c.icon)}</span>
                <div class="sis-cap-text">
                  <div class="sis-cap-title">${c.title}</div>
                  <div class="sis-hint">${c.desc}</div>
                </div>
                <button type="button" class="ui-btn sm sis-btn" id="sis-cap-${c.id}-btn" data-capbtn>${c.action}</button>
              </div>`).join("")}
          </div>
          <div class="sis-cap-status hidden" id="sis-capture-status" role="status" aria-live="polite"></div>
          <div class="sis-cap-result hidden" id="sis-capture-result"></div>

          <div class="sis-field">
            <label class="sis-label">${icon("keyboard")} Atajo global para "Capturar región"</label>
            <div class="sis-row">
              <button type="button" class="ui-btn sm sis-btn" id="sis-hotkey-record-btn">${icon("keyboard")} <span id="sis-hotkey-current">Ctrl+Alt+S</span></button>
              <span class="sis-hint" id="sis-hotkey-msg"></span>
            </div>
            <div class="sis-hint">Funciona aunque Atelier no tenga el foco. Toca el botón y presiona la combinación que quieras usar (con al menos una tecla modificadora -- Ctrl, Alt, Shift o Super).</div>
          </div>
        </div>
      </div>
    </div>

  </div>
</div>`;

        // Arranca en la última pestaña que el usuario
        // dejó abierta (localStorage).
        let initialTab = "recursos";
        try {
            const saved = localStorage.getItem(TAB_STORAGE_KEY);
            if (saved && TABS.some(t => t.id === saved)) initialTab = saved;
        } catch (e) { /* sin acceso a localStorage -- se queda con el default */ }
        S.activeTab = initialTab;
        renderTabBar();
        switchTab(initialTab);
        // render() se ejecuta una vez por sesión (herramienta persistente).
        applyPendingTabJump();
        wireTrayTabListener();

        q("sis-revert-btn").onclick = doRevertAll;
        q("sis-elevate-btn").onclick = doRestartElevated;
        checkElevation();
        q("sis-suspend-btn").onclick = doSuspend;
        q("sis-deadpixel-btn").onclick = () => {
            invoke("sys_open_dead_pixel_fixer").catch(e => alert("No se pudo abrir el reparador de píxeles: " + (e.message || e)));
        };
        // Windows busca drivers; Linux revisa su gestor de paquetes; en macOS
        // no hay ninguna de las dos.
        q("sis-section-drivers").classList.toggle("hidden", !isWindows());
        q("sis-section-drivers-linux").classList.toggle("hidden", isWindows() || isMac());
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
        syncShutdown();
        q("sis-shutdown-start-btn").onclick = () => {
            const v = parseInt(q("sis-shutdown-custom").value, 10);
            if (!v || v <= 0) { alert("Ingresa una cantidad de minutos válida."); return; }
            startShutdownTimer(v);
        };
        q("sis-shutdown-cancel-btn").onclick = cancelShutdownTimer;
        q("sis-proc-filter").oninput = e => { S.procFilter = e.target.value; renderProcesses(); };
        q("sis-proc-sus-only")?.addEventListener("change", e => { S.suspiciousOnly = e.target.checked; renderProcesses(); });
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

        syncPolling();
        loadMonitors();
        if (isWindows()) loadColorMode();
        loadKeepAwake();
        renderDrivers();
        refreshTempInfo();
        loadStartupApps();
        q("sis-uninstall-filter").oninput = e => { S.programFilter = e.target.value; renderInstalledPrograms(); };
        q("sis-uninstall-reload").onclick = loadInstalledPrograms;
        loadInstalledPrograms();
        loadHotkey();
    },

    onOutput() {},
    onDone() {},

    // Herramienta persistente: los sondeos en vivo se pausan al ocultarla.
    onHide() { syncPolling(); },
    onShow() {
        syncPolling();
        syncShutdown();
        applyPendingTabJump();
    },
});

})();
