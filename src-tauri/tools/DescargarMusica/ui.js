// ui.js: Audio Downloader v4 (motor Rust, sin proceso Python persistente)
// Lee tools/DescargarMusica/config.json (editable desde Settings >
// Audio Downloader) para la carpeta de descarga y la calidad predeterminada.
// Si el archivo no existe o algún campo falta, cae a los valores de siempre
// (carpeta Downloads del usuario, 320kbps): no rompe nada si el usuario
// nunca abrió Settings.
(function () {

const { listen } = window.__TAURI__.event;

const S = {
    tool:            null,
    fetching:        false,
    downloading:     false,
    isPlaylist:      false,
    tracks:          [],
    selected:        new Set(),
    playlistTitle:   "",
    platform:        "",
    quality:         "320",
    format:          "mp3",   // mp3 | m4a | opus | mp4
    url:             "",
    singles:         [],
    _plIdxToSingle:  null,  // mapeo idx_playlist → idx_singles durante descarga de playlist
    customFolder:    "",    // carpeta de descarga elegida (vacío = Downloads)
    recentFolder:    "",    // última carpeta propia, para volver a ella desde el menú de destino
    systemFolder:    "",    // carpeta Downloads del sistema
    directDownload:  false, // true = las descargas caen directo en la carpeta de música
    musicFolder:     "",    // carpeta de música desde Settings (vacío = Música del usuario)
    // La preferencia de búsqueda inteligente se conserva entre sesiones.
    smartSearch:     localStorage.getItem("alejo-dl-smart-search") !== "off",
};

const q  = id  => document.getElementById(id);
const convertFileSrc = p => window.__TAURI__.core.convertFileSrc(p);

// ¿Está visible la pestaña «Descargar»? Si lo está, no hace falta avisar.
function isOnDescargarTab() {
    if (typeof ctx === "undefined" || !ctx || !ctx.activeTool || ctx.activeTool.id !== "DescargarMusica") return false;
    return (window._mhActiveSubtab || "downloader") === "downloader";
}

// ── Configuración ──
async function loadDownloaderConfig() {
    try {
        const toolsDir = await invoke("get_user_data_dir");
        const path = `${toolsDir}/${S.tool.id}/config.json`;
        const exists = await invoke("fs_exists", { path });
        if (exists) {
            const bytes = await invoke("fs_read_file", { path });
            const text = new TextDecoder().decode(new Uint8Array(bytes));
            const cfg = JSON.parse(text);
            // Una ruta con forma de Windows en otro sistema se trata como vacía.
            const looksLikeWindowsPath = (v) => /^[a-zA-Z]:[\\/]/.test(v);
            const isWindows = navigator.platform && /win/i.test(navigator.platform);
            S.customFolder = "";
            if (cfg.download_folder && cfg.download_folder.trim() && (isWindows || !looksLikeWindowsPath(cfg.download_folder.trim()))) {
                S.customFolder = cfg.download_folder.trim();
            }
            if (cfg.music_folder && cfg.music_folder.trim() && (isWindows || !looksLikeWindowsPath(cfg.music_folder.trim()))) {
                S.musicFolder = cfg.music_folder.trim();
            }
            if (cfg.recent_folder && (isWindows || !looksLikeWindowsPath(cfg.recent_folder))) {
                S.recentFolder = cfg.recent_folder;
            }
            S.directDownload = !!cfg.direct_download;
            if (cfg.default_quality) {
                S.quality = String(cfg.default_quality);
            }
        }
    } catch (e) {
        // Sin config guardada todavía, o error de lectura: se usan los
        // valores por defecto ya inicializados en S.
        console.warn("DescargarMusica: no se pudo cargar config.json:", e);
    }
    // Sin carpeta configurada se usa la carpeta Música del usuario.
    if (!S.musicFolder) {
        try { S.musicFolder = await invoke("dl_default_music_dir"); }
        catch (e) { /* sin carpeta Música accesible: se omite la detección */ }
    }
    try { S.systemFolder = await invoke("dl_default_downloads_dir"); }
    catch (e) { /* sin dato: el menú de destino omite la ruta */ }
    publishFolderContext();
}

// Carpeta donde se guarda realmente: en modo directo es la de música.
function downloadTarget() {
    return S.directDownload ? (S.musicFolder || S.customFolder) : S.customFolder;
}

const folderName = (path) => path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || path;

// Menú del widget de la barra inferior: elegir dónde caen las descargas.
function destinationMenu() {
    const custom = S.customFolder || S.recentFolder;
    const items = [
        { label: "Música", detail: S.musicFolder, active: S.directDownload, run: () => setDestination({ direct: true }) },
        { label: "Descargas", detail: S.systemFolder, active: !S.directDownload && !S.customFolder, run: () => setDestination({ folder: "" }) },
    ];
    if (custom && custom !== S.systemFolder) {
        items.push({ label: folderName(custom), detail: custom, active: !S.directDownload && S.customFolder === custom, run: () => setDestination({ folder: custom }) });
    }
    items.push({
        label: "Elegir otra carpeta…", icon: "plus",
        run: async () => {
            const picked = await invoke("pick_paths", { folder: true, multiple: false, mode: "folder" }).catch(() => null);
            if (picked && picked.length) setDestination({ folder: picked[0] });
        },
    });
    items.push({
        label: "Abrir la carpeta actual", icon: "external",
        run: () => invoke("open_url", { url: downloadTarget() || S.systemFolder }).catch((e) => window.AtelierNotify?.push(`No se pudo abrir la carpeta: ${e}`)),
    });
    return { title: "Destino de las descargas", items };
}

async function setDestination({ direct = false, folder }) {
    S.directDownload = direct;
    if (folder !== undefined) {
        S.customFolder = folder;
        if (folder) S.recentFolder = folder;
    }
    publishFolderContext();
    try {
        const dir = `${await invoke("get_user_data_dir")}/DescargarMusica`;
        const path = `${dir}/config.json`;
        let cfg = {};
        if (await invoke("fs_exists", { path })) {
            try { cfg = JSON.parse(new TextDecoder().decode(new Uint8Array(await invoke("fs_read_file", { path })))); } catch (e) {}
        } else await invoke("fs_mkdir", { path: dir });
        Object.assign(cfg, { direct_download: S.directDownload, download_folder: S.customFolder, recent_folder: S.recentFolder });
        await invoke("fs_write_file", { path, data: Array.from(new TextEncoder().encode(JSON.stringify(cfg, null, 2))) });
    } catch (e) {
        window.AtelierNotify?.push(`El destino cambió, pero no se pudo guardar: ${e}`);
    }
}

// Widget de contexto de la barra inferior: carpeta de destino y espacio libre
// en el disco que la contiene.
async function publishFolderContext() {
    const api = window.AtelierStatus;
    const folder = (downloadTarget() || S.systemFolder || "").trim();
    if (!api || !folder) return;
    const label = `Destino: ${folderName(folder)}`;
    api.setContext("DescargarMusica", label, destinationMenu);
    try {
        const snap = await invoke("sys_snapshot");
        const norm = (v) => v.replace(/\\/g, "/");
        const f = norm(folder);
        let best = null;
        for (const d of snap.disks || []) {
            const m = norm(d.mount);
            if ((f === m || f.startsWith(m.endsWith("/") ? m : m + "/")) && (!best || m.length > norm(best.mount).length)) best = d;
        }
        // Si mientras tanto se eligió otro destino, esta lectura ya no vale.
        if (best && folder === (downloadTarget() || S.systemFolder || "").trim()) {
            const free = Math.max(0, best.total_gb - best.used_gb);
            api.setContext("DescargarMusica", `${label} · ${free >= 100 ? free.toFixed(0) : free.toFixed(1)} GB libres`, destinationMenu);
        }
    } catch { /* sin datos de disco: queda solo el nombre */ }
}

// ── Reproducción de vista previa (candidatos del buscador Y canciones ya
// descargadas): un solo <audio> compartido; el botón que lo disparó
// pasa a mostrar "‖" mientras suena. Clic en el mismo botón pausa/reanuda
// en el mismo lugar (no reinicia) -- "detener" no tenía sentido cuando lo
// que se quiere es poder seguir donde estaba.
//
// Cuando la reproducción es de una canción ya descargada (card con
// idx real, no del desplegable de búsqueda), la misma barra de progreso
// de la descarga se reutiliza como barra de reproducción -- clic o
// arrastre para buscar, el relleno sigue el avance real del audio.
let _previewAudio    = null;
let _previewBtn      = null;
let _previewTrackEl  = null;
let _previewFillEl   = null;
let _previewStallTimer = null; // ver playPreviewFromUrl -- aviso si nunca llega a cargar
// Se libera al detener la reproducción.
let _previewBlobUrl = null;

function stopPreview() {
    clearTimeout(_previewStallTimer);
    _previewStallTimer = null;
    if (_previewAudio) { try { _previewAudio.pause(); } catch (e) {} _previewAudio.src = ""; }
    if (_previewBlobUrl) { try { URL.revokeObjectURL(_previewBlobUrl); } catch (e) {} _previewBlobUrl = null; }
    if (_previewBtn) { _previewBtn.innerHTML = ICN("play"); _previewBtn.classList.remove("playing"); _previewBtn.disabled = false; }
    if (_previewTrackEl) { _previewTrackEl.classList.remove("active", "yd-progress-track--seek"); _previewTrackEl.onmousedown = null; }
    if (_previewFillEl) { _previewFillEl.style.width = "0%"; }
    _previewAudio   = null;
    _previewBtn     = null;
    _previewTrackEl = null;
    _previewFillEl  = null;
}
// Al eliminar/mover una card, si la canción que sonaba era
// justamente la de esa card, hay que cortar la reproducción -- si no, el
// audio seguía sonando (y la barra seguía viva) sobre una card que ya no
// está en la lista.
function stopPreviewIfCard(idx) {
    if (_previewBtn && _previewBtn === q(`yd-play-${idx}`)) stopPreview();
}
function flashPlayError(btn) {
    if (!btn) return;
    const prevTitle = btn.title;
    btn.classList.add("yd-play-error");
    btn.title = "No se pudo cargar el audio -- prueba de nuevo";
    setTimeout(() => {
        btn.classList.remove("yd-play-error");
        btn.title = prevTitle || "";
    }, 1600);
}

// `retryInfo`: { url, isRetry } opcional -- solo tiene sentido para
// candidatos remotos (desplegable de sugerencias), no para archivos ya
// descargados en disco (ahí una falla de carga no es "la URL venció", así
// que no hay nada que reintentar con una URL fresca).
function playPreviewFromUrl(btn, src, seekTarget, retryInfo) {
    stopPreview();
    _previewBtn = btn;
    btn.innerHTML = ICN("pause");
    btn.classList.add("playing");
    _previewAudio = new Audio(src);

    // Sin los plugins de GStreamer el <audio> puede quedarse cargando: a los 8 s
    // se trata como error.
    _previewStallTimer = setTimeout(() => {
        if (_previewBtn === btn) { stopPreview(); flashPlayError(btn); }
    }, 8000);
    _previewAudio.addEventListener("canplay", () => clearTimeout(_previewStallTimer), { once: true });

    if (seekTarget != null) {
        if (typeof seekTarget === "number") {
            _previewTrackEl = q(`yd-progress-track-${seekTarget}`);
            _previewFillEl  = q(`yd-progress-${seekTarget}`);
        } else {
            _previewTrackEl = seekTarget.track || null;
            _previewFillEl  = seekTarget.fill || null;
        }
        const track = _previewTrackEl;
        const fill  = _previewFillEl;
        if (track) {
            track.classList.add("active", "yd-progress-track--seek");
            track.onmousedown = e => {
                if (!_previewAudio || !isFinite(_previewAudio.duration)) return;
                const seekTo = evt => {
                    const rect = track.getBoundingClientRect();
                    const ratio = Math.max(0, Math.min(1, (evt.clientX - rect.left) / rect.width));
                    _previewAudio.currentTime = ratio * _previewAudio.duration;
                };
                seekTo(e);
                const onMove = mv => seekTo(mv);
                const onUp = () => { document.removeEventListener("mousemove", onMove); document.removeEventListener("mouseup", onUp); };
                document.addEventListener("mousemove", onMove);
                document.addEventListener("mouseup", onUp);
            };
        }
        _previewAudio.addEventListener("timeupdate", () => {
            if (!_previewAudio.duration || !fill) return;
            fill.style.width = `${(_previewAudio.currentTime / _previewAudio.duration) * 100}%`;
        });
    }

    _previewAudio.addEventListener("ended", () => { if (_previewBtn === btn) stopPreview(); });
    _previewAudio.addEventListener("error", () => {
        if (_previewBtn !== btn) return;
        stopPreview();
        flashPlayError(btn);
    });
    _previewAudio.play().catch(() => {
        // La URL puede haber vencido: se pide una nueva y se reintenta una vez.
        if (retryInfo && !retryInfo.isRetry && retryInfo.url) {
            _streamUrlCache.delete(retryInfo.url);
            invoke("dl_get_stream_url", { url: retryInfo.url }).then(fresh => {
                _streamUrlCache.set(retryInfo.url, fresh);
                if (_previewBtn === btn) playPreviewFromUrl(btn, fresh, seekTarget, { url: retryInfo.url, isRetry: true });
            }).catch(() => { if (_previewBtn === btn) { stopPreview(); flashPlayError(btn); } });
            return;
        }
        if (_previewBtn === btn) { stopPreview(); flashPlayError(btn); }
    });
}
function togglePauseResume(btn) {
    if (_previewAudio.paused) { _previewAudio.play(); btn.innerHTML = ICN("pause"); btn.classList.add("playing"); }
    else { _previewAudio.pause(); btn.innerHTML = ICN("play"); btn.classList.remove("playing"); }
}

// Resolver la URL de stream real (dl_get_stream_url) es lo que más
// tarda de "escuchar un candidato" -- yt-dlp tiene que extraer la página
// entera, no solo un listado. Se precargan en cuanto aparece el
// desplegable (de a pocas a la vez, no las 8 juntas) para que tocar ▶
// casi siempre encuentre la URL ya resuelta en vez de tener que esperar.
const _streamUrlCache = new Map(); // url del candidato -> url de stream resuelta
function prefetchStreamUrls(items) {
    let i = 0, active = 0;
    const CONCURRENCY = 3;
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

// Track/fill de la barra de reproducción de ESTA fila puntual del
// desplegable (no un cardIdx real, ver playPreviewFromUrl).
function suggestRowSeekEls(btn) {
    const row = btn.closest(".yd-suggest-row");
    if (!row) return null;
    return {
        track: row.querySelector(".yd-progress-track"),
        fill:  row.querySelector(".yd-progress-fill"),
    };
}

async function onSuggestPlayClick(btn, suggestion) {
    if (_previewBtn === btn && _previewAudio) { togglePauseResume(btn); return; }
    stopPreview();
    const seekEls = suggestRowSeekEls(btn);
    const cached = _streamUrlCache.get(suggestion.url);
    if (cached) { playPreviewFromUrl(btn, cached, seekEls, { url: suggestion.url }); return; }
    btn.disabled = true;
    btn.textContent = "…";
    try {
        const streamUrl = await invoke("dl_get_stream_url", { url: suggestion.url });
        _streamUrlCache.set(suggestion.url, streamUrl);
        btn.disabled = false;
        playPreviewFromUrl(btn, streamUrl, seekEls, { url: suggestion.url });
    } catch (e) {
        btn.disabled = false;
        btn.innerHTML = ICN("play");
        flashPlayError(btn);
    }
}
// Se reproduce desde un blob: el protocolo asset:// con peticiones de rango hace
// fallar a WebKitGTK.
async function onCardPlayClick(idx) {
    const btn = q(`yd-play-${idx}`);
    const entry = S.singles[idx];
    if (!btn || !entry || !entry.file_path) return;
    if (_previewBtn === btn && _previewAudio) { togglePauseResume(btn); return; }
    stopPreview();
    btn.disabled = true;
    btn.textContent = "…";
    try {
        const bytes = await invoke("fs_read_file", { path: entry.file_path });
        const ext = (entry.file_path.split(".").pop() || "").toLowerCase();
        const mime = ext === "m4a" ? "audio/mp4" : ext === "opus" ? "audio/opus" : ext === "wav" ? "audio/wav" : "audio/mpeg";
        const blob = new Blob([new Uint8Array(bytes)], { type: mime });
        const blobUrl = URL.createObjectURL(blob);
        btn.disabled = false;
        // playPreviewFromUrl llama primero a stopPreview(): el blob se asigna
        // después.
        playPreviewFromUrl(btn, blobUrl, idx);
        _previewBlobUrl = blobUrl;
    } catch (e) {
        btn.disabled = false;
        btn.innerHTML = ICN("play");
        flashPlayError(btn);
    }
}

// El criterio vive en Rust (dl_find_duplicate): recorre subcarpetas y es el
// mismo para descargar, enviar a música y descarga directa.
async function findDuplicateInMusicFolder(artist, title) {
    const folder = (S.musicFolder || "").trim();
    if (!folder || !title) return null;
    try { return await invoke("dl_find_duplicate", { folder, artist: artist || null, title }); }
    catch (e) { return null; }
}

// ── Sugerencias mientras se escribe ──
let _suggestDebounce = null;
let _suggestSeq = 0;

function hideSuggestDropdown() {
    const dd = q("yd-suggest-dropdown");
    if (dd) { dd.style.display = "none"; dd.innerHTML = ""; }
}

// Estado «Buscando…» mientras responde yt-dlp.
function showSuggestLoading() {
    const dd = q("yd-suggest-dropdown");
    if (!dd) return;
    dd.innerHTML = `<div class="yd-suggest-loading"><span class="ex-btn-spinner"></span> Buscando…</div>`;
    dd.style.display = "block";
}

async function runSuggestSearch(query) {
    const seq = ++_suggestSeq;
    showSuggestLoading();
    let results;
    try { results = await invoke("dl_search_suggestions", { query }); }
    catch (e) {
        // El error se muestra en el propio desplegable; ocultarlo parecería un
        // parpadeo sin motivo.
        if (seq === _suggestSeq) {
            const dd = q("yd-suggest-dropdown");
            if (dd) {
                dd.innerHTML = `<div class="yd-suggest-loading">${ICN("x")} ${escHtml((e && (e.message || e)) || "Error")}</div>`;
                dd.style.display = "block";
            }
        }
        return;
    }
    if (seq !== _suggestSeq) return;               // ya se disparó otra búsqueda más nueva
    const cur = q("yd-url");
    if (!cur || cur.value.trim() !== query) return; // el texto cambió mientras tanto
    renderSuggestDropdown(results || []);
}

function renderSuggestDropdown(items) {
    const dd = q("yd-suggest-dropdown");
    if (!dd) return;
    if (!items.length) { hideSuggestDropdown(); return; }
    dd.innerHTML = items.map((s, i) => `
        <div class="yd-suggest-row" data-idx="${i}">
          <div class="yd-suggest-cover">
            ${s.thumbnail_url ? `<img src="${escHtml(s.thumbnail_url)}" alt="" loading="lazy"/>` : `<span class="yd-suggest-cover-fallback">${ICN("music")}</span>`}
          </div>
          <div class="yd-suggest-info">
            <div class="yd-suggest-title">${escHtml(s.title || s.title_raw || "")}</div>
            <div class="yd-suggest-meta">${escHtml(s.channel || "")}${s.duration ? ` · ${escHtml(s.duration)}` : ""}</div>
            <div class="yd-progress-track yd-suggest-progress-track">
              <div class="yd-progress-fill"></div>
            </div>
          </div>
          <button type="button" class="yd-suggest-play" data-idx="${i}" title="Escuchar">${ICN("play")}</button>
          <button type="button" class="yd-suggest-download" data-idx="${i}" title="Descargar">${ICN("down")}</button>
        </div>`).join("");
    dd.style.display = "block";

    dd.querySelectorAll(".yd-suggest-play").forEach(btn => {
        btn.addEventListener("click", e => {
            e.stopPropagation();
            onSuggestPlayClick(btn, items[+btn.dataset.idx]);
        });
    });
    // La fila no descarga al hacer clic: arrastrar la barra de la vista previa
    // lo haría sin querer.
    dd.querySelectorAll(".yd-suggest-download").forEach(btn => {
        btn.addEventListener("click", e => {
            e.stopPropagation();
            pickSuggestion(items[+btn.dataset.idx]);
        });
    });
    prefetchStreamUrls(items);
}

function pickSuggestion(s) {
    stopPreview();
    hideSuggestDropdown();
    const inp = q("yd-url");
    if (!inp) return;
    inp.value = s.url;
    doFetch();
}

// Caracteres no permitidos en nombres de archivo Windows
const WIN_INVALID_RE = /[<>:"/\\|?*\x00-\x1f]/;
const WIN_INVALID_CHARS_DISPLAY = `< > : " / \\ | ? *`;

let _tipTimer = null;
function showInvalidTip(anchorEl) {
    const old = document.querySelector(".yd-invalid-tip");
    if (old) old.remove();
    clearTimeout(_tipTimer);
    const tip = document.createElement("div");
    tip.className = "yd-invalid-tip";
    tip.textContent = `Un nombre de archivo no puede contener: ${WIN_INVALID_CHARS_DISPLAY}`;
    const card = anchorEl.closest(".yd-track-card");
    if (card) card.appendChild(tip);
    _tipTimer = setTimeout(() => tip.remove(), 2800);
}

const PLATFORM_CODES = {
    "YouTube":"YT","YouTube Music":"YM","Spotify":"SP","SoundCloud":"SC","Bandcamp":"BC",
    "Deezer":"DZ","Tidal":"TD","Twitch":"TW","Web":"WEB","Búsqueda":"BUS",
};
const ICN = (n) => (window.AtelierIcons ? window.AtelierIcons.svg(n) : "");

// El botón principal es "Buscar" y, mientras hay una búsqueda en curso, pasa a
// ser "Cancelar" (mismo ancho, ver .yd-fetch-btn en style.css).
function setFetchBusy(btn, busy) {
    if (!btn) return;
    btn.classList.toggle("busy", busy);
    btn.innerHTML = `${ICN(busy ? "x" : "search")}<span>${busy ? "Cancelar" : "Buscar"}</span>`;
}

function cancelFetch() {
    if (!S.fetching) return;
    S._fetchCancelled = true;
    invoke("dl_cancel", { job: "fetch" }).catch(() => {});
}
// Portada provisional: degradado estable según el título (aún no hay carátula real).
function coverGradient(seed) {
    let h = 0;
    for (const c of String(seed || "")) h = (h * 31 + c.charCodeAt(0)) >>> 0;
    const a = h % 360;
    return `linear-gradient(135deg, hsl(${a} 82% 62%), hsl(${(a + 48) % 360} 78% 46%))`;
}
function qualityLabel() {
    const f = String(S.format || "mp3").toLowerCase();
    if (f === "mp4") return "MP4";
    if (f === "opus") return "Opus";
    return `${f.toUpperCase()} ${S.quality || ""}`.trim();
}
function waveBars(seed) {
    let out = "";
    for (let k = 0; k < 36; k++) out += `<i style="height:${3 + Math.round(Math.abs(Math.sin(k * 0.9 + seed) * Math.cos(k * 0.31 + seed)) * 11)}px"></i>`;
    return out;
}
function cardBodyHtml(idx, entry) {
    const seed = (idx + 1) * 1.7;
    entry.qlabel = entry.qlabel || qualityLabel();
    return `
<div class="yd-art" id="yd-art-${idx}" style="background:${coverGradient(entry.title_raw || entry.title)}">
  ${entry.thumbnail_url ? `<img class="yd-art-img" src="${escHtml(entry.thumbnail_url)}" alt="" loading="lazy" onerror="this.remove()">` : ""}
  <span class="yd-src">${PLATFORM_CODES[entry.platform] || "WEB"}</span>
  <div class="yd-ring" id="yd-ring-${idx}" style="--p:0"><i></i><b id="yd-ringn-${idx}">0</b></div>
  <span class="yd-okb">${ICN("check")}</span>
</div>
<div class="yd-track-info">
  <div class="yd-title-row">
    <input class="yd-title-edit" id="yd-title-edit-${idx}"
           value="${escHtml(entry.title)}"
           placeholder="Título…" spellcheck="false">
    <span class="yd-qt">${escHtml(entry.qlabel)}</span>
  </div>
  <div class="yd-track-meta">
    ${entry.channel ? `<span class="yd-channel yd-channel--clickable">${escHtml(entry.channel)}</span><span class="yd-sep">·</span>` : ""}
    <span class="yd-badge">${escHtml(entry.platform || "")}</span>
    <span class="yd-raw-title" title="Título original">${escHtml(entry.title_raw||"")}</span>
  </div>
  <div class="yd-progress-track" id="yd-progress-track-${idx}">
    <div class="yd-progress-fill" id="yd-progress-${idx}"></div>
  </div>
  <div class="yd-wave" id="yd-wave-${idx}">${waveBars(seed)}</div>
  <div class="yd-sub2"><span class="yd-status-badge" id="yd-status-${idx}">listo</span><span class="yd-eta" id="yd-eta-${idx}"></span></div>
  <div class="yd-error-msg" id="yd-error-${idx}" role="alert"></div>
  <div class="yd-dup-prompt" id="yd-dup-${idx}" style="display:none">
    <span class="yd-dup-msg">Ya existe en tu carpeta de música</span>
    <button type="button" class="ui-btn sm yd-dup-anyway-btn" id="yd-dup-anyway-${idx}">Descargar de todas formas</button>
    <button type="button" class="ui-btn sm yd-dup-discard-btn" id="yd-dup-discard-${idx}">Descartar</button>
  </div>
</div>
<div class="yd-card-actions">
  <span class="yd-dur">${entry.duration||""}</span>
  <button class="yd-cancel-btn" id="yd-cancel-${idx}" title="Cancelar descarga">${ICN("x")}</button>
  <button class="ui-ib yd-play-btn" id="yd-play-${idx}" title="Reproducir" style="display:none">${ICN("play")}</button>
  <button class="ui-ib yd-move-btn" id="yd-move-${idx}" title="Mover a la carpeta Música">${ICN("music")}</button>
  <button class="ui-ib yd-redown-btn" id="yd-redown-${idx}" title="Volver a descargar">${ICN("refresh")}</button>
  <button class="ui-ib yd-delete-btn" id="yd-delete-${idx}" title="Eliminar archivo descargado">${ICN("trash")}</button>
</div>`;
}

function detectPlatform(url) {
    const u = url.toLowerCase();
    if (u.includes("spotify.com"))       return "Spotify";
    if (u.includes("music.youtube.com")) return "YouTube Music";
    if (u.includes("youtube.com")||u.includes("youtu.be")) return "YouTube";
    if (u.includes("soundcloud.com"))    return "SoundCloud";
    if (u.includes("bandcamp.com"))      return "Bandcamp";
    if (u.includes("deezer.com"))        return "Deezer";
    if (u.includes("tidal.com"))         return "Tidal";
    if (u.includes("twitch.tv"))         return "Twitch";
    return "Web";
}

function applyFormatUI() {
    const isVideo = S.format === "mp4";
    const qWrap = q("yd-quality-wrap");
    if (qWrap) qWrap.style.display = isVideo ? "none" : "";
    const smartBtn = q("yd-smart-toggle");
    if (smartBtn) {
        smartBtn.disabled = isVideo;
        smartBtn.classList.toggle("yd-icon-btn--disabled", isVideo);
    }
    renderSmartToggle();
}

// El valor real que se manda al backend -- distinto de S.smartSearch en
// sí (la preferencia del usuario, que se conserva aunque no se use en
// este momento) para que volver a MP3 restaure el toggle tal como estaba,
// en vez de que elegir MP4 una vez lo apague para siempre.
function effectiveSmartSearch() {
    return S.smartSearch && S.format !== "mp4";
}

function renderSmartToggle() {
    const btn = q("yd-smart-toggle");
    if (!btn) return;
    const eff = effectiveSmartSearch();
    btn.classList.toggle("yd-smart-btn--off", !eff);
    btn.classList.toggle("on", !!eff);
    if (S.format === "mp4") {
        btn.title = "Búsqueda inteligente no aplica a video -- se descarga exactamente la fuente elegida.";
        return;
    }
    btn.title = S.smartSearch
        ? "Búsqueda inteligente: ACTIVADA -- busca esta canción en YouTube/SoundCloud/Bandcamp y usa la fuente de mejor calidad real. Haz clic para desactivarla."
        : "Búsqueda inteligente: APAGADA -- descarga exactamente la fuente elegida, sin buscar una \"mejor\" en otro lado. Haz clic para activarla.";
}

// Permite escribir "Artista - Canción" directo en la barra en vez de
// tener que ir a buscar el link primero: cualquier texto que no tenga
// pinta de URL real se manda como búsqueda (ver doFetch).
function looksLikeUrl(text) {
    const t = text.trim();
    if (!t) return false;
    if (/^https?:\/\//i.test(t)) return true;
    // Dominio-como "youtube.com/..." o "youtu.be/xyz" pegado sin protocolo,
    // sin espacios (una búsqueda casi siempre tiene espacios).
    return !t.includes(" ") && /^[a-z0-9.-]+\.[a-z]{2,}(\/|$)/i.test(t);
}

function escHtml(s) {
    return (s||"").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;");
}

// ── Card de single ─────────────────────────────────────────────────────────────
// entry.skeleton = true → card de carga (sin datos reales)
function makeSingleCard(entry, idx) {
    const isSkel = !!entry.skeleton;
    const card = document.createElement("div");
    card.className = "yd-track-card" + (isSkel ? " skeleton" : "");
    card.id = `yd-card-${idx}`;

    if (isSkel) {
        card.innerHTML = `
<div class="yd-art skel" id="yd-art-${idx}"></div>
<div class="yd-wave" id="yd-wave-${idx}" style="display:none"></div>
<div class="yd-track-info">
  <div class="yd-title-row">
    <span class="skel-line" style="width:62%;height:1rem;border-radius:5px"></span>
    <span class="yd-status-badge" id="yd-status-${idx}"></span>
  </div>
  <div class="yd-track-meta" style="gap:6px">
    <span class="skel-line" style="width:52px"></span>
    <span class="skel-line" style="width:30px"></span>
    <span class="skel-line" style="width:110px"></span>
    <span class="skel-line" style="width:70px"></span>
  </div>
</div>
<button class="ui-ib yd-delete-btn" id="yd-delete-${idx}" title="Quitar de la lista" style="display:none">${ICN("x")}</button>`;
        wireSkeletonDismiss(card, idx);
    } else {
        card.innerHTML = cardBodyHtml(idx, entry);
        wireCardEvents(card, idx, entry);
    }
    return card;
}

// Quita una card skeleton que quedó sin usar (p. ej. se creó suponiendo que
// la URL era un single, pero resultó ser playlist). Sin animación: nunca
// llegó a representar una descarga real, no hace falta el efecto de vuelo.
function removeSkeletonPlaceholder(idx) {
    if (idx == null || idx < 0) return;
    const entry = S.singles[idx];
    if (!entry || !entry.skeleton) return;
    const card = q(`yd-card-${idx}`);
    if (card) card.remove();
    S.singles[idx] = null;
}

// Vuela y quita una card skeleton que quedó en error (fetch_info falló y
// nunca llegó a convertirse en una card real con archivo). Sin invoke ni
// confirmación: no hay nada en disco que borrar, solo se limpia la lista.
function wireSkeletonDismiss(card, idx) {
    const delBtn = card.querySelector(`#yd-delete-${idx}`);
    if (!delBtn) return;
    delBtn.onclick = () => {
        const h = card.getBoundingClientRect().height;
        const wrapper = document.createElement("div");
        wrapper.className = "yd-fly-wrapper yd-fly-left";
        wrapper.style.setProperty("--card-h", h + "px");
        wrapper.style.maxHeight = h + "px";
        card.parentNode.insertBefore(wrapper, card);
        wrapper.appendChild(card);
        wrapper.addEventListener("animationend", () => {
            wrapper.remove();
            if (S.singles[idx]) S.singles[idx] = null;
        }, { once: true });
    };
}

// Barra de aviso con "Deshacer": reemplaza a los cuadros de confirmación.
// El borrado real va a la papelera de Atelier, así que deshacer es restaurar.
let _undoTimer = null;
function showUndoBar(msg, onUndo, ms = 8000) {
    let bar = document.getElementById("yd-undo-bar");
    if (!bar) {
        bar = document.createElement("div");
        bar.id = "yd-undo-bar";
        bar.setAttribute("role", "status");
        document.body.appendChild(bar);
    }
    clearTimeout(_undoTimer);
    bar.textContent = "";
    const span = document.createElement("span");
    span.textContent = msg;
    bar.appendChild(span);
    if (onUndo) {
        const b = document.createElement("button");
        b.textContent = "Deshacer";
        b.onclick = () => { clearTimeout(_undoTimer); bar.classList.remove("show"); onUndo(); };
        bar.appendChild(b);
    }
    requestAnimationFrame(() => bar.classList.add("show"));
    _undoTimer = setTimeout(() => bar.classList.remove("show"), ms);
}

// Animación compartida de "vuela y desaparece hacia la izquierda": usada
// tanto al eliminar una card con error/sin archivo como al descartar una
// canción marcada como duplicada (mismo gesto visual en los dos casos).
function flyOutAndRemoveCard(card, idx) {
    stopPreviewIfCard(idx);
    const h = card.getBoundingClientRect().height;
    const wrapper = document.createElement("div");
    wrapper.className = "yd-fly-wrapper yd-fly-left";
    wrapper.style.setProperty("--card-h", h + "px");
    wrapper.style.maxHeight = h + "px";
    card.parentNode.insertBefore(wrapper, card);
    wrapper.appendChild(card);
    wrapper.addEventListener("animationend", () => {
        wrapper.remove();
        if (S.singles[idx]) S.singles[idx] = null;
    }, { once: true });
}

// Adjunta listeners a una card ya con datos reales
function wireCardEvents(card, idx, entry) {
    const moveBtn = card.querySelector(`#yd-move-${idx}`);
    if (moveBtn) {
        moveBtn.style.display = "none";
        moveBtn.onclick = () => {
            const fp = S.singles[idx] && S.singles[idx].file_path;
            if (!fp) return;
            // Ya está en la carpeta de música: se abre en lugar de moverlo.
            if (S.singles[idx].direct) {
                invoke("sys_open_file_location", { path: fp }).catch(() => {});
                return;
            }
            stopPreviewIfCard(idx);
            moveBtn.textContent = "…";
            moveBtn.style.pointerEvents = "none";
            const cardEl = card;
            const h = cardEl.getBoundingClientRect().height;
            const wrapper = document.createElement("div");
            wrapper.className = "yd-fly-wrapper";
            wrapper.style.setProperty("--card-h", h + "px");
            wrapper.style.maxHeight = h + "px";
            cardEl.parentNode.insertBefore(wrapper, cardEl);
            wrapper.appendChild(cardEl);
            wrapper.addEventListener("animationend", () => {
                wrapper.remove();
                if (S.singles[idx]) S.singles[idx] = null;
            }, { once: true });

            invoke("dl_move_file", { filePath: fp }).then(() => {
                // éxito: la card ya desapareció con la animación
            }).catch(() => {
                const failCard = q(`yd-card-${idx}`);
                if (failCard) {
                    const w = failCard.closest(".yd-fly-wrapper");
                    if (w) { w.parentNode.insertBefore(failCard, w); w.remove(); }
                    failCard.style.removeProperty("max-height");
                }
                const mb = q(`yd-move-${idx}`);
                if (mb) { mb.innerHTML = ICN("music"); mb.style.pointerEvents = ""; }
            });
        };
    }

    const cancelBtn = card.querySelector(`#yd-cancel-${idx}`);
    if (cancelBtn) cancelBtn.onclick = () => cancelCardDownload(card);

    const playBtn = card.querySelector(`#yd-play-${idx}`);
    if (playBtn) {
        playBtn.style.display = "none";
        playBtn.onclick = () => onCardPlayClick(idx);
    }

    const dupAnywayBtn  = card.querySelector(`#yd-dup-anyway-${idx}`);
    const dupDiscardBtn = card.querySelector(`#yd-dup-discard-${idx}`);
    if (dupAnywayBtn) {
        dupAnywayBtn.onclick = () => {
            const dup = q(`yd-dup-${idx}`);
            const cb = dup && dup._onSettled;
            if (dup) { dup.style.display = "none"; dup._onSettled = null; }
            doDownloadSingle(idx, cb);
        };
    }
    if (dupDiscardBtn) {
        dupDiscardBtn.onclick = () => {
            const dup = q(`yd-dup-${idx}`);
            const cb = dup && dup._onSettled;
            if (dup) dup._onSettled = null;
            flyOutAndRemoveCard(card, idx);
            if (cb) cb(false);
        };
    }

    const delBtn = card.querySelector(`#yd-delete-${idx}`);
    if (delBtn) {
        delBtn.style.display = "none";
        delBtn.onclick = () => {
            const cur = S.singles[idx];
            const fp = cur && cur.file_path;

            if (!fp) {
                // No hay archivo real (descarga fallida / URL inválida) -
                // solo se quita la card, sin tocar disco ni pedir confirmación.
                flyOutAndRemoveCard(card, idx);
                return;
            }

            delBtn.disabled = true;
            flyOutAndRemoveCard(card, idx);

            invoke("dl_delete_file", { filePath: fp }).then(trashPath => {
                if (!trashPath) return;
                const name = fp.split(/[\\/]/).pop();
                showUndoBar(`Eliminado: ${name}`, () =>
                    invoke("dl_restore_file", { trashPath, originalPath: fp })
                        .then(() => showUndoBar("Archivo restaurado", null, 3000))
                        .catch(() => showUndoBar("No se pudo restaurar (¿ya se vació la papelera?)", null, 4000)));
            }).catch(() => {
                const failCard = q(`yd-card-${idx}`);
                if (failCard) {
                    const w = failCard.closest(".yd-fly-wrapper");
                    if (w) { w.parentNode.insertBefore(failCard, w); w.remove(); }
                    failCard.style.removeProperty("max-height");
                }
                delBtn.disabled = false;
            });
        };
    }

    const rdBtn = card.querySelector(`#yd-redown-${idx}`);
    if (rdBtn) {
        rdBtn.style.display = "none";
        // Sin archivo, la descarga falló: se repite tal cual. Con archivo, se
        // prueba con otra fuente.
        rdBtn.onclick = () => (S.singles[idx]?.file_path ? reDownloadSingle(idx) : doDownloadSingle(idx));
    }

    const titleInp = card.querySelector(`#yd-title-edit-${idx}`);
    if (titleInp) {
        titleInp.addEventListener("keydown", e => {
            if (e.key === "Enter") { e.preventDefault(); titleInp.blur(); return; }
            if (e.key.length === 1 && WIN_INVALID_RE.test(e.key)) {
                e.preventDefault();
                showInvalidTip(titleInp);
            }
        });
        titleInp.addEventListener("paste", e => {
            const pasted = (e.clipboardData || window.clipboardData).getData("text");
            if (WIN_INVALID_RE.test(pasted)) {
                e.preventDefault();
                const clean = pasted.replace(/[<>:"/\\|?*\x00-\x1f]/g, "");
                const start = titleInp.selectionStart;
                const end   = titleInp.selectionEnd;
                titleInp.value = titleInp.value.slice(0, start) + clean + titleInp.value.slice(end);
                titleInp.setSelectionRange(start + clean.length, start + clean.length);
                showInvalidTip(titleInp);
            }
        });
        titleInp.addEventListener("blur", () => {
            commitTitleRename(idx, titleInp.value);
        });
    }

    const channelEl = card.querySelector(".yd-channel");
    if (channelEl) {
        channelEl.title = "Clic para anteponer el artista al título";
        channelEl.onclick = () => {
            const cur = S.singles[idx];
            const inp = card.querySelector(`#yd-title-edit-${idx}`);
            if (!cur || !inp || !cur.channel) return;
            const current = inp.value.trim();
            if (current.toLowerCase().startsWith(cur.channel.toLowerCase())) return;
            const merged = `${cur.channel} - ${current}`;
            inp.value = merged;
            commitTitleRename(idx, merged);
        };
    }
}

// Renombra el archivo; si aún se descarga, el cambio queda pendiente.
function commitTitleRename(idx, rawTitle) {
    const entry = S.singles[idx];
    if (!entry) return;
    const newTitle = (rawTitle || "").trim();
    const currentPath = entry.file_path;
    if (!currentPath) {
        if (newTitle) entry._pending_title_after_download = newTitle;
        return;
    }
    if (!newTitle || entry._pending_rename_title) return;
    if (newTitle === (entry.last_saved_title || "")) return;

    entry._pending_rename_title = newTitle;
    invoke("dl_rename_file", { oldPath: currentPath, newTitle: newTitle }).then(newPath => {
        if (S.singles[idx]) {
            S.singles[idx].file_path = newPath;
            if (S.singles[idx]._pending_rename_title) {
                S.singles[idx].last_saved_title = S.singles[idx]._pending_rename_title;
                S.singles[idx]._pending_rename_title = null;
            }
            if (S.singles[idx]._pending_title_after_download === newTitle) {
                S.singles[idx]._pending_title_after_download = null;
            }
        }
    }).catch(() => {
        if (S.singles[idx]) S.singles[idx]._pending_rename_title = null;
    });
}

function applyPendingRenameIfAny(idx) {
    const entry = S.singles[idx];
    if (!entry || !entry._pending_title_after_download) return;
    const pending = entry._pending_title_after_download;
    entry._pending_title_after_download = null;
    commitTitleRename(idx, pending);
}

function setCardStatus(idx, state) {
    const el = q(`yd-status-${idx}`);
    if (!el) return;
    const labels = {ready:"Listo para descargar", loading:"Buscando…", queued:"En cola", downloading:"Descargando…", processing:"Convirtiendo…", preparing:"Instalando ffmpeg…", done:"Descargada", error:"Error"};
    const clss   = {ready:"",      loading:"loading",     queued:"",        downloading:"active",         processing:"active", preparing:"active", done:"done", error:"error"};
    el.textContent = labels[state]||state;
    el.className   = "yd-status-badge "+(clss[state]||"");
    const cardEl = q(`yd-card-${idx}`);
    if (cardEl) {
        cardEl.classList.toggle("run", ACTIVE_STATES.includes(state));
        cardEl.classList.toggle("done", state === "done");
        cardEl.classList.toggle("wait", state === "queued");
        cardEl.classList.toggle("err", state === "error");
    }
    const eta = q(`yd-eta-${idx}`);
    if (eta && state !== "downloading") eta.textContent = "";
    const reason = q(`yd-error-${idx}`);
    if (reason && state !== "error") reason.textContent = "";
    const retry = q(`yd-redown-${idx}`);
    if (retry) retry.title = state === "error" ? "Reintentar" : "Volver a descargar";
}

// Una descarga fallida muestra el motivo en la tarjeta y deja reintentar.
function showCardError(idx, message) {
    setCardStatus(idx, "error");
    setWave(idx, false);
    resetCardProgress(idx);
    const reason = q(`yd-error-${idx}`);
    if (reason) reason.textContent = String(message || "Error desconocido");
    const retry = q(`yd-redown-${idx}`);
    if (retry) retry.style.display = "flex";
    const del = q(`yd-delete-${idx}`);
    if (del) {
        del.style.display = "flex";
        del.title = S.singles[idx]?.file_path ? "Eliminar archivo descargado" : "Quitar de la lista";
    }
}

function setWave(idx, on) {
    const w = q(`yd-wave-${idx}`);
    if (w) w.classList.toggle("active", on);
}

// percent y eta llegan en dl-progress (ver --progress-template en
// downloader.rs).
function setCardProgress(idx, percent, eta) {
    const track = q(`yd-progress-track-${idx}`);
    const fill  = q(`yd-progress-${idx}`);
    if (fill) fill.style.width = `${Math.max(0, Math.min(100, percent))}%`;
    if (track) track.classList.add("active");
    const pct = Math.round(Math.max(0, Math.min(100, percent)));
    const cardEl = q(`yd-card-${idx}`);
    if (cardEl) { cardEl.classList.add("run"); cardEl.classList.remove("wait", "done", "err"); }
    const ring = q(`yd-ring-${idx}`), ringN = q(`yd-ringn-${idx}`);
    if (ring) ring.style.setProperty("--p", pct);
    if (ringN) ringN.textContent = pct;
    const etaEl = q(`yd-eta-${idx}`);
    if (etaEl) etaEl.textContent = eta ? `quedan ${eta}` : "";
    const el = q(`yd-status-${idx}`);
    if (el) {
        el.textContent = `${pct}%`;
        el.className = "yd-status-badge active";
    }
}

function resetCardProgress(idx) {
    const track = q(`yd-progress-track-${idx}`);
    const fill  = q(`yd-progress-${idx}`);
    if (track) track.classList.remove("active");
    if (fill) fill.style.width = "0%";
    const ring = q(`yd-ring-${idx}`);
    if (ring) ring.style.setProperty("--p", 0);
}

// Convierte una card skeleton en una card real con los datos del entry
function fillSkeleton(idx, entry) {
    const card = q(`yd-card-${idx}`);
    if (!card) return;
    card.classList.remove("skeleton", "active");

    card.innerHTML = cardBodyHtml(idx, entry);

    void card.offsetWidth;
    card.style.animation = "yd-card-in .28s cubic-bezier(.2,.8,.4,1) both";

    wireCardEvents(card, idx, entry);
}

function showSinglesArea() {
    const pl = q("yd-playlist"); if (pl) pl.style.display = "none";
    const sa = q("yd-singles-area"); if (sa) sa.style.display = "";
}

function showPlaylistArea() {
    const sa = q("yd-singles-area"); if (sa) sa.style.display = "none";
    const pl = q("yd-playlist"); if (pl) pl.style.display = "";
}

// Cierra la vista de selección de playlist y vuelve a la lista de singles,
// sin tocar las cards ya descargadas.
function closePlaylistView() {
    S.isPlaylist = false;
    showSinglesArea();
}

function pushRealCard(entry) {
    const idx  = S.singles.length;
    S.singles.push(entry);
    const list = q("yd-singles-list");
    if (!list) return idx;

    const card = makeSingleCard(entry, idx);
    list.insertBefore(card, list.firstChild);
    list.scrollTop = 0;
    return idx;
}

function pushSkeletonCard(platform, animated) {
    const idx  = S.singles.length;
    S.singles.push({ skeleton: true, platform: platform||"Web" });
    const list = q("yd-singles-list");
    if (!list) return idx;

    const card = makeSingleCard({ skeleton: true, platform: platform||"Web" }, idx);
    if (!animated) card.style.animation = "none";
    list.insertBefore(card, list.firstChild);
    list.scrollTop = 0;
    return idx;
}

function updateSelSummary() {
    const el = q("yd-sel-summary");
    if (el) el.textContent = `${S.selected.size} de ${S.tracks.length} seleccionadas`;
    const b = q("yd-dl-pl-btn");
    if (b && !S.downloading) b.disabled = S.selected.size === 0;
}

function renderPlaylist() {
    showPlaylistArea();
    q("yd-pl-title").textContent    = S.playlistTitle;
    q("yd-pl-count").textContent    = `${S.tracks.length} canciones`;
    q("yd-pl-platform").textContent = S.platform;

    const list = q("yd-tracks-list");
    list.innerHTML = "";
    S.tracks.forEach(track => {
        const row = document.createElement("div");
        row.className   = "yd-pl-row";
        row.dataset.idx = track.idx;
        const chk = document.createElement("input");
        chk.type="checkbox"; chk.className="yd-pl-chk"; chk.checked=S.selected.has(track.idx);
        chk.addEventListener("change", () => {
            chk.checked ? S.selected.add(track.idx) : S.selected.delete(track.idx);
            updateSelSummary();
        });
        row.innerHTML = `
          <span class="yd-pl-num">${String(track.idx+1).padStart(2,"0")}</span>
          <span class="yd-pl-name" title="${escHtml(track.title)}">${escHtml(track.title)}${track.channel ? `<span class="yd-pl-artist">${escHtml(track.channel)}</span>` : ""}</span>
          <span class="yd-pl-dur">${track.duration||""}</span>
          <span class="yd-pl-rs" id="yd-rs-${track.idx}"></span>
          <button type="button" class="ui-ib yd-pl-edit" title="Cambiar el nombre antes de bajar" aria-label="Cambiar el nombre antes de bajar">${ICN("edit")}</button>`;
        row.insertBefore(chk, row.firstChild);
        row.querySelector(".yd-pl-edit").addEventListener("click", e => { e.stopPropagation(); renamePlaylistTrack(row, track); });
        row.addEventListener("click", e => { if(e.target===chk || e.target.closest("input, .yd-pl-edit")) return; chk.checked=!chk.checked; chk.dispatchEvent(new Event("change")); });
        list.appendChild(row);
    });
    updateSelSummary();
}

// El nombre elegido aquí es el que llevará el archivo y la lista.
function renamePlaylistTrack(row, track) {
    const label = row.querySelector(".yd-pl-name");
    if (!label || row.querySelector(".yd-pl-input")) return;
    const input = document.createElement("input");
    input.className = "ui-inp yd-pl-input";
    input.value = track.title || track.title_raw || "";
    input.setAttribute("aria-label", "Nombre de la canción");
    input.spellcheck = false;
    label.hidden = true;
    label.after(input);
    input.focus();
    let open = true;
    const close = keep => {
        if (!open) return;
        open = false;
        const value = input.value.trim();
        if (keep && value) {
            track.title = value;
            label.firstChild.textContent = value;
            label.title = value;
        }
        input.remove();
        label.hidden = false;
    };
    input.addEventListener("blur", () => close(true));
    input.addEventListener("keydown", e => {
        e.stopPropagation();
        if (e.key === "Enter") close(true);
        if (e.key === "Escape") close(false);
    });
}

// Lista de reproducción con lo que se acaba de bajar, en <destino>/Listas.
async function writePlaylistFile(name, songs) {
    const formats = (localStorage.getItem("atelier-dl-list") ?? "m3u8").split(",").filter(Boolean);
    const done = songs.filter(s => s?.file_path);
    const base = downloadTarget() || S.systemFolder;
    if (!formats.length || !done.length || !base) return;
    try {
        await invoke("lib_write_lists", {
            folder: `${base.replace(/[\\/]+$/, "")}/Listas`,
            lists: [{ name: name || "Playlist", entries: done.map(s => ({ path: s.file_path, title: s.title, duration: 0 })) }],
            formats,
        });
        window.AtelierNotify?.push(`Lista "${name || "Playlist"}" guardada en la carpeta Listas`);
    } catch (e) {
        window.AtelierNotify?.push(`No se pudo crear la lista: ${e}`);
    }
}

// ── Renderer ───────────────────────────────────────────────────────────────────
registerRenderer("downloader", {

    render(tool, area) {
        S.tool = tool;
        stopPreview();
        toolOutput.style.display = "none";
        area.style.cssText = "padding:0;border:none;flex:1;display:flex;flex-direction:column;min-height:0;overflow:hidden;";

        area.innerHTML = `
<div class="yd-root">

  <div class="yd-urlbar">
    <div class="yd-urlbar-inner">
      <label class="ui-inp yd-url-field">
        <input class="yd-url-input" id="yd-url"
               placeholder="Pega un enlace o escribe Artista - Canción"
               type="text" autocomplete="off" spellcheck="false"/>
        <button class="ui-ib yd-icon-btn" id="yd-paste-btn" title="Pegar desde el portapapeles">${ICN("copy")}</button>
        <button class="ui-ib yd-icon-btn" id="yd-clear-btn" title="Limpiar">${ICN("x")}</button>
      </label>
      <div class="yd-quality-wrap" id="yd-format-wrap">
        <div class="yd-quality-btn" id="yd-format-btn" tabindex="0" role="button" data-kbd>
          <span id="yd-format-label">MP3</span>
          <span class="yd-q-arrow">${ICN("dn")}</span>
        </div>
        <div class="yd-quality-menu" id="yd-format-menu">
          <div class="yd-q-opt" data-val="mp3" tabindex="0" role="button" data-kbd>MP3 <span class="yd-q-opt-sub">audio, el de siempre</span></div>
          <div class="yd-q-opt" data-val="m4a" tabindex="0" role="button" data-kbd>M4A <span class="yd-q-opt-sub">audio AAC</span></div>
          <div class="yd-q-opt" data-val="opus" tabindex="0" role="button" data-kbd>Opus <span class="yd-q-opt-sub">audio, máxima calidad</span></div>
          <div class="yd-q-opt" data-val="mp4" tabindex="0" role="button" data-kbd>MP4 <span class="yd-q-opt-sub">video</span></div>
        </div>
      </div>
      <div class="yd-quality-wrap" id="yd-quality-wrap">
        <div class="yd-quality-btn" id="yd-quality-btn" tabindex="0" role="button" data-kbd>
          <span id="yd-quality-label">320 kbps</span>
          <span class="yd-q-arrow">${ICN("dn")}</span>
        </div>
        <div class="yd-quality-menu" id="yd-quality-menu">
          <div class="yd-q-opt" data-val="320" tabindex="0" role="button" data-kbd>320 kbps</div>
          <div class="yd-q-opt" data-val="256" tabindex="0" role="button" data-kbd>256 kbps</div>
          <div class="yd-q-opt" data-val="192" tabindex="0" role="button" data-kbd>192 kbps</div>
          <div class="yd-q-opt" data-val="128" tabindex="0" role="button" data-kbd>128 kbps</div>
          <div class="yd-q-opt" data-val="96" tabindex="0" role="button" data-kbd>96 kbps</div>
        </div>
      </div>
      <button class="ui-btn tg yd-smart-btn" id="yd-smart-toggle">${ICN("zap")}<span>Inteligente</span></button>
      <button class="ui-btn pri yd-action-btn yd-fetch-btn" id="yd-fetch-btn">${ICN("search")}<span>Buscar</span></button>
    </div>
    <div class="yd-suggest-dropdown" id="yd-suggest-dropdown" style="display:none"></div>
    <div class="yd-supported">
      YouTube · YouTube Music · SoundCloud · Bandcamp · Deezer · Twitch · y más
    </div>
  </div>

  <div class="yd-body">

    <div class="yd-singles-area" id="yd-singles-area">
      <div class="yd-singles-empty" id="yd-singles-empty">
        <div class="yd-singles-empty-icon">${ICN("music")}</div>
        <div class="yd-singles-empty-text">Pega un link o escribe una canción arriba para empezar</div>
      </div>
      <div class="yd-singles-list" id="yd-singles-list"></div>
    </div>

    <div class="yd-playlist" id="yd-playlist" style="display:none">
      <div class="yd-pl-header">
        <div class="yd-pl-meta">
          <span class="yd-badge" id="yd-pl-platform">-</span>
          <span class="yd-pl-title" id="yd-pl-title">Playlist</span>
          <span class="yd-pl-count" id="yd-pl-count"></span>
        </div>
        <div class="yd-pl-controls">
          <button class="ui-btn sm yd-ctrl-btn" id="yd-sel-all">Todo</button>
          <button class="ui-btn sm yd-ctrl-btn" id="yd-sel-none">Ninguno</button>
          <button class="ui-btn sm yd-ctrl-btn" id="yd-sel-inv">Invertir</button>
          <button class="ui-btn sm dng yd-ctrl-btn yd-ctrl-btn--close" id="yd-pl-close" title="Cerrar y volver">${ICN("x")}</button>
        </div>
      </div>
      <div class="yd-tracks-list" id="yd-tracks-list"></div>
      <div class="yd-pl-footer">
        <span class="yd-sel-summary" id="yd-sel-summary">0 seleccionadas</span>
        <span id="yd-pl-list">${window.AtelierUI.select({ bind: "list", value: localStorage.getItem("atelier-dl-list") ?? "m3u8", label: "Lista de reproducción", options: [["", "Sin crear lista"], ["m3u8", "Crear lista M3U8"], ["mbp", "Crear lista MBP"], ["m3u8,mbp", "Crear M3U8 y MBP"]] })}</span>
        <button class="ui-btn pri yd-action-btn yd-action-btn--primary" id="yd-dl-pl-btn" disabled>
          Descargar selección
        </button>
      </div>
    </div>

  </div>
</div>`;

        (function wireQueueEmptyState() {
            const empty = q("yd-singles-empty");
            const list  = q("yd-singles-list");
            if (!empty || !list) return;
            const sync = () => {
                empty.classList.toggle("yd-singles-empty--hidden", list.childElementCount > 0);
                const n = list.querySelectorAll(".yd-track-card").length;
                document.querySelectorAll("#mh-dl-count").forEach(e => { e.textContent = n; e.style.display = n ? "" : "none"; });
            };
            sync();
            new MutationObserver(sync).observe(list, { childList: true });
        })();

        q("yd-url").addEventListener("input", function() {
            const val = this.value.trim();
            clearTimeout(_suggestDebounce);
            if (!val || looksLikeUrl(val)) { hideSuggestDropdown(); return; }
            _suggestDebounce = setTimeout(() => runSuggestSearch(val), 160);
        });
        q("yd-url").addEventListener("keydown", e => { if(e.key==="Enter") { hideSuggestDropdown(); doFetch(); } });
        q("yd-paste-btn").addEventListener("click", async () => {
            const text = await window.AtelierClipboard.readText();
            if (!text) return;
            const input = q("yd-url");
            input.value = text;
            hideSuggestDropdown();
            input.focus();
        });
        q("yd-clear-btn").addEventListener("click", () => {
            q("yd-url").value = "";
            q("yd-url").focus();
            hideSuggestDropdown();
        });
        renderSmartToggle();
        q("yd-smart-toggle").addEventListener("click", () => {
            S.smartSearch = !S.smartSearch;
            localStorage.setItem("alejo-dl-smart-search", S.smartSearch ? "on" : "off");
            renderSmartToggle();
        });
        q("yd-fetch-btn").addEventListener("click", () => { hideSuggestDropdown(); if (S.fetching) cancelFetch(); else doFetch(); });
        document.addEventListener("click", e => { if (!e.target.closest(".yd-urlbar")) hideSuggestDropdown(); });

        const qWrap = q("yd-quality-wrap");
        const qBtn  = q("yd-quality-btn");
        const qMenu = q("yd-quality-menu");
        qBtn.addEventListener("click", e => {
            e.stopPropagation();
            qWrap.classList.toggle("open");
        });
        qMenu.querySelectorAll(".yd-q-opt").forEach(opt => {
            opt.addEventListener("click", () => {
                S.quality = opt.dataset.val;
                q("yd-quality-label").textContent = opt.textContent;
                qMenu.querySelectorAll(".yd-q-opt").forEach(o => o.classList.remove("selected"));
                opt.classList.add("selected");
                qWrap.classList.remove("open");
            });
        });
        document.addEventListener("click", () => qWrap.classList.remove("open"));

        const fWrap = q("yd-format-wrap");
        const fBtn  = q("yd-format-btn");
        const fMenu = q("yd-format-menu");
        const FORMAT_LABELS = { mp3: "MP3", m4a: "M4A", opus: "Opus", mp4: "MP4" };
        fBtn.addEventListener("click", e => {
            e.stopPropagation();
            fWrap.classList.toggle("open");
        });
        fMenu.querySelectorAll(".yd-q-opt").forEach(opt => {
            opt.addEventListener("click", () => {
                S.format = opt.dataset.val;
                q("yd-format-label").textContent = FORMAT_LABELS[S.format] || S.format.toUpperCase();
                fMenu.querySelectorAll(".yd-q-opt").forEach(o => o.classList.remove("selected"));
                opt.classList.add("selected");
                fWrap.classList.remove("open");
                applyFormatUI();
            });
        });
        document.addEventListener("click", () => fWrap.classList.remove("open"));
        applyFormatUI();

        q("yd-sel-all").addEventListener("click", () => {
            S.selected = new Set(S.tracks.map(t=>t.idx));
            q("yd-tracks-list").querySelectorAll(".yd-pl-chk").forEach(c=>c.checked=true);
            updateSelSummary();
        });
        q("yd-sel-none").addEventListener("click", () => {
            S.selected.clear();
            q("yd-tracks-list").querySelectorAll(".yd-pl-chk").forEach(c=>c.checked=false);
            updateSelSummary();
        });
        q("yd-sel-inv").addEventListener("click", () => {
            const all = new Set(S.tracks.map(t=>t.idx));
            S.selected = new Set([...all].filter(i=>!S.selected.has(i)));
            q("yd-tracks-list").querySelectorAll(".yd-pl-chk").forEach(c=>{
                c.checked = S.selected.has(+c.closest(".yd-pl-row").dataset.idx);
            });
            updateSelSummary();
        });
        q("yd-dl-pl-btn").addEventListener("click", doDownloadPlaylist);
        q("yd-pl-list").addEventListener("change", e => localStorage.setItem("atelier-dl-list", e.target.value));
        q("yd-pl-close").addEventListener("click", closePlaylistView);

        // Cargar config.json de Settings (carpeta + calidad predeterminada)
        // y reflejar la calidad en el dropdown una vez cargada. Es async y no
        // bloquea el render: si tarda, el usuario simplemente ve 320kbps
        // (el valor de siempre) hasta que la config llegue.
        loadDownloaderConfig().then(() => {
            const opt = qMenu.querySelector(`.yd-q-opt[data-val="${S.quality}"]`);
            if (opt) {
                q("yd-quality-label").textContent = opt.textContent;
                qMenu.querySelectorAll(".yd-q-opt").forEach(o => o.classList.remove("selected"));
                opt.classList.add("selected");
            } else {
                // valor guardado no está entre las opciones fijas: se
                // mantiene igual, la descarga usa S.quality tal cual.
                q("yd-quality-label").textContent = `${S.quality} kbps`;
            }
        });

    },

    // Esta herramienta no usa run_tool.
    onOutput() {},
    onDone()   {},
});

// ── Manejo de mensajes de progreso (compartido entre invoke() y el listener) ──

// Se saca a una función aparte para poder
// llamarla desde DOS lugares -- el evento "dl-progress" de siempre (ver
// handleProgressMsg) Y como red de seguridad directa desde
// doDownloadSingle/reDownloadSingle cuando su propio invoke() resuelve con
// éxito (ver ahí el porqué: un caso real donde el archivo SÍ se
// descargaba bien pero la card se quedaba pegada en "Analizando" porque
// ese evento nunca llegó a procesarse). Idempotente a propósito -- llamarla
// dos veces para la misma card no rompe nada.
function finalizeCardDone(cardIdx, filePath, sourceUrl) {
    setCardStatus(cardIdx, "done");
    setWave(cardIdx, false);
    resetCardProgress(cardIdx);
    const entry = S.singles[cardIdx];
    if (entry) {
        entry.status    = "done";
        if (filePath) entry.file_path = filePath;
        entry.last_saved_title = entry.title;
        // Si esto vino de un re-descargo, el backend
        // ya usó otra fuente (ver excludeUrl en reDownloadSingle) -- se
        // recuerda cuál para poder excluirla A SU VEZ la próxima vez que
        // se pida "probar otra fuente", en vez de repetir siempre la
        // misma segunda opción.
        if (sourceUrl) entry.url = sourceUrl;
        // Aplica un renombre pendiente si el usuario
        // escribió uno mientras todavía no había file_path.
        applyPendingRenameIfAny(cardIdx);
    }
    if (entry && entry.file_path) {
        showMoveButton(cardIdx);
        const db = q(`yd-delete-${cardIdx}`);
        if (db) { db.style.display = "flex"; db.title = "Eliminar archivo descargado"; }
        const pb = q(`yd-play-${cardIdx}`);
        if (pb) pb.style.display = "flex";
    }
    const rb = q(`yd-redown-${cardIdx}`);
    if (rb) rb.style.display = "flex";

    // "se terminó de descargar algo cuando no se está en 'Descargar'" -- si el usuario ya
    // está mirando esta pestaña, la card recién actualizada ahí mismo ya
    // se lo muestra, no hace falta un toast aparte.
    if (entry && !isOnDescargarTab()) {
        window.AtelierNotify?.push(`Se descargó "${songLabel(entry)}"`);
    }
}

// Una descarga directa ya está en la carpeta de música: el botón la abre.
function showMoveButton(idx) {
    const btn = q(`yd-move-${idx}`);
    if (!btn) return;
    const direct = !!S.singles[idx]?.direct;
    btn.title = direct ? "Abrir carpeta de música" : "Mover a la carpeta Música";
    btn.innerHTML = ICN(direct ? "folder" : "music");
    btn.style.display = "flex";
}

const ACTIVE_STATES = ["preparing", "downloading", "processing"];

function showCardActivity(idx, msg) {
    if (typeof msg.percent === "number") setCardProgress(idx, msg.percent, msg.eta);
    else setCardStatus(idx, msg.status);
    if (msg.status === "preparing") {
        const badge = q(`yd-status-${idx}`);
        if (badge) badge.textContent = `Instalando ffmpeg (solo la primera vez)… ${Math.round(msg.percent || 0)}%`;
    }
    // Al reintentar, el motivo del fallo anterior deja de aplicar.
    const reason = q(`yd-error-${idx}`);
    if (reason) reason.textContent = "";
    setWave(idx, true);
}

// "Artista - Canción" sin repetir el artista cuando el título ya lo trae.
function songLabel(entry) {
    return !entry.channel || entry.title.includes(" - ") ? entry.title : `${entry.channel} - ${entry.title}`;
}

function handleProgressMsg(msg) {
    const isPlProgress = msg.current != null && msg.total != null && S._plIdxToSingle;

    if (isPlProgress) {
        const singleIdx = S._plIdxToSingle[msg.idx];
        if (singleIdx != null) {
            if (ACTIVE_STATES.includes(msg.status)) {
                showCardActivity(singleIdx, msg);
            } else if (msg.status === "done") {
                setCardStatus(singleIdx, "done");
                setWave(singleIdx, false);
                resetCardProgress(singleIdx);
                if (S.singles[singleIdx]) {
                    S.singles[singleIdx].status    = "done";
                    S.singles[singleIdx].file_path = msg.file_path || null;
                    S.singles[singleIdx].last_saved_title = S.singles[singleIdx].title;
                    applyPendingRenameIfAny(singleIdx);
                }
                if (msg.file_path) {
                    showMoveButton(singleIdx);
                    const db = q(`yd-delete-${singleIdx}`);
                    if (db) { db.style.display = "flex"; db.title = "Eliminar archivo descargado"; }
                    const pb = q(`yd-play-${singleIdx}`);
                    if (pb) pb.style.display = "flex";
                }
                const rb = q(`yd-redown-${singleIdx}`);
                if (rb) rb.style.display = "flex";
            } else if (msg.status === "error") {
                showCardError(singleIdx, msg.message);
            }
        }
    } else {
        // Un token que no corresponde a ninguna tarjeta se ignora.
        let cardIdx = msg.token ? S.singles.findIndex(s => s._dlToken === msg.token) : -1;
        if (cardIdx === -1) {
            if (msg.token) return; // token real que no matchea nada aquí -- no es para esta UI
            cardIdx = S.singles.length - 1; // sin token (compatibilidad) -- mejor esfuerzo de siempre
        }
        if (ACTIVE_STATES.includes(msg.status)) {
            showCardActivity(cardIdx, msg);
        } else if (msg.status === "done") {
            finalizeCardDone(cardIdx, msg.file_path || null, msg.sourceUrl || null);
        } else if (msg.status === "error") {
            showCardError(cardIdx, msg.message);
            // Una descarga que termina en error también "termina" -- mismo criterio que el
            // éxito en finalizeCardDone.
            if (!isOnDescargarTab()) {
                const entry = S.singles[cardIdx];
                const label = entry ? songLabel(entry) : "una canción";
                window.AtelierNotify?.push(`Falló la descarga de "${label}"`);
            }
        }
    }
}

// Se registra UNA sola vez (este script se ejecuta una única vez por
// _loadedUiScripts en main.js). Se filtra por herramienta activa para no
// tocar el DOM si el usuario ya cambió a otra herramienta.
// Descargas en curso para la barra inferior (ver window.AtelierStatus).
const _liveDl = new Map();
function publishDownloadStatus(p) {
    const key = p.token || p.idx;
    if (p.status === "downloading") _liveDl.set(key, Number(p.percent) || 0);
    else if (p.status === "processing") _liveDl.set(key, 100);
    else if (p.status === "done" || p.status === "error") { _liveDl.delete(key); publishFolderContext(); }
    const pcts = [..._liveDl.values()];
    window.AtelierStatus?.set("dl", {
        active: pcts.length,
        queued: _dlQueue.length,
        pct: pcts.length ? pcts.reduce((a, b) => a + b, 0) / pcts.length : 0,
    });
}

listen("dl-progress", e => {
    publishDownloadStatus(e.payload);
    // Con herramientas persistentes (ver main.js) esta UI permanece montada
    // (oculta) en segundo plano, así que las descargas deben seguir
    // actualizando su estado aunque no estés viendo esta herramienta.
    if (!S.tool) return;
    handleProgressMsg({
        idx: e.payload.idx,
        title: e.payload.title,
        status: e.payload.status,
        current: e.payload.current,
        total: e.payload.total,
        file_path: e.payload.filePath,
        message: e.payload.message,
        percent: e.payload.percent,
        eta: e.payload.eta,
        token: e.payload.token,
        sourceUrl: e.payload.sourceUrl,
    });
});

// ── Acciones ───────────────────────────────────────────────────────────────────

function doFetch() {
    const url = q("yd-url").value.trim();
    if (!url || S.fetching || S.downloading) return;
    S.url      = url;
    S.fetching = true;
    S.isPlaylist = false; // si veníamos del menú de playlist, volvemos a singles

    // Si lo escrito no tiene pinta de URL (p. ej. "Bad Bunny - Titi
    // Me Preguntó"), se manda como búsqueda en vez de intentar leerlo como
    // link: yt-dlp resuelve "ytsearch1:..." solo, y de ahí en más el resto
    // del flujo (incluida la búsqueda multi-fuente del backend) es idéntico
    // a cuando se pega un link real.
    const isSearch = !looksLikeUrl(url);
    const queryForFetch = isSearch ? `ytsearch1:${url}` : url;
    const initialPlatform = isSearch ? "Búsqueda" : detectPlatform(url);

    const fb = q("yd-fetch-btn");
    S._fetchCancelled = false;
    setFetchBusy(fb, true);

    let activatedIdx;
    const topIdx   = S.singles.length - 1;
    const topEntry = S.singles[topIdx];
    if (topIdx >= 0 && topEntry && topEntry.skeleton) {
        activatedIdx = topIdx;
        const card = q(`yd-card-${topIdx}`);
        if (card) { card.style.animation = ""; card.classList.add("active"); }
        const badge = card && card.querySelector(".yd-badge");
        if (badge) badge.textContent = initialPlatform;
    } else {
        pushSkeletonCard(initialPlatform, true);
        activatedIdx = S.singles.length - 1;
        const newCard = q(`yd-card-${activatedIdx}`);
        if (newCard) newCard.classList.add("active");
    }
    showSinglesArea();

    invoke("dl_fetch_info", { url: queryForFetch, smartSearch: effectiveSmartSearch(), job: "fetch" }).then(msg => {
        S.fetching = false;
        S.platform = msg.platform||"Web";
        setFetchBusy(fb, false);

        if (msg.is_playlist) {
            // Esta card solo existía como "suposición" de que sería un
            // single mientras se analizaba la URL. Al resultar playlist,
            // nunca se usa: hay que quitarla o se queda animando (shimmer)
            // detrás del menú de selección para siempre.
            removeSkeletonPlaceholder(activatedIdx);

            S.isPlaylist    = true;
            S.tracks        = msg.tracks||[];
            S.playlistTitle = msg.playlist_title||"Playlist";
            S.selected      = new Set(S.tracks.map(t=>t.idx));
            renderPlaylist();
        } else {
            S.isPlaylist = false;
            const entry = {
                skeleton:          false,
                title:             msg.title||"",
                title_raw:         msg.title_raw||"",
                channel:           msg.channel||"",
                duration:          msg.duration||"",
                platform:          msg.platform||"Web",
                url:               msg.track_url || S.url,
                status:            "ready",
                file_path:         null,
                last_saved_title:  msg.title||"",
                source_abr:        (typeof msg.source_abr === "number") ? msg.source_abr : null,
                source_codec:      msg.source_codec || null,
                thumbnail_url:     msg.thumbnail_url || null,
            };

            const cur = S.singles[activatedIdx];
            if (cur && cur.skeleton) {
                S.singles[activatedIdx] = entry;
                fillSkeleton(activatedIdx, entry);
                showSinglesArea();
                checkDuplicateAndProceed(activatedIdx);
            } else {
                showSinglesArea();
                const newIdx = pushRealCard(entry);
                checkDuplicateAndProceed(newIdx);
            }
        }
    }).catch(err => {
        S.fetching = false;
        setFetchBusy(fb, false);
        // Cancelada por el usuario: no es un error, la tarjeta provisional se quita sin más.
        if (S._fetchCancelled || String(err && (err.message || err)) === "Cancelado") {
            S._fetchCancelled = false;
            removeSkeletonPlaceholder(activatedIdx);
            return;
        }
        if (activatedIdx >= 0) {
            setCardStatus(activatedIdx,"error"); setWave(activatedIdx,false);
            // El motivo del error se muestra en la tarjeta y como tooltip de la
            // placa.
            const msg = (err && (err.message || err)) || "Error desconocido";
            const badge = q(`yd-status-${activatedIdx}`);
            if (badge) badge.title = String(msg);
            const card = q(`yd-card-${activatedIdx}`);
            const titleEl = card && card.querySelector(".yd-title-edit, .yd-track-title");
            if (titleEl) {
                if ("value" in titleEl) titleEl.value = String(msg);
                else titleEl.textContent = String(msg);
            }
            const db = q(`yd-delete-${activatedIdx}`);
            if (db) db.style.display = "flex";
        }
    });
}

// Si ya existe algo parecido en la carpeta de música, se pregunta antes de
// descargar.
async function checkDuplicateAndProceed(cardIdx, onSettled) {
    const entry = S.singles[cardIdx];
    if (!entry) { if (onSettled) onSettled(false); return; }
    setCardStatus(cardIdx, "loading");
    const existing = await findDuplicateInMusicFolder(entry.channel, entry.title);
    if (!S.singles[cardIdx]) { if (onSettled) onSettled(false); return; } // la card se quitó mientras se buscaba
    if (existing) {
        showDuplicatePrompt(cardIdx, existing, onSettled);
    } else {
        doDownloadSingle(cardIdx, onSettled);
    }
}

function showDuplicatePrompt(cardIdx, existing, onSettled) {
    setCardStatus(cardIdx, "ready");
    const dup = q(`yd-dup-${cardIdx}`);
    if (!dup) { doDownloadSingle(cardIdx, onSettled); return; }
    const msgEl = dup.querySelector(".yd-dup-msg");
    if (msgEl) {
        const mb = existing.size ? ` (${(existing.size / 1048576).toFixed(1)} MB)` : "";
        msgEl.textContent = existing.exact
            ? `Ya la tienes en tu música: "${existing.name}"${mb}`
            : `Ya tienes algo parecido en tu música: "${existing.name}"${mb}`;
    }
    dup.style.display = "flex";
    dup._onSettled = onSettled || null;
}

// Token por descarga: los eventos de progreso se asocian a su tarjeta.
function genToken() {
    return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

// Las descargas pedidas mientras hay otra en curso esperan su turno.
const _dlQueue = [];
function drainDownloadQueue() {
    while (!S.downloading && _dlQueue.length) {
        const job = _dlQueue.shift();
        const idx = S.singles.indexOf(job.entry);
        if (idx === -1) { if (job.onSettled) job.onSettled(false); continue; }
        doDownloadSingle(idx, job.onSettled);
    }
}

// Cancela la descarga de una tarjeta: si está en cola solo se saca de la cola;
// si ya corre, se aborta el trabajo en Rust (que mata yt-dlp y borra lo parcial).
function cancelCardDownload(card) {
    const entry = S.singles.find(s => s && q(`yd-card-${S.singles.indexOf(s)}`) === card);
    if (!entry) return;
    const idx = S.singles.indexOf(entry);
    const queued = _dlQueue.findIndex(j => j.entry === entry);
    if (queued !== -1) {
        const [job] = _dlQueue.splice(queued, 1);
        setCardStatus(idx, "ready");
        if (job.onSettled) job.onSettled(false);
        return;
    }
    // Las tarjetas de una playlist comparten un solo trabajo; cancelar una cancela el lote.
    const job = entry._dlToken ? `dl:${entry._dlToken}` : (S._plIdxToSingle ? "dl:playlist" : null);
    if (job) invoke("dl_cancel", { job }).catch(() => {});
}

function doDownloadSingle(cardIdx, onSettled) {
    if (S.downloading) {
        const waiting = S.singles[cardIdx];
        if (waiting) { _dlQueue.push({ entry: waiting, onSettled }); setCardStatus(cardIdx, "queued"); }
        else if (onSettled) onSettled(false);
        return;
    }
    S.downloading = true;
    const entry = S.singles[cardIdx];
    if (!entry) { S.downloading = false; if (onSettled) onSettled(false); return; }
    const titleInp   = q(`yd-title-edit-${cardIdx}`);
    const titleClean = (titleInp ? titleInp.value.trim() : entry.title) || entry.title;
    const token = genToken();
    entry._dlToken = token;
    entry.direct = S.directDownload;

    invoke("dl_download", {
        url: entry.url||S.url,
        quality: S.quality,
        format: S.format,
        titleClean,
        tracks: [],
        sourceAbr: entry.source_abr ?? null,
        sourceCodec: entry.source_codec ?? null,
        customFolder: downloadTarget() || null,
        keepExisting: S.directDownload,
        artist: entry.channel || null,
        thumbnailUrl: entry.thumbnail_url || null,
        token,
    })
        .then(finalPath => {
            S.downloading = false;
            S._plIdxToSingle = null;
            // Red de seguridad -- el
            // invoke() de arriba solo resuelve con éxito si el archivo
            // YA se descargó bien (dl_download del lado de Rust recién
            // devuelve Ok(...) después de terminar) -- no hace falta
            // esperar a que el evento "dl-progress" de status "done"
            // también haya llegado y se haya procesado. Se busca la card
            // por token (no por el cardIdx capturado al empezar, que
            // puede haber quedado desactualizado si la lista se reordenó
            // mientras tanto) y solo actúa si esa card TODAVÍA no está en
            // "done" -- si el evento sí llegó primero, esto no hace nada
            // de más.
            const idx = S.singles.findIndex(s => s._dlToken === token);
            if (idx !== -1 && S.singles[idx].status !== "done") {
                finalizeCardDone(idx, typeof finalPath === "string" ? finalPath : null, null);
            }
            if (onSettled) onSettled(true);
            drainDownloadQueue();
        })
        .catch(err => {
            S.downloading = false;
            // Cancelada por el usuario: Rust no emite evento, así que la tarjeta vuelve a "lista" aquí.
            const reason = String((err && err.message) || err);
            const idx = S.singles.findIndex(s => s && s._dlToken === token);
            if (idx !== -1) {
                if (reason === "Cancelado") { resetCardProgress(idx); setCardStatus(idx, "ready"); setWave(idx, false); }
                else showCardError(idx, reason);
            }
            if (onSettled) onSettled(false);
            drainDownloadQueue();
        });
}

// "M:SS" o "H:MM:SS" -> segundos. Devuelve null si no se puede parsear
// (el backend simplemente no filtra por duración en ese caso).
function parseDurationToSecs(s) {
    if (!s) return null;
    const parts = String(s).split(":").map(n => parseInt(n, 10));
    if (parts.some(n => Number.isNaN(n))) return null;
    return parts.reduce((acc, n) => acc * 60 + n, 0);
}

// Redescarga excluyendo la fuente actual, para probar con otra.
function reDownloadSingle(cardIdx) {
    if (S.downloading) return;
    S.downloading = true;
    const entry = S.singles[cardIdx];
    if (!entry) { S.downloading = false; return; }
    const titleInp   = q(`yd-title-edit-${cardIdx}`);
    const titleClean = (titleInp ? titleInp.value.trim() : entry.title) || entry.title;
    const token = genToken();
    entry._dlToken = token;
    entry.direct = S.directDownload;
    setCardStatus(cardIdx, "downloading");
    setWave(cardIdx, true);

    invoke("dl_redownload_and_replace", {
        oldPath: entry.file_path,
        artist: entry.channel || "",
        title: titleClean,
        quality: S.quality,
        format: S.format,
        durationSecs: parseDurationToSecs(entry.duration),
        excludeUrl: entry.url || null,
        token,
    })
        .then(result => {
            S.downloading = false;
            // Misma red de seguridad que
            // doDownloadSingle -- ver el comentario grande ahí.
            const idx = S.singles.findIndex(s => s._dlToken === token);
            if (idx !== -1 && S.singles[idx].status !== "done") {
                finalizeCardDone(idx, result && result.new_path ? result.new_path : null, result && result.source_url ? result.source_url : null);
            }
            drainDownloadQueue();
        })
        .catch(err => {
            // Al cancelar no hay evento y el archivo anterior sigue intacto.
            const reason = String((err && err.message) || err);
            const idx = S.singles.findIndex(s => s && s._dlToken === token);
            if (idx !== -1) {
                if (reason === "Cancelado") { resetCardProgress(idx); setCardStatus(idx, "done"); setWave(idx, false); }
                else showCardError(idx, reason);
            }
            S.downloading = false;
            drainDownloadQueue();
        });
}

function doDownloadPlaylist() {
    if (S.downloading || S.selected.size===0) return;
    S.downloading = true;

    const toDownload = S.tracks.filter(t => S.selected.has(t.idx));

    // Las tarjetas anteriores se conservan al cargar una lista.
    S._plIdxToSingle = {};
    const list = q("yd-singles-list");

    for (let i = toDownload.length - 1; i >= 0; i--) {
        const t = toDownload[i];
        const singleIdx = S.singles.length;
        S._plIdxToSingle[t.idx] = singleIdx;

        const entry = {
            direct:           S.directDownload,
            skeleton:         false,
            title:            t.title || t.title_raw || "",
            title_raw:        t.title_raw || "",
            channel:          t.channel || "",
            duration:         t.duration || "",
            platform:         S.platform || "Web",
            url:              t.url || S.url,
            status:           "queued",
            file_path:        null,
            last_saved_title: t.title || "",
        };
        S.singles.push(entry);

        const card = makeSingleCard(entry, singleIdx);
        if (list) list.insertBefore(card, list.firstChild);
        setCardStatus(singleIdx, "ready");
    }

    S.isPlaylist = false;
    showSinglesArea();

    const q_ = q("yd-dl-pl-btn");
    if (q_) { q_.disabled = true; q_.textContent = "Descargando…"; }
    const listName = S.playlistTitle;
    const listCards = toDownload.map(t => S._plIdxToSingle[t.idx]);

    invoke("dl_download", {
        url: S.url,
        quality: S.quality,
        format: S.format,
        titleClean: "",
        tracks: S.tracks,
        indices: [...S.selected],
        customFolder: downloadTarget() || null,
        keepExisting: S.directDownload,
    }).then(() => {
        S.downloading = false;
        S._plIdxToSingle = null;
        // Los avisos de "terminada" pueden llegar justo después de la respuesta.
        setTimeout(() => writePlaylistFile(listName, listCards.map(i => S.singles[i])), 600);
        if (q_) { q_.disabled = (S.selected.size===0); q_.textContent = "Descargar selección"; }
        // La descarga de playlist entera "terminó" -- una sola notificación para todo el
        // lote (no una por canción, sería spam), y solo si no estás
        // mirando esta pestaña.
        if (!isOnDescargarTab()) {
            window.AtelierNotify?.push(`Se terminó de descargar la playlist "${S.playlistTitle || "seleccionada"}" (${toDownload.length} canción(es))`);
        }
        drainDownloadQueue();
    }).catch(err => {
        const cards = Object.values(S._plIdxToSingle || {});
        S.downloading = false;
        S._plIdxToSingle = null;
        if (q_) { q_.disabled = (S.selected.size===0); q_.textContent = "Descargar selección"; }
        // Las que no llegaron a terminar: al cancelar vuelven a "lista" (no hay
        // evento de Rust para esto); si falló el lote entero, muestran el motivo.
        const reason = String((err && err.message) || err);
        cards.forEach(i => {
            if (!S.singles[i] || S.singles[i].status === "done") return;
            if (reason === "Cancelado") { resetCardProgress(i); setCardStatus(i, "ready"); setWave(i, false); }
            else showCardError(i, reason);
        });
        drainDownloadQueue();
    });
}

// ── API para otras herramientas ──
// API para que otras herramientas (Explorar) envíen descargas aquí.
window.AtelierDownloaderAPI = {
    // entry: { title, title_raw?, channel, url, duration?, thumbnail_url? }.
    // Pasa por dl_fetch_info como el flujo normal. Devuelve Promise<boolean>:
    // false si falla o se descarta por duplicada.
    downloadFromExternal(entry) {
        return new Promise(resolve => {
            if (!S.tool) { resolve(false); return; }
            showSinglesArea();
            const idx = pushSkeletonCard(detectPlatform(entry.url || ""), true);
            invoke("dl_fetch_info", { url: entry.url || "", smartSearch: effectiveSmartSearch(), job: `fetch:${genToken()}` }).then(msg => {
                if (msg.is_playlist) {
                    removeSkeletonPlaceholder(idx);
                    resolve(false);
                    return;
                }
                const full = {
                    skeleton:          false,
                    title:             msg.title || entry.title || "",
                    title_raw:         msg.title_raw || entry.title_raw || entry.title || "",
                    channel:           msg.channel || entry.channel || "",
                    duration:          msg.duration || entry.duration || "",
                    platform:          msg.platform || "Web",
                    url:               msg.track_url || entry.url || "",
                    status:            "ready",
                    file_path:         null,
                    last_saved_title:  msg.title || entry.title || "",
                    source_abr:        (typeof msg.source_abr === "number") ? msg.source_abr : null,
                    source_codec:      msg.source_codec || null,
                    thumbnail_url:     msg.thumbnail_url || entry.thumbnail_url || null,
                };
                S.singles[idx] = full;
                fillSkeleton(idx, full);
                checkDuplicateAndProceed(idx, ok => resolve(!!ok));
            }).catch(() => {
                removeSkeletonPlaceholder(idx);
                resolve(false);
            });
        });
    },
};

})();