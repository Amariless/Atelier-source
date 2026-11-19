// Aplica las preferencias de apariencia (ver prefs.js) a <html>. Se carga en
// <head> para que la ventana se dibuje ya con el tema, la escala y el acento
// elegidos, sin un destello con los valores por defecto.
(() => {
    const prefs = window.AtelierPrefs, root = document.documentElement;
    prefs.watch("atelier-theme", id => window.AtelierThemes.apply(id));
    // "zoom" escala toda la interfaz (íconos, márgenes, texto), no solo la letra.
    prefs.watch("atelier-ui-scale", pct => { root.style.zoom = `${parseInt(pct, 10) > 0 ? parseInt(pct, 10) : 100}%`; });
    // Un acento propio pisa el del tema sin tocar el resto de sus colores.
    prefs.watch("atelier-accent-override", color => { if (color) root.style.setProperty("--accent", color); else root.style.removeProperty("--accent"); });
    // "reduce" y "full" fuerzan el movimiento; sin valor se sigue al sistema.
    prefs.watch("atelier-motion", mode => { if (mode === "reduce" || mode === "full") root.setAttribute("data-motion", mode); else root.removeAttribute("data-motion"); });
    prefs.watch("atelier-sidebar-pos", pos => root.setAttribute("data-sidebar-pos", pos === "right" ? "right" : "left"));
})();
