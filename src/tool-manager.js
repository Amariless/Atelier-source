// Configuración > Herramientas: crear, importar y editar las propias, y activar,
// desactivar cualquiera.
(function () {
    const invoke = (cmd, args) => window.__TAURI__.core.invoke(cmd, args);
    const icon = (name) => window.AtelierIcons.svg(name, "in");
    const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

    // ── Ventanas ────────────────────────────────────────────
    // "guard" puede impedir el cierre (cambios sin guardar).
    function modal(title, html, { wide = false, guard = null } = {}) {
        const overlay = document.createElement("div");
        overlay.className = "app-dialog-overlay";
        const box = document.createElement("div");
        box.className = "app-dialog tm-dialog" + (wide ? " wide" : "");
        box.setAttribute("role", "dialog");
        box.setAttribute("aria-modal", "true");
        box.setAttribute("aria-label", title);
        box.innerHTML = `<h3>${esc(title)}</h3>${html}`;
        overlay.appendChild(box);
        document.body.appendChild(overlay);
        const handle = { box, onClose: null };
        const onKey = (e) => { if (e.key === "Escape" && overlay === [...document.querySelectorAll(".app-dialog-overlay")].pop()) { e.stopPropagation(); handle.close(); } };
        handle.close = async (force = false) => {
            if (!force && guard && !(await guard())) return;
            document.removeEventListener("keydown", onKey, true);
            overlay.remove();
            handle.onClose?.();
        };
        document.addEventListener("keydown", onKey, true);
        box.querySelectorAll("[data-close]").forEach(b => b.onclick = () => handle.close());
        return handle;
    }

    // Pregunta de confirmación. Resuelve false si se cancela.
    function ask({ title, text, confirm = "Aceptar", danger = false }) {
        return new Promise(resolve => {
            const m = modal(title, `
                ${text.map(t => `<p>${esc(t)}</p>`).join("")}
                <div class="tm-foot">
                    <button type="button" class="ui-btn sm" data-close>Cancelar</button>
                    <button type="button" class="ui-btn sm ${danger ? "dng" : "pri"}" data-ok>${esc(confirm)}</button>
                </div>`);
            let answer = false;
            m.onClose = () => resolve(answer);
            m.box.querySelector("[data-ok]").onclick = () => { answer = true; m.close(); };
            m.box.querySelector("[data-close]").focus();
        });
    }

    // Markdown mínimo, el que usa la guía: títulos, listas, código y párrafos.
    function markdown(source) {
        const inline = (s) => esc(s).replace(/`([^`]+)`/g, "<code>$1</code>");
        const out = [];
        let list = false, code = null;
        const endList = () => { if (list) { out.push("</ul>"); list = false; } };
        for (const line of source.split("\n")) {
            if (line.startsWith("```")) {
                if (code) { out.push(`<pre>${esc(code.join("\n"))}</pre>`); code = null; } else { endList(); code = []; }
                continue;
            }
            if (code) { code.push(line); continue; }
            if (line.startsWith("- ")) {
                if (!list) { out.push("<ul>"); list = true; }
                out.push(`<li>${inline(line.slice(2))}</li>`);
                continue;
            }
            endList();
            const head = line.match(/^(#{1,3}) (.*)/);
            if (head) out.push(`<h${head[1].length + 1}>${inline(head[2])}</h${head[1].length + 1}>`);
            else if (line.trim()) out.push(`<p>${inline(line)}</p>`);
        }
        endList();
        return out.join("");
    }

    async function showGuide() {
        const text = await invoke("custom_tools_guide");
        const m = modal("Guía para crear herramientas", `
            <div class="tm-guide">${markdown(text.replace(/^# .*\n/, ""))}</div>
            <div class="tm-foot">
                <button type="button" class="ui-btn sm" data-file>Abrir como archivo</button>
                <button type="button" class="ui-btn sm pri" data-close>Cerrar</button>
            </div>`, { wide: true });
        m.box.querySelector("[data-file]").onclick = async () => {
            const dir = await invoke("custom_tools_dir", { id: null });
            await invoke("open_url", { url: `${dir}/GUIA.md` });
        };
    }

    // ── Dependencias ────────────────────────────────────────
    async function installDeps(id, info) {
        const wanted = [];
        const packages = (info.requirements || "").split("\n").map(l => l.trim()).filter(l => l && !l.startsWith("#"));
        if (packages.length) wanted.push(`Paquetes de Python: ${packages.join(", ")}`);
        if (info.install_script) wanted.push(`Script de instalación: ${info.install_script}`);
        if (!wanted.length) return;
        const yes = await ask({
            title: "Instalar dependencias",
            text: [...wanted, "Se descargan de internet y se ejecutan en tu equipo. Continúa solo si confías en esta herramienta."],
            confirm: "Instalar",
        });
        if (!yes) return;
        const m = modal("Instalando dependencias", `
            <p data-state>Instalando… puede tardar unos minutos.</p>
            <pre class="tm-log" hidden></pre>
            <div class="tm-foot"><button type="button" class="ui-btn sm" data-close>Cerrar</button></div>`, { wide: true });
        let result;
        try { result = await invoke("tool_deps_install", { id }); }
        catch (e) { result = { ok: false, log: String(e) }; }
        m.box.querySelector("[data-state]").textContent = result.ok ? "Dependencias instaladas." : "La instalación falló. Este es el registro:";
        const log = m.box.querySelector(".tm-log");
        log.textContent = result.log;
        log.hidden = !result.log;
        log.scrollTop = log.scrollHeight;
    }

    // ── Editor ──────────────────────────────────────────────
    async function edit(id, changed) {
        const info = await invoke("custom_tool_read", { id });
        const files = { "ui.js": info.ui_js, "style.css": info.style_css, "tool.json": info.tool_json };
        const saved = { ...files };
        const extras = [
            info.libraries.length ? `Librerías: ${info.libraries.join(", ")}` : "",
            info.scripts.length ? `Scripts: ${info.scripts.join(", ")}` : "",
        ].filter(Boolean).join(" · ") || "Sin librerías ni scripts. Se añaden en la carpeta extras.";
        let current = "ui.js";
        const dirty = () => Object.keys(files).some(n => files[n] !== saved[n]);
        const m = modal("Editar herramienta", `
            <div class="ui-tabs" role="tablist">${Object.keys(files).map(n => `<button type="button" class="ui-tab" role="tab" data-file="${n}">${n}</button>`).join("")}</div>
            <textarea class="ui-inp tm-code" spellcheck="false" wrap="off"></textarea>
            <p class="tm-extras">${esc(extras)}</p>
            <p class="tm-msg" data-msg role="status"></p>
            <div class="tm-foot">
                <button type="button" class="ui-btn sm" data-folder>Abrir carpeta</button>
                ${info.requirements !== null || info.install_script ? `<button type="button" class="ui-btn sm" data-deps>Instalar dependencias</button>` : ""}
                <span class="tm-gap"></span>
                <button type="button" class="ui-btn sm" data-close>Cerrar</button>
                <button type="button" class="ui-btn sm pri" data-save>Guardar</button>
            </div>`, {
            wide: true,
            guard: async () => !dirty() || (await ask({ title: "Cambios sin guardar", text: ["Si cierras ahora se pierden."], confirm: "Descartar", danger: true })),
        });
        const area = m.box.querySelector(".tm-code");
        const msg = m.box.querySelector("[data-msg]");
        const show = (name) => {
            current = name;
            area.value = files[name];
            area.scrollTop = 0;
            m.box.querySelectorAll("[data-file]").forEach(t => t.setAttribute("aria-selected", String(t.dataset.file === name)));
        };
        area.oninput = () => { files[current] = area.value; msg.textContent = ""; };
        // Tab sangra en lugar de saltar al siguiente control.
        area.onkeydown = (e) => {
            if (e.key !== "Tab" || e.shiftKey || e.ctrlKey) return;
            e.preventDefault();
            area.setRangeText("  ", area.selectionStart, area.selectionEnd, "end");
            files[current] = area.value;
        };
        const save = async () => {
            try {
                await invoke("custom_tool_save", { id, toolJson: files["tool.json"], uiJs: files["ui.js"], styleCss: files["style.css"] });
                Object.assign(saved, files);
                msg.className = "tm-msg ok";
                msg.textContent = "Guardado. Los cambios se ven al abrir la herramienta.";
                await changed();
            } catch (e) {
                msg.className = "tm-msg err";
                msg.textContent = String(e);
            }
        };
        m.box.addEventListener("keydown", e => { if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") { e.preventDefault(); save(); } });
        m.box.querySelectorAll("[data-file]").forEach(t => t.onclick = () => show(t.dataset.file));
        m.box.querySelector("[data-save]").onclick = save;
        m.box.querySelector("[data-folder]").onclick = () => invoke("open_url", { url: info.dir });
        const deps = m.box.querySelector("[data-deps]");
        if (deps) deps.onclick = async () => installDeps(id, await invoke("custom_tool_read", { id }));
        show(current);
    }

    function createDialog(changed) {
        const m = modal("Crear herramienta", `
            <input class="ui-inp tm-name" placeholder="Nombre de la herramienta" maxlength="40">
            <label class="tm-option"><input type="radio" name="tm-template" value="blank" checked><span><b>Con ejemplos</b><small>Pantalla, librería y script de Python ya conectados, para modificar.</small></span></label>
            <label class="tm-option"><input type="radio" name="tm-template" value="links"><span><b>Accesos directos</b><small>Sin programar: botones que abren páginas, carpetas o programas.</small></span></label>
            <p class="tm-msg err" data-msg role="alert"></p>
            <div class="tm-foot">
                <button type="button" class="ui-btn sm" data-close>Cancelar</button>
                <button type="button" class="ui-btn sm pri" data-ok>Crear</button>
            </div>`);
        const name = m.box.querySelector(".tm-name");
        const create = async () => {
            try {
                await invoke("custom_tool_create", { name: name.value, template: m.box.querySelector("[name=tm-template]:checked").value });
                m.close(true);
                await changed("Herramienta creada. Ya está en la barra lateral.");
            } catch (e) { m.box.querySelector("[data-msg]").textContent = String(e); }
        };
        m.box.querySelector("[data-ok]").onclick = create;
        name.onkeydown = (e) => { if (e.key === "Enter") create(); };
        name.focus();
    }

    async function importFolder(changed) {
        const [folder] = await invoke("pick_paths", { folder: true, multiple: false, mode: "folder" });
        if (!folder) return;
        const p = await invoke("custom_tool_inspect", { folder });
        const yes = await ask({
            title: `Importar «${p.name}»`,
            text: [
                p.description,
                p.scripts.length ? `Trae programas que se ejecutan en tu equipo: ${p.scripts.join(", ")}` : "",
                p.libraries.length ? `Librerías: ${p.libraries.join(", ")}` : "",
                "Una herramienta puede leer y modificar tus archivos y ejecutar programas. Impórtala solo si confías en quien te la dio.",
            ].filter(Boolean),
            confirm: "Importar",
        });
        if (!yes) return;
        const id = await invoke("custom_tool_import", { folder });
        await changed("Herramienta importada.");
        await installDeps(id, p);
    }

    // ── Lista ───────────────────────────────────────────────
    function row(t) {
        const status = t.enabled ? t.description : "Desactivada";
        const actions = [];
        if (t.custom) {
            actions.push(`<button type="button" class="ui-btn sm" data-act="edit">${icon("edit")} Editar</button>`);
            actions.push(`<button type="button" class="ui-ib" data-act="open" title="Abrir la carpeta" aria-label="Abrir la carpeta de ${esc(t.name)}">${icon("folder")}</button>`);
            actions.push(`<button type="button" class="ui-ib dng" data-act="delete" title="Eliminar" aria-label="Eliminar ${esc(t.name)}">${icon("trash")}</button>`);
        }
        actions.push(`<button type="button" class="ui-sw" role="switch" data-act="toggle" aria-checked="${t.enabled}" title="${t.enabled ? "Desactivar" : "Activar"}" aria-label="Activar ${esc(t.name)}"></button>`);
        return `<div class="tm-row${t.enabled ? "" : " off"}" data-id="${esc(t.id)}">
            <span class="tm-glyph" style="--tool-color:${window.AtelierShell.meta(t).color}">${window.AtelierShell.glyph(t)}</span>
            <span class="tm-text"><b>${esc(t.name)}</b><small>${esc(status)}</small></span>
            ${actions.join("")}
        </div>`;
    }

    async function render(host, onChange, notice = "") {
        const all = await invoke("list_tools");
        const own = all.filter(t => t.custom);
        const builtin = all.filter(t => !t.custom && t.id !== "Settings");
        host.innerHTML = `
            <div class="tm">
                <div class="cfg-section-title">Mis herramientas</div>
                <div class="tm-actions">
                    <button type="button" class="ui-btn pri sm" data-act="create">${icon("plus")} Crear herramienta</button>
                    <button type="button" class="ui-btn sm" data-act="import">${icon("upload")} Importar carpeta</button>
                    <button type="button" class="ui-btn sm" data-act="root">${icon("folder")} Abrir la carpeta</button>
                    <button type="button" class="ui-btn sm" data-act="guide">${icon("doc")} Guía para crearlas</button>
                </div>
                <p class="tm-msg ok" data-notice role="status">${esc(notice)}</p>
                <div class="tm-list">${own.map(row).join("") || `<p class="tm-empty">Todavía no tienes herramientas propias.</p>`}</div>
                <div class="cfg-section-title">Incluidas en Atelier</div>
                <p class="stg-vocab-hint">El interruptor oculta una herramienta sin tocar sus datos. Si estaba abierta, deja de ejecutarse al reiniciar.</p>
                <div class="tm-list">${builtin.map(row).join("")}</div>
            </div>`;

        const changed = async (message = "") => {
            await window.AtelierReloadTools();
            await onChange();
            await render(host, onChange, message);
        };

        host.onclick = async (e) => {
            const button = e.target.closest("[data-act]");
            if (!button) return;
            const act = button.dataset.act;
            const tool = all.find(t => t.id === button.closest(".tm-row")?.dataset.id);
            try {
                if (act === "create") createDialog(changed);
                else if (act === "import") await importFolder(changed);
                else if (act === "guide") await showGuide();
                else if (act === "root") await invoke("open_url", { url: await invoke("custom_tools_dir", { id: null }) });
                else if (act === "edit") await edit(tool.id, () => changed());
                else if (act === "open") await invoke("open_url", { url: await invoke("custom_tools_dir", { id: tool.id }) });
                else if (act === "toggle") {
                    button.disabled = true;
                    await invoke("tool_set_enabled", { id: tool.id, enabled: !tool.enabled });
                    await changed();
                } else if (act === "delete") {
                    const answer = await ask({
                        title: `Eliminar ${tool.name}`,
                        text: ["Se borra su carpeta completa, con el código, los scripts y los datos. No se puede deshacer."],
                        confirm: "Eliminar", danger: true,
                    });
                    if (!answer) return;
                    await invoke("custom_tool_delete", { id: tool.id });
                    await changed(`${tool.name} se eliminó.`);
                }
            } catch (error) {
                const note = host.querySelector("[data-notice]");
                if (note) { note.className = "tm-msg err"; note.textContent = String(error); }
                button.disabled = false;
            }
        };
    }

    window.AtelierToolManager = { render };
})();
