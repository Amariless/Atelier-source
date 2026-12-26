// tools/Settings/ui.js Landing page + subvistas por herramienta. Cada herramienta configurable
// guarda su propio config.json dentro de su carpeta (tools/<Tool>/config.json),
// usando los comandos fs_* genéricos ya existentes (sin tocar Rust para esto).

(function() {
    // ── Temas ──
    const applyTheme = id => window.AtelierPrefs.set("atelier-theme", id);
    const loadSavedTheme = () => window.AtelierThemes.resolve(window.AtelierPrefs.get("atelier-theme"));
    // El tema "Sistema" toma sus colores del escritorio: su miniatura se dibuja en
    // vivo. Las demás son capturas de la propia app (thumbs/).
    const themeThumb = id => id === "system"
        ? `<span class="theme-thumb theme-thumb--live" data-theme="system" aria-hidden="true"><i></i><b></b><b></b><b></b></span>`
        : `<img class="theme-thumb" src="thumbs/${id}.jpg" alt="" loading="lazy" width="320" height="200">`;

    // ═══════════════════════════════════════════════════════
    //  APARIENCIA: se guarda con AtelierPrefs (prefs.js) y appearance.js lo
    //  aplica a toda la app al instante.
    // ═══════════════════════════════════════════════════════
    const PREFS = window.AtelierPrefs;
    const applyUiScale = pct => PREFS.set("atelier-ui-scale", pct);
    const applyAccentOverride = color => PREFS.set("atelier-accent-override", color || "");
    const applyMotion = mode => PREFS.set("atelier-motion", mode);
    const applySidebarPosition = pos => PREFS.set("atelier-sidebar-pos", pos);

    // Control numérico estilo Blender -- una caja que a la vez es
    // slider (arrastrar horizontal cambia el valor, en vivo) y campo de
    // texto (un clic SIN arrastre entra en modo edición y deja escribir el
    // número a mano). El wrapper intercepta el mousedown y decide recién
    // en el mouseup si fue clic (< 3px de movimiento) o arrastre -- si fue
    // arrastre nunca le pasa el foco al <input>, así no queda un cursor de
    // texto parpadeando en medio de un arrastre.
    // Markup esperado: <div class="stg-num-slider" id="{wrapId}">
    //   <div class="stg-num-slider-fill"></div>
    //   <input class="stg-num-slider-input" id="{inputId}">
    //   <span class="stg-num-slider-suffix">{suffix}</span>
    // </div>
    function wireNumberSlider(wrapId, inputId, opts) {
        const wrap = document.getElementById(wrapId);
        const input = document.getElementById(inputId);
        if (!wrap || !input) return;
        const { min, max, step, suffix, onChange } = opts;
        let current = opts.value;

        function render() {
            const pct = Math.max(0, Math.min(100, ((current - min) / (max - min)) * 100));
            const fill = wrap.querySelector(".stg-num-slider-fill");
            if (fill) fill.style.width = pct + "%";
            input.value = current + (suffix || "");
        }
        render();

        wrap.addEventListener("mousedown", e => {
            if (input.classList.contains("editing")) return;
            e.preventDefault();
            let moved = false;
            const startX = e.clientX;
            const startVal = current;
            const onMove = ev => {
                const dx = ev.clientX - startX;
                if (Math.abs(dx) > 3) moved = true;
                if (!moved) return;
                const sensitivity = (max - min) / 200; // 200px de recorrido = todo el rango
                let next = startVal + dx * sensitivity;
                next = Math.round(next / step) * step;
                next = Math.max(min, Math.min(max, next));
                if (next !== current) { current = next; render(); onChange(current); }
            };
            const onUp = () => {
                document.removeEventListener("mousemove", onMove);
                document.removeEventListener("mouseup", onUp);
                if (!moved) {
                    input.classList.add("editing");
                    input.value = String(current);
                    input.focus();
                    input.select();
                }
            };
            document.addEventListener("mousemove", onMove);
            document.addEventListener("mouseup", onUp);
        });

        input.addEventListener("blur", () => {
            input.classList.remove("editing");
            const v = parseFloat(input.value);
            if (isFinite(v)) {
                current = Math.max(min, Math.min(max, Math.round(v / step) * step));
                onChange(current);
            }
            render();
        });
        input.addEventListener("keydown", e => {
            if (e.key === "Enter") { e.preventDefault(); input.blur(); }
            // Sin esto, Escape aquí también burbujeaba hasta el
            // listener global de "volver a la sección anterior" (ver
            // wireEscBack) -- revertía el número Y encima navegaba fuera de
            // la vista, dos efectos por una sola tecla.
            else if (e.key === "Escape") { e.stopPropagation(); render(); input.blur(); }
        });
    }

    // ═══════════════════════════════════════════════════════
    //  HELPERS FS: config.json por herramienta
    // ═══════════════════════════════════════════════════════
    let _toolsDirCache = null;
    async function toolsDir() {
        if (!_toolsDirCache) _toolsDirCache = await invoke("get_user_data_dir");
        return _toolsDirCache;
    }
    async function loadJson(relPath, fallback) {
        try {
            const dir = await toolsDir();
            const path = `${dir}/${relPath}`;
            const exists = await invoke("fs_exists", { path });
            if (!exists) return { ...fallback };
            const bytes = await invoke("fs_read_file", { path });
            const text = new TextDecoder().decode(new Uint8Array(bytes));
            return { ...fallback, ...JSON.parse(text) };
        } catch (e) { return { ...fallback }; }
    }
    async function saveJson(relPath, data) {
        const dir = await toolsDir();
        const path = `${dir}/${relPath}`;
        const text = JSON.stringify(data, null, 2);
        const bytes = Array.from(new TextEncoder().encode(text));
        await invoke("fs_write_file", { path, data: bytes });
    }
    async function pickFolder() {
        try {
            const paths = await invoke("pick_paths", { folder: true, multiple: false, mode: "folder" });
            if (paths && paths.length) return paths[0];
        } catch (_) {}
        return null;
    }
    function escAttr(s) { return (s || "").replace(/&/g, "&amp;").replace(/"/g, "&quot;"); }
    function flashMsg(el, ok) {
        el.innerHTML = `${AtelierIcons.svg(ok ? "check" : "x", "in")} ${ok ? "Guardado" : "Error"}`;
        el.className = "stg-save-msg " + (ok ? "ok" : "err");
        setTimeout(() => { el.textContent = ""; }, 2500);
    }

    // Botón "Restablecer" por sección: vuelve el config.json de esa
    // herramienta a sus valores de fábrica (los mismos "defaults" que ya se
    // usan como fallback al cargar) y refresca la vista.
    function wireResetButton(btnId, msgId, relPath, defaults, rerender) {
        const btn = document.getElementById(btnId);
        if (!btn) return;
        btn.onclick = async () => {
            if (!confirm("¿Restablecer esta sección a sus valores predeterminados? Se perderá lo que hayas configurado aquí.")) return;
            try {
                await saveJson(relPath, defaults);
                await rerender();
            } catch (e) {
                const msg = document.getElementById(msgId);
                if (msg) flashMsg(msg, false);
            }
        };
    }

    // ── Claves de API ──
    const KNOWN_APIS = [
        { key: "DISCOGS_TOKEN", name: "Discogs", provides: "álbumes, portadas", url: "https://www.discogs.com/settings/developers" },
        { key: "LASTFM_KEY", name: "Last.fm", provides: "género", url: "https://www.last.fm/api/account/create" },
        { key: "SPOTIFY_CLIENT_ID", name: "Spotify: Client ID", provides: "álbumes, portadas, año", url: "https://developer.spotify.com/dashboard" },
        { key: "SPOTIFY_CLIENT_SECRET", name: "Spotify: Client Secret", provides: "álbumes, portadas, año", url: "https://developer.spotify.com/dashboard" },
    ];

    async function renderApiKeysSection(mount) {
        if (!mount) return;
        let stored = {};
        try { stored = await invoke("get_api_keys"); } catch (e) { console.error("get_api_keys:", e); }
        const fixedKeys = new Set(KNOWN_APIS.map(a => a.key));
        const customEntries = Object.entries(stored).filter(([k]) => !fixedKeys.has(k));

        mount.innerHTML = `
            <div class="cfg-section-title" style="margin: 28px 0 6px;">Claves de API</div>
            <div class="apikeys-desc">
                Opcional. Algunas herramientas pueden completar más información (portadas, letras,
                género) si les das tu propia llave gratuita de estos servicios. Sin llave, esas
                herramientas simplemente usan menos fuentes. (Deezer ya funciona sin llave.)
            </div>
            <div class="apikeys-fixed" id="apikeys-fixed"></div>
            <div class="apikeys-custom" id="apikeys-custom"></div>
            <button type="button" class="ui-btn sm apikeys-add-btn" id="apikeys-add">+ Agregar otra API</button>
            <div class="apikeys-footer">
                <button type="button" class="ui-btn pri apikeys-save-btn" id="apikeys-save">Guardar llaves</button>
                <span class="apikeys-save-msg" id="apikeys-save-msg"></span>
            </div>`;

        const fixedWrap = mount.querySelector("#apikeys-fixed");
        KNOWN_APIS.forEach(api => {
            const row = document.createElement("div");
            row.className = "apikeys-row";
            row.innerHTML = `
                <div class="apikeys-info">
                    <span class="apikeys-name">${api.name}</span>
                    <span class="apikeys-provides">obtiene: ${api.provides}</span>
                </div>
                <input type="password" class="ui-inp apikeys-input" data-key="${api.key}"
                       placeholder="Sin configurar" value="${escAttr(stored[api.key])}" autocomplete="off">
                <button type="button" class="ui-btn sm apikeys-link-btn" data-url="${api.url}">${AtelierIcons.svg("external", "in")} Conseguir llave</button>`;
            fixedWrap.appendChild(row);
        });

        const customWrap = mount.querySelector("#apikeys-custom");
        function addCustomRow(name, value) {
            const row = document.createElement("div");
            row.className = "apikeys-row apikeys-row--custom";
            row.innerHTML = `
                <input type="text" class="apikeys-custom-name" placeholder="Nombre (ej: OpenWeather)" value="${escAttr(name)}">
                <input type="password" class="ui-inp apikeys-input" placeholder="Llave" value="${escAttr(value)}" autocomplete="off">
                <button type="button" class="apikeys-remove-btn" title="Quitar">${AtelierIcons.svg("x")}</button>`;
            row.querySelector(".apikeys-remove-btn").onclick = () => row.remove();
            customWrap.appendChild(row);
        }
        customEntries.forEach(([k, v]) => addCustomRow(k, v));
        mount.querySelector("#apikeys-add").onclick = () => addCustomRow("", "");
        mount.querySelectorAll(".apikeys-link-btn").forEach(btn => {
            btn.onclick = () => invoke("open_url", { url: btn.dataset.url }).catch(() => {});
        });
        mount.querySelector("#apikeys-save").onclick = async () => {
            const keys = {};
            mount.querySelectorAll("#apikeys-fixed .apikeys-input").forEach(inp => {
                if (inp.value.trim()) keys[inp.dataset.key] = inp.value.trim();
            });
            mount.querySelectorAll(".apikeys-row--custom").forEach(row => {
                const name = row.querySelector(".apikeys-custom-name").value.trim();
                const val  = row.querySelector(".apikeys-input").value.trim();
                if (name && val) keys[name] = val;
            });
            const msg = mount.querySelector("#apikeys-save-msg");
            try { await invoke("set_api_keys", { keys }); flashMsg(msg, true); }
            catch (e) { flashMsg(msg, false); }
        };
    }

    // ═══════════════════════════════════════════════════════
    //  LANDING + NAVEGACIÓN
    // ═══════════════════════════════════════════════════════
    const SECTIONS = [
        { id: "temas",       icon: "palette", name: "Temas",               desc: "Colores de la interfaz" },
        { id: "apariencia",  icon: "image", name: "Apariencia",          desc: "Íconos de cada herramienta y otros ajustes visuales" },
        { id: "barra",       icon: "chart", name: "Barra inferior",      desc: "Qué widgets muestra la barra de abajo, su orden y su densidad" },
        { id: "herramientas", icon: "grid", name: "Herramientas",        desc: "Crear las tuyas y activar o desactivar" },
        { id: "downloader", icon: "music", name: "Audio Downloader",    desc: "Carpeta de descarga y calidad predeterminada" },
        { id: "metadata",   icon: "tag", name: "Metadata Editor",     desc: "Carpeta predeterminada y claves de API" },
        { id: "reloj",      icon: "clock", name: "Reloj",               desc: "Duraciones predeterminadas y ciudad del clima" },
        { id: "scene",      icon: "scene", name: "Generador de Escenas",desc: "Cantidad, densidad y sugerencias predeterminadas" },
        { id: "gdd",        icon: "doc", name: "Preproducción",       desc: "Autor, formato y carpeta de guardado predeterminados" },
    ];

    // Palabras que NO están en el nombre pero con las que la gente buscaría
    // cada sección: la búsqueda del riel las usa además del nombre y la descripción.
    const SECTION_KEYWORDS = {
        __overview:  "general cerrar ventana bandeja tray segundo plano arranque iniciar inicio automatico sesion desarrollo carpeta",
        temas:       "tema colores oscuro claro paleta modo familia catppuccin nord gruvbox dracula solarized rose pine tokyo",
        apariencia:  "escala zoom tamano acento iconos icono color herramientas posicion panel interfaz animaciones",
        barra:       "widgets cpu ram reloj orden densidad estado inferior",
        herramientas: "crear propia personalizada plugin extension script importar activar desactivar ocultar eliminar guia documentacion dependencias",
        downloader:  "descarga calidad bitrate mp3 m4a opus formato carpeta directo musica yt-dlp youtube spotify soundcloud duplicados",
        metadata:    "etiquetas tags api claves last.fm lastfm genero campos portada letras",
        reloj:       "temporizador cronometro alarma pomodoro clima ciudad tiempo",
        scene:       "escenas prompt cantidad densidad sugerencias",
        gdd:         "documento autor formato guardado preproduccion guion",
    };
    const _fold = t => (t || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
    function filterNav(query) {
        const qn = _fold(query).trim();
        const nav = document.getElementById("stg-nav");
        if (!nav) return null;
        let first = null, shown = 0;
        nav.querySelectorAll(".stg-nav-item").forEach(el => {
            const id = el.dataset.nav;
            const sec = SECTIONS.find(x => x.id === id);
            const words = [...(sec ? [sec.name, sec.desc] : ["General"]), SECTION_KEYWORDS[id] || ""];
            // Se busca tanto en el idioma que se ve como en español.
            const hay = _fold(words.flatMap(w => [w, window.AtelierI18n.t(w)]).join(" "));
            const ok = !el.classList.contains("stg-nav-off") && (!qn || qn.split(/\s+/).every(w => hay.includes(w)));
            el.classList.toggle("hidden", !ok);
            if (ok) { shown++; if (!first) first = el; }
        });
        const sep = nav.querySelector(".stg-nav-sep");
        if (sep) sep.classList.toggle("hidden", !!qn);
        const none = nav.querySelector(".stg-nav-none");
        if (none) none.classList.toggle("hidden", shown > 0);
        return first;
    }

    let _area = null;
    let _onLanding = true;   // ver wireEscBack más abajo
    let _toolId = null;

    let _escWired = false;
    function wireEscBack() {
        if (_escWired) return;
        _escWired = true;
        document.addEventListener("keydown", e => {
            if (e.key !== "Escape") return;
            if (!ctx || !ctx.activeTool || ctx.activeTool.id !== _toolId) return;
            if (_onLanding) return;
            renderLanding();
        });
    }

    // Las secciones que corresponden a una herramienta muestran su ícono (el de
    // fábrica o el que elija el usuario); las demás, uno fijo.
    const SECTION_TOOL_ID = {
        downloader: "DescargarMusica",
        metadata:   "MusicMetadataUpdater",
        reloj:      "Reloj",
        scene:      "GeneradorEscenas",
        gdd:        "GeneradorGDD",
    };
    let _tools = [];
    async function loadTools() {
        try { _tools = await invoke("list_tools") || []; }
        catch (e) { _tools = []; }
    }
    function sectionIconHtml(sectionId) {
        const tool = _tools.find(t => t.id === SECTION_TOOL_ID[sectionId]);
        if (tool) return window.AtelierShell.glyph(tool);
        const section = SECTIONS.find(s => s.id === sectionId);
        return AtelierIcons.svg(section ? section.icon : "gear");
    }

    // Indicador de "personalizado": si el config.json de esa
    // herramienta ya existe en disco, es porque el usuario guardó algo ahí
    // alguna vez (nunca se crea solo). Para Temas se usa localStorage en
    // vez de un archivo, así que se chequea aparte.
    const SECTION_CONFIG_PATH = {
        downloader: "DescargarMusica/config.json",
        metadata:   "MusicMetadataUpdater/config.json",
        reloj:      "Reloj/pomodoro_config.json",
        scene:      "GeneradorEscenas/config.json",
        gdd:        "GeneradorGDD/config.json",
    };
    async function isCustomized(sectionId) {
        if (sectionId === "temas") {
            return loadSavedTheme() !== window.AtelierThemes.defaultId();
        }
        if (sectionId === "apariencia") {
            return _tools.some(t => t.look);
        }
        const rel = SECTION_CONFIG_PATH[sectionId];
        if (!rel) return false;
        try {
            const dir = await toolsDir();
            return await invoke("fs_exists", { path: `${dir}/${rel}` });
        } catch (e) { return false; }
    }

    function selectNavItem(id) {
        document.querySelectorAll("#stg-nav .stg-nav-item").forEach(el => {
            el.classList.toggle("active", el.dataset.nav === id);
        });
    }

    async function renderLanding() {
        _onLanding = true;
        try { localStorage.setItem(LAST_SECTION_KEY, "__overview"); } catch (e) {}
        selectNavItem("__overview");
        _area.innerHTML = `<div class="stg-subview"><div class="stg-loading">Cargando…</div></div>`;

        let curCloseMode = "auto";
        try { curCloseMode = await invoke("get_close_mode"); } catch (e) {}
        let curGraphics = "auto";
        try { curGraphics = await invoke("get_graphics_mode"); } catch (e) {}
        let curAutostart = false;
        let curStartupMode = "foreground";
        let curAutostartSync = false;
        try { curAutostart = await invoke("get_autostart_enabled"); } catch (e) {}
        try { curStartupMode = await invoke("get_startup_mode_cmd"); } catch (e) {}
        try { curAutostartSync = await invoke("get_autostart_sync"); } catch (e) {}

        _area.innerHTML = `
            <div class="stg-subview">
                <div class="stg-subview-header"><span class="stg-subview-title">${AtelierIcons.svg("gear")} General</span></div>

                <div class="cfg-section-title">Ventana</div>
                <div class="stg-field-row">
                    <div class="stg-field">
                        <label class="stg-label">Al cerrar la ventana</label>
                        <select class="stg-select" id="stg-gen-close-mode">
                            <option value="auto" ${curCloseMode === "auto" ? "selected" : ""}>Cerrar normal</option>
                            <option value="always_background" ${curCloseMode === "always_background" ? "selected" : ""}>Minimizar a la bandeja</option>
                        </select>
                        <span class="stg-vocab-hint">Con "Cerrar normal", si Sync o un pomodoro siguen activos, igual minimiza a la bandeja en vez de cerrar del todo.</span>
                    </div>
                </div>

                <div class="cfg-section-title" style="margin-top:18px;">Sesión</div>
                <div class="stg-field-row">
                    <div class="stg-field">
                        <label class="stg-check">
                            <input type="checkbox" id="stg-gen-restore" ${localStorage.getItem("atelier-restore-session") !== "0" ? "checked" : ""}>
                            <span>Al iniciar Atelier, reabrir las herramientas y pestañas que estaban abiertas</span>
                        </label>
                        <label class="stg-check" style="margin-top:8px;">
                            <input type="checkbox" id="stg-gen-rail" ${window.AtelierShell?.isRailOpen() ? "checked" : ""}>
                            <span>Mostrar los nombres de las herramientas en el riel</span>
                        </label>
                    </div>
                </div>

                <div class="cfg-section-title" style="margin-top:18px;">Arranque</div>
                <div class="stg-field-row">
                    <div class="stg-field">
                        <label class="stg-check">
                            <input type="checkbox" id="stg-gen-autostart" ${curAutostart ? "checked" : ""}>
                            <span>Abrir Atelier al iniciar el dispositivo</span>
                        </label>
                        <div class="stg-row" id="stg-gen-startup-mode-wrap" style="margin-top:8px;${curAutostart ? "" : "display:none;"}">
                            <select class="stg-select" id="stg-gen-startup-mode">
                                <option value="foreground" ${curStartupMode === "foreground" ? "selected" : ""}>En primer plano -- la ventana se abre visible</option>
                                <option value="background" ${curStartupMode === "background" ? "selected" : ""}>En segundo plano -- solo el ícono de la bandeja</option>
                            </select>
                        </div>
                        <label class="stg-check" id="stg-gen-autostart-extras-wrap" style="margin-top:8px;${curAutostart ? "" : "display:none;"}">
                            <input type="checkbox" id="stg-gen-autostart-sync" ${curAutostartSync ? "checked" : ""}>
                            <span>Iniciar Sync también</span>
                        </label>
                    </div>
                </div>

                ${/linux/i.test(navigator.platform || "") ? `
                <div class="cfg-section-title" style="margin-top:18px;">Gráficos (Linux)</div>
                <div class="stg-field-row">
                    <div class="stg-field">
                        <select class="stg-select" id="stg-gen-graphics">
                            <option value="auto" ${curGraphics === "auto" ? "selected" : ""}>Automático (recomendado)</option>
                            <option value="light" ${curGraphics === "light" ? "selected" : ""}>Ligero -- menos memoria y procesador, para equipos modestos</option>
                            <option value="safe" ${curGraphics === "safe" ? "selected" : ""}>Compatible -- más lento, por si la ventana se cierra sola o se ve rota</option>
                            <option value="default" ${curGraphics === "default" ? "selected" : ""}>Sin ajustes</option>
                        </select>
                        <span class="stg-vocab-hint">Automático elige el modo ligero en equipos de dos núcleos o poca memoria, y aplica un ajuste con el controlador NVIDIA propietario. El cambio se aplica al volver a abrir Atelier.</span>
                    </div>
                </div>` : ""}

                <div class="cfg-section-title" style="margin-top:18px;">Idioma</div>
                <div class="stg-field-row">
                    <div class="stg-field">
                        <select class="stg-select" id="stg-gen-language">
                            <option value="auto" ${window.AtelierI18n.choice === "auto" ? "selected" : ""}>${window.AtelierI18n.t("Automático")} (${window.AtelierI18n.autoName})</option>
                            ${Object.entries(window.AtelierI18n.languages).map(([code, name]) =>
                                `<option value="${code}" translate="no" ${window.AtelierI18n.choice === code ? "selected" : ""}>${name}</option>`).join("")}
                        </select>
                        <span class="stg-vocab-hint">La app se recarga para aplicarlo. Las herramientas en marcha se reinician.</span>
                    </div>
                </div>

                <div class="cfg-section-title" style="margin-top:18px;">Acerca de</div>
                <div class="stg-field-row">
                    <div class="stg-field">
                        <span class="stg-vocab-hint" id="stg-about-version">Atelier</span>
                        <span class="stg-vocab-hint">Icono de la app: <button type="button" class="stg-credit" id="stg-about-icon">Diseño gráfico iconos creados por Magnific - Flaticon</button></span>
                        <div class="stg-row" style="margin-top:8px;">
                            <button type="button" class="ui-btn sm stg-btn" id="stg-about-update">Buscar actualizaciones</button>
                        </div>
                    </div>
                </div>
            </div>`;

        (async () => {
            let v = "";
            try { v = await window.__TAURI__.app.getVersion(); } catch (e) {}
            const el = document.getElementById("stg-about-version");
            if (el) el.textContent = v ? `Atelier ${v}` : "Atelier";
        })();
        document.getElementById("stg-about-update").onclick = () => window.AtelierUpdate?.check();
        document.getElementById("stg-about-icon").onclick = () =>
            invoke("open_url", { url: "https://www.flaticon.es/iconos-gratis/diseno-grafico" }).catch(() => {});

        const gfx = document.getElementById("stg-gen-graphics");
        if (gfx) gfx.onchange = async function () {
            try { await invoke("set_graphics_mode", { mode: this.value }); }
            catch (e) { alert("No se pudo guardar: " + (e.message || e)); }
        };
        document.getElementById("stg-gen-language").onchange = function () {
            window.AtelierI18n.set(this.value);
            location.reload();
        };
        document.getElementById("stg-gen-restore").onchange = function () {
            try { localStorage.setItem("atelier-restore-session", this.checked ? "1" : "0"); } catch (e) {}
        };
        document.getElementById("stg-gen-rail").onchange = function () { window.AtelierShell?.setRail(this.checked); };
        document.getElementById("stg-gen-close-mode").onchange = async function () {
            try { await invoke("set_close_mode", { mode: this.value }); }
            catch (e) { alert("No se pudo guardar: " + (e.message || e)); }
        };
        document.getElementById("stg-gen-autostart").onchange = async function () {
            const enabled = this.checked;
            const wrap = document.getElementById("stg-gen-startup-mode-wrap");
            const extrasWrap = document.getElementById("stg-gen-autostart-extras-wrap");
            try {
                await invoke("set_autostart_enabled", { enabled });
                if (wrap) wrap.style.display = enabled ? "" : "none";
                if (extrasWrap) extrasWrap.style.display = enabled ? "" : "none";
            } catch (e) {
                this.checked = !enabled;
                alert("No se pudo guardar: " + (e.message || e));
            }
        };
        document.getElementById("stg-gen-startup-mode").onchange = async function () {
            try { await invoke("set_startup_mode", { mode: this.value }); }
            catch (e) { alert("No se pudo guardar: " + (e.message || e)); }
        };
        document.getElementById("stg-gen-autostart-sync").onchange = function () {
            invoke("set_autostart_sync", { sync: this.checked }).catch(e => alert("No se pudo guardar: " + (e.message || e)));
        };
    }

    function backHeader(sectionId, title) {
        const toolId = SECTION_TOOL_ID[sectionId];
        const iconEl = toolId
            ? `<button type="button" class="ui-ib stg-subview-icon-btn" id="stg-subview-icon-btn" title="Cambiar el ícono y el color">${sectionIconHtml(sectionId)}</button>`
            : `<span class="stg-subview-icon-static">${sectionIconHtml(sectionId)}</span>`;
        return `<div class="stg-subview-header">
            <span class="stg-subview-title">${iconEl} ${title}</span>
        </div>`;
    }
    // Wireado aparte (no en backHeader, que solo arma el string de HTML) --
    // llamar después de meter backHeader(sectionId, ...) en el DOM.
    function wireHeaderIcon(sectionId) {
        const btn = document.getElementById("stg-subview-icon-btn");
        if (btn) btn.onclick = () => pickLook(SECTION_TOOL_ID[sectionId], () => { btn.innerHTML = sectionIconHtml(sectionId); });
    }
    function pickLook(toolId, redraw) {
        window.AtelierLookPicker.open(toolId, async () => {
            await loadTools();
            redraw();
            refreshNav();
        });
    }
    // Íconos y marcas de "personalizado" del riel de secciones.
    function refreshNav() {
        SECTIONS.forEach(s => {
            const item = document.querySelector(`#stg-nav [data-nav="${s.id}"]`);
            if (!item) return;
            // Los ajustes de una herramienta oculta tampoco se muestran.
            const tool = _tools.find(t => t.id === SECTION_TOOL_ID[s.id]);
            item.classList.toggle("stg-nav-off", !!tool && !tool.enabled);
            item.querySelector(".stg-nav-item-icon").innerHTML = sectionIconHtml(s.id);
            isCustomized(s.id).then(yes => item.querySelector(".stg-nav-item-badge").classList.toggle("hidden", !yes));
        });
    }
    function wireBack() {
        const b = document.getElementById("stg-back");
        if (b) b.onclick = () => renderLanding();
    }

    const LAST_SECTION_KEY = "alejo-settings-last-section";
    function openSection(id) {
        _onLanding = false;
        try { localStorage.setItem(LAST_SECTION_KEY, id); } catch (e) {}
        selectNavItem(id);
        if (id === "temas")       return renderTemasView();
        if (id === "apariencia")  return renderAparienciaView();
        if (id === "barra")       return renderBarraView();
        if (id === "herramientas") return renderToolsView();
        if (id === "downloader")  return renderDownloaderView();
        if (id === "metadata")    return renderMetadataView();
        if (id === "reloj")       return renderRelojView();
        if (id === "scene")       return renderSceneView();
        if (id === "gdd")         return renderGddView();
    }

    // ── Herramientas ──
    async function renderToolsView() {
        _area.innerHTML = `<div class="stg-subview stg-subview-wide">${backHeader("herramientas", "Herramientas")}<div id="stg-tools"></div></div>`;
        await window.AtelierToolManager.render(document.getElementById("stg-tools"), async () => {
            await loadTools();
            refreshNav();
        });
    }

    // ── Barra inferior ──
    function renderBarraView() {
        const st = window.AtelierStatus;
        if (!st) { _area.innerHTML = `<div class="stg-subview"><div class="stg-loading">La barra inferior no está disponible.</div></div>`; return; }
        const draw = () => {
            const cfg = st.config();
            const W = st.widgets();
            const P = st.presets();
            const rows = cfg.order.map((id, i) => `
                <div class="stg-bar-row" data-id="${id}" style="display:flex;align-items:center;gap:10px;padding:8px 0;border-bottom:1px solid var(--border);">
                    <label class="stg-check" style="flex:1;min-width:0;">
                        <input type="checkbox" data-on ${cfg.on[id] ? "checked" : ""}>
                        <span>${W[id].name}</span>
                    </label>
                    <select class="stg-select" data-side style="flex:none;width:96px;">
                        <option value="l" ${cfg.side[id] === "l" ? "selected" : ""}>Izquierda</option>
                        <option value="r" ${cfg.side[id] === "r" ? "selected" : ""}>Derecha</option>
                    </select>
                    <button type="button" class="ui-btn sm stg-btn" data-mv="-1" ${i === 0 ? "disabled" : ""} title="Subir">${AtelierIcons.svg("up")}</button>
                    <button type="button" class="ui-btn sm stg-btn" data-mv="1" ${i === cfg.order.length - 1 ? "disabled" : ""} title="Bajar">${AtelierIcons.svg("dn")}</button>
                </div>`).join("");
            _area.innerHTML = `
                <div class="stg-subview">
                    <div class="stg-subview-header"><span class="stg-subview-title">${AtelierIcons.svg("chart")} Barra inferior</span></div>
                    <span class="stg-vocab-hint">Cada herramienta puede mostrar aquí su estado. Un widget se oculta solo dentro de la herramienta que ya lo muestra. También puedes ajustarla con el botón de la esquina de la propia barra.</span>

                    <div class="cfg-section-title" style="margin-top:14px;">Preajuste</div>
                    <div class="stg-row" style="gap:8px;flex-wrap:wrap;">
                        ${Object.entries(P).map(([k, p]) => `<button type="button" class="ui-btn sm stg-btn${cfg.preset === k ? " stg-btn--on" : ""}" data-preset="${k}">${p.label}</button>`).join("")}
                    </div>

                    <div class="cfg-section-title" style="margin-top:18px;">Widgets</div>
                    <div>${rows}</div>

                    <div class="cfg-section-title" style="margin-top:18px;">Aspecto</div>
                    <div class="stg-row" style="gap:18px;flex-wrap:wrap;align-items:center;">
                        <label class="stg-check"><input type="checkbox" id="stg-bar-labels" ${cfg.labels ? "checked" : ""}><span>Mostrar etiquetas</span></label>
                        <label class="stg-check"><input type="checkbox" id="stg-bar-dense" ${cfg.dense ? "checked" : ""}><span>Densidad compacta</span></label>
                        <button type="button" class="ui-btn sm stg-btn" id="stg-bar-reset">Restablecer</button>
                    </div>
                </div>`;
            _area.querySelectorAll("[data-preset]").forEach(b => b.onclick = () => { st.applyPreset(b.dataset.preset); draw(); });
            _area.querySelectorAll(".stg-bar-row").forEach(row => {
                const id = row.dataset.id;
                row.querySelector("[data-on]").onchange = function () { st.update(c => { c.on[id] = this.checked; c.preset = "custom"; }); draw(); };
                row.querySelector("[data-side]").onchange = function () { st.update(c => { c.side[id] = this.value; c.preset = "custom"; }); };
                row.querySelectorAll("[data-mv]").forEach(b => b.onclick = () => {
                    st.update(c => {
                        const i = c.order.indexOf(id), j = i + Number(b.dataset.mv);
                        if (j >= 0 && j < c.order.length) [c.order[i], c.order[j]] = [c.order[j], c.order[i]];
                        c.preset = "custom";
                    });
                    draw();
                });
            });
            document.getElementById("stg-bar-labels").onchange = function () { st.update(c => { c.labels = this.checked; }); };
            document.getElementById("stg-bar-dense").onchange = function () { st.update(c => { c.dense = this.checked; }); };
            document.getElementById("stg-bar-reset").onclick = () => { st.reset(); draw(); };
        };
        draw();
    }

    // ── Temas ──
    function renderTemasView() {
        const current = loadSavedTheme();
        const esT = s => window.AtelierI18n.t(s);
        const tile = (family, t) => {
            const cost = t.heavy ? "Consume más" : "Ligero";
            return `
                <button type="button" class="theme-tile" data-theme-id="${t.id}" aria-pressed="${t.id === current}" aria-label="${esT(family.name)} ${esT(t.label)}: ${esT(cost)}">
                    ${themeThumb(t.id)}
                    <span class="theme-tile-name">${AtelierIcons.svg("check", "in")}<span>${t.label}</span></span>
                    <span class="theme-cost${t.heavy ? " heavy" : ""}">${cost}</span>
                </button>`;
        };
        // Las familias pequeñas comparten rejilla; los CRT van aparte.
        const families = window.AtelierThemes.families;
        const group = list => list.map(fam => `
            <section class="theme-family" style="--n:${Math.min(3, fam.themes.length)}">
                <h3 class="theme-card-name">${fam.name}</h3>
                <div class="theme-tiles">${fam.themes.map(t => tile(fam, t)).join("")}</div>
            </section>`).join("");
        const crt = families.find(f => f.id === "crt");

        _area.innerHTML = `
            <div class="stg-subview">
                ${backHeader("temas", "Temas")}
                <div class="themes-groups-container">
                    <div class="theme-families">${group(families.filter(f => f !== crt))}</div>
                    <section class="theme-family wide">
                        <h3 class="theme-card-name">${crt.name}</h3>
                        <p class="theme-note">Un tubo de verdad: inicio propio en forma de menú y una capa de pantalla sobre las herramientas. La etiqueta de consumo sale de medir cada uno.</p>
                        <div class="theme-tiles">${crt.themes.map(t => tile(crt, t)).join("")}</div>
                    </section>
                </div>
                <section class="theme-family wide theme-imported">
                    <h3 class="theme-card-name">Importados</h3>
                    <p class="theme-note">Temas en el formato de Sonora: una carpeta o un .zip con theme.json. Se usan sus colores, letra, esquinas, fondo y cursores; lo que es del reproductor y los sonidos no se aplican.</p>
                    <div class="theme-tiles" id="stg-th-imported"></div>
                    <div class="theme-import-actions">
                        <button type="button" class="ui-btn sm" id="stg-th-zip">Importar .zip</button>
                        <button type="button" class="ui-btn sm" id="stg-th-folder">Importar carpeta</button>
                        <button type="button" class="ui-btn sm" id="stg-th-remove" hidden>Quitar el tema importado</button>
                    </div>
                    <div id="stg-th-options"></div>
                    <p class="theme-error" id="stg-th-error" role="alert"></p>
                </section>
                <div id="stg-th-fx"></div>
                <div class="stg-footer" style="margin-top:14px;">
                    <button type="button" class="ui-btn sm stg-btn" id="stg-th-reset">Restablecer al tema predeterminado</button>
                </div>
            </div>`;
        wireBack();

        // Ajustes de los temas CRT.
        const drawFx = () => {
            const box = document.getElementById("stg-th-fx");
            if (!loadSavedTheme().startsWith("crt-")) { box.innerHTML = ""; return; }
            const fps = window.AtelierCrt.fps();
            box.innerHTML = `
                <label class="stg-check" style="margin-top:14px;">
                    <input type="checkbox" id="stg-th-motion" ${window.AtelierFx.on() ? "checked" : ""}>
                    <span>Efectos de la pantalla (capa y movimiento)</span>
                </label>
                <label class="stg-check" style="margin-top:8px;">
                    <input type="checkbox" id="stg-th-sound" ${window.AtelierFx.soundOn() ? "checked" : ""}>
                    <span>Sonidos del tema</span>
                </label>
                <label class="theme-fps">
                    <span>Fotogramas por segundo</span>
                    <select class="ui-inp" id="stg-th-fps">${[15, 30, 60].map(n => `<option value="${n}"${n === fps ? " selected" : ""}>${n}</option>`).join("")}</select>
                </label>
                <button type="button" class="ui-btn sm" id="stg-th-home"${window.AtelierCrt.supported() ? "" : " disabled"}>Abrir el inicio CRT</button>
                ${window.AtelierCrt.supported() ? "" : `<p class="theme-note">Este equipo no tiene WebGL 2: quedan los colores y la letra del tema.</p>`}`;
            box.querySelector("#stg-th-motion").onchange = e => window.AtelierPrefs.set("atelier-theme-fx", e.target.checked ? "on" : "off");
            box.querySelector("#stg-th-sound").onchange = e => {
                window.AtelierPrefs.set("atelier-theme-sound", e.target.checked ? "on" : "off");
                if (e.target.checked) window.AtelierFx.preview();
            };
            box.querySelector("#stg-th-fps").onchange = e => window.AtelierPrefs.set("atelier-crt-fps", e.target.value);
            box.querySelector("#stg-th-home").onclick = () => window.AtelierCrt.home.open();
        };
        drawFx();

        const container = _area.querySelector(".themes-groups-container");
        const imported = _area.querySelector(".theme-imported");
        const user = window.AtelierUserThemes;
        const mark = id => _area.querySelectorAll(".theme-tile").forEach(t => t.setAttribute("aria-pressed", String(t.dataset.themeId === id)));
        const fail = e => { document.getElementById("stg-th-error").textContent = String(e?.message || e || ""); };

        // Los importados, sus opciones y el botón de quitar el que está puesto.
        const drawImported = () => {
            const now = loadSavedTheme();
            const list = window.AtelierThemes.importedList();
            document.getElementById("stg-th-imported").innerHTML = list.map(t => `
                <button type="button" class="theme-tile" data-theme-id="${t.id}" aria-pressed="${t.id === now}">
                    <span class="theme-thumb theme-thumb--live" data-theme="${t.base}" data-import="${t.id.slice(5)}" aria-hidden="true"><i></i><b></b><b></b><b></b></span>
                    <span class="theme-tile-name">${AtelierIcons.svg("check", "in")}<span translate="no">${escAttr(t.label)}</span></span>
                </button>`).join("");
            const mine = window.AtelierThemes.imported(now);
            document.getElementById("stg-th-remove").hidden = !mine;
            const box = document.getElementById("stg-th-options");
            box.innerHTML = mine ? user.options(now).map(o => `
                <label class="stg-check" style="margin-top:8px;">
                    <input type="checkbox" data-option="${o.id}" ${o.value ? "checked" : ""}>
                    <span translate="no">${escAttr(o.label)}</span>
                </label>`).join("") : "";
            box.querySelectorAll("[data-option]").forEach(c => c.onchange = () => {
                user.setOption(now, c.dataset.option, c.checked);
                applyTheme(now);
            });
        };

        const select = id => {
            if (id === loadSavedTheme()) return;
            applyTheme(id);
            drawFx();
            drawImported();
            mark(id);
        };

        const install = async folder => {
            fail("");
            try {
                const [source] = await invoke("pick_paths", { folder, multiple: false, mode: "theme" });
                if (!source) return;
                let done = await invoke("theme_install", { source, replace: false });
                if (done.exists) {
                    if (!confirm(window.AtelierI18n.t(`Ya tienes el tema "${done.exists}". ¿Quieres reemplazarlo?`))) return;
                    done = await invoke("theme_install", { source, replace: true });
                }
                await user.refresh();
                applyTheme(`tema-${done.id}`);
                drawFx();
                drawImported();
                mark(loadSavedTheme());
            } catch (e) { fail(e); }
        };
        document.getElementById("stg-th-zip").onclick = () => install(false);
        document.getElementById("stg-th-folder").onclick = () => install(true);
        document.getElementById("stg-th-remove").onclick = async () => {
            const mine = window.AtelierThemes.imported(loadSavedTheme());
            if (!mine || !confirm(window.AtelierI18n.t(`¿Quitar el tema "${mine.label}"? La carpeta o el .zip de donde salió no se tocan.`))) return;
            fail("");
            try {
                await invoke("theme_remove", { id: mine.id.slice(5) });
                applyTheme(window.AtelierThemes.defaultId());
                await user.refresh();
                drawImported();
                mark(loadSavedTheme());
            } catch (e) { fail(e); }
        };
        drawImported();
        imported.addEventListener("click", e => {
            const tileEl = e.target.closest(".theme-tile");
            if (tileEl) select(tileEl.dataset.themeId);
        });
        container.addEventListener("click", e => {
            const tileEl = e.target.closest(".theme-tile");
            if (tileEl) select(tileEl.dataset.themeId);
        });
        document.getElementById("stg-th-reset").onclick = () => select(window.AtelierThemes.defaultId());
    }

    // Grupo de botones excluyentes: elegir el que ya está activo no hace nada.
    function wireSegmented(groupSelector, dataKey, onPick) {
        const buttons = [..._area.querySelectorAll(`${groupSelector} [data-${dataKey}]`)];
        buttons.forEach(btn => btn.addEventListener("click", () => {
            if (btn.classList.contains("active")) return;
            onPick(btn.dataset[dataKey]);
            buttons.forEach(b => b.classList.toggle("active", b === btn));
        }));
    }

    function renderLooks() {
        const wrap = document.getElementById("stg-ap-looks");
        if (!wrap) return;
        wrap.innerHTML = _tools.filter(t => t.enabled).map(t => `
            <button type="button" class="stg-look" data-tool="${t.id}" style="--tool-color:${window.AtelierShell.meta(t).color}" title="Cambiar el ícono y el color">
                <span class="stg-look-glyph">${window.AtelierShell.glyph(t)}</span>
                <span class="stg-look-name">${escAttr(t.name)}</span>
                ${AtelierIcons.svg("edit")}
            </button>`).join("");
        wrap.querySelectorAll(".stg-look").forEach(b => b.onclick = () => pickLook(b.dataset.tool, renderLooks));
    }

    async function renderAparienciaView() {
        _area.innerHTML = `<div class="stg-subview">${backHeader("apariencia", "Apariencia")}<div class="stg-loading">Cargando…</div></div>`;
        const curScale = PREFS.get("atelier-ui-scale", "100");
        const curAccent = PREFS.get("atelier-accent-override", "");
        const curSidebarPos = PREFS.get("atelier-sidebar-pos", "left");
        const curMotion = PREFS.get("atelier-motion", "auto");
        const SIDEBAR_POS_LABELS = { left: "Izquierda", right: "Derecha" };
        _area.innerHTML = `
            <div class="stg-subview stg-subview-wide">
                ${backHeader("apariencia", "Apariencia")}

                <div class="cfg-section-title">Herramientas</div>
                <span class="stg-vocab-hint">Elige el ícono y el color de cada una.</span>
                <div class="stg-looks" id="stg-ap-looks"></div>

                <div class="cfg-section-title">Ajustes generales</div>
                <div class="stg-field-row">
                    <div class="stg-field">
                        <label class="stg-label">Tamaño de la interfaz</label>
                        <div class="stg-num-slider" id="stg-ap-scale-wrap">
                            <div class="stg-num-slider-fill"></div>
                            <input type="text" class="stg-num-slider-input" id="stg-ap-scale" aria-label="Tamaño de la interfaz" inputmode="numeric" autocomplete="off">
                        </div>
                        <span class="stg-vocab-hint">Arrastra para cambiarlo, o haz clic para escribir el número -- escala toda la interfaz (íconos, botones, texto), no solo la letra.</span>
                    </div>
                    <div class="stg-field">
                        <label class="stg-label">Color de acento</label>
                        <div class="stg-row">
                            <input type="color" class="stg-color-inp" id="stg-ap-accent" aria-label="Color de acento" value="${escAttr(curAccent || "#ff6a4d")}">
                            <button type="button" class="ui-btn sm stg-btn" id="stg-ap-accent-reset" ${curAccent ? "" : "disabled"}>Restablecer acento</button>
                        </div>
                        <span class="stg-vocab-hint">Reemplaza el color de acento del tema activo, sin cambiar el resto de sus colores. Los colores base de cada tema siguen viviendo en "Temas".</span>
                    </div>
                </div>

                <div class="stg-field-row">
                    <div class="stg-field">
                        <label class="stg-label">Posición del panel lateral</label>
                        <div class="stg-row" id="stg-ap-sidebar-pos">
                            ${["left", "right"].map(pos => `
                                <button type="button" class="ui-btn sm stg-btn stg-btn-toggle${pos === curSidebarPos ? " active" : ""}" data-pos="${pos}">${SIDEBAR_POS_LABELS[pos]}</button>
                            `).join("")}
                        </div>
                        <span class="stg-vocab-hint">Lado de la ventana donde va el riel de herramientas.</span>
                    </div>
                </div>

                <div class="stg-field-row">
                    <div class="stg-field">
                        <label class="stg-label">Animaciones</label>
                        <div class="stg-row" id="stg-ap-motion">
                            ${[["auto", "Como el sistema"], ["reduce", "Reducidas"], ["full", "Completas"]].map(([v, l]) => `
                                <button type="button" class="ui-btn sm stg-btn stg-btn-toggle${v === curMotion ? " active" : ""}" data-motion="${v}">${l}</button>
                            `).join("")}
                        </div>
                        <span class="stg-vocab-hint">"Reducidas" quita los recorridos y desplazamientos (útil en equipos lentos o si te marean). "Como el sistema" respeta la opción de accesibilidad de tu sistema operativo.</span>
                    </div>
                </div>

            </div>`;
        wireBack();
        renderLooks();

        wireNumberSlider("stg-ap-scale-wrap", "stg-ap-scale", {
            min: 50, max: 200, step: 5, value: parseInt(curScale, 10) || 100, suffix: "%",
            onChange: applyUiScale,
        });
        document.getElementById("stg-ap-accent").oninput = function () {
            applyAccentOverride(this.value);
            document.getElementById("stg-ap-accent-reset").disabled = false;
        };
        document.getElementById("stg-ap-accent-reset").onclick = function () {
            applyAccentOverride("");
            document.getElementById("stg-ap-accent").value = "#ff6a4d";
            this.disabled = true;
        };
        wireSegmented("#stg-ap-motion", "motion", applyMotion);
        wireSegmented("#stg-ap-sidebar-pos", "pos", applySidebarPosition);
    }

    // ── Audio Downloader ──
    async function renderDownloaderView() {
        _area.innerHTML = `<div class="stg-subview">${backHeader("downloader", "Audio Downloader")}<div class="stg-loading">Cargando…</div></div>`;
        const cfg = await loadJson("DescargarMusica/config.json", { download_folder: "", default_quality: "192", music_folder: "" });
        _area.innerHTML = `
            <div class="stg-subview">
                ${backHeader("downloader", "Audio Downloader")}
                <div class="stg-field">
                    <label class="stg-label">Carpeta de descarga</label>
                    <div class="stg-row">
                        <input type="text" class="ui-inp stg-input" id="stg-dl-folder" value="${escAttr(cfg.download_folder)}" placeholder="Predeterminada: carpeta Downloads del usuario">
                        <button type="button" class="ui-btn sm stg-btn" id="stg-dl-pick">Elegir</button>
                    </div>
                </div>
                <div class="stg-field">
                    <label class="stg-label">Carpeta de música</label>
                    <div class="stg-row">
                        <input type="text" class="ui-inp stg-input" id="stg-dl-music-folder" value="${escAttr(cfg.music_folder)}" placeholder="Predeterminada: carpeta Música del usuario">
                        <button type="button" class="ui-btn sm stg-btn" id="stg-dl-music-pick">Elegir</button>
                    </div>
                    <span class="stg-vocab-hint">Adonde se manda una canción con "Música" y adonde se revisa si una canción ya existe antes de descargarla de nuevo.</span>
                </div>
                <div class="stg-field">
                    <label class="stg-check"><input type="checkbox" id="stg-dl-direct" ${cfg.direct_download ? "checked" : ""}> Descargar directo a la carpeta de música</label>
                    <span class="stg-vocab-hint">Las canciones se guardan en la carpeta de música sin pasar por la de descargas, y el botón de enviar pasa a abrir esa carpeta. Si ya existe una con el mismo nombre se conservan las dos.</span>
                </div>
                <div class="stg-field">
                    <label class="stg-label">Calidad predeterminada</label>
                    <select class="stg-select" id="stg-dl-quality">
                        ${["320","256","192","128","96"].map(q => `<option value="${q}" ${q===cfg.default_quality?"selected":""}>${q} kbps</option>`).join("")}
                    </select>
                </div>
                <div class="stg-footer">
                    <button type="button" class="ui-btn pri stg-save-btn" id="stg-dl-save">Guardar</button>
                    <button type="button" class="ui-btn sm stg-btn" id="stg-dl-reset">Restablecer</button>
                    <span class="stg-save-msg" id="stg-dl-msg"></span>
                </div>
            </div>`;
        wireBack();
        wireHeaderIcon("downloader");
        document.getElementById("stg-dl-pick").onclick = async () => {
            const p = await pickFolder();
            if (p) document.getElementById("stg-dl-folder").value = p;
        };
        document.getElementById("stg-dl-music-pick").onclick = async () => {
            const p = await pickFolder();
            if (p) document.getElementById("stg-dl-music-folder").value = p;
        };
        document.getElementById("stg-dl-save").onclick = async () => {
            // Se fusiona con lo ya guardado para no perder otras claves.
            const merged = await loadJson("DescargarMusica/config.json", cfg);
            const data = {
                ...merged,
                download_folder: document.getElementById("stg-dl-folder").value.trim(),
                music_folder: document.getElementById("stg-dl-music-folder").value.trim(),
                default_quality: document.getElementById("stg-dl-quality").value,
                direct_download: document.getElementById("stg-dl-direct").checked,
            };
            const msg = document.getElementById("stg-dl-msg");
            try { await saveJson("DescargarMusica/config.json", data); flashMsg(msg, true); }
            catch (e) { flashMsg(msg, false); }
        };
        wireResetButton("stg-dl-reset", "stg-dl-msg", "DescargarMusica/config.json",
            { download_folder: "", default_quality: "192", music_folder: "" }, renderDownloaderView);
    }

    // ── Editor de metadatos ──
    const ENABLED_FIELDS_DEFAULT = {
        album: true, year: true, genre: true, track: true,
        cover: true, lyrics: true, lyrics_sync: true,
    };
    const ENABLED_FIELDS_LABELS = [
        ["album", "Álbum"], ["year", "Año"], ["genre", "Género"], ["track", "N.º de pista"],
        ["cover", "Portada"], ["lyrics", "Letra"], ["lyrics_sync", "Letra sincronizada (reproductor)"],
    ];
    // Campos extra opcionales, desactivados por defecto. Solo se guarda la
    // preferencia.
    const EXTRA_FIELDS_LIST = [
        ["composer", "Compositor"], ["conductor", "Director/Conductor"], ["lyricist", "Letrista"],
        ["remixer", "Remixer"], ["publisher", "Editorial / sello"], ["copyright", "Copyright"],
        ["isrc", "Código ISRC"], ["bpm", "BPM / tempo"],
        ["initial_key", "Tonalidad inicial"], ["mood", "Estado de ánimo"], ["language", "Idioma"],
        ["disc_number", "N.º de disco"], ["compilation", "Marca de recopilación"],
        ["original_artist", "Artista original"], ["original_album", "Álbum original"],
        ["original_year", "Año original"], ["grouping", "Agrupación"],
    ];

    async function renderMetadataView() {
        _area.innerHTML = `<div class="stg-subview">${backHeader("metadata", "Metadata Editor")}<div class="stg-loading">Cargando…</div></div>`;
        const cfg = await loadJson("MusicMetadataUpdater/config.json", {
            default_folder: "",
            redownload_quality: "320",
            enabled_fields: ENABLED_FIELDS_DEFAULT,
            extra_fields: [],
        });
        const enabled = { ...ENABLED_FIELDS_DEFAULT, ...(cfg.enabled_fields || {}) };
        const extra = Array.isArray(cfg.extra_fields) ? cfg.extra_fields : [];
        _area.innerHTML = `
            <div class="stg-subview">
                ${backHeader("metadata", "Metadata Editor")}
                <div class="stg-field">
                    <label class="stg-label">Carpeta predeterminada</label>
                    <div class="stg-row">
                        <input type="text" class="ui-inp stg-input" id="stg-md-folder" value="${escAttr(cfg.default_folder)}" placeholder="No configurada -- usa la carpeta de Música del sistema">
                        <button type="button" class="ui-btn sm stg-btn" id="stg-md-pick">Elegir</button>
                    </div>
                </div>
                <div class="stg-field">
                    <label class="stg-label">Calidad al redescargar (pestaña Tamaño)</label>
                    <select class="stg-select" id="stg-md-quality">
                        ${["320","256","192","128","96"].map(q => `<option value="${q}" ${q===String(cfg.redownload_quality)?"selected":""}>${q} kbps</option>`).join("")}
                    </select>
                </div>
                <div class="stg-field">
                    <label class="stg-label">Qué metadatos buscar/actualizar automáticamente</label>
                    <!-- Lista única de campos: título y artista fijos, el resto se
                         quita o se añade. -->
                    <div class="stg-metafields-list" id="stg-md-fields-list"></div>
                    <div class="stg-metafields-add">
                        <select class="stg-select" id="stg-md-fields-add-select"></select>
                        <button type="button" class="ui-btn sm stg-btn" id="stg-md-fields-add-btn">+ Agregar</button>
                    </div>
                    <p class="stg-hint">La X de cada metadato te pregunta si además de dejar de buscarlo, quieres borrarlo de las canciones que ya tienes guardadas en tu carpeta.</p>
                </div>
                <div class="stg-field">
                    ${AtelierUI.check({ bind: "ask_swap", checked: cfg.ask_swap !== false, label: "Preguntar si el artista y el título parecen estar invertidos" })}
                    <p class="stg-hint">Si buscar como Artista - Título no da resultados pero Título - Artista sí, se ofrece invertirlos al terminar. Al decir que no puedes marcar "No volver a preguntar"; aquí se vuelve a activar.</p>
                </div>
                <div class="stg-footer">
                    <button type="button" class="ui-btn pri stg-save-btn" id="stg-md-save">Guardar</button>
                    <button type="button" class="ui-btn sm stg-btn" id="stg-md-reset" title="Solo restablece carpeta/calidad/campos: no borra tus claves de API">Restablecer</button>
                    <span class="stg-save-msg" id="stg-md-msg"></span>
                </div>
                <div id="stg-apikeys-mount"></div>
            </div>`;
        wireBack();
        wireHeaderIcon("metadata");

        // ── Metadatos activos ──
        const CORE_KEYS = ENABLED_FIELDS_LABELS.map(([k]) => k);
        const coreLabel  = k => (ENABLED_FIELDS_LABELS.find(([kk]) => kk===k) || [null,k])[1];
        const extraLabel = k => (EXTRA_FIELDS_LIST.find(([kk]) => kk===k) || [null,k])[1];
        let activeCore  = { ...enabled };          // k -> bool
        let activeExtra = extra.slice();           // [k, ...]

        function activeFieldKeys() {
            return [...CORE_KEYS.filter(k => activeCore[k]), ...activeExtra];
        }
        function renderMetaFieldsList() {
            const list = document.getElementById("stg-md-fields-list");
            const pinned = `
                <div class="stg-metafield stg-metafield--pinned" title="Siempre se usan -- son la clave de búsqueda">
                    <span>Artista</span>
                </div>
                <div class="stg-metafield stg-metafield--pinned" title="Siempre se usan -- son la clave de búsqueda">
                    <span>Título</span>
                </div>`;
            const rest = activeFieldKeys().map(k => `
                <div class="stg-metafield" data-key="${k}">
                    <span>${escAttr(CORE_KEYS.includes(k) ? coreLabel(k) : extraLabel(k))}</span>
                    <button type="button" class="stg-metafield-x" data-key="${k}" title="Quitar">${AtelierIcons.svg("x")}</button>
                </div>`).join("");
            list.innerHTML = pinned + rest;
            list.querySelectorAll(".stg-metafield-x").forEach(btn => {
                btn.onclick = () => removeField(btn.dataset.key);
            });
            renderAddSelect();
        }
        function renderAddSelect() {
            const sel = document.getElementById("stg-md-fields-add-select");
            const active = new Set(activeFieldKeys());
            const pool = [...ENABLED_FIELDS_LABELS, ...EXTRA_FIELDS_LIST].filter(([k]) => !active.has(k));
            sel.innerHTML = pool.length
                ? pool.map(([k,l]) => `<option value="${k}">${escAttr(l)}</option>`).join("")
                : `<option value="" disabled>(ya están todos)</option>`;
        }
        async function removeField(key) {
            const label = CORE_KEYS.includes(key) ? coreLabel(key) : extraLabel(key);
            const folder = document.getElementById("stg-md-folder").value.trim() || cfg.default_folder;
            // Quitarlo de aquí SIEMPRE apaga la búsqueda/actualización
            // automática de ese campo -- el popup es aparte, solo para la
            // parte "más fuerte" (borrarlo de canciones YA guardadas).
            if (CORE_KEYS.includes(key)) activeCore[key] = false;
            else activeExtra = activeExtra.filter(k => k !== key);
            renderMetaFieldsList();
            if (confirm(`¿Borrar "${label}" de todas tus canciones ya guardadas en\n${folder}?\n\nSi eliges "Cancelar", igual se deja de buscar/actualizar automáticamente -- solo no se toca lo que ya tienes guardado.`)) {
                try {
                    const r = await invoke("md_clear_field_in_folder", { folder, field: key });
                    if (r.errors && r.errors.length) {
                        alert(`Se borró "${label}" en ${r.cleared}/${r.total} canciones. ${r.errors.length} tuvieron un error (revisa que no estén abiertas en otro programa).`);
                    }
                } catch (e) { alert(`No se pudo borrar "${label}": ` + (e.message || e)); }
            }
        }
        renderMetaFieldsList();
        document.getElementById("stg-md-fields-add-btn").onclick = () => {
            const sel = document.getElementById("stg-md-fields-add-select");
            const key = sel.value;
            if (!key) return;
            if (CORE_KEYS.includes(key)) activeCore[key] = true;
            else if (!activeExtra.includes(key)) activeExtra.push(key);
            renderMetaFieldsList();
        };

        document.getElementById("stg-md-pick").onclick = async () => {
            const p = await pickFolder();
            if (p) document.getElementById("stg-md-folder").value = p;
        };
        document.getElementById("stg-md-save").onclick = async () => {
            // Sobreescribía todo el archivo con solo default_folder,
            // borrando cualquier otro campo (como redownload_quality) que
            // ya estuviera guardado ahí.
            const merged = await loadJson("MusicMetadataUpdater/config.json", cfg);
            const data = {
                ...merged,
                default_folder: document.getElementById("stg-md-folder").value.trim() || "",
                redownload_quality: document.getElementById("stg-md-quality").value,
                enabled_fields: Object.fromEntries(CORE_KEYS.map(k => [k, !!activeCore[k]])),
                extra_fields: activeExtra,
                ask_swap: _area.querySelector('[data-bind="ask_swap"]').checked,
            };
            const msg = document.getElementById("stg-md-msg");
            try { await saveJson("MusicMetadataUpdater/config.json", data); flashMsg(msg, true); }
            catch (e) { flashMsg(msg, false); }
        };
        wireResetButton("stg-md-reset", "stg-md-msg", "MusicMetadataUpdater/config.json",
            { default_folder: "", redownload_quality: "320", enabled_fields: ENABLED_FIELDS_DEFAULT, extra_fields: [], ask_swap: true },
            renderMetadataView);
        renderApiKeysSection(document.getElementById("stg-apikeys-mount"));
    }

    // ── Reloj ──
    async function renderRelojView() {
        _area.innerHTML = `<div class="stg-subview">${backHeader("reloj", "Reloj")}<div class="stg-loading">Cargando…</div></div>`;
        const cfg = await loadJson("Reloj/pomodoro_config.json", {
            pomodoro_duration: 25, short_break: 5, long_break: 15, long_break_interval: 4, timer_minutes: 10,
            weather_city_name: "Medellín, Colombia", weather_lat: 6.2518, weather_lon: -75.5636,
            notifications: true,
        });
        _area.innerHTML = `
            <div class="stg-subview">
                ${backHeader("reloj", "Reloj")}
                <div class="cfg-section-title">Duraciones predeterminadas</div>
                <div class="stg-field-row">
                    <div class="stg-field"><label class="stg-label" for="stg-rl-pomo">Trabajo (min)</label><input type="number" class="ui-inp stg-input" id="stg-rl-pomo" value="${cfg.pomodoro_duration}" min="1" max="90"></div>
                    <div class="stg-field"><label class="stg-label" for="stg-rl-short">Descanso corto (min)</label><input type="number" class="ui-inp stg-input" id="stg-rl-short" value="${cfg.short_break}" min="1" max="30"></div>
                    <div class="stg-field"><label class="stg-label" for="stg-rl-long">Descanso largo (min)</label><input type="number" class="ui-inp stg-input" id="stg-rl-long" value="${cfg.long_break}" min="1" max="60"></div>
                </div>
                <div class="stg-field-row">
                    <div class="stg-field"><label class="stg-label" for="stg-rl-interval">Sesiones hasta desc. largo</label><input type="number" class="ui-inp stg-input" id="stg-rl-interval" value="${cfg.long_break_interval}" min="1" max="12"></div>
                    <div class="stg-field"><label class="stg-label" for="stg-rl-timer">Temporizador (min)</label><input type="number" class="ui-inp stg-input" id="stg-rl-timer" value="${cfg.timer_minutes}" min="1" max="999"></div>
                </div>
                <div class="cfg-section-title" style="margin-top:18px;">Notificaciones</div>
                <label class="stg-check">
                    <input type="checkbox" id="stg-rl-notif" ${cfg.notifications !== false ? "checked" : ""}>
                    <span>Avisar con una notificación de escritorio al terminar una fase del pomodoro o el temporizador</span>
                </label>
                <div class="cfg-section-title" style="margin-top:18px;">Ciudad para el clima</div>
                <div class="stg-field">
                    <label class="stg-label">Buscar ciudad</label>
                    <div class="stg-row">
                        <input type="text" class="ui-inp stg-input" id="stg-rl-city-search" placeholder="ej: Bogotá, Madrid, Tokio…" autocomplete="off">
                        <button type="button" class="ui-btn sm stg-btn" id="stg-rl-city-btn">Buscar</button>
                    </div>
                    <div id="stg-rl-city-results"></div>
                </div>
                <div class="stg-field">
                    <label class="stg-label" for="stg-rl-city-name">Ciudad actual</label>
                    <input type="text" class="ui-inp stg-input" id="stg-rl-city-name" value="${escAttr(cfg.weather_city_name)}" readonly>
                    <input type="hidden" id="stg-rl-city-lat" value="${cfg.weather_lat}">
                    <input type="hidden" id="stg-rl-city-lon" value="${cfg.weather_lon}">
                </div>
                <div class="stg-footer">
                    <button type="button" class="ui-btn pri stg-save-btn" id="stg-rl-save">Guardar</button>
                    <button type="button" class="ui-btn sm stg-btn" id="stg-rl-reset" title="También borra los sonidos de alarma elegidos">Restablecer</button>
                    <span class="stg-save-msg" id="stg-rl-msg"></span>
                </div>
            </div>`;
        wireBack();
        wireHeaderIcon("reloj");

        document.getElementById("stg-rl-city-btn").onclick = async () => {
            const q = document.getElementById("stg-rl-city-search").value.trim();
            const results = document.getElementById("stg-rl-city-results");
            if (!q) return;
            results.innerHTML = `<div class="stg-loading">Buscando…</div>`;
            try {
                const res = await fetch(`https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(q)}&count=6&language=es`);
                const data = await res.json();
                const items = data.results || [];
                if (!items.length) { results.innerHTML = `<div class="stg-empty">Sin resultados</div>`; return; }
                results.innerHTML = items.map((it, i) =>
                    `<div class="stg-city-opt" data-i="${i}">${window.AtelierUI.esc([it.name, it.admin1, it.country].filter(Boolean).join(", "))}</div>`
                ).join("");
                results.querySelectorAll(".stg-city-opt").forEach(opt => {
                    opt.onclick = () => {
                        const it = items[+opt.dataset.i];
                        document.getElementById("stg-rl-city-name").value = `${it.name}${it.admin1 ? ", " + it.admin1 : ""}, ${it.country}`;
                        document.getElementById("stg-rl-city-lat").value = it.latitude;
                        document.getElementById("stg-rl-city-lon").value = it.longitude;
                        results.innerHTML = "";
                        document.getElementById("stg-rl-city-search").value = "";
                    };
                });
            } catch (e) { results.innerHTML = `<div class="stg-empty">Error buscando ciudad</div>`; }
        };

        document.getElementById("stg-rl-save").onclick = async () => {
            const merged = await loadJson("Reloj/pomodoro_config.json", cfg); // preserva alarm_work/break/timer ya guardados
            const data = {
                ...merged,
                pomodoro_duration:   parseInt(document.getElementById("stg-rl-pomo").value) || 25,
                short_break:         parseInt(document.getElementById("stg-rl-short").value) || 5,
                long_break:          parseInt(document.getElementById("stg-rl-long").value) || 15,
                long_break_interval: parseInt(document.getElementById("stg-rl-interval").value) || 4,
                timer_minutes:       parseInt(document.getElementById("stg-rl-timer").value) || 10,
                weather_city_name:   document.getElementById("stg-rl-city-name").value.trim() || "Medellín, Colombia",
                weather_lat:         parseFloat(document.getElementById("stg-rl-city-lat").value) || 6.2518,
                weather_lon:         parseFloat(document.getElementById("stg-rl-city-lon").value) || -75.5636,
                notifications:       document.getElementById("stg-rl-notif").checked,
            };
            const msg = document.getElementById("stg-rl-msg");
            try { await saveJson("Reloj/pomodoro_config.json", data); flashMsg(msg, true); }
            catch (e) { flashMsg(msg, false); }
        };
        wireResetButton("stg-rl-reset", "stg-rl-msg", "Reloj/pomodoro_config.json", {
            pomodoro_duration: 25, short_break: 5, long_break: 15, long_break_interval: 4, timer_minutes: 10,
            weather_city_name: "Medellín, Colombia", weather_lat: 6.2518, weather_lon: -75.5636,
            notifications: true, alarm_work: null, alarm_break: null, alarm_timer: null,
        }, renderRelojView);
    }

    // ── Generador de Escenas ──
    function escTextarea(s) { return (s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"); }

    // Vocabulario personalizado: una categoría por bloque, una
    // palabra/frase por línea (o separadas por coma). Se mezcla con el
    // vocabulario que ya viene incluido en engine.js, no lo reemplaza.
    const VOCAB_CATS = [
        ["modificadores",   "Modificadores (adjetivos del lugar)"],
        ["lugares",         "Lugares adicionales"],
        ["atmosferas",      "Atmósferas"],
        ["complementos",    "Complementos"],
        ["paletas",         "Paletas de color"],
        ["hora_dia",        "Hora del día"],
        ["enfoque",         "Enfoque de cámara"],
        ["iluminacion",     "Iluminación"],
        ["prop_destacado",  "Prop destacado"],
        ["estado_clima",    "Estado del clima"],
    ];

    async function renderSceneView() {
        _area.innerHTML = `<div class="stg-subview">${backHeader("scene", "Generador de Escenas")}<div class="stg-loading">Cargando…</div></div>`;
        const cfg = await loadJson("GeneradorEscenas/config.json", {
            default_count: 5, default_density: 0.7,
            suggestions: { paleta:true, hora:true, enfoque:true, iluminacion:false, prop:false, clima:false, estiloVisual:false },
            custom_vocab: {},
        });
        const sug = cfg.suggestions || {};
        const vocab = cfg.custom_vocab || {};
        const SUG_LABELS = [
            ["paleta","palette","Paleta de color"], ["hora","clock","Hora del día"], ["enfoque","camera","Enfoque de cámara"],
            ["iluminacion","bulb","Iluminación"], ["prop","box","Prop destacado"], ["clima","rain","Estado del clima"],
            ["estiloVisual","dice","Estilo visual (aleatorio)"],
        ];
        _area.innerHTML = `
            <div class="stg-subview">
                ${backHeader("scene", "Generador de Escenas")}
                <div class="stg-field-row">
                    <div class="stg-field"><label class="stg-label" for="stg-sc-count">Cantidad predeterminada</label><input type="number" class="ui-inp stg-input" id="stg-sc-count" value="${cfg.default_count}" min="1" max="20"></div>
                    <div class="stg-field"><label class="stg-label" for="stg-sc-density">Densidad predeterminada (${cfg.default_density})</label><input type="range" id="stg-sc-density" min="0" max="1" step="0.1" value="${cfg.default_density}"></div>
                </div>
                <div class="cfg-section-title" style="margin-top:14px;">Sugerencias activas por defecto</div>
                <div class="stg-checks">
                    ${SUG_LABELS.map(([k,i,l]) => `<label class="stg-check"><input type="checkbox" id="stg-sc-${k}" ${sug[k]?"checked":""}><span>${AtelierIcons.svg(i, "in")} ${l}</span></label>`).join("")}
                </div>
                <div class="cfg-section-title" style="margin-top:14px;">Vocabulario personalizado (opcional)</div>
                <div class="stg-vocab-hint">Una palabra o frase por línea (o separadas por coma): se mezclan con las que ya vienen incluidas, no las reemplazan.</div>
                <div class="stg-vocab-grid">
                    ${VOCAB_CATS.map(([key,label]) => `
                        <div class="stg-field">
                            <label class="stg-label" for="stg-sc-vocab-${key}">${label}</label>
                            <textarea class="ui-inp stg-input stg-vocab-ta" id="stg-sc-vocab-${key}" rows="2">${escTextarea((vocab[key]||[]).join("\n"))}</textarea>
                        </div>
                    `).join("")}
                </div>
                <div class="stg-footer">
                    <button type="button" class="ui-btn pri stg-save-btn" id="stg-sc-save">Guardar</button>
                    <button type="button" class="ui-btn sm stg-btn" id="stg-sc-reset" title="También borra el vocabulario personalizado que hayas agregado">Restablecer</button>
                    <span class="stg-save-msg" id="stg-sc-msg"></span>
                </div>
            </div>`;
        wireBack();
        wireHeaderIcon("scene");
        document.getElementById("stg-sc-save").onclick = async () => {
            // Fusionar con lo ya guardado en vez de sobreescribir el archivo entero.
            const merged = await loadJson("GeneradorEscenas/config.json", cfg);
            const custom_vocab = {};
            VOCAB_CATS.forEach(([key]) => {
                const raw = document.getElementById(`stg-sc-vocab-${key}`).value;
                const words = raw.split(/[\n,]/).map(s => s.trim()).filter(Boolean);
                if (words.length) custom_vocab[key] = words;
            });
            const data = {
                ...merged,
                default_count: parseInt(document.getElementById("stg-sc-count").value) || 5,
                default_density: parseFloat(document.getElementById("stg-sc-density").value) || 0.7,
                suggestions: Object.fromEntries(SUG_LABELS.map(([k]) => [k, document.getElementById(`stg-sc-${k}`).checked])),
                custom_vocab,
            };
            const msg = document.getElementById("stg-sc-msg");
            try { await saveJson("GeneradorEscenas/config.json", data); flashMsg(msg, true); }
            catch (e) { flashMsg(msg, false); }
        };
        wireResetButton("stg-sc-reset", "stg-sc-msg", "GeneradorEscenas/config.json", {
            default_count: 5, default_density: 0.7,
            suggestions: { paleta:true, hora:true, enfoque:true, iluminacion:false, prop:false, clima:false, estiloVisual:false },
            custom_vocab: {},
        }, renderSceneView);
    }

    const STORYBOARD_SHORTCUTS_DEFAULT = {
        "brush-soft": "b", "brush-hard": "h", smudge: "m", eraser: "e",
        bucket: "g", lasso: "l", rect: "r", ellipse: "o", line: "v",
        select: "s", wand: "w", move: "x", gradient: "d", text: "t",
    };
    const STORYBOARD_SHORTCUTS_LABELS = [
        ["brush-soft", "Pincel suave"], ["brush-hard", "Pincel duro"], ["smudge", "Mezclar"], ["eraser", "Goma"],
        ["bucket", "Relleno"], ["lasso", "Lazo"], ["rect", "Rectángulo"], ["ellipse", "Elipse"], ["line", "Línea"],
        ["select", "Selección"], ["wand", "Varita mágica"], ["move", "Mover"], ["gradient", "Degradado"], ["text", "Texto"],
    ];

    // ── Generador de GDD ──
    async function renderGddView() {
        _area.innerHTML = `<div class="stg-subview">${backHeader("gdd", "Preproducción")}<div class="stg-loading">Cargando…</div></div>`;
        const cfg = await loadJson("GeneradorGDD/config.json", {
            default_author: "", default_format: "notion", save_folder: "",
            storyboard_shortcuts: STORYBOARD_SHORTCUTS_DEFAULT,
        });
        const shortcuts = { ...STORYBOARD_SHORTCUTS_DEFAULT, ...(cfg.storyboard_shortcuts || {}) };
        const FORMATOS = [["notion","Notion"], ["obsidian","Obsidian"], ["txt","Texto plano"]];
        _area.innerHTML = `
            <div class="stg-subview">
                ${backHeader("gdd", "Preproducción")}
                <div class="stg-field">
                    <label class="stg-label">Autor predeterminado</label>
                    <input type="text" class="ui-inp stg-input" id="stg-gdd-author" value="${escAttr(cfg.default_author)}" placeholder="Tu nombre">
                </div>
                <div class="stg-field">
                    <label class="stg-label">Formato predeterminado</label>
                    <select class="stg-select" id="stg-gdd-format">
                        ${FORMATOS.map(([v,l]) => `<option value="${v}" ${v===cfg.default_format?"selected":""}>${l}</option>`).join("")}
                    </select>
                </div>
                <div class="stg-field">
                    <label class="stg-label">Carpeta donde guardar los GDDs (vacío = la de siempre, dentro de la herramienta)</label>
                    <div class="stg-row">
                        <input type="text" class="ui-inp stg-input" id="stg-gdd-folder" value="${escAttr(cfg.save_folder)}" placeholder="C:\\Users\\...\\Documents\\GDDs">
                        <button type="button" class="ui-btn sm stg-btn" id="stg-gdd-pick">Elegir</button>
                    </div>
                </div>
                <div class="cfg-section-title">Atajos de teclado del Storyboard</div>
                <div class="stg-field" style="font-size:.74rem;color:var(--text-muted);margin-top:-6px;">Una letra por herramienta -- Ctrl+Z (deshacer), Espacio (mover), Alt (gotero) y F (tamaño de pincel) no son configurables.</div>
                <div class="stg-shortcuts-grid">
                    ${STORYBOARD_SHORTCUTS_LABELS.map(([k, label]) => `
                        <div class="stg-shortcut-field">
                            <label class="stg-label">${label}</label>
                            <input type="text" maxlength="1" class="ui-inp stg-input stg-shortcut-input" aria-label="${label}" data-key="${k}" value="${escAttr(shortcuts[k] || "")}">
                        </div>`).join("")}
                </div>
                <div class="stg-footer">
                    <button type="button" class="ui-btn pri stg-save-btn" id="stg-gdd-save">Guardar</button>
                    <button type="button" class="ui-btn sm stg-btn" id="stg-gdd-reset">Restablecer</button>
                    <span class="stg-save-msg" id="stg-gdd-msg"></span>
                </div>
            </div>`;
        wireBack();
        wireHeaderIcon("gdd");
        document.querySelectorAll(".stg-shortcut-input").forEach(inp => {
            inp.oninput = () => { inp.value = inp.value.slice(-1).toLowerCase(); };
        });
        document.getElementById("stg-gdd-pick").onclick = async () => {
            const p = await pickFolder();
            if (p) document.getElementById("stg-gdd-folder").value = p;
        };
        document.getElementById("stg-gdd-save").onclick = async () => {
            const merged = await loadJson("GeneradorGDD/config.json", cfg);
            const newShortcuts = {};
            document.querySelectorAll(".stg-shortcut-input").forEach(inp => {
                newShortcuts[inp.dataset.key] = (inp.value || STORYBOARD_SHORTCUTS_DEFAULT[inp.dataset.key]).toLowerCase();
            });
            const data = {
                ...merged,
                default_author: document.getElementById("stg-gdd-author").value.trim(),
                default_format: document.getElementById("stg-gdd-format").value,
                save_folder: document.getElementById("stg-gdd-folder").value.trim(),
                storyboard_shortcuts: newShortcuts,
            };
            const msg = document.getElementById("stg-gdd-msg");
            try { await saveJson("GeneradorGDD/config.json", data); flashMsg(msg, true); }
            catch (e) { flashMsg(msg, false); }
        };
        wireResetButton("stg-gdd-reset", "stg-gdd-msg", "GeneradorGDD/config.json",
            { default_author: "", default_format: "notion", save_folder: "", storyboard_shortcuts: STORYBOARD_SHORTCUTS_DEFAULT }, renderGddView);
    }

    // ═══════════════════════════════════════════════════════
    //  RENDERER
    // ═══════════════════════════════════════════════════════
    registerRenderer("settings", {
        async render(tool, area) {
            const _out = document.getElementById('tool-output');
            if (_out) _out.style.display = "none";
            // Navegación fija a la izquierda y panel de contenido.
            area.style.cssText = "flex:1;min-height:0;overflow-y:hidden;overflow-x:auto;padding:0;display:flex;flex-direction:row;";
            await loadTools();
            _toolId = tool && tool.id;

            area.innerHTML = `
                <nav class="stg-nav" id="stg-nav">
                    <div class="stg-nav-title">Ajustes</div>
                    <input type="search" class="stg-nav-search" id="stg-nav-search" placeholder="Buscar ajuste…" aria-label="Buscar ajuste" autocomplete="off" spellcheck="false">
                    <div class="stg-nav-item stg-nav-item--overview active" data-nav="__overview" tabindex="0" role="button" data-kbd>
                        <span class="stg-nav-item-icon">${AtelierIcons.svg("gear")}</span>
                        <span class="stg-nav-item-label">General</span>
                    </div>
                    <div class="stg-nav-sep"></div>
                    ${SECTIONS.map(s => `
                        <div class="stg-nav-item" data-nav="${s.id}" tabindex="0" role="button" data-kbd>
                            <span class="stg-nav-item-icon">${sectionIconHtml(s.id)}</span>
                            <span class="stg-nav-item-label">${s.name}</span>
                            <span class="stg-nav-item-badge hidden" data-navbadge="${s.id}" title="Ya tienes esta sección personalizada"></span>
                        </div>`).join("")}
                    <div class="stg-nav-none hidden">Nada coincide con esa búsqueda</div>
                </nav>
                <div class="stg-content" id="stg-content"></div>`;

            const navSearch = document.getElementById("stg-nav-search");
            navSearch.oninput = () => filterNav(navSearch.value);
            navSearch.onkeydown = ev => {
                if (ev.key === "Enter") { const f = filterNav(navSearch.value); if (f) f.click(); }
                else if (ev.key === "Escape" && navSearch.value) { navSearch.value = ""; filterNav(""); ev.stopPropagation(); }
            };

            document.querySelectorAll("#stg-nav .stg-nav-item").forEach(el => {
                el.onclick = () => {
                    if (el.classList.contains("active")) return;
                    if (el.dataset.nav === "__overview") renderLanding();
                    else openSection(el.dataset.nav);
                };
            });
            refreshNav();

            _area = document.getElementById("stg-content");
            wireEscBack();
            // Restaura la sección donde estabas -- ver
            // LAST_SECTION_KEY junto a openSection().
            let restored = false;
            try {
                const lastSection = localStorage.getItem(LAST_SECTION_KEY);
                if (lastSection && lastSection !== "__overview" && SECTIONS.some(s => s.id === lastSection)) {
                    openSection(lastSection);
                    restored = true;
                }
            } catch (e) {}
            if (!restored) renderLanding();
        },
        onOutput() {},
        onDone() {}
    });
})();