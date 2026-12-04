// ui.js se ejecuta cada vez que abres la herramienta. Recibe:
//   root     el contenedor vacío donde dibujar
//   atelier  las funciones de la app (la guía está en Configuración > Herramientas)
// Puedes usar await directamente.

const datos = (await atelier.load()) || { nombre: "" };

root.innerHTML = `
  <div class="mh">
    <h1>${formato.escapar(atelier.tool.name)}</h1>
    <p>Esta es una plantilla de ejemplo: edítala desde Configuración, en Herramientas.</p>
    <div class="mh-fila">
      <input class="ui-inp" id="mh-nombre" placeholder="Tu nombre">
      <button type="button" class="ui-btn pri" id="mh-saludar">Saludar con el script</button>
    </div>
    <pre class="mh-salida" id="mh-salida">Aquí aparece la respuesta de extras/scripts/saludo.py</pre>
  </div>`;

const campo = root.querySelector("#mh-nombre");
const salida = root.querySelector("#mh-salida");
campo.value = datos.nombre;

root.querySelector("#mh-saludar").onclick = async (evento) => {
  const boton = evento.currentTarget;
  boton.disabled = true;
  salida.textContent = "Ejecutando saludo.py…";
  try {
    datos.nombre = campo.value.trim();
    await atelier.save(datos);
    const r = await atelier.run("saludo.py", [datos.nombre || "mundo"]);
    salida.textContent = r.code === 0 ? r.stdout : r.stderr;
  } catch (error) {
    salida.textContent = String(error);
  }
  boton.disabled = false;
};
