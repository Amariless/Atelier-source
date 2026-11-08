// tools/Dibujo/ui.js — Lienzo de dibujo con capas.
//
// NUEVO (pedido del usuario -- herramienta nueva, "un primer paso sólido"):
// esto es un editor de dibujo chico pero de VERDAD -- capas con opacidad,
// pinceles con presión (si el dispositivo la reporta -- lápiz óptico/
// tableta; con mouse queda en un valor fijo), selección rectangular,
// deshacer/rehacer, zoom/pan y exportado a PNG -- a propósito NO intenta
// competir con Photoshop/Krita desde el arranque (nada de máscaras de
// capa, filtros, pinceles con textura, etc. todavía). Está escrito desde
// cero -- no reusa el canvas del Storyboard (GeneradorGDD) como base, ese
// está pensado para paneles/viñetas fijas, no para un lienzo de dibujo
// libre con este tipo de herramientas.
//
// Arquitectura: cada CAPA es un <canvas> propio, fuera de pantalla (nunca
// se agrega al DOM) -- la fuente de verdad de los píxeles. Lo único que se
// ve es #dib-canvas, que se recompone (dibuja cada capa visible encima de
// la anterior, respetando su opacidad) cada vez que algo cambia. El
// zoom/pan es un transform CSS sobre #dib-canvas -- las coordenadas del
// mouse se recalculan con getBoundingClientRect(), que ya devuelve el
// rectángulo COMO SE VE en pantalla (con el zoom aplicado), así que no
// hace falta ninguna matriz manual para convertir de pantalla a lienzo.
(function () {
    function esc(s) { return (s ?? "").toString().replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"); }
    function escAttr(s) { return esc(s).replace(/"/g, "&quot;"); }
    function bytesToStr(bytes) { return new TextDecoder().decode(new Uint8Array(bytes)); }
    function strToBytes(str) { return Array.from(new TextEncoder().encode(str)); }
    function slugFrom(str) {
        const stripped = (str || "sin-titulo").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
        return stripped.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "sin-titulo";
    }

    // ── Íconos reales (pedido del usuario -- "quitarle todos los emojis y
    // usar SIEMPRE iconos reales"; mismo patrón que Sistema/SyncManager/
    // KdeConnect: SVGs de Material Symbols guardados una sola vez en
    // tools/Dibujo/icons/, licencia Apache 2.0 -- ver icons/LICENSE.txt) ──
    const ICON_NAMES = [
        "brush", "eraser", "select", "open_with", "colorize", "format_color_fill",
        "crop_square", "circle", "horizontal_rule", "undo", "deselect", "zoom_out",
        "zoom_in", "fit_screen", "add", "content_copy", "expand_less", "expand_more",
        "delete", "visibility", "visibility_off", "folder", "save", "download",
        "close", "check", "description", "palette", "call_merge", "image",
        "contrast", "invert_colors", "tune", "gradient", "gesture", "transform", "crop_free", "text_fields", "wand", "gradient_tool", "content_cut", "content_paste", "blur_on", "sharpen",
    ];
    const _iconCache = {};
    let _toolsDirCache = null;
    async function loadIcon(name) {
        if (_iconCache[name]) return _iconCache[name];
        try {
            if (!_toolsDirCache) _toolsDirCache = await invoke("get_tools_dir");
            const path = `${_toolsDirCache}/Dibujo/icons/${name}.svg`;
            const bytes = await invoke("fs_read_file", { path });
            const svg = new TextDecoder().decode(new Uint8Array(bytes));
            _iconCache[name] = svg;
            return svg;
        } catch (e) { return ""; }
    }
    async function preloadIcons() { await Promise.all(ICON_NAMES.map(loadIcon)); }
    // `cls` extra (p.ej. "dib-icon-flip" para reusar "undo" espejado como
    // "redo" -- son el mismo dibujo dado vuelta, no hace falta un SVG más).
    function icon(name, cls) { return `<span class="dib-icon${cls ? " " + cls : ""}">${_iconCache[name] || ""}</span>`; }

    // ── Estado ───────────────────────────────────────────────────────────
    // NUEVO (pedido del usuario -- paridad con el motor de dibujo de
    // storyboard.js): se suman "bucket" (relleno) y las 3 formas
    // (rect/ellipse/line). Deliberadamente NO se portan "smudge" ni
    // "lasso" en esta pasada -- son subsistemas más grandes por sí
    // solos y la Selección rectangular ya cubre el caso más común de
    // lazo (recortar una zona).
    const SHAPE_TOOLS = ["rect", "ellipse", "line"];
    const S = {
        width: 1280, height: 720,
        layers: [],       // { id, name, canvas (offscreen), visible, opacity }
        activeLayer: 0,
        tool: "brush",    // brush | eraser | select | lasso | wand | move | eyedropper | bucket | rect | ellipse | line | object | crop | text | gradient
        brush: { size: 18, opacity: 1, hardness: 0.75, color: "#1a1a1a" },
        // NUEVO (pedido del usuario -- "lo mas profesional posible...
        // Affinity/Photoshop"): preferencias de la herramienta Degradado
        // -- igual que S.brush, es preferencia de HERRAMIENTA, no
        // contenido del documento (no viaja en guardarDisco/snapshotState).
        gradient: { type: "linear", fade: true, endColor: "#ffffff" },
        zoom: 1, panX: 0, panY: 0,
        selection: null,  // { x, y, w, h } en espacio del lienzo, o null
        titulo: "Sin título",
        archivoActual: null,
        // NUEVO (pedido del usuario -- "paletas que se pueden tener por
        // proyecto o guardar de manera global"): "paletas" viaja DENTRO
        // del .dibujo.json (por proyecto, como en storyboard.js) --
        // "paletaScope" decide si el selector de abajo muestra esas o las
        // de `globalPalettes` (independientes de cualquier dibujo
        // puntual, en localStorage -- ver más abajo).
        paletas: [],
        paletaScope: "proyecto", // "proyecto" | "global"
        paletaActivaIdx: 0,
    };
    let root = null;
    let displayCanvas = null, displayCtx = null, marqueeCanvas = null, marqueeCtx = null;
    // Buffer intermedio para componer las capas ENTRE SÍ (con sus modos de
    // fusión) antes de volcarlas sobre el lienzo visible -- ver redrawAll().
    let compositeCanvas = null, compositeCtx = null;
    let history = [], future = [];
    const HISTORY_LIMIT = 40;

    // ── Paletas globales (independientes del documento) ─────────────────
    const GLOBAL_PALETTES_KEY = "alejo-dibujo-global-palettes";
    let globalPalettes = [];
    function nuevaPaleta(nombre) {
        return { id: "p" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), nombre: nombre || "Paleta nueva", colores: [] };
    }
    function loadGlobalPalettes() {
        try {
            const raw = localStorage.getItem(GLOBAL_PALETTES_KEY);
            const arr = raw ? JSON.parse(raw) : null;
            return Array.isArray(arr) && arr.length ? arr : [nuevaPaleta("Paleta global 1")];
        } catch (e) { return [nuevaPaleta("Paleta global 1")]; }
    }
    function saveGlobalPalettes() {
        try { localStorage.setItem(GLOBAL_PALETTES_KEY, JSON.stringify(globalPalettes)); } catch (e) {}
    }
    function currentPaletteList() { return S.paletaScope === "global" ? globalPalettes : S.paletas; }
    // Las paletas "de este dibujo" viven en S.paletas -- ya quedan
    // incluidas la próxima vez que se pise "Guardar" (Dibujo no tiene
    // autoguardado, a propósito, como el resto de sus campos). Las
    // "globales" no tienen ningún botón de guardar propio -- son la única
    // parte de este estado que persiste sola, en localStorage.
    function persistPaletteList() { if (S.paletaScope === "global") saveGlobalPalettes(); }
    function paletaActiva() {
        const list = currentPaletteList();
        if (!list.length) list.push(nuevaPaleta());
        if (S.paletaActivaIdx >= list.length) S.paletaActivaIdx = Math.max(0, list.length - 1);
        return list[S.paletaActivaIdx];
    }

    // NUEVO (pedido del usuario -- "lo mas profesional posible... piensa
    // en affinity by canva con su modo mixto con vector"): una capa
    // puede ser "raster" (de siempre, un <canvas> con píxeles) o
    // "vector" -- esta última NO tiene píxeles como fuente de verdad,
    // sino una lista de objetos (rect/elipse/línea, cada uno con su
    // posición/tamaño/color propios, editables después de dibujados sin
    // perder calidad ni tener que rehacerlos). Su `canvas` SIGUE
    // existiendo y se mantiene sincronizado con `objects` vía
    // renderVectorLayer() cada vez que algo cambia -- así el resto del
    // motor (redrawAll, exportar, miniaturas) no necesita saber que esa
    // capa es distinta, la composición final sigue siendo "dibujar cada
    // layer.canvas encima del anterior".
    function nuevaCapa(name, w, h, type) {
        const c = document.createElement("canvas");
        c.width = w || S.width; c.height = h || S.height;
        const layer = { id: "l" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), name: name || "Capa", canvas: c, visible: true, opacity: 1, type: type || "raster", blend: "normal" };
        if (layer.type === "vector") layer.objects = [];
        return layer;
    }
    // Modos de fusión estilo Photoshop/Affinity -- mismo listado que ya usa
    // GeneradorGDD/storyboard.js (BLEND_MODES/compositeOpFor), portado aquí
    // para que cada capa de Dibujo pueda fusionarse con las de abajo usando
    // el globalCompositeOperation nativo del canvas (ver redrawAll()).
    const BLEND_MODES = [
        ["normal", "Normal", "source-over"], ["multiply", "Multiplicar", "multiply"], ["screen", "Trama", "screen"],
        ["overlay", "Superponer", "overlay"], ["darken", "Oscurecer", "darken"], ["lighten", "Aclarar", "lighten"],
        ["color-dodge", "Sobreexponer", "color-dodge"], ["color-burn", "Subexponer", "color-burn"],
        ["hard-light", "Luz fuerte", "hard-light"], ["soft-light", "Luz suave", "soft-light"],
        ["difference", "Diferencia", "difference"], ["exclusion", "Exclusión", "exclusion"],
        ["hue", "Tono", "hue"], ["saturation", "Saturación", "saturation"], ["color", "Color", "color"], ["luminosity", "Luminosidad", "luminosity"],
    ];
    function compositeOpFor(blend) { const m = BLEND_MODES.find(b => b[0] === blend); return m ? m[2] : "source-over"; }
    // Redibuja layer.canvas ENTERO a partir de layer.objects -- barato
    // (una capa vectorial típica tiene pocos objetos), se llama cada vez
    // que se agrega/mueve/redimensiona/recolorea/borra uno.
    function renderVectorLayer(layer) {
        const ctx = layer.canvas.getContext("2d");
        ctx.clearRect(0, 0, layer.canvas.width, layer.canvas.height);
        (layer.objects || []).forEach(obj => {
            ctx.save();
            ctx.globalAlpha = obj.opacity ?? 1;
            ctx.fillStyle = obj.color; ctx.strokeStyle = obj.color;
            ctx.lineWidth = obj.lineWidth || 4;
            // NUEVO (herramienta "Texto" -- pedido del usuario "lo mas
            // profesional posible"): un objeto de texto no es un path
            // relleno como el resto -- se dibuja línea por línea con
            // fillText, mismo criterio de "objects = fuente de verdad,
            // el canvas es un caché derivado" que ya tenían rect/ellipse/
            // línea.
            if (obj.kind === "text") {
                ctx.font = `${obj.fontSize}px sans-serif`;
                ctx.textBaseline = "top";
                const lineHeight = obj.fontSize * 1.2;
                (obj.text || "").split("\n").forEach((line, i) => ctx.fillText(line, obj.x, obj.y + i * lineHeight));
                ctx.restore();
                return;
            }
            drawShapePath(ctx, obj.kind, { x: obj.x, y: obj.y }, { x: obj.x + obj.w, y: obj.y + obj.h });
            if (obj.kind === "line") ctx.stroke(); else ctx.fill();
            ctx.restore();
        });
    }
    function objectBounds(obj) {
        return { x: Math.min(obj.x, obj.x + obj.w), y: Math.min(obj.y, obj.y + obj.h), w: Math.abs(obj.w), h: Math.abs(obj.h) };
    }
    // ── Selección/transformación de objetos vectoriales -- NUEVO (pedido
    // del usuario -- "modo mixto con vector" tipo Affinity) ─────────────
    function handlePositions(obj) {
        const b = objectBounds(obj);
        const cx = b.x + b.w / 2, cy = b.y + b.h / 2;
        return {
            nw: [b.x, b.y], n: [cx, b.y], ne: [b.x + b.w, b.y],
            w: [b.x, cy], e: [b.x + b.w, cy],
            sw: [b.x, b.y + b.h], s: [cx, b.y + b.h], se: [b.x + b.w, b.y + b.h],
        };
    }
    function hitTestHandle(obj, pt) {
        const tol = 8 / Math.max(0.1, S.zoom); // tolerancia constante en PANTALLA, no en lienzo
        for (const [name, [hx, hy]] of Object.entries(handlePositions(obj))) {
            if (Math.hypot(pt.x - hx, pt.y - hy) <= tol) return name;
        }
        return null;
    }
    function distToSegment(p, a, b) {
        const dx = b.x - a.x, dy = b.y - a.y;
        const lenSq = dx * dx + dy * dy;
        let t = lenSq === 0 ? 0 : ((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq;
        t = Math.max(0, Math.min(1, t));
        return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
    }
    // De arriba (más al frente) hacia abajo -- el mismo criterio visual
    // que "clic selecciona lo que se ve encima".
    function hitTestObject(layer, pt) {
        const objs = layer.objects || [];
        for (let i = objs.length - 1; i >= 0; i--) {
            const obj = objs[i];
            if (obj.kind === "line") {
                const tol = Math.max(6, obj.lineWidth || 4);
                if (distToSegment(pt, { x: obj.x, y: obj.y }, { x: obj.x + obj.w, y: obj.y + obj.h }) <= tol) return obj;
            } else {
                const b = objectBounds(obj);
                if (pt.x >= b.x && pt.x <= b.x + b.w && pt.y >= b.y && pt.y <= b.y + b.h) return obj;
            }
        }
        return null;
    }
    // Recalcula x/y/w/h SIEMPRE desde `orig` (el estado al empezar el
    // arrastre) + el puntero actual -- no incremental, así no se
    // acumulan errores de redondeo entre un frame y el siguiente (mismo
    // criterio que la vista previa de los ajustes de imagen).
    function applyHandleDrag(obj, orig, handle, pt) {
        const b = objectBounds(orig);
        let x1 = b.x, y1 = b.y, x2 = b.x + b.w, y2 = b.y + b.h;
        if (handle.includes("w")) x1 = pt.x;
        if (handle.includes("e")) x2 = pt.x;
        if (handle.includes("n")) y1 = pt.y;
        if (handle.includes("s")) y2 = pt.y;
        obj.x = Math.min(x1, x2); obj.y = Math.min(y1, y2);
        obj.w = Math.abs(x2 - x1); obj.h = Math.abs(y2 - y1);
    }
    function deleteSelectedObject() {
        const layer = S.layers[S.activeLayer];
        if (!layer || !layer.objects || !_selectedObjectId) return;
        pushVectorHistory(S.activeLayer);
        layer.objects = layer.objects.filter(o => o.id !== _selectedObjectId);
        renderVectorLayer(layer);
        deselectObject();
        redrawAll(); renderLayers();
    }
    function deselectObject() {
        _selectedObjectId = null;
        renderObjectPanel();
        refreshOverlay();
    }
    // NUEVO: deshacer/rehacer un cambio de objeto (mover/redimensionar/
    // recolorear) NO debería hacer perder la selección si ese mismo
    // objeto sigue existiendo después -- deseleccionar a ciegas en cada
    // Ctrl+Z era una sorpresa molesta (perdías las manijas aunque el
    // objeto siguiera ahí, apenas con el color/posición de antes). Solo
    // deselecciona de verdad cuando el objeto YA NO ESTÁ (deshacer una
    // creación, rehacer un borrado).
    function keepOrClearObjectSelection(layerIdx) {
        const layer = S.layers[layerIdx];
        const stillExists = _selectedObjectId && layer && layer.objects && layer.objects.some(o => o.id === _selectedObjectId);
        if (stillExists) { renderObjectPanel(); refreshOverlay(); }
        else deselectObject();
    }
    // Decide qué dibuja el canvas overlay (#dib-marquee): las manijas del
    // objeto vectorial seleccionado si la herramienta activa es
    // "Seleccionar objeto", el recuadro de recorte si es "Recortar", o la
    // selección de píxeles de siempre (rectángulo/lazo) en cualquier otro
    // caso -- son mutuamente excluyentes, nunca hace falta mostrar dos a
    // la vez.
    function refreshOverlay() {
        if (S.tool === "object") {
            marqueeCtx.clearRect(0, 0, S.width, S.height);
            renderObjectHandles();
            return;
        }
        if (S.tool === "crop") {
            drawCropOverlay();
            return;
        }
        drawMarquee();
    }
    // ── Recortar lienzo -- NUEVO (pedido del usuario -- "lo mas
    // profesional posible... Affinity/Photoshop", herramienta de recorte
    // estándar en cualquier editor serio) ───────────────────────────────
    // Reusa el mismo par manija/arrastre que ya tienen los objetos
    // vectoriales (handlePositions/hitTestHandle/applyHandleDrag) pero
    // sobre un simple {x,y,w,h} en vez de un objeto con "kind" -- aquí no
    // hace falta nada de eso, solo el rectángulo.
    let _cropRect = null; // { x, y, w, h } en espacio de lienzo, o null
    function cropHandlePositions(r) {
        const cx = r.x + r.w / 2, cy = r.y + r.h / 2;
        return {
            nw: [r.x, r.y], n: [cx, r.y], ne: [r.x + r.w, r.y],
            w: [r.x, cy], e: [r.x + r.w, cy],
            sw: [r.x, r.y + r.h], s: [cx, r.y + r.h], se: [r.x + r.w, r.y + r.h],
        };
    }
    function hitTestCropHandle(r, pt) {
        const tol = 8 / Math.max(0.1, S.zoom);
        for (const [name, [hx, hy]] of Object.entries(cropHandlePositions(r))) {
            if (Math.hypot(pt.x - hx, pt.y - hy) <= tol) return name;
        }
        return null;
    }
    function applyCropHandleDrag(rect, orig, handle, pt) {
        let x1 = orig.x, y1 = orig.y, x2 = orig.x + orig.w, y2 = orig.y + orig.h;
        if (handle.includes("w")) x1 = pt.x;
        if (handle.includes("e")) x2 = pt.x;
        if (handle.includes("n")) y1 = pt.y;
        if (handle.includes("s")) y2 = pt.y;
        rect.x = Math.min(x1, x2); rect.y = Math.min(y1, y2);
        rect.w = Math.abs(x2 - x1); rect.h = Math.abs(y2 - y1);
    }
    // Oscurece todo lo que quedaría AFUERA del recorte (4 rectángulos
    // alrededor, más simple y explícito que un path con regla par-impar)
    // y dibuja el marco + manijas -- mismo criterio visual que cualquier
    // herramienta de recorte de verdad.
    function drawCropOverlay() {
        marqueeCtx.clearRect(0, 0, S.width, S.height);
        if (!_cropRect) return;
        const r = _cropRect;
        marqueeCtx.save();
        marqueeCtx.fillStyle = "rgba(0,0,0,.55)";
        marqueeCtx.fillRect(0, 0, S.width, r.y);
        marqueeCtx.fillRect(0, r.y + r.h, S.width, S.height - (r.y + r.h));
        marqueeCtx.fillRect(0, r.y, r.x, r.h);
        marqueeCtx.fillRect(r.x + r.w, r.y, S.width - (r.x + r.w), r.h);
        marqueeCtx.strokeStyle = "#fff"; marqueeCtx.lineWidth = 1; marqueeCtx.setLineDash([4, 4]);
        marqueeCtx.strokeRect(r.x + .5, r.y + .5, r.w, r.h);
        marqueeCtx.strokeStyle = "#000"; marqueeCtx.lineDashOffset = 4;
        marqueeCtx.strokeRect(r.x + .5, r.y + .5, r.w, r.h);
        marqueeCtx.setLineDash([]);
        const hs = 7;
        marqueeCtx.fillStyle = "#fff"; marqueeCtx.strokeStyle = "#4da3ff"; marqueeCtx.lineWidth = 1.5;
        Object.values(cropHandlePositions(r)).forEach(([hx, hy]) => {
            marqueeCtx.fillRect(hx - hs / 2, hy - hs / 2, hs, hs);
            marqueeCtx.strokeRect(hx - hs / 2, hy - hs / 2, hs, hs);
        });
        marqueeCtx.restore();
    }
    // Panel chico en el dock -- mismo criterio que #dib-object-panel:
    // solo visible con la herramienta "Recortar" activa.
    function renderCropPanel() {
        const panel = document.getElementById("dib-crop-panel");
        if (!panel) return;
        panel.classList.toggle("hidden", S.tool !== "crop");
        const applyBtn = document.getElementById("dib-crop-apply");
        const hint = document.getElementById("dib-crop-hint");
        if (applyBtn) applyBtn.disabled = !_cropRect;
        if (hint) hint.textContent = _cropRect
            ? `Área: ${Math.round(_cropRect.w)}×${Math.round(_cropRect.h)}px -- arrastra los bordes o el centro para ajustar.`
            : "Arrastra sobre el lienzo para marcar el área a conservar.";
    }
    function cancelCrop() {
        _cropRect = null;
        renderCropPanel();
        drawCropOverlay();
    }
    // Panel chico en el dock -- mismo criterio que #dib-crop-panel: solo
    // visible con la herramienta "Degradado" activa.
    function renderGradientPanel() {
        const panel = document.getElementById("dib-gradient-panel");
        if (!panel) return;
        panel.classList.toggle("hidden", S.tool !== "gradient");
    }
    // Aplica el recorte: cambia el tamaño del DOCUMENTO entero (no solo
    // de una capa) -- cada capa raster se recompone sobre un canvas nuevo
    // del tamaño final, desplazada; una vectorial mueve sus `objects`
    // (sigue editable después, no se rasteriza) y se vuelve a renderizar
    // desde ahí. Un solo pushHistory() ANTES de tocar nada -- mismo
    // criterio "full" que agregar/borrar una capa (undo revierte tamaño
    // + todas las capas de una).
    function applyCrop() {
        if (!_cropRect) return;
        let x = Math.max(0, Math.round(_cropRect.x)), y = Math.max(0, Math.round(_cropRect.y));
        let w = Math.round(_cropRect.w), h = Math.round(_cropRect.h);
        w = Math.min(w, S.width - x); h = Math.min(h, S.height - y);
        if (w < 1 || h < 1) return;
        pushHistory();
        S.layers.forEach(layer => {
            if (layer.type === "vector") {
                (layer.objects || []).forEach(o => { o.x -= x; o.y -= y; });
                const c = document.createElement("canvas");
                c.width = w; c.height = h;
                layer.canvas = c;
                renderVectorLayer(layer);
            } else {
                const c = document.createElement("canvas");
                c.width = w; c.height = h;
                c.getContext("2d").drawImage(layer.canvas, -x, -y);
                layer.canvas = c;
            }
        });
        S.width = w; S.height = h;
        S.selection = null;
        _cropRect = null;
        deselectObject();
        resizeCanvasesToDoc();
        redrawAll(); renderLayers();
        renderCropPanel();
        notify(`Lienzo recortado a ${w}×${h}px.`);
    }
    function renderObjectHandles() {
        if (!_selectedObjectId) return;
        const layer = S.layers[S.activeLayer];
        const obj = layer && layer.objects && layer.objects.find(o => o.id === _selectedObjectId);
        if (!obj) return;
        const b = objectBounds(obj);
        marqueeCtx.save();
        marqueeCtx.strokeStyle = "#4da3ff"; marqueeCtx.lineWidth = 1.5; marqueeCtx.setLineDash([]);
        marqueeCtx.strokeRect(b.x + .5, b.y + .5, b.w, b.h);
        const hs = 7;
        marqueeCtx.fillStyle = "#fff";
        Object.values(handlePositions(obj)).forEach(([hx, hy]) => {
            marqueeCtx.fillRect(hx - hs / 2, hy - hs / 2, hs, hs);
            marqueeCtx.strokeRect(hx - hs / 2, hy - hs / 2, hs, hs);
        });
        marqueeCtx.restore();
    }
    // Panel chico en el dock (color + eliminar) -- solo visible con la
    // herramienta "Seleccionar objeto" y algo elegido. Ver el elemento
    // #dib-object-panel en render() y su wiring (una sola vez) en wire().
    function renderObjectPanel() {
        const panel = document.getElementById("dib-object-panel");
        if (!panel) return;
        const layer = S.layers[S.activeLayer];
        const obj = layer && layer.objects && layer.objects.find(o => o.id === _selectedObjectId);
        if (!obj) { panel.classList.add("hidden"); return; }
        panel.classList.remove("hidden");
        const cur = document.getElementById("dib-obj-color-current"), inp = document.getElementById("dib-obj-color");
        if (cur) cur.style.background = obj.color;
        if (inp) inp.value = obj.color;
    }

    function nuevoDocumento(w, h) {
        S.width = w; S.height = h;
        S.layers = [nuevaCapa("Capa 1", w, h)];
        S.activeLayer = 0;
        S.selection = null;
        S.zoom = 1; S.panX = 0; S.panY = 0;
        S.archivoActual = null;
        S.titulo = "Sin título";
        S.paletas = [nuevaPaleta("Paleta 1")];
        S.paletaScope = "proyecto";
        S.paletaActivaIdx = 0;
        history = []; future = [];
        _selectedObjectId = null; // documento nuevo -- ninguna capa vieja para tener algo seleccionado
        _cropRect = null;
    }

    // ── Historial (deshacer/rehacer) ────────────────────────────────────
    // NUEVO: guarda el estado COMPLETO (capas + tamaño), no solo los
    // píxeles de la capa activa -- así deshacer también revierte agregar/
    // borrar/reordenar capas sin quedar con índices desalineados.
    function snapshotState() {
        return {
            width: S.width, height: S.height, activeLayer: S.activeLayer,
            layers: S.layers.map(l => ({
                id: l.id, name: l.name, visible: l.visible, opacity: l.opacity, type: l.type || "raster", blend: l.blend || "normal",
                objects: l.objects ? JSON.parse(JSON.stringify(l.objects)) : undefined,
                dataUrl: l.canvas.toDataURL("image/png"),
            })),
        };
    }
    function restoreState(snap) {
        return Promise.all(snap.layers.map(ls => new Promise(resolve => {
            const c = document.createElement("canvas");
            c.width = snap.width; c.height = snap.height;
            const img = new Image();
            img.onload = () => { c.getContext("2d").drawImage(img, 0, 0); resolve({ id: ls.id, name: ls.name, visible: ls.visible, opacity: ls.opacity, type: ls.type || "raster", blend: ls.blend || "normal", objects: ls.objects, canvas: c }); };
            img.src = ls.dataUrl;
        }))).then(layers => {
            S.width = snap.width; S.height = snap.height;
            S.layers = layers;
            S.activeLayer = Math.min(snap.activeLayer, layers.length - 1);
        });
    }
    function pushHistory() {
        history.push({ kind: "full", snap: snapshotState() });
        if (history.length > HISTORY_LIMIT) history.shift();
        future = [];
    }
    // NUEVO (optimización -- "le falta optimizacion", mismo criterio que
    // ya usa storyboard.js en pushUndo): un trazo de pincel/goma o un
    // relleno/forma solo tocan los píxeles de LA CAPA ACTIVA -- guardar
    // el documento COMPLETO como PNG de cada capa (pushHistory de
    // arriba, que sigue haciendo falta para agregar/borrar/reordenar
    // capas) en cada pincelada es un costo de codificación PNG +
    // serialización de N capas por cada trazo, cuando alcanza con los
    // píxeles crudos (getImageData, sin encode) de la única capa que
    // cambió.
    function currentLayerImageData(idx) {
        const layer = S.layers[idx];
        if (!layer) return null;
        try { return layer.canvas.getContext("2d").getImageData(0, 0, layer.canvas.width, layer.canvas.height); }
        catch (e) { return null; }
    }
    function putLayerImageData(idx, data) {
        const layer = S.layers[idx];
        if (!layer || !data) return;
        layer.canvas.getContext("2d").putImageData(data, 0, 0);
    }
    function pushLayerHistory() {
        const data = currentLayerImageData(S.activeLayer);
        if (!data) return;
        history.push({ kind: "layer", layerIdx: S.activeLayer, data });
        if (history.length > HISTORY_LIMIT) history.shift();
        future = [];
    }
    // NUEVO: equivalente de pushLayerHistory() para capas vectoriales --
    // clona la lista de objetos ANTES del cambio (agregar/mover/
    // redimensionar/recolorear/borrar uno) en vez de los píxeles, que aquí
    // no son la fuente de verdad.
    function pushVectorHistory(layerIdx) {
        const layer = S.layers[layerIdx];
        if (!layer) return;
        history.push({ kind: "vecobjs", layerIdx, objects: JSON.parse(JSON.stringify(layer.objects || [])) });
        if (history.length > HISTORY_LIMIT) history.shift();
        future = [];
    }
    function swapVectorObjects(layerIdx, objects) {
        const layer = S.layers[layerIdx];
        if (!layer) return null;
        const prev = layer.objects || [];
        layer.objects = objects;
        renderVectorLayer(layer);
        return prev;
    }
    async function undo() {
        if (!history.length) return;
        const entry = history.pop();
        if (entry.kind === "layer") {
            const redoData = currentLayerImageData(entry.layerIdx);
            if (redoData) future.push({ kind: "layer", layerIdx: entry.layerIdx, data: redoData });
            putLayerImageData(entry.layerIdx, entry.data);
            S.activeLayer = entry.layerIdx;
            redrawAll(); renderLayers();
            return;
        }
        if (entry.kind === "vecobjs") {
            const prev = swapVectorObjects(entry.layerIdx, entry.objects);
            if (prev) future.push({ kind: "vecobjs", layerIdx: entry.layerIdx, objects: prev });
            S.activeLayer = entry.layerIdx;
            keepOrClearObjectSelection(entry.layerIdx);
            redrawAll(); renderLayers();
            return;
        }
        future.push({ kind: "full", snap: snapshotState() });
        await restoreState(entry.snap);
        _cropRect = null; // el tamaño del documento pudo haber cambiado (recorte) -- un recuadro viejo ya no tendría sentido
        resizeCanvasesToDoc();
        redrawAll();
        renderLayers();
    }
    async function redo() {
        if (!future.length) return;
        const entry = future.pop();
        if (entry.kind === "layer") {
            const undoData = currentLayerImageData(entry.layerIdx);
            if (undoData) history.push({ kind: "layer", layerIdx: entry.layerIdx, data: undoData });
            putLayerImageData(entry.layerIdx, entry.data);
            S.activeLayer = entry.layerIdx;
            redrawAll(); renderLayers();
            return;
        }
        if (entry.kind === "vecobjs") {
            const prev = swapVectorObjects(entry.layerIdx, entry.objects);
            if (prev) history.push({ kind: "vecobjs", layerIdx: entry.layerIdx, objects: prev });
            S.activeLayer = entry.layerIdx;
            keepOrClearObjectSelection(entry.layerIdx);
            redrawAll(); renderLayers();
            return;
        }
        history.push({ kind: "full", snap: snapshotState() });
        await restoreState(entry.snap);
        _cropRect = null;
        resizeCanvasesToDoc();
        redrawAll();
        renderLayers();
    }

    // ── Composición / dibujado en pantalla ──────────────────────────────
    function resizeCanvasesToDoc() {
        if (!displayCanvas) return;
        displayCanvas.width = S.width; displayCanvas.height = S.height;
        marqueeCanvas.width = S.width; marqueeCanvas.height = S.height;
        if (!compositeCanvas) compositeCanvas = document.createElement("canvas");
        compositeCanvas.width = S.width; compositeCanvas.height = S.height;
        compositeCtx = compositeCanvas.getContext("2d");
        const wrap = document.getElementById("dib-canvas-inner");
        if (wrap) { wrap.style.width = S.width + "px"; wrap.style.height = S.height + "px"; }
    }
    // NUEVO (optimización -- "se siente lento, especialmente al dibujar"):
    // antes CADA pointermove durante un trazo recomponía el lienzo
    // ENTERO (clearRect + tablero de ajedrez + drawImage de cada capa a
    // tamaño completo), sin importar que un pincel de 20px solo haya
    // tocado un rincón de un documento de, por ejemplo, 1920×1080 --
    // costo proporcional al ÁREA TOTAL del documento en cada uno de los
    // muchos eventos por segundo que dispara un trazo. Ahora redrawAll
    // acepta un rectángulo "sucio" opcional (en coordenadas de lienzo) y
    // solo recompone ESA región -- costo proporcional al tamaño del
    // pincel, no al del documento. Sin `dirty` (deshacer/rehacer, cambiar
    // visibilidad/opacidad de una capa, redimensionar, cargar un
    // archivo) sigue recomponiendo todo, que es lo correcto ahí.
    function redrawAll(dirty) {
        if (!displayCtx) return;
        let x = 0, y = 0, w = S.width, h = S.height;
        if (dirty) {
            x = Math.max(0, Math.floor(dirty.x));
            y = Math.max(0, Math.floor(dirty.y));
            w = Math.min(S.width - x, Math.ceil(dirty.w));
            h = Math.min(S.height - y, Math.ceil(dirty.h));
            if (w <= 0 || h <= 0) return;
        }
        displayCtx.clearRect(x, y, w, h);
        // Fondo tipo tablero de ajedrez -- para que la transparencia real
        // se distinga de "blanco a propósito" (mismo criterio que
        // cualquier editor de imágenes).
        drawCheckerboard(displayCtx, x, y, w, h);
        // Las capas se componen ENTRE SÍ primero, sobre un buffer aparte
        // que arranca transparente -- si se compusieran directo sobre
        // displayCtx, un modo de fusión no-Normal (Multiplicar, etc.)
        // terminaría mezclándose también con el tablero de ajedrez de
        // arriba (que son píxeles opacos de verdad), oscureciendo/
        // alterando cualquier zona sin contenido debajo. Photoshop/
        // Affinity fusionan solo contra las capas reales, nunca contra el
        // indicador visual de transparencia.
        compositeCtx.clearRect(x, y, w, h);
        for (const layer of S.layers) {
            if (!layer.visible || layer.opacity <= 0) continue;
            compositeCtx.globalAlpha = layer.opacity;
            compositeCtx.globalCompositeOperation = compositeOpFor(layer.blend);
            compositeCtx.drawImage(layer.canvas, x, y, w, h, x, y, w, h);
        }
        compositeCtx.globalAlpha = 1;
        compositeCtx.globalCompositeOperation = "source-over";
        displayCtx.drawImage(compositeCanvas, x, y, w, h, x, y, w, h);
        // El overlay de selección es un canvas aparte y barato de
        // redibujar entero (un solo trazo punteado) -- no hace falta
        // acotarlo al rectángulo sucio. refreshOverlay() decide si eso
        // es la selección de píxeles de siempre o las manijas de un
        // objeto vectorial, según la herramienta activa.
        refreshOverlay();
    }
    let _checkerPattern = null;
    function drawCheckerboard(ctx, x, y, w, h) {
        if (x === undefined) { x = 0; y = 0; w = S.width; h = S.height; }
        if (!_checkerPattern) {
            const p = document.createElement("canvas");
            p.width = 16; p.height = 16;
            const pc = p.getContext("2d");
            pc.fillStyle = "#cfcfcf"; pc.fillRect(0, 0, 16, 16);
            pc.fillStyle = "#e6e6e6"; pc.fillRect(0, 0, 8, 8); pc.fillRect(8, 8, 8, 8);
            _checkerPattern = ctx.createPattern(p, "repeat");
        }
        ctx.save();
        ctx.fillStyle = _checkerPattern;
        ctx.fillRect(x, y, w, h);
        ctx.restore();
    }
    // NUEVO (pedido del usuario -- "lo mas profesional posible... piensa
    // en Affinity/Photoshop"): la selección ahora puede ser un polígono
    // libre (lazo), no solo un rectángulo -- S.selection.path (array de
    // puntos) si es lazo, ausente si es rectangular. x/y/w/h siempre
    // quedan como el RECUADRO ENVOLVENTE en los dos casos (lo que ya
    // usaban ajustes/exportado/etc. sigue funcionando igual sin cambios).
    // NUEVO: acepta un descriptor de selección explícito (para combinar
    // con una selección VIEJA que todavía no está en S.selection durante
    // un gesto de sumar/restar, ver _selBaseMask más abajo) -- sin
    // argumento sigue leyendo S.selection como antes, así que todos los
    // llamadores existentes no necesitaron tocarse.
    function selectionPath2D(sel) {
        sel = sel || S.selection;
        if (!sel) return null;
        const p = new Path2D();
        if (sel.path && sel.path.length > 2) {
            const pts = sel.path;
            p.moveTo(pts[0][0], pts[0][1]);
            for (let i = 1; i < pts.length; i++) p.lineTo(pts[i][0], pts[i][1]);
            p.closePath();
        } else {
            // +.5px -- mismo truco de siempre para que el trazo de 1px
            // quede nítido en vez de repartido borroso entre dos filas de
            // píxeles. (Una selección con `mask` -- varita mágica o
            // cualquier combinación sumada/restada -- nunca llega hasta
            // aquí: rasterizeSelToMask/clampToSelection/drawMaskTint la
            // interceptan antes por su forma real, este rect es solo un
            // respaldo razonable si algo llamara a esto directo.)
            p.rect(sel.x + .5, sel.y + .5, sel.w, sel.h);
        }
        return p;
    }
    function drawMarquee() {
        marqueeCtx.clearRect(0, 0, S.width, S.height);
        if (!S.selection) return;
        if (S.selection.mask) { drawMaskTint(S.selection); return; }
        const path = selectionPath2D();
        marqueeCtx.save();
        marqueeCtx.strokeStyle = "#fff";
        marqueeCtx.lineWidth = 1;
        marqueeCtx.setLineDash([4, 4]);
        marqueeCtx.stroke(path);
        marqueeCtx.strokeStyle = "#000";
        marqueeCtx.lineDashOffset = 4;
        marqueeCtx.stroke(path);
        marqueeCtx.restore();
    }
    // NUEVO (varita mágica + sumar/restar selección -- pedido del usuario
    // "lo mas profesional posible"): una selección con `mask` puede tener
    // cualquier forma (cóncava, con agujeros, varias regiones sueltas
    // tras restar) -- en vez de trazar su contorno exacto (mucho más
    // trabajo y frágil para una forma arbitraria), se tiñe cada píxel
    // seleccionado con un velo semitransparente + un recuadro punteado
    // de referencia alrededor del área envolvente. Cacheado por
    // identidad de objeto (ver S.selection = {...} en cada combine) para
    // no reconstruir la imagen entera en cada redrawAll durante, por
    // ejemplo, una pincelada larga con esa selección activa.
    let _maskTintCache = null; // { forSelection, canvas }
    function maskTintCanvas(sel) {
        if (_maskTintCache && _maskTintCache.forSelection === sel) return _maskTintCache.canvas;
        const w = S.width, h = S.height;
        const c = document.createElement("canvas");
        c.width = w; c.height = h;
        const tctx = c.getContext("2d");
        const img = tctx.createImageData(w, h);
        const mask = sel.mask;
        for (let px = 0; px < mask.length; px++) {
            if (mask[px]) { const i = px * 4; img.data[i] = 77; img.data[i + 1] = 163; img.data[i + 2] = 255; img.data[i + 3] = 90; }
        }
        tctx.putImageData(img, 0, 0);
        _maskTintCache = { forSelection: sel, canvas: c };
        return c;
    }
    function drawMaskTint(sel) {
        marqueeCtx.drawImage(maskTintCanvas(sel), 0, 0);
        marqueeCtx.save();
        marqueeCtx.strokeStyle = "#4da3ff"; marqueeCtx.lineWidth = 1; marqueeCtx.setLineDash([4, 4]);
        marqueeCtx.strokeRect(sel.x + .5, sel.y + .5, sel.w, sel.h);
        marqueeCtx.restore();
    }

    // ── Herramientas de dibujo ───────────────────────────────────────────
    function canvasPointFromEvent(e) {
        const rect = displayCanvas.getBoundingClientRect();
        // getBoundingClientRect ya reflect el zoom (transform CSS) -- la
        // razón width-real/width-en-pantalla convierte de vuelta a
        // espacio del lienzo sin necesidad de matrices propias.
        const x = (e.clientX - rect.left) * (S.width / rect.width);
        const y = (e.clientY - rect.top) * (S.height / rect.height);
        return { x, y };
    }
    // NUEVO: recorte de una selección con `mask` (varita mágica, o
    // cualquier sumar/restar) -- convierte el mask en un Path2D EXACTO a
    // nivel de píxel armando un rectángulo de 1px de alto por cada
    // tramo contiguo de cada fila (descomposición por líneas de barrido),
    // así ctx.clip() recorta la forma real (cóncava, con agujeros, varias
    // regiones sueltas) sin aproximarla con un polígono. Cacheado por
    // identidad de objeto -- se arma UNA vez por selección, no en cada
    // pincelada de un mismo trazo (clampToSelection se llama por cada
    // segmento mientras se dibuja).
    let _maskClipCache = null; // { forSelection, path }
    function maskClipPath(sel) {
        if (_maskClipCache && _maskClipCache.forSelection === sel) return _maskClipCache.path;
        const { mask, x: bx, y: by, w: bw, h: bh } = sel;
        const path = new Path2D();
        const W = S.width;
        const x0 = Math.max(0, Math.floor(bx)), y0 = Math.max(0, Math.floor(by));
        const x1 = Math.min(S.width, Math.ceil(bx + bw)), y1 = Math.min(S.height, Math.ceil(by + bh));
        for (let y = y0; y < y1; y++) {
            let runStart = -1;
            for (let x = x0; x <= x1; x++) {
                const on = x < x1 && mask[y * W + x];
                if (on && runStart === -1) runStart = x;
                else if (!on && runStart !== -1) { path.rect(runStart, y, x - runStart, 1); runStart = -1; }
            }
        }
        _maskClipCache = { forSelection: sel, path };
        return path;
    }
    function clampToSelection(ctx) {
        if (!S.selection) return;
        if (S.selection.mask) { ctx.clip(maskClipPath(S.selection)); return; }
        ctx.clip(selectionPath2D());
    }
    function effectiveSize(e) {
        // NUEVO: presión real si el dispositivo la reporta (lápiz óptico) --
        // con mouse, la mayoría de los motores devuelven un 0.5 fijo
        // mientras se mantiene apretado, así que en la práctica queda en
        // el tamaño de base (comportamiento normal de un mouse).
        const p = (e.pointerType === "pen" && e.pressure > 0) ? e.pressure : 1;
        return Math.max(1, S.brush.size * (0.35 + 0.65 * p));
    }
    function stampBrush(ctx, x, y, size, opacity, color, hard) {
        const r = size / 2;
        ctx.save();
        ctx.globalAlpha = opacity;
        if (hard >= 0.97) {
            ctx.fillStyle = color;
            ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.fill();
        } else {
            // Pincel "suave" -- degradé radial del color sólido a
            // transparente, el borde se corta antes o después según
            // "dureza" (0 = muy difuso, 1 = borde neto).
            const grad = ctx.createRadialGradient(x, y, r * hard, x, y, r);
            grad.addColorStop(0, color);
            grad.addColorStop(1, colorWithAlpha(color, 0));
            ctx.fillStyle = grad;
            ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.fill();
        }
        ctx.restore();
    }
    function colorWithAlpha(hex, a) {
        const h = hex.replace("#", "");
        const r = parseInt(h.substring(0, 2), 16), g = parseInt(h.substring(2, 4), 16), b = parseInt(h.substring(4, 6), 16);
        return `rgba(${r},${g},${b},${a})`;
    }
    function hexToRgbArr(hex) {
        const h = hex.replace("#", "");
        return [parseInt(h.substring(0, 2), 16), parseInt(h.substring(2, 4), 16), parseInt(h.substring(4, 6), 16)];
    }

    // ── Relleno (cubo) -- NUEVO, portado de storyboard.js ───────────────
    // Flood fill clásico basado en pila (evita el desborde de una versión
    // recursiva en áreas grandes) con tolerancia de color -- así "relleno
    // sobre un borde con antialiasing" no deja un aro de píxeles sin
    // pintar alrededor.
    // NUEVO: mask, si se pasa, es un Uint8Array w*h (1 = dentro de la
    // selección) -- el relleno nunca se sale de ella, igual que
    // Photoshop/Affinity. Se rasteriza UNA vez por clic (selectionMask()
    // más abajo), no por píxel, así que no pesa nada extra en el bucle.
    function floodFillLayer(ctx, startX, startY, fillHex, mask) {
        const w = ctx.canvas.width, h = ctx.canvas.height;
        startX = Math.round(startX); startY = Math.round(startY);
        if (startX < 0 || startY < 0 || startX >= w || startY >= h) return;
        if (mask && !mask[startY * w + startX]) return; // se clickeó afuera de la selección
        const img = ctx.getImageData(0, 0, w, h);
        const data = img.data;
        const idx = (startY * w + startX) * 4;
        const tR = data[idx], tG = data[idx + 1], tB = data[idx + 2], tA = data[idx + 3];
        const fill = hexToRgbArr(fillHex);
        const tol = 24;
        if (Math.abs(tR - fill[0]) < tol && Math.abs(tG - fill[1]) < tol && Math.abs(tB - fill[2]) < tol && Math.abs(tA - 255) < tol) return;
        const matches = i => Math.abs(data[i] - tR) <= tol && Math.abs(data[i + 1] - tG) <= tol && Math.abs(data[i + 2] - tB) <= tol && Math.abs(data[i + 3] - tA) <= tol;
        const stack = [[startX, startY]];
        const seen = new Uint8Array(w * h);
        while (stack.length) {
            const [x, y] = stack.pop();
            if (x < 0 || x >= w || y < 0 || y >= h) continue;
            const px = y * w + x;
            if (seen[px]) continue;
            if (mask && !mask[px]) continue;
            const i = px * 4;
            if (!matches(i)) continue;
            seen[px] = 1;
            data[i] = fill[0]; data[i + 1] = fill[1]; data[i + 2] = fill[2]; data[i + 3] = 255;
            stack.push([x + 1, y], [x - 1, y], [x, y + 1], [x, y - 1]);
        }
        ctx.putImageData(img, 0, 0);
    }

    // ── Formas (rectángulo/elipse/línea) -- NUEVO, portado de
    // storyboard.js ─────────────────────────────────────────────────────
    // La vista previa mientras se arrastra se dibuja en #dib-marquee (el
    // mismo canvas overlay que ya usaba solo la Selección) -- es
    // transparente y ya está encima del lienzo, no hace falta uno nuevo.
    function drawShapePath(ctx, kind, start, end) {
        ctx.beginPath();
        if (kind === "rect") {
            ctx.rect(Math.min(start.x, end.x), Math.min(start.y, end.y), Math.abs(end.x - start.x), Math.abs(end.y - start.y));
        } else if (kind === "ellipse") {
            const cx = (start.x + end.x) / 2, cy = (start.y + end.y) / 2;
            ctx.ellipse(cx, cy, Math.max(0.1, Math.abs(end.x - start.x) / 2), Math.max(0.1, Math.abs(end.y - start.y) / 2), 0, 0, Math.PI * 2);
        } else {
            ctx.moveTo(start.x, start.y); ctx.lineTo(end.x, end.y);
        }
    }
    function previewShape(pt) {
        marqueeCtx.clearRect(0, 0, S.width, S.height);
        marqueeCtx.save();
        marqueeCtx.strokeStyle = S.brush.color;
        marqueeCtx.lineWidth = 1.5;
        marqueeCtx.setLineDash([4, 3]);
        drawShapePath(marqueeCtx, S.tool, _shapeStart, pt);
        marqueeCtx.stroke();
        marqueeCtx.restore();
    }
    function finalizeShape(pt) {
        const layer = S.layers[S.activeLayer];
        marqueeCtx.clearRect(0, 0, S.width, S.height);
        if (!layer) return;
        // NUEVO (pedido del usuario -- "modo mixto con vector" tipo
        // Affinity): en una capa vectorial la forma NO se rasteriza --
        // queda como un objeto editable (se puede mover/redimensionar/
        // recolorear después con la herramienta "Seleccionar objeto",
        // sin perder calidad ni tener que rehacerla de cero).
        if (layer.type === "vector") {
            const x = Math.min(_shapeStart.x, pt.x), y = Math.min(_shapeStart.y, pt.y);
            const w = Math.abs(pt.x - _shapeStart.x), h = Math.abs(pt.y - _shapeStart.y);
            if (w < 2 && h < 2) return; // clic sin arrastrar -- no crea un objeto de la nada
            layer.objects.push({
                id: "o" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
                kind: S.tool, x, y, w, h, color: S.brush.color, opacity: S.brush.opacity,
                lineWidth: Math.max(2, S.brush.size / 3),
            });
            renderVectorLayer(layer);
            redrawAll();
            return;
        }
        const ctx = layer.canvas.getContext("2d");
        ctx.save();
        clampToSelection(ctx);
        ctx.fillStyle = S.brush.color; ctx.strokeStyle = S.brush.color;
        ctx.lineWidth = Math.max(2, S.brush.size / 3);
        ctx.globalAlpha = S.brush.opacity;
        drawShapePath(ctx, S.tool, _shapeStart, pt);
        if (S.tool === "line") ctx.stroke(); else ctx.fill();
        ctx.restore();
        redrawAll();
    }

    // ── Degradado -- NUEVO (pedido del usuario -- "lo mas profesional
    // posible... Affinity/Photoshop") ───────────────────────────────────
    // Arrastrar define la dirección/alcance -- de S.brush.color (con la
    // opacidad del pincel) a S.gradient.endColor, o a transparente si
    // "fade" está tildado (el preset más común, "de color a nada").
    // Radial usa la distancia arrastrada como radio, centrado en el
    // punto de partida. La vista previa mientras se arrastra usa el
    // mismo canvas overlay que ya usan las formas (#dib-marquee).
    function buildGradient(ctx, start, end) {
        let grad;
        if (S.gradient.type === "radial") {
            const r = Math.max(1, Math.hypot(end.x - start.x, end.y - start.y));
            grad = ctx.createRadialGradient(start.x, start.y, 0, start.x, start.y, r);
        } else {
            grad = ctx.createLinearGradient(start.x, start.y, end.x, end.y);
        }
        grad.addColorStop(0, colorWithAlpha(S.brush.color, S.brush.opacity));
        const endColor = S.gradient.fade ? colorWithAlpha(S.brush.color, 0) : colorWithAlpha(S.gradient.endColor, S.brush.opacity);
        grad.addColorStop(1, endColor);
        return grad;
    }
    function previewGradient(pt) {
        marqueeCtx.clearRect(0, 0, S.width, S.height);
        marqueeCtx.save();
        clampToSelection(marqueeCtx);
        marqueeCtx.fillStyle = buildGradient(marqueeCtx, _gradientStart, pt);
        marqueeCtx.fillRect(0, 0, S.width, S.height);
        marqueeCtx.restore();
    }
    function finalizeGradient(pt) {
        const layer = S.layers[S.activeLayer];
        marqueeCtx.clearRect(0, 0, S.width, S.height);
        if (!layer || layer.type === "vector") return;
        const ctx = layer.canvas.getContext("2d");
        ctx.save();
        clampToSelection(ctx);
        ctx.fillStyle = buildGradient(ctx, _gradientStart, pt);
        ctx.fillRect(0, 0, S.width, S.height);
        ctx.restore();
        redrawAll();
    }

    // ── Mover contenido de la selección -- NUEVO (pedido del usuario --
    // "lo mas profesional posible... Affinity/Photoshop") ────────────────
    // Con la herramienta "Mover" y una selección activa, arrastrar
    // ADENTRO de ella corta+mueve esos píxeles (Ctrl deja el original,
    // mueve una copia) -- mismo criterio que cualquier editor con
    // marquee + Mover. Ver el chequeo en onPointerDown más abajo.
    function beginMoveSelection(layer, mask, pt, duplicate) {
        pushLayerHistory();
        // Mismo recorte exacto a nivel de píxel que copiar/cortar/pegar
        // (extractCutout, ver más abajo) -- comparten la implementación
        // así no pueden divergir en cómo interpretan la selección.
        const cut = extractCutout(layer, mask);
        if (!cut) return;
        const b = { x: cut.maskSel.x, y: cut.maskSel.y, w: cut.w, h: cut.h };
        const cutout = cut.canvas;
        const ctx = layer.canvas.getContext("2d");
        if (!duplicate) {
            // Corta de verdad -- borra esos mismos píxeles de la capa
            // ORIGINAL con el mismo recorte exacto, así el "agujero"
            // tiene la forma real de la selección, no su recuadro.
            ctx.save();
            ctx.clip(maskClipPath(cut.maskSel));
            ctx.clearRect(0, 0, layer.canvas.width, layer.canvas.height);
            ctx.restore();
        }
        _movingSelection = true;
        _moveDragStart = pt;
        _moveCutout = cutout;
        _moveOrigBounds = b;
        _moveMask = mask;
        _moveLayerIdx = S.activeLayer;
        redrawAll();
        previewMoveSelection(pt);
    }
    function previewMoveSelection(pt) {
        const dx = Math.round(pt.x - _moveDragStart.x), dy = Math.round(pt.y - _moveDragStart.y);
        marqueeCtx.clearRect(0, 0, S.width, S.height);
        marqueeCtx.drawImage(_moveCutout, _moveOrigBounds.x + dx, _moveOrigBounds.y + dy);
        marqueeCtx.save();
        marqueeCtx.strokeStyle = "#fff"; marqueeCtx.lineWidth = 1; marqueeCtx.setLineDash([4, 4]);
        marqueeCtx.strokeRect(_moveOrigBounds.x + dx + .5, _moveOrigBounds.y + dy + .5, _moveOrigBounds.w, _moveOrigBounds.h);
        marqueeCtx.strokeStyle = "#000"; marqueeCtx.lineDashOffset = 4;
        marqueeCtx.strokeRect(_moveOrigBounds.x + dx + .5, _moveOrigBounds.y + dy + .5, _moveOrigBounds.w, _moveOrigBounds.h);
        marqueeCtx.restore();
    }
    // Desplaza un mask entero (dx,dy) -- lo que necesita la selección
    // para "viajar con" el contenido que se acaba de mover, preservando
    // agujeros/formas cóncavas exactamente (más simple y correcto que
    // reconstruir un rectángulo nuevo desde el recuadro envolvente).
    // Los píxeles que quedan fuera del lienzo al desplazarse se pierden
    // de la selección, igual que se pierden del propio dibujo.
    function shiftMask(mask, dx, dy) {
        const w = S.width, h = S.height;
        const out = new Uint8Array(w * h);
        for (let y = 0; y < h; y++) {
            const ny = y + dy;
            if (ny < 0 || ny >= h) continue;
            for (let x = 0; x < w; x++) {
                if (!mask[y * w + x]) continue;
                const nx = x + dx;
                if (nx < 0 || nx >= w) continue;
                out[ny * w + nx] = 1;
            }
        }
        return selFromMask(out);
    }

    // ── Copiar/cortar/pegar -- NUEVO (pedido del usuario -- "lo mas
    // profesional posible... Affinity/Photoshop") ────────────────────────
    // Portapapeles INTERNO de la app (no el del sistema operativo -- más
    // simple y confiable dentro de un WebView de Tauri) -- un canvas del
    // tamaño justo del recorte, mismo mecanismo de recorte exacto a
    // nivel de píxel (maskClipPath) que ya usa mover selección.
    let _clipboard = null; // { canvas, w, h } o null
    function extractCutout(layer, mask) {
        const b = maskBounds(mask);
        if (!b) return null;
        const maskSel = { ...b, mask };
        const cutout = document.createElement("canvas");
        cutout.width = Math.max(1, b.w); cutout.height = Math.max(1, b.h);
        const cctx = cutout.getContext("2d");
        cctx.save();
        cctx.translate(-b.x, -b.y);
        cctx.clip(maskClipPath(maskSel));
        cctx.drawImage(layer.canvas, 0, 0);
        cctx.restore();
        return { canvas: cutout, w: b.w, h: b.h, maskSel };
    }
    function copySelection() {
        if (!S.selection) { notify("No hay selección para copiar."); return; }
        const layer = S.layers[S.activeLayer];
        if (!layer || layer.type === "vector") { notify("Copiar es para capas raster -- rasteriza esta capa primero, o elige otra."); return; }
        const mask = rasterizeSelToMask(S.selection);
        const cut = extractCutout(layer, mask);
        if (!cut) return;
        _clipboard = { canvas: cut.canvas, w: cut.w, h: cut.h };
        notify("Copiado.");
    }
    function cutSelection() {
        if (!S.selection) { notify("No hay selección para cortar."); return; }
        const layer = S.layers[S.activeLayer];
        if (!layer || layer.type === "vector") { notify("Cortar es para capas raster -- rasteriza esta capa primero, o elige otra."); return; }
        const mask = rasterizeSelToMask(S.selection);
        const cut = extractCutout(layer, mask);
        if (!cut) return;
        pushLayerHistory();
        const ctx = layer.canvas.getContext("2d");
        ctx.save();
        ctx.clip(maskClipPath(cut.maskSel));
        ctx.clearRect(0, 0, layer.canvas.width, layer.canvas.height);
        ctx.restore();
        _clipboard = { canvas: cut.canvas, w: cut.w, h: cut.h };
        redrawAll(); renderLayers();
        notify("Cortado.");
    }
    // Pega centrado en el lienzo -- simple y predecible (no hay cursor
    // de "dónde pegar" en un lienzo, a diferencia de un cuadro de texto).
    // Deja lo recién pegado SELECCIONADO (con la forma real del recorte,
    // no su recuadro -- pegar un círculo copiado no selecciona sus
    // esquinas transparentes), listo para reposicionarlo con "Mover" sin
    // tener que volver a marcarlo a mano.
    function pasteClipboard() {
        if (!_clipboard) { notify("No hay nada copiado."); return; }
        const layer = S.layers[S.activeLayer];
        if (!layer || !layer.visible) { notify("Elige una capa visible para pegar."); return; }
        if (layer.type === "vector") { notify("Pegar es para capas raster -- rasteriza esta capa primero, o elige otra."); return; }
        pushLayerHistory();
        const x = Math.round((S.width - _clipboard.w) / 2), y = Math.round((S.height - _clipboard.h) / 2);
        const ctx = layer.canvas.getContext("2d");
        ctx.drawImage(_clipboard.canvas, x, y);
        const cctx = _clipboard.canvas.getContext("2d");
        const cdata = cctx.getImageData(0, 0, _clipboard.w, _clipboard.h).data;
        const mask = new Uint8Array(S.width * S.height);
        for (let ry = 0; ry < _clipboard.h; ry++) {
            const gy = y + ry;
            if (gy < 0 || gy >= S.height) continue;
            for (let rx = 0; rx < _clipboard.w; rx++) {
                const gx = x + rx;
                if (gx < 0 || gx >= S.width) continue;
                if (cdata[(ry * _clipboard.w + rx) * 4 + 3] > 0) mask[gy * S.width + gx] = 1;
            }
        }
        S.selection = selFromMask(mask);
        deselectObject();
        redrawAll(); renderLayers();
        notify("Pegado.");
    }

    // ── Texto -- NUEVO (pedido del usuario -- "lo mas profesional
    // posible... Affinity/Photoshop... y demas"): a diferencia de las
    // otras herramientas, escribir texto no es un gesto de arrastre --
    // hace falta un cuadro de edición de verdad (con cursor, selección,
    // pegar, etc.) que el navegador ya sabe hacer solo. Se usa un
    // <textarea> flotante DENTRO de #dib-canvas-inner (el mismo padre
    // que ya tiene el transform CSS de zoom/paneo) -- posicionarlo con
    // coordenadas de LIENZO en vez de pantalla hace que el zoom/paneo lo
    // mueva/escale solo, gratis, sin cuentas manuales de conversión. En
    // una capa raster el texto se estampa una sola vez (como rect/
    // ellipse/línea); en una vectorial queda como objeto `kind:"text"`
    // editable después (doble clic con "Seleccionar objeto" -- ver el
    // listener de dblclick en wire()).
    let _textEdit = null; // { el, layerIdx, objId (null si es nuevo), fontSize, color, x, y }
    let _textMeasureCtx = null;
    function measureTextBounds(lines, fontSize) {
        if (!_textMeasureCtx) _textMeasureCtx = document.createElement("canvas").getContext("2d");
        _textMeasureCtx.font = `${fontSize}px sans-serif`;
        const lineHeight = fontSize * 1.2;
        let w = 0;
        lines.forEach(l => { w = Math.max(w, _textMeasureCtx.measureText(l || " ").width); });
        return { w: Math.max(4, w), h: Math.max(4, lines.length * lineHeight) };
    }
    function autosizeTextEdit(ta) {
        ta.style.height = "auto"; ta.style.width = "auto";
        ta.style.height = ta.scrollHeight + "px";
        ta.style.width = Math.max(40, ta.scrollWidth) + "px";
    }
    // pt = punto de lienzo donde empieza el texto NUEVO; para reabrir uno
    // YA existente (doble clic) se pasa existingObj y pt no se usa.
    function beginTextEdit(pt, existingObj) {
        if (_textEdit) commitTextEdit(false); // confirma lo anterior antes de abrir uno nuevo -- nunca dos a la vez
        const layer = S.layers[S.activeLayer];
        if (!layer || !layer.visible) return;
        if (existingObj && layer.type !== "vector") return;
        const fontSize = existingObj ? existingObj.fontSize : Math.max(10, Math.round(S.brush.size * 1.8));
        const color = existingObj ? existingObj.color : S.brush.color;
        const x = existingObj ? existingObj.x : pt.x;
        const y = existingObj ? existingObj.y : pt.y;
        const wrap = document.getElementById("dib-canvas-inner");
        if (!wrap) return;
        const ta = document.createElement("textarea");
        ta.className = "dib-text-edit";
        ta.value = existingObj ? existingObj.text : "";
        ta.spellcheck = false;
        ta.style.left = x + "px";
        ta.style.top = y + "px";
        ta.style.fontSize = fontSize + "px";
        ta.style.color = color;
        wrap.appendChild(ta);
        _textEdit = { el: ta, layerIdx: S.activeLayer, objId: existingObj ? existingObj.id : null, fontSize, color, x, y };
        autosizeTextEdit(ta);
        // FIX (encontrado en pruebas -- el cuadro se cerraba solo apenas
        // aparecía): el clic que llega hasta aquí viene de un pointerdown
        // con displayCanvas.setPointerCapture() ya activo (ver el
        // principio de onPointerDown, es así para CUALQUIER herramienta).
        // Eso hace que el mouseup/click de ESE MISMO clic se retargetee
        // al canvas -- no foco-able -- así que la acción por defecto del
        // navegador para ese clic termina sacándole el foco a este
        // textarea apenas se lo dimos con foco() síncrono (perdía contra
        // el propio manejo nativo del clic que todavía no terminó).
        // Difiriendo el foco() a la próxima vuelta del loop de eventos
        // corre DESPUÉS de que el navegador ya terminó de procesar ese
        // clic -- ahí sí se queda.
        setTimeout(() => { ta.focus(); if (existingObj) ta.select(); }, 0);
        ta.oninput = () => autosizeTextEdit(ta);
        // NUEVO: el listener global de atajos (wire()) ya ignora los
        // eventos con foco en un <textarea> -- alcanza con Escape aquí,
        // que ese listener global nunca llega a ver.
        ta.addEventListener("keydown", e => { if (e.key === "Escape") { e.preventDefault(); commitTextEdit(true); } });
        ta.addEventListener("blur", () => commitTextEdit(false));
    }
    // cancel=true descarta sin tocar el documento (Escape); false confirma
    // -- crea/actualiza el objeto (vectorial) o estampa los píxeles
    // (raster). Texto vacío no crea nada (mismo criterio que "clic sin
    // arrastrar" en las formas), y editar uno existente a vacío tampoco
    // lo borra solo -- mejor pedir "Eliminar objeto" a propósito que
    // perder texto por error.
    function commitTextEdit(cancel) {
        if (!_textEdit) return;
        const editing = _textEdit;
        _textEdit = null;
        const text = editing.el.value;
        // FIX (encontrado en pruebas): sacar el <textarea> con un
        // reemplazo de innerHTML más arriba en el árbol (p.ej. render()
        // al refrescar el dock por otra razón) YA dispara su blur solo --
        // eso llama a esta misma función de nuevo, que intentaría
        // sacarlo una SEGUNDA vez de un padre del que ya no cuelga
        // (NotFoundError). parentNode de por medio lo hace un no-op
        // seguro en vez de reventar.
        if (editing.el.parentNode) editing.el.remove();
        if (cancel) return;
        if (!text.trim()) return;
        const layer = S.layers[editing.layerIdx];
        if (!layer) return;
        const lines = text.split("\n");
        const fontSize = editing.fontSize;
        const bounds = measureTextBounds(lines, fontSize);
        if (layer.type === "vector") {
            pushVectorHistory(editing.layerIdx);
            if (editing.objId) {
                const obj = layer.objects.find(o => o.id === editing.objId);
                if (obj) { obj.text = text; obj.w = bounds.w; obj.h = bounds.h; }
            } else {
                layer.objects.push({
                    id: "o" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
                    kind: "text", x: editing.x, y: editing.y, w: bounds.w, h: bounds.h,
                    text, color: editing.color, fontSize, opacity: S.brush.opacity,
                });
            }
            renderVectorLayer(layer);
            redrawAll(); renderLayers();
        } else {
            pushLayerHistory();
            const ctx = layer.canvas.getContext("2d");
            ctx.save();
            clampToSelection(ctx);
            ctx.globalAlpha = S.brush.opacity;
            ctx.fillStyle = editing.color;
            ctx.font = `${fontSize}px sans-serif`;
            ctx.textBaseline = "top";
            const lineHeight = fontSize * 1.2;
            lines.forEach((line, i) => ctx.fillText(line, editing.x, editing.y + i * lineHeight));
            ctx.restore();
            redrawAll();
        }
    }

    let _drawing = false, _lastPt = null, _panning = false, _panStart = null, _selecting = false, _selStart = null;
    let _lassoing = false, _lassoPoints = null;
    // NUEVO (sumar/restar selección -- pedido del usuario "lo mas
    // profesional posible"): Shift+clic suma, Ctrl+clic resta -- Alt ya
    // significaba "tomar color" para CUALQUIER herramienta (ver el
    // primer chequeo de onPointerDown), así que no podía reusarse aquí
    // sin romper eso. _selModifier/_selBaseMask se capturan al EMPEZAR
    // el gesto (select/lasso/varita) y se consumen en combineSelection()
    // al terminarlo -- select y lasso terminan el gesto en pointerup, la
    // varita en el mismo pointerdown (un solo clic, no hay arrastre).
    let _selModifier = null, _selBaseMask = null;
    let _shaping = false, _shapeStart = null;
    let _gradienting = false, _gradientStart = null;
    // NUEVO (herramienta "Mover" + selección activa): mismo trío que el
    // resto de los gestos de arrastre, más el "recorte" flotante y el
    // recuadro envolvente/mask originales (ver beginMoveSelection).
    let _movingSelection = false, _moveDragStart = null, _moveCutout = null, _moveOrigBounds = null, _moveMask = null, _moveLayerIdx = null;
    // NUEVO (herramienta "Seleccionar objeto" -- capas vectoriales):
    // _selectedObjectId sobrevive entre eventos (para mostrar los
    // manijas mientras no se esté arrastrando); _objDragging/DragMode/
    // DragStart solo existen durante un arrastre activo.
    let _selectedObjectId = null;
    let _objDragging = false, _objDragMode = null, _objDragStart = null;
    // NUEVO (herramienta "Recortar"): mismo trío que _objDragging de
    // arriba, pero para el recuadro de recorte (_cropRect vive junto al
    // resto de sus funciones, ver drawCropOverlay más arriba).
    let _cropping = false, _cropDragMode = null, _cropDragStart = null, _cropStart = null;
    // NUEVO: mantenidas en cada pointermove global (dibuje o no) -- las
    // usa el redimensionado de pincel con F (empieza donde esté el mouse
    // en ESE momento, sin esperar a que se mueva primero) y el paneo con
    // barra espaciadora.
    let _spaceHeld = false;
    let _lastClientX = 0, _lastClientY = 0;
    function onPointerDown(e) {
        // NUEVO: si se está redimensionando el pincel con F sostenido,
        // cualquier clic lo confirma (izquierdo) o lo cancela (derecho)
        // en vez de dibujar -- ver beginBrushResize más abajo.
        if (_resizingBrush) { e.preventDefault(); endBrushResize(e.button !== 2); return; }
        // FIX (bug reportado -- "le falta el clic en la rueda del mouse
        // para moverse"): este freno cortaba la función ANTES de llegar
        // al chequeo de e.buttons===4 de aquí abajo para cualquier botón
        // que no fuera el izquierdo -- el botón central (e.button === 1)
        // nunca llegaba a panear salvo que la herramienta ya fuera
        // "Mover". Ahora btn central pasa el freno sea cual sea la
        // herramienta activa, igual que el resto de los editores de
        // dibujo.
        if (e.button !== 0 && e.button !== 1 && S.tool !== "move") return;
        displayCanvas.setPointerCapture(e.pointerId);
        const pt = canvasPointFromEvent(e);

        // NUEVO (pedido del usuario -- "lo mas profesional posible...
        // Affinity/Photoshop"): con la herramienta "Mover" Y una
        // selección activa, un clic ADENTRO de ella corta+mueve el
        // contenido de la capa en vez de panear el lienzo -- mismo
        // criterio que cualquier editor con marquee + Mover. Clic AFUERA
        // de la selección (o sin selección, o en una capa vectorial)
        // sigue paneando como siempre. Ctrl deja el original intacto
        // (mueve una COPIA, no lo corta) -- Alt ya significaba "tomar
        // color" así que no podía reusarse aquí (mismo motivo que
        // Shift/Ctrl para sumar/restar selección más abajo).
        if (S.tool === "move" && e.button === 0 && !_spaceHeld && S.selection) {
            const layer = S.layers[S.activeLayer];
            if (layer && layer.visible && layer.type !== "vector") {
                const mx = Math.round(pt.x), my = Math.round(pt.y);
                if (mx >= 0 && mx < S.width && my >= 0 && my < S.height) {
                    const mask = rasterizeSelToMask(S.selection);
                    if (mask[my * S.width + mx]) {
                        beginMoveSelection(layer, mask, pt, e.ctrlKey);
                        return;
                    }
                }
            }
        }
        if (S.tool === "move" || e.button === 1 || e.buttons === 4 /* botón central */ || _spaceHeld) {
            _panning = true; _panStart = { x: e.clientX, y: e.clientY, panX: S.panX, panY: S.panY };
            updateCanvasCursor();
            return;
        }
        // NUEVO (atajo -- "los atajos de teclado... que ya tiene el de
        // storyboard"): Alt+clic muestrea color sin soltar la
        // herramienta actual, igual que el gotero-por-Alt de storyboard
        // -- no hace falta cambiar a la herramienta de gotero solo para
        // tomar una referencia de color.
        if (e.altKey) { pickColorAt(pt.x, pt.y); return; }
        if (S.tool === "eyedropper") {
            pickColorAt(pt.x, pt.y);
            return;
        }
        if (S.tool === "select") {
            _selecting = true; _selStart = pt;
            _selModifier = e.shiftKey ? "add" : (e.ctrlKey ? "subtract" : null);
            _selBaseMask = _selModifier ? rasterizeSelToMask(S.selection) : null;
            S.selection = { x: pt.x, y: pt.y, w: 0, h: 0 };
            drawMarquee();
            return;
        }
        // NUEVO (pedido del usuario -- "lo mas profesional posible...
        // Affinity/Photoshop"): lazo -- selección de forma libre,
        // portado del mismo concepto que ya usa storyboard.js (ahí es
        // "recortar", aquí selecciona para limitar dónde pinta el
        // pincel/balde/ajustes, igual que la selección rectangular).
        if (S.tool === "lasso") {
            _lassoing = true; _lassoPoints = [[pt.x, pt.y]];
            _selModifier = e.shiftKey ? "add" : (e.ctrlKey ? "subtract" : null);
            _selBaseMask = _selModifier ? rasterizeSelToMask(S.selection) : null;
            if (!_selModifier) S.selection = null;
            return;
        }
        // NUEVO (pedido del usuario -- "lo mas profesional posible...
        // Affinity/Photoshop"): Varita mágica -- selecciona la región
        // contigua del mismo color, con la MISMA tolerancia que ya usa
        // el balde (mismo criterio de "qué cuenta como parecido").
        // Shift/Ctrl suman/restan a lo que ya había, igual que
        // Selección/Lazo. Un solo clic, sin arrastre -- se resuelve aquí
        // mismo, no hace falta nada en pointermove/pointerup.
        if (S.tool === "wand") {
            const layer = S.layers[S.activeLayer];
            if (!layer || !layer.visible) return;
            if (layer.type === "vector") { notify("La varita mágica es para capas raster -- rasteriza esta capa primero, o elige otra."); return; }
            const result = computeWandMask(layer.canvas.getContext("2d"), pt.x, pt.y, 24);
            if (!result) return; // clic afuera del lienzo
            const modifier = e.shiftKey ? "add" : (e.ctrlKey ? "subtract" : null);
            const baseMask = modifier ? rasterizeSelToMask(S.selection) : null;
            S.selection = combineSelection({ ...result.bounds, mask: result.mask }, modifier, baseMask);
            drawMarquee();
            return;
        }
        // NUEVO (pedido del usuario -- "lo mas profesional posible...
        // Affinity/Photoshop"): Recortar -- clic en una manija del
        // recuadro YA marcado redimensiona; clic adentro lo mueve; clic
        // afuera empieza uno nuevo desde cero (mismo orden de prioridad
        // que la herramienta "Seleccionar objeto").
        if (S.tool === "crop") {
            if (_cropRect) {
                const handle = hitTestCropHandle(_cropRect, pt);
                if (handle) { _cropping = true; _cropDragMode = handle; _cropDragStart = { pt, rect: { ..._cropRect } }; return; }
                if (pt.x >= _cropRect.x && pt.x <= _cropRect.x + _cropRect.w && pt.y >= _cropRect.y && pt.y <= _cropRect.y + _cropRect.h) {
                    _cropping = true; _cropDragMode = "move"; _cropDragStart = { pt, rect: { ..._cropRect } };
                    return;
                }
            }
            _cropping = true; _cropDragMode = "new"; _cropStart = pt;
            _cropRect = { x: pt.x, y: pt.y, w: 0, h: 0 };
            drawCropOverlay();
            return;
        }
        // NUEVO (pedido del usuario -- "lo mas profesional posible...
        // Affinity/Photoshop"): Texto -- clic abre el cuadro flotante de
        // edición ahí mismo (ver beginTextEdit); no hay nada que hacer en
        // pointermove/pointerup para esta herramienta, todo el gesto es
        // un solo clic.
        if (S.tool === "text") {
            beginTextEdit(pt);
            return;
        }
        // NUEVO (herramienta "Seleccionar objeto" -- capas vectoriales,
        // pedido del usuario -- "modo mixto con vector" tipo Affinity):
        // clic en una manija del objeto YA seleccionado = redimensionar;
        // clic dentro de OTRO objeto = seleccionarlo (y de una empezar a
        // moverlo, como en cualquier editor de verdad -- no hace falta
        // un clic aparte solo para elegirlo); clic en vacío = deseleccionar.
        if (S.tool === "object") {
            const layer = S.layers[S.activeLayer];
            if (!layer || layer.type !== "vector") { notify("Elige una capa vectorial para seleccionar objetos -- ver el botón de \"+ vector\" en Capas."); return; }
            const selObj = _selectedObjectId && layer.objects.find(o => o.id === _selectedObjectId);
            const handle = selObj ? hitTestHandle(selObj, pt) : null;
            if (selObj && handle) {
                pushVectorHistory(S.activeLayer);
                _objDragging = true; _objDragMode = handle; _objDragStart = { pt, obj: { ...selObj } };
                return;
            }
            const hit = hitTestObject(layer, pt);
            if (hit) {
                pushVectorHistory(S.activeLayer);
                _selectedObjectId = hit.id;
                _objDragging = true; _objDragMode = "move"; _objDragStart = { pt, obj: { ...hit } };
                renderObjectPanel(); refreshOverlay();
                return;
            }
            deselectObject();
            return;
        }
        // NUEVO: relleno (cubo) -- portado de storyboard.js.
        if (S.tool === "bucket") {
            const layer = S.layers[S.activeLayer];
            if (!layer || !layer.visible) return;
            if (layer.type === "vector") { notify("El balde es para capas raster -- rasteriza esta capa primero, o pinta en otra."); return; }
            pushLayerHistory();
            floodFillLayer(layer.canvas.getContext("2d"), pt.x, pt.y, S.brush.color, selectionMask());
            redrawAll();
            return;
        }
        // NUEVO: formas rellenas (rectángulo/elipse/línea) -- portado de
        // storyboard.js. Se confirman en onPointerUp (finalizeShape),
        // con vista previa en el canvas overlay mientras se arrastra.
        // Funciona en las dos clases de capa (ver finalizeShape) -- en
        // una raster se rasteriza como siempre, en una vectorial queda
        // como objeto editable.
        if (SHAPE_TOOLS.includes(S.tool)) {
            const layer = S.layers[S.activeLayer];
            if (!layer || !layer.visible) return;
            _shaping = true; _shapeStart = pt;
            return;
        }
        // NUEVO (pedido del usuario -- "lo mas profesional posible...
        // Affinity/Photoshop"): Degradado -- arrastrar define dirección
        // (lineal) o radio (radial), con vista previa en vivo en el
        // mismo overlay que ya usan las formas. Solo capas raster --
        // rellenar un degradado como "objeto vectorial" no encajaría con
        // el resto de los objetos (rect/ellipse/línea/texto), que son
        // todos formas con un color sólido.
        if (S.tool === "gradient") {
            const layer = S.layers[S.activeLayer];
            if (!layer || !layer.visible) return;
            if (layer.type === "vector") { notify("El degradado es para capas raster -- rasteriza esta capa primero, o pinta en otra."); return; }
            _gradienting = true; _gradientStart = pt;
            return;
        }
        // brush / eraser
        const layer = S.layers[S.activeLayer];
        if (!layer || !layer.visible) return;
        if (layer.type === "vector") { notify("El pincel/goma son para capas raster -- rasteriza esta capa primero, o pinta en otra."); return; }
        pushLayerHistory();
        _drawing = true; _lastPt = pt;
        const ctx = layer.canvas.getContext("2d");
        const size0 = effectiveSize(e);
        ctx.save();
        clampToSelection(ctx);
        ctx.globalCompositeOperation = S.tool === "eraser" ? "destination-out" : "source-over";
        stampBrush(ctx, pt.x, pt.y, size0, S.tool === "eraser" ? 1 : S.brush.opacity, S.brush.color, S.brush.hardness);
        ctx.restore();
        redrawAll(dirtyRectFor(pt.x, pt.y, pt.x, pt.y, size0 / 2));
    }
    function onPointerMove(e) {
        if (_panning && _panStart) {
            S.panX = _panStart.panX + (e.clientX - _panStart.x);
            S.panY = _panStart.panY + (e.clientY - _panStart.y);
            applyTransform();
            return;
        }
        if (_shaping && _shapeStart) {
            previewShape(canvasPointFromEvent(e));
            return;
        }
        if (_gradienting && _gradientStart) {
            previewGradient(canvasPointFromEvent(e));
            return;
        }
        if (_movingSelection && _moveDragStart) {
            previewMoveSelection(canvasPointFromEvent(e));
            return;
        }
        const pt = canvasPointFromEvent(e);
        if (_cropping) {
            if (_cropDragMode === "new" && _cropStart) {
                _cropRect = { x: Math.min(_cropStart.x, pt.x), y: Math.min(_cropStart.y, pt.y), w: Math.abs(pt.x - _cropStart.x), h: Math.abs(pt.y - _cropStart.y) };
            } else if (_cropDragMode === "move" && _cropDragStart) {
                _cropRect = { ..._cropDragStart.rect, x: _cropDragStart.rect.x + (pt.x - _cropDragStart.pt.x), y: _cropDragStart.rect.y + (pt.y - _cropDragStart.pt.y) };
            } else if (_cropDragStart) {
                applyCropHandleDrag(_cropRect, _cropDragStart.rect, _cropDragMode, pt);
            }
            drawCropOverlay();
            renderCropPanel();
            return;
        }
        if (_objDragging && _objDragStart) {
            const layer = S.layers[S.activeLayer];
            const obj = layer && layer.objects && layer.objects.find(o => o.id === _selectedObjectId);
            if (obj) {
                if (_objDragMode === "move") {
                    obj.x = _objDragStart.obj.x + (pt.x - _objDragStart.pt.x);
                    obj.y = _objDragStart.obj.y + (pt.y - _objDragStart.pt.y);
                } else if (obj.kind === "text") {
                    // NUEVO (herramienta "Texto"): una manija de un objeto
                    // de texto no estira el recuadro como una forma
                    // cualquiera -- cambia el TAMAÑO DE FUENTE (según qué
                    // tan lejos del borde superior original se arrastró) y
                    // el recuadro se vuelve a medir desde ahí, siempre
                    // anclado a la esquina superior-izquierda ORIGINAL, así
                    // nunca "salta" de lugar mientras se arrastra.
                    const origB = objectBounds(_objDragStart.obj);
                    const newH = Math.max(10, Math.abs(pt.y - origB.y));
                    const lines = (obj.text || "").split("\n");
                    const fontSize = Math.max(6, newH / (lines.length * 1.2));
                    const mb = measureTextBounds(lines, fontSize);
                    obj.fontSize = fontSize;
                    obj.x = origB.x; obj.y = origB.y;
                    obj.w = mb.w; obj.h = mb.h;
                } else {
                    applyHandleDrag(obj, _objDragStart.obj, _objDragMode, pt);
                }
                renderVectorLayer(layer);
                redrawAll();
            }
            return;
        }
        if (_selecting && _selStart) {
            S.selection = { x: Math.min(_selStart.x, pt.x), y: Math.min(_selStart.y, pt.y), w: Math.abs(pt.x - _selStart.x), h: Math.abs(pt.y - _selStart.y) };
            drawMarquee();
            return;
        }
        if (_lassoing && _lassoPoints) {
            _lassoPoints.push([pt.x, pt.y]);
            // Vista previa en vivo -- dibuja el trazo punteado directo
            // (no via S.selection/drawMarquee, que esperan un polígono ya
            // CERRADO) mientras se sigue arrastrando.
            marqueeCtx.clearRect(0, 0, S.width, S.height);
            marqueeCtx.save();
            marqueeCtx.strokeStyle = "#fff"; marqueeCtx.lineWidth = 1; marqueeCtx.setLineDash([4, 4]);
            marqueeCtx.beginPath();
            marqueeCtx.moveTo(_lassoPoints[0][0], _lassoPoints[0][1]);
            for (let i = 1; i < _lassoPoints.length; i++) marqueeCtx.lineTo(_lassoPoints[i][0], _lassoPoints[i][1]);
            marqueeCtx.stroke();
            marqueeCtx.restore();
            return;
        }
        if (!_drawing || !_lastPt) return;
        const layer = S.layers[S.activeLayer];
        if (!layer) return;
        const ctx = layer.canvas.getContext("2d");
        ctx.save();
        clampToSelection(ctx);
        ctx.globalCompositeOperation = S.tool === "eraser" ? "destination-out" : "source-over";
        // NUEVO (optimización -- "le falta optimizacion", mismo criterio
        // que storyboard.js): getCoalescedEvents() devuelve TODAS las
        // muestras reales que el sistema operativo reportó entre este
        // pointermove y el anterior -- el mouse puede reportar a más Hz
        // que los que llegan a "pointermove" si el hilo de UI está
        // ocupado pintando el frame previo. Sin esto, un trazo rápido
        // pierde precisión (interpola solo entre 2 puntos muy separados
        // en vez de seguir el camino real que hizo el mouse).
        const events = (e.getCoalescedEvents && e.getCoalescedEvents()) || [e];
        // Acumula el rectángulo sucio de TODO el segmento cubierto por
        // este evento (puede traer varias muestras coalescidas) -- un
        // solo redrawAll acotado al final, no uno por muestra.
        let dirty = null;
        events.forEach(e2 => {
            const p2 = canvasPointFromEvent(e2);
            const size = effectiveSize(e2);
            const opacity = S.tool === "eraser" ? 1 : S.brush.opacity;
            // Interpola entre el último punto y este -- si no, a velocidad
            // alta el trazo queda "punteado" con huecos en vez de una
            // línea continua.
            const dx = p2.x - _lastPt.x, dy = p2.y - _lastPt.y;
            const dist = Math.hypot(dx, dy);
            const step = Math.max(1, size * 0.2);
            const steps = Math.max(1, Math.floor(dist / step));
            for (let i = 1; i <= steps; i++) {
                const t = i / steps;
                stampBrush(ctx, _lastPt.x + dx * t, _lastPt.y + dy * t, size, opacity, S.brush.color, S.brush.hardness);
            }
            dirty = mergeDirty(dirty, dirtyRectFor(_lastPt.x, _lastPt.y, p2.x, p2.y, size / 2));
            _lastPt = p2;
        });
        ctx.restore();
        redrawAll(dirty);
    }
    // NUEVO: rectángulo (en coordenadas de lienzo) que cubre un segmento
    // de trazo entre dos puntos, con el radio del pincel de margen a cada
    // lado (+2px de colchón por el suavizado del borde del arco/degradé)
    // -- lo que redrawAll necesita para acotar la recomposición al área
    // que en verdad cambió.
    function dirtyRectFor(x0, y0, x1, y1, r) {
        const pad = r + 2;
        const minX = Math.min(x0, x1) - pad, minY = Math.min(y0, y1) - pad;
        const maxX = Math.max(x0, x1) + pad, maxY = Math.max(y0, y1) + pad;
        return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
    }
    function mergeDirty(a, b) {
        if (!a) return b;
        if (!b) return a;
        const minX = Math.min(a.x, b.x), minY = Math.min(a.y, b.y);
        const maxX = Math.max(a.x + a.w, b.x + b.w), maxY = Math.max(a.y + a.h, b.y + b.h);
        return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
    }
    function onPointerUp(e) {
        _drawing = false; _lastPt = null;
        if (_panning) { _panning = false; _panStart = null; updateCanvasCursor(); }
        if (_cropping) {
            _cropping = false; _cropDragMode = null; _cropDragStart = null; _cropStart = null;
            if (_cropRect) {
                // Clic sin arrastrar (recuadro casi nulo) -- ninguna
                // marca todavía, mismo criterio que la selección
                // rectangular. Clampeado a los bordes del lienzo recién
                // AQUÍ (no en cada frame) para poder arrastrar libremente
                // durante el gesto sin que se trabe contra el borde.
                let x = Math.max(0, _cropRect.x), y = Math.max(0, _cropRect.y);
                let w = Math.min(_cropRect.w, S.width - x), h = Math.min(_cropRect.h, S.height - y);
                _cropRect = (w >= 2 && h >= 2) ? { x, y, w, h } : null;
            }
            renderCropPanel();
            drawCropOverlay();
        }
        if (_selecting) {
            _selecting = false;
            if (S.selection && (S.selection.w < 2 || S.selection.h < 2)) {
                // clic sin arrastrar -- sin modificador deselecciona (como
                // siempre); CON Shift/Ctrl no debería borrar lo que ya
                // había, así que se restaura tal cual estaba.
                S.selection = _selModifier ? selFromMask(_selBaseMask) : null;
            } else if (_selModifier) {
                S.selection = combineSelection(S.selection, _selModifier, _selBaseMask);
            }
            _selModifier = null; _selBaseMask = null;
            drawMarquee();
        }
        if (_shaping && _shapeStart) {
            _shaping = false;
            // El historial se guarda AQUÍ (al soltar, con la capa todavía
            // intacta) y no en cada frame de vista previa -- finalizeShape
            // es la única llamada que de verdad la modifica. Vectorial vs
            // raster usan cada una su propio tipo de historial (objetos
            // vs píxeles), igual que el resto del motor.
            const layer0 = S.layers[S.activeLayer];
            if (layer0 && layer0.type === "vector") pushVectorHistory(S.activeLayer); else pushLayerHistory();
            finalizeShape(e && e.clientX !== undefined ? canvasPointFromEvent(e) : _shapeStart);
            _shapeStart = null;
        }
        if (_gradienting && _gradientStart) {
            _gradienting = false;
            const pt = e && e.clientX !== undefined ? canvasPointFromEvent(e) : _gradientStart;
            // Clic sin arrastrar (o arrastre casi nulo) -- un degradado
            // de largo/radio cero no tiene sentido, mismo criterio que
            // "clic sin arrastrar" en selección/formas: no hace nada.
            if (Math.hypot(pt.x - _gradientStart.x, pt.y - _gradientStart.y) >= 2) {
                pushLayerHistory();
                finalizeGradient(pt);
            } else {
                marqueeCtx.clearRect(0, 0, S.width, S.height);
            }
            _gradientStart = null;
        }
        if (_movingSelection && _moveDragStart) {
            _movingSelection = false;
            const pt = e && e.clientX !== undefined ? canvasPointFromEvent(e) : _moveDragStart;
            const dx = Math.round(pt.x - _moveDragStart.x), dy = Math.round(pt.y - _moveDragStart.y);
            const layer = S.layers[_moveLayerIdx];
            marqueeCtx.clearRect(0, 0, S.width, S.height);
            if (layer) {
                const ctx = layer.canvas.getContext("2d");
                ctx.drawImage(_moveCutout, _moveOrigBounds.x + dx, _moveOrigBounds.y + dy);
                // La selección viaja CON el contenido -- desplaza el
                // mask entero (preserva agujeros/formas cóncavas exacto,
                // más simple y correcto que reconstruir un rectángulo
                // nuevo desde el recuadro envolvente).
                S.selection = shiftMask(_moveMask, dx, dy);
            }
            _moveDragStart = null; _moveCutout = null; _moveOrigBounds = null; _moveMask = null; _moveLayerIdx = null;
            redrawAll(); renderLayers();
        }
        if (_lassoing) {
            _lassoing = false;
            // Menos de 3 puntos (clic sin arrastrar) -- no hay área que
            // cerrar, mismo criterio que un clic sin arrastrar con la
            // selección rectangular (deselecciona, salvo con Shift/Ctrl,
            // que restaura la selección de base sin tocarla).
            const newSel = (_lassoPoints && _lassoPoints.length > 2) ? boundsFromPath(_lassoPoints) : null;
            S.selection = _selModifier
                ? (newSel ? combineSelection(newSel, _selModifier, _selBaseMask) : selFromMask(_selBaseMask))
                : newSel;
            _selModifier = null; _selBaseMask = null;
            _lassoPoints = null;
            drawMarquee();
        }
        if (_objDragging) {
            _objDragging = false; _objDragMode = null; _objDragStart = null;
            renderLayers(); // refresca la miniatura de la capa vectorial
        }
    }
    // Recuadro envolvente de un polígono -- lo que S.selection.x/y/w/h
    // necesitan para que todo lo que YA asume "selección = un rectángulo
    // + opcionalmente un path más preciso adentro" (ajustes, relleno,
    // exportado de la selección) siga funcionando sin cambios.
    function boundsFromPath(points) {
        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
        points.forEach(([x, y]) => { minX = Math.min(minX, x); minY = Math.min(minY, y); maxX = Math.max(maxX, x); maxY = Math.max(maxY, y); });
        return { x: minX, y: minY, w: maxX - minX, h: maxY - minY, path: points };
    }
    // NUEVO: rasteriza CUALQUIER descriptor de selección (rectángulo,
    // lazo, o ya con `mask` -- varita mágica/combinada) a un Uint8Array
    // de w*h -- lo usa el relleno (cubo), los ajustes de imagen, y el
    // recorte de pincel/goma/formas para no salirse de la selección.
    // null si no hay selección (sin límites, como antes). Si `sel` ya
    // trae `mask` (varita mágica o el resultado de sumar/restar) se
    // devuelve tal cual -- ya es la fuente de verdad, nada que rasterizar.
    let _maskCanvas = null;
    function rasterizeSelToMask(sel) {
        if (!sel) return null;
        if (sel.mask) return sel.mask;
        if (!_maskCanvas) _maskCanvas = document.createElement("canvas");
        _maskCanvas.width = S.width; _maskCanvas.height = S.height;
        const mctx = _maskCanvas.getContext("2d");
        mctx.clearRect(0, 0, S.width, S.height);
        mctx.fillStyle = "#fff";
        mctx.fill(selectionPath2D(sel));
        const data = mctx.getImageData(0, 0, S.width, S.height).data;
        const mask = new Uint8Array(S.width * S.height);
        for (let i = 0, px = 0; i < data.length; i += 4, px++) mask[px] = data[i + 3] > 0 ? 1 : 0;
        return mask;
    }
    function selectionMask() { return rasterizeSelToMask(S.selection); }
    // ── Varita mágica + sumar/restar selección -- NUEVO (pedido del
    // usuario -- "lo mas profesional posible... Affinity/Photoshop") ────
    // Mismo algoritmo de relleno por pila que floodFillLayer (evita el
    // desborde de una versión recursiva), pero en vez de PINTAR píxeles
    // arma un mask booleano -- la selección resultante, como cualquier
    // otra, respeta el recuadro/mask/lazo que hubiera antes al combinar
    // con Shift (sumar) o Alt (restar).
    function computeWandMask(ctx, startX, startY, tolerance) {
        const w = ctx.canvas.width, h = ctx.canvas.height;
        startX = Math.round(startX); startY = Math.round(startY);
        if (startX < 0 || startY < 0 || startX >= w || startY >= h) return null;
        const data = ctx.getImageData(0, 0, w, h).data;
        const idx = (startY * w + startX) * 4;
        const tR = data[idx], tG = data[idx + 1], tB = data[idx + 2], tA = data[idx + 3];
        const matches = i => Math.abs(data[i] - tR) <= tolerance && Math.abs(data[i + 1] - tG) <= tolerance && Math.abs(data[i + 2] - tB) <= tolerance && Math.abs(data[i + 3] - tA) <= tolerance;
        const mask = new Uint8Array(w * h);
        const stack = [[startX, startY]];
        let minX = startX, minY = startY, maxX = startX, maxY = startY;
        while (stack.length) {
            const [x, y] = stack.pop();
            if (x < 0 || x >= w || y < 0 || y >= h) continue;
            const px = y * w + x;
            if (mask[px]) continue;
            const i = px * 4;
            if (!matches(i)) continue;
            mask[px] = 1;
            if (x < minX) minX = x; if (x > maxX) maxX = x; if (y < minY) minY = y; if (y > maxY) maxY = y;
            stack.push([x + 1, y], [x - 1, y], [x, y + 1], [x, y - 1]);
        }
        return { mask, bounds: { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 } };
    }
    // NUEVO: combina dos masks (unión/diferencia) -- lo que Shift/Alt
    // necesitan para sumar/restar una selección nueva a la que ya había,
    // sea cual sea el tipo de cada una (rectángulo/lazo/varita/otra
    // combinación -- rasterizeSelToMask ya las normaliza a esto).
    function unionMasks(a, b) {
        if (!a) return b ? b.slice() : null;
        if (!b) return a.slice();
        const out = new Uint8Array(a.length);
        for (let i = 0; i < a.length; i++) out[i] = (a[i] || b[i]) ? 1 : 0;
        return out;
    }
    function subtractMasks(a, b) {
        if (!a) return null; // nada de lo que restar
        if (!b) return a.slice();
        const out = new Uint8Array(a.length);
        for (let i = 0; i < a.length; i++) out[i] = (a[i] && !b[i]) ? 1 : 0;
        return out;
    }
    // Recuadro envolvente REAL de un mask (puede haberse achicado al
    // restar, o quedar con varias regiones sueltas) -- null si no quedó
    // ningún píxel adentro (p.ej. restar todo lo que había).
    function maskBounds(mask) {
        if (!mask) return null;
        const w = S.width, h = S.height;
        let minX = w, minY = h, maxX = -1, maxY = -1;
        for (let y = 0; y < h; y++) {
            const row = y * w;
            for (let x = 0; x < w; x++) {
                if (mask[row + x]) { if (x < minX) minX = x; if (x > maxX) maxX = x; if (y < minY) minY = y; if (y > maxY) maxY = y; }
            }
        }
        if (maxX < 0) return null;
        return { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 };
    }
    // Aplica el modificador de teclado (Shift=sumar, Ctrl=restar, ninguno
    // =reemplaza) de un gesto de selección recién terminado -- `newSel`
    // es el descriptor de la forma que se acaba de dibujar/clickear (SIN
    // combinar todavía). Devuelve el S.selection final (puede ser null
    // si se restó todo). Un solo punto de combinación para select/lasso/
    // varita, así los tres se comportan exactamente igual.
    function combineSelection(newSel, modifier, baseMask) {
        if (!modifier) return newSel;
        const newMask = rasterizeSelToMask(newSel);
        const combined = modifier === "add" ? unionMasks(baseMask, newMask) : subtractMasks(baseMask, newMask);
        const bounds = maskBounds(combined);
        return bounds ? { ...bounds, mask: combined } : null;
    }
    // Reconstruye un descriptor de selección a partir de un mask puro --
    // lo que hace falta cuando un gesto con Shift/Ctrl termina SIN haber
    // dibujado nada de verdad (clic sin arrastrar) y hay que dejar la
    // selección de base intacta tal cual estaba.
    function selFromMask(mask) {
        if (!mask) return null;
        const b = maskBounds(mask);
        return b ? { ...b, mask } : null;
    }
    function pickColorAt(x, y) {
        // Toma el color de la composición VISIBLE (todas las capas juntas),
        // no solo de la capa activa -- es lo que el ojo ve, que es lo que
        // se espera de un gotero.
        const px = displayCtx.getImageData(Math.round(x), Math.round(y), 1, 1).data;
        if (px[3] === 0) return; // transparente -- nada que tomar
        const hex = "#" + [px[0], px[1], px[2]].map(v => v.toString(16).padStart(2, "0")).join("");
        setBrushColor(hex);
        setTool("brush");
    }

    // ── Color: rueda de verdad + paletas -- NUEVO, portado de
    // storyboard.js (pedido del usuario -- "mejorar el sistema de color
    // con una rueda de verdad y paletas") ────────────────────────────────
    // FIX: antes el único lugar que sabía el color actual era el
    // `<input type=color>` -- esta función es el único punto de escritura
    // de S.brush.color, así que la rueda, el gotero, el selector nativo y
    // las paletas siempre quedan sincronizados entre sí sin importar cuál
    // se usó para cambiarlo.
    function setBrushColor(hex) {
        S.brush.color = hex;
        const cur = document.getElementById("dib-color-current"); if (cur) cur.style.background = hex;
        const native = document.getElementById("dib-color"); if (native) native.value = hex;
        const wsw = document.getElementById("dib-wheel-current-swatch"); if (wsw) wsw.style.background = hex;
        const whex = document.getElementById("dib-wheel-current-hex"); if (whex) whex.textContent = hex.toUpperCase();
    }
    function hsvToRgb(h, s, v) {
        const c = v * s, x = c * (1 - Math.abs((h / 60) % 2 - 1)), m = v - c;
        let r, g, b;
        if (h < 60) [r, g, b] = [c, x, 0];
        else if (h < 120) [r, g, b] = [x, c, 0];
        else if (h < 180) [r, g, b] = [0, c, x];
        else if (h < 240) [r, g, b] = [0, x, c];
        else if (h < 300) [r, g, b] = [x, 0, c];
        else [r, g, b] = [c, 0, x];
        return [Math.round((r + m) * 255), Math.round((g + m) * 255), Math.round((b + m) * 255)];
    }
    function hexToHsv(hex) {
        const m = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(hex) || [];
        const r = parseInt(m[1] || "00", 16) / 255, g = parseInt(m[2] || "00", 16) / 255, b = parseInt(m[3] || "00", 16) / 255;
        const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
        let h = 0;
        if (d !== 0) {
            if (max === r) h = 60 * (((g - b) / d) % 6);
            else if (max === g) h = 60 * ((b - r) / d + 2);
            else h = 60 * ((r - g) / d + 4);
        }
        if (h < 0) h += 360;
        return [h, max === 0 ? 0 : d / max, max];
    }
    function rgbToHex(r, g, b) { return "#" + [r, g, b].map(v => v.toString(16).padStart(2, "0")).join(""); }
    function rgbCssToHex(css) {
        // los swatches guardan el color en style.background como hex
        // directo (se setea con el mismo string hex) -- si por algún
        // motivo el navegador lo normalizó a rgb(...), se convierte aquí.
        const m = /^rgb\((\d+),\s*(\d+),\s*(\d+)\)$/.exec(css);
        if (!m) return css;
        return rgbToHex(parseInt(m[1], 10), parseInt(m[2], 10), parseInt(m[3], 10));
    }
    function drawColorWheel(cnv) {
        const c = cnv.getContext("2d");
        const w = cnv.width, h = cnv.height, cx = w / 2, cy = h / 2, radius = Math.min(cx, cy) - 2;
        const img = c.createImageData(w, h);
        for (let py = 0; py < h; py++) {
            for (let px = 0; px < w; px++) {
                const dx = px - cx, dy = py - cy;
                const dist = Math.hypot(dx, dy);
                const idx = (py * w + px) * 4;
                if (dist > radius) { img.data[idx + 3] = 0; continue; }
                let hue = Math.atan2(dy, dx) * 180 / Math.PI;
                if (hue < 0) hue += 360;
                const sat = Math.min(1, dist / radius);
                const [r, g, b] = hsvToRgb(hue, sat, 1);
                img.data[idx] = r; img.data[idx + 1] = g; img.data[idx + 2] = b; img.data[idx + 3] = 255;
            }
        }
        c.putImageData(img, 0, 0);
    }
    let wheelBaseHS = { h: 0, s: 0 };
    function wheelPosFor(h, s, radius, cx, cy) {
        const rad = h * Math.PI / 180;
        const dist = Math.min(1, s) * radius;
        return [cx + Math.cos(rad) * dist, cy + Math.sin(rad) * dist];
    }
    function placeWheelMarker(px, py) {
        const marker = document.getElementById("dib-wheel-marker");
        if (marker) { marker.style.left = `${px}px`; marker.style.top = `${py}px`; }
    }
    function wireColorWheel(cnv, valueSlider) {
        drawColorWheel(cnv);
        const radius = Math.min(cnv.width, cnv.height) / 2 - 2, cx = cnv.width / 2, cy = cnv.height / 2;
        // Al abrir el popover, el slider/marcador arrancan reflejando el
        // color actual (no un brillo fijo en 100 que no tiene nada que
        // ver).
        const [h0, s0, v0] = hexToHsv(S.brush.color);
        wheelBaseHS = { h: h0, s: s0 };
        valueSlider.value = Math.round(v0 * 100);
        placeWheelMarker(...wheelPosFor(h0, s0, radius, cx, cy));

        const pick = ev => {
            const r = cnv.getBoundingClientRect();
            const px = Math.round((ev.clientX - r.left) / r.width * cnv.width);
            const py = Math.round((ev.clientY - r.top) / r.height * cnv.height);
            const dx = px - cx, dy = py - cy, dist = Math.hypot(dx, dy);
            if (dist > radius + 1) return;
            let hue = Math.atan2(dy, dx) * 180 / Math.PI; if (hue < 0) hue += 360;
            const sat = Math.min(1, dist / radius);
            wheelBaseHS = { h: hue, s: sat };
            placeWheelMarker(px, py);
            const value = (valueSlider.value || 100) / 100;
            const [r2, g2, b2] = hsvToRgb(hue, sat, value);
            setBrushColor(rgbToHex(r2, g2, b2));
        };
        let picking = false;
        cnv.onpointerdown = ev => { picking = true; pick(ev); };
        cnv.onpointermove = ev => { if (picking) pick(ev); };
        window.addEventListener("pointerup", () => { picking = false; });
        valueSlider.oninput = () => {
            const v = (valueSlider.value || 100) / 100;
            const [r2, g2, b2] = hsvToRgb(wheelBaseHS.h, wheelBaseHS.s, v);
            setBrushColor(rgbToHex(r2, g2, b2));
        };
    }

    // ── Popover flotante -- NUEVO, portado de storyboard.js. El dock
    // tiene overflow-y:auto (para poder scrollear cuando no entra todo el
    // panel de herramientas) y eso recorta CUALQUIER descendiente que se
    // salga de su caja sin importar su position -- solo mudarlo de
    // verdad afuera del subárbol recortado (a <body>) lo evita. ──────────
    function openFloatingPopover(pop, anchor) {
        document.body.appendChild(pop);
        pop.dataset.floating = "1";
        pop.classList.remove("hidden");
        pop.style.position = "fixed";
        pop.style.zIndex = "9999";
        positionFloatingPopover(pop, anchor);
    }
    function positionFloatingPopover(pop, anchor) {
        const r = anchor.getBoundingClientRect();
        const pr = pop.getBoundingClientRect();
        let left = r.left - pr.width - 8;
        if (left < 4) left = r.right + 8;
        let top = r.top;
        if (top + pr.height > window.innerHeight - 4) top = Math.max(4, window.innerHeight - pr.height - 4);
        pop.style.left = `${Math.max(4, left)}px`;
        pop.style.top = `${top}px`;
        pop.style.right = "auto";
    }
    function closeFloatingPopover(pop) {
        pop.classList.add("hidden");
        delete pop.dataset.floating;
        pop.style.position = ""; pop.style.left = ""; pop.style.top = ""; pop.style.right = ""; pop.style.zIndex = "";
    }

    // ── Importar colores a una paleta -- NUEVO, portado de storyboard.js ─
    function extractHexFromText(text) {
        const matches = text.match(/#[0-9a-fA-F]{6}\b|#[0-9a-fA-F]{3}\b/g) || [];
        const out = [];
        matches.forEach(h => {
            const full = h.length === 4 ? "#" + [...h.slice(1)].map(c => c + c).join("") : h.toLowerCase();
            if (!out.includes(full)) out.push(full);
        });
        return out;
    }
    // Extracción simple de colores dominantes: cuantiza cada píxel a 16
    // niveles por canal y agrupa por balde -- sin librerías, suficiente
    // para sacar una paleta razonable de cualquier imagen.
    function extractPaletteFromImage(file, count) {
        return new Promise((resolve, reject) => {
            const img = new Image();
            const url = URL.createObjectURL(file);
            img.onload = () => {
                try {
                    const maxDim = 140;
                    const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
                    const c = document.createElement("canvas");
                    c.width = Math.max(1, Math.round(img.width * scale));
                    c.height = Math.max(1, Math.round(img.height * scale));
                    const cx = c.getContext("2d");
                    cx.drawImage(img, 0, 0, c.width, c.height);
                    URL.revokeObjectURL(url);
                    const data = cx.getImageData(0, 0, c.width, c.height).data;
                    const buckets = new Map();
                    for (let i = 0; i < data.length; i += 4) {
                        if (data[i + 3] < 40) continue;
                        const key = `${data[i] >> 4},${data[i + 1] >> 4},${data[i + 2] >> 4}`;
                        const e = buckets.get(key);
                        if (e) { e.count++; e.r += data[i]; e.g += data[i + 1]; e.b += data[i + 2]; }
                        else buckets.set(key, { count: 1, r: data[i], g: data[i + 1], b: data[i + 2] });
                    }
                    const sorted = [...buckets.values()].sort((a, b) => b.count - a.count).slice(0, count);
                    resolve(sorted.map(e => rgbToHex(Math.round(e.r / e.count), Math.round(e.g / e.count), Math.round(e.b / e.count))));
                } catch (e) { reject(e); }
            };
            img.onerror = reject;
            img.src = url;
        });
    }

    // ── Ajustes de imagen (estilo Photoshop) -- NUEVO (pedido del usuario
    // -- "lo mas profesional posible... Photoshop con su modo de edicion
    // de fotos") ─────────────────────────────────────────────────────────
    // Brillo/Contraste y Saturación tienen vista previa en vivo (arrastrar
    // el slider recalcula SIEMPRE desde los píxeles ORIGINALES -- guardados
    // una vez al tocar el primer slider -- para que no se vayan
    // acumulando redondeos entre un frame y el siguiente). Invertir y
    // Escala de grises no tienen parámetros -- se aplican de una.
    function rgbToHsl(r, g, b) {
        r /= 255; g /= 255; b /= 255;
        const max = Math.max(r, g, b), min = Math.min(r, g, b);
        let h = 0, s = 0; const l = (max + min) / 2;
        const d = max - min;
        if (d !== 0) {
            s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
            if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
            else if (max === g) h = (b - r) / d + 2;
            else h = (r - g) / d + 4;
            h *= 60;
        }
        return [h, s, l];
    }
    function hslToRgb(h, s, l) {
        h = ((h % 360) + 360) % 360; s = Math.max(0, Math.min(1, s)); l = Math.max(0, Math.min(1, l));
        const c = (1 - Math.abs(2 * l - 1)) * s, x = c * (1 - Math.abs((h / 60) % 2 - 1)), m = l - c / 2;
        let r, g, b;
        if (h < 60) [r, g, b] = [c, x, 0];
        else if (h < 120) [r, g, b] = [x, c, 0];
        else if (h < 180) [r, g, b] = [0, c, x];
        else if (h < 240) [r, g, b] = [0, x, c];
        else if (h < 300) [r, g, b] = [x, 0, c];
        else [r, g, b] = [c, 0, x];
        return [Math.round((r + m) * 255), Math.round((g + m) * 255), Math.round((b + m) * 255)];
    }
    function applyBrightnessContrast(data, brightness, contrast) {
        // Fórmula estándar de contraste (mantiene 128 como pivote neutro).
        const factor = (259 * (contrast + 255)) / (255 * (259 - contrast));
        for (let i = 0; i < data.length; i += 4) {
            data[i]     = clamp255(factor * (data[i]     - 128) + 128 + brightness);
            data[i + 1] = clamp255(factor * (data[i + 1] - 128) + 128 + brightness);
            data[i + 2] = clamp255(factor * (data[i + 2] - 128) + 128 + brightness);
        }
    }
    function applyHueSaturation(data, hueShift, satShift, lightShift) {
        for (let i = 0; i < data.length; i += 4) {
            if (data[i + 3] === 0) continue; // transparente -- nada que ajustar
            let [h, s, l] = rgbToHsl(data[i], data[i + 1], data[i + 2]);
            h += hueShift;
            s = Math.max(0, Math.min(1, s + satShift / 100));
            l = Math.max(0, Math.min(1, l + lightShift / 100));
            const [r, g, b] = hslToRgb(h, s, l);
            data[i] = r; data[i + 1] = g; data[i + 2] = b;
        }
    }
    function clamp255(v) { return v < 0 ? 0 : v > 255 ? 255 : v; }
    function applyInvert(data) {
        for (let i = 0; i < data.length; i += 4) { data[i] = 255 - data[i]; data[i + 1] = 255 - data[i + 1]; data[i + 2] = 255 - data[i + 2]; }
    }
    function applyGrayscale(data) {
        for (let i = 0; i < data.length; i += 4) {
            const g = data[i] * 0.299 + data[i + 1] * 0.587 + data[i + 2] * 0.114;
            data[i] = data[i + 1] = data[i + 2] = g;
        }
    }
    // NUEVO (pedido del usuario -- "lo mas profesional posible...
    // Affinity/Photoshop"): Enfoque -- convolución 3×3 de máscara de
    // enfoque clásica (realza el propio píxel contra el promedio de sus
    // 4 vecinos ortogonales). Solo RGB -- el alpha queda igual, así no
    // se erosiona/expande el borde de una forma con transparencia.
    function applySharpen(data, w, h) {
        const src = new Uint8ClampedArray(data); // copia de solo lectura -- si mutara `data` en el mismo lugar, los vecinos ya "enfocados" ensuciarían el cálculo del siguiente píxel
        const kernel = [0, -1, 0, -1, 5, -1, 0, -1, 0];
        for (let y = 0; y < h; y++) {
            for (let x = 0; x < w; x++) {
                for (let c = 0; c < 3; c++) {
                    let sum = 0, k = 0;
                    for (let ky = -1; ky <= 1; ky++) {
                        for (let kx = -1; kx <= 1; kx++) {
                            const sx = Math.min(w - 1, Math.max(0, x + kx));
                            const sy = Math.min(h - 1, Math.max(0, y + ky));
                            sum += src[(sy * w + sx) * 4 + c] * kernel[k];
                            k++;
                        }
                    }
                    data[(y * w + x) * 4 + c] = sum;
                }
            }
        }
    }
    // NUEVO: Desenfoque -- box blur separable de 3 pasadas (horizontal +
    // vertical cada una), aproxima bastante bien a un gaussiano real y
    // es mucho más simple/rápido que una convolución 2D directa. Trabaja
    // con alpha PREMULTIPLICADO durante el blur -- sin esto, el borde de
    // cualquier zona transparente sale con un "halo" oscuro (mezcla el
    // RGB de píxeles totalmente transparentes, que puede ser cualquier
    // cosa vieja, con los de al lado que sí importan).
    function boxBlur1D(src, dst, w, h, r, horizontal) {
        const size = horizontal ? w : h, lines = horizontal ? h : w;
        const idxAt = (line, pos) => {
            const clamped = Math.min(size - 1, Math.max(0, pos));
            return (horizontal ? line * w + clamped : clamped * w + line) * 4;
        };
        const windowSize = r * 2 + 1;
        for (let line = 0; line < lines; line++) {
            let rSum = 0, gSum = 0, bSum = 0, aSum = 0;
            for (let k = -r; k <= r; k++) {
                const i = idxAt(line, k);
                rSum += src[i]; gSum += src[i + 1]; bSum += src[i + 2]; aSum += src[i + 3];
            }
            for (let pos = 0; pos < size; pos++) {
                const i = idxAt(line, pos);
                dst[i] = rSum / windowSize; dst[i + 1] = gSum / windowSize; dst[i + 2] = bSum / windowSize; dst[i + 3] = aSum / windowSize;
                const outI = idxAt(line, pos - r), inI = idxAt(line, pos + r + 1);
                rSum += src[inI] - src[outI]; gSum += src[inI + 1] - src[outI + 1];
                bSum += src[inI + 2] - src[outI + 2]; aSum += src[inI + 3] - src[outI + 3];
            }
        }
    }
    function applyBoxBlur(data, w, h, radius) {
        if (radius < 1) return;
        const n = data.length;
        for (let i = 0; i < n; i += 4) {
            const a = data[i + 3] / 255;
            data[i] *= a; data[i + 1] *= a; data[i + 2] *= a;
        }
        const tmp = new Uint8ClampedArray(n);
        for (let pass = 0; pass < 3; pass++) {
            boxBlur1D(data, tmp, w, h, radius, true);
            boxBlur1D(tmp, data, w, h, radius, false);
        }
        for (let i = 0; i < n; i += 4) {
            const a = data[i + 3] / 255;
            if (a > 0) { data[i] /= a; data[i + 1] /= a; data[i + 2] /= a; }
        }
    }
    // Región afectada: la selección actual si hay una, si no la capa
    // entera -- mismo criterio que Photoshop (un ajuste respeta la
    // selección activa).
    function adjustmentRegion(layer) {
        const full = { x: 0, y: 0, w: layer.canvas.width, h: layer.canvas.height };
        if (!S.selection) return full;
        const x = Math.max(0, Math.floor(S.selection.x)), y = Math.max(0, Math.floor(S.selection.y));
        const w = Math.min(layer.canvas.width - x, Math.ceil(S.selection.w));
        const h = Math.min(layer.canvas.height - y, Math.ceil(S.selection.h));
        return w > 0 && h > 0 ? { x, y, w, h } : full;
    }
    // NUEVO (precisión -- selección de lazo/varita/combinada ya no era
    // rectangular desde que existen, pero adjustmentRegion() de arriba
    // solo devuelve el RECUADRO ENVOLVENTE -- sin esto, un ajuste se
    // aplicaba también a las esquinas de fuera de la forma real de la
    // selección. Mezcla el resultado con el original píxel a píxel
    // fuera del mask -- un rectángulo simple no tiene ni `path` ni
    // `mask` (su mask ES el rectángulo entero) así que no hay nada que
    // mezclar y esto es un no-op barato para el caso más común.
    function blendAdjustToMask(resultData, originalData, r) {
        if (!S.selection || (!S.selection.path && !S.selection.mask)) return;
        const mask = rasterizeSelToMask(S.selection);
        const W = S.width;
        for (let ry = 0; ry < r.h; ry++) {
            for (let rx = 0; rx < r.w; rx++) {
                if (mask[(r.y + ry) * W + (r.x + rx)]) continue; // adentro -- se queda con el resultado
                const i = (ry * r.w + rx) * 4;
                resultData[i] = originalData[i]; resultData[i + 1] = originalData[i + 1]; resultData[i + 2] = originalData[i + 2]; resultData[i + 3] = originalData[i + 3];
            }
        }
    }
    function applyInstantAdjustment(kind) {
        const layer = S.layers[S.activeLayer];
        if (!layer || !layer.visible) return;
        if (layer.type === "vector") { notify("Los ajustes son para capas raster -- rasteriza esta capa primero."); return; }
        const ctx = layer.canvas.getContext("2d");
        const r = adjustmentRegion(layer);
        pushLayerHistory();
        const img = ctx.getImageData(r.x, r.y, r.w, r.h);
        const originalData = img.data.slice();
        if (kind === "invert") applyInvert(img.data);
        else if (kind === "gray") applyGrayscale(img.data);
        else applySharpen(img.data, r.w, r.h);
        blendAdjustToMask(img.data, originalData, r);
        ctx.putImageData(img, r.x, r.y);
        redrawAll(r);
    }
    // Popover con sliders + vista previa en vivo (Brillo/Contraste,
    // Saturación) -- reusa openFloatingPopover para no quedar recortado
    // por el overflow:auto del dock.
    function openAdjustDialog(kind) {
        const layer = S.layers[S.activeLayer];
        if (!layer || !layer.visible) return;
        if (layer.type === "vector") { notify("Los ajustes son para capas raster -- rasteriza esta capa primero."); return; }
        document.querySelectorAll(".dib-adjust-pop").forEach(el => el.remove());
        const ctx = layer.canvas.getContext("2d");
        const r = adjustmentRegion(layer);
        const original = ctx.getImageData(r.x, r.y, r.w, r.h);
        let historyPushed = false;

        const fields = kind === "bc" ? [["brillo", "Brillo", -100, 100, 0], ["contraste", "Contraste", -100, 100, 0]]
            : kind === "hsl" ? [["hue", "Tono", -180, 180, 0], ["sat", "Saturación", -100, 100, 0], ["light", "Luminosidad", -100, 100, 0]]
            : [["radio", "Radio", 0, 30, 0]]; // "blur"
        const title = kind === "bc" ? "Brillo / Contraste" : kind === "hsl" ? "Tono / Saturación" : "Desenfoque";
        const pop = document.createElement("div");
        pop.className = "dib-adjust-pop hidden";
        pop.innerHTML = `
            <div class="dib-adjust-title">${title}</div>
            ${fields.map(([key, label, min, max]) => `
                <label class="dib-field-label">${label} <span id="dib-adj-${key}-val">0</span>
                    <input type="range" id="dib-adj-${key}" min="${min}" max="${max}" value="0">
                </label>`).join("")}
            <div class="dib-row">
                <button type="button" class="dib-btn" id="dib-adj-cancel">Cancelar</button>
                <button type="button" class="dib-btn dib-btn-primary" id="dib-adj-ok">Aplicar</button>
            </div>`;
        document.body.appendChild(pop);
        const anchorId = kind === "bc" ? "dib-adjust-bc" : kind === "hsl" ? "dib-adjust-hsl" : "dib-adjust-blur";
        const anchor = document.getElementById(anchorId);
        openFloatingPopover(pop, anchor || document.body);

        const params = {};
        fields.forEach(([key]) => { params[key] = 0; });
        function preview() {
            const img = new ImageData(new Uint8ClampedArray(original.data), r.w, r.h);
            if (kind === "bc") applyBrightnessContrast(img.data, params.brillo, params.contraste);
            else if (kind === "hsl") applyHueSaturation(img.data, params.hue, params.sat, params.light);
            else applyBoxBlur(img.data, r.w, r.h, params.radio);
            blendAdjustToMask(img.data, original.data, r);
            ctx.putImageData(img, r.x, r.y);
            redrawAll(r);
        }
        fields.forEach(([key]) => {
            const inp = document.getElementById(`dib-adj-${key}`);
            const val = document.getElementById(`dib-adj-${key}-val`);
            inp.oninput = () => {
                if (!historyPushed) { pushLayerHistory(); historyPushed = true; }
                params[key] = parseInt(inp.value, 10);
                val.textContent = inp.value;
                preview();
            };
        });
        function closeAndRestore() {
            ctx.putImageData(original, r.x, r.y);
            redrawAll(r);
            pop.remove();
        }
        document.getElementById("dib-adj-cancel").onclick = closeAndRestore;
        document.getElementById("dib-adj-ok").onclick = () => { pop.remove(); };
        // Clic afuera del popover (pero no en su propio anchor, que ya
        // tiene su propio manejo de abrir/cerrar) cancela -- mismo
        // criterio que cualquier diálogo modal chico.
        setTimeout(() => {
            document.addEventListener("pointerdown", function onOutside(ev) {
                if (!pop.contains(ev.target) && ev.target !== anchor) { document.removeEventListener("pointerdown", onOutside); if (document.body.contains(pop)) closeAndRestore(); }
            });
        }, 0);
    }

    function setTool(t) {
        // Salir de "Seleccionar objeto" hacia CUALQUIER otra herramienta
        // deselecciona -- sin esto, un objeto de una capa quedaba
        // "elegido" en silencio aunque se hubiera cambiado de capa o de
        // herramienta hace rato, y volver a "Seleccionar objeto" mostraba
        // manijas de algo que ya no tenía sentido.
        if (S.tool === "object" && t !== "object") deselectObject();
        // NUEVO (herramienta "Recortar"): salir de "crop" hacia CUALQUIER
        // otra herramienta descarta el recuadro marcado todavía sin
        // confirmar -- mismo criterio que deselectObject() de arriba
        // (nunca queda una marca "fantasma" de una herramienta vieja).
        if (S.tool === "crop" && t !== "crop") _cropRect = null;
        // NUEVO (herramienta "Texto"): cambiar de herramienta con un
        // cuadro de edición todavía abierto lo confirma -- mismo criterio
        // que perder el foco (blur), nunca queda flotando "fantasma".
        if (_textEdit) commitTextEdit(false);
        S.tool = t;
        root.querySelectorAll("[data-tool]").forEach(b => b.classList.toggle("active", b.dataset.tool === t));
        updateCanvasCursor();
        updateBrushCursor();
        refreshOverlay();
        renderCropPanel();
        renderGradientPanel();
    }
    // NUEVO: separado de setTool para que el paneo con barra espaciadora
    // (que no cambia S.tool) también pueda pedir "grab"/"grabbing" sin
    // duplicar la cuenta de qué cursor le toca a cada herramienta.
    function updateCanvasCursor() {
        if (!displayCanvas) return;
        if (_panning) { displayCanvas.style.cursor = "grabbing"; return; }
        if (_spaceHeld || S.tool === "move") { displayCanvas.style.cursor = "grab"; return; }
        if (S.tool === "eyedropper" || S.tool === "select" || S.tool === "lasso" || S.tool === "wand" || S.tool === "bucket" || S.tool === "object" || S.tool === "crop" || S.tool === "text" || S.tool === "gradient" || SHAPE_TOOLS.includes(S.tool)) { displayCanvas.style.cursor = "crosshair"; return; }
        displayCanvas.style.cursor = "none";
    }

    // NUEVO: un anillo del tamaño real del pincel siguiendo al mouse --
    // sin esto no hay forma de saber de antemano qué tan grande va a
    // salir el trazo antes de soltarlo.
    let _cursorEl = null;
    function updateBrushCursor() {
        if (!_cursorEl) return;
        // _resizingBrush fuerza el anillo visible sea cual sea la
        // herramienta activa (ver beginBrushResize) -- es la única
        // referencia visual del tamaño mientras se ajusta con F.
        const show = _resizingBrush || S.tool === "brush" || S.tool === "eraser";
        _cursorEl.classList.toggle("hidden", !show);
    }
    // FIX (bug reportado -- "el círculo no dibuja en la posición del
    // mouse"): antes este anillo vivía FUERA de #dib-canvas-inner (en
    // #dib-canvas-area, position:fixed) y se posicionaba con
    // e.clientX/clientY crudo -- una cuenta totalmente separada de la que
    // usa el pincel de verdad (canvasPointFromEvent, relativa al
    // canvas). Cualquier diferencia entre esos dos sistemas de
    // coordenadas (el WebView de Tauri en Linux puede reportar
    // clientX/Y en un espacio distinto al de layout con pantallas de
    // escala fraccionaria) hacía que el anillo se viera desplazado del
    // punto real donde caía el trazo. Ahora el anillo vive DENTRO de
    // #dib-canvas-inner (mismo padre que los dos canvas, ver el HTML de
    // render()) y usa la MISMA función que ya usa el pincel para
    // convertir el evento a coordenadas de lienzo -- estructuralmente no
    // puede quedar desalineado del trazo real, y de paso ya no hace
    // falta leer getBoundingClientRect() en cada movimiento del mouse
    // (se apoya en el transform CSS que ya escala/mueve #dib-canvas-inner
    // para el zoom/paneo, ver applyTransform()).
    function positionBrushCursor(e) {
        if (!_cursorEl || _cursorEl.classList.contains("hidden")) return;
        const pt = canvasPointFromEvent(e);
        _cursorEl.style.width = S.brush.size + "px";
        _cursorEl.style.height = S.brush.size + "px";
        _cursorEl.style.left = pt.x + "px";
        _cursorEl.style.top = pt.y + "px";
    }

    // ── Redimensionar pincel con F sostenido -- NUEVO, portado de
    // storyboard.js ─────────────────────────────────────────────────────
    // Mantener F, mover el mouse (izquierda/derecha) cambia el tamaño con
    // el anillo de arriba como vista previa en vivo; clic izquierdo o F
    // de nuevo confirma, clic derecho cancela (vuelve al tamaño de
    // antes).
    let _resizingBrush = false, _resizeStartClientX = 0, _resizeStartSize = 14;
    function beginBrushResize() {
        if (_resizingBrush) return;
        _resizingBrush = true;
        _resizeStartClientX = _lastClientX;
        _resizeStartSize = S.brush.size;
        updateBrushCursor();
    }
    function updateBrushResize(e) {
        if (!_resizingBrush) return;
        const delta = e.clientX - _resizeStartClientX;
        S.brush.size = Math.max(1, Math.min(200, Math.round(_resizeStartSize + delta / 2)));
        const sizeInp = document.getElementById("dib-size"), sizeVal = document.getElementById("dib-size-val");
        if (sizeInp) sizeInp.value = S.brush.size;
        if (sizeVal) sizeVal.textContent = S.brush.size + "px";
        positionBrushCursor(e);
    }
    function endBrushResize(commit) {
        if (!_resizingBrush) return;
        if (!commit) {
            S.brush.size = _resizeStartSize;
            const sizeInp = document.getElementById("dib-size"), sizeVal = document.getElementById("dib-size-val");
            if (sizeInp) sizeInp.value = S.brush.size;
            if (sizeVal) sizeVal.textContent = S.brush.size + "px";
        }
        _resizingBrush = false;
        updateBrushCursor();
    }

    function applyTransform() {
        const inner = document.getElementById("dib-canvas-inner");
        if (inner) inner.style.transform = `translate(${S.panX}px, ${S.panY}px) scale(${S.zoom})`;
    }
    function setZoom(z, center) {
        S.zoom = Math.min(8, Math.max(0.1, z));
        applyTransform();
        const lbl = document.getElementById("dib-zoom-label");
        if (lbl) lbl.textContent = Math.round(S.zoom * 100) + "%";
    }

    // ── Capas ────────────────────────────────────────────────────────────
    function renderLayers() {
        const list = document.getElementById("dib-layer-list");
        if (!list) return;
        list.innerHTML = S.layers.map((l, i) => `
            <div class="dib-layer-row${i === S.activeLayer ? " active" : ""}" data-idx="${i}">
                <button type="button" class="dib-layer-vis" data-vis="${i}" title="Mostrar/ocultar">${l.visible ? icon("visibility") : icon("visibility_off")}</button>
                <span class="dib-layer-thumb" data-thumb="${i}"></span>
                ${l.type === "vector" ? `<span class="dib-layer-type-badge" title="Capa vectorial -- las formas siguen siendo objetos editables">${icon("transform")}</span>` : ""}
                <input type="text" class="dib-layer-name" data-name="${i}" value="${escAttr(l.name)}">
                <input type="range" class="dib-layer-opacity" data-opacity="${i}" min="0" max="100" value="${Math.round(l.opacity * 100)}" title="Opacidad de la capa">
                <select class="dib-layer-blend" data-blend="${i}" title="Modo de fusión (como en Photoshop/Affinity)">
                    ${BLEND_MODES.map(([id, label]) => `<option value="${id}"${(l.blend || "normal") === id ? " selected" : ""}>${label}</option>`).join("")}
                </select>
            </div>`).reverse().join(""); // arriba de la lista = arriba en el orden de pintado
        // El botón de rasterizar solo tiene sentido con una capa
        // vectorial activa -- para una raster no hace nada.
        const rasterizeBtn = document.getElementById("dib-layer-rasterize");
        if (rasterizeBtn) rasterizeBtn.classList.toggle("hidden", !(S.layers[S.activeLayer] && S.layers[S.activeLayer].type === "vector"));
        list.querySelectorAll(".dib-layer-row").forEach(row => {
            row.addEventListener("click", e => {
                if (e.target.closest("input") || e.target.closest("button") || e.target.closest("select")) return;
                S.activeLayer = parseInt(row.dataset.idx, 10);
                deselectObject(); // la selección de objeto es por-capa -- cambiar de capa la invalida
                renderLayers();
            });
        });
        list.querySelectorAll("[data-vis]").forEach(b => b.onclick = () => {
            const i = parseInt(b.dataset.vis, 10);
            S.layers[i].visible = !S.layers[i].visible;
            redrawAll(); renderLayers();
        });
        list.querySelectorAll("[data-name]").forEach(inp => inp.oninput = () => {
            S.layers[parseInt(inp.dataset.name, 10)].name = inp.value;
        });
        list.querySelectorAll("[data-opacity]").forEach(sl => sl.oninput = () => {
            S.layers[parseInt(sl.dataset.opacity, 10)].opacity = parseInt(sl.value, 10) / 100;
            redrawAll();
        });
        list.querySelectorAll("[data-blend]").forEach(sel => sel.onchange = () => {
            S.layers[parseInt(sel.dataset.blend, 10)].blend = sel.value;
            redrawAll();
        });
        // Miniaturas -- se pintan aparte (no cabían prolijo en el innerHTML
        // de arriba) escalando cada canvas de capa a un cuadradito chico.
        list.querySelectorAll("[data-thumb]").forEach(el => {
            const i = parseInt(el.dataset.thumb, 10);
            const l = S.layers[i];
            if (!l) return;
            el.style.backgroundImage = `url(${l.canvas.toDataURL("image/png")})`;
        });
    }
    function addLayer() {
        pushHistory();
        S.layers.splice(S.activeLayer + 1, 0, nuevaCapa(`Capa ${S.layers.length + 1}`));
        S.activeLayer++;
        deselectObject();
        renderLayers();
    }
    // NUEVO (pedido del usuario -- "modo mixto con vector" tipo
    // Affinity): "Nueva capa vectorial" -- ver nuevaCapa()/
    // renderVectorLayer() para qué la hace distinta de una raster.
    function addVectorLayer() {
        pushHistory();
        S.layers.splice(S.activeLayer + 1, 0, nuevaCapa(`Vectores ${S.layers.length + 1}`, S.width, S.height, "vector"));
        S.activeLayer++;
        deselectObject();
        renderLayers();
    }
    function duplicateLayer() {
        const l = S.layers[S.activeLayer];
        if (!l) return;
        pushHistory();
        const copy = nuevaCapa(l.name + " copia", S.width, S.height, l.type);
        if (l.type === "vector") {
            copy.objects = JSON.parse(JSON.stringify(l.objects || [])).map(o => ({ ...o, id: "o" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6) }));
            renderVectorLayer(copy);
        } else {
            copy.canvas.getContext("2d").drawImage(l.canvas, 0, 0);
        }
        copy.visible = l.visible; copy.opacity = l.opacity; copy.blend = l.blend || "normal";
        S.layers.splice(S.activeLayer + 1, 0, copy);
        S.activeLayer++;
        deselectObject();
        renderLayers();
    }
    function deleteLayer() {
        if (S.layers.length <= 1) return;
        pushHistory();
        S.layers.splice(S.activeLayer, 1);
        S.activeLayer = Math.max(0, Math.min(S.activeLayer, S.layers.length - 1));
        deselectObject();
        redrawAll(); renderLayers();
    }
    // NUEVO: convierte una capa vectorial en raster normal -- de ahí en
    // más las formas ya no son objetos editables, son píxeles como
    // cualquier otra capa (mismo criterio que "Rasterizar capa" en
    // Photoshop/Affinity -- un paso sin vuelta atrás salvo deshacer).
    function rasterizeLayer() {
        const layer = S.layers[S.activeLayer];
        if (!layer || layer.type !== "vector") return;
        pushHistory();
        layer.type = "raster";
        delete layer.objects;
        deselectObject();
        renderLayers();
    }
    function moveLayer(dir) {
        const i = S.activeLayer, j = i + dir;
        if (j < 0 || j >= S.layers.length) return;
        pushHistory();
        [S.layers[i], S.layers[j]] = [S.layers[j], S.layers[i]];
        S.activeLayer = j;
        redrawAll(); renderLayers();
    }

    // ── Exportar / guardar / abrir ──────────────────────────────────────
    function flatten() {
        const c = document.createElement("canvas");
        c.width = S.width; c.height = S.height;
        const ctx = c.getContext("2d");
        for (const l of S.layers) {
            if (!l.visible || l.opacity <= 0) continue;
            ctx.globalAlpha = l.opacity;
            ctx.globalCompositeOperation = compositeOpFor(l.blend);
            ctx.drawImage(l.canvas, 0, 0);
        }
        ctx.globalAlpha = 1;
        ctx.globalCompositeOperation = "source-over";
        return c;
    }
    function exportPng() {
        flatten().toBlob(blob => {
            const url = URL.createObjectURL(blob);
            const a = document.createElement("a");
            a.href = url; a.download = `${slugFrom(S.titulo)}.png`;
            document.body.appendChild(a); a.click(); a.remove();
            setTimeout(() => URL.revokeObjectURL(url), 2000);
            notify(`Se descargó "${a.download}" a tu carpeta de Descargas`);
        }, "image/png");
    }
    // NUEVO (pedido del usuario -- "photoshop con su modo de edicion de
    // fotos"): trae una foto de afuera como capa nueva -- sin esto, los
    // Ajustes (Brillo/Contraste, etc.) no tenían mucho sentido, ya que
    // no había forma de editar una imagen real, solo lo dibujado a mano
    // en la app. Se achica (nunca se agranda) para entrar en el
    // documento si hace falta, sin deformarla, y queda centrada.
    function importImageAsLayer(file) {
        const url = URL.createObjectURL(file);
        const img = new Image();
        img.onload = () => {
            URL.revokeObjectURL(url);
            const scale = Math.min(1, S.width / img.width, S.height / img.height);
            const w = Math.round(img.width * scale), h = Math.round(img.height * scale);
            const x = Math.round((S.width - w) / 2), y = Math.round((S.height - h) / 2);
            pushHistory();
            const layer = nuevaCapa(file.name.replace(/\.[^.]+$/, "") || "Imagen importada", S.width, S.height);
            layer.canvas.getContext("2d").drawImage(img, x, y, w, h);
            S.layers.splice(S.activeLayer + 1, 0, layer);
            S.activeLayer++;
            deselectObject();
            redrawAll(); renderLayers();
            notify(`Se importó "${file.name}" como capa nueva.`);
        };
        img.onerror = () => alert("No se pudo leer esa imagen.");
        img.src = url;
    }
    function notify(text) {
        if (window.AlejoNotify) { window.AlejoNotify(text); return; }
        const el = document.getElementById("dib-status");
        if (el) { el.textContent = text; setTimeout(() => { if (el.textContent === text) el.textContent = ""; }, 3000); }
    }

    async function baseDir() {
        const toolsDir = await invoke("get_tools_dir");
        return `${toolsDir.replace(/[\\/]+$/, "")}/Dibujo/Dibujos`;
    }
    async function guardarDisco() {
        const btn = document.getElementById("dib-save-btn");
        try {
            if (btn) { btn.disabled = true; btn.textContent = "Guardando…"; }
            const dir = await baseDir();
            await invoke("fs_mkdir", { path: dir });
            let filename = S.archivoActual;
            if (!filename) {
                const base = slugFrom(S.titulo);
                filename = base; let n = 2;
                while (await invoke("fs_exists", { path: `${dir}/${filename}.dibujo.json` })) { filename = `${base}-${n}`; n++; }
            }
            const data = {
                titulo: S.titulo, width: S.width, height: S.height,
                layers: S.layers.map(l => ({
                    name: l.name, visible: l.visible, opacity: l.opacity, type: l.type || "raster", blend: l.blend || "normal",
                    objects: l.objects, dataUrl: l.canvas.toDataURL("image/png"),
                })),
                paletas: S.paletas,
            };
            await invoke("fs_write_file", { path: `${dir}/${filename}.dibujo.json`, data: strToBytes(JSON.stringify(data)) });
            S.archivoActual = filename;
            if (btn) btn.innerHTML = `${icon("check")} Guardado`;
        } catch (e) {
            if (btn) btn.innerHTML = `${icon("close")} Error`;
        } finally {
            setTimeout(() => { if (btn) { btn.textContent = "Guardar"; btn.disabled = false; } }, 1400);
        }
    }
    async function listarGuardados() {
        try {
            const dir = await baseDir();
            const entries = await invoke("fs_read_dir", { path: dir });
            return entries.filter(e => e.isFile && e.name.endsWith(".dibujo.json")).map(e => e.name.replace(/\.dibujo\.json$/, "")).sort((a, b) => a.localeCompare(b));
        } catch (e) { return []; }
    }
    async function cargarDisco(filename) {
        try {
            const dir = await baseDir();
            const bytes = await invoke("fs_read_file", { path: `${dir}/${filename}.dibujo.json` });
            const data = JSON.parse(bytesToStr(bytes));
            await restoreState({
                width: data.width, height: data.height, activeLayer: 0,
                layers: data.layers.map(l => ({ id: "l" + Math.random().toString(36).slice(2), name: l.name, visible: l.visible, opacity: l.opacity, type: l.type, blend: l.blend || "normal", objects: l.objects, dataUrl: l.dataUrl })),
            });
            S.titulo = data.titulo || filename;
            S.archivoActual = filename;
            S.selection = null;
            _cropRect = null;
            deselectObject();
            S.paletas = Array.isArray(data.paletas) && data.paletas.length ? data.paletas : [nuevaPaleta("Paleta 1")];
            S.paletaScope = "proyecto";
            S.paletaActivaIdx = 0;
            history = []; future = [];
            resizeCanvasesToDoc();
            redrawAll(); renderLayers();
            const tEl = document.getElementById("dib-title"); if (tEl) tEl.value = S.titulo;
        } catch (e) { alert("No se pudo abrir ese dibujo."); }
    }
    async function eliminarDisco(filename) {
        if (!confirm(`¿Eliminar "${filename}" definitivamente?`)) return;
        try {
            const dir = await baseDir();
            await invoke("fs_remove", { path: `${dir}/${filename}.dibujo.json` });
            if (S.archivoActual === filename) S.archivoActual = null;
            abrirModalGuardados();
        } catch (e) {}
    }
    async function abrirModalGuardados() {
        const modal = document.getElementById("dib-modal-guardados");
        const body = document.getElementById("dib-modal-guardados-body");
        if (!modal || !body) return;
        modal.classList.remove("hidden");
        body.innerHTML = "Cargando…";
        const nombres = await listarGuardados();
        body.innerHTML = nombres.length
            ? nombres.map(n => `<div class="dib-std-row"><span>${esc(n)}</span><button type="button" class="dib-btn" data-open="${escAttr(n)}">Abrir</button><button type="button" class="dib-btn dib-btn-danger" data-del="${escAttr(n)}">${icon("delete")}</button></div>`).join("")
            : `<div class="dib-placeholder">Todavía no guardaste ningún dibujo.</div>`;
        body.querySelectorAll("[data-open]").forEach(b => b.onclick = () => { cargarDisco(b.dataset.open); modal.classList.add("hidden"); });
        body.querySelectorAll("[data-del]").forEach(b => b.onclick = () => eliminarDisco(b.dataset.del));
    }

    function abrirModalNuevo() {
        const modal = document.getElementById("dib-modal-nuevo");
        if (modal) modal.classList.remove("hidden");
    }

    // ── Render / wire ────────────────────────────────────────────────────
    function render() {
        // NUEVO (mismo fix que storyboard.js): .dib-wheel-pop "flota" fuera
        // de su caja mientras está abierto (ver openFloatingPopover más
        // abajo), reparentado a <body> -- si render() se vuelve a llamar
        // mientras estaba abierto (agregar un color, cambiar de paleta…),
        // el de <body> queda huérfano. Se limpia AQUÍ, antes de pisar
        // root.innerHTML, para que nunca quede un popover flotando de un
        // estado viejo.
        document.querySelectorAll(".dib-wheel-pop[data-floating]").forEach(el => el.remove());
        root.innerHTML = `
        <div class="dib-root">
          <div class="dib-toolbar">
            <button type="button" class="dib-tbtn" data-tool="brush" title="Pincel (B) -- Alt+clic para tomar color">${icon("brush")}</button>
            <button type="button" class="dib-tbtn" data-tool="eraser" title="Goma (E)">${icon("eraser")}</button>
            <button type="button" class="dib-tbtn" data-tool="select" title="Selección rectangular (M) -- Shift suma, Ctrl resta">${icon("select")}</button>
            <button type="button" class="dib-tbtn" data-tool="lasso" title="Lazo -- selección de forma libre (L) -- Shift suma, Ctrl resta">${icon("gesture")}</button>
            <button type="button" class="dib-tbtn" data-tool="wand" title="Varita mágica -- selecciona por color (W) -- Shift suma, Ctrl resta">${icon("wand")}</button>
            <button type="button" class="dib-tbtn" data-tool="move" title="Mover lienzo / paneo (V, rueda del mouse, o mantén apretada la barra espaciadora) -- con una selección activa, arrastrar adentro mueve su contenido (Ctrl = mover una copia)">${icon("open_with")}</button>
            <button type="button" class="dib-tbtn" data-tool="eyedropper" title="Gotero -- tomar color">${icon("colorize")}</button>
            <button type="button" class="dib-tbtn" data-tool="bucket" title="Relleno (G)">${icon("format_color_fill")}</button>
            <button type="button" class="dib-tbtn" data-tool="gradient" title="Degradado -- arrastra para definir dirección/alcance (U)">${icon("gradient_tool")}</button>
            <button type="button" class="dib-tbtn" data-tool="rect" title="Rectángulo relleno (R)">${icon("crop_square")}</button>
            <button type="button" class="dib-tbtn" data-tool="ellipse" title="Elipse rellena (O)">${icon("circle")}</button>
            <button type="button" class="dib-tbtn" data-tool="line" title="Línea recta (N)">${icon("horizontal_rule")}</button>
            <button type="button" class="dib-tbtn" data-tool="object" title="Seleccionar objeto -- mover/redimensionar formas de una capa vectorial (T)">${icon("transform")}</button>
            <button type="button" class="dib-tbtn" data-tool="text" title="Texto -- clic para escribir; doble clic con \"Seleccionar objeto\" reedita uno ya puesto (X)">${icon("text_fields")}</button>
            <button type="button" class="dib-tbtn" data-tool="crop" title="Recortar lienzo (C)">${icon("crop_free")}</button>
            <div class="dib-tsep"></div>
            <button type="button" class="dib-tbtn" id="dib-undo" title="Deshacer (Ctrl+Z)">${icon("undo")}</button>
            <button type="button" class="dib-tbtn" id="dib-redo" title="Rehacer (Ctrl+Shift+Z)">${icon("undo", "dib-icon-flip")}</button>
            <button type="button" class="dib-tbtn" id="dib-deselect" title="Deseleccionar">${icon("deselect")}</button>
            <div class="dib-tsep"></div>
            <button type="button" class="dib-tbtn" id="dib-copy" title="Copiar la selección (Ctrl+C)">${icon("content_copy")}</button>
            <button type="button" class="dib-tbtn" id="dib-cut" title="Cortar la selección (Ctrl+X)">${icon("content_cut")}</button>
            <button type="button" class="dib-tbtn" id="dib-paste" title="Pegar -- queda centrado y seleccionado, listo para mover (Ctrl+V)">${icon("content_paste")}</button>
            <div class="dib-tsep"></div>
            <button type="button" class="dib-tbtn" id="dib-zoom-out" title="Alejar">${icon("zoom_out")}</button>
            <span class="dib-zoom-label" id="dib-zoom-label">100%</span>
            <button type="button" class="dib-tbtn" id="dib-zoom-in" title="Acercar">${icon("zoom_in")}</button>
            <button type="button" class="dib-tbtn" id="dib-zoom-reset" title="Ajustar a la pantalla">${icon("fit_screen")}</button>
          </div>

          <div class="dib-body">
            <div class="dib-canvas-area" id="dib-canvas-area">
              <div class="dib-canvas-inner" id="dib-canvas-inner">
                <canvas id="dib-canvas"></canvas>
                <canvas id="dib-marquee"></canvas>
                <div class="dib-brush-cursor hidden" id="dib-brush-cursor"></div>
              </div>
              <span class="dib-status" id="dib-status"></span>
            </div>

            <div class="dib-dock">
              <div class="dib-dock-section">
                <div class="dib-dock-title">Documento</div>
                <input type="text" class="dib-input" id="dib-title" value="${escAttr(S.titulo)}" placeholder="Título del dibujo">
                <div class="dib-row">
                  <button type="button" class="dib-btn" id="dib-new-btn">${icon("description")} Nuevo</button>
                  <button type="button" class="dib-btn" id="dib-open-btn">${icon("folder")} Abrir</button>
                  <button type="button" class="dib-btn dib-btn-primary" id="dib-save-btn">${icon("save")} Guardar</button>
                </div>
                <button type="button" class="dib-btn" id="dib-export-btn" style="width:100%;margin-top:6px;">${icon("download")} Exportar PNG</button>
                <button type="button" class="dib-btn" id="dib-import-btn" style="width:100%;margin-top:6px;" title="Trae una foto como capa nueva -- para retocarla con Ajustes, pincel, etc.">${icon("image")} Importar imagen</button>
                <input type="file" accept="image/*" id="dib-import-file" class="hidden">
              </div>

              <div class="dib-dock-section">
                <div class="dib-dock-title" title="Mantén apretada F y mueves el mouse para cambiar el tamaño en vivo -- clic o F de nuevo confirma, clic derecho cancela">Pincel</div>
                <label class="dib-field-label">Tamaño <span id="dib-size-val">${S.brush.size}px</span></label>
                <input type="range" id="dib-size" min="1" max="200" value="${S.brush.size}">
                <label class="dib-field-label">Opacidad <span id="dib-opacity-val">${Math.round(S.brush.opacity * 100)}%</span></label>
                <input type="range" id="dib-opacity" min="1" max="100" value="${Math.round(S.brush.opacity * 100)}">
                <label class="dib-field-label">Dureza <span id="dib-hardness-val">${Math.round(S.brush.hardness * 100)}%</span></label>
                <input type="range" id="dib-hardness" min="0" max="100" value="${Math.round(S.brush.hardness * 100)}">

                <label class="dib-field-label">Color</label>
                <div class="dib-color-row">
                  <span class="dib-color-current" id="dib-color-current" style="background:${S.brush.color}" title="Color actual"></span>
                  <input type="color" id="dib-color" value="${S.brush.color}" title="Selector nativo del sistema (para un hex exacto)">
                  <button type="button" class="dib-mini-btn" id="dib-wheel-toggle" title="Rueda de colores">${icon("palette")}</button>
                </div>
                <div class="dib-wheel-pop hidden" id="dib-wheel-pop">
                  <div class="dib-wheel-canvas-wrap"><canvas id="dib-wheel" width="120" height="120"></canvas><div class="dib-wheel-marker" id="dib-wheel-marker"></div></div>
                  <label class="dib-field-label">Brillo <input type="range" id="dib-wheel-value" min="0" max="100" value="100"></label>
                  <div class="dib-wheel-current-row">
                    <span class="dib-color-current" id="dib-wheel-current-swatch" style="background:${S.brush.color}"></span>
                    <span id="dib-wheel-current-hex">${S.brush.color.toUpperCase()}</span>
                  </div>
                </div>

                <div class="dib-dock-subtitle">Paletas</div>
                <div class="dib-palette-scope-row">
                  <button type="button" class="dib-toggle-btn${S.paletaScope !== "global" ? " active" : ""}" data-scope="proyecto">Este dibujo</button>
                  <button type="button" class="dib-toggle-btn${S.paletaScope === "global" ? " active" : ""}" data-scope="global">Globales</button>
                </div>
                <div class="dib-palette-select-row">
                  <select class="dib-select" id="dib-palette-select">
                    ${currentPaletteList().map((pl, i) => `<option value="${i}"${i === S.paletaActivaIdx ? " selected" : ""}>${esc(pl.nombre)} (${pl.colores.length})</option>`).join("")}
                  </select>
                  <button type="button" class="dib-mini-btn" id="dib-palette-new" title="Nueva paleta">${icon("add")}</button>
                  <button type="button" class="dib-mini-btn" id="dib-palette-copy" title="Copiar esta paleta a ${S.paletaScope === "global" ? "este dibujo" : "las paletas globales"}">${icon("call_merge")}</button>
                  <button type="button" class="dib-mini-btn" id="dib-palette-del" title="Eliminar esta paleta" ${currentPaletteList().length <= 1 ? "disabled" : ""}>${icon("close")}</button>
                </div>
                <div class="dib-palette-list" id="dib-palette-list">
                  ${(paletaActiva() ? paletaActiva().colores : []).map((hx, i) => `<button type="button" class="dib-palette-swatch" data-pal="${i}" style="background:${hx}" title="${hx.toUpperCase()} -- clic para elegir, clic derecho para borrar"></button>`).join("") || `<div class="dib-placeholder-sm">Sin colores en esta paleta.</div>`}
                </div>
                <div class="dib-palette-actions">
                  <button type="button" class="dib-mini-btn" id="dib-palette-add" title="Guardar el color actual en esta paleta">${icon("add")} Color actual</button>
                  <button type="button" class="dib-mini-btn" id="dib-palette-import-text" title="Pegar texto con colores en formato #hex">${icon("content_copy")} Desde texto</button>
                  <button type="button" class="dib-mini-btn" id="dib-palette-import-img" title="Sacar los colores dominantes de una imagen">${icon("image")} Desde imagen</button>
                  <input type="file" accept="image/*" id="dib-palette-file" class="hidden">
                </div>
              </div>

              <div class="dib-dock-section">
                <div class="dib-dock-title" title="Se aplican a la selección activa si hay una, o a toda la capa si no hay ninguna -- como en Photoshop">Ajustes</div>
                <div class="dib-adjust-grid">
                  <button type="button" class="dib-mini-btn" id="dib-adjust-bc">${icon("contrast")} Brillo/Contraste</button>
                  <button type="button" class="dib-mini-btn" id="dib-adjust-hsl">${icon("tune")} Tono/Saturación</button>
                  <button type="button" class="dib-mini-btn" id="dib-adjust-invert">${icon("invert_colors")} Invertir</button>
                  <button type="button" class="dib-mini-btn" id="dib-adjust-gray">${icon("gradient")} Grises</button>
                  <button type="button" class="dib-mini-btn" id="dib-adjust-blur">${icon("blur_on")} Desenfoque</button>
                  <button type="button" class="dib-mini-btn" id="dib-adjust-sharpen">${icon("sharpen")} Enfoque</button>
                </div>
              </div>

              <div class="dib-dock-section dib-dock-section--grow">
                <div class="dib-dock-title">Capas
                    <span class="dib-dock-title-btns">
                        <button type="button" class="dib-mini-btn" id="dib-layer-add" title="Nueva capa raster">${icon("add")}</button>
                        <button type="button" class="dib-mini-btn" id="dib-layer-add-vector" title="Nueva capa vectorial -- para formas editables (modo mixto, como Affinity)">${icon("transform")}</button>
                        <button type="button" class="dib-mini-btn" id="dib-layer-dup" title="Duplicar capa">${icon("content_copy")}</button>
                        <button type="button" class="dib-mini-btn" id="dib-layer-up" title="Subir">${icon("expand_less")}</button>
                        <button type="button" class="dib-mini-btn" id="dib-layer-down" title="Bajar">${icon("expand_more")}</button>
                        <button type="button" class="dib-mini-btn" id="dib-layer-del" title="Borrar capa">${icon("delete")}</button>
                    </span>
                </div>
                <div class="dib-layer-list" id="dib-layer-list"></div>
                <button type="button" class="dib-btn hidden" id="dib-layer-rasterize" style="width:100%;margin-top:6px;flex:0 0 auto;" title="Convierte la capa vectorial en píxeles normales -- ya no se pueden editar los objetos por separado después de esto">${icon("crop_square")} Rasterizar capa</button>
              </div>

              <div class="dib-dock-section hidden" id="dib-object-panel">
                <div class="dib-dock-title">Objeto seleccionado</div>
                <div class="dib-color-row">
                  <span class="dib-color-current" id="dib-obj-color-current" title="Color del objeto"></span>
                  <input type="color" id="dib-obj-color">
                </div>
                <button type="button" class="dib-btn dib-btn-danger" id="dib-obj-delete" style="width:100%;margin-top:8px;">${icon("delete")} Eliminar objeto (Supr)</button>
              </div>

              <div class="dib-dock-section hidden" id="dib-crop-panel">
                <div class="dib-dock-title">Recortar lienzo</div>
                <div class="dib-placeholder-sm" id="dib-crop-hint">Arrastra sobre el lienzo para marcar el área a conservar.</div>
                <div class="dib-row">
                  <button type="button" class="dib-btn dib-btn-primary" id="dib-crop-apply" disabled>${icon("check")} Aplicar</button>
                  <button type="button" class="dib-btn" id="dib-crop-cancel">${icon("close")} Cancelar</button>
                </div>
              </div>

              <div class="dib-dock-section hidden" id="dib-gradient-panel">
                <div class="dib-dock-title">Degradado</div>
                <div class="dib-palette-scope-row">
                  <button type="button" class="dib-toggle-btn${S.gradient.type !== "radial" ? " active" : ""}" data-gradtype="linear">Lineal</button>
                  <button type="button" class="dib-toggle-btn${S.gradient.type === "radial" ? " active" : ""}" data-gradtype="radial">Radial</button>
                </div>
                <div class="dib-placeholder-sm" style="margin-top:6px;">Arranca del color del pincel (con su opacidad) -- arrastra para definir dirección o radio.</div>
                <label class="dib-field-label" style="display:flex;align-items:center;gap:6px;margin-top:8px;cursor:pointer;">
                  <input type="checkbox" id="dib-grad-fade" ${S.gradient.fade ? "checked" : ""}> Terminar en transparente
                </label>
                <div class="dib-color-row${S.gradient.fade ? " hidden" : ""}" id="dib-grad-end-row" style="margin-top:6px;">
                  <span class="dib-color-current" id="dib-grad-end-current" style="background:${S.gradient.endColor}" title="Color final"></span>
                  <input type="color" id="dib-grad-end" value="${S.gradient.endColor}">
                </div>
              </div>
            </div>
          </div>
        </div>

        <div class="dib-modal-overlay hidden" id="dib-modal-nuevo">
          <div class="dib-modal">
            <div class="dib-modal-header"><span>Nuevo dibujo</span><button type="button" class="dib-modal-close" data-close>${icon("close")}</button></div>
            <div class="dib-modal-body">
              <div class="dib-newdoc-presets">
                <button type="button" class="dib-preset-opt" data-w="1920" data-h="1080">1920×1080</button>
                <button type="button" class="dib-preset-opt" data-w="1280" data-h="720">1280×720</button>
                <button type="button" class="dib-preset-opt" data-w="2000" data-h="2000">2000×2000</button>
                <button type="button" class="dib-preset-opt" data-w="800" data-h="600">800×600</button>
              </div>
              <div class="dib-row">
                <label class="dib-field-label" style="flex:1;">Ancho<input type="number" class="dib-input" id="dib-new-w" value="1280" min="16" max="8000"></label>
                <label class="dib-field-label" style="flex:1;">Alto<input type="number" class="dib-input" id="dib-new-h" value="720" min="16" max="8000"></label>
              </div>
              <button type="button" class="dib-btn dib-btn-primary" id="dib-new-confirm" style="width:100%;margin-top:10px;">Crear</button>
              ${S.layers.length ? `<p class="dib-hint">Esto reemplaza el dibujo actual -- si tenía cambios sin guardar, se pierden.</p>` : ""}
            </div>
          </div>
        </div>

        <div class="dib-modal-overlay hidden" id="dib-modal-guardados">
          <div class="dib-modal">
            <div class="dib-modal-header"><span>Mis dibujos</span><button type="button" class="dib-modal-close" data-close>${icon("close")}</button></div>
            <div class="dib-modal-body" id="dib-modal-guardados-body"></div>
          </div>
        </div>`;

        displayCanvas = document.getElementById("dib-canvas");
        displayCtx = displayCanvas.getContext("2d");
        marqueeCanvas = document.getElementById("dib-marquee");
        marqueeCtx = marqueeCanvas.getContext("2d");
        _cursorEl = document.getElementById("dib-brush-cursor");

        resizeCanvasesToDoc();
        applyTransform();
        redrawAll();
        renderLayers();
        wire();
        // FIX: antes esto era setTool("brush") a secas -- estaba bien
        // mientras render() corría UNA sola vez (al montar), pero ahora
        // las acciones de paletas (agregar color, nueva paleta, cambiar
        // de ámbito…) también llaman a render() para refrescar ese
        // panel, y resetear la herramienta a pincel de paso hubiera sido
        // una sorpresa si el usuario estaba con la goma o una forma
        // puesta. S.tool ya trae el valor correcto (arranca en "brush"
        // la primera vez, por el estado inicial de S).
        setTool(S.tool);
    }

    function wire() {
        root.querySelectorAll("[data-tool]").forEach(b => b.onclick = () => setTool(b.dataset.tool));
        document.getElementById("dib-undo").onclick = undo;
        document.getElementById("dib-redo").onclick = redo;
        document.getElementById("dib-deselect").onclick = () => { S.selection = null; drawMarquee(); };
        document.getElementById("dib-copy").onclick = copySelection;
        document.getElementById("dib-cut").onclick = cutSelection;
        document.getElementById("dib-paste").onclick = pasteClipboard;
        document.getElementById("dib-zoom-in").onclick = () => setZoom(S.zoom * 1.25);
        document.getElementById("dib-zoom-out").onclick = () => setZoom(S.zoom / 1.25);
        document.getElementById("dib-zoom-reset").onclick = () => { S.panX = 0; S.panY = 0; setZoom(1); };

        document.getElementById("dib-title").oninput = e => { S.titulo = e.target.value; };
        document.getElementById("dib-new-btn").onclick = abrirModalNuevo;
        document.getElementById("dib-open-btn").onclick = abrirModalGuardados;
        document.getElementById("dib-save-btn").onclick = guardarDisco;
        document.getElementById("dib-export-btn").onclick = exportPng;
        document.getElementById("dib-import-btn").onclick = () => document.getElementById("dib-import-file").click();
        document.getElementById("dib-import-file").onchange = e => {
            const file = e.target.files && e.target.files[0];
            if (file) importImageAsLayer(file);
            e.target.value = "";
        };

        document.getElementById("dib-size").oninput = e => { S.brush.size = parseInt(e.target.value, 10); document.getElementById("dib-size-val").textContent = S.brush.size + "px"; };
        document.getElementById("dib-opacity").oninput = e => { S.brush.opacity = parseInt(e.target.value, 10) / 100; document.getElementById("dib-opacity-val").textContent = e.target.value + "%"; };
        document.getElementById("dib-hardness").oninput = e => { S.brush.hardness = parseInt(e.target.value, 10) / 100; document.getElementById("dib-hardness-val").textContent = e.target.value + "%"; };
        document.getElementById("dib-color").oninput = e => setBrushColor(e.target.value);

        // ── Rueda de colores + paletas (por proyecto o globales) ─────────
        document.getElementById("dib-wheel-toggle").onclick = () => {
            const pop = document.getElementById("dib-wheel-pop");
            if (pop.classList.contains("hidden")) {
                openFloatingPopover(pop, document.getElementById("dib-wheel-toggle"));
                wireColorWheel(document.getElementById("dib-wheel"), document.getElementById("dib-wheel-value"));
            } else {
                closeFloatingPopover(pop);
            }
        };
        root.querySelectorAll("[data-scope]").forEach(btn => btn.onclick = () => {
            if (S.paletaScope === btn.dataset.scope) return;
            S.paletaScope = btn.dataset.scope;
            S.paletaActivaIdx = 0;
            render();
        });
        const $pal = id => document.getElementById(id);
        $pal("dib-palette-select").onchange = e => { S.paletaActivaIdx = parseInt(e.target.value, 10); render(); };
        $pal("dib-palette-new").onclick = () => {
            const list = currentPaletteList();
            const nombre = prompt("Nombre de la nueva paleta:", `Paleta ${list.length + 1}`);
            if (nombre === null) return;
            list.push(nuevaPaleta(nombre.trim() || `Paleta ${list.length + 1}`));
            S.paletaActivaIdx = list.length - 1;
            persistPaletteList(); render();
        };
        $pal("dib-palette-del").onclick = () => {
            const list = currentPaletteList();
            if (list.length <= 1) return;
            if (!confirm(`¿Eliminar la paleta "${paletaActiva().nombre}"?`)) return;
            list.splice(S.paletaActivaIdx, 1);
            S.paletaActivaIdx = Math.max(0, S.paletaActivaIdx - 1);
            persistPaletteList(); render();
        };
        // NUEVO (pedido del usuario -- "paletas que se pueden tener por
        // proyecto o guardar de manera global"): puente entre los dos
        // ámbitos -- copia (no mueve) la paleta activa al OTRO lado, para
        // no tener que rearmarla a mano si quieres reusar la de este
        // dibujo en todos los demás, o al revés.
        $pal("dib-palette-copy").onclick = () => {
            const pal = paletaActiva();
            if (!pal) return;
            // Copia HACIA el ámbito contrario del que está mostrando el
            // selector ahora mismo -- si el otro es "proyecto", queda en
            // S.paletas (se guarda sola la próxima vez que se pise
            // "Guardar", igual que cualquier otro campo del documento).
            const destino = S.paletaScope === "global" ? S.paletas : globalPalettes;
            const copia = { ...nuevaPaleta(pal.nombre), colores: [...pal.colores] };
            destino.push(copia);
            if (S.paletaScope === "proyecto") saveGlobalPalettes();
            notify(`Se copió "${pal.nombre}" a ${S.paletaScope === "global" ? "este dibujo" : "las paletas globales"}.`);
        };
        $pal("dib-palette-add").onclick = () => {
            const pal = paletaActiva();
            if (pal && !pal.colores.includes(S.brush.color)) { pal.colores.push(S.brush.color); persistPaletteList(); render(); }
        };
        $pal("dib-palette-import-text").onclick = () => {
            const texto = prompt("Pega aquí cualquier texto con colores en formato #hex (ej: #ff0000, #00ff00…) -- se detectan todos automáticamente:");
            if (!texto) return;
            const hexes = extractHexFromText(texto);
            if (!hexes.length) { alert("No encontré ningún color en formato #hex en ese texto."); return; }
            const pal = paletaActiva();
            hexes.forEach(h => { if (!pal.colores.includes(h)) pal.colores.push(h); });
            persistPaletteList(); render();
            notify(`Se agregaron ${hexes.length} color${hexes.length === 1 ? "" : "es"} a "${pal.nombre}".`);
        };
        $pal("dib-palette-import-img").onclick = () => $pal("dib-palette-file").click();
        $pal("dib-palette-file").onchange = async e => {
            const file = e.target.files && e.target.files[0];
            if (!file) return;
            try {
                const hexes = await extractPaletteFromImage(file, 8);
                const pal = paletaActiva();
                hexes.forEach(h => { if (!pal.colores.includes(h)) pal.colores.push(h); });
                persistPaletteList(); render();
                notify(`Se sacaron ${hexes.length} colores dominantes de la imagen y se agregaron a "${pal.nombre}".`);
            } catch (err) { alert("No se pudo leer esa imagen."); }
            e.target.value = "";
        };
        root.querySelectorAll("[data-pal]").forEach(btn => {
            btn.onclick = () => setBrushColor(btn.style.background ? rgbCssToHex(btn.style.background) : S.brush.color);
            btn.oncontextmenu = ev => {
                ev.preventDefault();
                paletaActiva().colores.splice(parseInt(btn.dataset.pal, 10), 1);
                persistPaletteList(); render();
            };
        });

        document.getElementById("dib-adjust-bc").onclick = () => openAdjustDialog("bc");
        document.getElementById("dib-adjust-hsl").onclick = () => openAdjustDialog("hsl");
        document.getElementById("dib-adjust-invert").onclick = () => applyInstantAdjustment("invert");
        document.getElementById("dib-adjust-gray").onclick = () => applyInstantAdjustment("gray");
        document.getElementById("dib-adjust-blur").onclick = () => openAdjustDialog("blur");
        document.getElementById("dib-adjust-sharpen").onclick = () => applyInstantAdjustment("sharpen");

        document.getElementById("dib-layer-add").onclick = addLayer;
        document.getElementById("dib-layer-add-vector").onclick = addVectorLayer;
        document.getElementById("dib-layer-dup").onclick = duplicateLayer;
        document.getElementById("dib-layer-del").onclick = deleteLayer;
        document.getElementById("dib-layer-up").onclick = () => moveLayer(1);
        document.getElementById("dib-layer-down").onclick = () => moveLayer(-1);
        document.getElementById("dib-layer-rasterize").onclick = rasterizeLayer;

        // ── Panel del objeto vectorial seleccionado ──────────────────────
        // NUEVO: oninput = vista previa en vivo mientras se arrastra el
        // selector nativo de color; onchange (se dispara UNA vez, al
        // soltar/cerrar el picker) cierra el "gesto" para que el PRÓXIMO
        // cambio de color abra su propio paso de deshacer -- mismo
        // criterio que los sliders de Ajustes.
        let objColorHistoryPushed = false;
        document.getElementById("dib-obj-color").oninput = e => {
            const layer = S.layers[S.activeLayer];
            const obj = layer && layer.objects && layer.objects.find(o => o.id === _selectedObjectId);
            if (!obj) return;
            if (!objColorHistoryPushed) { pushVectorHistory(S.activeLayer); objColorHistoryPushed = true; }
            obj.color = e.target.value;
            document.getElementById("dib-obj-color-current").style.background = obj.color;
            renderVectorLayer(layer);
            redrawAll();
        };
        document.getElementById("dib-obj-color").onchange = () => { objColorHistoryPushed = false; renderLayers(); };
        document.getElementById("dib-obj-delete").onclick = deleteSelectedObject;

        // ── Panel de recorte ──────────────────────────────────────────────
        document.getElementById("dib-crop-apply").onclick = applyCrop;
        document.getElementById("dib-crop-cancel").onclick = cancelCrop;

        // ── Panel de degradado ──────────────────────────────────────────
        root.querySelectorAll("[data-gradtype]").forEach(btn => btn.onclick = () => {
            S.gradient.type = btn.dataset.gradtype;
            root.querySelectorAll("[data-gradtype]").forEach(b => b.classList.toggle("active", b === btn));
        });
        document.getElementById("dib-grad-fade").onchange = e => {
            S.gradient.fade = e.target.checked;
            document.getElementById("dib-grad-end-row").classList.toggle("hidden", S.gradient.fade);
        };
        document.getElementById("dib-grad-end").oninput = e => {
            S.gradient.endColor = e.target.value;
            document.getElementById("dib-grad-end-current").style.background = e.target.value;
        };

        root.querySelectorAll(".dib-modal-close, [data-close]").forEach(b => b.onclick = () => b.closest(".dib-modal-overlay").classList.add("hidden"));
        root.querySelectorAll(".dib-modal-overlay").forEach(ov => ov.onclick = e => { if (e.target === ov) ov.classList.add("hidden"); });
        root.querySelectorAll("[data-w][data-h]").forEach(b => b.onclick = () => {
            document.getElementById("dib-new-w").value = b.dataset.w;
            document.getElementById("dib-new-h").value = b.dataset.h;
        });
        document.getElementById("dib-new-confirm").onclick = () => {
            const w = Math.max(16, Math.min(8000, parseInt(document.getElementById("dib-new-w").value, 10) || 1280));
            const h = Math.max(16, Math.min(8000, parseInt(document.getElementById("dib-new-h").value, 10) || 720));
            nuevoDocumento(w, h);
            resizeCanvasesToDoc();
            applyTransform();
            redrawAll(); renderLayers();
            document.getElementById("dib-title").value = S.titulo;
            document.getElementById("dib-modal-nuevo").classList.add("hidden");
        };

        displayCanvas.addEventListener("pointerdown", onPointerDown);
        // NUEVO (herramienta "Texto"): doble clic sobre un objeto de
        // texto YA existente (con "Seleccionar objeto" activa) reabre el
        // mismo cuadro flotante de edición para cambiar el contenido --
        // mismo gesto que cualquier editor con texto editable.
        displayCanvas.addEventListener("dblclick", e => {
            if (S.tool !== "object") return;
            const layer = S.layers[S.activeLayer];
            if (!layer || layer.type !== "vector") return;
            const pt = canvasPointFromEvent(e);
            const hit = hitTestObject(layer, pt);
            if (hit && hit.kind === "text") beginTextEdit(pt, hit);
        });
        // NUEVO (optimización -- "se siente lento desde que se abre la
        // app"): estos 3 listeners viven en `window` (hacen falta ahí --
        // el trazo sigue aunque el mouse se salga del canvas a mitad de
        // pincelada), no en el canvas -- sin este freno de visibilidad
        // corrían su lógica completa (cálculo de punto de lienzo,
        // reposicionar el anillo) en CADA movimiento del mouse en TODA la
        // app, dibujando o no, se viera Dibujo o no.
        function isDibujoVisible() { return !!root && root.style.display !== "none"; }
        // FIX: `render()` (y por lo tanto `wire()`) ya NO corre una sola
        // vez por sesión -- las acciones de paletas la vuelven a llamar
        // para refrescar ese panel del dock (ver paletaActiva() y sus
        // usos más abajo). Re-registrar estos 3 en `window` en cada
        // llamada los iría acumulando para siempre (cada uno disparando
        // su lógica una vez más por cada wire() pasado) -- este freno,
        // igual que el de "_dibKeysWired" más abajo, los deja pegados
        // una única vez pase lo que pase.
        if (!window._dibPointerWired) {
            window._dibPointerWired = true;
            window.addEventListener("pointermove", e => {
                if (!isDibujoVisible()) return;
                _lastClientX = e.clientX; _lastClientY = e.clientY;
                if (_resizingBrush) { updateBrushResize(e); return; }
                onPointerMove(e); positionBrushCursor(e);
            });
            window.addEventListener("pointerup", e => { if (isDibujoVisible()) onPointerUp(e); });
            // NUEVO: red de seguridad para el redimensionado con F -- si
            // el clic de confirmar/cancelar cae FUERA del lienzo (p.ej.
            // sobre el dock), el pointerdown propio de #dib-canvas nunca
            // llega a dispararse. Este listener en window corre en fase
            // de burbuja DESPUÉS del de displayCanvas -- si el clic sí
            // fue sobre el lienzo, ese handler ya puso _resizingBrush en
            // false y esto no hace nada.
            window.addEventListener("pointerdown", e => {
                if (!isDibujoVisible()) return;
                if (_resizingBrush) { e.preventDefault(); endBrushResize(e.button !== 2); }
            });
        }

        // Ctrl+rueda -- zoom centrado en la vista (simplificado -- no
        // recalcula el punto exacto bajo el cursor para mantenerlo fijo,
        // alcanza para un primer paso). Rueda sola sobre el lienzo no hace
        // nada especial -- el handler global de sliders (main.js) ignora
        // esto porque no es un <input type="range">.
        document.getElementById("dib-canvas-area").addEventListener("wheel", e => {
            if (!e.ctrlKey) return;
            e.preventDefault();
            setZoom(S.zoom * (e.deltaY < 0 ? 1.1 : 0.9));
        }, { passive: false });

        if (!window._dibKeysWired) {
            window._dibKeysWired = true;
            document.addEventListener("keydown", e => {
                // FIX (bug de foco -- mismo motivo que el freno de arriba
                // en los listeners de pointer): root.isConnected es SIEMPRE
                // true para una herramienta persistente oculta (sigue en
                // el DOM, solo con display:none) -- sin chequear
                // visibilidad de verdad, apretar "b"/"e"/"g"/etc. en
                // CUALQUIER otra herramienta cambiaba en silencio la
                // herramienta activa de Dibujo de fondo.
                if (!isDibujoVisible()) return;
                const tag = (e.target.tagName || "").toLowerCase();
                if (tag === "input" || tag === "textarea" || e.target.isContentEditable) return;
                // NUEVO (atajo -- "que ya tiene el de storyboard"): barra
                // espaciadora sostenida = panear arrastrando, sin tener
                // que cambiar a la herramienta "Mover".
                if (e.code === "Space") {
                    if (!_spaceHeld) { _spaceHeld = true; updateCanvasCursor(); }
                    e.preventDefault();
                    return;
                }
                if (e.ctrlKey && e.key.toLowerCase() === "z") { e.preventDefault(); e.shiftKey ? redo() : undo(); return; }
                if (e.ctrlKey && e.key.toLowerCase() === "y") { e.preventDefault(); redo(); return; }
                // NUEVO (pedido del usuario -- "lo mas profesional posible...
                // Affinity/Photoshop"): copiar/cortar/pegar el contenido de
                // la selección -- mismos atajos universales de siempre.
                if (e.ctrlKey && e.key.toLowerCase() === "c") { e.preventDefault(); copySelection(); return; }
                if (e.ctrlKey && e.key.toLowerCase() === "x") { e.preventDefault(); cutSelection(); return; }
                if (e.ctrlKey && e.key.toLowerCase() === "v") { e.preventDefault(); pasteClipboard(); return; }
                // NUEVO: Escape deselecciona el objeto vectorial elegido;
                // Supr/Backspace lo borra -- mismo par de atajos que
                // cualquier editor con objetos seleccionables.
                if (S.tool === "object" && _selectedObjectId) {
                    if (e.key === "Escape") { deselectObject(); return; }
                    if (e.key === "Delete" || e.key === "Backspace") { e.preventDefault(); deleteSelectedObject(); return; }
                }
                // NUEVO: mismo par Escape/Enter que cualquier herramienta
                // de recorte de verdad -- Escape descarta el recuadro
                // marcado, Enter confirma sin tener que ir hasta el botón.
                if (S.tool === "crop") {
                    if (e.key === "Escape") { cancelCrop(); return; }
                    if (e.key === "Enter" && _cropRect) { e.preventDefault(); applyCrop(); return; }
                }
                // NUEVO (atajo -- "que ya tiene el de storyboard"): F
                // redimensiona el pincel en vivo -- una segunda F lo
                // confirma (ver beginBrushResize/endBrushResize).
                if (e.key.toLowerCase() === "f") {
                    if (_resizingBrush) endBrushResize(true); else beginBrushResize();
                    return;
                }
                if (e.ctrlKey || e.metaKey || e.altKey) return;
                const map = { b: "brush", e: "eraser", m: "select", l: "lasso", w: "wand", v: "move", g: "bucket", u: "gradient", r: "rect", o: "ellipse", n: "line", t: "object", c: "crop", x: "text" };
                if (map[e.key.toLowerCase()]) setTool(map[e.key.toLowerCase()]);
            });
            document.addEventListener("keyup", e => {
                if (e.code === "Space") { _spaceHeld = false; updateCanvasCursor(); }
            });
        }
    }

    registerRenderer("dibujo", {
        async render(tool, area) {
            toolOutput.style.display = "none";
            area.style.cssText = "flex:1;min-height:0;overflow:hidden;display:flex;flex-direction:column;padding:0;border:none;";
            root = area;
            if (!S.layers.length) { nuevoDocumento(S.width, S.height); globalPalettes = loadGlobalPalettes(); }
            await preloadIcons();
            render();
        },
        onOutput() {},
        onDone() {},
    });
})();
