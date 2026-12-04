// Accesos directos: botones que abren páginas, carpetas, archivos o programas.
// Se editan desde la propia herramienta; se guardan en data.json.

const datos = (await atelier.load()) || { enlaces: [] };

root.innerHTML = `
  <div class="ac">
    <h1></h1>
    <form class="ac-nuevo">
      <input class="ui-inp" name="nombre" placeholder="Nombre" required>
      <input class="ui-inp ac-destino" name="destino" placeholder="Dirección web, o ruta de una carpeta, archivo o programa" required>
      <button type="button" class="ui-btn" data-elegir>Elegir carpeta</button>
      <button class="ui-btn pri">Añadir</button>
    </form>
    <div class="ac-lista"></div>
  </div>`;
root.querySelector("h1").textContent = atelier.tool.name;

const formulario = root.querySelector("form");
const lista = root.querySelector(".ac-lista");

function dibujar() {
  lista.innerHTML = "";
  if (!datos.enlaces.length) {
    lista.textContent = "Todavía no hay accesos. Añade el primero arriba.";
    return;
  }
  datos.enlaces.forEach((enlace, i) => {
    const fila = document.createElement("div");
    fila.className = "ac-fila";
    fila.innerHTML = `
      <button type="button" class="ac-abrir">${atelier.icon("external")}<span><b></b><small></small></span></button>
      <button type="button" class="ui-ib dng" title="Quitar" aria-label="Quitar">${atelier.icon("trash")}</button>`;
    fila.querySelector("b").textContent = enlace.nombre;
    fila.querySelector("small").textContent = enlace.destino;
    fila.querySelector(".ac-abrir").onclick = () =>
      atelier.open(enlace.destino).catch((e) => atelier.notify(`No se pudo abrir: ${e}`));
    fila.querySelector(".ui-ib").onclick = async () => {
      datos.enlaces.splice(i, 1);
      await atelier.save(datos);
      dibujar();
    };
    lista.appendChild(fila);
  });
}

formulario.querySelector("[data-elegir]").onclick = async () => {
  const carpeta = await atelier.pickFolder();
  if (carpeta) formulario.destino.value = carpeta;
};

formulario.onsubmit = async (evento) => {
  evento.preventDefault();
  let destino = formulario.destino.value.trim();
  if (/^www\./i.test(destino)) destino = `https://${destino}`;
  datos.enlaces.push({ nombre: formulario.nombre.value.trim(), destino });
  await atelier.save(datos);
  formulario.reset();
  dibujar();
};

dibujar();
