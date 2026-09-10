// ui.js — Sistema (monitor de recursos, brillo, pantallas, filtros de
// color, mantener despierta, buscar drivers -- ver systool.rs).
//
// Pensada para que nada de lo que activa quede pegado: cerrar Alejo Tools
// deshace el filtro de color, "mantener despierta" y cualquier pantalla
// suspendida (ver systool::cleanup_on_exit) -- acá del lado del frontend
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
    tempInfo: null,
    cleaningTemp: false,
    startupApps: [],
    health: null,
    checkingHealth: false,
    installedPrograms: null,
    selectedProgram: null,
    leftovers: null,
    hotkey: "Ctrl+Alt+S",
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
//  misma paleta/estilo del resto de Alejo Tools en vez de la del sistema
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

// ── Monitor de recursos ───────────────────────────────────────────────────
function fmtGb(v) { return `${v.toFixed(1)} GB`; }
function pctClass(p) { return p >= 90 ? "danger" : p >= 70 ? "warn" : ""; }

function renderSnapshot(snap) {
    const grid = q("sis-stat-grid");
    if (!grid) return;
    const memPct = snap.mem_total_gb > 0 ? (snap.mem_used_gb / snap.mem_total_gb) * 100 : 0;
    const gpuKnown = snap.gpu_percent !== null && snap.gpu_percent !== undefined;

    grid.innerHTML = `
        <div class="sis-stat">
            <div class="sis-stat-label">${icon("developer_board")} CPU</div>
            <div class="sis-stat-value">${snap.cpu_percent.toFixed(0)}%</div>
            <div class="sis-bar"><div class="sis-bar-fill ${pctClass(snap.cpu_percent)}" style="width:${Math.min(100, snap.cpu_percent)}%"></div></div>
            <div class="sis-stat-sub">${escHtml(snap.cpu_name) || "—"} · ${snap.cpu_cores} núcleos</div>
        </div>
        <div class="sis-stat">
            <div class="sis-stat-label">${icon("memory")} RAM</div>
            <div class="sis-stat-value">${memPct.toFixed(0)}%</div>
            <div class="sis-bar"><div class="sis-bar-fill ${pctClass(memPct)}" style="width:${Math.min(100, memPct)}%"></div></div>
            <div class="sis-stat-sub">${fmtGb(snap.mem_used_gb)} de ${fmtGb(snap.mem_total_gb)}</div>
        </div>
        <div class="sis-stat">
            <div class="sis-stat-label">${icon("monitor")} GPU</div>
            <div class="sis-stat-value">${gpuKnown ? snap.gpu_percent.toFixed(0) + "%" : "—"}</div>
            <div class="sis-bar"><div class="sis-bar-fill ${gpuKnown ? pctClass(snap.gpu_percent) : ""}" style="width:${gpuKnown ? Math.min(100, snap.gpu_percent) : 0}%"></div></div>
            <div class="sis-stat-sub">${escHtml(snap.gpu_name) || "—"}${gpuKnown ? " · aproximado" : " · no disponible"}</div>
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
// curso -- sin tener que cerrar y reabrir Alejo Tools.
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
    wrap.innerHTML = COLOR_MODES.map(m => `
        <button type="button" class="sis-btn sis-btn-toggle${S.colorMode === m.id ? " active" : ""}" data-mode="${m.id}">
            ${icon(m.icon)} ${m.label}
        </button>`).join("");
    wrap.querySelectorAll("[data-mode]").forEach(btn => {
        btn.onclick = () => setColorMode(btn.dataset.mode);
    });
}

async function setColorMode(mode) {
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
    // necesita permisos de administrador que Alejo Tools puede no tener.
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
        await navigator.clipboard.writeText(text);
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
    if (v === null || v === undefined) return "—";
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

// NUEVO (pedido del usuario -- "poder mover esas columnas desde su |"):
// cada encabezado es "draggable" -- arrastrarlo y soltarlo sobre otro
// intercambia sus posiciones en S.procColumns, que es lo que decide en
// qué orden se pintan las celdas de cada fila.
function renderProcessHeader() {
    const head = q("sis-proc-head");
    if (!head) return;
    head.innerHTML = S.procColumns.map(col => `
        <div class="sis-proc-col-head" draggable="true" data-col="${col}">
            <span class="sis-proc-col-grip">⋮⋮</span>${escHtml(PROC_COLUMN_LABELS[col] || col)}
        </div>`).join("") + `<div class="sis-proc-col-head sis-proc-col-head--actions">Acciones</div>`;

    let dragCol = null;
    head.querySelectorAll("[data-col]").forEach(el => {
        el.addEventListener("dragstart", e => {
            dragCol = el.dataset.col;
            el.classList.add("dragging");
            e.dataTransfer.effectAllowed = "move";
        });
        el.addEventListener("dragend", () => el.classList.remove("dragging"));
        el.addEventListener("dragover", e => { e.preventDefault(); el.classList.add("drag-over"); });
        el.addEventListener("dragleave", () => el.classList.remove("drag-over"));
        el.addEventListener("drop", e => {
            e.preventDefault();
            el.classList.remove("drag-over");
            const targetCol = el.dataset.col;
            if (!dragCol || dragCol === targetCol) return;
            const from = S.procColumns.indexOf(dragCol);
            const to = S.procColumns.indexOf(targetCol);
            if (from === -1 || to === -1) return;
            S.procColumns.splice(from, 1);
            S.procColumns.splice(to, 0, dragCol);
            renderProcessHeader();
            renderProcesses();
        });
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
                <div class="sis-proc-name" title="${escHtml(p.path || "")}">
                    ${p.suspicious ? icon("warning") : ""}${escHtml(p.name)}
                </div>
                ${p.suspicious ? `<div class="sis-proc-reason" title="${escHtml(p.suspicious_reason || "")}">${escHtml(p.suspicious_reason || "")}</div>` : ""}
            </div>`;
        case "cpu":
            return `<div class="sis-proc-num">${p.cpu_percent.toFixed(0)}%</div>`;
        case "gpu": {
            const g = S.gpuPerProcess[p.pid];
            return `<div class="sis-proc-num">${g !== undefined ? g.toFixed(0) + "%" : "—"}</div>`;
        }
        case "ram":
            return `<div class="sis-proc-num">${fmtMb(p.mem_mb)}</div>`;
        case "disk":
            return `<div class="sis-proc-num">${fmtKbps(p.disk_kbps)}</div>`;
        default:
            return "";
    }
}

function renderProcesses() {
    const wrap = q("sis-proc-list");
    if (!wrap) return;
    const filter = S.procFilter.trim().toLowerCase();
    let rows = S.processes.filter(p => !filter || p.name.toLowerCase().includes(filter));
    if (S.suspiciousOnly) rows = rows.filter(p => p.suspicious);
    const susCount = S.processes.filter(p => p.suspicious).length;
    const badge = q("sis-proc-susbadge");
    if (badge) {
        badge.textContent = susCount > 0 ? `${susCount} para revisar` : "";
        badge.classList.toggle("hidden", susCount === 0);
    }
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

    wrap.querySelectorAll("[data-killpid]").forEach(btn => {
        btn.onclick = async () => {
            const pid = parseInt(btn.dataset.killpid, 10);
            if (!confirm("¿Terminar este proceso? Podés perder trabajo sin guardar en ese programa.")) return;
            btn.disabled = true;
            try { await invoke("sys_kill_process", { pid }); await refreshProcesses(); }
            catch (e) { alert("No se pudo terminar: " + (e.message || e)); btn.disabled = false; }
        };
    });

    // NUEVO (pedido del usuario -- "alguna herramienta para verificar si
    // ese proceso es real o no"): calcula el hash SHA256 del ejecutable
    // acá mismo (sin mandar el archivo a ningún lado) y abre su ficha en
    // VirusTotal, que YA lo tiene indexado por hash si alguna vez lo vio
    // -- si no lo conoce, VirusTotal ofrece subirlo ahí mismo, decisión
    // del usuario, no algo que dispare esta app sola.
    wrap.querySelectorAll("[data-verifypid]").forEach(btn => {
        btn.onclick = async () => {
            const pid = parseInt(btn.dataset.verifypid, 10);
            const p = S.processes.find(x => x.pid === pid);
            if (!p || !p.path) { alert("No se pudo obtener la ruta de este proceso -- puede ser un proceso protegido del sistema (probá abrir Alejo Tools como administrador), o puede que ya haya cerrado."); return; }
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
            if (!p || !p.path) { alert("No se pudo obtener la ruta de este proceso -- puede ser un proceso protegido del sistema (probá abrir Alejo Tools como administrador), o puede que ya haya cerrado."); return; }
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
        wrap.innerHTML = `<div class="sis-empty">No se encontró ninguna app configurada para iniciar con Windows.</div>`;
        return;
    }
    wrap.innerHTML = S.startupApps.map(a => `
        <div class="sis-startup-row">
            <button type="button" class="sis-toggle-btn" data-toggle-id="${escHtml(a.id)}" title="${a.enabled ? "Deshabilitar" : "Habilitar"}">
                ${icon(a.enabled ? "toggle_on" : "toggle_off")}
            </button>
            <div class="sis-startup-info">
                <div class="sis-startup-name">${escHtml(a.name)}</div>
                <div class="sis-startup-source">${escHtml(a.source)}</div>
            </div>
        </div>`).join("");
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
    const el = q(`sis-section-${sectionId}`);
    if (!el) return;
    el.scrollIntoView({ behavior: "smooth", block: "start" });
    el.classList.add("sis-section--flash");
    setTimeout(() => el.classList.remove("sis-section--flash"), 1500);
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
            // desinstala DIRECTO acá mismo (pkexec pide la contraseña), así
            // que el aviso de confirmación tiene que ser honesto sobre eso
            // en vez de prometer un desinstalador que nunca aparece.
            const confirmMsg = isWindows()
                ? `Se va a abrir el desinstalador de "${p.name}" -- seguí sus propios pasos. ¿Continuar?`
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
                        if (confirm(`¿Ya terminaste de desinstalar "${p.name}"? Si confirmás, busco restos que haya dejado (carpetas con nombre parecido).`)) {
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
    wrap.innerHTML = `<div class="sis-hint">Revisá antes de borrar -- son coincidencias por nombre, no una confirmación de que pertenecen al programa desinstalado.</div>` +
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
    if (status) status.textContent = busy ? (label || "Seleccioná una región…") : "";
}

async function doCapture(mode) {
    setCaptureBusy(true, mode === "ocr" ? "Arrastrá sobre el texto…" : mode === "qr" ? "Arrastrá sobre el código QR…" : "Arrastrá para elegir la zona…");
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
// mano, agregá un botón que detecte lo que presiona y sobreescriba el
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
    if (span) span.textContent = "Presioná una combinación… (Esc para cancelar)";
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
// se cerró para cuando esto llega, así que se escucha acá, en la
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
        // ocr / qr -- ya se copió el texto solo (ver capture.rs), acá solo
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
      <span class="sis-hint">Si algo de acá abajo queda a medias (filtro de color trabado, pantalla que no vuelve a la normalidad…):</span>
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
      <span class="sis-hint">${icon("warning")} Alejo Tools no está corriendo como administrador -- "Instalar" (drivers) y verificar algunos procesos protegidos no van a funcionar hasta que lo esté.</span>
      <button type="button" class="sis-btn" id="sis-elevate-btn">Reabrir como administrador</button>
    </div>

    <div class="sis-section" id="sis-section-recursos">
      <div class="sis-section-header">${icon("developer_board")} Recursos del sistema</div>
      <div class="sis-section-body">
        <div class="sis-stat-grid" id="sis-stat-grid"></div>
        <div class="sis-disks" id="sis-disks"></div>
      </div>
    </div>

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
        <div class="sis-hint" style="margin-top:6px;">Filtro de color de pantalla (se apaga solo al cerrar Alejo Tools):</div>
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

    <div class="sis-section">
      <div class="sis-section-header">${icon("local_cafe")} Energía</div>
      <div class="sis-section-body">
        <label class="sis-check">
          <input type="checkbox" id="sis-keep-awake">
          <span>Mantener la PC despierta (no suspender ni apagar la pantalla) mientras Alejo Tools esté abierto</span>
        </label>
      </div>
    </div>

    <!-- NUEVO (pedido del usuario -- botón para apagar el PC en X tiempo,
         con contador y opción de cancelar desde acá mismo). A propósito
         programa el apagado REAL del sistema operativo (ver
         sys_schedule_shutdown, systool.rs) en vez de un timer interno de
         esta app -- así sigue en pie aunque cierres Alejo Tools antes de
         que llegue la hora, que es todo el sentido de "programar" un
         apagado. El contador de acá es solo visual. -->
    <div class="sis-section">
      <div class="sis-section-header">${icon("power_settings_new")} Apagar el equipo</div>
      <div class="sis-section-body">
        <div class="sis-hint">Programa un apagado real -- sigue en pie aunque cierres Alejo Tools. Se puede cancelar en cualquier momento desde acá.</div>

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

    <div class="sis-section" id="sis-section-drivers">
      <div class="sis-section-header">${icon("system_update")} Actualizaciones de drivers</div>
      <div class="sis-section-body">
        <div class="sis-hint">Busca de verdad contra Windows Update (lo mismo que "Actualizaciones opcionales" en Configuración) -- "Instalar" necesita permisos de administrador; si Alejo Tools no corre elevado, usá "Abrir Windows Update" como alternativa (Windows pide el permiso él mismo).</div>
        <div class="sis-row">
          <button type="button" class="sis-btn sis-btn-primary" id="sis-driver-search-btn">${icon("system_update")} Buscar actualizaciones</button>
          <button type="button" class="sis-btn" id="sis-driver-winupdate-btn">${icon("link")} Abrir Windows Update</button>
        </div>
        <div class="sis-driver-list" id="sis-driver-list"></div>
      </div>
    </div>

    <!-- NUEVO: en Linux los drivers se actualizan junto con el resto del
         sistema -- no hay "Windows Update" que buscar por separado, así
         que en vez de la sección de arriba (oculta ahí, ver isWindows()
         más abajo) se muestra este aviso corto señalando el camino real. -->
    <div class="sis-section hidden" id="sis-section-drivers-linux">
      <div class="sis-section-header">${icon("system_update")} Actualizaciones de drivers</div>
      <div class="sis-section-body">
        <div class="sis-hint">En Linux los drivers se actualizan junto con el resto del sistema, no por separado -- usá el actualizador de tu distro (ej. <code>sudo pacman -Syu</code> en Arch/CachyOS, <code>sudo apt upgrade</code> en Debian/Ubuntu, <code>sudo dnf upgrade</code> en Fedora).</div>
      </div>
    </div>

    <div class="sis-section">
      <div class="sis-section-header">${icon("content_copy")} Info del sistema</div>
      <div class="sis-section-body">
        <div class="sis-row">
          <button type="button" class="sis-btn" id="sis-copy-specs-btn">${icon("content_copy")} Copiar info del sistema</button>
        </div>
        <div class="sis-specs-box" id="sis-specs-box">Tocá "Copiar info del sistema" para verla acá.</div>
      </div>
    </div>

    <div class="sis-section" id="sis-section-procesos">
      <div class="sis-section-header">${icon("list")} Procesos activos <span class="sis-badge hidden" id="sis-proc-susbadge"></span></div>
      <div class="sis-section-body">
        <div class="sis-row">
          <input type="text" class="sis-input" id="sis-proc-filter" placeholder="Filtrar por nombre…" style="flex:1;">
          <label class="sis-check" style="white-space:nowrap;">
            <input type="checkbox" id="sis-proc-sus-only">
            <span>Solo sospechosos</span>
          </label>
        </div>
        <div class="sis-hint">Los marcados en amarillo tienen un nombre o una ruta inusual para lo que dicen ser -- no es un antivirus, es una señal para mirar más de cerca. Arrastrá los encabezados para reordenar las columnas.</div>
        <div class="sis-proc-table">
          <div class="sis-proc-head" id="sis-proc-head"></div>
          <div class="sis-proc-list" id="sis-proc-list"></div>
        </div>
      </div>
    </div>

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
          <label class="sis-label">Apps al iniciar Windows</label>
          <div class="sis-startup-list" id="sis-startup-list"></div>
        </div>
      </div>
    </div>

    <div class="sis-section">
      <div class="sis-section-header">${icon("health_and_safety")} Chequeo de salud</div>
      <div class="sis-section-body">
        <div class="sis-row">
          <button type="button" class="sis-btn sis-btn-primary" id="sis-health-btn">${icon("health_and_safety")} Revisar todo</button>
        </div>
        <div class="sis-health-list" id="sis-health-list"></div>
      </div>
    </div>

    <div class="sis-section">
      <div class="sis-section-header">${icon("delete_sweep")} Desinstalación profunda</div>
      <div class="sis-section-body">
        <div class="sis-hint">Abre el desinstalador propio de cada programa (nunca uno silencioso) y, si querés, busca después carpetas que le hayan quedado sueltas.</div>
        <div class="sis-uninstall-list" id="sis-uninstall-list"></div>
        <div class="sis-leftovers" id="sis-leftovers"></div>
      </div>
    </div>

    <div class="sis-section">
      <div class="sis-section-header">${icon("photo_camera")} Capturas, texto y códigos QR</div>
      <div class="sis-section-body">
        <div class="sis-hint">Todo va directo al portapapeles -- nunca se guarda un archivo en el disco (salvo un PNG temporal y efímero que el reconocimiento de texto necesita para leer la imagen, borrado apenas termina).</div>
        <!-- NUEVO (pedido del usuario -- "no quiero tener que ir hasta la
             herramienta para capturar una ventana"): la selección de
             ventana ahora vive DENTRO de la superposición oscura misma
             (capture.html) -- pasás el mouse por encima y se resalta, clic
             para capturarla -- así que el desplegable aparte que había acá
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
          <div class="sis-hint">Funciona aunque Alejo Tools no tenga el foco. Tocá el botón y presioná la combinación que quieras usar (con al menos una tecla modificadora -- Ctrl, Alt, Shift o Super).</div>
        </div>
      </div>
    </div>

  </div>
</div>`;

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
            if (!v || v <= 0) { alert("Ingresá una cantidad de minutos válida."); return; }
            startShutdownTimer(v);
        };
        q("sis-shutdown-cancel-btn").onclick = cancelShutdownTimer;
        q("sis-proc-filter").oninput = e => { S.procFilter = e.target.value; renderProcesses(); };
        q("sis-proc-sus-only").onchange = e => { S.suspiciousOnly = e.target.checked; renderProcesses(); };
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
    // corriendo de fondo estuviera a la vista o no. Se cortan acá y se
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
    },
});

})();
