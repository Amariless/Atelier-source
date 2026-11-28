#!/usr/bin/env node
// Escribe el README del repo público a partir de installers/README.public.md.
// Uso: node scripts/public-readme.mjs <versión> [con-macos]
// Sustituye {{VERSION}} y, si la release no lleva macOS, quita lo marcado entre
// <!-- mac --> y <!-- /mac --> y deja lo de <!-- no-mac --> … <!-- /no-mac -->.

import fs from "node:fs";

const [version, mac] = process.argv.slice(2);
if (!version) {
  console.error("Uso: node scripts/public-readme.mjs <versión> [con-macos]");
  process.exit(1);
}

const drop = mac ? "no-mac" : "mac";
const text = fs
  .readFileSync(new URL("../installers/README.public.md", import.meta.url), "utf8")
  .replace(new RegExp(`[ \\t]*<!-- ${drop} -->[\\s\\S]*?<!-- /${drop} -->\\n?`, "g"), "")
  .replace(/[ \t]*<!-- \/?(no-)?mac -->\n?/g, "")
  .replaceAll("{{VERSION}}", version);

process.stdout.write(text);
