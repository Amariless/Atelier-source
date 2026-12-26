// Idiomas. El texto en español que está escrito en el código es la clave: cada
// idioma es un JSON en lang/ que lo traduce. Se aplica solo, observando el DOM,
// así que las herramientas no necesitan envolver sus textos. Para lo que no
// pasa por el DOM (notificaciones, bandeja, datos) está AtelierI18n.t().
// Cómo añadir un idioma: docs/TRADUCCIONES.md.
(() => {
    const KEY = "atelier-lang";
    const ATTRS = ["title", "placeholder", "aria-label", "alt", "data-tip", "data-label", "data-placeholder"];
    // Contenido del usuario o código: no se traduce.
    const SKIP = 'script, style, textarea, code, pre, [translate="no"], [contenteditable]:not([contenteditable="false"])';

    const read = path => {
        try {
            const req = new XMLHttpRequest();
            req.open("GET", path, false); // antes del primer pintado
            req.send();
            return JSON.parse(req.responseText);
        } catch (e) { return null; }
    };
    const stored = () => { try { return localStorage.getItem(KEY) || "auto"; } catch (e) { return "auto"; } };

    const languages = read("lang/languages.json") || { es: "Español" };
    const system = (navigator.language || "es").slice(0, 2).toLowerCase();
    const choice = stored();
    // Lo que usaría "Automático": el idioma del sistema si está, y si no, inglés.
    const auto = languages[system] ? system : languages.en ? "en" : "es";
    let lang = choice !== "auto" && languages[choice] ? choice : auto;
    const data = lang === "es" ? null : read(`lang/${lang}.json`);
    if (!data) lang = "es";

    const api = {
        lang,
        choice,
        languages,
        autoName: languages[auto] || "Español",
        locale: data?._meta?.locale || "es-CO",
        strings: data?.strings || {},
        missing: new Set(),
        set(code) { try { localStorage.setItem(KEY, code); } catch (e) {} },
        t: text => text,
        deep: value => value,
    };
    window.AtelierI18n = api;
    document.documentElement.lang = lang;
    if (!data) return;

    // ── Búsqueda ──
    const norm = s => s.replace(/\s+/g, " ").trim();
    const exact = new Map();
    const patterns = [];
    const HOLE = /\{s\d+\}/g;

    for (const [key, value] of Object.entries(api.strings)) {
        exact.set(norm(key), value);
        const holes = key.match(HOLE);
        if (!holes) continue;
        const parts = norm(key).split(HOLE);
        // Un patrón casi sin letras fijas se tragaría cualquier cosa.
        if (parts.join("").replace(/[^\p{L}]/gu, "").length < 3) continue;
        const escaped = parts.map(p => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
        patterns.push({
            regex: new RegExp("^" + escaped.join("([\\s\\S]*?)") + "$"),
            anchor: parts.reduce((a, b) => (b.length > a.length ? b : a)),
            size: parts.join("").length,
            names: holes,
            value,
        });
    }
    // "{s1} Guardar": el hueco suele ser un icono, que en pantalla es otro nodo.
    for (const [key, value] of Object.entries(api.strings)) {
        const k = norm(key).replace(/^\{s\d+\}\s*|\s*\{s\d+\}$/g, "");
        if (k !== norm(key) && k && !/\{s\d+\}/.test(k) && !exact.has(k))
            exact.set(k, value.replace(/^\{s\d+\}\s*|\s*\{s\d+\}$/g, ""));
    }
    patterns.sort((a, b) => b.size - a.size);

    const cache = new Map();
    const lookup = key => {
        let out = exact.get(key);
        if (out !== undefined) return out;
        out = cache.get(key);
        if (out !== undefined) return out;
        out = null;
        for (const p of patterns) {
            if (!key.includes(p.anchor)) continue;
            const m = p.regex.exec(key);
            if (!m) continue;
            out = p.value.replace(HOLE, name => {
                // Lo capturado es más corto que el texto: la recursión termina.
                return translate(m[p.names.indexOf(name) + 1] ?? "");
            });
            break;
        }
        if (cache.size > 4000) cache.clear();
        cache.set(key, out);
        return out;
    };

    const translate = text => {
        if (typeof text !== "string" || !/\p{L}{2}/u.test(text)) return text;
        const key = norm(text);
        const found = lookup(key);
        if (found !== null) return text.match(/^\s*/)[0] + found + text.match(/\s*$/)[0];
        if (text.includes("\n")) {
            const lines = text.split("\n");
            const out = lines.map(l => (lines.length > 1 ? translate(l) : l)).join("\n");
            if (out !== text) return out;
        }
        if (/[áéíóúñ¿¡]/i.test(key) && api.missing.size < 500) api.missing.add(key);
        return text;
    };
    api.t = translate;
    // Datos con texto, como las plantillas de documentos. Las claves no cambian.
    api.deep = value => {
        if (typeof value === "string") return translate(value);
        if (Array.isArray(value)) return value.map(api.deep);
        if (value && typeof value === "object")
            return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, k === "id" ? v : api.deep(v)]));
        return value;
    };

    // ── DOM ──
    const written = new WeakMap(); // nodo de texto -> lo último que se puso
    const skipped = el => el && el.closest && el.closest(SKIP);

    const text = node => {
        const value = node.nodeValue;
        if (written.get(node) === value) return;
        const out = translate(value);
        written.set(node, out);
        if (out !== value) node.nodeValue = out;
    };
    const attribute = (el, name) => {
        const value = el.getAttribute(name);
        if (!value) return;
        const out = translate(value);
        if (out !== value) el.setAttribute(name, out);
    };
    const attributes = el => { for (const name of ATTRS) if (el.hasAttribute(name)) attribute(el, name); };

    // "inside": al recorrer hacia abajo los padres ya se miraron, basta con cada
    // nodo. Subir hasta la raíz desde cada uno pesaba en las listas grandes.
    const walk = (node, inside) => {
        if (node.nodeType === Node.TEXT_NODE) {
            if (inside || !skipped(node.parentElement)) text(node);
            return;
        }
        if (node.nodeType !== Node.ELEMENT_NODE) return;
        // De un campo que se escribe se traducen sus rótulos, nunca su contenido.
        if (node.matches("textarea, [contenteditable=true]")) { if (inside || !skipped(node.parentElement)) attributes(node); return; }
        if (inside ? node.matches(SKIP) : skipped(node)) return;
        attributes(node);
        for (const child of node.childNodes) walk(child, true);
    };

    new MutationObserver(records => {
        for (const r of records) {
            if (r.type === "childList") r.addedNodes.forEach(node => walk(node));
            else if (r.type === "characterData") {
                if (!skipped(r.target.parentElement)) text(r.target);
            } else if (!skipped(r.target.parentElement)) attribute(r.target, r.attributeName);
        }
    }).observe(document.documentElement, {
        subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ATTRS,
    });
    walk(document.documentElement);

    for (const name of ["alert", "confirm", "prompt"]) {
        const native = window[name].bind(window);
        window[name] = (message, ...rest) => native(translate(String(message)), ...rest);
    }
})();
