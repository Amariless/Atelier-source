// Lo que themes-live.css no puede hacer solo: apagar los efectos, la transición
// al cambiar de herramienta y los sonidos, que se sintetizan aquí (no hay
// archivos de audio).
(() => {
    const root = document.documentElement, prefs = window.AtelierPrefs;
    const skin = () => window.AtelierThemes.skin(root.getAttribute("data-theme"));

    // Sin elección del usuario, los efectos quedan apagados en modo ligero.
    const fxOn = () => {
        const saved = prefs.get("atelier-theme-fx");
        return saved ? saved === "on" : root.dataset.light !== "1";
    };
    const soundOn = () => prefs.get("atelier-theme-sound") === "on";
    const applyFx = () => { if (fxOn()) root.removeAttribute("data-fx"); else root.setAttribute("data-fx", "off"); };

    // ── Sonidos ──────────────────────────────────────────────────────────────
    let audio = null, rest = 0, touched = false;
    function play(kind) {
        const sound = skin()?.sound;
        if (!sound || !touched || !soundOn()) return;
        try {
            audio ||= new AudioContext();
            clearTimeout(rest);
            audio.resume();
            const start = audio.currentTime + .005;
            for (const [freq, at, length] of sound[kind]) {
                const osc = audio.createOscillator(), gain = audio.createGain();
                osc.type = sound.wave;
                osc.frequency.value = freq;
                gain.gain.setValueAtTime(.04, start + at);
                gain.gain.exponentialRampToValueAtTime(.0001, start + at + length);
                osc.connect(gain).connect(audio.destination);
                osc.start(start + at);
                osc.stop(start + at + length + .02);
            }
            // Un flujo de audio abierto mantiene ocupado al servidor de sonido.
            rest = setTimeout(() => audio.suspend(), 700);
        } catch (e) { console.warn(e); }
    }
    const touch = () => { touched = true; };
    document.addEventListener("pointerdown", touch, true);
    document.addEventListener("keydown", touch, true);
    document.addEventListener("click", e => {
        if (e.target.closest?.("button, [role=switch], [role=tab]")) play("tap");
    }, true);

    // ── Al cambiar de herramienta ────────────────────────────────────────────
    function enter() {
        play("open");
        if (!skin()) return;
        for (const id of ["content", "titlebar-title"]) {
            const el = document.getElementById(id);
            el.classList.remove("fx-enter");
            void el.offsetWidth;   // reinicia la animación
            el.classList.add("fx-enter");
        }
    }

    document.addEventListener("DOMContentLoaded", () => {
        // main.js ya decidió si es un equipo modesto.
        prefs.watch("atelier-theme-fx", applyFx);
        document.getElementById("content").addEventListener("animationend", e => {
            if (e.target === e.currentTarget) e.currentTarget.classList.remove("fx-enter");
        });
    });

    window.AtelierFx = { enter, on: fxOn, soundOn, preview: () => { touched = true; play("open"); } };
})();
