// Aplica las preferencias de apariencia (ver prefs.js) a <html>. Se carga en
// <head> para que la ventana se dibuje ya con el tema, la escala y el acento
// elegidos, sin un destello con los valores por defecto.
(() => {
    const prefs = window.AtelierPrefs, root = document.documentElement;
    // La ventana se crea la próxima vez con el fondo del tema en uso (system_theme.rs).
    const rememberBackground = () => {
        const background = getComputedStyle(root).getPropertyValue("--bg-base").trim();
        if (/^#/.test(background)) window.__TAURI__?.core.invoke("window_look_save", { background }).catch(() => {});
    };
    window.AtelierSystemTheme.onChange(rememberBackground);
    let started = false;
    prefs.watch("atelier-theme", id => {
        const theme = window.AtelierThemes.apply(id);
        window.AtelierUserThemes.repaint();
        rememberBackground();
        if (started && theme === "system") window.AtelierSystemTheme.refresh();
    });
    started = true;
    // Una lectura al arrancar para que la miniatura del tema Sistema sea la real.
    window.AtelierSystemTheme.refresh();
    if (window.AtelierThemes.imported(prefs.get("atelier-theme")) || prefs.get("atelier-imported-themes")) {
        // Vuelve a leer las fichas del disco: pueden haber cambiado desde la última vez.
        window.AtelierUserThemes.refresh().then(() => window.AtelierThemes.apply(prefs.get("atelier-theme"))).catch(() => {});
    }
    // "zoom" escala toda la interfaz (íconos, márgenes, texto), no solo la letra.
    prefs.watch("atelier-ui-scale", pct => { root.style.zoom = `${parseInt(pct, 10) > 0 ? parseInt(pct, 10) : 100}%`; });
    // Un acento propio pisa el del tema sin tocar el resto de sus colores.
    prefs.watch("atelier-accent-override", color => { if (color) root.style.setProperty("--accent", color); else root.style.removeProperty("--accent"); });
    // "reduce" y "full" fuerzan el movimiento; sin valor se sigue al sistema.
    prefs.watch("atelier-motion", mode => { if (mode === "reduce" || mode === "full") root.setAttribute("data-motion", mode); else root.removeAttribute("data-motion"); });
    prefs.watch("atelier-sidebar-pos", pos => root.setAttribute("data-sidebar-pos", pos === "right" ? "right" : "left"));
})();
