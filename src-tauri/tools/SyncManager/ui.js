// ui.js: Sincronización (panel de control de Syncthing)
//
// Syncthing corre como proceso propio manejado por Atelier (ver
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

// NUEVO (notificaciones -- whitelist punto 6): saber si el usuario está
// mirando esta misma herramienta ahora mismo, para no avisarle de algo que
// ya tiene delante. `ctx` (window._toolCtx) es un parámetro que main.js le
// inyecta a todo ui.js -- ver loadToolUi.
function isOnSyncTab() {
    return !!(typeof ctx !== "undefined" && ctx && ctx.activeTool && ctx.activeTool.id === "SyncManager");
}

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
    conflicts: [],        // NUEVO: grupos de archivos en conflicto (ver st_list_conflicts)
    duplicates: null,     // NUEVO: null = todavía no se buscó (ver st_find_duplicate_files); [] = se buscó y no había
    scanningDuplicates: false,
    folderIcons: {},     // id -> nombre de ícono (cosmético, propio de Atelier)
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
    const _a = window.AtelierIcons && window.AtelierIcons.legacy(name);
    if (_a) return (_iconCache[name] = _a);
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

// "more_vert" es el ícono de "⋮" del botón de configurar cada carpeta, y
// "sync" el del encabezado de "Conflictos de sincronización" -- ninguno es
// una categoría elegible en el picker de carpeta, por eso no viven en
// ICON_FILES, pero igual hace falta precargarlos.
const CHROME_ICONS = ["more_vert", "sync"];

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
        // FIX (Sync #1): guardado aparte del de refreshAll() -- esto se
        // sabe apenas Syncthing responde (o no), sin depender de que
        // también esté prendido, así la próxima vez que se abra la
        // herramienta el primer dibujado ya no asume "no instalado".
        saveCachedState({ binaryInstalled: S.binaryInstalled });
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
            const [folders, devices, conns, pending, icons, conflicts] = await Promise.all([
                invoke("st_get_folders"),
                invoke("st_get_devices"),
                invoke("st_connections").catch(() => null),
                invoke("st_pending_folders").catch(() => ({})),
                invoke("st_get_folder_icons").catch(() => ({})),
                // NUEVO: archivos en conflicto (ver renderConflicts) --
                // "mejor esfuerzo" como el resto: si falla (Syncthing
                // recién arrancando, permisos, etc.) no debe tumbar el
                // resto del panel.
                invoke("st_list_conflicts").catch(() => []),
            ]);
            S.folders = folders || [];
            S.devices = devices || [];
            S.connections = (conns && conns.connections) || {};
            S.pending = pending || {};
            S.folderIcons = icons || {};
            S.conflicts = conflicts || [];
            // Estado de sync por carpeta -- en paralelo, mejor esfuerzo (si
            // una falla no debe tumbar el resto).
            const statuses = await Promise.all(
                S.folders.map(f => invoke("st_get_folder_status", { id: f.id }).catch(() => null))
            );
            const newFolderStatus = {};
            S.folders.forEach((f, i) => { newFolderStatus[f.id] = statuses[i]; });

            // NUEVO (notificaciones -- whitelist punto 6): "terminó de
            // sincronizar" o "hubo un error" -- se detecta por TRANSICIÓN
            // de estado (comparado contra el poll anterior), no por el
            // estado en sí, para no repetir la misma notificación en cada
            // refresh mientras una carpeta se queda quieta en "Al día". Solo
            // si no se está mirando esta misma herramienta -- si el usuario
            // ya está aquí, el badge de la carpeta ya se lo muestra solo.
            if (!isOnSyncTab()) {
                const prev = S._prevFolderStatus || {};
                S.folders.forEach(f => {
                    const prevState = prev[f.id] && prev[f.id].state;
                    const curState = newFolderStatus[f.id] && newFolderStatus[f.id].state;
                    if (!prevState || !curState || prevState === curState) return;
                    const label = f.label || f.id;
                    const wasSyncing = prevState === "syncing" || prevState === "scanning";
                    const knownGoodStates = ["idle", "syncing", "scanning"];
                    if (wasSyncing && curState === "idle") {
                        window.AlejoNotify?.push(`"${label}" terminó de sincronizar`);
                    } else if (!knownGoodStates.includes(curState)) {
                        window.AlejoNotify?.push(`Error sincronizando "${label}": ${curState}`);
                    }
                });
            }
            S._prevFolderStatus = newFolderStatus;
            S.folderStatus = newFolderStatus;
            saveCachedState({ myId: S.myId, folders: S.folders, devices: S.devices, folderIcons: S.folderIcons });
        } catch (e) {
            console.warn("SyncManager refreshAll:", e);
        }
    }
    renderMyDevice();
    renderPending();
    renderConflicts();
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
        // FIX (Sync #1): esto faltaba -- binaryInstalled arrancaba SIEMPRE
        // en `false` (el default de S) hasta que la primera llamada a
        // st_status() resolviera, y renderGate() corre ANTES de eso (ver
        // render()) -- así que la primera vez que se abría la herramienta
        // en cada sesión siempre se veía el cartel de "Descargar Syncthing"
        // un instante, aunque ya estuviera instalado. Si esa primera
        // llamada además tardaba o fallaba en silencio (ver refreshStatus,
        // que no toca binaryInstalled en el catch), el cartel se quedaba
        // pegado ahí. Ahora arranca con el último valor real conocido.
        S.binaryInstalled = !!cached.binaryInstalled;
    } catch (e) {}
}
// NUEVO: recibe un objeto parcial y lo fusiona con lo que ya había en el
// cache en vez de pisarlo entero -- refreshStatus() necesita poder guardar
// SOLO binaryInstalled (se sabe apenas arranca, sin esperar a que
// Syncthing esté prendido) sin borrar folders/devices/etc. que se
// guardaron en una vuelta anterior de refreshAll().
function saveCachedState(partial) {
    try {
        const raw = localStorage.getItem(SM_CACHE_KEY);
        const existing = raw ? JSON.parse(raw) : {};
        localStorage.setItem(SM_CACHE_KEY, JSON.stringify(Object.assign({}, existing, partial)));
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
    // NUEVO: con Syncthing apagado, todo lo demás (pendientes, conflictos,
    // mi dispositivo, carpetas, dispositivos) queda mostrando datos VIEJOS
    // -- nada de eso se puede tocar ni confiar en que esté al día hasta que
    // se vuelva a encender. Se grisa/deshabilita todo EXCEPTO la barra de
    // estado (donde está justamente el botón para volver a encenderlo) --
    // ver .sm-off en style.css, que apunta a los hijos directos de
    // #sm-main-content salvo .sm-status-bar.
    const main = q("#sm-main-content");
    if (main) main.classList.toggle("sm-off", !S.running);
}

async function renderMyDevice() {
    const idEl = q("#sm-my-id");
    if (idEl) idEl.textContent = S.myId || "-";
    const box = q("#sm-qr-box");
    if (!box || S.qrFor === S.myId && S.myId) return;
    // El ID no cambia mientras exista el certificado: si no lo tenemos de
    // una sesión anterior se lee del binario (sin encender Syncthing).
    if (!S.myId && S.binaryInstalled) {
        try { S.myId = await invoke("st_device_id_offline"); if (idEl) idEl.textContent = S.myId; } catch (e) { /* aún sin identidad */ }
    }
    if (!S.myId) {
        box.classList.add("loading");
        box.textContent = "El QR aparece al encender Sync por primera vez";
        return;
    }
    try {
        box.innerHTML = await invoke("st_qr_svg", { text: S.myId });
        box.classList.remove("loading");
        S.qrFor = S.myId;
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
    return `<span class="sm-badge">${state || "-"}</span>`;
}

// NUEVO (punto 2): las carpetas que otro dispositivo ofrece pero que
// todavía no se aceptaron aquí (Syncthing nunca sincroniza nada hasta que
// el lado que recibe elige una carpeta local a mano) -- antes esto era
// invisible en Atelier, aunque la GUI real de Syncthing sí lo mostraba.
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
            <span class="sm-share-hint">Elige dónde guardarla en esta PC</span>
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
    // en pantalla ya era uno "muerto". Ahora se recablean aquí, sin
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
            if (!S.pickedAcceptPath) { alert("Elige primero una carpeta."); return; }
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
        body.innerHTML = `<div class="sm-empty">Sin carpetas todavía: agrega una abajo</div>`;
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
        <!-- FIX (pedido del usuario -- "cambia el check de compartir con...
             a algo más contundente, que haga sentir al usuario que de
             verdad está haciendo algo, con una mini animación de carga"):
             un checkbox nativo cambia de estado instantáneo, sin ningún
             indicio de que hay un pedido de verdad viajando a Syncthing
             (st_share_folder es async, puede tardar un rato en redes
             lentas) -- ahora es un switch más grande + un spinner mientras
             el await de abajo está en vuelo (NO es una animación falsa --
             es el tiempo real del pedido, ver wireShareToggles). -->
        ${otherDevices.length ? otherDevices.map(d => `
            <label class="sm-share-toggle-row">
                <span class="sm-share-toggle" data-share="${f.id}" data-device="${d.deviceID}" data-checked="${shared.has(d.deviceID) ? "1" : "0"}">
                    <span class="sm-share-toggle-knob"></span>
                    <span class="sm-share-toggle-spinner"></span>
                </span>
                ${escHtml(d.name || shortId(d.deviceID))}
            </label>`).join("") : `<span class="sm-hint">Agrega un dispositivo primero.</span>`}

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
    body.querySelectorAll(".sm-share-toggle").forEach(el => {
        el.onclick = async () => {
            if (el.classList.contains("sm-share-toggle--busy")) return; // ya hay un pedido en vuelo
            const wasChecked = el.dataset.checked === "1";
            const nextChecked = !wasChecked;
            el.dataset.checked = nextChecked ? "1" : "0";
            el.classList.add("sm-share-toggle--busy");
            try {
                await invoke("st_share_folder", {
                    folderId: el.dataset.share,
                    deviceId: el.dataset.device,
                    share: nextChecked,
                });
                await refreshAll();
            } catch (e) {
                alert("No se pudo compartir: " + (e.message || e));
                el.dataset.checked = wasChecked ? "1" : "0";
                el.classList.remove("sm-share-toggle--busy");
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
    // dispositivos reales con los que te puedes emparejar no tenía sentido
    // ("aparezco Yo como conectado"). Se filtra por comparación de ID, no
    // por nombre (el nombre "Yo" podría cambiar).
    const others = S.devices.filter(d => d.deviceID !== S.myId);
    if (!others.length) {
        body.innerHTML = `<div class="sm-empty">Sin dispositivos todavía: agrega uno abajo</div>`;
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
function escAttr(s) {
    return String(s || "").replace(/&/g, "&amp;").replace(/"/g, "&quot;");
}
function fmtDate(secs) {
    if (!secs) return "-";
    const d = new Date(secs * 1000);
    const pad = n => String(n).padStart(2, "0");
    return `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

// NUEVO: menú de conflictos (Syncthing crea copias "archivo.sync-conflict-
// FECHA-HORA-DISPOSITIVO.ext" cuando no puede resolver un cambio solo, y no
// tiene ninguna UI propia para elegir con cuál quedarse -- ver
// st_list_conflicts/st_resolve_conflict en syncthing.rs). Las variantes ya
// vienen ordenadas de más reciente a más vieja desde el backend, así que la
// primera de cada grupo es directamente la que se marca como recomendada.
function variantDeviceLabel(v) {
    if (v.is_original) return "Versión actual (sin resolver)";
    if (v.device_name) return v.device_name;
    if (v.device_short_id) return `Dispositivo ${v.device_short_id}`;
    return "Dispositivo desconocido";
}

function renderConflicts() {
    const section = q("#sm-conflicts-section");
    const body = q("#sm-conflicts-body");
    if (!section || !body) return;
    if (!S.conflicts.length) {
        section.classList.add("hidden");
        return;
    }
    section.classList.remove("hidden");
    body.innerHTML = S.conflicts.map((g, gi) => `
        <div class="sm-conflict-group">
          <div class="sm-conflict-group-header">
            <span class="sm-row-icon-svg">${iconSvg("sync")}</span>
            <div class="sm-row-main">
              <span class="sm-row-label">${escHtml(g.file_name)}</span>
              <span class="sm-row-sub">${escHtml(g.folder_label)} · ${escHtml(g.base_path)}</span>
            </div>
          </div>
          <div class="sm-conflict-variants">
            ${g.variants.map((v, vi) => `
              <div class="sm-conflict-variant${vi === 0 ? " sm-conflict-variant--recent" : ""}">
                <div class="sm-row-main">
                  <span class="sm-row-label">${escHtml(variantDeviceLabel(v))}${vi === 0 ? ` <span class="sm-badge ok">Más reciente</span>` : ""}</span>
                  <span class="sm-row-sub">${fmtDate(v.modified_secs)} · ${fmtBytes(v.size_bytes)}${v.is_original ? " · archivo actual" : ""}</span>
                </div>
                <button class="sm-btn sm-btn-small sm-btn-primary" data-keep-group="${gi}" data-keep-path="${escAttr(v.path)}">Usar esta versión</button>
              </div>`).join("")}
          </div>
        </div>`).join("");

    body.querySelectorAll("[data-keep-group]").forEach(btn => {
        btn.onclick = async () => {
            const g = S.conflicts[Number(btn.dataset.keepGroup)];
            if (!g) return;
            if (!confirm(`¿Usar esta versión de "${g.file_name}"? Las demás copias en conflicto se van a borrar.`)) return;
            btn.disabled = true;
            const original = btn.textContent;
            btn.textContent = "Aplicando…";
            try {
                await invoke("st_resolve_conflict", {
                    folderId: g.folder_id,
                    basePath: g.base_path,
                    keepPath: btn.dataset.keepPath,
                    allPaths: g.variants.filter(v => !v.is_original).map(v => v.path),
                });
                await refreshAll();
            } catch (e) {
                alert("No se pudo resolver el conflicto: " + (e.message || e));
                btn.disabled = false;
                btn.textContent = original;
            }
        };
    });
}

// NUEVO: archivos duplicados -- protección aparte de los conflictos de
// arriba (ver st_find_duplicate_files en syncthing.rs). Bajo demanda: el
// botón "Buscar duplicados" dispara el escaneo, no corre solo.
function renderDuplicates() {
    const btn = q("#sm-scan-duplicates-btn");
    const body = q("#sm-duplicates-body");
    if (!body) return;

    if (btn) {
        btn.disabled = S.scanningDuplicates;
        btn.textContent = S.scanningDuplicates ? "Buscando…" : "Buscar duplicados";
    }

    if (S.duplicates === null) {
        body.innerHTML = `<div class="sm-empty">${S.scanningDuplicates ? "Revisando tus carpetas…" : "Todavía no se buscó -- puede tardar un poco en carpetas grandes."}</div>`;
        return;
    }
    if (!S.duplicates.length) {
        body.innerHTML = `<div class="sm-empty">No se encontraron archivos duplicados.</div>`;
        return;
    }

    body.innerHTML = S.duplicates.map((g, gi) => `
        <div class="sm-conflict-group">
          <div class="sm-conflict-group-header">
            <span class="sm-row-icon-svg">${iconSvg("description")}</span>
            <div class="sm-row-main">
              <span class="sm-row-label">${escHtml(g.paths.length)} copias idénticas · ${fmtBytes(g.size_bytes)} c/u</span>
              <span class="sm-row-sub">${escHtml(g.folder_label)}</span>
            </div>
          </div>
          <div class="sm-conflict-variants">
            ${g.paths.map((p, pi) => `
              <div class="sm-conflict-variant">
                <div class="sm-row-main">
                  <span class="sm-row-sub">${escHtml(p)}</span>
                </div>
                <button class="sm-btn sm-btn-small" data-del-group="${gi}" data-del-idx="${pi}">Eliminar esta copia</button>
              </div>`).join("")}
          </div>
        </div>`).join("");

    body.querySelectorAll("[data-del-group]").forEach(btn2 => {
        btn2.onclick = async () => {
            const g = S.duplicates[Number(btn2.dataset.delGroup)];
            const path = g && g.paths[Number(btn2.dataset.delIdx)];
            if (!g || !path) return;
            // FIX (protección extra): borrar un archivo es irreversible --
            // se pide confirmación explícita con la ruta completa a la
            // vista, para que no se elimine la copia equivocada por error.
            if (!confirm(`¿Eliminar esta copia?\n\n${path}\n\nNo se puede deshacer. La(s) otra(s) copia(s) idéntica(s) queda(n) intacta(s).`)) return;
            btn2.disabled = true;
            try {
                await invoke("fs_remove", { path });
                g.paths.splice(Number(btn2.dataset.delIdx), 1);
                if (g.paths.length < 2) {
                    S.duplicates = S.duplicates.filter(x => x !== g);
                }
                renderDuplicates();
            } catch (e) {
                alert("No se pudo eliminar el archivo: " + (e.message || e));
                btn2.disabled = false;
            }
        };
    });
}

async function doScanDuplicates() {
    if (S.scanningDuplicates) return;
    S.scanningDuplicates = true;
    renderDuplicates();
    try {
        S.duplicates = await invoke("st_find_duplicate_files");
    } catch (e) {
        S.duplicates = [];
        alert("No se pudo buscar duplicados: " + (e.message || e));
    }
    S.scanningDuplicates = false;
    renderDuplicates();
}

// ════════════════════════════════════════════════════════════
//  ACCIONES
// ════════════════════════════════════════════════════════════

// NUEVO (notificaciones -- ronda de curado): el botón ya muestra
// "Descargando…"/"Apagando…"/"Encendiendo…" en el momento, y el usuario
// disparó la acción él mismo mirando esta misma pantalla -- un toast
// aparte para esto es ruido. Se sacaron los push/update que había aquí
// (fuera de la whitelist: solo download-terminado, sync-terminado/error,
// búsquedas, y metadata-terminado si no estás en su pestaña).
async function doDownload() {
    const btn = q("#sm-download-btn");
    if (btn) { btn.disabled = true; btn.textContent = "Descargando…"; }
    try {
        await invoke("st_ensure_binary");
        await refreshStatus();
    } catch (e) {
        alert("No se pudo descargar Syncthing: " + (e.message || e));
        if (btn) { btn.disabled = false; btn.textContent = "Descargar Syncthing"; }
    }
}

// NUEVO: FIX (bug reportado -- "trabajando" se quedaba trabado hasta
// cambiar de herramienta y volver). st_start() reintenta un ping HTTP cada
// 500ms hasta 30 veces antes de rendirse -- si Syncthing tarda en
// responder (o algo de red/firewall hace que cada intento individual
// tarde varios segundos en fallar en vez de fallar rápido), la suma puede
// estirarse bastante más de lo que parece razonable esperando en pantalla.
// Iba a resolverse solo tarde o temprano (nunca quedaba REALMENTE
// infinito), pero cambiar de pestaña y volver "lo arreglaba" solo porque
// para cuando volvías ya había terminado por su cuenta -- una coincidencia
// de timing, no un arreglo real. Este timeout del lado del frontend
// garantiza que "Trabajando" nunca se quede así por más de 25s pase lo que
// pase del otro lado.
function withTimeout(promise, ms, label) {
    return Promise.race([
        promise,
        new Promise((_, reject) => setTimeout(() => reject(new Error(`${label}: no respondió a tiempo`)), ms)),
    ]);
}

async function doToggle() {
    S.busy = true;
    renderStatusBar();
    const wasRunning = S.running;
    try {
        if (wasRunning) {
            await withTimeout(invoke("st_stop"), 25000, "Apagar Syncthing");
        } else {
            await withTimeout(invoke("st_start"), 25000, "Encender Syncthing");
        }
    } catch (e) {
        alert(`No se pudo ${wasRunning ? "apagar" : "encender"} Syncthing: ${e.message || e}`);
    }
    S.busy = false;
    await refreshAll();
}

async function doAddFolder() {
    const labelInp = q("#sm-folder-label");
    const label = (labelInp?.value || "").trim();
    const path = S.pickedFolderPath;
    if (!path) { alert("Elige primero una carpeta."); return; }
    if (!label) { alert("Ponle un nombre a la carpeta."); return; }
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
    if (!id) { alert("Pega el ID del dispositivo."); return; }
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
      <p>Syncthing todavía no está descargado. Atelier maneja su propia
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

      <div class="sm-section hidden" id="sm-conflicts-section">
        <div class="sm-section-header"><span>Conflictos de sincronización</span></div>
        <!-- NUEVO: ayuda contextual -- solo se ve cuando de verdad hay algo
             que resolver, que es cuando de verdad importa explicarlo. -->
        <div class="sm-hint">Esto pasa cuando el mismo archivo se edita en dos dispositivos sin que se hayan podido sincronizar entre sí (por ejemplo, uno estuvo offline). Para evitarlo: deja que ambos dispositivos terminen de sincronizar antes de editar en el otro, y evita tener el mismo archivo abierto y editándose a la vez en más de un lugar.</div>
        <div class="sm-section-body" id="sm-conflicts-body"></div>
      </div>

      <div class="sm-section">
        <div class="sm-section-header"><span>Mi dispositivo</span></div>
        <div class="sm-my-device">
          <div class="sm-qr-box loading" id="sm-qr-box">cargando…</div>
          <div class="sm-my-id-wrap">
            <div class="sm-my-id" id="sm-my-id">-</div>
            <button class="sm-btn sm-btn-small" id="sm-copy-id-btn">Copiar ID</button>
            <div class="sm-hint">Desde el celular: abre Syncthing → Dispositivos → Agregar dispositivo remoto → Escanear código QR, y apuntale a este.</div>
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

      <!-- NUEVO: archivos duplicados (protección aparte de los conflictos
           de arriba -- aquí no hay ningún ".sync-conflict-" de por medio,
           son archivos con contenido idéntico duplicados dentro de la
           misma carpeta). Es una revisión bajo demanda (botón), no
           automática -- recorrer y hashear archivos puede tardar en
           carpetas grandes, no tiene sentido hacerlo en cada actualización
           de estado. Al final de todo (pedido del usuario) -- es la
           sección menos usada del día a día. -->
      <div class="sm-section" id="sm-duplicates-section">
        <div class="sm-section-header">
          <span>Archivos duplicados</span>
          <button class="sm-btn sm-btn-small" id="sm-scan-duplicates-btn">Buscar duplicados</button>
        </div>
        <div class="sm-hint">Revisa tus carpetas sincronizadas en busca de archivos con el mismo contenido guardados más de una vez (copias hechas sin querer, descargas repetidas, etc.) -- no incluye las copias en conflicto de arriba, esas ya tienen su propia sección.</div>
        <div class="sm-section-body" id="sm-duplicates-body"></div>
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
        // NUEVO (notificaciones -- ronda de curado): esto no entra en la
        // whitelist de notificaciones del panel lateral -- copiar el ID ya
        // es una acción que el usuario ve confirmada al instante (clic aquí
        // mismo), así que basta con un flash breve en el propio botón en
        // vez de un toast en otro lado de la pantalla.
        const btn = q("#sm-copy-id-btn");
        window.AtelierClipboard.writeText(S.myId).then(() => {
            if (!btn) return;
            const original = btn.textContent;
            btn.textContent = "¡Copiado!";
            setTimeout(() => { btn.textContent = original; }, 1400);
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
    q("#sm-scan-duplicates-btn").onclick = doScanDuplicates;

    // FIX (punto 1): dibuja YA MISMO con lo que ya se tiene en S (cache de
    // localStorage, si había) -- sin esperar ningún invoke(). Antes,
    // esperar a preloadIcons() (12 lecturas de archivo) ANTES de siquiera
    // decidir qué mostrar dejaba la pantalla en blanco ese rato.
    renderStatusBar();
    renderGate();
    renderMyDevice();
    renderPending();
    renderConflicts();
    renderDuplicates();
    renderFolders();
    renderDevices();

    // Los íconos y el estado real se cargan en paralelo, no uno atrás del
    // otro -- en cuanto los íconos estén listos se vuelve a dibujar (por
    // si refreshAll() ya terminó primero y dibujó sin ellos).
    preloadIcons().then(() => { renderFolders(); renderPending(); renderConflicts(); renderDuplicates(); });
    await refreshAll();
    startPolling();
  },

  onOutput() {},
  onDone() {},

}); // registerRenderer

})();
