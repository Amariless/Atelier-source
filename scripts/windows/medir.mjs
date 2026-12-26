// Rendimiento de Atelier en Windows, con datos inventados: arranque, memoria y CPU en reposo y las acciones
// pesadas, con todos los núcleos y con dos. La app tiene que estar compilada con `--features ui-test` (es lo
// que deja contestar los diálogos de archivo desde aquí).
// Uso: node scripts/windows/medir.mjs <atelier.exe>      (usa la carpeta del usuario que lo lanza)
//      node scripts/windows/medir.mjs --datos <carpeta>  (solo genera los datos)
import { spawn, execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir, availableParallelism } from "node:os";
import { join } from "node:path";
import { crc32, deflateSync } from "node:zlib";

const sleep = ms => new Promise(r => setTimeout(r, ms));
const DEBUG = 9333;

// ── Datos inventados ──────────────────────────────────────────────────────
// `noise`: cuánto pesa la imagen; las fotos lo llevan, las portadas no.
function png(width, height, seed, noise = true) {
    const chunk = (type, data) => {
        const body = Buffer.concat([Buffer.from(type), data]);
        const out = Buffer.alloc(body.length + 8);
        out.writeUInt32BE(data.length, 0);
        body.copy(out, 4);
        out.writeUInt32BE(crc32(body), body.length + 4);
        return out;
    };
    const head = Buffer.alloc(13);
    head.writeUInt32BE(width, 0);
    head.writeUInt32BE(height, 4);
    head.set([8, 2, 0, 0, 0], 8);
    const rows = Buffer.alloc((width * 3 + 1) * height);
    let n = seed + 1;
    for (let y = 0; y < height; y++) {
        for (let x = 0, at = y * (width * 3 + 1) + 1; x < width; x++, at += 3) {
            n = (Math.imul(n, 1103515245) + 12345) >>> 0;
            rows[at] = noise ? (x + seed * 7) & 255 : seed * 60;
            rows[at + 1] = noise ? (y + seed * 13) & 255 : seed * 40;
            rows[at + 2] = noise ? n >>> 26 : seed * 80;
        }
    }
    return Buffer.concat([Buffer.from("\x89PNG\r\n\x1a\n", "latin1"), chunk("IHDR", head), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}

// Etiqueta ID3v2.3 con portada y diez tramas MPEG vacías.
function mp3(tags, cover) {
    const frame = (id, data) => {
        const head = Buffer.alloc(10);
        head.write(id);
        head.writeUInt32BE(data.length, 4);
        return Buffer.concat([head, data]);
    };
    const frames = Object.entries(tags).map(([id, v]) => frame(id, Buffer.from("\0" + v, "latin1")));
    frames.push(frame("APIC", Buffer.concat([Buffer.from("\0image/png\0\x03\0", "latin1"), cover])));
    const body = Buffer.concat(frames);
    const head = Buffer.from([0x49, 0x44, 0x33, 3, 0, 0, 0, 0, 0, 0]);
    for (let i = 0; i < 4; i++) head[9 - i] = (body.length >> (7 * i)) & 0x7f;
    const audio = Buffer.alloc(417);
    audio.set([0xff, 0xfb, 0x90, 0x00]);
    return Buffer.concat([head, body, ...Array(10).fill(audio)]);
}

function pdf(pages) {
    const objects = ["<< /Type /Catalog /Pages 2 0 R >>", "", "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"];
    const kids = [];
    for (let p = 1; p <= pages; p++) {
        let text = `BT /F1 10 Tf 50 800 Td (Pagina ${p}) Tj`;
        for (let l = 0; l < 60; l++) text += ` 0 -12 Td (Texto inventado de la pagina ${p}, renglon ${l}, para medir.) Tj`;
        text += " ET";
        objects.push(`<< /Length ${text.length} >>\nstream\n${text}\nendstream`);
        objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R >> >> /Contents ${objects.length} 0 R >>`);
        kids.push(`${objects.length} 0 R`);
    }
    objects[1] = `<< /Type /Pages /Count ${pages} /Kids [${kids.join(" ")}] >>`;
    let out = "%PDF-1.4\n";
    const offsets = objects.map((body, i) => {
        const at = out.length;
        out += `${i + 1} 0 obj\n${body}\nendobj\n`;
        return String(at).padStart(10, "0") + " 00000 n \n";
    });
    const xref = out.length;
    out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.join("")}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
    return out;
}

function makeData(dir) {
    const music = join(dir, "musica"), photos = join(dir, "fotos");
    mkdirSync(music, { recursive: true });
    mkdirSync(photos, { recursive: true });
    const covers = [1, 2, 3].map(i => png(300, 300, i, false));
    const pad = (n, w) => String(n).padStart(w, "0");
    for (let i = 0; i < 3000; i++) {
        const artist = `Artista ${pad(i % 100, 3)}`;
        const title = `Cancion ${pad(i, 4)} ${i % 3 ? "de prueba" : "del sur"}`;
        writeFileSync(join(music, `${artist} - ${title}.mp3`),
            mp3({ TIT2: title, TPE1: artist, TALB: `Disco ${pad(i % 250, 3)}`, TCON: ["Rock", "Pop", "Jazz"][i % 3], TYER: 1970 + (i % 50) }, covers[i % 3]));
    }
    const files = [];
    for (let i = 0; i < 60; i++) {
        files.push(join(photos, `foto${pad(i, 3)}.png`));
        writeFileSync(files[i], png(1600, 1200, i));
    }
    const csv = join(dir, "datos.csv");
    writeFileSync(csv, "id,nombre,ciudad,valor,fecha\n" + Array.from({ length: 200000 }, (_, i) => `${i},Nombre ${i},Ciudad ${i % 500},${(i * 37) % 100000},2026-01-${pad(1 + (i % 28), 2)}`).join("\n") + "\n");
    const doc = join(dir, "grande.pdf");
    writeFileSync(doc, pdf(500), "latin1");
    return { music, photos: files, csv, pdf: doc };
}

// ── Procesos (la app y sus msedgewebview2) ────────────────────────────────
const powershell = command => execFileSync("powershell", ["-NoProfile", "-Command", command], { maxBuffer: 1 << 26 }).toString();

function tree(root) {
    const all = JSON.parse(powershell("Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,KernelModeTime,UserModeTime,PrivatePageCount,WorkingSetSize | ConvertTo-Json -Compress"));
    const ids = new Set([root]);
    for (let grew = true; grew;) {
        grew = false;
        for (const p of all) if (ids.has(p.ParentProcessId) && !ids.has(p.ProcessId)) { ids.add(p.ProcessId); grew = true; }
    }
    return all.filter(p => ids.has(p.ProcessId));
}
const sum = (list, f) => list.reduce((a, p) => a + Number(f(p)), 0);
const memory = root => {
    const t = tree(root);
    return { privada_mb: Math.round(sum(t, p => p.PrivatePageCount) / 1048576), trabajo_mb: Math.round(sum(t, p => p.WorkingSetSize) / 1048576), procesos: t.length };
};
// % de un núcleo. Los tiempos vienen en unidades de 100 ns.
async function cpu(root, seconds = 10) {
    const times = () => new Map(tree(root).map(p => [p.ProcessId, Number(p.KernelModeTime) + Number(p.UserModeTime)]));
    const a = times(), start = Date.now();
    await sleep(seconds * 1000);
    const b = times(), elapsed = (Date.now() - start) / 1000;
    let used = 0;
    for (const [id, v] of b) used += v - (a.get(id) ?? v);
    return Math.round(used / 1e5 / elapsed * 10) / 10;
}

// ── Cuando la app no arranca ──────────────────────────────────────────────
// Deja en el registro y en el resumen lo que hace falta para saber por qué.
function diagnose(why, app, output, seen) {
    const tried = command => {
        try { return powershell(command).trim() || "(nada)"; } catch (e) { return `no se pudo leer: ${e.message}`; }
    };
    const report = [`## La app no respondió: ${why}`, "",
        `Código de salida: ${app.exitCode ?? "sigue en marcha"}; señal: ${app.signalCode ?? "ninguna"}`,
        `Último listado del puerto ${DEBUG}: ${seen || "sin respuesta"}`,
        "", "### Salida y errores de la app", "```", output.join("").slice(-6000) || "(vacía)", "```",
        "### Procesos", "```",
        tried("Get-CimInstance Win32_Process | Where-Object { $_.Name -match 'atelier|msedgewebview2' } | Select-Object ProcessId,ParentProcessId,Name,CommandLine | Format-List | Out-String -Width 250"),
        "```", "### Quién escucha en el puerto", "```", tried(`netstat -ano | Select-String ':${DEBUG}'`), "```",
        "### Errores recientes de Windows sobre la app o WebView2", "```",
        tried("Get-WinEvent -FilterHashtable @{LogName='Application'; Level=1,2; StartTime=(Get-Date).AddMinutes(-10)} -ErrorAction SilentlyContinue | Where-Object { $_.Message -match 'atelier|webview' } | Select-Object -First 5 TimeCreated,ProviderName,Message | Format-List | Out-String -Width 250"),
        "```"].join("\n");
    console.log(report);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, report + "\n");
}

// ── La página, por el puerto de depuración ────────────────────────────────
async function connect(app, output) {
    let url = null, seen = "";
    for (const end = Date.now() + 90000; Date.now() < end && !url && app.exitCode === null && !app.signalCode;) {
        try {
            const list = await (await fetch(`http://127.0.0.1:${DEBUG}/json`, { signal: AbortSignal.timeout(3000) })).json();
            seen = JSON.stringify(list.map(t => [t.type, t.url])).slice(0, 500);
            url = list.find(t => t.type === "page" && !/capture|suspend|deadpixel/.test(t.url))?.webSocketDebuggerUrl;
        } catch {}
        if (!url) await sleep(100);
    }
    if (!url) {
        const why = app.exitCode !== null || app.signalCode ? "el proceso terminó solo" : "no abrió el puerto de depuración";
        diagnose(why, app, output, seen);
        throw new Error(`la app no respondió: ${why}`);
    }
    const ws = new WebSocket(url);
    await new Promise((ok, no) => ((ws.onopen = ok), (ws.onerror = no)));
    let id = 0;
    const waiting = new Map();
    ws.onmessage = e => {
        const m = JSON.parse(e.data);
        waiting.get(m.id)?.(m);
        waiting.delete(m.id);
    };
    const run = (expression, ms = 180000) => new Promise((ok, no) => {
        const n = ++id;
        const limit = setTimeout(() => no(new Error(`sin respuesta: ${expression.slice(0, 80)}`)), ms);
        waiting.set(n, m => {
            clearTimeout(limit);
            const r = m.result;
            r?.exceptionDetails || !r ? no(new Error(r?.exceptionDetails?.exception?.description ?? JSON.stringify(m.error))) : ok(r.result.value);
        });
        ws.send(JSON.stringify({ id: n, method: "Runtime.evaluate", params: { expression, awaitPromise: true, returnByValue: true } }));
    });
    const until = async (expression, ms = 60000) => {
        for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) {
            if (await run(expression).catch(() => false)) return;
        }
        throw new Error(`sin condición: ${expression}`);
    };
    return { run, until };
}
const READY = "!!(window.AtelierI18n && window.__TAURI__ && document.querySelector('.tool-item'))";

// Desde la acción hasta que la condición se cumple y se pinta; de paso, el mayor bloqueo.
const timed = (page, act, cond) => page.run(`new Promise(done => {
    let last = performance.now(), worst = 0;
    const beat = setInterval(() => { const n = performance.now(); worst = Math.max(worst, n - last); last = n; }, 10);
    const t0 = performance.now();
    ${act};
    (function poll() {
        if (performance.now() - t0 > 150000) { clearInterval(beat); done({ error: "sin terminar en 150 s" }); return; }
        if (${cond}) { requestAnimationFrame(() => setTimeout(() => { const n = performance.now(); clearInterval(beat);
            done({ ms: Math.round(n - t0), bloqueo_ms: Math.round(Math.max(worst, n - last)) }); }, 0)); return; }
        setTimeout(poll, 8);
    })();
})`);
const CLICK = sel => `[...document.querySelectorAll(${JSON.stringify(sel)})].find(x => x.getClientRects().length).click()`;
const openTool = (page, tool) => timed(page, `AtelierShell.open(${JSON.stringify(tool)})`,
    `document.querySelector('.tool-item.active')?.dataset.id === ${JSON.stringify(tool)} && !document.querySelector('#tool-view.hidden')`);

// ── Una pasada ────────────────────────────────────────────────────────────
async function measure(exe, data, work, cores) {
    const result = {}, dialogs = join(work, "dialogos.txt"), out = join(work, `salida-${cores}`);
    mkdirSync(out, { recursive: true });
    writeFileSync(dialogs, "");
    // Lo que se lance desde aquí hereda los núcleos de este proceso.
    const all = availableParallelism();
    const affinity = n => powershell(`(Get-Process -Id ${process.pid}).ProcessorAffinity = [IntPtr]${2 ** n - 1}`);
    if (cores) affinity(cores);
    const env = { ...process.env, ATELIER_TEST_DIALOGS: dialogs, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${DEBUG} --remote-allow-origins=*` };
    let app, page;
    const launch = async () => {
        const t0 = Date.now(), output = [];
        app = spawn(exe, [], { stdio: ["ignore", "pipe", "pipe"], env: { ...env, RUST_BACKTRACE: "1" } });
        app.on("error", e => output.push(`no se pudo lanzar: ${e.message}\n`));
        for (const stream of [app.stdout, app.stderr]) stream?.on("data", d => output.push(String(d)));
        page = await connect(app, output);
        try { await page.until(READY); }
        catch (e) {
            diagnose("la ventana no terminó de cargar", app, output, "");
            throw e;
        }
        return Date.now() - t0;
    };
    const quit = async () => {
        try { execFileSync("taskkill", ["/PID", String(app.pid), "/T", "/F"], { stdio: "ignore" }); } catch {}
        // Si algún hijo quedara con las tuberías, Node no terminaría.
        app.stdout?.destroy();
        app.stderr?.destroy();
        await sleep(3000);
    };
    const step = async (name, action) => {
        try { result[name] = await action(); }
        catch (e) { result[name] = { error: String(e.message).slice(0, 300) }; }
        console.log(name, JSON.stringify(result[name]));
    };
    try {
        result.primer_arranque_ms = await launch();
        await page.run("localStorage.setItem('atelier-welcome','1'); localStorage.setItem('atelier-lang','es'); localStorage.setItem('atelier-theme','atelier-dark')");
        await quit();
        result.arranque_ms = await launch();
        await sleep(20000);
        await step("reposo_memoria", () => memory(app.pid));
        await step("reposo_cpu_pct", () => cpu(app.pid));
        await step("abrir_editor", () => openTool(page, "MusicMetadataUpdater"));
        await step("escanear_3000", async () => {
            await page.run(`${CLICK(".md-tab[data-tab=scan]")}; const i = document.querySelector('#md-scan-path'); i.value = ${JSON.stringify(data.music)}; i.dispatchEvent(new Event('input', { bubbles: true }))`);
            return timed(page, CLICK("#md-run-scan"), "document.querySelector('#md-run-scan').textContent !== 'Escaneando…' && document.querySelector('#md-detail-body')?.children.length");
        });
        await step("memoria_tras_escanear", () => memory(app.pid));
        await step("abrir_pdf_500", async () => {
            await openTool(page, "Pdf");
            writeFileSync(dialogs, data.pdf);
            return timed(page, CLICK("[data-act=add]"), "document.querySelectorAll('.pw-grid > *').length >= 500 && [...document.querySelectorAll('.pw-grid img')].slice(0, 8).every(i => i.classList.contains('ready'))");
        });
        await openTool(page, "Convertir").catch(() => {});
        for (const [name, files, target] of [["fotos_60_a_webp", data.photos, "webp"], ["csv_a_xlsx", [data.csv], "xlsx"]]) {
            await step(name, () => page.run(`(async () => { const t0 = performance.now();
                const r = await __TAURI__.core.invoke('convert_run', { job: 'm-' + Math.random(), files: ${JSON.stringify(files)}, target: '${target}', options: { outdir: ${JSON.stringify(out)} } });
                return { ms: Math.round(performance.now() - t0), errores: r.filter(x => x.error).length, ejemplo: (r.find(x => x.error) || {}).error }; })()`));
        }
        await step("monitor_cpu_pct", async () => { await openTool(page, "Sistema"); await sleep(4000); return cpu(app.pid); });
        await openTool(page, "Convertir").catch(() => {});
        await sleep(5000);
        await step("todo_abierto_memoria", () => memory(app.pid));
        await step("oculta_cpu_pct", async () => { await page.run("__TAURI__.core.invoke('app_hide_to_tray')"); await sleep(5000); return cpu(app.pid, 20); });
        await step("oculta_memoria", () => memory(app.pid));
    } finally {
        if (app) await quit();
        if (cores) affinity(all);
    }
    return result;
}

// ── Principal ─────────────────────────────────────────────────────────────
const [first, second] = process.argv.slice(2);
if (!first) throw new Error("Falta la ruta de atelier.exe");
if (first === "--datos") {
    makeData(second);
    console.log("Datos en", second);
} else {
    const work = join(tmpdir(), "atelier-medir");
    const data = makeData(join(work, "datos"));
    const runs = [["Todos los núcleos", await measure(first, data, work, 0)], ["2 núcleos", await measure(first, data, work, 2)]];
    const names = Object.keys(runs[0][1]);
    const cell = v => (v === undefined ? "" : typeof v === "object" ? Object.entries(v).map(([k, x]) => `${k} ${x}`).join(", ") : String(v));
    const table = [`## Rendimiento en Windows (${availableParallelism()} núcleos, sin gráfica)`, "",
        `| Medida | ${runs.map(r => r[0]).join(" | ")} |`, "|---|---|---|",
        ...names.map(n => `| ${n} | ${runs.map(r => cell(r[1][n])).join(" | ")} |`)].join("\n");
    console.log("\n" + table);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, table + "\n");
    if (runs.some(r => Object.values(r[1]).some(v => v?.error || v?.errores))) process.exitCode = 1;
}
