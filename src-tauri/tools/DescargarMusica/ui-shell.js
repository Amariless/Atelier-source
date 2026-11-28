// ui-shell.js: Fusión de Audio Downloader + Explorador de Canciones
// (pedido explícito del usuario) en una sola herramienta con 2 pestañas,
// Descargar primero -- mismo patrón visual que ya usa Music Metadata
// Updater con sus pestañas Actualizar/Escanear.
//
// Ni ui.js (Audio Downloader) ni ui-explorer.js (Explorador de Canciones)
// se tocaron por dentro para esto: get_tool_ui (ver lib.rs) concatena los
// tres archivos en el mismo scope de ejecución, así que sus respectivos
// registerRenderer("downloader", ...) y registerRenderer("explorer", ...)
// ya corrieron y quedaron guardados en el registro global apenas este
// script arranca -- getRenderer(...) (recién agregado a los parámetros
// que main.js inyecta, ver loadToolUi) los recupera aquí para dibujar cada
// uno dentro de su propia pestaña.
//
// tool.json de esta carpeta ahora tiene "input": "musichub" -- por eso
// hace falta este tercer renderer con esa clave exacta.
(function () {

registerRenderer("musichub", {

    render(tool, area) {
        toolOutput.style.display = "none";
        area.style.cssText = "flex:1;min-height:0;overflow:hidden;display:flex;flex-direction:column;padding:0;border:none;";

        area.innerHTML = `
<div class="mh-root">
  <div class="mh-tabs ui-tabs">
    <button class="mh-tab ui-tab active" data-tab="downloader">Descargas<em id="mh-dl-count" style="display:none">0</em></button>
    <button class="mh-tab ui-tab"        data-tab="explorer">Explorar</button>
  </div>
  <div class="mh-panel" id="mh-panel-downloader"></div>
  <div class="mh-panel" id="mh-panel-explorer"></div>
</div>`;

        const dlPanel = area.querySelector("#mh-panel-downloader");
        const exPanel = area.querySelector("#mh-panel-explorer");

        // Descargar arranca montado de una -- es la pestaña por defecto, y
        // además window.AlejoDownloaderAPI (ver ui.js) tiene que estar
        // listo para cuando Explorar mande una descarga, aunque el usuario
        // todavía no haya entrado a esa pestaña ni una vez.
        getRenderer("downloader").render(tool, dlPanel);

        // Explorar, en cambio, se monta RECIÉN al entrar por primera vez a
        // esa pestaña -- su render() dispara de una una búsqueda de
        // recomendaciones (Last.fm/YouTube), y antes de la fusión eso solo
        // pasaba si el usuario abría esa herramienta a propósito. Montarla
        // de una aquí metería ese tráfico de red también para quien solo
        // quiere descargar y nunca toca "Explorar".
        let exMounted = false;
        function mountExplorerIfNeeded() {
            if (exMounted) return;
            exMounted = true;
            getRenderer("explorer").render(tool, exPanel);
            // Ui-explorer.js pisa TODO el style.cssText de su panel al
            // armar su layout (incluido display:flex) -- como esto corre
            // recién al entrar a la pestaña "Explorar", en ese momento SÍ
            // tiene que quedar visible, así que no hace falta ocultarlo
            // aquí (a diferencia de si se montara de entrada, ver historial
            // de este archivo).
        }

        // Cuál de las 2 pestañas está activa ahora
        // mismo -- ui.js (Descargar) lo lee para decidir si avisa en el
        // panel lateral cuando termina una descarga (solo si el usuario NO
        // está mirando "Descargar" en este momento, ver isOnDescargarTab()
        // en ui.js). No hay ningún estado compartido entre estos 3
        // archivos aparte de esto -- se expone en window a propósito.
        window._mhActiveSubtab = "downloader";

        area.querySelectorAll(".mh-tab").forEach(t => {
            t.onclick = () => {
                if (t.classList.contains("active")) return;
                area.querySelectorAll(".mh-tab").forEach(x => x.classList.toggle("active", x === t));
                if (t.dataset.tab === "explorer") mountExplorerIfNeeded();
                dlPanel.style.display = t.dataset.tab === "downloader" ? "flex" : "none";
                exPanel.style.display = t.dataset.tab === "explorer"   ? "flex" : "none";
                window._mhActiveSubtab = t.dataset.tab;
            };
        });
        exPanel.style.display = "none";
        window.AtelierTabs.remember("musica", area.querySelectorAll(".mh-tab"));
    },

    onOutput() {},
    onDone()   {},
});

})();
