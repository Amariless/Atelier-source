#!/usr/bin/env python3
"""Mide las tarjetas de tema (bienvenida y Configuración) con todos los temas.

Comprueba, a varios anchos de ventana y con el riel abierto y cerrado, que hay una
tarjeta por colección, que todas miden lo mismo y que ningún tema cambia su tamaño,
su posición en la rejilla ni el ancho de la rejilla, y que esta no se sale.

    python3 scripts/check-theme-cards.py [BINARIO]

El binario tiene que llevar la interfaz dentro (cargo build --features
tauri/custom-protocol, o uno de lanzamiento). Solo Linux: usa un escritorio
invisible (kwin_wayland, Xwayland), WebKitWebDriver, xdotool y un bus D-Bus propio,
con un HOME vacío que se borra al acabar.
"""
import json
import os
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DISPLAY, PORT = ":73", 4673
WELCOME_WIDTHS = (700, 900, 1280)
SETTINGS_WIDTHS = (700, 900, 1000, 1150, 1280, 1920)
BUS = """<!DOCTYPE busconfig PUBLIC "-//freedesktop//DTD D-Bus Bus Configuration 1.0//EN"
 "http://www.freedesktop.org/standards/dbus/1.0/busconfig.dtd">
<busconfig><type>session</type><listen>unix:tmpdir=/tmp</listen><auth>EXTERNAL</auth>
<policy context="default"><allow send_destination="*" eavesdrop="true"/><allow eavesdrop="true"/><allow own="*"/></policy></busconfig>
"""

MEASURE = """const done = arguments[arguments.length - 1], sel = arguments[0];
document.fonts.ready.then(() => requestAnimationFrame(() => setTimeout(() => {
    const grids = [...document.querySelectorAll(sel)].filter(g => g.getClientRects().length);
    const box = e => e.getBoundingClientRect(), n = v => Math.round(v * 2) / 2;
    const cards = grids.flatMap(g => [...g.children]);
    done({
        cards: cards.length,
        slices: grids.reduce((s, g) => s + g.querySelectorAll(".tslice").length, 0),
        sizes: [...new Set(cards.map(c => n(box(c).width) + "x" + n(box(c).height)))],
        places: cards.map(c => n(box(c).left - box(c.parentElement).left) + "," + n(box(c).top - box(c.parentElement).top)).join(" "),
        grids: grids.map(g => n(box(g).width)).join(" "),
        overflow: grids.some(g => box(g).right > box(g.parentElement).right + 0.5),
    });
}, 80)));"""


def request(method, path, body=None):
    req = urllib.request.Request(f"http://127.0.0.1:{PORT}{path}", method=method,
                                 data=None if body is None else json.dumps(body).encode(),
                                 headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=120) as res:
            return json.load(res)["value"]
    except urllib.error.HTTPError as e:
        raise RuntimeError(e.read().decode()[:800]) from None


class App:
    def __init__(self, binary, tmp):
        home = tmp / "home"
        for d in (home / ".config", home / ".local/share/atelier/bin", tmp / "run"):
            d.mkdir(parents=True)
        (tmp / "run").chmod(0o700)
        # La app baja su propio yt-dlp si no lo encuentra: se deja uno de mentira.
        fake = home / ".local/share/atelier/bin/yt-dlp"
        fake.write_text("#!/bin/sh\necho 2026.01.01\n")
        fake.chmod(0o755)
        (tmp / "bus.conf").write_text(BUS)
        (tmp / "inside.sh").write_text(f"""#!/bin/sh
Xwayland {DISPLAY} -geometry 1920x1080 >"{tmp}/xwayland.log" 2>&1 &
X=$!
sleep 2
DISPLAY={DISPLAY} GDK_BACKEND=x11 TAURI_WEBVIEW_AUTOMATION=true WebKitWebDriver --port={PORT} >"{tmp}/driver.log" 2>&1
kill $X
""")
        (tmp / "inside.sh").chmod(0o755)
        env = {"PATH": "/usr/local/bin:/usr/bin:/bin", "HOME": str(home), "XDG_RUNTIME_DIR": str(tmp / "run"),
               "LANG": "es_ES.UTF-8", "LIBGL_ALWAYS_SOFTWARE": "1", "PULSE_SERVER": "unix:/nonexistent",
               "PIPEWIRE_REMOTE": "/nonexistent", "PIPEWIRE_RUNTIME_DIR": "/nonexistent"}
        mesa = Path("/usr/share/glvnd/egl_vendor.d/50_mesa.json")
        if mesa.exists():
            env.update(__GLX_VENDOR_LIBRARY_NAME="mesa", __EGL_VENDOR_LIBRARY_FILENAMES=str(mesa))
        self.session = subprocess.Popen(
            ["dbus-run-session", f"--config-file={tmp / 'bus.conf'}", "--", "kwin_wayland", "--virtual",
             "--no-lockscreen", "--no-global-shortcuts", "--no-kactivities", "--socket", "wl-cards",
             "--width", "1920", "--height", "1080", f"--exit-with-session={tmp / 'inside.sh'}"],
            env=env, cwd=str(home), stdout=open(tmp / "kwin.log", "w"), stderr=subprocess.STDOUT, start_new_session=True)
        caps = {"capabilities": {"alwaysMatch": {"webkitgtk:browserOptions": {"binary": str(binary), "args": []}}}}
        for _ in range(100):
            try:
                self.id = request("POST", "/session", caps)["sessionId"]
                break
            except (OSError, RuntimeError):
                time.sleep(0.3)
        else:
            raise SystemExit("no se pudo abrir la app: " + (tmp / "driver.log").read_text()[-800:])

    def js(self, script, *args):
        return request("POST", f"/session/{self.id}/execute/sync", {"script": script, "args": list(args)})

    def measure(self, sel):
        return request("POST", f"/session/{self.id}/execute/async", {"script": MEASURE, "args": [sel]})

    def wait(self, script):
        for _ in range(200):
            if self.js(script):
                return
            time.sleep(0.1)
        raise SystemExit("no llegó: " + script)

    def resize(self, width):
        height = {700: 500, 900: 620, 1920: 1080}.get(width, 800)
        subprocess.run(["sh", "-c", f"xdotool search --name '^Atelier$' | while read w; do "
                        f"xdotool windowmove $w 0 0 windowsize $w {width} {height}; done"],
                       env={"DISPLAY": DISPLAY, "PATH": "/usr/bin:/bin"}, timeout=20, check=True)
        self.wait(f"return innerWidth === {width}")

    def close(self):
        try:
            request("DELETE", f"/session/{self.id}")
        except (OSError, RuntimeError, AttributeError):
            pass
        try:
            os.killpg(self.session.pid, signal.SIGTERM)
        except ProcessLookupError:
            pass
        self.session.wait(timeout=30)
        # KWin aún escribe al salir: el HOME se borra cuando no queda nadie del grupo.
        for _ in range(100):
            try:
                os.killpg(self.session.pid, 0)
            except ProcessLookupError:
                break
            time.sleep(0.1)


def sweep(app, scope, label, themes, cards, failures):
    """Elige cada tema en la propia pantalla y compara las medidas."""
    seen = {}
    for theme in themes:
        app.js("document.querySelector(arguments[0] + ` .tslice[data-theme-id='${arguments[1]}']`).click()", scope, theme)
        m = app.measure(scope + " .tcards")
        problems = []
        if (m["cards"], m["slices"]) != (cards, len(themes)):
            problems.append(f"{m['cards']} tarjetas y {m['slices']} partes (se esperaban {cards} y {len(themes)})")
        if len(m["sizes"]) != 1:
            problems.append("tarjetas de distinto tamaño: " + ", ".join(m["sizes"]))
        if m["overflow"]:
            problems.append("la rejilla se sale de su sitio")
        if problems:
            failures.append(f"{label}, {theme}: " + "; ".join(problems))
        seen.setdefault((tuple(m["sizes"]), m["places"], m["grids"]), []).append(theme)
    if len(seen) != 1:
        failures.append(f"{label}: la rejilla cambia según el tema: " +
                        " | ".join(f"{k[0]} ancho {k[2]} con {v[:4]}" for k, v in seen.items()))
    print(f"{label:34} {len(themes)} temas, tarjeta {next(iter(seen))[0][0]}, variantes de rejilla: {len(seen)}")


def main():
    given = sys.argv[1:]
    builds = [Path(given[0])] if given else [ROOT / "src-tauri/target/debug/atelier", ROOT / "src-tauri/target/release/atelier"]
    binary = next((b.resolve() for b in builds if b.is_file()), None)
    if not binary:
        raise SystemExit("no hay binario: pásalo como argumento")
    missing = [t for t in ("dbus-run-session", "kwin_wayland", "Xwayland", "WebKitWebDriver", "xdotool") if not shutil.which(t)]
    if missing:
        raise SystemExit("falta: " + ", ".join(missing))
    tmp = Path(tempfile.mkdtemp(prefix="atelier-cards-"))  # sin espacios: KWin parte la orden
    app, failures = None, []
    try:
        app = App(binary, tmp)
        app.wait("return !!(window.AtelierI18n && document.querySelector('.wl .tslice'))")
        themes = app.js("return AtelierThemes.families.flatMap(f => f.themes.map(t => t.id))")
        cards = app.js("return AtelierThemes.cards().length")
        app.js("document.querySelector('[data-more-toggle]').click()")
        for width in WELCOME_WIDTHS:
            app.resize(width)
            sweep(app, ".wl", f"bienvenida {width}", themes, cards, failures)
        app.js("document.querySelector('.wl .wl-skip').click(); AtelierShell.open('Settings')")
        app.wait("return !!document.querySelector('[data-nav=\"temas\"]')")
        app.js("document.querySelector('[data-nav=\"temas\"]').click()")
        app.wait("return !!document.querySelector('.themes-groups-container .tslice')")
        for rail in ("cerrado", "abierto"):
            if app.js("return document.querySelector('#sidebar').classList.contains('rail-mini')") != (rail == "cerrado"):
                app.js("document.querySelector('#rail-toggle').click()")
                time.sleep(0.8)
            for width in SETTINGS_WIDTHS:
                app.resize(width)
                sweep(app, ".themes-groups-container", f"ajustes {width}, riel {rail}", themes, cards, failures)
    finally:
        if app:
            app.close()
        shutil.rmtree(tmp, ignore_errors=True)
    for f in failures[:30]:
        print("FALLA:", f)
    print(f"\n{len(failures)} problema(s).")
    sys.exit(1 if failures else 0)


if __name__ == "__main__":
    main()
