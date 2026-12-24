// Example library. Whatever you declare in extras/librerias loads before ui.js
// and is available there. You can also drop in ready-made libraries here
// (a .js file that needs no build step).
const format = {
  escape: (text) =>
    String(text).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c])),
};
