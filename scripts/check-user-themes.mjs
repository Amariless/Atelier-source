#!/usr/bin/env node
// Un theme.json importado termina dentro de una hoja de estilos: aquí se le dan fichas rotas o
// malintencionadas y se comprueba que no sale nada que no sea un valor admitido.
// Uso: node scripts/check-user-themes.mjs
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import assert from "node:assert/strict";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = name => readFileSync(join(root, "src", name), "utf8");

function load(manifests, extraPrefs = {}) {
    const prefs = { "atelier-imported-themes": JSON.stringify(manifests), ...extraPrefs };
    const style = {};
    const window = {
        matchMedia: () => ({ matches: false }),
        AtelierPrefs: { get: (k, d = null) => prefs[k] ?? d, set: (k, v) => { prefs[k] = String(v); } },
        __TAURI__: { core: { invoke: async (_, { name }) => `data:image/png;base64,${Buffer.from(name).toString("base64")}` } },
    };
    const document = { documentElement: {}, head: { appendChild() {} }, createElement: () => style };
    new Function("window", "document", read("crt/data.js"))(window, document);
    new Function("window", "document", read("themes.js"))(window, document);
    new Function("window", "document", read("user-themes.js"))(window, document);
    return { window, style };
}
const settle = () => new Promise(r => setTimeout(r, 20));
const json = JSON.stringify;

// 1. Lo que ni siquiera es una ficha se descarta sin romper nada.
{
    const { window, style } = load(["esto no es json", "null", "[]", json({ name: "sin id" }), json({ id: "sin-nombre" }),
        json({ id: '"] body{}', name: "x" }), json({ id: "../fuera", name: "x" })]);
    assert.equal(window.AtelierThemes.importedList().length, 0);
    assert.equal(style.textContent, "");
}

// 2. Valores hostiles: ninguno llega a la hoja.
{
    const mal = "red; } body { display: none } x {";
    const ficha = json({
        id: "hostil", name: '<img src=x onerror=alert(1)>"Hostil"', extends: "constructor",
        colors: { accent: mal, background: "url(https://ejemplo.invalid/x)", surface: "</style><script>", text_primary: "expression(alert(1))", border: "#fff;}" },
        surfaces: { titlebar: mal, sidebar: "url(x)", playerbar: "var(--a)" },
        fonts: { display: "x'; } *{", body: "Comic Sans MS" },
        radius: "40px;}", controls: mal, transitionMs: 1e9,
        backdrop: { kind: "image", image: 'a") } body { x: url("b.png', strength: "1;}" },
        cursors: { default: "../../secreto.png", pointer: "https://ejemplo.invalid/c.png" },
        sounds: { click: "boom.exe" },
        options: [{ id: "constructor", label: "<b>Opción</b>", on: { colors: { accent: mal } } }, { id: "x" }, null, "y"],
        css: "body{display:none}", script: "alert(1)",
    });
    const { window, style } = load([ficha], { "atelier-theme": "tema-hostil" });
    await settle();
    const [tema] = window.AtelierThemes.importedList();
    assert.equal(tema.base, "sonora-dark");
    assert.ok(!/[<>"]/.test(tema.label), tema.label);
    for (const bad of ["display", "ejemplo.invalid", "<", "expression", "alert", "secreto", "Comic", "40px", "var(--a)"]) {
        assert.ok(!style.textContent.includes(bad), `la hoja contiene "${bad}":\n${style.textContent}`);
    }
    assert.deepEqual(window.AtelierUserThemes.options("tema-hostil").map(o => o.value), [false]);
}

// 3. Una ficha válida sí se traduce, con sus opciones y su fondo.
{
    const ficha = json({
        id: "bueno", name: "Bueno", extends: "nativo-light", colors: { accent: "#123456" }, radius: 99,
        backdrop: { kind: "image", image: "fondo.png", strength: 0.5 },
        options: [{ id: "verde", label: { es: "Verde" }, default: true, on: { colors: { accent: "#00ff00" } } }],
    });
    const { window, style } = load([ficha], { "atelier-theme": "tema-bueno" });
    await settle();
    assert.equal(window.AtelierThemes.importedList()[0].base, "coral-light");
    assert.match(style.textContent, /--accent: #00ff00/);
    assert.match(style.textContent, /--radius-lg: 28px/);
    assert.match(style.textContent, /url\("data:image\/png;base64,/);
    window.AtelierUserThemes.setOption("tema-bueno", "verde", false);
    await settle();
    assert.match(style.textContent, /--accent: #123456/);
}

console.log("Temas importados: lo hostil se descarta y lo válido se aplica.");
