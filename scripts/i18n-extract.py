#!/usr/bin/env python3
"""Lista los textos en español de la interfaz y avisa de los que faltan en cada idioma.

    python3 scripts/i18n-extract.py            textos sin traducir y variables
                                               que no coinciden, por idioma
    python3 scripts/i18n-extract.py --all      todos los textos encontrados (JSON)

No es un analizador completo de JavaScript ni de Rust: reconoce las cadenas y las
plantillas, separa el HTML en textos y atributos, y filtra lo que no es texto.
"""
import json
import re
import sys
from html.parser import HTMLParser
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
LANG_DIR = ROOT / "src" / "lang"
ATTRS = ("title", "placeholder", "aria-label", "alt", "data-tip", "data-label", "data-placeholder")

JS_FILES = [p for p in (ROOT / "src").glob("*.js") if p.name != "i18n.js"]
JS_FILES += list((ROOT / "src" / "crt").glob("*.js"))
JS_FILES += [p for p in (ROOT / "src-tauri" / "tools").rglob("*.js")]
HTML_FILES = list((ROOT / "src").glob("*.html"))
RUST_FILES = list((ROOT / "src-tauri" / "src").glob("*.rs"))
JSON_FILES = list((ROOT / "src-tauri" / "tools").glob("*/tool.json"))
# El vocabulario creativo del generador de escenas es contenido, no interfaz.
SKIP = {"GeneradorEscenas/engine.js", "GeneradorEscenas/vocab-en.js", "crt/shaders.js", "crt/renderer.js", "crt/data.js"}


def js_literals(src):
    """Cadenas y plantillas del código. Cada ${...} queda como \x00."""
    out, i, n = [], 0, len(src)
    last = ""  # último carácter significativo, para distinguir regex de división

    def string(i, q):
        buf = []
        while i < n and src[i] != q and src[i] != "\n":
            if src[i] == "\\":
                buf.append({"n": "\n", "t": " "}.get(src[i + 1], src[i + 1]))
                i += 2
                continue
            buf.append(src[i])
            i += 1
        return "".join(buf), i + 1

    def template(i):
        buf = []
        while i < n and src[i] != "`":
            if src[i] == "\\":
                buf.append({"n": "\n"}.get(src[i + 1], src[i + 1]))
                i += 2
                continue
            if src.startswith("${", i):
                i = code(i + 2, closing=True)
                buf.append("\x00")
                continue
            buf.append(src[i])
            i += 1
        out.append("".join(buf))
        return i + 1

    def code(i, closing=False):
        nonlocal last
        depth = 0
        while i < n:
            c = src[i]
            if src.startswith("//", i):
                j = src.find("\n", i)
                i = n if j < 0 else j
            elif src.startswith("/*", i):
                j = src.find("*/", i + 2)
                i = n if j < 0 else j + 2
            elif c in "\"'":
                s, i = string(i + 1, c)
                out.append(s)
                last = '"'
            elif c == "`":
                i = template(i + 1)
                last = '"'
            elif c == "/" and (last == "" or last in "(,=:[!&|?{};+-*<>~^%\n"):
                i += 1
                klass = False
                while i < n and src[i] != "\n":
                    if src[i] == "\\":
                        i += 2
                        continue
                    if src[i] == "[":
                        klass = True
                    elif src[i] == "]":
                        klass = False
                    elif src[i] == "/" and not klass:
                        break
                    i += 1
                i += 1
                last = '"'
            else:
                if c == "{":
                    depth += 1
                elif c == "}":
                    if closing and depth == 0:
                        return i + 1
                    depth -= 1
                if not c.isspace():
                    last = c
                i += 1
        return i

    code(0)
    return out


def rust_literals(src):
    src = re.split(r"\n#\[cfg\(test\)\]", src)[0]
    src = re.sub(r"//[^\n]*", lambda m: m.group(0) if m.group(0).count('"') % 2 else "", src)
    out = []
    for m in re.finditer(r'"((?:[^"\\]|\\.)*)"', src, re.S):
        s = re.sub(r"\\\n\s*", "", m.group(1))
        s = s.replace('\\"', '"').replace("\\n", "\n").replace("\\t", " ")
        s = re.sub(r"\{[^{}]*\}", "\x00", s)
        out.append(s)
    return out


class Texts(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.out, self.skip = [], 0

    def handle_starttag(self, tag, attrs):
        if tag in ("script", "style", "svg", "code"):
            self.skip += 1
        for k, v in attrs:
            if k in ATTRS and v:
                self.out.append(v)

    def handle_endtag(self, tag):
        if tag in ("script", "style", "svg", "code") and self.skip:
            self.skip -= 1

    def handle_data(self, data):
        if not self.skip:
            self.out.append(data)


def pieces(literal):
    """Devuelve (trozos, ¿vienen de HTML?)."""
    if re.search(r"</?[a-zA-Z][^<>]*>?", literal) and ("<" in literal):
        p = Texts()
        p.feed(literal)
        p.close()
        return p.out, True
    # Restos de una etiqueta partida por la plantilla: ' title="Abrir"'.
    found = [m.group(2) for m in re.finditer(r'\b(%s)="([^"]*)"' % "|".join(ATTRS), literal)]
    return (found, True) if found else (literal.split("\n\n"), False)


SPANISH = re.compile(r"[áéíóúñÁÉÍÓÚÑ¿¡]")
CODEISH = re.compile(
    r"^(?:[a-z0-9_\-./:#\[\]=*>~+,()]+|[A-Z0-9_]+|[a-z]+[A-Z][A-Za-z0-9]*|#[0-9a-fA-F]+|https?://.*|[\d\s.,:%x×/\x00-]+)$"
)
CSSISH = re.compile(
    r"(^\s*[.#\[][\w-]|:\s*[\w#-]+;|\b(px|rem|rgba?\(|var\(|calc\(|translate[XY]?\())|^[a-z-]+\s*:\s|^M[\d\s.]|^<"
)


def normalize(s):
    s = re.sub(r"\s+", " ", s).strip()
    n = 0

    def number(_):
        nonlocal n
        n += 1
        return "{s%d}" % n

    return re.sub("\x00", number, s)


def is_text(s, rust):
    raw = re.sub(r"\{s\d+\}", " ", s).strip()
    if not re.search(r"[A-Za-zÁÉÍÓÚÑáéíóúñ]{2}", raw):
        return False
    if SPANISH.search(raw):
        return not (raw.startswith("//") or len(raw) > 600)
    # "{s1} equipos", "1 archivo borrado": un número y palabras en minúscula.
    if not rust and re.match(r"^(\{s\d+\}%?|1) [a-záéíóúñ]{4,}( [a-záéíóúñ]+)*[.…]?$", s):
        return True
    if CODEISH.match(raw) or CSSISH.search(raw) or len(raw) > 400:
        return False
    if re.search(r"[{};=\\]|\$\(|&&|\|\||=>", raw):
        return False
    words = raw.split()
    if len(words) == 1:
        return not rust and bool(re.match(r"^[A-Z][a-z]{2,}[.:…!?]*$", raw))
    # Varias palabras: una lista de clases CSS no lleva mayúsculas ni artículos.
    return bool(re.search(r"(^[A-Z][a-z])|\b(de|el|la|los|las|un|una|con|sin|por|para|que|no|al|del|en|su|tu|y|o)\b", raw))


def is_label(s):
    """Texto dentro de HTML o de un atributo: casi siempre se ve en pantalla."""
    raw = re.sub(r"\{s\d+\}", " ", s).strip()
    if not re.search(r"[A-Za-zÁÉÍÓÚÑáéíóúñ]{3}", raw) or len(raw) > 600:
        return False
    return not (re.search(r"[{};\\]|=>|&&|\|\|", raw) or re.match(r"^[a-z0-9_\-./:#]+$|^https?://", raw))


def collect():
    found = {}

    def add(raw, origin, rust=False):
        parts, markup = pieces(raw)
        for piece in parts:
            s = normalize(piece)
            if s and (is_label(s) if markup and not rust else is_text(s, rust)):
                found.setdefault(s, origin)

    for path in sorted(JS_FILES):
        if "/".join(path.parts[-2:]) in SKIP:
            continue
        for lit in js_literals(path.read_text(encoding="utf-8")):
            add(lit, path.name if path.parent.name == "src" else f"{path.parent.name}/{path.name}")
    for path in sorted(HTML_FILES):
        p = Texts()
        text = path.read_text(encoding="utf-8")
        p.feed(text)
        for piece in p.out:
            s = normalize(piece)
            if s and is_label(s):
                found.setdefault(s, path.name)
        for script in re.findall(r"<script>(.*?)</script>", text, re.S):
            for lit in js_literals(script):
                add(lit, path.name)
    for path in sorted(JSON_FILES):
        data = json.loads(path.read_text(encoding="utf-8"))
        for key in ("name", "description"):
            s = normalize(data.get(key, ""))
            if s:
                found.setdefault(s, f"{path.parent.name}/tool.json")
    catalog = ROOT / "src-tauri" / "tools" / "GeneradorGDD" / "catalog.json"

    def walk(v):
        if isinstance(v, dict):
            for k, x in v.items():
                if k != "id":
                    walk(x)
        elif isinstance(v, list):
            for x in v:
                walk(x)
        elif isinstance(v, str) and is_text(normalize(v), False):
            found.setdefault(normalize(v), "GeneradorGDD/catalog.json")

    walk(json.loads(catalog.read_text(encoding="utf-8")))
    for path in sorted(RUST_FILES):
        for lit in rust_literals(path.read_text(encoding="utf-8")):
            add(lit, path.name, rust=True)
    return found


def shape(s):
    """Dos textos son el mismo si solo cambian los nombres de sus huecos."""
    return re.sub(r"\{[ns]\d*\}", "{}", s)


HOLE = re.compile(r"\{[a-z]+\d*\}")


def bad_holes(key, value):
    """Huecos que la traducción pierde o se inventa. Puede omitir los pegados a
    una palabra ("archivo{s2}"): son la "s" del plural en español."""
    have, got = set(HOLE.findall(key)), set(HOLE.findall(value))
    suffixes = set(re.findall(r"(?<=[^\W\d_])\{[a-z]+\d*\}", key))
    return sorted(have - got - suffixes), sorted(got - have)


def main():
    found = collect()
    if "--all" in sys.argv:
        print(json.dumps(found, ensure_ascii=False, indent=1))
        return 0
    files = {p.name: json.loads(p.read_text(encoding="utf-8"))
             for p in sorted(LANG_DIR.glob("*.json")) if p.name != "languages.json"}
    # Hay textos que se arman en marcha y el análisis no los ve: un idioma
    # tampoco puede tener menos claves que otro.
    known = {k for d in files.values() for k in d.get("strings", {})}
    problems = 0
    for name, data in files.items():
        strings = data.get("strings", {})
        have = {shape(k) for k in strings} | {shape(k) for k in data.get("ignore", [])}
        missing = [s for s in found if shape(s) not in have]
        missing += sorted(k for k in known if k not in strings and shape(k) not in have)
        holes = [(k, *bad_holes(k, v)) for k, v in strings.items()]
        holes = [h for h in holes if h[1] or h[2]]
        problems += len(missing) + len(holes)
        print(f"{name}: {len(missing)} sin traducir, {len(holes)} con variables distintas, de {len(found)}")
        for s in missing:
            print(f"  [{found.get(s, 'otro idioma')}] {s}")
        for key, lost, extra in holes:
            print(f"  [variables] {key!r}: faltan {lost}, sobran {extra}")
    return 1 if problems else 0

if __name__ == "__main__":
    sys.exit(main())
