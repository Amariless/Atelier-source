// diseno-sonoro.js: Documento "Diseño Sonoro". Dos formas de organizarlo
// (elegidas una sola vez al crear el documento, como en guion.js):
//   · "lineal": una sola lista de sonidos, sin categorías -- para
//     describir un video/secuencia de un tirón.
//   · "listas": varias categorías (Música, SFX, Ambiente...), cada una
//     con su propia lista -- lo de siempre.
// En AMBOS casos, cada lista tiene sus propios CAMPOS -- no hay columnas
// fijas: el usuario arma los campos que necesita (texto, desplegable,
// desplegable con checks, casilla) y los edita cuando quiera. Se arranca
// con un preset (desglose por tiempo / librería de sonidos / en blanco)
// que después se puede editar libremente, campo por campo. Ver
// window.GDD_DOCS en ui.js.
(function () {
    const U = window.GDD_DOCS.utils;
    const AUTOSAVE_KEY = "alejo-gdd-sound-autosave";
    const ICONS = ["folder", "add", "close", "save", "check", "download", "delete", "apps", "settings", "expand_more"];

    const FIELD_TYPES = [
        ["texto", "Texto (Enter = renglón nuevo, \"-\" = lista)"],
        ["desplegable", "Desplegable (una opción)"],
        ["desplegable_multi", "Desplegable de varias opciones"],
        ["check", "Casilla (sí/no)"],
    ];
    function nuevoCampo(nombre, tipo, opciones) {
        return { id: "c" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), nombre: nombre || "Campo nuevo", tipo: tipo || "texto", opciones: opciones || [] };
    }
    const PRESET_TIEMPO = () => [
        nuevoCampo("Tiempo", "texto"), nuevoCampo("Plano", "texto"), nuevoCampo("Video / acción", "texto"),
        nuevoCampo("Diálogo / voz off", "texto"), nuevoCampo("SFX narrativo", "texto"), nuevoCampo("SFX contextual", "texto"),
        nuevoCampo("Música", "texto"), nuevoCampo("Silencio", "check"), nuevoCampo("Paneo", "texto"), nuevoCampo("Referencia", "texto"),
    ];
    const PRESET_LIBRERIA = () => [
        nuevoCampo("Categoría", "desplegable", ["Ambiente", "UI", "Criatura", "Música", "Voz", "Otro"]),
        nuevoCampo("Disparador", "texto"), nuevoCampo("Descripción del sonido", "texto"),
        nuevoCampo("Bucle", "check"), nuevoCampo("Prioridad", "desplegable", ["Alta", "Media", "Baja"]), nuevoCampo("Referencia", "texto"),
    ];
    const CATS_POR_DEFECTO = ["Música", "Efectos de sonido", "Ambiente", "Voces / Doblaje", "Mezcla / Masterización"];

    const S = {
        titulo: "", autor: "",
        tipoProyecto: null, // null (todavía no elegido) | "lineal" | "listas"
        categorias: [], // en "lineal" hay siempre exactamente una, y la UI oculta el selector
        activaIdx: 0,
        archivoActual: null,
        formato: "notion",
    };
    let root = null;
    let saveDebounce = null;

    function nuevaCategoria(nombre, campos) { return { nombre: nombre || "Nueva categoría", notas: "", campos: campos || PRESET_TIEMPO(), cues: [] }; }
    function nuevoCue() { return { nombre: "", valores: {} }; }

    function normalizeCategoria(c) {
        if (!Array.isArray(c.campos)) c.campos = PRESET_TIEMPO();
        c.campos.forEach(f => { if (!Array.isArray(f.opciones)) f.opciones = []; });
        c.cues = (c.cues || []).map(q => ({ nombre: q.nombre || "", valores: q.valores || {} }));
        return c;
    }
    function normalizeAll() {
        S.categorias.forEach(normalizeCategoria);
        if (S.tipoProyecto !== "lineal" && S.tipoProyecto !== "listas") S.tipoProyecto = S.categorias.length ? "listas" : null;
    }

    function scheduleAutosave() {
        clearTimeout(saveDebounce);
        saveDebounce = setTimeout(() => { try { localStorage.setItem(AUTOSAVE_KEY, JSON.stringify(S)); } catch (e) {} }, 400);
    }
    function loadAutosave() {
        try {
            const raw = localStorage.getItem(AUTOSAVE_KEY);
            if (!raw) return false;
            Object.assign(S, JSON.parse(raw));
            return true;
        } catch (e) { return false; }
    }

    // ── Popup inicial: lineal vs listas + preset de campos ──────────────
    // Igual que en guion.js -- X, Escape o clic en el fondo cierran el popup SIN elegir
    // nada (no toca S.tipoProyecto), en cualquiera de los 2 pasos.
    function abrirModalInicial(onDone) {
        const overlay = document.createElement("div");
        overlay.className = "gdd-modal-overlay";
        const close = () => { overlay.remove(); document.removeEventListener("keydown", onKeydown); };
        function onKeydown(ev) { if (ev.key === "Escape") close(); }
        document.addEventListener("keydown", onKeydown);
        overlay.addEventListener("click", ev => { if (ev.target === overlay) close(); });
        function pasoUno() {
            overlay.innerHTML = `
                <div class="gdd-modal gn-formato-modal">
                    <div class="gdd-modal-header"><span>¿Cómo quieres organizar este diseño sonoro?</span><button type="button" class="gdd-modal-close" id="ds-formato-close">${U.icon("close")}</button></div>
                    <div class="gdd-modal-body">
                        <button type="button" class="gn-formato-opt" data-tipo="lineal">
                            <strong>Lineal</strong>
                            <span>Una sola lista de sonidos, sin categorías -- para describir un video/secuencia de un tirón.</span>
                        </button>
                        <button type="button" class="gn-formato-opt" data-tipo="listas">
                            <strong>Con categorías</strong>
                            <span>Varias listas agrupadas (Música, SFX, Ambiente…) -- para catalogar por tipo de sonido.</span>
                        </button>
                    </div>
                </div>`;
            overlay.querySelector("#ds-formato-close").onclick = close;
            overlay.querySelectorAll("[data-tipo]").forEach(btn => btn.onclick = () => pasoDos(btn.dataset.tipo));
        }
        function pasoDos(tipo) {
            overlay.innerHTML = `
                <div class="gdd-modal gn-formato-modal">
                    <div class="gdd-modal-header"><span>¿Con qué campos empezamos?</span><button type="button" class="gdd-modal-close" id="ds-formato-close">${U.icon("close")}</button></div>
                    <div class="gdd-modal-body">
                        <p class="gn-formato-modal-hint">Es solo el punto de partida -- después puedes agregar, editar o borrar campos cuando quieras, y hasta tener campos distintos en cada categoría.</p>
                        <button type="button" class="gn-formato-opt" data-preset="tiempo">
                            <strong>Desglose por tiempo</strong>
                            <span>Tiempo, plano, video, diálogo, SFX narrativo/contextual, música, silencio, paneo…</span>
                        </button>
                        <button type="button" class="gn-formato-opt" data-preset="libreria">
                            <strong>Librería de sonidos</strong>
                            <span>Categoría, disparador, descripción, bucle, prioridad…</span>
                        </button>
                        <button type="button" class="gn-formato-opt" data-preset="blanco">
                            <strong>Empezar en blanco</strong>
                            <span>Sin campos -- los agregas desde cero.</span>
                        </button>
                    </div>
                </div>`;
            overlay.querySelector("#ds-formato-close").onclick = close;
            overlay.querySelectorAll("[data-preset]").forEach(btn => btn.onclick = () => {
                const campos = btn.dataset.preset === "tiempo" ? PRESET_TIEMPO() : (btn.dataset.preset === "libreria" ? PRESET_LIBRERIA() : []);
                S.tipoProyecto = tipo;
                if (tipo === "lineal") {
                    S.categorias = [nuevaCategoria("Sonidos", campos)];
                } else {
                    S.categorias = CATS_POR_DEFECTO.map(n => nuevaCategoria(n, campos.map(f => ({ ...f, id: "c" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6) }))));
                }
                S.activaIdx = 0;
                close();
                onDone();
            });
        }
        document.body.appendChild(overlay);
        pasoUno();
    }

    // ── Campos "ricos" (contenteditable) ────────────────────────────────
    function richToText(html) {
        if (!html) return "";
        const tmp = document.createElement("div");
        tmp.innerHTML = html;
        const lines = [];
        tmp.childNodes.forEach(n => {
            if (n.nodeType === 3) {
                const t = n.textContent;
                if (t.trim()) lines.push(t.trim());
            } else if (n.tagName === "UL" || n.tagName === "OL") {
                let i = 1;
                n.querySelectorAll(":scope > li").forEach(li => {
                    lines.push(`${n.tagName === "OL" ? i + "." : "-"} ${li.textContent.trim()}`);
                    i++;
                });
            } else if (n.tagName !== "BR") {
                const t = (n.textContent || "").trim();
                if (t) lines.push(t);
            }
        });
        return lines.join("\n");
    }
    function wireRichField(el, onChange) {
        el.addEventListener("input", onChange);
        el.addEventListener("keydown", ev => {
            if (ev.key !== " ") return;
            const sel = window.getSelection();
            if (!sel || !sel.rangeCount) return;
            const range = sel.getRangeAt(0);
            if (!range.collapsed) return;
            let node = range.startContainer;
            let blockEl = node.nodeType === 1 ? node : node.parentNode;
            while (blockEl && blockEl !== el && blockEl.parentNode !== el) blockEl = blockEl.parentNode;
            if (!blockEl) return;
            const pre = document.createRange();
            pre.selectNodeContents(blockEl === el ? el : blockEl);
            try { pre.setEnd(range.startContainer, range.startOffset); } catch (e) { return; }
            const text = pre.toString();
            const ordered = /^\d+\.$/.test(text);
            const bullet = text === "-";
            if (!ordered && !bullet) return;
            ev.preventDefault();
            pre.deleteContents();
            try { document.execCommand(ordered ? "insertOrderedList" : "insertUnorderedList"); } catch (e) {}
        });
    }
    function valorTexto(campo, val) {
        if (campo.tipo === "check") return val ? "sí" : "";
        if (campo.tipo === "desplegable_multi") return Array.isArray(val) ? val.join(", ") : "";
        if (campo.tipo === "texto") return richToText(val);
        return val || "";
    }

    // ── Exportado ────────────────────────────────────────────────────
    function exportMd() {
        const l = [`# ${S.titulo || "Diseño sonoro sin título"}`];
        if (S.autor) l.push(`*por ${S.autor}*`);
        l.push("");
        S.categorias.forEach(c => {
            if (S.tipoProyecto === "listas") l.push(`## ${c.nombre}`);
            const notas = richToText(c.notas);
            if (notas.trim()) { l.push(notas); l.push(""); }
            c.cues.forEach(q => {
                l.push(`### ${q.nombre || "(sin nombre)"}`);
                c.campos.forEach(f => {
                    const t = valorTexto(f, q.valores[f.id]);
                    if (t && t.trim()) {
                        const lines = t.split("\n");
                        l.push(`- **${f.nombre}:** ${lines[0]}${lines.slice(1).map(x => `\n  ${x}`).join("")}`);
                    }
                });
                l.push("");
            });
        });
        return l.join("\n");
    }
    function exportTxt() {
        const l = [];
        if (S.titulo) l.push(S.titulo.toUpperCase());
        if (S.autor) l.push(`por ${S.autor}`);
        l.push("");
        S.categorias.forEach(c => {
            if (S.tipoProyecto === "listas") { l.push(c.nombre.toUpperCase()); l.push("-".repeat(30)); }
            const notas = richToText(c.notas);
            if (notas.trim()) { l.push(notas); l.push(""); }
            c.cues.forEach(q => {
                l.push(`  · ${q.nombre || "(sin nombre)"}`);
                c.campos.forEach(f => {
                    const t = valorTexto(f, q.valores[f.id]);
                    if (t && t.trim()) l.push(`      ${f.nombre}: ${t.split("\n").join(" / ")}`);
                });
            });
            l.push("");
        });
        return l.join("\n");
    }
    function exportCsv() {
        // Las columnas dependen de los campos de cada categoría -- si
        // difieren entre categorías, cada fila igual exporta las suyas
        // (encabezado = unión de todos los campos que aparecen).
        const camposVistos = [];
        S.categorias.forEach(c => c.campos.forEach(f => { if (!camposVistos.some(x => x.id === f.id)) camposVistos.push(f); }));
        const rows = [["Categoría", "Nombre", ...camposVistos.map(f => f.nombre)]];
        S.categorias.forEach(c => c.cues.forEach(q => {
            rows.push([c.nombre, q.nombre, ...camposVistos.map(f => valorTexto(f, q.valores[f.id]).replace(/\n/g, " / "))]);
        }));
        return rows.map(r => r.map(v => `"${String(v || "").replace(/"/g, '""')}"`).join(",")).join("\n");
    }
    function currentExport() {
        if (S.formato === "txt") return exportTxt();
        if (S.formato === "csv") return exportCsv();
        return exportMd();
    }
    function currentExt() { return S.formato === "txt" ? "txt" : (S.formato === "csv" ? "csv" : "md"); }

    async function guardarDisco() {
        const btn = document.getElementById("ds-save-btn");
        try {
            if (btn) { btn.disabled = true; btn.textContent = "Guardando…"; }
            const dir = await U.getBaseDir("DisenoSonoro");
            await invoke("fs_mkdir", { path: dir });
            let filename = S.archivoActual;
            if (!filename) {
                const base = U.slugFrom(S.titulo || "diseno-sonoro");
                filename = base; let n = 2;
                while (await invoke("fs_exists", { path: `${dir}/${filename}.sound.json` })) { filename = `${base}-${n}`; n++; }
            }
            await invoke("fs_write_file", { path: `${dir}/${filename}.sound.json`, data: U.strToBytes(JSON.stringify(S, null, 2)) });
            S.archivoActual = filename;
            if (btn) btn.innerHTML = `${U.icon("check")} Guardado`;
            refreshComboBadge();
        } catch (e) {
            if (btn) btn.innerHTML = `${U.icon("close")} Error`;
        } finally {
            setTimeout(() => { if (btn) { btn.innerHTML = `${U.icon("save")} Guardar`; btn.disabled = false; } }, 1400);
        }
    }
    async function listarGuardados() {
        try {
            const dir = await U.getBaseDir("DisenoSonoro");
            const entries = await invoke("fs_read_dir", { path: dir });
            return entries.filter(e => e.isFile && e.name.endsWith(".sound.json")).map(e => e.name.replace(/\.sound\.json$/, "")).sort((a, b) => a.localeCompare(b));
        } catch (e) { return []; }
    }
    async function cargarDisco(filename) {
        try {
            const dir = await U.getBaseDir("DisenoSonoro");
            const bytes = await invoke("fs_read_file", { path: `${dir}/${filename}.sound.json` });
            Object.assign(S, JSON.parse(U.bytesToStr(bytes)));
            normalizeAll();
            S.archivoActual = filename; S.activaIdx = 0;
            render();
            refreshComboBadge();
        } catch (e) { alert("No se pudo cargar ese documento de diseño sonoro."); }
    }
    async function eliminarDisco(filename) {
        if (!confirm(`¿Eliminar "${filename}" definitivamente?`)) return;
        try {
            const dir = await U.getBaseDir("DisenoSonoro");
            await invoke("fs_remove", { path: `${dir}/${filename}.sound.json` });
            if (S.archivoActual === filename) S.archivoActual = null;
            abrirModalGuardados();
        } catch (e) {}
    }
    async function abrirModalGuardados() {
        const modal = document.getElementById("ds-modal-guardados");
        const body = document.getElementById("ds-modal-guardados-body");
        if (!modal || !body) return;
        modal.style.display = "flex"; body.innerHTML = "Cargando…";
        const nombres = await listarGuardados();
        body.innerHTML = nombres.length
            ? nombres.map(n => `<div class="gdd-std-row"><span class="gdd-std-name">${U.esc(n)}</span><button type="button" class="ui-btn sm gdd-mini-btn" data-open="${U.escAttr(n)}">Abrir</button><button type="button" class="ui-btn sm gdd-mini-btn gdd-tpl-delete-btn" data-del="${U.escAttr(n)}">${U.icon("delete")}</button></div>`).join("")
            : `<div class="gdd-placeholder-sm">Todavía no guardaste ningún documento de diseño sonoro.</div>`;
        body.querySelectorAll("[data-open]").forEach(b => b.onclick = () => { cargarDisco(b.dataset.open); modal.style.display = "none"; });
        body.querySelectorAll("[data-del]").forEach(b => b.onclick = () => eliminarDisco(b.dataset.del));
    }

    function syncProyecto() {
        const meta = U.getProyectoMeta();
        S.titulo = meta.titulo;
        S.autor = meta.autor;
        const label = root && root.querySelector("#ds-proyecto-label");
        if (label) label.innerHTML = `${U.icon("folder")} ${S.titulo ? U.esc(S.titulo) + (S.autor ? ": " + U.esc(S.autor) : "") : "Sin título -- configúralo en \"Documento de Diseño\""}`;
        refreshComboBadge();
    }
    // NUEVO (pedido del usuario -- "las herramientas de preproducción no
    // están bien conectadas"): ver la nota gemela en guion.js -- mismo
    // cartelito de "vinculado a X" junto al título.
    async function refreshComboBadge() {
        const label = root && root.querySelector("#ds-proyecto-label");
        if (!label) return;
        const proj = await U.findLinkedProject("diseno-sonoro", S.archivoActual);
        const old = label.querySelector(".gn-combo-tag");
        if (old) old.remove();
        if (proj) label.insertAdjacentHTML("beforeend", ` <span class="gn-combo-tag" title="Vinculado al proyecto combinado &quot;${U.escAttr(proj.nombre)}&quot;">${U.icon("apps")} ${U.esc(proj.nombre)}</span>`);
    }

    // ── Tabla de cues (campos dinámicos por categoría) ──────────────────
    function renderCell(campo, q, j) {
        const val = q.valores[campo.id];
        if (campo.tipo === "check") {
            return `<td class="ds-td-check" title="${U.escAttr(campo.nombre)}"><input type="checkbox" data-vf="${campo.id}" data-j="${j}" ${val ? "checked" : ""}/></td>`;
        }
        if (campo.tipo === "desplegable") {
            return `<td class="ds-td-text"><select class="ui-inp gdd-select ds-cell-select" data-vf="${campo.id}" data-j="${j}">
                <option value=""></option>
                ${campo.opciones.map(o => `<option value="${U.escAttr(o)}"${val === o ? " selected" : ""}>${U.esc(o)}</option>`).join("")}
            </select></td>`;
        }
        if (campo.tipo === "desplegable_multi") {
            const sel = Array.isArray(val) ? val : [];
            return `<td class="ds-td-text"><select class="ui-inp gdd-select ds-cell-select-multi" multiple data-vf="${campo.id}" data-j="${j}" title="Ctrl/Cmd+clic para elegir varias">
                ${campo.opciones.map(o => `<option value="${U.escAttr(o)}"${sel.includes(o) ? " selected" : ""}>${U.esc(o)}</option>`).join("")}
            </select></td>`;
        }
        return `<td class="ds-td-rich"><div class="gdd-rich ds-cell-rich" contenteditable="true" data-vf="${campo.id}" data-j="${j}" data-placeholder="${U.escAttr(campo.nombre)}…">${val || ""}</div></td>`;
    }
    function renderCueRow(q, j, campos) {
        return `<tr class="ds-row" data-j="${j}">
            <td class="ds-td-add"><button type="button" class="ds-row-add" data-addafter="${j}" title="Insertar debajo">${U.icon("add")}</button></td>
            <td class="ds-td-text"><input class="ds-cell-input ds-cell-nombre" data-nombre="${j}" value="${U.escAttr(q.nombre)}" placeholder="Nombre del sonido"/></td>
            ${campos.map(f => renderCell(f, q, j)).join("")}
            <td class="ds-td-del"><button type="button" class="gn-bloque-del" data-cuedel="${j}" title="Borrar">${U.icon("close")}</button></td>
        </tr>`;
    }
    function renderCamposPanel(c) {
        return `<div class="ds-campos-panel" id="ds-campos-panel">
            ${c.campos.map((f, i) => `
                <div class="ds-campo-row" data-cf="${i}">
                    <input class="ui-inp gdd-input" data-campof="nombre" data-cf="${i}" value="${U.escAttr(f.nombre)}" placeholder="Nombre del campo"/>
                    <select class="ui-inp gdd-select" data-campof="tipo" data-cf="${i}">
                        ${FIELD_TYPES.map(([id, label]) => `<option value="${id}"${f.tipo === id ? " selected" : ""}>${label}</option>`).join("")}
                    </select>
                    <button type="button" class="gn-bloque-del" data-campodel="${i}" title="Borrar campo">${U.icon("close")}</button>
                    ${f.tipo === "desplegable" || f.tipo === "desplegable_multi" ? `
                    <textarea class="ds-campo-opciones" data-campof="opciones" data-cf="${i}" placeholder="Una opción por renglón">${U.esc((f.opciones || []).join("\n"))}</textarea>` : ""}
                </div>`).join("")}
            <button type="button" class="ui-btn sm gdd-mini-btn" id="ds-campo-add">${U.icon("add")} Agregar campo</button>
        </div>`;
    }

    // NUEVO (bug reportado -- "el diseño sonoro se queda trabado en el
    // botón gigante de 'Empezar', no pasa a ningún lado"): si algo dentro
    // de renderImpl() tira una excepción (un campo con datos corruptos de
    // una carga vieja, lo que sea) a mitad de armar el HTML nuevo,
    // root.innerHTML nunca llega a reasignarse -- lo que queda en pantalla
    // es lo último que SÍ se pintó bien, que la primera vez es
    // exactamente ese botón de "Empezar" (root.innerHTML del branch de
    // arriba, que si SE reasigna bien porque es HTML fijo sin nada
    // dinámico que pueda fallar) -- y como el error queda solo en la
    // consola de DevTools, se ve como si el botón "no hiciera nada" en vez
    // de como el error real que es. Esta envoltura garantiza que CUALQUIER
    // falla de aquí en más se vea en pantalla (con un botón para
    // reintentar) en vez de quedar en silencio.
    function render() {
        if (!root) return;
        try {
            renderImpl();
        } catch (e) {
            console.error("Diseño Sonoro: error al renderizar", e);
            root.innerHTML = `<div class="gdd-doc-error">No se pudo mostrar este documento (${U.esc(String((e && e.message) || e))}).<br><button type="button" class="ui-btn sm gdd-mini-btn" id="ds-render-retry" style="margin-top:8px">${U.icon("refresh")} Reintentar</button></div>`;
            const retry = document.getElementById("ds-render-retry");
            if (retry) retry.onclick = () => render();
        }
    }
    function renderImpl() {
        // Documento nuevo, sin tipo elegido todavía -- pedirlo antes de
        // mostrar cualquier otra cosa.
        if (S.tipoProyecto === null) {
            root.innerHTML = `<div class="gdd-result-empty"><div class="gdd-empty-icon">${U.icon("folder")}</div><div class="gdd-empty-text">Elige cómo organizar este documento para empezar</div><button type="button" class="ui-btn pri gdd-generate-btn" id="ds-elegir-tipo-btn" style="margin-top:10px">Empezar</button></div>`;
            const btn = document.getElementById("ds-elegir-tipo-btn");
            if (btn) btn.onclick = () => abrirModalInicial(render);
            return;
        }
        const c = S.categorias[S.activaIdx];
        root.innerHTML = `
            <div class="gn-root">
              <div class="gn-left">
                <div class="gn-left-scroll">
                  <div class="gn-proyecto-label" id="ds-proyecto-label" title="Se edita desde la pestaña &quot;Documento de Diseño&quot;">${U.icon("folder")} ${S.titulo ? U.esc(S.titulo) + (S.autor ? ": " + U.esc(S.autor) : "") : "Sin título -- configúralo en \"Documento de Diseño\""}</div>
                  ${S.tipoProyecto === "listas" ? `
                  <div class="gn-esc-list-title">Categorías <button type="button" class="ui-btn sm gdd-mini-btn" id="ds-add-cat">${U.icon("add")} Categoría</button></div>
                  <div class="gn-esc-list">
                    ${S.categorias.map((cc, i) => `
                        <div class="gn-esc-item${i === S.activaIdx ? " active" : ""}" data-idx="${i}">
                            <span>${U.esc(cc.nombre)} <span class="ds-cue-count">${cc.cues.length}</span></span>
                            <button type="button" class="gn-esc-del" data-del="${i}" title="Borrar categoría">${U.icon("close")}</button>
                        </div>`).join("")}
                  </div>` : `<div class="ds-lineal-tag">Proyecto lineal -- una sola lista, sin categorías.</div>`}
                </div>
                <div class="gn-left-footer">
                  <button type="button" class="ui-btn sm gdd-mini-btn" id="ds-new-btn" title="Diseño sonoro nuevo (no borra ningún archivo ya guardado)">${U.icon("add")}</button>
                  <button type="button" class="ui-btn sm gdd-mini-btn gn-footer-del" id="ds-delete-btn" title="Eliminar este documento">${U.icon("delete")}</button>
                  <button type="button" class="ui-btn sm gdd-mini-btn" id="ds-projects-btn">${U.icon("folder")} Mis documentos</button>
                  <div class="gn-save-menu-wrap">
                    <button type="button" class="ui-btn pri gdd-generate-btn" id="ds-save-btn">${U.icon("save")} Guardar ${U.icon("expand_more")}</button>
                    <div class="gn-save-menu hidden" id="ds-save-menu">
                      <button type="button" data-saveact="proyecto">${U.icon("save")} Guardar como proyecto</button>
                      <button type="button" data-saveact="descargar">${U.icon("download")} Descargar archivo (.${currentExt()})</button>
                      <button type="button" data-saveact="combinado">${U.icon("apps")} Proyecto combinado…</button>
                    </div>
                  </div>
                </div>
              </div>
              <div class="gn-right ds-right">
                ${c ? `
                <div class="ds-editor">
                  <div class="ds-editor-head">
                    ${S.tipoProyecto === "listas" ? `<input class="ui-inp gdd-input ds-cat-title" id="ds-cat-nombre" value="${U.escAttr(c.nombre)}" placeholder="Nombre de la categoría"/>` : ""}
                    <button type="button" class="ui-btn sm gdd-mini-btn" id="ds-campos-toggle">${U.icon("settings")} Campos (${c.campos.length})</button>
                  </div>
                  <label class="ds-rich-label">Notas generales<div class="gdd-rich ds-cat-notas" id="ds-cat-notas" contenteditable="true" data-placeholder="Referencias, tono, inspiración…">${c.notas || ""}</div></label>
                  <div class="ds-cues-title">Sonidos <span class="ds-cues-hint">pasa el mouse sobre una fila para insertar una debajo</span> <button type="button" class="ui-btn sm gdd-mini-btn" id="ds-add-cue">${U.icon("add")} Agregar al final</button></div>
                  <div class="ds-table-wrap">
                    <table class="ds-table">
                      <thead><tr>
                        <th class="ds-th-add"></th>
                        <th>Nombre</th>
                        ${c.campos.map(f => `<th title="${U.escAttr(f.nombre)}">${U.esc(f.nombre)}</th>`).join("")}
                        <th class="ds-th-del"></th>
                      </tr></thead>
                      <tbody>${c.cues.map((q, j) => renderCueRow(q, j, c.campos)).join("") || `<tr><td colspan="${c.campos.length + 3}"><div class="gdd-placeholder-sm">Sin sonidos todavía.</div></td></tr>`}</tbody>
                    </table>
                  </div>
                </div>` : `<div class="gdd-result-empty"><div class="gdd-empty-icon">${U.icon("folder")}</div><div class="gdd-empty-text">Agrega una categoría a la izquierda para empezar</div></div>`}
              </div>
            </div>
            <div class="gdd-result-toolbar gn-export-bar">
                <div class="gdd-toggle-group" id="ds-format-toggle">
                    <button type="button" class="ui-btn sm gdd-toggle-btn${!S.formato || S.formato === "notion" ? " active" : ""}" data-fmt="notion">Notion/Obsidian</button>
                    <button type="button" class="ui-btn sm gdd-toggle-btn${S.formato === "txt" ? " active" : ""}" data-fmt="txt">TXT</button>
                    <button type="button" class="ui-btn sm gdd-toggle-btn${S.formato === "csv" ? " active" : ""}" data-fmt="csv" title="Lista de sonidos, una fila por cada uno">CSV</button>
                </div>
                <button type="button" class="ui-btn sm gdd-mini-btn" id="ds-dl-btn">${U.icon("download")} Descargar</button>
                <button type="button" class="ui-btn sm gdd-copy-btn" id="ds-copy-btn">Copiar</button>
            </div>
            <div class="gdd-modal-overlay" id="ds-modal-guardados" style="display:none">
              <div class="gdd-modal">
                <div class="gdd-modal-header"><span>${U.icon("folder")} Mis documentos de diseño sonoro</span><button type="button" class="gdd-modal-close" id="ds-guardados-close">${U.icon("close")}</button></div>
                <div class="gdd-modal-body" id="ds-modal-guardados-body"></div>
              </div>
            </div>
            <div class="gdd-modal-overlay hidden" id="ds-campos-modal">
              <div class="gdd-modal ds-campos-modal-inner">
                <div class="gdd-modal-header"><span>${U.icon("settings")} Campos de esta ${S.tipoProyecto === "listas" ? "categoría" : "lista"}</span><button type="button" class="gdd-modal-close" id="ds-campos-close">${U.icon("close")}</button></div>
                <div class="gdd-modal-body">${c ? renderCamposPanel(c) : ""}</div>
              </div>
            </div>`;
        wire();
    }

    function wire() {
        const $ = id => document.getElementById(id);
        U.makeResizable(root.querySelector(".gn-left"), { key: "alejo-gdd-panelwidth-diseno-sonoro", edge: "right", min: 220, max: 420 });
        if (S.tipoProyecto === "listas") {
            $("ds-add-cat").onclick = () => { S.categorias.push(nuevaCategoria(undefined, PRESET_TIEMPO())); S.activaIdx = S.categorias.length - 1; scheduleAutosave(); render(); };
            root.querySelectorAll("[data-idx]").forEach(el => { el.onclick = ev => { if (ev.target.closest("[data-del]")) return; S.activaIdx = parseInt(el.dataset.idx, 10); render(); }; });
            root.querySelectorAll(".gn-esc-del").forEach(btn => {
                btn.onclick = ev => {
                    ev.stopPropagation();
                    const i = parseInt(btn.dataset.del, 10);
                    S.categorias.splice(i, 1);
                    if (!S.categorias.length) S.categorias.push(nuevaCategoria());
                    if (S.activaIdx >= S.categorias.length) S.activaIdx = Math.max(0, S.categorias.length - 1);
                    scheduleAutosave(); render();
                };
            });
        }
        const c = S.categorias[S.activaIdx];
        if (c) {
            const catNombreInp = $("ds-cat-nombre");
            if (catNombreInp) catNombreInp.oninput = e => { c.nombre = e.target.value; scheduleAutosave(); const item = root.querySelector(`.gn-esc-item[data-idx="${S.activaIdx}"] span`); if (item) item.firstChild.textContent = c.nombre + " "; };
            wireRichField($("ds-cat-notas"), () => { c.notas = $("ds-cat-notas").innerHTML; scheduleAutosave(); });
            $("ds-add-cue").onclick = () => { c.cues.push(nuevoCue()); scheduleAutosave(); render(); };

            root.querySelectorAll("[data-addafter]").forEach(btn => {
                btn.onclick = ev => {
                    ev.stopPropagation();
                    const j = parseInt(btn.dataset.addafter, 10);
                    c.cues.splice(j + 1, 0, nuevoCue());
                    scheduleAutosave(); render();
                };
            });
            root.querySelectorAll("[data-cuedel]").forEach(btn => {
                btn.onclick = () => {
                    c.cues.splice(parseInt(btn.dataset.cuedel, 10), 1);
                    scheduleAutosave(); render();
                };
            });
            root.querySelectorAll("[data-nombre]").forEach(inp => {
                inp.oninput = () => { c.cues[parseInt(inp.dataset.nombre, 10)].nombre = inp.value; scheduleAutosave(); };
            });
            root.querySelectorAll('[data-vf]').forEach(el => {
                const j = parseInt(el.dataset.j, 10);
                if (el.matches('input[type="checkbox"]')) {
                    el.onchange = () => { c.cues[j].valores[el.dataset.vf] = el.checked; scheduleAutosave(); };
                } else if (el.matches("select.ds-cell-select-multi")) {
                    el.onchange = () => { c.cues[j].valores[el.dataset.vf] = [...el.selectedOptions].map(o => o.value); scheduleAutosave(); };
                } else if (el.matches("select.ds-cell-select")) {
                    el.onchange = () => { c.cues[j].valores[el.dataset.vf] = el.value; scheduleAutosave(); };
                } else if (el.classList.contains("ds-cell-rich")) {
                    wireRichField(el, () => { c.cues[j].valores[el.dataset.vf] = el.innerHTML; scheduleAutosave(); });
                }
            });

            // ── Panel de campos (agregar/editar/borrar) ─────────────────
            const camposToggle = $("ds-campos-toggle"), camposModal = $("ds-campos-modal"), camposClose = $("ds-campos-close");
            if (camposToggle) camposToggle.onclick = () => camposModal.classList.remove("hidden");
            if (camposClose) camposClose.onclick = () => camposModal.classList.add("hidden");
            if (camposModal) camposModal.onclick = ev => { if (ev.target === camposModal) camposModal.classList.add("hidden"); };
            const camposAdd = $("ds-campo-add");
            if (camposAdd) camposAdd.onclick = () => { c.campos.push(nuevoCampo()); scheduleAutosave(); render(); camposModal.classList.remove("hidden"); };
            root.querySelectorAll("[data-campof]").forEach(el => {
                const i = parseInt(el.dataset.cf, 10);
                if (el.dataset.campof === "nombre") el.oninput = () => { c.campos[i].nombre = el.value; scheduleAutosave(); };
                else if (el.dataset.campof === "tipo") el.onchange = () => { c.campos[i].tipo = el.value; scheduleAutosave(); render(); camposModal.classList.remove("hidden"); };
                else if (el.dataset.campof === "opciones") el.oninput = () => { c.campos[i].opciones = el.value.split("\n").map(s => s.trim()).filter(Boolean); scheduleAutosave(); };
            });
            root.querySelectorAll("[data-campodel]").forEach(btn => {
                btn.onclick = () => { c.campos.splice(parseInt(btn.dataset.campodel, 10), 1); scheduleAutosave(); render(); camposModal.classList.remove("hidden"); };
            });
        }
        root.querySelectorAll("#ds-format-toggle [data-fmt]").forEach(btn => {
            btn.onclick = () => { S.formato = btn.dataset.fmt; scheduleAutosave(); root.querySelectorAll("#ds-format-toggle [data-fmt]").forEach(b => b.classList.toggle("active", b === btn)); };
        });
        $("ds-copy-btn").onclick = () => { window.AtelierClipboard.writeText(currentExport()).then(() => { $("ds-copy-btn").innerHTML = `${U.icon("check")} Copiado`; setTimeout(() => { if ($("ds-copy-btn")) $("ds-copy-btn").textContent = "Copiar"; }, 1200); }); };
        $("ds-dl-btn").onclick = () => {
            const name = `${U.slugFrom(S.titulo || "diseno-sonoro")}.${currentExt()}`;
            const blob = new Blob([currentExport()], { type: "text/plain" });
            const url = URL.createObjectURL(blob);
            const a = document.createElement("a");
            a.href = url; a.download = name;
            document.body.appendChild(a); a.click(); a.remove();
            setTimeout(() => URL.revokeObjectURL(url), 2000);
            U.notifyDownload(name);
        };
        $("ds-projects-btn").onclick = abrirModalGuardados;
        $("ds-guardados-close").onclick = () => { $("ds-modal-guardados").style.display = "none"; };
        $("ds-save-btn").onclick = ev => { ev.stopPropagation(); $("ds-save-menu").classList.toggle("hidden"); };
        $("ds-save-menu").querySelectorAll("[data-saveact]").forEach(btn => {
            btn.onclick = () => {
                $("ds-save-menu").classList.add("hidden");
                if (btn.dataset.saveact === "proyecto") guardarDisco();
                else if (btn.dataset.saveact === "descargar") $("ds-dl-btn").click();
                else if (btn.dataset.saveact === "combinado") U.openCombinedModal({ tipo: "diseno-sonoro", getCurrent: () => ({ filename: S.archivoActual, titulo: S.titulo || S.archivoActual }), onChange: refreshComboBadge });
            };
        });
        // NUEVO (pedido del usuario -- "el sistema de guardado necesita
        // también un botón de 'nuevo'"): nunca toca el disco -- vuelve a la
        // pantalla de "elegir tipo de proyecto" sin borrar nada guardado.
        $("ds-new-btn").onclick = () => {
            if (S.categorias.length && !confirm("¿Empezar un diseño sonoro nuevo? Los cambios sin guardar del actual se pierden (esto no borra ningún archivo ya guardado).")) return;
            S.tipoProyecto = null; S.categorias = []; S.activaIdx = 0; S.archivoActual = null;
            scheduleAutosave(); render();
        };
        $("ds-delete-btn").onclick = async () => {
            if (!S.archivoActual) {
                if (!confirm("Este documento todavía no se guardó en disco. ¿Empezar de nuevo (elegir tipo de proyecto otra vez) de todas formas?")) return;
                S.tipoProyecto = null; S.categorias = []; S.activaIdx = 0;
                scheduleAutosave(); render();
                return;
            }
            if (!confirm(`¿Eliminar "${S.archivoActual}" definitivamente? Esta acción no se puede deshacer.`)) return;
            try {
                const dir = await U.getBaseDir("DisenoSonoro");
                await invoke("fs_remove", { path: `${dir}/${S.archivoActual}.sound.json` });
            } catch (e) {}
            S.tipoProyecto = null; S.categorias = []; S.activaIdx = 0; S.archivoActual = null;
            scheduleAutosave(); render();
        };
    }

    function onDocClickCloseSaveMenu(ev) {
        const menu = document.getElementById("ds-save-menu");
        if (menu && !menu.classList.contains("hidden") && !ev.target.closest(".gn-save-menu-wrap")) menu.classList.add("hidden");
    }

    window.GDD_DOCS.register("diseno-sonoro", {
        async mount(container) {
            root = container;
            root.classList.add("gn-container");
            loadAutosave();
            normalizeAll();
            syncProyecto();
            await U.preloadIcons(ICONS);
            document.addEventListener("click", onDocClickCloseSaveMenu);
            render();
            refreshComboBadge(); // ver la nota gemela en guion.js
        },
        onShow: syncProyecto,
        open(filename) { return cargarDisco(filename); },
        unmount() { clearTimeout(saveDebounce); document.removeEventListener("click", onDocClickCloseSaveMenu); },
    });
})();
