// Registro del kit de componentes: cada herramienta declara qué clases propias
// son botones, campos, pestañas, etc., y aquí se les suman las clases del kit
// (.ui-btn, .ui-inp, .ui-tab...) en cuanto aparecen en pantalla. El aspecto
// vive en atelier.css; esto solo decide quién lo usa.
(function () {
    // [selector, clases que se añaden]
    const ADOPT = [
        // Botones principales
        [".yd-action-btn--primary, .md-run-btn, .sc-gen-btn, .gdd-generate-btn, .pomo-btn.primary, .sm-btn-primary, .kc-btn-primary, .sis-btn-primary, .stg-save-btn, .apikeys-save-btn", "ui-btn pri"],
        // Botones secundarios
        [".yd-ctrl-btn, .yd-dup-anyway-btn, .yd-dup-discard-btn, .ex-mode-btn, .ex-pager-btn, .ex-radio-btn, .ex-radio-dl-btn, .ex-radio-discard-btn, .ex-refresh-btn, .ex-search-btn, .md-btn-secondary, .md-cover-btn, .md-ctx-btn, .md-undo-btn, .md-dup-del-btn, .md-redownload-btn, .sc-copy-all-btn, .sc-count-btn, .sc-modo-btn, .sc-view-tab, .gdd-copy-btn, .gdd-mini-btn, .gdd-toggle-btn, .sm-btn, .sm-btn-small, .kc-btn, .sis-btn, .sis-btn-small, .sis-btn-toggle, .sis-toggle-btn, .stg-btn, .stg-back-btn, .apikeys-add-btn, .apikeys-link-btn, .pomo-btn.secondary, .pomo-folder-btn", "ui-btn sm"],
        [".yd-ctrl-btn--close, .sm-btn-danger, .kc-btn-danger, .sis-btn-danger, .ex-radio-discard-btn--danger", "dng"],
        // Botones de ícono
        [".yd-icon-btn, .yd-play-btn, .yd-move-btn, .yd-delete-btn, .yd-redown-btn, .ex-icon-btn, .ex-play-btn, .sm-icon-btn, .stg-subview-icon-btn, .md-song-play-btn, .md-song-replace-btn, .sb-zoom-btn, .sb-dock-mini-btn", "ui-ib"],
        // Campos
        [".ex-search-input, .sc-input, .kc-input, .sis-input, .stg-input, .gdd-input, .clock-search-inp, .gdd-search-input, .apikeys-input, .md-ctx-input, .md-path-inp, .md-search-inp, .md-inline-inp, .sm-inp", "ui-inp"],
        [".ex-select, .sc-select, .gdd-select, .sis-select, .gdd-tpl-select, .md-filter-sel", "ui-inp"],
        // Pestañas
        [".md-tabs, .sis-tabs, .pomo-tabs, .wth-tabs, .sc-view-tabs, .gdd-doctabs, .md-detail-tabs", "ui-tabs"],
        [".md-tab, .sis-tab-btn, .pomo-tab, .wth-tab, .gdd-doctab, .md-dtab", "ui-tab"],
        // Interruptores
        [".sm-toggle, .sm-share-toggle", "ui-sw"],
    ];

    function apply(root) {
        if (!root || root.nodeType !== 1) return;
        for (const [sel, cls] of ADOPT) {
            const parts = cls.split(" ");
            if (root.matches(sel)) root.classList.add(...parts);
            root.querySelectorAll(sel).forEach((el) => el.classList.add(...parts));
        }
    }

    function start() {
        apply(document.body);
        new MutationObserver((muts) => {
            for (const m of muts) m.addedNodes.forEach((n) => apply(n));
        }).observe(document.body, { childList: true, subtree: true });
    }
    window.AtelierKit = { adopt: apply, register: (sel, cls) => ADOPT.push([sel, cls]) };
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
    else start();
})();
