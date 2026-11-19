// ui.js: KDE Connect (motor: kdeconnect-cli.exe, ver kdeconnect.rs)
//
// A diferencia de SyncManager (que habla HTTP con un Syncthing embebido),
// aquí cada acción es una llamada de línea de comandos por separado -- no
// hay "estado en vivo" que empujar solo, así que esta UI vive de refrescar
// la lista de dispositivos a pedido (botón "Buscar") en vez de un polling
// constante como Sync (kdeconnect-cli tarda un poco por llamada, no tiene
// sentido golpearlo cada pocos segundos).
(function () {

const S = {
    tool: null,
    binaryInstalled: null, // null = todavía no se sabe
    running: null,         // null = todavía no se sabe -- ver loadStatus()
    togglingPower: false,
    myId: "",
    devices: [],
    loadingDevices: false,
    devicesLoaded: false,
    openDeviceId: null,    // qué card está expandida ahora mismo
    busyAction: null,      // "<deviceId>:<accion>" mientras esa acción puntual corre
    pollTimer: null,
};

const q = id => document.getElementById(id);

function escHtml(s) {
    return (s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

// ── Íconos reales (punto 4 -- alejarse de los emoji) ────────────────────
// Mismo patrón exacto que SyncManager/ui.js: SVG de Material Symbols
// (Apache 2.0), bajados una sola vez y guardados en tools/KdeConnect/icons/
// -- el usuario nunca los descarga en tiempo de ejecución, esto solo lee
// esos archivos locales vía get_tools_dir + fs_read_file.
const ICON_NAMES = [
    "smartphone", "refresh", "notifications_active", "content_paste",
    "sensors", "lock", "lock_open", "upload_file", "sms", "notifications",
    "link", "link_off", "power_settings_new",
];
const _iconCache = {};
let _toolsDirCache = null;

async function loadIcon(name) {
    if (_iconCache[name]) return _iconCache[name];
    try {
        if (!_toolsDirCache) _toolsDirCache = await invoke("get_tools_dir");
        const path = `${_toolsDirCache}/KdeConnect/icons/${name}.svg`;
        const bytes = await invoke("fs_read_file", { path });
        const svg = new TextDecoder().decode(new Uint8Array(bytes));
        _iconCache[name] = svg;
        return svg;
    } catch (e) {
        return "";
    }
}
async function preloadIcons() {
    await Promise.all(ICON_NAMES.map(loadIcon));
}
function icon(name) {
    return `<span class="kc-icon">${_iconCache[name] || ""}</span>`;
}

// Kc_install (ver kdeconnect.rs) solo existe fuera de Windows -- en
// Windows KDE Connect siempre viene vendorizado, así que ni tiene sentido
// ofrecer un botón de instalar (no hay comando que llamar del otro lado).
// navigator.platform es lo único disponible del lado del frontend para
// distinguir esto sin sumar un comando Tauri nuevo solo para preguntarlo.
function isWindows() {
    return /win/i.test(navigator.platform || navigator.userAgent || "");
}

// ── Gate: ¿está instalado? ──────────────────────────────────────────────
async function checkInstalled() {
    try { S.binaryInstalled = await invoke("kc_binary_installed"); }
    catch (e) { S.binaryInstalled = false; }
    try { S.systemManaged = await invoke("kc_system_managed"); }
    catch (e) { S.systemManaged = false; }
    renderGate();
}

function renderGate() {
    const prompt = q("kc-download-prompt");
    const main = q("kc-main");
    if (!prompt || !main) return;
    if (S.binaryInstalled) {
        prompt.classList.add("hidden");
        main.classList.remove("hidden");
    } else {
        prompt.classList.remove("hidden");
        main.classList.add("hidden");
        // FIX (pedido del usuario -- "dice que no está empaquetado, si es
        // el caso, permite simplemente descargarlo, Linux viene con KDE
        // pero igual lo quiero dentro de la app"): el texto de arriba
        // ("puede que el build esté incompleto -- reinstala Atelier")
        // solo tiene sentido en Windows -- ahí SIEMPRE viene vendorizado,
        // así que si falta es de verdad un build roto. En Linux es
        // normal y esperable que todavía no esté -- se ofrece instalarlo
        // con un clic en vez de mandar a "reinstala Atelier" (que aquí
        // no arreglaría nada).
        const txt = q("kc-download-prompt-text");
        const installBtn = q("kc-install-btn");
        if (!isWindows()) {
            if (txt) txt.textContent = "KDE Connect no está instalado en este sistema. Instálalo con el comando de tu distribución, o con un clic, y luego pulsa «Buscar KDE Connect de nuevo».";
            if (installBtn) installBtn.classList.remove("hidden");
            showInstallCommand();
        }
    }
}

async function showInstallCommand() {
    let info;
    try { info = await invoke("kc_install_info"); } catch (e) { return; }
    if (!info || !info.command) return;
    q("kc-distro").textContent = `Distribución detectada: ${info.distro}`;
    q("kc-cmd").textContent = info.command;
    q("kc-cmd-wrap").classList.remove("hidden");
    q("kc-copy-btn").onclick = async function() {
        try { await window.AtelierClipboard.writeText(info.command); this.textContent = "Copiado"; }
        catch (e) { this.textContent = "No se pudo copiar"; }
        setTimeout(() => { this.textContent = "Copiar"; }, 1500);
    };
}

// ── Encender / apagar (punto 2 -- mismo "toggle" que ya tiene Sync) ──────
async function loadStatus() {
    try { S.running = await invoke("kc_status"); } catch (e) { S.running = false; }
    renderPowerBar();
}

function renderPowerBar() {
    const dot = q("kc-status-dot");
    const text = q("kc-status-text");
    const btn = q("kc-power-btn");
    const body = q("kc-body");
    if (!dot || !text || !btn || !body) return;
    dot.classList.toggle("kc-status-dot--on", !!S.running);
    if (S.systemManaged) {
        // KDE Connect del sistema: Atelier solo lo usa, no lo enciende ni lo apaga.
        text.textContent = S.running ? "Servicio del sistema activo" : "Servicio del sistema (se activa al buscar)";
        btn.classList.add("hidden");
        body.classList.remove("kc-body--dimmed");
        return;
    }
    text.textContent = S.togglingPower ? "Trabajando…" : (S.running ? "Encendido" : "Apagado");
    btn.disabled = S.togglingPower;
    btn.innerHTML = `${icon("power_settings_new")} ${S.running ? "Apagar" : "Encender"}`;
    // Mismo patrón que Sync (#88) -- con el motor apagado, todo lo
    // demás (buscar, lista de dispositivos) queda atenuado y sin clics,
    // salvo esta barra de encendido.
    body.classList.toggle("kc-body--dimmed", !S.running);
}

async function doTogglePower() {
    S.togglingPower = true;
    renderPowerBar();
    const wasRunning = S.running;
    try {
        await invoke(wasRunning ? "kc_stop" : "kc_start");
    } catch (e) {
        alert(`No se pudo ${wasRunning ? "apagar" : "encender"} KDE Connect: ${e.message || e}`);
    }
    S.togglingPower = false;
    await loadStatus();
    if (S.running) {
        await loadMyId();
        await loadDevices();
    } else {
        S.devices = [];
        renderDevices();
    }
}

// ── Dispositivos ─────────────────────────────────────────────────────────
async function loadMyId() {
    try { S.myId = await invoke("kc_my_id"); } catch (e) { S.myId = ""; }
    const el = q("kc-my-id");
    if (el) el.textContent = S.myId || "-";
}

// Guarda la lista y solo repinta si cambió: así una búsqueda que no
// encuentra nada nuevo no hace parpadear la pantalla.
function setDevices(devices, force = false) {
    if (!force && JSON.stringify(devices) === JSON.stringify(S.devices)) return;
    S.devices = devices;
    renderDevices();
}

async function loadDevices() {
    // "Buscando…" solo en la primera carga; después la lista visible se queda.
    S.loadingDevices = !S.devicesLoaded;
    if (S.loadingDevices) renderDevices();
    let devices = [];
    try { devices = await invoke("kc_list_devices"); } catch (e) { /* sin lista */ }
    const wasLoading = S.loadingDevices;
    S.devicesLoaded = true;
    S.loadingDevices = false;
    setDevices(devices, wasLoading);
}

async function doRefresh() {
    const btn = q("kc-refresh-btn");
    if (btn) { btn.disabled = true; btn.innerHTML = "Buscando…"; }
    try { await invoke("kc_refresh"); } catch (e) { /* mejor esfuerzo */ }
    await loadDevices();
    if (btn) { btn.disabled = false; btn.innerHTML = `${icon("refresh")} Buscar dispositivos`; }
}

// NUEVO (bug reportado -- "vincular desde el celular sin tocar Actualizar
// en la PC no se refleja"): antes esta UI solo se refrescaba a pedido
// (botón "Buscar dispositivos") o durante la espera activa de
// doPairAndWait -- pero esa espera solo corre cuando VOS inicias la
// vinculación tocando "Vincular" aquí. Si en cambio abres la app de KDE
// Connect en el celular y la vinculación (o la reconexión de un
// dispositivo ya vinculado) la dispara del OTRO lado, nada la estaba
// esperando y la UI se quedaba mostrando el estado viejo hasta el próximo
// clic manual. Este sondeo de fondo (mismo patrón que ya usa SyncManager,
// ver startPolling en su ui.js) refresca en silencio cada 6s mientras el
// motor esté encendido -- sin mostrar "Buscando…" ni molestar mientras el
// usuario escribe en un campo, solo vuelve a pintar si algo cambió de
// verdad.
function startPolling() {
    clearInterval(S.pollTimer);
    S.pollTimer = setInterval(async () => {
        if (S.togglingPower) return;
        const wasRunning = S.running;
        try { S.running = await invoke("kc_status"); } catch (e) { S.running = false; }
        if (S.running !== wasRunning) renderPowerBar();
        if (!S.running && !S.systemManaged) {
            if (S.devices.length) { S.devices = []; renderDevices(); }
            return;
        }
        try { setDevices(await invoke("kc_list_devices")); } catch (e) { /* el siguiente sondeo reintenta */ }
    }, 6000);
}

function deviceBadge(d) {
    if (!d.paired) return `<span class="kc-badge kc-badge--warn">Sin vincular</span>`;
    if (d.reachable) return `<span class="kc-badge kc-badge--ok">Conectado</span>`;
    return `<span class="kc-badge">No disponible ahora</span>`;
}

// Envuelve una acción puntual (ping, ring, etc.) con feedback en el botón
// que la disparó -- deshabilitado + "…" mientras corre, mensaje de error
// si falla (kdeconnect-cli no tiene ningún canal de progreso, así que esto
// es lo más granular que se puede mostrar).
//
// `opts.refreshAfter` (NUEVO -- ver la nota junto a kc_lock/kc_unlock en
// kdeconnect.rs): vuelve a pedir la lista de dispositivos justo cuando el
// botón termina de mostrar su resultado (ya sea el "✓ ..." de éxito o el
// error) -- así, si el motor de KDE Connect se reinició solo a mitad de la
// acción, la tarjeta pasa a "No disponible ahora" al toque en vez de seguir
// mintiendo que sigue "Conectado".
async function runAction(btn, deviceId, command, args, successText, opts) {
    if (!btn || btn.disabled) return;
    const refreshAfter = !!(opts && opts.refreshAfter);
    const onResult = opts && opts.onResult;
    const original = btn.innerHTML;
    btn.disabled = true;
    btn.textContent = "…";
    const finish = () => {
        btn.innerHTML = original;
        btn.disabled = false;
        if (refreshAfter) loadDevices();
    };
    try {
        const result = await invoke(command, Object.assign({ deviceId }, args || {}));
        if (onResult) onResult(result);
        if (successText) {
            btn.textContent = successText;
            setTimeout(finish, 1400);
        } else {
            finish();
        }
    } catch (e) {
        alert("No se pudo completar la acción: " + (e.message || e));
        finish();
    }
}

// --pair solo manda el PEDIDO de vinculación -- confirmarlo pasa en el
// celular (el usuario tiene que tocar "Aceptar" ahí), algo que puede
// tardar unos segundos. Antes esto pedía la lista de dispositivos UNA
// sola vez, al toque de mandar el pedido -- casi siempre esa foto todavía
// mostraba "sin vincular" porque el celular ni había alcanzado a
// preguntar, y como no se volvía a revisar después, la vinculación real
// (que sí terminaba pasando) nunca se reflejaba aquí. Ahora espera de
// verdad: sondea la lista cada 2s durante hasta 30s, y en cuanto ve que
// este dispositivo puntual ya figura vinculado, refresca la UI sola --
// sin que el usuario tenga que acordarse de tocar "Buscar dispositivos"
// después de aceptar en el celular.
async function doPairAndWait(btn, deviceId) {
    if (!btn || btn.disabled) return;
    btn.disabled = true;
    btn.textContent = "…";
    try {
        await invoke("kc_pair", { deviceId });
    } catch (e) {
        alert("No se pudo mandar el pedido de vinculación: " + (e.message || e));
        btn.disabled = false;
        btn.innerHTML = `${icon("link")} Vincular`;
        return;
    }

    btn.textContent = "Esperando confirmación en tu celular…";
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 2000));
        try {
            S.devices = await invoke("kc_list_devices");
        } catch (e) { continue; }
        const found = S.devices.find(d => d.id === deviceId);
        if (found && found.paired) {
            renderDevices();
            return;
        }
    }
    // Se acabó la espera sin confirmación -- no es necesariamente un error
    // (el usuario puede haber tardado más en agarrar el celular); se
    // vuelve a dejar el botón como estaba para que lo intente de nuevo, o
    // use "Buscar dispositivos" más tarde si termina aceptando después.
    btn.disabled = false;
    btn.innerHTML = `${icon("link")} Vincular`;
    alert("No se confirmó la vinculación a tiempo -- si terminas aceptándola en el celular más tarde, toca \"Buscar dispositivos\" arriba para que se actualice.");
}

function renderDevices() {
    const wrap = q("kc-devices");
    if (!wrap) return;

    if (!S.running && !S.systemManaged) {
        wrap.innerHTML = `<div class="kc-empty">KDE Connect está apagado -- enciéndelo arriba para ver tus dispositivos.</div>`;
        return;
    }
    if (S.loadingDevices && !S.devices.length) {
        wrap.innerHTML = `<div class="kc-empty">Buscando dispositivos…</div>`;
        return;
    }
    if (!S.devices.length) {
        // Esta copia empaquetada es una instancia propia (no la
        // misma que cualquier KDE Connect que hayas tenido instalado por
        // separado antes) -- arranca sin nada vinculado, aunque ya hayas
        // vinculado el celular con otra instalación.
        wrap.innerHTML = `<div class="kc-empty">Sin dispositivos vinculados todavía en esta copia de KDE Connect. Abre KDE Connect en tu celular (misma red Wi-Fi) y toca "Buscar dispositivos" -- si ya lo vinculaste antes con otra instalación (la de la Microsoft Store, por ejemplo), aquí hace falta vincularlo de nuevo.</div>`;
        return;
    }

    wrap.innerHTML = S.devices.map(d => {
        // Un dispositivo conectado ya muestra sus acciones abiertas
        // de una -- no tiene sentido esconder "Hacer sonar"/"Compartir"/etc.
        // detrás de un clic justo cuando SÍ se pueden usar. El plegado por
        // clic queda solo para "sin vincular"/"no disponible", que tienen
        // un solo botón y no hace falta verlos siempre.
        const open = d.reachable || S.openDeviceId === d.id;
        const toggleable = !d.reachable;
        return `
        <div class="kc-device${open ? " kc-device--open" : ""}" data-id="${escHtml(d.id)}">
          <div class="kc-device-header${toggleable ? "" : " kc-device-header--static"}" ${toggleable ? `data-toggle="${escHtml(d.id)}"` : ""}>
            <span class="kc-device-icon">${icon("smartphone")}</span>
            <div class="kc-device-main">
              <div class="kc-device-name">${escHtml(d.name)}</div>
              <div class="kc-device-id">${escHtml(d.id)}</div>
            </div>
            ${deviceBadge(d)}
            ${toggleable ? `<span class="kc-device-chevron">${open ? "▾" : "▸"}</span>` : ""}
          </div>
          ${open ? renderDeviceDetail(d) : ""}
        </div>`;
    }).join("");

    wrap.querySelectorAll("[data-toggle]").forEach(el => {
        el.onclick = () => {
            const id = el.dataset.toggle;
            S.openDeviceId = S.openDeviceId === id ? null : id;
            renderDevices();
        };
    });

    wireDeviceActions(wrap);
}

function renderDeviceDetail(d) {
    if (!d.paired) {
        return `
        <div class="kc-device-detail">
          <p class="kc-hint">Todavía no está vinculado -- al pedirlo, tu celular te va a pedir confirmar la vinculación ahí mismo.</p>
          <button type="button" class="ui-btn pri sm kc-btn kc-btn-primary" data-act="pair">${icon("link")} Vincular</button>
        </div>`;
    }
    if (!d.reachable) {
        return `
        <div class="kc-device-detail">
          <p class="kc-hint">No está accesible ahora mismo (¿la misma red Wi-Fi? ¿la app de KDE Connect abierta en el celular?). Las acciones de aquí abajo necesitan que esté conectado.</p>
          <button type="button" class="ui-btn sm dng kc-btn kc-btn-danger" data-act="unpair">${icon("link_off")} Desvincular</button>
        </div>`;
    }
    return `
    <div class="kc-device-detail">
      <div class="kc-action-row">
        <button type="button" class="ui-btn sm kc-btn" data-act="ring">${icon("notifications_active")} Hacer sonar</button>
        <button type="button" class="ui-btn sm kc-btn" data-act="clipboard">${icon("content_paste")} Enviar portapapeles</button>
        <button type="button" class="ui-btn sm kc-btn" data-act="ping">${icon("sensors")} Ping</button>
        <button type="button" class="ui-btn sm kc-btn" data-act="lock">${icon("lock")} Bloquear</button>
        <button type="button" class="ui-btn sm kc-btn" data-act="unlock">${icon("lock_open")} Desbloquear</button>
      </div>
      <p class="kc-hint kc-hint--small">Bloquear/desbloquear no tiene ninguna confirmación real del celular -- kdeconnect-cli manda el pedido y ya, sin esperar respuesta -- así que si el celular lo ignora en silencio (permiso de "administrador de dispositivo" no otorgado, o el gestor de batería agresivo de algunas marcas como Xiaomi/MIUI matando la app de KDE Connect de fondo) esta app no tiene forma de saberlo. Si kdeconnect-cli imprime algo raro igual, sale aquí abajo.</p>
      <p class="kc-hint kc-hint--small kc-lock-diag hidden" data-lockdiag></p>

      <div class="kc-field">
        <label class="kc-label">Compartir archivo</label>
        <div class="kc-row">
          <button type="button" class="ui-btn sm kc-btn" data-act="share-file">${icon("upload_file")} Elegir archivo…</button>
          <span class="kc-file-picked" data-filepicked></span>
        </div>
      </div>

      <div class="kc-field">
        <label class="kc-label">Compartir texto</label>
        <div class="kc-row">
          <input type="text" class="ui-inp kc-input" data-share-text placeholder="Texto o link para mandar al celular…">
          <button type="button" class="ui-btn sm kc-btn" data-act="share-text">Enviar</button>
        </div>
      </div>

      <div class="kc-field">
        <label class="kc-label">Enviar SMS (si el celular lo permite)</label>
        <div class="kc-row">
          <input type="text" class="ui-inp kc-input kc-input--narrow" data-sms-dest placeholder="Número de destino">
          <input type="text" class="ui-inp kc-input" data-sms-msg placeholder="Mensaje">
          <button type="button" class="ui-btn sm kc-btn" data-act="send-sms">${icon("sms")} Enviar</button>
        </div>
      </div>

      <div class="kc-field">
        <div class="kc-row">
          <button type="button" class="ui-btn sm kc-btn" data-act="notifications">${icon("notifications")} Ver notificaciones</button>
          <button type="button" class="ui-btn sm dng kc-btn kc-btn-danger" data-act="unpair" style="margin-left:auto">${icon("link_off")} Desvincular</button>
        </div>
        <div class="kc-notif-list hidden" data-notiflist></div>
      </div>
    </div>`;
}

function wireDeviceActions(wrap) {
    wrap.querySelectorAll(".kc-device").forEach(card => {
        const id = card.dataset.id;

        const pairBtn = card.querySelector('[data-act="pair"]');
        if (pairBtn) pairBtn.onclick = () => doPairAndWait(pairBtn, id);

        const unpairBtn = card.querySelector('[data-act="unpair"]');
        if (unpairBtn) unpairBtn.onclick = async () => {
            if (!confirm("¿Desvincular este dispositivo?")) return;
            await runAction(unpairBtn, id, "kc_unpair", {});
            await loadDevices();
        };

        const ringBtn = card.querySelector('[data-act="ring"]');
        if (ringBtn) ringBtn.onclick = () => runAction(ringBtn, id, "kc_ring", {}, "✓ Sonando");

        const clipBtn = card.querySelector('[data-act="clipboard"]');
        if (clipBtn) clipBtn.onclick = () => runAction(clipBtn, id, "kc_send_clipboard", {}, "✓ Enviado");

        const pingBtn = card.querySelector('[data-act="ping"]');
        if (pingBtn) pingBtn.onclick = () => runAction(pingBtn, id, "kc_ping", {}, "✓ Ping enviado");

        // Kc_lock/kc_unlock ahora devuelven cualquier texto que
        // kdeconnect-cli haya impreso (aunque haya salido "bien") -- ver la
        // nota junto a run_verbose en kdeconnect.rs. Se muestra aquí si no
        // viene vacío, como única pista real disponible de que el celular
        // pudo haber ignorado el pedido.
        const lockDiag = card.querySelector("[data-lockdiag]");
        const showLockDiag = result => {
            if (!lockDiag) return;
            if (result && String(result).trim()) {
                lockDiag.textContent = "kdeconnect-cli dijo: " + result;
                lockDiag.classList.remove("hidden");
            } else {
                lockDiag.classList.add("hidden");
            }
        };

        const lockBtn = card.querySelector('[data-act="lock"]');
        if (lockBtn) lockBtn.onclick = () => runAction(lockBtn, id, "kc_lock", {}, "✓ Bloqueado", { refreshAfter: true, onResult: showLockDiag });

        const unlockBtn = card.querySelector('[data-act="unlock"]');
        if (unlockBtn) unlockBtn.onclick = () => runAction(unlockBtn, id, "kc_unlock", {}, "✓ Desbloqueado", { refreshAfter: true, onResult: showLockDiag });

        const shareFileBtn = card.querySelector('[data-act="share-file"]');
        if (shareFileBtn) shareFileBtn.onclick = async () => {
            let paths = [];
            try { paths = await invoke("pick_paths", { folder: false, multiple: false, mode: "any" }); } catch (e) { paths = []; }
            if (!paths || !paths.length) return;
            const label = card.querySelector("[data-filepicked]");
            if (label) label.textContent = paths[0].split(/[\\/]/).pop();
            await runAction(shareFileBtn, id, "kc_share_file", { path: paths[0] }, "✓ Enviado");
        };

        const shareTextBtn = card.querySelector('[data-act="share-text"]');
        if (shareTextBtn) shareTextBtn.onclick = async () => {
            const inp = card.querySelector("[data-share-text]");
            const text = (inp && inp.value.trim()) || "";
            if (!text) return;
            await runAction(shareTextBtn, id, "kc_share_text", { text }, "✓ Enviado");
            if (inp) inp.value = "";
        };

        const smsBtn = card.querySelector('[data-act="send-sms"]');
        if (smsBtn) smsBtn.onclick = async () => {
            const destInp = card.querySelector("[data-sms-dest]");
            const msgInp = card.querySelector("[data-sms-msg]");
            const destination = (destInp && destInp.value.trim()) || "";
            const message = (msgInp && msgInp.value.trim()) || "";
            if (!destination || !message) { alert("Falta el número o el mensaje."); return; }
            await runAction(smsBtn, id, "kc_send_sms", { destination, message }, "✓ Enviado");
            if (msgInp) msgInp.value = "";
        };

        const notifBtn = card.querySelector('[data-act="notifications"]');
        if (notifBtn) notifBtn.onclick = async () => {
            const list = card.querySelector("[data-notiflist]");
            if (!list) return;
            const original = notifBtn.innerHTML;
            notifBtn.disabled = true;
            notifBtn.textContent = "Buscando…";
            try {
                const lines = await invoke("kc_list_notifications", { deviceId: id });
                list.innerHTML = (lines && lines.length)
                    ? lines.map(l => `<div class="kc-notif-item">${escHtml(l)}</div>`).join("")
                    : `<div class="kc-notif-item kc-notif-item--empty">Sin notificaciones activas.</div>`;
                list.classList.remove("hidden");
            } catch (e) {
                alert("No se pudieron obtener las notificaciones: " + (e.message || e));
            }
            notifBtn.disabled = false;
            notifBtn.innerHTML = original;
        };
    });
}

// ── Renderer ─────────────────────────────────────────────────────────────
// Primera carga del panel principal; se llama al abrir la herramienta o
// cuando "Buscar KDE Connect de nuevo" lo encuentra.
async function startMain() {
    if (S.started) return;
    S.started = true;
        // Antes esto asumía que
        // el motor siempre estaba (o iba a quedar) prendido -- ahora
        // primero se pregunta de verdad, y solo se listan dispositivos
        // si está encendido (si está apagado, pedirle algo a la CLI lo
        // prendería solo, justo lo que el usuario NO pidió al apagarlo).
        await loadStatus();
        if (S.running || S.systemManaged) {
            // Esto lanzaba las dos llamadas EN PARALELO -- si el daemon
            // todavía no estaba levantado, las dos podían disparar el
            // auto-arranque de kdeconnectd/dbus-daemon cada una por su
            // cuenta, casi al mismo tiempo, terminando en dos árboles de
            // procesos independientes que no se enteran uno del otro
            // (ver también el mutex nuevo del lado de Rust, run_kc en
            // kdeconnect.rs, que ataca la misma causa desde el otro
            // extremo). Una atrás de la otra alcanza para que la primera
            // ya deje el daemon levantado antes de que la segunda lo
            // necesite.
            await loadMyId();
            await loadDevices();
        } else {
            renderDevices();
        }
        startPolling();

}

registerRenderer("kdeconnect", {

    async render(tool, area) {
        S.tool = tool;
        toolOutput.style.display = "none";
        area.style.cssText = "flex:1;min-height:0;overflow:hidden;display:flex;flex-direction:column;padding:0;border:none;";

        // Se precargan ANTES de armar el
        // HTML de abajo -- icon() lee de una caché sincrónica (_iconCache),
        // así que si esto no terminó todavía los primeros botones saldrían
        // sin ícono hasta el próximo render.
        await preloadIcons();

        area.innerHTML = `
<div class="kc-root">
  <!-- NUEVO: en Windows, KDE Connect viene EMPAQUETADO dentro de Atelier
       (ver tools/KdeConnect/vendor/ y kdeconnect.rs) -- este cartel
       ahí es solo una red de seguridad por si un build quedara incompleto.
       En Linux, en cambio, es normal que todavía no esté instalado -- ahí
       SÍ tiene sentido ofrecer instalarlo (ver kc-install-btn, botón
       nuevo, solo visible fuera de Windows -- ver isWindows()/render). -->
  <div class="kc-download-prompt hidden" id="kc-download-prompt">
    <p id="kc-download-prompt-text">No se encuentra la copia empaquetada de KDE Connect dentro de Atelier (tools/KdeConnect/vendor/). Puede que el build esté incompleto -- prueba reinstalar Atelier.</p>
    <div class="kc-cmd-wrap hidden" id="kc-cmd-wrap">
      <div class="kc-distro" id="kc-distro"></div>
      <div class="kc-cmd-row">
        <code class="kc-cmd" id="kc-cmd"></code>
        <button type="button" class="ui-btn sm kc-btn" id="kc-copy-btn">Copiar</button>
      </div>
    </div>
    <div class="kc-row">
      <button type="button" class="ui-btn pri sm kc-btn kc-btn-primary hidden" id="kc-install-btn">Instalar con un clic</button>
      <button type="button" class="ui-btn sm kc-btn" id="kc-recheck-btn">Buscar KDE Connect de nuevo</button>
    </div>
  </div>

  <div class="kc-main hidden" id="kc-main">
    <div class="kc-panel">

      <!-- NUEVO (punto 2 -- toggle de encendido, mismo patrón que Sync): -->
      <div class="kc-status-bar">
        <span class="kc-status-dot" id="kc-status-dot"></span>
        <div style="flex:1;min-width:0;">
          <div class="kc-status-text" id="kc-status-text">Apagado</div>
        </div>
        <button type="button" class="ui-btn pri sm kc-btn kc-btn-primary" id="kc-power-btn"></button>
      </div>

      <div id="kc-body">
        <div class="kc-topbar">
          <div class="kc-my-id-wrap">
            <span class="kc-topbar-label">Este equipo</span>
            <span class="kc-my-id" id="kc-my-id">-</span>
          </div>
          <button type="button" class="ui-btn pri sm kc-btn kc-btn-primary" id="kc-refresh-btn">${icon("refresh")} Buscar dispositivos</button>
        </div>
        <div class="kc-devices" id="kc-devices"></div>
      </div>

    </div>
  </div>
</div>`;

        q("kc-recheck-btn").onclick = async function() {
            this.disabled = true;
            this.textContent = "Buscando…";
            await checkInstalled();
            if (S.binaryInstalled) await startMain();
            this.disabled = false;
            this.textContent = "Buscar KDE Connect de nuevo";
        };
        q("kc-install-btn").onclick = async function() {
            this.disabled = true;
            this.textContent = "Instalando… (puede pedir tu contraseña)";
            try {
                await invoke("kc_install");
                await checkInstalled();
                if (S.binaryInstalled) await startMain();
            } catch (e) {
                alert(e.message || e);
            } finally {
                this.disabled = false;
                this.textContent = "Instalar con un clic";
            }
        };
        q("kc-refresh-btn").onclick = doRefresh;
        q("kc-power-btn").onclick = doTogglePower;
        renderPowerBar(); // estado neutro inicial mientras loadStatus() resuelve

        S.started = false;
        await checkInstalled();
        if (S.binaryInstalled) await startMain();
    },

    onOutput() {},
    onDone() {},
});

})();
