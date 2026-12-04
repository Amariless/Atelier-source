# Crear herramientas propias

Una herramienta propia es una carpeta con unos pocos archivos de texto. Aparece en la barra lateral junto a las demás, en el grupo "Propias". No hace falta compilar nada ni tocar el código de Atelier.

## Empezar

- Abre Configuración y entra en Herramientas.
- Pulsa "Crear herramienta", ponle nombre y elige una plantilla.
- "Con ejemplos" trae una pantalla, una librería y un script de Python ya conectados.
- "Accesos directos" funciona sin programar: añades botones desde la propia herramienta.
- Con "Editar" cambias el código desde la app. Con "Carpeta" lo abres con tu editor.
- Los cambios se aplican la próxima vez que abras la herramienta.

## Estructura de una herramienta

```
mi-herramienta/
  tool.json            nombre, ícono y descripción
  ui.js                la pantalla y lo que hace
  style.css            el aspecto (opcional)
  data.json            lo que guarde la herramienta (se crea sola)
  extras/
    librerias/         archivos .js que se cargan antes que ui.js
    scripts/           programas que ui.js puede ejecutar en tu equipo
    requirements.txt   paquetes de Python que necesitan los scripts
    instalar.sh        instalación a medida (opcional)
```

Solo necesitas tocar los archivos de tu herramienta. Todo lo que Atelier no traiga (dependencias, programas, funciones nuevas) va en la carpeta extras.

## tool.json

```
{
  "name": "Convertir imágenes",
  "icon": "image",
  "description": "Pasa fotos a WebP"
}
```

Solo `name` es obligatorio. El ícono y el color también se pueden cambiar en Configuración, en Apariencia.

## ui.js

Se ejecuta cada vez que abres la herramienta y recibe dos variables:

- `root`: un contenedor vacío donde dibujar con HTML.
- `atelier`: las funciones de la app.

Puedes usar `await` directamente.

```
root.innerHTML = `<button type="button" class="ui-btn pri">Contar</button>`;
const datos = (await atelier.load()) || { veces: 0 };
root.querySelector("button").onclick = async () => {
  datos.veces += 1;
  await atelier.save(datos);
  atelier.notify(`Van ${datos.veces}`);
};
```

## Funciones disponibles

- `atelier.tool`: `id` y `name` de la herramienta.
- `await atelier.load()`: lo guardado en data.json, o `null` la primera vez.
- `await atelier.save(datos)`: guarda cualquier objeto en data.json.
- `await atelier.run(script, argumentos, opciones)`: ejecuta un script de extras/scripts.
- `await atelier.installDeps()`: instala las dependencias; devuelve `{ ok, log }`.
- `await atelier.dir()`: ruta de la carpeta de la herramienta.
- `await atelier.pickFolder()` y `await atelier.pickFile()`: diálogos para elegir; devuelven la ruta o `null`.
- `await atelier.readText(ruta)` y `await atelier.writeText(ruta, texto)`: leer y escribir archivos de texto.
- `await atelier.open(destino)`: abre una página, una carpeta, un archivo o un programa.
- `atelier.notify(texto)`: muestra un aviso en la app.
- `await atelier.copy(texto)` y `await atelier.paste()`: portapapeles.
- `atelier.icon(nombre)`: un ícono de la app como SVG.
- `atelier.every(milisegundos, función)`: repite una función mientras la herramienta está abierta.
- `atelier.onClose(función)`: se llama al salir, para detener lo que hayas dejado en marcha.
- `await atelier.invoke(comando, argumentos)`: comandos internos de la app. Pueden cambiar entre versiones.

## Estilo

Usa las clases de la app para que combine con todos los temas:

- Botones: `ui-btn`, `ui-btn pri` (principal), `ui-btn sm`, `ui-btn dng` (peligro).
- Botón con solo ícono: `ui-ib`.
- Campos: `ui-inp`.
- Interruptor: `ui-sw` con el atributo `aria-checked`.

Y las variables de color: `--bg-base`, `--bg-surface`, `--border`, `--text-primary`, `--text-secondary`, `--accent`, `--success`, `--error`, `--radius`, `--font`, `--font-mono`.

Pon un prefijo propio a tus clases (por ejemplo `conv-`) para no pisar las de la app.

## Librerías de JavaScript

Los archivos `.js` de `extras/librerias` se cargan en orden alfabético antes de ui.js, y lo que declaren queda disponible allí. Sirve para separar tu código o para pegar una librería ya hecha (la versión de un solo archivo, sin `import`).

## Scripts

Los scripts de `extras/scripts` hacen lo que la pantalla no puede: usar otros programas, procesar archivos, hablar con el sistema.

```
const r = await atelier.run("convertir.py", [ruta, "80"], { timeout: 300 });
if (r.code === 0) atelier.notify(r.stdout);
else root.textContent = r.stderr;
```

- El resultado es `{ code, stdout, stderr }`. `code` vale 0 cuando todo salió bien.
- `opciones.input` es un texto que el script recibe por la entrada estándar. Útil para enviar datos grandes como JSON.
- `opciones.timeout` es el tiempo máximo en segundos (60 si no se indica, hasta 3600).
- El script arranca en la carpeta de la herramienta.
- Las variables de entorno `ATELIER_TOOL_DIR` y `ATELIER_SHARED_DIR` indican las carpetas.

El programa que lo ejecuta depende de la extensión. Tiene que estar instalado en el equipo:

- `.py`: Python (el de extras/.venv si existe).
- `.js`, `.mjs`: Node.
- `.sh`: Bash.
- `.ps1`: PowerShell.
- `.bat`, `.exe` y otros ejecutables: se lanzan tal cual. En Linux y macOS necesitan permiso de ejecución.

## Dependencias

- Python: anota los paquetes en `extras/requirements.txt`, uno por línea, y pulsa "Instalar dependencias". Atelier crea un entorno aislado en `extras/.venv`.
- Cualquier otra cosa: escribe `extras/instalar.sh` (o `instalar.ps1`, `instalar.py`, `instalar.js`, `instalar.bat`). El mismo botón lo ejecuta dentro de la carpeta extras. Por ejemplo, con Node puedes poner ahí `npm install`.

Una herramienta pensada para Windows y Linux puede traer dos scripts y elegir según el sistema.

## Compartir código entre herramientas

La carpeta `_compartido`, al lado de tus herramientas, funciona igual:

```
_compartido/
  librerias/     se cargan en todas tus herramientas
  scripts/       cualquier herramienta puede ejecutarlos
```

Si un script está en la herramienta y también en `_compartido`, gana el de la herramienta. Los scripts de Python pueden importar módulos de `_compartido/scripts`.

## Compartir e importar

Para compartir una herramienta, envía su carpeta (puedes quitar `data.json` y `extras/.venv`). Quien la reciba la añade con "Importar carpeta".

## Seguridad

Una herramienta propia puede leer y modificar tus archivos y ejecutar programas, igual que cualquier aplicación que instales. Importa solo herramientas de personas en quienes confíes y revisa sus scripts antes de usarlas.

## Si algo falla

- Un error de ui.js se muestra en la pantalla de la herramienta con el detalle.
- "No se encontró python3" (o node, bash...) significa que falta ese programa en el equipo.
- Si un script no responde, revisa `r.stderr` y el tiempo máximo.
