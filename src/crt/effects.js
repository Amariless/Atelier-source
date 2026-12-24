// Temas CRT sobre la interfaz normal: una capa WebGL transparente (líneas, ruido,
// parpadeo, franja, viñeta, reflejo y marco) que no captura el ratón, los sonidos
// (se sintetizan, no hay archivos) y el encendido al cambiar de herramienta.
// Sobre la interfaz no se finge curvatura: el tubo curvo está en el inicio (home.js).
// Licencia GPL-3.0-or-later; ver LICENSE.
(() => {
const Crt = (window.AtelierCrt ||= {});
const root = document.documentElement, prefs = window.AtelierPrefs;
const themes = new Map(window.AtelierCrtData.themes.map(t => [t.id, t]));

Crt.themes = window.AtelierCrtData.themes;
Crt.current = () => themes.get(root.getAttribute("data-theme")) || null;
// Fotogramas dibujados desde que abrió la app (sirve para comprobar que oculta no dibuja).
Crt.frames = 0;

let webgl = null;
Crt.supported = () => {
    if (webgl === null) {
        const gl = document.createElement("canvas").getContext("webgl2");
        webgl = !!gl;
        gl?.getExtension("WEBGL_lose_context")?.loseContext();
    }
    return webgl;
};

// Sin elección del usuario, la capa queda apagada en modo ligero.
Crt.fxOn = () => {
    const saved = prefs.get("atelier-theme-fx");
    return saved ? saved === "on" : root.dataset.light !== "1";
};
const media = window.matchMedia("(prefers-reduced-motion: reduce)");
Crt.reducedMotion = () => {
    const mode = root.getAttribute("data-motion");
    return mode === "reduce" || (mode !== "full" && media.matches);
};
Crt.fps = () => {
    const n = parseInt(prefs.get("atelier-crt-fps"), 10);
    return n === 15 || n === 60 ? n : 30;
};

// Bucle de dibujo con tope de fotogramas. Oculta la ventana, no dibuja ni uno;
// con `animated` en falso solo dibuja cuando se le pide.
Crt.createLoop = draw => {
    let timer = 0, raf = 0, running = false, animated = false;
    const cancel = () => { clearTimeout(timer); cancelAnimationFrame(raf); timer = raf = 0; };
    const tick = () => {
        raf = 0;
        Crt.frames++;
        draw();
        // Los 8 ms son el margen para que el siguiente refresco caiga a tiempo.
        if (animated) timer = setTimeout(request, Math.max(0, 1000 / Crt.fps() - 8));
    };
    const request = () => { if (running && !raf && !document.hidden) raf = requestAnimationFrame(tick); };
    const visibility = () => { cancel(); request(); };
    document.addEventListener("visibilitychange", visibility);
    return {
        start(move) { running = true; animated = move; cancel(); request(); },
        redraw() { if (!animated) request(); },
        stop() { running = false; cancel(); },
        dispose() { running = false; cancel(); document.removeEventListener("visibilitychange", visibility); },
    };
};

// ── Capa sobre la interfaz ───────────────────────────────────────────────
const VERT = `#version 300 es
void main() {
  vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;
const FRAG = `#version 300 es
precision highp float;
uniform vec2 size;
uniform float part, scale, time, dot_, kind, intensity, spacing, noise, flicker, sweep, thickness, speed, up, ambient, frameWidth, radius, shine, grain;
uniform vec3 tint, frameColor;
out vec4 color;
float hash(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
void over(inout vec4 acc, vec3 c, float a) { acc = vec4(c * a, a) + acc * (1.0 - a); }
void main() {
  // Las medidas van en píxeles de pantalla aunque el lienzo que se mueve sea más pequeño.
  vec2 px = vec2(gl_FragCoord.x * scale, size.y - gl_FragCoord.y * scale);
  vec2 uv = px / size;
  vec4 acc = vec4(0.0);
  if (part > 0.5) {
    // Lo que se mueve: ruido, franja y parpadeo.
    if (noise > 0.0) {
      float n = hash(floor(px / 2.0) + fract(time * 7.31) * vec2(113.0, 197.0));
      over(acc, tint, n * n * n * noise * 0.24);
    }
    if (sweep > 0.0) {
      float y = up > 0.5 ? size.y - px.y : px.y;
      float band = fract(smoothstep(-thickness, 0.0, y - (size.y + thickness) * fract(time * speed)));
      over(acc, tint, band * sweep * 0.12);
    }
    if (flicker > 0.0) over(acc, vec3(0.0), hash(vec2(floor(time * 24.0), 3.0)) * flicker * 0.12);
    color = acc;
    return;
  }
  float period = max(2.0, floor(dot_ * spacing));
  vec2 cell = fract(px / period);
  if (kind == 1.0 || kind == 3.0) over(acc, vec3(0.0), (cell.y < 0.45 ? 0.20 : 0.0) * intensity);
  if (kind == 2.0) over(acc, vec3(0.0), (cell.y < 0.4 || cell.x < 0.4 ? 0.16 : 0.0) * intensity);
  if (kind == 3.0) {
    int column = int(mod(floor(px.x / max(1.0, floor(dot_ / 3.0))), 3.0));
    over(acc, vec3(column == 0 ? 1.0 : 0.0, column == 1 ? 1.0 : 0.0, column == 2 ? 1.0 : 0.0), 0.07 * intensity);
  }
  if (grain > 0.0) {
    float n = hash(floor(px / 2.0));
    over(acc, tint, n * n * n * grain * 0.24);
  }
  vec2 c = uv - 0.5;
  over(acc, vec3(0.0), clamp(dot(c, c) * 0.55 - 0.05, 0.0, 0.3));
  // Reflejo del cristal, arriba a la izquierda.
  over(acc, vec3(1.0), ambient * max(0.0, 1.0 - length((uv - vec2(0.27, 0.12)) * vec2(1.0, 1.9)) * 1.8) * 0.11);
  // Marco: un rectángulo redondeado; la sombra cae hacia la pantalla.
  vec2 half_ = size * 0.5 - vec2(frameWidth);
  vec2 q = abs(px - size * 0.5) - (half_ - vec2(radius));
  float d = length(max(q, vec2(0.0))) + min(max(q.x, q.y), 0.0) - radius;
  over(acc, vec3(0.0), (1.0 - smoothstep(0.0, 12.0, -d)) * step(d, 0.0) * 0.4);
  float edge = smoothstep(-0.7, 0.7, d);
  if (edge > 0.0) {
    float depth = clamp(d / max(frameWidth, 1.0), 0.0, 1.0);
    vec3 body = frameColor * (0.55 + 0.45 * depth) * (uv.y < 0.5 ? 1.0 : 1.12);
    body += vec3(shine * 0.35) * (1.0 - smoothstep(0.0, 0.35, depth)) * (1.0 - uv.y);
    over(acc, body + vec3((hash(px) - 0.5) * 0.04), edge);
  }
  color = acc;
}`;

let layer = null;

// Lo fijo se dibuja una sola vez y se guarda en un lienzo 2D; lo que se mueve va en
// el de WebGL, a media resolución (es grano y luz suave): así cuesta la cuarta parte.
const MOVING_SCALE = 2;

function createLayer() {
    const still = document.createElement("canvas"), canvas = document.createElement("canvas");
    still.id = "crt-overlay";
    canvas.id = "crt-overlay-moving";
    for (const c of [still, canvas]) c.setAttribute("aria-hidden", "true");
    const gl = canvas.getContext("webgl2", { alpha: true, premultipliedAlpha: true, antialias: false, depth: false, stencil: false });
    if (!gl) return null;
    const program = gl.createProgram();
    for (const [type, code] of [[gl.VERTEX_SHADER, VERT], [gl.FRAGMENT_SHADER, FRAG]]) {
        const shader = gl.createShader(type);
        gl.shaderSource(shader, code);
        gl.compileShader(shader);
        gl.attachShader(program, shader);
    }
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) { console.error("Capa CRT:", gl.getProgramInfoLog(program)); return null; }
    gl.useProgram(program);
    const at = new Map();
    const set = (name, ...v) => {
        if (!at.has(name)) at.set(name, gl.getUniformLocation(program, name));
        gl[`uniform${v.length}f`](at.get(name), ...v);
    };
    document.body.append(still, canvas);
    const started = performance.now();
    let animated = false, width = 0, height = 0;

    function paint(target, part, scale, time) {
        const w = Math.ceil(width / scale), h = Math.ceil(height / scale);
        if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
        gl.viewport(0, 0, w, h);
        set("size", width, height);
        set("part", part);
        set("scale", scale);
        set("time", time);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        // En la misma tarea: el dibujo de WebGL todavía está en el lienzo.
        if (target) {
            target.width = w;
            target.height = h;
            target.getContext("2d").drawImage(canvas, 0, 0);
        }
    }
    let stale = true;
    const loop = Crt.createLoop(() => {
        const box = still.getBoundingClientRect(), dpr = window.devicePixelRatio || 1;
        const w = Math.round(box.width * dpr), h = Math.round(box.height * dpr);
        if (!w || !h) return;
        if (w !== width || h !== height) { width = w; height = h; stale = true; }
        if (stale) {
            stale = false;
            paint(still, 0, 1, 0);
        }
        if (animated) paint(null, 1, MOVING_SCALE, (performance.now() - started) / 1000);
    });
    canvas.addEventListener("webglcontextlost", () => removeLayer());
    const resize = () => loop.redraw();
    window.addEventListener("resize", resize);
    return {
        canvas, loop,
        apply(profile, move) {
            const d = Crt.deriveProfile(profile), dpr = window.devicePixelRatio || 1;
            const frame = Crt.frameWidth(profile);
            animated = move && (profile.staticNoise > 0 || profile.flickering > 0 || (profile.glowingLine > 0 && profile.sweepSpeed > 0));
            canvas.hidden = !animated;
            set("dot_", 3 * dpr);
            set("kind", profile.rasterization === 4 ? 0 : profile.rasterization);
            set("intensity", profile.scanlineIntensity);
            set("spacing", profile.scanlineSpacing);
            set("noise", profile.staticNoise);
            set("grain", animated ? 0 : profile.staticNoise);
            set("flicker", profile.flickering);
            set("sweep", profile.sweepSpeed > 0 ? profile.glowingLine : 0);
            set("thickness", profile.sweepThickness * dpr);
            set("speed", profile.sweepSpeed);
            set("up", profile.sweepUp ? 1 : 0);
            set("ambient", profile.ambientLight);
            set("frameWidth", frame * dpr);
            set("radius", (6 + profile.screenRadius * 24) * dpr);
            set("shine", profile.frameShininess);
            set("tint", ...d.fontColor);
            set("frameColor", ...d.frameColor);
            root.style.setProperty("--crt-frame", `${frame}px`);
            stale = true;
            loop.start(animated);
        },
        dispose() {
            window.removeEventListener("resize", resize);
            loop.dispose();
            still.remove();
            canvas.remove();
            gl.getExtension("WEBGL_lose_context")?.loseContext();
        },
    };
}
// Grosor del marco en píxeles de interfaz.
Crt.frameWidth = p => Math.round(4 + p.frameSize * 22 + p.screenCurvature * 8);

function removeLayer() {
    layer?.dispose();
    layer = null;
    root.style.removeProperty("--crt-frame");
}

function sync() {
    const theme = Crt.current();
    root.toggleAttribute("data-crt", !!theme);
    const wanted = theme && Crt.fxOn() && !root.hasAttribute("data-home") && Crt.supported();
    if (!wanted) { removeLayer(); return; }
    layer ||= createLayer();
    layer?.apply(theme.profile, !Crt.reducedMotion());
}
Crt.sync = sync;

// ── Sonidos ──────────────────────────────────────────────────────────────
// [frecuencia, inicio, duración] en hercios y segundos.
const NOTES = {
    move: [[660, 0, 0.035]],
    category: [[440, 0, 0.03], [587, 0.03, 0.05]],
    select: [[523, 0, 0.05], [784, 0.05, 0.11]],
    open: [[392, 0, 0.04], [523, 0.04, 0.04], [659, 0.08, 0.07]],
    back: [[523, 0, 0.04], [349, 0.04, 0.08]],
};
const soundOn = () => prefs.get("atelier-theme-sound") === "on";
let audio = null, rest = 0, touched = false;
function play(kind) {
    if (!Crt.current() || !touched || !soundOn()) return;
    try {
        audio ||= new AudioContext();
        clearTimeout(rest);
        audio.resume();
        const start = audio.currentTime + .005;
        for (const [freq, at, length] of NOTES[kind]) {
            const osc = audio.createOscillator(), gain = audio.createGain();
            osc.type = "square";
            osc.frequency.value = freq;
            gain.gain.setValueAtTime(.03, start + at);
            gain.gain.exponentialRampToValueAtTime(.0001, start + at + length);
            osc.connect(gain).connect(audio.destination);
            osc.start(start + at);
            osc.stop(start + at + length + .02);
        }
        // Un flujo de audio abierto mantiene ocupado al servidor de sonido.
        rest = setTimeout(() => audio.suspend(), 700);
    } catch (e) { console.warn(e); }
}
Crt.play = play;
const touch = () => { touched = true; };
document.addEventListener("pointerdown", touch, true);
document.addEventListener("keydown", touch, true);
document.addEventListener("click", e => {
    if (e.target.closest?.("button, [role=switch], [role=tab]") && !e.target.closest("#crt-home")) play("move");
}, true);

// ── Al cambiar de herramienta ────────────────────────────────────────────
function enter() {
    Crt.home?.close();
    if (!Crt.current()) return;
    play("open");
    if (!Crt.fxOn() || Crt.reducedMotion()) return;
    const el = document.getElementById("content");
    el.classList.remove("crt-enter");
    void el.offsetWidth;   // reinicia la animación
    el.classList.add("crt-enter");
}

document.addEventListener("DOMContentLoaded", () => {
    // main.js ya decidió si es un equipo modesto.
    new MutationObserver(sync).observe(root, { attributes: true, attributeFilter: ["data-theme", "data-motion", "data-light", "data-home"] });
    prefs.watch("atelier-theme-fx", sync);
    prefs.watch("atelier-crt-fps", sync);
    media.addEventListener("change", sync);
    document.getElementById("content").addEventListener("animationend", e => {
        if (e.target === e.currentTarget) e.currentTarget.classList.remove("crt-enter");
    });
});

window.AtelierFx = { enter, on: Crt.fxOn, soundOn, preview: () => { touched = true; play("open"); } };
})();
