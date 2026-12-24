#!/usr/bin/env node
// Revisa el contraste de los temas (solo los que definen sus colores como
// #hex directos). Uso: node scripts/check-themes.mjs [--strict]
// Umbrales: texto principal 7, secundario 4.5, atenuado 3, acento 3, estados 3.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const files = ["src/themes.css"];

const lum = h => {
  h = h.replace("#", "");
  if (h.length === 3) h = [...h].map(c => c + c).join("");
  const [r, g, b] = [0, 2, 4].map(i => parseInt(h.slice(i, i + 2), 16) / 255)
    .map(c => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const ratio = (a, b) => {
  const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
};
const HEX = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i;
const checks = [
  ["text-primary", "bg-base", 7], ["text-secondary", "bg-base", 4.5],
  ["text-muted", "bg-base", 3], ["accent", "bg-base", 3],
  ["error", "bg-base", 3], ["success", "bg-base", 3],
  ["chrome-fg", "chrome-bg", 4.5],
];

// Cada tema del catálogo (themes.js) debe tener su bloque en themes.css y al revés.
const registry = readFileSync(join(root, "src/themes.js"), "utf8");
const declared = new Set([...registry.matchAll(/\["([a-z0-9-]+)", "[^"]+", "(?:light|dark)"\]/g)].map(m => m[1]));
const defined = new Set([...readFileSync(join(root, files[0]), "utf8").matchAll(/^\[data-theme="([\w-]+)"\]/gm)].map(m => m[1]));
let bad = 0, total = 0, skipped = 0;
for (const id of declared) if (!defined.has(id)) { bad++; console.log(`${id.padEnd(22)} está en themes.js pero no en themes.css`); }
for (const id of defined) if (!declared.has(id)) { bad++; console.log(`${id.padEnd(22)} está en themes.css pero no en themes.js`); }

// Las pieles (themes-live.css) solo pueden tocar la ventana bajo su propio tema,
// sin traer nada de fuera: así no estropean otro tema ni la vista previa.
const live = readFileSync(join(root, "src/themes-live.css"), "utf8")
  .replace(/\/\*[\s\S]*?\*\//g, "").replace(/url\("data:[^"]*"\)/g, "url(x)")
  .replace(/@keyframes[^{]+\{(?:[^{}]*\{[^{}]*\})*[^{}]*\}/g, "");
if (/\binfinite\b/.test(live)) { bad++; console.log("themes-live.css tiene una animación sin fin (ver su cabecera)"); }
if (/@import|url\((?!x\))/.test(live)) { bad++; console.log("themes-live.css carga recursos externos"); }
for (const [, selectors] of live.matchAll(/([^{}]+)\{[^{}]*\}/g)) {
  // Divide la lista sin cortar dentro de :is(...).
  for (const s of selectors.split(/,(?![^()]*\))/).map(x => x.trim()).filter(x => x && !x.startsWith("@"))) {
    if (!/^html[^\s]*\[data-theme/.test(s)) { bad++; console.log(`themes-live.css: selector sin tema: ${s}`); }
  }
}

for (const f of files) {
  const css = readFileSync(join(root, f), "utf8");
  const re = /\[data-theme="([\w-]+)"\]\s*\{([^}]*)\}/g;
  let m;
  while ((m = re.exec(css))) {
    const tokens = Object.fromEntries([...m[2].matchAll(/--([\w-]+)\s*:\s*([^;]+);/g)].map(x => [x[1], x[2].trim()]));
    if (!tokens["bg-base"] || !tokens["text-primary"]) continue;
    const usable = checks.filter(([a, b]) => HEX.test(tokens[a] || "") && HEX.test(tokens[b] || ""));
    if (!usable.length) { skipped++; continue; }
    total++;
    const fails = usable.map(([a, b, min]) => [a, ratio(tokens[a], tokens[b]), min]).filter(([, r, min]) => r < min);
    if (fails.length) {
      bad++;
      console.log(`${m[1].padEnd(22)} ${fails.map(([a, r, min]) => `${a} ${r.toFixed(1)}<${min}`).join("  ")}`);
    }
  }
}
console.log(`\n${total} temas revisados, ${bad} con algún problema${skipped ? `, ${skipped} omitidos (colores no hex)` : ""}.`);
if (bad && process.argv.includes("--strict")) process.exit(1);
