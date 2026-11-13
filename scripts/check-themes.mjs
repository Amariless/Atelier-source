#!/usr/bin/env node
// Revisa el contraste de los temas (solo los que definen sus colores como
// #hex directos). Uso: node scripts/check-themes.mjs [--strict]
// Umbrales: texto principal 7, secundario 4.5, atenuado 3, acento 3, estados 3.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const files = ["src-tauri/tools/Settings/themes.css", "src/atelier.css"];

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
];

let bad = 0, total = 0, skipped = 0;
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
console.log(`\n${total} temas revisados, ${bad} con algún contraste bajo${skipped ? `, ${skipped} omitidos (colores no hex)` : ""}.`);
if (bad && process.argv.includes("--strict")) process.exit(1);
