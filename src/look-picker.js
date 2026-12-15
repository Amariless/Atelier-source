// Diálogo para elegir el ícono y el color de una herramienta: un archivo del
// equipo, un color y un ícono del set. window.AtelierLookPicker.open(id).

(function () {
const COLORS = [
    "#ff6a4d", "#f0706a", "#e5649e", "#a371f7", "#7c83ff", "#4c8dff",
    "#29b6f6", "#14b8a6", "#3fb950", "#a3c940", "#f5a524", "#8aa4c8",
];

// Nombre en español de cada ícono: es el rótulo y lo que encuentra el buscador.
// Los que solo sirven como controles de la interfaz no se ofrecen.
const LABELS = {
    music: "música nota canción audio", tag: "etiqueta metadatos", clock: "reloj hora tiempo", scene: "claqueta película escena video cine",
    doc: "documento archivo página", frames: "fotogramas cuadros animación", sync: "sincronizar flechas", phone: "teléfono celular móvil",
    monitor: "monitor pantalla computadora", sliders: "ajustes controles deslizadores", search: "lupa buscar", folder: "carpeta",
    refresh: "recargar actualizar", play: "reproducir", down: "descargar bajar", brush: "pincel pintar", smudge: "difuminar dedo",
    eraser: "borrador goma", bucket: "balde pintura relleno", marquee: "selección marco", wand: "varita mágica", move: "mover",
    cut: "tijeras cortar", paste: "pegar portapapeles", gradient: "degradado", lasso: "lazo", shape: "formas figuras",
    type: "texto tipografía letra", arrow: "flecha cursor", pipette: "gotero color", pause: "pausa", check: "marca listo correcto",
    link: "enlace cadena", spark: "destello brillo magia", bell: "campana notificación aviso", cpu: "procesador chip sistema",
    battery: "batería energía", hand: "mano", copy: "copiar duplicar", trash: "papelera basura borrar", edit: "lápiz editar escribir",
    stop: "detener", external: "abrir fuera enlace externo", eye: "ojo ver", save: "guardar disquete", upload: "subir cargar",
    filter: "filtro embudo", list: "lista", star: "estrella favorito", heart: "corazón", gear: "engranaje configuración",
    globe: "mundo planeta internet web", image: "imagen foto", zap: "rayo energía rápido", info: "información", alert: "alerta advertencia peligro",
    wifi: "wifi red inalámbrica", power: "encendido apagar", calendar: "calendario fecha agenda", volume: "volumen altavoz sonido",
    terminal: "terminal consola código", history: "historial", compass: "brújula explorar", disc: "disco cd vinilo", text: "párrafo texto",
    box: "caja paquete", fit: "ampliar pantalla completa", lock: "candado seguridad", key: "llave clave", user: "persona usuario",
    grid: "cuadrícula apps", thermo: "termómetro temperatura", disk: "disco duro almacenamiento", layers: "capas", crop: "recortar",
    sun: "sol claro día", moon: "luna oscuro noche", radio: "radio emisora", book: "libro leer", camera: "cámara foto",
    qr: "código qr", coffee: "café taza", keyboard: "teclado", eyeoff: "oculto invisible", palette: "paleta colores arte",
    circle: "círculo", gamepad: "mando juego videojuego", briefcase: "maletín trabajo", cloud: "nube", droplet: "gota agua",
    bulb: "bombillo idea foco", dice: "dado azar juego", package: "paquete envío", pin: "chincheta ubicación fijar",
    chart: "gráfico estadísticas barras", rain: "lluvia", snow: "nieve", storm: "tormenta", fog: "niebla", suncloud: "parcialmente nublado",
    shield: "escudo protección", leaf: "hoja naturaleza planta",
};

const invoke = (cmd, args) => window.__TAURI__.core.invoke(cmd, args);
const esc = s => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");
const fold = s => s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
const ic = (name, cls) => window.AtelierIcons.svg(name, cls);

async function findTool(id) {
    const tools = await invoke("list_tools");
    return tools.find(t => t.id === id);
}

async function open(toolId, onChange) {
    let tool = await findTool(toolId);
    if (!tool) return;
    const names = Object.keys(LABELS).filter(window.AtelierIcons.has);

    const dlg = document.createElement("dialog");
    dlg.className = "look-dlg";
    dlg.innerHTML = `
        <div class="look-head">
            <span class="look-preview"></span>
            <h2>${esc(tool.name)}</h2>
            <button type="button" class="ui-ib" data-close title="Cerrar" aria-label="Cerrar">${ic("x")}</button>
        </div>
        <button type="button" class="ui-btn look-file">${ic("upload")} Elegir un archivo de tu equipo…</button>
        <p class="look-hint">SVG, PNG, JPG, WebP, ICO o BMP. Un SVG toma el color que elijas.</p>
        <h3>Color</h3>
        <div class="look-colors">
            ${COLORS.map(c => `<button type="button" class="look-swatch" data-color="${c}" style="--c:${c}" title="${c}" aria-label="Color ${c}"></button>`).join("")}
            <label class="look-swatch look-custom" title="Otro color">${ic("pipette")}<input type="color" aria-label="Otro color"></label>
            <button type="button" class="ui-btn sm" data-color-reset>Color original</button>
        </div>
        <h3>Ícono</h3>
        <input type="search" class="ui-inp look-search" placeholder="Buscar ícono…" autocomplete="off" spellcheck="false" aria-label="Buscar ícono">
        <div class="look-grid">
            ${names.map(n => `<button type="button" class="look-icon" data-icon="${n}" data-words="${esc(fold(LABELS[n] + " " + n))}" title="${esc(LABELS[n].split(" ")[0])}" aria-label="${esc(LABELS[n].split(" ")[0])}">${ic(n)}</button>`).join("")}
            <p class="look-none" hidden>Ningún ícono coincide.</p>
        </div>
        <div class="look-foot">
            <span class="look-error" role="alert"></span>
            <button type="button" class="ui-btn sm" data-reset>Restablecer todo</button>
            <button type="button" class="ui-btn pri sm" data-close>Listo</button>
        </div>`;
    document.body.appendChild(dlg);

    const $ = sel => dlg.querySelector(sel);
    const custom = $(".look-custom input");

    function paint() {
        const meta = window.AtelierShell.meta(tool);
        const look = tool.look || {};
        dlg.style.setProperty("--tool-color", meta.color);
        $(".look-preview").innerHTML = window.AtelierShell.glyph(tool);
        dlg.querySelectorAll("[data-color]").forEach(b => b.setAttribute("aria-pressed", String(b.dataset.color === look.color)));
        $(".look-custom").classList.toggle("on", !!look.color && !COLORS.includes(look.color));
        custom.value = meta.color;
        $("[data-color-reset]").disabled = !look.color;
        dlg.querySelectorAll("[data-icon]").forEach(b => b.setAttribute("aria-pressed", String(!look.file && b.dataset.icon === meta.icon)));
        $("[data-reset]").disabled = !tool.look;
    }

    async function apply(...calls) {
        $(".look-error").textContent = "";
        try {
            for (const [cmd, args] of calls) await invoke(cmd, { toolId, ...args });
            await window.AtelierRefreshToolIcons();
            tool = await findTool(toolId);
            paint();
            onChange?.(tool);
        } catch (e) {
            $(".look-error").textContent = String(e.message || e);
        }
    }

    $(".look-file").onclick = async () => {
        const paths = await invoke("pick_paths", { folder: false, multiple: false, mode: "icon" }).catch(() => []);
        if (paths?.length) apply(["set_tool_icon_file", { sourcePath: paths[0] }]);
    };
    dlg.querySelectorAll("[data-color]").forEach(b => b.onclick = () => apply(["set_tool_color", { color: b.dataset.color }]));
    custom.onchange = () => apply(["set_tool_color", { color: custom.value }]);
    $("[data-color-reset]").onclick = () => apply(["set_tool_color", { color: null }]);
    dlg.querySelectorAll("[data-icon]").forEach(b => b.onclick = () => apply(["set_tool_icon_name", { icon: b.dataset.icon }]));
    $("[data-reset]").onclick = () => apply(["set_tool_icon_name", { icon: null }], ["set_tool_color", { color: null }]);
    $(".look-search").oninput = e => {
        const words = fold(e.target.value).split(/\s+/).filter(Boolean);
        let shown = 0;
        dlg.querySelectorAll("[data-icon]").forEach(b => {
            const haystack = `${b.dataset.words} ${fold(window.AtelierI18n.t(b.dataset.words))}`;
            b.hidden = !words.every(w => haystack.includes(w));
            if (!b.hidden) shown++;
        });
        $(".look-none").hidden = shown > 0;
    };
    dlg.querySelectorAll("[data-close]").forEach(b => b.onclick = () => dlg.close());
    // Escape lo cierra el propio <dialog>; que no lo reciba también la vista.
    dlg.addEventListener("keydown", e => e.stopPropagation());
    dlg.addEventListener("mousedown", e => { if (e.target === dlg) dlg.close(); });
    dlg.addEventListener("close", () => dlg.remove());

    paint();
    dlg.showModal();
}

window.AtelierLookPicker = { open };
})();
