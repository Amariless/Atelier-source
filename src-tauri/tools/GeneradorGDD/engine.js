// engine.js — Generación de GDD (sin Python)

const SECTION_EMOJI = {
    vision:"🎯", historia:"📖", gameplay:"🎮", niveles:"🗺️", personajes:"🧙",
    enemigos:"👹", inventario:"🎒", progresion:"📈", ui:"🖥️", audio:"🎵",
    arte:"🎨", tecnico:"⚙️", monetizacion:"💰", marketing:"📣",
    milestones:"🚩", referencias:"🔗",
};
const CUSTOM_EMOJI = "✦";

function mkSub(titulo, contenido) {
    contenido = contenido || "";
    return { titulo, contenido, editado: false, _original: contenido, hijos: [] };
}

// Genera el documento final a partir de la estructura ya editada por el
// usuario (S.seleccionadas). El contenido de cada subsección/hijo ya viene
// resuelto — engine.js solo se encarga del formato final por flavor.
function generarGdd(config) {
    const titulo    = (config.titulo   || "Nuevo Juego").trim();
    const autor     = (config.autor    || "").trim();
    const version   = (config.version  || "0.1").trim();
    const formato   = config.formato || "notion";
    const fecha     = new Date().toISOString().slice(0, 10);
    const secciones = config.secciones || [];
    const totalSubs = secciones.reduce((acc, s) => acc + (s.subsecciones || []).length, 0);

    const lineas = [];

    if (formato === "obsidian") {
        lineas.push(
            "---",
            `titulo: ${titulo}`,
            `autor: ${autor}`,
            `version: ${version}`,
            `fecha: ${fecha}`,
            "tags: [GDD, gamedev]",
            "---", "",
            `# 🎮 ${titulo}`, "",
            "> [!abstract] Ficha del documento",
            `> **Versión:** ${version}  `,
            `> **Fecha:** ${fecha}  ` + (autor ? `\n> **Autor:** ${autor}  ` : ""),
            `> **Secciones:** ${secciones.length} · **Subsecciones:** ${totalSubs}`,
            "",
        );
    } else if (formato === "notion") {
        lineas.push(
            `# 🎮 ${titulo}`, "",
            `> 📋 **Versión:** ${version} · **Fecha:** ${fecha}`
                + (autor ? ` · **Autor:** ${autor}` : "")
                + ` · **${secciones.length} secciones**`,
            "", "---", "",
        );
    } else {
        lineas.push(
            `${titulo}`,
            `Versión: ${version} | Fecha: ${fecha}` + (autor ? ` | Autor: ${autor}` : ""),
            "=".repeat(Math.max(titulo.length, 20)),
            "",
        );
    }

    if (formato === "obsidian" || formato === "notion") {
        lineas.push("## 📌 Tabla de Contenidos");
        secciones.forEach(sec => {
            const emoji = sec.custom ? CUSTOM_EMOJI : (SECTION_EMOJI[sec.id] || "▪️");
            lineas.push(`- ${emoji} **${sec.nombre}**`);
        });
        lineas.push("", "---", "");
    }

    secciones.forEach(sec => {
        const emoji = sec.custom ? CUSTOM_EMOJI : (SECTION_EMOJI[sec.id] || "▪️");
        lineas.push(`## ${emoji} ${sec.nombre}`, "");

        if (!sec.custom && sec.descripcion) {
            if (formato === "obsidian")    lineas.push(`> [!info] ${sec.descripcion}`, "");
            else if (formato === "notion") lineas.push(`> 💡 *${sec.descripcion}*`, "");
        }

        const subs = sec.subsecciones || [];
        if (subs.length) {
            subs.forEach(sub => {
                lineas.push(`### ${sub.titulo}`, "");
                lineas.push((sub.contenido && sub.contenido.trim()) ? sub.contenido : "_(sin contenido aún)_", "");
                if (sec.custom && sub.hijos && sub.hijos.length) {
                    sub.hijos.forEach(h => {
                        lineas.push(`#### ${h.titulo}`, "");
                        lineas.push((h.contenido && h.contenido.trim()) ? h.contenido : "_(sin contenido aún)_", "");
                    });
                }
            });
        } else {
            if (formato === "obsidian")    lineas.push("> [!warning] Sección aún vacía — añade subsecciones para completarla.", "");
            else if (formato === "notion") lineas.push("> ⚠️ *Sección vacía — añade subsecciones para completarla.*", "");
            else                            lineas.push("(Sección vacía)", "");
        }

        if (formato === "obsidian" || formato === "notion") lineas.push("---", "");
        else lineas.push("");
    });

    return lineas.join("\n");
}