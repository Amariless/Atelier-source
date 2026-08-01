"""
generate_icons.py
Genera SVGs de minimize / maximize / close para la titlebar de alejo-tools.
Cada "perfil" define geometría + estilo para una familia de temas.

Uso:
    python generate_icons.py

Salida: icons/<profile>/{minimize,maximize,close}.svg
"""

import os, math

# ── Utilidades ───────────────────────────────────────────────────────────────

def svg(w, h, content, extra_attrs=""):
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" '
        f'viewBox="0 0 {w} {h}" width="{w}" height="{h}" {extra_attrs}>\n'
        f'{content}\n'
        f'</svg>'
    )

def line(x1, y1, x2, y2, stroke="currentColor", width=1.5, cap="round", extra=""):
    return (f'<line x1="{x1}" y1="{y1}" x2="{x2}" y2="{y2}" '
            f'stroke="{stroke}" stroke-width="{width}" '
            f'stroke-linecap="{cap}" {extra}/>')

def rect(x, y, w, h, stroke="currentColor", fill="none", width=1.5, rx=0, extra=""):
    return (f'<rect x="{x}" y="{y}" width="{w}" height="{h}" '
            f'fill="{fill}" stroke="{stroke}" stroke-width="{width}" rx="{rx}" {extra}/>')

def path(d, stroke="currentColor", fill="none", width=1.5, cap="round", join="round", extra=""):
    return (f'<path d="{d}" fill="{fill}" stroke="{stroke}" '
            f'stroke-width="{width}" stroke-linecap="{cap}" '
            f'stroke-linejoin="{join}" {extra}/>')

def circle(cx, cy, r, stroke="currentColor", fill="none", width=1.5, extra=""):
    return f'<circle cx="{cx}" cy="{cy}" r="{r}" fill="{fill}" stroke="{stroke}" stroke-width="{width}" {extra}/>'

def write(profile, name, content):
    d = f"/home/claude/icons/{profile}"
    os.makedirs(d, exist_ok=True)
    with open(f"{d}/{name}.svg", "w") as f:
        f.write(content)

# ── PERFILES ─────────────────────────────────────────────────────────────────
# Cada perfil: minimize / maximize / close en 16×16 (escala bien a cualquier tamaño)

S = 16  # viewBox size estándar

def make_profile(name, min_fn, max_fn, close_fn):
    write(name, "minimize", min_fn())
    write(name, "maximize", max_fn())
    write(name, "close",    close_fn())
    print(f"  ✓ {name}")


# ── 1. THIN — líneas finas, redondeadas. Para: industrial, vaporwave, y2k
def thin():
    def mn():
        return svg(S, S, line(3, 11, 13, 11, width=1.5))
    def mx():
        return svg(S, S, rect(3, 3, 10, 10, width=1.5, rx=1))
    def cl():
        return svg(S, S,
            line(4, 4, 12, 12, width=1.5) + "\n" +
            line(12, 4, 4, 12, width=1.5))
    make_profile("thin", mn, mx, cl)


# ── 2. BOLD — líneas gruesas, sin redondear. Para: industrial-light, dos, bios
def bold():
    def mn():
        return svg(S, S, line(3, 10, 13, 10, width=2.5, cap="square"))
    def mx():
        return svg(S, S, rect(3, 3, 10, 10, width=2, rx=0))
    def cl():
        return svg(S, S,
            line(4, 4, 12, 12, width=2.5, cap="square") + "\n" +
            line(12, 4, 4, 12, width=2.5, cap="square"))
    make_profile("bold", mn, mx, cl)


# ── 3. PIXEL — todo en coordenadas enteras, sin antialias. Para: 1-bit, gameboy, nes
def pixel():
    # Usar shape-rendering="crispEdges" para pixel perfecto
    def mn():
        rects = "\n".join(
            f'<rect x="{x}" y="10" width="1" height="1" fill="currentColor"/>'
            for x in range(4, 12)
        )
        return svg(S, S, rects, 'shape-rendering="crispEdges"')
    def mx():
        # Borde exterior 8×8 en pixel art
        top    = "".join(f'<rect x="{x}" y="4" width="1" height="1" fill="currentColor"/>' for x in range(4,12))
        bot    = "".join(f'<rect x="{x}" y="11" width="1" height="1" fill="currentColor"/>' for x in range(4,12))
        left   = "".join(f'<rect x="4" y="{y}" width="1" height="1" fill="currentColor"/>' for y in range(4,12))
        right  = "".join(f'<rect x="11" y="{y}" width="1" height="1" fill="currentColor"/>' for y in range(4,12))
        return svg(S, S, top+bot+left+right, 'shape-rendering="crispEdges"')
    def cl():
        # X en pixel art
        pairs = [(4,4),(5,5),(6,6),(7,7),(8,8),(9,9),(10,10),(11,11),
                 (11,4),(10,5),(9,6),(8,7),(7,8),(6,9),(5,10),(4,11)]
        rects = "".join(
            f'<rect x="{x}" y="{y}" width="1" height="1" fill="currentColor"/>'
            for x,y in pairs
        )
        return svg(S, S, rects, 'shape-rendering="crispEdges"')
    make_profile("pixel", mn, mx, cl)


# ── 4. AERO — redondeado suave, con drop-shadow via filter. Para: windows7
def aero():
    def mn():
        inner = line(3, 11, 13, 11, stroke="currentColor", width=1.5)
        return svg(S, S,
            '<defs><filter id="s"><feDropShadow dx="0" dy="1" stdDeviation="0.5" flood-opacity="0.3"/></filter></defs>\n'
            + f'<g filter="url(#s)">{inner}</g>')
    def mx():
        inner = rect(3, 3, 10, 10, width=1.5, rx=2)
        return svg(S, S,
            '<defs><filter id="s"><feDropShadow dx="0" dy="1" stdDeviation="0.5" flood-opacity="0.3"/></filter></defs>\n'
            + f'<g filter="url(#s)">{inner}</g>')
    def cl():
        inner = (line(4,4,12,12,width=1.5) + "\n" + line(12,4,4,12,width=1.5))
        return svg(S, S,
            '<defs><filter id="s"><feDropShadow dx="0" dy="1" stdDeviation="0.5" flood-opacity="0.3"/></filter></defs>\n'
            + f'<g filter="url(#s)">{inner}</g>')
    make_profile("aero", mn, mx, cl)


# ── 5. LUNA (XP) — iconos más pequeños, con sombra de texto. Para: windowsxp
def luna():
    def mn():
        return svg(S, S,
            '<defs><filter id="s"><feDropShadow dx="1" dy="1" stdDeviation="0.3" flood-opacity="0.5"/></filter></defs>\n'
            + f'<g filter="url(#s)">{line(4,11,12,11,width=2,cap="square")}</g>')
    def mx():
        # Doble borde XP: inner top bar más grueso
        body = rect(3,4,10,9,width=1.5,rx=0)
        topbar = line(3,4,13,4,width=3,cap="square")
        return svg(S, S,
            '<defs><filter id="s"><feDropShadow dx="1" dy="1" stdDeviation="0.3" flood-opacity="0.5"/></filter></defs>\n'
            + f'<g filter="url(#s)">{body}\n{topbar}</g>')
    def cl():
        return svg(S, S,
            '<defs><filter id="s"><feDropShadow dx="1" dy="1" stdDeviation="0.3" flood-opacity="0.5"/></filter></defs>\n'
            + f'<g filter="url(#s)">{line(4,4,12,12,width=2,cap="square")}\n{line(12,4,4,12,width=2,cap="square")}</g>')
    make_profile("luna", mn, mx, cl)


# ── 6. AQUA — "gummy bear" Mac OS X 10.0-10.4. Círculos con gradiente SVG
def aqua():
    # Minimize: yellow dot, Maximize: green dot, Close: red dot
    # Para close usamos solo el path de la X, el fondo circular lo hace CSS
    def mn():
        # Línea horizontal para el símbolo dentro del dot
        return svg(S, S, line(5, 8, 11, 8, width=1.5))
    def mx():
        # Dos flechas diagonales apuntando afuera
        arrows = (
            path("M 6 6 L 10 10", width=1.5) + "\n" +
            path("M 10 6 L 6 10", width=1.5)
        )
        return svg(S, S, arrows)
    def cl():
        return svg(S, S,
            line(5,5,11,11,width=1.5) + "\n" +
            line(11,5,5,11,width=1.5))
    make_profile("aqua", mn, mx, cl)


# ── 7. LEOPARD — Mac OS X 10.5. Círculos con gloss, iconos dentro. Igual que aqua
#    (el color/gloss lo hace CSS; el SVG solo provee el glifo)
def leopard():
    def mn():
        return svg(S, S, line(5, 8, 11, 8, stroke="currentColor", width=1.5, cap="round"))
    def mx():
        return svg(S, S,
            path("M5 5 L11 5 L11 11 L5 11 Z", width=1.5, fill="none"))
    def cl():
        return svg(S, S,
            line(5,5,11,11,width=1.5) + "\n" +
            line(11,5,5,11,width=1.5))
    make_profile("leopard", mn, mx, cl)


# ── 8. MACOS-MODERN — macOS 11+. Círculos sólidos, sin icono visible
#    Los iconos aparecen solo en hover (el CSS controla opacidad)
def macos_modern():
    def mn():
        # Rect relleno (el CSS lo oculta en no-hover)
        return svg(S, S, line(5,8,11,8,width=1.5,cap="round"))
    def mx():
        # Fullscreen arrows
        content = (
            path("M5 5 L5 5", width=1) + "\n" +   # placeholder
            path("M5 5 L9 5 M5 5 L5 9", width=1.5, cap="round") + "\n" +
            path("M11 11 L7 11 M11 11 L11 7", width=1.5, cap="round")
        )
        return svg(S, S, content)
    def cl():
        return svg(S, S,
            line(5,5,11,11,width=1.5,cap="round") + "\n" +
            line(11,5,5,11,width=1.5,cap="round"))
    make_profile("macos-modern", mn, mx, cl)


# ── 9. AMIGA — flechas y símbolos retro. Para: amiga
def amiga():
    def mn():
        # Flecha abajo (Workbench usa ▼ para scroll down/minimize)
        return svg(S, S, path("M8 12 L4 6 L12 6 Z", fill="currentColor", stroke="none", width=0))
    def mx():
        # Flecha arriba
        return svg(S, S, path("M8 4 L12 10 L4 10 Z", fill="currentColor", stroke="none", width=0))
    def cl():
        # Cuadrado relleno — el "gadget" de cierre del Amiga
        return svg(S, S, rect(4,4,8,8, fill="currentColor", stroke="none", width=0))
    make_profile("amiga", mn, mx, cl)


# ── 10. MACOS9 — Classic Mac. Cuadraditos con relieve
def macos9():
    def mn():
        return svg(S, S, line(4,10,12,10,width=2,cap="square"))
    def mx():
        # Cuadrado con barra superior gruesa (ventana Mac OS 9)
        return svg(S, S,
            rect(3,3,10,10,width=1.5,rx=0) + "\n" +
            line(3,6,13,6,width=1.5,cap="square"))
    def cl():
        return svg(S, S,
            line(4,4,12,12,width=2,cap="square") + "\n" +
            line(12,4,4,12,width=2,cap="square"))
    make_profile("macos9", mn, mx, cl)


# ── 11. PS1 — PlayStation 1 BIOS. Iconos de formas (○ □ △ ×)
def ps1():
    def mn():
        # △ = minimize (arriba)
        return svg(S, S, path("M8 3 L13 13 L3 13 Z", stroke="currentColor", fill="none", width=1.5))
    def mx():
        # □ = maximize
        return svg(S, S, rect(3,3,10,10,width=1.5,rx=0))
    def cl():
        # × = close
        return svg(S, S,
            line(4,4,12,12,width=1.5) + "\n" +
            line(12,4,4,12,width=1.5))
    make_profile("ps1", mn, mx, cl)


# ── 12. CRT — fósforo, iconos simples con glow (el glow lo hace CSS)
def crt():
    def mn():
        return svg(S, S, line(3,11,13,11,width=1.5,cap="square"))
    def mx():
        return svg(S, S, rect(3,3,10,10,width=1.5,rx=0))
    def cl():
        return svg(S, S,
            line(4,4,12,12,width=1.5,cap="square") + "\n" +
            line(12,4,4,12,width=1.5,cap="square"))
    make_profile("crt", mn, mx, cl)


# ── 13. Y2K — cromado, con path más expresivo
def y2k():
    def mn():
        # Línea con terminaciones en diamante
        return svg(S, S,
            line(3,9,13,9,width=1.5) + "\n" +
            path("M3 9 L5 7 L3 9 L5 11 Z M13 9 L11 7 L13 9 L11 11 Z",
                 fill="currentColor", stroke="none", width=0))
    def mx():
        # Cuadrado con esquinas cortadas
        return svg(S, S,
            path("M5 3 L11 3 L13 5 L13 11 L11 13 L5 13 L3 11 L3 5 Z",
                 stroke="currentColor", fill="none", width=1.5))
    def cl():
        return svg(S, S,
            line(4,4,12,12,width=1.5) + "\n" +
            line(12,4,4,12,width=1.5))
    make_profile("y2k", mn, mx, cl)


# ── GENERAR TODOS ─────────────────────────────────────────────────────────────
print("Generando perfiles de iconos...")
thin()
bold()
pixel()
aero()
luna()
aqua()
leopard()
macos_modern()
amiga()
macos9()
ps1()
crt()
y2k()
print(f"\nTotal perfiles: 13")
print("Perfiles → temas:")
print("  thin        → industrial, vaporwave, y2k (base)")
print("  bold        → industrial-light, dos, bios-*")
print("  pixel       → onebit, onebit-light, gameboy, nes")
print("  aero        → windows7")
print("  luna        → windowsxp")
print("  aqua        → macos-aqua (futuro)")
print("  leopard     → macos-leopard")
print("  macos-modern→ macos-modern")
print("  amiga       → amiga")
print("  macos9      → macos9")
print("  ps1         → ps1")
print("  crt         → crt")
print("  y2k         → y2k, y2k-pink")