// ui-controls.js: controles propios que sustituyen a los del navegador
// (deslizador, contador, desplegable con búsqueda, diálogos) y el instalador de
// motores opcionales. Las clases visuales están en ui-kit.css.
//
// Todos se leen igual: el elemento con [data-bind] tiene `.value` y avisa con
// los eventos "input" y "change", como un campo normal.

(function () {
"use strict";

const esc = s => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const ic = (name, cls) => (window.AtelierIcons ? window.AtelierIcons.svg(name, cls) : "");
const t = s => (window.AtelierI18n ? window.AtelierI18n.t(s) : s);
const fold = s => String(s).toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");

// ── Deslizador ──────────────────────────────────────────────────────────
// Pista con relleno y un campo al lado para escribir el valor exacto.
function slider({ bind, value, min, max, step = 1, unit = "", label = "" }) {
    const pct = ((value - min) / (max - min)) * 100;
    return `<span class="ui-slider">
        <input type="range" class="ui-range" data-bind="${bind}" data-num min="${min}" max="${max}" step="${step}" value="${value}" style="--p:${pct}%" aria-label="${esc(label)}">
        <span class="ui-val"><input type="text" inputmode="decimal" value="${value}" data-slider-box aria-label="${esc(label)}">${unit ? `<i>${esc(unit)}</i>` : ""}</span>
    </span>`;
}

function paintRange(el) {
    const min = +el.min || 0, max = +el.max || 100;
    el.style.setProperty("--p", ((el.value - min) / (max - min || 1)) * 100 + "%");
}

document.addEventListener("input", e => {
    const el = e.target;
    if (el.classList?.contains("ui-range")) {
        paintRange(el);
        const box = el.parentElement.querySelector("[data-slider-box]");
        if (box && document.activeElement !== box) box.value = el.value;
    }
}, true);

document.addEventListener("change", e => {
    const box = e.target;
    if (!box.matches?.("[data-slider-box]")) return;
    const range = box.closest(".ui-slider").querySelector(".ui-range");
    const n = parseFloat(String(box.value).replace(",", "."));
    if (Number.isFinite(n)) range.value = n;
    box.value = range.value;
    paintRange(range);
    range.dispatchEvent(new Event("input", { bubbles: true }));
}, true);

// ── Contador ────────────────────────────────────────────────────────────
function stepper({ bind, value, min = 0, max = 9999, label = "" }) {
    return `<span class="ui-step">
        <button type="button" data-step="-1" aria-label="${esc(t("Menos"))}">${ic("minus")}</button>
        <input type="text" inputmode="numeric" data-bind="${bind}" data-num data-min="${min}" data-max="${max}" value="${value}" aria-label="${esc(label)}">
        <button type="button" data-step="1" aria-label="${esc(t("Más"))}">${ic("plus")}</button>
    </span>`;
}

// Lo que se teclea en un contador se corrige antes de que lo lea nadie.
document.addEventListener("change", e => {
    const i = e.target;
    if (!i.matches?.(".ui-step input")) return;
    const lo = +i.dataset.min, hi = +i.dataset.max;
    const n = parseInt(String(i.value).replace(",", "."), 10);
    const v = Math.min(hi, Math.max(lo, Number.isFinite(n) ? n : lo));
    i.value = v;
}, true);

document.addEventListener("click", e => {
    const b = e.target.closest?.(".ui-step button[data-step]");
    if (!b || b.disabled) return;
    const input = b.parentElement.querySelector("input");
    const v = Math.min(+input.dataset.max, Math.max(+input.dataset.min, (parseInt(input.value, 10) || 0) + +b.dataset.step));
    input.value = v;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
});

// ── Menú emergente (desplegables y elegir formato) ──────────────────────
// items: { value, label, hint, group, disabled, badge }
let openPop = null;
function pop(anchor, items, { value, search = false, placeholder = "Buscar", width } = {}) {
    if (openPop) openPop(null);
    return new Promise(resolve => {
        const el = document.createElement("div");
        el.className = "ui-pop";
        el.innerHTML = `${search ? `<div class="ui-inp ui-pop-search">${ic("search")}<input type="text" placeholder="${esc(placeholder)}" autocomplete="off" spellcheck="false"></div>` : ""}
            <div class="ui-pop-list" role="listbox"></div>`;
        // Dentro de un diálogo abierto el menú debe quedar por encima de él.
        (anchor.closest("dialog") || document.body).appendChild(el);
        const list = el.querySelector(".ui-pop-list");
        let shown = [], at = 0;

        function draw(query) {
            const q = fold(query || "");
            shown = items.filter(i => !q || fold(`${i.label} ${i.hint || ""} ${i.keywords || ""} ${t(i.hint || "")}`).includes(q));
            if (q) {
                // Primero lo que empieza por lo escrito.
                shown.sort((a, b) => (fold(b.label).startsWith(q) - fold(a.label).startsWith(q)));
            }
            let group = null;
            list.innerHTML = shown.length ? shown.map((i, n) => {
                const head = !q && i.group && i.group !== group ? `<div class="ui-pop-group">${esc(i.group)}</div>` : "";
                group = i.group;
                return `${head}<button type="button" role="option" class="ui-pop-item${String(i.value) === String(value) ? " on" : ""}${i.disabled ? " off" : ""}" data-n="${n}" aria-selected="${String(i.value) === String(value)}">
                    <span>${esc(i.label)}</span>${i.badge ? `<em>${esc(i.badge)}</em>` : ""}${i.hint ? `<small>${esc(i.hint)}</small>` : ""}</button>`;
            }).join("") : `<div class="ui-pop-none">Sin resultados</div>`;
            at = Math.max(0, shown.findIndex(i => String(i.value) === String(value)));
            if (q) at = 0;
            mark(false);
        }
        function mark(scroll = true) {
            const all = list.querySelectorAll(".ui-pop-item");
            all.forEach((b, n) => b.classList.toggle("cur", n === at));
            if (scroll) all[at]?.scrollIntoView({ block: "nearest" });
        }
        function place() {
            const r = anchor.getBoundingClientRect();
            const w = Math.max(width || 0, r.width, 160);
            el.style.width = Math.min(w, innerWidth - 16) + "px";
            const below = innerHeight - r.bottom - 12, above = r.top - 12;
            const up = below < 240 && above > below;
            el.style.maxHeight = Math.min(360, up ? above : below) + "px";
            el.style.left = Math.max(8, Math.min(r.left, innerWidth - el.offsetWidth - 8)) + "px";
            el.style.top = up ? "" : r.bottom + 4 + "px";
            el.style.bottom = up ? innerHeight - r.top + 4 + "px" : "";
        }
        function done(v) {
            if (openPop !== done) return;
            openPop = null;
            el.remove();
            document.removeEventListener("pointerdown", outside, true);
            document.removeEventListener("keydown", keys, true);
            removeEventListener("resize", cancel);
            if (anchor.isConnected) anchor.focus({ preventScroll: true });
            resolve(v);
        }
        const cancel = () => done(null);
        const outside = e => {
            if (el.contains(e.target)) return;
            if (anchor.contains(e.target)) {
                // Pulsar el botón que lo abrió lo cierra; el clic siguiente no debe volver a abrirlo.
                const eat = ev => { ev.stopPropagation(); ev.preventDefault(); };
                document.addEventListener("click", eat, { capture: true, once: true });
                setTimeout(() => document.removeEventListener("click", eat, true), 600);
            }
            done(null);
        };
        const keys = e => {
            if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); return done(null); }
            if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                e.preventDefault(); e.stopPropagation();
                at = (at + (e.key === "ArrowDown" ? 1 : shown.length - 1)) % (shown.length || 1);
                return mark();
            }
            if (e.key === "Enter") {
                e.preventDefault(); e.stopPropagation();
                if (shown[at]) done(shown[at].value);
            }
            if (e.key === "Tab") done(null);
        };
        list.addEventListener("click", e => {
            const b = e.target.closest("[data-n]");
            if (b) done(shown[+b.dataset.n].value);
        });
        openPop = done;
        draw("");
        place();
        document.addEventListener("pointerdown", outside, true);
        document.addEventListener("keydown", keys, true);
        addEventListener("resize", cancel);
        const input = el.querySelector("input");
        if (input) {
            input.addEventListener("input", () => draw(input.value));
            input.focus();
        } else {
            list.tabIndex = -1;
            list.focus();
        }
        list.querySelector(".cur")?.scrollIntoView({ block: "center" });
    });
}

// ── Desplegable ─────────────────────────────────────────────────────────
// options: [[valor, texto], ...]
function select({ bind, value, options, label = "", num = false }) {
    const cur = options.find(o => String(o[0]) === String(value)) || options[0];
    return `<button type="button" class="ui-dd" data-bind="${bind}" value="${esc(cur?.[0] ?? "")}" ${num ? "data-num" : ""}
        data-options="${esc(JSON.stringify(options))}" aria-haspopup="listbox" aria-label="${esc(label)}"><span>${esc(cur?.[1] ?? "")}</span>${ic("dn")}</button>`;
}

document.addEventListener("click", async e => {
    const b = e.target.closest?.("button.ui-dd[data-options]");
    if (!b || b.disabled) return;
    const options = JSON.parse(b.dataset.options);
    const v = await pop(b, options.map(([value, label]) => ({ value, label })), { value: b.value, search: options.length > 12 });
    if (v === null || !b.isConnected) return;
    b.value = v;
    const found = options.find(o => String(o[0]) === String(v));
    b.querySelector("span").textContent = found ? found[1] : v;
    b.dispatchEvent(new Event("input", { bubbles: true }));
    b.dispatchEvent(new Event("change", { bubbles: true }));
});

// ── Casilla y colores ───────────────────────────────────────────────────
function check({ bind, checked, label }) {
    return `<label class="ui-check"><input type="checkbox" data-bind="${bind}" data-bool ${checked ? "checked" : ""}><span>${esc(label)}</span></label>`;
}

const COLORS = [["#111111", "Negro"], ["#5f6673", "Gris"], ["#d92d20", "Rojo"], ["#1d4ed8", "Azul"], ["#16803c", "Verde"], ["#ffe14d", "Amarillo"], ["#ffffff", "Blanco"]];
function swatches({ bind, value, colors = COLORS }) {
    return `<span class="ui-swatches" role="radiogroup">${colors.map(([c, n]) =>
        `<button type="button" role="radio" class="ui-swatch" style="--c:${c}" data-bind="${bind}" data-swatch value="${c}" title="${esc(n)}" aria-label="${esc(n)}" aria-checked="${c === value}"></button>`).join("")}</span>`;
}

document.addEventListener("click", e => {
    const b = e.target.closest?.(".ui-swatch[data-swatch]");
    if (!b) return;
    b.parentElement.querySelectorAll(".ui-swatch").forEach(x => x.setAttribute("aria-checked", x === b));
    b.dispatchEvent(new Event("input", { bubbles: true }));
    b.dispatchEvent(new Event("change", { bubbles: true }));
});

// ── Diálogos ────────────────────────────────────────────────────────────
// Devuelve el `value` del botón pulsado (null si se cierra sin elegir).
// `onOpen(dlg, close)` permite montar contenido propio.
function dialog({ title, body = "", actions = [], wide = false, onOpen }) {
    return new Promise(resolve => {
        const dlg = document.createElement("dialog");
        dlg.className = "ui-dlg" + (wide ? " wide" : "");
        dlg.innerHTML = `<h2>${esc(title)}</h2><div class="ui-dlg-body">${body}</div>
            <div class="ui-dlg-foot">${actions.map((a, i) => `<button type="button" class="ui-btn${a.kind ? " " + a.kind : ""}" data-i="${i}">${esc(a.label)}</button>`).join("")}</div>`;
        let finished = false;
        const close = v => {
            if (finished) return;
            finished = true;
            dlg.close();
            dlg.remove();
            resolve(v);
        };
        dlg.querySelector(".ui-dlg-foot").addEventListener("click", e => {
            const b = e.target.closest("[data-i]");
            if (!b) return;
            const a = actions[+b.dataset.i];
            const v = a.read ? a.read(dlg) : a.value;
            if (v !== undefined) close(v);
        });
        dlg.addEventListener("keydown", e => {
            if (e.key === "Enter" && e.target.matches("input")) {
                e.preventDefault();
                dlg.querySelector(".ui-dlg-foot .pri")?.click();
            }
            e.stopPropagation();
        });
        dlg.addEventListener("cancel", e => { e.preventDefault(); if (!dlg.dataset.busy) close(null); });
        document.body.appendChild(dlg);
        dlg.showModal();
        onOpen?.(dlg, close);
        (dlg.querySelector("input") || dlg.querySelector(".ui-dlg-foot .pri"))?.focus();
    });
}

// ── Motores opcionales ──────────────────────────────────────────────────
const invoke = (cmd, args) => window.__TAURI__.core.invoke(cmd, args);
let engineCache = null;
async function engines(refresh = false) {
    if (!engineCache || refresh) engineCache = await invoke("engine_list").catch(() => []);
    return engineCache;
}

// Explica qué se va a hacer, pide permiso y lo instala. Devuelve true si quedó
// disponible. Quien no quiera usar el botón tiene la página oficial.
async function installEngine(id) {
    const e = (await engines()).find(x => x.id === id);
    if (!e) return false;
    const choice = await dialog({
        title: `Instalar ${e.name}`,
        body: `<p>${esc(e.adds)}</p>
            <p>${e.download ? "Es un programa gratuito aparte de Atelier. Atelier lo descarga de la publicación oficial del proyecto y lo guarda en su carpeta de datos."
                : e.installable ? "Es un programa gratuito aparte de Atelier. Se instala desde el gestor de paquetes de tu sistema, que lo descarga de internet."
                : "Es un programa gratuito aparte de Atelier. Se instala desde su página oficial."}</p>
            ${!e.installable ? "" : `<p class="ui-dlg-note">${e.download ? "Al instalar aceptas la licencia del programa. Archivo que se descargará:" : "Al instalar aceptas la licencia del programa. Orden que se ejecutará:"}</p><code translate="no">${esc(e.command)}</code>`}`,
        actions: [
            { label: "Cancelar", value: null },
            { label: "Abrir la página oficial", value: "web" },
            ...(e.installable ? [{ label: "Instalar ahora", value: "run", kind: "pri" }] : []),
        ],
    });
    if (choice === "web") {
        await invoke("open_url", { url: e.url }).catch(() => {});
        return false;
    }
    if (choice !== "run") return false;

    let unlisten = null, ok = false;
    await dialog({
        title: `Instalando ${e.name}`,
        body: `<div class="ui-progress indet"><i></i></div><p class="ui-dlg-log" translate="no"></p><p class="ui-dlg-note">Puede tardar unos minutos. Si tu sistema pide permiso o contraseña, es para esta instalación.</p>`,
        actions: [{ label: "Cerrar", read: () => (dlgDone ? "x" : undefined) }],
        onOpen: async (dlg, close) => {
            dlgDone = false;
            const log = dlg.querySelector(".ui-dlg-log");
            const button = dlg.querySelector(".ui-dlg-foot button");
            button.disabled = true;
            dlg.dataset.busy = "1";
            try {
                unlisten = await window.__TAURI__.event.listen("engine-install", ev => {
                    if (ev.payload?.id === id) log.textContent = ev.payload.line;
                });
                await invoke("engine_install", { id });
                const found = (await engines(true)).find(x => x.id === id);
                ok = !!found?.available;
                if (ok) { dlgDone = true; close("ok"); return; }
                log.textContent = t("Se instaló, pero Atelier todavía no lo encuentra. Cierra Atelier y vuelve a abrirlo.");
            } catch (err) {
                log.textContent = String(err);
                log.classList.add("bad");
            }
            dlgDone = true;
            delete dlg.dataset.busy;
            button.disabled = false;
            dlg.querySelector(".ui-progress").remove();
        },
    });
    unlisten?.();
    if (ok) document.dispatchEvent(new CustomEvent("atelier-engines", { detail: id }));
    return ok;
}
let dlgDone = false;

// Controles dibujados con un div (data-kbd): responden a Enter y Espacio.
document.addEventListener("keydown", e => {
    if ((e.key === "Enter" || e.key === " ") && e.target.matches("[data-kbd]")) { e.preventDefault(); e.target.click(); }
});

window.AtelierUI = { esc, slider, stepper, select, check, swatches, pop, dialog, engines, installEngine, COLORS };
})();
