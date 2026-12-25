#!/usr/bin/env node
// Comprueba que el temporizador y el Pomodoro cuentan por la hora real y no por
// tics (con el equipo suspendido o la ventana oculta los tics no llegan) y que
// guardar no pisa lo que se haya cambiado desde Configuración.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import assert from "node:assert/strict";

const file = join(dirname(fileURLToPath(import.meta.url)), "../src-tauri/tools/Reloj/ui.js");

let now = 1_000_000_000_000;
const intervals = new Map();
let seq = 0;
const elements = new Map();
const element = () => ({
    textContent: "", className: "", innerHTML: "", title: "", disabled: false, value: "", style: {}, dataset: {},
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    appendChild() {}, append() {}, getClientRects: () => [1],
});
const q = sel => elements.get(sel) ?? elements.set(sel, element()).get(sel);

let renderer;
let saved = { weather_city_name: "Bogotá", notifications: true, pomodoro_duration: 25 };
const context = {
    window: {
        __TAURI__: { event: { listen: async () => {} } },
        AtelierI18n: { t: s => s },
        AtelierStatus: { set() {} },
    },
    document: { querySelector: q, querySelectorAll: () => [], getElementById: () => null, createElement: element, hidden: false },
    registerRenderer: (_, r) => { renderer = r; },
    invoke: async (cmd, args) => {
        if (cmd === "fs_read_file") return Array.from(new TextEncoder().encode(JSON.stringify(saved)));
        if (cmd === "fs_write_file") saved = JSON.parse(new TextDecoder().decode(new Uint8Array(args.data)));
        return "/datos";
    },
    TextEncoder, TextDecoder, Uint8Array,
    requestAnimationFrame: () => {},
    setInterval: fn => { intervals.set(++seq, fn); return seq; },
    clearInterval: id => intervals.delete(id),
    setTimeout: () => 0,
    Date: class extends Date { static now() { return now; } },
    console,
};
vm.createContext(context);
vm.runInContext(readFileSync(file, "utf8"), context, { filename: file });

const display = () => q("#pomo-display").textContent;
const wake = seconds => { now += seconds * 1000; [...intervals.values()].forEach(fn => fn()); };

renderer._resetDisplay();
renderer._start();
wake(1);
assert.equal(display(), "24:59", "un segundo");
wake(5 * 60);
assert.equal(display(), "19:59", "tras cinco minutos sin tics");

renderer._pause();
wake(600);
renderer._start();
wake(1);
assert.equal(display(), "19:58", "la pausa no descuenta");

wake(60 * 60);
assert.equal(q("#pomo-start").textContent, "Descanso corto (5 min)", "la fase termina al volver");
// Configuración cambia el archivo mientras el Reloj sigue abierto.
await renderer._loadConfig();
saved = { ...saved, weather_city_name: "Quito", notifications: false };
await renderer._saveConfig();
assert.equal(saved.weather_city_name, "Quito", "no pisa la ciudad elegida en Configuración");
assert.equal(saved.notifications, false, "ni los avisos");
console.log("Reloj: cuenta bien y no pisa los ajustes.");
