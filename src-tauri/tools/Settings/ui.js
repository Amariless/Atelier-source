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

    // ═══════════════════════════════════════════════════════
    //  TEMAS (idéntico a antes)
    // ═══════════════════════════════════════════════════════
    function applyTheme(id) {
        document.documentElement.setAttribute("data-theme", id);
        localStorage.setItem("alejo-tools-theme", id);
        window.dispatchEvent(new StorageEvent("storage", {
            key: "alejo-tools-theme", newValue: id
        }));
    }
    function loadSavedTheme() {
        return localStorage.getItem("alejo-tools-theme") || "industrial";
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
            else if (variant === 'alt') displayVariant = 'Alternativo';
            else displayVariant = variant.charAt(0).toUpperCase() + variant.slice(1);
            if (!groups.has(base)) groups.set(base, { baseName: base, variants: [] });
            groups.get(base).variants.push({ id, name: displayVariant });
        }
        for (const group of groups.values()) {
            group.variants.sort((a,b) => {
                const order = { 'Oscuro': 1, 'Claro': 2, 'Alternativo': 3 };
                return (order[a.name]||99) - (order[b.name]||99);
            });
        }
        return Array.from(groups.values());
    }
    function getThemeColors(themeId) {
        const temp = document.createElement('div');
        temp.style.display = 'none';
        temp.setAttribute('data-theme', themeId);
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
    //  HELPERS FS — config.json por herramienta
    // ═══════════════════════════════════════════════════════
    let _toolsDirCache = null;
    async function toolsDir() {
        if (!_toolsDirCache) _toolsDirCache = await invoke("get_tools_dir");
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

    // NUEVO: botón "Restablecer" por sección — vuelve el config.json de esa
    // herramienta a sus valores de fábrica (los mismos "defaults" que ya se
    // usan como fallback al cargar) y refresca la vista.
    function wireResetButton(btnId, msgId, relPath, defaults, rerender) {
        const btn = document.getElementById(btnId);
        if (!btn) return;
        btn.onclick = async () => {
            if (!confirm("¿Restablecer esta sección a sus valores predeterminados? Se perderá lo que hayas configurado acá.")) return;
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
        { key: "SPOTIFY_CLIENT_ID", name: "Spotify — Client ID", provides: "álbumes, portadas, año", url: "https://developer.spotify.com/dashboard" },
        { key: "SPOTIFY_CLIENT_SECRET", name: "Spotify — Client Secret", provides: "álbumes, portadas, año", url: "https://developer.spotify.com/dashboard" },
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
        { id: "downloader", icon: "🎵", name: "Audio Downloader",    desc: "Carpeta de descarga y calidad predeterminada" },
        { id: "metadata",   icon: "🏷️", name: "Metadata Editor",     desc: "Carpeta predeterminada y claves de API" },
        { id: "reloj",      icon: "⏱️", name: "Reloj",               desc: "Duraciones predeterminadas y ciudad del clima" },
        { id: "scene",      icon: "🎬", name: "Generador de Escenas",desc: "Cantidad, densidad y sugerencias predeterminadas" },
        { id: "gdd",        icon: "📋", name: "Generador de GDD",    desc: "Autor, formato y carpeta de guardado predeterminados" },
    ];

    let _area = null;

    // NUEVO: indicador de "personalizado" — si el config.json de esa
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
            const saved = localStorage.getItem("alejo-tools-theme");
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

    function renderLanding() {
        _area.innerHTML = `
            <div class="stg-landing">
                <div class="cfg-section-title" style="margin-bottom:16px;">⚙️ Configuración</div>
                <div class="stg-grid">
                    ${SECTIONS.map(s => `
                        <div class="stg-card" data-id="${s.id}">
                            <div class="stg-card-icon">${s.icon}</div>
                            <div class="stg-card-body">
                                <div class="stg-card-title">${s.name}<span class="stg-card-badge hidden" data-badge="${s.id}" title="Ya tenés esta sección personalizada">●</span></div>
                                <div class="stg-card-desc">${s.desc}</div>
                            </div>
                            <div class="stg-card-arrow">›</div>
                        </div>`).join("")}
                </div>
            </div>`;
        _area.querySelectorAll(".stg-card").forEach(card => {
            card.onclick = () => openSection(card.dataset.id);
        });
        SECTIONS.forEach(s => {
            isCustomized(s.id).then(yes => {
                if (!yes) return;
                const badge = _area.querySelector(`.stg-card-badge[data-badge="${s.id}"]`);
                if (badge) badge.classList.remove("hidden");
            });
        });
    }

    function backHeader(title) {
        return `<div class="stg-subview-header">
            <button type="button" class="stg-back-btn" id="stg-back">← Volver</button>
            <span class="stg-subview-title">${title}</span>
        </div>`;
    }
    function wireBack() {
        const b = document.getElementById("stg-back");
        if (b) b.onclick = () => renderLanding();
    }

    function openSection(id) {
        if (id === "temas")       return renderTemasView();
        if (id === "apariencia")  return renderAparienciaView();
        if (id === "downloader")  return renderDownloaderView();
        if (id === "metadata")    return renderMetadataView();
        if (id === "reloj")       return renderRelojView();
        if (id === "scene")       return renderSceneView();
        if (id === "gdd")         return renderGddView();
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
                            <span style="color:${tbColors.textPrimary}; font-size:7px; font-weight:500; opacity:0.7;">alejo-tools</span>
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
                ${backHeader("🎨 Temas")}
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

    // ── Apariencia (general #3): ícono propio por herramienta ──
    // Lista TODAS las herramientas (list_tools) en vez de retocar cada una
    // de las secciones de arriba + crear nuevas para las que no tienen —
    // la mayoría de las herramientas no tenían ningún menú de config
    // propio donde meter esto.
    function toolIconHtml(tool) {
        return tool.custom_icon
            ? `<img class="stg-tool-icon-img" src="${escAttr(convertFileSrc(tool.custom_icon))}" alt="">`
            : `<span class="stg-tool-icon-emoji">${tool.icon}</span>`;
    }
    async function renderAparienciaView() {
        _area.innerHTML = `<div class="stg-subview">${backHeader("🖼️ Apariencia")}<div class="stg-loading">Cargando…</div></div>`;
        let allTools = [];
        try { allTools = await invoke("list_tools"); } catch (e) { allTools = []; }
        _area.innerHTML = `
            <div class="stg-subview">
                ${backHeader("🖼️ Apariencia")}
                <div class="stg-vocab-hint" style="margin-bottom:14px;">
                    Reemplazá el ícono de cualquier herramienta por una imagen propia (.ico, .png, .jpg, .webp, .svg, .bmp).
                    Los ajustes de color de la interfaz viven aparte, en "Temas".
                </div>
                <div class="stg-tool-icon-list" id="stg-tool-icon-list"></div>
            </div>`;
        wireBack();

        const list = document.getElementById("stg-tool-icon-list");
        allTools.forEach(tool => {
            const row = document.createElement("div");
            row.className = "stg-tool-icon-row";
            row.innerHTML = `
                <div class="stg-tool-icon-preview">${toolIconHtml(tool)}</div>
                <div class="stg-tool-icon-name">${escAttr(tool.name)}</div>
                <div class="stg-tool-icon-actions">
                    <button type="button" class="stg-btn" data-act="change">Cambiar</button>
                    <button type="button" class="stg-btn" data-act="remove" ${tool.custom_icon ? "" : "disabled"}>Quitar</button>
                </div>`;
            row.querySelector('[data-act="change"]').onclick = async () => {
                let paths = [];
                try { paths = await invoke("pick_paths", { folder: false, multiple: false, mode: "icon" }); } catch (e) { paths = []; }
                if (!paths || !paths.length) return;
                try {
                    const newPath = await invoke("set_tool_icon", { toolId: tool.id, sourcePath: paths[0] });
                    tool.custom_icon = newPath;
                    row.querySelector(".stg-tool-icon-preview").innerHTML = toolIconHtml(tool);
                    row.querySelector('[data-act="remove"]').disabled = false;
                    if (window.AlejoRefreshToolIcons) window.AlejoRefreshToolIcons();
                } catch (e) { alert("No se pudo cambiar el ícono: " + (e.message || e)); }
            };
            row.querySelector('[data-act="remove"]').onclick = async () => {
                try {
                    await invoke("remove_tool_icon", { toolId: tool.id });
                    tool.custom_icon = null;
                    row.querySelector(".stg-tool-icon-preview").innerHTML = toolIconHtml(tool);
                    row.querySelector('[data-act="remove"]').disabled = true;
                    if (window.AlejoRefreshToolIcons) window.AlejoRefreshToolIcons();
                } catch (e) { alert("No se pudo quitar el ícono: " + (e.message || e)); }
            };
            list.appendChild(row);
        });
    }

    // ── Audio Downloader ──
    async function renderDownloaderView() {
        _area.innerHTML = `<div class="stg-subview">${backHeader("🎵 Audio Downloader")}<div class="stg-loading">Cargando…</div></div>`;
        const cfg = await loadJson("DescargarMusica/config.json", { download_folder: "", default_quality: "192", music_folder: "" });
        _area.innerHTML = `
            <div class="stg-subview">
                ${backHeader("🎵 Audio Downloader")}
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
            // estos dos campos — si algo más llegara a guardarse ahí (o
            // si el archivo tenía campos de una versión anterior), se
            // perdía sin aviso. Se fusiona con lo que ya había guardado.
            const merged = await loadJson("DescargarMusica/config.json", cfg);
            const data = {
                ...merged,
                download_folder: document.getElementById("stg-dl-folder").value.trim(),
                music_folder: document.getElementById("stg-dl-music-folder").value.trim(),
                default_quality: document.getElementById("stg-dl-quality").value,
            };
            const msg = document.getElementById("stg-dl-msg");
            try { await saveJson("DescargarMusica/config.json", data); flashMsg(msg, true); }
            catch (e) { flashMsg(msg, false); }
        };
        wireResetButton("stg-dl-reset", "stg-dl-msg", "DescargarMusica/config.json",
            { download_folder: "", default_quality: "192", music_folder: "" }, renderDownloaderView);
    }

    // ── Metadata Editor ──
    async function renderMetadataView() {
        _area.innerHTML = `<div class="stg-subview">${backHeader("🏷️ Metadata Editor")}<div class="stg-loading">Cargando…</div></div>`;
        const cfg = await loadJson("MusicMetadataUpdater/config.json", {
            default_folder: "C:\\Users\\User\\Music",
            redownload_quality: "320",
        });
        _area.innerHTML = `
            <div class="stg-subview">
                ${backHeader("🏷️ Metadata Editor")}
                <div class="stg-field">
                    <label class="stg-label">Carpeta predeterminada</label>
                    <div class="stg-row">
                        <input type="text" class="stg-input" id="stg-md-folder" value="${escAttr(cfg.default_folder)}">
                        <button type="button" class="stg-btn" id="stg-md-pick">Elegir</button>
                    </div>
                </div>
                <div class="stg-field">
                    <label class="stg-label">Calidad al redescargar (pestaña Tamaño)</label>
                    <select class="stg-select" id="stg-md-quality">
                        ${["320","256","192","128","96"].map(q => `<option value="${q}" ${q===String(cfg.redownload_quality)?"selected":""}>${q} kbps</option>`).join("")}
                    </select>
                </div>
                <div class="stg-footer">
                    <button type="button" class="stg-save-btn" id="stg-md-save">Guardar</button>
                    <button type="button" class="stg-btn" id="stg-md-reset" title="Solo restablece carpeta/calidad — no borra tus claves de API">Restablecer</button>
                    <span class="stg-save-msg" id="stg-md-msg"></span>
                </div>
                <div id="stg-apikeys-mount"></div>
            </div>`;
        wireBack();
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
                default_folder: document.getElementById("stg-md-folder").value.trim() || "C:\\Users\\User\\Music",
                redownload_quality: document.getElementById("stg-md-quality").value,
            };
            const msg = document.getElementById("stg-md-msg");
            try { await saveJson("MusicMetadataUpdater/config.json", data); flashMsg(msg, true); }
            catch (e) { flashMsg(msg, false); }
        };
        wireResetButton("stg-md-reset", "stg-md-msg", "MusicMetadataUpdater/config.json",
            { default_folder: "C:\\Users\\User\\Music", redownload_quality: "320" }, renderMetadataView);
        renderApiKeysSection(document.getElementById("stg-apikeys-mount"));
    }

    // ── Reloj ──
    async function renderRelojView() {
        _area.innerHTML = `<div class="stg-subview">${backHeader("⏱️ Reloj")}<div class="stg-loading">Cargando…</div></div>`;
        const cfg = await loadJson("Reloj/pomodoro_config.json", {
            pomodoro_duration: 25, short_break: 5, long_break: 15, long_break_interval: 4, timer_minutes: 10,
            weather_city_name: "Medellín, Colombia", weather_lat: 6.2518, weather_lon: -75.5636,
            notifications: true,
        });
        _area.innerHTML = `
            <div class="stg-subview">
                ${backHeader("⏱️ Reloj")}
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

    // NUEVO: vocabulario personalizado — una categoría por bloque, una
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
        _area.innerHTML = `<div class="stg-subview">${backHeader("🎬 Generador de Escenas")}<div class="stg-loading">Cargando…</div></div>`;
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
                ${backHeader("🎬 Generador de Escenas")}
                <div class="stg-field-row">
                    <div class="stg-field"><label class="stg-label">Cantidad predeterminada</label><input type="number" class="stg-input" id="stg-sc-count" value="${cfg.default_count}" min="1" max="20"></div>
                    <div class="stg-field"><label class="stg-label">Densidad predeterminada (${cfg.default_density})</label><input type="range" id="stg-sc-density" min="0" max="1" step="0.1" value="${cfg.default_density}"></div>
                </div>
                <div class="cfg-section-title" style="margin-top:14px;">Sugerencias activas por defecto</div>
                <div class="stg-checks">
                    ${SUG_LABELS.map(([k,l]) => `<label class="stg-check"><input type="checkbox" id="stg-sc-${k}" ${sug[k]?"checked":""}><span>${l}</span></label>`).join("")}
                </div>
                <div class="cfg-section-title" style="margin-top:14px;">Vocabulario personalizado (opcional)</div>
                <div class="stg-vocab-hint">Una palabra o frase por línea (o separadas por coma) — se mezclan con las que ya vienen incluidas, no las reemplazan.</div>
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

    // ── Generador de GDD ──
    async function renderGddView() {
        _area.innerHTML = `<div class="stg-subview">${backHeader("📋 Generador de GDD")}<div class="stg-loading">Cargando…</div></div>`;
        const cfg = await loadJson("GeneradorGDD/config.json", {
            default_author: "", default_format: "notion", save_folder: "",
        });
        const FORMATOS = [["notion","Notion"], ["obsidian","Obsidian"], ["txt","Texto plano"]];
        _area.innerHTML = `
            <div class="stg-subview">
                ${backHeader("📋 Generador de GDD")}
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
                <div class="stg-footer">
                    <button type="button" class="stg-save-btn" id="stg-gdd-save">Guardar</button>
                    <button type="button" class="stg-btn" id="stg-gdd-reset">Restablecer</button>
                    <span class="stg-save-msg" id="stg-gdd-msg"></span>
                </div>
            </div>`;
        wireBack();
        document.getElementById("stg-gdd-pick").onclick = async () => {
            const p = await pickFolder();
            if (p) document.getElementById("stg-gdd-folder").value = p;
        };
        document.getElementById("stg-gdd-save").onclick = async () => {
            const merged = await loadJson("GeneradorGDD/config.json", cfg);
            const data = {
                ...merged,
                default_author: document.getElementById("stg-gdd-author").value.trim(),
                default_format: document.getElementById("stg-gdd-format").value,
                save_folder: document.getElementById("stg-gdd-folder").value.trim(),
            };
            const msg = document.getElementById("stg-gdd-msg");
            try { await saveJson("GeneradorGDD/config.json", data); flashMsg(msg, true); }
            catch (e) { flashMsg(msg, false); }
        };
        wireResetButton("stg-gdd-reset", "stg-gdd-msg", "GeneradorGDD/config.json",
            { default_author: "", default_format: "notion", save_folder: "" }, renderGddView);
    }

    // ═══════════════════════════════════════════════════════
    //  RENDERER
    // ═══════════════════════════════════════════════════════
    registerRenderer("settings", {
        render(tool, area) {
            const _out = document.getElementById('tool-output');
            if (_out) _out.style.display = "none";
            area.style.cssText = "flex:1;min-height:0;overflow-y:auto;padding:16px;";
            _area = area;
            renderLanding();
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