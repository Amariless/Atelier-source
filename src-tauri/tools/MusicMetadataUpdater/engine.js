// engine.js: Music Metadata Updater v10 (motor 100% Rust)
//
// Este archivo YA NO contiene lógica de negocio (eso vive ahora en
// src-tauri/src/metadata.rs, usando la crate `lofty`). Su único trabajo es
// exponer window.MetadataEngine con la MISMA forma que tenía antes, para que
// ui.js no necesite ningún cambio.
//
// NUEVO (auditoría): se eliminó clearCacheFor: ya no existe un botón de
// "Limpiar caché" en la UI. Forzar un campo específico ya reescribe esa
// entrada del caché directamente (ver metadata.rs::search_all), así que
// borrar todo el caché a mano no aportaba nada adicional.
//
// IMPORTANTE: `invoke` ya viene como parámetro de la función que envuelve a
// engine.js + ui.js (ver main.js): no se redeclara aquí. `listen` no viene
// como parámetro, así que se toma de window.__TAURI__.event (global real).

(function (global) {
    "use strict";

    const { listen } = window.__TAURI__.event;

    // ── helpers base64 <-> Uint8Array (solo para portadas) ──────────────
    function u8ToBase64(bytes) {
        let binary = "";
        for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
        return btoa(binary);
    }
    function base64ToU8(b64) {
        const binary = atob(b64);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
        return bytes;
    }

    // ── escaneo ───────────────────────────────────────────────────────────
    async function scanFolder(folder, onEvent) {
        const unlisten = await listen("md-scan-progress", (e) => {
            onEvent({ type: "scan_progress", done: e.payload.done, total: e.payload.total });
        });
        try {
            const result = await invoke("md_scan_folder", { folder });
            onEvent({ type: "scan_done", songs: result.songs, stats: result.stats });
            return result;
        } finally {
            unlisten();
        }
    }

    // ── actualización masiva ────────────────────────────────────────────
    async function updateFolder(folder, opts, onEvent) {
        const unlisten = await listen("md-update-event", (e) => onEvent(e.payload));
        try {
            return await invoke("md_update_folder", {
                folder,
                mode: (opts && opts.mode) || "online",
                workers: (opts && opts.workers) || 6,
                forceFields: (opts && opts.forceFields && opts.forceFields.length) ? opts.forceFields : null,
            });
        } finally {
            unlisten();
        }
    }

    // ── lectura/escritura puntual (tabla de canciones, modales) ─────────
    async function readTags(path) {
        return await invoke("md_read_tags", { path });
    }

    async function writeTags(path, updates) {
        const payload = Object.assign({}, updates);
        if (payload.cover && payload.cover.data instanceof Uint8Array) {
            payload.cover = { mime: payload.cover.mime, data: u8ToBase64(payload.cover.data) };
        }
        await invoke("md_write_tags", { path, updates: payload });
    }

    async function getCoverBytes(path) {
        const result = await invoke("md_get_cover", { path });
        if (!result) return null;
        return { mime: result.mime, data: base64ToU8(result.data) };
    }

    async function getLyricsText(path) {
        return await invoke("md_get_lyrics", { path });
    }

    // Renombrar el archivo real en disco (pestaña de canciones del escaner).
    async function renameFile(path, newName) {
        return await invoke("md_rename_file", { path, newName });
    }

    // Re-buscar y SOBREESCRIBIR todos los metadatos (álbum/género/año/
    // portada/letra) de una sola canción, usando "Artista - Título" tal
    // como esté el nombre del archivo en ese momento.
    async function updateSingle(path) {
        return await invoke("md_update_single", { path });
    }

    // Archivos cuyo nombre ("Artista - Título") no coincide con sus etiquetas.
    async function nameMismatches(folder) {
        return await invoke("md_name_mismatches", { folder });
    }

    // choice: "name" (escribe las etiquetas desde el nombre) o "tag" (renombra
    // el archivo según las etiquetas). Devuelve la ruta final.
    async function applyNameChoice(path, choice) {
        return await invoke("md_apply_name_choice", { path, choice });
    }

    // Análisis de espectro de audio: opcional, bajo demanda (nunca se
    // llama durante el escaneo normal). Decodifica cada archivo y estima el
    // bitrate "real" a partir de su frecuencia de corte.
    async function analyzeSpectrum(paths, onProgress) {
        const unlisten = await listen("md-spectrum-progress", (e) => {
            if (onProgress) onProgress(e.payload.done, e.payload.total);
        });
        try {
            return await invoke("md_analyze_spectrum", { paths });
        } finally {
            unlisten();
        }
    }

    global.MetadataEngine = {
        scanFolder,
        updateFolder,
        readTags,
        writeTags,
        getCoverBytes,
        getLyricsText,
        renameFile,
        updateSingle,
        nameMismatches,
        applyNameChoice,
        analyzeSpectrum,
        // Ya no dependemos del plugin fs de JS para nada: siempre disponible.
        fsAvailable: () => true,
        httpProxyAvailable: () => true,
    };
})(typeof window !== "undefined" ? window : globalThis);