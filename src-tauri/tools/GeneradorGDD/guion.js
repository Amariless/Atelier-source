// guion.js: Documento "Guion" (guion de diálogos por escena, formato de
// videojuego/cine) dentro de Documentos de Diseño. Ver window.GDD_DOCS en
// ui.js para el sistema de pestañas que carga este archivo.
//
// Modelo simple y plano a propósito -- una lista de escenas, cada una con
// un encabezado (INT./EXT. - LUGAR - MOMENTO, convención estándar de
// guion) y una secuencia de bloques (acción o diálogo). Exporta a
// Fountain (formato de texto plano estándar de la industria -- cualquier
// programa de guionismo lo lee), además de Notion/Obsidian/TXT.
//
// NUEVO (pedido del usuario -- "parece perezoso, mira las funciones
// avanzadas que tienen herramientas como Story Architect"): se agregó lo
// que un guionista realmente usa de ese tipo de herramientas más allá de
// "escribir texto en cajas" --
//   · roster de personajes (nombre + descripción/arco) con autocompletado
//     en el campo PERSONAJE de cada diálogo,
//   · estado por escena (Borrador/Revisión/Final) + color de rotulado,
//   · notas/beat de la escena (separadas del contenido real, para planear
//     antes de escribir),   · reordenar escenas arrastrando (igual que las columnas de Sistema),
//   · duplicar escena,   · estimación de páginas/minutos de metraje (convención estándar de la
//     industria: ~1 página = ~1 minuto de pantalla, ~235 palabras/página).
(function () {
    const U = window.GDD_DOCS.utils;
    const AUTOSAVE_KEY = "alejo-gdd-guion-autosave";
    const ICONS = ["folder", "add", "close", "save", "check", "download", "content_copy", "delete", "apps", "refresh", "expand_more"];
    const ESTADOS = [
        { id: "borrador", label: "Borrador", abbr: "BOR" },
        { id: "revision", label: "Revisión", abbr: "REV" },
        { id: "final", label: "Final", abbr: "FIN" },
    ];
    const COLORES = ["", "#ef4444", "#f59e0b", "#eab308", "#22c55e", "#06b6d4", "#3b82f6", "#a855f7", "#ec4899"];

    const S = {
        titulo: "", autor: "",
        escenas: [],
        personajes: [],
        vista: "escenas", // "escenas" | "personajes"
        activaIdx: 0,
        archivoActual: null,
        formato: "notion",
        // NUEVO (pedido del usuario -- "guion parece muy cuadriculada,
        // se supone que es guion general"): el encabezado INT./EXT./LUGAR/
        // MOMENTO es una convención específica de cine/TV -- para un
        // proyecto que no es una película (un juego, un audiodrama, un
        // cómic) obligar ese formato se siente rígido sin sentido. En modo
        // "libre" cada escena es solo un título de texto simple.
        formatoEscena: "cine", // "cine" | "libre"
        // NUEVO (pedido del usuario -- "esto se define por primera vez al
        // crear el proyecto... y que todas las escenas después de esa
        // estén con ese formato, no que puedan haber algunas en formato
        // cine y otras en libre"): true en cuanto el usuario elige por
        // primera vez -- antes de eso, crear la primera escena dispara un
        // popup obligatorio (ver abrirModalFormatoInicial).
        formatoElegido: false,
    };
    let root = null;
    let saveDebounce = null;

    function nuevaEscena() {
        return { encabezado: { tipo: "INT.", lugar: "", momento: "DÍA" }, titulo: "", bloques: [], estado: "borrador", color: "", notas: "" };
    }
    function nuevoBloque(tipo) {
        if (tipo === "dialogo") return { tipo: "dialogo", personaje: "", texto: "", acotacion: "" };
        // Bloque de "Elección" (rama de diálogo) -- inspirado en
        // herramientas de narrativa interactiva tipo Twine/ink, para
        // cuando el guion es de un juego con decisiones del jugador en
        // vez de una escena lineal de cine.
        if (tipo === "eleccion") return { tipo: "eleccion", texto: "", destino: "" };
        return { tipo: "accion", texto: "" };
    }
    function nuevoPersonaje() { return { nombre: "", descripcion: "" }; }

    function normalizeAll() {
        S.escenas.forEach(e => {
            if (e.estado === undefined) e.estado = "borrador";
            if (e.color === undefined) e.color = "";
            if (e.notas === undefined) e.notas = "";
            if (e.titulo === undefined) e.titulo = "";
        });
        if (!Array.isArray(S.personajes)) S.personajes = [];
        if (S.vista !== "personajes") S.vista = "escenas";
        if (S.formatoEscena !== "libre") S.formatoEscena = "cine";
        // guiones guardados ANTES de este cambio ya tienen escenas -- no
        // tiene sentido volver a preguntarles el formato.
        if (S.formatoElegido === undefined) S.formatoElegido = S.escenas.length > 0;
    }
    function abrirModalFormatoInicial(onDone) {
        const overlay = document.createElement("div");
        overlay.className = "gdd-modal-overlay";
        overlay.innerHTML = `
            <div class="gdd-modal gn-formato-modal">
                <div class="gdd-modal-header"><span>¿Qué formato de escena usa este guion?</span><button type="button" class="gdd-modal-close" id="gn-formato-close">${U.icon("close")}</button></div>
                <div class="gdd-modal-body">
                    <p class="gn-formato-modal-hint">Se aplica a TODAS las escenas de este guion, para que no queden mezcladas -- se puede cambiar después desde el botón de formato en el panel izquierdo.</p>
                    <button type="button" class="gn-formato-opt" data-fmt="cine">
                        <strong>Formato cine</strong>
                        <span>INT./EXT. - LUGAR - MOMENTO, la convención estándar de cine y TV.</span>
                    </button>
                    <button type="button" class="gn-formato-opt" data-fmt="libre">
                        <strong>Formato libre</strong>
                        <span>Solo un título de texto por escena -- para juegos, audio, cómics, o cualquier proyecto que no sea cine.</span>
                    </button>
                </div>
            </div>`;
        document.body.appendChild(overlay);
        // FIX (bug reportado -- "no hay una X para cerrarlo sin añadir
        // nada"): cerrar (X, Escape, o clic en el fondo) NO llama a
        // onDone() -- no se crea la escena y no se fija S.formatoElegido,
        // así que la próxima vez que se intente agregar una escena vuelve
        // a preguntar en vez de quedar en un estado a medio elegir.
        const close = () => { overlay.remove(); document.removeEventListener("keydown", onKeydown); };
        function onKeydown(ev) { if (ev.key === "Escape") close(); }
        document.addEventListener("keydown", onKeydown);
        overlay.addEventListener("click", ev => { if (ev.target === overlay) close(); });
        overlay.querySelector("#gn-formato-close").onclick = close;
        overlay.querySelectorAll("[data-fmt]").forEach(btn => btn.onclick = () => {
            S.formatoEscena = btn.dataset.fmt;
            S.formatoElegido = true;
            close();
            onDone();
        });
    }

    function scheduleAutosave() {
        clearTimeout(saveDebounce);
        saveDebounce = setTimeout(() => {
            try { localStorage.setItem(AUTOSAVE_KEY, JSON.stringify(S)); } catch (e) {}
        }, 400);
    }
    function loadAutosave() {
        try {
            const raw = localStorage.getItem(AUTOSAVE_KEY);
            if (!raw) return false;
            Object.assign(S, JSON.parse(raw));
            return true;
        } catch (e) { return false; }
    }

    // ── Estimación de páginas / minutos de metraje ──────────────────────
    // Convención estándar de guion: ~235 palabras por página, ~1 página
    // por minuto de pantalla -- una estimación gruesa pero es LA regla de
    // oro que usa toda la industria para calcular duración a partir de un
    // guion escrito.
    function estimateStats() {
        let words = 0;
        S.escenas.forEach(e => e.bloques.forEach(b => {
            words += (b.texto || "").trim().split(/\s+/).filter(Boolean).length;
            if (b.tipo === "dialogo") words += (b.personaje || "").trim() ? 1 : 0;
        }));
        const paginas = words / 235;
        return { words, paginas, minutos: paginas };
    }

    // ── Exportado ────────────────────────────────────────────────────
    // En modo "libre" el encabezado es solo el título de texto que
    // haya puesto el usuario -- en modo "cine" sigue siendo la convención
    // INT./EXT. - LUGAR - MOMENTO de siempre.
    function encabezadoTexto(escena) {
        if (S.formatoEscena === "libre") return escena.titulo && escena.titulo.trim() ? escena.titulo.trim() : "Escena sin título";
        const e = escena.encabezado;
        const partes = [e.tipo || "INT.", (e.lugar || "LUGAR SIN NOMBRE").toUpperCase(), "-", e.momento || "DÍA"];
        return partes.join(" ");
    }
    function estadoInfo(id) { return ESTADOS.find(s => s.id === id) || ESTADOS[0]; }

    function exportFountain() {
        const lineas = [];
        if (S.titulo) { lineas.push(`Title: ${S.titulo}`); if (S.autor) lineas.push(`Author: ${S.autor}`); lineas.push(""); }
        S.escenas.forEach(e => {
            lineas.push(encabezadoTexto(e));
            if (e.notas && e.notas.trim()) lineas.push(`[[${e.notas.trim()}]]`);
            lineas.push("");
            e.bloques.forEach(b => {
                if (b.tipo === "accion") {
                    if (b.texto.trim()) { lineas.push(b.texto.trim()); lineas.push(""); }
                } else if (b.tipo === "eleccion") {
                    if (!b.texto.trim()) return;
                    lineas.push(`[[${b.texto.trim()}${b.destino && b.destino.trim() ? " -> " + b.destino.trim() : ""}]]`);
                    lineas.push("");
                } else {
                    if (!b.personaje.trim()) return;
                    lineas.push(b.personaje.trim().toUpperCase());
                    if (b.acotacion && b.acotacion.trim()) lineas.push(`(${b.acotacion.trim()})`);
                    lineas.push(b.texto.trim() || "...");
                    lineas.push("");
                }
            });
        });
        return lineas.join("\n");
    }

    function exportTxt() {
        const lineas = [];
        if (S.titulo) lineas.push(S.titulo.toUpperCase());
        if (S.autor) lineas.push(`por ${S.autor}`);
        lineas.push("");
        if (S.personajes.length) {
            lineas.push("PERSONAJES"); lineas.push("-".repeat(40));
            S.personajes.forEach(p => { if (p.nombre.trim()) lineas.push(`  ${p.nombre.trim().toUpperCase()}${p.descripcion ? `: ${p.descripcion.trim()}` : ""}`); });
            lineas.push("");
        }
        S.escenas.forEach((e, i) => {
            lineas.push(`ESCENA ${i + 1} - ${encabezadoTexto(e)} [${estadoInfo(e.estado).label}]`);
            lineas.push("-".repeat(40));
            if (e.notas && e.notas.trim()) { lineas.push(`  Nota: ${e.notas.trim()}`); }
            e.bloques.forEach(b => {
                if (b.tipo === "accion") {
                    if (b.texto.trim()) lineas.push(b.texto.trim());
                } else if (b.tipo === "eleccion") {
                    if (!b.texto.trim()) return;
                    lineas.push(`  > ${b.texto.trim()}${b.destino && b.destino.trim() ? ` (lleva a: ${b.destino.trim()})` : ""}`);
                } else {
                    if (!b.personaje.trim()) return;
                    lineas.push(`  ${b.personaje.trim().toUpperCase()}${b.acotacion ? ` (${b.acotacion.trim()})` : ""}:`);
                    lineas.push(`    ${b.texto.trim() || "..."}`);
                }
            });
            lineas.push("");
        });
        return lineas.join("\n");
    }

    // Notion/Obsidian: mismo markdown de encabezados + citas para diálogo
    // que ya usa el resto de esta herramienta -- se ve prolijo importado
    // en cualquiera de los dos.
    function exportMd() {
        const lineas = [`# ${S.titulo || "Guion sin título"}`];
        if (S.autor) lineas.push(`*por ${S.autor}*`);
        lineas.push("");
        if (S.personajes.length) {
            lineas.push("## Personajes");
            S.personajes.forEach(p => { if (p.nombre.trim()) lineas.push(`- **${p.nombre.trim()}**${p.descripcion ? `: ${p.descripcion.trim()}` : ""}`); });
            lineas.push("");
        }
        S.escenas.forEach((e, i) => {
            lineas.push(`## Escena ${i + 1} - ${encabezadoTexto(e)} \`${estadoInfo(e.estado).label}\``);
            if (e.notas && e.notas.trim()) lineas.push(`> **Nota:** ${e.notas.trim()}`);
            e.bloques.forEach(b => {
                if (b.tipo === "accion") {
                    if (b.texto.trim()) lineas.push(b.texto.trim());
                } else if (b.tipo === "eleccion") {
                    if (!b.texto.trim()) return;
                    lineas.push(`- 🔀 ${b.texto.trim()}${b.destino && b.destino.trim() ? ` → *${b.destino.trim()}*` : ""}`);
                } else {
                    if (!b.personaje.trim()) return;
                    lineas.push(`**${b.personaje.trim().toUpperCase()}**${b.acotacion ? ` *(${b.acotacion.trim()})*` : ""}`);
                    lineas.push(`> ${b.texto.trim() || "..."}`);
                }
            });
            lineas.push("");
        });
        return lineas.join("\n");
    }

    function currentExport() {
        if (S.formato === "fountain") return exportFountain();
        if (S.formato === "txt") return exportTxt();
        return exportMd();
    }
    function currentExt() {
        return S.formato === "fountain" ? "fountain" : (S.formato === "txt" ? "txt" : "md");
    }

    // ── Disco ────────────────────────────────────────────────────────
    async function guardarDisco() {
        const btn = document.getElementById("gn-save-btn");
        try {
            if (btn) { btn.disabled = true; btn.textContent = "Guardando…"; }
            const dir = await U.getBaseDir("Guiones");
            await invoke("fs_mkdir", { path: dir });
            let filename = S.archivoActual;
            if (!filename) {
                const base = U.slugFrom(S.titulo || "guion");
                filename = base;
                let n = 2;
                while (await invoke("fs_exists", { path: `${dir}/${filename}.guion.json` })) { filename = `${base}-${n}`; n++; }
            }
            await invoke("fs_write_file", { path: `${dir}/${filename}.guion.json`, data: U.strToBytes(JSON.stringify(S, null, 2)) });
            S.archivoActual = filename;
            if (btn) btn.innerHTML = `${U.icon("check")} Guardado`;
            refreshComboBadge();
        } catch (e) {
            console.error("Guion: error guardando", e);
            if (btn) btn.innerHTML = `${U.icon("close")} Error`;
        } finally {
            setTimeout(() => { if (btn) { btn.innerHTML = `${U.icon("save")} Guardar`; btn.disabled = false; } }, 1400);
        }
    }
    async function listarGuardados() {
        try {
            const dir = await U.getBaseDir("Guiones");
            const entries = await invoke("fs_read_dir", { path: dir });
            return entries.filter(e => e.isFile && e.name.endsWith(".guion.json")).map(e => e.name.replace(/\.guion\.json$/, "")).sort((a, b) => a.localeCompare(b));
        } catch (e) { return []; }
    }
    async function cargarDisco(filename) {
        try {
            const dir = await U.getBaseDir("Guiones");
            const bytes = await invoke("fs_read_file", { path: `${dir}/${filename}.guion.json` });
            Object.assign(S, JSON.parse(U.bytesToStr(bytes)));
            normalizeAll();
            S.archivoActual = filename;
            S.activaIdx = 0;
            render();
            refreshComboBadge();
        } catch (e) { alert("No se pudo cargar ese guion."); }
    }
    async function eliminarDisco(filename) {
        if (!confirm(`¿Eliminar "${filename}" definitivamente?`)) return;
        try {
            const dir = await U.getBaseDir("Guiones");
            await invoke("fs_remove", { path: `${dir}/${filename}.guion.json` });
            if (S.archivoActual === filename) S.archivoActual = null;
            abrirModalGuardados();
        } catch (e) {}
    }
    async function abrirModalGuardados() {
        const modal = document.getElementById("gn-modal-guardados");
        const body = document.getElementById("gn-modal-guardados-body");
        if (!modal || !body) return;
        modal.style.display = "flex";
        body.innerHTML = "Cargando…";
        const nombres = await listarGuardados();
        body.innerHTML = nombres.length
            ? nombres.map(n => `
                <div class="gdd-std-row">
                    <span class="gdd-std-name">${U.esc(n)}</span>
                    <button type="button" class="ui-btn sm gdd-mini-btn" data-open="${U.escAttr(n)}">Abrir</button>
                    <button type="button" class="ui-btn sm gdd-mini-btn gdd-tpl-delete-btn" data-del="${U.escAttr(n)}">${U.icon("delete")}</button>
                </div>`).join("")
            : `<div class="gdd-placeholder-sm">Todavía no guardaste ningún guion.</div>`;
        body.querySelectorAll("[data-open]").forEach(b => b.onclick = () => { cargarDisco(b.dataset.open); modal.style.display = "none"; });
        body.querySelectorAll("[data-del]").forEach(b => b.onclick = () => eliminarDisco(b.dataset.del));
    }

    // NUEVO (bug reportado -- "el panel izquierdo con título/autor se va
    // acumulando en cada pestaña"): ya no hay una caja editable propia aquí
    // -- título/autor se leen de la pestaña "Documento de Diseño" (la
    // única fuente editable, ver getProyectoMeta en ui.js) y se muestran
    // de solo lectura. syncProyecto() los actualiza sin rehacer todo el
    // panel (no hay que perder lo que el usuario esté escribiendo en el
    // resto del panel solo porque cambió el título en otra pestaña).
    function syncProyecto() {
        const meta = U.getProyectoMeta();
        S.titulo = meta.titulo;
        S.autor = meta.autor;
        const label = root && root.querySelector("#gn-proyecto-label");
        if (label) label.innerHTML = `${U.icon("folder")} ${S.titulo ? U.esc(S.titulo) + (S.autor ? ": " + U.esc(S.autor) : "") : "Sin título -- configúralo en \"Documento de Diseño\""}`;
        refreshComboBadge();
    }
    // NUEVO (pedido del usuario -- "las herramientas de preproducción no
    // están bien conectadas"): antes la única forma de saber si ESTE
    // guion ya estaba vinculado a un proyecto combinado era abrir ese
    // modal a ciegas. Este cartelito aparece solo, al lado del título,
    // apenas detecta el vínculo -- y desaparece solo si se desvincula.
    async function refreshComboBadge() {
        const label = root && root.querySelector("#gn-proyecto-label");
        if (!label) return;
        const proj = await U.findLinkedProject("guion", S.archivoActual);
        const old = label.querySelector(".gn-combo-tag");
        if (old) old.remove();
        if (proj) label.insertAdjacentHTML("beforeend", ` <span class="gn-combo-tag" title="Vinculado al proyecto combinado &quot;${U.escAttr(proj.nombre)}&quot;">${U.icon("apps")} ${U.esc(proj.nombre)}</span>`);
    }

    // ── Render ───────────────────────────────────────────────────────
    function render() {
        if (!root) return;
        const e = S.escenas[S.activaIdx];
        root.innerHTML = `
            <div class="gn-root">
              <div class="gn-left">
                <div class="gn-left-scroll">
                  <div class="gn-proyecto-label" id="gn-proyecto-label" title="Se edita desde la pestaña &quot;Documento de Diseño&quot;">${U.icon("folder")} ${S.titulo ? U.esc(S.titulo) + (S.autor ? ": " + U.esc(S.autor) : "") : "Sin título -- configúralo en \"Documento de Diseño\""}</div>
                  <div class="gdd-toggle-group gn-view-toggle">
                    <button type="button" class="ui-btn sm gdd-toggle-btn${S.vista === "escenas" ? " active" : ""}" id="gn-view-escenas">Escenas</button>
                    <button type="button" class="ui-btn sm gdd-toggle-btn${S.vista === "personajes" ? " active" : ""}" id="gn-view-personajes">Personajes${S.personajes.length ? ` (${S.personajes.length})` : ""}</button>
                  </div>
                  ${S.formatoElegido ? `
                  <div class="gdd-toggle-group gn-formato-toggle" title="Cine: convención INT./EXT. - LUGAR - MOMENTO. Libre: solo un título de texto, para guiones de juego/audio/cómic que no son cine. Cambiarlo se aplica a TODAS las escenas.">
                    <button type="button" class="ui-btn sm gdd-toggle-btn${S.formatoEscena !== "libre" ? " active" : ""}" id="gn-fmt-cine">Formato cine</button>
                    <button type="button" class="ui-btn sm gdd-toggle-btn${S.formatoEscena === "libre" ? " active" : ""}" id="gn-fmt-libre">Formato libre</button>
                  </div>` : ""}
                  ${S.vista === "personajes" ? renderPersonajesList() : renderEscenasList()}
                </div>
                <div class="gn-left-footer">
                  <button type="button" class="ui-btn sm gdd-mini-btn" id="gn-new-btn" title="Guion nuevo (no borra ningún archivo ya guardado)">${U.icon("add")}</button>
                  <button type="button" class="ui-btn sm gdd-mini-btn gn-footer-del" id="gn-delete-btn" title="Eliminar este guion">${U.icon("delete")}</button>
                  <button type="button" class="ui-btn sm gdd-mini-btn" id="gn-projects-btn">${U.icon("folder")} Mis guiones</button>
                  <div class="gn-save-menu-wrap">
                    <button type="button" class="ui-btn pri gdd-generate-btn" id="gn-save-btn">${U.icon("save")} Guardar ${U.icon("expand_more")}</button>
                    <div class="gn-save-menu hidden" id="gn-save-menu">
                      <button type="button" data-saveact="proyecto">${U.icon("save")} Guardar como proyecto</button>
                      <button type="button" data-saveact="descargar">${U.icon("download")} Descargar archivo (.${currentExt()})</button>
                      <button type="button" data-saveact="combinado">${U.icon("apps")} Proyecto combinado…</button>
                    </div>
                  </div>
                </div>
              </div>
              <div class="gn-right">
                ${e ? `
                <div class="gn-esc-editor">
                  ${S.formatoEscena === "libre" ? `
                  <div class="gdd-field"><label class="gdd-label">Título de la escena</label><input class="ui-inp gdd-input" id="gn-enc-titulo" value="${U.escAttr(e.titulo)}" placeholder="Ej: El jugador encuentra la llave"/></div>
                  ` : `
                  <div class="gdd-field-row gdd-field-row--3">
                    <div class="gdd-field"><label class="gdd-label">Tipo</label>
                      <select class="ui-inp gdd-select" id="gn-enc-tipo">
                        <option value="INT."${e.encabezado.tipo === "INT." ? " selected" : ""}>INT.</option>
                        <option value="EXT."${e.encabezado.tipo === "EXT." ? " selected" : ""}>EXT.</option>
                        <option value="INT./EXT."${e.encabezado.tipo === "INT./EXT." ? " selected" : ""}>INT./EXT.</option>
                      </select>
                    </div>
                    <div class="gdd-field"><label class="gdd-label">Lugar</label><input class="ui-inp gdd-input" id="gn-enc-lugar" value="${U.escAttr(e.encabezado.lugar)}" placeholder="TALLER DEL PROTAGONISTA"/></div>
                    <div class="gdd-field"><label class="gdd-label">Momento</label><input class="ui-inp gdd-input" id="gn-enc-momento" value="${U.escAttr(e.encabezado.momento)}" placeholder="DÍA"/></div>
                  </div>
                  `}
                  <div class="gn-esc-meta-row">
                    <div class="gdd-field"><label class="gdd-label">Estado</label>
                      <select class="ui-inp gdd-select" id="gn-enc-estado">
                        ${ESTADOS.map(s => `<option value="${s.id}"${e.estado === s.id ? " selected" : ""}>${s.label}</option>`).join("")}
                      </select>
                    </div>
                    <div class="gdd-field"><label class="gdd-label">Color</label>
                      <div class="gn-color-swatches" id="gn-color-swatches">
                        ${COLORES.map(c => `<button type="button" class="gn-color-swatch${e.color === c ? " active" : ""}" data-color="${c}" style="${c ? `background:${c}` : "background:transparent;border-style:dashed"}" title="${c || "Sin color"}"></button>`).join("")}
                      </div>
                    </div>
                    <button type="button" class="ui-btn sm gdd-mini-btn gn-dup-btn" id="gn-dup-esc" title="Duplicar esta escena">${U.icon("content_copy")} Duplicar</button>
                  </div>
                  <textarea class="gn-esc-notas" id="gn-esc-notas" placeholder="Notas / beat de esta escena (qué tiene que pasar, propósito narrativo…): no sale en el guion final">${U.esc(e.notas)}</textarea>
                  <div class="gn-bloques" id="gn-bloques">
                    ${e.bloques.map((b, j) => renderBloque(b, j)).join("") || `<div class="gdd-placeholder-sm">Agrega acción o diálogo abajo.</div>`}
                  </div>
                  <div class="gn-add-row">
                    <button type="button" class="ui-btn sm gdd-mini-btn" id="gn-add-accion">${U.icon("add")} Acción</button>
                    <button type="button" class="ui-btn sm gdd-mini-btn" id="gn-add-dialogo">${U.icon("add")} Diálogo</button>
                    <button type="button" class="ui-btn sm gdd-mini-btn" id="gn-add-eleccion" title="Rama de diálogo con opciones (para guiones de juego con decisiones del jugador)">${U.icon("add")} Elección</button>
                  </div>
                </div>` : `<div class="gdd-result-empty"><div class="gdd-empty-icon">${U.icon("folder")}</div><div class="gdd-empty-text">Agrega una escena a la izquierda para empezar</div></div>`}
              </div>
            </div>
            <datalist id="gn-personajes-datalist">${S.personajes.map(p => p.nombre.trim() ? `<option value="${U.escAttr(p.nombre.trim().toUpperCase())}">` : "").join("")}</datalist>
            ${exportBarHtml()}
            <div class="gdd-modal-overlay" id="gn-modal-guardados" style="display:none">
              <div class="gdd-modal">
                <div class="gdd-modal-header"><span>${U.icon("folder")} Mis guiones guardados</span><button type="button" class="gdd-modal-close" id="gn-guardados-close">${U.icon("close")}</button></div>
                <div class="gdd-modal-body" id="gn-modal-guardados-body"></div>
              </div>
            </div>`;
        wire();
    }

    function renderEscenasList() {
        return `
            <div class="gn-esc-list-title">Escenas <button type="button" class="ui-btn sm gdd-mini-btn" id="gn-add-esc">${U.icon("add")} Escena</button></div>
            <div class="gn-esc-list" id="gn-esc-list">
                ${S.escenas.map((es, i) => `
                    <div class="gn-esc-item${i === S.activaIdx ? " active" : ""}" data-idx="${i}" draggable="true" style="${es.color ? `border-left-color:${es.color}` : ""}">
                        <span class="gn-esc-item-txt">${i + 1}. ${U.esc(encabezadoTexto(es))}</span>
                        <span class="gn-esc-badge gn-esc-badge--${es.estado}">${estadoInfo(es.estado).abbr}</span>
                        <button type="button" class="gn-esc-del" data-del="${i}" title="Borrar escena">${U.icon("close")}</button>
                    </div>`).join("") || `<div class="gdd-placeholder-sm">Sin escenas todavía.</div>`}
            </div>`;
    }
    function renderPersonajesList() {
        return `
            <div class="gn-esc-list-title">Personajes <button type="button" class="ui-btn sm gdd-mini-btn" id="gn-add-personaje">${U.icon("add")} Personaje</button></div>
            <button type="button" class="ui-btn sm gdd-mini-btn gn-sync-btn" id="gn-sync-personajes" title="Suma los personajes del proyecto combinado vinculado (si hay uno) con los de aquí -- nunca borra ninguno">${U.icon("refresh")} Sincronizar con proyecto combinado</button>
            <div class="gn-personajes-list" id="gn-personajes-list">
                ${S.personajes.map((p, i) => `
                    <div class="gn-personaje-card" data-i="${i}">
                        <div class="gn-personaje-card-head">
                            <input class="ui-inp gdd-input" data-pf="nombre" data-i="${i}" value="${U.escAttr(p.nombre)}" placeholder="NOMBRE DEL PERSONAJE"/>
                            <button type="button" class="gn-esc-del" data-pdel="${i}" title="Borrar personaje">${U.icon("close")}</button>
                        </div>
                        <textarea class="gn-personaje-desc" data-pf="descripcion" data-i="${i}" placeholder="Descripción, motivación, arco…">${U.esc(p.descripcion)}</textarea>
                    </div>`).join("") || `<div class="gdd-placeholder-sm">Sin personajes todavía -- se usan para autocompletar el campo PERSONAJE en los diálogos.</div>`}
            </div>`;
    }

    function renderBloque(b, j) {
        if (b.tipo === "accion") {
            return `<div class="gn-bloque gn-bloque--accion" data-j="${j}">
                <textarea class="gn-bloque-txt" data-j="${j}" placeholder="Descripción de la acción…">${U.esc(b.texto)}</textarea>
                <button type="button" class="gn-bloque-del" data-j="${j}">${U.icon("close")}</button>
            </div>`;
        }
        if (b.tipo === "eleccion") {
            return `<div class="gn-bloque gn-bloque--eleccion" data-j="${j}">
                <div class="gn-bloque-elc-head">
                    <span class="gn-bloque-elc-tag">Elección</span>
                    <input class="ui-inp gdd-input gn-eleccion-destino" data-j="${j}" value="${U.escAttr(b.destino)}" placeholder="Lleva a… (opcional)"/>
                    <button type="button" class="gn-bloque-del" data-j="${j}">${U.icon("close")}</button>
                </div>
                <textarea class="gn-bloque-txt" data-j="${j}" placeholder="Texto de la opción que ve el jugador…">${U.esc(b.texto)}</textarea>
            </div>`;
        }
        return `<div class="gn-bloque gn-bloque--dialogo" data-j="${j}">
            <div class="gn-bloque-dlg-head">
                <input class="ui-inp gdd-input gn-personaje" list="gn-personajes-datalist" data-j="${j}" value="${U.escAttr(b.personaje)}" placeholder="PERSONAJE"/>
                <input class="ui-inp gdd-input gn-acotacion" data-j="${j}" value="${U.escAttr(b.acotacion)}" placeholder="(acotación, opcional)"/>
                <button type="button" class="gn-bloque-del" data-j="${j}">${U.icon("close")}</button>
            </div>
            <textarea class="gn-bloque-txt" data-j="${j}" placeholder="Línea de diálogo…">${U.esc(b.texto)}</textarea>
        </div>`;
    }

    function exportBarHtml() {
        const stats = estimateStats();
        window.AtelierStatus?.setContext("GeneradorGDD",
            `Guion · ≈ ${stats.paginas.toFixed(1)} pág. · ${stats.words} palabras`);
        return `
        <div class="gdd-result-toolbar gn-export-bar">
            <div class="gdd-toggle-group" id="gn-format-toggle">
                <button type="button" class="ui-btn sm gdd-toggle-btn${S.formato === "notion" || S.formato === undefined ? " active" : ""}" data-fmt="notion">Notion/Obsidian</button>
                <button type="button" class="ui-btn sm gdd-toggle-btn${S.formato === "fountain" ? " active" : ""}" data-fmt="fountain">Fountain (.fountain)</button>
                <button type="button" class="ui-btn sm gdd-toggle-btn${S.formato === "txt" ? " active" : ""}" data-fmt="txt">TXT</button>
            </div>
            <span class="gn-stats" title="Estimación estándar de la industria: ~235 palabras por página, ~1 página por minuto de pantalla">≈ ${stats.paginas.toFixed(1)} pág. · ≈ ${Math.max(1, Math.round(stats.minutos))} min · ${stats.words} palabras</span>
            <button type="button" class="ui-btn sm gdd-mini-btn" id="gn-dl-btn">${U.icon("download")} Descargar</button>
            <button type="button" class="ui-btn sm gdd-copy-btn" id="gn-copy-btn">Copiar</button>
        </div>`;
    }

    function wire() {
        const $ = id => document.getElementById(id);
        U.makeResizable(root.querySelector(".gn-left"), { key: "alejo-gdd-panelwidth-guion", edge: "right", min: 220, max: 420 });
        $("gn-view-escenas").onclick = () => { S.vista = "escenas"; render(); };
        $("gn-view-personajes").onclick = () => { S.vista = "personajes"; render(); };

        if (S.vista === "personajes") {
            $("gn-add-personaje").onclick = () => { S.personajes.push(nuevoPersonaje()); scheduleAutosave(); render(); };
            $("gn-sync-personajes").onclick = sincronizarPersonajesProyecto;
            root.querySelectorAll("[data-pdel]").forEach(btn => btn.onclick = () => { S.personajes.splice(parseInt(btn.dataset.pdel, 10), 1); scheduleAutosave(); render(); });
            root.querySelectorAll("[data-pf]").forEach(el => {
                el.oninput = () => { S.personajes[parseInt(el.dataset.i, 10)][el.dataset.pf] = el.value; scheduleAutosave(); if (el.dataset.pf === "nombre") { const badge = $("gn-view-personajes"); if (badge) badge.textContent = `Personajes${S.personajes.length ? ` (${S.personajes.length})` : ""}`; } };
            });
        } else {
            $("gn-add-esc").onclick = () => {
                const crear = () => { S.escenas.push(nuevaEscena()); S.activaIdx = S.escenas.length - 1; scheduleAutosave(); render(); };
                if (S.escenas.length === 0 && !S.formatoElegido) abrirModalFormatoInicial(crear);
                else crear();
            };
            root.querySelectorAll(".gn-esc-item[data-idx]").forEach(el => {
                el.onclick = ev => { if (ev.target.closest("[data-del]")) return; S.activaIdx = parseInt(el.dataset.idx, 10); render(); };
            });
            root.querySelectorAll(".gn-esc-del").forEach(btn => {
                btn.onclick = ev => {
                    ev.stopPropagation();
                    const i = parseInt(btn.dataset.del, 10);
                    S.escenas.splice(i, 1);
                    if (S.activaIdx >= S.escenas.length) S.activaIdx = Math.max(0, S.escenas.length - 1);
                    scheduleAutosave(); render();
                };
            });
            // Reordenar escenas arrastrando (mismo patrón que las
            // columnas arrastrables de Sistema).
            let dragIdx = null;
            root.querySelectorAll(".gn-esc-item[draggable]").forEach(el => {
                el.addEventListener("dragstart", () => { dragIdx = parseInt(el.dataset.idx, 10); el.classList.add("dragging"); });
                el.addEventListener("dragend", () => el.classList.remove("dragging"));
                el.addEventListener("dragover", ev => { ev.preventDefault(); el.classList.add("drag-over"); });
                el.addEventListener("dragleave", () => el.classList.remove("drag-over"));
                el.addEventListener("drop", ev => {
                    ev.preventDefault();
                    el.classList.remove("drag-over");
                    const dropIdx = parseInt(el.dataset.idx, 10);
                    if (dragIdx === null || dragIdx === dropIdx) return;
                    const wasActive = S.escenas[S.activaIdx];
                    const [moved] = S.escenas.splice(dragIdx, 1);
                    S.escenas.splice(dropIdx, 0, moved);
                    S.activaIdx = S.escenas.indexOf(wasActive);
                    scheduleAutosave(); render();
                });
            });
        }

        // Alternar entre formato de cine (INT./EXT./LUGAR/MOMENTO) y
        // formato libre (solo título) -- pedido del usuario ("guion parece
        // muy cuadriculada... se supone que es guion general").
        const fmtCineBtn = $("gn-fmt-cine"), fmtLibreBtn = $("gn-fmt-libre");
        if (fmtCineBtn) fmtCineBtn.onclick = () => { S.formatoEscena = "cine"; scheduleAutosave(); render(); };
        if (fmtLibreBtn) fmtLibreBtn.onclick = () => { S.formatoEscena = "libre"; scheduleAutosave(); render(); };

        const e = S.escenas[S.activaIdx];
        if (e && S.vista === "escenas") {
            const syncListLabel = () => { const item = root.querySelector(`.gn-esc-item[data-idx="${S.activaIdx}"] .gn-esc-item-txt`); if (item) item.textContent = `${S.activaIdx + 1}. ${encabezadoTexto(e)}`; };
            if (S.formatoEscena === "libre") {
                $("gn-enc-titulo").oninput = ev => { e.titulo = ev.target.value; scheduleAutosave(); syncListLabel(); };
            } else {
                $("gn-enc-tipo").onchange = ev => { e.encabezado.tipo = ev.target.value; scheduleAutosave(); render(); };
                $("gn-enc-lugar").oninput = ev => { e.encabezado.lugar = ev.target.value; scheduleAutosave(); syncListLabel(); };
                $("gn-enc-momento").oninput = ev => { e.encabezado.momento = ev.target.value; scheduleAutosave(); };
            }
            $("gn-enc-estado").onchange = ev => { e.estado = ev.target.value; scheduleAutosave(); render(); };
            root.querySelectorAll("[data-color]").forEach(btn => {
                btn.onclick = () => { e.color = btn.dataset.color; scheduleAutosave(); render(); };
            });
            $("gn-dup-esc").onclick = () => {
                const copia = JSON.parse(JSON.stringify(e));
                S.escenas.splice(S.activaIdx + 1, 0, copia);
                S.activaIdx = S.activaIdx + 1;
                scheduleAutosave(); render();
            };
            $("gn-esc-notas").oninput = ev => { e.notas = ev.target.value; scheduleAutosave(); };
            $("gn-add-accion").onclick = () => { e.bloques.push(nuevoBloque("accion")); scheduleAutosave(); render(); };
            $("gn-add-dialogo").onclick = () => { e.bloques.push(nuevoBloque("dialogo")); scheduleAutosave(); render(); };
            $("gn-add-eleccion").onclick = () => { e.bloques.push(nuevoBloque("eleccion")); scheduleAutosave(); render(); };
            root.querySelectorAll(".gn-bloque-del").forEach(btn => btn.onclick = () => { e.bloques.splice(parseInt(btn.dataset.j, 10), 1); scheduleAutosave(); render(); });
            root.querySelectorAll(".gn-bloque-txt").forEach(ta => ta.oninput = () => { e.bloques[parseInt(ta.dataset.j, 10)].texto = ta.value; scheduleAutosave(); });
            root.querySelectorAll(".gn-eleccion-destino").forEach(inp => inp.oninput = () => { e.bloques[parseInt(inp.dataset.j, 10)].destino = inp.value; scheduleAutosave(); });
            root.querySelectorAll(".gn-personaje").forEach(inp => inp.oninput = () => { e.bloques[parseInt(inp.dataset.j, 10)].personaje = inp.value; scheduleAutosave(); });
            root.querySelectorAll(".gn-acotacion").forEach(inp => inp.oninput = () => { e.bloques[parseInt(inp.dataset.j, 10)].acotacion = inp.value; scheduleAutosave(); });
        }
        root.querySelectorAll("#gn-format-toggle [data-fmt]").forEach(btn => {
            btn.onclick = () => { S.formato = btn.dataset.fmt; scheduleAutosave(); root.querySelectorAll("#gn-format-toggle [data-fmt]").forEach(b => b.classList.toggle("active", b === btn)); };
        });
        $("gn-copy-btn").onclick = () => { window.AtelierClipboard.writeText(currentExport()).then(() => { $("gn-copy-btn").innerHTML = `${U.icon("check")} Copiado`; setTimeout(() => { if ($("gn-copy-btn")) $("gn-copy-btn").textContent = "Copiar"; }, 1200); }); };
        $("gn-dl-btn").onclick = () => {
            const name = `${U.slugFrom(S.titulo || "guion")}.${currentExt()}`;
            const blob = new Blob([currentExport()], { type: "text/plain" });
            const url = URL.createObjectURL(blob);
            const a = document.createElement("a");
            a.href = url; a.download = name;
            document.body.appendChild(a); a.click(); a.remove();
            setTimeout(() => URL.revokeObjectURL(url), 2000);
            U.notifyDownload(name);
        };
        $("gn-projects-btn").onclick = abrirModalGuardados;
        $("gn-guardados-close").onclick = () => { $("gn-modal-guardados").style.display = "none"; };
        // NUEVO (pedido del usuario -- "haz que sean más fáciles de leer
        // con 3 botones (eliminar / mis [herramienta] / guardar), y que
        // dentro de guardar uno elija si quiere que sea el proyecto en
        // sí, o solo descargar el archivo, o crearlo como proyecto
        // combinado"): "Guardar" pasó de un botón único a un menú.
        $("gn-save-btn").onclick = ev => { ev.stopPropagation(); $("gn-save-menu").classList.toggle("hidden"); };
        $("gn-save-menu").querySelectorAll("[data-saveact]").forEach(btn => {
            btn.onclick = () => {
                $("gn-save-menu").classList.add("hidden");
                if (btn.dataset.saveact === "proyecto") guardarDisco();
                else if (btn.dataset.saveact === "descargar") $("gn-dl-btn").click();
                else if (btn.dataset.saveact === "combinado") U.openCombinedModal({ tipo: "guion", getCurrent: () => ({ filename: S.archivoActual, titulo: S.titulo || S.archivoActual }), onChange: refreshComboBadge });
            };
        });
        // NUEVO (pedido del usuario -- "el sistema de guardado necesita
        // también un botón de 'nuevo'"): antes la ÚNICA forma de empezar
        // de cero era "Eliminar" -- que además de vaciar el contenido sin
        // guardar, si HABÍA un archivo guardado lo BORRABA de disco. Un
        // "Nuevo" de verdad nunca toca el disco -- solo limpia lo que está
        // editando ahora mismo, dejando cualquier guion ya guardado
        // intacto (el próximo "Guardar" simplemente crea un archivo
        // nuevo, ya que archivoActual queda en null).
        $("gn-new-btn").onclick = () => {
            if ((S.escenas.length || S.personajes.length) && !confirm("¿Empezar un guion nuevo? Los cambios sin guardar del actual se pierden (esto no borra ningún archivo ya guardado).")) return;
            S.escenas = []; S.personajes = []; S.activaIdx = 0; S.archivoActual = null; S.formatoElegido = false;
            scheduleAutosave(); render();
        };
        $("gn-delete-btn").onclick = async () => {
            if (!S.archivoActual) {
                if (!S.escenas.length && !S.personajes.length) return;
                if (!confirm("Este guion todavía no se guardó en disco. ¿Vaciar todo el contenido actual de todas formas?")) return;
                S.escenas = []; S.personajes = []; S.activaIdx = 0; S.formatoElegido = false;
                scheduleAutosave(); render();
                return;
            }
            if (!confirm(`¿Eliminar "${S.archivoActual}" definitivamente? Esta acción no se puede deshacer.`)) return;
            try {
                const dir = await U.getBaseDir("Guiones");
                await invoke("fs_remove", { path: `${dir}/${S.archivoActual}.guion.json` });
            } catch (e) {}
            S.escenas = []; S.personajes = []; S.activaIdx = 0; S.archivoActual = null; S.formatoElegido = false;
            scheduleAutosave(); render();
        };
    }

    // Mezcla el roster de personajes de este guion con el de un
    // proyecto combinado (si este guion está vinculado a alguno) -- suma
    // lo que falte de cada lado, nunca borra. Ver GDD_DOCS.utils en ui.js.
    async function sincronizarPersonajesProyecto() {
        if (!S.archivoActual) { alert("Guarda este guion primero -- solo se puede sincronizar un documento ya guardado."); return; }
        const projects = await U.listCombinedProjects();
        const proj = projects.find(p => p.documentos && p.documentos.guion === S.archivoActual);
        if (!proj) { alert("Este guion todavía no está vinculado a ningún proyecto combinado -- usa el botón \"Proyecto combinado\" primero."); return; }
        S.personajes = U.mergeRosterWithProject(S.personajes, proj);
        await U.saveCombinedProjectManifest(proj);
        scheduleAutosave();
        render();
    }

    // Cierra el menú de "Guardar" al hacer clic afuera -- registrado UNA
    // sola vez en mount() (no en cada render(), que se repite cada
    // tecla) para no ir acumulando listeners en document.
    function onDocClickCloseSaveMenu(ev) {
        const menu = document.getElementById("gn-save-menu");
        if (menu && !menu.classList.contains("hidden") && !ev.target.closest(".gn-save-menu-wrap")) menu.classList.add("hidden");
    }

    window.GDD_DOCS.register("guion", {
        async mount(container) {
            root = container;
            root.classList.add("gn-container");
            // Ya no se crea una primera escena automáticamente --
            // eso pasaba por alto el popup de elegir formato. Ahora la
            // lista arranca vacía y el primer clic en "+ Escena" es el que
            // dispara el popup (ver abrirModalFormatoInicial).
            loadAutosave();
            normalizeAll();
            syncProyecto();
            await U.preloadIcons(ICONS);
            document.addEventListener("click", onDocClickCloseSaveMenu);
            render();
            // syncProyecto() de arriba corrió ANTES de este render() (el
            // template inicial ya arranca con el título/autor correctos
            // sin necesitarlo) -- pero #gn-proyecto-label todavía no
            // existía en ese momento, así que el cartel de proyecto
            // combinado se perdió esa primera pasada. Se repite aquí, ya
            // con el DOM armado.
            refreshComboBadge();
        },
        onShow: syncProyecto,
        // Puente para "Abrir" desde el modal de Proyecto combinado
        // de OTRA pestaña -- ver openLinkedDoc en ui.js.
        open(filename) { return cargarDisco(filename); },
        unmount() { clearTimeout(saveDebounce); document.removeEventListener("click", onDocClickCloseSaveMenu); },
    });
})();
