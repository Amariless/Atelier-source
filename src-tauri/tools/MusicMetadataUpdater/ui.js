// ui.js: Music Metadata Updater v10 (segunda ronda de auditoría)
//
// Cambios de esta revisión:
// - Marca de advertencia: se cambió el emoji ⚠️ por un "!" en ASCII, rojo
//   (punto 4), tanto en la columna de bitrate reportado como en la de
//   estimado real.
// - Pestaña "Tamaño" reescrita por completo:
//     · Encabezados de columna ordenables (clic = alterna asc/desc, con
//       flecha ▲/▼ indicando la columna y dirección activas): punto 6.
//     · Clic derecho en un encabezado (excepto "Archivo") abre un mini
//       menú para filtrar por "menores a" / "mayores a" un valor: punto 7.
//     · Selección múltiple por checkbox + botón "Redescargar seleccionadas"
//      : punto 9/10.
//     · Cola de redescargas con límite de concurrencia (2 a la vez): las
//       canciones en cola mientras el límite está ocupado muestran "En
//       cola…" en gris; al empezar a descargar se reemplaza por una barra
//       de progreso: puntos 8 y 10.
//     · Las canciones en cola / descargando / recién redescargadas se
//       separan en su propia sección arriba de la tabla principal, con los
//       valores ya actualizados tras el re-escaneo: punto 9.
//     · Al terminar una redescarga exitosa, se vuelve a analizar el
//       espectro SOLO de esa canción automáticamente: punto 5.
//     · Si la mejor fuente encontrada en línea no alcanza la calidad
//       configurada, se muestra una advertencia explícita en vez de dejar
//       los valores viejos sin explicación: punto 12.
//
// El resto del archivo (pestañas, tabla de canciones, edición inline,
// renombrado de archivo, asterisco de re-búsqueda individual, modales de
// letra/portada) queda igual que antes.

(function () {

// FIX (bug reportado -- "la carpeta por defecto solo cuenta para Windows,
// falla en Linux, y creó una carpeta 'C:\Users\User\...' dentro de Alejo
// Tools"): era un literal fijo de Windows -- en Linux ni existe esa ruta,
// y si algo la usaba tal cual para crear/escribir algo, "C:\Users\User\..."
// se trataba como un nombre de carpeta LITERAL (los dos puntos y las
// barras invertidas no son especiales ahí) en vez de una ruta absoluta.
// Ahora se resuelve de verdad al arrancar (mismo comando que ya usa Audio
// Downloader, dl_default_music_dir -- ver downloader.rs, ya corregido con
// la crate "dirs" para dar la carpeta de Música real de cualquier SO) --
// el literal de Windows queda solo como último recurso si ni eso funciona.
let DEFAULT_FOLDER_FALLBACK = "";
async function resolveDefaultFolderFallback() {
    try {
        DEFAULT_FOLDER_FALLBACK = await invoke("dl_default_music_dir");
    } catch (e) {
        DEFAULT_FOLDER_FALLBACK = "";
    }
}
const DEFAULT_REDOWNLOAD_QUALITY = "320";
const REDOWNLOAD_CONCURRENCY = 2;

const SIZE_COLUMNS = [
    { key: "file",                   label: "Archivo",            sortable: true,  filterable: false, type: "string" },
    { key: "size_kb",                label: "Tamaño",              sortable: true,  filterable: true,  type: "number", unit: "KB" },
    { key: "bitrate_kbps",           label: "Bitrate reportado",   sortable: true,  filterable: true,  type: "number", unit: "kbps" },
    { key: "cutoff_hz",              label: "Corte real (Hz)",     sortable: true,  filterable: true,  type: "number", unit: "Hz", fromSpectrum: true },
    { key: "estimated_bitrate_kbps", label: "Estimado real",       sortable: true,  filterable: true,  type: "number", unit: "kbps", fromSpectrum: true },
];

const S = {
    scanData:   null,
    scanFilter: { text: '', missingOnly: false, field: 'all' },
    detailView: 'songs',
    busy:       false,
    toolId:     null,
    redownloadQuality: DEFAULT_REDOWNLOAD_QUALITY,
    // NUEVO: qué campos están habilitados en Settings > Metadata Editor
    // (config.json, misma fuente que ya usa el backend -- ver
    // read_enabled_fields en metadata.rs) -- filtra qué checks se ofrecen
    // en "Forzar re-búsqueda para" (ver renderForceFieldsDropdown). artist/
    // title no están aquí porque no son un "campo habilitado/deshabilitado"
    // -- siempre se pueden forzar desde el nombre de archivo.
    enabledFields: { album: true, year: true, genre: true, cover: true, lyrics: true, lyrics_sync: true },
    spectrumResults: {},   // path -> SpectrumResult
    spectrumBusy: false,
    genreList: null,       // NUEVO: caché en memoria de los géneros de la whitelist (genres.json)

    // ── Estado de la pestaña "Tamaño" ──
    sizeSort: { col: null, dir: 1 },      // dir: 1 asc, -1 desc
    sizeFilters: {},                       // col -> { op: 'lt'|'gt', value }
    sizeOnlyIrregular: false,              // NUEVO (escáner #7): filtro rápido "solo bitrate irregular"
    selectedSize: new Set(),               // paths marcados con checkbox
    redownloadQueue: [],                   // paths esperando turno
    redownloadState: {},                   // path -> { status, ... }
    redownloadActiveCount: 0,
    // NUEVO (metadata #5): URL (y bitrate real ya sondeado) elegidos a mano
    // en el menú de candidatas de re-descarga (ver openSongPicker) para el
    // próximo path que entre a la cola -- runRedownload los consume y los
    // borra. Separado de redownloadQueue/State para no tocar la forma de
    // esas dos estructuras.
    redownloadChosenUrl: {},
    redownloadChosenAbr: {},
};

function q(sel)    { return document.querySelector(sel); }
function qa(sel)   { return document.querySelectorAll(sel); }

// FIX (auditoría -- rendimiento): mismo helper que ya usan Sistema/ui.js y
// DescargarMusica/ui-explorer.js -- aquí faltaba, así que el buscador del
// escáner (ver #md-scan-search más abajo) reconstruía toda la lista de
// canciones (potencialmente 900+) en CADA tecla, no solo cuando el usuario
// termina de escribir.
function debounce(fn, ms) {
    let t = null;
    return (...args) => {
        clearTimeout(t);
        t = setTimeout(() => fn(...args), ms);
    };
}

// NUEVO (notificaciones -- whitelist punto 3): saber si el usuario está
// mirando esta herramienta Y su pestaña "Actualizar" ahora mismo, para no
// avisarle de algo que ya tiene delante. `ctx` (window._toolCtx) es un
// parámetro que main.js le inyecta a todo ui.js -- ver loadToolUi.
function isOnActualizarTab() {
    if (typeof ctx === "undefined" || !ctx || !ctx.activeTool || ctx.activeTool.id !== "MusicMetadataUpdater") return false;
    const t = document.querySelector('.md-tab[data-tab="update"]');
    return !!(t && t.classList.contains("active"));
}
function ce(t,c,x) { const e=document.createElement(t); if(c) e.className=c; if(x) e.textContent=x; return e; }

function escapeHtml(v) { return String(v == null ? "" : v).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"); }

// ── Nombre de archivo y etiquetas que no coinciden ──────────────────────
// Lista con una decisión por archivo (usar el nombre, usar las etiquetas o
// dejarlo como está) y botones para aplicar una a todos. Nada se modifica
// hasta confirmar. Devuelve true si se debe seguir con la actualización.
function resolveNameMismatches(eng, items) {
    return new Promise(resolve => {
        const bg = ce("div", "md-modal-bg");
        const rows = items.map((m, i) => `
            <div class="md-mm-row" data-i="${i}">
                <div class="md-mm-names">
                    <div><span class="md-mm-k">Nombre</span>${escapeHtml(m.name_artist)} - ${escapeHtml(m.name_title)}</div>
                    <div><span class="md-mm-k">Etiquetas</span>${escapeHtml(m.tag_artist || "(vacío)")} - ${escapeHtml(m.tag_title || "(vacío)")}</div>
                </div>
                <select class="md-mm-sel">
                    <option value="name">Usar el nombre</option>
                    <option value="tag">Usar las etiquetas</option>
                    <option value="skip">Dejar como está</option>
                </select>
            </div>`).join("");
        bg.innerHTML = `
            <div class="md-modal md-mm-modal">
                <div class="md-modal-header"><span>${items.length} ${items.length === 1 ? "archivo no coincide" : "archivos no coinciden"} con sus etiquetas</span></div>
                <div class="md-mm-hint">El nombre del archivo y las etiquetas dicen cosas distintas. "Usar el nombre" corrige las etiquetas; "Usar las etiquetas" renombra el archivo.</div>
                <div class="md-modal-body md-mm-list">${rows}</div>
                <div class="md-modal-footer md-mm-foot">
                    <button type="button" class="md-btn-secondary" data-all="name">Todos: usar el nombre</button>
                    <button type="button" class="md-btn-secondary" data-all="tag">Todos: usar las etiquetas</button>
                    <span style="flex:1"></span>
                    <button type="button" class="md-btn-secondary" data-act="cancel">Cancelar</button>
                    <button type="button" class="md-run-btn" data-act="apply">Aplicar y actualizar</button>
                </div>
            </div>`;
        document.body.appendChild(bg);
        const close = (v) => { bg.remove(); resolve(v); };
        bg.querySelectorAll("[data-all]").forEach(b => b.onclick = () => bg.querySelectorAll(".md-mm-sel").forEach(sel => sel.value = b.dataset.all));
        bg.querySelector('[data-act="cancel"]').onclick = () => close(false);
        bg.querySelector('[data-act="apply"]').onclick = async () => {
            const btn = bg.querySelector('[data-act="apply"]');
            btn.disabled = true; btn.textContent = "Aplicando…";
            let failed = 0;
            for (const row of bg.querySelectorAll(".md-mm-row")) {
                const choice = row.querySelector(".md-mm-sel").value;
                if (choice === "skip") continue;
                try { await eng.applyNameChoice(items[+row.dataset.i].path, choice); }
                catch (e) { failed++; }
            }
            if (failed) alert(`${failed} ${failed === 1 ? "archivo no se pudo" : "archivos no se pudieron"} resolver. Se sigue con el resto.`);
            close(true);
        };
    });
}
function escAttrJs(s) { return (s||"").replace(/&/g,"&amp;").replace(/"/g,"&quot;"); }

// NUEVO (general #1 -- alejarse de los emoji): mismo mecanismo que ya usa
// ExploradorCanciones -- íconos SVG reales (Material Symbols, Apache 2.0)
// bajados a mano a tools/_shared_icons/, leídos una vez y cacheados.
const _iconCache = {};
let _toolsDirCache = null;
async function loadIcon(name) {
    if (_iconCache[name]) return _iconCache[name];
    const _a = window.AtelierIcons && window.AtelierIcons.legacy(name);
    if (_a) return (_iconCache[name] = _a);
    try {
        if (!_toolsDirCache) _toolsDirCache = await invoke("get_tools_dir");
        const path = `${_toolsDirCache}/_shared_icons/${name}.svg`;
        const bytes = await invoke("fs_read_file", { path });
        const svg = new TextDecoder().decode(new Uint8Array(bytes));
        _iconCache[name] = svg;
        return svg;
    } catch (e) {
        return "";
    }
}
async function applyIcons(root) {
    const els = (root || document).querySelectorAll("[data-icon]");
    await Promise.all(Array.from(els).map(async el => {
        el.innerHTML = await loadIcon(el.dataset.icon);
    }));
}

function fmtDur(secs) {
    if (typeof secs !== "number" || !isFinite(secs) || secs < 0) return "-";
    const m = Math.floor(secs / 60);
    const s = Math.round(secs % 60);
    return `${m}:${String(s).padStart(2, "0")}`;
}

function Engine() {
    const eng = window.MetadataEngine;
    if (!eng) throw new Error("engine.js no se cargó (window.MetadataEngine no existe).");
    return eng;
}

// FIX (mismo bug que DescargarMusica -- ver el comentario grande junto a
// DEFAULT_FOLDER_FALLBACK): un default_folder guardado con pinta de ruta
// de Windows (letra de unidad + ":\" o ":/") no significa nada en Linux --
// se trata igual que si el campo viniera vacío, y se cae al default real
// en vez de arrastrar un valor que nunca va a existir en este sistema.
function looksLikeWindowsPath(p) { return /^[a-zA-Z]:[\\/]/.test(p); }
const _isWindowsPlatform = navigator.platform && /win/i.test(navigator.platform);

// ── config.json de Settings (carpeta predeterminada + calidad de redescarga) ──
async function loadMetadataConfig() {
    await resolveDefaultFolderFallback();
    try {
        const toolsDir = await invoke("get_user_data_dir");
        const path = `${toolsDir}/${S.toolId}/config.json`;
        const exists = await invoke("fs_exists", { path });
        if (!exists) return DEFAULT_FOLDER_FALLBACK;
        const bytes = await invoke("fs_read_file", { path });
        const text = new TextDecoder().decode(new Uint8Array(bytes));
        const cfg = JSON.parse(text);
        S.redownloadQuality = (cfg.redownload_quality && String(cfg.redownload_quality)) || DEFAULT_REDOWNLOAD_QUALITY;
        if (cfg.enabled_fields && typeof cfg.enabled_fields === "object") {
            S.enabledFields = Object.assign({}, S.enabledFields, cfg.enabled_fields);
        }
        const savedFolder = cfg.default_folder && cfg.default_folder.trim();
        if (savedFolder && (_isWindowsPlatform || !looksLikeWindowsPath(savedFolder))) {
            return savedFolder;
        }
        return DEFAULT_FOLDER_FALLBACK;
    } catch (e) {
        console.warn("MusicMetadataUpdater: no se pudo cargar config.json:", e);
        S.redownloadQuality = DEFAULT_REDOWNLOAD_QUALITY;
        return DEFAULT_FOLDER_FALLBACK;
    }
}

function fmtSize(kb) {
    if (kb >= 1024) return (kb/1024).toFixed(1) + " MB";
    return kb + " KB";
}

// FIX (escáner #2): antes "solo faltantes" solo distinguía "falta ALGO" sin
// importar qué campo estuviera elegido en el selector: ahora, si hay un
// campo específico elegido, se filtra por ESE campo puntual. "genre" usa el
// mismo criterio que las estadísticas del backend (canónico o crudo, lo que
// exista) para no contradecir lo que ya se corrigió ahí.
function isFieldMissing(song, field) {
    switch (field) {
        case "artist": return !song.artist;
        case "title":  return !song.title;
        case "album":  return !song.album;
        case "genre":  return !(song.genre_canonical || song.genre);
        case "year":   return !song.year;
        case "lyrics": return !song.has_lyrics;
        case "cover":  return !song.has_cover;
        case "lyrics_sync": return !song.has_lyrics_sync;
        default:
            return !song.artist || !song.title || !song.album
                || !(song.genre_canonical || song.genre) || !song.year
                || !song.has_lyrics || !song.has_cover;
    }
}

// NUEVO: deshacer el último cambio por canción: antes de cualquier
// escritura de tags (edición manual, elegir género, o la re-búsqueda
// automática del asterisco) se guarda una foto de artista/título/álbum/
// género/año tal como estaban, para poder revertirlos con un clic si el
// resultado no era el correcto. Deliberadamente NO cubre letra/portada -
// mantener su contenido completo en memoria "por si acaso" en cada edición
// sería demasiado costoso para lo poco frecuente que se necesitaría.
// Un solo nivel de undo por canción (el snapshot se pisa con cada edición
// nueva y se borra al usarlo), no una pila completa.
const S_UNDO = new Map(); // path -> { artist, title, album, genre, year }

function snapshotForUndo(path) {
    const song = S.scanData?.songs.find(s => s.path === path);
    if (!song) return;
    S_UNDO.set(path, {
        artist: song.artist, title: song.title, album: song.album,
        genre: song.genre, year: song.year,
    });
}

async function undoSong(path) {
    const snap = S_UNDO.get(path);
    if (!snap) return;
    try {
        await Engine().writeTags(path, snap);
        S_UNDO.delete(path);
        const song = S.scanData?.songs.find(s => s.path === path);
        if (song) Object.assign(song, snap);
        renderDetail(S.detailView);
    } catch (e) {
        alert("No se pudo deshacer: " + (e.message || e));
    }
}

// NUEVO: definición de los checks de "Forzar re-búsqueda para" -- artist/
// title siempre se ofrecen (no son un campo de config.json, se completan
// desde el nombre de archivo); el resto se filtra por S.enabledFields
// (ver populateForceFieldsDropdown).
const FORCE_FIELD_DEFS = [
    { value: "artist",      label: "Artista (desde nombre de archivo)", gate: null },
    { value: "title",       label: "Título (desde nombre de archivo)",  gate: null },
    { value: "album",       label: "Álbum",              gate: "album" },
    { value: "genre",       label: "Género",             gate: "genre" },
    { value: "year",        label: "Año",                gate: "year" },
    { value: "cover",       label: "Portada",            gate: "cover" },
    { value: "lyrics",      label: "Letra",               gate: "lyrics" },
    { value: "lyrics_sync", label: "Letra sincronizada",  gate: "lyrics_sync" },
];

function populateForceFieldsDropdown() {
    const panel = q("#md-force-panel");
    if (!panel) return;
    // Conserva lo que ya estaba tildado (ej. el usuario lo marcó antes de
    // que config.json terminara de cargar) para no perder la selección al
    // repoblar.
    const prevChecked = new Set(Array.from(qa(".md-force-chk")).filter(c => c.checked).map(c => c.value));
    const visible = FORCE_FIELD_DEFS.filter(f => !f.gate || S.enabledFields[f.gate] !== false);
    panel.innerHTML = visible.map(f => `
        <label class="md-check-label"><input type="checkbox" class="md-force-chk" value="${f.value}" ${prevChecked.has(f.value) ? "checked" : ""}> ${f.label}</label>
    `).join("");
    qa(".md-force-chk").forEach(c => c.addEventListener("change", updateForceFieldsCount));
    updateForceFieldsCount();
}

function updateForceFieldsCount() {
    const n = Array.from(qa(".md-force-chk")).filter(c => c.checked).length;
    const el = q("#md-force-count");
    if (el) el.textContent = n ? `(${n})` : "";
}

function wireForceFieldsDropdown() {
    const toggle = q("#md-force-toggle");
    const panel  = q("#md-force-panel");
    const wrap   = q("#md-force-dropdown");
    if (!toggle || !panel || !wrap) return;
    toggle.addEventListener("click", e => {
        e.stopPropagation();
        panel.classList.toggle("hidden");
    });
    document.addEventListener("click", e => {
        if (!wrap.contains(e.target)) panel.classList.add("hidden");
    });
}

registerRenderer("metadata", {

  render(tool, area) {
    S.scanData = null;
    S.toolId = tool.id;
    S.spectrumResults = {};

    toolOutput.style.display = "none";
    area.style.cssText = "flex:1;min-height:0;overflow:hidden;display:flex;flex-direction:column;padding:0;border:none;";

    area.innerHTML = `
<div class="md-root">

  <div class="md-tabs">
    <button class="md-tab active" data-tab="update">Actualizar</button>
    <button class="md-tab"        data-tab="scan">Escanear</button>
  </div>

  <div class="md-panel" id="md-panel-update">

    <div class="md-field-row">
      <input class="md-path-inp" id="md-folder-path" type="text" placeholder="Ruta de la carpeta…">
      <button class="md-btn-secondary" id="md-pick-folder">Elegir</button>
    </div>

    <div class="md-options-row">
      <div class="md-opt-group">
        <span class="md-label">Velocidad</span>
        <div class="md-chips" id="md-speed-chips">
          <button class="md-chip"        data-w="3"  title="3 en paralelo: más lento, menos errores 429">Seguro</button>
          <button class="md-chip active" data-w="6"  title="6 en paralelo: equilibrio">Normal</button>
          <button class="md-chip"        data-w="10" title="10 en paralelo: más rápido">Rápido</button>
        </div>
      </div>
    </div>

    <!-- FIX (pedido del usuario -- "cambia el botón de rebúsqueda por un
         desplegable con los checks individuales, para tener todo más
         compacto, y que esto se adapte a los elegidos en config"): antes
         era una fila fija con 8 checkboxes SIEMPRE visibles (bug real
         aparte: ni siquiera respetaba qué campos estaban habilitados en
         Settings). Ahora es un botón que despliega el panel -- se cierra
         solo al elegir algo afuera, mismo patrón que los otros
         desplegables de esta app (ver wireForceFieldsDropdown) -- y el
         panel se repuebla con populateForceFieldsDropdown() usando
         S.enabledFields (cargado en loadMetadataConfig), así que un campo
         que desactivaste en Settings ni aparece aquí para forzarlo. -->
    <div class="md-options-row" id="md-force-row" style="align-items:center;">
      <div class="md-force-dropdown" id="md-force-dropdown">
        <button type="button" class="md-btn-secondary" id="md-force-toggle">Forzar re-búsqueda para… <span id="md-force-count"></span></button>
        <div class="md-force-panel hidden" id="md-force-panel"></div>
      </div>
    </div>

    <div class="md-progress-wrap hidden" id="md-progress-wrap">
      <div class="md-progress-bar"><div class="md-progress-fill" id="md-progress-fill"></div></div>
      <div class="md-progress-label" id="md-progress-label">0 / 0</div>
    </div>

    <div class="md-counters hidden" id="md-counters">
      <div class="md-counter"><div class="md-counter-val" id="cnt-updated">0</div><div class="md-counter-lbl">Actualizados</div></div>
      <div class="md-counter"><div class="md-counter-val" id="cnt-skipped">0</div><div class="md-counter-lbl">Sin cambios</div></div>
      <div class="md-counter"><div class="md-counter-val" id="cnt-notfound">0</div><div class="md-counter-lbl">Sin encontrar</div></div>
      <div class="md-counter"><div class="md-counter-val" id="cnt-errors">0</div><div class="md-counter-lbl">Errores</div></div>
    </div>

    <div class="md-field-row">
      <button class="md-run-btn" id="md-run-update" style="flex:1">Actualizar metadatos</button>
      <button class="md-btn-secondary" id="md-clear-cache" title="Borra el caché de búsquedas de esta carpeta: la próxima actualización vuelve a buscar todo desde cero, incluso lo que antes no se había encontrado">🗑 Limpiar caché</button>
      <button class="md-btn-secondary hidden" id="md-undo-update">↶ Deshacer última actualización</button>
    </div>
    <div class="md-update-log" id="md-update-log"></div>

  </div>

  <div class="md-panel hidden" id="md-panel-scan">

    <div class="md-field-row">
      <input class="md-path-inp" id="md-scan-path" type="text" placeholder="Ruta de la carpeta…">
      <button class="md-btn-secondary" id="md-pick-scan">Elegir</button>
    </div>

    <div class="md-scan-toolbar">
      <input class="md-search-inp" id="md-scan-search" type="text" placeholder="Filtrar canciones, artistas, álbumes…">
      <select class="md-filter-sel" id="md-filter-field">
        <option value="all">Todo</option>
        <option value="artist">Artista</option>
        <option value="title">Título</option>
        <option value="album">Álbum</option>
        <option value="genre">Género</option>
        <option value="year">Año</option>
        <option value="lyrics">Letra</option>
        <option value="cover">Portada</option>
        <option value="lyrics_sync">Letra sincronizada</option>
      </select>
      <label class="md-check-label">
        <input type="checkbox" id="md-missing-only"> Solo faltantes
      </label>
      <button class="md-btn-secondary" id="md-run-scan">Escanear</button>
    </div>

    <div class="md-progress-wrap hidden" id="md-scan-progress-wrap">
      <div class="md-progress-bar"><div class="md-progress-fill" id="md-scan-fill"></div></div>
      <div class="md-progress-label" id="md-scan-label">0 / 0</div>
    </div>

    <div class="md-scan-results hidden" id="md-scan-results">
      <div class="md-stat-cards" id="md-stat-cards"></div>
      <div class="md-detail-tabs">
        <button class="md-dtab active" data-view="songs">Canciones</button>
        <button class="md-dtab"        data-view="genre">Géneros</button>
        <button class="md-dtab"        data-view="year">Años</button>
        <button class="md-dtab"        data-view="album">Álbumes</button>
        <button class="md-dtab"        data-view="artist">Artistas</button>
        <button class="md-dtab"        data-view="size">Tamaño</button>
        <button class="md-dtab"        data-view="duplicates">Duplicados</button>
      </div>
      <div class="md-detail-body" id="md-detail-body"></div>
    </div>

  </div>

</div>

<div class="md-modal-bg hidden" id="md-lyrics-modal">
  <div class="md-modal">
    <div class="md-modal-header">
      <span id="md-modal-title">Letra</span>
      <button class="md-modal-close" id="md-modal-close">✕</button>
    </div>
    <div class="md-lyrics-editor">
      <div class="md-lyrics-gutter" id="md-lyrics-gutter"><div class="md-lyrics-gutter-line current">1</div></div>
      <textarea class="md-lyrics-area" id="md-lyrics-text" placeholder="Pega la letra aquí…"></textarea>
    </div>
    <div class="md-modal-footer">
      <span class="md-modal-hint">Clic derecho para buscar la letra</span>
      <button class="md-run-btn" id="md-lyrics-save" style="padding:8px 20px">Guardar</button>
    </div>
  </div>
</div>

<div class="md-modal-bg hidden" id="md-cover-modal">
  <div class="md-modal">
    <div class="md-modal-header">
      <span id="md-cover-modal-title">Portada</span>
      <button class="md-modal-close" id="md-cover-modal-close">✕</button>
    </div>
    <div class="md-cover-body">
      <div class="md-cover-preview-wrap">
        <img class="md-cover-preview hidden" id="md-cover-preview" alt="Portada">
        <div class="md-cover-placeholder" id="md-cover-placeholder">Sin portada: carga una imagen</div>
      </div>
    </div>
    <div class="md-modal-footer">
      <span class="md-modal-hint">JPG, PNG o WebP · mínimo recomendado 500×500 · Ctrl+V para pegar</span>
      <input type="file" id="md-cover-file" accept=".jpg,.jpeg,.png,.webp,image/jpeg,image/png,image/webp" style="display:none">
      <button class="md-btn-secondary" id="md-cover-paste">Pegar imagen</button>
      <button class="md-btn-secondary" id="md-cover-load-file">Cargar imagen</button>
      <button class="md-run-btn" id="md-cover-save" style="padding:8px 20px" disabled>Guardar portada</button>
    </div>
  </div>
</div>

<div class="md-modal-bg hidden" id="md-cover-picker-modal">
  <div class="md-modal">
    <div class="md-modal-header">
      <span id="md-cover-picker-title">Elegir portada</span>
      <button class="md-modal-close" id="md-cover-picker-close">✕</button>
    </div>
    <div class="md-cover-picker-body" id="md-cover-picker-body"></div>
  </div>
</div>

<div class="md-modal-bg hidden" id="md-song-picker-modal">
  <div class="md-modal md-modal-wide">
    <div class="md-modal-header">
      <span id="md-song-picker-title">Elegir fuente</span>
      <button class="md-modal-close" id="md-song-picker-close">✕</button>
    </div>
    <div class="md-song-picker-body" id="md-song-picker-body"></div>
  </div>
</div>

<div class="md-modal-bg hidden" id="md-genre-modal">
  <div class="md-modal">
    <div class="md-modal-header">
      <span id="md-genre-modal-title">Elegir género</span>
      <button class="md-modal-close" id="md-genre-modal-close">✕</button>
    </div>
    <div class="md-modal-search-wrap">
      <input class="md-search-inp" id="md-genre-search" type="text" placeholder="🔍 Buscar género…" autocomplete="off">
    </div>
    <div class="md-modal-body" id="md-genre-modal-body"></div>
  </div>
</div>
`;

    populateForceFieldsDropdown();
    wireForceFieldsDropdown();
    // FIX: DEFAULT_FOLDER_FALLBACK ya no es un literal fijo -- se resuelve
    // de verdad (ver resolveDefaultFolderFallback/loadMetadataConfig) --
    // así que los campos ya no se pueden completar de forma sincrónica aquí
    // como antes. Se dejan vacíos un instante (loading) hasta que
    // loadMetadataConfig termine de resolver el valor real, en vez de
    // mostrar primero un valor viejo y compararlo después contra uno
    // nuevo (esa comparación nunca iba a coincidir).
    loadMetadataConfig().then(folder => {
        if (!q("#md-folder-path").value.trim()) q("#md-folder-path").value = folder;
        if (!q("#md-scan-path").value.trim())   q("#md-scan-path").value   = folder;
        updateRunBtn(); updateScanBtn();
        populateForceFieldsDropdown(); // repuebla con S.enabledFields ya real (config recién cargado)
    });

    qa(".md-tab").forEach(t => t.onclick = () => {
        qa(".md-tab").forEach(x => x.classList.toggle("active", x===t));
        q("#md-panel-update").classList.toggle("hidden", t.dataset.tab!=="update");
        q("#md-panel-scan").classList.toggle("hidden",   t.dataset.tab!=="scan");
    });

    let workersVal = 6;
    qa("#md-speed-chips .md-chip").forEach(c => c.onclick = () => {
        workersVal = parseInt(c.dataset.w);
        qa("#md-speed-chips .md-chip").forEach(x => x.classList.toggle("active", x===c));
    });

    const pickFolder = async () => {
        try {
            const paths = await invoke("pick_paths", { folder: true, multiple: false, mode: "folder" });
            if (paths && paths.length) return paths[0];
        } catch(_) {}
        return null;
    };
    const setFolder = (p) => {
        q("#md-folder-path").value = p;
        q("#md-scan-path").value   = p;
        updateRunBtn(); updateScanBtn();
    };
    q("#md-pick-folder").onclick = async () => { const p = await pickFolder(); if (p) setFolder(p); };
    q("#md-pick-scan").onclick   = async () => { const p = await pickFolder(); if (p) setFolder(p); };
    q("#md-folder-path").oninput = () => { q("#md-scan-path").value = q("#md-folder-path").value; updateRunBtn(); updateScanBtn(); };
    q("#md-scan-path").oninput   = () => { q("#md-folder-path").value = q("#md-scan-path").value; updateRunBtn(); updateScanBtn(); };

    // Muestra "Deshacer última actualización" solo si hay copia de las etiquetas
    // de esta carpeta (la guarda md_update_folder antes de tocar nada).
    const refreshUndo = async () => {
        const btn = q("#md-undo-update");
        if (!btn) return;
        const folder = q("#md-folder-path").value.trim();
        let info = null;
        if (folder) { try { info = await invoke("md_backup_info", { folder }); } catch (e) {} }
        btn.classList.toggle("hidden", !info);
        if (info) {
            const d = new Date(info.created * 1000).toLocaleString();
            btn.title = `Devuelve artista, álbum, título, género, año y pista de ${info.count} archivos a como estaban el ${d}. No cubre portadas ni letras.`;
        }
    };
    const updateRunBtn  = () => {
        refreshUndo();
        q("#md-run-update").disabled = S.busy || !q("#md-folder-path").value.trim();
        const cc = q("#md-clear-cache"); if (cc) cc.disabled = S.busy || !q("#md-folder-path").value.trim();
    };
    const updateScanBtn = () => { q("#md-run-scan").disabled   = S.busy || !q("#md-scan-path").value.trim(); };
    updateRunBtn(); updateScanBtn();

    // FIX (auditoría -- rendimiento): el texto del filtro se guarda al toque
    // (barato), pero el render (reconstruye toda la lista visible, puede
    // ser 900+ canciones) se debounce -- ya no se repite en cada tecla,
    // solo ~250ms después de que el usuario deja de escribir.
    const debouncedRenderScanDetail = debounce(() => { if (S.scanData) renderDetail(S.detailView); }, 250);
    q("#md-scan-search").oninput   = function() { S.scanFilter.text = foldAccents(this.value); debouncedRenderScanDetail(); };
    q("#md-filter-field").onchange = function() { S.scanFilter.field = this.value; if (S.scanData) renderDetail(S.detailView); };
    q("#md-missing-only").onchange = function() { S.scanFilter.missingOnly = this.checked; if (S.scanData) renderDetail(S.detailView); };

    const setProgress = (done, total) => {
        const pct = total > 0 ? Math.round(done/total*100) : 0;
        q("#md-progress-fill").style.width = pct + "%";
        q("#md-progress-label").textContent = total > 0 ? `${done} / ${total}` : "Iniciando…";
    };
    const setScanProgress = (done, total) => {
        const pct = total > 0 ? Math.round(done/total*100) : 0;
        q("#md-scan-fill").style.width = pct + "%";
        q("#md-scan-label").textContent = total > 0 ? `${done} / ${total}` : "Escaneando…";
    };
    const setCounter = (id, val) => { const e=q("#"+id); if(e) e.textContent=val; };
    const incCounter = (id)      => { const e=q("#"+id); if(e) e.textContent=(parseInt(e.textContent)||0)+1; };
    const logLine = (text, cls="") => {
        const log = q("#md-update-log");
        if (!log) return;
        const row = ce("div", "md-log-row" + (cls ? " "+cls : ""));
        row.textContent = text;
        log.appendChild(row);
        while (log.children.length > 200) log.removeChild(log.firstChild);
        log.scrollTop = log.scrollHeight;
    };

    q("#md-run-update").onclick = async () => {
        if (S.busy) return;
        const folder = q("#md-folder-path").value.trim();
        if (!folder) return;

        let eng;
        try { eng = Engine(); } catch(e) { logLine(`✗ ${e.message}`, "error"); return; }
        if (!eng.fsAvailable()) {
            logLine("✗ invoke() no está disponible: revisa que main.js esté cargado correctamente.", "error");
            return;
        }

        const forceFields = Array.from(qa(".md-force-chk")).filter(c => c.checked).map(c => c.value);

        // Antes de tocar nada: si algún archivo se renombró (o sus etiquetas
        // cambiaron) por fuera, se pregunta qué manda en cada caso.
        try {
            const mism = await eng.nameMismatches(folder);
            if (mism.length) {
                const go = await resolveNameMismatches(eng, mism);
                if (!go) return;
            }
        } catch (e) { /* si la comprobación falla, se sigue con la actualización normal */ }

        S.busy = true;
        q("#md-update-log").innerHTML = "";
        // FIX (actualizador #1): reiniciar los contadores a 0 en cada
        // corrida: antes se quedaban con el valor de la corrida anterior y
        // solo se corregían al terminar (el evento "done" final sí escribe
        // el total correcto, pero mientras tanto se veía la suma de la
        // corrida vieja + la nueva).
        ["cnt-updated", "cnt-skipped", "cnt-notfound", "cnt-errors"].forEach(id => setCounter(id, 0));
        q("#md-counters").classList.add("hidden");
        q("#md-progress-wrap").classList.remove("hidden");
        q("#md-run-update").disabled = true;
        q("#md-run-update").textContent = forceFields.length ? "Actualizando (forzando campos)…" : "Actualizando…";
        setProgress(0, 0);

        let updateErr = null;
        try {
            await eng.updateFolder(folder, { mode: "online", workers: workersVal, forceFields }, (msg) => onEngineEvent(msg, { setProgress, setCounter, incCounter, logLine }));
        } catch(e) {
            logLine(`✗ Error: ${e.message || e}`, "error");
            updateErr = e;
        }

        // NUEVO (notificaciones -- whitelist punto 3): solo avisa si el
        // usuario no está mirando esta misma pestaña ahora mismo -- si ya
        // está aquí, el log y los contadores de arriba ya se lo muestran.
        if (!isOnActualizarTab()) {
            if (updateErr) {
                window.AlejoNotify?.push(`Error actualizando metadatos: ${updateErr.message || updateErr}`);
            } else {
                const updated = q("#cnt-updated")?.textContent || "0";
                window.AlejoNotify?.push(`Actualización de metadatos terminada: ${updated} actualizada(s)`);
            }
        }

        S.busy = false;
        q("#md-run-update").textContent = "Actualizar metadatos";
        updateRunBtn();
    };

    q("#md-undo-update").onclick = async () => {
        if (S.busy) return;
        const folder = q("#md-folder-path").value.trim();
        if (!folder) return;
        if (!confirm("¿Deshacer la última actualización de esta carpeta?\n\nSe devuelven artista, álbum, título, género, año y número de pista a como estaban antes. No se tocan portadas ni letras.")) return;
        S.busy = true; updateRunBtn();
        try {
            const r = await invoke("md_undo_last_update", { folder });
            logLine(`↶ Deshecho: ${r.restored} restaurado(s), ${r.unchanged} sin cambios${r.failed ? `, ${r.failed} con error` : ""}`, r.failed ? "error" : "success");
        } catch (e) {
            logLine(`✗ ${e.message || e}`, "error");
        }
        S.busy = false; updateRunBtn();
    };

    // NUEVO (actualizador #4): permite forzar que la próxima actualización
    // vuelva a buscar TODO desde cero, incluso los campos que el caché ya
    // había marcado como "no encontrado" antes: ese estado quedaba
    // pegado para siempre sin esto (ver punto 5 del escáner).
    q("#md-clear-cache").onclick = async () => {
        if (S.busy) return;
        const folder = q("#md-folder-path").value.trim();
        if (!folder) return;
        if (!confirm("¿Borrar el caché de búsquedas de esta carpeta?\n\nLa próxima actualización volverá a buscar todo desde cero: más lenta, pero puede encontrar datos que antes se dieron por no-encontrados.")) return;
        const btn = q("#md-clear-cache");
        btn.disabled = true;
        btn.textContent = "Borrando…";
        try {
            await invoke("md_clear_cache", { folder });
            btn.textContent = "✓ Caché borrado";
        } catch(e) {
            btn.textContent = "✗ Error";
            console.error("md_clear_cache:", e);
        }
        setTimeout(() => { btn.textContent = "🗑 Limpiar caché"; btn.disabled = S.busy; }, 2200);
    };

    q("#md-run-scan").onclick = async () => {
        if (S.busy) return;
        const folder = q("#md-scan-path").value.trim();
        if (!folder) return;

        let eng;
        try { eng = Engine(); } catch(e) { alert(e.message); return; }
        if (!eng.fsAvailable()) {
            alert("invoke() no está disponible: revisa que main.js esté cargado correctamente.");
            return;
        }

        S.busy = true;
        S.spectrumResults = {};
        q("#md-scan-results").classList.add("hidden");
        q("#md-scan-progress-wrap").classList.remove("hidden");
        q("#md-scan-fill").style.width = "0%";
        q("#md-scan-label").textContent = "Iniciando…";
        q("#md-run-scan").disabled = true;
        q("#md-run-scan").textContent = "Escaneando…";

        try {
            await eng.scanFolder(folder, (msg) => {
                if (msg.type === "scan_progress") setScanProgress(msg.done, msg.total);
                if (msg.type === "scan_done") {
                    S.scanData = { songs: msg.songs, stats: msg.stats };
                    q("#md-scan-progress-wrap")?.classList.add("hidden");
                    q("#md-scan-results")?.classList.remove("hidden");
                    renderStats(msg.stats);
                    renderDetail(S.detailView);
                }
            });
        } catch(e) {
            q("#md-scan-progress-wrap")?.classList.add("hidden");
            alert(`Error al escanear: ${e.message || e}`);
        }

        S.busy = false;
        q("#md-run-scan").textContent = "Escanear";
        updateScanBtn();
    };

    qa(".md-dtab").forEach(t => t.onclick = () => {
        qa(".md-dtab").forEach(x => x.classList.toggle("active", x===t));
        S.detailView = t.dataset.view;
        if (S.scanData) renderDetail(S.detailView);
    });

    q("#md-modal-close").onclick   = () => q("#md-lyrics-modal").classList.add("hidden");
    q("#md-lyrics-save").onclick   = () => saveLyrics();
    // NUEVO (reconstrucción completa): clic derecho en la caja de letra
    // usa el mismo buscador con verificación real que el resto de la app
    // (ver openLyricsSearch) en vez de mandar a una búsqueda de Google sin
    // garantía de que el resultado sea siquiera esta canción.
    q("#md-lyrics-text").oncontextmenu = e => {
        e.preventDefault();
        const song = S.scanData?.songs.find(s => s.path === _lyricsPath);
        openLyricsSearch(song);
    };
    // NUEVO (escáner #1): numeración de renglones a la izquierda de la
    // caja de letra, con el renglón donde está el cursor resaltado --
    // "input" cubre lo que se escribe/pega, "click"/"keyup" cubren mover
    // el cursor con el mouse o las flechas (que no disparan "input"), y
    // "scroll" mantiene la numeración alineada con el texto visible.
    const lyricsTa = q("#md-lyrics-text");
    lyricsTa.addEventListener("input", renderLyricsGutter);
    lyricsTa.addEventListener("click", renderLyricsGutter);
    lyricsTa.addEventListener("keyup", renderLyricsGutter);
    lyricsTa.addEventListener("scroll", () => {
        const gutter = q("#md-lyrics-gutter");
        if (gutter) gutter.scrollTop = lyricsTa.scrollTop;
    });

    q("#md-cover-modal-close").onclick = () => q("#md-cover-modal").classList.add("hidden");
    q("#md-cover-load-file").onclick   = () => q("#md-cover-file").click();
    q("#md-cover-file").onchange = function() {
        if (!this.files.length) return;
        loadImageBlobIntoCoverEditor(this.files[0]);
    };
    // NUEVO (metadata #1): pegar una imagen copiada (ej. clic derecho en un
    // resultado de Google Imágenes -> Copiar imagen) directo con Ctrl+V --
    // son los bytes reales que el navegador tenga en el portapapeles, sin
    // pasar por guardar-a-disco-y-volver-a-cargar (que igual no perdería
    // calidad, pero esto ahorra el paso).
    q("#md-cover-paste").onclick = () => pasteCoverFromClipboard();
    // Ctrl+V directo -- un <div> normal no recibe eventos "paste" salvo
    // que tenga el foco (y no lo tiene, no es un campo de texto), así que
    // se escucha a nivel documento y se filtra por si el modal está
    // realmente abierto en este momento.
    document.addEventListener("paste", e => {
        if (q("#md-cover-modal")?.classList.contains("hidden")) return;
        const item = Array.from(e.clipboardData?.items || []).find(i => i.type.startsWith("image/"));
        if (!item) return;
        e.preventDefault();
        const file = item.getAsFile();
        if (file) loadImageBlobIntoCoverEditor(file);
    });
    q("#md-cover-save").onclick = () => saveCover();
    q("#md-cover-picker-close").onclick = () => { clearTimeout(_coverHoverTimer); hideCoverZoomPortal(); q("#md-cover-picker-modal").classList.add("hidden"); };

    q("#md-song-picker-close").onclick = () => closeSongPicker("closed");

    q("#md-genre-modal-close").onclick = () => q("#md-genre-modal").classList.add("hidden");
    q("#md-genre-search").oninput = function() { renderGenreList(S.genreList || [], this.value); };
  },

  onOutput() {},
  onDone() {},

  // NUEVO (mismo bug del overlay de portada flotando sobre otra
  // herramienta): Metadata Editor es "persistent" -- cambiar de
  // herramienta no destruye su DOM/JS, solo lo oculta (ver
  // hideAllPersistentContainersExcept en main.js), así que la única capa
  // realmente confiable para "se está por ir de esta herramienta" es
  // este hook, sin importar si el cambio vino de un clic, del teclado o
  // de la bandeja (ninguno de esos dos últimos dispara el "clic en
  // cualquier lado" que usan las otras capas de seguridad).
  onHide() { hideCoverZoomPortal(); },

}); // registerRenderer

function onEngineEvent(msg, helpers) {
    const { setProgress, setCounter, incCounter, logLine } = helpers;
    switch (msg.type) {
        case "start":
            // Redundante a propósito con el reinicio hecho antes de invocar
            // updateFolder: "start" es el primer evento que manda el
            // backend, garantizado antes de cualquier "progress"/"updated".
            ["cnt-updated", "cnt-skipped", "cnt-notfound", "cnt-errors"].forEach(id => setCounter(id, 0));
            q("#md-counters")?.classList.remove("hidden");
            setProgress(0, msg.total);
            return;
        case "progress":
            setProgress(msg.done, msg.total);
            return;
        case "processing":
            logLine(`⟳ ${msg.file}`, "dim");
            return;
        case "updated": {
            const d = msg.details || {};
            const parts = [];
            if (d.album)  parts.push(`álbum: ${d.album}`);
            if (d.genre)  parts.push(`género: ${d.genre}`);
            if (d.year)   parts.push(`año: ${d.year}`);
            if (d.cover)  parts.push("portada");
            if (d.lyrics) parts.push("letra");
            if (d.lyrics_sync) parts.push("letra sincronizada");
            logLine(`✓ ${msg.artist} - ${msg.title}` + (parts.length ? ` [${parts.join(", ")}]` : ""), "success");
            incCounter("cnt-updated");
            return;
        }
        // NUEVO (letra sincronizada -- LRCLIB/NetEase en lyrics/): un
        // aviso de "esta fuente parece rota" no es un error de la canción
        // en sí (el resto de los campos se actualiza igual) -- se muestra
        // aparte, sin contar como error ni interrumpir nada.
        case "warning":
            logLine(`⚠ ${msg.file ? msg.file+": " : ""}${msg.message}`, "dim");
            return;
        case "skip":
            incCounter("cnt-skipped");
            return;
        // NUEVO (actualizador #3): antes esto se mezclaba en "skip": ahora
        // se distingue claramente una canción que SÍ se buscó en línea
        // pero no dio resultados, de una que ni siquiera necesitaba
        // búsqueda.
        case "not_found":
            logLine(`… ${msg.file}: se buscó en línea pero no se encontró nada nuevo`, "dim");
            incCounter("cnt-notfound");
            return;
        case "error":
            logLine(`✗ ${msg.file ? msg.file+": " : ""}${msg.message}`, "error");
            if (msg.file) incCounter("cnt-errors");
            return;
        case "done": {
            const c = msg.counters || {};
            setCounter("cnt-updated", c.updated||0);
            setCounter("cnt-skipped", c.skipped||0);
            setCounter("cnt-notfound", c.not_found||0);
            setCounter("cnt-errors", c.error||0);
            setProgress(1,1);
            logLine(`✓ Completado: ${c.updated} actualizados, ${c.skipped} sin cambios, ${c.not_found||0} sin encontrar, ${c.error} errores`, "success");
            return;
        }
    }
}

// ════════════════════════════════════════════════════════════
//  RENDER STATS / DETAIL
// ════════════════════════════════════════════════════════════
function renderStats(st) {
    const wrap = q("#md-stat-cards");
    if (!wrap) return;
    const card = (label, val, sub, cls) =>
        `<div class="md-stat-card ${cls||''}">
           <div class="md-stat-val">${val}</div>
           <div class="md-stat-label">${label}</div>
           ${sub ? `<div class="md-stat-sub">${sub}</div>` : ""}
         </div>`;
    const pct = (n, t) => t > 0 ? (n/t*100).toFixed(1)+"%" : "0.0%";
    const T  = st.total;
    const cg = T - (st.genre?.missing||0);
    const cy = T - (st.year?.missing||0);
    const cl = st.lyrics?.have||0;
    const cp = st.cover?.have||0;
    const cs = st.lyrics_sync?.have||0;
    {
        const gaps = [];
        if (T - cp > 0) gaps.push(`${T - cp} sin portada`);
        if (T - cl > 0) gaps.push(`${T - cl} sin letra`);
        if (T - cg > 0) gaps.push(`${T - cg} sin género`);
        window.AtelierStatus?.setContext("MusicMetadataUpdater",
            T ? `${T} canciones` + (gaps.length ? " · " + gaps.slice(0, 2).join(" · ") : " · todo completo") : "");
    }
    wrap.innerHTML =
        card("Canciones", T, null, "") +
        card("Con género",  cg, pct(cg,T), cg===T?"good":cg===0?"bad":"") +
        card("Con año",     cy, pct(cy,T), cy===T?"good":cy===0?"bad":"") +
        card("Con letra",   cl, pct(cl,T), cl===T?"good":cl===0?"bad":"") +
        card("Con portada", cp, pct(cp,T), cp===T?"good":cp===0?"bad":"") +
        card("Con letra sincronizada", cs, pct(cs,T), cs===T?"good":cs===0?"bad":"");
}

function renderDetail(view) {
    S.detailView = view;
    qa(".md-dtab").forEach(t => t.classList.toggle("active", t.dataset.view===view));
    const body = q("#md-detail-body");
    if (!body || !S.scanData) return;
    body.innerHTML = "";

    const { songs, stats } = S.scanData;
    const fText  = S.scanFilter.text;
    const fField = S.scanFilter.field;
    const fMiss  = S.scanFilter.missingOnly;

    if (view === "songs") renderSongs(body, songs, fText, fField, fMiss);
    else if (view === "artist") renderArtistView(body, songs, stats, fText, fMiss);
    else if (view === "size") renderSizeView(body, songs, fText);
    else if (view === "duplicates") renderDuplicatesView(body, songs);
    else renderDistView(body, songs, stats, view, fText, fMiss);
}

// NUEVO: detector de duplicados: agrupa canciones por artista+título
// normalizado (sin acentos/mayúsculas/puntuación) y muestra los grupos con
// más de un archivo, ordenados de mejor a peor bitrate reportado, con la
// mejor copia marcada y un botón para borrar las demás.
// Le saca los acentos/diacríticos (y castea a string) para que el filtro
// del escáner encuentre "boa" aunque el dato real diga "bôa".
function foldAccents(s) {
    return String(s == null ? "" : s)
        .toLowerCase()
        .normalize("NFD")
        .replace(new RegExp("[\\u0300-\\u036f]", "g"), "");
}

function normKey(s) {
    return (s || "")
        .normalize("NFD").replace(new RegExp("[\\u0300-\\u036f]", "g"), "")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, " ")
        .trim();
}

function renderDuplicatesView(body, songs) {
    const groups = new Map();
    songs.forEach(s => {
        if (!s.artist || !s.title) return;
        const key = `${normKey(s.artist)} :: ${normKey(s.title)}`;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(s);
    });
    const dupGroups = [...groups.values()].filter(g => g.length > 1);
    dupGroups.sort((a, b) => b.length - a.length);

    if (!dupGroups.length) {
        body.innerHTML = `<div class="md-empty-state">No se encontraron canciones duplicadas</div>`;
        return;
    }

    const totalFiles = dupGroups.reduce((n, g) => n + g.length, 0);
    body.appendChild(ce("div", "md-dup-summary",
        `${dupGroups.length} ${dupGroups.length===1?"grupo":"grupos"} de duplicados: ${totalFiles} archivos en total`));

    dupGroups.forEach(group => {
        const wrap = ce("div", "md-dup-group");
        const header = ce("div", "md-dup-group-header");
        header.innerHTML = `<span class="md-dup-group-title">${escAttrJs(group[0].artist)} - ${escAttrJs(group[0].title)}</span><span class="md-dup-group-count">${group.length} archivos</span>`;
        wrap.appendChild(header);

        const sorted = [...group].sort((a, b) => (b.bitrate_kbps||0) - (a.bitrate_kbps||0));
        sorted.forEach((s, i) => {
            const row = ce("div", "md-dup-row" + (i===0 ? " md-dup-best" : ""));
            row.innerHTML = `
                <span class="md-dup-file" title="${escAttrJs(s.path)}">${escAttrJs(s.file)}</span>
                <span class="md-dup-meta">${s.bitrate_kbps ? s.bitrate_kbps+" kbps" : "-"} · ${s.size_kb!=null ? fmtSize(s.size_kb) : "-"}</span>
                ${i===0 ? '<span class="md-dup-tag">mejor calidad</span>' : `<button class="md-dup-del-btn" data-path="${escAttrJs(s.path)}" title="Eliminar este archivo">🗑 Eliminar</button>`}
            `;
            wrap.appendChild(row);
        });
        body.appendChild(wrap);
    });

    body.querySelectorAll(".md-dup-del-btn").forEach(btn => {
        btn.onclick = async () => {
            const path = btn.dataset.path;
            if (!confirm("¿Eliminar este archivo duplicado? Se aparta en la papelera de Atelier y se borra solo a los 7 días.")) return;
            btn.disabled = true;
            try {
                await invoke("dl_delete_file", { filePath: path });
                const idx = S.scanData.songs.findIndex(s => s.path === path);
                if (idx !== -1) S.scanData.songs.splice(idx, 1);
                renderDetail("duplicates");
            } catch (e) {
                alert(`No se pudo eliminar: ${e.message || e}`);
                btn.disabled = false;
            }
        };
    });
}

function renderDistView(body, songs, stats, field, fText, fMiss) {
    const st    = stats[field] || { counts:{}, missing:0 };
    const total = stats.total;
    let entries = Object.entries(st.counts).sort((a,b) => b[1]-a[1]);
    if (st.missing > 0) entries.push([null, st.missing]);
    if (fMiss) entries = entries.filter(([k]) => !k);
    if (fText) entries = entries.filter(([k]) => k && foldAccents(k).includes(fText));
    if (!entries.length) { body.innerHTML=`<div class="md-empty-state">Sin resultados</div>`; return; }

    const maxVal = Math.max(...entries.map(([,v]) => v), 1);
    entries.forEach(([name, count]) => {
        const pct  = (count/total*100).toFixed(1);
        const barW = Math.round(count/maxVal*100);
        const row  = ce("div","md-dist-row");
        row.dataset.name  = name || "";
        row.dataset.field = field;

        let labelExtra = "";
        if (field === "album" && name) {
            const song = songs.find(s => s.album===name && s.artist);
            if (song?.artist) labelExtra = `<span class="md-dist-artist">${song.artist}</span>`;
        }
        row.innerHTML = `
          <div class="md-dist-label" title="${name||''}">${name ? name+labelExtra : '<span class="md-empty-lbl">Sin dato</span>'}</div>
          <div class="md-dist-bar-wrap"><div class="md-dist-bar${!name?" empty":""}" style="width:${barW}%"></div></div>
          <div class="md-dist-count">${count}</div>
          <div class="md-dist-pct">${pct}%</div>`;
        row.onclick = () => showSongsForValue(body, songs, field, name, row);
        body.appendChild(row);
    });
}

function fieldValueForFilter(s, field) {
    return field === "genre" ? (s.genre_canonical || s.genre) : s[field];
}

function showSongsForValue(container, songs, field, value, clickedRow) {
    const existing = container.querySelector(".md-expanded-songs");
    if (existing && existing.dataset.forValue === (value||"null")) {
        existing.remove(); clickedRow.classList.remove("expanded"); return;
    }
    container.querySelectorAll(".md-expanded-songs").forEach(e => e.remove());
    container.querySelectorAll(".md-dist-row, .md-artist-row").forEach(r => r.classList.remove("expanded"));
    clickedRow.classList.add("expanded");

    const filtered = songs.filter(s => {
        const v = fieldValueForFilter(s, field);
        return value===null ? !v : v===value;
    });
    const wrap = ce("div","md-expanded-songs");
    wrap.dataset.forValue = value||"null";
    filtered.forEach(s => {
        const row = ce("div","md-song-mini-row");
        row.textContent = s.file;
        row.onclick = e => { e.stopPropagation(); openSongEditor(s); };
        wrap.appendChild(row);
    });
    clickedRow.after(wrap);
}

function renderArtistView(body, songs, stats, fText, fMiss) {
    const st = stats.artist || { counts:{}, missing:0 };
    let entries = Object.entries(st.counts).sort((a,b) => b[1]-a[1]);
    if (st.missing > 0) entries = [[null, st.missing], ...entries];
    if (fMiss) entries = entries.filter(([k]) => !k);
    if (fText) entries = entries.filter(([k]) => k && foldAccents(k).includes(fText));
    if (!entries.length) { body.innerHTML=`<div class="md-empty-state">Sin resultados</div>`; return; }

    entries.forEach(([artist, count]) => {
        const row = ce("div","md-artist-row");
        row.innerHTML = `
          <div class="md-artist-name">${artist || '<span class="md-empty-lbl">Sin artista</span>'}</div>
          <div class="md-artist-count">${count} canciones</div>`;
        row.onclick = () => showSongsForValue(body, songs, "artist", artist, row);
        body.appendChild(row);
    });
}

function renderSongs(body, songs, fText, fField, fMiss) {
    let filtered = songs;
    // FIX (escáner #2): ahora "solo faltantes" respeta el campo elegido en
    // el selector en vez de siempre exigir que falte "cualquier cosa".
    if (fMiss) filtered = filtered.filter(s => isFieldMissing(s, fField));
    if (fText && fField !== "lyrics" && fField !== "cover") {
        filtered = filtered.filter(s => {
            if (fField==="all") return [s.file,s.artist,s.album,s.title,s.genre,s.year].some(v=>v&&foldAccents(v).includes(fText));
            const v = s[fField] || "";
            return foldAccents(v).includes(fText);
        });
    }

    filtered.sort((a,b) => {
        const aMiss = isFieldMissing(a, "all");
        const bMiss = isFieldMissing(b, "all");
        if (aMiss && !bMiss) return -1;
        if (!aMiss && bMiss) return 1;
        return a.file.localeCompare(b.file);
    });

    if (!filtered.length) { body.innerHTML=`<div class="md-empty-state">Sin resultados</div>`; return; }

    const table = ce("table","md-song-table");
    table.innerHTML = `<thead><tr>
      <th>Archivo</th><th>Artista</th><th>Título</th>
      <th>Álbum</th><th>Género</th><th>Año</th>
      <th title="Letra">♪</th><th title="Portada">🖼</th>
    </tr></thead>`;
    const tbody = ce("tbody");

    filtered.forEach(song => {
        const tr = ce("tr");
        const val = (v, field) => {
            const hint = (field === "artist" || field === "title")
                ? "Clic para editar · Clic derecho para buscar info en línea"
                : "Clic para editar";
            return v
                ? `<span class="md-cell-val md-editable" data-field="${field}" data-path="${song.path}" title="${hint}">${v}</span>`
                : `<span class="md-cell-empty md-editable" data-field="${field}" data-path="${song.path}" title="${hint}">✗</span>`;
        };

        const coverBtn = song.has_cover
            ? `<span class="md-cover-btn md-tag-ok" data-path="${song.path}" title="Ver / cambiar portada" style="cursor:pointer">✓</span>`
            : `<span class="md-cover-btn md-tag-no" data-path="${song.path}" title="Añadir portada" style="cursor:pointer">✗</span>`;
        const lyricsBtn = song.has_lyrics
            ? `<span class="md-lyrics-btn md-tag-ok" data-path="${song.path}" title="Ver / editar letra" style="cursor:pointer">✓</span>`
            : `<span class="md-lyrics-btn md-tag-no" data-path="${song.path}" title="Añadir letra" style="cursor:pointer">✗</span>`;

        const researchStar = `<span class="md-research-star" data-path="${song.path}" title="Re-buscar y sobreescribir todos los metadatos de esta canción">*</span>`;
        const undoBtn = S_UNDO.has(song.path)
            ? `<span class="md-undo-btn" data-path="${song.path}" title="Deshacer el último cambio en artista/título/álbum/género/año">↩</span>`
            : "";
        const filenameSpan = `<span class="md-filename-editable" data-path="${song.path}" title="Clic para renombrar el archivo">${song.file}</span>`;

        // NUEVO (escáner #4): el género ya no se edita como texto libre -
        // ahora que hay una whitelist, se elige de un picker con buscador
        // para no volver a escribir algo que la whitelist no reconozca.
        const genreCell = song.genre
            ? `<span class="md-cell-val md-genre-pick" data-path="${song.path}" title="Clic para elegir género de la lista">${song.genre}</span>`
            : `<span class="md-cell-empty md-genre-pick" data-path="${song.path}" title="Clic para elegir género de la lista">✗</span>`;

        tr.innerHTML = `
          <td class="md-cell-file" title="${song.file}">${researchStar}${undoBtn}${filenameSpan}</td>
          <td>${val(song.artist,"artist")}</td>
          <td>${val(song.title,"title")}</td>
          <td>${val(song.album,"album")}</td>
          <td>${genreCell}</td>
          <td>${val(song.year,"year")}</td>
          <td class="md-cell-bool">${lyricsBtn}</td>
          <td class="md-cell-bool">${coverBtn}</td>`;
        tbody.appendChild(tr);
    });

    table.appendChild(tbody);
    body.appendChild(table);

    body.querySelectorAll(".md-editable").forEach(el => {
        // NUEVO (punto 5): el clic normal se retrasa un toque -- si en ese
        // lapso llega un SEGUNDO clic (osea, es en realidad un doble clic),
        // se cancela la edición inline y se fuerza la búsqueda en Google en
        // su lugar. Un clic normal y corriente no nota el retraso.
        el.onclick = e => {
            e.stopPropagation();
            clearTimeout(el._mdClickTimer);
            el._mdClickTimer = setTimeout(() => {
                startInlineEdit(el, el.dataset.field, el.dataset.path);
            }, 220);
        };
    });
    // NUEVO (reconstrucción completa): clic derecho en artista/título/álbum/
    // año -- tenga o no tenga valor puesto ya -- resuelve una página real
    // (ver openMetadataSearch) en vez de abrir siempre el mismo sitio fijo.
    // Doble clic (punto 5) se salta esa cadena y va directo a Google.
    body.querySelectorAll('.md-editable[data-field="artist"], .md-editable[data-field="title"], .md-editable[data-field="album"], .md-editable[data-field="year"]').forEach(el => {
        el.oncontextmenu = e => {
            e.preventDefault();
            e.stopPropagation();
            const song = S.scanData?.songs.find(s => s.path === el.dataset.path);
            openMetadataSearch(song, el.dataset.field);
        };
        el.ondblclick = e => {
            e.preventDefault();
            e.stopPropagation();
            clearTimeout(el._mdClickTimer);
            const song = S.scanData?.songs.find(s => s.path === el.dataset.path);
            openAlternateSource(song, el.dataset.field);
        };
    });
    body.querySelectorAll(".md-genre-pick").forEach(el => {
        el.onclick = e => { e.stopPropagation(); openGenreModal(el.dataset.path); };
        el.oncontextmenu = e => {
            e.preventDefault();
            e.stopPropagation();
            const song = S.scanData?.songs.find(s => s.path === el.dataset.path);
            openMetadataSearch(song, "genre");
        };
        el.ondblclick = e => {
            e.preventDefault();
            e.stopPropagation();
            const song = S.scanData?.songs.find(s => s.path === el.dataset.path);
            openAlternateSource(song, "genre");
        };
    });
    body.querySelectorAll(".md-lyrics-btn").forEach(el => {
        el.onclick = e => { e.stopPropagation(); openLyricsModal(el.dataset.path); };
        // NUEVO: clic derecho en el check/cruz de letra -- tenga o no tenga
        // letra ya guardada -- abre la mejor página de letra encontrada,
        // igual que el resto de los metadatos (ver openLyricsSearch).
        el.oncontextmenu = e => {
            e.preventDefault();
            e.stopPropagation();
            const song = S.scanData?.songs.find(s => s.path === el.dataset.path);
            openLyricsSearch(song);
        };
        el.ondblclick = e => {
            e.preventDefault();
            e.stopPropagation();
            const song = S.scanData?.songs.find(s => s.path === el.dataset.path);
            openAlternateSource(song, "letra");
        };
    });
    body.querySelectorAll(".md-cover-btn").forEach(el => {
        el.onclick = e => { e.stopPropagation(); openCoverModal(el.dataset.path); };
        // NUEVO (punto 3): clic derecho en la portada busca en varias
        // fuentes A LA VEZ y muestra las que encontró para elegir, en vez
        // de resolver una sola de antemano (ver openCoverPicker).
        el.oncontextmenu = e => {
            e.preventDefault();
            e.stopPropagation();
            const song = S.scanData?.songs.find(s => s.path === el.dataset.path);
            openCoverPicker(song);
        };
        el.ondblclick = e => {
            e.preventDefault();
            e.stopPropagation();
            const song = S.scanData?.songs.find(s => s.path === el.dataset.path);
            openGoogleForced(song, "cover");
        };
    });
    body.querySelectorAll(".md-research-star").forEach(el => {
        el.onclick = e => { e.stopPropagation(); doResearchSingle(el.dataset.path, el); };
    });
    body.querySelectorAll(".md-undo-btn").forEach(el => {
        el.onclick = e => { e.stopPropagation(); undoSong(el.dataset.path); };
    });
    body.querySelectorAll(".md-filename-editable").forEach(el => {
        el.onclick = e => { e.stopPropagation(); startFilenameEdit(el, el.dataset.path); };
    });
}

function startInlineEdit(el, field, path) {
    if (el.querySelector("input")) return;
    const original = el.textContent === "✗" ? "" : el.textContent;
    const inp = ce("input","md-inline-inp");
    inp.value = original;
    inp.style.width = Math.max(el.offsetWidth, 80) + "px";
    el.innerHTML = "";
    el.appendChild(inp);
    inp.focus(); inp.select();

    const save = async () => {
        const newVal = inp.value.trim();
        el.textContent = newVal || "✗";
        el.className   = newVal ? "md-cell-val md-editable" : "md-cell-empty md-editable";
        if (newVal !== original) {
            snapshotForUndo(path);
            const song = S.scanData?.songs.find(s => s.path===path);
            if (song) song[field] = newVal || null;
            try {
                await Engine().writeTags(path, { [field]: newVal || "" });
            } catch(e) { console.error("writeTags", e); }
        }
    };
    inp.onblur    = save;
    inp.onkeydown = e => {
        if (e.key==="Enter")  { e.preventDefault(); inp.blur(); }
        if (e.key==="Escape") { el.textContent=original||"✗"; }
    };
}

// FIX (punto 5): "a veces al hacer clic para renombrar, el texto
// desaparece" -- pasaba cuando se empezaba a editar una fila MIENTRAS el
// guardado (async, por el await a renameFile) de una edición anterior
// todavía no había terminado. Ese guardado viejo, al resolver, llamaba a
// renderDetail() sin importar nada más -- reconstruyendo TODA la tabla de
// nuevo y destruyendo el <input> de la edición nueva que ya estaba en
// pantalla (volvía a texto plano de golpe, pareciendo que "se borró" lo
// que se estaba por escribir). _editGeneration es un contador que se pisa
// cada vez que arranca una edición nueva; el guardado viejo solo se anima
// a redibujar si sigue siendo la edición más reciente -- si no, deja que
// sea la edición nueva la que dispare su propio redibujado al terminar.
let _editGeneration = 0;

function startFilenameEdit(el, path) {
    if (el.querySelector("input")) return;
    const song = S.scanData?.songs.find(s => s.path === path);
    if (!song) return;
    const myGen = ++_editGeneration;
    const stem = song.file.replace(/\.[^.]+$/, "");
    const inp = ce("input", "md-inline-inp");
    inp.value = stem;
    // FIX (punto 2, ronda nueva): el <td class="md-cell-file"> recorta con
    // overflow:hidden a 220px -- el.offsetWidth mide el ancho NATURAL (sin
    // recortar) del span, que para casi cualquier "Artista - Título" real
    // supera esos 220px. El input terminaba más ancho que la celda que lo
    // contiene, y la parte donde el usuario seguía escribiendo quedaba
    // recortada por ese overflow:hidden -- "el texto desaparece" al escribir.
    // Se saca el recorte de la celda mientras se edita (clase md-editing) y
    // el ancho del input ya no depende del span sin recortar.
    const td = el.closest("td");
    if (td) td.classList.add("md-editing");
    inp.style.width = Math.max(Math.min(stem.length * 7.5, 340), 160) + "px";
    el.innerHTML = "";
    el.appendChild(inp);
    inp.focus(); inp.select();

    const save = async () => {
        const newName = inp.value.trim();
        if (!newName || newName === stem) {
            if (_editGeneration === myGen) renderDetail(S.detailView);
            return;
        }
        try {
            const result = await Engine().renameFile(path, newName);
            if (result && result.success && result.new_path) {
                song.path = result.new_path;
                song.file = result.new_path.split(/[\\/]/).pop();
                // Si el nuevo nombre sigue el formato "Artista - Título",
                // reflejar eso también en los tags -- evita que el nombre de
                // archivo y la metadata queden desincronizados.
                const idx = newName.indexOf(" - ");
                if (idx > -1) {
                    const artist = newName.slice(0, idx).trim();
                    const title  = newName.slice(idx + 3).trim();
                    if (artist && title) {
                        song.artist = artist;
                        song.title = title;
                        try {
                            await Engine().writeTags(song.path, { artist, title });
                        } catch(e) { console.error("writeTags tras renombrar", e); }
                    }
                }
            } else if (result && result.message) {
                alert("No se pudo renombrar: " + result.message);
            }
        } catch(e) {
            alert("No se pudo renombrar: " + (e.message||e));
        }
        if (_editGeneration === myGen) renderDetail(S.detailView);
    };
    inp.onblur = save;
    inp.onkeydown = e => {
        if (e.key === "Enter") { e.preventDefault(); inp.blur(); }
        // FIX extra: Escape debía cancelar del todo, pero el blur que
        // dispara el redibujado de abajo seguía llamando a save() con lo
        // que hubiera tecleado -- terminaba renombrando igual pese a
        // "cancelar". Sacarle el onblur antes de redibujar corta eso.
        if (e.key === "Escape") {
            inp.onblur = null;
            if (_editGeneration === myGen) renderDetail(S.detailView);
        }
    };
}

async function doResearchSingle(path, starEl) {
    if (starEl.classList.contains("busy")) return;
    starEl.classList.add("busy");
    snapshotForUndo(path);
    try {
        const updated = await Engine().updateSingle(path);
        if (S.scanData) {
            const idx = S.scanData.songs.findIndex(s => s.path === path);
            if (idx !== -1) S.scanData.songs[idx] = updated;
        }
        renderDetail(S.detailView);
    } catch(e) {
        alert("No se pudo re-buscar: " + (e.message||e));
        starEl.classList.remove("busy");
    }
}

// NUEVO (escáner #1): numeración de renglones -- un <textarea> no expone
// "en qué línea visual está esto" de forma nativa, así que se arma a mano:
// un número por cada '\n' del texto (no cuenta el ajuste de línea visual
// dentro de un mismo renglón largo, igual que cualquier editor simple de
// este estilo), con el renglón donde está el cursor resaltado aparte.
function renderLyricsGutter() {
    const ta = q("#md-lyrics-text");
    const gutter = q("#md-lyrics-gutter");
    if (!ta || !gutter) return;
    const lines = ta.value.split("\n");
    const caretLine = ta.value.slice(0, ta.selectionStart).split("\n").length;
    gutter.innerHTML = lines
        .map((_, i) => `<div class="md-lyrics-gutter-line${(i + 1) === caretLine ? " current" : ""}">${i + 1}</div>`)
        .join("");
    gutter.scrollTop = ta.scrollTop;
}

let _lyricsPath = null;
async function openLyricsModal(path) {
    _lyricsPath = path;
    const song  = S.scanData?.songs.find(s => s.path===path);
    const title = q("#md-modal-title");
    if (title) title.textContent = song ? `Letra: ${song.title||song.file}` : "Letra";
    q("#md-lyrics-text").value = "Cargando…";
    q("#md-lyrics-modal").classList.remove("hidden");
    try {
        const text = await Engine().getLyricsText(path);
        q("#md-lyrics-text").value = text || "";
    } catch(e) { q("#md-lyrics-text").value = ""; }
    renderLyricsGutter();
    q("#md-lyrics-text").focus();
}

async function saveLyrics() {
    if (!_lyricsPath) return;
    const lyrics = q("#md-lyrics-text").value.trim();
    if (!lyrics) return;
    q("#md-lyrics-modal").classList.add("hidden");
    try {
        await Engine().writeTags(_lyricsPath, { lyrics });
        const song = S.scanData?.songs.find(s => s.path===_lyricsPath);
        if (song) song.has_lyrics = true;
        renderDetail(S.detailView);
    } catch(e) { alert(`No se pudo guardar la letra: ${e.message || e}`); }
}

let _coverPath = null;
async function openCoverModal(path) {
    _coverPath = path;
    const song  = S.scanData?.songs.find(s => s.path===path);
    const title = q("#md-cover-modal-title");
    if (title) title.textContent = song ? `Portada: ${song.title||song.file}` : "Portada";
    q("#md-cover-preview").src = "";
    q("#md-cover-preview").classList.add("hidden");
    q("#md-cover-placeholder").classList.remove("hidden");
    q("#md-cover-placeholder").textContent = "Cargando…";
    q("#md-cover-save").disabled = true;
    q("#md-cover-save").dataset.b64 = "";
    q("#md-cover-file").value = "";
    q("#md-cover-modal").classList.remove("hidden");

    try {
        const cover = await Engine().getCoverBytes(path);
        if (cover && cover.data) {
            const b64 = btoa(Array.from(cover.data, b => String.fromCharCode(b)).join(''));
            q("#md-cover-preview").src = `data:${cover.mime||'image/jpeg'};base64,${b64}`;
            q("#md-cover-preview").classList.remove("hidden");
            q("#md-cover-placeholder").classList.add("hidden");
        } else {
            q("#md-cover-placeholder").textContent = song?.has_cover
                ? "Ya tiene portada: carga una imagen para reemplazarla"
                : "Sin portada: carga una imagen";
        }
    } catch(e) {
        q("#md-cover-placeholder").textContent = "Sin portada: carga una imagen";
    }
}

async function saveCover() {
    if (!_coverPath) return;
    const b64 = q("#md-cover-save").dataset.b64;
    const mime = q("#md-cover-save").dataset.mime || "image/jpeg";
    if (!b64) return;
    q("#md-cover-modal").classList.add("hidden");
    try {
        const bin = atob(b64);
        const bytes = new Uint8Array(bin.length);
        for (let i=0;i<bin.length;i++) bytes[i] = bin.charCodeAt(i);
        await Engine().writeTags(_coverPath, { cover: { mime, data: bytes } });
        const song = S.scanData?.songs.find(s => s.path===_coverPath);
        if (song) song.has_cover = true;
        renderDetail(S.detailView);
    } catch(e) { alert(`No se pudo guardar la portada: ${e.message || e}`); }
}

// NUEVO (metadata #1): un Blob/File (de "Cargar imagen" o de pegar) se
// carga tal cual a base64 -- son los bytes reales del archivo/portapapeles,
// sin volver a codificar/comprimir la imagen en ningún paso, así que no
// pierde calidad por pasar por aquí.
function loadImageBlobIntoCoverEditor(blob) {
    const reader = new FileReader();
    reader.onload = ev => {
        q("#md-cover-preview").src = ev.target.result;
        q("#md-cover-preview").classList.remove("hidden");
        q("#md-cover-placeholder").classList.add("hidden");
        q("#md-cover-save").dataset.mime = blob.type || "image/jpeg";
        q("#md-cover-save").dataset.b64 = ev.target.result.split(",")[1];
        q("#md-cover-save").disabled = false;
    };
    reader.readAsDataURL(blob);
}

// Botón "Pegar imagen" -- usa la Clipboard API async en vez de esperar un
// evento paste, así funciona con solo apretar el botón (sin necesitar que
// el usuario haga foco en ningún lado primero).
async function pasteCoverFromClipboard() {
    try {
        if (!navigator.clipboard?.read) {
            alert("Este navegador no soporta pegar imágenes por botón: prueba Ctrl+V.");
            return;
        }
        const items = await navigator.clipboard.read();
        for (const item of items) {
            const type = item.types.find(t => t.startsWith("image/"));
            if (!type) continue;
            const blob = await item.getType(type);
            loadImageBlobIntoCoverEditor(blob);
            return;
        }
        alert("No hay ninguna imagen copiada en el portapapeles ahora mismo.");
    } catch (e) {
        alert("No se pudo leer el portapapeles: " + (e.message || e));
    }
}

// ════════════════════════════════════════════════════════════
//  PICKER DE PORTADAS (escáner: punto 3: varias fuentes a la vez)
// ════════════════════════════════════════════════════════════
// Clic derecho en la portada consulta iTunes/Deezer/Spotify/TheAudioDB/
// Discogs EN PARALELO (find_cover_candidates, en Rust) y muestra todas las
// que encontró en una grilla para que el usuario elija -- ninguna se aplica
// a ciegas. Elegir una la precarga en el modal de portada de siempre (con
// su botón "Guardar portada"), así la decisión final de escribir el tag
// sigue siendo un clic explícito del usuario, igual que con una imagen
// cargada a mano. Si ninguna fuente tuvo nada, cae al punto 2 (búsqueda de
// Google) reutilizando exactamente el mismo camino que el resto de los
// metadatos.
function escAttr(s) {
    return String(s || "").replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
}

async function openCoverPicker(song) {
    if (!song) return;
    const artist = song.artist || "";
    const title = song.title || (song.file || "").replace(/\.[^.]+$/, "");
    if (!artist && !title) return;

    const notifId = window.AlejoNotify?.push(`Buscando portadas de "${title}"…`);
    let candidates = [];
    try {
        candidates = (await invoke("find_cover_candidates", { artist, title })) || [];
    } catch (e) {
        candidates = [];
    }

    if (!candidates.length) {
        // FIX (metadata #1): antes esto caía en openMetadataSearch, que
        // termina en Wikipedia (o Discogs) -- páginas de INFORMACIÓN, no
        // de imágenes, así que nunca daba una portada real para elegir a
        // mano. Ahora abre Google Imágenes directamente, y la portada
        // elegida se puede copiar (clic derecho -> copiar imagen en
        // Google) y pegar con Ctrl+V en el modal de portada (ver
        // wireCoverPaste) -- bytes reales de la imagen, sin volver a
        // comprimirla ni perder calidad por tener que guardarla aparte
        // primero.
        window.AlejoNotify?.update(notifId, `Ninguna fuente tenía portada de "${title}": buscando en Google Imágenes`, "error");
        openGoogleImagesSearch(song);
        return;
    }
    window.AlejoNotify?.update(notifId, `${candidates.length} portada(s) encontradas para "${title}"`, "success");
    showCoverPicker(song, candidates);
}

function showCoverPicker(song, candidates) {
    const t = q("#md-cover-picker-title");
    if (t) t.textContent = `Elegir portada: ${song.title || song.file}`;
    const body = q("#md-cover-picker-body");
    if (!body) return;
    // NUEVO (punto 4): usa el data: URI que ya mandó Rust (imagen ya
    // descargada) en vez de que el <img> vuelva a pedirle la imagen al
    // dominio externo -- más rápido y no depende de que el navegador
    // embebido pueda hacer esa carga cross-origin sin problemas. Si por
    // algo no vino data_uri, cae a la URL directa como respaldo.
    body.innerHTML = candidates.map((c, i) => {
        const res = (c.width && c.height) ? `${c.width}×${c.height}` : "resolución desconocida";
        return `
        <div class="md-cover-candidate" data-idx="${i}">
          <img src="${escAttr(c.data_uri || c.image_url)}" alt="${escAttr(c.source)}" loading="lazy">
          <span>${escAttr(c.source)} · ${res}</span>
        </div>`;
    }).join("");
    body.querySelectorAll(".md-cover-candidate").forEach((el, i) => {
        el.onclick = () => {
            // FIX (bug mayor): un clic ANTES de que se cumpliera el tiempo
            // de espera dejaba el setTimeout todavía pendiente (solo se
            // cancelaba en mouseleave, no en clic) -- ese timer disparaba
            // solo unos segundos después, mostrando el overlay de zoom
            // pegado a <body> encima de LO QUE SEA que estuviera abierto
            // en ese momento (otra herramienta incluida, ya que el overlay
            // vive fuera del contenedor de esta herramienta a propósito).
            // Eso era exactamente el bug de "cambié de herramienta y
            // apareció la portada tapando todo". Cancelar el timer aquí
            // también, no solo en mouseleave, lo elimina de raíz.
            clearTimeout(_coverHoverTimer);
            hideCoverZoomPortal();
            q("#md-cover-picker-modal").classList.add("hidden");
            loadCoverCandidateIntoEditor(song, candidates[Number(el.dataset.idx)]);
        };
        // NUEVO (punto 2): 1 segundo de mouse encima (antes 2) agranda la
        // portada para verla mejor -- overlay pegado a <body>, fuera de
        // cualquier contenedor con scroll/overflow que lo recorte. Sacar
        // el mouse la cierra al toque; la miniatura sigue siendo
        // clickeable en todo momento.
        el.addEventListener("mouseenter", () => {
            clearTimeout(_coverHoverTimer);
            _coverHoverTimer = setTimeout(() => showCoverZoomPortal(candidates[i]), 1000);
        });
        el.addEventListener("mouseleave", () => {
            clearTimeout(_coverHoverTimer);
            hideCoverZoomPortal();
        });
    });
    q("#md-cover-picker-modal").classList.remove("hidden");
}

// FIX (metadata #2, bug mayor recurrente): a pesar de cancelar el timer de
// hover en cada lugar conocido (clic en candidata, mouseleave, botón
// cerrar), seguía pasando que este overlay -- portado a <body> a propósito
// para no quedar recortado por el modal chico -- quedaba visible al
// cambiar de herramienta, tapando TODO (barra de herramientas incluida) y
// obligando a relanzar la app. En vez de seguir parchando casos puntuales
// uno por uno sin poder reproducirlo aquí para confirmar cuál faltaba, esto
// ahora tiene TRES capas de seguridad independientes que no dependen de
// adivinar la causa exacta:
//   1) Un MutationObserver sobre el modal de la picker: en cuanto ese modal
//      se oculta, SEA POR EL MOTIVO QUE SEA (incluso uno que no esté
//      contemplado en el código de arriba), el overlay se oculta con él.
//   2) Cualquier clic en CUALQUIER lugar de la página (fase de captura, así
//      no importa si algo más cancela el evento) lo oculta también --
//      cubre cambiar de herramienta por la barra lateral.
//   3) Un límite de vida: nunca queda abierto más de 8 segundos aunque
//      ninguna de las dos capas de arriba lo agarre.
let _coverZoomEl = null;
let _coverHoverTimer = null;
let _coverZoomLifeTimer = null;
let _coverZoomObserverAttached = false;

function ensureCoverZoomSafetyNet() {
    if (_coverZoomObserverAttached) return;
    _coverZoomObserverAttached = true;
    document.addEventListener("click", () => hideCoverZoomPortal(), true);
    const pickerModal = q("#md-cover-picker-modal");
    if (pickerModal && window.MutationObserver) {
        new MutationObserver(() => {
            if (pickerModal.classList.contains("hidden")) hideCoverZoomPortal();
        }).observe(pickerModal, { attributes: true, attributeFilter: ["class"] });
    }
}

function showCoverZoomPortal(candidate) {
    ensureCoverZoomSafetyNet();
    if (!_coverZoomEl) {
        _coverZoomEl = document.createElement("div");
        _coverZoomEl.className = "md-cover-zoom-portal";
        _coverZoomEl.innerHTML = `<img alt="">`;
        document.body.appendChild(_coverZoomEl);
    }
    _coverZoomEl.querySelector("img").src = candidate.data_uri || candidate.image_url;
    _coverZoomEl.classList.add("open");
    clearTimeout(_coverZoomLifeTimer);
    _coverZoomLifeTimer = setTimeout(() => hideCoverZoomPortal(), 8000);
}
function hideCoverZoomPortal() {
    // FIX (bug reportado -- "todavía existe el bug de que si busco una
    // portada con clic derecho en el escáner, al entrar a otra
    // herramienta, me puede aparecer esa portada en vez de la
    // herramienta en sí"): las tres capas de arriba solo cancelaban
    // _coverZoomLifeTimer (el que auto-oculta el overlay YA abierto), no
    // _coverHoverTimer (el que arma el hover a 1s y recién crea/abre el
    // overlay). Si el usuario pasaba el mouse sobre una candidata y
    // cambiaba de herramienta ANTES de que se cumpliera ese segundo,
    // ninguna de las tres capas cancelaba ese timer pendiente -- seguía
    // corriendo de fondo y, ~1s más tarde, abría el overlay recién
    // encima de lo que fuera que estuviera a la vista en ese momento
    // (Metadata Editor es una herramienta "persistente": cambiar de
    // pestaña solo la oculta con display:none, no destruye su JS ni
    // cancela sus timers). Cancelarlo aquí, en el único punto por el que
    // pasan las tres capas, lo cierra de raíz sin tener que repetir este
    // clearTimeout en cada call site.
    clearTimeout(_coverHoverTimer);
    clearTimeout(_coverZoomLifeTimer);
    if (_coverZoomEl) _coverZoomEl.classList.remove("open");
}

async function loadCoverCandidateIntoEditor(song, candidate) {
    _coverPath = song.path;
    const t = q("#md-cover-modal-title");
    if (t) t.textContent = song ? `Portada: ${song.title || song.file} (${candidate.source})` : "Portada";
    q("#md-cover-preview").src = "";
    q("#md-cover-preview").classList.add("hidden");
    q("#md-cover-placeholder").classList.remove("hidden");
    q("#md-cover-placeholder").textContent = "Cargando…";
    q("#md-cover-save").disabled = true;
    q("#md-cover-save").dataset.b64 = "";
    q("#md-cover-file").value = "";
    q("#md-cover-modal").classList.remove("hidden");

    try {
        // El backend ya descargó los bytes al armar la lista de candidatas
        // (ver find_cover_candidates) -- si vino data_uri no hace falta
        // volver a pedir la imagen, solo usarla tal cual.
        let dataUrl = candidate.data_uri;
        let mime = dataUrl ? dataUrl.slice(5, dataUrl.indexOf(";")) : "image/jpeg";
        if (!dataUrl) {
            const resp = await fetch(candidate.image_url);
            if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
            const blob = await resp.blob();
            mime = blob.type || "image/jpeg";
            dataUrl = await new Promise((resolve, reject) => {
                const reader = new FileReader();
                reader.onload = () => resolve(reader.result);
                reader.onerror = () => reject(reader.error);
                reader.readAsDataURL(blob);
            });
        }
        q("#md-cover-preview").src = dataUrl;
        q("#md-cover-preview").classList.remove("hidden");
        q("#md-cover-placeholder").classList.add("hidden");
        q("#md-cover-save").dataset.mime = mime;
        q("#md-cover-save").dataset.b64 = dataUrl.split(",")[1] || "";
        q("#md-cover-save").disabled = false;
    } catch (e) {
        q("#md-cover-placeholder").textContent = `No se pudo cargar la portada de ${candidate.source}: carga una imagen a mano`;
    }
}

// ════════════════════════════════════════════════════════════
//  PICKER DE GÉNERO (escáner #4)
// ════════════════════════════════════════════════════════════
// Ahora que hay una whitelist de géneros (genres.json), en vez de dejar
// escribir texto libre en la columna "Género" se abre un modal con
// buscador que solo permite elegir entre los géneros reales reconocidos -
// así se evita escribir algo que la whitelist termine rechazando.

async function loadGenreList() {
    if (S.genreList) return S.genreList;
    try {
        const toolsDir = await invoke("get_tools_dir");
        const path = `${toolsDir}/${S.toolId}/genres.json`;
        const bytes = await invoke("fs_read_file", { path });
        const text = new TextDecoder().decode(new Uint8Array(bytes));
        const json = JSON.parse(text);
        S.genreList = (json.genres || [])
            .map(g => g.name)
            .filter(Boolean)
            .sort((a, b) => a.localeCompare(b, "es"));
    } catch(e) {
        console.warn("No se pudo cargar genres.json:", e);
        S.genreList = [];
    }
    return S.genreList;
}

let _genrePath = null;

async function openGenreModal(path) {
    _genrePath = path;
    const song = S.scanData?.songs.find(s => s.path === path);
    const title = q("#md-genre-modal-title");
    if (title) title.textContent = song ? `Género: ${song.title || song.file}` : "Elegir género";
    q("#md-genre-search").value = "";
    q("#md-genre-modal-body").innerHTML = `<div class="md-empty-state">Cargando…</div>`;
    q("#md-genre-modal").classList.remove("hidden");
    const list = await loadGenreList();
    renderGenreList(list, "");
    q("#md-genre-search")?.focus();
}

function renderGenreList(list, filterText) {
    const body = q("#md-genre-modal-body");
    if (!body) return;
    const f = (filterText || "").toLowerCase().trim();
    const filtered = f ? list.filter(g => g.toLowerCase().includes(f)) : list;
    if (!list.length) { body.innerHTML = `<div class="md-empty-state">No se pudo cargar la lista de géneros (genres.json)</div>`; return; }
    if (!filtered.length) { body.innerHTML = `<div class="md-empty-state">Sin resultados para "${filterText}"</div>`; return; }
    body.innerHTML = "";
    filtered.forEach(g => {
        const row = ce("div", "md-genre-row", g);
        row.onclick = () => applyGenreChoice(g);
        body.appendChild(row);
    });
}

async function applyGenreChoice(genre) {
    if (!_genrePath) return;
    q("#md-genre-modal").classList.add("hidden");
    snapshotForUndo(_genrePath);
    const song = S.scanData?.songs.find(s => s.path === _genrePath);
    try {
        await Engine().writeTags(_genrePath, { genre });
        if (song) { song.genre = genre; song.genre_canonical = genre; }
        renderDetail(S.detailView);
    } catch(e) {
        alert(`No se pudo guardar el género: ${e.message || e}`);
    }
}

// ════════════════════════════════════════════════════════════
//  BÚSQUEDA DE PÁGINA EXTERNA (escáner: reconstrucción completa)
// ════════════════════════════════════════════════════════════
// Clic derecho en CUALQUIER metadato (artista/título/álbum/año/género,
// tenga o no tenga valor ya puesto) resuelve del lado de Rust (ver
// find_metadata_page / find_lyrics_page en metadata.rs) una cadena de
// fuentes reales -- cada una consultada de verdad antes de abrirla, en
// orden de menor a mayor publicidad -- y solo si NINGUNA tiene resultados
// se avisa al usuario en vez de abrir una página vacía o equivocada.
async function openMetadataSearch(song, field) {
    if (!song) return;
    const artist = song.artist || "";
    const title = song.title || (song.file || "").replace(/\.[^.]+$/, "");
    if (!artist && !title) return;

    const notifId = window.AlejoNotify?.push(`Buscando información de "${title}"…`);
    try {
        const res = await invoke("find_metadata_page", { artist, title, field });
        window.AlejoNotify?.update(notifId, `${res.source}: ${artist} - ${title}`, "success");
        invoke("open_mini_browser", { url: res.url, title: `${res.source} - ${artist || title}` }).catch(() => {});
    } catch (e) {
        window.AlejoNotify?.update(notifId, e?.message || e || `No se encontró información de "${title}"`, "error");
    }
}

async function openLyricsSearch(song) {
    if (!song) return;
    const artist = song.artist || "";
    const title = song.title || (song.file || "").replace(/\.[^.]+$/, "");
    if (!artist && !title) return;

    const notifId = window.AlejoNotify?.push(`Buscando letra de "${title}"…`);
    try {
        const res = await invoke("find_lyrics_page", { artist, title });
        window.AlejoNotify?.update(notifId, `${res.source}: ${title}`, "success");
        invoke("open_mini_browser", { url: res.url, title: `${res.source}: Letra de ${title}` }).catch(() => {});
    } catch (e) {
        window.AlejoNotify?.update(notifId, e?.message || e || `No se encontró la letra de "${title}"`, "error");
    }
}

// NUEVO (punto 5): doble clic en un campo FUERZA la búsqueda de Google, sin
// pasar por MusicBrainz/Wikipedia/Discogs/Genius/Letras.com primero --
// clic derecho sigue siendo "la mejor fuente verificada", doble clic es
// "quiero Google directo, sea lo que sea que haya en las otras fuentes".
//
// FIX (Escáner: mejores resultados de Google): esto mandaba las palabras
// clave en español ("letra", "álbum", etc.) -- Google (sobre todo Google
// Imágenes e Inglés-first sites como Genius) da resultados sensiblemente
// mejores con términos en inglés. Se tradujo aquí Y en el respaldo final del
// lado del servidor (ver field_keyword_en en metadata.rs, misma lógica).
function fieldKeywordEn(field) {
    switch (field) {
        case "album": return "album";
        case "year": return "year";
        case "genre": return "genre";
        case "cover": return "album cover";
        case "title": return "title";
        case "letra": case "lyrics": return "lyrics";
        default: return "artist";
    }
}
// NUEVO (Escáner: doble/triple clic -> páginas alternativas): antes doble
// clic siempre forzaba Google directo, saltándose la cadena de fuentes
// verificadas por completo. Ahora doble clic busca TODAS las alternativas
// reales (MusicBrainz/Wikipedia/Discogs/Google, ver find_metadata_page_all
// -- Google ya viene incluido siempre ahí) y las abre TODAS DE UNA, cada
// una en su propia ventanita, para poder compararlas lado a lado en vez de
// ir clic a clic. La lista se busca una sola vez por canción+campo (caché
// en memoria, dura lo que dure la sesión de escaneo) -- doble clics
// siguientes sobre el MISMO campo reabren el mismo set sin volver a
// golpear la red. Pedir esto para un campo/canción DISTINTO cierra las
// ventanas de la búsqueda anterior antes de abrir las nuevas (ver
// open_mini_browser_many en lib.rs) -- nunca se acumulan.
const _altSourceCache = new Map(); // "path::field" -> SourceLink[]
async function openAlternateSource(song, field) {
    if (!song) return;
    const key = `${song.path}::${field}`;
    let list = _altSourceCache.get(key);

    if (!list) {
        const artist = song.artist || "";
        const title = song.title || (song.file || "").replace(/\.[^.]+$/, "");
        const label = artist ? `${artist} - ${title}` : title;
        const notifId = window.AlejoNotify ? window.AlejoNotify.push(`Buscando páginas alternativas de "${label}"…`) : null;
        try {
            list = (field === "letra" || field === "lyrics")
                ? await invoke("find_lyrics_page_all", { artist, title })
                : await invoke("find_metadata_page_all", { artist, title, field });
            list = list || [];
            _altSourceCache.set(key, list);
            if (notifId && window.AlejoNotify) {
                window.AlejoNotify.update(notifId, list.length
                    ? `${list.length} página(s) alternativa(s) para "${label}"`
                    : `Sin alternativas para "${label}"`, "success");
            }
        } catch (e) {
            list = [];
            if (notifId && window.AlejoNotify) {
                window.AlejoNotify.update(notifId, e?.message || e || `No se encontraron alternativas para "${label}"`, "error");
            }
        }
    }

    if (list.length) {
        const label = song.artist || song.title;
        invoke("open_mini_browser_many", {
            tabs: list.map(src => ({ url: src.url, title: `${src.source} - ${label}` })),
        }).catch(() => {});
    } else {
        openGoogleForced(song, field);
    }
}

function openGoogleForced(song, field) {
    if (!song) return;
    const artist = song.artist || "";
    const title = song.title || (song.file || "").replace(/\.[^.]+$/, "");
    if (!artist && !title) return;
    const q_ = `${artist} - ${title} ${fieldKeywordEn(field)}`.trim();
    const url = `https://www.google.com/search?q=${encodeURIComponent(q_)}`;
    invoke("open_mini_browser", { url, title: `Google: ${artist || title}` }).catch(() => {});
}

// NUEVO (metadata #1): respaldo final para portada -- Google Imágenes en
// vez de una búsqueda de texto normal, para que lo que aparezca sea
// directamente elegible a mano (clic derecho -> copiar imagen -> Ctrl+V en
// el modal de portada, ver wireCoverPaste).
function openGoogleImagesSearch(song) {
    if (!song) return;
    const artist = song.artist || "";
    const title = song.title || (song.file || "").replace(/\.[^.]+$/, "");
    if (!artist && !title) return;
    const q_ = `${artist} ${title} album cover`.trim();
    const url = `https://www.google.com/search?tbm=isch&q=${encodeURIComponent(q_)}`;
    invoke("open_mini_browser", { url, title: `Google Imágenes: ${artist || title}` }).catch(() => {});
}

function openSongEditor(song) {
    qa(".md-dtab").forEach(t => t.classList.toggle("active", t.dataset.view==="songs"));
    S.detailView = "songs";
    renderDetail("songs");
    setTimeout(() => {
        const cells = q("#md-detail-body")?.querySelectorAll(".md-filename-editable");
        cells?.forEach(c => {
            if (c.dataset.path === song.path) {
                const tr = c.closest("tr");
                tr?.scrollIntoView({block:"center",behavior:"smooth"});
                tr?.classList.add("md-row-highlight");
                setTimeout(() => tr?.classList.remove("md-row-highlight"), 2000);
            }
        });
    }, 50);
}

// ════════════════════════════════════════════════════════════
//  PESTAÑA "TAMAÑO"
// ════════════════════════════════════════════════════════════

function getColValue(song, key) {
    if (key === "cutoff_hz" || key === "estimated_bitrate_kbps") {
        const spec = S.spectrumResults[song.path];
        return spec ? spec[key] : null;
    }
    return song[key];
}

function applySizeFiltersSort(songs) {
    let list = songs.slice();

    Object.entries(S.sizeFilters).forEach(([key, f]) => {
        list = list.filter(s => {
            const v = getColValue(s, key);
            if (v == null) return true; // no ocultar valores aún desconocidos (p.ej. sin analizar espectro)
            return f.op === "lt" ? v < f.value : v > f.value;
        });
    });

    if (S.sizeSort.col) {
        const key = S.sizeSort.col, dir = S.sizeSort.dir;
        list.sort((a, b) => {
            const va = getColValue(a, key), vb = getColValue(b, key);
            if (va == null && vb == null) return 0;
            if (va == null) return 1;   // desconocidos siempre al final
            if (vb == null) return -1;
            if (key === "file") return dir * String(va).localeCompare(String(vb));
            return dir * (va - vb);
        });
    }

    return list;
}

function closeSizeCtxMenu() {
    const existing = document.querySelector(".md-ctx-menu");
    if (existing) existing.remove();
}

function openSizeFilterMenu(col, x, y) {
    closeSizeCtxMenu();
    const menu = ce("div", "md-ctx-menu");
    menu.style.left = x + "px";
    menu.style.top = y + "px";
    const current = S.sizeFilters[col.key];
    menu.innerHTML = `
        <div class="md-ctx-title">Filtrar: ${col.label}</div>
        <input type="number" class="md-ctx-input" id="md-ctx-value" placeholder="valor en ${col.unit}" value="${current ? current.value : ''}">
        <button type="button" class="md-ctx-btn" data-op="lt">Mostrar menores a</button>
        <button type="button" class="md-ctx-btn" data-op="gt">Mostrar mayores a</button>
        <button type="button" class="md-ctx-btn md-ctx-clear" data-op="clear">Quitar filtro</button>`;
    document.body.appendChild(menu);

    // Evitar que se salga de la pantalla por la derecha/abajo
    requestAnimationFrame(() => {
        const rect = menu.getBoundingClientRect();
        if (rect.right > window.innerWidth) menu.style.left = (window.innerWidth - rect.width - 8) + "px";
        if (rect.bottom > window.innerHeight) menu.style.top = (window.innerHeight - rect.height - 8) + "px";
    });

    menu.querySelectorAll("[data-op]").forEach(btn => {
        btn.onclick = (e) => {
            e.stopPropagation();
            const op = btn.dataset.op;
            if (op === "clear") {
                delete S.sizeFilters[col.key];
            } else {
                const val = parseFloat(menu.querySelector("#md-ctx-value").value);
                if (!isNaN(val)) S.sizeFilters[col.key] = { op, value: val };
            }
            closeSizeCtxMenu();
            renderDetail("size");
        };
    });
    menu.querySelector("#md-ctx-value")?.addEventListener("click", e => e.stopPropagation());

    setTimeout(() => document.addEventListener("click", closeSizeCtxMenu, { once: true }), 0);
}

// ── Cola de redescargas (puntos 9 y 10) ──────────────────────────────

function queueRedownload(paths, chosenUrl, chosenAbr) {
    paths.forEach(path => {
        const st = S.redownloadState[path];
        if (st && (st.status === "queued" || st.status === "downloading")) return;
        S.redownloadState[path] = { status: "queued" };
        S.redownloadQueue.push(path);
        // NUEVO (metadata #5): si viene de elegir una candidata a mano en
        // el menú (ver openSongPicker), esa URL (y su bitrate real ya
        // sondeado) viajan aquí para que runRedownload los use tal cual en
        // vez de volver a buscar/rankear -- y de paso, no vuelva a sondear
        // la MISMA url por separado (ver metadata #4: eso podía devolver
        // un resultado distinto al que se le mostró al usuario).
        if (chosenUrl) S.redownloadChosenUrl[path] = chosenUrl;
        if (chosenAbr) S.redownloadChosenAbr[path] = chosenAbr;
    });
    renderDetail("size");
    pumpRedownloadQueue();
}

function pumpRedownloadQueue() {
    while (S.redownloadActiveCount < REDOWNLOAD_CONCURRENCY && S.redownloadQueue.length) {
        const path = S.redownloadQueue.shift();
        const st = S.redownloadState[path];
        if (!st || st.status !== "queued") continue;
        S.redownloadActiveCount++;
        st.status = "downloading";
        renderDetail("size");
        runRedownload(path).finally(() => {
            S.redownloadActiveCount--;
            pumpRedownloadQueue();
        });
    }
}

async function runRedownload(path) {
    const song = S.scanData?.songs.find(s => s.path === path);
    const chosenUrl = S.redownloadChosenUrl[path] || null;
    const chosenAbr = S.redownloadChosenAbr[path] || null;
    delete S.redownloadChosenUrl[path];
    delete S.redownloadChosenAbr[path];
    if (!song) {
        S.redownloadState[path] = { status: "error", message: "La canción ya no está en la lista escaneada." };
        renderDetail("size");
        return;
    }
    if (!song.artist || !song.title) {
        S.redownloadState[path] = { status: "error", message: "Falta artista o título: corrige el nombre del archivo primero." };
        renderDetail("size");
        return;
    }

    try {
        const result = await invoke("dl_redownload_and_replace", {
            oldPath: path, artist: song.artist, title: song.title, quality: S.redownloadQuality,
            // NUEVO (metadata #1): si se conoce la duración original, el
            // backend descarta candidatos cuya duración no se parezca en
            // nada: esto es lo que evita terminar con un clip de un
            // minuto que no tiene nada que ver con la canción real.
            durationSecs: (typeof song.duration_secs === "number") ? song.duration_secs : null,
            // NUEVO (metadata #5): si el usuario eligió una fuente puntual
            // en el menú de candidatas, se usa esa exacta -- si no, null
            // (comportamiento de siempre: el backend busca y rankea).
            chosenUrl,
            // NUEVO (metadata #4, ronda nueva): el bitrate real que ya se le
            // mostró al usuario para esa fuente -- evita que el backend la
            // vuelva a sondear por su cuenta (ver dl_redownload_and_replace).
            chosenAbr,
        });
        const newPath = result.new_path;

        let updated = null;
        let updateError = null;
        // FIX (escáner #5): antes el catch descartaba el error en silencio,
        // así que si la re-búsqueda de metadatos fallaba (timeout, límite
        // de alguna API, etc.) el archivo quedaba con lo poco que trajera
        // el propio yt-dlp de fábrica, y el usuario nunca se enteraba de
        // que la reasignación de metadatos había fallado.
        try { updated = await Engine().updateSingle(newPath); } catch(e) { updateError = e.message || String(e); }
        if (updated && S.scanData) {
            const idx = S.scanData.songs.findIndex(s => s.path === path);
            if (idx !== -1) S.scanData.songs[idx] = updated;
        }

        // Punto 5: re-analizar espectro SOLO de esta canción tras redescargar,
        // para comprobar de verdad qué tan exitosa fue la nueva descarga.
        delete S.spectrumResults[path];
        try {
            const specResults = await Engine().analyzeSpectrum([newPath]);
            if (specResults && specResults[0]) S.spectrumResults[newPath] = specResults[0];
        } catch(_) {}

        // FIX (metadata #3, ronda nueva): el aviso de "no se encontró una
        // fuente de Xkbps" ya no tiene sentido -- ahora el usuario elige la
        // fuente a mano viendo su calidad real ANTES de reemplazar (ver
        // openSongPicker), así que un aviso posterior explicando lo mismo
        // que ya vio es ruido, y encima era larguísimo. Solo queda el aviso
        // de si falló la RE-BÚSQUEDA de metadatos, que sigue siendo útil
        // porque no es algo que el usuario ya supiera de antemano.
        let warning = null;

        // NUEVO (metadata #4, ronda nueva): red de seguridad -- si el
        // usuario eligió una fuente que mostraba un bitrate real de X kbps
        // pero el archivo que quedó en disco (medido con lo que ya usa esta
        // pestaña: análisis de espectro si corrió bien, si no el bitrate
        // reportado por el tag) resulta muy por debajo de eso, algo salió
        // mal entre el sondeo del menú y la descarga real -- yt-dlp puede
        // resolver un formato distinto entre esos dos momentos, o remuxear
        // sin recodificar si la fuente ya venía en mp3, ignorando la
        // calidad pedida. Mejor avisar de una vez que dejar que se entere
        // recién al re-escanear la carpeta más tarde.
        if (chosenAbr) {
            const spec = S.spectrumResults[newPath];
            const realBitrate = (spec && typeof spec.estimated_bitrate_kbps === "number")
                ? spec.estimated_bitrate_kbps
                : (updated ? updated.bitrate_kbps : null);
            if (typeof realBitrate === "number" && realBitrate < chosenAbr * 0.7) {
                warning = `La fuente elegida mostraba ~${chosenAbr}kbps, pero el archivo final quedó en ~${realBitrate}kbps real. Prueba con otra fuente del menú.`;
            }
        }
        if (updateError) {
            warning = (warning ? warning + " " : "")
                + `No se pudieron reobtener los metadatos (${updateError}): usa el asterisco (*) junto a la canción para reintentar, o el botón "Limpiar caché" si sigue sin encontrar nada.`;
        }

        S.redownloadState[path] = { status: "done", path: newPath, warning };
    } catch(e) {
        S.redownloadState[path] = { status: "error", message: e.message || String(e) };
    }
    renderDetail("size");
}

// ── Menú de candidatas para re-descargar una canción (metadata #5) ──
// Mismo espíritu que openCoverPicker (ver más abajo): en vez de que el
// backend elija una fuente a ciegas, se buscan varias candidatas en
// paralelo (YouTube/SoundCloud/Bandcamp -- dl_find_song_candidates) con
// duración y bitrate REAL sondeado, y el usuario elige a mano cuál usar.
// Cada candidata se puede escuchar antes de decidir, con una barra para
// moverse por la canción -- reutiliza el mismo patrón de <audio> compartido
// + barra de progreso arrastrable que ya usa Audio Downloader para sus
// propios candidatos de búsqueda.
let _songCandidates = [];
let _songPreviewAudio = null;
let _songPreviewIdx = null;
let _songPreviewStallTimer = null; // ver toggleSongPreview -- aviso si nunca llega a cargar

function stopSongPreview() {
    clearTimeout(_songPreviewStallTimer);
    _songPreviewStallTimer = null;
    if (_songPreviewAudio) { try { _songPreviewAudio.pause(); } catch(e) {} _songPreviewAudio.src = ""; }
    if (_songPreviewIdx != null) {
        const btn  = q(`.md-song-play-btn[data-idx="${_songPreviewIdx}"]`);
        const fill = q(`.md-song-progress-fill[data-idx="${_songPreviewIdx}"]`);
        if (btn)  { btn.textContent = "▶"; btn.classList.remove("playing"); btn.disabled = false; }
        if (fill) fill.style.width = "0%";
    }
    _songPreviewAudio = null;
    _songPreviewIdx = null;
}

async function toggleSongPreview(idx) {
    const btn = q(`.md-song-play-btn[data-idx="${idx}"]`);
    if (!btn) return;
    if (_songPreviewIdx === idx && _songPreviewAudio) {
        if (_songPreviewAudio.paused) { _songPreviewAudio.play(); btn.textContent = "‖"; btn.classList.add("playing"); }
        else { _songPreviewAudio.pause(); btn.textContent = "▶"; btn.classList.remove("playing"); }
        return;
    }
    const candidate = _songCandidates[idx];
    if (!candidate) return;
    stopSongPreview();
    btn.disabled = true;
    btn.textContent = "…";
    let streamUrl;
    try {
        streamUrl = await invoke("dl_get_stream_url", { url: candidate.url });
    } catch(e) {
        btn.disabled = false;
        // NUEVO (notificaciones -- ronda de curado): esto no es "buscar"
        // (whitelist punto 4), es una preview que falló -- no entra en la
        // lista curada de notificaciones del panel lateral. Se avisa en el
        // botón mismo (mismo lugar donde se clickeó) en vez de un toast.
        btn.textContent = "✕";
        btn.title = "No se pudo obtener el audio de esa fuente";
        setTimeout(() => { btn.textContent = "▶"; btn.title = ""; }, 1600);
        return;
    }
    btn.disabled = false;
    _songPreviewIdx = idx;
    btn.textContent = "‖";
    btn.classList.add("playing");
    _songPreviewAudio = new Audio(streamUrl);
    // NUEVO (bug reportado -- "intenté reproducir una preview y el programa
    // quedó congelado"): sin un GStreamer completo (falta "gst-plugins-good"
    // -- souphttpsrc, la fuente que WebKitGTK necesita para audio en red
    // por https) el <audio> puede quedarse esperando para siempre sin
    // disparar ni "error" ni rechazar play() -- el botón quedaba trabado
    // sin salida. Si no arranca en 8s, se trata como fuente no disponible.
    _songPreviewStallTimer = setTimeout(() => {
        if (_songPreviewIdx === idx) {
            stopSongPreview();
            btn.textContent = "✕"; btn.title = "No se pudo obtener el audio de esa fuente";
            setTimeout(() => { btn.textContent = "▶"; btn.title = ""; }, 1600);
        }
    }, 8000);
    _songPreviewAudio.addEventListener("canplay", () => clearTimeout(_songPreviewStallTimer), { once: true });

    const track = q(`.md-song-progress-track[data-idx="${idx}"]`);
    const fill  = q(`.md-song-progress-fill[data-idx="${idx}"]`);
    if (track) {
        track.onmousedown = e => {
            if (!_songPreviewAudio || !isFinite(_songPreviewAudio.duration)) return;
            const seekTo = evt => {
                const rect = track.getBoundingClientRect();
                const ratio = Math.max(0, Math.min(1, (evt.clientX - rect.left) / rect.width));
                _songPreviewAudio.currentTime = ratio * _songPreviewAudio.duration;
            };
            seekTo(e);
            const onMove = mv => seekTo(mv);
            const onUp = () => { document.removeEventListener("mousemove", onMove); document.removeEventListener("mouseup", onUp); };
            document.addEventListener("mousemove", onMove);
            document.addEventListener("mouseup", onUp);
        };
    }
    _songPreviewAudio.addEventListener("timeupdate", () => {
        if (!_songPreviewAudio.duration || !fill) return;
        fill.style.width = `${(_songPreviewAudio.currentTime / _songPreviewAudio.duration) * 100}%`;
    });
    _songPreviewAudio.addEventListener("ended", () => { if (_songPreviewIdx === idx) stopSongPreview(); });
    // NUEVO: un error DESPUÉS de que play() ya había arrancado (el stream
    // corta a mitad, la URL firmada vence) antes quedaba sin manejar aquí.
    _songPreviewAudio.addEventListener("error", () => { if (_songPreviewIdx === idx) stopSongPreview(); });
    _songPreviewAudio.play().catch(() => { if (_songPreviewIdx === idx) stopSongPreview(); });
}

// NUEVO (metadata #5, ronda nueva): tanto el botón individual como
// "Redescargar seleccionadas" usan este mismo picker -- para varias
// canciones, se resuelve una promesa por cada una (ver closeSongPicker) así
// startRedownloadSequence puede esperar la decisión del usuario antes de
// mostrar la siguiente, en vez de mostrarlas todas encimadas o descargar
// solas sin preguntar.
let _songPickerResolve = null;

function closeSongPicker(action) {
    stopSongPreview();
    q("#md-song-picker-modal").classList.add("hidden");
    if (_songPickerResolve) {
        const resolve = _songPickerResolve;
        _songPickerResolve = null;
        resolve(action);
    }
}

async function openSongPicker(song, btn) {
    if (!song) return "invalid";
    if (!song.artist || !song.title) {
        alert("Falta artista o título: corrige el nombre del archivo primero.");
        return "invalid";
    }
    // FIX (metadata #2, ronda nueva): la búsqueda de candidatas puede
    // tardar varios segundos (yt-dlp resolviendo varias fuentes en
    // paralelo) y antes el único indicio de que algo pasaba era la
    // notificación global -- fácil de no ver, y el botón se quedaba quieto,
    // pareciendo roto. Ahora el propio botón queda deshabilitado con un
    // texto de "Buscando…" mientras dura la búsqueda.
    const originalLabel = btn ? btn.textContent : null;
    if (btn) { btn.disabled = true; btn.textContent = "Buscando…"; }
    const notifId = window.AlejoNotify?.push(`Buscando fuentes de "${song.title}"…`);
    let candidates = [];
    try {
        candidates = (await invoke("dl_find_song_candidates", {
            artist: song.artist,
            title: song.title,
            expectedDurationSecs: (typeof song.duration_secs === "number") ? song.duration_secs : null,
        })) || [];
    } catch(e) {
        candidates = [];
    }
    if (btn) { btn.disabled = false; btn.textContent = originalLabel; }
    if (!candidates.length) {
        window.AlejoNotify?.update(notifId, `No se encontró ninguna fuente en línea para "${song.title}"`, "error");
        return "no-candidates";
    }
    window.AlejoNotify?.update(notifId, `${candidates.length} fuente(s) encontradas para "${song.title}"`, "success");
    return showSongPicker(song, candidates);
}

function showSongPicker(song, candidates) {
    stopSongPreview();
    _songCandidates = candidates;
    const t = q("#md-song-picker-title");
    if (t) t.textContent = `Elegir fuente: ${song.title || song.file}`;
    const body = q("#md-song-picker-body");
    if (!body) return Promise.resolve("invalid");
    body.innerHTML = candidates.map((c, i) => `
        <div class="md-song-candidate" data-idx="${i}">
          <button class="md-song-play-btn" data-idx="${i}" title="Escuchar">▶</button>
          <div class="md-song-cand-info">
            <div class="md-song-cand-title" title="${escAttr(c.label)}">${escAttr(c.label)}</div>
            <div class="md-song-cand-meta">${escAttr(c.source)} · ${fmtDur(c.duration_secs)} · ${c.abr ? c.abr + " kbps (real)" : "calidad desconocida"}</div>
            <div class="md-song-progress-track" data-idx="${i}"><div class="md-song-progress-fill" data-idx="${i}"></div></div>
          </div>
          <button class="md-song-replace-btn" data-idx="${i}" title="Reemplazar con esta fuente" data-icon="sync"></button>
        </div>`).join("");
    body.querySelectorAll(".md-song-play-btn").forEach(btn => {
        btn.onclick = () => toggleSongPreview(Number(btn.dataset.idx));
    });
    body.querySelectorAll(".md-song-replace-btn").forEach(btn => {
        btn.onclick = () => {
            const candidate = _songCandidates[Number(btn.dataset.idx)];
            if (!candidate) return;
            queueRedownload([song.path], candidate.url, candidate.abr || null);
            closeSongPicker("replaced");
        };
    });
    applyIcons(body);
    q("#md-song-picker-modal").classList.remove("hidden");
    return new Promise(resolve => { _songPickerResolve = resolve; });
}

// NUEVO (metadata #5, ronda nueva): "Redescargar seleccionadas" mostraba
// antes el mismo picker automático (sin elegir fuente) para cada canción a
// la vez, en cola. Ahora muestra el menú de candidatas UNA canción a la
// vez, en orden -- recién pasa a la siguiente cuando el usuario elige una
// fuente o la salta. Cerrar el picker con la X cancela el resto de la
// cola (no sigue preguntando por las que faltan).
async function startRedownloadSequence(paths) {
    for (const path of paths) {
        const song = S.scanData?.songs.find(s => s.path === path);
        if (!song) continue;
        const action = await openSongPicker(song);
        if (action === "closed") break;
    }
}

function renderRedownloadSection(body) {
    const entries = Object.entries(S.redownloadState);
    if (!entries.length) return;

    const wrap = ce("div", "md-redl-section");
    wrap.appendChild(ce("div", "md-redl-section-title", "Redescargas en curso / recientes"));

    const table = ce("table", "md-song-table md-redl-table");
    table.innerHTML = `<thead><tr>
        <th>Archivo</th><th>Estado</th><th>Tamaño</th><th>Bitrate reportado</th><th>Estimado real</th><th></th>
    </tr></thead>`;
    const tbody = ce("tbody");

    entries.forEach(([origPath, st]) => {
        const curPath = st.path || origPath;
        const song = S.scanData?.songs.find(s => s.path === curPath) || {};
        const spec = S.spectrumResults[curPath];
        const tr = ce("tr");

        let statusCell;
        if (st.status === "queued") {
            statusCell = `<span class="md-redl-queued">En cola…</span>`;
        } else if (st.status === "downloading") {
            statusCell = `<div class="md-redl-bar-wrap"><div class="md-redl-bar"></div></div>`;
        } else if (st.status === "done") {
            statusCell = `<span class="md-redl-done">✓ Completado</span>` +
                (st.warning ? `<div class="md-redl-warning"><span class="md-warn-mark">!</span> ${st.warning}</div>` : "");
        } else {
            statusCell = `<span class="md-redl-error"><span class="md-warn-mark">!</span> ${st.message || "Error"}</span>`;
        }

        tr.innerHTML = `
            <td class="md-cell-file" title="${song.file||''}">${song.file || "-"}</td>
            <td>${statusCell}</td>
            <td>${song.size_kb!=null ? fmtSize(song.size_kb) : "-"}</td>
            <td>${song.bitrate_kbps ? song.bitrate_kbps+" kbps" : "-"}</td>
            <td>${spec ? spec.estimated_bitrate_kbps+" kbps" : "-"}</td>
            <td>${(st.status==="done"||st.status==="error") ? `<button class="md-btn-secondary md-redl-dismiss" data-path="${origPath}">✕</button>` : ""}</td>`;
        tbody.appendChild(tr);
    });

    table.appendChild(tbody);
    wrap.appendChild(table);
    body.appendChild(wrap);

    wrap.querySelectorAll(".md-redl-dismiss").forEach(btn => {
        btn.onclick = () => { delete S.redownloadState[btn.dataset.path]; renderDetail("size"); };
    });
}

function updateRedownloadSelectedBtn() {
    const btn = q("#md-redownload-selected");
    if (!btn) return;
    const n = S.selectedSize.size;
    btn.textContent = `Redescargar seleccionadas (${n})`;
    btn.disabled = n === 0;
}

function renderSizeView(body, songs, fText) {
    let filtered = songs;
    if (fText) filtered = filtered.filter(s => [s.file, s.artist, s.title].some(v => v && foldAccents(v).includes(fText)));

    // Las que están en el flujo de redescarga se muestran arriba, aparte -
    // no se duplican en la tabla principal (punto 9).
    const redlPaths = new Set(Object.keys(S.redownloadState));
    const mainList = filtered.filter(s => !redlPaths.has(s.path));

    const toolbar = ce("div", "md-size-toolbar");
    toolbar.innerHTML = `
        <button class="md-btn-secondary" id="md-analyze-spectrum">Analizar espectro de audio</button>
        <label class="md-check-label">
            <input type="checkbox" id="md-only-irregular" ${S.sizeOnlyIrregular ? "checked" : ""}>
            Solo bitrate irregular
        </label>
        <div class="md-qf-group">
            <select class="md-filter-sel" id="md-qf-col">
                ${SIZE_COLUMNS.filter(c => c.filterable).map(c => `<option value="${c.key}">${c.label}</option>`).join("")}
            </select>
            <span class="md-qf-lt">&lt;</span>
            <input type="number" class="md-search-inp" id="md-qf-value" style="max-width:90px" placeholder="valor">
            <button class="md-btn-secondary" id="md-qf-apply">Filtrar</button>
            <button class="md-btn-secondary" id="md-qf-clear" title="Quitar filtros de columna">✕</button>
        </div>
        <button class="md-btn-secondary" id="md-redownload-selected" disabled>Redescargar seleccionadas (0)</button>
        <span class="md-size-hint">Compara el bitrate reportado contra el contenido real del audio: puede tardar; se ejecuta solo al pulsar este botón.</span>
        <div class="md-progress-wrap hidden" id="md-spectrum-progress-wrap">
          <div class="md-progress-bar"><div class="md-progress-fill" id="md-spectrum-fill"></div></div>
          <div class="md-progress-label" id="md-spectrum-label">0 / 0</div>
        </div>`;
    body.appendChild(toolbar);

    renderRedownloadSection(body);

    // NUEVO (escáner #7): filtro rápido "solo bitrate irregular": cubre
    // tanto el flag calculado al escanear (bitrate reportado fuera de los
    // valores estándar) como el mismatch del análisis de espectro si ya
    // se corrió.
    let mainListFiltered = mainList;
    if (S.sizeOnlyIrregular) {
        mainListFiltered = mainListFiltered.filter(s => s.quality_flag || (S.spectrumResults[s.path] && S.spectrumResults[s.path].mismatch));
    }

    if (!mainListFiltered.length) {
        body.appendChild(ce("div", "md-empty-state", "Sin resultados"));
    } else {
        const sorted = applySizeFiltersSort(mainListFiltered);
        const target = parseInt(S.redownloadQuality, 10) || 320;

        const table = ce("table", "md-song-table md-size-table");
        const thead = ce("thead");
        const headerRow = ce("tr");

        const checkboxTh = ce("th");
        const selAllChk = ce("input"); selAllChk.type = "checkbox";
        selAllChk.checked = mainListFiltered.length > 0 && mainListFiltered.every(s => S.selectedSize.has(s.path));
        selAllChk.onchange = () => {
            if (selAllChk.checked) mainListFiltered.forEach(s => S.selectedSize.add(s.path));
            else mainListFiltered.forEach(s => S.selectedSize.delete(s.path));
            renderDetail("size");
        };
        checkboxTh.appendChild(selAllChk);
        headerRow.appendChild(checkboxTh);

        SIZE_COLUMNS.forEach(col => {
            const th = ce("th", "md-size-th" + (col.sortable ? " sortable" : "") + (S.sizeFilters[col.key] ? " filtered" : ""));
            const arrow = S.sizeSort.col === col.key ? (S.sizeSort.dir === 1 ? " ▲" : " ▼") : "";
            th.textContent = col.label + arrow;
            if (col.sortable) {
                th.onclick = () => {
                    if (S.sizeSort.col === col.key) S.sizeSort.dir *= -1;
                    else { S.sizeSort.col = col.key; S.sizeSort.dir = 1; }
                    renderDetail("size");
                };
            }
            if (col.filterable) {
                th.oncontextmenu = (e) => { e.preventDefault(); openSizeFilterMenu(col, e.clientX, e.clientY); };
            }
            headerRow.appendChild(th);
        });
        headerRow.appendChild(ce("th"));
        thead.appendChild(headerRow);
        table.appendChild(thead);

        const tbody = ce("tbody");
        sorted.forEach(song => {
            const spec = S.spectrumResults[song.path];
            const suspicious = song.quality_flag || (spec && spec.mismatch);
            const tr = ce("tr");
            if (suspicious) tr.classList.add("md-row-suspicious");

            const chk = ce("input"); chk.type = "checkbox";
            chk.checked = S.selectedSize.has(song.path);
            chk.onchange = () => {
                if (chk.checked) S.selectedSize.add(song.path); else S.selectedSize.delete(song.path);
                updateRedownloadSelectedBtn();
                thead.querySelector('th input[type=checkbox]').checked =
                    mainListFiltered.length > 0 && mainListFiltered.every(s => S.selectedSize.has(s.path));
            };
            const tdChk = ce("td"); tdChk.appendChild(chk);
            tr.appendChild(tdChk);

            const tdFile = ce("td", "md-cell-file", song.file); tdFile.title = song.file;
            tr.appendChild(tdFile);

            const tdSize = ce("td", "", fmtSize(song.size_kb));
            tr.appendChild(tdSize);

            const tdBitrate = ce("td", song.quality_flag ? "md-cell-empty" : "md-cell-val");
            tdBitrate.innerHTML = `${song.bitrate_kbps ? song.bitrate_kbps+" kbps" : "-"}${song.quality_flag ? ' <span class="md-warn-mark">!</span>' : ""}`;
            tr.appendChild(tdBitrate);

            const tdCutoff = ce("td", "", spec ? spec.cutoff_hz + " Hz" : "-");
            tr.appendChild(tdCutoff);

            const tdEst = ce("td", spec && spec.mismatch ? "md-cell-empty" : "md-cell-val");
            tdEst.innerHTML = spec ? `${spec.estimated_bitrate_kbps} kbps${spec.mismatch ? ' <span class="md-warn-mark">!</span>' : ""}` : "-";
            tr.appendChild(tdEst);

            const showRedownload = suspicious || (song.bitrate_kbps && song.bitrate_kbps < target * 0.7);
            const tdAction = ce("td");
            if (showRedownload) {
                const btn = ce("button", "md-btn-secondary md-redownload-btn", "↓ Redescargar");
                // NUEVO (metadata #5): en vez de encolar a ciegas la primera
                // fuente que el backend rankee, abre el mismo tipo de menú
                // que ya existe para portadas -- varias candidatas con
                // duración/calidad real/sitio de origen, reproducibles antes
                // de decidir, con un botón explícito para reemplazar.
                btn.onclick = () => openSongPicker(song, btn);
                tdAction.appendChild(btn);
            }
            tr.appendChild(tdAction);

            tbody.appendChild(tr);
        });
        table.appendChild(tbody);
        body.appendChild(table);
    }

    q("#md-analyze-spectrum").onclick = () => runSpectrumAnalysis(mainListFiltered.map(s => s.path));
    q("#md-redownload-selected").onclick = () => {
        const paths = Array.from(S.selectedSize);
        S.selectedSize.clear();
        renderDetail("size");
        startRedownloadSequence(paths);
    };
    updateRedownloadSelectedBtn();

    // NUEVO (escáner #7): checkbox "solo bitrate irregular"
    q("#md-only-irregular").onchange = function () {
        S.sizeOnlyIrregular = this.checked;
        renderDetail("size");
    };

    // NUEVO (escáner #7): filtro genérico "columna < valor" con botón -
    // reutiliza el mismo S.sizeFilters que ya usaba el menú de clic
    // derecho en los encabezados, solo que ahora también es accesible como
    // control visible en la barra en vez de estar escondido.
    q("#md-qf-apply").onclick = () => {
        const col = q("#md-qf-col").value;
        const val = parseFloat(q("#md-qf-value").value);
        if (col && !isNaN(val)) {
            S.sizeFilters[col] = { op: "lt", value: val };
            renderDetail("size");
        }
    };
    q("#md-qf-clear").onclick = () => {
        S.sizeFilters = {};
        renderDetail("size");
    };
}

async function runSpectrumAnalysis(paths) {
    if (S.spectrumBusy || !paths.length) return;
    S.spectrumBusy = true;
    const btn = q("#md-analyze-spectrum");
    if (btn) { btn.disabled = true; btn.textContent = "Analizando…"; }
    const wrap = q("#md-spectrum-progress-wrap");
    if (wrap) wrap.classList.remove("hidden");
    try {
        const results = await Engine().analyzeSpectrum(paths, (done, total) => {
            const pct = total > 0 ? Math.round(done/total*100) : 0;
            const fill = q("#md-spectrum-fill"); if (fill) fill.style.width = pct+"%";
            const lbl = q("#md-spectrum-label"); if (lbl) lbl.textContent = `${done} / ${total}`;
        });
        results.forEach(r => { S.spectrumResults[r.path] = r; });
    } catch(e) {
        alert("Error analizando espectro: " + (e.message||e));
    }
    S.spectrumBusy = false;
    if (S.detailView === "size") renderDetail("size");
}

})(); // IIFE