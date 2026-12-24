const data = (await atelier.load()) || { folder: "" };

root.innerHTML = `
  <div class="fr">
    <h1>Folder report</h1>
    <div class="fr-row">
      <button type="button" class="ui-btn pri" data-pick>${atelier.icon("folder")} Choose a folder</button>
      <button type="button" class="ui-btn" data-copy disabled>${atelier.icon("copy")} Copy</button>
    </div>
    <p class="fr-path"></p>
    <table class="fr-table"></table>
  </div>`;

const path = root.querySelector(".fr-path");
const table = root.querySelector(".fr-table");
const copy = root.querySelector("[data-copy]");
const size = (bytes) => bytes < 1e6 ? `${(bytes / 1e3).toFixed(1)} KB` : `${(bytes / 1e6).toFixed(1)} MB`;

async function report(folder) {
  path.textContent = `Reading ${folder}...`;
  const r = await atelier.run("report.py", [folder], { timeout: 300 });
  if (r.code !== 0) {
    path.textContent = r.stderr;
    return;
  }
  const rows = JSON.parse(r.stdout);
  path.textContent = rows.length ? folder : `${folder} is empty`;
  table.replaceChildren(...rows.map((row) => {
    const tr = document.createElement("tr");
    for (const value of [row.kind, `${row.files} files`, size(row.bytes)]) {
      tr.insertCell().textContent = value;
    }
    return tr;
  }));
  copy.disabled = !rows.length;
  copy.onclick = async () => {
    await atelier.copy(rows.map((row) => `${row.kind}\t${row.files}\t${size(row.bytes)}`).join("\n"));
    atelier.notify("Report copied");
  };
}

root.querySelector("[data-pick]").onclick = async () => {
  const folder = await atelier.pickFolder();
  if (!folder) return;
  data.folder = folder;
  await atelier.save(data);
  await report(folder);
};

if (data.folder) await report(data.folder);
