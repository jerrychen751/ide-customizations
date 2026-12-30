# IDE Customizations

Editor features for VS Code, Antigravity IDE, and Cursor (desktop Electron builds), packaged in one extension. Each feature lives in `src/features` and has a setting that turns it on or off right away. If one fails to start, the others still run, and errors appear in the "IDE Customizations" output channel.

## Features

- `markdown-editing`: shows Markdown as it reads while you edit it, in the normal text editor.
    - Headings, bold, italic, links, lists, checkboxes, quotes, formulas and code blocks look the way they read. Symbols such as `**`, `#`, `$` and `` ``` `` show only in the part the cursor is in. After a mouse click they show a moment later, so that the text does not move under the mouse during the click. While text is selected with the mouse, they stay as they are.
    - Code blocks get the colors of the active theme (including High Contrast themes and `workbench.colorCustomizations`) in every language [Shiki](https://shiki.style) knows, plus CUDA and common extra fence names. Sequential line numbers pasted at the start of each line are ignored when highlighting and kept in the plain text color.
    - Formulas are drawn by [MathJax](https://www.mathjax.org), which Obsidian uses too. A formula with an error stays as source.
    - Tables have lines and aligned columns instead of pipes, and long text wraps inside its column. A table stays drawn while you edit it: the cursor and the selection show inside the cell, and only the text next to the cursor shows symbols such as `**`. When the symbols need more room, the column gets wider or the row a line taller. A table whose text does not fit in the window is drawn wider than the window, and the editor scrolls sideways.
    - In a table the keys work by cell. Arrow keys, Home, and End move through the text of the cells. Tab goes to the next cell and Enter to the cell below, and both add a row at the end of the table. Backspace and Delete stop at the edge of a cell. Shift+Enter adds a line break (`<br>`), which shows as a small ↵, and Cmd+Enter (Ctrl+Enter on Windows/Linux) adds a row below. The keys that move, copy and delete lines in VS Code do the same with rows. Cells copied from a table or spreadsheet paste into the cells from the cursor on, with new rows and columns where the table ends. Whole rows, selected by their line numbers or from the first cell to the last, leave the table when cut, and go in above the row with the cursor when pasted. "Insert Table" in the right-click menu and command palette puts an empty table at the cursor, or below the paragraph or list that the cursor is in. While the mouse is over a table, a narrow strip with a + shows along its right edge and below it: clicking the first adds a column, and the second adds a row. To remove a column, run "Edit Table as Raw Markdown" from the right-click menu, which shows the table as source until the cursor leaves it. A table typed by hand, and a row typed below a table, stay as source until then too.
    - Tab right after the `- ` of a bullet moves the bullet one level in, as if the cursor were in front of the dash. The same goes for `* ` and `+ `. Elsewhere in a list, Tab does what it does in VS Code.
    - An image on a line of its own shows inline at full size right below the line, fitted to the editor width without upscaling past its natural size. Putting the cursor on the line reveals its Markdown source directly above the image without shifting the layout. An image inside a sentence shows as its description with a picture on hover. Remote `https://` images are controlled by `ideCustomizations.markdownEditing.remoteImages` (default `trustedWorkspaces`), are always disabled in Restricted Mode (untrusted workspaces), and block private/loopback network targets.
    - Common HTML in Markdown renders inline as well: `<img>` tags (honoring `width`, `height`, and percentage widths), `<a href="...">` links (including relative paths, `#` anchors, and linked badges), alignment containers (`<p align="center">`, `<div align="center">`, `<center>`, `align="right"`, `style="text-align: ..."`), headings (`<h1>`–`<h6>`), inline formatting (`<b>`/`<strong>`, `<i>`/`<em>`, `<u>`/`<ins>`, `<s>`/`<del>`, `<code>`, `<mark>`, `<sub>`, `<sup>`, `<kbd>`), `<picture>`/`<figure>`/`<details>`/`<summary>`, `<hr>`, and `<br>`. Comments, unclosed tags, and raw HTML blocks such as `<pre>`, `<script>`, `<style>`, `<svg>`, and `<table>` stay as source.
    - Frontmatter is dimmed and diffs stay as they are written.
    - Headings do not collect at the top of the editor while scrolling, and the first line has a little room above it. Both are `[markdown]` defaults, so they can be overridden via `editor.stickyScroll.enabled` or `editor.padding.top` under `[markdown]` in user settings.
    - Settings: `ideCustomizations.markdownEditing.enabled`, `ideCustomizations.markdownEditing.remoteImages` (`off` | `trustedWorkspaces` | `always`), `ideCustomizations.markdownEditing.autoCloseAngleBrackets` (default `true`), `ideCustomizations.markdownEditing.imageMaxHeight` (default `600`, `0` for unlimited), `ideCustomizations.markdownEditing.imageMaxWidth` (default `0`, fit editor width)
- `markdown-code-intel`: checks CUDA, C++, C, Python, TypeScript, and JavaScript code blocks of a Markdown file, and explains the names in them. It only shows diagnostics, hovers, and definitions and never edits the text.
    - Hovering over a name shows its signature, types and documentation, and the header or module that it comes from. Go to Definition opens that place.
    - Errors get a red underline, and warnings and unused code a yellow one. A name that the language does not know, such as a typo, also gets a dotted red frame, and its hover often suggests the right name.
    - Blocks may be in a quote or a list, and pasted line numbers do not count as code. Code outside of a function is checked as if it were inside of one, and C, C++ and CUDA blocks without an `#include` get standard headers guarded with `__has_include`.
    - The Python blocks of a file are read as one program from top to bottom. Every other block stands alone.
    - Requires a language server per group of languages:
        - CUDA, C++, C: `clangd` (macOS: `brew install llvm`; Linux: `apt install clangd` / `dnf install clang-tools-extra` / `pacman -S clang`; Windows: `winget install LLVM.LLVM`).
        - Python: `basedpyright` (`uv tool install basedpyright` or `pipx install basedpyright`).
        - TypeScript / JavaScript: uses the `tsserver.js` bundled with the editor (or TypeScript up to version 6).
        - A missing server triggers a one-time notice and is logged to the "IDE Customizations" output channel while the other languages continue working. Servers start lazily and stop after five minutes of inactivity.
    - CUDA blocks need a clangd config file (`~/Library/Preferences/clangd/config.yaml` on macOS, `~/.config/clangd/config.yaml` on Linux, `%LocalAppData%\clangd\config.yaml` on Windows) with the flags for `.cu` files and the path of the CUDA headers.
    - Settings: `ideCustomizations.markdownCodeIntel.enabled`, `.joinPythonBlocks`, `.idleMinutes`, `.clangdPath`, `.basedpyrightPath` and `.tsserverPath`
- `diff-safe-auto-save` (opt-in, disabled by default): saves the file or notebook in front after `files.autoSaveDelay` without format-on-save, skipping files while an Antigravity inline diff is under review in them. It does nothing unless `files.autoSave` is `off`.
    - Setting: `ideCustomizations.diffSafeAutoSave.enabled` (default `false`)

## Limits of markdown-code-intel

- Works in trusted folders and on local files only, because clangd reads settings files next to a note and in parent folders, and basedpyright runs the project's Python to find its packages. For a note outside the opened folder, surrounding files do not count.
- Python comes from the Python extension. Without it, the nearest `.venv` inside the opened folder counts, and then `python3` (`python` on Windows).
- A block that uses names from an earlier block in a language other than Python shows them as unknown.
- Oversized code blocks (> 100 KB or > 2,000 lines, or > 200 KB joined Python) are skipped to keep the editor responsive.
- In Python, blocks below an unclosed bracket get no findings, since they count as part of it.
- When a later Python block defines a class or function again, some mistakes in earlier blocks that use it are not reported. When one Python block has a variable or import with the name of a function or class in another, only syntax errors and unknown names/modules are reported on a line with that name.
- In JavaScript, an unknown property of `window`, or of a DOM element, event or error whose exact kind TypeScript does not know, is reported only when TypeScript suggests another spelling.
- JavaScript converts basic types, a variable may change its type, and an object may lack a property that a function reads, so none of these is reported unless a JSDoc comment in the block states the types.
- In every language except Python, outermost variables, functions and types of an excerpt are not reported as unused, since omitted code may use them. Unused imports are reported. A C, C++ or CUDA block with a `main` function counts as a whole program.
- In TypeScript, a member that only some types of a union have is not reported when the block contains `: true` or `: false`, since only strict mode narrows by boolean discriminants.
- Every TypeScript block counts as a module, so an interface with the name of a built-in type, such as `Window`, adds members to that type only inside `declare global`.
- Members of a TypeScript or JavaScript class that stand outside of their class are reported as errors.

## Limits of markdown-editing

`markdown-editing` targets desktop Electron builds of VS Code, Antigravity IDE, and Cursor (not VS Code Web) and relies on editor CSS decorations and inline comment zones.

- VS Code counts hidden symbols when wrapping a line, so a row with a long hidden address or formula wraps early.
- Every line keeps the same height. Headings go up to twice the text size. A tall formula uses blank lines around it or shrinks to fit.
- Full-size images on their own line use inline comment zones. If `comments.visible` is `false` or comments are set to floating style, they fall back to inline decorations that borrow blank lines around them and show a full preview on hover.
- A heading that would not fit on one line of the window gets a smaller size, down to the size of normal text.
- A table is as tall as the lines its source takes, and its rows share that height. If the text needs more room than that, the table gets wider than the window and the editor scrolls sideways. A table shows as source while part of it is folded, or when it exceeds safety limits (> 200 rows, > 30 columns, or > 50 KB). Very large documents (> 500 KB or > 10,000 lines) fall back to raw Markdown.
- A table is drawn as an SVG overlay, so search matches are not highlighted inside it, and a link in it gets no underline while Cmd/Ctrl is held. Cmd+click (Ctrl+click on Windows/Linux) opens the link all the same.
- In a table, Up and Down move by row, and Home and End go to the ends of the cell, including wrapped cells.
- The + strips that add a column or row to a table show only while word wrap is on, and not for a table with a row that ends without a pipe. The strip below a table needs a blank line there.
- Clicking a table row that is partly scrolled out of view can scroll the row into view first; the next click lands on the character.

## Building & Installing

Requires Node.js >= 22.18 (for native TypeScript test execution).

```bash
npm install
npm run install:ides
```

`npm run install:ides` checks types, runs unit tests, builds `ide-customizations.vsix`, and installs it into every detected editor CLI (`code`, `code-insiders`, `antigravity-ide`, `cursor`, `codium`) on macOS, Linux, and Windows. Reload editor windows afterwards.

To build the `.vsix` without installing:

```bash
npm run package
```

Then install manually via `code --install-extension ide-customizations.vsix --force` (or the "Install from VSIX..." command).

`test/diff-safe-auto-save.js` and `test/markdown-code-intel.js` run inside a separate window of the editor (commands are at the top of each file).

```bash
npm run test:lsp
```

`test:lsp` compares code blocks against real files in the real language servers and verifies clean process teardown.

## Adding a feature

1. Create `src/features/<name>/index.ts` with an `activate` function that returns a disposable.
2. Add it to the list in `src/extension.ts` and to the entry points in `esbuild.mjs`.
3. Add its `enabled` setting to `package.json`.
