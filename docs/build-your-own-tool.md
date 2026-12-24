# Build your own tool

A custom tool is a folder with a few text files. It shows up in the sidebar next to the built-in ones, in the group "Mine". There is nothing to compile and you do not need to touch Atelier's source code.

## Permissions: read this first

A custom tool is not sandboxed. It runs inside Atelier's window with the same access as the app itself:

- It can read and write any file your user account can.
- It can run programs and scripts on your computer.
- It can open web pages and send data over the network.
- It can read and write the clipboard.
- It can call Atelier's internal commands, including the ones that return the API keys you saved in Settings.

Only add tools written by people you trust, and read their code and scripts before using them.

## Quick start

- Open Settings and go to Tools.
- Press "Create tool", give it a name and pick a template.
- "With examples" comes with a screen, a small library and a Python script already wired together.
- "Shortcuts" needs no programming: you add buttons from the tool itself.
- "Edit" changes the code inside the app. The folder button opens it in your own editor.
- Changes apply the next time you open the tool.

## What a tool looks like

```
my-tool/
  tool.json            name, icon and description
  ui.js                the screen and what it does
  style.css            how it looks (optional)
  data.json            whatever the tool saves (created for you)
  extras/
    librerias/         .js files loaded before ui.js
    scripts/           programs that ui.js can run on your computer
    requirements.txt   Python packages the scripts need
    instalar.sh        custom install step (optional)
```

Some folder and file names are in Spanish because that is what the app looks for: `librerias` (libraries), `instalar` (install) and `_compartido` (shared). Use them exactly as written.

## tool.json

```
{
  "name": "Folder report",
  "icon": "folder",
  "description": "What is taking up space in a folder"
}
```

Only `name` is required. The icon and color can also be changed in Settings, under Appearance.

## ui.js

It runs every time you open the tool and receives two variables:

- `root`: an empty container to draw into with HTML.
- `atelier`: the functions of the app.

You can use `await` directly.

```
root.innerHTML = `<button type="button" class="ui-btn pri">Count</button>`;
const data = (await atelier.load()) || { times: 0 };
root.querySelector("button").onclick = async () => {
  data.times += 1;
  await atelier.save(data);
  atelier.notify(`${data.times} so far`);
};
```

## Functions

- `atelier.tool`: the `id` and `name` of the tool.
- `await atelier.load()`: what is stored in data.json, or `null` the first time.
- `await atelier.save(data)`: stores any object in data.json.
- `await atelier.run(script, args, options)`: runs a script from extras/scripts.
- `await atelier.installDeps()`: installs the dependencies; returns `{ ok, log }`.
- `await atelier.dir()`: path of the tool's folder.
- `await atelier.pickFolder()` and `await atelier.pickFile()`: system dialogs; they return the path or `null`.
- `await atelier.readText(path)` and `await atelier.writeText(path, text)`: read and write text files.
- `await atelier.open(target)`: opens a page, folder, file or program.
- `atelier.notify(text)`: shows a notice in the app.
- `await atelier.copy(text)` and `await atelier.paste()`: clipboard.
- `atelier.icon(name)`: one of the app's icons as SVG.
- `atelier.every(milliseconds, fn)`: repeats a function while the tool is open.
- `atelier.onClose(fn)`: called when you leave, to stop anything you left running.
- `await atelier.invoke(command, args)`: internal commands of the app. They may change between versions.

## Styling

Use the app's classes so your tool matches every theme:

- Buttons: `ui-btn`, `ui-btn pri` (primary), `ui-btn sm`, `ui-btn dng` (destructive).
- Icon-only button: `ui-ib`.
- Text fields: `ui-inp`.
- Switch: `ui-sw` with the attribute `aria-checked`.

And the color variables: `--bg-base`, `--bg-surface`, `--border`, `--text-primary`, `--text-secondary`, `--accent`, `--success`, `--error`, `--radius`, `--font`, `--font-mono`.

Give your own classes a prefix (for example `fr-`) so they do not clash with the app's.

## JavaScript libraries

The `.js` files in `extras/librerias` load in alphabetical order before ui.js, and whatever they declare is available there. Use them to split your code or to drop in a ready-made library (the single-file build, without `import`).

## Scripts

Scripts in `extras/scripts` do what the screen cannot: use other programs, process files, talk to the system.

```
const r = await atelier.run("convert.py", [path, "80"], { timeout: 300 });
if (r.code === 0) atelier.notify(r.stdout);
else root.textContent = r.stderr;
```

- The result is `{ code, stdout, stderr }`. `code` is 0 when everything went well.
- `options.input` is text the script receives on standard input. Handy for sending large data as JSON.
- `options.timeout` is the time limit in seconds (60 by default, up to 3600).
- The script starts in the tool's folder.
- The environment variables `ATELIER_TOOL_DIR` and `ATELIER_SHARED_DIR` point to the folders.

The program that runs a script depends on its extension, and it has to be installed:

- `.py`: Python (the one in extras/.venv if there is one).
- `.js`, `.mjs`: Node.
- `.sh`: Bash.
- `.ps1`: PowerShell.
- `.bat`, `.exe` and other executables: run as they are. On Linux they need execute permission.

## Dependencies

- Python: list the packages in `extras/requirements.txt`, one per line, and press "Install dependencies". Atelier creates an isolated environment in `extras/.venv`.
- Anything else: write `extras/instalar.sh` (or `instalar.ps1`, `instalar.py`, `instalar.js`, `instalar.bat`). The same button runs it inside the extras folder. With Node, for example, you can put `npm install` there.

A tool meant for Windows and Linux can ship two scripts and pick one.

## Complete example: folder report

This tool asks for a folder, shows which file types take up the most space and remembers the last folder. It needs Python and nothing else. The files are in the repository under `docs/examples/folder-report/`: in Atelier, open Settings, Tools, "Import folder" and choose that folder.

`tool.json`:

```
{
  "name": "Folder report",
  "icon": "folder",
  "description": "What is taking up space in a folder"
}
```

`extras/scripts/report.py` walks the folder and prints JSON:

```
import json
import os
import sys

totals = {}
for current, _, files in os.walk(sys.argv[1]):
    for name in files:
        try:
            size = os.path.getsize(os.path.join(current, name))
        except OSError:
            continue
        kind = os.path.splitext(name)[1].lower() or "(no extension)"
        entry = totals.setdefault(kind, {"kind": kind, "files": 0, "bytes": 0})
        entry["files"] += 1
        entry["bytes"] += size

print(json.dumps(sorted(totals.values(), key=lambda e: -e["bytes"])[:12]))
```

`ui.js` draws the screen, runs the script and saves the last folder:

```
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
```

`style.css` uses the theme variables:

```
.fr { display: flex; flex-direction: column; gap: 12px; max-width: 640px; padding: 20px; }
.fr h1 { font: 800 22px var(--font-display); }
.fr-row { display: flex; gap: 8px; }
.fr-path { font-size: 12.5px; color: var(--text-secondary); word-break: break-all; }
.fr-table { border-collapse: collapse; font: 12.5px var(--font-mono); }
.fr-table td { padding: 6px 10px; border-bottom: 1px solid var(--border); }
.fr-table td:not(:first-child) { text-align: right; }
```

File names are untrusted data: the example writes them with `textContent`, never with `innerHTML`.

## Sharing code between tools

The folder `_compartido`, next to your tools, works the same way:

```
_compartido/
  librerias/     loaded in all your tools
  scripts/       any tool can run them
```

If a script exists both in the tool and in `_compartido`, the tool's copy wins. Python scripts can import modules from `_compartido/scripts`.

## Sharing and importing

To share a tool, send its folder (you can remove `data.json` and `extras/.venv`). Whoever receives it adds it with "Import folder".

## When something fails

- An error in ui.js is shown on the tool's screen with the details.
- "python3 was not found" (or node, bash...) means that program is missing.
- If a script does not answer, check `r.stderr` and the time limit.
