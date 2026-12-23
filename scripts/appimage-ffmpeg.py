#!/usr/bin/env python3
"""Cambia la FFmpeg de un AppDir por la compilada solo con decodificadores
(ffmpeg-minimal.sh) y borra las bibliotecas que solo arrastraba la anterior.

Uso: appimage-ffmpeg.py AppDir carpeta_de_ffmpeg
"""
import os
import re
import shutil
import subprocess
import sys

# Nombres exactos: hay bibliotecas ajenas que también empiezan por "libav" (libavc1394, libavahi).
FFMPEG = re.compile(r"^lib(avcodec|avdevice|avfilter|avformat|avresample|avutil|postproc|swresample|swscale)\.so\.\d+$")


def needed(path):
    out = subprocess.run(["readelf", "-d", path], capture_output=True, text=True, check=True).stdout
    return re.findall(r"\(NEEDED\).*\[(.+?)\]", out)


def is_elf(path):
    with open(path, "rb") as f:
        return f.read(4) == b"\x7fELF"


def closure(roots, lib):
    """Nombres de las bibliotecas de usr/lib que hacen falta para esos archivos."""
    seen, pending = set(), list(roots)
    while pending:
        for name in needed(pending.pop()):
            path = os.path.join(lib, name)
            if name not in seen and os.path.exists(path):
                seen.add(name)
                pending.append(path)
    return seen


def main(appdir, ffmpeg):
    lib = os.path.join(appdir, "usr/lib")
    old = [n for n in os.listdir(lib) if FFMPEG.match(n)]
    new = [n for n in os.listdir(os.path.join(ffmpeg, "lib")) if FFMPEG.match(n)]
    if "libavcodec.so.58" not in old or "libavcodec.so.58" not in new:
        sys.exit("ERROR: no encuentro libavcodec.so.58 en el AppDir o en la FFmpeg compilada")
    candidates = set(old) | closure([os.path.join(lib, n) for n in old], lib)

    for name in old:
        os.remove(os.path.join(lib, name))
    for name in new:
        # El nombre es un enlace al archivo con la versión completa: se copia el archivo.
        shutil.copyfile(os.path.realpath(os.path.join(ffmpeg, "lib", name)), os.path.join(lib, name))
        subprocess.run(["patchelf", "--set-rpath", "$ORIGIN", os.path.join(lib, name)], check=True)

    # Todo lo que no venía solo por la FFmpeg anterior es lo que manda qué se queda.
    roots = []
    for base, _, files in os.walk(appdir):
        for f in files:
            path = os.path.join(base, f)
            if os.path.islink(path) or (base == lib and f in candidates) or not is_elf(path):
                continue
            roots.append(path)
    keep = closure(roots, lib) | set(new)

    removed = 0
    for name in sorted(candidates - keep):
        path = os.path.join(lib, name)
        if os.path.exists(path):
            removed += os.path.getsize(path)
            os.remove(path)
            print(f"fuera: {name}")

    # Nada de lo que queda puede pedir algo que se haya borrado.
    for base, _, files in os.walk(appdir):
        for f in files:
            path = os.path.join(base, f)
            if not os.path.islink(path) and is_elf(path):
                lost = [n for n in needed(path) if n in candidates and not os.path.exists(os.path.join(lib, n))]
                if lost:
                    sys.exit(f"ERROR: {f} necesita {', '.join(lost)}")
    print(f"{removed // 2**20} MB menos sin comprimir")


if __name__ == "__main__":
    main(*sys.argv[1:3])
