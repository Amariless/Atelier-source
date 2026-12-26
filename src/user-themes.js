// Temas importados: el `theme.json` de los temas vivos de Sonora, traducido a las variables de Atelier.
// Solo valores con nombre de una lista cerrada (nada de código ni de CSS suelto, porque terminan en una hoja
// de estilos). Lo que no aplica aquí (barra de reproducción, botón de play, sonidos, transiciones) se ignora.
// Un tema importado se dibuja sobre el tema de Atelier del que "hereda" (`extends`) y cambia lo que traiga.
(() => {
    const CACHE = "atelier-imported-themes";      // fichas, para pintar al arrancar sin esperar al disco
    const OPTIONS = "atelier-theme-options";
    const root = document.documentElement;
    const themes = window.AtelierThemes;

    // Ids de los temas de Sonora -> el tema de Atelier equivalente.
    const BASES = {
        "sonora-dark": "sonora-dark", "sonora-light": "sonora-light", traza: "traza", "nativo-dark": "coral-dark",
        "nativo-light": "coral-light", musgo: "musgo", bit: "bit-light", "bit-dark": "bit-dark", turbo: "turbo",
    };
    // Los ids vienen del archivo: "constructor" no es un tema de la tabla.
    const baseOf = id => (Object.hasOwn(BASES, id ?? "") ? BASES[id] : undefined);
    const FONTS = ["Inter", "Space Grotesk", "Bricolage Grotesque", "Comfortaa", "Fraunces", "IBM Plex Mono", "JetBrains Mono", "Outfit"];
    const COLOR_KEYS = ["background", "surface", "text_primary", "text_secondary", "accent", "border"];
    const ID = /^[a-z0-9][a-z0-9-]{0,40}$/;
    const COLOR = /^(#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})|rgba?\(\s*[\d.\s,%]+\))$/i;
    const FILE = /^[^/\\"'()\n]{1,80}\.(png|jpe?g|webp|cur)$/i;

    const obj = v => (v && typeof v === "object" && !Array.isArray(v) ? v : {});
    const color = v => (typeof v === "string" && COLOR.test(v.trim()) ? v.trim() : undefined);
    const file = v => (typeof v === "string" && FILE.test(v) && !v.startsWith(".") ? v : undefined);
    const oneOf = (v, list) => (list.includes(v) ? v : undefined);
    const number = (v, min, max) => (typeof v === "number" ? Math.min(max, Math.max(min, v)) : undefined);
    // Los nombres se pintan en la interfaz: fuera lo que pueda abrir una etiqueta.
    const label = v => (typeof v === "string" ? v.replace(/[<>&"'`]/g, "").trim().slice(0, 60) : "");
    const clean = o => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
    const group = o => { const c = clean(o); return Object.keys(c).length ? c : undefined; };

    function body(raw) {
        const colors = obj(raw.colors), surfaces = obj(raw.surfaces), fonts = obj(raw.fonts);
        const backdrop = obj(raw.backdrop), cursors = obj(raw.cursors);
        return clean({
            scheme: oneOf(raw.scheme, ["dark", "light"]),
            colors: group(Object.fromEntries(COLOR_KEYS.map(k => [k, color(colors[k])]))),
            surfaces: group({ titlebar: color(surfaces.titlebar), sidebar: color(surfaces.sidebar), playerbar: color(surfaces.playerbar) }),
            fonts: group({ display: oneOf(fonts.display, FONTS), body: oneOf(fonts.body, FONTS) }),
            radius: number(raw.radius, 0, 28),
            controls: oneOf(raw.controls, ["soft", "sharp", "pill"]),
            backdrop: group({
                kind: oneOf(backdrop.kind, ["none", "glow", "horizon", "rain", "image"]),
                image: file(backdrop.image),
                strength: number(backdrop.strength, 0, 1),
            }),
            cursors: group({ default: file(cursors.default), pointer: file(cursors.pointer) }),
        });
    }

    // Una ficha ya validada, o null si ni siquiera tiene nombre e identificador.
    function parse(text) {
        let source;
        try { source = obj(JSON.parse(text)); } catch (e) { return null; }
        const id = typeof source.id === "string" && ID.test(source.id) ? source.id : "";
        const name = label(source.name);
        if (!id || !name) return null;
        const lang = window.AtelierI18n?.lang || "es";
        const options = (Array.isArray(source.options) ? source.options : []).slice(0, 8).flatMap(entry => {
            const o = obj(entry), l = obj(o.label);
            const text = label(typeof o.label === "string" ? o.label : l[lang] ?? l.en ?? Object.values(l)[0]);
            if (typeof o.id !== "string" || !ID.test(o.id) || o.id === "sounds" || !text) return [];
            return [{ id: o.id, label: text, default: o.default === true, on: body(obj(o.on)) }];
        });
        return {
            ...body(source), id, name, options,
            extends: typeof source.extends === "string" && ID.test(source.extends) ? source.extends : undefined,
        };
    }

    // Los grupos (colores, fondo…) se mezclan campo a campo.
    function merge(base, over) {
        const out = { ...base };
        for (const [k, v] of Object.entries(over)) {
            out[k] = v && typeof v === "object" && !Array.isArray(v) && out[k] ? { ...out[k], ...v } : v;
        }
        return out;
    }

    const readJson = (key, fallback) => {
        try { return JSON.parse(window.AtelierPrefs.get(key)) ?? fallback; } catch (e) { return fallback; }
    };
    const optionValues = m => {
        const all = readJson(OPTIONS, {});
        const mine = (Object.hasOwn(all, m.id) && all[m.id]) || {};
        return m.options.map(o => ({ ...o, value: Object.hasOwn(mine, o.id) ? !!mine[o.id] : o.default }));
    };

    let manifests = new Map();

    // La ficha con la de sus padres importados y sus opciones encendidas; y el tema de Atelier de fondo.
    function effective(m) {
        const chain = [m];
        while (chain.length < 5 && chain[0].extends && !baseOf(chain[0].extends)) {
            const parent = manifests.get(chain[0].extends);
            if (!parent || chain.includes(parent)) break;
            chain.unshift(parent);
        }
        let out = {};
        for (const step of chain) {
            const { options, id, name, extends: _, ...own } = step;
            out = merge(out, own);
            for (const o of optionValues(step)) if (o.value) out = merge(out, o.on);
        }
        const bg = out.colors?.background;
        const scheme = out.scheme ?? (bg?.startsWith("#") ? (luminance(bg) > 0.4 ? "light" : "dark") : undefined);
        const base = baseOf(chain[0].extends) ?? (scheme === "light" ? "sonora-light" : "sonora-dark");
        return { ...out, scheme: scheme ?? themes.get(base).scheme, base };
    }

    function luminance(hex) {
        let h = hex.slice(1);
        if (h.length < 6) h = [...h].map(c => c + c).join("");
        const [r, g, b] = [0, 2, 4].map(i => parseInt(h.slice(i, i + 2), 16) / 255)
            .map(c => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
        return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    }
    // Negro o blanco, el que más contraste dé sobre el acento.
    function onColor(c) {
        const hex = c.startsWith("#") ? c : "#" + (c.match(/[\d.]+/g) ?? []).slice(0, 3)
            .map(v => Math.round(+v).toString(16).padStart(2, "0")).join("");
        return luminance(hex) > 0.18 ? "#000000" : "#ffffff";
    }

    // Variables del tema. El mismo selector sirve para la ventana y para su miniatura en Configuración.
    function tokens(id, e) {
        const c = e.colors ?? {}, t = [`color-scheme: ${e.scheme}`];
        const set = (name, value) => value !== undefined && t.push(`${name}: ${value}`);
        set("--bg-base", c.background);
        set("--bg-surface", c.surface);
        if (c.text_primary) {
            set("--text-primary", c.text_primary);
            set("--bg-hover", `color-mix(in srgb, ${c.text_primary} 7%, transparent)`);
            set("--bg-active", `color-mix(in srgb, ${c.text_primary} 11%, transparent)`);
            set("--dot", `color-mix(in srgb, ${c.text_primary} 11%, transparent)`);
        }
        if (c.text_secondary) {
            set("--text-secondary", c.text_secondary);
            set("--text-muted", `color-mix(in srgb, ${c.text_secondary} 82%, var(--bg-base))`);
        }
        if (c.accent) { set("--accent", c.accent); set("--accent-fg", onColor(c.accent)); }
        set("--border", c.border);
        const family = (name, fallback) => `"${name}", ${fallback}`;
        if (e.fonts?.display) set("--font-display", family(e.fonts.display, "system-ui, sans-serif"));
        if (e.fonts?.body) {
            const mono = /Mono/.test(e.fonts.body);
            set("--font", family(e.fonts.body, mono ? "monospace" : "system-ui, sans-serif"));
            set("--font-body", "var(--font)");
        }
        if (e.radius !== undefined) {
            set("--radius-sm", `${Math.round(e.radius / 3)}px`);
            set("--radius", `${Math.round(e.radius * 0.66)}px`);
            set("--radius-lg", `${e.radius}px`);
            set("--sheet-r", `${e.radius}px`);
        }
        if (e.controls === "sharp") { set("--radius-sm", "1px"); set("--radius", "2px"); set("--pill", "2px"); }
        if (e.controls === "pill") set("--pill", "99px");
        return `[data-theme="${e.base}"][data-import="${id}"] { ${t.join("; ")}; }`;
    }

    // Lo que solo afecta a la ventana: superficies, fondo, cursores y botones en píldora.
    function chrome(id, e, files) {
        const at = `html[data-theme="${e.base}"][data-import="${id}"]`;
        const out = [];
        const s = e.surfaces ?? {};
        if (s.titlebar) out.push(`${at} #titlebar { background: ${s.titlebar}; }`);
        if (s.sidebar) out.push(`${at} #sidebar { background: ${s.sidebar}; border-radius: var(--radius); }`);
        if (s.playerbar) out.push(`${at} #statusbar { background: ${s.playerbar}; }`);
        if (e.controls === "pill") out.push(`${at} :is(.ui-btn, .ui-seg, .ui-seg > button, input[type="text"], input[type="search"], select, .tool-item) { border-radius: 99px; }`);
        const b = e.backdrop ?? {}, strength = b.strength ?? 0.6;
        const glow = `color-mix(in srgb, var(--accent) ${Math.round(strength * 45)}%, transparent)`;
        const paint = (image, size) => out.push(`${at} body { background: ${image}, var(--bg-base); background-size: ${size}; }`);
        if (b.kind === "glow") paint(`radial-gradient(60% 55% at 12% 8%, ${glow}, transparent), radial-gradient(50% 50% at 92% 95%, ${glow}, transparent)`, "cover");
        if (b.kind === "horizon") paint(`linear-gradient(to top, ${glow}, transparent 55%)`, "cover");
        if (b.kind === "image" && files.image) {
            const veil = `color-mix(in srgb, var(--bg-base) ${Math.round((1 - strength) * 100)}%, transparent)`;
            paint(`linear-gradient(${veil}, ${veil}), url("${files.image}") center / cover no-repeat`, "auto, cover");
        }
        // Con fondo, la hoja y la barra inferior lo dejan asomar.
        if (b.kind === "glow" || b.kind === "horizon" || (b.kind === "image" && files.image)) {
            out.push(`${at} #content { background: color-mix(in srgb, var(--bg-surface) 80%, transparent); }`);
            if (!s.playerbar) out.push(`${at} #statusbar { background: color-mix(in srgb, var(--bg-surface) 70%, transparent); }`);
        }
        if (files.default) out.push(`${at} body { cursor: url("${files.default}"), auto; }`);
        if (files.pointer) out.push(`${at} :is(button, a, [role="button"], select, .tool-item) { cursor: url("${files.pointer}"), pointer; }`);
        return out.join("\n");
    }

    const style = document.createElement("style");
    style.id = "user-themes";
    document.head.appendChild(style);
    const loaded = new Map(); // "id/archivo" -> data:
    let painting = 0;

    const activeId = () => themes.imported(window.AtelierPrefs.get("atelier-theme"))?.id.slice(5);

    async function paint() {
        const turn = ++painting;
        const active = activeId();
        const all = [...manifests.values()].map(m => ({ m, e: effective(m) }));
        const css = files => all.map(({ m, e }) => tokens(m.id, e) + (m.id === active ? "\n" + chrome(m.id, e, files) : "")).join("\n");
        style.textContent = css({});
        const now = all.find(x => x.m.id === active);
        if (!now) return;
        const wanted = { image: now.e.backdrop?.image, default: now.e.cursors?.default, pointer: now.e.cursors?.pointer };
        const files = {};
        for (const [use, name] of Object.entries(wanted)) {
            if (!name) continue;
            const key = `${active}/${name}`;
            if (!loaded.has(key)) {
                try { loaded.set(key, await window.__TAURI__.core.invoke("theme_file", { id: active, name })); }
                catch (e) { loaded.set(key, ""); } // la ficha nombra un archivo que no vino: sin él
            }
            files[use] = loaded.get(key);
        }
        if (turn === painting && Object.values(files).some(Boolean)) style.textContent = css(files);
    }

    function use(texts) {
        manifests = new Map(texts.map(parse).filter(Boolean).map(m => [m.id, m]));
        themes.register([...manifests.values()].map(m => {
            const e = effective(m);
            return { id: `tema-${m.id}`, label: m.name, scheme: e.scheme, base: e.base };
        }));
        paint();
    }

    let texts = readJson(CACHE, []);
    use(Array.isArray(texts) ? texts : []);

    // El disco manda; lo guardado en el navegador solo evita el destello al arrancar.
    async function refresh() {
        const stored = await window.__TAURI__.core.invoke("theme_list");
        texts = stored.map(t => t.manifest);
        window.AtelierPrefs.set(CACHE, JSON.stringify(texts));
        loaded.clear();
        use(texts);
    }

    window.AtelierUserThemes = {
        refresh,
        repaint: paint,
        options: id => { const m = manifests.get(id.slice(5)); return m ? optionValues(m) : []; },
        setOption(id, option, value) {
            const all = readJson(OPTIONS, {}), mine = id.slice(5);
            all[mine] = { ...all[mine], [option]: value };
            window.AtelierPrefs.set(OPTIONS, JSON.stringify(all));
            use(texts);
        },
        parse,
    };
})();
