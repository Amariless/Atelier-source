// Tema "Sistema": convierte los colores del escritorio (system_theme.rs) en las
// variables de un tema. Lo que el sistema no diga sale de la paleta Atelier y
// el contraste se comprueba siempre. Se carga en <head> con lo último que se
// leyó, para que no haya destello mientras se vuelve a preguntar.
(() => {
    const KEY = "atelier-system-colors";
    const root = document.documentElement;
    const style = document.createElement("style");
    style.id = "system-theme";
    document.head.appendChild(style);

    const DEFAULTS = {
        dark: {
            base: "#0e1116", surface: "#161a21", text: "#e8ebf2", accent: "#ff6a4d", ink: "255,255,255",
            success: "#43c07b", error: "#f0706a", warning: "#f5a524", hl: "rgba(255,255,255,.08)",
            sheet: "0 1px 0 rgba(0,0,0,.35), 0 2px 0 1px rgba(0,0,0,.12), 0 4px 0 2px rgba(0,0,0,.1), 0 6px 0 4px rgba(0,0,0,.08), 0 8px 0 6px rgba(0,0,0,.05)",
        },
        light: {
            base: "#e9ebf0", surface: "#f7f8fa", text: "#12151c", accent: "#ff6a4d", ink: "18,21,28",
            success: "#17874a", error: "#d64545", warning: "#b9770a", hl: "rgba(255,255,255,.7)",
            sheet: "0 1px 0 rgba(18,21,28,.06), 0 2px 0 1px rgba(18,21,28,.025), 0 4px 0 2px rgba(18,21,28,.02), 0 6px 0 4px rgba(18,21,28,.015), 0 8px 0 6px rgba(18,21,28,.01)",
        },
    };

    const rgb = hex => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16));
    const lum = hex => rgb(hex)
        .map(v => v / 255)
        .map(v => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
        .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
    const ratio = (a, b) => {
        const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
        return (x + 0.05) / (y + 0.05);
    };
    // t es la parte de "a" en la mezcla.
    const mix = (a, b, t) => {
        const [x, y] = [rgb(a), rgb(b)];
        return "#" + x.map((v, i) => Math.round(v * t + y[i] * (1 - t)).toString(16).padStart(2, "0")).join("");
    };
    const worst = (color, bgs) => Math.min(...bgs.map(b => ratio(color, b)));
    // Acerca el color al blanco o al negro lo justo para que se lea sobre todos los fondos.
    function readable(color, bgs, min) {
        const end = worst("#ffffff", bgs) >= worst("#000000", bgs) ? "#ffffff" : "#000000";
        for (let i = 0; i <= 20; i++) {
            const c = mix(end, color, i / 20);
            if (worst(c, bgs) >= min) return c;
        }
        return end;
    }

    function palette(s) {
        // El fondo que diga el sistema manda sobre su preferencia de claro u oscuro.
        const dark = s.base ? lum(s.base) < 0.18 : s.dark ?? !!window.matchMedia?.("(prefers-color-scheme: dark)").matches;
        const d = DEFAULTS[dark ? "dark" : "light"];
        const base = s.base || d.base;
        const surface = s.surface || (s.base ? mix("#ffffff", base, dark ? 0.04 : 0.6) : d.surface);
        const bgs = [base, surface];
        const text = readable(s.text || d.text, bgs, 4.5);
        const accent = readable(s.accent || d.accent, bgs, 3);
        return {
            scheme: dark ? "dark" : "light", d, base, surface, text, accent,
            accentFg: ratio("#ffffff", accent) >= ratio("#000000", accent) ? "#ffffff" : "#000000",
            secondary: readable(mix(text, base, 0.72), bgs, 4.5),
            muted: readable(mix(text, base, 0.56), bgs, 3),
            border: s.border || mix(text, base, 0.16),
            success: readable(d.success, bgs, 3), error: readable(d.error, bgs, 3), warning: readable(d.warning, bgs, 3),
        };
    }

    function css(s) {
        const p = palette(s), ink = p.d.ink;
        return `[data-theme="system"] {
  color-scheme: ${p.scheme};
  --bg-base: ${p.base}; --bg-surface: ${p.surface}; --bg-hover: rgba(${ink},.07); --bg-active: rgba(${ink},.11);
  --accent: ${p.accent}; --accent-fg: ${p.accentFg};
  --text-primary: ${p.text}; --text-secondary: ${p.secondary}; --text-muted: ${p.muted};
  --border: ${p.border}; --success: ${p.success}; --error: ${p.error}; --warning: ${p.warning};
  --dot: rgba(${ink},.11); --sheet-sh: ${p.d.sheet}; --ui-hl: ${p.d.hl};
}`;
    }

    let colors = {};
    try { colors = JSON.parse(localStorage.getItem(KEY)) || {}; } catch (e) { /* se vuelve a leer */ }

    const listeners = new Set();
    function paint(next) {
        // Solo se aceptan colores #rrggbb: terminan dentro de una hoja de estilos.
        colors = { dark: typeof next?.dark === "boolean" ? next.dark : null };
        for (const k of ["base", "surface", "text", "accent", "border"]) {
            if (/^#[0-9a-f]{6}$/i.test(next?.[k] || "")) colors[k] = next[k];
        }
        style.textContent = css(colors);
        try { localStorage.setItem(KEY, JSON.stringify(colors)); } catch (e) { /* vale solo esta sesión */ }
        listeners.forEach(fn => fn());
    }
    style.textContent = css(colors);

    const invoke = (cmd, args) => window.__TAURI__?.core.invoke(cmd, args);
    let watching = false;
    async function refresh() {
        // La vigilancia de cambios solo se enciende si el tema está en uso.
        const watch = root.getAttribute("data-theme") === "system" && !watching;
        watching = watching || watch;
        try { paint(await invoke("system_colors", { watch })); }
        catch (e) { /* sin datos del sistema: queda la paleta propia */ }
    }

    window.__TAURI__?.event.listen("system-colors-changed", e => paint(e.payload));
    window.matchMedia?.("(prefers-color-scheme: dark)").addEventListener?.("change", () => paint(colors));

    window.AtelierSystemTheme = { refresh, palette, onChange: fn => listeners.add(fn) };
})();
