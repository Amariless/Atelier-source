# Script de ejemplo. Lo que imprimas llega a ui.js en r.stdout.
# Si necesitas paquetes, anótalos en extras/requirements.txt y pulsa
# "Instalar dependencias" en Configuración > Herramientas.
import platform
import sys

nombre = sys.argv[1] if len(sys.argv) > 1 else "mundo"
print(f"Hola, {nombre}. Python {platform.python_version()} en {platform.system()}.")
