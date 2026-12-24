# Idiomas de Atelier

Idiomas incluidos: español, inglés, portugués (Brasil), francés, alemán e italiano.

El código se escribe en español. Ese texto es la clave de cada traducción, así que no hay que inventar identificadores ni envolver cada cadena.

## Cómo funciona

- `src/i18n.js` elige el idioma (Ajustes > General > Idioma; por defecto, el del sistema, y si no está disponible, inglés), carga `src/lang/<código>.json` y traduce el DOM a medida que cambia: textos, `title`, `placeholder`, `aria-label`, `alt`, `data-tip`, `data-label`, `data-placeholder` y los mensajes de `alert`/`confirm`/`prompt`.
- Lo que no pasa por el DOM se pide a mano con `AtelierI18n.t("texto")` (notificaciones del sistema) o `AtelierI18n.deep(objeto)` (plantillas de documentos).
- La bandeja y los diálogos de archivos los dibuja Rust: reciben el diccionario al arrancar (`set_ui_strings`) y usan `i18n::tr` / `i18n::tr_with`.
- `translate="no"` en un elemento deja su contenido como está. Úsalo en contenido del usuario. Los campos editables, `<code>`, `<pre>` y las herramientas propias ya se respetan.
- Los huecos `{s1}`, `{s2}`... representan lo que cambia: `"{s1} páginas": "{s1} pages"`. En la traducción se pueden reordenar. Solo se puede omitir un hueco pegado a una palabra (`archivo{s2}`), que es la "s" del plural en español.
- No armes frases por partes (`equipo{s}`, `${on ? "apagar" : "encender"}`): el trozo queda sin traducir y el orden cambia de un idioma a otro. Escribe cada forma como una frase entera.
- Lo que se une con `" · "` o `" "` se traduce pieza por pieza antes de unirlo.

## Añadir un idioma

1. Copia `src/lang/en.json` a `src/lang/<código>.json` (`fr`, `pt`, `de`, `it`...).
2. Cambia `_meta.name` y `_meta.locale` (por ejemplo `"Français"` y `"fr-FR"`; el locale decide el formato de fechas y horas).
3. Traduce los **valores** de `strings`. Las claves se quedan en español. La lista `ignore` son textos que no se traducen (nombres propios, código); no hace falta tocarla.
4. Añade el código y el nombre a `src/lang/languages.json`.
5. Comprueba que no falte nada ni cambien las variables:

```bash
python3 scripts/i18n-extract.py
```

## Al cambiar la interfaz

El mismo comando lista, por idioma, los textos que faltan (también los que otro idioma sí tiene) y las traducciones que pierden o inventan una variable. Sale con error si hay algo. Añade lo que falte a `strings` de **todos** los idiomas (o a `ignore` si no es texto de la interfaz).

Para ver en vivo lo que no se tradujo, abre la consola y mira `AtelierI18n.missing`.

## Lo que no sale del diccionario

- El vocabulario del generador de escenas: el español vive en `tools/GeneradorEscenas/engine.js` y el inglés en `vocab-en.js`, con su propia gramática para armar las frases. Los demás idiomas reciben las ideas en inglés.
- Las plantillas de las herramientas propias y su guía: en español, `src-tauri/templates/custom/`; en los demás idiomas, las plantillas de `templates/custom/en/` y la guía pública `docs/build-your-own-tool.md`.
- Los documentos que el usuario ya guardó: se muestran tal como se escribieron.
