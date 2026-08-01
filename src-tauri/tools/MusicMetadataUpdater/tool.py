#!/usr/bin/env python3
"""
tool.py — CASCARÓN VACÍO A PROPÓSITO.

Toda la lógica de esta herramienta (red, caché, lectura/escritura de tags)
vive ahora en engine.js (window.MetadataEngine), ejecutado en el frontend.
Este archivo solo existe para que el launcher detecte la herramienta como
válida. No se invoca en tiempo de ejecución para nada funcional.
"""
import sys

if __name__ == "__main__":
    print('{"type":"ready"}', flush=True)
    sys.exit(0)