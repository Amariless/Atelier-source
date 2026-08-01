// ui.js — Audio Downloader v4 (motor Rust, sin proceso Python persistente)
// NUEVO: lee tools/DescargarMusica/config.json (editable desde Settings >
// Audio Downloader) para la carpeta de descarga y la calidad predeterminada.
// Si el archivo no existe o algún campo falta, cae a los valores de siempre
// (carpeta Downloads del usuario, 320kbps) — no rompe nada si el usuario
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
    url:             "",
    singles:         [],
    _plIdxToSingle:  null,  // mapeo idx_playlist → idx_singles durante descarga de playlist
    customFolder:    "",    // NUEVO: carpeta de descarga desde Settings (vacío = Downloads)
    musicFolder:     "",    // NUEVO: carpeta de música desde Settings (vacío = Música del usuario)
};

const q  = id  => document.getElementById(id);
const convertFileSrc = p => window.__TAURI__.core.convertFileSrc(p);

// ── NUEVO: config.json de Settings ──────────────────────────────────────
async function loadDownloaderConfig() {
    try {
        const toolsDir = await invoke("get_tools_dir");
        const path = `${toolsDir}/${S.tool.id}/config.json`;
        const exists = await invoke("fs_exists", { path });
        if (exists) {
            const bytes = await invoke("fs_read_file", { path });
            const text = new TextDecoder().decode(new Uint8Array(bytes));
            const cfg = JSON.parse(text);
            if (cfg.download_folder && cfg.download_folder.trim()) {
                S.customFolder = cfg.download_folder.trim();
            }
            if (cfg.music_folder && cfg.music_folder.trim()) {
                S.musicFolder = cfg.music_folder.trim();
            }
            if (cfg.default_quality) {
                S.quality = String(cfg.default_quality);
            }
        }
    } catch (e) {
        // Sin config guardada todavía, o error de lectura: se usan los
        // valores por defecto ya inicializados en S.
        console.warn("DescargarMusica: no se pudo cargar config.json:", e);
    }
    // NUEVO: si Settings no tiene una carpeta de música guardada, se usa la
    // carpeta Música del usuario (misma que ya usa "♪ Música") para que la
    // detección de duplicados funcione sin tener que configurar nada antes.
    if (!S.musicFolder) {
        try { S.musicFolder = await invoke("dl_default_music_dir"); }
        catch (e) { /* sin carpeta Música accesible — se omite la detección */ }
    }
}

// ── Reproducción de vista previa (candidatos del buscador Y canciones ya
// descargadas) — un solo <audio> compartido; el botón que lo disparó
// pasa a mostrar "‖" mientras suena. Clic en el mismo botón pausa/reanuda
// en el mismo lugar (no reinicia) -- "detener" no tenía sentido cuando lo
// que se quiere es poder seguir donde estaba.
//
// NUEVO: cuando la reproducción es de una canción ya descargada (card con
// idx real, no del desplegable de búsqueda), la misma barra de progreso
// de la descarga se reutiliza como barra de reproducción -- clic o
// arrastre para buscar, el relleno sigue el avance real del audio.
let _previewAudio    = null;
let _previewBtn      = null;
let _previewCardIdx  = null;

function stopPreview() {
    if (_previewAudio) { try { _previewAudio.pause(); } catch (e) {} _previewAudio.src = ""; }
    if (_previewBtn) { _previewBtn.textContent = "▶"; _previewBtn.classList.remove("playing"); _previewBtn.disabled = false; }
    if (_previewCardIdx != null) {
        const track = q(`yd-progress-track-${_previewCardIdx}`);
        const fill  = q(`yd-progress-${_previewCardIdx}`);
        if (track) { track.classList.remove("active", "yd-progress-track--seek"); track.onmousedown = null; }
        if (fill) fill.style.width = "0%";
    }
    _previewAudio   = null;
    _previewBtn     = null;
    _previewCardIdx = null;
}
function playPreviewFromUrl(btn, src, cardIdx) {
    stopPreview();
    _previewBtn = btn;
    _previewCardIdx = (cardIdx != null) ? cardIdx : null;
    btn.textContent = "‖";
    btn.classList.add("playing");
    _previewAudio = new Audio(src);

    if (_previewCardIdx != null) {
        const track = q(`yd-progress-track-${_previewCardIdx}`);
        const fill  = q(`yd-progress-${_previewCardIdx}`);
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
    _previewAudio.play().catch(() => { if (_previewBtn === btn) stopPreview(); });
}
function togglePauseResume(btn) {
    if (_previewAudio.paused) { _previewAudio.play(); btn.textContent = "‖"; btn.classList.add("playing"); }
    else { _previewAudio.pause(); btn.textContent = "▶"; btn.classList.remove("playing"); }
}

// NUEVO: resolver la URL de stream real (dl_get_stream_url) es lo que más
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

async function onSuggestPlayClick(btn, suggestion) {
    if (_previewBtn === btn && _previewAudio) { togglePauseResume(btn); return; }
    stopPreview();
    const cached = _streamUrlCache.get(suggestion.url);
    if (cached) { playPreviewFromUrl(btn, cached); return; }
    btn.disabled = true;
    btn.textContent = "…";
    try {
        const streamUrl = await invoke("dl_get_stream_url", { url: suggestion.url });
        _streamUrlCache.set(suggestion.url, streamUrl);
        btn.disabled = false;
        playPreviewFromUrl(btn, streamUrl);
    } catch (e) {
        btn.disabled = false;
        btn.textContent = "▶";
    }
}
function onCardPlayClick(idx) {
    const btn = q(`yd-play-${idx}`);
    const entry = S.singles[idx];
    if (!btn || !entry || !entry.file_path) return;
    if (_previewBtn === btn && _previewAudio) { togglePauseResume(btn); return; }
    playPreviewFromUrl(btn, convertFileSrc(entry.file_path), idx);
}

// ── NUEVO: detección de duplicados en la carpeta de música antes de
// descargar — compara "artista - título" normalizado (sin tildes,
// mayúsculas, ni puntuación) contra los nombres de archivo ya existentes.
function normalizeForCompare(s) {
    return (s || "").toLowerCase()
        .normalize("NFD").replace(/[̀-ͯ]/g, "")
        .replace(/[^a-z0-9]+/g, " ").trim();
}
const AUDIO_EXT_RE = /\.(mp3|flac|m4a|wav|ogg|aac|opus)$/i;
async function findDuplicateInMusicFolder(artist, title) {
    const folder = (S.musicFolder || "").trim();
    if (!folder || !title) return null;
    let entries;
    try { entries = await invoke("fs_read_dir", { path: folder }); }
    catch (e) { return null; }
    const wantFull  = normalizeForCompare(`${artist||""} - ${title}`);
    const wantTitle = normalizeForCompare(title);
    for (const e of entries) {
        if (!e.isFile || !AUDIO_EXT_RE.test(e.name)) continue;
        const norm = normalizeForCompare(e.name.replace(AUDIO_EXT_RE, ""));
        if (!norm) continue;
        if (norm === wantFull || norm === wantTitle) return e.name;
        if (wantTitle.length > 3 && norm.includes(wantTitle)) return e.name;
    }
    return null;
}

// ── NUEVO: desplegable de sugerencias mientras se escribe "Artista -
// Canción" — busca en vivo (debounced) y muestra portada + botón de
// reproducción por candidato; clic en la fila (fuera del botón) la elige y
// dispara el análisis/descarga normal con esa URL.
let _suggestDebounce = null;
let _suggestSeq = 0;

function hideSuggestDropdown() {
    const dd = q("yd-suggest-dropdown");
    if (dd) { dd.style.display = "none"; dd.innerHTML = ""; }
}

async function runSuggestSearch(query) {
    const seq = ++_suggestSeq;
    let results;
    try { results = await invoke("dl_search_suggestions", { query }); }
    catch (e) { if (seq === _suggestSeq) hideSuggestDropdown(); return; }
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
            ${s.thumbnail_url ? `<img src="${escHtml(s.thumbnail_url)}" alt="" loading="lazy"/>` : `<span class="yd-suggest-cover-fallback">♪</span>`}
          </div>
          <div class="yd-suggest-info">
            <div class="yd-suggest-title">${escHtml(s.title || s.title_raw || "")}</div>
            <div class="yd-suggest-meta">${escHtml(s.channel || "")}${s.duration ? ` · ${escHtml(s.duration)}` : ""}</div>
          </div>
          <button type="button" class="yd-suggest-play" data-idx="${i}" title="Escuchar">▶</button>
        </div>`).join("");
    dd.style.display = "block";

    dd.querySelectorAll(".yd-suggest-play").forEach(btn => {
        btn.addEventListener("click", e => {
            e.stopPropagation();
            onSuggestPlayClick(btn, items[+btn.dataset.idx]);
        });
    });
    dd.querySelectorAll(".yd-suggest-row").forEach(row => {
        row.addEventListener("click", () => pickSuggestion(items[+row.dataset.idx]));
    });
    prefetchStreamUrls(items);
}

function pickSuggestion(s) {
    stopPreview();
    hideSuggestDropdown();
    const inp = q("yd-url");
    if (!inp) return;
    inp.value = s.url;
    q("yd-plat-icon").textContent = platIcon(detectPlatform(s.url));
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

const PLATFORM_ICONS = {
    "YouTube":"▶","YouTube Music":"♪","Spotify":"●",
    "SoundCloud":"☁","Bandcamp":"B","Deezer":"◈",
    "Tidal":"◇","Twitch":"◉","Web":"⊙","Búsqueda":"🔍",
};
const platIcon = n => PLATFORM_ICONS[n] || "⊙";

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

// NUEVO: permite escribir "Artista - Canción" directo en la barra en vez de
// tener que ir a buscar el link primero — cualquier texto que no tenga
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
<div class="yd-wave" id="yd-wave-${idx}">
  ${Array(12).fill("<span></span>").join("")}
</div>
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
<button class="yd-delete-btn" id="yd-delete-${idx}" title="Quitar de la lista" style="display:none">✕</button>`;
        wireSkeletonDismiss(card, idx);
    } else {
        card.innerHTML = `
<div class="yd-wave" id="yd-wave-${idx}">
  ${Array(12).fill("<span></span>").join("")}
</div>
<div class="yd-track-info">
  <div class="yd-title-row">
    <input class="yd-title-edit" id="yd-title-edit-${idx}"
           value="${escHtml(entry.title)}"
           placeholder="Título…" spellcheck="false">
    <button class="yd-play-btn" id="yd-play-${idx}" title="Reproducir" style="display:none">▶</button>
    <span class="yd-status-badge" id="yd-status-${idx}">listo</span>
  </div>
  <div class="yd-track-meta">
    <span class="yd-badge">${platIcon(entry.platform)} ${entry.platform}</span>
    <span class="yd-dur">${entry.duration||""}</span>
    <span class="yd-raw-title" title="Título original">${escHtml(entry.title_raw||"")}</span>
    ${entry.channel ? `<span class="yd-channel yd-channel--clickable">${escHtml(entry.channel)}</span>` : ""}
  </div>
  <div class="yd-progress-track" id="yd-progress-track-${idx}">
    <div class="yd-progress-fill" id="yd-progress-${idx}"></div>
  </div>
  <div class="yd-dup-prompt" id="yd-dup-${idx}" style="display:none">
    <span class="yd-dup-msg">Ya existe en tu carpeta de música</span>
    <button type="button" class="yd-dup-anyway-btn" id="yd-dup-anyway-${idx}">Descargar de todas formas</button>
    <button type="button" class="yd-dup-discard-btn" id="yd-dup-discard-${idx}">Descartar</button>
  </div>
</div>
<div class="yd-card-actions">
  <button class="yd-move-btn" id="yd-move-${idx}" title="Mover a Música">♪ Música</button>
  <div class="yd-action-row">
    <button class="yd-delete-btn" id="yd-delete-${idx}" title="Eliminar archivo descargado">✕</button>
    <button class="yd-redown-btn" id="yd-redown-${idx}" title="Volver a descargar">↓</button>
  </div>
</div>`;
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

// Animación compartida de "vuela y desaparece hacia la izquierda" — usada
// tanto al eliminar una card con error/sin archivo como al descartar una
// canción marcada como duplicada (mismo gesto visual en los dos casos).
function flyOutAndRemoveCard(card, idx) {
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
                // éxito — la card ya desapareció con la animación
            }).catch(() => {
                // El move falló — la animación ya corrió pero la card aún existe si
                // llegamos aquí antes de que animationend haya limpiado el DOM.
                const failCard = q(`yd-card-${idx}`);
                if (failCard) {
                    const w = failCard.closest(".yd-fly-wrapper");
                    if (w) { w.parentNode.insertBefore(failCard, w); w.remove(); }
                    failCard.style.removeProperty("max-height");
                }
                const mb = q(`yd-move-${idx}`);
                if (mb) { mb.textContent = "♪ Música"; mb.style.pointerEvents = ""; }
            });
        };
    }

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
                // No hay archivo real (descarga fallida / URL inválida) —
                // solo se quita la card, sin tocar disco ni pedir confirmación.
                flyOutAndRemoveCard(card, idx);
                return;
            }

            const ok = window.confirm("¿Eliminar este archivo descargado? No se puede deshacer.");
            if (!ok) return;

            delBtn.disabled = true;
            flyOutAndRemoveCard(card, idx);

            invoke("dl_delete_file", { filePath: fp }).catch(() => {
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
        rdBtn.onclick = () => reDownloadSingle(idx);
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

// Guarda el nuevo título en el archivo ya descargado (rename real en disco).
// FIX (punto 4): si la canción TODAVÍA se está descargando (sin file_path
// todavía), antes esto no hacía nada -- ni renombraba ni recordaba que
// había un cambio pendiente, así que el título tecleado se perdía en
// silencio y quedaba el nombre original al terminar la descarga. Ahora
// guarda el título deseado en _pending_title_after_download; cuando la
// descarga termina y llega el file_path real (ver handleProgressMsg),
// se vuelve a llamar acá con ese título pendiente para aplicarlo recién
// ahí, sin que el usuario tenga que volver a tocar nada.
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

// FIX (punto 4): se llama justo después de que handleProgressMsg marca una
// descarga como terminada (recién ahí hay file_path) -- si mientras
// descargaba se tecleó un título nuevo, acá es donde se aplica de verdad.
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
    const labels = {ready:"listo", loading:"analizando…", downloading:"descargando…", done:"✓", error:"error"};
    const clss   = {ready:"",      loading:"loading",     downloading:"active",         done:"done", error:"error"};
    el.textContent = labels[state]||state;
    el.className   = "yd-status-badge "+(clss[state]||"");
}

function setWave(idx, on) {
    const w = q(`yd-wave-${idx}`);
    if (w) w.classList.toggle("active", on);
}

// NUEVO: barra de progreso real por card — antes solo había una animación
// sin indicar cuánto faltaba. percent/eta llegan de yt-dlp vía dl-progress
// (ver --progress-template en downloader.rs).
function setCardProgress(idx, percent, eta) {
    const track = q(`yd-progress-track-${idx}`);
    const fill  = q(`yd-progress-${idx}`);
    if (fill) fill.style.width = `${Math.max(0, Math.min(100, percent))}%`;
    if (track) track.classList.add("active");
    const el = q(`yd-status-${idx}`);
    if (el) {
        const pct = Math.round(percent);
        el.textContent = eta ? `${pct}% · ${eta}` : `${pct}%`;
        el.className = "yd-status-badge active";
    }
}

function resetCardProgress(idx) {
    const track = q(`yd-progress-track-${idx}`);
    const fill  = q(`yd-progress-${idx}`);
    if (track) track.classList.remove("active");
    if (fill) fill.style.width = "0%";
}

// Convierte una card skeleton en una card real con los datos del entry
function fillSkeleton(idx, entry) {
    const card = q(`yd-card-${idx}`);
    if (!card) return;
    card.classList.remove("skeleton", "active");

    card.innerHTML = `
<div class="yd-wave" id="yd-wave-${idx}">
  ${Array(12).fill("<span></span>").join("")}
</div>
<div class="yd-track-info">
  <div class="yd-title-row">
    <input class="yd-title-edit" id="yd-title-edit-${idx}"
           value="${escHtml(entry.title)}"
           placeholder="Título…" spellcheck="false">
    <button class="yd-play-btn" id="yd-play-${idx}" title="Reproducir" style="display:none">▶</button>
    <span class="yd-status-badge" id="yd-status-${idx}">listo</span>
  </div>
  <div class="yd-track-meta">
    <span class="yd-badge">${platIcon(entry.platform)} ${entry.platform}</span>
    <span class="yd-dur">${entry.duration||""}</span>
    <span class="yd-raw-title" title="Título original">${escHtml(entry.title_raw||"")}</span>
    ${entry.channel ? `<span class="yd-channel yd-channel--clickable">${escHtml(entry.channel)}</span>` : ""}
  </div>
  <div class="yd-progress-track" id="yd-progress-track-${idx}">
    <div class="yd-progress-fill" id="yd-progress-${idx}"></div>
  </div>
  <div class="yd-dup-prompt" id="yd-dup-${idx}" style="display:none">
    <span class="yd-dup-msg">Ya existe en tu carpeta de música</span>
    <button type="button" class="yd-dup-anyway-btn" id="yd-dup-anyway-${idx}">Descargar de todas formas</button>
    <button type="button" class="yd-dup-discard-btn" id="yd-dup-discard-${idx}">Descartar</button>
  </div>
</div>
<div class="yd-card-actions">
  <button class="yd-move-btn" id="yd-move-${idx}" title="Mover a Música">♪ Música</button>
  <div class="yd-action-row">
    <button class="yd-delete-btn" id="yd-delete-${idx}" title="Eliminar archivo descargado">✕</button>
    <button class="yd-redown-btn" id="yd-redown-${idx}" title="Volver a descargar">↓</button>
  </div>
</div>`;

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
    q("yd-pl-platform").textContent = `${platIcon(S.platform)} ${S.platform}`;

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
          <span class="yd-pl-rs" id="yd-rs-${track.idx}"></span>`;
        row.insertBefore(chk, row.firstChild);
        row.addEventListener("click", e => { if(e.target===chk) return; chk.checked=!chk.checked; chk.dispatchEvent(new Event("change")); });
        list.appendChild(row);
    });
    updateSelSummary();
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
      <span class="yd-plat-icon" id="yd-plat-icon">⊙</span>
      <input class="yd-url-input" id="yd-url"
             placeholder="Pegá un link, o escribí Artista - Canción…"
             type="text" autocomplete="off" spellcheck="false"/>
      <button class="yd-icon-btn" id="yd-paste-btn" title="Pegar desde portapapeles">⎘</button>
      <button class="yd-icon-btn" id="yd-clear-btn" title="Limpiar">✕</button>
      <div class="yd-quality-wrap" id="yd-quality-wrap">
        <div class="yd-quality-btn" id="yd-quality-btn">
          <span id="yd-quality-label">320 kbps</span>
          <span class="yd-q-arrow">▼</span>
        </div>
        <div class="yd-quality-menu" id="yd-quality-menu">
          <div class="yd-q-opt" data-val="320">320 kbps</div>
          <div class="yd-q-opt" data-val="256">256 kbps</div>
          <div class="yd-q-opt" data-val="192">192 kbps</div>
          <div class="yd-q-opt" data-val="128">128 kbps</div>
          <div class="yd-q-opt" data-val="96">96 kbps</div>
        </div>
      </div>
      <button class="yd-action-btn" id="yd-fetch-btn">Analizar</button>
    </div>
    <div class="yd-suggest-dropdown" id="yd-suggest-dropdown" style="display:none"></div>
    <div class="yd-supported">
      YouTube · YouTube Music · SoundCloud · Bandcamp · Deezer · Twitch · y más
    </div>
  </div>

  <div class="yd-body">

    <div class="yd-singles-area" id="yd-singles-area">
      <div class="yd-singles-list" id="yd-singles-list"></div>
    </div>

    <div class="yd-playlist" id="yd-playlist" style="display:none">
      <div class="yd-pl-header">
        <div class="yd-pl-meta">
          <span class="yd-badge" id="yd-pl-platform">—</span>
          <span class="yd-pl-title" id="yd-pl-title">Playlist</span>
          <span class="yd-pl-count" id="yd-pl-count"></span>
        </div>
        <div class="yd-pl-controls">
          <button class="yd-ctrl-btn" id="yd-sel-all">Todo</button>
          <button class="yd-ctrl-btn" id="yd-sel-none">Ninguno</button>
          <button class="yd-ctrl-btn" id="yd-sel-inv">Invertir</button>
          <button class="yd-ctrl-btn yd-ctrl-btn--close" id="yd-pl-close" title="Cerrar y volver">✕</button>
        </div>
      </div>
      <div class="yd-tracks-list" id="yd-tracks-list"></div>
      <div class="yd-pl-footer">
        <span class="yd-sel-summary" id="yd-sel-summary">0 seleccionadas</span>
        <button class="yd-action-btn yd-action-btn--primary" id="yd-dl-pl-btn" disabled>
          Descargar selección
        </button>
      </div>
    </div>

  </div>
</div>`;

        q("yd-url").addEventListener("input", function() {
            q("yd-plat-icon").textContent = platIcon(detectPlatform(this.value));
            const val = this.value.trim();
            clearTimeout(_suggestDebounce);
            if (!val || looksLikeUrl(val)) { hideSuggestDropdown(); return; }
            _suggestDebounce = setTimeout(() => runSuggestSearch(val), 280);
        });
        q("yd-url").addEventListener("keydown", e => { if(e.key==="Enter") { hideSuggestDropdown(); doFetch(); } });
        q("yd-paste-btn").addEventListener("click", async () => {
            try {
                const text = await navigator.clipboard.readText();
                q("yd-url").value = text.trim();
                q("yd-plat-icon").textContent = platIcon(detectPlatform(text));
                hideSuggestDropdown();
            } catch(_) {}
        });
        q("yd-clear-btn").addEventListener("click", () => {
            q("yd-url").value = "";
            q("yd-plat-icon").textContent = "⊙";
            q("yd-url").focus();
            hideSuggestDropdown();
        });
        q("yd-fetch-btn").addEventListener("click", () => { hideSuggestDropdown(); doFetch(); });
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
        q("yd-pl-close").addEventListener("click", closePlaylistView);

        // NUEVO: cargar config.json de Settings (carpeta + calidad predeterminada)
        // y reflejar la calidad en el dropdown una vez cargada. Es async y no
        // bloquea el render — si tarda, el usuario simplemente ve 320kbps
        // (el valor de siempre) hasta que la config llegue.
        loadDownloaderConfig().then(() => {
            const opt = qMenu.querySelector(`.yd-q-opt[data-val="${S.quality}"]`);
            if (opt) {
                q("yd-quality-label").textContent = opt.textContent;
                qMenu.querySelectorAll(".yd-q-opt").forEach(o => o.classList.remove("selected"));
                opt.classList.add("selected");
            } else {
                // valor guardado no está entre las opciones fijas — se
                // mantiene igual, la descarga usa S.quality tal cual.
                q("yd-quality-label").textContent = `${S.quality} kbps`;
            }
        });

        // NOTA: ya no se invoca run_tool aquí — no hay proceso persistente
        // que arrancar. fetch_info/download/move/rename son comandos Tauri
        // normales invocados bajo demanda (ver doFetch/doDownload*). Tampoco
        // se pre-crea un skeleton vacío: doFetch() crea el primero cuando
        // hace falta, evitando dejar una card fantasma sin usar.
    },

    // main.js ya no despacha tool-output/tool-done para esta herramienta
    // (nunca llamamos run_tool), así que estos quedan como no-op.
    onOutput() {},
    onDone()   {},
});

// ── Manejo de mensajes de progreso (compartido entre invoke() y el listener) ──

function handleProgressMsg(msg) {
    const isPlProgress = msg.current != null && msg.total != null && S._plIdxToSingle;

    if (isPlProgress) {
        const singleIdx = S._plIdxToSingle[msg.idx];
        if (singleIdx != null) {
            if (msg.status === "downloading") {
                if (typeof msg.percent === "number") {
                    setCardProgress(singleIdx, msg.percent, msg.eta);
                } else {
                    setCardStatus(singleIdx, "downloading");
                }
                setWave(singleIdx, true);
            } else if (msg.status === "done") {
                setCardStatus(singleIdx, "done");
                setWave(singleIdx, false);
                resetCardProgress(singleIdx);
                if (S.singles[singleIdx]) {
                    S.singles[singleIdx].status    = "done";
                    S.singles[singleIdx].file_path = msg.file_path || null;
                    S.singles[singleIdx].last_saved_title = S.singles[singleIdx].title;
                    // FIX (punto 4): recién acá hay file_path -- si se
                    // renombró mientras descargaba, esto aplica ese cambio
                    // pendiente ahora que ya se puede.
                    applyPendingRenameIfAny(singleIdx);
                }
                if (msg.file_path) {
                    const mb = q(`yd-move-${singleIdx}`);
                    if (mb) mb.style.display = "flex";
                    const db = q(`yd-delete-${singleIdx}`);
                    if (db) { db.style.display = "flex"; db.title = "Eliminar archivo descargado"; }
                    const pb = q(`yd-play-${singleIdx}`);
                    if (pb) pb.style.display = "flex";
                }
                const rb = q(`yd-redown-${singleIdx}`);
                if (rb) rb.style.display = "flex";
            } else if (msg.status === "error") {
                setCardStatus(singleIdx, "error");
                setWave(singleIdx, false);
                resetCardProgress(singleIdx);
                const db = q(`yd-delete-${singleIdx}`);
                if (db) { db.style.display = "flex"; db.title = "Quitar de la lista"; }
            }
        }
    } else {
        // FIX (downloader #1/#2): antes se asumía "la última card" -- ver
        // el comentario grande junto a genToken() más abajo. Si el token
        // no matchea ninguna card conocida (evento viejo/de sobra, o un
        // llamado externo como el de Music Metadata Updater que no manda
        // token), se ignora en vez de aplicárselo a cualquiera a ciegas.
        let cardIdx = msg.token ? S.singles.findIndex(s => s._dlToken === msg.token) : -1;
        if (cardIdx === -1) {
            if (msg.token) return; // token real que no matchea nada acá -- no es para esta UI
            cardIdx = S.singles.length - 1; // sin token (compatibilidad) -- mejor esfuerzo de siempre
        }
        if (msg.status === "downloading") {
            if (typeof msg.percent === "number") {
                setCardProgress(cardIdx, msg.percent, msg.eta);
            } else {
                setCardStatus(cardIdx, "downloading");
            }
            setWave(cardIdx, true);
        } else if (msg.status === "done") {
            setCardStatus(cardIdx, "done");
            setWave(cardIdx, false);
            resetCardProgress(cardIdx);
            if (S.singles[cardIdx]) {
                S.singles[cardIdx].status    = "done";
                S.singles[cardIdx].file_path = msg.file_path || null;
                S.singles[cardIdx].last_saved_title = S.singles[cardIdx].title;
                // FIX (downloader #2): si esto vino de un re-descargo, el
                // backend ya usó otra fuente (ver excludeUrl en
                // reDownloadSingle) -- se recuerda cuál para poder
                // excluirla A SU VEZ la próxima vez que se pida "probar
                // otra fuente", en vez de repetir siempre la misma segunda
                // opción.
                if (msg.sourceUrl) S.singles[cardIdx].url = msg.sourceUrl;
                // FIX (punto 4): idem caso de arriba, para descargas
                // sueltas (no playlist).
                applyPendingRenameIfAny(cardIdx);
            }
            if (msg.file_path) {
                const mb = q(`yd-move-${cardIdx}`);
                if (mb) mb.style.display = "flex";
                const db = q(`yd-delete-${cardIdx}`);
                if (db) { db.style.display = "flex"; db.title = "Eliminar archivo descargado"; }
                const pb = q(`yd-play-${cardIdx}`);
                if (pb) pb.style.display = "flex";
            }
            const rb = q(`yd-redown-${cardIdx}`);
            if (rb) rb.style.display = "flex";
        } else if (msg.status === "error") {
            setCardStatus(cardIdx, "error");
            setWave(cardIdx, false);
            resetCardProgress(cardIdx);
            const db = q(`yd-delete-${cardIdx}`);
            if (db) db.style.display = "flex";
        }
    }
}

// Se registra UNA sola vez (este script se ejecuta una única vez por
// _loadedUiScripts en main.js). Se filtra por herramienta activa para no
// tocar el DOM si el usuario ya cambió a otra herramienta.
listen("dl-progress", e => {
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

    // NUEVO: si lo escrito no tiene pinta de URL (p. ej. "Bad Bunny - Titi
    // Me Preguntó"), se manda como búsqueda en vez de intentar leerlo como
    // link — yt-dlp resuelve "ytsearch1:..." solo, y de ahí en más el resto
    // del flujo (incluida la búsqueda multi-fuente del backend) es idéntico
    // a cuando se pega un link real.
    const isSearch = !looksLikeUrl(url);
    const queryForFetch = isSearch ? `ytsearch1:${url}` : url;
    const initialPlatform = isSearch ? "Búsqueda" : detectPlatform(url);

    const fb = q("yd-fetch-btn");
    if (fb) { fb.disabled=true; fb.textContent = isSearch ? "Buscando…" : "Analizando…"; }

    let activatedIdx;
    const topIdx   = S.singles.length - 1;
    const topEntry = S.singles[topIdx];
    if (topIdx >= 0 && topEntry && topEntry.skeleton) {
        activatedIdx = topIdx;
        const card = q(`yd-card-${topIdx}`);
        if (card) { card.style.animation = ""; card.classList.add("active"); }
        const badge = card && card.querySelector(".yd-badge");
        if (badge) badge.textContent = `${platIcon(initialPlatform)} ${initialPlatform}`;
    } else {
        pushSkeletonCard(initialPlatform, true);
        activatedIdx = S.singles.length - 1;
        const newCard = q(`yd-card-${activatedIdx}`);
        if (newCard) newCard.classList.add("active");
    }
    showSinglesArea();

    invoke("dl_fetch_info", { url: queryForFetch }).then(msg => {
        S.fetching = false;
        S.platform = msg.platform||"Web";
        if (fb) { fb.disabled=false; fb.textContent="Analizar"; }

        if (msg.is_playlist) {
            // Esta card solo existía como "suposición" de que sería un
            // single mientras se analizaba la URL. Al resultar playlist,
            // nunca se usa — hay que quitarla o se queda animando (shimmer)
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
        if (fb) { fb.disabled=false; fb.textContent="Analizar"; }
        if (activatedIdx >= 0) {
            setCardStatus(activatedIdx,"error"); setWave(activatedIdx,false);
            const db = q(`yd-delete-${activatedIdx}`);
            if (db) db.style.display = "flex";
        }
    });
}

// NUEVO: antes de arrancar la descarga de un single, se fija si ya existe
// algo parecido en la carpeta de música — si es así, se pausa (no se
// llama a doDownloadSingle todavía) y se muestra el prompt inline de la
// card para que el usuario decida. `onSettled(ok)` es opcional — lo usa
// window.AlejoDownloaderAPI (ver más abajo) para que otra herramienta
// (Explorador de Canciones) sepa cuándo terminó/falló/se descartó.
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

function showDuplicatePrompt(cardIdx, existingName, onSettled) {
    setCardStatus(cardIdx, "ready");
    const dup = q(`yd-dup-${cardIdx}`);
    if (!dup) { doDownloadSingle(cardIdx, onSettled); return; }
    const msgEl = dup.querySelector(".yd-dup-msg");
    if (msgEl) msgEl.textContent = `Ya existe en tu carpeta de música: "${existingName}"`;
    dup.style.display = "flex";
    dup._onSettled = onSettled || null;
}

// FIX (downloader #1/#2): las descargas sueltas (no playlist) mandaban
// siempre idx=0 al backend -- sin ningún significado real -- y el
// frontend, sin nada mejor, asumía "la card MÁS NUEVA de la lista" para
// decidir a cuál actualizarle el progreso. Eso deja de ser cierto en
// cuanto hay más de una card en pantalla (re-descargar una que no es la
// última, por ejemplo): el progreso de esa descarga terminaba
// pisándole el relleno a la card equivocada, con porcentajes saltando
// sin sentido -- la barra "parpadeando". Ahora cada card lleva su propio
// token único (ver _dlToken) que viaja de ida y vuelta en cada evento
// dl-progress, y el matching es por token, no por posición.
function genToken() {
    return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

function doDownloadSingle(cardIdx, onSettled) {
    if (S.downloading) { if (onSettled) onSettled(false); return; }
    S.downloading = true;
    const entry = S.singles[cardIdx];
    if (!entry) { S.downloading = false; if (onSettled) onSettled(false); return; }
    const titleInp   = q(`yd-title-edit-${cardIdx}`);
    const titleClean = (titleInp ? titleInp.value.trim() : entry.title) || entry.title;
    const token = genToken();
    entry._dlToken = token;

    invoke("dl_download", {
        url: entry.url||S.url,
        quality: S.quality,
        titleClean,
        tracks: [],
        sourceAbr: entry.source_abr ?? null,
        customFolder: S.customFolder || null,
        artist: entry.channel || null,
        thumbnailUrl: entry.thumbnail_url || null,
        token,
    })
        .then(() => {
            S.downloading = false;
            S._plIdxToSingle = null;
            if (onSettled) onSettled(true);
        })
        .catch(() => {
            // El error específico de esta pista ya llegó vía dl-progress
            // (status "error"), que ya actualizó la card correspondiente.
            S.downloading = false;
            if (onSettled) onSettled(false);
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

// FIX (downloader #2): "Volver a descargar" llamaba a dl_download con la
// MISMA url ya usada -- si esa fuente había resuelto a la canción
// equivocada, redescargar con la lógica de siempre solo la traía nuevamente
// igual de mal. Ahora usa dl_redownload_and_replace (el motor de búsqueda
// multi-fuente que ya existía pero nunca se llamaba desde acá -- estaba
// muerto para este botón) pasándole excludeUrl con la fuente actual, así
// el backend descarta esa URL de los candidatos y prueba con la siguiente
// mejor opción real.
function reDownloadSingle(cardIdx) {
    if (S.downloading) return;
    S.downloading = true;
    const entry = S.singles[cardIdx];
    if (!entry) { S.downloading = false; return; }
    const titleInp   = q(`yd-title-edit-${cardIdx}`);
    const titleClean = (titleInp ? titleInp.value.trim() : entry.title) || entry.title;
    const token = genToken();
    entry._dlToken = token;
    setCardStatus(cardIdx, "downloading");
    setWave(cardIdx, true);

    invoke("dl_redownload_and_replace", {
        oldPath: entry.file_path,
        artist: entry.channel || "",
        title: titleClean,
        quality: S.quality,
        durationSecs: parseDurationToSecs(entry.duration),
        excludeUrl: entry.url || null,
        token,
    })
        .then(() => {
            S.downloading = false;
        })
        .catch(() => {
            // El error específico ya llegó vía dl-progress (status
            // "error"), que ya actualizó la card correspondiente.
            S.downloading = false;
        });
}

function doDownloadPlaylist() {
    if (S.downloading || S.selected.size===0) return;
    S.downloading = true;

    const toDownload = S.tracks.filter(t => S.selected.has(t.idx));

    // No reseteamos S.singles/list: las cards ya descargadas (de antes de
    // pegar este link de playlist) deben seguir ahí para poder mandarlas
    // a la carpeta de Música o eliminarlas.
    S._plIdxToSingle = {};
    const list = q("yd-singles-list");

    for (let i = toDownload.length - 1; i >= 0; i--) {
        const t = toDownload[i];
        const singleIdx = S.singles.length;
        S._plIdxToSingle[t.idx] = singleIdx;

        const entry = {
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

    invoke("dl_download", {
        url: S.url,
        quality: S.quality,
        titleClean: "",
        tracks: S.tracks,
        indices: [...S.selected],
        customFolder: S.customFolder || null,
    }).then(() => {
        S.downloading = false;
        S._plIdxToSingle = null;
        if (q_) { q_.disabled = (S.selected.size===0); q_.textContent = "Descargar selección"; }
    }).catch(() => {
        S.downloading = false;
        if (q_) { q_.disabled = (S.selected.size===0); q_.textContent = "Descargar selección"; }
    });
}

// ── NUEVO: API pública mínima para que otra herramienta (Explorador de
// Canciones) pueda mandar una descarga acá y que aparezca como una card
// real en esta lista, en vez de reimplementar su propia cola de descargas.
// Todos los ui.js se cargan una sola vez al arrancar la app (ver
// loadToolUi en main.js), así que esto ya existe apenas la app termina de
// iniciar — no hace falta haber visitado esta herramienta primero.
window.AlejoDownloaderAPI = {
    // entry: { title, title_raw?, channel, url, duration?, thumbnail_url? }
    // Devuelve una Promise<boolean> — true si terminó bien, false si falló
    // o el usuario la descartó por ser duplicada.
    //
    // FIX: antes esto descargaba directo de entry.url tal cual (la URL de
    // YouTube que trajo la herramienta que llamó) -- a diferencia de
    // cuando pegás/escribís algo en esta herramienta, nunca pasaba por
    // dl_fetch_info, así que se saltaba la búsqueda multi-fuente
    // (find_best_candidate: YouTube + SoundCloud + Bandcamp en paralelo,
    // se queda con la de mejor bitrate real) y bajaba la fuente que le
    // tocara a esa URL puntual, sin comparar con nada. Ahora pasa por el
    // mismo dl_fetch_info que usa el flujo normal, con una card skeleton
    // mientras tanto -- misma calidad, venga de donde venga la descarga.
    downloadFromExternal(entry) {
        return new Promise(resolve => {
            if (!S.tool) { resolve(false); return; }
            showSinglesArea();
            const idx = pushSkeletonCard(detectPlatform(entry.url || ""), true);
            invoke("dl_fetch_info", { url: entry.url || "" }).then(msg => {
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