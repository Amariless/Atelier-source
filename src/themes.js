// Catálogo de temas. Los colores y formas de cada uno viven en themes.css y las
// temas CRT, en crt/; aquí se declara qué temas existen, cómo se agrupan y cómo se llaman.
// Lo usan main.js (aplicar y validar el tema guardado) y Configuración (selector).
(() => {
    // Temas que consumen más: tienen la pantalla en movimiento (medido, ver docs/CONSUMO-TEMAS.md).
    const HEAVY = new Set([
        "crt-default-amber", "crt-amber-monitor", "crt-green-phosphor", "crt-colour-television", "crt-worn-television", "crt-long-persistence", "crt-monochrome-green", "crt-deep-blue", "crt-eight-bit", "crt-seventy-seven", "crt-home-green", "crt-den-blue", "crt-vga", "crt-neon-cyan", "crt-ghost-terminal", "crt-plasma", "crt-boring",
    ]);

    // toolColors: el acento y el riel siguen al color de cada herramienta.
    const FAMILIES = [
        { id: "atelier",    name: "Atelier",       toolColors: true, themes: [["atelier-light", "Claro", "light"], ["atelier-dark", "Oscuro", "dark"]] },
        // Los colores salen del escritorio (system-theme.js), no de themes.css.
        { id: "sistema",    name: "Sistema",       themes: [["system", "Colores del escritorio", "auto"]] },
        // Los temas de Sonora (colores, letra y radio); su forma propia está en theme-shapes.css.
        { id: "sonora",     name: "Sonora",        themes: [["sonora-light", "Claro", "light"], ["sonora-dark", "Oscuro", "dark"]] },
        { id: "traza",      name: "Traza",         themes: [["traza", "Oscuro", "dark"]] },
        { id: "coral",      name: "Coral",         themes: [["coral-light", "Claro", "light"], ["coral-dark", "Oscuro", "dark"]] },
        { id: "musgo",      name: "Musgo",         themes: [["musgo", "Oscuro", "dark"]] },
        { id: "onebit",     name: "1-bit",         themes: [["bit-light", "Claro", "light"], ["bit-dark", "Oscuro", "dark"]] },
        { id: "turbo",      name: "Turbo",         themes: [["turbo", "Oscuro", "dark"]] },
        { id: "industrial", name: "Industrial",    themes: [["industrial-light", "Claro", "light"], ["industrial-dark", "Oscuro", "dark"]] },
        { id: "mono",       name: "Monocromo",     themes: [["mono-light", "Claro", "light"], ["mono-dark", "Oscuro", "dark"]] },
        // Los 20 temas CRT (crt/data.js): tubo dibujado con WebGL, inicio propio y sonidos.
        { id: "crt",        name: "CRT",           themes: window.AtelierCrtData.themes.map(t => [t.id, t.name, t.id === "crt-e-ink" ? "light" : "dark"]) },
        { id: "catppuccin", name: "Catppuccin",    themes: [["catppuccin-latte", "Latte", "light"], ["catppuccin-mocha", "Mocha", "dark"]] },
        { id: "gruvbox",    name: "Gruvbox",       themes: [["gruvbox-light", "Claro", "light"], ["gruvbox-dark", "Oscuro", "dark"]] },
        { id: "rosepine",   name: "Rosé Pine",     themes: [["rosepine-light", "Alba", "light"], ["rosepine-dark", "Oscuro", "dark"]] },
        { id: "solarized",  name: "Solarized",     themes: [["solarized-light", "Claro", "light"], ["solarized-dark", "Oscuro", "dark"]] },
        { id: "nord",       name: "Nord",          themes: [["nord", "Oscuro", "dark"]] },
        { id: "dracula",    name: "Dracula",       themes: [["dracula", "Oscuro", "dark"]] },
        { id: "tokyonight", name: "Tokyo Night",   themes: [["tokyonight", "Oscuro", "dark"]] },
    ].map(f => ({ ...f, themes: f.themes.map(([id, label, scheme]) => ({ id, label, scheme, family: f.id, heavy: HEAVY.has(id) })) }));

    // Ids de versiones anteriores que se renombraron o se quitaron.
    const LEGACY = {
        industrial: "industrial-dark", onebit: "mono-dark", "onebit-light": "mono-light", "rosepine-dawn": "rosepine-light",
        "macos-modern": "atelier-dark", windows7: "atelier-light", windowsxp: "atelier-light",
        macos9: "atelier-light", leopard: "atelier-dark",
        crt: "crt-default-amber", "crt-green": "crt-green-phosphor", "crt-amber": "crt-amber-monitor",
        // BIOS, Game Boy, Y2K y Vaporwave eran cambios de colores y adornos: se quitaron.
        bios: "atelier-dark", "bios-blue": "atelier-dark", "bios-dark": "atelier-dark", "bios-light": "atelier-light",
        gameboy: "crt-green-phosphor", nes: "crt-green-phosphor", vaporwave: "atelier-dark",
        "y2k-cyan": "atelier-dark", "y2k-pink": "atelier-dark", ps1: "atelier-dark", amiga: "atelier-dark",
    };

    const all = FAMILIES.flatMap(f => f.themes);
    const byId = new Map(all.map(t => [t.id, t]));
    // Temas importados (user-themes.js): cada uno se apoya en un tema de la lista.
    let imported = new Map();
    const prefersDark = () => !!(window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches);

    window.AtelierThemes = {
        families: FAMILIES,
        get: id => byId.get(id) || null,
        imported: id => imported.get(id) || null,
        importedList: () => [...imported.values()],
        register(list) { imported = new Map(list.map(t => [t.id, t])); },
        defaultId: () => (prefersDark() ? "atelier-dark" : "atelier-light"),
        // Un id guardado siempre termina en un tema que existe.
        resolve(id) {
            const next = LEGACY[id] || id;
            return byId.has(next) || imported.has(next) ? next : this.defaultId();
        },
        usesToolColors: id => !!FAMILIES.find(f => f.themes.some(t => t.id === id))?.toolColors,
        // Pone el tema en <html> (un id desconocido cae al predeterminado). Un importado pone el tema
        // en el que se apoya y, aparte, su propio nombre.
        apply(id) {
            const theme = this.resolve(id);
            const own = imported.get(theme);
            const root = document.documentElement;
            if (own) root.setAttribute("data-import", own.id.slice(5));
            else root.removeAttribute("data-import");
            root.setAttribute("data-theme", own?.base ?? theme);
            root.toggleAttribute("data-tool-colors", this.usesToolColors(own?.base ?? theme));
            return theme;
        },
    };
})();
