// ui.js runs every time you open the tool. It receives:
//   root     the empty container to draw into
//   atelier  the functions of the app (the guide is in Settings > Tools)
// You can use await directly.

const data = (await atelier.load()) || { name: "" };

root.innerHTML = `
  <div class="mh">
    <h1>${format.escape(atelier.tool.name)}</h1>
    <p>This is an example template: edit it from Settings, under Tools.</p>
    <div class="mh-fila">
      <input class="ui-inp" id="mh-name" placeholder="Your name">
      <button type="button" class="ui-btn pri" id="mh-greet">Greet with the script</button>
    </div>
    <pre class="mh-salida" id="mh-output">The answer from extras/scripts/greet.py shows up here</pre>
  </div>`;

const field = root.querySelector("#mh-name");
const output = root.querySelector("#mh-output");
field.value = data.name;

root.querySelector("#mh-greet").onclick = async (event) => {
  const button = event.currentTarget;
  button.disabled = true;
  output.textContent = "Running greet.py...";
  try {
    data.name = field.value.trim();
    await atelier.save(data);
    const r = await atelier.run("greet.py", [data.name || "world"]);
    output.textContent = r.code === 0 ? r.stdout : r.stderr;
  } catch (error) {
    output.textContent = String(error);
  }
  button.disabled = false;
};
