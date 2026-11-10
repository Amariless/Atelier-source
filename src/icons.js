// Set de íconos único de Atelier. Todos son trazos de 24x24 con el mismo grosor;
// cada uno se mide y se centra en su caja con el mismo tamaño máximo, para que
// ninguno se vea más grande ni más pesado que otro.
//
// Uso: AtelierIcons.svg("folder")  ->  cadena <svg> lista para innerHTML.
// El tamaño lo da el CSS (.ic o el contenedor); por defecto 18 px.
(function () {
    const P = {
        music: "M9 18V5l12-2v13M9 18a3 3 0 1 1-6 0 3 3 0 0 1 6 0zM21 16a3 3 0 1 1-6 0 3 3 0 0 1 6 0z",
        tag: "M20.6 13.4l-7.2 7.2a2 2 0 0 1-2.8 0L3 13V3h10l7.6 7.6a2 2 0 0 1 0 2.8zM7.5 7.5h.01",
        clock: "M12 7v5l3 2M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0z",
        scene: "M4 4h16v16H4zM8 4v16M16 4v16M4 9h4M4 15h4M16 9h4M16 15h4",
        doc: "M6 3h9l4 4v14H6zM14 3v5h5M9 13h6M9 17h6",
        frames: "M3 5h8v6H3zM13 5h8v6h-8zM3 13h8v6H3zM13 13h8v6h-8z",
        sync: "M21 12a9 9 0 0 1-15.5 6.2M3 12A9 9 0 0 1 18.5 5.8M18 2v4h-4M6 22v-4h4",
        phone: "M7 2h10a1 1 0 0 1 1 1v18a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1zM11 18h2",
        monitor: "M3 4h18v12H3zM8 20h8M12 16v4",
        sliders: "M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12M20 18h0M14 4v4M8 10v4M16 16v4",
        search: "M11 19a8 8 0 1 1 0-16 8 8 0 0 1 0 16zM21 21l-4.3-4.3",
        menu: "M4 6h16M4 12h16M4 18h16",
        folder: "M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z",
        refresh: "M21 12a9 9 0 1 1-3-6.7M21 3v6h-6",
        plus: "M12 5v14M5 12h14",
        play: "M7 4l13 8-13 8z",
        down: "M12 3v12M7 10l5 5 5-5M5 21h14",
        brush: "M9 11l8-8a2.8 2.8 0 0 1 4 4l-8 8M7 15c-1.7 0-3 1.3-3 3 0 1.3-2.5 1.5-2 2 1.1 1.1 2.5 2 4 2 2.2 0 4-1.8 4-4a3 3 0 0 0-3-3z",
        smudge: "M4 18c4-1 6-5 8-9s5-5 8-4c-1 3-2 5-4 7s-6 5-12 6z",
        eraser: "M7 21h13M5.5 13.5L13 6l5 5-7.5 7.5a2 2 0 0 1-2.8 0l-2.2-2.2a2 2 0 0 1 0-2.8z",
        bucket: "M5 11l7-7 7 7-6 6a2 2 0 0 1-2.8 0zM19 15s2 2.2 2 3.5a2 2 0 0 1-4 0c0-1.3 2-3.5 2-3.5z",
        marquee: "M4 4h3M10 4h4M17 4h3M20 7v3M20 14v3M17 20h3M10 20h4M4 20h3M4 17v-3M4 10V7",
        wand: "M4 20L15 9M14 6l2-3 2 3 3 2-3 2-2 3-2-3-3-2zM5 5v3M3.5 6.5h3",
        move: "M12 3v18M3 12h18M9 6l3-3 3 3M9 18l3 3 3-3M6 9l-3 3 3 3M18 9l3 3-3 3",
        cut: "M7 7.5a2.5 2.5 0 1 1 0-.01M7 16.5a2.5 2.5 0 1 1 0-.01M9 9l11 9M9 15L20 6",
        paste: "M9 3h6v3H9zM7 4.5H5v16h14v-16h-2M8 12h8M8 16h5",
        gradient: "M4 4h16v16H4zM4 9h16M4 14h16",
        lasso: "M4 11c0-3 3.6-6 8-6s8 2.7 8 6-3.6 6-8 6c-1 0-2-.1-2.9-.3M9 17l-2 4",
        wand: "M15 4V2M15 16v-2M8 9h2M20 9h2M17.8 11.8L19 13M17.8 6.2L19 5M3 21l9-9M12.2 6.2L11 5",
        shape: "M4 4h8v8H4zM14 18a4 4 0 1 0 8 0 4 4 0 0 0-8 0z",
        type: "M5 5h14M12 5v14M9 19h6",
        arrow: "M5 19L19 5M9 5h10v10",
        pipette: "M14 6l4 4M17 3l4 4-3 3-4-4zM14 10l-9 9v2h2l9-9",
        pause: "M8 5v14M16 5v14",
        check: "M5 12.5l4.5 4.5L19 7.5",
        x: "M6 6l12 12M18 6L6 18",
        link: "M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1",
        spark: "M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8zM19 16v4M17 18h4",
        bell: "M6 8a6 6 0 0 1 12 0c0 7 3 8 3 8H3s3-1 3-8M10 20a2 2 0 0 0 4 0",
        cpu: "M7 7h10v10H7zM4 10h3M4 14h3M17 10h3M17 14h3M10 4v3M14 4v3M10 17v3M14 17v3",
        battery: "M3 8h15v8H3zM21 11v2",
        up: "M6 14l6-6 6 6",
        dn: "M6 10l6 6 6-6",
        hand: "M8 13V6a1.5 1.5 0 0 1 3 0v5M11 11V4.5a1.5 1.5 0 0 1 3 0V11M14 11V6a1.5 1.5 0 0 1 3 0v7M8 13l-1.5-2a1.5 1.5 0 0 0-2.4 1.8L7 18a6 6 0 0 0 5 3h2a6 6 0 0 0 6-6v-2",
        // Añadidos para el interior de las herramientas
        copy: "M9 9h11v11H9zM5 15H4V4h11v1",
        trash: "M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3",
        edit: "M4 20h4L19 9l-4-4L4 16zM13 7l4 4",
        stop: "M6 6h12v12H6z",
        external: "M14 4h6v6M20 4l-9 9M18 14v5H5V6h5",
        eye: "M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12zM12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z",
        save: "M5 3h12l4 4v14H5zM8 3v6h8M8 21v-7h8v7",
        upload: "M12 21V9M7 14l5-5 5 5M5 3h14",
        filter: "M4 5h16l-6 8v6l-4-2v-4z",
        list: "M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01",
        star: "M12 3l2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1L3.2 9.5l6.1-.9z",
        heart: "M12 20s-8-5-8-11a4.5 4.5 0 0 1 8-2.5A4.5 4.5 0 0 1 20 9c0 6-8 11-8 11z",
        gear: "M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z",
        globe: "M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0zM3 12h18M12 3c3 3 3 15 0 18M12 3c-3 3-3 15 0 18",
        image: "M4 5h16v14H4zM4 16l5-5 4 4 3-3 4 4M9 9h.01",
        zap: "M13 2L4 14h7l-1 8 9-12h-7z",
        info: "M12 8h.01M11 12h1v5h1M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0z",
        alert: "M12 3l10 18H2zM12 10v5M12 18h.01",
        undo: "M9 14L4 9l5-5M4 9h10a6 6 0 0 1 0 12h-3",
        redo: "M15 14l5-5-5-5M20 9H10a6 6 0 0 0 0 12h3",
        minus: "M5 12h14",
        square: "M5 5h14v14H5z",
        wifi: "M2 9a15 15 0 0 1 20 0M5 13a10 10 0 0 1 14 0M8.5 16.5a5 5 0 0 1 7 0M12 20h.01",
        power: "M12 3v9M6.3 6.3a8 8 0 1 0 11.4 0",
        calendar: "M4 6h16v14H4zM4 10h16M8 3v4M16 3v4",
        volume: "M4 9h4l5-4v14l-5-4H4zM16 9a4 4 0 0 1 0 6M18.5 6.5a8 8 0 0 1 0 11",
        skip: "M5 4l10 8-10 8zM19 5v14",
        terminal: "M4 5h16v14H4zM8 10l3 2-3 2M13 14h3",
        history: "M3 12a9 9 0 1 0 3-6.7M3 4v5h5M12 8v4l3 2",
        compass: "M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0zM15.5 8.5l-2 5-5 2 2-5z",
        disc: "M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0zM14 12a2 2 0 1 1-4 0 2 2 0 0 1 4 0z",
        text: "M4 6h16M4 12h10M4 18h14",
        right: "M9 6l6 6-6 6",
        left: "M15 6l-6 6 6 6",
        drag: "M9 5h.01M9 12h.01M9 19h.01M15 5h.01M15 12h.01M15 19h.01",
        box: "M4 4h16v16H4z",
        fit: "M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5",
        lock: "M5 11h14v10H5zM8 11V7a4 4 0 0 1 8 0v4",
        key: "M14 10a5 5 0 1 0-4 4l7 7h3v-3h-2v-2h-2v-2z",
        user: "M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM4 21a8 8 0 0 1 16 0",
        grid: "M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z",
        thermo: "M14 14.8V5a2 2 0 0 0-4 0v9.8a4 4 0 1 0 4 0z",
        disk: "M4 14h16v6H4zM4 14l3-9h10l3 9M16 17h.01",
        layers: "M12 3l9 5-9 5-9-5zM3 13l9 5 9-5",
        crop: "M6 2v14h14M2 6h14v14",
        sun: "M12 16a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM12 2v2M12 20v2M2 12h2M20 12h2M5 5l1.5 1.5M17.5 17.5L19 19M5 19l1.5-1.5M17.5 6.5L19 5",
        moon: "M20 14A8 8 0 0 1 10 4a8 8 0 1 0 10 10z",
        prev: "M19 4L9 12l10 8zM5 5v14",
        more: "M12 5h.01M12 12h.01M12 19h.01",
        radio: "M4 9h16v11H4zM8 9l9-5M7 14h6M16 14h.01M16 17h.01",
        book: "M4 4h6a3 3 0 0 1 3 3v13a2 2 0 0 0-2-2H4zM20 4h-6a3 3 0 0 0-3 3",
        camera: "M4 7h3l2-3h6l2 3h3v12H4zM12 17a4 4 0 1 0 0-8 4 4 0 0 0 0 8z",
        qr: "M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h3v3h-3zM20 14v6h-3M14 20h.01",
        coffee: "M4 8h13v6a5 5 0 0 1-5 5H9a5 5 0 0 1-5-5zM17 9h2a2 2 0 0 1 0 4h-2M7 3v2M11 3v2",
        keyboard: "M3 6h18v12H3zM7 10h.01M11 10h.01M15 10h.01M18 10h.01M7 14h10",
        eyeoff: "M3 3l18 18M10.6 6.1A9 9 0 0 1 12 6c6 0 10 6 10 6a17 17 0 0 1-3.2 3.7M6.6 6.6A17 17 0 0 0 2 12s4 7 10 7a9 9 0 0 0 4-.9M9.9 9.9a3 3 0 0 0 4.2 4.2",
        palette: "M12 3a9 9 0 1 0 0 18c1.5 0 2-1 1.5-2s0-2 1.5-2h2a3 3 0 0 0 3-3c0-6-4-11-8-11zM7.5 11h.01M10 7h.01M15 7h.01",
        circle: "M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0z",
        gamepad: "M6 8h12a4 4 0 0 1 4 4v2a3 3 0 0 1-5.2 2L16 15H8l-.8 1A3 3 0 0 1 2 14v-2a4 4 0 0 1 4-4zM8 11v3M6.5 12.5h3M16 12h.01M18 13h.01",
        briefcase: "M3 8h18v12H3zM9 8V5h6v3M3 13h18",
        cloud: "M7 18a4 4 0 0 1-.5-8 6 6 0 0 1 11.5 1.5A3.5 3.5 0 0 1 17.5 18z",
        droplet: "M12 3s6 6.5 6 11a6 6 0 0 1-12 0c0-4.5 6-11 6-11z",
        bulb: "M9 18h6M10 21h4M12 3a6 6 0 0 0-4 10.5c.7.7 1 1.5 1 2.5h6c0-1 .3-1.8 1-2.5A6 6 0 0 0 12 3z",
        dice: "M4 4h16v16H4zM8.5 8.5h.01M15.5 8.5h.01M12 12h.01M8.5 15.5h.01M15.5 15.5h.01",
        package: "M21 8l-9-5-9 5v8l9 5 9-5zM3 8l9 5 9-5M12 13v8",
        pin: "M12 17v5M8 3h8l-1 6 3 3H6l3-3z",
        chart: "M4 20V10M10 20V4M16 20v-8M22 20H2",
        dot: "M12 12h.01",
        rain: "M7 14a4 4 0 0 1-.5-8 6 6 0 0 1 11.5 1.5A3.5 3.5 0 0 1 17.5 14zM8 17l-1 3M12 17l-1 3M16 17l-1 3",
        snow: "M12 3v18M4.2 7.5l15.6 9M4.2 16.5l15.6-9",
        storm: "M7 13a4 4 0 0 1-.5-7 6 6 0 0 1 11.5 1.5A3.5 3.5 0 0 1 17.5 13zM12 11l-2 4h3l-2 4",
        fog: "M4 8h16M3 12h18M5 16h14",
        suncloud: "M12 3v2M5 7l1.5 1.5M19 7l-1.5 1.5M7 14a4 4 0 0 1 0-8 4 4 0 0 1 3.4 1.9M9 20a4 4 0 0 1-.5-8 6 6 0 0 1 11.5 1.5A3.5 3.5 0 0 1 19.5 20z",
    };


    // Nombres de los íconos Material que traían las herramientas -> íconos del set.
    const LEGACY = {
        check_circle: "check", close: "x", delete_forever: "trash", delete: "trash", delete_sweep: "trash", image: "image",
        more_vert: "more", queue_music: "list", radio: "radio", refresh: "refresh", search: "search", settings: "gear", sync: "sync", upload: "upload",
        apps: "grid", brightness_6: "sun", bug_report: "alert", cleaning_services: "brush", content_copy: "copy", contrast: "moon",
        desktop_windows: "monitor", developer_board: "cpu", health_and_safety: "heart", invert_colors: "droplet", keyboard: "keyboard",
        link: "link", list: "list", local_cafe: "coffee", memory: "cpu", menu_book: "book", monitor: "monitor", photo_camera: "camera",
        play_circle: "play", power_settings_new: "power", qr_code_scanner: "qr", rocket_launch: "zap", stop_circle: "stop",
        storage: "disk", system_update: "down", text_fields: "type", tune: "sliders", visibility_off: "eyeoff", visibility: "eye",
        warning: "alert", window: "square", backup: "cloud", check: "check", code: "terminal", description: "doc", download: "down",
        folder: "folder", movie: "scene", music_note: "music", palette: "palette", pause_circle: "pause", photo_library: "image",
        radio_button_unchecked: "circle", circle: "circle", sports_esports: "gamepad", work: "briefcase",
        add: "plus", blend: "layers", brush: "brush", call_merge: "layers", chevron_left: "left", chevron_right: "right", colorize: "pipette",
        crop_square: "square", drag_indicator: "drag", edit: "edit", eraser: "eraser", expand_less: "up", expand_more: "dn", fit_screen: "fit",
        format_color_fill: "bucket", gesture: "lasso", gradient: "gradient", select_all: "marquee", auto_fix_high: "wand", open_with: "move", content_cut: "cut", content_paste: "paste", horizontal_rule: "minus", save: "save", skip_next: "skip", skip_prev: "prev", undo: "undo",
        toggle_on: "check", toggle_off: "minus",
    };

    const BB = {};
    let probe = null;
    function measure(name) {
        if (BB[name]) return BB[name];
        let box = { cx: 12, cy: 12, m: 20 };
        try {
            if (!probe) {
                probe = document.createElementNS("http://www.w3.org/2000/svg", "svg");
                probe.setAttribute("style", "position:absolute;left:-9999px;top:0;width:24px;height:24px;visibility:hidden");
                document.body.appendChild(probe);
            }
            const p = document.createElementNS("http://www.w3.org/2000/svg", "path");
            p.setAttribute("d", P[name]);
            probe.appendChild(p);
            const b = p.getBBox();
            probe.removeChild(p);
            if (b.width || b.height) box = { cx: b.x + b.width / 2, cy: b.y + b.height / 2, m: Math.max(b.width, b.height, 4) };
        } catch (e) { /* sin medición: caja fija */ }
        return (BB[name] = box);
    }

    function svg(name, cls) {
        const d = P[name];
        if (!d) return "";
        const b = measure(name);
        const v = (b.m * 18) / 14;
        return `<svg class="ic${cls ? " " + cls : ""}" viewBox="${(b.cx - v / 2).toFixed(2)} ${(b.cy - v / 2).toFixed(2)} ${v.toFixed(2)} ${v.toFixed(2)}" aria-hidden="true"><path d="${d}"/></svg>`;
    }

    window.AtelierIcons = {
        svg,
        has: (n) => !!P[n],
        legacy: (n) => (LEGACY[n] && P[LEGACY[n]] ? svg(LEGACY[n]) : ""),
        names: () => Object.keys(P),
        // Reemplaza <i data-ic="nombre"></i> por su ícono dentro de un nodo.
        hydrate(root) {
            (root || document).querySelectorAll("[data-ic]").forEach((el) => {
                el.innerHTML = svg(el.getAttribute("data-ic"));
                el.removeAttribute("data-ic");
            });
        },
    };

    // ── Glifos de texto -> íconos ───────────────────────────────────────────
    // Los botones de las herramientas muestran símbolos de texto (▶ ✕ ⬇...) que
    // cada fuente dibuja distinto. Se cambian por los íconos del set, también
    // cuando el código los vuelve a escribir (p. ej. ▶ <-> ‖ al reproducir).
    const G = {
        "▶": "play", "▷": "play", "‖": "pause", "⏸": "pause", "✕": "x", "✖": "x", "×": "x", "✗": "x",
        "⬇": "down", "↓": "down", "⎘": "copy", "▲": "up", "▼": "dn", "✓": "check", "✔": "check",
        "🗑": "trash", "🗑️": "trash", "💾": "save", "⚙": "gear", "⚙️": "gear", "⏮": "prev", "⏭": "skip",
        "−": "minus", "＋": "plus", "↻": "refresh", "⟳": "refresh", "↺": "refresh", "🔄": "refresh", "↑": "upload",
        "♪": "music", "♫": "music", "⏹": "stop", "■": "stop", "🔍": "search", "📁": "folder", "📂": "folder",
        "✎": "edit", "✏": "edit", "✏️": "edit", "📋": "copy", "⭐": "star", "★": "star", "⋮": "drag",
    };
    const SEL = "button, [role='button'], .yd-q-arrow, .ic-glyph";
    const SKIP = ".md-editable, [data-no-glyph]";
    const esc = (t) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    // ── Emojis y símbolos en las etiquetas -> íconos ────────────────────────
    const EMO = {
        "✓": "check", "✔": "check", "✅": "check", "☑": "check", "✕": "x", "✗": "x", "❌": "x", "▶": "play", "⬇": "down", "↓": "down",
        "✦": "brush", "✨": "brush", "▼": "dn", "▾": "dn", "▲": "up", "🔺": "up", "🗑": "trash", "💾": "save", "💡": "bulb", "🎲": "dice",
        "⭐": "star", "♪": "music", "🎵": "music", "🎼": "music", "🕐": "clock", "📦": "package", "🖌": "brush", "🔍": "search", "📷": "camera",
        "📌": "pin", "📄": "doc", "🎨": "palette", "🌀": "refresh", "⚠": "alert", "⚙": "gear", "🖼": "image", "📋": "copy", "📊": "chart",
        "🎮": "gamepad", "🕹": "gamepad", "🎬": "scene", "🎥": "scene", "⛶": "fit", "⚪": "circle", "↩": "undo", "🧬": "user", "🟢": "dot",
        "🔗": "link", "🔑": "key", "🔄": "refresh", "📂": "folder", "🏷": "tag", "➕": "plus", "🚀": "zap", "🌡": "thermo",
        "🌧": "rain", "🌨": "snow", "⛈": "storm", "🌦": "rain", "🌫": "fog", "❄": "snow", "⛅": "suncloud", "🌤": "suncloud", "☀": "sun",
    };
    const EMO_RE = new RegExp("(" + Object.keys(EMO).sort((a, b) => b.length - a.length).join("|") + ")\\uFE0F?", "gu");
    const EMO_HOST = "button, label, summary, legend, h1, h2, h3, h4, h5, h6, th, [class*='title'], [class*='label'], [class*='badge'], [class*='chip'], [class*='hint'], [class*='header'], [class*='tab'], [class*='btn'], [class*='toggle'], [class*='lbl'], [class*='name'], [class*='stat'], [class*='sub'], [class*='icon'], [class*='check'], [class*='opt']";
    function emojify(root) {
        if (!root || (root.nodeType !== 1 && root.nodeType !== 11)) return;
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
            acceptNode(n) {
                if (!EMO_RE.test(n.nodeValue)) return NodeFilter.FILTER_REJECT;
                EMO_RE.lastIndex = 0;
                const p = n.parentElement;
                if (!p || p.closest("script, style, textarea, option, select, td, " + SKIP)) return NodeFilter.FILTER_REJECT;
                return p.closest(EMO_HOST) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
            },
        });
        const nodes = [];
        while (walker.nextNode()) nodes.push(walker.currentNode);
        for (const n of nodes) {
            const frag = document.createDocumentFragment();
            let last = 0;
            const text = n.nodeValue;
            text.replace(EMO_RE, (m, g, off) => {
                if (off > last) frag.appendChild(document.createTextNode(text.slice(last, off)));
                const holder = document.createElement("span");
                holder.innerHTML = svg(EMO[g], "in");
                frag.appendChild(holder.firstChild);
                last = off + m.length;
                return m;
            });
            if (last < text.length) frag.appendChild(document.createTextNode(text.slice(last)));
            n.parentNode.replaceChild(frag, n);
        }
    }

    function iconify(el) {
        if (!el || el.nodeType !== 1 || el.matches(SKIP) || el.closest(SKIP)) return;
        if (el.children.length) return;           // ya tiene marcado propio
        const t = el.textContent.trim();
        if (!t) return;
        if (G[t]) { el.innerHTML = svg(G[t]); return; }
        const m = t.match(/^(\S{1,2})\s+(.+)$/u);
        if (m && G[m[1]]) el.innerHTML = svg(G[m[1]]) + " " + esc(m[2]);
    }
    function sweep(root) {
        if (!root || root.nodeType !== 1) return;
        emojify(root);
        if (root.matches(SEL)) iconify(root);
        root.querySelectorAll(SEL).forEach(iconify);
        const p = root.closest && root.closest(SEL);
        if (p && p !== root) iconify(p);
    }
    function startGlyphs() {
        sweep(document.body);
        let queue = new Set(), raf = 0;
        const flush = () => { raf = 0; const q = queue; queue = new Set(); q.forEach(sweep); };
        new MutationObserver((muts) => {
            for (const m of muts) {
                const n = m.type === "characterData" ? m.target.parentElement : m.target;
                if (n) queue.add(n);
            }
            if (!raf) raf = requestAnimationFrame(flush);
        }).observe(document.body, { childList: true, subtree: true, characterData: true });
    }
    window.AtelierIcons.glyphs = startGlyphs;
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", startGlyphs);
    else startGlyphs();
})();
