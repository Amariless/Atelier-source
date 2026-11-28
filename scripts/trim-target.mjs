#!/usr/bin/env node
// Mantiene src-tauri/target acotado: deja solo la última compilación de cada
// dependencia/crate y borra las generaciones anteriores (versiones viejas,
// cambios de toolchain o de features, el nombre antiguo "alejo-tools").
// Las dependencias vigentes NO se tocan, así que la siguiente compilación
// sigue siendo rápida.
//
// También borra lo que nunca se reutiliza en release: la compilación
// incremental (está desactivada) y los paquetes, que cada build vuelve a crear.
//
// Uso: node scripts/trim-target.mjs [--dry-run] [--quiet] [--verbose] [--gap-minutes=120]
// Se ejecuta solo antes de `tauri dev` y `tauri build` (ver tauri.conf.json).
// Nunca falla: si algo sale mal, lo único que pasa es que no limpia.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const DRY = process.argv.includes("--dry-run");
const QUIET = process.argv.includes("--quiet");
const here = path.dirname(fileURLToPath(import.meta.url));
const TARGET = process.env.CARGO_TARGET_DIR || path.resolve(here, "..", "src-tauri", "target");

// Prefijos del nombre anterior de la app; todo lo que empiece así sobra.
const LEGACY = ["alejo_tools", "alejo-tools", "alejoTools", "alejo.tools"];
const INCREMENTAL_KEEP = 2; // variantes (build/check/test) por crate

let freed = 0;

function sizeOf(p) {
  let st;
  try { st = fs.lstatSync(p); } catch { return 0; }
  if (!st.isDirectory()) return st.size;
  let total = 0;
  for (const e of fs.readdirSync(p)) total += sizeOf(path.join(p, e));
  return total;
}

function remove(p) {
  if (process.argv.includes("--verbose")) console.log("rm", path.relative(TARGET, p));
  freed += sizeOf(p);
  if (!DRY) fs.rmSync(p, { recursive: true, force: true });
}

function ls(dir) {
  try { return fs.readdirSync(dir); } catch { return []; }
}

function mtime(p) {
  try { return fs.statSync(p).mtimeMs; } catch { return 0; }
}

function isLegacy(name) {
  const n = name.replace(/^lib/, "");
  return LEGACY.some((p) => n.startsWith(p));
}

// ── deps/ ────────────────────────────────────────────────────────────────
// Una misma versión de un crate puede tener varias compilaciones legítimas a
// la vez (variantes host/target con features distintas), así que "quedarse con
// la más reciente" rompe cosas. Se borra solo lo claramente obsoleto:
//   · versiones que ya no están en Cargo.lock
//   · compilaciones hechas con otro rustc
//   · el nombre anterior de la app
//   · variantes de una misma versión más viejas que STALE_GAP respecto a la
//     más reciente (una generación anterior tras cambiar features o perfil)
const FILE_RE = /^(.+?)-([0-9a-f]{16})(\..*)?$/;
const LIB_EXT = /^\.(rlib|rmeta|so|dll|dylib|a|lib|pdb)$/;
const gapArg = process.argv.find((a) => a.startsWith("--gap-minutes="));
const STALE_GAP_MS = (gapArg ? Number(gapArg.split("=")[1]) : 120) * 60 * 1000;

function lockedPackages() {
  const set = new Set();
  try {
    const txt = fs.readFileSync(path.resolve(TARGET, "..", "Cargo.lock"), "utf8");
    for (const m of txt.matchAll(/name = "([^"]+)"\s*\nversion = "([^"]+)"/g)) set.add(`${m[1]}-${m[2]}`);
  } catch { /* sin lock: no se filtra por versión */ }
  return set;
}

function currentRustc() {
  const r = spawnSync("rustc", ["-vV"], { encoding: "utf8", cwd: path.resolve(TARGET, "..") });
  return r.status === 0 ? r.stdout.split("\n")[0].trim() : null;
}

function builtWithOtherRustc(file, current) {
  if (!current) return false;
  try {
    const fd = fs.openSync(file, "r");
    const buf = Buffer.alloc(512);
    const n = fs.readSync(fd, buf, 0, 512, 0);
    fs.closeSync(fd);
    const m = buf.toString("latin1", 0, n).match(/rustc \d+\.\d+\.\d+[^\x00-\x1f]*?\)/);
    return !!m && m[0] !== current;
  } catch { return false; }
}

function pkgDirOf(dir, file) {
  // El .d lista las rutas fuente; la carpeta del registro incluye la versión
  // (syn-1.0.x y syn-2.0.x son crates distintos y ambos son legítimos).
  try {
    const txt = fs.readFileSync(path.join(dir, file), "utf8").slice(0, 4000);
    const m = txt.match(/\/registry\/src\/[^/]+\/([^/\s]+)\//);
    if (m) return { dir: m[1], registry: true };
    if (/\/git\/checkouts\//.test(txt)) return { dir: "git", registry: false };
  } catch { /* sin .d */ }
  return { dir: "local", registry: false };
}

function trimDeps(profileDir, locked, rustc) {
  const depsDir = path.join(profileDir, "deps");
  const bases = new Map(); // base -> hash -> { files, mt, rmeta }
  for (const f of ls(depsDir)) {
    const m = f.match(FILE_RE);
    if (!m) {
      if (isLegacy(f)) remove(path.join(depsDir, f)); // sin hash en el nombre
      continue;
    }
    const ext = m[3] || "";
    // rlib/rmeta/so llevan prefijo "lib"; los .d y ejecutables no.
    const norm = LIB_EXT.test(ext.split(".").slice(0, 2).join(".")) ? m[1].replace(/^lib/, "") : m[1];
    const full = path.join(depsDir, f);
    if (!bases.has(norm)) bases.set(norm, new Map());
    const hashes = bases.get(norm);
    if (!hashes.has(m[2])) hashes.set(m[2], { files: [], mt: 0, lib: null });
    const h = hashes.get(m[2]);
    h.files.push(full);
    h.mt = Math.max(h.mt, mtime(full));
    if (!h.lib && (ext === ".rmeta" || ext === ".rlib")) h.lib = full;
  }

  const dead = new Set();
  const survivors = new Map(); // base -> nº de hashes vigentes
  for (const [base, hashes] of bases) {
    const groups = new Map(); // carpeta de paquete -> hashes
    const kill = (hash) => { hashes.get(hash).files.forEach(remove); dead.add(hash); };
    for (const [hash, h] of hashes) {
      const pk = pkgDirOf(depsDir, `${base}-${hash}.d`);
      const stale =
        isLegacy(base) ||
        (pk.registry && locked.size > 0 && !locked.has(pk.dir)) ||
        (h.lib && builtWithOtherRustc(h.lib, rustc));
      if (stale) { kill(hash); continue; }
      if (!groups.has(pk.dir)) groups.set(pk.dir, []);
      groups.get(pk.dir).push(hash);
    }
    let alive = 0;
    for (const group of groups.values()) {
      const newest = Math.max(...group.map((h) => hashes.get(h).mt));
      for (const hash of group) {
        if (hashes.get(hash).mt < newest - STALE_GAP_MS) kill(hash);
        else alive++;
      }
    }
    survivors.set(base, alive);
  }
  return { dead, survivors };
}

// ── build/ y .fingerprint/ ───────────────────────────────────────────────
const DIR_RE = /^(.+)-([0-9a-f]{16})$/;

function trimBuild(profileDir, dead, survivors, locked) {
  const dir = path.join(profileDir, "build");
  const compile = new Map(); // carpeta de paquete -> dirs de compilación del build script
  const runs = new Map(); // paquete -> dirs donde se ejecutó el build script
  for (const name of ls(dir)) {
    const m = name.match(DIR_RE);
    if (!m) continue;
    const full = path.join(dir, name);
    if (isLegacy(m[1]) || dead.has(m[2])) { remove(full); dead.add(m[2]); continue; }
    if (fs.existsSync(path.join(full, "output"))) {
      if (!runs.has(m[1])) runs.set(m[1], []);
      runs.get(m[1]).push({ full, hash: m[2] });
    } else {
      const pk = pkgDirOf(full, `build_script_build-${m[2]}.d`);
      if (pk.registry && locked.size > 0 && !locked.has(pk.dir)) { remove(full); dead.add(m[2]); continue; }
      const key = `${m[1]}/${pk.dir}`;
      if (!compile.has(key)) compile.set(key, []);
      compile.get(key).push({ full, hash: m[2] });
    }
  }
  for (const list of compile.values()) {
    const newest = Math.max(...list.map((e) => mtime(e.full)));
    for (const e of list) if (mtime(e.full) < newest - STALE_GAP_MS) { remove(e.full); dead.add(e.hash); }
  }
  // Un build script se ejecuta una vez por compilación vigente del paquete.
  for (const [pkg, list] of runs) {
    const n = Math.max(1, survivors.get(pkg.replace(/-/g, "_")) ?? 1);
    list.sort((a, b) => mtime(b.full) - mtime(a.full));
    for (const e of list.slice(n)) { remove(e.full); dead.add(e.hash); }
  }
}

function trimFingerprints(profileDir, dead) {
  const dir = path.join(profileDir, ".fingerprint");
  for (const name of ls(dir)) {
    const m = name.match(DIR_RE);
    if (m && (isLegacy(m[1]) || dead.has(m[2]))) remove(path.join(dir, name));
  }
}

// ── incremental/ ─────────────────────────────────────────────────────────
function trimIncremental(profileDir) {
  const dir = path.join(profileDir, "incremental");
  const byCrate = new Map();
  for (const name of ls(dir)) {
    const m = name.match(/^(.+)-[0-9a-z]+$/);
    const crate = m ? m[1] : name;
    const full = path.join(dir, name);
    if (isLegacy(crate)) { remove(full); continue; }
    if (!byCrate.has(crate)) byCrate.set(crate, []);
    byCrate.get(crate).push(full);
  }
  for (const dirs of byCrate.values()) {
    dirs.sort((a, b) => mtime(b) - mtime(a));
    dirs.slice(INCREMENTAL_KEEP).forEach(remove);
  }
}

// ── binarios del nombre viejo y bundles ──────────────────────────────────
function trimLegacyTop(profileDir) {
  for (const name of ls(profileDir)) {
    if (isLegacy(name)) remove(path.join(profileDir, name));
  }
  const bundle = path.join(profileDir, "bundle");
  for (const kind of ls(bundle)) {
    for (const f of ls(path.join(bundle, kind))) {
      if (isLegacy(f)) remove(path.join(bundle, kind, f));
    }
  }
}

// ── restos de release ────────────────────────────────────────────────────
function trimReleaseOutputs(profileDir) {
  if (path.basename(profileDir) !== "release") return;
  for (const name of ["incremental", "bundle"]) {
    const full = path.join(profileDir, name);
    if (fs.existsSync(full)) remove(full);
  }
}

// ── main ─────────────────────────────────────────────────────────────────
function profileDirs() {
  const out = [];
  for (const base of [TARGET, ...ls(TARGET).map((d) => path.join(TARGET, d))]) {
    for (const p of ["debug", "release"]) {
      const d = path.join(base, p);
      if (fs.existsSync(path.join(d, "deps"))) out.push(d);
    }
  }
  return out;
}

function main() {
  if (!fs.existsSync(TARGET)) return;
  if (process.platform !== "win32") {
    // No limpiar a mitad de una compilación de este mismo target.
    const r = spawnSync("pgrep", ["-a", "rustc"], { encoding: "utf8" });
    if (r.status === 0 && r.stdout.includes(TARGET)) {
      if (!QUIET) console.log("[trim-target] rustc en ejecución, se omite la limpieza.");
      return;
    }
  }
  const locked = lockedPackages();
  const rustc = currentRustc();
  for (const profileDir of profileDirs()) {
    const { dead, survivors } = trimDeps(profileDir, locked, rustc);
    trimBuild(profileDir, dead, survivors, locked);
    trimFingerprints(profileDir, dead);
    trimIncremental(profileDir);
    trimLegacyTop(profileDir);
    trimReleaseOutputs(profileDir);
  }
  if (!QUIET || freed > 0) {
    console.log(`[trim-target] ${DRY ? "se liberarían" : "liberados"} ${(freed / 1e9).toFixed(2)} GB`);
  }
}

try { main(); } catch (e) { console.log(`[trim-target] omitido: ${e.message}`); }
