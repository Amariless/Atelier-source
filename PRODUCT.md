# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

Personas que usan su computador de escritorio (Windows, Linux; macOS sin
comprobar) para producir y preparar material: música, preproducción, documentos
y archivos. Muchas, sobre todo en Windows, no usan la terminal.

## Product Purpose

Atelier reúne en una sola aplicación local las tareas que normalmente obligan a
saltar entre programas o a subir archivos a sitios web. Funciona bien cuando la
tarea se completa sin salir de la aplicación y sin que ningún archivo salga del
equipo.

## Positioning

Todo ocurre en el equipo: sin cuentas, sin subidas y sin límites de tamaño
impuestos por un servicio.

## Operating Context

Ventana de escritorio sin marco nativo (mínimo 700 x 500), con riel de
herramientas y una hoja de contenido. Los archivos llegan arrastrándolos desde
el explorador o con el diálogo del sistema.

- PDF: unir y reordenar, firmar y anotar, comprimir y exportar, y trabajar con
  escaneos. Los cuatro usos pesan igual.
- Convertir: lotes de archivos de tipos mezclados.

## Capabilities and Constraints

- Tauri 2, interfaz en JavaScript sin framework y backend en Rust. La interfaz
  va incrustada en el binario; no carga nada de la red.
- Los originales nunca se modifican: cada resultado es un archivo nuevo.
- Los programas externos (FFmpeg, ImageMagick, LibreOffice, Pandoc, 7-Zip,
  Calibre, Ghostscript, Tesseract) son opcionales: se detectan y, si faltan, se
  invita a instalarlos con un botón, sin obligar a escribir comandos.
- El texto fuente de la interfaz está en español y se traduce a otros idiomas
  (`docs/TRADUCCIONES.md`).

## Brand Commitments

- Nombre: Atelier. Sistema de temas existente (`src/themes.css`): cualquier
  herramienta debe verse bien en todos.
- Sin emojis, ni en la aplicación ni en la documentación.

## Product Principles

1. Local primero: nada sale del equipo.
2. Una sola vez: abrir un archivo una vez y encadenar lo que haga falta.
3. Sin terminal: cualquier requisito se resuelve desde la propia interfaz.
4. Muchas capacidades, pocas pantallas: se encuentran buscando, no navegando
   pestañas.
5. Reversible: deshacer antes que preguntar; confirmar solo lo que no tiene
   vuelta.

## Accessibility & Inclusion

Contraste mínimo de los temas: texto 7:1, secundario 4.5:1, atenuado 3:1
(`scripts/check-themes.mjs`). Todo lo que se hace arrastrando debe poder hacerse
también con teclado o botones.
