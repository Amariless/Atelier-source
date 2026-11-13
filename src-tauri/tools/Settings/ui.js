// tools/Settings/ui.js
// Landing page + subvistas por herramienta. Cada herramienta configurable
// guarda su propio config.json dentro de su carpeta (tools/<Tool>/config.json),
// usando los comandos fs_* genéricos ya existentes (sin tocar Rust para esto).

(function() {
    // NUEVO (general #3): "convertFileSrc" no viene entre los parámetros
    // fijos que main.js inyecta a cada tool.js (ver invoke más abajo) --
    // cada archivo que lo necesita lo toma directo de window.__TAURI__,
    // mismo patrón que ya usa DescargarMusica/ui.js.
    const convertFileSrc = p => window.__TAURI__.core.convertFileSrc(p);
    // NUEVO: "Abrir con el sistema" es Windows o Linux según la
    // plataforma -- mismo criterio que ya usa Sistema/KdeConnect (ui.js)
    // para detectarla del lado del frontend (no hay un comando Tauri
    // dedicado solo para esto).
    function isWindows() { return /win/i.test(navigator.platform || navigator.userAgent || ""); }

    // ═══════════════════════════════════════════════════════
    //  TEMAS (idéntico a antes)
    // ═══════════════════════════════════════════════════════
    function applyTheme(id) {
        document.documentElement.setAttribute("data-theme", id);
        localStorage.setItem("atelier-theme", id);
        window.dispatchEvent(new StorageEvent("storage", {
            key: "atelier-theme", newValue: id
        }));
    }
    function loadSavedTheme() {
        return localStorage.getItem("atelier-theme") || (window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches ? "atelier-dark" : "atelier-light");
    }
    function getAllThemeIds() {
        const themes = new Set();
        try {
            for (const sheet of document.styleSheets) {
                try {
                    const rules = sheet.cssRules || sheet.rules;
                    if (!rules) continue;
                    for (const rule of rules) {
                        if (rule.type !== CSSRule.STYLE_RULE) continue;
                        const selector = rule.selectorText;
                        if (selector && selector.includes('[data-theme="')) {
                            const match = selector.match(/\[data-theme="([^"]+)"/);
                            if (match && match[1]) themes.add(match[1]);
                        }
                    }
                } catch (e) { /* ignorar CORS */ }
            }
        } catch (e) { console.error(e); }
        if (themes.size === 0) {
            const styleEl = document.getElementById('themes-style');
            if (styleEl && styleEl.textContent) {
                const regex = /\[data-theme="([^"]+)"\]/g;
                let m;
                while ((m = regex.exec(styleEl.textContent)) !== null) themes.add(m[1]);
            }
        }
        return Array.from(themes);
    }
    function groupThemes(themeIds) {
        const groups = new Map();
        for (const id of themeIds) {
            const lastDash = id.lastIndexOf('-');
            let base, variant;
            if (lastDash > 0 && lastDash < id.length - 1) {
                base = id.substring(0, lastDash);
                variant = id.substring(lastDash + 1);
            } else { base = id; variant = 'default'; }
            let displayVariant = variant;
            if (variant === 'default') displayVariant = 'Oscuro';
            else if (variant === 'light') displayVariant = 'Claro';
            else if (variant === 'dark') displayVariant = 'Oscuro';
            else if (variant === 'alt') displayVariant = 'Alternativo';
            else displayVariant = variant.charAt(0).toUpperCase() + variant.slice(1);
            if (!groups.has(base)) groups.set(base, { baseName: base, variants: [] });
            groups.get(base).variants.push({ id, name: displayVariant });
        }
        for (const group of groups.values()) {
            group.variants.sort((a,b) => {
                const order = { 'Claro': 1, 'Oscuro': 2, 'Alternativo': 3 };
                return (order[a.name]||99) - (order[b.name]||99);
            });
        }
        const arr = Array.from(groups.values());
        arr.sort((a, b) => (b.baseName === 'atelier') - (a.baseName === 'atelier'));
        return arr;
    }
    function getThemeColors(themeId) {
        const temp = document.createElement('div');
        temp.style.display = 'none';
        temp.setAttribute('data-theme', themeId);
        // El acento de los temas Atelier sigue a --tool (color de la herramienta abierta); la vista previa usa el acento propio del tema.
        temp.style.setProperty('--tool', '#ff6a4d');
        document.body.appendChild(temp);
        const computed = getComputedStyle(temp);
        const bgBase      = computed.getPropertyValue('--bg-base').trim()      || '#1a1a1a';
        const bgSurface   = computed.getPropertyValue('--bg-surface').trim()   || '#2a2a2a';
        const accent      = computed.getPropertyValue('--accent').trim()       || '#e0e0e0';
        const textPrimary = computed.getPropertyValue('--text-primary').trim()|| '#ffffff';
        const border       = computed.getPropertyValue('--border').trim()      || '#333333';
        document.body.removeChild(temp);
        return { bgBase, bgSurface, accent, textPrimary, border };
    }
    function formatBaseName(base) {
        return base.split('-').map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ')
            .replace(/Oscur O/g, 'Oscuro').replace(/Y2k/, 'Y2K').replace(/Onebit/, '1-Bit');
    }

    // ═══════════════════════════════════════════════════════
    //  APARIENCIA -- tamaño de la interfaz y color de acento
    //  (mismo patrón que applyTheme: guarda en localStorage + un
    //  StorageEvent sintético, porque el evento "storage" nativo del
    //  navegador NO se dispara en la MISMA ventana que hizo el cambio --
    //  main.js lo escucha para mantenerse al día en vivo sin recargar.
    //  document.documentElement aquí es el <html> real de TODA la app --
    //  Configuración corre en el mismo documento que el resto, no en un
    //  iframe -- así que tocarlo de aquí ya alcanza para que se vea al
    //  toque en cualquier herramienta, sin esperar a nada más.)
    // ═══════════════════════════════════════════════════════
    const UI_SCALE_KEY = "atelier-ui-scale";
    function applyUiScale(pct) {
        localStorage.setItem(UI_SCALE_KEY, String(pct));
        document.documentElement.style.zoom = pct + "%";
        window.dispatchEvent(new StorageEvent("storage", { key: UI_SCALE_KEY, newValue: String(pct) }));
    }
    function loadSavedUiScale() {
        return localStorage.getItem(UI_SCALE_KEY) || "100";
    }

    const ACCENT_KEY = "atelier-accent-override";
    function applyAccentOverride(color) {
        if (color) {
            localStorage.setItem(ACCENT_KEY, color);
            document.documentElement.style.setProperty("--accent", color);
            document.documentElement.style.setProperty("--theme-accent", color);
        } else {
            localStorage.removeItem(ACCENT_KEY);
            document.documentElement.style.removeProperty("--accent");
            document.documentElement.style.removeProperty("--theme-accent");
        }
        window.dispatchEvent(new StorageEvent("storage", { key: ACCENT_KEY, newValue: color || "" }));
    }
    function loadSavedAccentOverride() {
        return localStorage.getItem(ACCENT_KEY) || "";
    }

    // NUEVO (Apariencia): posición del panel lateral -- mismo patrón que
    // ACCENT_KEY/UI_SCALE_KEY de arriba (localStorage + StorageEvent
    // manual para que main.js, que corre en el mismo documento, se entere
    // sin tener que recargar nada). El trabajo visual real (incluida la
    // reconversión en pestañas horizontales para arriba/abajo) vive en
    // styles.css, ver [data-sidebar-pos=...].
    const MOTION_KEY = "atelier-motion";
    function applyMotion(v) {
        try { localStorage.setItem(MOTION_KEY, v); } catch (e) {}
        window.dispatchEvent(new StorageEvent("storage", { key: MOTION_KEY, newValue: v }));
    }
    const SIDEBAR_POS_KEY = "atelier-sidebar-pos";
    function applySidebarPosition(pos) {
        localStorage.setItem(SIDEBAR_POS_KEY, pos);
        const app = document.getElementById("app");
        if (app) app.setAttribute("data-sidebar-pos", pos);
        window.dispatchEvent(new StorageEvent("storage", { key: SIDEBAR_POS_KEY, newValue: pos }));
    }
    function loadSavedSidebarPosition() {
        return localStorage.getItem(SIDEBAR_POS_KEY) || "left";
    }

    // NUEVO: control numérico estilo Blender -- una caja que a la vez es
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
            // NUEVO: sin esto, Escape aquí también burbujeaba hasta el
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
        el.textContent = ok ? "✓ Guardado" : "✗ Error";
        el.className = "stg-save-msg " + (ok ? "ok" : "err");
        setTimeout(() => { el.textContent = ""; }, 2500);
    }

    // NUEVO: botón "Restablecer" por sección: vuelve el config.json de esa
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

    // ═══════════════════════════════════════════════════════
    //  CLAVES DE API (igual que antes, reutilizado dentro de Metadata)
    // ═══════════════════════════════════════════════════════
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
            <div class="cfg-section-title" style="margin: 28px 0 6px;">🔑 Claves de API</div>
            <div class="apikeys-desc">
                Opcional. Algunas herramientas pueden completar más información (portadas, letras,
                género) si les das tu propia llave gratuita de estos servicios. Sin llave, esas
                herramientas simplemente usan menos fuentes. (Deezer ya funciona sin llave.)
            </div>
            <div class="apikeys-fixed" id="apikeys-fixed"></div>
            <div class="apikeys-custom" id="apikeys-custom"></div>
            <button type="button" class="apikeys-add-btn" id="apikeys-add">+ Agregar otra API</button>
            <div class="apikeys-footer">
                <button type="button" class="apikeys-save-btn" id="apikeys-save">Guardar llaves</button>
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
                <input type="password" class="apikeys-input" data-key="${api.key}"
                       placeholder="Sin configurar" value="${escAttr(stored[api.key])}" autocomplete="off">
                <button type="button" class="apikeys-link-btn" data-url="${api.url}">🔗 Conseguir llave</button>`;
            fixedWrap.appendChild(row);
        });

        const customWrap = mount.querySelector("#apikeys-custom");
        function addCustomRow(name, value) {
            const row = document.createElement("div");
            row.className = "apikeys-row apikeys-row--custom";
            row.innerHTML = `
                <input type="text" class="apikeys-custom-name" placeholder="Nombre (ej: OpenWeather)" value="${escAttr(name)}">
                <input type="password" class="apikeys-input" placeholder="Llave" value="${escAttr(value)}" autocomplete="off">
                <button type="button" class="apikeys-remove-btn" title="Quitar">✕</button>`;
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
        { id: "temas",       icon: "🎨", name: "Temas",               desc: "Colores de la interfaz" },
        { id: "apariencia",  icon: "🖼️", name: "Apariencia",          desc: "Íconos de cada herramienta y otros ajustes visuales" },
        { id: "barra",       icon: "📊", name: "Barra inferior",      desc: "Qué widgets muestra la barra de abajo, su orden y su densidad" },
        { id: "downloader", icon: "🎵", name: "Audio Downloader",    desc: "Carpeta de descarga y calidad predeterminada" },
        { id: "metadata",   icon: "🏷️", name: "Metadata Editor",     desc: "Carpeta predeterminada y claves de API" },
        { id: "reloj",      icon: "⏱️", name: "Reloj",               desc: "Duraciones predeterminadas y ciudad del clima" },
        { id: "scene",      icon: "🎬", name: "Generador de Escenas",desc: "Cantidad, densidad y sugerencias predeterminadas" },
        { id: "gdd",        icon: "📋", name: "Preproducción",       desc: "Autor, formato y carpeta de guardado predeterminados" },
    ];

    // Palabras que NO están en el nombre pero con las que la gente buscaría
    // cada sección: la búsqueda del riel las usa además del nombre y la descripción.
    const SECTION_KEYWORDS = {
        __overview:  "general cerrar ventana bandeja tray segundo plano arranque iniciar inicio automatico sesion desarrollo carpeta",
        temas:       "tema colores oscuro claro paleta modo familia catppuccin nord gruvbox dracula solarized rose pine tokyo",
        apariencia:  "escala zoom tamano acento iconos posicion panel interfaz animaciones",
        barra:       "widgets cpu ram reloj orden densidad estado inferior",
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
            const hay = _fold(`${sec ? sec.name + " " + sec.desc : "General"} ${SECTION_KEYWORDS[id] || ""}`);
            const ok = !qn || qn.split(/\s+/).every(w => hay.includes(w));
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
    let _onLanding = true;   // NUEVO: ver wireEscBack más abajo
    let _toolId = null;

    // NUEVO: Escape navega hacia atrás -- de una subvista (Apariencia, un
    // panel de una herramienta puntual, etc.) vuelve a la lista de
    // secciones, igual que tocar "← Volver". No hace nada si ya estás en la
    // lista (nada de qué "volver"), y no hace nada si Settings no es la
    // herramienta activa en este momento (el listener queda wireado una
    // sola vez a nivel documento, así que tiene que autodescartarse cuando
    // el usuario está en otra herramienta). Wireado una sola vez (guardia
    // `_escWired`) porque render() se vuelve a llamar cada vez que se abre
    // esta herramienta -- sin la guardia se apilaría un listener nuevo por
    // cada apertura.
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

    // NUEVO (general #3, ronda nueva): usar el ícono propio (si el usuario
    // le puso uno desde Apariencia) en vez del emoji fijo, tanto en la
    // grilla de secciones como en el encabezado "← Volver" de cada una.
    // Cada sección con un config.json real (ver SECTION_CONFIG_PATH más
    // abajo) tiene una herramienta de tools/ detrás -- "temas" y
    // "apariencia" son construcciones propias de Configuración sin ninguna
    // carpeta de herramienta real, así que esas dos siempre muestran su
    // emoji de toda la vida.
    const SECTION_TOOL_ID = {
        downloader: "DescargarMusica",
        metadata:   "MusicMetadataUpdater",
        reloj:      "Reloj",
        scene:      "GeneradorEscenas",
        gdd:        "GeneradorGDD",
    };
    let _iconOverrides = {};
    async function loadIconOverrides() {
        try { _iconOverrides = await invoke("get_tool_icon_overrides") || {}; }
        catch (e) { _iconOverrides = {}; }
    }
    function sectionIconHtml(sectionId, emoji) {
        const toolId = SECTION_TOOL_ID[sectionId];
        const custom = toolId && _iconOverrides[toolId];
        if (custom) return `<img class="stg-icon-img" src="${escAttr(convertFileSrc(custom))}" alt="">`;
        return emoji;
    }

    // NUEVO: indicador de "personalizado": si el config.json de esa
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
            const saved = localStorage.getItem("atelier-theme");
            return !!saved && saved !== "industrial";
        }
        if (sectionId === "apariencia") {
            try {
                const overrides = await invoke("get_tool_icon_overrides");
                return !!overrides && Object.keys(overrides).length > 0;
            } catch (e) { return false; }
        }
        const rel = SECTION_CONFIG_PATH[sectionId];
        if (!rel) return false;
        try {
            const dir = await toolsDir();
            return await invoke("fs_exists", { path: `${dir}/${rel}` });
        } catch (e) { return false; }
    }

    // NUEVO (rework visual -- panel de navegación persistente tipo
    // "Configuración" de una app de escritorio real): marca cuál ítem del
    // riel de la izquierda está activo -- "__overview" es el resumen
    // (antes la única "landing"), cualquier otro id es una sección real.
    function selectNavItem(id) {
        document.querySelectorAll("#stg-nav .stg-nav-item").forEach(el => {
            el.classList.toggle("active", el.dataset.nav === id);
        });
    }

    // NUEVO (pedido del usuario -- "saca el resumen, el panel de la
    // izquierda ya cubre la navegación -- pon ajustes generales de la app
    // en su lugar"): esto ERA una grilla de tarjetas, una por sección, que
    // no hacía nada que el propio riel de navegación no hiciera ya (y
    // encima duplicado -- dos formas de llegar a lo mismo). En su lugar,
    // el primer ítem del riel ahora es "General": los ajustes que son de
    // TODA la app (no de una herramienta puntual) -- cerrar ventana,
    // arranque automático, carpeta de desarrollo. Estos tres vivían antes
    // mezclados adentro de "Apariencia" (que ahora quedó solo con lo
    // visual: escala, acento, posición del panel, íconos de herramientas).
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
        let curAutostartSync = false, curAutostartKde = false;
        try { curAutostart = await invoke("get_autostart_enabled"); } catch (e) {}
        try { curStartupMode = await invoke("get_startup_mode_cmd"); } catch (e) {}
        try { [curAutostartSync, curAutostartKde] = await invoke("get_autostart_extras"); } catch (e) {}

        _area.innerHTML = `
            <div class="stg-subview">
                <div class="stg-subview-header"><span class="stg-subview-title">⚙️ General</span></div>

                <div class="cfg-section-title">Ventana</div>
                <div class="stg-field-row">
                    <div class="stg-field">
                        <label class="stg-label">Al cerrar la ventana</label>
                        <select class="stg-select" id="stg-gen-close-mode">
                            <option value="auto" ${curCloseMode === "auto" ? "selected" : ""}>Cerrar normal</option>
                            <option value="always_background" ${curCloseMode === "always_background" ? "selected" : ""}>Minimizar a la bandeja</option>
                        </select>
                        <span class="stg-vocab-hint">Con "Cerrar normal", si Sync, KDE Connect o un pomodoro siguen activos, igual minimiza a la bandeja en vez de cerrar del todo.</span>
                    </div>
                </div>

                <div class="cfg-section-title" style="margin-top:18px;">Sesión</div>
                <div class="stg-field-row">
                    <div class="stg-field">
                        <label class="stg-check">
                            <input type="checkbox" id="stg-gen-restore" ${localStorage.getItem("atelier-restore-session") !== "0" ? "checked" : ""}>
                            <span>Reabrir las herramientas que estaban abiertas al iniciar Atelier</span>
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
                        <div class="stg-row" id="stg-gen-autostart-extras-wrap" style="margin-top:8px;gap:16px;${curAutostart ? "" : "display:none;"}">
                            <label class="stg-check">
                                <input type="checkbox" id="stg-gen-autostart-sync" ${curAutostartSync ? "checked" : ""}>
                                <span>Iniciar Sync también</span>
                            </label>
                            <label class="stg-check">
                                <input type="checkbox" id="stg-gen-autostart-kde" ${curAutostartKde ? "checked" : ""}>
                                <span>Iniciar KDE Connect también</span>
                            </label>
                        </div>
                        <span class="stg-vocab-hint">Con esas dos tildadas, Sync y/o KDE Connect quedan corriendo apenas prende el dispositivo, sin que tengas que abrir esas herramientas a mano.</span>
                    </div>
                </div>

                ${/linux/i.test(navigator.platform || "") ? `
                <div class="cfg-section-title" style="margin-top:18px;">Gráficos (Linux)</div>
                <div class="stg-field-row">
                    <div class="stg-field">
                        <select class="stg-select" id="stg-gen-graphics">
                            <option value="auto" ${curGraphics === "auto" ? "selected" : ""}>Automático (recomendado)</option>
                            <option value="safe" ${curGraphics === "safe" ? "selected" : ""}>Compatible -- sin aceleración, por si la ventana se cierra sola o se ve rota</option>
                            <option value="default" ${curGraphics === "default" ? "selected" : ""}>Acelerado siempre</option>
                        </select>
                        <span class="stg-vocab-hint">Automático solo desactiva la aceleración con el driver NVIDIA propietario. El cambio se aplica al volver a abrir Atelier.</span>
                    </div>
                </div>` : ""}

                <div class="cfg-section-title" style="margin-top:18px;">Acerca de</div>
                <div class="stg-field-row">
                    <div class="stg-field">
                        <span class="stg-vocab-hint" id="stg-about-version">Atelier</span>
                        <div class="stg-row" style="margin-top:8px;">
                            <button type="button" class="stg-btn" id="stg-about-update">Buscar actualizaciones</button>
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

        const gfx = document.getElementById("stg-gen-graphics");
        if (gfx) gfx.onchange = async function () {
            try { await invoke("set_graphics_mode", { mode: this.value }); }
            catch (e) { alert("No se pudo guardar: " + (e.message || e)); }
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
        function saveAutostartExtras() {
            const sync = document.getElementById("stg-gen-autostart-sync").checked;
            const kde = document.getElementById("stg-gen-autostart-kde").checked;
            invoke("set_autostart_extras", { sync, kde }).catch(e => alert("No se pudo guardar: " + (e.message || e)));
        }
        document.getElementById("stg-gen-autostart-sync").onchange = saveAutostartExtras;
        document.getElementById("stg-gen-autostart-kde").onchange = saveAutostartExtras;
    }

    // NUEVO: con el riel de navegación siempre visible a la izquierda, un
    // botón "← Volver" adentro del contenido es redundante (ninguna app de
    // configuración "de verdad" lo tiene cuando ya hay un nav persistente)
    // -- el encabezado de cada sección ahora es solo ícono + título.
    // wireBack() se deja como no-op seguro (ya no hay #stg-back en el DOM)
    // en vez de tocar cada una de las render*View que todavía la llaman.
    // FIX (pedido del usuario -- "quiero que la opción para cambiar cada
    // ícono aparezca en el menú de cada herramienta específica, no en una
    // general con todos los iconos, que esté a la izquierda del título"):
    // reemplaza la lista centralizada que vivía en Apariencia (ver más
    // abajo, "Íconos de herramientas" quitada de renderAparienciaView) --
    // el ícono que YA se mostraba aquí, a la izquierda del título de cada
    // herramienta, pasa a ser el botón para cambiarlo. Solo las 5
    // secciones que son de verdad una herramienta (ver SECTION_TOOL_ID)
    // quedan clickeables -- "Temas"/"Apariencia" no son herramientas, así
    // que su ícono se queda como decoración fija, igual que antes.
    function backHeader(sectionId, title) {
        const section = SECTIONS.find(s => s.id === sectionId);
        const icon = sectionIconHtml(sectionId, section ? section.icon : "");
        const toolId = SECTION_TOOL_ID[sectionId];
        const iconEl = toolId
            ? `<button type="button" class="stg-subview-icon-btn" id="stg-subview-icon-btn" title="Clic: cambiar el ícono. Clic derecho: volver al de siempre.">${icon}</button>`
            : `<span class="stg-subview-icon-static">${icon}</span>`;
        return `<div class="stg-subview-header">
            <span class="stg-subview-title">${iconEl} ${title}</span>
        </div>`;
    }
    // Wireado aparte (no en backHeader, que solo arma el string de HTML) --
    // llamar después de meter backHeader(sectionId, ...) en el DOM.
    function wireHeaderIcon(sectionId, title) {
        const toolId = SECTION_TOOL_ID[sectionId];
        const btn = document.getElementById("stg-subview-icon-btn");
        if (!toolId || !btn) return;
        btn.onclick = async () => {
            let paths = [];
            try { paths = await invoke("pick_paths", { folder: false, multiple: false, mode: "icon" }); } catch (e) { paths = []; }
            if (!paths || !paths.length) return;
            try {
                await invoke("set_tool_icon", { toolId, sourcePath: paths[0] });
                await loadIconOverrides();
                btn.innerHTML = sectionIconHtml(sectionId, (SECTIONS.find(s => s.id === sectionId) || {}).icon || "");
                if (window.AlejoRefreshToolIcons) window.AlejoRefreshToolIcons();
            } catch (e) { alert("No se pudo cambiar el ícono: " + (e.message || e)); }
        };
        btn.oncontextmenu = async (ev) => {
            ev.preventDefault();
            if (!confirm(`¿Quitar el ícono personalizado de ${title} y volver al de siempre?`)) return;
            try {
                await invoke("remove_tool_icon", { toolId });
                await loadIconOverrides();
                btn.innerHTML = sectionIconHtml(sectionId, (SECTIONS.find(s => s.id === sectionId) || {}).icon || "");
                if (window.AlejoRefreshToolIcons) window.AlejoRefreshToolIcons();
            } catch (e) { alert("No se pudo quitar el ícono: " + (e.message || e)); }
        };
    }
    function wireBack() {
        const b = document.getElementById("stg-back");
        if (b) b.onclick = () => renderLanding();
    }

    // NUEVO (pedido del usuario -- "que al volver a una herramienta me
    // ponga donde estaba"): Configuración tampoco es "persistente" -- cada
    // visita reconstruye todo de cero y volvía siempre al Resumen, sin
    // importar qué sección tenías abierta antes de irte a otra
    // herramienta.
    const LAST_SECTION_KEY = "alejo-settings-last-section";
    function openSection(id) {
        _onLanding = false;
        try { localStorage.setItem(LAST_SECTION_KEY, id); } catch (e) {}
        selectNavItem(id);
        if (id === "temas")       return renderTemasView();
        if (id === "apariencia")  return renderAparienciaView();
        if (id === "barra")       return renderBarraView();
        if (id === "downloader")  return renderDownloaderView();
        if (id === "metadata")    return renderMetadataView();
        if (id === "reloj")       return renderRelojView();
        if (id === "scene")       return renderSceneView();
        if (id === "gdd")         return renderGddView();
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
                    <button type="button" class="stg-btn" data-mv="-1" ${i === 0 ? "disabled" : ""} title="Subir">↑</button>
                    <button type="button" class="stg-btn" data-mv="1" ${i === cfg.order.length - 1 ? "disabled" : ""} title="Bajar">↓</button>
                </div>`).join("");
            _area.innerHTML = `
                <div class="stg-subview">
                    <div class="stg-subview-header"><span class="stg-subview-title">📊 Barra inferior</span></div>
                    <span class="stg-vocab-hint">Cada herramienta puede mostrar aquí su estado. Un widget se oculta solo dentro de la herramienta que ya lo muestra. También puedes ajustarla con el botón de la esquina de la propia barra.</span>

                    <div class="cfg-section-title" style="margin-top:14px;">Preajuste</div>
                    <div class="stg-row" style="gap:8px;flex-wrap:wrap;">
                        ${Object.entries(P).map(([k, p]) => `<button type="button" class="stg-btn${cfg.preset === k ? " stg-btn--on" : ""}" data-preset="${k}">${p.label}</button>`).join("")}
                    </div>

                    <div class="cfg-section-title" style="margin-top:18px;">Widgets</div>
                    <div>${rows}</div>

                    <div class="cfg-section-title" style="margin-top:18px;">Aspecto</div>
                    <div class="stg-row" style="gap:18px;flex-wrap:wrap;align-items:center;">
                        <label class="stg-check"><input type="checkbox" id="stg-bar-labels" ${cfg.labels ? "checked" : ""}><span>Mostrar etiquetas</span></label>
                        <label class="stg-check"><input type="checkbox" id="stg-bar-dense" ${cfg.dense ? "checked" : ""}><span>Densidad compacta</span></label>
                        <button type="button" class="stg-btn" id="stg-bar-reset">Restablecer</button>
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
        const allThemes = getAllThemeIds();
        const groups = groupThemes(allThemes);
        const currentTheme = loadSavedTheme();

        let groupsHtml = '';
        for (const group of groups) {
            const groupName = formatBaseName(group.baseName);
            const variants  = group.variants;
            const allColors = variants.map(v => getThemeColors(v.id));
            const tbColors  = allColors[0];
            const isAnyActive = variants.some(v => v.id === currentTheme);
            const n = variants.length;

            let interiorCols = '';
            for (let i = 0; i < n; i++) {
                const variant = variants[i];
                const c = allColors[i];
                const isLast = i === n - 1;
                const sepBorder = !isLast ? 'border-right:1px solid rgba(0,0,0,0.20);' : '';
                interiorCols += `
                    <div class="variant-column" data-theme-id="${variant.id}"
                         style="flex:1; min-width:0; cursor:pointer; ${sepBorder} display:flex; flex-direction:column; padding:5px; background:${c.bgBase}; box-sizing:border-box;">
                        <div style="display:flex; gap:3px; flex:1; align-items:stretch;">
                            <div style="width:28%; background:${c.bgSurface}; border-radius:2px; padding:3px; display:flex; flex-direction:column; justify-content:center; gap:2px;">
                                <div style="height:3px; background:${c.accent};"></div>
                                <div style="height:2px; background:${c.textPrimary}; opacity:0.4;"></div>
                                <div style="height:2px; background:${c.textPrimary}; opacity:0.25; width:70%;"></div>
                            </div>
                            <div style="flex:1; background:${c.bgBase}; border-radius:2px; padding:3px; display:flex; flex-direction:column; justify-content:center; gap:2px;">
                                <div style="height:3px; background:${c.accent}; width:50%;"></div>
                                <div style="height:2px; background:${c.textPrimary}; opacity:0.35; width:80%;"></div>
                                <div style="height:2px; background:${c.textPrimary}; opacity:0.2; width:60%;"></div>
                            </div>
                        </div>
                    </div>`;
            }

            let labelsRow = '';
            for (let i = 0; i < n; i++) {
                const variant = variants[i];
                const c = allColors[i];
                const isActive = variant.id === currentTheme;
                const isFirst = i === 0, isLast = i === n - 1;
                const br = isFirst && isLast ? '0 0 8px 8px' : isFirst ? '0 0 0 8px' : isLast ? '0 0 8px 0' : '0';
                labelsRow += `
                    <div data-theme-id="${variant.id}" style="flex:1; text-align:center; padding:4px 2px;
                            background:${c.bgSurface}; border-top:1px solid ${c.border};
                            border-radius:${br}; font-size:9px; font-weight:600; color:${c.textPrimary}; cursor:pointer;
                            ${isActive ? 'outline:2px solid var(--accent); outline-offset:-2px;' : ''}">
                        ${variant.name}
                    </div>`;
            }

            groupsHtml += `
                <div class="theme-group-card" data-group="${group.baseName}"
                     style="${isAnyActive ? 'box-shadow:0 0 0 2px var(--accent);' : ''}">
                    <div class="theme-group-name">${groupName}</div>
                    <div style="border:1px solid var(--border); border-radius:0 0 8px 8px; overflow:hidden;">
                        <div style="background:${tbColors.bgSurface}; padding:4px 6px;
                                    display:flex; justify-content:space-between; align-items:center;
                                    border-bottom:1px solid ${tbColors.border};">
                            <span style="color:${tbColors.textPrimary}; font-size:7px; font-weight:500; opacity:0.7;">atelier</span>
                            <div style="display:flex; gap:2px;">
                                <div style="width:5px; height:5px; background:${tbColors.accent}; opacity:0.6;"></div>
                                <div style="width:5px; height:5px; background:${tbColors.accent}; opacity:0.6;"></div>
                                <div style="width:5px; height:5px; background:${tbColors.accent}; opacity:0.6;"></div>
                            </div>
                        </div>
                        <div class="theme-variants-row" style="display:flex; height:56px;">${interiorCols}</div>
                        <div style="display:flex;">${labelsRow}</div>
                    </div>
                </div>`;
        }

        _area.innerHTML = `
            <div class="stg-subview">
                ${backHeader("temas", "Temas")}
                <div class="themes-groups-container">${groupsHtml || '<div class="stg-empty">No se encontraron temas.</div>'}</div>
                <div class="stg-footer" style="margin-top:14px;">
                    <button type="button" class="stg-btn" id="stg-th-reset">Restablecer al tema predeterminado</button>
                </div>
            </div>`;
        wireBack();
        document.getElementById("stg-th-reset").onclick = () => {
            if (!confirm('¿Volver al tema predeterminado ("Industrial")?')) return;
            applyTheme("industrial");
            renderTemasView();
        };

        const container = _area.querySelector('.themes-groups-container');
        if (container) {
            container.addEventListener('click', (e) => {
                const target = e.target.closest('[data-theme-id]');
                if (!target) return;
                const themeId = target.dataset.themeId;
                if (!themeId) return;
                applyTheme(themeId);
                const groupCard = target.closest('.theme-group-card');
                if (groupCard) {
                    groupCard.querySelectorAll('[data-theme-id]').forEach(el => {
                        el.style.outline = 'none'; el.style.outlineOffset = '';
                    });
                    groupCard.querySelectorAll(`[data-theme-id="${themeId}"]`).forEach(el => {
                        el.style.outline = '2px solid var(--accent)'; el.style.outlineOffset = '-2px';
                    });
                    container.querySelectorAll('.theme-group-card').forEach(card => { card.style.boxShadow = ''; });
                    groupCard.style.boxShadow = '0 0 0 2px var(--accent)';
                }
            });
        }
    }

    async function renderAparienciaView() {
        _area.innerHTML = `<div class="stg-subview">${backHeader("apariencia", "Apariencia")}<div class="stg-loading">Cargando…</div></div>`;
        const curScale = loadSavedUiScale();
        const curAccent = loadSavedAccentOverride();
        const curSidebarPos = loadSavedSidebarPosition();
        let curMotion = "auto";
        try { curMotion = localStorage.getItem("atelier-motion") || "auto"; } catch (e) {}
        const SIDEBAR_POS_LABELS = { left: "Izquierda", right: "Derecha", top: "Arriba", bottom: "Abajo" };
        _area.innerHTML = `
            <div class="stg-subview stg-subview-wide">
                ${backHeader("apariencia", "Apariencia")}

                <div class="cfg-section-title">Ajustes generales</div>
                <div class="stg-field-row">
                    <div class="stg-field">
                        <label class="stg-label">Tamaño de la interfaz</label>
                        <div class="stg-num-slider" id="stg-ap-scale-wrap">
                            <div class="stg-num-slider-fill"></div>
                            <input type="text" class="stg-num-slider-input" id="stg-ap-scale" inputmode="numeric" autocomplete="off">
                        </div>
                        <span class="stg-vocab-hint">Arrastra para cambiarlo, o haz clic para escribir el número -- escala toda la interfaz (íconos, botones, texto), no solo la letra.</span>
                    </div>
                    <div class="stg-field">
                        <label class="stg-label">Color de acento</label>
                        <div class="stg-row">
                            <input type="color" class="stg-color-inp" id="stg-ap-accent" value="${escAttr(curAccent || "#f0a500")}">
                            <button type="button" class="stg-btn" id="stg-ap-accent-reset" ${curAccent ? "" : "disabled"}>Restablecer acento</button>
                        </div>
                        <span class="stg-vocab-hint">Pisa el color de acento del tema activo, sin cambiar el resto de sus colores. Los colores base de cada tema siguen viviendo en "Temas".</span>
                    </div>
                </div>

                <div class="stg-field-row">
                    <div class="stg-field">
                        <label class="stg-label">Posición del panel lateral</label>
                        <div class="stg-row" id="stg-ap-sidebar-pos">
                            ${["left", "top", "bottom", "right"].map(pos => `
                                <button type="button" class="stg-btn stg-btn-toggle${pos === curSidebarPos ? " active" : ""}" data-pos="${pos}">${SIDEBAR_POS_LABELS[pos]}</button>
                            `).join("")}
                        </div>
                        <span class="stg-vocab-hint">Arriba o abajo, la lista de herramientas pasa a ser una tira de pestañas horizontal en vez de cajas apiladas.</span>
                    </div>
                </div>

                <div class="stg-field-row">
                    <div class="stg-field">
                        <label class="stg-label">Animaciones</label>
                        <div class="stg-row" id="stg-ap-motion">
                            ${[["auto", "Como el sistema"], ["reduce", "Reducidas"], ["full", "Completas"]].map(([v, l]) => `
                                <button type="button" class="stg-btn stg-btn-toggle${v === curMotion ? " active" : ""}" data-motion="${v}">${l}</button>
                            `).join("")}
                        </div>
                        <span class="stg-vocab-hint">"Reducidas" quita los recorridos y desplazamientos (útil en equipos lentos o si te marean). "Como el sistema" respeta la opción de accesibilidad de tu sistema operativo.</span>
                    </div>
                </div>

                <!-- NUEVO: "Al cerrar la ventana"/arranque automático/carpeta
                     de desarrollo se mudaron a General (primer ítem del
                     riel) -- no son ajustes "visuales", no pintaban aquí.
                     FIX (pedido del usuario -- "que la opción para cambiar
                     cada ícono aparezca en el menú de cada herramienta
                     específica, no en una general con todos los iconos"):
                     la lista de "Íconos de herramientas" que vivía aquí se
                     sacó -- ahora el ícono a la izquierda del título de
                     cada herramienta (ver backHeader/wireHeaderIcon) es el
                     que se clickea para cambiarlo. -->
            </div>`;
        wireBack();

        wireNumberSlider("stg-ap-scale-wrap", "stg-ap-scale", {
            min: 50, max: 200, step: 5, value: parseInt(curScale, 10) || 100, suffix: "%",
            onChange: applyUiScale,
        });
        document.getElementById("stg-ap-accent").oninput = function () {
            applyAccentOverride(this.value);
            document.getElementById("stg-ap-accent-reset").disabled = false;
        };
        document.getElementById("stg-ap-accent-reset").onclick = function () {
            applyAccentOverride(null);
            document.getElementById("stg-ap-accent").value = "#f0a500";
            this.disabled = true;
        };
        document.querySelectorAll("#stg-ap-motion [data-motion]").forEach(btn => {
            btn.onclick = () => {
                applyMotion(btn.dataset.motion);
                document.querySelectorAll("#stg-ap-motion [data-motion]").forEach(b => b.classList.toggle("active", b === btn));
            };
        });
        document.querySelectorAll("#stg-ap-sidebar-pos [data-pos]").forEach(btn => {
            btn.onclick = () => {
                applySidebarPosition(btn.dataset.pos);
                document.querySelectorAll("#stg-ap-sidebar-pos [data-pos]").forEach(b => b.classList.toggle("active", b === btn));
            };
        });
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
                        <input type="text" class="stg-input" id="stg-dl-folder" value="${escAttr(cfg.download_folder)}" placeholder="Predeterminada: carpeta Downloads del usuario">
                        <button type="button" class="stg-btn" id="stg-dl-pick">Elegir</button>
                    </div>
                </div>
                <div class="stg-field">
                    <label class="stg-label">Carpeta de música</label>
                    <div class="stg-row">
                        <input type="text" class="stg-input" id="stg-dl-music-folder" value="${escAttr(cfg.music_folder)}" placeholder="Predeterminada: carpeta Música del usuario">
                        <button type="button" class="stg-btn" id="stg-dl-music-pick">Elegir</button>
                    </div>
                    <span class="stg-vocab-hint">Adonde se manda una canción con "♪ Música" y adonde se revisa si una canción ya existe antes de descargarla de nuevo.</span>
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
                    <button type="button" class="stg-save-btn" id="stg-dl-save">Guardar</button>
                    <button type="button" class="stg-btn" id="stg-dl-reset">Restablecer</button>
                    <span class="stg-save-msg" id="stg-dl-msg"></span>
                </div>
            </div>`;
        wireBack();
        wireHeaderIcon("downloader", "Audio Downloader");
        document.getElementById("stg-dl-pick").onclick = async () => {
            const p = await pickFolder();
            if (p) document.getElementById("stg-dl-folder").value = p;
        };
        document.getElementById("stg-dl-music-pick").onclick = async () => {
            const p = await pickFolder();
            if (p) document.getElementById("stg-dl-music-folder").value = p;
        };
        document.getElementById("stg-dl-save").onclick = async () => {
            // FIX: antes esto sobreescribía TODO el config.json con solo
            // estos dos campos: si algo más llegara a guardarse ahí (o
            // si el archivo tenía campos de una versión anterior), se
            // perdía sin aviso. Se fusiona con lo que ya había guardado.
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

    // ── Metadata Editor ──
    // NUEVO: qué metadatos se buscan/actualizan automáticamente (uno puede
    // desactivar, por ejemplo, la letra si no le interesa) -- lo lee
    // metadata.rs (ver EnabledFields/read_enabled_fields) antes de cada
    // corrida de "Actualizar" y también lo consulta get_synced_lyrics
    // (lyrics_sync) antes de salir a buscar nada en línea.
    const ENABLED_FIELDS_DEFAULT = {
        album: true, year: true, genre: true, track: true,
        cover: true, lyrics: true, lyrics_sync: true,
    };
    const ENABLED_FIELDS_LABELS = [
        ["album", "Álbum"], ["year", "Año"], ["genre", "Género"], ["track", "N.º de pista"],
        ["cover", "Portada"], ["lyrics", "Letra"], ["lyrics_sync", "Letra sincronizada (reproductor)"],
    ];
    // NUEVO: metadatos extra que un mp3 puede llegar a guardar, aparte de
    // los de siempre -- apagados por defecto (son un universo grande y la
    // mayoría de la gente no los necesita). Por ahora esto solo GUARDA cuáles
    // te interesan; todavía no hay una fila propia para cada uno en la tabla
    // de Metadata Editor -- eso queda para cuando se pida esa vista.
    // FIX (pedido del usuario -- "hay algunos datos que no tienen nada que
    // ver, asegúrate que todos sean datos que se puedan conseguir online"):
    // se sacaron 3 que nunca tuvo sentido "buscar" en ningún lado --
    // "comentario" (¿comentario de quién? no es un dato objetivo de la
    // canción), "calificación" (la pone el propio usuario a mano, no algo
    // que exista en MusicBrainz/Discogs/etc.), y "codificado por" (un dato
    // técnico del RIPEO -- "LAME3.100", el nombre de quién lo subió a
    // internet -- no de la canción en sí, nada que buscar online tiene).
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
                        <input type="text" class="stg-input" id="stg-md-folder" value="${escAttr(cfg.default_folder)}" placeholder="No configurada -- usa la carpeta de Música del sistema">
                        <button type="button" class="stg-btn" id="stg-md-pick">Elegir</button>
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
                    <!-- FIX (pedido del usuario -- "haz el sistema para
                         añadir/eliminar metadata de manera más intuitiva y
                         visual, con un dropdown... título y artista siempre
                         al principio sin botón para quitarlos"): antes eran
                         dos bloques separados (7 checkboxes fijos + un
                         <select multiple>) -- ahora es UNA lista con
                         título/artista fijos primero (sin X -- existen solo
                         para que la lista nunca pueda quedar vacía) y el
                         resto de los campos activos con su X, más un
                         desplegable abajo para agregar cualquiera de los
                         que falten. Ver wireMetadataFieldsList. -->
                    <div class="stg-metafields-list" id="stg-md-fields-list"></div>
                    <div class="stg-metafields-add">
                        <select class="stg-select" id="stg-md-fields-add-select"></select>
                        <button type="button" class="stg-btn" id="stg-md-fields-add-btn">+ Agregar</button>
                    </div>
                    <p class="stg-hint">La X de cada metadato te pregunta si además de dejar de buscarlo, quieres borrarlo de las canciones que ya tienes guardadas en tu carpeta.</p>
                </div>
                <div class="stg-footer">
                    <button type="button" class="stg-save-btn" id="stg-md-save">Guardar</button>
                    <button type="button" class="stg-btn" id="stg-md-reset" title="Solo restablece carpeta/calidad/campos: no borra tus claves de API">Restablecer</button>
                    <span class="stg-save-msg" id="stg-md-msg"></span>
                </div>
                <div id="stg-apikeys-mount"></div>
            </div>`;
        wireBack();
        wireHeaderIcon("metadata", "Metadata Editor");

        // ── Lista unificada de metadatos activos (ver el FIX grande junto
        // al HTML de arriba) ─────────────────────────────────────────────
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
                    <button type="button" class="stg-metafield-x" data-key="${k}" title="Quitar">✕</button>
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
            // NUEVO: quitarlo de aquí SIEMPRE apaga la búsqueda/actualización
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
            // FIX: sobreescribía todo el archivo con solo default_folder,
            // borrando cualquier otro campo (como redownload_quality) que
            // ya estuviera guardado ahí.
            const merged = await loadJson("MusicMetadataUpdater/config.json", cfg);
            const data = {
                ...merged,
                default_folder: document.getElementById("stg-md-folder").value.trim() || "",
                redownload_quality: document.getElementById("stg-md-quality").value,
                enabled_fields: Object.fromEntries(CORE_KEYS.map(k => [k, !!activeCore[k]])),
                extra_fields: activeExtra,
            };
            const msg = document.getElementById("stg-md-msg");
            try { await saveJson("MusicMetadataUpdater/config.json", data); flashMsg(msg, true); }
            catch (e) { flashMsg(msg, false); }
        };
        wireResetButton("stg-md-reset", "stg-md-msg", "MusicMetadataUpdater/config.json",
            { default_folder: "", redownload_quality: "320", enabled_fields: ENABLED_FIELDS_DEFAULT, extra_fields: [] },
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
                    <div class="stg-field"><label class="stg-label">Trabajo (min)</label><input type="number" class="stg-input" id="stg-rl-pomo" value="${cfg.pomodoro_duration}" min="1" max="90"></div>
                    <div class="stg-field"><label class="stg-label">Descanso corto (min)</label><input type="number" class="stg-input" id="stg-rl-short" value="${cfg.short_break}" min="1" max="30"></div>
                    <div class="stg-field"><label class="stg-label">Descanso largo (min)</label><input type="number" class="stg-input" id="stg-rl-long" value="${cfg.long_break}" min="1" max="60"></div>
                </div>
                <div class="stg-field-row">
                    <div class="stg-field"><label class="stg-label">Sesiones hasta desc. largo</label><input type="number" class="stg-input" id="stg-rl-interval" value="${cfg.long_break_interval}" min="1" max="12"></div>
                    <div class="stg-field"><label class="stg-label">Temporizador (min)</label><input type="number" class="stg-input" id="stg-rl-timer" value="${cfg.timer_minutes}" min="1" max="999"></div>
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
                        <input type="text" class="stg-input" id="stg-rl-city-search" placeholder="ej: Bogotá, Madrid, Tokio…" autocomplete="off">
                        <button type="button" class="stg-btn" id="stg-rl-city-btn">Buscar</button>
                    </div>
                    <div id="stg-rl-city-results"></div>
                </div>
                <div class="stg-field">
                    <label class="stg-label">Ciudad actual</label>
                    <input type="text" class="stg-input" id="stg-rl-city-name" value="${escAttr(cfg.weather_city_name)}" readonly>
                    <input type="hidden" id="stg-rl-city-lat" value="${cfg.weather_lat}">
                    <input type="hidden" id="stg-rl-city-lon" value="${cfg.weather_lon}">
                </div>
                <div class="stg-footer">
                    <button type="button" class="stg-save-btn" id="stg-rl-save">Guardar</button>
                    <button type="button" class="stg-btn" id="stg-rl-reset" title="También borra los sonidos de alarma elegidos">Restablecer</button>
                    <span class="stg-save-msg" id="stg-rl-msg"></span>
                </div>
            </div>`;
        wireBack();
        wireHeaderIcon("reloj", "Reloj");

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
                    `<div class="stg-city-opt" data-i="${i}">${it.name}${it.admin1 ? ", " + it.admin1 : ""}, ${it.country}</div>`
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

    // NUEVO: vocabulario personalizado: una categoría por bloque, una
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
            ["paleta","🖌 Paleta de color"], ["hora","🕐 Hora del día"], ["enfoque","📷 Enfoque de cámara"],
            ["iluminacion","💡 Iluminación"], ["prop","📦 Prop destacado"], ["clima","🌧 Estado del clima"],
            ["estiloVisual","🎲 Estilo visual (aleatorio)"],
        ];
        _area.innerHTML = `
            <div class="stg-subview">
                ${backHeader("scene", "Generador de Escenas")}
                <div class="stg-field-row">
                    <div class="stg-field"><label class="stg-label">Cantidad predeterminada</label><input type="number" class="stg-input" id="stg-sc-count" value="${cfg.default_count}" min="1" max="20"></div>
                    <div class="stg-field"><label class="stg-label">Densidad predeterminada (${cfg.default_density})</label><input type="range" id="stg-sc-density" min="0" max="1" step="0.1" value="${cfg.default_density}"></div>
                </div>
                <div class="cfg-section-title" style="margin-top:14px;">Sugerencias activas por defecto</div>
                <div class="stg-checks">
                    ${SUG_LABELS.map(([k,l]) => `<label class="stg-check"><input type="checkbox" id="stg-sc-${k}" ${sug[k]?"checked":""}><span>${l}</span></label>`).join("")}
                </div>
                <div class="cfg-section-title" style="margin-top:14px;">Vocabulario personalizado (opcional)</div>
                <div class="stg-vocab-hint">Una palabra o frase por línea (o separadas por coma): se mezclan con las que ya vienen incluidas, no las reemplazan.</div>
                <div class="stg-vocab-grid">
                    ${VOCAB_CATS.map(([key,label]) => `
                        <div class="stg-field">
                            <label class="stg-label">${label}</label>
                            <textarea class="stg-input stg-vocab-ta" id="stg-sc-vocab-${key}" rows="2">${escTextarea((vocab[key]||[]).join("\n"))}</textarea>
                        </div>
                    `).join("")}
                </div>
                <div class="stg-footer">
                    <button type="button" class="stg-save-btn" id="stg-sc-save">Guardar</button>
                    <button type="button" class="stg-btn" id="stg-sc-reset" title="También borra el vocabulario personalizado que hayas agregado">Restablecer</button>
                    <span class="stg-save-msg" id="stg-sc-msg"></span>
                </div>
            </div>`;
        wireBack();
        wireHeaderIcon("scene", "Generador de Escenas");
        document.getElementById("stg-sc-save").onclick = async () => {
            // FIX (mismo patrón que downloader/metadata arriba): fusionar
            // con lo ya guardado en vez de sobreescribir el archivo entero.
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

    // NUEVO (pedido del usuario -- "añade los típicos atajos de teclado
    // para cada herramienta [del Storyboard], y permite configurarlas
    // desde config"): un atajo por herramienta de dibujo, una sola letra
    // cada uno -- se guardan en el mismo config.json de Documentos de
    // Diseño (storyboard.js los lee al montar).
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
                    <input type="text" class="stg-input" id="stg-gdd-author" value="${escAttr(cfg.default_author)}" placeholder="Tu nombre">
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
                        <input type="text" class="stg-input" id="stg-gdd-folder" value="${escAttr(cfg.save_folder)}" placeholder="C:\\Users\\...\\Documents\\GDDs">
                        <button type="button" class="stg-btn" id="stg-gdd-pick">Elegir</button>
                    </div>
                </div>
                <div class="cfg-section-title">Atajos de teclado del Storyboard</div>
                <div class="stg-field" style="font-size:.74rem;color:var(--text-muted);margin-top:-6px;">Una letra por herramienta -- Ctrl+Z (deshacer), Espacio (mover), Alt (gotero) y F (tamaño de pincel) no son configurables.</div>
                <div class="stg-shortcuts-grid">
                    ${STORYBOARD_SHORTCUTS_LABELS.map(([k, label]) => `
                        <div class="stg-shortcut-field">
                            <label class="stg-label">${label}</label>
                            <input type="text" maxlength="1" class="stg-input stg-shortcut-input" data-key="${k}" value="${escAttr(shortcuts[k] || "")}">
                        </div>`).join("")}
                </div>
                <div class="stg-footer">
                    <button type="button" class="stg-save-btn" id="stg-gdd-save">Guardar</button>
                    <button type="button" class="stg-btn" id="stg-gdd-reset">Restablecer</button>
                    <span class="stg-save-msg" id="stg-gdd-msg"></span>
                </div>
            </div>`;
        wireBack();
        wireHeaderIcon("gdd", "Preproducción");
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
            // NUEVO (rework visual -- ronda nueva): antes esto era una sola
            // columna que se reemplazaba entera por cada sección (landing
            // O subvista, nunca las dos a la vez). Ahora es un panel de
            // navegación fijo a la izquierda (como el de cualquier app de
            // escritorio "de verdad" -- Configuración de Windows, Ajustes
            // del Sistema de macOS, etc.) + un panel de contenido a la
            // derecha que es lo único que cambia -- _area pasa a apuntar a
            // ESE panel de contenido en vez de a toda el área, así que
            // ninguna de las render*View de abajo necesitó tocarse: siguen
            // haciendo _area.innerHTML = ... como siempre, solo que ahora
            // eso cae adentro del panel de contenido, no de la pantalla
            // entera.
            // FIX (bug reportado -- riel de navegación empujando el
            // contenido real a una fracción del espacio): "overflow:hidden"
            // a secas RECORTABA en silencio cualquier exceso horizontal en
            // vez de dejarlo accesible -- con .stg-content ahora protegido
            // por un min-width (ver style.css), una ventana genuinamente
            // angosta necesita poder hacer scroll horizontal en vez de que
            // ese contenido quede inalcanzable.
            // FIX (bug reportado varias veces -- "hay una barra rara que
            // empuja el contenido"/"la ui de config sigue dañada", ahora
            // confirmado con una captura real): el CSS genérico de
            // #tool-input-area (styles.css, el que usa CUALQUIER
            // herramienta simple) le pone flex-direction:column de fondo.
            // area.style.cssText REEMPLAZA el atributo style ENTERO --
            // pero solo pisa las propiedades que efectivamente lista aquí;
            // "flex-direction" nunca estuvo entre ellas, así que sin
            // querer se dejaba colar el "column" de la hoja de estilos
            // genérica. Resultado: el riel de navegación y el panel de
            // contenido, en vez de ir lado a lado (fila), se apilaban uno
            // debajo del otro (columna) -- el riel angosto arriba con un
            // hueco vacío a su derecha, y el contenido real más abajo
            // ocupando todo el ancho. "flex-direction: row" explícito aquí
            // es lo único que faltaba.
            area.style.cssText = "flex:1;min-height:0;overflow-y:hidden;overflow-x:auto;padding:0;display:flex;flex-direction:row;";
            // NUEVO (general #3, ronda nueva): ícono propio por herramienta
            // (ver Apariencia) -- se carga una sola vez aquí antes de pintar
            // nada, así tanto el riel de navegación como el resumen ya lo
            // pueden usar sin tener que volver a pedirlo.
            await loadIconOverrides();
            _toolId = tool && tool.id;

            area.innerHTML = `
                <nav class="stg-nav" id="stg-nav">
                    <div class="stg-nav-title">Ajustes</div>
                    <input type="search" class="stg-nav-search" id="stg-nav-search" placeholder="Buscar ajuste…" aria-label="Buscar ajuste" autocomplete="off" spellcheck="false">
                    <div class="stg-nav-item stg-nav-item--overview active" data-nav="__overview">
                        <span class="stg-nav-item-icon">⚙️</span>
                        <span class="stg-nav-item-label">General</span>
                    </div>
                    <div class="stg-nav-sep"></div>
                    ${SECTIONS.map(s => `
                        <div class="stg-nav-item" data-nav="${s.id}">
                            <span class="stg-nav-item-icon">${sectionIconHtml(s.id, s.icon)}</span>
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
            // Mismo puntito de "ya lo personalizaste" que antes solo vivía
            // en la tarjeta del resumen -- ahora también en el riel, para
            // que se vea sin tener que volver al resumen primero.
            SECTIONS.forEach(s => {
                isCustomized(s.id).then(yes => {
                    if (!yes) return;
                    const el = document.querySelector(`#stg-nav [data-navbadge="${s.id}"]`);
                    if (el) el.classList.remove("hidden");
                });
            });

            _area = document.getElementById("stg-content");
            wireEscBack();
            // NUEVO: restaura la sección donde estabas -- ver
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

    window._applyThemeOnLoad = () => {
        const saved = loadSavedTheme();
        const all   = getAllThemeIds();
        const themeToApply = all.includes(saved) ? saved : (all.includes("industrial") ? "industrial" : all[0]);
        if (themeToApply) applyTheme(themeToApply);
    };
    window._applyThemeOnLoad();
})();