// Shortcuts: buttons that open web pages, folders, files or programs.
// They are edited from the tool itself and stored in data.json.

const data = (await atelier.load()) || { enlaces: [] };

root.innerHTML = `
  <div class="ac">
    <h1></h1>
    <form class="ac-nuevo">
      <input class="ui-inp" name="nombre" placeholder="Name" required>
      <input class="ui-inp ac-destino" name="destino" placeholder="Web address, or path of a folder, file or program" required>
      <button type="button" class="ui-btn" data-pick>Choose folder</button>
      <button class="ui-btn pri">Add</button>
    </form>
    <div class="ac-lista"></div>
  </div>`;
root.querySelector("h1").textContent = atelier.tool.name;

const form = root.querySelector("form");
const list = root.querySelector(".ac-lista");

function draw() {
  list.innerHTML = "";
  if (!data.enlaces.length) {
    list.textContent = "No shortcuts yet. Add the first one above.";
    return;
  }
  data.enlaces.forEach((link, i) => {
    const row = document.createElement("div");
    row.className = "ac-fila";
    row.innerHTML = `
      <button type="button" class="ac-abrir">${atelier.icon("external")}<span><b></b><small></small></span></button>
      <button type="button" class="ui-ib dng" title="Remove" aria-label="Remove">${atelier.icon("trash")}</button>`;
    row.querySelector("b").textContent = link.nombre;
    row.querySelector("small").textContent = link.destino;
    row.querySelector(".ac-abrir").onclick = () =>
      atelier.open(link.destino).catch((e) => atelier.notify(`Could not open it: ${e}`));
    row.querySelector(".ui-ib").onclick = async () => {
      data.enlaces.splice(i, 1);
      await atelier.save(data);
      draw();
    };
    list.appendChild(row);
  });
}

form.querySelector("[data-pick]").onclick = async () => {
  const folder = await atelier.pickFolder();
  if (folder) form.destino.value = folder;
};

form.onsubmit = async (event) => {
  event.preventDefault();
  let target = form.destino.value.trim();
  if (/^www\./i.test(target)) target = `https://${target}`;
  data.enlaces.push({ nombre: form.nombre.value.trim(), destino: target });
  await atelier.save(data);
  form.reset();
  draw();
};

draw();
