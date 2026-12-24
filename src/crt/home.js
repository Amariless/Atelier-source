// Inicio en modo CRT: las categorías y herramientas como menú de consola, dibujado
// en un lienzo que se ve a través del tubo de cool-retro-term (renderer.js). Lo que
// se ve en el lienzo existe también como botones normales, ocultos a la vista, para
// el teclado y los lectores de pantalla. Adaptado del modo consola de Sonora.
// Licencia GPL-3.0-or-later; ver LICENSE.
(() => {
const Crt = window.AtelierCrt;
const root = document.documentElement, prefs = window.AtelierPrefs;
const t = text => window.AtelierI18n.t(text);

const GROUP_ICONS = { Crear: "spark", Archivos: "folder", Utilidades: "gear", Conectar: "link", Propias: "box", "Más": "grid", Pantalla: "monitor" };
const FONTS = {
    TERMINESS_SCALED: ["terminess.woff", 15, 1], BIGBLUE_TERMINAL_SCALED: ["bigblue.woff", 12, 1], DEPARTURE_MONO_SCALED: ["departure.woff", 14, 1],
    IBM_VGA_8x16: ["ibm-vga.ttf", 16, 1], IBM_3278: ["ibm-3278.woff", 16, 1], COMMODORE_PET_SCALED: ["pet-me.ttf", 16, 0.5],
    COMMODORE_64_SCALED: ["pet-me-64.ttf", 16, 0.5], APPLE_II_SCALED: ["print-char-21.ttf", 16, 0.5], ATARI_400_SCALED: ["atari-classic.ttf", 16, 0.5],
    HACK: ["hack.woff", 14, 1], FIRA_CODE: ["fira-code.woff", 14, 1], IOSEVKA: ["iosevka.woff", 15, 1], JETBRAINS_MONO: ["jetbrains-mono.woff", 14, 1],
};
const loadedFonts = new Map();
function loadFont(name) {
    const key = FONTS[name] ? name : "TERMINESS_SCALED";
    if (!loadedFonts.has(key)) {
        // Otro nombre que el de themes.css: aquí va sin size-adjust, el ancho lo pone el lienzo.
        const face = new FontFace(`crtc-${key}`, `url("crt/fonts/${FONTS[key][0]}")`);
        document.fonts.add(face);
        loadedFonts.set(key, face.load().catch(e => console.warn("Letra CRT", key, e)));
    }
    return loadedFonts.get(key);
}

const clamp = (v, min, max) => Math.min(max, Math.max(min, v));
let view = null;   // lo que existe mientras el inicio está abierto

function categories() {
    const shell = window.AtelierShell;
    const tools = shell.tools().filter(x => x.id !== "Settings");
    const groups = shell.groupOrder.filter(g => g !== "__fondo");
    const list = groups.map(group => ({
        id: group,
        label: t(group),
        items: () => tools.filter(x => shell.meta(x).group === group).map(x => ({
            id: x.id,
            label: t(x.name),
            desc: t(x.description || ""),
            run: () => { close(); shell.open(x.id); },
        })),
    })).filter(c => c.items().length);
    list.push({ id: "Pantalla", label: t("Pantalla"), items: screenItems });
    return list;
}

function screenItems() {
    const yes = on => t(on ? "Sí" : "No");
    const current = Crt.current();
    const fx = Crt.fxOn(), sound = window.AtelierFx.soundOn();
    return [
        {
            id: "themes", label: t("Tema de pantalla"), detail: current ? t(current.name) : "", expandable: true,
            children: () => Crt.themes.map(th => ({
                id: `theme/${th.id}`, label: t(th.name), marked: th.id === current?.id,
                detail: t(window.AtelierThemes.get(th.id)?.heavy ? "Consume más" : "Ligero"),
                run: () => { prefs.set("atelier-theme", th.id); applyProfile(); },
            })),
        },
        { id: "fx", label: t("Efectos de la pantalla"), detail: yes(fx), run: () => { prefs.set("atelier-theme-fx", fx ? "off" : "on"); applyProfile(); } },
        { id: "sound", label: t("Sonidos del tema"), detail: yes(sound), run: () => { prefs.set("atelier-theme-sound", sound ? "off" : "on"); if (!sound) window.AtelierFx.preview(); } },
        { id: "fps", label: t("Fotogramas por segundo"), detail: String(Crt.fps()), run: () => prefs.set("atelier-crt-fps", String({ 15: 30, 30: 60, 60: 15 }[Crt.fps()])) },
        ...(window.AtelierShell.tools().some(x => x.id === "Settings")
            ? [{ id: "settings", label: t("Configuración"), run: () => { close(); window.AtelierShell.open("Settings"); } }]
            : []),
        { id: "exit", label: t("Salir del inicio CRT"), run: close },
        { id: "credit", label: t("Efecto CRT: cool-retro-term, de Filippo Scognamiglio (GPL-3)") },
    ];
}

function rebuild(keep) {
    const cat = view.categories[view.category];
    const rows = [];
    for (const item of cat.items()) {
        const open = item.expandable && view.open.has(item.id);
        rows.push({ ...item, depth: 0, open });
        if (open) rows.push(...item.children().map(c => ({ ...c, depth: 1, parent: item.id })));
    }
    view.rows = rows;
    const at = rows.findIndex(r => r.id === keep);
    view.selected = clamp(at >= 0 ? at : view.selected, 0, Math.max(0, rows.length - 1));
    paintDom();
    changed();
}

// ── Los botones (teclado y lectores de pantalla) ─────────────────────────
function button(attrs, text) {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = text;
    for (const [k, v] of Object.entries(attrs)) b.setAttribute(k, v);
    return b;
}
function paintDom() {
    const { tabs, list } = view;
    const cat = view.categories[view.category];
    tabs.replaceChildren(...view.categories.map((c, i) => {
        const b = button({ role: "tab", "aria-selected": String(i === view.category), tabindex: "-1", "data-cat": i }, c.label);
        return b;
    }));
    list.setAttribute("aria-label", cat.label);
    list.replaceChildren(...view.rows.map((r, i) => {
        const attrs = { "data-i": i };
        if (r.expandable) attrs["aria-expanded"] = String(!!r.open);
        if (r.marked) attrs["aria-current"] = "true";
        return button(attrs, [r.label, r.detail, r.desc].filter(Boolean).join(". "));
    }));
    focusSelected();
}
function focusSelected() {
    view.list.querySelector(`[data-i="${view.selected}"]`)?.focus({ preventScroll: true });
}

function select(i) {
    const next = clamp(i, 0, view.rows.length - 1);
    if (next === view.selected) return;
    view.selected = next;
    focusSelected();
    Crt.play("move");
    changed();
}
function goTo(i) {
    const next = (i + view.categories.length) % view.categories.length;
    if (next === view.category) return;
    view.slide += next - view.category;
    view.category = next;
    view.selected = 0;
    view.scroll = 0;
    Crt.play("category");
    rebuild();
}
function toggle(row, open) {
    if (open) view.open.add(row.id); else view.open.delete(row.id);
    Crt.play(open ? "open" : "back");
    view.unfold = open ? 0 : 1;
    rebuild(row.id);
}
function activate(i = view.selected) {
    const row = view.rows[i];
    if (!row) return;
    view.selected = i;
    if (row.expandable) return toggle(row, !row.open);
    if (!row.run) return;
    Crt.play("select");
    row.run();
    if (view) rebuild(row.id);
}
function collapse() {
    const row = view.rows[view.selected];
    const target = row?.open ? row : view.rows.find(r => r.id === row?.parent);
    if (!target) return false;
    toggle(target, false);
    return true;
}

// ── Dibujo ───────────────────────────────────────────────────────────────
const iconCache = new Map();
function iconImage(name) {
    let image = iconCache.get(name);
    if (!image) {
        image = new Image();
        image.onload = changed;
        const svg = window.AtelierIcons.svg(name).replace("<svg", '<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48" fill="none" stroke="#fff" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"');
        image.src = `data:image/svg+xml,${encodeURIComponent(svg)}`;
        iconCache.set(name, image);
    }
    return image;
}

function draw(time) {
    const { source, ctx, face, rows, selected } = view;
    const w = source.width, h = source.height, m = view.margin;
    const hits = (view.hits = []);
    const font = (delta = 0, bold = false) => `${bold ? "700 " : ""}${face.size + delta}px ${face.family}`;
    const measure = s => ctx.measureText(s).width * face.sx;
    const put = (s, x, y) => { ctx.save(); ctx.translate(Math.round(x), y); ctx.scale(face.sx, 1); ctx.fillText(s, 0, 0); ctx.restore(); };
    const fit = (s, width) => {
        if (measure(s) <= width) return s;
        let n = s.length;
        while (n > 0 && measure(`${s.slice(0, n)}…`) > width) n--;
        return `${s.slice(0, n)}…`;
    };
    ctx.clearRect(0, 0, w, h);
    ctx.textBaseline = "middle";
    const left = m, right = w - m;

    ctx.fillStyle = "#fff";
    ctx.textAlign = "left";
    ctx.font = font(1, true);
    put("ATELIER", left, m + 7);
    ctx.textAlign = "right";
    ctx.font = font(-1);
    put(new Date().toLocaleTimeString(window.AtelierI18n.locale, { hour: "2-digit", minute: "2-digit" }), right, m + 7);

    // Categorías: la elegida siempre en el mismo sitio; las demás corren a los lados.
    const anchor = Math.round(Math.max(left + 50, w * 0.2));
    const gap = 96, barY = m + 48;
    view.categories.forEach((c, i) => {
        const x = Math.round(anchor + (i - view.category + view.slide) * gap);
        if (x < left - gap || x > right + gap) return;
        const active = i === view.category;
        const size = active ? 34 : 24;
        ctx.globalAlpha = active ? 1 : 0.45;
        const image = iconImage(GROUP_ICONS[c.id] || "grid");
        if (image.complete && image.naturalWidth) ctx.drawImage(image, x - size / 2, barY - size / 2, size, size);
        ctx.textAlign = "center";
        ctx.font = font(active ? -1 : -3);
        put(c.label, x, barY + 30);
        ctx.globalAlpha = 1;
        hits.push({ x: x - gap / 2, y: barY - 22, w: gap, h: 62, run: () => goTo(i) });
    });

    // Lista, con desplazamiento suave.
    const top = barY + 54, rowH = face.row, footer = rowH + 14;
    const visible = Math.max(1, Math.floor((h - m - footer - top) / rowH));
    const bottom = top + visible * rowH;
    const goal = clamp((selected - Math.floor(visible / 2)) * rowH, 0, Math.max(0, rows.length - visible) * rowH);
    view.goal = goal;
    view.scroll = view.animated && Math.abs(goal - view.scroll) > 0.5 ? view.scroll + (goal - view.scroll) * 0.3 : goal;
    const listX = anchor - 24;
    ctx.save();
    ctx.beginPath();
    ctx.rect(left, top, right - left, bottom - top);
    ctx.clip();
    rows.forEach((row, i) => {
        // Lo recién desplegado baja desde su apartado.
        const unfold = row.depth ? (view.animated ? view.unfold : 1) : 1;
        const y = Math.round(top + i * rowH - view.scroll - (1 - unfold) * rowH);
        if (y > bottom || y + rowH < top) return;
        const x = listX + row.depth * 18;
        const chosen = i === selected;
        ctx.globalAlpha = unfold;
        if (chosen) {
            // Barra tenue con el canto encendido: una barra blanca derramaba su resplandor sobre las letras.
            ctx.fillStyle = "#383838";
            ctx.fillRect(x - 18, y + 1, right - x + 18, rowH - 2);
            ctx.fillStyle = "#fff";
            ctx.fillRect(x - 18, y + 1, 4, rowH - 2);
        }
        ctx.fillStyle = "#fff";
        ctx.font = font(0, chosen);
        ctx.textAlign = "left";
        ctx.globalAlpha = unfold * (chosen ? 1 : row.run || row.expandable ? 0.85 : 0.5);
        const mark = row.expandable ? (row.open ? "▾" : "▸") : row.marked ? "●" : "";
        if (mark) put(mark, x - 14, y + rowH / 2);
        const detail = row.detail || "";
        const detailWidth = detail ? measure(detail) + 16 : 0;
        const label = fit(row.label, right - x - detailWidth - 8);
        put(label, x, y + rowH / 2);
        if (chosen && view.profile.blinkingCursor && view.animated && Math.floor(time * 2) % 2 === 0) {
            ctx.fillRect(x + measure(label) + 4, y + 4, 7 * face.sx, rowH - 8);
        }
        if (detail) {
            ctx.textAlign = "right";
            put(detail, right - 6, y + rowH / 2);
        }
        ctx.globalAlpha = 1;
        if (y >= top - 2 && y + rowH <= bottom + 2) hits.push({ x: x - 18, y, w: right - x + 18, h: rowH, index: i, run: () => activate(i) });
    });
    ctx.restore();

    ctx.fillStyle = "#fff";
    ctx.textAlign = "left";
    ctx.font = font(-1);
    ctx.globalAlpha = 0.7;
    put(fit(rows[selected]?.desc || t("Flechas para moverte, Intro para abrir, Esc para salir"), right - left), left, h - m - rowH / 2);
    ctx.globalAlpha = 1;
    if (rows.length > visible) {
        ctx.textAlign = "right";
        ctx.globalAlpha = 0.45;
        put(`${selected + 1}/${rows.length}`, right, bottom + 6);
        ctx.globalAlpha = 1;
    }
}

function changed() {
    if (!view) return;
    view.dirty = true;
    view.loop.redraw();
}

function frame() {
    const time = (performance.now() - view.started) / 1000;
    if (view.animated) {
        // El contenido solo se redibuja mientras algo se desliza, se despliega o parpadea el cursor.
        const blink = view.profile.blinkingCursor ? Math.floor(time * 2) % 2 : 0;
        const moving = Math.abs(view.slide) > 0.01 || view.unfold < 0.99 || Math.abs(view.goal - view.scroll) > 0.5 || blink !== view.blink;
        view.blink = blink;
        view.slide = Math.abs(view.slide) > 0.01 ? view.slide * 0.7 : 0;
        view.unfold = Math.min(1, view.unfold + (1 - view.unfold) * 0.35 + 0.01);
        if (moving) view.dirty = true;
    } else {
        view.slide = 0;
        view.unfold = 1;
    }
    if (view.dirty) {
        view.dirty = false;
        view.changedAt = time;
        draw(time);
        view.renderer.update(view.source, view.animated ? time : 1);
    } else if (view.animated && !view.restless && time - view.changedAt > 2) {
        // Pantalla sin ruido ni franja: apagado el rastro, no hace falta volver a pintarla.
        return;
    }
    view.renderer.draw(view.animated ? time : 1);
}

function resize() {
    if (!view) return;
    const width = view.el.clientWidth, height = view.el.clientHeight;
    if (!width || !height) return;
    const p = view.profile;
    // El contenido se dibuja a unos 440 puntos de alto, como una pantalla de la época.
    const scale = Math.max(1.5, height / 440);
    view.source.width = Math.round(width / scale);
    view.source.height = Math.round(height / scale);
    // El tubo emborrona de por sí: a tres cuartos de resolución no se nota y cuesta la mitad.
    view.renderer.resize(width, height, 0.75 * Math.min(1, window.devicePixelRatio || 1));
    // El marco y la curvatura se comen los bordes: el contenido se mete hacia dentro.
    view.margin = Math.round(8 + p.margin * 20 + p.screenRadius * 12 + p.screenCurvature * 14 + p.frameSize * 10);
    changed();
}

async function applyProfile() {
    const theme = Crt.current();
    if (!view || !theme) return close();
    const animated = Crt.fxOn() && !Crt.reducedMotion();
    // Sin movimiento, la pantalla queda quieta: sin parpadeo, temblor ni franja.
    const profile = animated ? theme.profile : { ...theme.profile, flickering: 0, jitter: 0, horizontalSync: 0, glowingLine: 0, burnIn: 0 };
    view.profile = profile;
    view.animated = animated;
    // Lo que se mueve solo: con nada de esto, la pantalla quieta no se repinta.
    view.restless = profile.staticNoise > 0 || profile.flickering > 0 || profile.jitter > 0 || profile.horizontalSync > 0
        || (profile.glowingLine > 0 && profile.sweepSpeed > 0);
    view.renderer.setProfile(profile);
    const [, size, width] = FONTS[profile.fontName] || FONTS.TERMINESS_SCALED;
    view.face = { family: `"crtc-${profile.fontName}", monospace`, size, sx: width * profile.fontWidth, row: Math.round(Math.max(14, size) * (1.4 + profile.lineSpacing)) };
    resize();
    view.loop.start(animated);
    await loadFont(profile.fontName);
    changed();
}

// ── Entrada ──────────────────────────────────────────────────────────────
function onKey(e) {
    if (e.ctrlKey || e.altKey || e.metaKey) return;
    const onTab = e.target.getAttribute?.("role") === "tab";
    const actions = {
        ArrowUp: () => select(view.selected - 1),
        ArrowDown: () => select(view.selected + 1),
        PageUp: () => select(view.selected - 8),
        PageDown: () => select(view.selected + 8),
        Home: () => select(0),
        End: () => select(view.rows.length - 1),
        ArrowLeft: () => goTo(view.category - 1),
        ArrowRight: () => goTo(view.category + 1),
        Backspace: () => collapse(),
        Escape: () => { if (!collapse()) close(); },
    };
    if ((e.key === "Enter" || e.key === " ") && !onTab) actions[e.key] = () => activate();
    const action = actions[e.key];
    if (!action) return;
    e.preventDefault();
    e.stopPropagation();
    if ((e.key !== "Enter" && e.key !== " ") || !e.repeat) action();
}
function hitAt(e) {
    const box = view.canvas.getBoundingClientRect();
    const [u, v] = view.renderer.toContent((e.clientX - box.left) / box.width, (e.clientY - box.top) / box.height);
    const x = u * view.source.width, y = v * view.source.height;
    return view.hits.find(z => x >= z.x && x < z.x + z.w && y >= z.y && y < z.y + z.h);
}

// ── Abrir y cerrar ───────────────────────────────────────────────────────
const available = () => !!Crt.current() && Crt.supported();

function open() {
    if (view || !available()) return;
    const el = document.createElement("div");
    el.id = "crt-home";
    el.setAttribute("role", "dialog");
    el.setAttribute("aria-label", t("Inicio CRT"));
    const canvas = document.createElement("canvas");
    canvas.setAttribute("aria-hidden", "true");
    const dom = document.createElement("div");
    dom.className = "crt-sr";
    const tabs = document.createElement("div");
    tabs.setAttribute("role", "tablist");
    tabs.setAttribute("aria-label", t("Categorías"));
    const list = document.createElement("div");
    list.setAttribute("role", "group");
    dom.append(tabs, list);
    const exit = button({ class: "crt-home-exit", title: t("Salir del inicio CRT"), "aria-label": t("Salir del inicio CRT") }, "");
    exit.innerHTML = window.AtelierIcons.svg("x");
    el.append(dom, canvas, exit);
    const source = document.createElement("canvas");
    let renderer = null;
    try {
        renderer = Crt.createRenderer(canvas, changed);
    } catch (e) { console.error(e); }
    if (!renderer) return;
    document.body.appendChild(el);
    view = {
        el, canvas, tabs, list, source, ctx: source.getContext("2d"), renderer,
        loop: Crt.createLoop(() => view && frame()),
        categories: categories(), category: 0, rows: [], selected: 0, open: new Set(), hits: [],
        scroll: 0, goal: 0, slide: 0, unfold: 1, blink: 0, changedAt: 0, restless: true, dirty: true, margin: 16, started: performance.now(), animated: false, profile: null,
        face: { family: "monospace", size: 14, sx: 1, row: 21 }, clock: 0, observer: new ResizeObserver(resize),
        back: document.activeElement,
    };
    root.setAttribute("data-home", "");
    document.getElementById("app")?.setAttribute("inert", "");
    document.getElementById("statusbar")?.setAttribute("inert", "");
    let minute = new Date().getMinutes();
    view.clock = setInterval(() => { const now = new Date().getMinutes(); if (now !== minute) { minute = now; changed(); } }, 1000);
    view.observer.observe(el);
    el.addEventListener("keydown", onKey);
    list.addEventListener("focusin", e => {
        const i = Number(e.target.dataset.i);
        if (i !== view.selected) { view.selected = i; changed(); }
    });
    list.addEventListener("click", e => { const b = e.target.closest("[data-i]"); if (b) activate(Number(b.dataset.i)); });
    tabs.addEventListener("click", e => { const b = e.target.closest("[data-cat]"); if (b) goTo(Number(b.dataset.cat)); });
    exit.addEventListener("click", close);
    canvas.addEventListener("click", e => { hitAt(e)?.run(); focusSelected(); });
    canvas.addEventListener("mousemove", e => {
        const hit = hitAt(e);
        canvas.style.cursor = hit ? "pointer" : "";
        if (hit?.index !== undefined && hit.index !== view.selected) { view.selected = hit.index; focusSelected(); changed(); }
    });
    let wheel = 0;
    canvas.addEventListener("wheel", e => {
        e.preventDefault();
        wheel += e.deltaY;
        const steps = Math.trunc(wheel / 40);
        if (!steps) return;
        wheel -= steps * 40;
        select(view.selected + clamp(steps, -3, 3));
    }, { passive: false });
    canvas.addEventListener("webglcontextlost", close);
    rebuild();
    applyProfile();
}

function close() {
    if (!view) return;
    const { el, loop, renderer, observer, clock, back } = view;
    view = null;
    loop.dispose();
    observer.disconnect();
    clearInterval(clock);
    renderer.dispose();
    el.remove();
    root.removeAttribute("data-home");
    document.getElementById("app")?.removeAttribute("inert");
    document.getElementById("statusbar")?.removeAttribute("inert");
    back?.focus?.();
}

Crt.home = { open, close, isOpen: () => !!view, available };

document.addEventListener("DOMContentLoaded", () => {
    const home = document.getElementById("crt-home-btn");
    const offer = () => home?.classList.toggle("hidden", !available());
    home?.addEventListener("click", () => (view ? close() : open()));
    new MutationObserver(() => {
        offer();
        // Cambió el tema por fuera (configuración, sistema): la pantalla lo sigue.
        if (view && view.profile && !Crt.current()) close();
    }).observe(root, { attributes: true, attributeFilter: ["data-theme"] });
    offer();
});
})();
