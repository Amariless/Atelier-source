// Herramientas propias: cada vez que se abre una se lee su código y se ejecuta
// sobre un contenedor limpio. El código recibe (root, atelier); la guía para
// escribirlo está en src-tauri/templates/custom/GUIA.md.
(function () {
    const invoke = (cmd, args) => window.__TAURI__.core.invoke(cmd, args);
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

    let session = null;   // la herramienta abierta: sus temporizadores y avisos de cierre

    function leave() {
        const old = session;
        session = null;
        old?.cleanups.splice(0).forEach(fn => { try { fn(); } catch (e) { console.error(e); } });
    }

    function apiFor(tool, own) {
        const id = tool.id;
        const pick = async (folder) => (await invoke("pick_paths", { folder, multiple: false, mode: folder ? "folder" : "any" }))[0] || null;
        // Lo que se registra después de salir de la herramienta se deshace al momento.
        const onClose = (fn) => { if (session === own) own.cleanups.push(fn); else fn(); };
        return Object.freeze({
            tool: Object.freeze({ id, name: tool.name }),
            load: () => invoke("custom_tool_load_data", { id }),
            save: (data) => invoke("custom_tool_save_data", { id, data }),
            run: (script, args = [], options = {}) => invoke("tool_script_run", {
                id, script, args: args.map(String), input: options.input ?? null, timeout: options.timeout ?? null,
            }),
            installDeps: () => invoke("tool_deps_install", { id }),
            dir: () => invoke("custom_tools_dir", { id }),
            pickFolder: () => pick(true),
            pickFile: () => pick(false),
            readText: async (path) => new TextDecoder().decode(new Uint8Array(await invoke("fs_read_file", { path }))),
            writeText: (path, text) => invoke("fs_write_file", { path, data: Array.from(new TextEncoder().encode(String(text))) }),
            open: (target) => invoke("open_url", { url: String(target) }),
            notify(text) {
                const n = window.AtelierNotify?.push(String(text));
                window.AtelierNotify?.update(n, String(text), "success");
            },
            copy: (text) => window.AtelierClipboard.writeText(text),
            paste: () => window.AtelierClipboard.readText(),
            icon: (name) => window.AtelierIcons.svg(name),
            every(ms, fn) {
                const timer = setInterval(fn, ms);
                onClose(() => clearInterval(timer));
            },
            onClose,
            invoke,
        });
    }

    function showError(root, error) {
        const box = document.createElement("div");
        box.className = "ct-error";
        const title = document.createElement("b");
        title.textContent = "La herramienta falló";
        const detail = document.createElement("pre");
        detail.textContent = String(error?.stack || error);
        box.append(title, detail);
        root.appendChild(box);
    }

    const renderer = {
        async render(tool, inputArea, output) {
            leave();
            const own = session = { cleanups: [] };
            inputArea.style.display = "none";
            const root = document.createElement("div");
            root.className = "ct-root";
            root.setAttribute("translate", "no"); // el texto de las herramientas propias es del usuario
            output.innerHTML = "";
            output.appendChild(root);
            try {
                const code = await invoke("get_tool_ui", { toolId: tool.id });
                if (session !== own) return;
                if (!code.trim()) throw new Error("La herramienta no tiene código en ui.js");
                await new AsyncFunction("root", "atelier", code)(root, apiFor(tool, own));
            } catch (e) {
                console.error(`Herramienta ${tool.id}:`, e);
                if (session === own) showError(root, e);
            }
        },
        onLeave: leave,
    };

    window.AtelierCustomTools = { renderer };
})();
