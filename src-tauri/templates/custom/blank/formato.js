// Librería de ejemplo. Todo lo que declares en extras/librerias se carga antes
// que ui.js y queda disponible allí. Aquí también puedes pegar librerías ya
// hechas (un archivo .js que no necesite compilarse).
const formato = {
  escapar: (texto) =>
    String(texto).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c])),
};
