# Creating your own tools

A custom tool is a folder with a few text files. It shows up in the sidebar next to the built-in ones, in the **Mine** group. You don't compile anything and you don't touch Atelier's code.

> Button names are the ones shown when Atelier is set to English (Settings → General → Language).

## Getting started

1. Open **Settings** and go to **Tools**.
2. Press **Create tool**, give it a name and pick a template:
   - **With examples**: a screen, a library and a Python script, already wired together, ready to modify.
   - **Shortcuts**: works without any code; you add buttons that open web pages, folders or programs.
3. **Edit** lets you change the code from inside the app. The folder icon opens the tool's folder so you can use your own editor.
4. Changes apply the next time you open the tool.

## What a tool looks like

```
my-tool/
  tool.json            name, icon and description
  ui.js                the screen and what it does
  style.css            the look (optional)
  data.json            whatever the tool saves (created for you)
  extras/
    librerias/         .js files loaded before ui.js
    scripts/           programs that ui.js can run on your computer
    requirements.txt   Python packages the scripts need
    instalar.sh        custom setup (optional)
```

You only edit your own files. Anything Atelier doesn't ship (dependencies, programs, extra functions) goes in `extras`.

## tool.json

```json
{
  "name": "Image converter",
  "icon": "image",
  "description": "Turn photos into WebP"
}
```

Only `name` is required. The icon and color can also be changed in **Settings → Appearance**.

## ui.js

It runs every time you open the tool and receives two variables:

- `root`: an empty container to draw into with HTML.
- `atelier`: the app's functions.

You can use `await` directly.

```js
root.innerHTML = `<button type="button" class="ui-btn pri">Count</button>`;
const data = (await atelier.load()) || { times: 0 };
root.querySelector("button").onclick = async () => {
  data.times += 1;
  await atelier.save(data);
  atelier.notify(`That's ${data.times}`);
};
```

## Available functions

| Function | What it does |
| --- | --- |
| `atelier.tool` | `id` and `name` of the tool. |
| `await atelier.load()` | What was saved in `data.json`, or `null` the first time. |
| `await atelier.save(data)` | Saves any object into `data.json`. |
| `await atelier.run(script, args, options)` | Runs a script from `extras/scripts`. |
| `await atelier.installDeps()` | Installs the dependencies; returns `{ ok, log }`. |
| `await atelier.dir()` | Path of the tool's folder. |
| `await atelier.pickFolder()` / `await atelier.pickFile()` | Native pickers; they return the path or `null`. |
| `await atelier.readText(path)` / `await atelier.writeText(path, text)` | Read and write text files. |
| `await atelier.open(target)` | Opens a web page, folder, file or program. |
| `atelier.notify(text)` | Shows a notice in the app. |
| `await atelier.copy(text)` / `await atelier.paste()` | Clipboard. |
| `atelier.icon(name)` | One of the app's icons as SVG. |
| `atelier.every(ms, fn)` | Repeats a function while the tool is open. |
| `atelier.onClose(fn)` | Called when you leave the tool, to stop anything you left running. |
| `await atelier.invoke(command, args)` | The app's internal commands. They can change between versions. |

## Styling

Use the app's classes so your tool matches every theme:

- Buttons: `ui-btn`, `ui-btn pri` (primary), `ui-btn sm`, `ui-btn dng` (danger).
- Icon-only button: `ui-ib`.
- Fields: `ui-inp`.
- Switch: `ui-sw` with the `aria-checked` attribute.

And the color variables: `--bg-base`, `--bg-surface`, `--border`, `--text-primary`, `--text-secondary`, `--accent`, `--success`, `--error`, `--radius`, `--font`, `--font-mono`.

Give your own classes a prefix (for example `conv-`) so they don't collide with the app's.

## JavaScript libraries

The `.js` files in `extras/librerias` load in alphabetical order before `ui.js`, and whatever they declare is available there. Use it to split your code or to paste a ready-made library (the single-file build, without `import`).

## Scripts

Scripts in `extras/scripts` do what the screen can't: use other programs, process files, talk to the system.

```js
const r = await atelier.run("convert.py", [path, "80"], { timeout: 300 });
if (r.code === 0) atelier.notify(r.stdout);
else root.textContent = r.stderr;
```

- The result is `{ code, stdout, stderr }`. `code` is 0 when everything went well.
- `options.input` is text the script receives on standard input, handy for big payloads such as JSON.
- `options.timeout` is the maximum time in seconds (60 by default, up to 3600).
- The script starts in the tool's folder.
- The environment variables `ATELIER_TOOL_DIR` and `ATELIER_SHARED_DIR` point to the folders.

The program that runs a script depends on its extension, and it has to be installed on your computer:

| Extension | Runs with |
| --- | --- |
| `.py` | Python (the one in `extras/.venv` if it exists) |
| `.js`, `.mjs` | Node |
| `.sh` | Bash |
| `.ps1` | PowerShell |
| `.bat`, `.exe` and other executables | launched as they are (on Linux and macOS they need the execute permission) |

## Dependencies

- **Python:** list the packages in `extras/requirements.txt`, one per line, and press **Install dependencies**. Atelier creates an isolated environment in `extras/.venv`.
- **Anything else:** write `extras/instalar.sh` (or `instalar.ps1`, `instalar.py`, `instalar.js`, `instalar.bat`). The same button runs it inside the `extras` folder. With Node, for example, you can put `npm install` there.

A tool meant for Windows and Linux can ship two scripts and pick one depending on the system.

## Sharing code between tools

The `_compartido` folder, next to your tools, works the same way:

```
_compartido/
  librerias/     loaded in all your tools
  scripts/       any tool can run them
```

If a script exists in the tool and also in `_compartido`, the tool's own wins. Python scripts can import modules from `_compartido/scripts`.

## Sharing and importing

To share a tool, send its folder (you can leave out `data.json` and `extras/.venv`). Whoever receives it adds it with **Import folder**.

## Safety

A custom tool can read and change your files and run programs, just like any application you install. Only import tools from people you trust, and read their scripts before using them.

## When something fails

- An error in `ui.js` is shown on the tool's screen with the details.
- "python3 not found" (or node, bash...) means that program is missing on your computer.
- If a script doesn't answer, check `r.stderr` and the time limit.
