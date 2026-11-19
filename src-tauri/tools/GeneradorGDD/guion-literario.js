// guion-literario.js: Documento "Guion Literario" (tratamiento narrativo
// en prosa, por capítulos/escenas) + roster de Personajes con fichas
// ricas (historia, físico, actitud, biografía, imagen…) y un visualizador
// de relaciones entre ellos, al estilo de Story Architect. Ver
// window.GDD_DOCS en ui.js.
(function () {
    const U = window.GDD_DOCS.utils;
    const AUTOSAVE_KEY = "alejo-gdd-litscript-autosave";
    const ICONS = ["folder", "add", "close", "save", "check", "download", "apps", "fit_screen", "menu_book", "content_copy", "image", "delete", "expand_more"];
    let _focoActivo = false;
    const ESTADOS = [
        { id: "borrador", label: "Borrador", abbr: "BOR" },
        { id: "revision", label: "Revisión", abbr: "REV" },
        { id: "final", label: "Final", abbr: "FIN" },
    ];
    // NUEVO (pedido del usuario -- "mejora el apartado de personajes...
    // con subtítulos como historia, información personal, físico, vida,
    // actitud, biografía... uno elige qué ponerle"): lista sugerida de
    // secciones -- el usuario elige cuáles agregar, no son obligatorias.
    const SECCIONES_SUGERIDAS = ["Historia", "Información personal", "Físico", "Vida", "Actitud", "Biografía", "Motivación", "Arco narrativo", "Relaciones clave", "Secretos"];

    const S = {
        titulo: "", autor: "",
        capitulos: [],
        personajes: [],
        relaciones: [], // { id, a: idPersonaje, b: idPersonaje, tipo }
        vista: "capitulos", // "capitulos" | "personajes"
        activaIdx: 0,
        activaPersonajeIdx: 0,
        archivoActual: null,
        formato: "notion",
    };
    let root = null;
    let saveDebounce = null;
    let inputDebounce = null;

    function nuevoCapitulo() { return { titulo: `Capítulo ${S.capitulos.length + 1}`, contenido: "", estado: "borrador", notas: "" }; }
    function nuevoPersonaje() { return { id: "pj" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), nombre: "", imagen: null, secciones: [] }; }
    function nuevaSeccion(titulo) { return { id: "s" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), titulo: titulo || "Nueva sección", contenido: "" }; }
    function normalizeAll() {
        S.capitulos.forEach(c => {
            if (c.estado === undefined) c.estado = "borrador";
            if (c.notas === undefined) c.notas = "";
            delete c.metaPalabras; // NUEVO: se eliminó "Meta" (pedido del usuario -- "quita eso de meta")
        });
        if (!Array.isArray(S.personajes)) S.personajes = [];
        S.personajes.forEach(p => { if (!Array.isArray(p.secciones)) p.secciones = []; if (p.imagen === undefined) p.imagen = null; });
        if (!Array.isArray(S.relaciones)) S.relaciones = [];
        if (S.vista !== "personajes") S.vista = "capitulos";
    }
    function wordCount(txt) { return (txt || "").trim().split(/\s+/).filter(Boolean).length; }
    function estadoInfo(id) { return ESTADOS.find(s => s.id === id) || ESTADOS[0]; }
    function totalStats() {
        const words = S.capitulos.reduce((sum, c) => sum + wordCount(c.contenido), 0);
        return { words, minutos: Math.max(1, Math.round(words / 220)) }; // ~220 palabras/min de lectura promedio
    }

    // ── Modo enfoque (Ulysses/Scrivener "Composition Mode") ─────────────
    function toggleFoco() {
        _focoActivo = !_focoActivo;
        render();
        if (_focoActivo) document.addEventListener("keydown", onFocoKeydown);
        else document.removeEventListener("keydown", onFocoKeydown);
    }
    function onFocoKeydown(ev) {
        if (ev.key === "Escape" && _focoActivo) { toggleFoco(); }
    }

    // ── Modo lectura (Scrivener "Compile"/"Scrivenings") ─────────────────
    function abrirModoLectura() {
        const old = document.getElementById("gl-lectura-overlay");
        if (old) old.remove();
        const ov = document.createElement("div");
        ov.className = "gl-lectura-overlay";
        ov.id = "gl-lectura-overlay";
        ov.innerHTML = `
            <div class="gl-lectura-toolbar">
                <span class="gl-lectura-title">${U.esc(S.titulo || "Guion literario")}${S.autor ? `: ${U.esc(S.autor)}` : ""}</span>
                <button type="button" class="ui-btn sm gdd-mini-btn" id="gl-lectura-close">${U.icon("close")} Cerrar</button>
            </div>
            <div class="gl-lectura-body">
                ${S.capitulos.map(c => `
                    <section class="gl-lectura-cap">
                        <h2>${U.esc(c.titulo || "Sin título")}</h2>
                        <p>${U.esc(c.contenido || "(vacío)").replace(/\n\n+/g, "</p><p>").replace(/\n/g, "<br>")}</p>
                    </section>`).join("")}
            </div>`;
        document.body.appendChild(ov);
        const close = () => { ov.remove(); document.removeEventListener("keydown", onLecturaKeydown); };
        function onLecturaKeydown(ev) { if (ev.key === "Escape") close(); }
        document.addEventListener("keydown", onLecturaKeydown);
        ov.querySelector("#gl-lectura-close").onclick = close;
    }

    // ── Zoom del editor (Ctrl + scroll) ─────────────────────────────────
    let _zoom = 100;
    function wireZoom(el) {
        el.onwheel = ev => {
            if (!ev.ctrlKey) return;
            ev.preventDefault();
            _zoom = Math.max(60, Math.min(200, _zoom + (ev.deltaY < 0 ? 5 : -5)));
            el.style.fontSize = `${_zoom}%`;
        };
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

    function richToText(html) {
        if (!html) return "";
        const tmp = document.createElement("div");
        tmp.innerHTML = html;
        return (tmp.textContent || "").trim();
    }

    function exportMd() {
        const l = [`# ${S.titulo || "Guion literario sin título"}`];
        if (S.autor) l.push(`*por ${S.autor}*`);
        l.push("");
        if (S.personajes.length) {
            l.push("## Personajes");
            S.personajes.forEach(p => {
                l.push(`### ${p.nombre || "(sin nombre)"}`);
                p.secciones.forEach(s => { const t = richToText(s.contenido); if (t) { l.push(`**${s.titulo}:** ${t}`); } });
                l.push("");
            });
        }
        S.capitulos.forEach(c => {
            l.push(`## ${c.titulo || "Sin título"} \`${estadoInfo(c.estado).label}\``);
            if (c.notas && c.notas.trim()) l.push(`> **Sinopsis:** ${c.notas.trim()}`);
            l.push("");
            l.push(c.contenido || "*(vacío)*"); l.push("");
        });
        return l.join("\n");
    }
    function exportTxt() {
        const l = [];
        if (S.titulo) l.push(S.titulo.toUpperCase());
        if (S.autor) l.push(`por ${S.autor}`);
        l.push("");
        if (S.personajes.length) {
            l.push("PERSONAJES"); l.push("=".repeat(30));
            S.personajes.forEach(p => {
                l.push(p.nombre.toUpperCase() || "(SIN NOMBRE)");
                p.secciones.forEach(s => { const t = richToText(s.contenido); if (t) l.push(`  ${s.titulo}: ${t}`); });
                l.push("");
            });
        }
        S.capitulos.forEach(c => {
            l.push(`${(c.titulo || "Sin título").toUpperCase()} [${estadoInfo(c.estado).label}]`); l.push("=".repeat(30));
            if (c.notas && c.notas.trim()) { l.push(`Sinopsis: ${c.notas.trim()}`); l.push(""); }
            l.push(c.contenido || ""); l.push(""); l.push("");
        });
        return l.join("\n");
    }
    function currentExport() { return S.formato === "txt" ? exportTxt() : exportMd(); }

    // ── Exportar a .docx ─────────────────────────────────────────────
    // Un .docx real (formato OOXML -- un ZIP
    // con XML adentro), armado a mano sin librerías externas. Se usan
    // entradas ZIP sin comprimir ("stored") para no depender de que el
    // WebView tenga CompressionStream -- Word abre perfecto un ZIP con
    // compresión 0, es parte válida del formato.
    function crc32(bytes) {
        let c, crcTable = crc32.table;
        if (!crcTable) {
            crcTable = crc32.table = [];
            for (let n = 0; n < 256; n++) {
                c = n;
                for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
                crcTable[n] = c >>> 0;
            }
        }
        let crc = 0 ^ (-1);
        for (let i = 0; i < bytes.length; i++) crc = (crc >>> 8) ^ crcTable[(crc ^ bytes[i]) & 0xFF];
        return (crc ^ (-1)) >>> 0;
    }
    function buildZip(files) {
        // files: [{ name, data: Uint8Array }]
        const enc = new TextEncoder();
        const localParts = [], centralParts = [];
        let offset = 0;
        files.forEach(f => {
            const nameBytes = enc.encode(f.name);
            const crc = crc32(f.data);
            const size = f.data.length;
            const local = new Uint8Array(30 + nameBytes.length);
            const lv = new DataView(local.buffer);
            lv.setUint32(0, 0x04034b50, true); lv.setUint16(4, 20, true); lv.setUint16(6, 0, true); lv.setUint16(8, 0, true);
            lv.setUint16(10, 0, true); lv.setUint16(12, 0, true); lv.setUint32(14, crc, true);
            lv.setUint32(18, size, true); lv.setUint32(22, size, true); lv.setUint16(26, nameBytes.length, true); lv.setUint16(28, 0, true);
            local.set(nameBytes, 30);
            localParts.push(local, f.data);

            const central = new Uint8Array(46 + nameBytes.length);
            const cv = new DataView(central.buffer);
            cv.setUint32(0, 0x02014b50, true); cv.setUint16(4, 20, true); cv.setUint16(6, 20, true); cv.setUint16(8, 0, true);
            cv.setUint16(10, 0, true); cv.setUint16(12, 0, true); cv.setUint16(14, 0, true); cv.setUint32(16, crc, true);
            cv.setUint32(20, size, true); cv.setUint32(24, size, true); cv.setUint16(28, nameBytes.length, true);
            cv.setUint16(30, 0, true); cv.setUint16(32, 0, true); cv.setUint16(34, 0, true); cv.setUint16(36, 0, true);
            cv.setUint32(38, 0, true); cv.setUint32(42, offset, true);
            central.set(nameBytes, 46);
            centralParts.push(central);
            offset += local.length + f.data.length;
        });
        const centralStart = offset;
        let centralSize = 0;
        centralParts.forEach(c => centralSize += c.length);
        const end = new Uint8Array(22);
        const ev = new DataView(end.buffer);
        ev.setUint32(0, 0x06054b50, true); ev.setUint16(4, 0, true); ev.setUint16(6, 0, true);
        ev.setUint16(8, files.length, true); ev.setUint16(10, files.length, true);
        ev.setUint32(12, centralSize, true); ev.setUint32(16, centralStart, true); ev.setUint16(20, 0, true);
        const all = [...localParts, ...centralParts, end];
        const total = all.reduce((n, a) => n + a.length, 0);
        const out = new Uint8Array(total);
        let p = 0;
        all.forEach(a => { out.set(a, p); p += a.length; });
        return out;
    }
    function xmlEsc(s) { return String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"); }
    function docxParagraphs(text, opts) {
        opts = opts || {};
        const lines = String(text || "").split(/\n+/);
        return lines.map(line => {
            const props = opts.heading ? `<w:pPr><w:pStyle w:val="Heading${opts.heading}"/></w:pPr>` : "";
            return `<w:p>${props}<w:r><w:t xml:space="preserve">${xmlEsc(line)}</w:t></w:r></w:p>`;
        }).join("");
    }
    function buildDocxXml() {
        let body = "";
        body += `<w:p><w:pPr><w:pStyle w:val="Title"/></w:pPr><w:r><w:t>${xmlEsc(S.titulo || "Guion literario sin título")}</w:t></w:r></w:p>`;
        if (S.autor) body += `<w:p><w:r><w:rPr><w:i/></w:rPr><w:t>por ${xmlEsc(S.autor)}</w:t></w:r></w:p>`;
        if (S.personajes.length) {
            body += `<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Personajes</w:t></w:r></w:p>`;
            S.personajes.forEach(p => {
                body += `<w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr><w:r><w:t>${xmlEsc(p.nombre || "(sin nombre)")}</w:t></w:r></w:p>`;
                p.secciones.forEach(s => {
                    const t = richToText(s.contenido);
                    if (t) body += `<w:p><w:r><w:rPr><w:b/></w:rPr><w:t>${xmlEsc(s.titulo)}: </w:t></w:r><w:r><w:t xml:space="preserve">${xmlEsc(t)}</w:t></w:r></w:p>`;
                });
            });
        }
        S.capitulos.forEach(c => {
            body += `<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>${xmlEsc(c.titulo || "Sin título")}</w:t></w:r></w:p>`;
            if (c.notas && c.notas.trim()) body += `<w:p><w:r><w:rPr><w:i/></w:rPr><w:t xml:space="preserve">Sinopsis: ${xmlEsc(c.notas.trim())}</w:t></w:r></w:p>`;
            body += docxParagraphs(c.contenido);
        });
        return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
<w:body>${body}<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr></w:body>
</w:document>`;
    }
    async function exportarDocx() {
        const enc = new TextEncoder();
        const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/></Types>`;
        const rootRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`;
        const docRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`;
        const styles = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
<w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:pPr/><w:rPr><w:b/><w:sz w:val="56"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:pPr><w:spacing w:before="360" w:after="120"/></w:pPr><w:rPr><w:b/><w:sz w:val="32"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:pPr><w:spacing w:before="240" w:after="80"/></w:pPr><w:rPr><w:b/><w:sz w:val="26"/></w:rPr></w:style>
</w:styles>`;
        const zipBytes = buildZip([
            { name: "[Content_Types].xml", data: enc.encode(contentTypes) },
            { name: "_rels/.rels", data: enc.encode(rootRels) },
            { name: "word/_rels/document.xml.rels", data: enc.encode(docRels) },
            { name: "word/styles.xml", data: enc.encode(styles) },
            { name: "word/document.xml", data: enc.encode(buildDocxXml()) },
        ]);
        const name = `${U.slugFrom(S.titulo || "guion-literario")}.docx`;
        const blob = new Blob([zipBytes], { type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url; a.download = name;
        document.body.appendChild(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 2000);
        U.notifyDownload(name);
    }

    async function guardarDisco() {
        const btn = document.getElementById("gl-save-btn");
        try {
            if (btn) { btn.disabled = true; btn.textContent = "Guardando…"; }
            const dir = await U.getBaseDir("GuionesLiterarios");
            await invoke("fs_mkdir", { path: dir });
            let filename = S.archivoActual;
            if (!filename) {
                const base = U.slugFrom(S.titulo || "guion-literario");
                filename = base; let n = 2;
                while (await invoke("fs_exists", { path: `${dir}/${filename}.litscript.json` })) { filename = `${base}-${n}`; n++; }
            }
            await invoke("fs_write_file", { path: `${dir}/${filename}.litscript.json`, data: U.strToBytes(JSON.stringify(S, null, 2)) });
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
            const dir = await U.getBaseDir("GuionesLiterarios");
            const entries = await invoke("fs_read_dir", { path: dir });
            return entries.filter(e => e.isFile && e.name.endsWith(".litscript.json")).map(e => e.name.replace(/\.litscript\.json$/, "")).sort((a, b) => a.localeCompare(b));
        } catch (e) { return []; }
    }
    async function cargarDisco(filename) {
        try {
            const dir = await U.getBaseDir("GuionesLiterarios");
            const bytes = await invoke("fs_read_file", { path: `${dir}/${filename}.litscript.json` });
            Object.assign(S, JSON.parse(U.bytesToStr(bytes)));
            normalizeAll();
            S.archivoActual = filename; S.activaIdx = 0;
            render();
            refreshComboBadge();
        } catch (e) { alert("No se pudo cargar ese guion literario."); }
    }
    async function eliminarDisco(filename) {
        if (!confirm(`¿Eliminar "${filename}" definitivamente?`)) return;
        try {
            const dir = await U.getBaseDir("GuionesLiterarios");
            await invoke("fs_remove", { path: `${dir}/${filename}.litscript.json` });
            if (S.archivoActual === filename) S.archivoActual = null;
            abrirModalGuardados();
        } catch (e) {}
    }
    async function abrirModalGuardados() {
        const modal = document.getElementById("gl-modal-guardados");
        const body = document.getElementById("gl-modal-guardados-body");
        if (!modal || !body) return;
        modal.style.display = "flex"; body.innerHTML = "Cargando…";
        const nombres = await listarGuardados();
        body.innerHTML = nombres.length
            ? nombres.map(n => `<div class="gdd-std-row"><span class="gdd-std-name">${U.esc(n)}</span><button type="button" class="ui-btn sm gdd-mini-btn" data-open="${U.escAttr(n)}">Abrir</button><button type="button" class="ui-btn sm gdd-mini-btn gdd-tpl-delete-btn" data-del="${U.escAttr(n)}">${U.icon("close")}</button></div>`).join("")
            : `<div class="gdd-placeholder-sm">Todavía no guardaste ningún guion literario.</div>`;
        body.querySelectorAll("[data-open]").forEach(b => b.onclick = () => { cargarDisco(b.dataset.open); modal.style.display = "none"; });
        body.querySelectorAll("[data-del]").forEach(b => b.onclick = () => eliminarDisco(b.dataset.del));
    }

    function syncProyecto() {
        const meta = U.getProyectoMeta();
        S.titulo = meta.titulo;
        S.autor = meta.autor;
        const label = root && root.querySelector("#gl-proyecto-label");
        if (label) label.innerHTML = `${U.icon("folder")} ${S.titulo ? U.esc(S.titulo) + (S.autor ? ": " + U.esc(S.autor) : "") : "Sin título -- configúralo en \"Documento de Diseño\""}`;
        refreshComboBadge();
    }
    // NUEVO (pedido del usuario -- "las herramientas de preproducción no
    // están bien conectadas"): ver la nota gemela en guion.js -- mismo
    // cartelito de "vinculado a X" junto al título.
    async function refreshComboBadge() {
        const label = root && root.querySelector("#gl-proyecto-label");
        if (!label) return;
        const proj = await U.findLinkedProject("guion-literario", S.archivoActual);
        const old = label.querySelector(".gn-combo-tag");
        if (old) old.remove();
        if (proj) label.insertAdjacentHTML("beforeend", ` <span class="gn-combo-tag" title="Vinculado al proyecto combinado &quot;${U.escAttr(proj.nombre)}&quot;">${U.icon("apps")} ${U.esc(proj.nombre)}</span>`);
    }

    // ── Personajes (fichas ricas + imagen) ──────────────────────────────
    function renderPersonajesList() {
        return `
            <div class="gn-esc-list-title">Personajes <button type="button" class="ui-btn sm gdd-mini-btn" id="gl-add-personaje">${U.icon("add")} Personaje</button></div>
            <button type="button" class="ui-btn sm gdd-mini-btn gn-sync-btn" id="gl-sync-personajes" title="Suma los personajes del proyecto combinado vinculado (si hay uno) con los de aquí -- nunca borra ninguno">${U.icon("refresh")} Sincronizar con proyecto combinado</button>
            <div class="gn-esc-list">
                ${S.personajes.map((p, i) => `
                    <div class="gn-esc-item${i === S.activaPersonajeIdx ? " active" : ""}" data-pidx="${i}">
                        ${p.imagen ? `<img class="gl-pj-thumb" src="${p.imagen}" alt=""/>` : `<span class="gl-pj-thumb gl-pj-thumb--empty">${U.icon("image")}</span>`}
                        <span class="gn-esc-item-txt">${U.esc(p.nombre || "Sin nombre")}</span>
                        <button type="button" class="gn-esc-del" data-pdel="${i}" title="Borrar personaje">${U.icon("close")}</button>
                    </div>`).join("") || `<div class="gdd-placeholder-sm">Sin personajes todavía.</div>`}
            </div>`;
    }
    function renderPersonajeEditor(p) {
        return `
            <div class="gl-pj-editor">
              <div class="gl-pj-head">
                <label class="gl-pj-img-picker" id="gl-pj-img-picker">
                    ${p.imagen ? `<img src="${p.imagen}" alt=""/>` : `<span>${U.icon("image")}<br>Imagen</span>`}
                    <input type="file" accept="image/*" id="gl-pj-img-input" class="hidden"/>
                </label>
                <input class="ui-inp gdd-input gl-pj-nombre" id="gl-pj-nombre" value="${U.escAttr(p.nombre)}" placeholder="Nombre del personaje"/>
              </div>
              <div class="ds-cues-title">Secciones
                <div class="gl-pj-sec-add-wrap">
                    <select class="ui-inp gdd-select" id="gl-pj-sec-preset">
                        <option value="">+ Agregar sección…</option>
                        ${SECCIONES_SUGERIDAS.map(s => `<option value="${U.escAttr(s)}">${U.esc(s)}</option>`).join("")}
                        <option value="__custom__">Personalizada…</option>
                    </select>
                </div>
              </div>
              <div class="gl-pj-secciones">
                ${p.secciones.map((s, i) => `
                    <div class="gl-pj-sec" data-si="${i}">
                        <div class="gl-pj-sec-head">
                            <input class="ui-inp gdd-input" data-secf="titulo" data-si="${i}" value="${U.escAttr(s.titulo)}"/>
                            <button type="button" class="gn-bloque-del" data-secdel="${i}" title="Borrar sección">${U.icon("close")}</button>
                        </div>
                        <div class="gdd-rich gl-pj-sec-body" contenteditable="true" data-secf="contenido" data-si="${i}" data-placeholder="Escribe aquí…">${s.contenido || ""}</div>
                    </div>`).join("") || `<div class="gdd-placeholder-sm">Sin secciones -- elige una de la lista de arriba para empezar (historia, físico, actitud…).</div>`}
              </div>
            </div>`;
    }
    function renderRelacionesPanel() {
        return `
            <div class="gl-rel-panel">
              <div class="ds-cues-title">Mapa de relaciones</div>
              ${S.personajes.length >= 2 ? relacionesSvg() : `<div class="gdd-placeholder-sm">Agrega al menos 2 personajes para ver el mapa.</div>`}
              <div class="gl-rel-add-row">
                <select class="ui-inp gdd-select" id="gl-rel-a">${S.personajes.map(p => `<option value="${p.id}">${U.esc(p.nombre || "Sin nombre")}</option>`).join("")}</select>
                <select class="ui-inp gdd-select" id="gl-rel-b">${S.personajes.map(p => `<option value="${p.id}">${U.esc(p.nombre || "Sin nombre")}</option>`).join("")}</select>
                <input class="ui-inp gdd-input" id="gl-rel-tipo" placeholder="Tipo de relación (hermanos, rivales, mentor…)"/>
                <button type="button" class="ui-btn sm gdd-mini-btn" id="gl-rel-add">${U.icon("add")} Agregar</button>
              </div>
              <div class="gl-rel-list">
                ${S.relaciones.map((r, i) => {
                    const pa = S.personajes.find(p => p.id === r.a), pb = S.personajes.find(p => p.id === r.b);
                    if (!pa || !pb) return "";
                    return `<div class="gdd-std-row"><span class="gdd-std-name">${U.esc(pa.nombre)} ↔ ${U.esc(pb.nombre)}${r.tipo ? `: ${U.esc(r.tipo)}` : ""}</span><button type="button" class="ui-btn sm gdd-mini-btn gdd-tpl-delete-btn" data-reldel="${i}">${U.icon("close")}</button></div>`;
                }).join("")}
              </div>
            </div>`;
    }
    function relacionesSvg() {
        const n = S.personajes.length;
        const cx = 220, cy = 170, r = 130;
        const pos = {};
        S.personajes.forEach((p, i) => {
            const angle = (i / n) * Math.PI * 2 - Math.PI / 2;
            pos[p.id] = { x: cx + Math.cos(angle) * r, y: cy + Math.sin(angle) * r };
        });
        const edges = S.relaciones.map(rel => {
            const a = pos[rel.a], b = pos[rel.b];
            if (!a || !b) return "";
            const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
            return `<line x1="${a.x}" y1="${a.y}" x2="${b.x}" y2="${b.y}" stroke="var(--border)" stroke-width="1.5"/><text x="${mx}" y="${my}" font-size="9" fill="var(--text-muted)" text-anchor="middle">${U.esc(rel.tipo || "")}</text>`;
        }).join("");
        const nodes = S.personajes.map(p => {
            const pt = pos[p.id];
            return `<g>
                <circle cx="${pt.x}" cy="${pt.y}" r="26" fill="var(--bg-surface)" stroke="var(--accent)" stroke-width="1.5"/>
                ${p.imagen ? `<clipPath id="clip-${p.id}"><circle cx="${pt.x}" cy="${pt.y}" r="24"/></clipPath><image href="${p.imagen}" x="${pt.x - 24}" y="${pt.y - 24}" width="48" height="48" clip-path="url(#clip-${p.id})" preserveAspectRatio="xMidYMid slice"/>` : ""}
                <text x="${pt.x}" y="${pt.y + 42}" font-size="10" fill="var(--text-primary)" text-anchor="middle">${U.esc((p.nombre || "?").slice(0, 16))}</text>
            </g>`;
        }).join("");
        return `<svg viewBox="0 0 440 340" class="gl-rel-svg">${edges}${nodes}</svg>`;
    }

    function render() {
        if (!root) return;
        const c = S.capitulos[S.activaIdx];
        const p = S.personajes[S.activaPersonajeIdx];
        const stats = totalStats();
        root.innerHTML = `
            <div class="gn-root${_focoActivo ? " gl-foco" : ""}">
              <div class="gn-left">
                <div class="gn-left-scroll">
                  <div class="gn-proyecto-label" id="gl-proyecto-label" title="Se edita desde la pestaña &quot;Documento de Diseño&quot;">${U.icon("folder")} ${S.titulo ? U.esc(S.titulo) + (S.autor ? ": " + U.esc(S.autor) : "") : "Sin título -- configúralo en \"Documento de Diseño\""}</div>
                  <div class="gdd-toggle-group gn-view-toggle">
                    <button type="button" class="ui-btn sm gdd-toggle-btn${S.vista === "capitulos" ? " active" : ""}" id="gl-view-capitulos">Capítulos</button>
                    <button type="button" class="ui-btn sm gdd-toggle-btn${S.vista === "personajes" ? " active" : ""}" id="gl-view-personajes">Personajes${S.personajes.length ? ` (${S.personajes.length})` : ""}</button>
                  </div>
                  ${S.vista === "personajes" ? renderPersonajesList() : `
                  <div class="gn-esc-list-title">Capítulos <button type="button" class="ui-btn sm gdd-mini-btn" id="gl-add-cap">${U.icon("add")} Capítulo</button></div>
                  <div class="gn-esc-list" id="gl-cap-list">
                    ${S.capitulos.map((cp, i) => `
                        <div class="gn-esc-item${i === S.activaIdx ? " active" : ""}" data-idx="${i}" draggable="true">
                            <span class="gn-esc-item-txt">${U.esc(cp.titulo || `Capítulo ${i + 1}`)}</span>
                            <span class="gn-esc-badge gn-esc-badge--${cp.estado}">${estadoInfo(cp.estado).abbr}</span>
                            <button type="button" class="gn-esc-del" data-del="${i}" title="Borrar capítulo">${U.icon("close")}</button>
                        </div>`).join("") || `<div class="gdd-placeholder-sm">Sin capítulos todavía.</div>`}
                  </div>`}
                </div>
                <div class="gn-left-footer">
                  <button type="button" class="ui-btn sm gdd-mini-btn" id="gl-new-btn" title="Guion literario nuevo (no borra ningún archivo ya guardado)">${U.icon("add")}</button>
                  <button type="button" class="ui-btn sm gdd-mini-btn gn-footer-del" id="gl-delete-btn" title="Eliminar este guion literario">${U.icon("delete")}</button>
                  <button type="button" class="ui-btn sm gdd-mini-btn" id="gl-projects-btn">${U.icon("folder")} Mis guiones</button>
                  <div class="gn-save-menu-wrap">
                    <button type="button" class="ui-btn pri gdd-generate-btn" id="gl-save-btn">${U.icon("save")} Guardar ${U.icon("expand_more")}</button>
                    <div class="gn-save-menu hidden" id="gl-save-menu">
                      <button type="button" data-saveact="proyecto">${U.icon("save")} Guardar como proyecto</button>
                      <button type="button" data-saveact="descargar">${U.icon("download")} Descargar archivo (.${S.formato === "txt" ? "txt" : "md"})</button>
                      <button type="button" data-saveact="docx">${U.icon("download")} Descargar como .docx</button>
                      <button type="button" data-saveact="combinado">${U.icon("apps")} Proyecto combinado…</button>
                    </div>
                  </div>
                </div>
              </div>
              <div class="gn-right">
                <!-- NUEVO: botón de modo enfoque flotante en posición FIJA
                     (pedido del usuario -- "no debería moverse cuando se
                     usa, antes debería volverse semitransparente y solo
                     verse bien al acercar el mouse") -- vive afuera del
                     flujo normal para no desplazarse cuando otros
                     elementos se ocultan/aparecen. -->
                <button type="button" class="gl-foco-fab" id="gl-foco-btn" title="Modo enfoque -- solo el texto, sin distracciones (Esc para salir)">${U.icon("fit_screen")}</button>
                ${S.vista === "personajes" ? (p ? `
                <div class="gl-pj-wrap">
                  ${renderPersonajeEditor(p)}
                </div>
                ${renderRelacionesPanel()}
                ` : `<div class="gdd-result-empty"><div class="gdd-empty-icon">${U.icon("image")}</div><div class="gdd-empty-text">Agrega un personaje a la izquierda para empezar</div></div>`) : (c ? `
                <div class="gl-editor">
                  <div class="gdd-field-row gdd-field-row--2">
                    <input class="ui-inp gdd-input gl-cap-title" id="gl-cap-titulo" style="flex:2" value="${U.escAttr(c.titulo)}" placeholder="Título del capítulo"/>
                    <select class="ui-inp gdd-select" id="gl-cap-estado" style="flex:1">
                        ${ESTADOS.map(s => `<option value="${s.id}"${c.estado === s.id ? " selected" : ""}>${s.label}</option>`).join("")}
                    </select>
                    <button type="button" class="ui-btn sm gdd-mini-btn" id="gl-lectura-btn" title="Leer todos los capítulos seguidos, de un tirón">${U.icon("menu_book")} Modo lectura</button>
                  </div>
                  <input class="ui-inp gdd-input gl-cap-notas" id="gl-cap-notas" value="${U.escAttr(c.notas)}" placeholder="Sinopsis / notas de este capítulo (qué tiene que pasar)…"/>
                  <textarea class="gl-cap-body" id="gl-cap-contenido" placeholder="Escribe la escena en prosa… (Ctrl + scroll para hacer zoom)">${U.esc(c.contenido)}</textarea>
                  <div class="gl-progress-row">
                    <div class="gl-wordcount">${wordCount(c.contenido)} palabras</div>
                  </div>
                </div>` : `<div class="gdd-result-empty"><div class="gdd-empty-icon">${U.icon("folder")}</div><div class="gdd-empty-text">Agrega un capítulo a la izquierda para empezar a escribir</div></div>`)}
              </div>
            </div>
            <div class="gdd-result-toolbar gn-export-bar">
                <div class="gdd-toggle-group" id="gl-format-toggle">
                    <button type="button" class="ui-btn sm gdd-toggle-btn${S.formato !== "txt" ? " active" : ""}" data-fmt="notion">Notion/Obsidian</button>
                    <button type="button" class="ui-btn sm gdd-toggle-btn${S.formato === "txt" ? " active" : ""}" data-fmt="txt">TXT</button>
                </div>
                <span class="gn-stats" title="Tiempo de lectura estimado a ~220 palabras por minuto">${stats.words} palabras totales · ≈ ${stats.minutos} min de lectura</span>
                <button type="button" class="ui-btn sm gdd-mini-btn" id="gl-dl-btn">${U.icon("download")} Descargar</button>
                <button type="button" class="ui-btn sm gdd-mini-btn" id="gl-dl-docx">${U.icon("download")} .docx</button>
                <button type="button" class="ui-btn sm gdd-copy-btn" id="gl-copy-btn">Copiar</button>
            </div>
            <div class="gdd-modal-overlay" id="gl-modal-guardados" style="display:none">
              <div class="gdd-modal">
                <div class="gdd-modal-header"><span>${U.icon("folder")} Mis guiones literarios</span><button type="button" class="gdd-modal-close" id="gl-guardados-close">${U.icon("close")}</button></div>
                <div class="gdd-modal-body" id="gl-modal-guardados-body"></div>
              </div>
            </div>`;
        wire();
    }

    function wireRichField(el, onChange) {
        el.addEventListener("input", onChange);
    }

    function wire() {
        const $ = id => document.getElementById(id);
        U.makeResizable(root.querySelector(".gn-left"), { key: "alejo-gdd-panelwidth-guion-literario", edge: "right", min: 220, max: 420 });
        $("gl-view-capitulos").onclick = () => { S.vista = "capitulos"; render(); };
        $("gl-view-personajes").onclick = () => { S.vista = "personajes"; render(); };
        $("gl-foco-btn").onclick = toggleFoco;

        if (S.vista === "personajes") {
            $("gl-add-personaje").onclick = () => { S.personajes.push(nuevoPersonaje()); S.activaPersonajeIdx = S.personajes.length - 1; scheduleAutosave(); render(); };
            $("gl-sync-personajes").onclick = sincronizarPersonajesProyecto;
            root.querySelectorAll("[data-pidx]").forEach(el => { el.onclick = ev => { if (ev.target.closest("[data-pdel]")) return; S.activaPersonajeIdx = parseInt(el.dataset.pidx, 10); render(); }; });
            root.querySelectorAll("[data-pdel]").forEach(btn => btn.onclick = ev => {
                ev.stopPropagation();
                const i = parseInt(btn.dataset.pdel, 10);
                S.personajes.splice(i, 1);
                if (S.activaPersonajeIdx >= S.personajes.length) S.activaPersonajeIdx = Math.max(0, S.personajes.length - 1);
                scheduleAutosave(); render();
            });
            const p = S.personajes[S.activaPersonajeIdx];
            if (p) {
                $("gl-pj-nombre").oninput = e => {
                    p.nombre = e.target.value; scheduleAutosave();
                    const item = root.querySelector(`.gn-esc-item[data-pidx="${S.activaPersonajeIdx}"] .gn-esc-item-txt`);
                    if (item) item.textContent = p.nombre || "Sin nombre";
                };
                const imgInput = $("gl-pj-img-input");
                if (imgInput) imgInput.onchange = e => {
                    const file = e.target.files && e.target.files[0];
                    if (!file) return;
                    const reader = new FileReader();
                    reader.onload = () => { p.imagen = reader.result; scheduleAutosave(); render(); };
                    reader.readAsDataURL(file);
                };
                $("gl-pj-sec-preset").onchange = e => {
                    const v = e.target.value;
                    if (!v) return;
                    if (v === "__custom__") {
                        const nombre = prompt("Nombre de la sección:");
                        if (nombre && nombre.trim()) p.secciones.push(nuevaSeccion(nombre.trim()));
                    } else {
                        p.secciones.push(nuevaSeccion(v));
                    }
                    scheduleAutosave(); render();
                };
                root.querySelectorAll("[data-secdel]").forEach(btn => btn.onclick = () => { p.secciones.splice(parseInt(btn.dataset.secdel, 10), 1); scheduleAutosave(); render(); });
                root.querySelectorAll('[data-secf="titulo"]').forEach(inp => inp.oninput = () => { p.secciones[parseInt(inp.dataset.si, 10)].titulo = inp.value; scheduleAutosave(); });
                root.querySelectorAll('[data-secf="contenido"]').forEach(el => wireRichField(el, () => { p.secciones[parseInt(el.dataset.si, 10)].contenido = el.innerHTML; scheduleAutosave(); }));
            }
            const relAdd = $("gl-rel-add");
            if (relAdd) relAdd.onclick = () => {
                const a = $("gl-rel-a").value, b = $("gl-rel-b").value, tipo = $("gl-rel-tipo").value.trim();
                if (!a || !b || a === b) return;
                S.relaciones.push({ id: "r" + Date.now().toString(36), a, b, tipo });
                scheduleAutosave(); render();
            };
            root.querySelectorAll("[data-reldel]").forEach(btn => btn.onclick = () => { S.relaciones.splice(parseInt(btn.dataset.reldel, 10), 1); scheduleAutosave(); render(); });
        } else {
            $("gl-add-cap").onclick = () => { S.capitulos.push(nuevoCapitulo()); S.activaIdx = S.capitulos.length - 1; scheduleAutosave(); render(); };
            root.querySelectorAll(".gn-esc-item[data-idx]").forEach(el => { el.onclick = ev => { if (ev.target.closest("[data-del]")) return; S.activaIdx = parseInt(el.dataset.idx, 10); render(); }; });
            root.querySelectorAll(".gn-esc-del").forEach(btn => {
                btn.onclick = ev => {
                    ev.stopPropagation();
                    const i = parseInt(btn.dataset.del, 10);
                    S.capitulos.splice(i, 1);
                    if (S.activaIdx >= S.capitulos.length) S.activaIdx = Math.max(0, S.capitulos.length - 1);
                    scheduleAutosave(); render();
                };
            });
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
                    const wasActive = S.capitulos[S.activaIdx];
                    const [moved] = S.capitulos.splice(dragIdx, 1);
                    S.capitulos.splice(dropIdx, 0, moved);
                    S.activaIdx = S.capitulos.indexOf(wasActive);
                    scheduleAutosave(); render();
                });
            });
            const c = S.capitulos[S.activaIdx];
            if (c) {
                $("gl-cap-titulo").oninput = e => {
                    c.titulo = e.target.value; scheduleAutosave();
                    const item = root.querySelector(`.gn-esc-item[data-idx="${S.activaIdx}"] .gn-esc-item-txt`);
                    if (item) item.textContent = c.titulo || `Capítulo ${S.activaIdx + 1}`;
                };
                $("gl-cap-estado").onchange = e => { c.estado = e.target.value; scheduleAutosave(); render(); };
                $("gl-lectura-btn").onclick = abrirModoLectura;
                $("gl-cap-notas").oninput = e => { c.notas = e.target.value; scheduleAutosave(); };
                const contenidoEl = $("gl-cap-contenido");
                wireZoom(contenidoEl);
                contenidoEl.oninput = e => {
                    c.contenido = e.target.value;
                    clearTimeout(inputDebounce);
                    inputDebounce = setTimeout(() => {
                        const wc = root.querySelector(".gl-wordcount");
                        if (wc) wc.textContent = `${wordCount(c.contenido)} palabras`;
                        const stats = totalStats();
                        const statsEl = root.querySelector(".gn-stats");
                        if (statsEl) statsEl.textContent = `${stats.words} palabras totales · ≈ ${stats.minutos} min de lectura`;
                    }, 200);
                    scheduleAutosave();
                };
            }
        }
        root.querySelectorAll("#gl-format-toggle [data-fmt]").forEach(btn => {
            btn.onclick = () => { S.formato = btn.dataset.fmt; scheduleAutosave(); root.querySelectorAll("#gl-format-toggle [data-fmt]").forEach(b => b.classList.toggle("active", b === btn)); };
        });
        $("gl-copy-btn").onclick = () => { window.AtelierClipboard.writeText(currentExport()).then(() => { $("gl-copy-btn").innerHTML = `${U.icon("check")} Copiado`; setTimeout(() => { if ($("gl-copy-btn")) $("gl-copy-btn").textContent = "Copiar"; }, 1200); }); };
        $("gl-dl-btn").onclick = () => {
            const ext = S.formato === "txt" ? "txt" : "md";
            const name = `${U.slugFrom(S.titulo || "guion-literario")}.${ext}`;
            const blob = new Blob([currentExport()], { type: "text/plain" });
            const url = URL.createObjectURL(blob);
            const a = document.createElement("a");
            a.href = url; a.download = name;
            document.body.appendChild(a); a.click(); a.remove();
            setTimeout(() => URL.revokeObjectURL(url), 2000);
            U.notifyDownload(name);
        };
        $("gl-dl-docx").onclick = exportarDocx;
        $("gl-projects-btn").onclick = abrirModalGuardados;
        $("gl-guardados-close").onclick = () => { $("gl-modal-guardados").style.display = "none"; };
        $("gl-save-btn").onclick = ev => { ev.stopPropagation(); $("gl-save-menu").classList.toggle("hidden"); };
        $("gl-save-menu").querySelectorAll("[data-saveact]").forEach(btn => {
            btn.onclick = () => {
                $("gl-save-menu").classList.add("hidden");
                if (btn.dataset.saveact === "proyecto") guardarDisco();
                else if (btn.dataset.saveact === "descargar") $("gl-dl-btn").click();
                else if (btn.dataset.saveact === "docx") exportarDocx();
                else if (btn.dataset.saveact === "combinado") U.openCombinedModal({ tipo: "guion-literario", getCurrent: () => ({ filename: S.archivoActual, titulo: S.titulo || S.archivoActual }), onChange: refreshComboBadge });
            };
        });
        // NUEVO (pedido del usuario -- "el sistema de guardado necesita
        // también un botón de 'nuevo'"): a diferencia de "Eliminar", nunca
        // toca el disco -- solo limpia lo que se está editando ahora,
        // dejando cualquier guion literario ya guardado intacto.
        $("gl-new-btn").onclick = () => {
            if ((S.capitulos.length || S.personajes.length) && !confirm("¿Empezar un guion literario nuevo? Los cambios sin guardar del actual se pierden (esto no borra ningún archivo ya guardado).")) return;
            S.capitulos = []; S.personajes = []; S.relaciones = []; S.activaIdx = 0; S.archivoActual = null;
            scheduleAutosave(); render();
        };
        $("gl-delete-btn").onclick = async () => {
            if (!S.archivoActual) {
                if (!S.capitulos.length && !S.personajes.length) return;
                if (!confirm("Este guion literario todavía no se guardó en disco. ¿Vaciar todo el contenido actual de todas formas?")) return;
                S.capitulos = []; S.personajes = []; S.relaciones = []; S.activaIdx = 0;
                scheduleAutosave(); render();
                return;
            }
            if (!confirm(`¿Eliminar "${S.archivoActual}" definitivamente? Esta acción no se puede deshacer.`)) return;
            try {
                const dir = await U.getBaseDir("GuionesLiterarios");
                await invoke("fs_remove", { path: `${dir}/${S.archivoActual}.litscript.json` });
            } catch (e) {}
            S.capitulos = []; S.personajes = []; S.relaciones = []; S.activaIdx = 0; S.archivoActual = null;
            scheduleAutosave(); render();
        };
    }

    // NUEVO (pedido del usuario -- "permite compartir datos (listas de
    // personajes...) entre documentos de un proyecto combinado"): mismo
    // mecanismo que ya tiene guion.js -- suma (por nombre) el roster de
    // personajes del proyecto combinado vinculado con el de aquí, sin
    // pisar ni borrar ninguno de los dos lados. Antes esto existía SOLO en
    // guion.js a pesar de que Guion Literario también tiene su propia
    // lista de personajes -- quedaba fuera de la sincronización sin
    // ningún motivo real.
    async function sincronizarPersonajesProyecto() {
        if (!S.archivoActual) { alert("Guarda este guion literario primero -- solo se puede sincronizar un documento ya guardado."); return; }
        const projects = await U.listCombinedProjects();
        const proj = projects.find(p => p.documentos && p.documentos["guion-literario"] === S.archivoActual);
        if (!proj) { alert("Este guion literario todavía no está vinculado a ningún proyecto combinado -- usa el botón \"Proyecto combinado\" primero."); return; }
        S.personajes = U.mergeRosterWithProject(S.personajes, proj);
        await U.saveCombinedProjectManifest(proj);
        scheduleAutosave();
        render();
    }

    function onDocClickCloseSaveMenu(ev) {
        const menu = document.getElementById("gl-save-menu");
        if (menu && !menu.classList.contains("hidden") && !ev.target.closest(".gn-save-menu-wrap")) menu.classList.add("hidden");
    }

    window.GDD_DOCS.register("guion-literario", {
        async mount(container) {
            root = container;
            root.classList.add("gn-container");
            if (!loadAutosave() && !S.capitulos.length) S.capitulos.push(nuevoCapitulo());
            normalizeAll();
            syncProyecto();
            await U.preloadIcons(ICONS);
            document.addEventListener("click", onDocClickCloseSaveMenu);
            render();
            refreshComboBadge(); // ver la nota gemela en guion.js
        },
        onShow: syncProyecto,
        open(filename) { return cargarDisco(filename); },
        unmount() {
            clearTimeout(saveDebounce); clearTimeout(inputDebounce);
            document.removeEventListener("keydown", onFocoKeydown);
            document.removeEventListener("click", onDocClickCloseSaveMenu);
            const ov = document.getElementById("gl-lectura-overlay");
            if (ov) ov.remove();
        },
    });
})();
