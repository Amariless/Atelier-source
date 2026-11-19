// storyboard.js: Documento "Storyboard": una secuencia de paneles, cada
// uno con un dibujo por capas (canvas propio, con pinceles, goma, gotero,
// relleno, lazo, formas, rueda de colores, paleta guardada y variaciones
// de color) más metadata de escena/plano/acción/voz off. Ver
// window.GDD_DOCS en ui.js.
//
// Cada panel guarda sus capas como PNG embebido (data URL) dentro del
// mismo JSON del proyecto -- nada de archivos sueltos que se puedan
// perder o desincronizar del proyecto.
//
// NOTA para el futuro (pedido del usuario -- "que este sistema pueda ser
// usado después para una herramienta sola de dibujo"): todo el motor de
// dibujo (capas, pinceles, formas, paleta, rueda de colores) vive en
// funciones separadas de la lógica específica de "panel de storyboard"
// (metadata de escena/plano/duración) a propósito, para poder extraerlo
// más adelante sin tener que desenredar demasiado.
(function () {
    const U = window.GDD_DOCS.utils;
    const AUTOSAVE_KEY = "alejo-gdd-storyboard-autosave";
    // NUEVO (pedido del usuario -- "permite elegir la resolución del panel
    // en pantalla"): antes era una constante fija -- ahora es por
    // proyecto (S.resolucion), con presets + tamaño a medida. Cambiarla
    // reescala automáticamente lo ya dibujado (cada capa se recarga desde
    // su PNG guardado, que ya se estira al tamaño que tenga el canvas en
    // ese momento).
    let CW = 480, CH = 270; // resolución interna de cada panel
    const RES_PRESETS = [
        ["480x270", 480, 270, "480×270 (16:9)"], ["640x360", 640, 360, "640×360 (16:9)"], ["960x540", 960, 540, "960×540 (16:9)"],
        ["400x300", 400, 300, "400×300 (4:3)"], ["600x450", 600, 450, "600×450 (4:3)"],
        ["480x480", 480, 480, "480×480 (1:1)"], ["270x480", 270, 480, "270×480 (9:16, vertical)"],
    ];
    const DOCK_KEY = "alejo-sb-dock-collapsed";

    const S = {
        titulo: "", autor: "",
        paneles: [],
        activaIdx: 0,
        archivoActual: null,
        // Varias paletas NOMBRADAS (no solo una lista corrida) --
        // se pueden crear a mano, importar desde texto (busca "#hex") o
        // desde una imagen (colores dominantes), y se guardan con el
        // proyecto.
        paletas: [{ id: "p1", nombre: "Paleta 1", colores: [] }],
        paletaActivaIdx: 0,
        resolucion: { w: 480, h: 270 },
    };
    let root = null;
    let saveDebounce = null;

    // ── Estado de la herramienta de dibujo (compartido entre paneles) ───
    const tool = { kind: "brush-soft", size: 14, color: "#1a1a1a" };
    let drawing = false;
    let lastX = 0, lastY = 0;
    let undoStack = []; // { layerIdx, data: ImageData } -- Ctrl+Z / botón Deshacer

    const view = { scale: 1, offsetX: 0, offsetY: 0 };
    let panning = false, panStartX = 0, panStartY = 0, panOrigOX = 0, panOrigOY = 0;
    let spaceHeld = false, altHeld = false;

    // Redimensionar el pincel sosteniendo F -- moviendo el mouse
    // cambia el tamaño (con un círculo de previsualización alrededor del
    // cursor), clic izquierdo o F de nuevo confirma, clic derecho cancela.
    const resizeBrush = { active: false, startX: 0, startSize: 14 };

    // NUEVO (pedido del usuario -- "reemplaza los 3 botones de formas por
    // uno que despliegue las opciones al mantenerlo presionado"): rect/
    // ellipse/line pasan a compartir UN espacio en la grilla -- el botón
    // principal siempre repite la última forma usada (clic directo = usar
    // esa de nuevo, sin abrir nada), y una flechita chiquita al lado abre
    // un popover angosto para elegir otra. Mismo criterio que el selector
    // de forma de Photoshop/GIMP.
    const SHAPE_TOOLS = ["rect", "ellipse", "line"];
    let lastShapeTool = "rect";

    // Capas por panel -- cada capa es un <canvas> en memoria (no en
    // el DOM), compuestas sobre el <canvas> visible en cada cambio.
    let layerCanvases = [];

    // los atajos por defecto son estos -- se sobreescriben con lo que haya
    // en GeneradorGDD/config.json (storyboard_shortcuts, editable desde
    // Settings > Documentos de Diseño) al montar la herramienta.
    const TOOL_KEYS_DEFAULT = { "brush-soft": "b", "brush-hard": "h", smudge: "m", eraser: "e", bucket: "g", lasso: "l", rect: "r", ellipse: "o", line: "v", select: "s", wand: "w", move: "x", gradient: "d", text: "t" };
    let TOOL_KEYS = invertShortcuts(TOOL_KEYS_DEFAULT);
    function invertShortcuts(byTool) {
        const out = {};
        Object.entries(byTool).forEach(([tool, letter]) => { if (letter) out[letter.toLowerCase()] = tool; });
        return out;
    }
    async function loadShortcutsConfig() {
        try {
            const toolsDir = await invoke("get_user_data_dir");
            const path = `${toolsDir}/GeneradorGDD/config.json`;
            if (!(await invoke("fs_exists", { path }))) return;
            const bytes = await invoke("fs_read_file", { path });
            const cfg = JSON.parse(U.bytesToStr(bytes));
            if (cfg.storyboard_shortcuts) {
                const merged = { ...TOOL_KEYS_DEFAULT, ...cfg.storyboard_shortcuts };
                TOOL_KEYS = invertShortcuts(merged);
                TOOLS_META.forEach(t => { t[3] = (merged[t[0]] || TOOL_KEYS_DEFAULT[t[0]]).toUpperCase(); });
            }
        } catch (e) {}
    }
    const TOOLS_META = [
        ["brush-soft", "brush", "Pincel suave", "B"],
        ["brush-hard", "edit", "Pincel duro", "H"],
        ["smudge", "blend", "Mezclar / difuminar", "M"],
        ["eraser", "eraser", "Goma de borrar", "E"],
        ["bucket", "format_color_fill", "Relleno (cubo)", "G"],
        ["lasso", "gesture", "Lazo (Alt = borrar el área)", "L"],
        ["rect", "crop_square", "Rectángulo relleno", "R"],
        ["ellipse", "circle", "Elipse rellena", "O"],
        ["line", "horizontal_rule", "Línea recta", "V"],
        ["select", "select_all", "Selección rectangular (Shift suma a la anterior)", "S"],
        ["wand", "auto_fix_high", "Varita mágica (Shift suma a la anterior)", "W"],
        ["move", "open_with", "Mover la selección o la capa", "X"],
        ["gradient", "gradient", "Degradado (Shift = radial)", "D"],
        ["text", "text_fields", "Texto", "T"],
    ];
    const BLEND_MODES = [
        ["normal", "Normal", "source-over"], ["multiply", "Multiplicar", "multiply"], ["screen", "Trama", "screen"],
        ["overlay", "Superponer", "overlay"], ["darken", "Oscurecer", "darken"], ["lighten", "Aclarar", "lighten"],
        ["color-dodge", "Sobreexponer", "color-dodge"], ["color-burn", "Subexponer", "color-burn"],
        ["hard-light", "Luz fuerte", "hard-light"], ["soft-light", "Luz suave", "soft-light"],
        ["difference", "Diferencia", "difference"], ["exclusion", "Exclusión", "exclusion"],
        ["hue", "Tono", "hue"], ["saturation", "Saturación", "saturation"], ["color", "Color", "color"], ["luminosity", "Luminosidad", "luminosity"],
    ];
    function compositeOpFor(blend) { const m = BLEND_MODES.find(b => b[0] === blend); return m ? m[2] : "source-over"; }

    function nuevaCapa(nombre) {
        return { id: "l" + Date.now().toString(36) + Math.random().toString(36).slice(2, 7), nombre: nombre || "Capa", imagen: null, opacidad: 100, blend: "normal", visible: true };
    }
    function nuevoPanel() {
        return { layers: [nuevaCapa("Capa 1")], activeLayer: 0, escena: "", plano: "", accion: "", vozOff: "", duracion: 2 };
    }
    // Migración de paneles guardados con el modelo viejo (un solo
    // "imagen" plano, sin capas, con "caption" genérico) al modelo nuevo.
    function migratePanel(p) {
        if (!p.layers || !p.layers.length) {
            const capa = nuevaCapa("Capa 1");
            capa.imagen = p.imagen || null;
            p.layers = [capa];
        }
        if (p.activeLayer === undefined || p.activeLayer >= p.layers.length) p.activeLayer = 0;
        if (p.escena === undefined) p.escena = "";
        if (p.plano === undefined) p.plano = "";
        if (p.accion === undefined) p.accion = p.caption || "";
        if (p.vozOff === undefined) p.vozOff = "";
        if (p.duracion === undefined) p.duracion = 2;
        delete p.imagen;
        delete p.caption;
        return p;
    }
    function migrateAll() {
        S.paneles.forEach(migratePanel);
        // migración desde el modelo viejo (una sola lista sin nombre, sin
        // "paletas" plural) a la lista de paletas nombradas.
        if (Array.isArray(S.paletaGuardada) && S.paletaGuardada.length && !Array.isArray(S.paletas)) {
            S.paletas = [{ id: "p1", nombre: "Paleta 1", colores: S.paletaGuardada }];
        }
        delete S.paletaGuardada;
        if (!Array.isArray(S.paletas) || !S.paletas.length) S.paletas = [{ id: "p1", nombre: "Paleta 1", colores: [] }];
        if (S.paletaActivaIdx === undefined || S.paletaActivaIdx >= S.paletas.length) S.paletaActivaIdx = 0;
        if (!S.resolucion || !S.resolucion.w || !S.resolucion.h) S.resolucion = { w: 480, h: 270 };
        CW = S.resolucion.w; CH = S.resolucion.h;
    }
    function applyResolution(w, h) {
        w = Math.max(32, Math.min(2000, Math.round(w) || CW));
        h = Math.max(32, Math.min(2000, Math.round(h) || CH));
        S.resolucion = { w, h };
        CW = w; CH = h;
        scheduleAutosave();
        render();
    }
    function panelPreviewTxt(p) {
        const partes = [];
        if (p.escena) partes.push(`Esc.${p.escena}`);
        if (p.plano) partes.push(`Pl.${p.plano}`);
        const txt = (p.accion || p.vozOff || "").slice(0, 24);
        return (partes.length ? partes.join(" ") + ": " : "") + (txt || "(sin descripción)");
    }

    function scheduleAutosave() {
        clearTimeout(saveDebounce);
        saveDebounce = setTimeout(() => { try { localStorage.setItem(AUTOSAVE_KEY, JSON.stringify(S)); } catch (e) {} }, 500);
    }
    function loadAutosave() {
        try {
            const raw = localStorage.getItem(AUTOSAVE_KEY);
            if (!raw) return false;
            Object.assign(S, JSON.parse(raw));
            return true;
        } catch (e) { return false; }
    }

    // ── Capas: canvases en memoria + composición ────────────────────────
    function activePanel() { return S.paneles[S.activaIdx]; }
    function buildLayerCanvases(panel) {
        layerCanvases = panel.layers.map(layer => {
            const c = document.createElement("canvas");
            c.width = CW; c.height = CH;
            if (layer.imagen) {
                const img = new Image();
                img.onload = () => { c.getContext("2d").drawImage(img, 0, 0, CW, CH); compositeLayers(); };
                img.src = layer.imagen;
            }
            return c;
        });
    }
    function activeLayerCanvas() {
        const p = activePanel();
        if (!p) return null;
        return layerCanvases[p.activeLayer] || null;
    }
    function activeLayerCtx() {
        const c = activeLayerCanvas();
        return c ? c.getContext("2d") : null;
    }
    function isActiveLayerLocked() {
        const p = activePanel();
        const layer = p && p.layers[p.activeLayer];
        return !!(layer && layer.visible === false);
    }
    function compositeLayers() {
        const p = activePanel();
        const dispCnv = root && root.querySelector("#sb-canvas");
        if (!p || !dispCnv) return;
        const dctx = dispCnv.getContext("2d");
        dctx.save();
        dctx.globalAlpha = 1; dctx.globalCompositeOperation = "source-over";
        dctx.clearRect(0, 0, CW, CH);
        dctx.fillStyle = "#ffffff"; dctx.fillRect(0, 0, CW, CH);
        p.layers.forEach((layer, i) => {
            if (!layer.visible || !layerCanvases[i]) return;
            dctx.globalAlpha = Math.max(0, Math.min(1, (layer.opacidad ?? 100) / 100));
            dctx.globalCompositeOperation = compositeOpFor(layer.blend);
            dctx.drawImage(layerCanvases[i], 0, 0);
        });
        dctx.restore();
        if (overlayOn) {
            if (floatDraw) floatDraw(dctx);
            if (selValid() && sel.overlay) dctx.drawImage(sel.overlay, 0, 0);
        }
    }
    function saveActiveLayerToPanel() {
        if (typeof finishAdjustQuiet === "function") finishAdjustQuiet();
        const p = activePanel(); const c = activeLayerCanvas();
        if (!p || !c) return;
        try { p.layers[p.activeLayer].imagen = c.toDataURL("image/png"); } catch (e) {}
    }
    function saveAllLayersToPanel() {
        if (typeof finishAdjustQuiet === "function") finishAdjustQuiet();
        const p = activePanel();
        if (!p) return;
        p.layers.forEach((layer, i) => { if (layerCanvases[i]) { try { layer.imagen = layerCanvases[i].toDataURL("image/png"); } catch (e) {} } });
    }

    function canvasPoint(cnv, ev) {
        const r = cnv.getBoundingClientRect();
        const x = ((ev.clientX - r.left) / r.width) * CW;
        const y = ((ev.clientY - r.top) / r.height) * CH;
        return { x, y };
    }

    // ── Pinceles ─────────────────────────────────────────────────────
    function stampBrush(c, x, y) {
        if (tool.kind === "brush-hard") {
            c.globalAlpha = 1; c.fillStyle = tool.color;
            c.beginPath(); c.arc(x, y, tool.size / 2, 0, Math.PI * 2); c.fill();
        } else if (tool.kind === "brush-soft") {
            const r = tool.size / 2;
            const grad = c.createRadialGradient(x, y, 0, x, y, r);
            grad.addColorStop(0, tool.color);
            grad.addColorStop(1, hexToRgba(tool.color, 0));
            c.globalAlpha = 1; c.fillStyle = grad;
            c.beginPath(); c.arc(x, y, r, 0, Math.PI * 2); c.fill();
        } else if (tool.kind === "eraser") {
            c.save(); c.globalCompositeOperation = "destination-out"; c.globalAlpha = 1;
            c.beginPath(); c.arc(x, y, tool.size / 2, 0, Math.PI * 2); c.fill();
            c.restore();
        }
    }
    function hexToRgba(hex, alpha) {
        const m = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(hex) || [];
        const r = parseInt(m[1] || "00", 16), g = parseInt(m[2] || "00", 16), b = parseInt(m[3] || "00", 16);
        return `rgba(${r},${g},${b},${alpha})`;
    }
    function smudgeStep(c, srcCnv, x0, y0, x1, y1) {
        const r = Math.max(4, tool.size / 2);
        const size = r * 2;
        const sx = Math.max(0, Math.min(CW - size, x0 - r));
        const sy = Math.max(0, Math.min(CH - size, y0 - r));
        const dx = Math.max(0, Math.min(CW - size, x1 - r));
        const dy = Math.max(0, Math.min(CH - size, y1 - r));
        c.save();
        c.globalAlpha = 0.35;
        c.beginPath(); c.arc(x1, y1, r, 0, Math.PI * 2); c.clip();
        c.drawImage(srcCnv, sx, sy, size, size, dx, dy, size, size);
        c.restore();
    }
    // FIX (bug reportado -- "al mover el cursor rápido mientras se dibuja
    // se ven círculos individuales"): getCoalescedEvents() devuelve TODAS
    // las posiciones intermedias que el sistema operativo registró entre
    // un pointermove y el anterior -- sin esto, un movimiento rápido
    // "salta" directo al último punto y la interpolación entre dos puntos
    // muy separados deja huecos visibles entre estampados del pincel.
    function interpStamp(fn, x0, y0, x1, y1) {
        const dist = Math.hypot(x1 - x0, y1 - y0);
        const step = Math.max(0.75, tool.size / 6);
        const n = Math.max(1, Math.floor(dist / step));
        for (let i = 0; i <= n; i++) {
            const t = i / n;
            fn(x0 + (x1 - x0) * t, y0 + (y1 - y0) * t);
        }
    }
    function drawAt(x0, y0, x1, y1) {
        const c = activeLayerCtx();
        if (!c) return;
        if (tool.kind === "smudge") smudgeStep(c, activeLayerCanvas(), x0, y0, x1, y1);
        else interpStamp((x, y) => stampBrush(c, x, y), x0, y0, x1, y1);
    }

    // ── Relleno (cubo) ───────────────────────────────────────────────
    function hexToRgbArr(hex) {
        const m = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(hex) || [];
        return [parseInt(m[1] || "00", 16), parseInt(m[2] || "00", 16), parseInt(m[3] || "00", 16)];
    }
    function floodFill(ctx2d, startX, startY, fillHex) {
        if (startX < 0 || startY < 0 || startX >= CW || startY >= CH) return;
        const img = ctx2d.getImageData(0, 0, CW, CH);
        const data = img.data;
        const idx = (startY * CW + startX) * 4;
        const tR = data[idx], tG = data[idx + 1], tB = data[idx + 2], tA = data[idx + 3];
        const fill = hexToRgbArr(fillHex);
        const tol = 24;
        if (Math.abs(tR - fill[0]) < tol && Math.abs(tG - fill[1]) < tol && Math.abs(tB - fill[2]) < tol && Math.abs(tA - 255) < tol) return;
        const matches = i => Math.abs(data[i] - tR) <= tol && Math.abs(data[i + 1] - tG) <= tol && Math.abs(data[i + 2] - tB) <= tol && Math.abs(data[i + 3] - tA) <= tol;
        const stack = [[startX, startY]];
        const seen = new Uint8Array(CW * CH);
        while (stack.length) {
            const [x, y] = stack.pop();
            if (x < 0 || x >= CW || y < 0 || y >= CH) continue;
            const px = y * CW + x;
            if (seen[px]) continue;
            const i = px * 4;
            if (!matches(i)) continue;
            seen[px] = 1;
            data[i] = fill[0]; data[i + 1] = fill[1]; data[i + 2] = fill[2]; data[i + 3] = 255;
            stack.push([x + 1, y], [x - 1, y], [x, y + 1], [x, y - 1]);
        }
        ctx2d.putImageData(img, 0, 0);
    }

    // ── Lazo / formas (rectángulo, elipse, línea) ───────────────────────
    function renderLassoPreview(cnv, points) {
        compositeLayers();
        const dctx = cnv.getContext("2d");
        dctx.save(); dctx.strokeStyle = tool.color; dctx.lineWidth = 1.5; dctx.setLineDash([4, 3]);
        dctx.beginPath(); dctx.moveTo(points[0][0], points[0][1]);
        points.slice(1).forEach(([x, y]) => dctx.lineTo(x, y));
        dctx.stroke(); dctx.restore();
    }
    function renderShapePreview(cnv, kind, start, cur) {
        compositeLayers();
        const dctx = cnv.getContext("2d");
        dctx.save(); dctx.strokeStyle = tool.color; dctx.lineWidth = 1.5; dctx.setLineDash([4, 3]);
        dctx.beginPath();
        if (kind === "rect") dctx.rect(Math.min(start.x, cur.x), Math.min(start.y, cur.y), Math.abs(cur.x - start.x), Math.abs(cur.y - start.y));
        else if (kind === "ellipse") { const cx = (start.x + cur.x) / 2, cy = (start.y + cur.y) / 2; dctx.ellipse(cx, cy, Math.max(0.1, Math.abs(cur.x - start.x) / 2), Math.max(0.1, Math.abs(cur.y - start.y) / 2), 0, 0, Math.PI * 2); }
        else { dctx.moveTo(start.x, start.y); dctx.lineTo(cur.x, cur.y); }
        dctx.stroke(); dctx.restore();
    }
    function drawShapeFinal(c, kind, start, end) {
        c.save();
        c.fillStyle = tool.color; c.strokeStyle = tool.color; c.lineWidth = Math.max(2, tool.size / 3);
        c.beginPath();
        if (kind === "rect") { c.rect(Math.min(start.x, end.x), Math.min(start.y, end.y), Math.abs(end.x - start.x), Math.abs(end.y - start.y)); c.fill(); }
        else if (kind === "ellipse") { const cx = (start.x + end.x) / 2, cy = (start.y + end.y) / 2; c.ellipse(cx, cy, Math.max(0.1, Math.abs(end.x - start.x) / 2), Math.max(0.1, Math.abs(end.y - start.y) / 2), 0, 0, Math.PI * 2); c.fill(); }
        else { c.moveTo(start.x, start.y); c.lineTo(end.x, end.y); c.stroke(); }
        c.restore();
    }

    // ── Zoom / paneo del lienzo ──────────────────────────────────────
    function applyView(cnv) {
        cnv.style.transform = `translate(${view.offsetX}px, ${view.offsetY}px) scale(${view.scale})`;
        const label = root && root.querySelector("#sb-zoom-label");
        if (label) label.textContent = `${Math.round(view.scale * 100)}%`;
        window.AtelierStatus?.setContext("GeneradorGDD",
            `Storyboard · ${cnv.width}×${cnv.height} px · zoom ${Math.round(view.scale * 100)}%`);
    }
    // FIX (pedido del usuario -- "el botón que reinicia el zoom, cámbialo
    // de que pase al 100%, a que simplemente ocupe toda la pantalla
    // exacta"): en vez de solo volver a scale=1 (que depende de qué tan
    // grande sea la ventana en ese momento), mide el tamaño real del
    // contenedor y calcula el factor exacto para llenarlo por completo.
    function fitToScreen(cnv, wrap) {
        view.scale = 1; view.offsetX = 0; view.offsetY = 0;
        cnv.style.transform = "none";
        const natW = cnv.clientWidth, natH = cnv.clientHeight;
        const wrapW = wrap.clientWidth - 16, wrapH = wrap.clientHeight - 16;
        if (natW && natH && wrapW > 0 && wrapH > 0) {
            view.scale = Math.max(0.1, Math.min(wrapW / natW, wrapH / natH));
        }
        applyView(cnv);
    }
    function wireZoomPan(cnv, wrap) {
        wrap.onwheel = ev => {
            ev.preventDefault();
            const factor = ev.deltaY < 0 ? 1.12 : 1 / 1.12;
            view.scale = Math.max(0.25, Math.min(6, view.scale * factor));
            applyView(cnv);
        };
    }

    function sampleColorFromCanvas(cnv, ev) {
        const p = canvasPoint(cnv, ev);
        const x = Math.max(0, Math.min(CW - 1, Math.round(p.x)));
        const y = Math.max(0, Math.min(CH - 1, Math.round(p.y)));
        try {
            const d = cnv.getContext("2d").getImageData(x, y, 1, 1).data;
            if (d[3] === 0) return;
            setColor(rgbToHex(d[0], d[1], d[2]));
        } catch (e) {}
    }

    function pushUndo() {
        const p = activePanel(); const c = activeLayerCtx();
        if (!p || !c) return;
        try {
            undoStack.push({ layerIdx: p.activeLayer, data: c.getImageData(0, 0, CW, CH) });
            if (undoStack.length > 30) undoStack.shift();
        } catch (e) {}
    }
    function doUndo() {
        if (!undoStack.length) return;
        const { layerIdx, data } = undoStack.pop();
        const lc = layerCanvases[layerIdx];
        if (!lc) return;
        lc.getContext("2d").putImageData(data, 0, 0);
        saveAllLayersToPanel();
        compositeLayers();
        scheduleAutosave();
        updateThumb(S.activaIdx);
    }

    function updateThumb(i) {
        const p = S.paneles[i];
        const thumb = root && root.querySelector(`.sb-panel-item[data-idx="${i}"] img`);
        const cnv = i === S.activaIdx ? root && root.querySelector("#sb-canvas") : null;
        if (thumb && cnv) thumb.src = cleanDataUrl(cnv);
        else if (thumb && p && p.layers[0] && p.layers[0].imagen) thumb.src = p.layers[0].imagen;
    }

    // Cursor real de gotero (Alt sostenido) en vez de dejar el de
    // dibujo puesto -- mismo criterio que cualquier programa de dibujo.
    const EYEDROP_CURSOR = `url("data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="26" height="26" viewBox="0 0 26 26"><path d="M18 2l6 6-3.2 3.2-6-6z" fill="#fff" stroke="#000" stroke-width="1.6" stroke-linejoin="round"/><path d="M15 7.8L4 18.8v4.2h4.2L19.2 12" fill="#fff" stroke="#000" stroke-width="1.6" stroke-linejoin="round"/><circle cx="6.4" cy="21.6" r="1.4" fill="#000"/></svg>')}") 4 22, crosshair`;
    function updateCanvasCursor(cnv) {
        if (!cnv) return;
        if (panning) { cnv.style.cursor = "grabbing"; return; }
        if (altHeld) { cnv.style.cursor = EYEDROP_CURSOR; return; }
        if (spaceHeld) { cnv.style.cursor = "grab"; return; }
        cnv.style.cursor = "";
    }

    // ── Selección, mover, copiar/pegar, degradado, texto y ajustes ───────
    // Portado y simplificado desde la herramienta Dibujo (ya eliminada): una
    // selección es una máscara de píxeles del tamaño del panel (rectángulo,
    // varita mágica o combinación con Shift). Todo lo que se dibuja con una
    // selección activa queda recortado a ella.
    let sel = null;            // { mask, x, y, w, h, overlay, panel, cw, ch }
    let selClipboard = null;   // canvas con el recorte copiado
    let overlayOn = true;      // false mientras se exporta, para no hornear las hormigas
    let floatDraw = null;      // dibuja el contenido flotante al mover
    let adj = null;            // { base: ImageData, canvas } mientras se previsualizan ajustes
    tool.tol = 32;

    function makeSel(mask) {
        let x0 = CW, y0 = CH, x1 = -1, y1 = -1;
        for (let y = 0; y < CH; y++) {
            for (let x = 0; x < CW; x++) {
                if (!mask[y * CW + x]) continue;
                if (x < x0) x0 = x; if (x > x1) x1 = x;
                if (y < y0) y0 = y; if (y > y1) y1 = y;
            }
        }
        if (x1 < 0) return null;
        const s = { mask, x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1, panel: S.activaIdx, cw: CW, ch: CH, overlay: null };
        s.overlay = buildSelOverlay(s);
        return s;
    }
    function buildSelOverlay(s) {
        const cv = document.createElement("canvas"); cv.width = CW; cv.height = CH;
        const c = cv.getContext("2d");
        const img = c.createImageData(CW, CH), d = img.data, m = s.mask;
        for (let y = s.y; y < s.y + s.h; y++) {
            for (let x = s.x; x < s.x + s.w; x++) {
                const i = y * CW + x;
                if (!m[i]) continue;
                const edge = x === 0 || y === 0 || x === CW - 1 || y === CH - 1 || !m[i - 1] || !m[i + 1] || !m[i - CW] || !m[i + CW];
                const p = i * 4;
                if (edge) { const v = ((x + y) >> 2) & 1 ? 255 : 0; d[p] = d[p + 1] = d[p + 2] = v; d[p + 3] = 255; }
                else { d[p] = 70; d[p + 1] = 140; d[p + 2] = 255; d[p + 3] = 36; }
            }
        }
        c.putImageData(img, 0, 0);
        return cv;
    }
    function selValid() {
        if (sel && (sel.panel !== S.activaIdx || sel.cw !== CW || sel.ch !== CH)) sel = null;
        return !!sel;
    }
    function setSel(mask, additive) {
        if (additive && selValid()) { for (let i = 0; i < mask.length; i++) if (sel.mask[i]) mask[i] = 1; }
        sel = makeSel(mask);
        compositeLayers();
    }
    function deselect() { if (!sel) return; sel = null; compositeLayers(); }
    function maskRect(x0, y0, x1, y1) {
        const m = new Uint8Array(CW * CH);
        const ax = Math.max(0, Math.floor(Math.min(x0, x1))), bx = Math.min(CW, Math.ceil(Math.max(x0, x1)));
        const ay = Math.max(0, Math.floor(Math.min(y0, y1))), by = Math.min(CH, Math.ceil(Math.max(y0, y1)));
        for (let y = ay; y < by; y++) for (let x = ax; x < bx; x++) m[y * CW + x] = 1;
        return m;
    }
    function maskWand(ctx, sx, sy, tol) {
        sx = Math.max(0, Math.min(CW - 1, Math.round(sx))); sy = Math.max(0, Math.min(CH - 1, Math.round(sy)));
        const d = ctx.getImageData(0, 0, CW, CH).data;
        const m = new Uint8Array(CW * CH), seen = new Uint8Array(CW * CH);
        const o = (sy * CW + sx) * 4, r0 = d[o], g0 = d[o + 1], b0 = d[o + 2], a0 = d[o + 3];
        const close = i => { const p = i * 4; return Math.abs(d[p] - r0) + Math.abs(d[p + 1] - g0) + Math.abs(d[p + 2] - b0) + Math.abs(d[p + 3] - a0) <= tol * 2; };
        const stack = [sy * CW + sx]; seen[stack[0]] = 1;
        while (stack.length) {
            const i = stack.pop();
            if (!close(i)) continue;
            m[i] = 1;
            const x = i % CW, y = (i / CW) | 0;
            if (x > 0 && !seen[i - 1]) { seen[i - 1] = 1; stack.push(i - 1); }
            if (x < CW - 1 && !seen[i + 1]) { seen[i + 1] = 1; stack.push(i + 1); }
            if (y > 0 && !seen[i - CW]) { seen[i - CW] = 1; stack.push(i - CW); }
            if (y < CH - 1 && !seen[i + CW]) { seen[i + CW] = 1; stack.push(i + CW); }
        }
        return m;
    }
    // Restaura lo que quedó fuera de la selección usando la foto previa al trazo.
    function clampToSelection() {
        if (!selValid()) return;
        const st = undoStack[undoStack.length - 1], c = activeLayerCtx();
        if (!st || !c) return;
        const cur = c.getImageData(0, 0, CW, CH), d = cur.data, o = st.data.data, m = sel.mask;
        for (let i = 0, p = 0; i < m.length; i++, p += 4) {
            if (!m[i]) { d[p] = o[p]; d[p + 1] = o[p + 1]; d[p + 2] = o[p + 2]; d[p + 3] = o[p + 3]; }
        }
        c.putImageData(cur, 0, 0);
    }
    function afterEdit() { saveActiveLayerToPanel(); compositeLayers(); scheduleAutosave(); updateThumb(S.activaIdx); }

    function selectAll() { setSel(maskRect(0, 0, CW, CH)); }
    function invertSel() {
        const m = new Uint8Array(CW * CH);
        if (selValid()) { for (let i = 0; i < m.length; i++) m[i] = sel.mask[i] ? 0 : 1; } else m.fill(1);
        setSel(m);
    }
    function cutoutOf(mask, b) {
        const cv = document.createElement("canvas"); cv.width = b.w; cv.height = b.h;
        const c = cv.getContext("2d"), src = activeLayerCtx().getImageData(0, 0, CW, CH).data;
        const out = c.createImageData(b.w, b.h);
        for (let y = 0; y < b.h; y++) for (let x = 0; x < b.w; x++) {
            const i = (b.y + y) * CW + (b.x + x);
            if (!mask[i]) continue;
            const p = i * 4, q = (y * b.w + x) * 4;
            out.data[q] = src[p]; out.data[q + 1] = src[p + 1]; out.data[q + 2] = src[p + 2]; out.data[q + 3] = src[p + 3];
        }
        c.putImageData(out, 0, 0);
        return cv;
    }
    function clearMasked(mask) {
        const c = activeLayerCtx(), img = c.getImageData(0, 0, CW, CH), d = img.data;
        for (let i = 0; i < mask.length; i++) if (mask[i]) d[i * 4 + 3] = 0;
        c.putImageData(img, 0, 0);
    }
    function copySel() {
        if (!selValid()) { U.toast("No hay selección para copiar.", "warn"); return false; }
        selClipboard = cutoutOf(sel.mask, sel);
        U.toast("Copiado.", "ok");
        return true;
    }
    function cutSel() {
        if (isActiveLayerLocked()) return;
        if (!copySel()) return;
        pushUndo(); clearMasked(sel.mask); afterEdit();
    }
    function clearSel() {
        if (isActiveLayerLocked() || !selValid()) return;
        pushUndo(); clearMasked(sel.mask); afterEdit();
    }
    function pasteSel() {
        if (!selClipboard) { U.toast("No hay nada copiado.", "warn"); return; }
        if (isActiveLayerLocked()) { U.toast("Esta capa está oculta.", "warn"); return; }
        pushUndo();
        const w = selClipboard.width, h = selClipboard.height;
        const x = Math.round((CW - w) / 2), y = Math.round((CH - h) / 2);
        activeLayerCtx().drawImage(selClipboard, x, y);
        const d = selClipboard.getContext("2d").getImageData(0, 0, w, h).data;
        const m = new Uint8Array(CW * CH);
        for (let ry = 0; ry < h; ry++) for (let rx = 0; rx < w; rx++) {
            const gx = x + rx, gy = y + ry;
            if (gx < 0 || gy < 0 || gx >= CW || gy >= CH) continue;
            if (d[(ry * w + rx) * 4 + 3] > 0) m[gy * CW + gx] = 1;
        }
        setSel(m);
        afterEdit();
        selectTool("move");
    }

    // Mover: levanta los píxeles de la selección (o la capa entera) y los arrastra.
    let mv = null;
    function beginMove(p) {
        const c = activeLayerCtx(); if (!c) return false;
        pushUndo();
        const hasSel = selValid();
        const b = hasSel ? { x: sel.x, y: sel.y, w: sel.w, h: sel.h } : { x: 0, y: 0, w: CW, h: CH };
        const mask = hasSel ? sel.mask : new Uint8Array(CW * CH).fill(1);
        const floating = cutoutOf(mask, b);
        clearMasked(mask);
        mv = { floating, b, mask, hasSel, start: p, dx: 0, dy: 0 };
        floatDraw = dctx => { dctx.drawImage(mv.floating, mv.b.x + mv.dx, mv.b.y + mv.dy); };
        compositeLayers();
        return true;
    }
    function dragMove(p) { if (!mv) return; mv.dx = Math.round(p.x - mv.start.x); mv.dy = Math.round(p.y - mv.start.y); compositeLayers(); }
    function endMove() {
        if (!mv) return;
        const { floating, b, mask, hasSel, dx, dy } = mv;
        activeLayerCtx().drawImage(floating, b.x + dx, b.y + dy);
        if (hasSel) {
            const m = new Uint8Array(CW * CH);
            for (let y = 0; y < CH; y++) for (let x = 0; x < CW; x++) {
                if (!mask[y * CW + x]) continue;
                const nx = x + dx, ny = y + dy;
                if (nx >= 0 && ny >= 0 && nx < CW && ny < CH) m[ny * CW + nx] = 1;
            }
            sel = makeSel(m);
        }
        mv = null; floatDraw = null;
        afterEdit();
    }

    // Degradado: del color actual a transparente (Shift = radial).
    function applyGradient(a, b, radial) {
        const c = activeLayerCtx(); if (!c) return;
        const g = radial
            ? c.createRadialGradient(a.x, a.y, 0, a.x, a.y, Math.max(1, Math.hypot(b.x - a.x, b.y - a.y)))
            : c.createLinearGradient(a.x, a.y, b.x, b.y);
        g.addColorStop(0, tool.color);
        g.addColorStop(1, tool.color + "00");
        c.save(); c.fillStyle = g; c.fillRect(0, 0, CW, CH); c.restore();
    }
    function previewGradient(a, b) {
        compositeLayers();
        const dctx = root.querySelector("#sb-canvas").getContext("2d");
        dctx.save(); dctx.strokeStyle = "#fff"; dctx.lineWidth = 2; dctx.beginPath(); dctx.moveTo(a.x, a.y); dctx.lineTo(b.x, b.y); dctx.stroke();
        dctx.strokeStyle = "#000"; dctx.lineWidth = 1; dctx.stroke(); dctx.restore();
    }

    // Texto: una caja de escritura flotante sobre el lienzo; Enter lo estampa.
    function openTextBox(cnv, ev, p) {
        const host = cnv.parentElement;
        host.querySelectorAll(".sb-text-input").forEach(n => n.remove());
        const hr = host.getBoundingClientRect();
        const inp = document.createElement("input");
        inp.type = "text"; inp.className = "sb-text-input"; inp.placeholder = "Escribe y pulsa Enter";
        inp.style.left = (ev.clientX - hr.left) + "px"; inp.style.top = (ev.clientY - hr.top - 14) + "px";
        host.appendChild(inp);
        setTimeout(() => inp.focus(), 0);
        const close = () => inp.remove();
        inp.onkeydown = e => {
            e.stopPropagation();
            if (e.key === "Escape") { close(); return; }
            if (e.key !== "Enter") return;
            const txt = inp.value; close();
            if (!txt.trim()) return;
            pushUndo();
            const c = activeLayerCtx();
            c.save();
            c.font = `600 ${Math.max(12, Math.round(tool.size * 1.6))}px "Hanken Grotesk", sans-serif`;
            c.fillStyle = tool.color; c.textBaseline = "middle";
            c.fillText(txt, p.x, p.y);
            c.restore();
            clampToSelection();
            afterEdit();
        };
        inp.onblur = () => setTimeout(close, 120);
    }

    // Ajustes de imagen con vista previa en vivo sobre la capa activa.
    const adjVals = { brillo: 0, contraste: 0, saturacion: 0, tono: 0 };
    function adjustPixels(src, v) {
        const out = new Uint8ClampedArray(src.length);
        const b = v.brillo * 2.55, cc = v.contraste * 2.55, cf = (259 * (cc + 255)) / (255 * (259 - cc));
        const sat = 1 + v.saturacion / 100, th = v.tono * Math.PI / 180, cs = Math.cos(th), sn = Math.sin(th);
        const m = [
            .213 + cs * .787 - sn * .213, .715 - cs * .715 - sn * .715, .072 - cs * .072 + sn * .928,
            .213 - cs * .213 + sn * .143, .715 + cs * .285 + sn * .140, .072 - cs * .072 - sn * .283,
            .213 - cs * .213 - sn * .787, .715 - cs * .715 + sn * .715, .072 + cs * .928 + sn * .072,
        ];
        for (let i = 0; i < src.length; i += 4) {
            let r = src[i], g = src[i + 1], bl = src[i + 2];
            if (v.tono) { const nr = r * m[0] + g * m[1] + bl * m[2], ng = r * m[3] + g * m[4] + bl * m[5], nb = r * m[6] + g * m[7] + bl * m[8]; r = nr; g = ng; bl = nb; }
            if (v.saturacion) { const gr = .299 * r + .587 * g + .114 * bl; r = gr + (r - gr) * sat; g = gr + (g - gr) * sat; bl = gr + (bl - gr) * sat; }
            r = cf * (r + b - 128) + 128; g = cf * (g + b - 128) + 128; bl = cf * (bl + b - 128) + 128;
            out[i] = r; out[i + 1] = g; out[i + 2] = bl; out[i + 3] = src[i + 3];
        }
        return out;
    }
    function previewAdjust() {
        const p = activePanel(), cnvLayer = activeLayerCanvas();
        if (!p || !cnvLayer) return;
        if (!adj || adj.canvas !== cnvLayer) { const ctx = cnvLayer.getContext("2d"); adj = { canvas: cnvLayer, base: ctx.getImageData(0, 0, CW, CH) }; }
        const res = adjustPixels(adj.base.data, adjVals);
        if (selValid()) { for (let i = 0; i < sel.mask.length; i++) if (!sel.mask[i]) { const q = i * 4; res[q] = adj.base.data[q]; res[q + 1] = adj.base.data[q + 1]; res[q + 2] = adj.base.data[q + 2]; } }
        adj.canvas.getContext("2d").putImageData(new ImageData(res, CW, CH), 0, 0);
        compositeLayers();
    }
    function resetAdjustUI() {
        Object.keys(adjVals).forEach(k => { adjVals[k] = 0; const el = root && root.querySelector(`[data-adj="${k}"]`); if (el) el.value = 0; });
    }
    function finishAdjustQuiet() {
        if (!adj) return;
        const idx = layerCanvases.indexOf(adj.canvas);
        if (idx >= 0) { undoStack.push({ layerIdx: idx, data: adj.base }); if (undoStack.length > 30) undoStack.shift(); }
        adj = null; resetAdjustUI();
    }
    function commitAdjust() {
        if (!adj) return;
        finishAdjustQuiet(); afterEdit();
    }
    function cancelAdjust() {
        if (!adj) return;
        adj.canvas.getContext("2d").putImageData(adj.base, 0, 0);
        adj = null; resetAdjustUI(); compositeLayers();
    }
    function quickAdjust(kind) {
        commitAdjust();
        if (isActiveLayerLocked()) return;
        pushUndo();
        const c = activeLayerCtx(), img = c.getImageData(0, 0, CW, CH), d = img.data;
        for (let i = 0; i < d.length; i += 4) {
            if (selValid() && !sel.mask[i / 4]) continue;
            if (kind === "invert") { d[i] = 255 - d[i]; d[i + 1] = 255 - d[i + 1]; d[i + 2] = 255 - d[i + 2]; }
            else { const g = .299 * d[i] + .587 * d[i + 1] + .114 * d[i + 2]; d[i] = d[i + 1] = d[i + 2] = g; }
        }
        c.putImageData(img, 0, 0);
        afterEdit();
    }
    function cleanDataUrl(cnv) {
        const had = overlayOn; overlayOn = false; compositeLayers();
        const u = cnv.toDataURL("image/png");
        overlayOn = had; compositeLayers();
        return u;
    }

    function renderSelPreview(cnv, a, b) {
        compositeLayers();
        const dctx = cnv.getContext("2d");
        const x = Math.min(a.x, b.x), y = Math.min(a.y, b.y), w = Math.abs(b.x - a.x), h = Math.abs(b.y - a.y);
        dctx.save(); dctx.lineWidth = 1; dctx.setLineDash([4, 4]);
        dctx.strokeStyle = "#fff"; dctx.strokeRect(x + .5, y + .5, w, h);
        dctx.strokeStyle = "#000"; dctx.lineDashOffset = 4; dctx.strokeRect(x + .5, y + .5, w, h);
        dctx.restore();
    }

    function wireCanvas(cnv) {
        undoStack = [];
        let dragStart = null;
        let lassoPoints = null;
        let selAdd = false;

        cnv.onpointerdown = ev => {
            if (resizeBrush.active) return;
            if (ev.button === 1 || (ev.button === 0 && (ev.ctrlKey || spaceHeld))) {
                ev.preventDefault();
                panning = true;
                panStartX = ev.clientX; panStartY = ev.clientY;
                panOrigOX = view.offsetX; panOrigOY = view.offsetY;
                cnv.setPointerCapture(ev.pointerId);
                updateCanvasCursor(cnv);
                return;
            }
            if (ev.altKey) { sampleColorFromCanvas(cnv, ev); return; }

            // FIX (bug reportado -- "cuando una capa se desactiva con el
            // ojo, ya no se puede editar de ninguna forma... da una
            // advertencia y no dibuja nada"): antes se podía seguir
            // dibujando en una capa oculta sin darse cuenta -- ahora se
            // bloquea con un aviso, como en cualquier programa de dibujo.
            if (isActiveLayerLocked()) {
                U.toast("Esta capa está oculta -- activa el ojo para poder dibujar en ella.", "warn");
                return;
            }

            const p = canvasPoint(cnv, ev);
            commitAdjust();
            if (tool.kind === "select") { dragStart = p; selAdd = ev.shiftKey; drawing = true; cnv.setPointerCapture(ev.pointerId); return; }
            if (tool.kind === "wand") { const wc = activeLayerCtx(); if (wc) setSel(maskWand(wc, p.x, p.y, tool.tol), ev.shiftKey); return; }
            if (tool.kind === "move") { if (beginMove(p)) { drawing = true; cnv.setPointerCapture(ev.pointerId); } return; }
            if (tool.kind === "gradient") { pushUndo(); dragStart = p; drawing = true; cnv.setPointerCapture(ev.pointerId); return; }
            if (tool.kind === "text") { openTextBox(cnv, ev, p); return; }
            if (tool.kind === "bucket") {
                const c = activeLayerCtx();
                if (c) { pushUndo(); floodFill(c, Math.round(p.x), Math.round(p.y), tool.color); clampToSelection(); saveActiveLayerToPanel(); compositeLayers(); scheduleAutosave(); updateThumb(S.activaIdx); }
                return;
            }
            if (tool.kind === "lasso") {
                pushUndo(); lassoPoints = [[p.x, p.y]]; drawing = true; cnv.setPointerCapture(ev.pointerId); return;
            }
            if (tool.kind === "rect" || tool.kind === "ellipse" || tool.kind === "line") {
                pushUndo(); dragStart = p; drawing = true; cnv.setPointerCapture(ev.pointerId); return;
            }
            drawing = true;
            pushUndo();
            lastX = p.x; lastY = p.y;
            if (tool.kind !== "smudge") drawAt(p.x, p.y, p.x, p.y);
            clampToSelection();
            compositeLayers();
            cnv.setPointerCapture(ev.pointerId);
        };
        cnv.onpointermove = ev => {
            if (panning) {
                view.offsetX = panOrigOX + (ev.clientX - panStartX);
                view.offsetY = panOrigOY + (ev.clientY - panStartY);
                applyView(cnv);
                return;
            }
            if (!drawing) return;
            if (tool.kind === "select") { renderSelPreview(cnv, dragStart, canvasPoint(cnv, ev)); return; }
            if (tool.kind === "move") { dragMove(canvasPoint(cnv, ev)); return; }
            if (tool.kind === "gradient") { previewGradient(dragStart, canvasPoint(cnv, ev)); return; }
            if (tool.kind === "lasso") { const p = canvasPoint(cnv, ev); lassoPoints.push([p.x, p.y]); renderLassoPreview(cnv, lassoPoints); return; }
            if (tool.kind === "rect" || tool.kind === "ellipse" || tool.kind === "line") { renderShapePreview(cnv, tool.kind, dragStart, canvasPoint(cnv, ev)); return; }
            const events = (ev.getCoalescedEvents && ev.getCoalescedEvents()) || [ev];
            events.forEach(e2 => {
                const p = canvasPoint(cnv, e2);
                drawAt(lastX, lastY, p.x, p.y);
                lastX = p.x; lastY = p.y;
            });
            clampToSelection();
            compositeLayers();
        };
        const finish = ev => {
            if (panning) { panning = false; updateCanvasCursor(cnv); return; }
            if (!drawing) return;
            drawing = false;
            if (tool.kind === "select") {
                const q = ev && ev.clientX !== undefined ? canvasPoint(cnv, ev) : dragStart;
                if (Math.abs(q.x - dragStart.x) < 2 && Math.abs(q.y - dragStart.y) < 2) deselect();
                else setSel(maskRect(dragStart.x, dragStart.y, q.x, q.y), selAdd);
                dragStart = null; return;
            }
            if (tool.kind === "move") { endMove(); return; }
            if (tool.kind === "gradient") {
                const q = ev && ev.clientX !== undefined ? canvasPoint(cnv, ev) : dragStart;
                applyGradient(dragStart, q, !!(ev && ev.shiftKey));
                clampToSelection(); dragStart = null; afterEdit(); return;
            }
            if (tool.kind === "lasso") {
                const c = activeLayerCtx();
                if (c && lassoPoints && lassoPoints.length > 2) {
                    c.save(); c.beginPath();
                    c.moveTo(lassoPoints[0][0], lassoPoints[0][1]);
                    lassoPoints.slice(1).forEach(([x, y]) => c.lineTo(x, y));
                    c.closePath();
                    if (ev && ev.altKey) { c.globalCompositeOperation = "destination-out"; c.fill(); }
                    else { c.fillStyle = tool.color; c.fill(); }
                    c.restore();
                }
                lassoPoints = null;
            } else if (tool.kind === "rect" || tool.kind === "ellipse" || tool.kind === "line") {
                const c = activeLayerCtx();
                const p = ev && ev.clientX !== undefined ? canvasPoint(cnv, ev) : dragStart;
                if (c && dragStart) drawShapeFinal(c, tool.kind, dragStart, p);
                dragStart = null;
            }
            clampToSelection();
            saveActiveLayerToPanel();
            compositeLayers();
            scheduleAutosave();
            updateThumb(S.activaIdx);
        };
        cnv.onpointerup = finish;
        cnv.onpointerleave = finish;
        cnv.onpointercancel = finish;
    }

    // ── Rueda de colores (HSV) ───────────────────────────────────────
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
    function hexToHsl(hex) {
        const m = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(hex) || [];
        const r = parseInt(m[1] || "80", 16) / 255, g = parseInt(m[2] || "80", 16) / 255, b = parseInt(m[3] || "80", 16) / 255;
        const max = Math.max(r, g, b), min = Math.min(r, g, b);
        let h = 0, s = 0; const l = (max + min) / 2;
        if (max !== min) {
            const d = max - min;
            s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
            if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
            else if (max === g) h = (b - r) / d + 2;
            else h = (r - g) / d + 4;
            h *= 60;
        }
        return [h, s, l];
    }
    function hslToHex(h, s, l) {
        h = ((h % 360) + 360) % 360; s = Math.max(0, Math.min(1, s)); l = Math.max(0, Math.min(1, l));
        const c = (1 - Math.abs(2 * l - 1)) * s, x = c * (1 - Math.abs((h / 60) % 2 - 1)), m = l - c / 2;
        let r, g, b;
        if (h < 60) [r, g, b] = [c, x, 0];
        else if (h < 120) [r, g, b] = [x, c, 0];
        else if (h < 180) [r, g, b] = [0, c, x];
        else if (h < 240) [r, g, b] = [0, x, c];
        else if (h < 300) [r, g, b] = [x, 0, c];
        else [r, g, b] = [c, 0, x];
        const to255 = v => Math.round((v + m) * 255).toString(16).padStart(2, "0");
        return "#" + to255(r) + to255(g) + to255(b);
    }
    function rgbToHex(r, g, b) { return "#" + [r, g, b].map(v => v.toString(16).padStart(2, "0")).join(""); }

    // ── Importar paletas (texto con #hex, o imagen -- colores dominantes) ──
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

    // Variaciones de luz/sombra -- no solo más claro/oscuro del
    // mismo color, sino rotando el matiz hacia cálido en las luces y
    // hacia frío en las sombras (la técnica pictórica estándar).
    function generateShades(hex) {
        const [h, s, l] = hexToHsl(hex);
        const out = [];
        [[-30, -0.30, "Sombra 2"], [-16, -0.16, "Sombra 1"]].forEach(([amt, dl, label]) => out.push({ label, hex: hslToHex(h + Math.abs(amt), Math.min(1, s + 0.05), Math.max(0.03, l + dl)) }));
        out.push({ label: "Base", hex });
        [[16, 0.18, "Luz 1"], [30, 0.32, "Luz 2"]].forEach(([amt, dl, label]) => out.push({ label, hex: hslToHex(h - amt, Math.max(0.04, s - 0.05), Math.min(0.97, l + dl)) }));
        return out;
    }

    let wheelBaseHS = { h: 0, s: 0 };
    function wheelPosFor(h, s, radius, cx, cy) {
        const rad = h * Math.PI / 180;
        const dist = Math.min(1, s) * radius;
        return [cx + Math.cos(rad) * dist, cy + Math.sin(rad) * dist];
    }
    function placeWheelMarker(px, py) {
        const marker = root && root.querySelector("#sb-wheel-marker");
        if (marker) { marker.style.left = `${px}px`; marker.style.top = `${py}px`; }
    }
    function wireColorWheel(cnv, valueSlider) {
        drawColorWheel(cnv);
        const radius = Math.min(cnv.width, cnv.height) / 2 - 2, cx = cnv.width / 2, cy = cnv.height / 2;
        // Al abrir el popover, el slider/marcador arrancan reflejando el
        // color actual (no un brillo fijo en 100 que no tiene nada que ver).
        const [h0, s0, v0] = hexToHsv(tool.color);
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
            setColor(rgbToHex(r2, g2, b2));
        };
        let picking = false;
        cnv.onpointerdown = ev => { picking = true; pick(ev); };
        cnv.onpointermove = ev => { if (picking) pick(ev); };
        window.addEventListener("pointerup", () => { picking = false; });
        // FIX (bug reportado -- "el slider de brillo no parece hacer
        // nada"): antes solo se leía al hacer clic de nuevo en la rueda --
        // ahora reacciona en vivo sobre el matiz/saturación ya elegidos.
        valueSlider.oninput = () => {
            const v = (valueSlider.value || 100) / 100;
            const [r2, g2, b2] = hsvToRgb(wheelBaseHS.h, wheelBaseHS.s, v);
            setColor(rgbToHex(r2, g2, b2));
        };
    }

    function setColor(hex) {
        tool.color = hex;
        const sw = root && root.querySelector("#sb-color-current");
        if (sw) sw.style.background = hex;
        const inp = root && root.querySelector("#sb-color-hex");
        if (inp) inp.value = hex;
        const wsw = root && root.querySelector("#sb-wheel-current-swatch");
        if (wsw) wsw.style.background = hex;
        const whex = root && root.querySelector("#sb-wheel-current-hex");
        if (whex) whex.textContent = hex.toUpperCase();
    }

    // ── Redimensionar pincel con F sostenido ────────────────────────────
    function beginResizeBrush(cnv, startX, startY) {
        resizeBrush.active = true;
        resizeBrush.startX = startX;
        resizeBrush.startSize = tool.size;
        const prev = root && root.querySelector("#sb-resize-preview");
        if (prev) prev.classList.remove("hidden");
        // FIX (bug reportado -- "el círculo que crece con la F no está bien
        // centrado en el mouse"): antes se dejaba el círculo donde haya
        // quedado la última vez (o sin posición ninguna, la primera vez)
        // hasta el próximo movimiento del mouse -- ahora se posiciona de
        // una, en el mismo lugar donde está el cursor al apretar F.
        updateResizePreview(cnv, startX, startY);
    }
    function updateResizePreview(cnv, clientX, clientY) {
        if (!resizeBrush.active) return;
        const delta = clientX - resizeBrush.startX;
        tool.size = Math.max(2, Math.min(120, Math.round(resizeBrush.startSize + delta / 2)));
        const sizeInp = root && root.querySelector("#sb-size");
        if (sizeInp) sizeInp.value = tool.size;
        const prev = root && root.querySelector("#sb-resize-preview");
        if (prev) {
            const r = cnv.getBoundingClientRect();
            const onScreenSize = tool.size * (r.width / CW);
            prev.style.width = `${onScreenSize}px`;
            prev.style.height = `${onScreenSize}px`;
            prev.style.left = `${clientX}px`;
            prev.style.top = `${clientY}px`;
        }
    }
    function endResizeBrush(commit) {
        if (!commit) tool.size = resizeBrush.startSize;
        resizeBrush.active = false;
        const sizeInp = root && root.querySelector("#sb-size");
        if (sizeInp) sizeInp.value = tool.size;
        const prev = root && root.querySelector("#sb-resize-preview");
        if (prev) prev.classList.add("hidden");
    }

    // ── Atajos de teclado ────────────────────────────────────────────
    function isTypingTarget(ev) {
        const t = ev.target;
        return t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable);
    }
    function onKeyDown(ev) {
        if (!root) return;
        const cnv = root.querySelector("#sb-canvas");
        if (ev.code === "Space" && !isTypingTarget(ev) && !spaceHeld) {
            spaceHeld = true; if (cnv) updateCanvasCursor(cnv);
            ev.preventDefault();
            return;
        }
        if (ev.key === "Alt") { altHeld = true; if (cnv) updateCanvasCursor(cnv); }
        if (isTypingTarget(ev)) return;
        if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === "z") { ev.preventDefault(); doUndo(); return; }
        if (ev.ctrlKey || ev.metaKey) {
            const k = ev.key.toLowerCase();
            const act = { c: copySel, x: cutSel, v: pasteSel, a: selectAll, d: deselect }[k];
            if (act) { ev.preventDefault(); act(); return; }
        }
        if (!ev.ctrlKey && !ev.metaKey && (ev.key === "Delete" || ev.key === "Backspace") && selValid()) { ev.preventDefault(); clearSel(); return; }
        if (ev.key === "Escape" && selValid()) { deselect(); return; }
        if (ev.key.toLowerCase() === "f" && !resizeBrush.active && cnv) {
            beginResizeBrush(cnv, lastMouseX, lastMouseY);
            return;
        }
        if (!ev.ctrlKey && !ev.metaKey && !ev.altKey) {
            const t = TOOL_KEYS[ev.key.toLowerCase()];
            if (t) { selectTool(t); }
        }
    }
    function onKeyUp(ev) {
        if (ev.code === "Space") { spaceHeld = false; const cnv = root && root.querySelector("#sb-canvas"); if (cnv) updateCanvasCursor(cnv); }
        if (ev.key === "Alt") { altHeld = false; const cnv = root && root.querySelector("#sb-canvas"); if (cnv) updateCanvasCursor(cnv); }
        if (ev.key.toLowerCase() === "f" && resizeBrush.active) endResizeBrush(true);
    }
    let lastMouseX = 0, lastMouseY = 0;
    function onGlobalMouseMove(ev) {
        lastMouseX = ev.clientX; lastMouseY = ev.clientY;
        if (resizeBrush.active) {
            const cnv = root && root.querySelector("#sb-canvas");
            if (cnv) updateResizePreview(cnv, ev.clientX, ev.clientY);
        }
    }
    function onGlobalMouseDown(ev) {
        if (resizeBrush.active) {
            ev.preventDefault(); ev.stopPropagation();
            if (ev.button === 2) endResizeBrush(false); else endResizeBrush(true);
        }
    }
    function onGlobalContextMenu(ev) { if (resizeBrush.active) ev.preventDefault(); }
    function selectTool(kind) {
        tool.kind = kind;
        if (SHAPE_TOOLS.includes(kind)) lastShapeTool = kind;
        if (!root) return;
        root.querySelectorAll("[data-tool]").forEach(b => b.classList.toggle("active", b.dataset.tool === kind));
        updateShapeFlyoutButton();
    }
    // El botón principal del flyout de formas no tiene data-tool (no
    // participa del toggle genérico de arriba -- su ícono/estado dependen
    // de CUÁL forma fue la última usada, no de un id fijo) -- se actualiza
    // aquí aparte, sin pasar por un render() completo (evitaría redibujar
    // el lienzo entero solo para cambiar un ícono de la barra lateral).
    function updateShapeFlyoutButton() {
        const btn = root && root.querySelector("#sb-shape-tool-btn");
        if (!btn) return;
        const meta = TOOLS_META.find(t => t[0] === lastShapeTool);
        if (meta) { btn.innerHTML = U.icon(meta[1]); btn.title = `${meta[2]} (${meta[3]})`; }
        btn.classList.toggle("active", SHAPE_TOOLS.includes(tool.kind));
        root.querySelectorAll("#sb-shape-flyout [data-shape]").forEach(b => b.classList.toggle("active", b.dataset.shape === tool.kind));
    }

    // ── Reproducción como animación (inspirado en Storyboarder) ────────
    const anim = { playing: false, idx: 0, timer: null };
    function panelDuracion(p) { return Math.max(0.2, (p && p.duracion) || 2); }
    function openAnim() {
        if (!S.paneles.length) return;
        saveActiveLayerToPanel();
        anim.idx = S.activaIdx;
        anim.playing = false;
        renderAnimOverlay();
        animSetPlaying(true);
    }
    function closeAnim() {
        stopAnimTimer();
        document.removeEventListener("keydown", animKeyHandler);
        const ov = root && root.querySelector("#sb-anim-overlay");
        if (ov) ov.remove();
    }
    function animKeyHandler(ev) {
        if (ev.key === "Escape") closeAnim();
        else if (ev.key === " ") { ev.preventDefault(); animSetPlaying(!anim.playing); }
        else if (ev.key === "ArrowRight") animGoto(anim.idx + 1, false);
        else if (ev.key === "ArrowLeft") animGoto(anim.idx - 1, false);
    }
    function stopAnimTimer() { if (anim.timer) { clearTimeout(anim.timer); anim.timer = null; } }
    function animGoto(i, autoplay) {
        stopAnimTimer();
        anim.idx = Math.max(0, Math.min(S.paneles.length - 1, i));
        updateAnimFrame();
        if (autoplay !== false && anim.playing) animScheduleNext();
    }
    function animScheduleNext() {
        stopAnimTimer();
        const secs = panelDuracion(S.paneles[anim.idx]);
        const bar = root && root.querySelector(`.sb-anim-bar-seg[data-idx="${anim.idx}"] i`);
        if (bar) {
            bar.style.transition = "none"; bar.style.width = "0%";
            requestAnimationFrame(() => requestAnimationFrame(() => { bar.style.transition = `width ${secs}s linear`; bar.style.width = "100%"; }));
        }
        anim.timer = setTimeout(() => {
            if (anim.idx >= S.paneles.length - 1) animSetPlaying(false);
            else animGoto(anim.idx + 1);
        }, secs * 1000);
    }
    function animSetPlaying(v) {
        anim.playing = v;
        stopAnimTimer();
        const btn = root && root.querySelector("#sb-anim-playpause");
        if (btn) btn.innerHTML = U.icon(v ? "pause_circle" : "play_circle");
        if (v) { if (anim.idx >= S.paneles.length - 1) anim.idx = 0; animScheduleNext(); }
        else { const bar = root && root.querySelector(`.sb-anim-bar-seg[data-idx="${anim.idx}"] i`); if (bar) bar.style.transition = "none"; }
    }
    function updateAnimFrame() {
        const p = S.paneles[anim.idx];
        const img = root && root.querySelector("#sb-anim-img");
        const cap = root && root.querySelector("#sb-anim-caption");
        if (img) img.src = (p && p.layers[0] && p.layers[0].imagen) || "";
        if (cap) cap.textContent = p ? panelPreviewTxt(p) : "";
        const durInp = root && root.querySelector("#sb-anim-dur-input");
        if (durInp) durInp.value = panelDuracion(p);
        root && root.querySelectorAll(".sb-anim-bar-seg").forEach(seg => {
            const i = parseInt(seg.dataset.idx, 10);
            seg.classList.toggle("current", i === anim.idx);
            seg.classList.toggle("done", i < anim.idx);
            const bar = seg.querySelector("i");
            if (bar && i !== anim.idx) { bar.style.transition = "none"; bar.style.width = i < anim.idx ? "100%" : "0%"; }
        });
    }
    function renderAnimOverlay() {
        const wrap = root.querySelector(".sb-right");
        if (!wrap) return;
        const old = wrap.querySelector("#sb-anim-overlay");
        if (old) old.remove();
        const ov = document.createElement("div");
        ov.className = "sb-anim-overlay"; ov.id = "sb-anim-overlay";
        ov.innerHTML = `
            <button type="button" class="ui-btn sm gdd-mini-btn" id="sb-anim-close" title="Cerrar reproducción">${U.icon("close")} Cerrar</button>
            <div class="sb-anim-stage"><img id="sb-anim-img" alt=""/></div>
            <div class="sb-anim-caption" id="sb-anim-caption"></div>
            <div class="sb-anim-progress"><div class="sb-anim-bar">${S.paneles.map((pp, i) => `<div class="sb-anim-bar-seg" data-idx="${i}"><i></i></div>`).join("")}</div></div>
            <div class="sb-anim-controls">
                <button type="button" class="sb-anim-btn" id="sb-anim-prev" title="Panel anterior">${U.icon("skip_prev")}</button>
                <button type="button" class="sb-anim-btn sb-anim-play" id="sb-anim-playpause" title="Reproducir / pausar">${U.icon("play_circle")}</button>
                <button type="button" class="sb-anim-btn" id="sb-anim-next" title="Panel siguiente">${U.icon("skip_next")}</button>
                <label class="sb-anim-dur">Duración <input type="number" id="sb-anim-dur-input" min="0.2" step="0.1"/> s</label>
            </div>`;
        wrap.appendChild(ov);
        updateAnimFrame();
        document.addEventListener("keydown", animKeyHandler);
        ov.querySelector("#sb-anim-close").onclick = closeAnim;
        ov.querySelector("#sb-anim-playpause").onclick = () => animSetPlaying(!anim.playing);
        ov.querySelector("#sb-anim-prev").onclick = () => animGoto(anim.idx - 1, false);
        ov.querySelector("#sb-anim-next").onclick = () => animGoto(anim.idx + 1, false);
        ov.querySelectorAll(".sb-anim-bar-seg").forEach(seg => { seg.onclick = () => animGoto(parseInt(seg.dataset.idx, 10), false); });
        ov.querySelector("#sb-anim-dur-input").onchange = e => {
            const p = S.paneles[anim.idx];
            if (p) { p.duracion = Math.max(0.2, parseFloat(e.target.value) || 2); scheduleAutosave(); }
        };
    }

    // ── Exportado ────────────────────────────────────────────────────
    function exportContactSheet() {
        const cols = Math.min(3, S.paneles.length) || 1;
        const rows = Math.ceil(S.paneles.length / cols) || 1;
        const pad = 12, capH = 46;
        const cw = CW / 2, ch = CH / 2;
        const sheet = document.createElement("canvas");
        sheet.width = cols * (cw + pad) + pad;
        sheet.height = rows * (ch + capH + pad) + pad;
        const c = sheet.getContext("2d");
        c.fillStyle = "#ffffff"; c.fillRect(0, 0, sheet.width, sheet.height);
        c.font = "12px sans-serif"; c.fillStyle = "#111";
        return new Promise(resolve => {
            let pending = S.paneles.length;
            if (!pending) { resolve(sheet.toDataURL("image/png")); return; }
            S.paneles.forEach((p, i) => {
                const col = i % cols, row = Math.floor(i / cols);
                const x = pad + col * (cw + pad), y = pad + row * (ch + capH + pad);
                const draw = () => {
                    c.strokeStyle = "#ccc"; c.strokeRect(x, y, cw, ch);
                    c.fillStyle = "#333";
                    c.fillText(`${i + 1}. ${panelPreviewTxt(p).slice(0, 60)}`, x, y + ch + 16);
                    pending--;
                    if (pending === 0) resolve(sheet.toDataURL("image/png"));
                };
                const img0 = p.layers && p.layers[0] && p.layers[0].imagen;
                if (img0) {
                    const img = new Image();
                    img.onload = () => { c.drawImage(img, x, y, cw, ch); draw(); };
                    img.onerror = draw;
                    img.src = img0;
                } else draw();
            });
        });
    }
    function exportMd() {
        const l = [`# ${S.titulo || "Storyboard sin título"}`];
        if (S.autor) l.push(`*por ${S.autor}*`);
        l.push("");
        S.paneles.forEach((p, i) => {
            const cab = [`Panel ${i + 1}`, p.escena ? `Escena ${p.escena}` : null, p.plano ? `Plano ${p.plano}` : null].filter(Boolean).join(": ");
            l.push(`## ${cab}`);
            const img0 = p.layers && p.layers[0] && p.layers[0].imagen;
            if (img0) l.push(`![panel ${i + 1}](${img0})`);
            l.push("");
            if (p.accion) l.push(`**Acción:** ${p.accion}`);
            if (p.vozOff) l.push(`**Voz off / diálogo:** ${p.vozOff}`);
            l.push("");
        });
        return l.join("\n");
    }

    async function guardarDisco() {
        const btn = document.getElementById("sb-save-btn");
        try {
            if (btn) { btn.disabled = true; btn.textContent = "Guardando…"; }
            saveActiveLayerToPanel();
            const dir = await U.getBaseDir("Storyboards");
            await invoke("fs_mkdir", { path: dir });
            let filename = S.archivoActual;
            if (!filename) {
                const base = U.slugFrom(S.titulo || "storyboard");
                filename = base; let n = 2;
                while (await invoke("fs_exists", { path: `${dir}/${filename}.storyboard.json` })) { filename = `${base}-${n}`; n++; }
            }
            await invoke("fs_write_file", { path: `${dir}/${filename}.storyboard.json`, data: U.strToBytes(JSON.stringify(S)) });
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
            const dir = await U.getBaseDir("Storyboards");
            const entries = await invoke("fs_read_dir", { path: dir });
            return entries.filter(e => e.isFile && e.name.endsWith(".storyboard.json")).map(e => e.name.replace(/\.storyboard\.json$/, "")).sort((a, b) => a.localeCompare(b));
        } catch (e) { return []; }
    }
    async function cargarDisco(filename) {
        try {
            const dir = await U.getBaseDir("Storyboards");
            const bytes = await invoke("fs_read_file", { path: `${dir}/${filename}.storyboard.json` });
            Object.assign(S, JSON.parse(U.bytesToStr(bytes)));
            migrateAll();
            S.archivoActual = filename; S.activaIdx = 0;
            render();
            refreshComboBadge();
        } catch (e) { alert("No se pudo cargar ese storyboard."); }
    }
    async function eliminarDisco(filename) {
        if (!confirm(`¿Eliminar "${filename}" definitivamente?`)) return;
        try {
            const dir = await U.getBaseDir("Storyboards");
            await invoke("fs_remove", { path: `${dir}/${filename}.storyboard.json` });
            if (S.archivoActual === filename) S.archivoActual = null;
            abrirModalGuardados();
        } catch (e) {}
    }
    async function abrirModalGuardados() {
        const modal = document.getElementById("sb-modal-guardados");
        const body = document.getElementById("sb-modal-guardados-body");
        if (!modal || !body) return;
        modal.style.display = "flex"; body.innerHTML = "Cargando…";
        const nombres = await listarGuardados();
        body.innerHTML = nombres.length
            ? nombres.map(n => `<div class="gdd-std-row"><span class="gdd-std-name">${U.esc(n)}</span><button type="button" class="ui-btn sm gdd-mini-btn" data-open="${U.escAttr(n)}">Abrir</button><button type="button" class="ui-btn sm gdd-mini-btn gdd-tpl-delete-btn" data-del="${U.escAttr(n)}">${U.icon("delete")}</button></div>`).join("")
            : `<div class="gdd-placeholder-sm">Todavía no guardaste ningún storyboard.</div>`;
        body.querySelectorAll("[data-open]").forEach(b => b.onclick = () => { cargarDisco(b.dataset.open); modal.style.display = "none"; });
        body.querySelectorAll("[data-del]").forEach(b => b.onclick = () => eliminarDisco(b.dataset.del));
    }

    function syncProyecto() {
        const meta = U.getProyectoMeta();
        S.titulo = meta.titulo;
        S.autor = meta.autor;
        const label = root && root.querySelector("#sb-proyecto-label");
        if (label) label.innerHTML = `${U.icon("folder")} ${S.titulo ? U.esc(S.titulo) + (S.autor ? ": " + U.esc(S.autor) : "") : "Sin título -- configúralo en \"Documento de Diseño\""}`;
        refreshComboBadge();
    }
    // NUEVO (pedido del usuario -- "las herramientas de preproducción no
    // están bien conectadas"): ver la nota gemela en guion.js -- mismo
    // cartelito de "vinculado a X" junto al título.
    async function refreshComboBadge() {
        const label = root && root.querySelector("#sb-proyecto-label");
        if (!label) return;
        const proj = await U.findLinkedProject("storyboard", S.archivoActual);
        const old = label.querySelector(".gn-combo-tag");
        if (old) old.remove();
        if (proj) label.insertAdjacentHTML("beforeend", ` <span class="gn-combo-tag" title="Vinculado al proyecto combinado &quot;${U.escAttr(proj.nombre)}&quot;">${U.icon("apps")} ${U.esc(proj.nombre)}</span>`);
    }

    // ── Render ───────────────────────────────────────────────────────
    function render() {
        if (!root) return;
        // NUEVO (bug reportado -- "el panel de color queda escondido/
        // cortado dentro de su caja"): .sb-wheel-pop y .sb-shades-pop
        // "flotan" fuera de la caja mientras están abiertos (ver
        // openFloatingPopover más abajo) reparentándose a <body> -- si
        // render() se vuelve a llamar mientras uno estaba abierto (cambio
        // de panel, autosave, etc.), el de <body> queda huérfano (ya no es
        // el que trae el HTML nuevo del dock). Se limpia aquí, ANTES de
        // pisar root.innerHTML, así nunca queda un popover flotando de un
        // estado viejo.
        document.querySelectorAll('.sb-wheel-pop[data-floating], .sb-shades-pop[data-floating], .sb-shape-flyout[data-floating]').forEach(el => el.remove());
        const p = S.paneles[S.activaIdx];
        const proyectoTxt = S.titulo ? `${U.esc(S.titulo)}${S.autor ? ": " + U.esc(S.autor) : ""}` : "Sin título -- configúralo en \"Documento de Diseño\"";
        const dockCollapsed = localStorage.getItem(DOCK_KEY) === "1";
        root.innerHTML = `
            <div class="sb-root">
              <div class="gn-left">
                <div class="gn-left-scroll">
                  <div class="gn-proyecto-label" id="sb-proyecto-label" title="Se edita desde la pestaña &quot;Documento de Diseño&quot;">${U.icon("folder")} ${proyectoTxt}</div>
                  <div class="gn-esc-list-title">Paneles <button type="button" class="ui-btn sm gdd-mini-btn" id="sb-add-panel">${U.icon("add")} Panel</button></div>
                  <div class="sb-panel-list" id="sb-panel-list">
                    ${S.paneles.map((pp, i) => `
                        <div class="sb-panel-item${i === S.activaIdx ? " active" : ""}" data-idx="${i}" draggable="true">
                            <img src="${(pp.layers[0] && pp.layers[0].imagen) || ""}" alt="" ${(pp.layers[0] && pp.layers[0].imagen) ? "" : "style=\"background:#fff;border:1px solid var(--border)\""}/>
                            <span class="sb-panel-item-txt">${i + 1}. ${U.esc(panelPreviewTxt(pp))}</span>
                            <button type="button" class="gn-esc-del" data-del="${i}" title="Borrar panel">${U.icon("close")}</button>
                        </div>`).join("") || `<div class="gdd-placeholder-sm">Sin paneles todavía.</div>`}
                  </div>
                </div>
                <div class="gn-left-footer">
                  <button type="button" class="ui-btn sm gdd-mini-btn" id="sb-play-btn" title="Reproducir como animación">${U.icon("play_circle")} Reproducir</button>
                  <button type="button" class="ui-btn sm gdd-mini-btn" id="sb-new-btn" title="Storyboard nuevo (no borra ningún archivo ya guardado)">${U.icon("add")}</button>
                  <button type="button" class="ui-btn sm gdd-mini-btn gn-footer-del" id="sb-delete-btn" title="Eliminar este storyboard">${U.icon("delete")}</button>
                  <button type="button" class="ui-btn sm gdd-mini-btn" id="sb-projects-btn">${U.icon("folder")} Mis storyboards</button>
                  <div class="gn-save-menu-wrap">
                    <button type="button" class="ui-btn pri gdd-generate-btn" id="sb-save-btn">${U.icon("save")} Guardar ${U.icon("expand_more")}</button>
                    <div class="gn-save-menu hidden" id="sb-save-menu">
                      <button type="button" data-saveact="proyecto">${U.icon("save")} Guardar como proyecto</button>
                      <button type="button" data-saveact="hoja">${U.icon("download")} Hoja de contacto (PNG)</button>
                      <button type="button" data-saveact="md">${U.icon("download")} Markdown (Notion/Obsidian)</button>
                      <button type="button" data-saveact="panel">${U.icon("download")} Este panel (PNG)</button>
                      <button type="button" data-saveact="combinado">${U.icon("apps")} Proyecto combinado…</button>
                    </div>
                  </div>
                </div>
              </div>
              <div class="gn-right sb-right">
                ${p ? `
                <div class="sb-canvas-wrap" id="sb-canvas-wrap">
                  <canvas id="sb-canvas" width="${CW}" height="${CH}" style="aspect-ratio:${CW}/${CH}"></canvas>
                  <div class="sb-zoom-hint">Scroll: zoom · Click medio / Ctrl o Espacio+clic: mover · Alt+clic: gotero · F: tamaño de pincel</div>
                  <div class="sb-zoom-bar">
                    <button type="button" class="ui-ib sb-zoom-btn" id="sb-zoom-out" title="Alejar">−</button>
                    <span id="sb-zoom-label">${Math.round(view.scale * 100)}%</span>
                    <button type="button" class="ui-ib sb-zoom-btn" id="sb-zoom-in" title="Acercar">+</button>
                    <button type="button" class="ui-ib sb-zoom-btn" id="sb-zoom-reset" title="Ajustar a pantalla">${U.icon("fit_screen")}</button>
                  </div>
                </div>
                <div class="sb-fields-grid">
                  <div class="gdd-field"><label class="gdd-label">Escena #</label><input class="ui-inp gdd-input" id="sb-escena" value="${U.escAttr(p.escena)}" placeholder="1"/></div>
                  <div class="gdd-field"><label class="gdd-label">Plano #</label><input class="ui-inp gdd-input" id="sb-plano" value="${U.escAttr(p.plano)}" placeholder="3A"/></div>
                  <div class="gdd-field sb-dur-field"><label class="gdd-label">Duración (s)</label><input class="ui-inp gdd-input sb-no-spin" type="number" id="sb-panel-dur" min="0.2" step="0.1" value="${panelDuracion(p)}"/></div>
                </div>
                <textarea class="sb-caption" id="sb-accion" placeholder="Acción / qué pasa en este plano…">${U.esc(p.accion)}</textarea>
                <textarea class="sb-caption" id="sb-vozoff" placeholder="Voz off / diálogo…">${U.esc(p.vozOff)}</textarea>
                ` : `<div class="gdd-result-empty"><div class="gdd-empty-icon">${U.icon("image")}</div><div class="gdd-empty-text">Agrega un panel a la izquierda para empezar a dibujar</div></div>`}
              </div>
              <div class="sb-dock${dockCollapsed ? " collapsed" : ""}" id="sb-dock">
                <button type="button" class="sb-dock-toggle" id="sb-dock-toggle" title="Mostrar/ocultar panel de herramientas">${U.icon(dockCollapsed ? "chevron_left" : "chevron_right")}</button>
                <div class="sb-dock-body">
                  ${p ? renderDockBody(p) : `<div class="gdd-placeholder-sm">Agrega un panel para dibujar.</div>`}
                </div>
              </div>
            </div>
            <div class="gdd-result-toolbar gn-export-bar">
                <button type="button" class="ui-btn sm gdd-mini-btn" id="sb-dl-sheet">${U.icon("download")} Hoja de contacto (PNG)</button>
                <button type="button" class="ui-btn sm gdd-mini-btn" id="sb-dl-md">${U.icon("download")} Markdown (Notion/Obsidian)</button>
                <button type="button" class="ui-btn sm gdd-mini-btn" id="sb-dl-panel">${U.icon("download")} Este panel (PNG)</button>
            </div>
            <div class="gdd-modal-overlay" id="sb-modal-guardados" style="display:none">
              <div class="gdd-modal">
                <div class="gdd-modal-header"><span>${U.icon("folder")} Mis storyboards</span><button type="button" class="gdd-modal-close" id="sb-guardados-close">${U.icon("close")}</button></div>
                <div class="gdd-modal-body" id="sb-modal-guardados-body"></div>
              </div>
            </div>
            <div class="sb-resize-preview hidden" id="sb-resize-preview"></div>`;
        wire();
        if (p) {
            const cnv = root.querySelector("#sb-canvas");
            applyView(cnv);
            wireZoomPan(cnv, root.querySelector("#sb-canvas-wrap"));
            updateCanvasCursor(cnv);
        }
    }

    function renderDockBody(p) {
        const activeLayer = p.layers[p.activeLayer] || p.layers[0];
        return `
            <section class="sb-dock-section">
              <div class="sb-dock-title">Herramientas</div>
              <div class="sb-tool-grid">
                ${TOOLS_META.filter(([id]) => !SHAPE_TOOLS.includes(id)).map(([id, icon, label, key]) => `<button type="button" class="sb-tool-btn${tool.kind === id ? " active" : ""}" data-tool="${id}" title="${label} (${key})">${U.icon(icon)}</button>`).join("")}
                <div class="sb-shape-flyout-wrap">
                  <button type="button" class="sb-tool-btn sb-shape-main-btn${SHAPE_TOOLS.includes(tool.kind) ? " active" : ""}" id="sb-shape-tool-btn" title="${(TOOLS_META.find(t => t[0] === lastShapeTool) || [])[2] || "Forma"} (${(TOOLS_META.find(t => t[0] === lastShapeTool) || [])[3] || ""})">${U.icon((TOOLS_META.find(t => t[0] === lastShapeTool) || [])[1] || "crop_square")}</button>
                  <button type="button" class="sb-shape-caret" id="sb-shape-flyout-caret" title="Elegir otra forma (mantén presionado)">▾</button>
                  <div class="sb-shape-flyout hidden" id="sb-shape-flyout">
                    ${SHAPE_TOOLS.map(id => { const m = TOOLS_META.find(t => t[0] === id); return `<button type="button" class="sb-tool-btn${tool.kind === id ? " active" : ""}" data-shape="${id}" title="${m[2]} (${m[3]})">${U.icon(m[1])}</button>`; }).join("")}
                  </div>
                </div>
              </div>
              <label class="sb-size-label">Tamaño <input type="range" id="sb-size" min="2" max="120" value="${tool.size}"/></label>
              <div class="sb-tool-group">
                <button type="button" class="ui-btn sm gdd-mini-btn" id="sb-undo-btn" title="Deshacer (Ctrl+Z)">${U.icon("undo")} Deshacer</button>
                <button type="button" class="ui-btn sm gdd-mini-btn" id="sb-clear-btn" title="Vaciar la capa activa">${U.icon("delete_sweep")} Vaciar capa</button>
              </div>
            </section>
            <section class="sb-dock-section">
              <div class="sb-dock-title">Selección</div>
              <div class="sb-tool-group">
                <button type="button" class="ui-btn sm gdd-mini-btn" id="sb-sel-copy" title="Copiar (Ctrl+C)">${U.icon("content_copy")} Copiar</button>
                <button type="button" class="ui-btn sm gdd-mini-btn" id="sb-sel-cut" title="Cortar (Ctrl+X)">${U.icon("content_cut")} Cortar</button>
                <button type="button" class="ui-btn sm gdd-mini-btn" id="sb-sel-paste" title="Pegar (Ctrl+V)">${U.icon("content_paste")} Pegar</button>
              </div>
              <div class="sb-tool-group">
                <button type="button" class="ui-btn sm gdd-mini-btn" id="sb-sel-all" title="Seleccionar todo (Ctrl+A)">Todo</button>
                <button type="button" class="ui-btn sm gdd-mini-btn" id="sb-sel-invert" title="Invertir la selección">Invertir</button>
                <button type="button" class="ui-btn sm gdd-mini-btn" id="sb-sel-none" title="Quitar la selección (Ctrl+D o Esc)">Quitar</button>
              </div>
              <label class="sb-size-label">Tolerancia de la varita <input type="range" id="sb-tol" min="0" max="100" value="${tool.tol}"/></label>
            </section>
            <section class="sb-dock-section">
              <div class="sb-dock-title">Ajustes de imagen</div>
              ${[["brillo", "Brillo"], ["contraste", "Contraste"], ["saturacion", "Saturación"], ["tono", "Tono"]].map(([k, l]) => `<label class="sb-size-label">${l} <input type="range" data-adj="${k}" min="${k === "tono" ? -180 : -100}" max="${k === "tono" ? 180 : 100}" value="${adjVals[k]}"/></label>`).join("")}
              <div class="sb-tool-group">
                <button type="button" class="ui-btn sm gdd-mini-btn" id="sb-adj-apply" title="Aplicar los ajustes a la capa (o a la selección)">${U.icon("check")} Aplicar</button>
                <button type="button" class="ui-btn sm gdd-mini-btn" id="sb-adj-reset" title="Descartar la vista previa">Restablecer</button>
              </div>
              <div class="sb-tool-group">
                <button type="button" class="ui-btn sm gdd-mini-btn" id="sb-adj-invert">Invertir colores</button>
                <button type="button" class="ui-btn sm gdd-mini-btn" id="sb-adj-gray">Grises</button>
              </div>
            </section>
            <!-- NUEVO (pedido del usuario -- "la resolución debería vivir en
                 su propio panel, no mezclada con las herramientas"): sección
                 propia, separada de "Herramientas" -- antes vivía pegada
                 debajo del botón "Vaciar capa" sin ninguna separación visual
                 real más que un subtítulo chico. -->
            <section class="sb-dock-section">
              <div class="sb-dock-title">Resolución del panel</div>
              <div class="sb-res-row">
                <select class="ui-inp gdd-select" id="sb-res-preset">
                    ${RES_PRESETS.map(([id, w, h, label]) => `<option value="${id}"${CW === w && CH === h ? " selected" : ""}>${label}</option>`).join("")}
                    <option value="custom"${!RES_PRESETS.some(([, w, h]) => w === CW && h === CH) ? " selected" : ""}>Personalizada…</option>
                </select>
              </div>
              ${!RES_PRESETS.some(([, w, h]) => w === CW && h === CH) ? `
              <div class="sb-res-custom-row">
                <input type="number" class="ui-inp gdd-input" id="sb-res-w" min="32" max="2000" value="${CW}" placeholder="Ancho"/>
                <span>×</span>
                <input type="number" class="ui-inp gdd-input" id="sb-res-h" min="32" max="2000" value="${CH}" placeholder="Alto"/>
                <button type="button" class="ui-ib sb-dock-mini-btn" id="sb-res-apply" title="Aplicar">${U.icon("check")}</button>
              </div>` : ""}
            </section>
            <section class="sb-dock-section">
              <div class="sb-dock-title">Color</div>
              <div class="sb-tool-group">
                <span class="sb-color-current" id="sb-color-current" style="background:${tool.color}" title="Color actual"></span>
                <input type="color" id="sb-color-hex" value="${tool.color}"/>
                <button type="button" class="ui-btn sm gdd-mini-btn" id="sb-eyedrop-btn" title="Elegir color de cualquier parte de la pantalla (o Alt+clic sobre el dibujo)">${U.icon("colorize")}</button>
                <button type="button" class="ui-btn sm gdd-mini-btn" id="sb-wheel-toggle" title="Rueda de colores">${U.icon("palette")}</button>
              </div>
              <div class="sb-wheel-pop hidden" id="sb-wheel-pop">
                <div class="sb-wheel-canvas-wrap"><canvas id="sb-wheel" width="120" height="120"></canvas><div class="sb-wheel-marker" id="sb-wheel-marker"></div></div>
                <label class="sb-size-label">Brillo <input type="range" id="sb-wheel-value" min="0" max="100" value="100"/></label>
                <div class="sb-wheel-current-row">
                    <span class="sb-color-current" id="sb-wheel-current-swatch" style="background:${tool.color}" title="Color actual"></span>
                    <span id="sb-wheel-current-hex">${tool.color.toUpperCase()}</span>
                </div>
              </div>
              <div class="sb-dock-subtitle">Paleta guardada</div>
              <div class="sb-palette-select-row">
                <select class="ui-inp gdd-select" id="sb-palette-select">
                    ${S.paletas.map((pl, i) => `<option value="${i}"${i === S.paletaActivaIdx ? " selected" : ""}>${U.esc(pl.nombre)} (${pl.colores.length})</option>`).join("")}
                </select>
                <button type="button" class="ui-ib sb-dock-mini-btn" id="sb-palette-new" title="Nueva paleta">${U.icon("add")}</button>
                <button type="button" class="ui-ib sb-dock-mini-btn" id="sb-palette-del" title="Eliminar esta paleta" ${S.paletas.length <= 1 ? "disabled" : ""}>${U.icon("close")}</button>
              </div>
              <div class="sb-palette-list" id="sb-palette-list">
                ${(S.paletas[S.paletaActivaIdx] ? S.paletas[S.paletaActivaIdx].colores : []).map((hx, i) => `<button type="button" class="sb-palette-swatch" data-pal="${i}" style="background:${hx}" title="${hx.toUpperCase()} -- clic para elegir, clic derecho para borrar"></button>`).join("") || `<div class="gdd-placeholder-sm">Sin colores en esta paleta.</div>`}
              </div>
              <div class="sb-palette-actions">
                <button type="button" class="ui-btn sm gdd-mini-btn" id="sb-palette-add" title="Guardar el color actual en esta paleta">${U.icon("add")} Color actual</button>
                <button type="button" class="ui-btn sm gdd-mini-btn" id="sb-palette-import-text" title="Pegar texto con colores en formato #hex">${U.icon("content_copy")} Desde texto</button>
                <button type="button" class="ui-btn sm gdd-mini-btn" id="sb-palette-import-img" title="Sacar los colores dominantes de una imagen">${U.icon("image")} Desde imagen</button>
                <input type="file" accept="image/*" id="sb-palette-file" class="hidden"/>
              </div>
              <button type="button" class="ui-btn sm gdd-mini-btn sb-shades-btn" id="sb-shades-btn" title="Generar luces (cálidas) y sombras (frías) a partir del color actual">${U.icon("gradient")} Variaciones (luz/sombra)</button>
              <div class="sb-shades-pop hidden" id="sb-shades-pop"></div>
            </section>
            <section class="sb-dock-section sb-dock-section--layers">
              <div class="sb-dock-title">Capas <button type="button" class="ui-ib sb-dock-mini-btn" id="sb-layer-add" title="Nueva capa">${U.icon("add")}</button></div>
              <div class="sb-layer-list" id="sb-layer-list">
                ${p.layers.map((layer, i) => renderLayerRow(layer, i, i === p.activeLayer, p.layers.length)).join("")}
              </div>
            </section>`;
    }
    function renderLayerRow(layer, i, active, total) {
        const blendLabel = (BLEND_MODES.find(b => b[0] === layer.blend) || BLEND_MODES[0])[1];
        return `
            <div class="sb-layer-row${active ? " active" : ""}" data-layer="${i}" draggable="true">
              <span class="sb-layer-drag" title="Arrastrar para reordenar">${U.icon("drag_indicator")}</span>
              <button type="button" class="sb-layer-vis" data-layervis="${i}" title="Mostrar/ocultar">${U.icon(layer.visible ? "visibility" : "visibility_off")}</button>
              <input class="sb-layer-name" data-layername="${i}" value="${U.escAttr(layer.nombre)}"/>
              ${layer.blend !== "normal" ? `<span class="sb-layer-blend-badge" title="Modo de fusión: ${blendLabel}">${blendLabel}</span>` : ""}
              <div class="sb-layer-actions">
                <button type="button" data-layerdup="${i}" title="Duplicar">${U.icon("content_copy")}</button>
                <button type="button" data-layermerge="${i}" title="Fusionar con la de abajo" ${i === total - 1 ? "disabled" : ""}>${U.icon("call_merge")}</button>
                <button type="button" data-layerdel="${i}" title="Eliminar" ${total <= 1 ? "disabled" : ""}>${U.icon("close")}</button>
              </div>
              ${active ? `
              <div class="sb-layer-detail">
                <label class="sb-size-label">Opacidad <input type="range" min="0" max="100" data-layeropacity="${i}" value="${layer.opacidad}"/></label>
                <label class="sb-layer-blend-label">Fusión
                <select class="ui-inp gdd-select" data-layerblend="${i}">
                    ${BLEND_MODES.map(([id, label]) => `<option value="${id}"${layer.blend === id ? " selected" : ""}>${label}</option>`).join("")}
                </select></label>
              </div>` : ""}
            </div>`;
    }

    // NUEVO (bug reportado -- "el panel de color queda escondido/cortado
    // dentro de su caja"): .sb-wheel-pop/.sb-shades-pop son "position:
    // absolute" adentro de .sb-dock-section, que a su vez vive dentro de
    // .sb-dock-body -- esa tiene "overflow-y: auto" (para poder scrollear
    // el panel de herramientas cuando no entra todo), y overflow recorta
    // CUALQUIER descendiente que se salga de su caja, sea cual sea su
    // position (absolute/fixed no escapan de esto -- solo mudarse de
    // verdad afuera del subárbol recortado lo logra). Mismo arreglo que ya
    // usa el panel de notificaciones globales (ver la nota grande en
    // main.js): mientras está abierto, el popover se muda a <body> con
    // "position: fixed" y se posiciona a mano contra su botón.
    function openFloatingPopover(pop, anchor) {
        document.body.appendChild(pop);
        pop.dataset.floating = "1";
        pop.classList.remove("hidden");
        pop.style.position = "fixed";
        pop.style.zIndex = "9999"; // ya afuera de cualquier stacking context de la herramienta
        positionFloatingPopover(pop, anchor);
    }
    function positionFloatingPopover(pop, anchor) {
        const r = anchor.getBoundingClientRect();
        const pr = pop.getBoundingClientRect();
        // Se intenta abrir hacia la izquierda del botón (mismo lugar que
        // antes, right:100%+8px) -- si no entra (dock pegado al borde
        // izquierdo de la ventana), se abre hacia la derecha en cambio.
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
        pop.style.position = "";
        pop.style.left = ""; pop.style.top = ""; pop.style.right = ""; pop.style.zIndex = "";
    }

    function wire() {
        const $ = id => document.getElementById(id);
        U.makeResizable(root.querySelector(".gn-left"), { key: "alejo-gdd-panelwidth-storyboard-left", edge: "right", min: 220, max: 420 });
        // El dock colapsado ("collapsed", 34px fijos vía CSS) no se
        // hace redimensionable -- el ancho que fija makeResizable es
        // "inline" y le ganaría a esa clase, rompiendo el colapso. Cuando
        // el usuario lo vuelve a abrir, wire() corre de nuevo (otro
        // render()) y ahí sí se vuelve a enganchar.
        const dockEl = root.querySelector(".sb-dock");
        if (dockEl && !dockEl.classList.contains("collapsed")) {
            U.makeResizable(dockEl, { key: "alejo-gdd-panelwidth-storyboard-dock", edge: "left", min: 200, max: 420 });
        }
        $("sb-add-panel").onclick = () => {
            saveActiveLayerToPanel();
            S.paneles.push(nuevoPanel());
            S.activaIdx = S.paneles.length - 1;
            scheduleAutosave(); render();
        };

        function switchTo(i) {
            saveActiveLayerToPanel();
            S.activaIdx = i;
            render();
        }
        root.querySelectorAll(".sb-panel-item[data-idx]").forEach(el => {
            el.onclick = ev => { if (ev.target.closest("[data-del]")) return; switchTo(parseInt(el.dataset.idx, 10)); };
        });
        root.querySelectorAll(".gn-esc-del").forEach(btn => {
            btn.onclick = ev => {
                ev.stopPropagation();
                const i = parseInt(btn.dataset.del, 10);
                S.paneles.splice(i, 1);
                if (S.activaIdx >= S.paneles.length) S.activaIdx = Math.max(0, S.paneles.length - 1);
                scheduleAutosave(); render();
            };
        });
        // Arrastrar paneles para reordenarlos.
        let dragIdx = null;
        root.querySelectorAll(".sb-panel-item[draggable]").forEach(el => {
            el.addEventListener("dragstart", () => { dragIdx = parseInt(el.dataset.idx, 10); el.classList.add("dragging"); });
            el.addEventListener("dragend", () => el.classList.remove("dragging"));
            el.addEventListener("dragover", ev => { ev.preventDefault(); el.classList.add("drag-over"); });
            el.addEventListener("dragleave", () => el.classList.remove("drag-over"));
            el.addEventListener("drop", ev => {
                ev.preventDefault(); el.classList.remove("drag-over");
                const dropIdx = parseInt(el.dataset.idx, 10);
                if (dragIdx === null || dragIdx === dropIdx) return;
                saveActiveLayerToPanel();
                const wasActive = S.paneles[S.activaIdx];
                const [moved] = S.paneles.splice(dragIdx, 1);
                S.paneles.splice(dropIdx, 0, moved);
                S.activaIdx = S.paneles.indexOf(wasActive);
                scheduleAutosave(); render();
            });
        });

        $("sb-play-btn").onclick = openAnim;
        const dockToggle = $("sb-dock-toggle");
        if (dockToggle) dockToggle.onclick = () => {
            const collapsed = localStorage.getItem(DOCK_KEY) === "1";
            localStorage.setItem(DOCK_KEY, collapsed ? "0" : "1");
            render();
        };

        const p = S.paneles[S.activaIdx];
        if (p) {
            const cnv = $("sb-canvas");
            buildLayerCanvases(p);
            compositeLayers();
            wireCanvas(cnv);

            $("sb-escena").oninput = e => { p.escena = e.target.value; scheduleAutosave(); syncPanelListItem(); };
            $("sb-plano").oninput = e => { p.plano = e.target.value; scheduleAutosave(); syncPanelListItem(); };
            $("sb-panel-dur").onchange = e => { p.duracion = Math.max(0.2, parseFloat(e.target.value) || 2); scheduleAutosave(); };
            // FIX (pedido del usuario -- "que la preview de la descripción
            // se actualice en tiempo real mientras se escribe"): antes solo
            // se refrescaba al cambiar de panel (render() completo).
            $("sb-accion").oninput = e => { p.accion = e.target.value; scheduleAutosave(); syncPanelListItem(); };
            $("sb-vozoff").oninput = e => { p.vozOff = e.target.value; scheduleAutosave(); syncPanelListItem(); };
            function syncPanelListItem() {
                const item = root.querySelector(`.sb-panel-item[data-idx="${S.activaIdx}"] .sb-panel-item-txt`);
                if (item) item.textContent = `${S.activaIdx + 1}. ${panelPreviewTxt(p)}`;
            }

            $("sb-zoom-in").onclick = () => { view.scale = Math.min(6, view.scale * 1.25); applyView(cnv); };
            $("sb-zoom-out").onclick = () => { view.scale = Math.max(0.25, view.scale / 1.25); applyView(cnv); };
            $("sb-zoom-reset").onclick = () => fitToScreen(cnv, $("sb-canvas-wrap"));

            root.querySelectorAll("[data-tool]").forEach(btn => { btn.onclick = () => selectTool(btn.dataset.tool); });
            $("sb-sel-copy").onclick = copySel; $("sb-sel-cut").onclick = cutSel; $("sb-sel-paste").onclick = pasteSel;
            $("sb-sel-all").onclick = selectAll; $("sb-sel-invert").onclick = invertSel; $("sb-sel-none").onclick = deselect;
            $("sb-tol").oninput = e => { tool.tol = parseInt(e.target.value, 10) || 0; };
            root.querySelectorAll("[data-adj]").forEach(inp => inp.oninput = () => { adjVals[inp.dataset.adj] = parseInt(inp.value, 10) || 0; previewAdjust(); });
            $("sb-adj-apply").onclick = commitAdjust; $("sb-adj-reset").onclick = cancelAdjust;
            $("sb-adj-invert").onclick = () => quickAdjust("invert"); $("sb-adj-gray").onclick = () => quickAdjust("gray");
            // Flyout de formas (rect/ellipse/line) -- el botón
            // principal repite directo la última forma usada, la flechita
            // abre el popover para elegir otra (reusa openFloatingPopover/
            // closeFloatingPopover, el mismo arreglo anti-recorte que ya
            // usa la rueda de colores más abajo).
            const shapeMainBtn = $("sb-shape-tool-btn"), shapeCaret = $("sb-shape-flyout-caret"), shapeFlyout = $("sb-shape-flyout");
            if (shapeMainBtn) shapeMainBtn.onclick = () => selectTool(lastShapeTool);
            if (shapeCaret && shapeFlyout) {
                shapeCaret.onclick = ev => {
                    ev.stopPropagation();
                    if (shapeFlyout.classList.contains("hidden")) openFloatingPopover(shapeFlyout, shapeCaret);
                    else closeFloatingPopover(shapeFlyout);
                };
            }
            if (shapeFlyout) {
                shapeFlyout.querySelectorAll("[data-shape]").forEach(b => b.onclick = () => {
                    selectTool(b.dataset.shape);
                    closeFloatingPopover(shapeFlyout);
                });
            }
            $("sb-size").oninput = e => { tool.size = parseInt(e.target.value, 10); };
            $("sb-color-hex").oninput = e => setColor(e.target.value);
            $("sb-eyedrop-btn").onclick = async () => {
                // NUEVO (bug reportado -- "tu WebView no soporta el
                // selector de color de pantalla"): window.EyeDropper es
                // una API de Chromium (funciona en WebView2/Windows) que
                // WebKitGTK (el motor real detrás del WebView en Linux) no
                // implementa -- ahí se usa cap_pick_screen_color en su
                // lugar (arrastras un recuadro chiquito sobre el color con
                // spectacle, se promedia lo que quedó adentro).
                if (window.EyeDropper) {
                    try { const res = await new window.EyeDropper().open(); setColor(res.sRGBHex); } catch (e) {}
                    return;
                }
                try {
                    const hex = await invoke("cap_pick_screen_color");
                    if (hex) setColor(hex);
                } catch (e) {
                    // Cancelado o sin spectacle -- ya viene con un mensaje
                    // claro del lado de Rust, no hace falta uno genérico
                    // encima si el usuario simplemente lo canceló.
                    const msg = e && e.message ? e.message : e;
                    if (msg && !/cancel/i.test(String(msg))) alert("No se pudo elegir el color: " + msg);
                }
            };
            $("sb-wheel-toggle").onclick = () => {
                const pop = $("sb-wheel-pop");
                if (pop.classList.contains("hidden")) {
                    openFloatingPopover(pop, $("sb-wheel-toggle"));
                    wireColorWheel($("sb-wheel"), $("sb-wheel-value"));
                } else {
                    closeFloatingPopover(pop);
                }
            };

            // Varias paletas guardadas estilo Aseprite (con nombre,
            // e importables desde texto o desde una imagen).
            function paletaActiva() { return S.paletas[S.paletaActivaIdx]; }
            $("sb-palette-select").onchange = e => { S.paletaActivaIdx = parseInt(e.target.value, 10); scheduleAutosave(); render(); };
            $("sb-palette-new").onclick = () => {
                const nombre = prompt("Nombre de la nueva paleta:", `Paleta ${S.paletas.length + 1}`);
                if (nombre === null) return;
                S.paletas.push({ id: "p" + Date.now().toString(36), nombre: nombre.trim() || `Paleta ${S.paletas.length + 1}`, colores: [] });
                S.paletaActivaIdx = S.paletas.length - 1;
                scheduleAutosave(); render();
            };
            $("sb-palette-del").onclick = () => {
                if (S.paletas.length <= 1) return;
                if (!confirm(`¿Eliminar la paleta "${paletaActiva().nombre}"?`)) return;
                S.paletas.splice(S.paletaActivaIdx, 1);
                S.paletaActivaIdx = Math.max(0, S.paletaActivaIdx - 1);
                scheduleAutosave(); render();
            };
            $("sb-palette-add").onclick = () => {
                const pal = paletaActiva();
                if (pal && !pal.colores.includes(tool.color)) { pal.colores.push(tool.color); scheduleAutosave(); render(); }
            };
            $("sb-palette-import-text").onclick = () => {
                const texto = prompt("Pega aquí cualquier texto con colores en formato #hex (ej: #ff0000, #00ff00…) -- se detectan todos automáticamente:");
                if (!texto) return;
                const hexes = extractHexFromText(texto);
                if (!hexes.length) { alert("No encontré ningún color en formato #hex en ese texto."); return; }
                const pal = paletaActiva();
                hexes.forEach(h => { if (!pal.colores.includes(h)) pal.colores.push(h); });
                scheduleAutosave(); render();
                U.toast(`Se agregaron ${hexes.length} color${hexes.length === 1 ? "" : "es"} a "${pal.nombre}".`);
            };
            $("sb-palette-import-img").onclick = () => $("sb-palette-file").click();
            $("sb-palette-file").onchange = async e => {
                const file = e.target.files && e.target.files[0];
                if (!file) return;
                try {
                    const hexes = await extractPaletteFromImage(file, 8);
                    const pal = paletaActiva();
                    hexes.forEach(h => { if (!pal.colores.includes(h)) pal.colores.push(h); });
                    scheduleAutosave(); render();
                    U.toast(`Se sacaron ${hexes.length} colores dominantes de la imagen y se agregaron a "${pal.nombre}".`);
                } catch (err) { alert("No se pudo leer esa imagen."); }
                e.target.value = "";
            };
            root.querySelectorAll("[data-pal]").forEach(btn => {
                btn.onclick = () => setColor(btn.style.background ? rgbCssToHex(btn.style.background) : tool.color);
                btn.oncontextmenu = ev => {
                    ev.preventDefault();
                    paletaActiva().colores.splice(parseInt(btn.dataset.pal, 10), 1);
                    scheduleAutosave(); render();
                };
            });
            // Variaciones de luz/sombra a partir del color actual.
            $("sb-shades-btn").onclick = () => {
                const pop = $("sb-shades-pop");
                const wasHidden = pop.classList.contains("hidden");
                const shades = generateShades(tool.color);
                pop.innerHTML = shades.map(s => `<button type="button" class="sb-shade-swatch" data-shade="${s.hex}" style="background:${s.hex}" title="${s.label}: ${s.hex.toUpperCase()}"></button>`).join("");
                if (wasHidden) openFloatingPopover(pop, $("sb-shades-btn")); else closeFloatingPopover(pop);
                pop.querySelectorAll("[data-shade]").forEach(b => b.onclick = () => { setColor(b.dataset.shade); closeFloatingPopover(pop); });
            };

            // Elegir la resolución interna del panel.
            $("sb-res-preset").onchange = e => {
                if (e.target.value === "custom") { render(); return; }
                const [, w, h] = RES_PRESETS.find(([id]) => id === e.target.value) || [];
                if (w && h) { saveActiveLayerToPanel(); applyResolution(w, h); }
            };
            const resApply = $("sb-res-apply");
            if (resApply) resApply.onclick = () => {
                saveActiveLayerToPanel();
                applyResolution(parseInt($("sb-res-w").value, 10), parseInt($("sb-res-h").value, 10));
            };

            $("sb-undo-btn").onclick = doUndo;
            $("sb-clear-btn").onclick = () => {
                if (!confirm("¿Vaciar el dibujo de la capa activa?")) return;
                pushUndo();
                const c = activeLayerCtx();
                if (c) c.clearRect(0, 0, CW, CH);
                saveActiveLayerToPanel();
                compositeLayers();
                scheduleAutosave(); updateThumb(S.activaIdx);
            };

            // Panel de capas.
            $("sb-layer-add").onclick = () => {
                saveActiveLayerToPanel();
                const nueva = nuevaCapa(`Capa ${p.layers.length + 1}`);
                p.layers.splice(p.activeLayer + 1, 0, nueva);
                p.activeLayer = p.activeLayer + 1;
                scheduleAutosave(); render();
            };
            root.querySelectorAll(".sb-layer-row[data-layer]").forEach(row => {
                row.onclick = ev => {
                    if (ev.target.closest("button") || ev.target.closest("input") || ev.target.closest("select")) return;
                    saveActiveLayerToPanel();
                    p.activeLayer = parseInt(row.dataset.layer, 10);
                    render();
                };
            });
            root.querySelectorAll("[data-layervis]").forEach(btn => btn.onclick = () => { const i = parseInt(btn.dataset.layervis, 10); p.layers[i].visible = !p.layers[i].visible; scheduleAutosave(); compositeLayers(); render(); });
            root.querySelectorAll("[data-layername]").forEach(inp => inp.oninput = () => { p.layers[parseInt(inp.dataset.layername, 10)].nombre = inp.value; scheduleAutosave(); });
            // NUEVO (pedido del usuario -- "permite cambiar el orden de las
            // capas arrastrándolas, no con las flechitas"): mismo patrón de
            // arrastre que la lista de paneles/escenas.
            let dragLayerIdx = null;
            root.querySelectorAll(".sb-layer-row[draggable]").forEach(row => {
                row.addEventListener("dragstart", ev => { dragLayerIdx = parseInt(row.dataset.layer, 10); row.classList.add("dragging"); ev.stopPropagation(); });
                row.addEventListener("dragend", () => row.classList.remove("dragging"));
                row.addEventListener("dragover", ev => { ev.preventDefault(); ev.stopPropagation(); row.classList.add("drag-over"); });
                row.addEventListener("dragleave", () => row.classList.remove("drag-over"));
                row.addEventListener("drop", ev => {
                    ev.preventDefault(); ev.stopPropagation();
                    row.classList.remove("drag-over");
                    const dropIdx = parseInt(row.dataset.layer, 10);
                    if (dragLayerIdx === null || dragLayerIdx === dropIdx) return;
                    saveActiveLayerToPanel();
                    const activeLayerRef = p.layers[p.activeLayer];
                    const [moved] = p.layers.splice(dragLayerIdx, 1);
                    p.layers.splice(dropIdx, 0, moved);
                    p.activeLayer = p.layers.indexOf(activeLayerRef);
                    scheduleAutosave(); render();
                });
            });
            root.querySelectorAll("[data-layerdup]").forEach(btn => btn.onclick = () => {
                saveActiveLayerToPanel();
                const i = parseInt(btn.dataset.layerdup, 10);
                const copia = JSON.parse(JSON.stringify(p.layers[i]));
                copia.id = "l" + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
                copia.nombre = copia.nombre + " (copia)";
                p.layers.splice(i + 1, 0, copia);
                p.activeLayer = i + 1;
                scheduleAutosave(); render();
            });
            root.querySelectorAll("[data-layermerge]").forEach(btn => btn.onclick = () => {
                const i = parseInt(btn.dataset.layermerge, 10);
                if (i >= p.layers.length - 1) return;
                saveActiveLayerToPanel();
                const top = layerCanvases[i], below = layerCanvases[i + 1];
                if (top && below) {
                    const bctx = below.getContext("2d");
                    bctx.save();
                    bctx.globalAlpha = Math.max(0, Math.min(1, (p.layers[i].opacidad ?? 100) / 100));
                    bctx.globalCompositeOperation = compositeOpFor(p.layers[i].blend);
                    bctx.drawImage(top, 0, 0);
                    bctx.restore();
                }
                p.layers.splice(i, 1);
                p.activeLayer = Math.min(i, p.layers.length - 1);
                saveAllLayersToPanel();
                scheduleAutosave(); render();
            });
            root.querySelectorAll("[data-layerdel]").forEach(btn => btn.onclick = () => {
                if (p.layers.length <= 1) return;
                const i = parseInt(btn.dataset.layerdel, 10);
                p.layers.splice(i, 1);
                if (p.activeLayer >= p.layers.length) p.activeLayer = p.layers.length - 1;
                scheduleAutosave(); render();
            });
            root.querySelectorAll("[data-layeropacity]").forEach(inp => inp.oninput = () => {
                p.layers[parseInt(inp.dataset.layeropacity, 10)].opacidad = parseInt(inp.value, 10);
                compositeLayers(); scheduleAutosave();
            });
            root.querySelectorAll("[data-layerblend]").forEach(sel => sel.onchange = () => {
                p.layers[parseInt(sel.dataset.layerblend, 10)].blend = sel.value;
                compositeLayers(); scheduleAutosave();
            });
        }

        $("sb-dl-sheet").onclick = async () => {
            const dataUrl = await exportContactSheet();
            const a = document.createElement("a");
            const name = `${U.slugFrom(S.titulo || "storyboard")}-hoja-de-contacto.png`;
            a.href = dataUrl; a.download = name;
            document.body.appendChild(a); a.click(); a.remove();
            U.notifyDownload(name);
        };
        $("sb-dl-md").onclick = () => {
            saveActiveLayerToPanel();
            const name = `${U.slugFrom(S.titulo || "storyboard")}.md`;
            const blob = new Blob([exportMd()], { type: "text/plain" });
            const url = URL.createObjectURL(blob);
            const a = document.createElement("a");
            a.href = url; a.download = name;
            document.body.appendChild(a); a.click(); a.remove();
            setTimeout(() => URL.revokeObjectURL(url), 2000);
            U.notifyDownload(name);
        };
        $("sb-dl-panel").onclick = () => {
            const cnv = root.querySelector("#sb-canvas");
            if (!cnv) return;
            const name = `${U.slugFrom(S.titulo || "storyboard")}-panel-${S.activaIdx + 1}.png`;
            const a = document.createElement("a");
            a.href = cleanDataUrl(cnv); a.download = name;
            document.body.appendChild(a); a.click(); a.remove();
            U.notifyDownload(name);
        };
        $("sb-projects-btn").onclick = abrirModalGuardados;
        $("sb-guardados-close").onclick = () => { $("sb-modal-guardados").style.display = "none"; };
        $("sb-save-btn").onclick = ev => { ev.stopPropagation(); $("sb-save-menu").classList.toggle("hidden"); };
        $("sb-save-menu").querySelectorAll("[data-saveact]").forEach(btn => {
            btn.onclick = () => {
                $("sb-save-menu").classList.add("hidden");
                if (btn.dataset.saveact === "proyecto") guardarDisco();
                else if (btn.dataset.saveact === "hoja") $("sb-dl-sheet").click();
                else if (btn.dataset.saveact === "md") $("sb-dl-md").click();
                else if (btn.dataset.saveact === "panel") $("sb-dl-panel").click();
                else if (btn.dataset.saveact === "combinado") U.openCombinedModal({ tipo: "storyboard", getCurrent: () => ({ filename: S.archivoActual, titulo: S.titulo || S.archivoActual }), onChange: refreshComboBadge });
            };
        });
        // NUEVO (pedido del usuario -- "el sistema de guardado necesita
        // también un botón de 'nuevo'"): nunca toca el disco -- solo
        // vacía el storyboard que se está editando ahora mismo.
        $("sb-new-btn").onclick = () => {
            saveActiveLayerToPanel(); // vuelca la capa activa a p.layers[].imagen antes de revisar si hay algo dibujado
            const tieneContenido = S.paneles.some(p => p.layers.some(l => l.imagen)) || S.paneles.length > 1;
            if (tieneContenido && !confirm("¿Empezar un storyboard nuevo? Los cambios sin guardar del actual se pierden (esto no borra ningún archivo ya guardado).")) return;
            S.paneles = [nuevoPanel()]; S.activaIdx = 0; S.archivoActual = null;
            scheduleAutosave(); render();
        };
        $("sb-delete-btn").onclick = async () => {
            if (!S.archivoActual) {
                if (!confirm("Este storyboard todavía no se guardó en disco. ¿Vaciar todo el contenido actual de todas formas?")) return;
                S.paneles = [nuevoPanel()]; S.activaIdx = 0;
                scheduleAutosave(); render();
                return;
            }
            if (!confirm(`¿Eliminar "${S.archivoActual}" definitivamente? Esta acción no se puede deshacer.`)) return;
            try {
                const dir = await U.getBaseDir("Storyboards");
                await invoke("fs_remove", { path: `${dir}/${S.archivoActual}.storyboard.json` });
            } catch (e) {}
            S.paneles = [nuevoPanel()]; S.activaIdx = 0; S.archivoActual = null;
            scheduleAutosave(); render();
        };
    }
    function rgbCssToHex(css) {
        // los swatches guardan el color en style.background como hex directo
        // (se setea con el mismo string hex) -- si por algún motivo el
        // navegador lo normalizó a rgb(...), se convierte aquí.
        const m = /^rgb\((\d+),\s*(\d+),\s*(\d+)\)$/.exec(css);
        if (!m) return css;
        return rgbToHex(parseInt(m[1], 10), parseInt(m[2], 10), parseInt(m[3], 10));
    }

    const ICONS = ["folder", "add", "close", "play_circle", "pause_circle", "stop_circle", "skip_prev", "skip_next",
        "save", "check", "brush", "edit", "blend", "eraser", "colorize", "palette", "undo", "delete_sweep",
        "delete", "download", "refresh", "image", "format_color_fill", "gesture", "crop_square", "circle",
        "horizontal_rule", "fit_screen", "chevron_left", "chevron_right", "visibility", "visibility_off",
        "expand_less", "expand_more", "content_copy", "call_merge", "gradient", "apps", "drag_indicator",
        "select_all", "auto_fix_high", "open_with", "text_fields", "content_cut", "content_paste"];

    function onDocClickCloseSaveMenu(ev) {
        const menu = document.getElementById("sb-save-menu");
        if (menu && !menu.classList.contains("hidden") && !ev.target.closest(".gn-save-menu-wrap")) menu.classList.add("hidden");
    }

    window.GDD_DOCS.register("storyboard", {
        async mount(container) {
            root = container;
            root.classList.add("gn-container");
            if (!loadAutosave() && !S.paneles.length) S.paneles.push(nuevoPanel());
            migrateAll();
            syncProyecto();
            await loadShortcutsConfig();
            await U.preloadIcons(ICONS);
            document.addEventListener("keydown", onKeyDown);
            document.addEventListener("keyup", onKeyUp);
            document.addEventListener("mousemove", onGlobalMouseMove);
            document.addEventListener("mousedown", onGlobalMouseDown, true);
            document.addEventListener("contextmenu", onGlobalContextMenu);
            document.addEventListener("click", onDocClickCloseSaveMenu);
            render();
            refreshComboBadge(); // ver la nota gemela en guion.js
        },
        onShow: syncProyecto,
        open(filename) { return cargarDisco(filename); },
        unmount() {
            clearTimeout(saveDebounce);
            closeAnim();
            saveActiveLayerToPanel();
            document.removeEventListener("keydown", onKeyDown);
            document.removeEventListener("keyup", onKeyUp);
            document.removeEventListener("mousemove", onGlobalMouseMove);
            document.removeEventListener("mousedown", onGlobalMouseDown, true);
            document.removeEventListener("contextmenu", onGlobalContextMenu);
            document.removeEventListener("click", onDocClickCloseSaveMenu);
        },
    });
})();
