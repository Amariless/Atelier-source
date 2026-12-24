---
name: Atelier
description: Taller de escritorio donde cada herramienta tiene su color y todo ocurre en el equipo.
colors:
  accent-ember: "#ff6a4d"
  accent-ink: "#0c0f14"
  board-night: "#0e1116"
  sheet-night: "#161a21"
  board-day: "#e9ebf0"
  sheet-day: "#f7f8fa"
  line-night: "#262c37"
  line-day: "#cfd4de"
  text-night: "#e8ebf2"
  text-night-soft: "#98a1b3"
  text-night-dim: "#6f7a8f"
  text-day: "#12151c"
  text-day-soft: "#566074"
  text-day-dim: "#788296"
  ok-night: "#43c07b"
  ok-day: "#17874a"
  alert-night: "#f0706a"
  alert-day: "#d64545"
  caution-night: "#f5a524"
  caution-day: "#b9770a"
typography:
  display:
    fontFamily: "Bricolage Grotesque, Hanken Grotesk, system-ui, sans-serif"
    fontSize: "15px"
    fontWeight: 800
    lineHeight: 1.3
  body:
    fontFamily: "Hanken Grotesk, system-ui, sans-serif"
    fontSize: "12.5px"
    fontWeight: 500
    lineHeight: 1.5
  label:
    fontFamily: "Hanken Grotesk, system-ui, sans-serif"
    fontSize: "11px"
    fontWeight: 500
    lineHeight: 1.45
  mono:
    fontFamily: "DM Mono, JetBrains Mono, ui-monospace, monospace"
    fontSize: "12px"
    fontWeight: 400
    lineHeight: 1.5
rounded:
  sm: "4px"
  md: "8px"
  lg: "12px"
  pill: "99px"
spacing:
  xs: "6px"
  sm: "8px"
  md: "14px"
  lg: "18px"
components:
  button:
    backgroundColor: "{colors.sheet-night}"
    textColor: "{colors.text-night}"
    typography: "{typography.body}"
    rounded: "{rounded.md}"
    padding: "0 16px"
    height: "36px"
  button-primary:
    backgroundColor: "{colors.accent-ember}"
    textColor: "{colors.accent-ink}"
    rounded: "{rounded.md}"
    padding: "0 16px"
    height: "36px"
  button-small:
    backgroundColor: "{colors.sheet-night}"
    textColor: "{colors.text-night}"
    rounded: "{rounded.md}"
    padding: "0 11px"
    height: "28px"
  icon-button:
    backgroundColor: "{colors.sheet-night}"
    textColor: "{colors.text-night-soft}"
    rounded: "{rounded.md}"
    size: "28px"
  input:
    backgroundColor: "{colors.board-night}"
    textColor: "{colors.text-night}"
    rounded: "{rounded.md}"
    padding: "0 11px"
    height: "36px"
---

# Design System: Atelier

## Overview

**Creative North Star: "El taller del artesano"**

Atelier es una mesa de trabajo: una hoja limpia apoyada sobre un tablero con trama, con las herramientas a la vista y cada una con su propio color. La interfaz no es el centro; lo es el archivo que se está trabajando. Los controles son sobrios y táctiles, y el color aparece donde hay una acción posible o una herramienta activa, no como decoración.

El carácter es tranquilo y seguro: mucho aire, pocos adornos y mensajes breves y directos. Lo lúdico vive en los temas. La mayoría (Industrial, Monocromo, Nord y las demás paletas) solo cambian variables. Los veinte CRT añaden una pantalla de tubo dibujada con WebGL (`src/crt/`): un inicio propio en forma de menú, una capa sobre las herramientas, sonidos y el encendido al cambiar de herramienta. Por eso ningún componente puede fijar un color, un radio o una tipografía propios.

Se rechaza el aspecto de panel corporativo (tarjetas idénticas en rejilla, degradados genéricos, "dashboard SaaS") y el de una página web metida en una ventana (héroes, secciones de marketing, scroll infinito). Es una aplicación de escritorio: densa, con atajos de teclado y nada que reste espacio al documento.

**Key Characteristics:**
- Hoja sobre tablero: la ventana es transparente y sin marco; la hoja lleva el contenido y el tablero lleva la trama.
- El acento sigue a la herramienta activa en el tema Atelier; en los demás temas es el acento del tema.
- Todo se define con variables de tema. Una piel añade reglas sobre el marco y el kit, siempre bajo `html[data-theme]`, nunca sobre las clases de una herramienta.
- Las pieles no usan animaciones sin fin ni recursos externos (`scripts/check-themes.mjs`); sus efectos y sonidos se apagan en Ajustes > Temas, y los sonidos vienen apagados.
- Relieve plano con capas tonales; el brillo superior de los botones es la única pista de volumen.
- Lo que se hace arrastrando también se hace con botones o teclado.

## Colors

Una paleta neutra y fría con un único acento cálido que cambia según la herramienta. Hay una pareja oscura y otra clara; los demás temas la sustituyen entera.

### Primary
- **Brasa de taller** (#ff6a4d): acento por defecto. Botón primario, estado activo, foco de campo, selección. En el tema Atelier toma el color de la herramienta activa (`--tool-color`).
- **Tinta sobre acento** (#0c0f14): texto y glifos sobre cualquier acento (`--accent-fg`).

### Neutral
- **Tablero nocturno** (#0e1116) y **Hoja nocturna** (#161a21): fondo de ventana y superficie de contenido en el tema oscuro.
- **Tablero diurno** (#e9ebf0) y **Hoja diurna** (#f7f8fa): equivalentes del tema claro.
- **Línea** (#262c37 oscuro, #cfd4de claro): bordes y separadores de 1px.
- **Texto** (#e8ebf2 / #12151c), **texto secundario** (#98a1b3 / #566074) y **texto atenuado** (#6f7a8f / #788296): tres niveles; el atenuado solo para información prescindible.

### Estado
- **Éxito** (#43c07b / #17874a), **Error** (#f0706a / #d64545) y **Aviso** (#f5a524 / #b9770a). Nunca como único indicador: siempre acompañados de texto o icono.

### Named Rules
**La regla del acento prestado.** El acento no se escribe en el componente; se lee de `--accent`. Un hex literal en una herramienta rompe al menos un tema.

**La regla de los tres textos.** Texto 7:1, secundario 4.5:1 y atenuado 3:1 sobre la hoja en todos los temas (`scripts/check-themes.mjs`). Quien añada un tema pasa ese script.

## Typography

**Display Font:** Bricolage Grotesque (con Hanken Grotesk de respaldo): títulos de herramienta y de panel, con peso 800.
**Body Font:** Hanken Grotesk: controles, listas y texto corrido.
**Label/Mono Font:** DM Mono (con JetBrains Mono de respaldo): rutas, cifras, atajos y salida de programas externos. Los temas CRT traen su propia letra para toda la interfaz (`src/crt/fonts/`).

La interfaz es compacta: la base escala con `clamp(14px, 1.05vw, 17px)` y los controles van en 12.5px. La jerarquía se construye con el peso (500, 700, 800) más que con el tamaño.

### Hierarchy
- **Display** (800, 15px, 1.3): título de una hoja o de un panel de operación.
- **Body** (500, 12.5px, 1.5): texto de botones, campos y filas.
- **Label** (500, 11px, 1.45): notas, pies de campo y pistas; color secundario.
- **Mono** (400, 12px): valores técnicos; siempre con `translate="no"` si no se traducen.

## Layout

La ventana tiene un mínimo de 700 x 500. A la izquierda un riel de herramientas que se contrae a solo iconos; a la derecha la hoja de contenido con un margen de 8px (`--pad`) hasta el borde. Dentro de una herramienta, los paneles laterales miden 300px y el lienzo ocupa el resto. Por debajo de unos 780px de ancho el panel lateral pasa a ser un cajón.

El ritmo es de 6, 8, 14 y 18px. El contenido no se centra en una columna estrecha: llena la hoja y deja que el documento mande.

## Elevation & Depth

Plano con capas tonales. La profundidad la dan tres superficies (tablero, hoja, campo hundido) y no las sombras.

### Shadow Vocabulary
- **Hoja apilada** (`0 1px 0 rgba(0,0,0,.35), 0 2px 0 1px rgba(0,0,0,.12), 0 4px 0 2px rgba(0,0,0,.1), 0 6px 0 4px rgba(0,0,0,.08), 0 8px 0 6px rgba(0,0,0,.05)`): sombra de la hoja hecha con capas sin difuminar.
- **Brillo superior** (`inset 0 1px 0 var(--ui-hl)`): reflejo en los botones.
- **Flotante** (`0 12px 32px rgba(0,0,0,.22)`): solo menús emergentes y diálogos.

### Named Rules
**La regla del sin difuminado.** Una sombra con desenfoque grande sobre una caja grande hunde WebKitGTK a unos 20 cuadros por segundo. La hoja imita el suavizado con capas duras. Las sombras con difuminado se reservan para elementos pequeños y flotantes.

## Shapes

Esquinas redondeadas de tres tamaños: 4px para detalles, 8px para controles, 12px para paneles y hoja; las píldoras (buscador, interruptores, barras) usan 99px. Los temas Industrial y Monocromo reducen todo a 1 a 3px por medio de variables; los componentes no lo saben.

Los bordes son siempre de 1px en el color de línea; el realce lo da el acento mezclado (`color-mix`) y no un borde más grueso.

## Components

### Buttons
- **Carácter:** táctil y discreto; parece un botón físico poco profundo.
- **Forma:** 36px de alto, esquinas de 8px, texto de 12.5px (pequeño: 28px de alto).
- **Normal:** degradado muy suave de la hoja con borde al 15% del texto y brillo superior.
- **Hover:** borde y fondo teñidos de acento (8 a 14%).
- **Primario:** acento con degradado a blanco y texto `--accent-fg`, peso 700. Uno por vista.
- **Pulsado:** baja 1px y pierde la sombra. **Desactivado:** 50% de opacidad.
- **Peligro:** texto de error y, al pasar, borde y fondo de error al 12%.

### Icon buttons
28px (34px la versión grande), sin fondo en reposo; en hover, fondo `--bg-hover`; activo, acento sólido. Siempre con `title` y `aria-label`.

### Inputs
Campo hundido en el color del tablero, 36px de alto, borde de línea y sombra interior suave; al enfocar, el borde pasa al acento y se quita la sombra. Los selectores propios sustituyen a los del sistema.

### Custom controls
Deslizadores con valor numérico editable, contadores, desplegables con búsqueda, casillas, muestras de color y diálogos pertenecen al kit (`src/ui-controls.js`). Nunca se usan los controles nativos del navegador.

### Navigation
El riel de herramientas muestra un icono por herramienta con su color; la activa lleva el fondo de su color. Se puede contraer sin que salten los separadores.

### Page workbench (componente de firma)
La mesa de trabajo del PDF: una cuadrícula de páginas con selección múltiple, arrastre con hueco y tarjeta fantasma, barra de selección flotante y barra de estado con progreso. Es el patrón para cualquier herramienta que trabaje con un documento.

## Do's and Don'ts

### Do:
- **Do** leer todo color, radio, fuente y espaciado de las variables de `themes.css` y `styles.css`.
- **Do** probar cada pantalla en al menos un tema oscuro, uno claro y uno retro (por ejemplo Atelier oscuro, Atelier claro, Industrial).
- **Do** ofrecer botón o teclado para todo lo que se hace arrastrando.
- **Do** pedir confirmación solo cuando una acción no se puede deshacer; el resto se deshace.
- **Do** escribir el texto de la interfaz en español, sin emojis, y marcar con `translate="no"` lo que no se traduce.

### Don't:
- **Don't** usar controles nativos (`input[type=range]`, `select`, casillas del sistema): hay un equivalente en el kit.
- **Don't** fijar un hex, un radio o una fuente en una herramienta: rompe los temas.
- **Don't** usar sombras con difuminado grande sobre cajas grandes.
- **Don't** montar rejillas de tarjetas idénticas, héroes ni bloques de marketing.
- **Don't** usar emojis en la aplicación ni en la documentación.
- **Don't** mostrar un estado solo con color: añade texto o icono.
