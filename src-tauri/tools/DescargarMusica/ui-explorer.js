// ui-explorer.js — Explorador de Canciones (motor Rust)
//
// NUEVO (general #1, ronda nueva): esta herramienta se fusionó con Audio
// Downloader en una sola, con pestañas (Descargar primero, Explorar
// segundo) -- pedido explícito del usuario, mismo patrón que ya usa Music
// Metadata Updater con sus pestañas Actualizar/Escanear. Este archivo es
// el ui.js original de "Explorador de Canciones" tal cual, sin tocar su
// lógica interna -- get_tool_ui (ver lib.rs) lo concatena después de
// ui.js en el mismo scope de ejecución, y ui-shell.js (el nuevo
// coordinador) llama a su render() por separado para la segunda pestaña.
// Sigue registrado bajo la clave "explorer" (registerRenderer más abajo);
// ya no hay ningún tool.json con input:"explorer" que la dispare
// directamente, pero ui-shell.js sí sabe pedirla por ese nombre.
//
// Recomienda canciones a partir de tu carpeta de música (fuente principal),
// ampliada con artistas similares de Last.fm/Spotify (si hay API keys en
// Settings) y lo que YouTube devuelve como más relevante para cada uno. La
// validación de "es una canción de verdad" (duración razonable, no es un
// documental/ensayo/canal roto) y el descarte de lo que ya tienes se hacen
// en el backend (ver explorer.rs).
//
// Descargar no abre nada de Audio Downloader -- manda la orden directo al
// motor (dl_download) y avisa aquí con una notificación chica junto al
// título "tools" del sidebar (ver window.AlejoNotify en main.js).
//
// Caché: la última tanda de recomendaciones se guarda en localStorage y se
// pinta apenas se abre la herramienta, sin esperar a nada de red -- de
// fondo se pide una tanda fresca para actualizar. Las URLs de audio de la
// página visible se precargan en cuanto se pintan, así "reproducir" casi
// nunca tiene que esperar a yt-dlp.
//
// Paginación: se acumula todo en S.pool y se pagina en el cliente. El
// único filtro que de verdad excluye algo es "ya está en tu biblioteca"
// (más la validación de que sea una canción real) -- repetir una canción
// entre páginas distintas está bien, así que no hay más "se agotaron las
// recomendaciones" prematuro.
(function () {

// FIX (pedido del usuario -- "el explorador siempre recomienda la misma
// pestaña al abrir, mostrando las mismas canciones... haz que sea más
// variado con un algoritmo complejo de verdad"): seedOffset arrancaba
// SIEMPRE en 0 -- Rust elige las 6 semillas ciclando tu biblioteca desde
// ese offset (ver expl_get_recommendations en explorer.rs), así que "0"
// significa literalmente "los mismos primeros artistas de siempre", cada
// vez que abres la herramienta. excludeUrls (S_recentShown, ver más abajo)
// evita repetir una CANCIÓN puntual ya mostrada, pero nunca cambiaba DE
// QUÉ ARTISTAS se parte -- por eso "ya la tengo"/"no me interesa" en una
// canción puntual no movía la aguja: la próxima tanda seguía viniendo de
// las mismas semillas. Arrancar desde un punto al azar del ciclo (en vez
// de siempre 0) hace que cada apertura explore una porción distinta de tu
// biblioteca como semilla real -- sin tocar la lógica de "cargar más"
// (que sigue avanzando de a 6 en orden, secuencial, desde donde arrancó).
function randomSeedOffset() { return Math.floor(Math.random() * 100000); }

const S = {
    tool:        null,
    loading:     false,
    pool:        [],
    seedOffset:  randomSeedOffset(),
    genrePage:   1,       // paginado propio para el modo género -- no comparte el de seedOffset (ver fetchBatch)
    exhausted:   false,
    page:        0,
    pageSize:    10,
    filters:     { q: "", source: "all", genre: "", countBand: "any" },
    musicFolder: "",
    downloadQuality: "192",
    searchMode:  null,   // { query, resultCount } | null
    mode:        "list", // "list" | "radio"
    radioIndex:  0,
    _pageItems:  [],
    _emptyStreak: 0,
};

const q = id => document.getElementById(id);

// NUEVO (general #1 -- alejarse de los emoji): íconos reales (SVG de
// Material Symbols, licencia Apache 2.0), bajados una sola vez a mano y
// guardados en tools/_shared_icons/ dentro del proyecto -- el usuario
// nunca los descarga en tiempo de ejecución, esto solo lee ese archivo
// local (mismo mecanismo que ya usa este archivo para pool_cache.json,
// ver getPoolCachePath). Carpeta compartida entre herramientas para no
// re-descargar los mismos íconos por cada una.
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
// Rellena cualquier <span data-icon="nombre"> que haya en el DOM en ese
// momento -- se llama después de armar el HTML (los íconos llegan un
// instante después, de forma asíncrona, sin bloquear el primer dibujado).
async function applyIcons() {
    const els = document.querySelectorAll("[data-icon]");
    await Promise.all(Array.from(els).map(async el => {
        el.innerHTML = await loadIcon(el.dataset.icon);
    }));
}

function escHtml(s) {
    return (s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
function debounce(fn, ms) {
    let t = null;
    return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
}
function fmtTime(sec) {
    if (!isFinite(sec) || sec < 0) return "0:00";
    const m = Math.floor(sec / 60), s = Math.floor(sec % 60);
    return `${m}:${String(s).padStart(2, "0")}`;
}
function countBandToMinMax(band) {
    switch (band) {
        case "1":    return { min: 1,    max: 1    };
        case "lt5":  return { min: null, max: 4    };
        case "lt10": return { min: null, max: 9    };
        case "lt20": return { min: null, max: 19   };
        default:     return { min: null, max: null };
    }
}

// ── Caché del último pool visto — primer pintado instantáneo ───────────
// FIX: antes esto usaba localStorage, pero seguía sintiéndose igual de
// lento en cada arranque -- localStorage en el webview de Tauri no está
// garantizado que persista igual que en un navegador normal según cómo
// esté configurado el perfil. Se guarda como archivo de verdad (mismo
// mecanismo que ya usa config.json de cada herramienta), así la
// persistencia entre reinicios no depende de eso.
//
// NUEVO (fusión con Audio Downloader): este cache vive ahora en la MISMA
// carpeta de herramienta que Audio Downloader (ya no hay una carpeta
// "ExploradorCanciones" aparte) -- pool_cache.json se migró junto con
// este archivo.
let _poolCachePath = null;
async function getPoolCachePath() {
    if (!_poolCachePath) {
        const toolsDir = await invoke("get_user_data_dir");
        _poolCachePath = `${toolsDir}/DescargarMusica/pool_cache.json`;
    }
    return _poolCachePath;
}
async function savePoolCache() {
    if (S.searchMode) return; // los resultados de una búsqueda puntual no se cachean
    try {
        const path = await getPoolCachePath();
        const json = JSON.stringify({ musicFolder: S.musicFolder, pool: S.pool.slice(0, 80) });
        const bytes = Array.from(new TextEncoder().encode(json));
        await invoke("fs_write_file", { path, data: bytes });
    } catch (e) {}
}
async function loadPoolCache() {
    try {
        const path = await getPoolCachePath();
        const exists = await invoke("fs_exists", { path });
        if (!exists) return null;
        const bytes = await invoke("fs_read_file", { path });
        const data = JSON.parse(new TextDecoder().decode(new Uint8Array(bytes)));
        if (!data || data.musicFolder !== S.musicFolder || !Array.isArray(data.pool) || !data.pool.length) return null;
        return data;
    } catch (e) { return null; }
}

// ── NUEVO: historial de "mostradas recientemente" — antes solo se evitaba
// repetir una canción DENTRO del pool actual (S.pool, que se vacía por
// completo cada vez que se hace "Actualizar"/reiniciar), así que apenas se
// reiniciaba, las mismas canciones de siempre volvían a aparecer primero.
// Ahora se guarda (en disco, como pool_cache.json) una lista corta de las
// últimas URLs mostradas -- FIFO, con tope -- y se le suma a exclude_urls
// en cada pedido de recomendaciones normales/por género. A propósito tiene
// un tope chico (no una blacklist para siempre): si fuera ilimitada,
// bibliotecas chicas se quedarían sin candidatos nuevos y volveríamos al
// bug de "no se encontraron recomendaciones" que se acaba de arreglar.
const RECENT_SHOWN_CAP = 90;
let S_recentShown = [];
let _recentShownPath = null;
async function getRecentShownPath() {
    if (!_recentShownPath) {
        const toolsDir = await invoke("get_user_data_dir");
        _recentShownPath = `${toolsDir}/DescargarMusica/explorer_recent_shown.json`;
    }
    return _recentShownPath;
}
async function loadRecentShown() {
    try {
        const path = await getRecentShownPath();
        const exists = await invoke("fs_exists", { path });
        if (!exists) return;
        const bytes = await invoke("fs_read_file", { path });
        const data = JSON.parse(new TextDecoder().decode(new Uint8Array(bytes)));
        if (data && data.musicFolder === S.musicFolder && Array.isArray(data.urls)) {
            S_recentShown = data.urls.slice(-RECENT_SHOWN_CAP);
        }
    } catch (e) { /* sin historial guardado todavía */ }
}
function saveRecentShown() {
    // Fire-and-forget -- no bloquea el pintado, y una falla aquí no importa
    // (en el peor caso se repite alguna canción, nada roto).
    getRecentShownPath().then(path => {
        const json = JSON.stringify({ musicFolder: S.musicFolder, urls: S_recentShown });
        const bytes = Array.from(new TextEncoder().encode(json));
        return invoke("fs_write_file", { path, data: bytes });
    }).catch(() => {});
}
function rememberShown(results) {
    if (!results || !results.length) return;
    for (const r of results) {
        if (!r || !r.url) continue;
        const i = S_recentShown.indexOf(r.url);
        if (i !== -1) S_recentShown.splice(i, 1);
        S_recentShown.push(r.url);
    }
    if (S_recentShown.length > RECENT_SHOWN_CAP) {
        S_recentShown = S_recentShown.slice(-RECENT_SHOWN_CAP);
    }
    saveRecentShown();
}

// ── Config compartida con Audio Downloader (carpeta + calidad) ─────────
async function loadSharedConfig() {
    try {
        const toolsDir = await invoke("get_user_data_dir");
        const path = `${toolsDir}/DescargarMusica/config.json`;
        const exists = await invoke("fs_exists", { path });
        if (exists) {
            const bytes = await invoke("fs_read_file", { path });
            const cfg = JSON.parse(new TextDecoder().decode(new Uint8Array(bytes)));
            if (cfg.music_folder && cfg.music_folder.trim()) S.musicFolder = cfg.music_folder.trim();
            if (cfg.default_quality) S.downloadQuality = String(cfg.default_quality);
        }
    } catch (e) { /* sin config guardada todavía */ }
    if (!S.musicFolder) {
        try { S.musicFolder = await invoke("dl_default_music_dir"); } catch (e) {}
    }
}

async function loadFacets() {
    try {
        const facets = await invoke("expl_get_library_facets", { musicFolder: S.musicFolder || null });
        const sel = q("ex-genre-filter");
        if (sel && facets && Array.isArray(facets.genres)) {
            facets.genres.forEach(g => {
                const opt = document.createElement("option");
                opt.value = g;
                opt.textContent = g;
                sel.appendChild(opt);
            });
        }
    } catch (e) { /* el filtro de género queda solo con "todos" */ }
}

// ── Precarga de URLs de audio — para que "reproducir" no tenga que
// esperar a yt-dlp cada vez. Se resuelve de a poco en cuanto se pinta una
// página o arranca una canción de radio. ─────────────────────────────
const _streamUrlCache = new Map(); // url de la sugerencia -> url de stream resuelta
function prefetchStreamUrls(items) {
    let i = 0, active = 0;
    const CONCURRENCY = 2;
    function next() {
        while (active < CONCURRENCY && i < items.length) {
            const s = items[i++];
            if (!s || !s.url || _streamUrlCache.has(s.url)) continue;
            active++;
            invoke("dl_get_stream_url", { url: s.url })
                .then(u => _streamUrlCache.set(s.url, u))
                .catch(() => {})
                .finally(() => { active--; next(); });
        }
    }
    next();
}
async function resolveStreamUrl(s) {
    const cached = _streamUrlCache.get(s.url);
    if (cached) return cached;
    const u = await invoke("dl_get_stream_url", { url: s.url });
    _streamUrlCache.set(s.url, u);
    return u;
}

// ── Reproducción de vista previa (modo lista) con barra de progreso ────
let _previewAudio = null;
let _previewBtn   = null;
let _previewRow   = null;
let _previewSuggestion = null; // para poder continuar la misma canción al pasar a Modo Radio (ver setMode)
let _previewStallTimer = null; // ver playPreviewFromUrl -- aviso si nunca llega a cargar

// Corte completo -- se usa al cambiar de canción/página/modo, NO al
// pausar (ver onPlayClick, que pausa/reanuda sin perder la posición).
function stopPreview() {
    clearTimeout(_previewStallTimer);
    _previewStallTimer = null;
    if (_previewAudio) { try { _previewAudio.pause(); } catch (e) {} _previewAudio.src = ""; }
    if (_previewBtn) { _previewBtn.textContent = "▶"; _previewBtn.classList.remove("playing"); _previewBtn.disabled = false; }
    if (_previewRow) {
        const seekWrap = _previewRow.querySelector(".ex-seek-wrap");
        if (seekWrap) seekWrap.style.display = "none";
    }
    _previewAudio = null;
    _previewBtn   = null;
    _previewRow   = null;
    _previewSuggestion = null;
}
function seekFromEvent(e, trackEl, audio) {
    if (!audio || !isFinite(audio.duration)) return;
    const rect = trackEl.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    audio.currentTime = ratio * audio.duration;
}
function wireSeekDrag(track, getAudio, isMine) {
    let dragging = false;
    const onMove = e => { if (dragging) seekFromEvent(e, track, getAudio()); };
    const onUp = () => {
        dragging = false;
        document.removeEventListener("mousemove", onMove);
        document.removeEventListener("mouseup", onUp);
    };
    track.addEventListener("mousedown", e => {
        if (isMine && !isMine()) return;
        dragging = true;
        seekFromEvent(e, track, getAudio());
        document.addEventListener("mousemove", onMove);
        document.addEventListener("mouseup", onUp);
    });
}

// NUEVO: feedback visual cuando la preview no se puede cargar de ninguna
// manera (ni con reintento) -- antes el botón volvía a "▶" en silencio,
// que se sentía como "el clic se canceló solo" sin ninguna explicación.
function flashPlayError(btn) {
    if (!btn) return;
    const prevTitle = btn.title;
    btn.classList.add("play-error");
    btn.title = "No se pudo cargar el audio -- prueba de nuevo";
    setTimeout(() => {
        btn.classList.remove("play-error");
        btn.title = prevTitle || "";
    }, 1600);
}

function playPreviewFromUrl(rowEl, btn, src, s, isRetry) {
    stopPreview();
    _previewBtn = btn;
    _previewRow = rowEl;
    _previewSuggestion = s || null;
    btn.textContent = "‖";
    btn.classList.add("playing");
    const seekWrap = rowEl.querySelector(".ex-seek-wrap");
    if (seekWrap) seekWrap.style.display = "flex";
    const curEl = rowEl.querySelector(".ex-seek-cur");
    const totEl = rowEl.querySelector(".ex-seek-total");
    const fillEl = rowEl.querySelector(".ex-seek-fill");
    if (curEl) curEl.textContent = "0:00";
    if (fillEl) fillEl.style.width = "0%";

    // NUEVO (bug reportado -- "intenté reproducir una preview y el programa
    // quedó congelado"): en Linux, si al sistema le falta algún plugin de
    // GStreamer (ej. "gst-plugins-good", que trae souphttpsrc -- la fuente
    // que WebKitGTK necesita para reproducir audio en red por https) el
    // <audio> puede quedarse esperando para siempre SIN disparar "error" ni
    // rechazar play() -- simplemente nunca llega a "loadedmetadata". Sin
    // ningún límite de tiempo, el botón (y a veces la ventana entera, si el
    // hilo de GStreamer bloquea al del WebView) se quedaba trabado sin
    // ninguna forma de salir. Este aviso de 8s le da una salida: si para
    // entonces no hay metadata todavía, se lo trata como error de carga
    // igual que cualquier otro (mismo flashPlayError de siempre).
    _previewStallTimer = setTimeout(() => {
        if (_previewBtn === btn) { stopPreview(); flashPlayError(btn); }
    }, 8000);

    _previewAudio = new Audio(src);
    _previewAudio.addEventListener("loadedmetadata", () => {
        clearTimeout(_previewStallTimer);
        if (totEl) totEl.textContent = fmtTime(_previewAudio.duration);
    });
    _previewAudio.addEventListener("timeupdate", () => {
        if (!_previewAudio.duration) return;
        const ratio = _previewAudio.currentTime / _previewAudio.duration;
        if (fillEl) fillEl.style.width = `${ratio * 100}%`;
        if (curEl) curEl.textContent = fmtTime(_previewAudio.currentTime);
    });
    _previewAudio.addEventListener("ended", () => { if (_previewBtn === btn) stopPreview(); });
    // NUEVO: antes un error DESPUÉS de que play() ya había arrancado (el
    // stream corta a mitad de golpe, la URL firmada vence) quedaba sin
    // manejar -- el botón se quedaba trabado en "sonando" para siempre con
    // el audio en realidad ya muerto.
    _previewAudio.addEventListener("error", () => {
        if (_previewBtn !== btn) return;
        stopPreview();
        flashPlayError(btn);
    });
    _previewAudio.play().catch(() => {
        // NUEVO: si la URL venía de la caché de stream URLs, puede haber
        // vencido (son firmadas, con expiración) -- antes esto cancelaba la
        // reproducción a la primera sin avisar (lo reportado: "a veces no
        // puede cargar la preview... el clic la cancela inmediatamente").
        // Ahora se pide una URL fresca y se reintenta UNA vez antes de
        // darse por vencido del todo.
        if (!isRetry && s && s.url) {
            _streamUrlCache.delete(s.url);
            invoke("dl_get_stream_url", { url: s.url }).then(fresh => {
                _streamUrlCache.set(s.url, fresh);
                // Solo reintentar si el usuario no pasó a otra cosa mientras
                // se pedía la URL fresca.
                if (_previewBtn === btn) playPreviewFromUrl(rowEl, btn, fresh, s, true);
            }).catch(() => { if (_previewBtn === btn) { stopPreview(); flashPlayError(btn); } });
            return;
        }
        if (_previewBtn === btn) { stopPreview(); flashPlayError(btn); }
    });
}

// FIX: clic en la que ya está sonando ahora pausa/reanuda en el mismo
// lugar en vez de cortarla del todo -- "detener" (perder la posición) ya
// no tiene sentido cuando lo que se quiere es poder seguir donde estaba.
async function onPlayClick(rowEl, btn, s) {
    if (_previewBtn === btn && _previewAudio) {
        if (_previewAudio.paused) {
            _previewAudio.play();
            btn.textContent = "‖";
            btn.classList.add("playing");
        } else {
            _previewAudio.pause();
            btn.textContent = "▶";
            btn.classList.remove("playing");
        }
        return;
    }
    stopPreview();
    const cached = _streamUrlCache.get(s.url);
    if (cached) { playPreviewFromUrl(rowEl, btn, cached, s); return; }
    btn.disabled = true;
    btn.textContent = "…";
    try {
        const streamUrl = await resolveStreamUrl(s);
        btn.disabled = false;
        playPreviewFromUrl(rowEl, btn, streamUrl, s);
    } catch (e) {
        btn.disabled = false;
        btn.textContent = "▶";
    }
}

// ── Descarga: la manda a Audio Downloader (misma card, mismo motor de
// búsqueda multi-fuente que ya usa esa herramienta -- no se limita a la
// fuente de YouTube que trajo la sugerencia) y avisa aquí con una
// notificación.
//
// NUEVO (fusión con Audio Downloader): antes esto necesitaba
// window.ensureToolMounted("DescargarMusica") para garantizar que esa
// herramienta (separada) ya hubiera corrido su render() al menos una vez.
// Ahora que las dos viven en el mismo tool.json con dos pestañas, el
// render() de la pestaña "Descargar" corre SIEMPRE junto con el de esta
// (ver ui-shell.js) -- window.AlejoDownloaderAPI ya está listo para
// cuando esta pestaña puede recibir un clic, así que ese paso de más ya
// no hace falta.
async function onDownloadClick(btn, s) {
    if (btn.disabled) return;
    btn.disabled = true;
    const idleLabel = btn.dataset.idleLabel || btn.textContent;
    btn.dataset.idleLabel = idleLabel;
    // NUEVO: spinner real en vez del "…" literal (ver .ex-btn-spinner en
    // style.css) -- btn.textContent más abajo (done/error) lo reemplaza
    // sin necesidad de limpiar nada aquí.
    btn.innerHTML = '<span class="ex-btn-spinner"></span>';
    const label = s.artist ? `${s.artist} - ${s.title}` : s.title;
    const notifId = window.AlejoNotify ? window.AlejoNotify.push(`Descargando ${label}`) : null;
    try {
        if (!window.AlejoDownloaderAPI) throw new Error("Audio Downloader no disponible");
        const ok = await window.AlejoDownloaderAPI.downloadFromExternal({
            title:         label,
            title_raw:     s.title,
            channel:       s.artist,
            url:           s.url,
            duration:      s.duration,
            thumbnail_url: s.thumbnail_url,
        });
        if (!ok) throw new Error("download failed or discarded");
        btn.textContent = "✓";
        btn.classList.add("done");
        btn.title = "Descargada — mírala en Audio Downloader";
        if (notifId && window.AlejoNotify) window.AlejoNotify.update(notifId, `Se descargó ${label}`, "success");
    } catch (e) {
        btn.disabled = false;
        btn.textContent = idleLabel;
        if (notifId && window.AlejoNotify) {
            window.AlejoNotify.update(notifId, `Falló la descarga de ${label}`, "error", () => onDownloadClick(btn, s));
        }
    }
}

// ── Filtros de texto/fuente (sobre el pool ya cargado, al instante) ────
function applyFilters(list) {
    const query = S.filters.q.trim().toLowerCase();
    return list.filter(s => {
        if (S.filters.source !== "all" && s.source !== S.filters.source) return false;
        if (query) {
            const hay = `${s.title} ${s.artist} ${s.seed_artist || ""}`.toLowerCase();
            if (!hay.includes(query)) return false;
        }
        return true;
    });
}
function currentList() { return applyFilters(S.pool); }

// ── Carga de lotes desde el backend ──────────────────────────────────
async function fetchBatch(forceRescan) {
    if (S.loading || S.exhausted) return;
    S.loading = true;
    try {
        let results;
        if (S.searchMode) {
            S.searchMode.resultCount += 20;
            results = await invoke("expl_get_recommendations", {
                musicFolder: S.musicFolder || null,
                searchArtist: S.searchMode.query,
                batchSize: S.searchMode.resultCount,
                excludeUrls: S.pool.map(s => s.url),
                excludeTitles: S.pool.map(s => s.title),
            });
        } else if (S.filters.genre) {
            // FIX: el modo género pagina distinto al browsing normal (una
            // página de Last.fm por pedido, no de a 6 en 6) -- antes esto
            // compartía S.seedOffset con el browsing normal y la cuenta no
            // daba: la mayoría de los reintentos terminaban pidiendo la
            // misma página de vuelta antes de avanzar a la siguiente.
            results = await invoke("expl_get_recommendations", {
                musicFolder: S.musicFolder || null,
                genreFilter: S.filters.genre,
                genrePage: S.genrePage,
                batchSize: 30,
                // NUEVO: además de lo ya acumulado en este pool, se excluye
                // el historial de "mostradas recientemente" (persiste entre
                // reinicios) -- ver rememberShown/S_recentShown más arriba.
                excludeUrls: S_recentShown,
                forceRescan: !!forceRescan,
            });
            S.genrePage += 1;
        } else {
            const band = countBandToMinMax(S.filters.countBand);
            results = await invoke("expl_get_recommendations", {
                musicFolder: S.musicFolder || null,
                seedOffset: S.seedOffset,
                batchSize: 30,
                minSeedCount: band.min,
                maxSeedCount: band.max,
                excludeUrls: S_recentShown,
                forceRescan: !!forceRescan,
            });
            S.seedOffset += 6;
        }
        if (!results || !results.length) {
            S._emptyStreak++;
            if (S._emptyStreak >= 6) S.exhausted = true;
        } else {
            S._emptyStreak = 0;
            S.pool.push(...results);
            if (!S.searchMode) rememberShown(results);
            savePoolCache();
        }
    } catch (e) {
        S.exhausted = true;
        if (!S.pool.length) {
            showEmptyState(typeof e === "string" ? e : "No se pudieron cargar recomendaciones.");
        }
    } finally {
        S.loading = false;
    }
}

// Asegura que haya suficientes sugerencias (después de filtrar) para
// cubrir hasta `pageIdx` — pide lotes de más en silencio si hace falta.
// FIX: esto se había bajado a 3 vueltas para que un género sin
// coincidencias fallara rápido, pero de paso le cortaba las piernas al
// browsing normal (cada vuelta puede perder bastantes candidatos por la
// validación de "es canción de verdad" + "no la tengo ya"), así que con
// pocas vueltas se iban acumulando cada vez menos recomendaciones. Ahora
// que género es su propio modo aparte en el backend (no depende de esta
// vuelta para fallar rápido), esto vuelve a tener margen para juntar una
// página completa de verdad.
async function ensurePageLoaded(pageIdx, forceFirst) {
    const need = (pageIdx + 1) * S.pageSize;
    let guard = 0;
    let first = true;
    while (!S.exhausted && currentList().length < need && guard < 6) {
        await fetchBatch(first && forceFirst);
        first = false;
        guard++;
    }
}

// ── Búsqueda directa (botón de lupa / Enter) — reemplaza el pool entero
// por resultados centrados solo en lo buscado, ver explorer.rs. ────────
async function runArtistSearch(query) {
    const text = (query || "").trim();
    if (!text) { if (S.searchMode) exitSearchMode(); return; }
    stopPreview();
    stopRadioAudio();
    S.searchMode = { query: text, resultCount: 20 };
    S.pool = [];
    S.page = 0;
    S.radioIndex = 0;
    S.exhausted = false;
    S._emptyStreak = 0;
    const btn = q("ex-search-btn");
    if (btn) { btn.disabled = true; btn.textContent = "…"; }
    showEmptyState(`Buscando "${text}"…`);
    setSubtitle("");
    updateSearchChip();
    try {
        const results = await invoke("expl_get_recommendations", {
            musicFolder: S.musicFolder || null,
            searchArtist: text,
            batchSize: S.searchMode.resultCount,
        });
        S.pool = results || [];
        renderCurrentMode();
    } catch (e) {
        showEmptyState(typeof e === "string" ? e : `No se pudo buscar "${text}"`);
        setSubtitle("");
    } finally {
        if (btn) { btn.disabled = false; btn.innerHTML = `<span class="ex-icon" data-icon="search"></span>`; applyIcons(); }
    }
}
function exitSearchMode() {
    S.searchMode = null;
    S.filters.q = "";
    const inp = q("ex-search-text");
    if (inp) inp.value = "";
    initialLoad(false);
}
function updateSearchChip() {
    const chip = q("ex-search-chip");
    if (!chip) return;
    if (S.searchMode) {
        chip.style.display = "flex";
        const t = q("ex-search-chip-text");
        if (t) t.textContent = `"${S.searchMode.query}"`;
    } else {
        chip.style.display = "none";
    }
}

// ── Render (modo lista) ─────────────────────────────────────────────
function sourceLabel(s) {
    if (s.source === "busqueda") return "🔍 de tu búsqueda";
    if (s.source === "genero")   return `🎼 género: ${escHtml(s.seed_artist)}`;
    return s.source === "biblioteca" ? "🎵 de tu biblioteca" : `✦ similar a ${escHtml(s.seed_artist)}`;
}

function rowHtml(s, i) {
    const countTag = s.seed_song_count
        ? `<span class="ex-source-tag">${s.seed_song_count} ${s.seed_song_count === 1 ? "canción tuya" : "canciones tuyas"}</span>` : "";
    const genreTag = s.seed_genre ? `<span class="ex-source-tag">${escHtml(s.seed_genre)}</span>` : "";
    return `
        <div class="ex-row" data-idx="${i}">
          <div class="ex-cover">
            ${s.thumbnail_url ? `<img src="${escHtml(s.thumbnail_url)}" alt="" loading="lazy"/>` : `<span class="ex-cover-fallback">♪</span>`}
          </div>
          <div class="ex-info">
            <div class="ex-title" title="${escHtml(s.title)}">${escHtml(s.title)}</div>
            <div class="ex-meta">
              <span class="ex-artist">${escHtml(s.artist)}</span>
              ${s.duration ? `<span class="ex-dur">${escHtml(s.duration)}</span>` : ""}
              <span class="ex-source-tag">${sourceLabel(s)}</span>
              ${genreTag}
              ${countTag}
            </div>
            <div class="ex-seek-wrap" style="display:none">
              <span class="ex-seek-time ex-seek-cur">0:00</span>
              <div class="ex-seek-track"><div class="ex-seek-fill"></div></div>
              <span class="ex-seek-time ex-seek-total">0:00</span>
            </div>
          </div>
          <div class="ex-actions">
            <button type="button" class="ex-icon-btn ex-play-btn" data-idx="${i}" title="Escuchar">▶</button>
            <button type="button" class="ex-icon-btn ex-dl-btn" data-idx="${i}" title="Descargar">⬇</button>
          </div>
        </div>`;
}

// ── Portada en grande — clic en Modo Radio, clic derecho en Modo Lista ─
function openLightbox(url) {
    if (!url) return;
    const box = q("ex-lightbox"), img = q("ex-lightbox-img");
    if (!box || !img) return;
    img.src = url;
    box.style.display = "flex";
}
function closeLightbox() {
    const box = q("ex-lightbox");
    if (box) box.style.display = "none";
}

function wireRowEvents(list, pageItems) {
    list.querySelectorAll(".ex-row").forEach((row, i) => {
        const s = pageItems[i];
        const playBtn = row.querySelector(".ex-play-btn");
        const dlBtn   = row.querySelector(".ex-dl-btn");
        const track   = row.querySelector(".ex-seek-track");
        const cover   = row.querySelector(".ex-cover");
        if (playBtn) playBtn.addEventListener("click", () => onPlayClick(row, playBtn, s));
        if (dlBtn)   dlBtn.addEventListener("click", () => onDownloadClick(dlBtn, s));
        if (track)   wireSeekDrag(track, () => _previewAudio, () => row === _previewRow);
        if (cover && s.thumbnail_url) {
            cover.title = "Clic derecho para ver en grande";
            // stopPropagation: sin esto, el clic derecho aquí TAMBIÉN
            // disparaba el menú de descartar de la fila entera (ver abajo)
            // -- ahora clic derecho en la portada es solo "ver en grande".
            cover.addEventListener("contextmenu", e => { e.preventDefault(); e.stopPropagation(); openLightbox(s.thumbnail_url); });
        }
        // NUEVO: clic derecho en cualquier otra parte de la fila -- menú
        // para descartar la sugerencia (ver openExContextMenu/discardSong).
        row.addEventListener("contextmenu", e => {
            e.preventDefault();
            openExContextMenu(e.clientX, e.clientY, s);
        });
    });
}

// ── NUEVO: descartar una sugerencia -- "ya la tengo" (blando, solo saca
// esta card de la lista actual, para cuando el filtro de "ya está en tu
// biblioteca" se le escapa una que en realidad ya tienes -- pasa seguido
// con nombres ligeramente distintos) vs "no me interesa" (duro, además
// manda la canción a una blacklist persistente en disco -- ver
// expl_blacklist_song en explorer.rs -- para que el algoritmo nunca más
// la vuelva a sugerir, ni en esta sesión ni en una futura). ─────────────
function discardSong(s, hard) {
    if (!s) return;
    const idx = S.pool.findIndex(p => p && p.url === s.url);
    if (idx !== -1) S.pool.splice(idx, 1);
    // En los dos casos se recuerda para que tampoco reaparezca enseguida
    // en un lote nuevo (para "no me interesa" el blacklist del backend ya
    // alcanza por sí solo, pero no está de más).
    rememberShown([s]);
    if (hard) {
        invoke("expl_blacklist_song", { artist: s.artist || "", title: s.title || "" }).catch(() => {});
    }
    if (S.mode === "radio") {
        if (S.radioIndex >= currentList().length) S.radioIndex = Math.max(0, currentList().length - 1);
        renderRadioTrack();
    } else {
        renderPage();
    }
}

// ── NUEVO: menú contextual chico para las 2 acciones de arriba -- se abre
// pegado al cursor, se cierra solo con un clic afuera.
function closeExContextMenu() {
    const m = document.getElementById("ex-ctxmenu");
    if (m) m.remove();
    document.removeEventListener("mousedown", onExContextMenuOutside, true);
}
function onExContextMenuOutside(e) {
    const m = document.getElementById("ex-ctxmenu");
    if (m && !m.contains(e.target)) closeExContextMenu();
}
function openExContextMenu(x, y, s) {
    closeExContextMenu();
    const menu = document.createElement("div");
    menu.id = "ex-ctxmenu";
    menu.className = "ex-ctxmenu";
    menu.style.left = `${x}px`;
    menu.style.top = `${y}px`;
    menu.innerHTML = `
        <button type="button" class="ex-ctxmenu-item" data-action="soft">
          Ya la tengo <span class="ex-ctxmenu-hint">quitar de esta lista</span>
        </button>
        <button type="button" class="ex-ctxmenu-item ex-ctxmenu-item--danger" data-action="hard">
          No me interesa <span class="ex-ctxmenu-hint">no volver a sugerirla</span>
        </button>`;
    document.body.appendChild(menu);
    menu.querySelector('[data-action="soft"]').onclick = () => { discardSong(s, false); closeExContextMenu(); };
    menu.querySelector('[data-action="hard"]').onclick = () => { discardSong(s, true); closeExContextMenu(); };
    // No dejar que el menú se salga de la ventana en un borde.
    requestAnimationFrame(() => {
        const rect = menu.getBoundingClientRect();
        if (rect.right > window.innerWidth) menu.style.left = `${Math.max(4, window.innerWidth - rect.width - 8)}px`;
        if (rect.bottom > window.innerHeight) menu.style.top = `${Math.max(4, window.innerHeight - rect.height - 8)}px`;
    });
    // setTimeout(0): evita que el mismo clic derecho que abrió esto (que
    // también dispara un "mousedown" en algunos navegadores) lo cierre de
    // inmediato.
    setTimeout(() => document.addEventListener("mousedown", onExContextMenuOutside, true), 0);
}

function updatePager(filteredTotal) {
    const prev = q("ex-prev-btn"), next = q("ex-next-btn"), label = q("ex-page-label");
    if (prev) prev.disabled = S.page === 0;
    const hasMoreLoaded = (S.page + 1) * S.pageSize < filteredTotal;
    if (next) next.disabled = !hasMoreLoaded && S.exhausted;
    if (label) label.textContent = filteredTotal ? `Página ${S.page + 1}` : "";
}
function setSubtitle(text) {
    const el = q("ex-subtitle");
    if (el) el.textContent = text;
}
function showEmptyState(msg) {
    const list = q("ex-list");
    const empty = q("ex-empty");
    if (list) list.style.display = "none";
    if (empty) { empty.style.display = "flex"; empty.textContent = msg; }
    updatePager(0);
}

function renderPage() {
    const list = q("ex-list");
    const empty = q("ex-empty");
    if (!list || !empty) return;
    const filtered = currentList();
    const start = S.page * S.pageSize;
    const pageItems = filtered.slice(start, start + S.pageSize);

    if (!pageItems.length) {
        showEmptyState(S.pool.length
            ? "Ninguna coincide con el filtro actual."
            : "No se encontraron recomendaciones nuevas por ahora. Descarga más música primero, o prueba de nuevo más tarde.");
        setSubtitle("");
        return;
    }

    empty.style.display = "none";
    list.style.display = "flex";
    list.innerHTML = pageItems.map((s, i) => rowHtml(s, i)).join("");
    wireRowEvents(list, pageItems);
    S._pageItems = pageItems;
    updatePager(filtered.length);
    setSubtitle(`${filtered.length}${filtered.length !== S.pool.length ? ` de ${S.pool.length}` : ""} recomendaciones`);
    prefetchStreamUrls(pageItems);
}

async function goNext() {
    const nextPage = S.page + 1;
    await ensurePageLoaded(nextPage);
    if (currentList().length <= nextPage * S.pageSize) return; // no había nada más, no avanza
    S.page = nextPage;
    stopPreview();
    renderPage();
    ensurePageLoaded(S.page + 1).then(savePoolCache);
}
function goPrev() {
    if (S.page === 0) return;
    S.page -= 1;
    stopPreview();
    renderPage();
}

// FIX: si el pool ya se había dado por "agotado" bajo un filtro distinto
// (p. ej. mirando solo "similares"), cambiar a otra fuente -- incluso
// volver a "todas las fuentes" -- se quedaba pegado en 0 resultados para
// siempre, porque nunca se volvía a intentar pedir más. Un cambio de
// filtro reabre la posibilidad de que sí haya más para traer.
async function onSoftFiltersChanged() {
    S.page = 0;
    S.exhausted = false;
    S._emptyStreak = 0;
    stopPreview();
    await ensurePageLoaded(0);
    renderPage();
    ensurePageLoaded(1);
}
// `forceRescan`: solo se manda en true desde el filtro de "cantidad de
// canciones por artista" (depende directo de la biblioteca escaneada, así
// que tiene que reflejar el estado actual). El de género NO fuerza nada
// -- va a Last.fm, no a tu biblioteca, y forzar el rescan ahí solo volvía
// a hacer lenta la vuelta a "todos los géneros" sin ninguna ganancia real.
async function onHardFiltersChanged(forceRescan) {
    S.searchMode = null;
    updateSearchChip();
    stopPreview();
    S.pool = [];
    S.seedOffset = randomSeedOffset();
    S.genrePage = 1;
    S.exhausted = false;
    S._emptyStreak = 0;
    S.page = 0;
    showEmptyState("Buscando recomendaciones…");
    setSubtitle("");
    await ensurePageLoaded(0, !!forceRescan);
    renderPage();
    ensurePageLoaded(1).then(savePoolCache);
}

// ── Modo Radio: reproductor grande, una canción a la vez, avanza solo ──
let _radioAudio = null;
function stopRadioAudio() {
    if (_radioAudio) { try { _radioAudio.pause(); } catch (e) {} _radioAudio.src = ""; }
    _radioAudio = null;
}
async function ensureRadioBuffer() {
    if (S.radioIndex + 3 >= currentList().length) {
        await ensurePageLoaded(Math.ceil((S.radioIndex + 3) / S.pageSize));
    }
}
function radioNext() {
    const list = currentList();
    if (S.radioIndex + 1 < list.length) {
        S.radioIndex++;
        renderRadioTrack();
    } else {
        ensureRadioBuffer().then(() => {
            const list2 = currentList();
            if (S.radioIndex + 1 < list2.length) { S.radioIndex++; renderRadioTrack(); }
        });
    }
}
function radioPrev() {
    if (S.radioIndex > 0) { S.radioIndex--; renderRadioTrack(); }
}
function radioTogglePlayPause() {
    if (!_radioAudio) return;
    const btn = q("ex-radio-playpause");
    if (_radioAudio.paused) { _radioAudio.play(); if (btn) btn.textContent = "‖"; }
    else { _radioAudio.pause(); if (btn) btn.textContent = "▶"; }
}

// `startAt` (segundos): al pasar de Modo Lista a Modo Radio con algo
// sonando, retoma esa misma canción desde donde iba en vez de arrancarla
// de cero (ver setMode).
async function renderRadioTrack(startAt) {
    const root = q("ex-radio");
    if (!root) return;
    const list = currentList();
    if (!list.length) {
        root.classList.add("ex-radio--empty");
        q("ex-radio-title").textContent = S.loading ? "Buscando canciones…" : "Sin recomendaciones todavía";
        q("ex-radio-artist").textContent = "";
        return;
    }
    root.classList.remove("ex-radio--empty");
    S.radioIndex = Math.max(0, Math.min(S.radioIndex, list.length - 1));
    const s = list[S.radioIndex];

    q("ex-radio-title").textContent = s.title;
    q("ex-radio-artist").textContent = s.artist;
    q("ex-radio-tag").textContent = sourceLabel(s);
    const img = q("ex-radio-cover-img"), fb = q("ex-radio-cover-fallback");
    if (s.thumbnail_url) { img.src = s.thumbnail_url; img.style.display = "block"; if (fb) fb.style.display = "none"; }
    else { img.style.display = "none"; if (fb) fb.style.display = "flex"; }

    const dlBtn = q("ex-radio-dl");
    if (dlBtn) { dlBtn.disabled = false; dlBtn.textContent = "⬇ Descargar esta canción"; dlBtn.classList.remove("done"); dlBtn.dataset.idleLabel = "⬇ Descargar esta canción"; }

    stopRadioAudio();
    const cur = q("ex-radio-cur"), tot = q("ex-radio-total"), fill = q("ex-radio-fill");
    if (cur) cur.textContent = "0:00";
    if (tot) tot.textContent = "0:00";
    if (fill) fill.style.width = "0%";
    const playBtn = q("ex-radio-playpause");
    if (playBtn) { playBtn.textContent = "…"; playBtn.disabled = true; }

    let streamUrl;
    try { streamUrl = await resolveStreamUrl(s); }
    catch (e) {
        // FIX: antes esto solo reactivaba el botón y se quedaba mudo ahí
        // -- en un reproductor tipo radio eso se siente como que se
        // colgó. Si no se puede reproducir esta, se salta sola a la
        // siguiente en vez de dejar todo en silencio.
        if (S.mode !== "radio" || currentList()[S.radioIndex] !== s) return;
        const titleEl = q("ex-radio-title");
        if (titleEl) titleEl.textContent = "No se pudo reproducir, pasando a la siguiente…";
        if (playBtn) { playBtn.disabled = false; playBtn.textContent = "▶"; }
        setTimeout(() => { if (S.mode === "radio" && currentList()[S.radioIndex] === s) radioNext(); }, 900);
        return;
    }

    // El usuario pudo haber cambiado de canción/modo mientras esto cargaba.
    if (S.mode !== "radio" || currentList()[S.radioIndex] !== s) return;

    _radioAudio = new Audio(streamUrl);
    _radioAudio.addEventListener("loadedmetadata", () => {
        if (tot) tot.textContent = fmtTime(_radioAudio.duration);
        if (startAt) { _radioAudio.currentTime = startAt; startAt = 0; }
    });
    _radioAudio.addEventListener("timeupdate", () => {
        if (!_radioAudio.duration) return;
        const ratio = _radioAudio.currentTime / _radioAudio.duration;
        if (fill) fill.style.width = `${ratio * 100}%`;
        if (cur) cur.textContent = fmtTime(_radioAudio.currentTime);
    });
    _radioAudio.addEventListener("ended", () => radioNext());
    // NUEVO: un error DESPUÉS de que play() ya había arrancado (stream que
    // corta a mitad, URL firmada que vence) antes se quedaba sin manejar --
    // la radio se quedaba muda en esa canción para siempre, sin saltar.
    _radioAudio.addEventListener("error", () => {
        if (S.mode !== "radio" || currentList()[S.radioIndex] !== s) return;
        const titleEl = q("ex-radio-title");
        if (titleEl) titleEl.textContent = "El audio se cortó, pasando a la siguiente…";
        setTimeout(() => { if (S.mode === "radio" && currentList()[S.radioIndex] === s) radioNext(); }, 900);
    });
    _radioAudio.play()
        .then(() => { if (playBtn) { playBtn.disabled = false; playBtn.textContent = "‖"; } })
        .catch(() => {
            // NUEVO: antes esto solo reactivaba el botón y se quedaba mudo
            // ahí -- mismo problema que el catch de resolveStreamUrl más
            // arriba, se salta sola a la siguiente en vez de dejar todo en
            // silencio sin avisar.
            if (playBtn) { playBtn.disabled = false; playBtn.textContent = "▶"; }
            if (S.mode === "radio" && currentList()[S.radioIndex] === s) {
                const titleEl = q("ex-radio-title");
                if (titleEl) titleEl.textContent = "No se pudo reproducir, pasando a la siguiente…";
                setTimeout(() => { if (S.mode === "radio" && currentList()[S.radioIndex] === s) radioNext(); }, 900);
            }
        });

    const nextTrack = list[S.radioIndex + 1];
    if (nextTrack && !_streamUrlCache.has(nextTrack.url)) {
        invoke("dl_get_stream_url", { url: nextTrack.url }).then(u => _streamUrlCache.set(nextTrack.url, u)).catch(() => {});
    }
    ensureRadioBuffer();
}

// ── Cambio entre Modo Lista / Modo Radio ────────────────────────────
function renderCurrentMode() {
    if (S.mode === "radio") renderRadioTrack();
    else renderPage();
}
function setMode(newMode) {
    if (S.mode === newMode) return;

    // NUEVO: si en Modo Lista había algo sonando, pasar a Modo Radio
    // retoma esa misma canción en el mismo punto en vez de cortarla --
    // esto tiene que capturarse ANTES de frenar el audio.
    let carrySuggestion = null, carryTime = 0;
    if (newMode === "radio" && S.mode === "list" && _previewAudio && _previewSuggestion) {
        carrySuggestion = _previewSuggestion;
        carryTime = _previewAudio.currentTime || 0;
    }

    // FIX: antes solo se frenaba el audio del modo que se estaba dejando
    // en una de las dos direcciones (list->radio no frenaba la vista
    // previa de la lista), así que podían sonar dos canciones a la vez.
    // Frenar los dos siempre, sin importar hacia dónde se cambia, es lo
    // único que garantiza que nunca queden sonando juntas.
    stopPreview();
    stopRadioAudio();
    S.mode = newMode;

    const body = q("ex-body"), pager = q("ex-pager"), radio = q("ex-radio"), btn = q("ex-mode-btn");
    if (body)  body.style.display  = newMode === "list"  ? "flex" : "none";
    if (pager) pager.style.display = newMode === "list"  ? "flex" : "none";
    if (radio) radio.style.display = newMode === "radio" ? "flex" : "none";
    if (btn) {
        const nextIcon = newMode === "radio" ? "queue_music" : "radio";
        const nextLabel = newMode === "radio" ? "Modo Lista" : "Modo Radio";
        btn.innerHTML = `<span class="ex-icon" data-icon="${nextIcon}"></span> ${nextLabel}`;
        btn.classList.toggle("active", newMode === "radio");
        applyIcons();
    }

    if (carrySuggestion) {
        const idx = currentList().findIndex(x => x.url === carrySuggestion.url);
        if (idx >= 0) S.radioIndex = idx;
        renderRadioTrack(carryTime);
    } else {
        renderCurrentMode();
    }
}

// `force` (true solo al pulsar "Actualizar") le pide al backend que
// ignore su caché de la carpeta de música y vuelva a escanear los tags de
// verdad. Si hay algo en pool_cache.json de la última vez, se pinta apenas
// arranca (instantáneo) mientras se pide una tanda fresca de fondo.
async function initialLoad(force) {
    stopPreview();
    stopRadioAudio();
    S.searchMode = null;
    S.seedOffset = randomSeedOffset();
    S.genrePage = 1;
    S.exhausted = false;
    S._emptyStreak = 0;
    S.page = 0;
    S.radioIndex = 0;
    updateSearchChip();

    S.pool = [];
    let paintedFromCache = false;
    if (!force) {
        const cached = await loadPoolCache();
        if (cached) {
            S.pool = cached.pool;
            paintedFromCache = true;
            renderCurrentMode();
        }
    }
    if (!paintedFromCache && S.mode === "list") {
        showEmptyState("Buscando recomendaciones a partir de tu carpeta de música…");
        setSubtitle("");
    }

    await ensurePageLoaded(0, force);
    renderCurrentMode();
    savePoolCache();
    ensurePageLoaded(1).then(savePoolCache);
}

// ── Renderer ─────────────────────────────────────────────────────────
registerRenderer("explorer", {

    render(tool, area) {
        S.tool = tool;
        stopPreview();
        stopRadioAudio();
        toolOutput.style.display = "none";
        area.style.cssText = "padding:0;border:none;flex:1;display:flex;flex-direction:column;min-height:0;overflow:hidden;";

        area.innerHTML = `
<div class="ex-root">
  <div class="ex-header">
    <div class="ex-toolbar">
      <div class="ex-search-wrap">
        <input type="text" class="ex-search-input" id="ex-search-text" placeholder="Buscar artista o canción…" autocomplete="off" spellcheck="false"/>
        <button type="button" class="ex-search-btn" id="ex-search-btn" title="Buscar"><span class="ex-icon" data-icon="search"></span></button>
      </div>
      <button type="button" class="ex-mode-btn" id="ex-mode-btn"><span class="ex-icon" data-icon="radio"></span> Modo Radio</button>
      <button type="button" class="ex-refresh-btn" id="ex-refresh-btn" title="Actualizar"><span class="ex-icon" data-icon="refresh"></span></button>
    </div>
    <div class="ex-filters-bar">
      <select class="ex-select" id="ex-source-filter" title="Fuente">
        <option value="all">Todas las fuentes</option>
        <option value="biblioteca">De tu biblioteca</option>
        <option value="similar">Similares</option>
      </select>
      <select class="ex-select" id="ex-genre-filter" title="Género">
        <option value="">Todos los géneros</option>
      </select>
      <select class="ex-select" id="ex-count-filter" title="Más canciones de artistas de los que tienes poco">
        <option value="any">Cualquier cantidad</option>
        <option value="1">Artistas con 1 sola canción</option>
        <option value="lt5">Artistas con menos de 5</option>
        <option value="lt10">Artistas con menos de 10</option>
        <option value="lt20">Artistas con menos de 20</option>
      </select>
      <span class="ex-subtitle" id="ex-subtitle"></span>
    </div>
    <div class="ex-search-chip" id="ex-search-chip" style="display:none">
      <span>Buscando: <strong id="ex-search-chip-text"></strong></span>
      <button type="button" id="ex-search-chip-close" title="Volver a recomendaciones">✕</button>
    </div>
  </div>

  <div class="ex-body" id="ex-body">
    <div class="ex-empty" id="ex-empty">Buscando recomendaciones a partir de tu carpeta de música…</div>
    <div class="ex-list" id="ex-list" style="display:none"></div>
  </div>
  <div class="ex-pager" id="ex-pager">
    <button type="button" class="ex-pager-btn" id="ex-prev-btn" disabled>‹ Anterior</button>
    <span class="ex-page-label" id="ex-page-label"></span>
    <button type="button" class="ex-pager-btn" id="ex-next-btn" disabled>Siguiente ›</button>
  </div>

  <div class="ex-radio" id="ex-radio" style="display:none">
    <!-- NUEVO: descartar canción -- ver discardSong(). En modo radio, a
         diferencia de lista (menú contextual), son botones fijos a la
         derecha porque aquí no hay "fila" sobre la que hacer clic derecho. -->
    <div class="ex-radio-discard-rail">
      <button type="button" class="ex-radio-discard-btn" id="ex-radio-discard-soft" title="Ya la tengo — quitar de esta lista">✓</button>
      <button type="button" class="ex-radio-discard-btn ex-radio-discard-btn--danger" id="ex-radio-discard-hard" title="No me interesa — no volver a sugerirla">✕</button>
    </div>
    <div class="ex-radio-cover" id="ex-radio-cover" title="Clic para ver en grande">
      <img id="ex-radio-cover-img" alt="" style="display:none"/>
      <span class="ex-radio-cover-fallback" id="ex-radio-cover-fallback">♪</span>
    </div>
    <div class="ex-radio-title" id="ex-radio-title">—</div>
    <div class="ex-radio-artist" id="ex-radio-artist">—</div>
    <div class="ex-radio-tag" id="ex-radio-tag"></div>
    <div class="ex-radio-seek">
      <span class="ex-seek-time" id="ex-radio-cur">0:00</span>
      <div class="ex-seek-track" id="ex-radio-track"><div class="ex-seek-fill" id="ex-radio-fill"></div></div>
      <span class="ex-seek-time" id="ex-radio-total">0:00</span>
    </div>
    <div class="ex-radio-controls">
      <button type="button" class="ex-radio-btn ex-radio-btn--sec" id="ex-radio-prev" title="Anterior">⏮</button>
      <button type="button" class="ex-radio-btn ex-radio-btn--main" id="ex-radio-playpause" title="Pausar / Reproducir">▶</button>
      <button type="button" class="ex-radio-btn ex-radio-btn--sec" id="ex-radio-next" title="Siguiente">⏭</button>
    </div>
    <button type="button" class="ex-radio-dl-btn" id="ex-radio-dl" data-idle-label="⬇ Descargar esta canción">⬇ Descargar esta canción</button>
  </div>

  <div class="ex-lightbox" id="ex-lightbox" style="display:none">
    <img id="ex-lightbox-img" alt=""/>
  </div>
</div>`;

        applyIcons();

        q("ex-refresh-btn").addEventListener("click", () => initialLoad(true));
        q("ex-prev-btn").addEventListener("click", goPrev);
        q("ex-next-btn").addEventListener("click", goNext);
        q("ex-mode-btn").addEventListener("click", () => setMode(S.mode === "radio" ? "list" : "radio"));
        q("ex-search-btn").addEventListener("click", () => runArtistSearch(q("ex-search-text").value));
        q("ex-search-text").addEventListener("keydown", e => {
            if (e.key === "Enter") { e.preventDefault(); runArtistSearch(e.target.value); }
        });
        q("ex-search-text").addEventListener("input", debounce(e => {
            if (S.searchMode) return; // mientras se está en modo búsqueda, el texto solo dispara con Enter/lupa
            S.filters.q = e.target.value || "";
            onSoftFiltersChanged();
        }, 300));
        q("ex-search-chip-close").addEventListener("click", exitSearchMode);
        q("ex-source-filter").addEventListener("change", e => {
            S.filters.source = e.target.value || "all";
            onSoftFiltersChanged();
        });
        q("ex-genre-filter").addEventListener("change", e => {
            S.filters.genre = e.target.value || "";
            // El modo género es su propio camino en el backend -- todo lo
            // que devuelve viene con source:"genero", así que si el
            // filtro de fuente hubiera quedado en "biblioteca"/"similares"
            // de una sesión anterior, todo se filtraría a 0 resultados.
            if (S.filters.genre) {
                S.filters.source = "all";
                const sel = q("ex-source-filter");
                if (sel) sel.value = "all";
            }
            onHardFiltersChanged(false);
        });
        q("ex-count-filter").addEventListener("change", e => {
            S.filters.countBand = e.target.value || "any";
            onHardFiltersChanged(true);
        });
        q("ex-radio-prev").addEventListener("click", radioPrev);
        q("ex-radio-next").addEventListener("click", radioNext);
        q("ex-radio-playpause").addEventListener("click", radioTogglePlayPause);
        q("ex-radio-dl").addEventListener("click", () => {
            const s = currentList()[S.radioIndex];
            if (s) onDownloadClick(q("ex-radio-dl"), s);
        });
        q("ex-radio-discard-soft").addEventListener("click", () => {
            const s = currentList()[S.radioIndex];
            if (s) discardSong(s, false);
        });
        q("ex-radio-discard-hard").addEventListener("click", () => {
            const s = currentList()[S.radioIndex];
            if (s) discardSong(s, true);
        });
        wireSeekDrag(q("ex-radio-track"), () => _radioAudio, () => true);
        q("ex-radio-cover").addEventListener("click", () => {
            const img = q("ex-radio-cover-img");
            if (img && img.style.display !== "none" && img.src) openLightbox(img.src);
        });
        q("ex-lightbox").addEventListener("click", closeLightbox);

        loadSharedConfig().then(() => {
            loadFacets();
            loadRecentShown().then(() => initialLoad(false));
        });
    },

    onOutput() {},
    onDone()   {},
});

})();
