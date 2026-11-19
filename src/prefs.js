// Preferencias de la interfaz (tema, acento, escala, movimiento, posición del riel).
// Se guardan en localStorage y se avisa a quien las observe, también dentro de
// la misma ventana (el evento "storage" nativo solo llega a las demás).
(() => {
    const watchers = new Map(); // clave -> Set<fn>
    const read = key => { try { return localStorage.getItem(key); } catch (e) { return null; } };
    const notify = (key, value) => watchers.get(key)?.forEach(fn => fn(value));

    window.addEventListener("storage", e => { if (e.key) notify(e.key, e.newValue); });

    window.AtelierPrefs = {
        get: (key, fallback = null) => read(key) ?? fallback,
        set(key, value) {
            try { localStorage.setItem(key, String(value)); } catch (e) { /* sin almacenamiento: vale solo esta sesión */ }
            notify(key, String(value));
        },
        // Llama a fn con el valor actual y con cada cambio posterior.
        watch(key, fn) {
            if (!watchers.has(key)) watchers.set(key, new Set());
            watchers.get(key).add(fn);
            fn(read(key));
        },
    };
})();
