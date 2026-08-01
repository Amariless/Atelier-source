#!/usr/bin/env python3
"""
tool.py — CASCARÓN VACÍO A PROPÓSITO.

Toda la lógica de esta herramienta (limpieza de título, fetch_info, download,
move_file, rename_file) vive ahora en src-tauri/src/downloader.rs, invocada
como comandos Tauri normales (dl_fetch_info, dl_download, dl_move_file,
dl_rename_file) desde ui.js. Este archivo solo existe para que list_tools()
detecte la carpeta como herramienta válida. No se ejecuta nunca.
"""
import sys

if __name__ == "__main__":
    print('{"type":"ready"}', flush=True)
    sys.exit(0)