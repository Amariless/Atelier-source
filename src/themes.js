// Catálogo de temas. Los colores y formas de cada uno viven en themes.css y las
// pieles que cambian la ventana, en themes-live.css; aquí se declara qué temas existen, cómo se agrupan y cómo se llaman.
// Lo usan main.js (aplicar y validar el tema guardado) y Configuración (selector).
(() => {
    // toolColors: el acento y el riel siguen al color de cada herramienta.
    const FAMILIES = [
        { id: "atelier",    name: "Atelier",       toolColors: true, themes: [["atelier-light", "Claro", "light"], ["atelier-dark", "Oscuro", "dark"]] },
        // Los colores salen del escritorio (system-theme.js), no de themes.css.
        { id: "sistema",    name: "Sistema",       themes: [["system", "Colores del escritorio", "auto"]] },
        { id: "industrial", name: "Industrial",    themes: [["industrial-light", "Claro", "light"], ["industrial-dark", "Oscuro", "dark"]] },
        { id: "bios",       name: "BIOS",          themes: [["bios-light", "Claro", "light"], ["bios-blue", "Azul", "dark"], ["bios-dark", "Negro", "dark"]],
          skin: { sound: { wave: "square", tap: [[1000, 0, .03]], open: [[1000, 0, .09]] } } },
        { id: "crt",        name: "CRT",           themes: [["crt-green", "Verde", "dark"], ["crt-amber", "Ámbar", "dark"]],
          skin: { sound: { wave: "sawtooth", tap: [[170, 0, .03]], open: [[90, 0, .06], [1400, .06, .02]] } } },
        { id: "mono",       name: "Monocromo",     themes: [["mono-light", "Claro", "light"], ["mono-dark", "Oscuro", "dark"]] },
        { id: "y2k",        name: "Y2K",           themes: [["y2k-cyan", "Cian", "dark"], ["y2k-pink", "Rosa", "dark"]],
          skin: { sound: { wave: "sine", tap: [[1320, 0, .06]], open: [[880, 0, .1], [1318, .07, .18]] } } },
        { id: "vaporwave",  name: "Vaporwave",     themes: [["vaporwave", "Oscuro", "dark"]],
          skin: { sound: { wave: "triangle", tap: [[660, 0, .08]], open: [[523, 0, .15], [659, .09, .22]] } } },
        { id: "gameboy",    name: "Game Boy",      themes: [["gameboy", "Verde", "dark"]],
          skin: { sound: { wave: "square", tap: [[1046, 0, .04]], open: [[784, 0, .06], [1046, .06, .1]] } } },
        { id: "catppuccin", name: "Catppuccin",    themes: [["catppuccin-latte", "Latte", "light"], ["catppuccin-mocha", "Mocha", "dark"]] },
        { id: "gruvbox",    name: "Gruvbox",       themes: [["gruvbox-light", "Claro", "light"], ["gruvbox-dark", "Oscuro", "dark"]] },
        { id: "rosepine",   name: "Rosé Pine",     themes: [["rosepine-light", "Alba", "light"], ["rosepine-dark", "Oscuro", "dark"]] },
        { id: "solarized",  name: "Solarized",     themes: [["solarized-light", "Claro", "light"], ["solarized-dark", "Oscuro", "dark"]] },
        { id: "nord",       name: "Nord",          themes: [["nord", "Oscuro", "dark"]] },
        { id: "dracula",    name: "Dracula",       themes: [["dracula", "Oscuro", "dark"]] },
        { id: "tokyonight", name: "Tokyo Night",   themes: [["tokyonight", "Oscuro", "dark"]] },
    ].map(f => ({ ...f, themes: f.themes.map(([id, label, scheme]) => ({ id, label, scheme, family: f.id })) }));

    // Ids de versiones anteriores que se renombraron o se quitaron.
    const LEGACY = {
        industrial: "industrial-dark", bios: "bios-blue", crt: "crt-green",
        onebit: "mono-dark", "onebit-light": "mono-light", "rosepine-dawn": "rosepine-light",
        "macos-modern": "atelier-dark", windows7: "atelier-light", windowsxp: "atelier-light",
        macos9: "atelier-light", leopard: "atelier-dark", nes: "gameboy", ps1: "y2k-cyan", amiga: "y2k-cyan",
    };

    const all = FAMILIES.flatMap(f => f.themes);
    const byId = new Map(all.map(t => [t.id, t]));
    const prefersDark = () => !!(window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches);

    window.AtelierThemes = {
        families: FAMILIES,
        // Temas que además cambian la forma de la ventana (themes-live.css).
        skin: id => FAMILIES.find(f => f.themes.some(t => t.id === id))?.skin || null,
        get: id => byId.get(id) || null,
        defaultId: () => (prefersDark() ? "atelier-dark" : "atelier-light"),
        // Un id guardado siempre termina en un tema que existe.
        resolve(id) {
            const next = LEGACY[id] || id;
            return byId.has(next) ? next : this.defaultId();
        },
        usesToolColors: id => !!FAMILIES.find(f => f.themes.some(t => t.id === id))?.toolColors,
        // Pone el tema en <html> (un id desconocido cae al predeterminado).
        apply(id) {
            const theme = this.resolve(id);
            const root = document.documentElement;
            root.setAttribute("data-theme", theme);
            root.toggleAttribute("data-tool-colors", this.usesToolColors(theme));
            return theme;
        },
    };
})();
