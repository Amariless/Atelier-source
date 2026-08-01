// ui.js — Sincronización (panel de control de Syncthing)
//
// Syncthing corre como proceso propio manejado por Alejo Tools (ver
// src-tauri/src/syncthing.rs) -- no depende de tener SyncTrayzor abierto.
// Reutiliza la misma carpeta de configuración de Syncthing que SyncTrayzor
// ya usaba (identidad, carpetas y pares existentes se conservan), pero con
// un binario propio siempre actualizado (el que trae SyncTrayzor puede
// quedar viejo y no poder leer un config.xml más nuevo -- pasó de verdad
// al probar esto).

(function () {

// FIX (bug real): q/qa/ce NO son helpers globales de la app -- cada
// herramienta los define localmente (ver el mismo patrón exacto en
// MusicMetadataUpdater/ui.js) porque loadToolUi() en main.js ejecuta el
// código de cada herramienta con "new Function(...)" y una lista fija de
// parámetros (ctx, registerRenderer, invoke, el, lbl, ...) que NO incluye
// q/qa/ce. Sin esto, la primera línea que llamaba a q(...) tiraba
// "ReferenceError: q is not defined" justo después de armar el HTML --
// como #sm-download-prompt y #sm-main-content arrancan con class="hidden"
// y ese error cortaba render() antes de llegar a refreshAll() (que es lo
// que decide cuál de los dos mostrar), las dos quedaban ocultas: pantalla
// en blanco.
function q(sel)    { return document.querySelector(sel); }
function qa(sel)   { return document.querySelectorAll(sel); }
function ce(t,c,x) { const e=document.createElement(t); if(c) e.className=c; if(x) e.textContent=x; return e; }

const S = {
    running: false,
    binaryInstalled: false,
    myId: null,
    version: null,
    folders: [],
    devices: [],
    folderStatus: {},   // id -> estado de sync
    connections: {},    // deviceID -> conectado/no
    pending: {},         // id -> { offeredBy: { deviceID: {label,...} } }
    folderIcons: {},     // id -> nombre de ícono (cosmético, propio de Alejo Tools)
    openFolderMenu: null,
    openIconPicker: null,
    acceptingPending: null, // id de una oferta pendiente en medio de "elegir carpeta"
    pickedFolderPath: null,
    pickedAcceptPath: null,
    qrLoaded: false,
    pollTimer: null,
    busy: false,
};

// NUEVO (punto 3 -- alejarse de los emoji): set de íconos reales (SVG de
// Material Symbols, licencia Apache 2.0 -- ver icons/LICENSE.txt), bajados
// UNA sola vez a mano y guardados en tools/SyncManager/icons/ dentro del
// proyecto. El usuario nunca los descarga en tiempo de ejecución -- ui.js
// solo lee estos archivos locales (mismo mecanismo que ya usa el genres.json
// de MusicMetadataUpdater: get_tools_dir + fs_read_file). Música y Libros
// están sí o sí pedidos; el resto son categorías típicas de más.
const ICON_FILES = [
    ["folder", "General"],
    ["music_note", "Música"],
    ["menu_book", "Libros"],
    ["movie", "Películas"],
    ["photo_library", "Fotos"],
    ["description", "Documentos"],
    ["backup", "Backup"],
    ["code", "Código"],
    ["sports_esports", "Juegos"],
    ["work", "Trabajo"],
    ["download", "Descargas"],
    ["palette", "Diseño"],
];
const ICON_LABELS = Object.fromEntries(ICON_FILES);

const _iconCache = {}; // nombre -> markup <svg>... ya leído del disco
let _toolsDirCache = null;

async function loadIcon(name) {
    if (_iconCache[name]) return _iconCache[name];
    try {
        if (!_toolsDirCache) _toolsDirCache = await invoke("get_tools_dir");
        const path = `${_toolsDirCache}/SyncManager/icons/${name}.svg`;
        const bytes = await invoke("fs_read_file", { path });
        const svg = new TextDecoder().decode(new Uint8Array(bytes));
        _iconCache[name] = svg;
        return svg;
    } catch (e) {
        return "";
    }
}

// "more_vert" es el ícono de "⋮" del botón de configurar cada carpeta --
// no es una categoría elegible en el picker, por eso no vive en
// ICON_FILES, pero igual hace falta precargarlo.
const CHROME_ICONS = ["more_vert"];

async function preloadIcons() {
    await Promise.all([...ICON_FILES.map(([name]) => loadIcon(name)), ...CHROME_ICONS.map(loadIcon)]);
}

function iconSvg(name) {
    return _iconCache[name] || _iconCache.folder || "";
}

const FOLDER_TYPE_LABELS = {
    "sendreceive": "Enviar y recibir",
    "sendonly": "Solo enviar",
    "receiveonly": "Solo recibir",
};

function shortId(id) {
    return id ? id.split("-")[0] : "";
}

function fmtBytes(n) {
    if (!n && n !== 0) return "";
    const units = ["B","KB","MB","GB","TB"];
    let i = 0, v = n;
    while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
    return `${v.toFixed(v >= 10 || i === 0 ? 0 : 1)} ${units[i]}`;
}

async function refreshStatus() {
    try {
        const st = await invoke("st_status");
        S.running = st.running;
        S.binaryInstalled = st.binary_installed;
        S.myId = st.my_id || S.myId;
        S.version = st.version;
    } catch (e) {
        S.running = false;
    }
    renderStatusBar();
    renderGate();
}

// NUEVO (punto 1): antes, si Syncthing estaba apagado, refreshAll() cortaba
// con un "return" temprano y ninguno de los render*() de abajo llegaba a
// correr -- ID, QR, carpetas y dispositivos quedaban en blanco aunque ya
// se supieran de una vuelta anterior. Ahora el fetch en vivo solo se hace
// si está prendido, pero los render*() siempre corren al final, usando lo
// último conocido (cacheado en localStorage, ver loadCachedState/
// saveCachedState) cuando está apagado.
async function refreshAll() {
    await refreshStatus();
    if (S.running) {
        try {
            const [folders, devices, conns, pending, icons] = await Promise.all([
                invoke("st_get_folders"),
                invoke("st_get_devices"),
                invoke("st_connections").catch(() => null),
                invoke("st_pending_folders").catch(() => ({})),
                invoke("st_get_folder_icons").catch(() => ({})),
            ]);
            S.folders = folders || [];
            S.devices = devices || [];
            S.connections = (conns && conns.connections) || {};
            S.pending = pending || {};
            S.folderIcons = icons || {};
            // Estado de sync por carpeta -- en paralelo, mejor esfuerzo (si
            // una falla no debe tumbar el resto).
            const statuses = await Promise.all(
                S.folders.map(f => invoke("st_get_folder_status", { id: f.id }).catch(() => null))
            );
            S.folderStatus = {};
            S.folders.forEach((f, i) => { S.folderStatus[f.id] = statuses[i]; });
            saveCachedState();
        } catch (e) {
            console.warn("SyncManager refreshAll:", e);
        }
    }
    renderMyDevice();
    renderPending();
    renderFolders();
    renderDevices();
}

// Cache liviano en localStorage -- pura comodidad visual para no arrancar
// en blanco cada vez que se abre la herramienta con Syncthing apagado. No
// reemplaza nada de la config real (esa vive en Syncthing mismo); si algo
// cambió mientras tanto, el próximo refreshAll() con Syncthing prendido lo
// corrige solo.
const SM_CACHE_KEY = "alejo-sync-last-known";
function loadCachedState() {
    try {
        const raw = localStorage.getItem(SM_CACHE_KEY);
        if (!raw) return;
        const cached = JSON.parse(raw);
        S.myId = cached.myId || null;
        S.folders = cached.folders || [];
        S.devices = cached.devices || [];
        S.folderIcons = cached.folderIcons || {};
    } catch (e) {}
}
function saveCachedState() {
    try {
        localStorage.setItem(SM_CACHE_KEY, JSON.stringify({
            myId: S.myId, folders: S.folders, devices: S.devices, folderIcons: S.folderIcons,
        }));
    } catch (e) {}
}

function startPolling() {
    clearInterval(S.pollTimer);
    // No refresca mientras el usuario tiene abierto el panel de "aceptar
    // solicitud pendiente" -- aunque los botones ya se recablean bien en
    // cada render (ver renderPending), reconstruir el panel entero cada
    // 5s en medio de elegir una carpeta es una molestia visual innecesaria.
    S.pollTimer = setInterval(() => { if (!S.busy && !S.acceptingPending) refreshAll(); }, 5000);
}

// ════════════════════════════════════════════════════════════
//  RENDER
// ════════════════════════════════════════════════════════════

function renderGate() {
    const prompt = q("#sm-download-prompt");
    const main = q("#sm-main-content");
    if (!prompt || !main) return;
    if (S.binaryInstalled) {
        prompt.classList.add("hidden");
        main.classList.remove("hidden");
    } else {
        prompt.classList.remove("hidden");
        main.classList.add("hidden");
    }
}

function renderStatusBar() {
    const dot = q("#sm-status-dot");
    const text = q("#sm-status-text");
    const sub = q("#sm-status-sub");
    const toggleBtn = q("#sm-toggle-btn");
    if (!dot || !text) return;
    dot.classList.toggle("on", S.running);
    dot.classList.toggle("busy", S.busy);
    text.textContent = S.busy ? "Trabajando…" : (S.running ? "Encendido" : "Apagado");
    if (sub) {
        if (S.running && S.version) sub.textContent = `Syncthing ${S.version}`;
        else if (!S.running && (S.folders.length || S.devices.length || S.myId)) sub.textContent = "Mostrando la última información conocida";
        else sub.textContent = "";
    }
    if (toggleBtn) {
        toggleBtn.textContent = S.running ? "Apagar" : "Encender";
        toggleBtn.disabled = S.busy || !S.binaryInstalled;
    }
}

async function renderMyDevice() {
    const idEl = q("#sm-my-id");
    if (idEl) idEl.textContent = S.myId || "—";
    if (!S.myId || S.qrLoaded) return;
    const box = q("#sm-qr-box");
    if (!box) return;
    try {
        const svg = await invoke("st_my_id_qr");
        box.innerHTML = svg;
        box.classList.remove("loading");
        S.qrLoaded = true;
    } catch (e) {
        box.textContent = "No se pudo generar el QR";
    }
}

function folderStateBadge(f) {
    if (f.paused) return `<span class="sm-badge paused">Pausada</span>`;
    const st = S.folderStatus[f.id];
    const state = st && st.state;
    if (state === "syncing") {
        const pct = st.globalBytes ? Math.round((st.inSyncBytes / st.globalBytes) * 100) : 0;
        return `<span class="sm-badge syncing">Sincronizando ${pct}%</span>`;
    }
    if (state === "idle") return `<span class="sm-badge ok">Al día</span>`;
    if (state === "scanning") return `<span class="sm-badge syncing">Escaneando</span>`;
    return `<span class="sm-badge">${state || "—"}</span>`;
}

// NUEVO (punto 2): las carpetas que otro dispositivo ofrece pero que
// todavía no se aceptaron acá (Syncthing nunca sincroniza nada hasta que
// el lado que recibe elige una carpeta local a mano) -- antes esto era
// invisible en Alejo Tools, aunque la GUI real de Syncthing sí lo mostraba.
function renderPending() {
    const section = q("#sm-pending-section");
    const body = q("#sm-pending-body");
    if (!section || !body) return;
    const entries = [];
    for (const [id, info] of Object.entries(S.pending || {})) {
        for (const [deviceId, offer] of Object.entries(info.offeredBy || {})) {
            entries.push({ id, deviceId, label: offer.label || id });
        }
    }
    if (!entries.length) {
        section.classList.add("hidden");
        S.acceptingPending = null;
        return;
    }
    section.classList.remove("hidden");
    body.innerHTML = entries.map(e => {
        const device = S.devices.find(d => d.deviceID === e.deviceId);
        const deviceName = device ? (device.name || shortId(e.deviceId)) : shortId(e.deviceId);
        const isAccepting = S.acceptingPending
            && S.acceptingPending.id === e.id
            && S.acceptingPending.deviceId === e.deviceId;
        return `
        <div>
          <div class="sm-row">
            <span class="sm-row-icon-svg">${iconSvg("download")}</span>
            <div class="sm-row-main">
              <span class="sm-row-label">${escHtml(e.label)}</span>
              <span class="sm-row-sub">Ofrecida por ${escHtml(deviceName)}</span>
            </div>
            <div class="sm-row-actions">
              <button class="sm-btn sm-btn-small sm-btn-primary" data-accept-pending="${e.id}" data-accept-device="${e.deviceId}" data-accept-label="${escHtml(e.label)}">Aceptar</button>
              <button class="sm-btn sm-btn-small sm-btn-danger" data-dismiss-pending="${e.id}" data-dismiss-device="${e.deviceId}" data-dismiss-label="${escHtml(e.label)}">Rechazar</button>
            </div>
          </div>
          ${isAccepting ? `
          <div class="sm-share-panel">
            <span class="sm-share-hint">Elegí dónde guardarla en esta PC</span>
            <div class="sm-add-row" style="padding:0;border:none;">
              <input class="sm-inp" id="sm-accept-path" placeholder="Ruta de la carpeta" readonly value="${escHtml(S.pickedAcceptPath || "")}">
              <button class="sm-btn sm-btn-small" id="sm-accept-pick-btn">Elegir…</button>
              <button class="sm-btn sm-btn-primary sm-btn-small" id="sm-accept-confirm-btn">Confirmar</button>
            </div>
          </div>` : ""}
        </div>`;
    }).join("");

    body.querySelectorAll("[data-accept-pending]").forEach(el => {
        el.onclick = () => {
            const id = el.dataset.acceptPending, deviceId = el.dataset.acceptDevice, label = el.dataset.acceptLabel;
            const already = S.acceptingPending && S.acceptingPending.id === id && S.acceptingPending.deviceId === deviceId;
            S.acceptingPending = already ? null : { id, deviceId, label };
            S.pickedAcceptPath = null;
            renderPending();
        };
    });
    body.querySelectorAll("[data-dismiss-pending]").forEach(el => {
        el.onclick = async () => {
            if (!confirm(`¿Rechazar "${el.dataset.dismissLabel}"? Syncthing va a dejar de ofrecértela.`)) return;
            try {
                await invoke("st_dismiss_pending_folder", {
                    id: el.dataset.dismissPending,
                    deviceId: el.dataset.dismissDevice,
                    label: el.dataset.dismissLabel,
                });
                await refreshAll();
            } catch (e) { alert("No se pudo rechazar: " + (e.message || e)); }
        };
    });

    // FIX (bug real): "Elegir…" y "Confirmar" fallaban seguido porque solo
    // se cableaban UNA VEZ, dentro del clic de "Aceptar" -- pero el
    // sondeo automático (cada 5s, ver startPolling) vuelve a llamar a
    // renderPending() y reconstruye este HTML de cero, creando botones
    // <button> NUEVOS que quedaban sin ningún onclick. Si el usuario
    // tardaba más de 5s en elegir la carpeta o en confirmar (lo normal,
    // abrir un diálogo de Windows lleva su tiempo), el botón que tenía
    // en pantalla ya era uno "muerto". Ahora se recablean acá, sin
    // condición, cada vez que esta función corre -- pase lo que pase con
    // el sondeo, el botón que el usuario ve siempre tiene su handler.
    const pickBtn = q("#sm-accept-pick-btn");
    if (pickBtn) {
        pickBtn.onclick = async () => {
            try {
                const paths = await invoke("pick_paths", { folder: true, multiple: false, mode: "folder" });
                if (paths && paths.length) {
                    S.pickedAcceptPath = paths[0];
                    const inp = q("#sm-accept-path");
                    if (inp) inp.value = paths[0];
                }
            } catch (err) {}
        };
    }
    const confirmBtn = q("#sm-accept-confirm-btn");
    if (confirmBtn && S.acceptingPending) {
        const { id, deviceId, label } = S.acceptingPending;
        confirmBtn.onclick = async () => {
            if (!S.pickedAcceptPath) { alert("Elegí primero una carpeta."); return; }
            try {
                await invoke("st_accept_pending_folder", { id, deviceId, path: S.pickedAcceptPath, label });
                S.acceptingPending = null;
                S.pickedAcceptPath = null;
                await refreshAll();
            } catch (err) { alert("No se pudo aceptar: " + (err.message || err)); }
        };
    }
}

function renderFolders() {
    const body = q("#sm-folders-body");
    if (!body) return;
    if (!S.folders.length) {
        body.innerHTML = `<div class="sm-empty">Sin carpetas todavía — agregá una abajo</div>`;
        return;
    }
    body.innerHTML = S.folders.map(f => {
        return `
        <div>
          <div class="sm-row">
            <span class="sm-row-icon-svg">${iconSvg(S.folderIcons[f.id] || "folder")}</span>
            <div class="sm-row-main">
              <span class="sm-row-label">${escHtml(f.label || f.id)}</span>
              <span class="sm-row-sub">${escHtml(f.path || "")} · ${FOLDER_TYPE_LABELS[f.type] || f.type}</span>
            </div>
            ${folderStateBadge(f)}
            <div class="sm-row-actions">
              <button class="sm-btn sm-btn-small sm-icon-btn" data-menu-folder="${f.id}" title="Configurar"><span class="sm-icon-inline">${iconSvg("more_vert")}</span></button>
            </div>
          </div>
          ${S.openFolderMenu === f.id ? renderFolderMenu(f) : ""}
        </div>`;
    }).join("");

    body.querySelectorAll("[data-menu-folder]").forEach(el => {
        el.onclick = () => {
            const id = el.dataset.menuFolder;
            S.openFolderMenu = S.openFolderMenu === id ? null : id;
            renderFolders();
        };
    });
    wireFolderMenuHandlers(body);
}

// NUEVO (punto 5): todo lo de configurar una carpeta (tipo, vigilar
// cambios, ícono, pausar, con quién compartirla, quitarla) vive detrás del
// botón "⋯" de esa carpeta en vez de amontonar botones en la fila.
function renderFolderMenu(f) {
    const shared = new Set((f.devices || []).map(d => d.deviceID));
    const otherDevices = S.devices.filter(d => d.deviceID !== S.myId);
    return `<div class="sm-share-panel">
        <span class="sm-share-hint">Tipo de carpeta</span>
        <select class="sm-inp" data-set-type="${f.id}">
            ${Object.entries(FOLDER_TYPE_LABELS).map(([val, lbl]) => `<option value="${val}" ${f.type === val ? "selected" : ""}>${lbl}</option>`).join("")}
        </select>

        <span class="sm-share-hint">Ícono</span>
        ${renderIconPicker(f)}

        <label class="sm-share-check">
            <input type="checkbox" data-set-watcher="${f.id}" ${f.fsWatcherEnabled ? "checked" : ""}>
            Vigilar cambios automáticamente
        </label>
        <label class="sm-share-check">
            <input type="checkbox" data-set-paused="${f.id}" ${f.paused ? "checked" : ""}>
            Pausada
        </label>

        <span class="sm-share-hint">Compartir con...</span>
        ${otherDevices.length ? otherDevices.map(d => `
            <label class="sm-share-check">
                <input type="checkbox" data-share="${f.id}" data-device="${d.deviceID}" ${shared.has(d.deviceID) ? "checked" : ""}>
                ${escHtml(d.name || shortId(d.deviceID))}
            </label>`).join("") : `<span class="sm-hint">Agregá un dispositivo primero.</span>`}

        <div style="display:flex;justify-content:flex-end;padding-top:4px;">
            <button class="sm-btn sm-btn-small sm-btn-danger" data-remove-folder="${f.id}">Quitar carpeta</button>
        </div>
    </div>`;
}

// NUEVO (punto 3): un <select> nativo no puede mostrar imágenes en sus
// opciones (solo texto plano), así que el desplegable de ícono se arma a
// mano -- un botón con el ícono actual que abre una lista de íconos reales
// (SVG) para elegir.
function renderIconPicker(f) {
    const current = S.folderIcons[f.id] || "folder";
    const open = S.openIconPicker === f.id;
    return `<div class="sm-icon-picker">
        <button type="button" class="sm-icon-picker-btn" data-icon-toggle="${f.id}">
            <span class="sm-icon-inline">${iconSvg(current)}</span>
            <span>${ICON_LABELS[current] || current}</span>
            <span class="sm-icon-caret">▾</span>
        </button>
        ${open ? `<div class="sm-icon-picker-menu">
            ${ICON_FILES.map(([name, lbl]) => `
                <button type="button" class="sm-icon-picker-opt ${name === current ? "active" : ""}" data-icon-pick="${f.id}" data-icon-name="${name}">
                    <span class="sm-icon-inline">${iconSvg(name)}</span> ${lbl}
                </button>`).join("")}
        </div>` : ""}
    </div>`;
}

function wireFolderMenuHandlers(body) {
    body.querySelectorAll("[data-set-type]").forEach(el => {
        el.onchange = async () => {
            try {
                await invoke("st_update_folder", { id: el.dataset.setType, folderType: el.value });
                await refreshAll();
            } catch (e) { alert("No se pudo cambiar el tipo: " + (e.message || e)); }
        };
    });
    body.querySelectorAll("[data-icon-toggle]").forEach(el => {
        el.onclick = () => {
            const id = el.dataset.iconToggle;
            S.openIconPicker = S.openIconPicker === id ? null : id;
            renderFolders();
        };
    });
    body.querySelectorAll("[data-icon-pick]").forEach(el => {
        el.onclick = async () => {
            try {
                await invoke("st_set_folder_icon", { id: el.dataset.iconPick, icon: el.dataset.iconName });
                S.openIconPicker = null;
                await refreshAll();
            } catch (e) { alert("No se pudo cambiar el ícono: " + (e.message || e)); }
        };
    });
    body.querySelectorAll("[data-set-watcher]").forEach(el => {
        el.onchange = async () => {
            try {
                await invoke("st_update_folder", { id: el.dataset.setWatcher, fsWatcherEnabled: el.checked });
                await refreshAll();
            } catch (e) {
                alert("No se pudo cambiar: " + (e.message || e));
                el.checked = !el.checked;
            }
        };
    });
    body.querySelectorAll("[data-set-paused]").forEach(el => {
        el.onchange = async () => {
            try {
                await invoke("st_set_folder_paused", { id: el.dataset.setPaused, paused: el.checked });
                await refreshAll();
            } catch (e) {
                alert("No se pudo cambiar: " + (e.message || e));
                el.checked = !el.checked;
            }
        };
    });
    body.querySelectorAll("[data-share]").forEach(el => {
        el.onchange = async () => {
            try {
                await invoke("st_share_folder", {
                    folderId: el.dataset.share,
                    deviceId: el.dataset.device,
                    share: el.checked,
                });
                await refreshAll();
            } catch (e) {
                alert("No se pudo compartir: " + (e.message || e));
                el.checked = !el.checked;
            }
        };
    });
    body.querySelectorAll("[data-remove-folder]").forEach(el => {
        el.onclick = async () => {
            if (!confirm("¿Dejar de sincronizar esta carpeta? (no borra los archivos)")) return;
            try {
                await invoke("st_remove_folder", { id: el.dataset.removeFolder });
                await refreshAll();
            } catch (e) { alert("No se pudo quitar: " + (e.message || e)); }
        };
    });
}

function renderDevices() {
    const body = q("#sm-devices-body");
    if (!body) return;
    // FIX (punto 1): Syncthing siempre incluye una entrada para SÍ MISMO
    // ("Yo") en la lista de dispositivos -- mostrarla junto a los
    // dispositivos reales con los que te podés emparejar no tenía sentido
    // ("aparezco Yo como conectado"). Se filtra por comparación de ID, no
    // por nombre (el nombre "Yo" podría cambiar).
    const others = S.devices.filter(d => d.deviceID !== S.myId);
    if (!others.length) {
        body.innerHTML = `<div class="sm-empty">Sin dispositivos todavía — agregá uno abajo</div>`;
        return;
    }
    body.innerHTML = others.map(d => {
        const conn = S.connections[d.deviceID];
        const connected = conn && conn.connected;
        return `
        <div class="sm-row">
          <span class="sm-conn-dot ${connected ? "on" : ""}"></span>
          <div class="sm-row-main">
            <span class="sm-row-label">${escHtml(d.name || shortId(d.deviceID))}</span>
            <span class="sm-row-sub">${escHtml(d.deviceID)}</span>
          </div>
          <span class="sm-badge ${connected ? "ok" : ""}">${connected ? "Conectado" : "Sin conexión"}</span>
          <div class="sm-row-actions">
            <button class="sm-btn sm-btn-small sm-btn-danger" data-remove-device="${d.deviceID}">Quitar</button>
          </div>
        </div>`;
    }).join("");

    body.querySelectorAll("[data-remove-device]").forEach(el => {
        el.onclick = async () => {
            if (!confirm("¿Quitar este dispositivo?")) return;
            try {
                await invoke("st_remove_device", { id: el.dataset.removeDevice });
                await refreshAll();
            } catch (e) { alert("No se pudo quitar: " + (e.message || e)); }
        };
    });
}

function escHtml(s) {
    return String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

// ════════════════════════════════════════════════════════════
//  ACCIONES
// ════════════════════════════════════════════════════════════

async function doDownload() {
    const btn = q("#sm-download-btn");
    if (btn) { btn.disabled = true; btn.textContent = "Descargando…"; }
    const notifId = window.AlejoNotify?.push("Descargando Syncthing…");
    try {
        await invoke("st_ensure_binary");
        window.AlejoNotify?.update(notifId, "Syncthing descargado", "success");
        await refreshStatus();
    } catch (e) {
        window.AlejoNotify?.update(notifId, "No se pudo descargar Syncthing: " + (e.message || e), "error");
        if (btn) { btn.disabled = false; btn.textContent = "Descargar Syncthing"; }
    }
}

async function doToggle() {
    S.busy = true;
    renderStatusBar();
    const notifId = window.AlejoNotify?.push(S.running ? "Apagando Syncthing…" : "Encendiendo Syncthing…");
    try {
        if (S.running) {
            await invoke("st_stop");
            window.AlejoNotify?.update(notifId, "Syncthing apagado", "success");
        } else {
            await invoke("st_start");
            window.AlejoNotify?.update(notifId, "Syncthing encendido", "success");
        }
    } catch (e) {
        window.AlejoNotify?.update(notifId, "Error: " + (e.message || e), "error");
    }
    S.busy = false;
    await refreshAll();
}

async function doAddFolder() {
    const labelInp = q("#sm-folder-label");
    const label = (labelInp?.value || "").trim();
    const path = S.pickedFolderPath;
    if (!path) { alert("Elegí primero una carpeta."); return; }
    if (!label) { alert("Ponele un nombre a la carpeta."); return; }
    try {
        await invoke("st_add_folder", { path, label });
        if (labelInp) labelInp.value = "";
        S.pickedFolderPath = null;
        const pathInp = q("#sm-folder-path");
        if (pathInp) pathInp.value = "";
        await refreshAll();
    } catch (e) { alert("No se pudo agregar la carpeta: " + (e.message || e)); }
}

async function doAddDevice() {
    const nameInp = q("#sm-device-name");
    const idInp = q("#sm-device-id");
    const name = (nameInp?.value || "").trim();
    const id = (idInp?.value || "").trim().toUpperCase();
    if (!id) { alert("Pegá el ID del dispositivo."); return; }
    try {
        await invoke("st_add_device", { id, name: name || id });
        if (nameInp) nameInp.value = "";
        if (idInp) idInp.value = "";
        await refreshAll();
    } catch (e) { alert("No se pudo agregar el dispositivo: " + (e.message || e)); }
}

// ════════════════════════════════════════════════════════════
//  RENDERER
// ════════════════════════════════════════════════════════════
registerRenderer("syncmanager", {

  async render(tool, area) {
    // FIX (punto 1): antes de tocar el DOM siquiera, se carga lo último
    // conocido (si lo hay) para que el primer dibujado ya tenga algo que
    // mostrar -- ver renderStatusBar/renderMyDevice/renderFolders/
    // renderDevices más abajo, que ahora se llaman de una SIN esperar
    // ningún invoke().
    loadCachedState();

    toolOutput.style.display = "none";
    toolOutput.style.cssText = "display:none;flex:0;padding:0;";

    const toolView = document.getElementById("tool-view");
    if (toolView) toolView.style.cssText = "flex:1;display:flex;flex-direction:column;overflow:hidden;";

    area.style.cssText = "flex:1;min-height:0;height:100%;overflow:hidden;display:flex;flex-direction:column;padding:0;border:none;";

    area.innerHTML = `
<div class="sm-root">
  <div class="sm-panel">

    <div class="sm-download-prompt hidden" id="sm-download-prompt">
      <p>Syncthing todavía no está descargado. Alejo Tools maneja su propia
      copia (siempre actualizada) en vez de depender de otra app -- se
      descarga una sola vez, unos ~20&nbsp;MB desde el repositorio oficial
      de Syncthing en GitHub.</p>
      <button class="sm-btn sm-btn-primary" id="sm-download-btn">Descargar Syncthing</button>
    </div>

    <div id="sm-main-content" class="hidden" style="display:flex;flex-direction:column;gap:14px;">

      <div class="sm-status-bar">
        <span class="sm-status-dot" id="sm-status-dot"></span>
        <div style="flex:1;min-width:0;">
          <div class="sm-status-text" id="sm-status-text">Apagado</div>
          <div class="sm-status-sub" id="sm-status-sub"></div>
        </div>
        <button class="sm-btn sm-btn-small" id="sm-refresh-btn" title="Actualizar">↻</button>
        <button class="sm-btn sm-btn-primary" id="sm-toggle-btn">Encender</button>
      </div>

      <div class="sm-section hidden" id="sm-pending-section">
        <div class="sm-section-header"><span>Solicitudes pendientes</span></div>
        <div class="sm-section-body" id="sm-pending-body"></div>
      </div>

      <div class="sm-section">
        <div class="sm-section-header"><span>Mi dispositivo</span></div>
        <div class="sm-my-device">
          <div class="sm-qr-box loading" id="sm-qr-box">cargando…</div>
          <div class="sm-my-id-wrap">
            <div class="sm-my-id" id="sm-my-id">—</div>
            <button class="sm-btn sm-btn-small" id="sm-copy-id-btn">Copiar ID</button>
            <div class="sm-hint">Desde el celular: abrí Syncthing → Dispositivos → Agregar dispositivo remoto → Escanear código QR, y apuntale a este.</div>
          </div>
        </div>
      </div>

      <div class="sm-section">
        <div class="sm-section-header"><span>Carpetas</span></div>
        <div class="sm-section-body" id="sm-folders-body"><div class="sm-empty">Sin carpetas todavía</div></div>
        <div class="sm-add-row">
          <input class="sm-inp" id="sm-folder-label" placeholder="Nombre (ej. Música)">
          <input class="sm-inp" id="sm-folder-path" placeholder="Ruta de la carpeta" readonly>
          <button class="sm-btn sm-btn-small" id="sm-pick-folder-btn">Elegir…</button>
          <button class="sm-btn sm-btn-primary sm-btn-small" id="sm-add-folder-btn">+ Agregar</button>
        </div>
      </div>

      <div class="sm-section">
        <div class="sm-section-header"><span>Dispositivos</span></div>
        <div class="sm-section-body" id="sm-devices-body"><div class="sm-empty">Sin dispositivos todavía</div></div>
        <div class="sm-add-row">
          <input class="sm-inp" id="sm-device-name" placeholder="Nombre (ej. Mi celular)">
          <input class="sm-inp" id="sm-device-id" placeholder="ID del dispositivo (7 grupos)">
          <button class="sm-btn sm-btn-primary sm-btn-small" id="sm-add-device-btn">+ Agregar</button>
        </div>
      </div>

    </div>
  </div>
</div>
`;

    q("#sm-download-btn").onclick = doDownload;
    q("#sm-toggle-btn").onclick = doToggle;
    q("#sm-refresh-btn").onclick = () => refreshAll();
    q("#sm-copy-id-btn").onclick = () => {
        if (!S.myId) return;
        navigator.clipboard?.writeText(S.myId).then(() => {
            const nid = window.AlejoNotify?.push("ID copiado al portapapeles");
            if (nid) window.AlejoNotify.update(nid, "ID copiado al portapapeles", "success");
        }).catch(() => {});
    };
    q("#sm-pick-folder-btn").onclick = async () => {
        try {
            const paths = await invoke("pick_paths", { folder: true, multiple: false, mode: "folder" });
            if (paths && paths.length) {
                S.pickedFolderPath = paths[0];
                const pathInp = q("#sm-folder-path");
                if (pathInp) pathInp.value = paths[0];
                const labelInp = q("#sm-folder-label");
                if (labelInp && !labelInp.value.trim()) {
                    labelInp.value = paths[0].split(/[\\/]/).filter(Boolean).pop() || "";
                }
            }
        } catch (e) {}
    };
    q("#sm-add-folder-btn").onclick = doAddFolder;
    q("#sm-add-device-btn").onclick = doAddDevice;

    // FIX (punto 1): dibuja YA MISMO con lo que ya se tiene en S (cache de
    // localStorage, si había) -- sin esperar ningún invoke(). Antes,
    // esperar a preloadIcons() (12 lecturas de archivo) ANTES de siquiera
    // decidir qué mostrar dejaba la pantalla en blanco ese rato.
    renderStatusBar();
    renderGate();
    renderMyDevice();
    renderPending();
    renderFolders();
    renderDevices();

    // Los íconos y el estado real se cargan en paralelo, no uno atrás del
    // otro -- en cuanto los íconos estén listos se vuelve a dibujar (por
    // si refreshAll() ya terminó primero y dibujó sin ellos).
    preloadIcons().then(() => { renderFolders(); renderPending(); });
    await refreshAll();
    startPolling();
  },

  onOutput() {},
  onDone() {},

}); // registerRenderer

})();
