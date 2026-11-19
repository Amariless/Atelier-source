// ui.js: Generador GDD (100% JavaScript)

// registro global y genérico -- cada documento nuevo (guion.js,
// guion-literario.js, diseno-sonoro.js, storyboard.js) se anota aquí con
// su propio módulo self-contained ({ mount(container), unmount() }) sin
// que este archivo (ya bastante grande de por sí) necesite saber nada de
// su contenido interno. `window` (no una variable local) porque cada
// archivo se concatena y ejecuta como su propio scope de nivel superior
// -- ver get_tool_ui en lib.rs.
window.GDD_DOCS = window.GDD_DOCS || {
    modules: {},
    register(id, mod) { this.modules[id] = mod; },
    // Utilidades chicas compartidas por los 4 documentos nuevos --
    // evita repetir lo mismo 4 veces en 4 archivos separados. Nada de
    // esto es específico del GDD -- son las mismas 4-5 líneas que ya
    // tenía ui.js para sí mismo (ver slugFrom/strToBytes/bytesToStr más
    // abajo, IIFE-scoped, no accesibles desde afuera).
    utils: {
        // NUEVO (bug reportado -- "el panel izquierdo con título/autor se
        // va acumulando en cada pestaña"): antes CADA documento (guion,
        // guion literario, diseño sonoro, storyboard) tenía su PROPIA caja
        // de Título/Autor, independiente de la del Documento de Diseño --
        // cuatro copias redundantes del mismo dato, una por pestaña, que
        // es justo lo que se sentía como "acumulándose" al ir cambiando de
        // pestaña. Los 4 documentos nuevos ya no tienen su propia caja
        // editable -- leen el título/autor DE AQUÍ (el panel del Documento
        // de Diseño, la pestaña "de siempre", que sigue siendo la única
        // fuente editable) y lo muestran de solo lectura. El panel del
        // Documento de Diseño en sí NO se tocó -- sigue siendo el mismo
        // código de siempre, con su misma caja editable de toda la vida.
        getProyectoMeta() {
            const t = document.getElementById("gdd-titulo");
            const a = document.getElementById("gdd-autor");
            return { titulo: (t && t.value) || "", autor: (a && a.value) || "" };
        },
        esc(s) { return (s == null ? "" : String(s)).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"); },
        escAttr(s) { return window.GDD_DOCS.utils.esc(s).replace(/"/g, "&quot;"); },
        strToBytes(str) { return Array.from(new TextEncoder().encode(str)); },
        bytesToStr(bytes) { return new TextDecoder().decode(new Uint8Array(bytes)); },
        slugFrom(str) {
            const stripped = (str || "sin-titulo").toLowerCase().normalize("NFD").replace(/[\u0300-\u036F]/g, "");
            return stripped.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "sin-titulo";
        },
        // Misma carpeta base configurable que ya usa el GDD (Settings >
        // Generador de GDD > "Carpeta de guardado") -- cada documento
        // nuevo agrega su PROPIA subcarpeta adentro (Guiones/, etc.), así
        // quedan todos organizados juntos si el usuario configuró una
        // carpeta fuera de Atelier, pero nunca mezclados entre sí.
        async getBaseDir(subfolder) {
            let base = null;
            try {
                const toolsDir = await invoke("get_user_data_dir");
                const cfgPath = `${toolsDir}/gdd/config.json`;
                if (await invoke("fs_exists", { path: cfgPath })) {
                    const bytes = await invoke("fs_read_file", { path: cfgPath });
                    const cfg = JSON.parse(window.GDD_DOCS.utils.bytesToStr(bytes));
                    if (cfg.save_folder) base = cfg.save_folder.replace(/[\\/]+$/, "");
                }
                if (!base) base = `${toolsDir.replace(/[\\/]+$/, "")}/gdd`;
            } catch (e) {
                base = "GDD";
            }
            return `${base}/${subfolder}`;
        },
        // NUEVO (pedido del usuario -- "no uses ningún emoji, solo íconos
        // reales"): mismo patrón que ya usa Sistema/KdeConnect -- SVG
        // reales (Material Symbols, Apache 2.0) leídos una sola vez desde
        // tools/GeneradorGDD/icons/ y cacheados en memoria. icon() es
        // síncrono (lee de la caché ya cargada) para poder usarse directo
        // adentro de un template string; preloadIcons() hay que esperarlo
        // ANTES de armar el HTML que los usa, o el primer render sale sin
        // ícono hasta el próximo repintado.
        _iconCache: {},
        _toolsDirCache: null,
        async loadIcon(name) {
            if (this._iconCache[name]) return this._iconCache[name];
            const _a = window.AtelierIcons && window.AtelierIcons.legacy(name);
            if (_a) return (this._iconCache[name] = _a);
            try {
                if (!this._toolsDirCache) this._toolsDirCache = await invoke("get_tools_dir");
                const path = `${this._toolsDirCache}/GeneradorGDD/icons/${name}.svg`;
                const bytes = await invoke("fs_read_file", { path });
                const svg = new TextDecoder().decode(new Uint8Array(bytes));
                this._iconCache[name] = svg;
                return svg;
            } catch (e) { return ""; }
        },
        async preloadIcons(names) {
            await Promise.all(names.map(n => window.GDD_DOCS.utils.loadIcon(n)));
        },
        icon(name, cls) {
            return `<span class="gdd-icon${cls ? " " + cls : ""}">${window.GDD_DOCS.utils._iconCache[name] || ""}</span>`;
        },
        // NUEVO (pedido del usuario -- "que se puedan redimensionar los
        // paneles de 'paneles'/'herramientas' a los costados"): agrega un
        // tirador angosto en el borde indicado de `panelEl` -- arrastrarlo
        // cambia el ancho (clampeado a min/max) y lo recuerda en
        // localStorage por `key`, para que quede como lo dejó la próxima
        // vez que abra esta herramienta. Compartido entre TODOS los
        // documentos de esta herramienta (Guion/Guion Literario/Diseño
        // Sonoro/Storyboard) -- cada uno solo le pasa su propio panel +
        // una key distinta, en vez de reimplementar el drag cada vez.
        makeResizable(panelEl, opts) {
            if (!panelEl || panelEl._resizeWired) return;
            panelEl._resizeWired = true;
            const key = opts.key;
            const min = opts.min || 200;
            const max = opts.max || 480;
            const edge = opts.edge === "left" ? "left" : "right"; // qué borde del panel tiene el tirador
            try {
                const saved = parseInt(localStorage.getItem(key), 10);
                if (saved && saved >= min && saved <= max) panelEl.style.width = saved + "px";
            } catch (e) { /* localStorage no disponible -- se queda con el ancho de CSS */ }
            const cs = getComputedStyle(panelEl);
            if (cs.position === "static") panelEl.style.position = "relative";
            const handle = document.createElement("div");
            handle.className = `gdd-resize-handle gdd-resize-handle--${edge}`;
            panelEl.appendChild(handle);
            let startX = 0, startW = 0;
            const onMove = e => {
                const dx = e.clientX - startX;
                const delta = edge === "right" ? dx : -dx;
                const w = Math.max(min, Math.min(max, startW + delta));
                panelEl.style.width = `${w}px`;
            };
            const onUp = () => {
                document.removeEventListener("mousemove", onMove);
                document.removeEventListener("mouseup", onUp);
                document.body.classList.remove("gdd-resizing");
                try { localStorage.setItem(key, String(parseInt(panelEl.style.width, 10))); } catch (e) {}
            };
            handle.addEventListener("mousedown", e => {
                e.preventDefault();
                startX = e.clientX;
                startW = panelEl.getBoundingClientRect().width;
                document.body.classList.add("gdd-resizing"); // cursor col-resize global mientras se arrastra
                document.addEventListener("mousemove", onMove);
                document.addEventListener("mouseup", onUp);
            });
        },
        // NUEVO (pedido del usuario -- "crea una notificación en la app
        // cuando se descarga [...] y que diga la ruta (si es descargas que
        // solo diga descargas). Esto va para todas las herramientas que
        // tengan esto también"): mini sistema de notificaciones flotantes
        // compartido -- vive en document.body (no en el panel de la
        // herramienta) para que sobreviva a cualquier re-render y quede
        // siempre visible arriba de todo, apilable si hay varias seguidas.
        _toastStack: null,
        ensureToastStack() {
            if (this._toastStack && document.body.contains(this._toastStack)) return this._toastStack;
            const stack = document.createElement("div");
            stack.className = "gdd-toast-stack";
            document.body.appendChild(stack);
            this._toastStack = stack;
            return stack;
        },
        toast(message, kind) {
            const stack = window.GDD_DOCS.utils.ensureToastStack();
            const el = document.createElement("div");
            el.className = `gdd-toast${kind ? " gdd-toast--" + kind : ""}`;
            el.textContent = message;
            stack.appendChild(el);
            requestAnimationFrame(() => el.classList.add("show"));
            setTimeout(() => { el.classList.remove("show"); setTimeout(() => el.remove(), 250); }, 3600);
        },
        // Las descargas de esta herramienta usan <a download>, que guarda
        // en la carpeta de descargas configurada del navegador/WebView --
        // no hay forma de leer la ruta ya resuelta desde JS, así que se
        // muestra el caso general (pedido explícitamente por el usuario:
        // "si es descargas que solo diga descargas").
        notifyDownload(filename) {
            window.GDD_DOCS.utils.toast(`Se descargó "${filename}" a tu carpeta de Descargas`, "download");
        },

        // ════════════════════════════════════════════════════════════
        // NUEVO (pedido del usuario -- "añade la opción a la hora de
        // guardar cualquier proyecto, de convertirlo en un proyecto
        // 'general' que incluya 2 o más de las herramientas de diseño
        // aquí... y podrán compartir información relevante entre ellos
        // como personajes/escenarios... permite elegir si quiero añadir
        // un archivo de guardado independiente al proyecto"):
        //
        // Un "proyecto combinado" es un manifiesto chico
        // (ProyectosCombinados/<id>.combo.json) que solo GUARDA
        // REFERENCIAS (tipo de documento + nombre de archivo) a guiones/
        // guiones literarios/documentos de diseño sonoro/storyboards que
        // YA existen como archivos independientes en sus propias
        // carpetas -- nunca los duplica ni los mueve. Cada una de las 4
        // herramientas (guion/guion-literario/diseno-sonoro/storyboard)
        // llama a openCombinedModal() desde su propio botón "Proyecto
        // combinado" -- toda la lógica vive aquí UNA sola vez en vez de
        // reimplementarse 4 veces.
        // ════════════════════════════════════════════════════════════
        DOC_TYPE_META: {
            guion:              { label: "Guion",            subfolder: "Guiones",           ext: "guion",     icon: "movie" },
            "guion-literario":  { label: "Guion Literario",   subfolder: "GuionesLiterarios",  ext: "litscript", icon: "menu_book" },
            "diseno-sonoro":    { label: "Diseño Sonoro",     subfolder: "DisenoSonoro",       ext: "sound",     icon: "music_note" },
            storyboard:         { label: "Storyboard",        subfolder: "Storyboards",        ext: "storyboard", icon: "image" },
        },
        async combinedProjectsDir() {
            return window.GDD_DOCS.utils.getBaseDir("ProyectosCombinados");
        },
        async listCombinedProjects() {
            const U = window.GDD_DOCS.utils;
            try {
                const dir = await U.combinedProjectsDir();
                await invoke("fs_mkdir", { path: dir }).catch(() => {});
                const entries = await invoke("fs_read_dir", { path: dir });
                const files = entries.filter(e => e.isFile && e.name.endsWith(".combo.json"));
                const out = [];
                for (const f of files) {
                    try {
                        const bytes = await invoke("fs_read_file", { path: `${dir}/${f.name}` });
                        const data = JSON.parse(U.bytesToStr(bytes));
                        out.push({ documentos: {}, personajes: [], escenarios: [], ...data, id: f.name.replace(/\.combo\.json$/, "") });
                    } catch (e) {}
                }
                return out.sort((a, b) => (b.actualizado || 0) - (a.actualizado || 0));
            } catch (e) { return []; }
        },
        async saveCombinedProjectManifest(proj) {
            const U = window.GDD_DOCS.utils;
            const dir = await U.combinedProjectsDir();
            await invoke("fs_mkdir", { path: dir }).catch(() => {});
            proj.actualizado = Date.now();
            await invoke("fs_write_file", { path: `${dir}/${proj.id}.combo.json`, data: U.strToBytes(JSON.stringify(proj, null, 2)) });
            return proj;
        },
        async createCombinedProject(nombre) {
            const U = window.GDD_DOCS.utils;
            const id = `${U.slugFrom(nombre)}-${Date.now().toString(36)}`;
            const proj = { id, nombre: nombre || "Proyecto combinado", documentos: {}, personajes: [], escenarios: [], creado: Date.now() };
            await U.saveCombinedProjectManifest(proj);
            return proj;
        },
        async linkDocToProject(id, tipo, filename) {
            const U = window.GDD_DOCS.utils;
            const projects = await U.listCombinedProjects();
            const proj = projects.find(p => p.id === id);
            if (!proj) return null;
            proj.documentos[tipo] = filename;
            await U.saveCombinedProjectManifest(proj);
            return proj;
        },
        async unlinkDocFromProject(id, tipo) {
            const U = window.GDD_DOCS.utils;
            const projects = await U.listCombinedProjects();
            const proj = projects.find(p => p.id === id);
            if (!proj) return null;
            delete proj.documentos[tipo];
            await U.saveCombinedProjectManifest(proj);
            return proj;
        },
        // NUEVO (pedido del usuario -- "las herramientas de preproducción
        // no están bien conectadas, revisa todo el workflow"): antes la
        // ÚNICA forma de saber si el documento abierto ya estaba
        // vinculado a un proyecto combinado era abrir este modal a
        // ciegas y buscarlo a mano en la lista. Esto lo busca directo por
        // tipo+nombre de archivo -- lo usan los 4 documentos para pintar
        // un cartelito junto al título (ver refreshComboBadge en cada
        // uno) apenas se abren, sin que el usuario tenga que preguntar.
        async findLinkedProject(tipo, filename) {
            if (!filename) return null;
            const U = window.GDD_DOCS.utils;
            const projects = await U.listCombinedProjects();
            return projects.find(p => p.documentos && p.documentos[tipo] === filename) || null;
        },
        // Salta a OTRA pestaña de Preproducción y abre ahí mismo
        // el documento vinculado -- antes, para ver el storyboard de un
        // guion que estabas editando, había que acordarte el nombre del
        // archivo, ir a la pestaña de Storyboard a mano, y buscarlo en
        // "Mis storyboards" uno por uno. Ahora el botón "Abrir" de cada
        // casillero vinculado en este mismo modal lo hace directo.
        // `window.GDD_DOCS.activateTab` lo expone registerRenderer("gdd",
        // ...) en cuanto esa pestaña se monta la primera vez -- siempre
        // va a estar disponible aquí porque este modal solo se puede abrir
        // DESDE una de las 4 sub-pestañas, que ya implica que "gdd" está
        // montado.
        async openLinkedDoc(tipo, filename) {
            const overlay = document.getElementById("gdd-combo-modal");
            if (overlay) overlay.remove();
            if (window.GDD_DOCS.activateTab) await window.GDD_DOCS.activateTab(tipo);
            const mod = window.GDD_DOCS.modules[tipo];
            if (mod && typeof mod.open === "function") await mod.open(filename);
        },
        async deleteCombinedProject(id, alsoDeleteMembers) {
            const U = window.GDD_DOCS.utils;
            const dir = await U.combinedProjectsDir();
            if (alsoDeleteMembers) {
                const projects = await U.listCombinedProjects();
                const proj = projects.find(p => p.id === id);
                if (proj) {
                    for (const [tipo, filename] of Object.entries(proj.documentos || {})) {
                        if (!filename) continue;
                        const meta = U.DOC_TYPE_META[tipo];
                        if (!meta) continue;
                        try {
                            const docDir = await U.getBaseDir(meta.subfolder);
                            await invoke("fs_remove", { path: `${docDir}/${filename}.${meta.ext}.json` });
                        } catch (e) {}
                    }
                }
            }
            try { await invoke("fs_remove", { path: `${dir}/${id}.combo.json` }); } catch (e) {}
        },
        // Fusión de personajes SIN pérdida en ninguna dirección -- agrega
        // (por nombre) lo que falte de cada lado, nunca borra ni pisa.
        // Pensado para el botón "Sincronizar personajes" de guion.js.
        mergeRosterWithProject(localPersonajes, proj) {
            const U = window.GDD_DOCS.utils;
            const byName = new Map();
            (proj.personajes || []).forEach(p => { if (p.nombre && p.nombre.trim()) byName.set(p.nombre.trim().toLowerCase(), p); });
            (localPersonajes || []).forEach(p => { if (p.nombre && p.nombre.trim()) byName.set(p.nombre.trim().toLowerCase(), p); });
            const merged = [...byName.values()];
            proj.personajes = merged;
            return merged;
        },
        // Renderiza + engancha el modal compartido de "Proyectos
        // combinados". `opts.tipo` es el tipo de documento de la
        // herramienta que llama (guion/guion-literario/diseno-sonoro/
        // storyboard); `opts.getCurrent()` devuelve { filename, titulo }
        // del documento ABIERTO en ese momento (filename null si todavía
        // no se guardó nunca); `opts.onChange(proj)` se llama después de
        // cualquier vínculo/desvínculo para que la herramienta pueda
        // refrescar su propio estado si hace falta (ej. releer personajes
        // compartidos).
        async openCombinedModal(opts) {
            const U = window.GDD_DOCS.utils;
            const tipo = opts.tipo;
            const meta = U.DOC_TYPE_META[tipo];
            let overlay = document.getElementById("gdd-combo-modal");
            if (overlay) overlay.remove();
            overlay = document.createElement("div");
            overlay.className = "gdd-modal-overlay";
            overlay.id = "gdd-combo-modal";
            overlay.innerHTML = `
                <div class="gdd-modal gdd-combo-modal">
                    <div class="gdd-modal-header"><span>${U.icon("apps")} Proyectos combinados</span><button type="button" class="gdd-modal-close" id="gdd-combo-close">${U.icon("close")}</button></div>
                    <div class="gdd-modal-body" id="gdd-combo-body">Cargando…</div>
                </div>`;
            document.body.appendChild(overlay);
            overlay.querySelector("#gdd-combo-close").onclick = () => overlay.remove();
            overlay.onclick = ev => { if (ev.target === overlay) overlay.remove(); };

            await U.preloadIcons(["apps", "close", "add", "delete", ...Object.values(U.DOC_TYPE_META).map(m => m.icon)]);

            async function refresh() {
                const projects = await U.listCombinedProjects();
                const body = document.getElementById("gdd-combo-body");
                if (!body) return;
                const current = opts.getCurrent();
                body.innerHTML = `
                    <div class="gdd-combo-current">${current.filename
                        ? `Documento actual aquí: <b>${U.esc(current.titulo || current.filename)}</b> (${meta.label})`
                        : `Este documento todavía no está guardado -- guárdalo primero (botón "Guardar") para poder vincularlo a un proyecto combinado.`}</div>
                    <div class="gdd-combo-new-row">
                        <input class="ui-inp gdd-input" id="gdd-combo-new-name" placeholder="Nombre de un proyecto combinado nuevo…"/>
                        <button type="button" class="ui-btn pri gdd-generate-btn" id="gdd-combo-create" ${current.filename ? "" : "disabled"}>${U.icon("add")} Crear y vincular</button>
                    </div>
                    <div class="gdd-combo-list">
                        ${projects.length ? projects.map(p => renderProject(p)).join("") : `<div class="gdd-placeholder-sm">Todavía no hay proyectos combinados -- crea uno arriba desde un documento ya guardado.</div>`}
                    </div>`;

                function renderProject(p) {
                    const slots = Object.entries(U.DOC_TYPE_META).map(([slotTipo, slotMeta]) => {
                        const linked = p.documentos && p.documentos[slotTipo];
                        const isHere = slotTipo === tipo;
                        let action;
                        if (linked && !isHere) {
                            // Saltar directo a la otra pestaña con
                            // ese documento ya cargado -- antes solo se
                            // podía desvincular desde aquí, para VERLO
                            // había que ir a mano a la otra herramienta y
                            // buscarlo en su lista de guardados.
                            action = `<span class="gdd-combo-slot-file" title="${U.escAttr(linked)}">${U.esc(linked)}</span><button type="button" class="ui-btn sm gdd-mini-btn gdd-combo-open" data-tipo="${slotTipo}" data-filename="${U.escAttr(linked)}" title="Abrir en la pestaña de ${slotMeta.label}">${U.icon("folder")} Abrir</button><button type="button" class="ui-btn sm gdd-mini-btn gdd-combo-unlink" data-id="${p.id}" data-tipo="${slotTipo}">Desvincular</button>`;
                        } else if (linked) {
                            action = `<span class="gdd-combo-slot-file" title="${U.escAttr(linked)}">${U.esc(linked)}</span><button type="button" class="ui-btn sm gdd-mini-btn gdd-combo-unlink" data-id="${p.id}" data-tipo="${slotTipo}">Desvincular</button>`;
                        } else if (isHere && current.filename) {
                            action = `<button type="button" class="ui-btn sm gdd-mini-btn gdd-combo-link" data-id="${p.id}" data-tipo="${slotTipo}" data-filename="${U.escAttr(current.filename)}">${U.icon("add")} Vincular el actual</button>`;
                        } else {
                            action = `<span class="gdd-combo-slot-empty">${isHere ? "guarda este documento para vincularlo" : `sin vincular -- abre ${slotMeta.label} para agregarlo`}</span>`;
                        }
                        return `<div class="gdd-combo-slot${linked ? " linked" : ""}${isHere ? " here" : ""}">
                            <span class="gdd-combo-slot-icon">${U.icon(slotMeta.icon)}</span>
                            <span class="gdd-combo-slot-label">${slotMeta.label}</span>
                            ${action}
                        </div>`;
                    }).join("");
                    return `<div class="gdd-combo-project" data-id="${p.id}">
                        <div class="gdd-combo-project-head">
                            <span class="gdd-combo-project-name">${U.esc(p.nombre)}</span>
                            <span class="gdd-combo-project-count">${Object.keys(p.documentos || {}).length} documento${Object.keys(p.documentos || {}).length === 1 ? "" : "s"}${p.personajes && p.personajes.length ? ` · ${p.personajes.length} personaje${p.personajes.length === 1 ? "" : "s"} compartidos` : ""}</span>
                            <button type="button" class="ui-btn sm gdd-mini-btn gdd-tpl-delete-btn gdd-combo-del" data-id="${p.id}" title="Eliminar proyecto combinado">${U.icon("delete")}</button>
                        </div>
                        <div class="gdd-combo-slots">${slots}</div>
                    </div>`;
                }

                const $b = id => body.querySelector(`#${id}`);
                $b("gdd-combo-create") && ($b("gdd-combo-create").onclick = async () => {
                    const nameInp = $b("gdd-combo-new-name");
                    const nombre = (nameInp.value || "").trim() || (current.titulo || current.filename);
                    const proj = await U.createCombinedProject(nombre);
                    await U.linkDocToProject(proj.id, tipo, current.filename);
                    if (opts.onChange) opts.onChange(proj);
                    refresh();
                });
                body.querySelectorAll(".gdd-combo-open").forEach(btn => btn.onclick = () => U.openLinkedDoc(btn.dataset.tipo, btn.dataset.filename));
                body.querySelectorAll(".gdd-combo-link").forEach(btn => btn.onclick = async () => {
                    const proj = await U.linkDocToProject(btn.dataset.id, btn.dataset.tipo, btn.dataset.filename);
                    if (opts.onChange) opts.onChange(proj);
                    refresh();
                });
                body.querySelectorAll(".gdd-combo-unlink").forEach(btn => btn.onclick = async () => {
                    const proj = await U.unlinkDocFromProject(btn.dataset.id, btn.dataset.tipo);
                    if (opts.onChange) opts.onChange(proj);
                    refresh();
                });
                body.querySelectorAll(".gdd-combo-del").forEach(btn => btn.onclick = async () => {
                    if (!confirm("¿Eliminar este proyecto combinado?")) return;
                    const alsoAll = confirm("¿Eliminar TAMBIÉN los documentos vinculados (guion, storyboard, etc.)? Esto los borra de forma permanente.\n\nCancelar = solo desvincularlos, sin borrar ningún archivo.");
                    await U.deleteCombinedProject(btn.dataset.id, alsoAll);
                    if (opts.onChange) opts.onChange(null);
                    refresh();
                });
            }
            refresh();
        },
    },
};

registerRenderer("gdd", (() => {

    const AUTOSAVE_KEY  = "alejo-gdd-autosave";
    const CUSTOM_TPL_KEY = "alejo-gdd-custom-templates";

    let TOOL_ID = "gdd";

    const S = {
        secciones:       [],
        plantillaCats:   [],
        plantillas:      [],
        generos:         [],
        seleccionadas:   [],
        formato:         "notion",
        vista:           "estilizado",
        fullscreen:      false,
        loading:         false,
        customTemplates: [],
        tplActivaId:     "",
        enfoquesAplicados: [],
        archivoActual:   null,
        _toolsDir:       null,
        config:          null,
    };

    let _session = 0;
    let _autosaveTimer = null;
    let _inputDebounce  = null;
    let _lastStdSearch  = "";
    let dragState = null;

    function $(id) { return document.getElementById(id); }
    function esc(s) { return (s == null ? "" : String(s)).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"); }
    function escAttr(s) { return esc(s).replace(/"/g, "&quot;"); }

    // ── Catálogo ──────────────────────────────────────────
    function initCatalog() {
        if (typeof GDD_CATALOG === "undefined") { console.error("GDD: falta catalog.json"); return; }
        S.secciones = GDD_CATALOG.secciones || [];
        S.plantillaCats = (GDD_CATALOG.plantillas || []).map(cat => ({
            categoria: cat.categoria,
            items: (cat.items || []).map(p => ({ ...p })),
        }));
        S.plantillas = S.plantillaCats.flatMap(c => c.items);
        S.generos = GDD_CATALOG.generos || [];
    }

    function loadCustomTemplates() {
        try { S.customTemplates = JSON.parse(localStorage.getItem(CUSTOM_TPL_KEY) || "[]"); }
        catch (e) { S.customTemplates = []; }
    }
    function saveCustomTemplates() {
        try { localStorage.setItem(CUSTOM_TPL_KEY, JSON.stringify(S.customTemplates)); } catch (e) {}
    }

    // ── Modelo de subsección ──────────────────────────────
    // Antes el texto de ejemplo del catálogo ("¿Cómo se debe sentir
    // jugar esto?", "- Género / Estilo:\n- Referencias:", etc.) se cargaba
    // DIRECTO como contenido real -- el usuario tenía que borrarlo a mano
    // si no lo quería, y si lo dejaba tal cual, esa pista terminaba en el
    // documento exportado como si fuera contenido de verdad. Ahora solo se
    // pre-carga como contenido real la estructura genuina (checklists y
    // tablas -- son andamiaje del documento, no una pista para borrar); el
    // texto libre tipo pista se guarda aparte como `placeholder` y se
    // muestra en gris hasta que el usuario escriba algo encima (ver
    // renderContentBlock/renderContentDisplay): si lo deja intacto,
    // generarGdd ya lo trata como sección vacía.
    function mkSubFromCatalog(nombre) {
        const tpl = (GDD_CATALOG.contenido && GDD_CATALOG.contenido[nombre]) || "";
        const tplType = detectContentType(tpl).type;
        if (tplType === "checklist" || tplType === "table") {
            return { titulo: nombre, contenido: tpl, editado: false, _original: tpl, hijos: [], placeholder: "" };
        }
        return { titulo: nombre, contenido: "", editado: false, _original: "", hijos: [], placeholder: tpl };
    }
    function mkSubEmpty(nombre) {
        return { titulo: nombre, contenido: "", editado: false, _original: "", hijos: [], placeholder: "" };
    }
    function placeholderFor(titulo) {
        return (GDD_CATALOG.contenido && GDD_CATALOG.contenido[titulo]) || "";
    }
    function normalizarSub(s) {
        if (typeof s === "string") return mkSubEmpty(s);
        return {
            titulo: s.titulo || "Subsección",
            contenido: s.contenido || "",
            editado: !!s.editado,
            _original: s._original !== undefined ? s._original : (s.contenido || ""),
            // El placeholder es derivado del catálogo por título, no se
            // persiste en el archivo guardado (si el catálogo cambia, el
            // GDD ya guardado sigue mostrando la pista actualizada).
            placeholder: placeholderFor(s.titulo || ""),
            hijos: Array.isArray(s.hijos) ? s.hijos.map(h => ({
                titulo: h.titulo || "Sub-subtítulo", contenido: h.contenido || "",
                editado: !!h.editado, _original: h._original !== undefined ? h._original : (h.contenido || ""),
                placeholder: placeholderFor(h.titulo || ""),
            })) : [],
        };
    }
    function seccionFilledCount(sec) {
        return (sec.subsecciones || []).filter(s => s.editado || (s.hijos || []).some(h => h.editado)).length;
    }

    // ── Autosave (borrador local) ───────────────────────────
    function scheduleAutosave() {
        clearTimeout(_autosaveTimer);
        _autosaveTimer = setTimeout(doAutosave, 400);
    }
    function buildPayload() {
        return {
            titulo:   $("gdd-titulo")?.value  || "",
            autor:    $("gdd-autor")?.value   || "",
            version:  $("gdd-version")?.value || "",
            formato:  S.formato,
            vista:    S.vista,
            seleccionadas: S.seleccionadas,
            tplActivaId: S.tplActivaId,
            enfoquesAplicados: S.enfoquesAplicados,
        };
    }
    function doAutosave() {
        try { localStorage.setItem(AUTOSAVE_KEY, JSON.stringify(buildPayload())); } catch (e) {}
    }
    function loadAutosave() {
        try { const raw = localStorage.getItem(AUTOSAVE_KEY); return raw ? JSON.parse(raw) : null; }
        catch (e) { return null; }
    }
    function aplicarPayload(payload) {
        if ($("gdd-titulo"))  $("gdd-titulo").value  = payload.titulo  || "";
        if ($("gdd-autor"))   $("gdd-autor").value   = payload.autor   || "";
        if ($("gdd-version")) $("gdd-version").value = payload.version || "0.1";
        S.seleccionadas = (Array.isArray(payload.seleccionadas) ? payload.seleccionadas : []).map(sec => ({
            id: sec.id ?? null,
            nombre: sec.nombre || "Sección",
            custom: !!sec.custom,
            descripcion: sec.descripcion || "",
            subsecciones: (sec.subsecciones || []).map(normalizarSub),
        }));
        S.formato = payload.formato || "notion";
        S.vista   = payload.vista   || "estilizado";
        S.tplActivaId = payload.tplActivaId || "";
        S.enfoquesAplicados = Array.isArray(payload.enfoquesAplicados) ? payload.enfoquesAplicados : [];
        renderSecList();
        renderGeneroSelect();
        afterLeftChange();
        syncToggleButtons();
    }

    function clearAll() {
        if (!confirm("¿Vaciar el documento actual? Esto borra título, secciones y el resultado generado.")) return;
        localStorage.removeItem(AUTOSAVE_KEY);
        S.seleccionadas = [];
        S.archivoActual = null;
        S.tplActivaId = "";
        S.enfoquesAplicados = [];
        if ($("gdd-titulo"))  $("gdd-titulo").value  = "";
        if ($("gdd-autor"))   $("gdd-autor").value   = "";
        if ($("gdd-version")) $("gdd-version").value = "0.1";
        renderSecList();
        renderTplSelect();
        renderGeneroSelect();
        afterLeftChange();
    }

    // Progreso visible del documento: antes era solo un texto chico
    // "N/M con contenido" escondido en la barra de la lista de secciones.
    // Ahora además hay una barra de progreso real arriba del documento (la
    // parte que el usuario realmente mira mientras trabaja), con
    // porcentaje, para saber de un vistazo qué tan completo está el GDD.
    function updateSetupSummary() {
        let total = 0, filled = 0;
        S.seleccionadas.forEach(sec => { total += sec.subsecciones.length; filled += seccionFilledCount(sec); });
        const pct = total ? Math.round((filled / total) * 100) : 0;

        const el = $("gdd-progress-summary");
        if (el) el.textContent = total ? `${filled}/${total} · ${pct}%` : "";

        const fill = $("gdd-progress-bar-fill");
        const pctEl = $("gdd-progress-bar-pct");
        const wrap = $("gdd-progress-bar-wrap");
        if (fill) fill.style.width = pct + "%";
        if (pctEl) pctEl.textContent = total ? `${pct}% completo · ${filled}/${total} subsecciones` : "Sin secciones aún";
        if (wrap) wrap.classList.toggle("gdd-progress-bar--done", total > 0 && filled === total);
    }

    // ── Plantillas ────────────────────────────────────────
    function renderTplSelect() {
        const sel = $("gdd-tpl-select");
        if (!sel) return;
        sel.innerHTML = `<option value="">Elegir plantilla base</option>`;
        S.plantillaCats.forEach(cat => {
            const og = document.createElement("optgroup");
            og.label = cat.categoria;
            cat.items.forEach(p => {
                const o = document.createElement("option");
                o.value = "b:" + p.id;
                o.textContent = `${p.emoji} ${p.nombre}`;
                og.appendChild(o);
            });
            sel.appendChild(og);
        });
        if (S.customTemplates.length) {
            const og2 = document.createElement("optgroup");
            og2.label = "⭐ Mis plantillas";
            S.customTemplates.forEach(p => {
                const o = document.createElement("option");
                o.value = "c:" + p.id;
                o.textContent = `${p.emoji || "⭐"} ${p.nombre}`;
                og2.appendChild(o);
            });
            sel.appendChild(og2);
        }
        sel.value = S.tplActivaId || "";
        updateTplDeleteBtn();
    }
    function updateTplDeleteBtn() {
        const btn = $("gdd-tpl-delete");
        if (btn) btn.style.display = S.tplActivaId.startsWith("c:") ? "" : "none";
    }
    function aplicarPlantilla(value) {
        S.tplActivaId = value || "";
        if (!value) { updateTplDeleteBtn(); return; }
        if (value.startsWith("b:")) {
            const id = value.slice(2);
            const p = S.plantillas.find(pl => pl.id === id);
            if (!p) return;
            S.seleccionadas = p.secciones.map(sid => {
                const sec = S.secciones.find(s => s.id === sid);
                if (!sec) return null;
                const subs = (p.subsecciones && p.subsecciones[sid]) || sec.subsecciones || [];
                return { id: sid, nombre: sec.nombre, custom: false, descripcion: sec.descripcion || "", subsecciones: subs.map(mkSubFromCatalog) };
            }).filter(Boolean);
        } else if (value.startsWith("c:")) {
            const id = value.slice(2);
            const p = S.customTemplates.find(pl => pl.id === id);
            if (!p) return;
            S.seleccionadas = JSON.parse(JSON.stringify(p.seleccionadas || [])).map(sec => ({ ...sec, subsecciones: (sec.subsecciones || []).map(normalizarSub) }));
        }
        renderSecList();
        afterLeftChange();
        updateTplDeleteBtn();
    }
    function guardarPlantillaActual() {
        if (!S.seleccionadas.length) return;
        const nombre = (prompt("Nombre de la plantilla:", "Mi plantilla") || "").trim();
        if (!nombre) return;
        const emoji = (prompt("Emoji para la plantilla (opcional):", "⭐") || "⭐").trim() || "⭐";
        const id = "custom_" + Date.now().toString(36);
        S.customTemplates.push({ id, nombre, emoji, seleccionadas: JSON.parse(JSON.stringify(S.seleccionadas)) });
        saveCustomTemplates();
        S.tplActivaId = "c:" + id;
        renderTplSelect();
    }
    function eliminarPlantillaActual() {
        if (!S.tplActivaId.startsWith("c:")) return;
        if (!confirm("¿Eliminar esta plantilla guardada?")) return;
        const id = S.tplActivaId.slice(2);
        S.customTemplates = S.customTemplates.filter(p => p.id !== id);
        saveCustomTemplates();
        S.tplActivaId = "";
        renderTplSelect();
    }

    // ── Géneros (aditivos, no reinician la selección) ───────
    function renderGeneroSelect() {
        const sel = $("gdd-genero-select");
        if (!sel) return;
        sel.innerHTML = `<option value="">Elegir género/enfoque</option>` +
            S.generos.map(g => {
                const ya = S.enfoquesAplicados.includes(g.id);
                return `<option value="${g.id}" ${ya ? "disabled" : ""}>${g.emoji} ${g.nombre}${ya ? " (ya aplicado)" : ""}</option>`;
            }).join("");
        const chips = $("gdd-genero-chips");
        if (chips) {
            chips.innerHTML = S.enfoquesAplicados.map(id => {
                const g = S.generos.find(x => x.id === id);
                return g ? `<span class="gdd-chip">${g.emoji} ${g.nombre}</span>` : "";
            }).join("");
        }
    }
    function aplicarGenero(id) {
        const g = S.generos.find(x => x.id === id);
        if (!g || S.enfoquesAplicados.includes(id)) return;
        Object.entries(g.adiciones || {}).forEach(([sid, subs]) => {
            let sec = S.seleccionadas.find(s => s.id === sid && !s.custom);
            if (!sec) {
                const catSec = S.secciones.find(s => s.id === sid);
                if (!catSec) return;
                sec = { id: sid, nombre: catSec.nombre, custom: false, descripcion: catSec.descripcion || "", subsecciones: [] };
                S.seleccionadas.push(sec);
            }
            subs.forEach(nombre => {
                const ya = sec.subsecciones.some(s => s.titulo.toLowerCase() === nombre.toLowerCase());
                if (!ya) sec.subsecciones.push(mkSubFromCatalog(nombre));
            });
        });
        S.enfoquesAplicados.push(id);
        renderSecList();
        renderGeneroSelect();
        afterLeftChange();
        if ($("gdd-genero-select")) $("gdd-genero-select").value = "";
    }

    // ── Lista de secciones (panel izquierdo) ────────────────
    function leftSecLabel(sec) {
        const emoji = sec.custom ? "✦" : (SECTION_EMOJI[sec.id] || "▪️");
        return `${emoji} ${sec.nombre}`;
    }

    function renderSecList() {
        const list = $("gdd-sec-list");
        if (!list) return;
        list.innerHTML = "";
        if (!S.seleccionadas.length) {
            list.innerHTML = `<div class="gdd-placeholder-sm">Elige una plantilla o añade secciones</div>`;
            updateSetupSummary();
            return;
        }
        S.seleccionadas.forEach((sec, idx) => {
            const n = sec.subsecciones.length;
            const filled = seccionFilledCount(sec);
            const item = document.createElement("div");
            item.className = "gdd-sec-item";
            item.dataset.idx = idx;
            item.innerHTML = `
                <div class="gdd-sec-header">
                    <span class="gdd-sec-drag" title="Arrastrar para reordenar">⠿</span>
                    <span class="gdd-sec-name">${esc(leftSecLabel(sec))}</span>
                    <span class="gdd-sec-badge ${n && filled === n ? "filled" : (filled > 0 ? "partial" : "")}">${filled}/${n}</span>
                    <button type="button" class="gdd-sec-dup" data-idx="${idx}" title="Duplicar sección">⧉</button>
                    <button type="button" class="gdd-sec-remove" data-idx="${idx}" title="Eliminar sección">✕</button>
                </div>
                <div class="gdd-sec-subs" id="gdd-subs-${idx}" style="display:none"></div>`;
            list.appendChild(item);
            renderSubs(idx);

            item.querySelector(".gdd-sec-header").addEventListener("click", e => {
                if (e.target.closest(".gdd-sec-drag, .gdd-sec-dup, .gdd-sec-remove")) return;
                const p = $(`gdd-subs-${idx}`);
                if (p) p.style.display = p.style.display === "none" ? "block" : "none";
            });

            attachDragHandle(item, idx);
        });

        list.querySelectorAll(".gdd-sec-remove").forEach(b => {
            b.onclick = e => { e.stopPropagation(); S.seleccionadas.splice(+b.dataset.idx, 1); renderSecList(); afterLeftChange(); };
        });
        list.querySelectorAll(".gdd-sec-dup").forEach(b => {
            b.onclick = e => {
                e.stopPropagation();
                const idx = +b.dataset.idx;
                const copia = JSON.parse(JSON.stringify(S.seleccionadas[idx]));
                copia.nombre = copia.nombre + " (copia)";
                S.seleccionadas.splice(idx + 1, 0, copia);
                renderSecList();
                afterLeftChange();
            };
        });
        updateSetupSummary();
    }

    function renderSubs(idx) {
        const sec   = S.seleccionadas[idx];
        const panel = $(`gdd-subs-${idx}`);
        if (!panel || !sec) return;
        const disponibles = sec.custom ? [] : (S.secciones.find(s => s.id === sec.id)?.subsecciones || []);

        panel.innerHTML = "";
        const lista = document.createElement("div");
        lista.className = "gdd-subs-lista";
        sec.subsecciones.forEach((sub, si) => {
            const row = document.createElement("div");
            row.className = "gdd-sub-row";
            row.innerHTML = `<span class="gdd-sub-name" title="Ir a esta subsección en el visualizador">${sub.editado ? "🟢" : "⚪"} ${esc(sub.titulo)}</span><button type="button" class="gdd-sub-remove" title="Quitar">✕</button>`;
            row.querySelector(".gdd-sub-name").onclick = () => irASubseccion(idx, si);
            row.querySelector(".gdd-sub-remove").onclick = () => {
                sec.subsecciones.splice(si, 1);
                renderSubs(idx);
                afterLeftChange();
            };
            lista.appendChild(row);
        });
        panel.appendChild(lista);

        const addRow = document.createElement("div");
        addRow.className = "gdd-sub-add-row";
        if (disponibles.length) {
            const selEl = document.createElement("select");
            selEl.className = "ui-inp gdd-select gdd-sub-select";
            selEl.innerHTML = `<option value="">+ Sugerida…</option>` +
                disponibles.filter(d => !sec.subsecciones.some(s => s.titulo === d)).map(d => `<option value="${d}">${d}</option>`).join("");
            selEl.onchange = () => {
                if (!selEl.value) return;
                sec.subsecciones.push(mkSubFromCatalog(selEl.value));
                renderSubs(idx);
                afterLeftChange();
            };
            addRow.appendChild(selEl);
        }
        const inp = document.createElement("input");
        inp.className = "ui-inp gdd-input gdd-sub-input";
        inp.placeholder = "Subtítulo personalizado…";
        inp.type = "text";
        inp.autocomplete = "off";
        const addBtn = document.createElement("button");
        addBtn.type = "button";
        addBtn.className = "ui-btn sm gdd-mini-btn";
        addBtn.textContent = "+";
        addBtn.onclick = () => {
            const v = inp.value.trim();
            if (v && !sec.subsecciones.some(s => s.titulo === v)) {
                sec.subsecciones.push(mkSubEmpty(v));
                inp.value = "";
                renderSubs(idx);
                afterLeftChange();
            }
        };
        inp.onkeydown = e => { if (e.key === "Enter") addBtn.click(); };
        addRow.appendChild(inp);
        addRow.appendChild(addBtn);
        panel.appendChild(addRow);
    }

    function patchLeftSecName(i) {
        const item = $("gdd-sec-list")?.children[i];
        const nameEl = item?.querySelector(".gdd-sec-name");
        if (nameEl) nameEl.textContent = leftSecLabel(S.seleccionadas[i]);
    }
    function patchSecNombreDom(i, excludeEl) {
        const val = S.seleccionadas[i].nombre;
        document.querySelectorAll(`[data-role="sec-nombre"][data-sec="${i}"], [data-role="toc-nombre"][data-sec="${i}"]`).forEach(el => {
            if (el !== excludeEl) el.textContent = val;
        });
    }
    function patchLeftSubName(i, j) {
        const row = $(`gdd-subs-${i}`)?.querySelectorAll(".gdd-sub-name")[j];
        if (row) row.textContent = `${S.seleccionadas[i].subsecciones[j].editado ? "🟢" : "⚪"} ${S.seleccionadas[i].subsecciones[j].titulo}`;
    }
    function updateBadgeForSection(i) {
        const item = $("gdd-sec-list")?.children[i];
        const badge = item?.querySelector(".gdd-sec-badge");
        const sec = S.seleccionadas[i];
        if (!badge || !sec) return;
        const n = sec.subsecciones.length, filled = seccionFilledCount(sec);
        badge.textContent = `${filled}/${n}`;
        badge.classList.toggle("filled", n > 0 && filled === n);
        badge.classList.toggle("partial", filled > 0 && filled < n);
        updateSetupSummary();
    }

    // ── Drag & drop por mouse (no usa HTML5 DnD nativo) ─────
    function attachDragHandle(item, idx) {
        const handle = item.querySelector(".gdd-sec-drag");
        handle.addEventListener("mousedown", e => {
            if (e.button !== 0) return;
            e.preventDefault();
            dragState = { fromIdx: idx, itemEl: item, overIdx: idx };
            item.classList.add("dragging");
            document.addEventListener("mousemove", onDragMove);
            document.addEventListener("mouseup", onDragEnd);
        });
    }
    function onDragMove(e) {
        if (!dragState) return;
        const list = $("gdd-sec-list");
        if (!list) return;
        const items = Array.from(list.children).filter(c => c.classList.contains("gdd-sec-item"));
        let overIdx = items.length - 1;
        for (let k = 0; k < items.length; k++) {
            if (items[k] === dragState.itemEl) continue;
            const rect = items[k].getBoundingClientRect();
            const mid = rect.top + rect.height / 2;
            if (e.clientY < mid) { overIdx = k; break; }
        }
        dragState.overIdx = overIdx;
        items.forEach((it, k) => it.classList.toggle("drag-over-line", k === overIdx && it !== dragState.itemEl));
    }
    function onDragEnd() {
        document.removeEventListener("mousemove", onDragMove);
        document.removeEventListener("mouseup", onDragEnd);
        document.querySelectorAll(".gdd-sec-item").forEach(i => i.classList.remove("dragging", "drag-over-line"));
        if (dragState && dragState.overIdx !== dragState.fromIdx) {
            const [moved] = S.seleccionadas.splice(dragState.fromIdx, 1);
            let to = dragState.overIdx;
            if (to > dragState.fromIdx) to -= 1;
            S.seleccionadas.splice(to, 0, moved);
            renderSecList();
            afterLeftChange();
        }
        dragState = null;
    }

    // ── Mini-parser Markdown → HTML (subconjunto usado por engine.js) ──
    function inlineMd(s) {
        let t = esc(s);
        t = t.replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>");
        t = t.replace(/(^|[^*])\*([^*]+?)\*(?!\*)/g, "$1<em>$2</em>");
        t = t.replace(/==([^=]+)==/g, "<mark>$1</mark>");
        t = t.replace(/`([^`]+)`/g, "<code>$1</code>");
        return t;
    }
    function mdToHtml(md) {
        const lines = (md || "").split("\n");
        const html = [];
        let i = 0, listBuf = null, tableBuf = null, quoteBuf = null;
        function flushList() {
            if (!listBuf) return;
            if (listBuf.type === "ul-cb") {
                html.push('<ul class="gdd-pv-list gdd-pv-checklist">' + listBuf.items.map(it =>
                    `<li class="${it.checked ? "checked" : ""}"><span class="gdd-pv-cb">${it.checked ? "☑" : "☐"}</span>${inlineMd(it.text)}</li>`).join("") + "</ul>");
            } else {
                const tag = listBuf.type === "ol" ? "ol" : "ul";
                html.push(`<${tag} class="gdd-pv-list">` + listBuf.items.map(it => `<li>${inlineMd(it)}</li>`).join("") + `</${tag}>`);
            }
            listBuf = null;
        }
        function flushTable() {
            if (!tableBuf) return;
            let t = '<table class="gdd-pv-table"><thead><tr>' + tableBuf.header.map(h => `<th>${inlineMd(h)}</th>`).join("") + "</tr></thead><tbody>";
            tableBuf.rows.forEach(r => { t += "<tr>" + r.map(c => `<td>${inlineMd(c)}</td>`).join("") + "</tr>"; });
            t += "</tbody></table>";
            html.push(t);
            tableBuf = null;
        }
        function flushQuote() {
            if (!quoteBuf) return;
            html.push(`<div class="gdd-pv-callout gdd-pv-callout--${quoteBuf.type}">${quoteBuf.lines.map(l => `<p>${inlineMd(l)}</p>`).join("")}</div>`);
            quoteBuf = null;
        }
        while (i < lines.length) {
            const trimmed = lines[i].trim();
            if (/^\|.*\|$/.test(trimmed)) {
                const cells = trimmed.slice(1, -1).split("|").map(c => c.trim());
                if (cells.every(c => /^:?-+:?$/.test(c))) { i++; continue; }
                flushList(); flushQuote();
                if (!tableBuf) tableBuf = { header: cells, rows: [] }; else tableBuf.rows.push(cells);
                i++; continue;
            } else { flushTable(); }
            if (trimmed.startsWith(">")) {
                flushList(); flushTable();
                let content = trimmed.replace(/^>\s?/, ""); let type = "plain";
                const callout = content.match(/^\[!(\w+)\]\s?(.*)$/);
                if (callout) { type = callout[1].toLowerCase(); content = callout[2]; }
                else if (/^[⚠️💡📋📌🚩✨]/.test(content)) { type = "note"; }
                if (!quoteBuf || quoteBuf.type !== type) { flushQuote(); quoteBuf = { type, lines: [] }; }
                if (content) quoteBuf.lines.push(content);
                i++; continue;
            } else { flushQuote(); }
            const cbMatch = trimmed.match(/^-\s\[([ xX])\]\s?(.*)$/);
            if (cbMatch) {
                flushTable();
                if (!listBuf || listBuf.type !== "ul-cb") { flushList(); listBuf = { type: "ul-cb", items: [] }; }
                listBuf.items.push({ checked: cbMatch[1].toLowerCase() === "x", text: cbMatch[2] });
                i++; continue;
            }
            if (/^-\s+/.test(trimmed)) {
                flushTable(); flushQuote();
                if (!listBuf || listBuf.type !== "ul") { flushList(); listBuf = { type: "ul", items: [] }; }
                listBuf.items.push(trimmed.replace(/^-\s+/, "")); i++; continue;
            }
            if (/^\d+\.\s+/.test(trimmed)) {
                flushTable(); flushQuote();
                if (!listBuf || listBuf.type !== "ol") { flushList(); listBuf = { type: "ol", items: [] }; }
                listBuf.items.push(trimmed.replace(/^\d+\.\s+/, "")); i++; continue;
            }
            flushList(); flushTable(); flushQuote();
            if (/^####\s+/.test(trimmed)) { html.push(`<h4>${inlineMd(trimmed.replace(/^####\s+/, ""))}</h4>`); i++; continue; }
            if (/^(-{3,}|\*{3,})$/.test(trimmed)) { html.push('<hr class="gdd-pv-hr"/>'); i++; continue; }
            // Imágenes de referencia (![nombre](data:...) o URL) -
            // se guardan como su propia línea de markdown, igual que
            // cualquier otro contenido, así viajan solas con el resto del
            // documento (guardado, exportado a .md, y copiado con formato
            // a Notion vía buildCleanHtmlForClipboard).
            const imgMatch = trimmed.match(/^!\[([^\]]*)\]\((data:image\/[a-zA-Z0-9+.-]+;base64,[A-Za-z0-9+/=]+|https?:\/\/\S+)\)$/);
            if (imgMatch) {
                html.push(`<img class="gdd-pv-img" src="${imgMatch[2]}" alt="${esc(imgMatch[1])}" title="${esc(imgMatch[1])}"/>`);
                i++; continue;
            }
            if (trimmed === "") { i++; continue; }
            html.push(`<p>${inlineMd(trimmed)}</p>`);
            i++;
        }
        flushList(); flushTable(); flushQuote();
        return html.join("\n");
    }
    function renderContentDisplay(text, placeholder) {
        const t = (text || "").trim();
        if (!t) {
            const hint = (placeholder || "").trim()
                ? mdToHtml(placeholder) + `<span class="gdd-pv-placeholder-tag">pista: clic para reemplazar</span>`
                : `<span class="gdd-pv-placeholder">Clic para escribir contenido…</span>`;
            return `<div class="gdd-pv-placeholder-block">${hint}</div>`;
        }
        return mdToHtml(text);
    }

    // ── Detección de "cajas especiales" (checklists / tablas) para editarlas como cajas reales ──
    function detectContentType(text) {
        const lines = (text || "").split("\n").map(l => l.trim()).filter(l => l.length);
        if (!lines.length) return { type: "empty" };
        if (lines.every(l => /^-\s\[[ xX]\]/.test(l))) {
            return { type: "checklist", items: lines.map(l => {
                const m = l.match(/^-\s\[([ xX])\]\s?(.*)$/);
                return { checked: m[1].toLowerCase() === "x", text: m[2] };
            }) };
        }
        if (lines.length >= 2 && /^\|.*\|$/.test(lines[0]) && /^\|[\s:|-]+\|$/.test(lines[1])) {
            const header = lines[0].slice(1, -1).split("|").map(c => c.trim());
            const rows = lines.slice(2).filter(l => /^\|.*\|$/.test(l)).map(l => l.slice(1, -1).split("|").map(c => c.trim()));
            return { type: "table", header, rows };
        }
        return { type: "freeform" };
    }
    function serializeChecklist(items) {
        if (!items.length) return "";
        return items.map(it => `- [${it.checked ? "x" : " "}] ${it.text}`).join("\n") + "\n\n";
    }
    function serializeTable(header, rows) {
        const sep = "|" + header.map(() => "---").join("|") + "|";
        const headerLine = "| " + header.join(" | ") + " |";
        const rowLines = rows.map(r => "| " + r.join(" | ") + " |");
        return [headerLine, sep, ...rowLines].join("\n") + "\n\n";
    }
    function readChecklistFromDom(wrapEl) {
        return Array.from(wrapEl.querySelectorAll(".gdd-pv-cb-row")).map(row => ({
            checked: row.querySelector(".gdd-pv-cb-input").checked,
            text: row.querySelector(".gdd-pv-cb-text").textContent,
        }));
    }
    function readTableFromDom(wrapEl) {
        const table = wrapEl.querySelector(".gdd-pv-table-edit");
        const header = Array.from(table.querySelectorAll("thead th")).map(th => th.textContent);
        const rows = Array.from(table.querySelectorAll("tbody tr")).map(tr => Array.from(tr.querySelectorAll("td")).map(td => td.textContent));
        return { header, rows };
    }
    function contentDataAttrs(i, j, hijoIdx) {
        return `data-sec="${i}" data-sub="${j}"` + (hijoIdx !== null && hijoIdx !== undefined ? ` data-hijo="${hijoIdx}"` : "");
    }

    // ── Estado (Milestones/Roadmap): clic en la casilla en vez de escribir emojis ──
    const ESTADO_DONE = "✅", ESTADO_CURRENT = "🔄", ESTADO_PENDING = "🕐";
    function isEstadoHeader(h) { return (h || "").trim().toLowerCase() === "estado"; }

    // Línea de imagen de referencia como su propio bloque de markdown.
    const IMG_LINE_RE = /^!\[([^\]]*)\]\((data:image\/[a-zA-Z0-9+.-]+;base64,[A-Za-z0-9+/=]+|https?:\/\/\S+)\)$/;

    // Antes una imagen se guardaba como una línea más dentro del
    // mismo texto libre de la subsección -- al hacer clic para editar, se
    // abría el textarea con TODO el contenido (incluyendo el data URL
    // base64 de la imagen, que son cientos de "líneas" visuales). Ahora el
    // contenido se parte en bloques alternados de texto/imagen: cada imagen
    // se renderiza aparte (no editable como texto) y cada bloque de texto
    // se edita solo, incluyendo uno vacío después de cada imagen para poder
    // escribir la siguiente referencia debajo.
    function parseContentBlocks(text) {
        const lines = (text || "").split("\n");
        const raw = [];
        let buf = [];
        const flush = () => { raw.push({ type: "text", value: buf.join("\n").trim() }); buf = []; };
        lines.forEach(line => {
            const m = line.trim().match(IMG_LINE_RE);
            if (m) { flush(); raw.push({ type: "image", alt: m[1], src: m[2] }); }
            else buf.push(line);
        });
        flush();
        if (raw.length && raw[raw.length - 1].type === "image") raw.push({ type: "text", value: "" });
        return raw;
    }
    function hasImageBlock(text) {
        return (text || "").split("\n").some(l => IMG_LINE_RE.test(l.trim()));
    }
    function commitBlocksWrap(wrap) {
        if (!wrap) return;
        const { i, j, hijoIdx, target } = getWrapTarget(wrap);
        if (!target) return;
        const parts = [];
        Array.from(wrap.children).forEach(child => {
            if (child.classList.contains("gdd-pv-img-block")) {
                const img = child.querySelector("img");
                if (img) parts.push(`![${img.getAttribute("alt") || ""}](${img.getAttribute("src") || ""})`);
            } else if (child.classList.contains("gdd-pv-block-text")) {
                const ta = child.querySelector(".gdd-pv-content-edit");
                const val = (ta ? ta.value : "").trim();
                if (val) parts.push(val);
            }
        });
        const newVal = parts.join("\n\n");
        if (newVal === target.contenido) return;
        target.contenido = newVal;
        target.editado = newVal.trim() !== (target._original || "").trim();
        if (hijoIdx === null) patchLeftSubName(i, j);
        updateBadgeForSection(i);
        scheduleAutosave();
    }

    // Adjuntar imágenes: disponible en cualquier subsección (no
    // solo Referencias), útil para mockups de UI, arte de personajes,
    // capturas de nivel, etc.
    function renderContentBlock(text, i, j, hijoIdx, placeholder, allowImages) {
        const info = detectContentType(text);
        const attrs = contentDataAttrs(i, j, hijoIdx);
        const imgBtn = allowImages
            ? `<button type="button" class="gdd-pv-img-add" ${attrs} title="Adjuntar imagen de referencia">🖼 + imagen</button>`
            : "";
        if (info.type === "checklist") {
            let html = `<div class="gdd-pv-content-wrap gdd-pv-checklist-edit" ${attrs}>`;
            info.items.forEach(it => {
                html += `<label class="gdd-pv-cb-row"><input type="checkbox" class="gdd-pv-cb-input" ${it.checked ? "checked" : ""}><span contenteditable="true" class="gdd-pv-cb-text">${esc(it.text)}</span></label>`;
            });
            html += `<button type="button" class="gdd-pv-add-row" data-kind="checklist">+ añadir opción</button></div>`;
            return html + imgBtn;
        }
        if (info.type === "table") {
            let html = `<div class="gdd-pv-content-wrap gdd-pv-table-wrap" ${attrs}><table class="gdd-pv-table-edit"><thead><tr>`;
            info.header.forEach(h => { html += `<th contenteditable="true">${esc(h)}</th>`; });
            html += `</tr></thead><tbody>`;
            const estadoColIdx = info.header.findIndex(isEstadoHeader);
            info.rows.forEach(r => {
                html += `<tr>`;
                r.forEach((c, ci) => {
                    if (ci === estadoColIdx) html += `<td class="gdd-pv-estado-cell" title="Clic para marcar como actual">${esc(c) || ESTADO_PENDING}</td>`;
                    else html += `<td contenteditable="true">${esc(c)}</td>`;
                });
                html += `</tr>`;
            });
            html += `</tbody></table><button type="button" class="gdd-pv-add-row" data-kind="table">+ añadir fila</button></div>`;
            return html + imgBtn;
        }
        if (hasImageBlock(text)) {
            const blocks = parseContentBlocks(text);
            let html = `<div class="gdd-pv-content-wrap gdd-pv-blocks-wrap" ${attrs}>`;
            blocks.forEach(b => {
                if (b.type === "image") {
                    html += `<div class="gdd-pv-img-block">
                        <img class="gdd-pv-img" src="${b.src}" alt="${escAttr(b.alt)}" title="${escAttr(b.alt)}"/>
                        <button type="button" class="gdd-pv-img-remove" title="Quitar imagen">✕ quitar imagen</button>
                    </div>`;
                } else {
                    const disp = b.value.trim() ? mdToHtml(b.value) : `<span class="gdd-pv-placeholder">Clic para escribir texto (p. ej. la siguiente referencia)…</span>`;
                    html += `<div class="gdd-pv-block-text">
                        <div class="gdd-pv-content-display" data-role="display">${disp}</div>
                        <textarea class="gdd-pv-content-edit" style="display:none">${esc(b.value)}</textarea>
                    </div>`;
                }
            });
            html += `</div>`;
            return html + imgBtn;
        }
        return `<div class="gdd-pv-content-wrap" ${attrs}>
                    <div class="gdd-pv-content-display" data-role="display">${renderContentDisplay(text, placeholder)}</div>
                    <textarea class="gdd-pv-content-edit" placeholder="${escAttr(placeholder || "")}" style="display:none">${esc(text)}</textarea>
                </div>${imgBtn}`;
    }
    function getWrapTarget(wrapEl) {
        const i = +wrapEl.dataset.sec, j = +wrapEl.dataset.sub;
        const hijoIdx = wrapEl.dataset.hijo !== undefined ? +wrapEl.dataset.hijo : null;
        const target = hijoIdx !== null ? S.seleccionadas[i]?.subsecciones[j]?.hijos[hijoIdx] : S.seleccionadas[i]?.subsecciones[j];
        return { i, j, hijoIdx, target };
    }
    function commitWrap(wrapEl) {
        if (!wrapEl) return;
        const { i, j, hijoIdx, target } = getWrapTarget(wrapEl);
        if (!target) return;
        let newVal = null;
        if (wrapEl.classList.contains("gdd-pv-checklist-edit")) newVal = serializeChecklist(readChecklistFromDom(wrapEl));
        else if (wrapEl.classList.contains("gdd-pv-table-wrap")) { const t = readTableFromDom(wrapEl); newVal = serializeTable(t.header, t.rows); }
        if (newVal === null || newVal === target.contenido) return;
        target.contenido = newVal;
        target.editado = newVal.trim() !== (target._original || "").trim();
        if (hijoIdx === null) patchLeftSubName(i, j);
        updateBadgeForSection(i);
        scheduleAutosave();
    }

    // ── Vista derecha: editor en vivo (estilizado) o texto plano ──
    function buildConfig() {
        return {
            titulo:   $("gdd-titulo")?.value  || "Nuevo Juego",
            autor:    $("gdd-autor")?.value   || "",
            version:  $("gdd-version")?.value || "0.1",
            formato:  S.formato,
            secciones: S.seleccionadas,
        };
    }

    // Versión HTML "limpia" del documento (sin los controles de
    // edición del panel en vivo: contenteditable, botones de +/-, etc.)
    // usada solo para la copia con formato al portapapeles (ver
    // gdd-copy-btn). Reutiliza mdToHtml para el cuerpo de cada subsección,
    // así que checklists/tablas/citas/imágenes salen exactamente igual que
    // en la vista previa, pero como HTML plano listo para pegar en Notion.
    function buildCleanHtmlForClipboard(config) {
        const titulo   = (config.titulo   || "Nuevo Juego").trim();
        const autor    = (config.autor    || "").trim();
        const version  = (config.version  || "0.1").trim();
        const fecha    = new Date().toISOString().slice(0, 10);
        const secciones = config.secciones || [];

        let html = `<h1>🎮 ${esc(titulo)}</h1>`;
        html += `<p><em>Versión ${esc(version)} · ${fecha}${autor ? ` · ${esc(autor)}` : ""} · ${secciones.length} secciones</em></p><hr/>`;

        html += `<h2>📌 Tabla de Contenidos</h2><ul>`;
        secciones.forEach(sec => {
            const emoji = sec.custom ? CUSTOM_EMOJI : (SECTION_EMOJI[sec.id] || "▪️");
            html += `<li>${emoji} <strong>${esc(sec.nombre)}</strong></li>`;
        });
        html += `</ul><hr/>`;

        secciones.forEach(sec => {
            const emoji = sec.custom ? CUSTOM_EMOJI : (SECTION_EMOJI[sec.id] || "▪️");
            html += `<h2>${emoji} ${esc(sec.nombre)}</h2>`;
            if (!sec.custom && sec.descripcion) html += `<blockquote>💡 <em>${esc(sec.descripcion)}</em></blockquote>`;

            const subs = sec.subsecciones || [];
            if (subs.length) {
                subs.forEach(sub => {
                    html += `<h3>${esc(sub.titulo)}</h3>`;
                    html += mdToHtml((sub.contenido && sub.contenido.trim()) ? sub.contenido : "_(sin contenido aún)_");
                    if (sec.custom && sub.hijos && sub.hijos.length) {
                        sub.hijos.forEach(h => {
                            html += `<h4>${esc(h.titulo)}</h4>`;
                            html += mdToHtml((h.contenido && h.contenido.trim()) ? h.contenido : "_(sin contenido aún)_");
                        });
                    }
                });
            } else {
                html += `<blockquote>⚠️ <em>Sección vacía: añade subsecciones para completarla.</em></blockquote>`;
            }
            html += `<hr/>`;
        });
        return html;
    }

    function buildLivePreviewHtml() {
        const titulo  = ($("gdd-titulo")?.value || "Nuevo Juego").trim();
        const autor   = ($("gdd-autor")?.value  || "").trim();
        const version = ($("gdd-version")?.value || "0.1").trim();
        const fecha   = new Date().toISOString().slice(0, 10);

        let html = `<div class="gdd-pv-inner">`;
        html += `<h1><span class="gdd-pv-emoji" contenteditable="false">🎮</span><span contenteditable="true" data-role="doc-titulo">${esc(titulo)}</span></h1>`;
        html += `<div class="gdd-pv-meta">Versión ${esc(version)} · ${fecha}${autor ? ` · ${esc(autor)}` : ""}</div><hr class="gdd-pv-hr"/>`;

        html += `<h2 class="gdd-pv-toc-title">📌 Tabla de Contenidos</h2><ul class="gdd-pv-list gdd-pv-toc-list">`;
        S.seleccionadas.forEach((sec, i) => {
            const emoji = sec.custom ? "✦" : (SECTION_EMOJI[sec.id] || "▪️");
            html += `<li>${emoji} <strong contenteditable="true" data-role="toc-nombre" data-sec="${i}">${esc(sec.nombre)}</strong></li>`;
        });
        html += `</ul><hr class="gdd-pv-hr"/>`;

        S.seleccionadas.forEach((sec, i) => {
            const emoji = sec.custom ? "✦" : (SECTION_EMOJI[sec.id] || "▪️");
            html += `<div class="gdd-pv-section" id="pv-sec-${i}">`;
            html += `<h2><span class="gdd-pv-emoji" contenteditable="false">${emoji}</span><span contenteditable="true" data-role="sec-nombre" data-sec="${i}">${esc(sec.nombre)}</span></h2>`;
            if (!sec.custom && sec.descripcion) html += `<div class="gdd-pv-callout gdd-pv-callout--info"><p>${esc(sec.descripcion)}</p></div>`;

            sec.subsecciones.forEach((sub, j) => {
                html += `<div class="gdd-pv-sub" id="pv-sec-${i}-sub-${j}">`;
                html += `<h3 contenteditable="true" data-role="sub-titulo" data-sec="${i}" data-sub="${j}">${esc(sub.titulo)}</h3>`;
                html += renderContentBlock(sub.contenido, i, j, null, sub.placeholder, true);
                if (sec.custom) {
                    (sub.hijos || []).forEach((h, k) => {
                        html += `<div class="gdd-pv-hijo">
                            <div class="gdd-pv-hijo-hdr">
                              <h4 contenteditable="true" data-role="hijo-titulo" data-sec="${i}" data-sub="${j}" data-hijo="${k}">${esc(h.titulo)}</h4>
                              <button type="button" class="gdd-pv-hijo-remove" data-sec="${i}" data-sub="${j}" data-hijo="${k}" title="Quitar sub-subtítulo">✕</button>
                            </div>
                            ${renderContentBlock(h.contenido, i, j, k, h.placeholder, true)}
                        </div>`;
                    });
                    html += `<button type="button" class="gdd-pv-add-hijo" data-sec="${i}" data-sub="${j}">+ sub-subtítulo</button>`;
                }
                html += `</div>`;
            });
            html += `<hr class="gdd-pv-hr"/></div>`;
        });
        html += `</div>`;
        return html;
    }

    function renderResultView() {
        const area = $("gdd-result-area");
        const host = $("gdd-result-preview");
        if (!area || !host) return;
        if (S.vista === "plano") {
            area.style.display = "";
            host.style.display = "none";
            area.value = generarGdd(buildConfig());
        } else {
            area.style.display = "none";
            host.style.display = "";
            host.innerHTML = buildLivePreviewHtml();
        }
    }

    function afterLeftChange() {
        const hasContent = S.seleccionadas.length > 0;
        if ($("gdd-empty"))       $("gdd-empty").style.display = hasContent ? "none" : "flex";
        if ($("gdd-result-wrap")) $("gdd-result-wrap").style.display = hasContent ? "flex" : "none";
        if (hasContent) renderResultView();
        updateSetupSummary();
        scheduleAutosave();
    }

    function syncToggleButtons() {
        document.querySelectorAll("#gdd-format-toggle .gdd-toggle-btn").forEach(b => b.classList.toggle("active", b.dataset.fmt === S.formato));
        document.querySelectorAll("#gdd-view-toggle .gdd-toggle-btn").forEach(b => b.classList.toggle("active", b.dataset.view === S.vista));
    }

    function irASubseccion(i, j) {
        const go = () => requestAnimationFrame(() => {
            const target = $(`pv-sec-${i}-sub-${j}`);
            if (!target) return;
            target.scrollIntoView({ behavior: "smooth", block: "start" });
            target.classList.add("gdd-pv-flash");
            setTimeout(() => target.classList.remove("gdd-pv-flash"), 900);
        });
        if (S.vista !== "estilizado") {
            S.vista = "estilizado";
            renderResultView();
            syncToggleButtons();
        }
        go();
    }

    // Buscador dentro del documento (Ctrl+F / F3): para GDDs largos,
    // en vez de tener que scrollear a mano buscando dónde se mencionó algo.
    // Busca en título + contenido de cada subsección (y sub-subtítulos) y
    // salta entre coincidencias reutilizando el mismo scroll+flash que ya
    // usaba el panel izquierdo para "ir a esta subsección".
    let _searchMatches = [];
    let _searchIdx = -1;

    function gddIsActive() {
        const el = $("gdd-root");
        return !!el && el.offsetParent !== null;
    }
    function computeSearchMatches(query) {
        const q = query.trim().toLowerCase();
        const matches = [];
        if (!q) return matches;
        S.seleccionadas.forEach((sec, i) => {
            (sec.subsecciones || []).forEach((sub, j) => {
                const hay = `${sub.titulo}\n${sub.contenido || ""}`.toLowerCase();
                const hayHijo = (sub.hijos || []).some(h => `${h.titulo}\n${h.contenido || ""}`.toLowerCase().includes(q));
                if (hay.includes(q) || hayHijo) matches.push({ i, j });
            });
        });
        return matches;
    }
    function updateSearchCount() {
        const el = $("gdd-search-count");
        if (!el) return;
        const hasQuery = ($("gdd-search-input")?.value || "").trim().length > 0;
        el.textContent = _searchMatches.length ? `${_searchIdx + 1}/${_searchMatches.length}` : (hasQuery ? "0/0" : "");
    }
    function gotoSearchMatch() {
        if (_searchIdx < 0 || _searchIdx >= _searchMatches.length) return;
        const m = _searchMatches[_searchIdx];
        irASubseccion(m.i, m.j);
        updateSearchCount();
    }
    function runSearch() {
        _searchMatches = computeSearchMatches($("gdd-search-input")?.value || "");
        _searchIdx = _searchMatches.length ? 0 : -1;
        updateSearchCount();
        if (_searchIdx >= 0) gotoSearchMatch();
    }
    function searchNext() {
        if (!_searchMatches.length) return;
        _searchIdx = (_searchIdx + 1) % _searchMatches.length;
        gotoSearchMatch();
    }
    function searchPrev() {
        if (!_searchMatches.length) return;
        _searchIdx = (_searchIdx - 1 + _searchMatches.length) % _searchMatches.length;
        gotoSearchMatch();
    }
    function openSearchBar() {
        const bar = $("gdd-search-bar");
        if (!bar) return;
        bar.classList.remove("hidden");
        const inp = $("gdd-search-input");
        if (inp) { inp.focus(); inp.select(); }
    }
    function closeSearchBar() {
        const bar = $("gdd-search-bar");
        if (bar) bar.classList.add("hidden");
        _searchMatches = []; _searchIdx = -1;
        updateSearchCount();
    }
    // Un solo listener global (este script se ejecuta una vez por sesión,
    // no en cada render: ver _loadedUiScripts en main.js), filtrado por
    // gddIsActive() para no interceptar Ctrl+F/F3 en otras herramientas.
    document.addEventListener("keydown", e => {
        if (!gddIsActive()) return;
        const bar = $("gdd-search-bar");
        const isOpen = bar && !bar.classList.contains("hidden");
        if ((e.key === "f" || e.key === "F") && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            openSearchBar();
            return;
        }
        if (e.key === "F3") {
            e.preventDefault();
            if (!isOpen) { openSearchBar(); return; }
            if (e.shiftKey) searchPrev(); else searchNext();
            return;
        }
        if (e.key === "Escape" && isOpen) {
            closeSearchBar();
        }
    });

    function flashCopy() {
        const btn = $("gdd-copy-btn");
        if (!btn) return;
        btn.textContent = "✓ Copiado";
        btn.classList.add("copied");
        setTimeout(() => { btn.textContent = "Copiar"; btn.classList.remove("copied"); }, 1500);
    }
    function descargarMd() {
        const doc = generarGdd(buildConfig());
        if (!doc.trim()) return;
        const ext = S.formato === "txt" ? "txt" : "md";
        const nombre = slugFrom($("gdd-titulo")?.value || "gdd");
        const blob = new Blob([doc], { type: "text/plain;charset=utf-8" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url; a.download = `${nombre}-${S.formato}.${ext}`;
        document.body.appendChild(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 2000);
    }
    function slugFrom(str) {
        return (str || "gdd").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "")
            .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "gdd";
    }

    // ── Guardado en disco (tools/<id>/GDDs/*.gdd.json) ─────
    function strToBytes(str) { return Array.from(new TextEncoder().encode(str)); }
    function bytesToStr(bytes) { return new TextDecoder().decode(new Uint8Array(bytes)); }

    // Config.json de Settings > Generador de GDD (autor
    // predeterminado, formato predeterminado, carpeta de guardado).
    async function loadGddConfig(toolId) {
        const fallback = { default_author: "", default_format: "notion", save_folder: "" };
        try {
            const toolsDir = await invoke("get_user_data_dir");
            const path = `${toolsDir}/${toolId}/config.json`;
            const exists = await invoke("fs_exists", { path });
            if (!exists) return fallback;
            const bytes = await invoke("fs_read_file", { path });
            const cfg = JSON.parse(bytesToStr(bytes));
            return {
                default_author: cfg.default_author || "",
                default_format: cfg.default_format || "notion",
                save_folder: (cfg.save_folder || "").trim(),
            };
        } catch (e) {
            console.warn("GeneradorGDD: no se pudo cargar config.json:", e);
            return fallback;
        }
    }

    async function getGddDir() {
        if (S.config && S.config.save_folder) return S.config.save_folder.replace(/[\\/]+$/, "");
        if (!S._toolsDir) S._toolsDir = await invoke("get_user_data_dir");
        const base = S._toolsDir.replace(/[\\/]+$/, "");
        return `${base}/${TOOL_ID}/GDDs`;
    }
    async function listarProyectos() {
        try {
            const dir = await getGddDir();
            const entries = await invoke("fs_read_dir", { path: dir });
            return entries.filter(e => e.isFile && e.name.endsWith(".gdd.json"))
                .map(e => e.name.replace(/\.gdd\.json$/, "")).sort((a, b) => a.localeCompare(b));
        } catch (e) { return []; }
    }
    async function guardarProyecto() {
        const btn = $("gdd-save-btn");
        try {
            if (btn) { btn.disabled = true; btn.textContent = "Guardando…"; }
            const dir = await getGddDir();
            await invoke("fs_mkdir", { path: dir });
            let filename = S.archivoActual;
            if (!filename) {
                const base = slugFrom($("gdd-titulo")?.value || "gdd");
                filename = base;
                let n = 2;
                while (await invoke("fs_exists", { path: `${dir}/${filename}.gdd.json` })) { filename = `${base}-${n}`; n++; }
            }
            const json = JSON.stringify(buildPayload(), null, 2);
            await invoke("fs_write_file", { path: `${dir}/${filename}.gdd.json`, data: strToBytes(json) });
            S.archivoActual = filename;
            if (btn) btn.textContent = "✓ Guardado";
        } catch (e) {
            console.error("GDD: error guardando", e);
            if (btn) btn.textContent = "✗ Error";
        } finally {
            setTimeout(() => { if (btn) { btn.textContent = "💾 Guardar"; btn.disabled = false; } }, 1400);
        }
    }
    async function cargarProyecto(filename) {
        try {
            const dir = await getGddDir();
            const bytes = await invoke("fs_read_file", { path: `${dir}/${filename}.gdd.json` });
            const payload = JSON.parse(bytesToStr(bytes));
            aplicarPayload(payload);
            S.archivoActual = filename;
            $("gdd-modal-proyectos").style.display = "none";
        } catch (e) {
            console.error("GDD: error cargando proyecto", e);
            alert("No se pudo cargar ese GDD guardado.");
        }
    }
    async function eliminarProyecto(filename) {
        if (!confirm(`¿Eliminar "${filename}" definitivamente? Esta acción no se puede deshacer.`)) return;
        try {
            const dir = await getGddDir();
            await invoke("fs_remove", { path: `${dir}/${filename}.gdd.json` });
            if (S.archivoActual === filename) S.archivoActual = null;
            await abrirModalProyectos();
        } catch (e) { console.error("GDD: error eliminando proyecto", e); }
    }
    async function abrirModalProyectos() {
        const body = $("gdd-modal-proyectos-body");
        body.innerHTML = `<div class="gdd-placeholder-sm">Buscando GDDs guardados…</div>`;
        $("gdd-modal-proyectos").style.display = "flex";
        const nombres = await listarProyectos();
        if (!nombres.length) { body.innerHTML = `<div class="gdd-placeholder-sm">Aún no has guardado ningún GDD en la carpeta "GDDs" de esta herramienta.</div>`; return; }
        body.innerHTML = "";
        nombres.forEach(name => {
            const row = document.createElement("div");
            row.className = "gdd-std-row";
            row.innerHTML = `
                <div class="gdd-std-info"><span class="gdd-std-name">📄 ${esc(name)}</span></div>
                <button type="button" class="ui-btn sm gdd-mini-btn" data-action="load">Abrir</button>
                <button type="button" class="ui-btn sm gdd-mini-btn gdd-tpl-delete-btn" data-action="del" title="Eliminar">🗑</button>`;
            row.querySelector('[data-action="load"]').onclick = () => cargarProyecto(name);
            row.querySelector('[data-action="del"]').onclick = () => eliminarProyecto(name);
            body.appendChild(row);
        });
    }

    // ── Modal "Añadir estándar" con buscador (no se cierra al añadir) ──
    function renderStdModal(filtro) {
        _lastStdSearch = filtro || "";
        const body = $("gdd-modal-std-body");
        if (!body) return;
        const f = _lastStdSearch.toLowerCase().trim();
        const secciones = S.secciones.filter(sec => !f || sec.nombre.toLowerCase().includes(f) || (sec.descripcion || "").toLowerCase().includes(f));
        body.innerHTML = "";
        if (!secciones.length) { body.innerHTML = `<div class="gdd-placeholder-sm">Sin resultados para "${esc(filtro)}"</div>`; return; }
        secciones.forEach(sec => {
            const ya = S.seleccionadas.some(s => s.id === sec.id && !s.custom);
            const emoji = SECTION_EMOJI[sec.id] || "▪️";
            const row = document.createElement("div");
            row.className = "gdd-std-row" + (ya ? " already" : "");
            row.innerHTML = `
                <div class="gdd-std-info"><span class="gdd-std-name">${emoji} ${esc(sec.nombre)}</span><span class="gdd-std-desc">${esc(sec.descripcion)}</span></div>
                <button type="button" class="ui-btn sm gdd-mini-btn" ${ya ? "disabled" : ""}>${ya ? "✓" : "Añadir"}</button>`;
            if (!ya) {
                row.querySelector("button").onclick = () => {
                    S.seleccionadas.push({ id: sec.id, nombre: sec.nombre, custom: false, descripcion: sec.descripcion || "", subsecciones: sec.subsecciones.map(mkSubFromCatalog) });
                    renderSecList();
                    afterLeftChange();
                    renderStdModal(_lastStdSearch);
                };
            }
            body.appendChild(row);
        });
    }

    // ── Sección personalizada (con soporte de sub-subtítulos) ──
    function parseCustomSubs(text) {
        const mk = t => ({ titulo: t, contenido: "", editado: false, _original: "", hijos: [], placeholder: "" });
        const lines = (text || "").split("\n");
        const result = [];
        let current = null;
        lines.forEach(raw => {
            if (!raw.trim()) return;
            const nested = /^\t/.test(raw) || /^ {2,}/.test(raw) || /^\s*-\s+/.test(raw);
            const clean = raw.replace(/^[\t ]*-?\s*/, "").trim();
            if (nested && current) current.hijos.push(mk(clean));
            else { current = mk(raw.trim()); result.push(current); }
        });
        return result;
    }

    // ── Autogrow para textareas de contenido ────────────────
    function autoGrow(ta) { ta.style.height = "auto"; ta.style.height = (ta.scrollHeight + 2) + "px"; }

    function selectAllContentEditable(el) {
        const range = document.createRange();
        range.selectNodeContents(el);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
    }

    // Adjuntar imágenes a una subsección de Referencias: se leen
    // como data URL (base64) y se insertan como su propia línea de
    // markdown (![nombre](data:...)) al final del contenido, así quedan
    // guardadas junto con el resto del GDD (archivo .gdd.json), se
    // exportan en el .md, y viajan con formato al copiar a Notion.
    function readFileAsDataUrl(file) {
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(reader.result);
            reader.onerror = () => reject(reader.error);
            reader.readAsDataURL(file);
        });
    }
    function attachImageToSub(i, j, hijoIdx) {
        const input = document.createElement("input");
        input.type = "file";
        input.accept = "image/png,image/jpeg,image/gif,image/webp";
        input.multiple = true;
        input.onchange = () => {
            const files = Array.from(input.files || []);
            if (!files.length) return;
            Promise.all(files.map(readFileAsDataUrl)).then(dataUrls => {
                const target = hijoIdx !== null
                    ? S.seleccionadas[i]?.subsecciones[j]?.hijos[hijoIdx]
                    : S.seleccionadas[i]?.subsecciones[j];
                if (!target) return;
                let addition = "";
                dataUrls.forEach((dataUrl, idx) => {
                    const name = files[idx].name.replace(/\.[^.]+$/, "");
                    addition += `\n![${name}](${dataUrl})\n`;
                });
                target.contenido = ((target.contenido || "").replace(/\s+$/, "") + "\n\n" + addition.trim() + "\n\n").replace(/^\n+/, "");
                target.editado = target.contenido.trim() !== (target._original || "").trim();
                renderResultView();
                if (hijoIdx === null) patchLeftSubName(i, j);
                updateBadgeForSection(i);
                scheduleAutosave();
            }).catch(() => alert("No se pudo leer una de las imágenes."));
        };
        input.click();
    }

    // ── Delegación de eventos del panel derecho (edición en vivo) ──
    function wireRightPanelEvents(host) {
        host.addEventListener("click", e => {
            const disp = e.target.closest(".gdd-pv-content-display");
            if (disp) {
                const localWrap = disp.closest(".gdd-pv-block-text") || disp.closest(".gdd-pv-content-wrap");
                const ta = localWrap.querySelector(".gdd-pv-content-edit");
                disp.style.display = "none";
                ta.style.display = "";
                autoGrow(ta);
                ta.focus();
                return;
            }
            const imgRemove = e.target.closest(".gdd-pv-img-remove");
            if (imgRemove) {
                const wrap = imgRemove.closest(".gdd-pv-blocks-wrap");
                imgRemove.closest(".gdd-pv-img-block")?.remove();
                commitBlocksWrap(wrap);
                return;
            }
            const estadoCell = e.target.closest(".gdd-pv-estado-cell");
            if (estadoCell) {
                const table = estadoCell.closest(".gdd-pv-table-edit");
                const wrap = estadoCell.closest(".gdd-pv-content-wrap");
                const row = estadoCell.closest("tr");
                if (table && wrap && row) {
                    const colIdx = Array.from(table.querySelectorAll("thead th")).findIndex(th => isEstadoHeader(th.textContent));
                    const rows = Array.from(table.querySelectorAll("tbody tr"));
                    const rowIdx = rows.indexOf(row);
                    if (colIdx >= 0 && rowIdx >= 0) {
                        rows.forEach((tr, ri) => {
                            const cell = tr.children[colIdx];
                            if (!cell) return;
                            cell.textContent = ri < rowIdx ? ESTADO_DONE : (ri === rowIdx ? ESTADO_CURRENT : ESTADO_PENDING);
                        });
                        commitWrap(wrap);
                    }
                }
                return;
            }
            const imgAdd = e.target.closest(".gdd-pv-img-add");
            if (imgAdd) {
                const i = +imgAdd.dataset.sec, j = +imgAdd.dataset.sub;
                const hijoIdx = imgAdd.dataset.hijo !== undefined ? +imgAdd.dataset.hijo : null;
                attachImageToSub(i, j, hijoIdx);
                return;
            }
            const addHijo = e.target.closest(".gdd-pv-add-hijo");
            if (addHijo) {
                const i = +addHijo.dataset.sec, j = +addHijo.dataset.sub;
                const hijos = S.seleccionadas[i].subsecciones[j].hijos;
                hijos.push({ titulo: "Nueva subsección", contenido: "", editado: false, _original: "", hijos: [], placeholder: "" });
                const newIdx = hijos.length - 1;
                renderResultView();
                requestAnimationFrame(() => {
                    const h4 = host.querySelector(`h4[data-sec="${i}"][data-sub="${j}"][data-hijo="${newIdx}"]`);
                    if (h4) { h4.focus(); selectAllContentEditable(h4); }
                });
                afterLeftChange();
                return;
            }
            const rmHijo = e.target.closest(".gdd-pv-hijo-remove");
            if (rmHijo) {
                const i = +rmHijo.dataset.sec, j = +rmHijo.dataset.sub, k = +rmHijo.dataset.hijo;
                S.seleccionadas[i].subsecciones[j].hijos.splice(k, 1);
                renderResultView();
                afterLeftChange();
                return;
            }
            const addRow = e.target.closest(".gdd-pv-add-row");
            if (addRow) {
                const wrap = addRow.closest(".gdd-pv-content-wrap");
                if (addRow.dataset.kind === "checklist") {
                    const label = document.createElement("label");
                    label.className = "gdd-pv-cb-row";
                    label.innerHTML = `<input type="checkbox" class="gdd-pv-cb-input"><span contenteditable="true" class="gdd-pv-cb-text"></span>`;
                    wrap.insertBefore(label, addRow);
                    requestAnimationFrame(() => label.querySelector(".gdd-pv-cb-text")?.focus());
                } else if (addRow.dataset.kind === "table") {
                    const table = wrap.querySelector(".gdd-pv-table-edit");
                    const tbody = table.querySelector("tbody");
                    const headers = Array.from(table.querySelectorAll("thead th"));
                    const estadoColIdx = headers.findIndex(th => isEstadoHeader(th.textContent));
                    const tr = document.createElement("tr");
                    headers.forEach((_, c) => {
                        const td = document.createElement("td");
                        if (c === estadoColIdx) { td.className = "gdd-pv-estado-cell"; td.title = "Clic para marcar como actual"; td.textContent = ESTADO_PENDING; }
                        else td.contentEditable = "true";
                        tr.appendChild(td);
                    });
                    tbody.appendChild(tr);
                    requestAnimationFrame(() => {
                        const focusable = estadoColIdx === 0 ? tr.children[1] : tr.querySelector('[contenteditable="true"]');
                        (focusable || tr.children[0])?.focus();
                    });
                }
                return;
            }
        });

        host.addEventListener("input", e => {
            const el = e.target;
            if (el.classList && el.classList.contains("gdd-pv-content-edit")) { autoGrow(el); return; }
            if (el.classList && el.classList.contains("gdd-pv-cb-text")) {
                commitWrap(el.closest(".gdd-pv-content-wrap"));
                return;
            }
            if (el.tagName === "TD" || el.tagName === "TH") {
                const wrap = el.closest(".gdd-pv-content-wrap");
                if (wrap) commitWrap(wrap);
                return;
            }
            const role = el.dataset && el.dataset.role;
            if (!role) return;
            if (role === "doc-titulo") {
                if ($("gdd-titulo")) $("gdd-titulo").value = el.textContent;
                scheduleAutosave();
            } else if (role === "sec-nombre" || role === "toc-nombre") {
                const i = +el.dataset.sec;
                S.seleccionadas[i].nombre = el.textContent;
                patchLeftSecName(i);
                patchSecNombreDom(i, el);
                scheduleAutosave();
            } else if (role === "sub-titulo") {
                const i = +el.dataset.sec, j = +el.dataset.sub;
                S.seleccionadas[i].subsecciones[j].titulo = el.textContent;
                patchLeftSubName(i, j);
                scheduleAutosave();
            } else if (role === "hijo-titulo") {
                const i = +el.dataset.sec, j = +el.dataset.sub, k = +el.dataset.hijo;
                S.seleccionadas[i].subsecciones[j].hijos[k].titulo = el.textContent;
                scheduleAutosave();
            }
        });

        host.addEventListener("focus", e => {
            const el = e.target;
            if (el.classList && el.classList.contains("gdd-pv-cb-text")) {
                el.dataset.hadContent = el.textContent.trim() !== "" ? "1" : "0";
            } else if (el.tagName === "TD") {
                el.dataset.hadContent = el.textContent.trim() !== "" ? "1" : "0";
            }
        }, true);

        host.addEventListener("change", e => {
            const cb = e.target.closest(".gdd-pv-cb-input");
            if (!cb) return;
            commitWrap(cb.closest(".gdd-pv-content-wrap"));
        });

        host.addEventListener("keydown", e => {
            if (e.key === "Enter" && e.target.isContentEditable) { e.preventDefault(); e.target.blur(); }
        });

        host.addEventListener("blur", e => {
            const el = e.target;

            if (el.classList && el.classList.contains("gdd-pv-cb-text")) {
                const wrap = el.closest(".gdd-pv-content-wrap");
                const totalItems = wrap.querySelectorAll(".gdd-pv-cb-row").length;
                const isEmpty = el.textContent.trim() === "";
                const hadContent = el.dataset.hadContent === "1";
                if (isEmpty && hadContent && totalItems >= 2) {
                    el.closest(".gdd-pv-cb-row").remove();
                }
                commitWrap(wrap);
                return;
            }

            if (el.tagName === "TD") {
                const row = el.closest("tr");
                const wrap = el.closest(".gdd-pv-content-wrap");
                const totalRows = wrap.querySelectorAll("tbody tr").length;
                const allEmpty = Array.from(row.querySelectorAll("td")).every(td => td.textContent.trim() === "");
                const hadContent = el.dataset.hadContent === "1";
                if (allEmpty && hadContent && totalRows >= 2) row.remove();
                commitWrap(wrap);
                return;
            }
            if (el.tagName === "TH") {
                commitWrap(el.closest(".gdd-pv-content-wrap"));
                return;
            }

            if (!el.classList || !el.classList.contains("gdd-pv-content-edit")) return;
            const blockText = el.closest(".gdd-pv-block-text");
            if (blockText) {
                const disp = blockText.querySelector(".gdd-pv-content-display");
                disp.innerHTML = el.value.trim() ? mdToHtml(el.value) : `<span class="gdd-pv-placeholder">Clic para escribir texto (p. ej. la siguiente referencia)…</span>`;
                commitBlocksWrap(el.closest(".gdd-pv-blocks-wrap"));
                el.style.display = "none";
                disp.style.display = "";
                return;
            }
            const wrap = el.closest(".gdd-pv-content-wrap");
            const disp = wrap.querySelector(".gdd-pv-content-display");
            const i = +wrap.dataset.sec, j = +wrap.dataset.sub;
            const hijoIdx = wrap.dataset.hijo !== undefined ? +wrap.dataset.hijo : null;
            const target = hijoIdx !== null ? S.seleccionadas[i].subsecciones[j].hijos[hijoIdx] : S.seleccionadas[i].subsecciones[j];
            if (!target) return;
            const newVal = el.value;
            if (newVal !== target.contenido) {
                target.contenido = newVal;
                target.editado = newVal.trim() !== (target._original || "").trim();
                disp.innerHTML = renderContentDisplay(newVal, target.placeholder);
                if (hijoIdx === null) patchLeftSubName(i, j);
                updateBadgeForSection(i);
                scheduleAutosave();
            }
            el.style.display = "none";
            disp.style.display = "";
        }, true);
    }

    // Switchea entre los 5
    // paneles (mostrar/ocultar, nunca destruir -- mismo espíritu que las
    // herramientas "persistentes" del resto de la app, pero aquí interno a
    // esta sola herramienta) y monta el módulo externo correspondiente la
    // PRIMERA vez que se abre su pestaña (guion.js/etc. -- ver GDD_DOCS
    // arriba). El GDD de siempre (id "gdd") no pasa por aquí -- ya está
    // montado de una en su propio panel apenas render() termina de armar
    // el HTML. Esta herramienta NO es "persistente" (ver tool.json) -- cada
    // vez que el usuario vuelve a abrirla, render() reconstruye TODO el
    // HTML de cero (el de antes se destruyó al salir). El propio archivo
    // .js, en cambio, solo se carga y ejecuta UNA vez por sesión de la
    // app entera (ver _loadedUiScripts en main.js) -- así que si este Set
    // se declarara una sola vez aquí afuera, una segunda visita a la
    // herramienta lo encontraría con pestañas "ya montadas" que en
    // realidad son paneles vacíos recién creados. Se resetea al principio
    // de cada render() (ver más abajo) en vez de una sola vez aquí.
    let _mountedDocs = new Set(["gdd"]);
    // NUEVO (pedido del usuario -- "que cuando cambio de herramienta, al
    // volver, me ponga donde estaba"): esta herramienta no es
    // "persistente" (ver tool.json) -- cada visita reconstruye TODO de
    // cero, así que sin esto siempre se volvía a la primera pestaña
    // (Documento de Diseño) sin importar en cuál se había quedado.
    const LAST_TAB_KEY = "alejo-gdd-last-tab";
    // NUEVO (pedido del usuario -- "además del ícono para ocultar el panel
    // a la izquierda, pon otro ícono para ocultar las pestañas arriba"):
    // colapsa la tira de pestañas (Documento de Diseño/Guion/.../
    // Storyboard) para ganar espacio vertical -- el botón para volver a
    // mostrarla queda siempre visible.
    const TABS_COLLAPSED_KEY = "alejo-gdd-tabs-collapsed";
    // NUEVO (pedido del usuario -- "las herramientas de preproducción no
    // están bien conectadas, revisa todo el workflow para proyectos
    // compartidos"): esto ERA el cuerpo de arriba del .onclick, en línea
    // -- se separa a una función propia, async, para poder llamarla
    // también desde afuera (ver window.GDD_DOCS.activateTab más abajo,
    // que usa openLinkedDoc del modal de "Proyecto combinado" para saltar
    // de una pestaña a otra con el documento correcto ya cargado).
    async function activateDocTab(id) {
        const btn = document.querySelector(`.gdd-doctab[data-doc="${id}"]`);
        if (!btn) return;
        try { localStorage.setItem(LAST_TAB_KEY, id); } catch (e) {}
        document.querySelectorAll(".gdd-doctab").forEach(b => b.classList.toggle("active", b === btn));
        document.querySelectorAll(".gdd-doc-panel").forEach(p => p.classList.remove("active"));
        const panel = $(`gdd-doc-panel-${id}`);
        if (!panel) return;
        panel.classList.add("active");
        const mod = window.GDD_DOCS.modules[id];
        if (!_mountedDocs.has(id)) {
            _mountedDocs.add(id);
            if (mod && typeof mod.mount === "function") {
                try { await mod.mount(panel); }
                catch (e) { console.error(`GDD: no se pudo montar el documento "${id}"`, e); panel.innerHTML = `<div class="gdd-doc-error">No se pudo cargar esta pestaña.</div>`; }
            } else {
                panel.innerHTML = `<div class="gdd-doc-error">Esta pestaña no está disponible (falta ${id}.js).</div>`;
            }
        } else if (mod && typeof mod.onShow === "function") {
            // Ya estaba montada -- solo resincroniza el
            // título/autor (de solo lectura, ver getProyectoMeta)
            // por si se editó en "Documento de Diseño" mientras
            // esta pestaña no estaba a la vista.
            try { await mod.onShow(); } catch (e) { /* no crítico */ }
        }
    }
    function wireDocTabs() {
        document.querySelectorAll(".gdd-doctab").forEach(btn => {
            btn.onclick = () => { if (!btn.classList.contains("active")) activateDocTab(btn.dataset.doc); };
        });
        // Disponible para cualquier documento (openCombinedModal vive
        // afuera de este IIFE, en GDD_DOCS.utils) -- "saltar a la pestaña
        // X" es útil más allá de los proyectos combinados, así que queda
        // expuesto aquí una sola vez, no atado a esa única llamada.
        window.GDD_DOCS.activateTab = activateDocTab;
    }

    return {

        render(tool, area, out) {
            _session++;
            _mountedDocs = new Set(["gdd"]);
            TOOL_ID = tool.id || "gdd";
            out.style.display = "none";
            area.style.cssText = "padding:0;border:none;flex:1;display:flex;flex-direction:column;min-height:0;overflow:hidden;";

            initCatalog();
            loadCustomTemplates();

            // NUEVO (pedido del usuario -- "añade pestañas con más
            // documentos de diseño posible: guion, guion literario,
            // diseño sonoro, storyboard"): esta herramienta pasó de ser
            // UN documento (el GDD de siempre, más abajo) a una barra de
            // pestañas con varios tipos de documento -- cada uno vive en
            // su propio archivo (guion.js, guion-literario.js,
            // diseno-sonoro.js, storyboard.js -- ver GDD_DOCS más abajo y
            // get_tool_ui en lib.rs, que ahora también los carga) con su
            // propio guardado/carga/exportado, completamente separados
            // entre sí y del GDD. El GDD de toda la vida ES la primera
            // pestaña -- su markup/lógica de aquí abajo no cambió en nada,
            // solo quedó adentro de su propio panel (#gdd-doc-panel-gdd)
            // en vez de ser directo el body entero.
            area.innerHTML = `
            <div class="gdd-tabs-root${localStorage.getItem(TABS_COLLAPSED_KEY) === "1" ? " tabs-collapsed" : ""}" id="gdd-tabs-root">
              <div class="gdd-doctabs-row tool-top-tabs">
                <div class="ui-tabs gdd-doctabs" id="gdd-doctabs">
                  <button type="button" class="ui-tab gdd-doctab active" data-doc="gdd"><span data-icon-slot="description"></span> Documento de Diseño</button>
                  <button type="button" class="ui-tab gdd-doctab" data-doc="guion"><span data-icon-slot="movie"></span> Guion</button>
                  <button type="button" class="ui-tab gdd-doctab" data-doc="guion-literario"><span data-icon-slot="menu_book"></span> Guion Literario</button>
                  <button type="button" class="ui-tab gdd-doctab" data-doc="diseno-sonoro"><span data-icon-slot="music_note"></span> Diseño Sonoro</button>
                  <button type="button" class="ui-tab gdd-doctab" data-doc="storyboard"><span data-icon-slot="image"></span> Storyboard</button>
                </div>
              </div>
              <div class="gdd-doc-panel active" id="gdd-doc-panel-gdd">
              <div class="gdd-root" id="gdd-root">
              <div class="gdd-left">
                <div class="gdd-left-scroll">
                  <div class="gdd-config-inline">
                    <div class="gdd-config-group">
                      <div class="gdd-config-group-title">Documento</div>
                      <div class="gdd-field-row">
                        <div class="gdd-field">
                          <label class="gdd-label">Título del juego</label>
                          <input class="ui-inp gdd-input" id="gdd-titulo" type="text" autocomplete="off" placeholder="Mi Juego Increíble"/>
                        </div>
                      </div>
                      <div class="gdd-field-row gdd-field-row--2">
                        <div class="gdd-field"><label class="gdd-label">Autor</label><input class="ui-inp gdd-input" id="gdd-autor" type="text" autocomplete="off" placeholder="Tu nombre"/></div>
                        <div class="gdd-field"><label class="gdd-label">Versión</label><input class="ui-inp gdd-input" id="gdd-version" type="text" autocomplete="off" value="0.1"/></div>
                      </div>
                    </div>
                    <div class="gdd-config-group">
                      <div class="gdd-config-group-title">Plantilla base</div>
                      <div class="gdd-plantilla-row">
                        <select class="ui-inp gdd-select gdd-tpl-select" id="gdd-tpl-select"></select>
                        <button type="button" class="ui-btn sm gdd-mini-btn gdd-sq-btn" id="gdd-tpl-save" title="Guardar selección actual como plantilla">💾</button>
                        <button type="button" class="ui-btn sm gdd-mini-btn gdd-sq-btn gdd-tpl-delete-btn" id="gdd-tpl-delete" title="Eliminar esta plantilla" style="display:none">🗑</button>
                      </div>
                    </div>
                    <div class="gdd-config-group">
                      <div class="gdd-config-group-title">Enfoques de género (opcionales, se combinan)</div>
                      <div class="gdd-plantilla-row">
                        <select class="ui-inp gdd-select" id="gdd-genero-select"></select>
                        <button type="button" class="ui-btn sm gdd-mini-btn gdd-sq-btn" id="gdd-genero-add" title="Añadir este enfoque">➕</button>
                      </div>
                      <div class="gdd-chips" id="gdd-genero-chips"></div>
                    </div>
                  </div>

                  <div class="gdd-section-block">
                    <div class="gdd-block-title-row">
                      <span class="gdd-block-title">Secciones del documento</span>
                      <span class="gdd-progress-summary" id="gdd-progress-summary"></span>
                      <div class="gdd-block-actions">
                        <button type="button" class="ui-btn sm gdd-mini-btn" id="gdd-add-std">+ Estándar</button>
                        <button type="button" class="ui-btn sm gdd-mini-btn" id="gdd-add-custom">+ Personalizada</button>
                      </div>
                    </div>
                    <div class="gdd-sec-list" id="gdd-sec-list"><div class="gdd-placeholder-sm">Elige una plantilla o añade secciones</div></div>
                  </div>
                </div>

                <div class="gdd-left-footer">
                  <button type="button" class="ui-btn sm gdd-mini-btn gdd-clear-btn" id="gdd-clear-btn" title="Vaciar todo el documento">🗑 Vaciar todo</button>
                  <button type="button" class="ui-btn sm gdd-mini-btn" id="gdd-projects-btn" title="Ver mis GDDs guardados">📂 Mis GDDs</button>
                  <button type="button" class="ui-btn pri gdd-generate-btn" id="gdd-save-btn">💾 Guardar</button>
                </div>
              </div>

              <div class="gdd-right">
                <div class="gdd-search-bar hidden" id="gdd-search-bar">
                  <input type="text" class="ui-inp gdd-search-input" id="gdd-search-input" placeholder="Buscar en el documento…" autocomplete="off"/>
                  <span class="gdd-search-count" id="gdd-search-count"></span>
                  <button type="button" class="gdd-search-nav" id="gdd-search-prev" title="Anterior (Shift+F3)">▲</button>
                  <button type="button" class="gdd-search-nav" id="gdd-search-next" title="Siguiente (F3)">▼</button>
                  <button type="button" class="gdd-search-close" id="gdd-search-close" title="Cerrar (Esc)">✕</button>
                </div>
                <div class="gdd-result-empty" id="gdd-empty">
                  <div class="gdd-empty-icon">📄</div>
                  <div class="gdd-empty-text">Añade secciones a la izquierda para empezar a escribir</div>
                </div>
                <div class="gdd-result-wrap" id="gdd-result-wrap" style="display:none">
                  <div class="gdd-result-toolbar">
                    <div class="gdd-toggle-group" id="gdd-format-toggle">
                      <button type="button" class="ui-btn sm gdd-toggle-btn" data-fmt="notion">Notion</button>
                      <button type="button" class="ui-btn sm gdd-toggle-btn" data-fmt="obsidian">Obsidian</button>
                      <button type="button" class="ui-btn sm gdd-toggle-btn" data-fmt="txt">TXT</button>
                    </div>
                    <div class="gdd-toggle-group" id="gdd-view-toggle">
                      <button type="button" class="ui-btn sm gdd-toggle-btn" data-view="estilizado">✨ Estilizado</button>
                      <button type="button" class="ui-btn sm gdd-toggle-btn" data-view="plano">📄 Texto plano</button>
                    </div>
                    <button type="button" class="ui-btn sm gdd-mini-btn" id="gdd-fullscreen-btn" title="Pantalla completa">⛶</button>
                    <button type="button" class="ui-btn sm gdd-mini-btn" id="gdd-dl-btn" title="Descargar como archivo">⬇ .md</button>
                    <button type="button" class="ui-btn sm gdd-mini-btn" id="gdd-pdf-btn" title="Exportar a PDF (usa &quot;Guardar como PDF&quot; en el diálogo de impresión)">🖨 PDF</button>
                    <button type="button" class="ui-btn sm gdd-copy-btn" id="gdd-copy-btn">Copiar</button>
                  </div>
                  <div class="gdd-progress-bar-wrap" id="gdd-progress-bar-wrap">
                    <div class="gdd-progress-bar-fill" id="gdd-progress-bar-fill"></div>
                    <span class="gdd-progress-bar-pct" id="gdd-progress-bar-pct"></span>
                  </div>
                  <textarea class="gdd-result-area" id="gdd-result-area" readonly spellcheck="false" style="display:none"></textarea>
                  <div class="gdd-result-preview" id="gdd-result-preview"></div>
                </div>
              </div>
            </div>

            <div class="gdd-modal-overlay" id="gdd-modal-std" style="display:none">
              <div class="gdd-modal">
                <div class="gdd-modal-header"><span>Añadir sección estándar</span><button type="button" class="gdd-modal-close" id="gdd-std-close">✕</button></div>
                <div class="gdd-modal-search-wrap"><input class="ui-inp gdd-input" id="gdd-std-search" type="text" autocomplete="off" placeholder="🔍 Buscar sección…"/></div>
                <div class="gdd-modal-body" id="gdd-modal-std-body"></div>
              </div>
            </div>

            <div class="gdd-modal-overlay" id="gdd-modal-custom" style="display:none">
              <div class="gdd-modal">
                <div class="gdd-modal-header"><span>Sección personalizada</span><button type="button" class="gdd-modal-close" id="gdd-custom-close">✕</button></div>
                <div class="gdd-modal-body">
                  <label class="gdd-label">Nombre de la sección</label>
                  <input class="ui-inp gdd-input" id="gdd-custom-name" type="text" autocomplete="off" placeholder="Mi Sección" style="margin-top:4px"/>
                  <label class="gdd-label" style="margin-top:10px;display:block">Subtítulos (uno por línea)</label>
                  <div class="gdd-placeholder-sm">Usa "-" o una tabulación al inicio de una línea para crear un sub-subtítulo dentro de la línea anterior.</div>
                  <textarea class="gdd-custom-subs" id="gdd-custom-subs" placeholder="Personajes&#10;- Protagonista&#10;- Antagonista&#10;Mundo"></textarea>
                  <button type="button" class="ui-btn sm gdd-mini-btn" id="gdd-custom-add" style="margin-top:10px">Añadir sección</button>
                </div>
              </div>
            </div>
              </div>

              <div class="gdd-doc-panel" id="gdd-doc-panel-guion"></div>
              <div class="gdd-doc-panel" id="gdd-doc-panel-guion-literario"></div>
              <div class="gdd-doc-panel" id="gdd-doc-panel-diseno-sonoro"></div>
              <div class="gdd-doc-panel" id="gdd-doc-panel-storyboard"></div>
            </div>

            <div class="gdd-modal-overlay" id="gdd-modal-proyectos" style="display:none">
              <div class="gdd-modal">
                <div class="gdd-modal-header"><span><span data-icon-slot="folder"></span> Mis GDDs guardados</span><button type="button" class="gdd-modal-close" id="gdd-proyectos-close"><span data-icon-slot="close"></span></button></div>
                <div class="gdd-modal-body" id="gdd-modal-proyectos-body"></div>
              </div>
            </div>`;

            // Íconos reales (nunca emoji) en la barra de pestañas y
            // en este modal -- se completan async porque render() es
            // síncrono y el icon() de GDD_DOCS.utils necesita el SVG ya
            // cacheado (ver preloadIcons en GDD_DOCS.utils).
            window.GDD_DOCS.utils.preloadIcons(["description", "movie", "menu_book", "music_note", "image", "folder", "close"]).then(() => {
                area.querySelectorAll("[data-icon-slot]").forEach(el => { el.outerHTML = window.GDD_DOCS.utils.icon(el.dataset.iconSlot); });
            });

            // El botón que oculta/muestra esta tira de pestañas ya
            // no vive aquí adentro -- se movió al header genérico de la app
            // (#tabs-hide-btn en main.js, "arriba junto al que esconde la
            // barra izquierda", pedido del usuario), que manipula
            // #gdd-tabs-root directamente y guarda el mismo
            // TABS_COLLAPSED_KEY. Aquí ya no hace falta wiring propio.

            wireDocTabs();

            // Restaura la pestaña donde estabas -- reusa el mismo
            // click() que dispara el usuario, así se monta/sincroniza
            // exactamente igual que si lo hubieras elegido a mano, sin
            // duplicar esa lógica aquí.
            try {
                const lastTab = localStorage.getItem(LAST_TAB_KEY);
                if (lastTab && lastTab !== "gdd") {
                    const btn = document.querySelector(`.gdd-doctab[data-doc="${lastTab}"]`);
                    if (btn) btn.click();
                }
            } catch (e) {}

            const saved = loadAutosave();
            if (saved) aplicarPayload(saved);
            else if ($("gdd-version")) $("gdd-version").value = "0.1";

            // Valores predeterminados desde Settings > Generador de
            // GDD: solo se aplican si no había un borrador autoguardado
            // (si lo había, esos valores ya reflejan lo que el usuario
            // dejó la última vez, no hay que pisarlos).
            loadGddConfig(TOOL_ID).then(cfg => {
                S.config = cfg;
                if (!saved) {
                    if (cfg.default_author && $("gdd-autor") && !$("gdd-autor").value) {
                        $("gdd-autor").value = cfg.default_author;
                    }
                    if (cfg.default_format) {
                        S.formato = cfg.default_format;
                        syncToggleButtons();
                    }
                }
            });

            renderTplSelect();
            renderGeneroSelect();
            renderSecList();
            updateSetupSummary();
            syncToggleButtons();

            wireRightPanelEvents($("gdd-result-preview"));

            ["gdd-titulo", "gdd-autor", "gdd-version"].forEach(id => {
                $(id)?.addEventListener("input", () => {
                    clearTimeout(_inputDebounce);
                    _inputDebounce = setTimeout(afterLeftChange, 150);
                });
            });

            $("gdd-tpl-select").onchange = e => aplicarPlantilla(e.target.value);
            $("gdd-tpl-save").onclick = guardarPlantillaActual;
            $("gdd-tpl-delete").onclick = eliminarPlantillaActual;
            $("gdd-genero-add").onclick = () => { const v = $("gdd-genero-select").value; if (v) aplicarGenero(v); };

            $("gdd-clear-btn").onclick = clearAll;
            $("gdd-projects-btn").onclick = abrirModalProyectos;
            $("gdd-proyectos-close").onclick = () => $("gdd-modal-proyectos").style.display = "none";
            $("gdd-save-btn").onclick = guardarProyecto;

            document.querySelectorAll("#gdd-format-toggle .gdd-toggle-btn").forEach(b => {
                b.onclick = () => { S.formato = b.dataset.fmt; syncToggleButtons(); if (S.seleccionadas.length) renderResultView(); scheduleAutosave(); };
            });
            document.querySelectorAll("#gdd-view-toggle .gdd-toggle-btn").forEach(b => {
                b.onclick = () => { S.vista = b.dataset.view; syncToggleButtons(); renderResultView(); scheduleAutosave(); };
            });

            $("gdd-fullscreen-btn").onclick = () => {
                S.fullscreen = !S.fullscreen;
                $("gdd-root").classList.toggle("fullscreen", S.fullscreen);
                $("gdd-fullscreen-btn").textContent = S.fullscreen ? "⤢" : "⛶";
                $("gdd-fullscreen-btn").title = S.fullscreen ? "Salir de pantalla completa" : "Pantalla completa";
            };

            $("gdd-copy-btn").onclick = () => {
                const config = buildConfig();
                const doc = generarGdd(config);
                if (!doc.trim()) return;
                // Copia con formato: antes solo se copiaba el
                // markdown como texto plano, así que las imágenes de
                // Referencias pegaban como un link/texto crudo en Notion en
                // vez de aparecer embebidas. Ahora se escriben DOS formatos
                // al portapapeles a la vez (texto plano + HTML real con
                // <img>); Notion (y cualquier editor que lea el portapapeles
                // enriquecido) toma el HTML y pega las imágenes ya
                // embebidas, mientras que pegar en un editor de texto plano
                // sigue trayendo el markdown de siempre.
                const html = buildCleanHtmlForClipboard(config);
                if (window.ClipboardItem) {
                    const item = new ClipboardItem({
                        "text/plain": new Blob([doc], { type: "text/plain" }),
                        "text/html": new Blob([html], { type: "text/html" }),
                    });
                    navigator.clipboard.write([item]).then(flashCopy)
                        .catch(() => window.AtelierClipboard.writeText(doc).then(flashCopy));
                } else {
                    window.AtelierClipboard.writeText(doc).then(flashCopy);
                }
            };
            $("gdd-dl-btn").onclick = descargarMd;
            $("gdd-pdf-btn").onclick = () => {
                // Imprimir necesita la vista "estilizada" con formato Notion
                // u Obsidian (la que realmente tiene títulos/tablas/checklists
                // reales): el textarea de texto plano no sirve para esto.
                if (S.vista !== "estilizado") { S.vista = "estilizado"; renderResultView(); syncToggleButtons(); }
                closeSearchBar();
                setTimeout(() => window.print(), 60);
            };

            $("gdd-search-input").oninput = runSearch;
            $("gdd-search-input").onkeydown = e => {
                if (e.key === "Enter") { e.preventDefault(); e.shiftKey ? searchPrev() : searchNext(); }
                else if (e.key === "Escape") { closeSearchBar(); }
            };
            $("gdd-search-next").onclick = searchNext;
            $("gdd-search-prev").onclick = searchPrev;
            $("gdd-search-close").onclick = closeSearchBar;

            $("gdd-add-std").onclick = () => { renderStdModal(""); $("gdd-std-search").value = ""; $("gdd-modal-std").style.display = "flex"; setTimeout(() => $("gdd-std-search")?.focus(), 30); };
            $("gdd-std-search").oninput = e => renderStdModal(e.target.value);
            $("gdd-std-close").onclick = () => $("gdd-modal-std").style.display = "none";

            $("gdd-add-custom").onclick = () => { $("gdd-custom-name").value = ""; $("gdd-custom-subs").value = ""; $("gdd-modal-custom").style.display = "flex"; };
            $("gdd-custom-close").onclick = () => $("gdd-modal-custom").style.display = "none";
            $("gdd-custom-add").onclick = () => {
                const name = $("gdd-custom-name").value.trim();
                if (!name) return;
                const subsecciones = parseCustomSubs($("gdd-custom-subs").value);
                S.seleccionadas.push({ id: null, nombre: name, custom: true, descripcion: "", subsecciones });
                renderSecList();
                afterLeftChange();
                $("gdd-modal-custom").style.display = "none";
            };
        },

        onOutput() {},
        onDone()   {},
        onLeave()  {
            _session++; S.loading = false; clearTimeout(_autosaveTimer); clearTimeout(_inputDebounce);
            document.removeEventListener("mousemove", onDragMove); document.removeEventListener("mouseup", onDragEnd);
            // Le avisa a cada documento externo que se montó
            // (guion/guion-literario/diseno-sonoro/storyboard) que hay que
            // soltar sus propios timers/listeners -- el panel entero se va
            // a destruir junto con el resto de esta herramienta.
            _mountedDocs.forEach(id => {
                const mod = window.GDD_DOCS.modules[id];
                if (mod && typeof mod.unmount === "function") { try { mod.unmount(); } catch (e) {} }
            });
        },
    };

})());
