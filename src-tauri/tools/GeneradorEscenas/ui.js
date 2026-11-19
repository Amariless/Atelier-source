// ui.js: Scene Generator (100% JavaScript, sin proceso Python)
// v2: control "Estética" + fuerza + checkbox de estilo visual aleatorio +
// swatches de paleta con copia de HEX.
//
// v3 (esta revisión):
// - FIX: todo el panel de opciones (.sc-left) scrollea como una sola
//   columna: cantidad, densidad, checks, botón de generar e historial
//   (incluidas las entradas nuevas) quedan siempre alcanzables sin
//   necesidad de agrandar la ventana (ver style.css).
// - La estética seleccionada ahora se muestra en un banner propio arriba
//   del prompt de cada tarjeta, separado visualmente del resto de tags.
// - Se quitó "(aleatorio)" del checkbox de Estilo visual y "(recomendado)"
//   de la opción "Aleatoria" en el selector de Estética.
// - Tooltip explicativo al pasar el mouse sobre "Fuerza de la estética".
//
// Cantidad, densidad y sugerencias activas predeterminadas ya no
// están hardcodeadas: se leen de tools/GeneradorEscenas/config.json
// (editable desde Settings > Generador de Escenas). Si el archivo no existe
// todavía, se usan los mismos valores de siempre (5 escenas, densidad 0.7,
// paleta/hora/enfoque activadas por defecto).

registerRenderer("scene", (() => {

    let _history = [];
    let _session = 0;
    let _toolId  = null;

    // "Guardados": a diferencia del historial (últimos 10 lotes,
    // se pisa solo), aquí el usuario guarda prompts puntuales que quiere
    // volver a leer mientras trabaja con ellos afuera (Midjourney, etc.),
    // persistidos en disco (sobreviven cerrar la app) y con orden/borrado
    // manual.
    let _saved = [];
    let _activeView = "gen"; // "gen" | "saved"
    // NUEVO (pedido del usuario -- "el de personajes, criaturas y props
    // pueden ser una sola [herramienta], uno simplemente elige qué quiere
    // generar"): un segundo modo de generación que comparte estética,
    // fuerza, paleta e iluminación/enfoque con el de escenas, pero con su
    // propio vocabulario (ver generarSujeto en engine.js).
    let _modo = "escena"; // "escena" | "sujeto"
    let _tipoSujeto = "personaje"; // "personaje" | "criatura" | "prop"

    function strToBytes(str) { return Array.from(new TextEncoder().encode(str)); }
    function bytesToStr(bytes) { return new TextDecoder().decode(new Uint8Array(bytes)); }

    async function savedPromptsPath(toolId) {
        const toolsDir = await invoke("get_user_data_dir");
        return `${toolsDir}/${toolId}/saved_prompts.json`;
    }

    async function loadSavedPrompts(toolId) {
        try {
            const path = await savedPromptsPath(toolId);
            const exists = await invoke("fs_exists", { path });
            if (!exists) return [];
            const bytes = await invoke("fs_read_file", { path });
            const arr = JSON.parse(bytesToStr(bytes));
            return Array.isArray(arr) ? arr : [];
        } catch (e) {
            console.warn("GeneradorEscenas: no se pudo cargar saved_prompts.json:", e);
            return [];
        }
    }

    async function persistSavedPrompts() {
        if (!_toolId) return;
        try {
            const path = await savedPromptsPath(_toolId);
            await invoke("fs_write_file", { path, data: strToBytes(JSON.stringify(_saved, null, 2)) });
        } catch (e) {
            console.warn("GeneradorEscenas: no se pudo guardar saved_prompts.json:", e);
        }
    }

    // Valores por defecto de siempre: se usan mientras la config carga, o
    // si el usuario nunca abrió Settings > Generador de Escenas.
    const DEFAULT_SCENE_CFG = {
        default_count: 5,
        default_density: 0.7,
        suggestions: {
            paleta: true, hora: true, enfoque: true,
            iluminacion: false, prop: false, clima: false, estiloVisual: false,
        },
    };
    let _sceneCfg = null; // se llena en render() vía loadSceneConfig()

    function $(id) { return document.getElementById(id); }

    function alive() { return !!$("sc-gen-btn"); }

    // ── NUEVO: config.json de Settings ──────────────────────────────────
    async function loadSceneConfig(toolId) {
        try {
            const toolsDir = await invoke("get_user_data_dir");
            const path = `${toolsDir}/${toolId}/config.json`;
            const exists = await invoke("fs_exists", { path });
            if (!exists) return { ...DEFAULT_SCENE_CFG, suggestions: { ...DEFAULT_SCENE_CFG.suggestions }, custom_vocab: {} };
            const bytes = await invoke("fs_read_file", { path });
            const text = new TextDecoder().decode(new Uint8Array(bytes));
            const cfg = JSON.parse(text);
            return {
                default_count:   typeof cfg.default_count === "number" ? cfg.default_count : DEFAULT_SCENE_CFG.default_count,
                default_density: typeof cfg.default_density === "number" ? cfg.default_density : DEFAULT_SCENE_CFG.default_density,
                suggestions: { ...DEFAULT_SCENE_CFG.suggestions, ...(cfg.suggestions || {}) },
                // Vocabulario personalizado por categoría, editable
                // desde Settings > Generador de Escenas: se mezcla con las
                // palabras que ya vienen incluidas (ver setCustomVocab en
                // engine.js).
                custom_vocab: cfg.custom_vocab || {},
            };
        } catch (e) {
            console.warn("GeneradorEscenas: no se pudo cargar config.json:", e);
            return { ...DEFAULT_SCENE_CFG, suggestions: { ...DEFAULT_SCENE_CFG.suggestions }, custom_vocab: {} };
        }
    }

    // Aplica _sceneCfg ya cargado sobre los controles recién montados en el
    // DOM (cantidad, densidad, checkboxes de sugerencias).
    function applySceneConfigToDom() {
        if (!_sceneCfg) return;

        const countInp = $("sc-count");
        if (countInp) {
            countInp.value = _sceneCfg.default_count;
            const btns = document.querySelectorAll(".sc-count-btn");
            btns.forEach(b => b.classList.toggle("active", parseInt(b.dataset.n, 10) === _sceneCfg.default_count));
        }

        const densInp = $("sc-densidad");
        if (densInp) densInp.value = _sceneCfg.default_density;

        const sug = _sceneCfg.suggestions || {};
        ["paleta","hora","enfoque","iluminacion","prop","clima","estilovisual"].forEach(key => {
            const el = $(`sc-${key}`);
            if (!el) return;
            // El checkbox de estilo visual usa el id "sc-estilovisual" (todo
            // minúscula) pero la clave de config es "estiloVisual".
            const cfgKey = key === "estilovisual" ? "estiloVisual" : key;
            if (Object.prototype.hasOwnProperty.call(sug, cfgKey)) el.checked = !!sug[cfgKey];
        });
    }

    function buildOpts() {
        const lugarVal = $("sc-lugar")?.value?.trim() || "";
        return {
            n:        parseInt($("sc-count")?.value || "5", 10),
            lugares:  lugarVal,
            nombre:   lugarVal, // en modo sujeto, la misma caja se usa como nombre opcional
            tipo:     _tipoSujeto,
            estetica: $("sc-estetica")?.value || "aleatoria",
            fuerza:   parseInt($("sc-fuerza")?.value || "75", 10),
            densidad: parseFloat($("sc-densidad")?.value || "0.7"),
            extras: {
                paleta:      $("sc-paleta")?.checked ?? true,
                paletaTamanoAleatorio: $("sc-paleta-rand")?.checked ?? false,
                hora:        $("sc-hora")?.checked ?? true,
                enfoque:     $("sc-enfoque")?.checked ?? true,
                iluminacion: $("sc-iluminacion")?.checked ?? false,
                prop:        $("sc-prop")?.checked ?? false,
                clima:       $("sc-clima")?.checked ?? false,
                estiloVisual: $("sc-estilovisual")?.checked ?? false,
            },
        };
    }

    function setBtn(loading) {
        const btn = $("sc-gen-btn");
        if (!btn) return;
        btn.disabled = loading;
        btn.textContent = loading ? "Generando…" : (_modo === "sujeto" ? "Generar sujetos" : "Generar escenas");
    }

    function generar() {
        const session = _session;
        setBtn(true);

        requestAnimationFrame(() => {
            if (session !== _session || !alive()) return;
            try {
                const data = _modo === "sujeto" ? generarSujeto(buildOpts()) : generarEscena(buildOpts());
                _activeView = "gen";
                $("sc-tab-gen")?.classList.add("active");
                $("sc-tab-saved")?.classList.remove("active");
                $("sc-copy-all")?.classList.remove("hidden");
                renderScenes(data);
            } catch (e) {
                console.error("GeneradorEscenas:", e);
            } finally {
                if (session === _session && alive()) setBtn(false);
            }
        });
    }

    function copyAll() {
        const cards = document.querySelectorAll(".sc-card");
        const lines = [];
        cards.forEach((c, i) => {
            const title = c.querySelector(".sc-card-title")?.textContent || "";
            const tags  = [...c.querySelectorAll(".sc-tag")].map(t => t.textContent.trim()).join(" · ");
            lines.push(`${i + 1}. ${title}${tags ? "\n   " + tags : ""}`);
        });
        window.AtelierClipboard.writeText(lines.join("\n\n")).catch(() => {});
        const btn = $("sc-copy-all");
        if (!btn) return;
        btn.textContent = "✓ Copiado";
        setTimeout(() => { btn.textContent = "Copiar todo"; }, 1500);
    }

    // Tags secundarios (la Estética se renderiza aparte, en su propio
    // banner por encima del prompt: ver .sc-estetica-banner en style.css).
    const TAG_META = {
        tipoSujeto:      { icon: "🧬" },
        paleta:          { icon: "🖌" },
        hora:            { icon: "🕐" },
        enfoque:         { icon: "📷" },
        iluminacion:     { icon: "💡" },
        prop:            { icon: "📦" },
        clima:           { icon: "🌧" },
        estiloVisualTag: { icon: "🎲" },
    };

    function sceneCopyText(sc) {
        return [
            sc.escena,
            `${sc.esteticaIcono || ""} ${sc.estetica}`,
            ...Object.entries(TAG_META).filter(([k]) => sc[k]).map(([k, m]) => `${m.icon} ${sc[k]}`),
            sc.paletaHex ? `🎨 ${sc.paletaHex.join(", ")}` : null,
        ].filter(Boolean).join("\n");
    }

    function isSaved(sc) {
        return _saved.some(s => s.escena === sc.escena && s.estetica === sc.estetica);
    }

    const ICN = name => window.AtelierIcons.svg(name);

    async function saveScene(sc, btn) {
        if (isSaved(sc)) return;
        const entry = { ...sc, id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, savedAt: Date.now() };
        _saved.unshift(entry);
        await persistSavedPrompts();
        updateSavedTabCount();
        if (btn) { btn.innerHTML = ICN("check"); btn.disabled = true; btn.title = "Ya guardado"; }
    }

    function renderScenes(data) {
        const grid = $("sc-grid");
        if (!grid) return;

        _history.unshift({ ts: Date.now(), data });
        if (_history.length > 10) _history.pop();
        renderHistory();

        const label = $("sc-toolbar-label");
        if (label) label.textContent = `${data.length} escenas generadas`;

        grid.innerHTML = "";
        data.forEach((sc, i) => {
            const card = document.createElement("div");
            card.className = "sc-card";
            card.style.animationDelay = `${i * 55}ms`;

            const tagsHtml = Object.entries(TAG_META)
                .filter(([k]) => sc[k])
                .map(([k, m]) => `<span class="sc-tag"><span class="sc-tag-icon">${m.icon}</span>${sc[k]}</span>`)
                .join("");

            const hexHtml = sc.paletaHex && sc.paletaHex.length
                ? `<div class="sc-hex-row">${sc.paletaHex.map(h =>
                    `<button type="button" class="sc-hex-chip" style="background:${h}" data-hex="${h}" title="${h} - clic para copiar"></button>`
                  ).join("")}</div>`
                : "";

            const alreadySaved = isSaved(sc);
            card.innerHTML = `
                <div class="sc-card-num">${String(i + 1).padStart(2, "0")}</div>
                <div class="sc-card-body">
                    <div class="sc-estetica-banner"><span class="sc-estetica-banner-icon">${sc.esteticaIcono || "🎨"}</span>${sc.estetica}</div>
                    <div class="sc-card-title">${sc.escena}</div>
                    <div class="sc-tags">${tagsHtml}</div>
                    ${hexHtml}
                </div>
                <div class="sc-card-actions">
                    <button class="ui-ib lg sc-save-card" title="${alreadySaved ? "Ya guardado" : "Guardar este prompt"}" ${alreadySaved ? "disabled" : ""}>${ICN(alreadySaved ? "check" : "save")}</button>
                    <button class="ui-ib lg sc-copy-card" title="Copiar escena">${ICN("copy")}</button>
                </div>`;

            card.querySelectorAll(".sc-hex-chip").forEach(chip => {
                chip.onclick = (e) => {
                    e.stopPropagation();
                    window.AtelierClipboard.writeText(chip.dataset.hex).catch(() => {});
                    chip.classList.add("copied");
                    setTimeout(() => chip.classList.remove("copied"), 900);
                };
            });

            card.querySelector(".sc-save-card").onclick = (e) => {
                e.stopPropagation();
                saveScene(sc, e.currentTarget);
            };

            card.querySelector(".sc-copy-card").onclick = (e) => {
                e.stopPropagation();
                window.AtelierClipboard.writeText(sceneCopyText(sc)).catch(() => {});
                const b = card.querySelector(".sc-copy-card");
                b.innerHTML = ICN("check");
                setTimeout(() => { b.innerHTML = ICN("copy"); }, 1200);
            };

            grid.appendChild(card);
        });

        const empty  = $("sc-empty");
        const result = $("sc-result");
        if (empty)  empty.style.display = "none";
        if (result) result.style.display = "flex";
    }

    function renderHistory() {
        const list = $("sc-history");
        if (!list) return;
        list.innerHTML = "";
        if (!_history.length) {
            list.innerHTML = `<div class="sc-hist-empty">Sin historial aún</div>`;
            return;
        }
        _history.forEach(h => {
            const hms = new Date(h.ts).toLocaleTimeString("es-CO", { hour: "2-digit", minute: "2-digit" });
            const esteticasUnicas = new Set(h.data.map(sc => sc.esteticaIcono || "🎨"));
            const row = document.createElement("div");
            row.className = "sc-hist-row";
            row.innerHTML = `
                <span class="sc-hist-time">${hms}</span>
                <span class="sc-hist-label">${h.data.length} escenas ${[...esteticasUnicas].join("")}</span>
                <button class="sc-hist-restore" title="Restaurar">↩</button>`;
            row.querySelector(".sc-hist-restore").onclick = () => renderScenes(h.data);
            list.appendChild(row);
        });
    }

    function updateSavedTabCount() {
        const el = $("sc-tab-saved-count");
        if (el) el.textContent = _saved.length;
    }

    function switchView(view) {
        _activeView = view;
        $("sc-tab-gen")?.classList.toggle("active", view === "gen");
        $("sc-tab-saved")?.classList.toggle("active", view === "saved");
        const grid = $("sc-grid");
        $("sc-copy-all")?.classList.toggle("hidden", view === "saved");
        if (view === "saved") renderSavedGrid();
        else if (_history.length) renderScenes(_history[0].data);
        else {
            if (grid) grid.innerHTML = "";
            const empty = $("sc-empty"), result = $("sc-result");
            if (result) result.style.display = "none";
            if (empty) empty.style.display = "flex";
        }
    }

    function moveSaved(idx, dir) {
        const j = idx + dir;
        if (j < 0 || j >= _saved.length) return;
        [_saved[idx], _saved[j]] = [_saved[j], _saved[idx]];
        persistSavedPrompts();
        renderSavedGrid();
    }

    function deleteSaved(idx) {
        _saved.splice(idx, 1);
        persistSavedPrompts();
        updateSavedTabCount();
        renderSavedGrid();
    }

    function renderSavedGrid() {
        const grid = $("sc-grid");
        if (!grid) return;
        grid.innerHTML = "";

        const label = $("sc-toolbar-label");
        if (label) label.textContent = `${_saved.length} prompt${_saved.length === 1 ? "" : "s"} guardado${_saved.length === 1 ? "" : "s"}`;

        if (!_saved.length) {
            grid.innerHTML = `<div class="sc-saved-empty">Sin prompts guardados: usa el botón de guardar en cualquier escena generada para agregarla aquí.</div>`;
            const empty = $("sc-empty"), result = $("sc-result");
            if (empty) empty.style.display = "none";
            if (result) result.style.display = "flex";
            return;
        }

        _saved.forEach((sc, i) => {
            const card = document.createElement("div");
            card.className = "sc-card sc-saved-card";

            const tagsHtml = Object.entries(TAG_META)
                .filter(([k]) => sc[k])
                .map(([k, m]) => `<span class="sc-tag"><span class="sc-tag-icon">${m.icon}</span>${sc[k]}</span>`)
                .join("");
            const hexHtml = sc.paletaHex && sc.paletaHex.length
                ? `<div class="sc-hex-row">${sc.paletaHex.map(h =>
                    `<button type="button" class="sc-hex-chip" style="background:${h}" data-hex="${h}" title="${h} - clic para copiar"></button>`
                  ).join("")}</div>`
                : "";

            card.innerHTML = `
                <div class="sc-card-num">${String(i + 1).padStart(2, "0")}</div>
                <div class="sc-card-body">
                    <div class="sc-estetica-banner"><span class="sc-estetica-banner-icon">${sc.esteticaIcono || "🎨"}</span>${sc.estetica}</div>
                    <div class="sc-card-title">${sc.escena}</div>
                    <div class="sc-tags">${tagsHtml}</div>
                    ${hexHtml}
                </div>
                <div class="sc-card-actions sc-card-actions--saved">
                    <button class="ui-ib lg sc-saved-up" title="Subir" ${i === 0 ? "disabled" : ""}>${ICN("up")}</button>
                    <button class="ui-ib lg sc-saved-down" title="Bajar" ${i === _saved.length - 1 ? "disabled" : ""}>${ICN("dn")}</button>
                    <button class="ui-ib lg sc-copy-card" title="Copiar escena">${ICN("copy")}</button>
                    <button class="ui-ib lg dng sc-saved-del" title="Eliminar de guardados">${ICN("trash")}</button>
                </div>`;

            card.querySelectorAll(".sc-hex-chip").forEach(chip => {
                chip.onclick = (e) => {
                    e.stopPropagation();
                    window.AtelierClipboard.writeText(chip.dataset.hex).catch(() => {});
                    chip.classList.add("copied");
                    setTimeout(() => chip.classList.remove("copied"), 900);
                };
            });
            card.querySelector(".sc-saved-up").onclick = () => moveSaved(i, -1);
            card.querySelector(".sc-saved-down").onclick = () => moveSaved(i, 1);
            card.querySelector(".sc-saved-del").onclick = () => deleteSaved(i);
            card.querySelector(".sc-copy-card").onclick = (e) => {
                e.stopPropagation();
                window.AtelierClipboard.writeText(sceneCopyText(sc)).catch(() => {});
                const b = card.querySelector(".sc-copy-card");
                b.innerHTML = ICN("check");
                setTimeout(() => { b.innerHTML = ICN("copy"); }, 1200);
            };

            grid.appendChild(card);
        });

        const empty = $("sc-empty"), result = $("sc-result");
        if (empty) empty.style.display = "none";
        if (result) result.style.display = "flex";
    }

    return {

        render(tool, area, out) {
            _session++;
            _toolId = tool.id;
            _activeView = "gen";
            out.style.display = "none";
            area.style.cssText = "padding:0;border:none;flex:1;display:flex;flex-direction:column;min-height:0;overflow:hidden;";

            const opcionesEstetica = Object.entries(ESTETICAS).map(([id, e]) =>
                `<option value="${id}">${e.icono} ${e.nombre}</option>`
            ).join("");

            area.innerHTML = `
            <div class="sc-root">
              <div class="sc-left">
                <div class="sc-ctrl-block">
                  <div class="sc-ctrl-label">TIPO DE GENERACIÓN</div>
                  <div class="sc-count-row sc-modo-row">
                    <button type="button" class="ui-btn sm sc-count-btn sc-modo-btn active" data-modo="escena">🏞 Escenas</button>
                    <button type="button" class="ui-btn sm sc-count-btn sc-modo-btn" data-modo="sujeto">Personajes / Criaturas / Props</button>
                  </div>
                  <div class="sc-count-row sc-tiposujeto-row hidden" id="sc-tiposujeto-row">
                    <button type="button" class="ui-btn sm sc-count-btn sc-tiposujeto-btn active" data-tiposujeto="personaje">🧑 Personaje</button>
                    <button type="button" class="ui-btn sm sc-count-btn sc-tiposujeto-btn" data-tiposujeto="criatura">🐉 Criatura</button>
                    <button type="button" class="ui-btn sm sc-count-btn sc-tiposujeto-btn" data-tiposujeto="prop">📦 Prop</button>
                  </div>
                </div>
                <div class="sc-ctrl-block">
                  <div class="sc-ctrl-label">CANTIDAD</div>
                  <div class="sc-count-row">
                    ${[3, 5, 8, 10].map(n =>
                      `<button type="button" class="ui-btn sm sc-count-btn${n === 5 ? " active" : ""}" data-n="${n}">${n}</button>`
                    ).join("")}
                    <input class="ui-inp sc-input sc-count-custom" id="sc-count"
                           type="number" min="1" max="20" value="5"/>
                  </div>
                </div>
                <div class="sc-ctrl-block" id="sc-densidad-block">
                  <div class="sc-ctrl-label">DENSIDAD</div>
                  <div class="sc-density-row">
                    <span class="sc-density-lbl">Simple</span>
                    <input class="sc-slider" id="sc-densidad"
                           type="range" min="0" max="1" step="0.1" value="0.7"/>
                    <span class="sc-density-lbl">Detallado</span>
                  </div>
                </div>
                <div class="sc-ctrl-block">
                  <div class="sc-ctrl-label" id="sc-lugar-label">LUGAR: separa varios con ", " (opcional)</div>
            <input class="ui-inp sc-input" id="sc-lugar" type="text" autocomplete="off"
       name="sc-lugar-${Date.now()}"
       placeholder="catedral, selva oscura, nave espacial…"/>
                  <div class="sc-lugar-hint" id="sc-lugar-hint"></div>
                </div>
                <div class="sc-ctrl-block">
                  <div class="sc-ctrl-label">ESTÉTICA</div>
                  <select class="ui-inp sc-select" id="sc-estetica">
                    <option value="aleatoria" selected>🎲 Aleatoria</option>
                    ${opcionesEstetica}
                  </select>
                </div>
                <div class="sc-ctrl-block">
                  <div class="sc-ctrl-label">
                    <span class="sc-info-tooltip-wrap">
                      FUERZA DE LA ESTÉTICA
                      <span class="sc-info-icon">?</span>
                      <span class="sc-info-tooltip">Controla qué tan estrictamente se aplica el vocabulario, paleta y atmósferas propias de la estética elegida. En "Libre" el resultado es más variado y puede tomar prestado de otras estéticas; en "Estricta" casi todo el contenido respeta fielmente la estética seleccionada.</span>
                    </span>
                  </div>
                  <div class="sc-density-row">
                    <span class="sc-density-lbl">Libre</span>
                    <input class="sc-slider" id="sc-fuerza"
                           type="range" min="0" max="100" step="5" value="75"/>
                    <span class="sc-density-lbl">Estricta</span>
                  </div>
                </div>
                <div class="sc-ctrl-block">
                  <div class="sc-ctrl-label">INCLUIR EN SUGERENCIA</div>
                  <div class="sc-checks">
                    <label class="sc-check"><input type="checkbox" id="sc-paleta" checked/><span>🖌 Paleta de color</span></label>
                    <label class="sc-check sc-check--sub" title="Si está tildado, cada paleta generada trae una cantidad distinta de colores (3 a 7). Si no, siempre trae 5."><input type="checkbox" id="sc-paleta-rand"/><span>🎲 Tamaño aleatorio</span></label>
                    <label class="sc-check"><input type="checkbox" id="sc-hora" checked/><span>🕐 Hora del día</span></label>
                    <label class="sc-check"><input type="checkbox" id="sc-enfoque" checked/><span>📷 Enfoque de cámara</span></label>
                    <label class="sc-check"><input type="checkbox" id="sc-iluminacion"/><span>💡 Iluminación</span></label>
                    <label class="sc-check"><input type="checkbox" id="sc-prop"/><span>📦 Prop destacado</span></label>
                    <label class="sc-check"><input type="checkbox" id="sc-clima"/><span>🌧 Estado del clima</span></label>
                    <label class="sc-check"><input type="checkbox" id="sc-estilovisual"/><span>🎲 Estilo visual</span></label>
                  </div>
                </div>
                <div class="sc-gen-wrap"><button type="button" class="ui-btn pri sc-gen-btn" id="sc-gen-btn">Generar escenas</button></div>
                <div class="sc-ctrl-block sc-ctrl-block--grow">
                  <div class="sc-ctrl-label">HISTORIAL</div>
                  <div class="sc-history" id="sc-history">
                    <div class="sc-hist-empty">Sin historial aún</div>
                  </div>
                </div>
              </div>
              <div class="sc-right">
                <div class="sc-empty" id="sc-empty">
                  <div class="sc-empty-icon">🎬</div>
                  <div class="sc-empty-txt">Genera tus primeras escenas</div>
                </div>
                <div class="sc-result" id="sc-result" style="display:none">
                  <div class="sc-toolbar">
                    <div class="ui-tabs sc-view-tabs">
                      <button type="button" class="ui-btn sm sc-view-tab active" id="sc-tab-gen">Generadas</button>
                      <button type="button" class="ui-btn sm sc-view-tab" id="sc-tab-saved">Guardados (<span id="sc-tab-saved-count">0</span>)</button>
                    </div>
                    <span class="sc-toolbar-label" id="sc-toolbar-label">Escenas generadas</span>
                    <button type="button" class="ui-btn sm sc-copy-all-btn" id="sc-copy-all">Copiar todo</button>
                  </div>
                  <div class="sc-grid" id="sc-grid"></div>
                </div>
              </div>
            </div>`;

            area.querySelectorAll(".sc-count-btn[data-n]").forEach(btn => {
                btn.onclick = () => {
                    area.querySelectorAll(".sc-count-btn[data-n]").forEach(b => b.classList.remove("active"));
                    btn.classList.add("active");
                    $("sc-count").value = btn.dataset.n;
                };
            });
            $("sc-count").oninput = () =>
                area.querySelectorAll(".sc-count-btn[data-n]").forEach(b => b.classList.remove("active"));

            // Alternar entre "Escenas" y "Personajes / Criaturas /
            // Props" -- reajusta la etiqueta de LUGAR y oculta lo que no
            // aplica al otro modo (densidad, sub-selector de tipo).
            function applyModoUI() {
                area.querySelectorAll(".sc-modo-btn").forEach(b => b.classList.toggle("active", b.dataset.modo === _modo));
                $("sc-tiposujeto-row")?.classList.toggle("hidden", _modo !== "sujeto");
                $("sc-densidad-block")?.classList.toggle("hidden", _modo === "sujeto");
                const lbl = $("sc-lugar-label");
                if (lbl) lbl.textContent = _modo === "sujeto" ? "NOMBRE (opcional)" : "LUGAR: separa varios con \", \" (opcional)";
                const inp = $("sc-lugar");
                if (inp) inp.placeholder = _modo === "sujeto" ? "déjalo vacío para que se invente uno…" : "catedral, selva oscura, nave espacial…";
                setBtn(false);
            }
            area.querySelectorAll(".sc-modo-btn").forEach(btn => {
                btn.onclick = () => { _modo = btn.dataset.modo; applyModoUI(); };
            });
            area.querySelectorAll(".sc-tiposujeto-btn").forEach(btn => {
                btn.onclick = () => {
                    _tipoSujeto = btn.dataset.tiposujeto;
                    area.querySelectorAll(".sc-tiposujeto-btn").forEach(b => b.classList.toggle("active", b === btn));
                };
            });

            $("sc-lugar").oninput = () => {
                const val  = $("sc-lugar").value.trim();
                const hint = $("sc-lugar-hint");
                if (!hint) return;
                const items = val ? val.split(",").map(s => s.trim()).filter(Boolean) : [];
                hint.textContent = items.length > 1
                    ? `${items.length} lugares: se alternarán aleatoriamente`
                    : "";
            };

            $("sc-gen-btn").onclick = generar;
            $("sc-copy-all").onclick = copyAll;
            $("sc-tab-gen").onclick = () => switchView("gen");
            $("sc-tab-saved").onclick = () => switchView("saved");

            if (_history.length) {
                renderScenes(_history[0].data);
                renderHistory();
            }
            updateSavedTabCount();

            // Cargar valores predeterminados desde Settings > Generador
            // de Escenas (config.json) y aplicarlos a los controles recién
            // montados. Es async y no bloquea el render: mientras carga, el
            // usuario ve los valores de siempre (5 / 0.7 / paleta+hora+enfoque).
            loadSceneConfig(tool.id).then(cfg => {
                _sceneCfg = cfg;
                applySceneConfigToDom();
                setCustomVocab(cfg.custom_vocab);
            });

            // Cargar los prompts guardados desde disco (sobreviven
            // reinicios de la app): si el usuario ya está en la pestaña
            // "Guardados" cuando termina de cargar (poco probable pero
            // posible si vuelve rápido a la herramienta), se re-renderiza.
            loadSavedPrompts(tool.id).then(list => {
                _saved = list;
                updateSavedTabCount();
                if (_activeView === "saved") renderSavedGrid();
            });
        },

        onOutput() {},
        onDone()   {},
        onLeave()  { _session++; },
    };

})());