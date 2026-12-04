# Atelier

Aplicación de escritorio con herramientas para música, preproducción, reloj,
sincronización, KDE Connect y sistema. Tauri 2, interfaz en JavaScript sin
framework y backend en Rust.

## Estado por sistema

| Sistema | Estado |
|---|---|
| Linux (x86_64) | Es donde se desarrolla y se prueba. |
| Windows 10 y 11 | Se compila en la CI. |
| macOS 11 o posterior | **Sin comprobar.** Nunca se ha ejecutado en un Mac: se esperan fallos. |

En macOS no hay cambio de brillo, filtros de color, búsqueda de drivers ni
revisión de actualizaciones del sistema. La música necesita `ffmpeg`
(`brew install ffmpeg`) y el reconocimiento de texto, `tesseract`
(`brew install tesseract tesseract-lang`).

## Estructura

| Carpeta | Contenido |
|---|---|
| `src/` | Ventana principal, temas y componentes comunes |
| `src-tauri/src/` | Backend en Rust |
| `src-tauri/tools/<Herramienta>/` | `tool.json`, `ui.js` y `style.css` de cada herramienta |
| `src-tauri/templates/custom/` | Plantillas y guía de las herramientas propias |
| `installers/` | Instaladores por consola y README del repo público |
| `scripts/` | Publicación y comprobaciones |

Los datos de cada persona se guardan en la carpeta de datos de la app, no en
`tools/`.

## Herramientas propias

Cualquiera puede crear herramientas desde Configuración, en Herramientas, sin
recompilar: la [guía](src-tauri/templates/custom/GUIA.md) explica la
estructura, las funciones disponibles y la carpeta `extras/` para librerías,
scripts y dependencias. La misma guía se lee dentro de la app.

## Desarrollo

```bash
npm ci
```

```bash
npm run tauri dev
```

Comprobaciones:

```bash
cargo test --lib --manifest-path src-tauri/Cargo.toml
```

```bash
node scripts/check-themes.mjs
```

## Publicar una versión

1. Sube la versión en `src-tauri/tauri.conf.json`.
2. Ejecuta `scripts/release.sh "notas de la versión"`.

El script etiqueta la versión, espera a que la CI compile (Windows, Linux y
macOS), firma en local para el actualizador y publica todo en
`Amariless/Atelier-releases` junto con los instaladores. Si la compilación de
macOS falla, la versión sale sin ella.

## Más

- [PLAN.md](PLAN.md): decisiones y pendientes.
- [docs/plan-idiomas.md](docs/plan-idiomas.md): cómo añadir idiomas.
