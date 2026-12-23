// KDE Connect: usa la instalación del equipo a través de kdeconnect-cli
// (ver kdeconnect.rs). No hay eventos en vivo, así que la lista se sondea
// mientras la herramienta está a la vista.
(function () {

const S = {
    installed: false,
    connected: false,
    connecting: false,
    myId: "",
    devices: [],
    loadingDevices: false,
    devicesLoaded: false,
    openDeviceId: null,
    offeredInstall: false,
    pollTimer: null,
};

const q = id => document.getElementById(id);

function escHtml(s) {
    return (s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

// ── Íconos (Material Symbols, guardados en tools/KdeConnect/icons) ──────
const ICON_NAMES = [
    "smartphone", "refresh", "notifications_active", "content_paste",
    "sensors", "lock", "lock_open", "upload_file", "sms", "notifications",
    "link", "link_off",
];
const _iconCache = {};

async function preloadIcons() {
    let dir;
    try { dir = await invoke("get_tools_dir"); } catch (e) { return; }
    await Promise.all(ICON_NAMES.map(async name => {
        if (_iconCache[name]) return;
        try {
            const bytes = await invoke("fs_read_file", { path: `${dir}/KdeConnect/icons/${name}.svg` });
            _iconCache[name] = new TextDecoder().decode(new Uint8Array(bytes));
        } catch (e) { /* el botón queda sin ícono */ }
    }));
}
const icon = name => `<span class="kc-icon">${_iconCache[name] || ""}</span>`;

// ── Instalación ─────────────────────────────────────────────────────────
async function checkInstalled() {
    try { S.installed = await invoke("kc_binary_installed"); }
    catch (e) { S.installed = false; }
    q("kc-missing")?.classList.toggle("hidden", S.installed);
    q("kc-main")?.classList.toggle("hidden", !S.installed);
}

async function offerInstall() {
    let info;
    try { info = await invoke("kc_install_info"); } catch (e) { return; }
    // En macOS no hay comando: se instala desde la página oficial.
    const download = info.command.startsWith("https://");
    window.AtelierDialog.open({
        title: "KDE Connect no está instalado",
        text: [
            `Atelier usa el KDE Connect de este equipo. ${download ? "Descárgalo desde su página oficial:" : "Instálalo desde aquí o con este comando."}`,
            `Sistema detectado: ${info.distro}`,
        ],
        command: info.command,
        actions: [{ label: download ? "Abrir la descarga" : "Instalar", primary: true, run: install }],
    });
}

async function install(button, dialog) {
    const label = button.textContent;
    button.disabled = true;
    button.textContent = "Instalando…";
    try {
        const finished = await invoke("kc_install");
        dialog.close();
        if (finished) await start();
        else window.AtelierNotify?.push("Sigue los pasos de la instalación y luego pulsa «Buscar de nuevo».");
    } catch (e) {
        button.disabled = false;
        button.textContent = label;
        alert(e.message || e);
    }
}

// ── Conexión ────────────────────────────────────────────────────────────
async function connect() {
    S.connecting = true;
    renderStatus();
    let error = "";
    try { await invoke("kc_connect"); S.connected = true; }
    catch (e) { S.connected = false; error = String(e.message || e); }
    S.connecting = false;
    renderStatus(error);
    if (S.connected) {
        // Una detrás de la otra: la CLI no admite bien llamadas en paralelo.
        await loadMyId();
        await loadDevices();
    } else {
        setDevices([], true);
    }
}

function renderStatus(error = "") {
    const text = q("kc-status-text");
    if (!text) return;
    q("kc-status-dot").classList.toggle("kc-status-dot--on", S.connected);
    text.textContent = S.connecting ? "Conectando…"
        : S.connected ? "Conectado al KDE Connect de este equipo"
        : error || "KDE Connect está cerrado";
    q("kc-connect-btn").classList.toggle("hidden", S.connected || S.connecting);
    q("kc-refresh-btn").disabled = !S.connected;
}

// ── Dispositivos ────────────────────────────────────────────────────────
async function loadMyId() {
    try { S.myId = await invoke("kc_my_id"); } catch (e) { S.myId = ""; }
    const el = q("kc-my-id");
    if (el) el.textContent = S.myId || "-";
}

// Solo repinta si la lista cambió: una búsqueda sin novedades no parpadea.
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
    btn.disabled = true;
    btn.textContent = "Buscando…";
    try { await invoke("kc_refresh"); } catch (e) { /* mejor esfuerzo */ }
    await loadDevices();
    btn.disabled = false;
    btn.innerHTML = `${icon("refresh")} Buscar dispositivos`;
}

// Refleja lo que pasa desde el teléfono (vincular, reconectar) sin pulsar nada.
function startPolling() {
    clearInterval(S.pollTimer);
    S.pollTimer = setInterval(async () => {
        if (document.hidden || !q("kc-main")?.offsetParent || S.connecting) return;
        let alive = false;
        try { alive = await invoke("kc_status"); } catch (e) { /* se reintenta */ }
        if (alive !== S.connected) { S.connected = alive; renderStatus(); }
        // Pedir la lista abriría KDE Connect: si se cerró, no se insiste.
        if (!alive) return setDevices([]);
        try { setDevices(await invoke("kc_list_devices")); } catch (e) { /* se reintenta */ }
    }, 6000);
}

function deviceBadge(d) {
    if (!d.paired) return `<span class="kc-badge kc-badge--warn">Sin vincular</span>`;
    if (d.reachable) return `<span class="kc-badge kc-badge--ok">Conectado</span>`;
    return `<span class="kc-badge">No disponible ahora</span>`;
}

// Acción puntual con respuesta en el propio botón.
async function runAction(btn, deviceId, command, args, successText, { onResult, refreshAfter = false } = {}) {
    if (!btn || btn.disabled) return;
    const original = btn.innerHTML;
    btn.disabled = true;
    btn.textContent = "…";
    const finish = () => {
        btn.innerHTML = original;
        btn.disabled = false;
        if (refreshAfter) loadDevices();
    };
    try {
        const result = await invoke(command, { deviceId, ...args });
        onResult?.(result);
        if (successText) {
            btn.innerHTML = `${AtelierIcons.svg("check", "in")} ${successText}`;
            setTimeout(finish, 1400);
        } else {
            finish();
        }
    } catch (e) {
        alert("No se pudo completar la acción: " + (e.message || e));
        finish();
    }
}

// La vinculación se acepta en el teléfono: se espera hasta 30 s a verla.
async function doPairAndWait(btn, deviceId) {
    if (btn.disabled) return;
    const retry = () => { btn.disabled = false; btn.innerHTML = `${icon("link")} Vincular`; };
    btn.disabled = true;
    btn.textContent = "…";
    try {
        await invoke("kc_pair", { deviceId });
    } catch (e) {
        alert("No se pudo enviar el pedido de vinculación: " + (e.message || e));
        return retry();
    }
    btn.textContent = "Esperando confirmación en el teléfono…";
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 2000));
        let devices;
        try { devices = await invoke("kc_list_devices"); } catch (e) { continue; }
        if (devices.some(d => d.id === deviceId && d.paired)) return setDevices(devices, true);
    }
    retry();
    alert("No se confirmó la vinculación a tiempo. Si la aceptas más tarde, pulsa «Buscar dispositivos».");
}

function renderDevices() {
    const wrap = q("kc-devices");
    if (!wrap) return;

    if (!S.devices.length) {
        const message = !S.connected ? "Sin conexión con KDE Connect."
            : S.loadingDevices ? "Buscando dispositivos…"
            : "No hay dispositivos. Abre KDE Connect en el teléfono (en la misma red Wi-Fi) y pulsa «Buscar dispositivos».";
        wrap.innerHTML = `<div class="kc-empty">${message}</div>`;
        return;
    }

    // Los conectados muestran sus acciones; el resto se despliega al pulsar.
    wrap.innerHTML = S.devices.map(d => {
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
            ${toggleable ? `<span class="kc-device-chevron">${AtelierIcons.svg(open ? "dn" : "right")}</span>` : ""}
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
    wrap.querySelectorAll(".kc-device").forEach(wireDeviceActions);
}

function renderDeviceDetail(d) {
    if (!d.paired) {
        return `
        <div class="kc-device-detail">
          <p class="kc-hint">Al pedir la vinculación, el teléfono pedirá confirmarla.</p>
          <button type="button" class="ui-btn pri sm" data-act="pair">${icon("link")} Vincular</button>
        </div>`;
    }
    if (!d.reachable) {
        return `
        <div class="kc-device-detail">
          <p class="kc-hint">No está accesible. Revisa que esté en la misma red Wi-Fi y con KDE Connect abierto.</p>
          <button type="button" class="ui-btn sm dng" data-act="unpair">${icon("link_off")} Desvincular</button>
        </div>`;
    }
    return `
    <div class="kc-device-detail">
      <div class="kc-action-row">
        <button type="button" class="ui-btn sm" data-act="ring">${icon("notifications_active")} Hacer sonar</button>
        <button type="button" class="ui-btn sm" data-act="clipboard">${icon("content_paste")} Enviar portapapeles</button>
        <button type="button" class="ui-btn sm" data-act="ping">${icon("sensors")} Ping</button>
        <button type="button" class="ui-btn sm" data-act="lock">${icon("lock")} Bloquear</button>
        <button type="button" class="ui-btn sm" data-act="unlock">${icon("lock_open")} Desbloquear</button>
      </div>
      <p class="kc-hint">El teléfono no confirma el bloqueo: si no ocurre, revisa los permisos de KDE Connect y el ahorro de batería en el teléfono.</p>
      <p class="kc-hint kc-lock-diag hidden" data-lockdiag></p>

      <div class="kc-field">
        <span class="kc-label">Compartir archivo</span>
        <div class="kc-row">
          <button type="button" class="ui-btn sm" data-act="share-file">${icon("upload_file")} Elegir archivo…</button>
          <span class="kc-file-picked" data-filepicked></span>
        </div>
      </div>

      <div class="kc-field">
        <span class="kc-label">Compartir texto</span>
        <div class="kc-row">
          <input type="text" class="ui-inp kc-input" data-share-text placeholder="Texto o enlace para el teléfono…">
          <button type="button" class="ui-btn sm" data-act="share-text">Enviar</button>
        </div>
      </div>

      <div class="kc-field">
        <span class="kc-label">Enviar SMS (si el teléfono lo permite)</span>
        <div class="kc-row">
          <input type="text" class="ui-inp kc-input kc-input--narrow" data-sms-dest placeholder="Número de destino">
          <input type="text" class="ui-inp kc-input" data-sms-msg placeholder="Mensaje">
          <button type="button" class="ui-btn sm" data-act="send-sms">${icon("sms")} Enviar</button>
        </div>
      </div>

      <div class="kc-field">
        <div class="kc-row">
          <button type="button" class="ui-btn sm" data-act="notifications">${icon("notifications")} Ver notificaciones</button>
          <button type="button" class="ui-btn sm dng kc-push" data-act="unpair">${icon("link_off")} Desvincular</button>
        </div>
        <div class="kc-notif-list hidden" data-notiflist></div>
      </div>
    </div>`;
}

function wireDeviceActions(card) {
    const id = card.dataset.id;
    const on = (act, handler) => {
        const btn = card.querySelector(`[data-act="${act}"]`);
        if (btn) btn.onclick = () => handler(btn);
    };
    const value = sel => card.querySelector(sel)?.value.trim() || "";
    const simple = (act, command, successText) => on(act, btn => runAction(btn, id, command, {}, successText));

    simple("ring", "kc_ring", "Sonando");
    simple("clipboard", "kc_send_clipboard", "Enviado");
    simple("ping", "kc_ping", "Ping enviado");
    on("pair", btn => doPairAndWait(btn, id));
    on("unpair", async btn => {
        if (!confirm("¿Desvincular este dispositivo?")) return;
        await runAction(btn, id, "kc_unpair", {});
        await loadDevices();
    });

    // La salida de la CLI es la única señal de que el teléfono ignoró el pedido.
    const showOutput = result => {
        const diag = card.querySelector("[data-lockdiag]");
        if (!diag) return;
        const text = String(result || "").trim();
        diag.textContent = text ? "kdeconnect-cli dijo: " + text : "";
        diag.classList.toggle("hidden", !text);
    };
    on("lock", btn => runAction(btn, id, "kc_lock", {}, "Bloqueado", { refreshAfter: true, onResult: showOutput }));
    on("unlock", btn => runAction(btn, id, "kc_unlock", {}, "Desbloqueado", { refreshAfter: true, onResult: showOutput }));

    on("share-file", async btn => {
        let paths = [];
        try { paths = await invoke("pick_paths", { folder: false, multiple: false, mode: "any" }); } catch (e) { /* cancelado */ }
        if (!paths?.length) return;
        const label = card.querySelector("[data-filepicked]");
        if (label) label.textContent = paths[0].split(/[\\/]/).pop();
        await runAction(btn, id, "kc_share_file", { path: paths[0] }, "Enviado");
    });
    on("share-text", async btn => {
        const text = value("[data-share-text]");
        if (!text) return;
        await runAction(btn, id, "kc_share_text", { text }, "Enviado");
        const input = card.querySelector("[data-share-text]");
        if (input) input.value = "";
    });
    on("send-sms", async btn => {
        const destination = value("[data-sms-dest]");
        const message = value("[data-sms-msg]");
        if (!destination || !message) { alert("Falta el número o el mensaje."); return; }
        await runAction(btn, id, "kc_send_sms", { destination, message }, "Enviado");
        const input = card.querySelector("[data-sms-msg]");
        if (input) input.value = "";
    });
    on("notifications", async btn => {
        const list = card.querySelector("[data-notiflist]");
        const original = btn.innerHTML;
        btn.disabled = true;
        btn.textContent = "Buscando…";
        try {
            const lines = await invoke("kc_list_notifications", { deviceId: id });
            list.innerHTML = lines?.length
                ? lines.map(l => `<div class="kc-notif-item">${escHtml(l)}</div>`).join("")
                : `<div class="kc-notif-item kc-notif-item--empty">Sin notificaciones activas.</div>`;
            list.classList.remove("hidden");
        } catch (e) {
            alert("No se pudieron obtener las notificaciones: " + (e.message || e));
        }
        btn.disabled = false;
        btn.innerHTML = original;
    });
}

// ── Renderer ────────────────────────────────────────────────────────────
// La ventana se ofrece sola una vez, y solo con la herramienta a la vista (al
// restaurar la sesión se monta oculta); después queda el botón.
async function offerInstallOnce() {
    if (S.installed || S.offeredInstall || !q("kc-missing")?.offsetParent) return;
    S.offeredInstall = true;
    await offerInstall();
}

async function start() {
    await checkInstalled();
    if (!S.installed) return offerInstallOnce();
    await connect();
    startPolling();
}

registerRenderer("kdeconnect", {

    async render(tool, area) {
        toolOutput.style.display = "none";
        area.style.cssText = "flex:1;min-height:0;overflow:hidden;display:flex;flex-direction:column;padding:0;border:none;";
        await preloadIcons();

        area.innerHTML = `
<div class="kc-root">
  <div class="kc-missing hidden" id="kc-missing">
    <p>KDE Connect no está instalado en este equipo.</p>
    <div class="kc-row">
      <button type="button" class="ui-btn pri sm" id="kc-install-btn">Instalar KDE Connect</button>
      <button type="button" class="ui-btn sm" id="kc-recheck-btn">Buscar de nuevo</button>
    </div>
  </div>

  <div class="kc-main hidden" id="kc-main">
    <div class="kc-bar">
      <span class="kc-status-dot" id="kc-status-dot"></span>
      <span class="kc-status-text" id="kc-status-text"></span>
      <button type="button" class="ui-btn pri sm hidden" id="kc-connect-btn">Conectar</button>
    </div>
    <div class="kc-bar">
      <div class="kc-my-id-wrap">
        <span class="kc-label">Este equipo</span>
        <span class="kc-my-id" id="kc-my-id">-</span>
      </div>
      <button type="button" class="ui-btn pri sm" id="kc-refresh-btn" disabled>${icon("refresh")} Buscar dispositivos</button>
    </div>
    <div class="kc-devices" id="kc-devices"></div>
  </div>
</div>`;

        q("kc-install-btn").onclick = offerInstall;
        q("kc-recheck-btn").onclick = async function () {
            this.disabled = true;
            this.textContent = "Buscando…";
            await start();
            this.disabled = false;
            this.textContent = "Buscar de nuevo";
        };
        q("kc-connect-btn").onclick = connect;
        q("kc-refresh-btn").onclick = doRefresh;
        S.devicesLoaded = false;
        await start();
    },

    onShow() { offerInstallOnce(); },
    onOutput() {},
    onDone() {},
});

})();
