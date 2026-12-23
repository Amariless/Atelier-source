// Contenedor con las pestañas Descargar y Explorar (input "musichub" en
// tool.json).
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
    <button class="mh-tab ui-tab"        data-tab="import">Importar biblioteca</button>
  </div>
  <div class="mh-panel" id="mh-panel-downloader"></div>
  <div class="mh-panel" id="mh-panel-explorer"></div>
  <div class="mh-panel" id="mh-panel-import"></div>
</div>`;

        const dlPanel = area.querySelector("#mh-panel-downloader");
        const exPanel = area.querySelector("#mh-panel-explorer");
        const imPanel = area.querySelector("#mh-panel-import");

        // Descargar arranca montado de una -- es la pestaña por defecto, y
        // además window.AtelierDownloaderAPI (ver ui.js) tiene que estar
        // listo para cuando Explorar mande una descarga, aunque el usuario
        // todavía no haya entrado a esa pestaña ni una vez.
        getRenderer("downloader").render(tool, dlPanel);

        // Explorar se monta al entrar por primera vez: al montarse ya consulta
        // la red.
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

        let imMounted = false;
        function mountImportIfNeeded() {
            if (imMounted) return;
            imMounted = true;
            getRenderer("importar").render(tool, imPanel);
        }

        area.querySelectorAll(".mh-tab").forEach(t => {
            t.onclick = () => {
                if (t.classList.contains("active")) return;
                area.querySelectorAll(".mh-tab").forEach(x => x.classList.toggle("active", x === t));
                if (t.dataset.tab === "explorer") mountExplorerIfNeeded();
                if (t.dataset.tab === "import") mountImportIfNeeded();
                imPanel.style.display = t.dataset.tab === "import" ? "flex" : "none";
                dlPanel.style.display = t.dataset.tab === "downloader" ? "flex" : "none";
                exPanel.style.display = t.dataset.tab === "explorer"   ? "flex" : "none";
                window._mhActiveSubtab = t.dataset.tab;
            };
        });
        exPanel.style.display = "none";
        imPanel.style.display = "none";
        window.AtelierTabs.remember("musica", area.querySelectorAll(".mh-tab"));
    },

    onOutput() {},
    onDone()   {},
});

})();
