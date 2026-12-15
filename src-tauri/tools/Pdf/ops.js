// ops.js: el catálogo de operaciones y el panel de la derecha. Cada operación
// describe sus opciones; el panel las dibuja y actúa sobre el documento que se
// está viendo.

(function () {
"use strict";

const P = window.AtelierPdf;
const { D, invoke, fmtSize } = P;
const UI = window.AtelierUI;
const { esc } = UI;
const V = () => P.view;
const ic = (name, cls) => (window.AtelierIcons ? window.AtelierIcons.svg(name, cls) : "");
const t = s => window.AtelierI18n.t(s);
const fold = s => String(s).toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");

const GROUPS = [
    ["org", "Organizar"],
    ["edit", "Editar y firmar"],
    ["opt", "Optimizar y escaneos"],
    ["sec", "Seguridad"],
    ["exp", "Exportar"],
];
const PAPERS = [["a4", "A4"], ["carta", "Carta"], ["oficio", "Oficio"], ["a3", "A3"], ["a5", "A5"]];
const POINTS = { a4: [595.28, 841.89], carta: [612, 792], oficio: [612, 1008], a3: [841.89, 1190.55], a5: [419.53, 595.28] };
const FONTS = [["sans", "Sin remates"], ["serif", "Con remates"], ["mono", "Ancho fijo"]];
const LANGS = { eng: "Inglés", spa: "Español", por: "Portugués", fra: "Francés", deu: "Alemán", ita: "Italiano", cat: "Catalán", nld: "Neerlandés", jpn: "Japonés", chi_sim: "Chino simplificado", rus: "Ruso" };

const pageScope = (label = "Páginas", def = "all") => ({ k: "scope", type: "pages", label, def });

// ── Ayudas ──────────────────────────────────────────────────────────────
/** Índices que toca la operación; undefined = todas. */
function indices(v) {
    const n = D.pages.length;
    if (v.scope === "sel") {
        const list = V().selectedIndices();
        if (!list.length) throw "No hay páginas seleccionadas";
        return list;
    }
    if (v.scope === "range") {
        const list = P.parseRanges(v.range, n);
        if (!list) throw `Escribe páginas entre 1 y ${n}, por ejemplo 1-3, 5`;
        return list;
    }
    if (v.scope === "odd" || v.scope === "even") {
        const list = D.pages.map((_, i) => i).filter(i => i % 2 === (v.scope === "odd" ? 0 : 1));
        if (!list.length) throw "No hay páginas pares";
        return list;
    }
    return undefined;
}
const allIndices = v => indices(v) ?? D.pages.map((_, i) => i);
const uidsAt = list => list.map(i => D.pages[i].uid);

/** Aplica operaciones de contenido y cuenta cómo quedó. */
function applyOps(label, ops, done) {
    return V().run(label, async () => {
        const r = await P.apply(label, ops);
        const text = done ? done(r) : `${t(label)}: listo`;
        V().setMsg("ok", r.note ? `${text}. ${t(r.note)}` : text);
    });
}

const needEngine = async id => (await UI.engines()).find(e => e.id === id)?.available || UI.installEngine(id);

// ── Catálogo ────────────────────────────────────────────────────────────
const OPS = [
    // Organizar
    { id: "unir", g: "org", icon: "plus", name: "Unir PDF e imágenes", keys: "juntar combinar merge agregar añadir jpg png", now: () => V().pickAndAdd() },
    { id: "blanco", g: "org", icon: "doc", name: "Insertar página en blanco", keys: "vacia nueva",
        fields: [
            { k: "where", type: "seg", label: "Dónde", def: "after", opts: [["start", "Al principio"], ["after", "Tras la selección"], ["end", "Al final"]] },
            { k: "paper", type: "select", label: "Tamaño", def: "same", opts: [["same", "Igual que las demás"], ...PAPERS] },
        ],
        go: "Insertar",
        run: v => V().run("Insertando página", async () => {
            const sel = V().selectedIndices();
            const at = v.where === "start" ? 0 : v.where === "after" && sel.length ? sel[sel.length - 1] + 1 : D.pages.length;
            const near = D.pages[Math.max(0, Math.min(at, D.pages.length - 1))];
            const [width, height] = v.paper === "same" ? P.dims(near) : POINTS[v.paper];
            const path = await invoke("pdf_temp_path", { name: "en-blanco.pdf" });
            await invoke("pdf_blank", { output: path, width, height });
            const src = await P.openSource(path, true);
            src.name = "En blanco";
            const page = { uid: D.nextUid++, src: path, page: 0, rot: 0 };
            P.edit("Insertar página en blanco", () => D.pages.splice(at, 0, page));
            V().select([page.uid], { anchor: page.uid });
        }) },
    { id: "girar", g: "org", icon: "refresh", name: "Girar páginas", keys: "rotar orientacion",
        fields: [{ k: "deg", type: "seg", label: "Hacia", def: "90", opts: [["-90", "Izquierda"], ["90", "Derecha"], ["180", "Media vuelta"]] }, pageScope()],
        go: "Girar", run: v => V().rotate(uidsAt(allIndices(v)), +v.deg) },
    { id: "quitar", g: "org", icon: "trash", name: "Quitar páginas", keys: "borrar eliminar suprimir",
        fields: [pageScope("Cuáles", "sel")], go: "Quitar", run: v => V().remove(uidsAt(allIndices(v))) },
    { id: "duplicar", g: "org", icon: "copy", name: "Duplicar páginas", keys: "copiar repetir",
        fields: [pageScope("Cuáles", "sel")], go: "Duplicar", run: v => V().duplicate(uidsAt(allIndices(v))) },
    { id: "extraer", g: "org", icon: "external", name: "Extraer páginas", keys: "guardar algunas separar sacar",
        desc: "Guarda las páginas elegidas como un PDF aparte. El documento de la mesa no cambia.",
        fields: [pageScope("Cuáles", "sel")], go: "Guardar páginas", run: v => V().extract(allIndices(v)) },
    { id: "invertir", g: "org", icon: "swap", name: "Invertir el orden", keys: "reversa al reves", now: () => {
        P.edit("Invertir el orden", () => D.pages.reverse());
        V().setMsg("info", "Orden invertido. Ctrl+Z lo devuelve.");
    } },
    { id: "intercalar", g: "org", icon: "layers", name: "Intercalar caras escaneadas", keys: "duplex doble cara frentes reversos mezclar",
        desc: "Si escaneaste primero todos los frentes y después todos los reversos, los alterna en el orden correcto.",
        fields: [{ k: "rev", type: "check", label: "Los reversos salieron del último al primero", def: true }],
        go: "Intercalar",
        run: v => {
            if (D.pages.length < 2) throw "Hacen falta al menos dos páginas";
            P.edit("Intercalar caras", () => {
                const half = Math.ceil(D.pages.length / 2);
                const front = D.pages.slice(0, half), back = D.pages.slice(half);
                if (v.rev) back.reverse();
                D.pages = front.flatMap((p, i) => (back[i] ? [p, back[i]] : [p]));
            });
            V().setMsg("info", "Caras intercaladas. Ctrl+Z lo devuelve.");
        } },
    { id: "blancas", g: "org", icon: "filter", name: "Quitar páginas en blanco", keys: "vacias escaneo limpiar",
        now: () => V().run("Buscando páginas en blanco", async () => {
            const { path, password } = await P.materialize();
            const list = await invoke("pdf_blank_pages", { path, password });
            if (!list.length) return V().setMsg("info", "No hay páginas en blanco");
            if (list.length >= D.pages.length) return V().setMsg("info", "Todas las páginas están en blanco; no se quitó ninguna");
            V().remove(uidsAt(list));
        }) },
    { id: "dividir", g: "org", icon: "cut", name: "Dividir en varios PDF", keys: "separar partir split rangos peso marcadores capitulos",
        fields: [
            { k: "mode", type: "select", label: "Cómo dividir", def: "ranges", opts: [["ranges", "Por rangos de páginas"], ["every", "Cada cierto número de páginas"], ["each", "Una página por archivo"], ["size", "Por peso máximo"], ["bookmarks", "Por marcadores (capítulos)"]] },
            { k: "ranges", type: "text", label: "Rangos", def: "", hint: "1-3, 4-8, 9-: cada rango sale en un archivo", show: v => v.mode === "ranges" },
            { k: "every", type: "stepper", label: "Páginas por archivo", def: 2, min: 1, max: 999, show: v => v.mode === "every" },
            { k: "maxMb", type: "stepper", label: "Peso máximo (MB)", def: 10, min: 1, max: 500, show: v => v.mode === "size" },
        ],
        go: "Elegir carpeta y dividir",
        run: async v => {
            if (v.mode === "ranges" && !v.ranges.trim()) throw "Escribe los rangos, por ejemplo 1-3, 4-8";
            const outdir = await V().pickFolder();
            if (!outdir) return;
            await V().run("Dividiendo", async () => {
                const { path, password } = await P.materialize();
                const r = v.mode === "size" || v.mode === "bookmarks"
                    ? await invoke("pdf_split_smart", { path, password, outdir, mode: v.mode, maxMb: +v.maxMb })
                    : await invoke("pdf_split", { path, password, outdir, options: { mode: v.mode, ranges: v.ranges, every: +v.every } });
                V().setMsg("ok", `Se crearon ${r.files.length} archivos`, r.files);
            });
        } },
    { id: "tamano", g: "org", icon: "fit", name: "Cambiar tamaño de página", keys: "redimensionar a4 carta oficio margen papel",
        fields: [
            { k: "paper", type: "select", label: "Tamaño", def: "carta", opts: [...PAPERS, ["mismo", "El mismo, solo añadir margen"]] },
            { k: "margin", type: "slider", label: "Margen", def: 0, min: 0, max: 90, unit: "pt" },
            pageScope(),
        ],
        go: "Cambiar tamaño",
        run: v => applyOps("Cambiar tamaño de página", [{ kind: "resize", paper: v.paper, margin: +v.margin, pages: indices(v) }]) },
    { id: "porhoja", g: "org", icon: "grid", name: "Varias páginas por hoja", keys: "nup imprimir ahorrar papel miniaturas",
        fields: [
            { k: "per", type: "seg", label: "Páginas por hoja", def: "2", opts: [["2", "2"], ["4", "4"], ["6", "6"], ["9", "9"], ["16", "16"]] },
            { k: "paper", type: "select", label: "Papel", def: "carta", opts: PAPERS },
            { k: "margin", type: "slider", label: "Separación", def: 18, min: 0, max: 60, unit: "pt" },
            { k: "border", type: "check", label: "Dibujar un borde en cada página", def: true },
        ],
        go: "Armar hojas",
        run: v => applyOps("Varias páginas por hoja", [{ kind: "nup", per: +v.per, paper: v.paper, border: v.border, margin: +v.margin }]) },
    { id: "folleto", g: "org", icon: "book", name: "Armar un folleto", keys: "booklet revista doblar grapar libro",
        desc: "Ordena las páginas para imprimir a doble cara, doblar por la mitad y grapar. Imprime volteando por el lado corto.",
        fields: [{ k: "paper", type: "select", label: "Papel", def: "carta", opts: PAPERS }],
        go: "Armar folleto", run: v => applyOps("Folleto", [{ kind: "booklet", paper: v.paper }]) },
    { id: "dobles", g: "org", icon: "marquee", name: "Separar páginas dobles", keys: "libro escaneado dos paginas por hoja partir mitad",
        desc: "Parte cada hoja apaisada en dos páginas. Útil para libros escaneados abiertos.",
        fields: [pageScope()], go: "Separar", run: v => applyOps("Separar páginas dobles", [{ kind: "spread", pages: indices(v) }]) },

    // Editar y firmar (se hacen sobre la página, en el editor)
    { id: "firmar", g: "edit", icon: "edit", name: "Firmar", keys: "firma rubrica contrato", tool: "sign" },
    { id: "texto", g: "edit", icon: "type", name: "Escribir en la página", keys: "agregar texto rellenar formulario completar", tool: "text" },
    { id: "imagen", g: "edit", icon: "image", name: "Insertar una imagen", keys: "logo foto sello propio", tool: "image" },
    { id: "resaltar", g: "edit", icon: "brush", name: "Resaltar", keys: "subrayar marcador highlight", tool: "highlight" },
    { id: "formas", g: "edit", icon: "shape", name: "Formas y flechas", keys: "rectangulo elipse circulo linea flecha anotar", tool: "rect" },
    { id: "dibujo", g: "edit", icon: "lasso", name: "Dibujar a mano", keys: "lapiz trazo anotar", tool: "ink" },
    { id: "tachar", g: "edit", icon: "eyeoff", name: "Tachar datos para siempre", keys: "censurar ocultar redactar borrar informacion sensible", tool: "redact" },
    { id: "recortar", g: "edit", icon: "crop", name: "Recortar la página", keys: "cortar margenes crop", tool: "crop" },
    { id: "marca", g: "edit", icon: "droplet", name: "Marca de agua", keys: "watermark confidencial logo fondo",
        fields: [
            { k: "type", type: "seg", label: "Marca", def: "text", opts: [["text", "Texto"], ["image", "Imagen"]] },
            { k: "text", type: "text", label: "Texto", def: t("CONFIDENCIAL"), show: v => v.type === "text" },
            { k: "image", type: "file", label: "Imagen", def: "", show: v => v.type === "image" },
            { k: "preview", type: "mark", label: "Vista previa" },
            { k: "place", type: "seg", label: "Repetición", def: "one", opts: [["one", "Una vez"], ["tile", "Mosaico"]] },
            { k: "color", type: "color", label: "Color", def: "#5f6673", show: v => v.type === "text" },
            { k: "size", type: "slider", label: "Tamaño del texto", def: 60, min: 10, max: 200, unit: "pt", show: v => v.type === "text" },
            { k: "scale", type: "slider", label: "Ancho de la imagen", def: 40, min: 5, max: 100, unit: "%", show: v => v.type === "image" },
            { k: "opacity", type: "slider", label: "Opacidad", def: 25, min: 5, max: 100, unit: "%" },
            { k: "angle", type: "slider", label: "Inclinación", def: 45, min: -90, max: 90, unit: "°" },
            { k: "behind", type: "check", label: "Ponerla detrás del contenido", def: false },
            pageScope(),
        ],
        go: "Poner marca",
        run: v => {
            if (v.type === "text" && !v.text.trim()) throw "Escribe el texto de la marca";
            if (v.type === "image" && !v.image) throw "Elige una imagen";
            return applyOps("Marca de agua", [{
                kind: "watermark", text: v.type === "text" ? v.text : "", image: v.type === "image" ? v.image : "",
                size: +v.size, scale: +v.scale / 100, opacity: +v.opacity / 100, angle: +v.angle, color: v.color,
                tile: v.place === "tile", behind: v.behind, x: v.x ?? 0.5, y: v.y ?? 0.5, pages: indices(v),
            }]);
        } },
    { id: "sello", g: "edit", icon: "check", name: "Poner un sello", keys: "aprobado recibido borrador anulado copia pagado",
        fields: [
            { k: "text", type: "chips", label: "Sello", def: "APROBADO", opts: ["APROBADO", "RECIBIDO", "PAGADO", "BORRADOR", "COPIA", "CONFIDENCIAL", "ANULADO"] },
            { k: "color", type: "color", label: "Color", def: "#d92d20" },
            { k: "pos", type: "pos", label: "Posición", def: "tr", slots: ["tl", "tc", "tr", "ml", "mc", "mr", "bl", "bc", "br"] },
            pageScope(),
        ],
        go: "Poner sello",
        run: v => {
            // El texto se ajusta al ancho de una hoja pequeña y se centra de modo que no se salga.
            const text = t(v.text), len = Math.max(1, text.length);
            const size = Math.min(34, Math.floor(0.8 * 400 / (0.62 * len)));
            const half = Math.min(0.45, (0.31 * size * len) / 400 + 0.03);
            const clampTo = n => Math.min(1 - half, Math.max(half, n));
            const x = clampTo({ l: 0.22, c: 0.5, r: 0.78 }[v.pos[1]]), y = { t: 0.1, m: 0.5, b: 0.9 }[v.pos[0]];
            return applyOps("Sello", [{ kind: "watermark", text, size, opacity: 0.85, angle: 0, color: v.color, x, y, pages: indices(v) }]);
        } },
    { id: "numeros", g: "edit", icon: "list", name: "Números de página", keys: "numerar paginacion bates folios",
        fields: [
            { k: "pos", type: "pos", label: "Posición", def: "bc", slots: ["tl", "tc", "tr", "bl", "bc", "br"] },
            { k: "format", type: "select", label: "Formato", def: "{n}", opts: [["{n}", "1"], ["{n} / {total}", "1 / 12"], ["Página {n} de {total}", "Página 1 de 12"], ["- {n} -", "- 1 -"], ["{n:6}", "000001 (Bates)"]] },
            { k: "start", type: "stepper", label: "Empezar en", def: 1, min: 0, max: 999999 },
            { k: "font", type: "select", label: "Letra", def: "sans", opts: FONTS },
            { k: "size", type: "slider", label: "Tamaño", def: 10, min: 6, max: 24, unit: "pt" },
            { k: "color", type: "color", label: "Color", def: "#111111" },
            { k: "skip", type: "check", label: "No numerar la primera página", def: false },
            pageScope(),
        ],
        go: "Numerar",
        run: v => applyOps("Números de página", [{
            kind: "headers", slots: { [v.pos]: t(v.format) }, size: +v.size, margin: 28, color: v.color, font: v.font,
            start: +v.start, skipFirst: v.skip, filename: D.name, date: new Date().toLocaleDateString(window.AtelierI18n.locale), pages: indices(v),
        }]) },
    { id: "encabezado", g: "edit", icon: "text", name: "Encabezado y pie de página", keys: "header footer titulo fecha archivo",
        fields: [
            { k: "slots", type: "slots", label: "Textos", def: {} },
            { k: "help", type: "note", text: "Puedes usar {n}, {total}, {fecha} y {archivo}." },
            { k: "font", type: "select", label: "Letra", def: "sans", opts: FONTS },
            { k: "size", type: "slider", label: "Tamaño", def: 10, min: 6, max: 24, unit: "pt" },
            { k: "color", type: "color", label: "Color", def: "#111111" },
            { k: "skip", type: "check", label: "Saltar la primera página", def: false },
            pageScope(),
        ],
        go: "Poner textos",
        run: v => {
            if (!Object.values(v.slots).some(s => s.trim())) throw "Escribe al menos un texto";
            return applyOps("Encabezado y pie", [{
                kind: "headers", slots: v.slots, size: +v.size, margin: 28, color: v.color, font: v.font,
                start: 1, skipFirst: v.skip, filename: D.name, date: new Date().toLocaleDateString(window.AtelierI18n.locale), pages: indices(v),
            }]);
        } },

    // Optimizar y escaneos
    { id: "comprimir", g: "opt", icon: "down", name: "Comprimir", keys: "reducir peso tamaño achicar compress",
        fields: [
            { k: "level", type: "seg", label: "Cuánto", def: "media", opts: [["baja", "Ligera"], ["media", "Recomendada"], ["alta", "Máxima"]] },
            { k: "help", type: "note", text: v => ({ baja: "Casi no se nota: baja un poco las imágenes grandes.", media: "Buen equilibrio para enviar por correo.", alta: "El menor peso posible; las imágenes pierden detalle." })[v.level] },
        ],
        go: "Comprimir",
        run: v => applyOps("Comprimir", [{ kind: "compress", level: v.level }], r =>
            r.size < r.before ? `Antes ${fmtSize(r.before)}, ahora ${fmtSize(r.size)}` : "El documento ya no se puede reducir más") },
    { id: "limpiar", g: "opt", icon: "wand", name: "Mejorar un escaneo", keys: "foto limpiar fondo blanco y negro contraste documento",
        desc: "Redibuja las páginas como imágenes con el fondo más limpio. El texto que ya se pudiera copiar se pierde.",
        fields: [
            { k: "mode", type: "seg", label: "Acabado", def: "limpio", opts: [["limpio", "Fondo limpio"], ["bw", "Blanco y negro"], ["gray", "Grises"]] },
            { k: "dpi", type: "seg", label: "Detalle (ppp)", def: "200", opts: [["150", "150"], ["200", "200"], ["300", "300"]] },
            pageScope(),
        ],
        go: "Mejorar",
        run: v => applyOps("Mejorar escaneo", [{ kind: "raster", mode: v.mode, dpi: +v.dpi, quality: 82, pages: indices(v) }]) },
    { id: "ocr", g: "opt", icon: "search", name: "Reconocer texto (OCR)", keys: "buscar copiar escaneo seleccionar texto tesseract",
        desc: "Añade texto invisible sobre las páginas escaneadas para poder buscar y copiar en ellas.",
        fields: [
            { k: "lang", type: "lang", label: "Idioma del documento", def: "" },
            { k: "skip", type: "check", label: "No tocar las páginas que ya tienen texto", def: true },
        ],
        go: "Reconocer texto",
        run: async v => {
            if (!(await needEngine("tesseract"))) return;
            if (!v.lang) throw "Elige el idioma del documento";
            await applyOps("Reconocer texto", [{ kind: "ocr", lang: v.lang, skip_text: v.skip }]);
        } },
    { id: "grises", g: "opt", icon: "moon", name: "Pasar a escala de grises", keys: "blanco negro tinta imprimir color",
        now: () => applyOps("Escala de grises", [{ kind: "grayscale" }]) },
    { id: "imagenpagina", g: "opt", icon: "image", name: "Convertir páginas en imagen", keys: "aplanar rasterizar impedir copiar",
        desc: "Cada página pasa a ser una imagen: nada se puede copiar ni editar.",
        fields: [{ k: "dpi", type: "seg", label: "Detalle (ppp)", def: "150", opts: [["100", "100"], ["150", "150"], ["300", "300"]] }, pageScope()],
        go: "Convertir",
        run: v => applyOps("Convertir en imagen", [{ kind: "raster", mode: "color", dpi: +v.dpi, quality: 85, pages: indices(v) }]) },
    { id: "aplanar", g: "opt", icon: "layers", name: "Aplanar formularios y notas", keys: "fijar campos anotaciones flatten",
        now: () => applyOps("Aplanar", [{ kind: "flatten" }]) },
    { id: "reparar", g: "opt", icon: "gear", name: "Reparar el archivo", keys: "dañado corrupto no abre",
        now: () => applyOps("Reparar", [{ kind: "repair" }]) },

    // Seguridad
    { id: "proteger", g: "sec", icon: "lock", name: "Proteger con contraseña", keys: "cifrar encriptar permisos",
        desc: "Se aplica a la copia que guardes. Si olvidas la contraseña no hay forma de recuperarla.",
        fields: [
            { k: "user", type: "password", label: "Contraseña para abrir", def: "" },
            { k: "user2", type: "password", label: "Repítela", def: "" },
            { k: "owner", type: "password", label: "Contraseña de permisos (opcional)", def: "" },
            { k: "print", type: "check", label: "Permitir imprimir", def: true },
            { k: "copy", type: "check", label: "Permitir copiar texto", def: true },
            { k: "modify", type: "check", label: "Permitir editar", def: false },
        ],
        go: "Usar esta contraseña",
        run: v => {
            if (!v.user) throw "Escribe una contraseña";
            if (v.user !== v.user2) throw "Las dos contraseñas no coinciden";
            P.edit("Proteger con contraseña", () => { D.protect = { userPassword: v.user, ownerPassword: v.owner, allowPrint: v.print, allowCopy: v.copy, allowEdit: v.modify }; });
            v.user = v.user2 = v.owner = "";
            home();
            V().setMsg("ok", "Listo: la copia que guardes pedirá la contraseña");
        } },
    { id: "desproteger", g: "sec", icon: "key", name: "Quitar la contraseña", keys: "desbloquear descifrar",
        now: () => {
            if (D.protect) P.edit("Quitar contraseña", () => { D.protect = null; });
            V().setMsg("ok", "La copia que guardes no tendrá contraseña");
        } },
    { id: "ocultos", g: "sec", icon: "shield", name: "Limpiar datos ocultos", keys: "privacidad metadatos autor enlaces scripts adjuntos anonimizar",
        fields: [
            { k: "metadata", type: "check", label: "Autor, programa, fechas y demás metadatos", def: true },
            { k: "annotations", type: "check", label: "Comentarios y notas", def: true },
            { k: "scripts", type: "check", label: "Código (JavaScript)", def: true },
            { k: "attachments", type: "check", label: "Archivos adjuntos", def: true },
            { k: "links", type: "check", label: "Enlaces", def: false },
        ],
        go: "Limpiar",
        run: v => {
            if (!v.metadata && !v.annotations && !v.scripts && !v.attachments && !v.links) throw "Marca qué quieres quitar";
            return applyOps("Limpiar datos ocultos", [{ kind: "sanitize", metadata: v.metadata, annotations: v.annotations, links: v.links, scripts: v.scripts, attachments: v.attachments }]);
        } },
    { id: "propiedades", g: "sec", icon: "tag", name: "Título, autor y propiedades", keys: "metadatos info asunto palabras clave",
        fields: [
            { k: "title", type: "text", label: "Título", def: "" },
            { k: "author", type: "text", label: "Autor", def: "" },
            { k: "subject", type: "text", label: "Asunto", def: "" },
            { k: "keywords", type: "text", label: "Palabras clave", def: "" },
        ],
        // Se rellena con lo que ya trae el documento.
        open: v => Object.assign(v, D.metadata || D.sources[D.pages[0]?.src]?.meta || {}),
        go: "Usar estas propiedades",
        run: v => {
            P.edit("Propiedades", () => { D.metadata = { title: v.title, author: v.author, subject: v.subject, keywords: v.keywords }; });
            V().setMsg("ok", "Listo: se escribirán en la copia que guardes");
        } },

    // Exportar
    { id: "aimagenes", g: "exp", icon: "image", name: "Páginas a imágenes", keys: "jpg png webp exportar foto",
        fields: [
            { k: "format", type: "seg", label: "Formato", def: "png", opts: [["png", "PNG"], ["jpg", "JPG"], ["webp", "WebP"]] },
            { k: "dpi", type: "seg", label: "Detalle (ppp)", def: "150", opts: [["96", "96"], ["150", "150"], ["300", "300"]] },
            pageScope(),
        ],
        go: "Elegir carpeta y exportar",
        run: async v => {
            const list = indices(v);
            const outdir = await V().pickFolder();
            if (!outdir) return;
            await V().run("Exportando imágenes", async () => {
                const { path, password } = await P.materialize();
                const r = await invoke("pdf_to_images", { path, password, outdir, format: v.format, dpi: +v.dpi, pages: list ? list.map(i => i + 1).join(",") : null });
                V().setMsg("ok", `Se crearon ${r.files.length} imágenes`, r.files);
            });
        } },
    { id: "atexto", g: "exp", icon: "text", name: "Extraer el texto", keys: "txt markdown html copiar",
        fields: [{ k: "format", type: "seg", label: "Formato", def: "txt", opts: [["txt", "Texto"], ["md", "Markdown"], ["html", "HTML"]] }],
        go: "Guardar texto",
        run: async v => {
            const output = await V().pickSave(`${D.name}.${v.format}`, v.format, "Texto");
            if (!output) return;
            await V().run("Extrayendo texto", async () => {
                const { path, password } = await P.materialize();
                const r = await invoke("pdf_export_text", { path, password, output, format: v.format });
                V().setMsg("ok", "Texto guardado", r.files);
            });
        } },
    { id: "aotro", g: "exp", icon: "swap", name: "A Word y otros formatos", keys: "docx odt rtf epub excel powerpoint convertir",
        fields: [{ k: "target", type: "target", label: "Formato de salida", def: "docx" }],
        go: "Elegir carpeta y convertir",
        run: async v => {
            const target = (await invoke("convert_targets", { ext: "pdf" })).find(x => x.ext === v.target);
            if (!target) throw "Elige un formato";
            for (const id of target.needs) if (!(await needEngine(id))) return;
            const outdir = await V().pickFolder();
            if (!outdir) return;
            await V().run("Convirtiendo", async () => {
                const { path, password } = await P.materialize();
                const [r] = await invoke("convert_run", { job: `pdf-${Date.now()}`, files: [path], target: v.target, options: { outdir, pdfPassword: password } });
                if (!r.ok) throw r.error || "No se pudo convertir";
                V().setMsg("ok", "Archivo convertido", r.outputs);
            });
        } },
    { id: "extraerimg", g: "exp", icon: "upload", name: "Sacar las imágenes del PDF", keys: "extraer fotos originales",
        now: async () => {
            const outdir = await V().pickFolder();
            if (!outdir) return;
            await V().run("Extrayendo imágenes", async () => {
                const { path, password } = await P.materialize();
                const r = await invoke("pdf_extract_images", { path, password, outdir });
                V().setMsg("ok", `Se guardaron ${r.files.length} imágenes`, r.files);
            });
        } },
];
const BY_ID = Object.fromEntries(OPS.map(o => [o.id, o]));

// ── Panel ───────────────────────────────────────────────────────────────
let el = null;
let current = null;
let query = "";
const values = {};      // opciones recordadas por operación

function valuesOf(op) {
    if (!values[op.id]) {
        values[op.id] = {};
        for (const f of op.fields || []) {
            if ("def" in f) values[op.id][f.k] = typeof f.def === "object" ? { ...f.def } : f.def;
            if (f.type === "pages") values[op.id].range = "";
        }
    }
    return values[op.id];
}

function home() {
    current = null;
    query = "";
    el.innerHTML = `<div class="pw-search"><div class="ui-inp">${ic("search")}<input type="text" placeholder="Buscar herramienta" aria-label="Buscar herramienta" autocomplete="off" spellcheck="false"></div></div>
        <div class="pw-ops"></div>`;
    renderList();
}

// Grupos plegados (se recuerdan entre sesiones).
const folded = new Set(JSON.parse(localStorage.getItem("atelier-pdf-grupos") || "[]"));

function renderList() {
    const q = fold(query.trim());
    const item = o => `<li><button type="button" data-open="${o.id}">${ic(o.icon)}<span>${o.name}</span>${o.fields || o.tool ? ic("right", "go") : ""}</button></li>`;
    let html;
    if (q) {
        // Al buscar, primero lo que coincide en el nombre.
        const rank = o => {
            const names = [fold(o.name), fold(t(o.name))];
            if (names.some(n => n.startsWith(q))) return 0;
            if (names.some(n => n.includes(q))) return 1;
            return fold(`${o.keys || ""} ${t(o.keys || "")} ${o.desc || ""} ${t(o.desc || "")}`).includes(q) ? 2 : 3;
        };
        const found = OPS.map(o => [rank(o), o]).filter(x => x[0] < 3).sort((a, b) => a[0] - b[0]);
        html = found.length ? `<ul>${found.map(x => item(x[1])).join("")}</ul>` : `<p class="pw-none">Ninguna herramienta coincide. Prueba con otra palabra.</p>`;
    } else {
        html = GROUPS.map(([g, title]) => {
            const shut = folded.has(g);
            return `<h3><button type="button" class="pw-grp" data-grp="${g}" aria-expanded="${!shut}">${ic(shut ? "right" : "dn", "go")}<span>${title}</span></button></h3>`
                + `<ul${shut ? " hidden" : ""}>${OPS.filter(o => o.g === g).map(item).join("")}</ul>`;
        }).join("");
    }
    el.querySelector(".pw-ops").innerHTML = html;
}

function open(id) {
    const op = BY_ID[id];
    if (!op) return;
    if (P.editor.isOpen()) return;
    if (op.tool) {
        const sel = V().selectedIndices();
        return P.editor.open(sel[0] ?? 0, op.tool);
    }
    if (op.now) return guard(() => op.now());
    current = op;
    op.open?.(valuesOf(op));
    renderOp();
}

/** Ejecuta mostrando como mensaje los errores de validación. */
async function guard(fn) {
    try { await fn(); } catch (e) { V().setMsg("err", String(e)); }
}

function fieldHtml(f, v) {
    const val = v[f.k];
    const bind = f.k;
    const wrap = (inner, tag = "div") => `<${tag} class="pw-field" data-field="${f.k}"${f.show && !f.show(v) ? " hidden" : ""}>${f.label && f.type !== "check" ? `<span class="pw-label">${f.label}</span>` : ""}${inner}</${tag}>`;
    switch (f.type) {
        case "seg": return wrap(`<div class="ui-seg wide" role="radiogroup" aria-label="${esc(f.label)}">${f.opts.map(([o, l]) => `<button type="button" role="radio" data-seg="${bind}" value="${o}" aria-pressed="${String(val) === o}" aria-checked="${String(val) === o}">${l}</button>`).join("")}</div>`);
        case "select": return wrap(UI.select({ bind, value: val, options: f.opts, label: f.label }));
        case "slider": return wrap(UI.slider({ bind, value: val, min: f.min, max: f.max, unit: f.unit, label: f.label }));
        case "stepper": return wrap(UI.stepper({ bind, value: val, min: f.min, max: f.max, label: f.label }));
        case "check": return wrap(UI.check({ bind, checked: val, label: f.label }));
        case "color": return wrap(UI.swatches({ bind, value: val }));
        case "text": return wrap(`<div class="ui-inp"><input type="text" data-bind="${bind}" value="${esc(val)}" aria-label="${esc(f.label)}" autocomplete="off"></div>${f.hint ? `<small>${f.hint}</small>` : ""}`);
        case "password": return wrap(`<div class="ui-inp"><input type="password" data-bind="${bind}" value="${esc(val)}" aria-label="${esc(f.label)}" autocomplete="new-password"></div>`);
        case "note": return wrap(`<p class="pw-note">${typeof f.text === "function" ? f.text(v) : f.text}</p>`);
        case "chips": return wrap(`<div class="pw-chips-field">${f.opts.map(o => `<button type="button" class="ui-btn sm tg${o === val ? " on" : ""}" data-chip="${bind}" value="${o}" aria-pressed="${o === val}">${o}</button>`).join("")}</div>`);
        case "pos": return wrap(`<div class="pw-pos${f.slots.length === 6 ? " six" : ""}" role="radiogroup" aria-label="${esc(f.label)}">${f.slots.map(s => `<button type="button" role="radio" data-chip="${bind}" value="${s}" aria-checked="${s === val}" aria-label="${esc(posName(s))}" title="${esc(posName(s))}"><i></i></button>`).join("")}</div>`);
        case "slots": return wrap(`<div class="pw-slots">${["tl", "tc", "tr", "bl", "bc", "br"].map(s => `<input type="text" class="ui-inp" data-slot="${s}" value="${esc(val[s] || "")}" placeholder="${esc(shortPos(s))}" aria-label="${esc(posName(s))}">`).join("")}</div>`);
        case "pages": return wrap(scopeHtml(f, v));
        case "file": return wrap(`<button type="button" class="ui-btn" data-file="${bind}">${ic("folder")} ${val ? "Cambiar imagen" : "Elegir imagen"}</button>${val ? `<small translate="no">${esc(P.baseName(val))}</small>` : ""}`);
        case "mark": return wrap(`<div class="pw-mark" data-mark><img alt=""><div class="pw-mark-layer"></div></div><small>Arrastra la marca para colocarla.</small>`);
        case "lang": return wrap(`<div data-lang><p class="pw-note">Comprobando…</p></div>`);
        case "target": return wrap(`<button type="button" class="ui-dd" data-target="${bind}"><span translate="no">${esc(String(val).toUpperCase())}</span>${ic("dn")}</button>`);
    }
    return "";
}
const POS = { tl: "Arriba a la izquierda", tc: "Arriba al centro", tr: "Arriba a la derecha", ml: "En medio a la izquierda", mc: "En el centro", mr: "En medio a la derecha", bl: "Abajo a la izquierda", bc: "Abajo al centro", br: "Abajo a la derecha" };
const posName = s => POS[s];
const shortPos = s => ({ tl: "Izquierda", tc: "Centro", tr: "Derecha", bl: "Izquierda", bc: "Centro", br: "Derecha" })[s];

function scopeOptions(v) {
    const sel = V().selectedIndices().length;
    return [["all", "Todas las páginas"], ["sel", sel ? `Las seleccionadas (${sel})` : "Las seleccionadas"], ["range", "Un rango"], ["odd", "Las impares"], ["even", "Las pares"]];
}
function scopeHtml(f, v) {
    return `${UI.select({ bind: "scope", value: v.scope, options: scopeOptions(v), label: f.label })}
        <div class="ui-inp" data-range${v.scope === "range" ? "" : " hidden"}><input type="text" data-bind="range" value="${esc(v.range)}" placeholder="1-3, 5, 8-" aria-label="Rango de páginas"></div>
        <small data-scope-hint${v.scope === "sel" && !V().selectedIndices().length ? "" : " hidden"}>Haz clic en las páginas para seleccionarlas.</small>`;
}

function renderOp() {
    if (!current) return;
    const op = current, v = valuesOf(op);
    el.innerHTML = `<button type="button" class="pw-back" data-home>${ic("left")}<span>Todas las herramientas</span></button>
        <div class="pw-form">
            <h3>${op.name}</h3>
            ${op.desc ? `<p class="pw-note">${op.desc}</p>` : ""}
            ${(op.fields || []).map(f => fieldHtml(f, v)).join("")}
        </div>
        <div class="pw-go"><button type="button" class="ui-btn pri" data-go>${op.go || "Aplicar"}</button></div>`;
    if (op.fields?.some(f => f.type === "mark")) mountMark();
    if (op.fields?.some(f => f.type === "lang")) mountLang(v);
}

// Cambios que no rehacen el formulario: mostrar u ocultar campos.
function sync() {
    const op = current;
    if (!op) return;
    const v = valuesOf(op);
    for (const f of op.fields || []) {
        const box = el.querySelector(`[data-field="${f.k}"]`);
        if (!box) continue;
        if (f.show) box.hidden = !f.show(v);
        if (f.type === "note" && typeof f.text === "function") box.querySelector("p").textContent = f.text(v);
        if (f.type === "pages") {
            box.querySelector("[data-range]").hidden = v.scope !== "range";
            box.querySelector("[data-scope-hint]").hidden = !(v.scope === "sel" && !V().selectedIndices().length);
        }
    }
    drawMark();
}

// ── Vista previa de la marca de agua ────────────────────────────────────
function mountMark() {
    const box = el.querySelector("[data-mark]");
    const p = D.pages[V().selectedIndices()[0] ?? 0];
    if (!box || !p) return;
    const [w, h] = P.dims(p);
    box.style.aspectRatio = `${w} / ${h}`;
    box.style.maxWidth = Math.min(220, 260 * w / h) + "px";
    const img = box.querySelector("img");
    const side = p.rot % 180 === 90;
    img.style.cssText = `width:${side ? (h / w) * 100 : 100}%;height:${side ? (w / h) * 100 : 100}%;transform:translate(-50%,-50%) rotate(${p.rot}deg)`;
    P.thumb(p.src, p.page, 360).then(url => { if (url) img.src = url; });
    box.addEventListener("pointerdown", e => {
        const v = valuesOf(current);
        if (v.place === "tile") return;
        const move = ev => {
            const r = box.getBoundingClientRect();
            v.x = Math.min(1, Math.max(0, (ev.clientX - r.left) / r.width));
            v.y = Math.min(1, Math.max(0, (ev.clientY - r.top) / r.height));
            drawMark();
        };
        const up = () => { removeEventListener("pointermove", move); removeEventListener("pointerup", up); };
        addEventListener("pointermove", move);
        addEventListener("pointerup", up);
        move(e);
        e.preventDefault();
    });
    requestAnimationFrame(drawMark);
}
function drawMark() {
    const box = el.querySelector("[data-mark]");
    if (!box || !current) return;
    const v = valuesOf(current);
    const p = D.pages[V().selectedIndices()[0] ?? 0];
    const layer = box.querySelector(".pw-mark-layer");
    const scale = box.clientWidth / P.dims(p)[0];
    const one = v.type === "image"
        ? (v.image ? `<img src="${esc(window.__TAURI__.core.convertFileSrc(v.image))}" style="width:${(+v.scale / 100) * box.clientWidth}px" alt="">` : "")
        : `<span translate="no" style="font-size:${+v.size * scale}px;color:${v.color}">${esc(v.text)}</span>`;
    const copy = (x, y) => `<div style="left:${x * 100}%;top:${y * 100}%;transform:translate(-50%,-50%) rotate(${-v.angle}deg);opacity:${v.opacity / 100}">${one}</div>`;
    layer.innerHTML = v.place === "tile"
        ? [0.17, 0.5, 0.83].flatMap((y, r) => [0.25, 0.75].map(x => copy(x + (r % 2 ? 0.12 : -0.05), y))).join("")
        : copy(v.x ?? 0.5, v.y ?? 0.5);
    box.classList.toggle("fixed", v.place === "tile");
}

// ── Idioma para reconocer texto ─────────────────────────────────────────
async function mountLang(v) {
    const host = el.querySelector("[data-lang]");
    const engine = (await UI.engines()).find(e => e.id === "tesseract");
    if (!host.isConnected) return;
    if (!engine?.available) {
        host.innerHTML = `<p class="pw-note">Hace falta Tesseract, un programa gratuito.</p><button type="button" class="ui-btn" data-install="tesseract">${ic("down")} Instalar</button>`;
        return;
    }
    const langs = await invoke("pdf_ocr_languages");
    if (!host.isConnected) return;
    if (!langs.includes(v.lang)) v.lang = langs.includes("spa") ? "spa" : langs[0] || "";
    host.innerHTML = UI.select({ bind: "lang", value: v.lang, options: langs.map(l => [l, LANGS[l] || l]), label: "Idioma" })
        + (langs.includes("spa") ? "" : `<small>Para reconocer bien el español instala los datos de ese idioma de Tesseract.</small>`);
}

// ── Eventos del panel ───────────────────────────────────────────────────
function read(target) {
    if (!current) return;
    const v = valuesOf(current);
    if (target.dataset.slot) { v.slots[target.dataset.slot] = target.value; return; }
    const k = target.dataset.bind;
    if (!k) return;
    v[k] = target.dataset.bool !== undefined ? target.checked : target.value;
    sync();
}

async function onClick(e) {
    const b = e.target.closest("button");
    if (!b || !el.contains(b)) return;
    if (b.dataset.open) return open(b.dataset.open);
    if (b.dataset.grp) {
        const g = b.dataset.grp;
        folded.has(g) ? folded.delete(g) : folded.add(g);
        localStorage.setItem("atelier-pdf-grupos", JSON.stringify([...folded]));
        return renderList();
    }
    if (b.dataset.home !== undefined) return home();
    if (!current) return;
    const op = current, v = valuesOf(op);
    if (b.dataset.seg) {
        v[b.dataset.seg] = b.value;
        b.parentElement.querySelectorAll("button").forEach(x => { x.setAttribute("aria-pressed", x === b); x.setAttribute("aria-checked", x === b); });
        return sync();
    }
    if (b.dataset.chip) {
        v[b.dataset.chip] = b.value;
        b.parentElement.querySelectorAll("button").forEach(x => {
            x.classList.toggle("on", x === b);
            x.setAttribute(x.hasAttribute("aria-pressed") ? "aria-pressed" : "aria-checked", x === b);
        });
        return;
    }
    if (b.dataset.file) {
        const r = await invoke("pick_paths", { folder: false, multiple: false, mode: "images" });
        if (r?.[0]) { v[b.dataset.file] = r[0]; renderOp(); }
        return;
    }
    if (b.dataset.install) { if (await UI.installEngine(b.dataset.install)) renderOp(); return; }
    if (b.dataset.target) {
        const targets = await invoke("convert_targets", { ext: "pdf" });
        const choice = await UI.pop(b, targets.map(x => ({ value: x.ext, label: x.ext.toUpperCase(), badge: x.needs.length ? "Requiere instalar" : "" })), { value: v.target, search: true, width: 240 });
        if (choice) { v.target = choice; b.querySelector("span").textContent = choice.toUpperCase(); }
        return;
    }
    if (b.dataset.go !== undefined) {
        await guard(() => op.run(v));
        el.closest(".pw")?.classList.remove("drawer");
    }
}

P.ops = {
    mount(node) {
        el = node;
        el.addEventListener("click", onClick);
        el.addEventListener("input", e => {
            if (e.target.closest(".pw-search")) { query = e.target.value; return renderList(); }
            read(e.target);
        });
        el.addEventListener("change", e => read(e.target));
        el.addEventListener("keydown", e => {
            if (e.key !== "Enter" || !e.target.matches("input")) return;
            e.preventDefault();
            if (e.target.closest(".pw-search")) el.querySelector("[data-open]")?.click();
            else if (e.target.type !== "checkbox") el.querySelector("[data-go]")?.click();
        });
        home();
    },
    home,
    open,
    // La selección o el documento cambiaron: se actualizan las cuentas.
    refresh() {
        if (!el || !current) return;
        const dd = el.querySelector('button.ui-dd[data-bind="scope"]');
        if (dd) {
            const v = valuesOf(current);
            const options = scopeOptions(v);
            dd.dataset.options = JSON.stringify(options);
            dd.querySelector("span").textContent = (options.find(o => o[0] === v.scope) || options[0])[1];
        }
        sync();
    },
};
})();
