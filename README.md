# IDE Customizations

My own editor features for VS Code, Antigravity IDE and Cursor, in one extension. Each feature has a folder in `src/features` and a setting that turns it on or off right away. If one fails to start, the others still run, and the error is in the "IDE Customizations" output channel.

## Features

- `diff-safe-auto-save`: saves the file or notebook in front after `files.autoSaveDelay`, except while an Antigravity inline diff is under review in it. It does nothing unless `files.autoSave` is `off`.
    - Setting: `ideCustomizations.diffSafeAutoSave.enabled`
- `markdown-editing`: shows Markdown as it reads while you edit it, in the normal text editor.
    - Headings, bold, italic, links, lists, checkboxes, quotes, formulas and code blocks look the way they read. Symbols such as `**`, `#`, `$` and `` ``` `` show only in the part the cursor is in. After a mouse click they show a moment later, so that the text does not move under the mouse during the click. While text is selected with the mouse, they stay as they are.
    - Code blocks get the colors of the active theme in every language [Shiki](https://shiki.style) knows, plus CUDA and common extra fence names. Sequential line numbers pasted at the start of each line are ignored when highlighting and kept in the plain text color.
    - Formulas are drawn by [MathJax](https://www.mathjax.org), which Obsidian uses too. A formula with an error stays as source.
    - Tables have lines and aligned columns instead of pipes, and long text wraps inside its column. A table stays drawn while you edit it: the cursor and the selection show inside the cell, and only the text next to the cursor shows symbols such as `**`. When the symbols need more room, the column gets wider or the row a line taller. A table whose text does not fit in the window is drawn wider than the window, and the editor scrolls sideways.
    - In a table the keys work by cell. The arrow keys, Home and End move through the text of the cells. Tab goes to the next cell and Enter to the cell below, and both add a row at the end of the table. Backspace and Delete stop at the edge of a cell. Shift+Enter adds a line break (`<br>`), which shows as a small ↵, and Cmd+Enter adds a row below. The keys that move, copy and delete lines in VS Code do the same with rows. Cells that you copy from a table or a spreadsheet paste into the cells from the cursor on, with new rows and columns where the table ends. Whole rows, selected by their line numbers or from the first cell to the last, leave the table when you cut them, and go in above the row with the cursor when you paste them. "Insert Table" in the right-click menu and in the command palette puts an empty table at the cursor, or below the paragraph or the list that the cursor is in. While the mouse is over a table, a narrow strip with a + shows along its right edge and below it: a click on the first adds a column, and on the second a row. To remove a column, run "Edit Table as Raw Markdown" from the right-click menu, which shows the table as source until the cursor leaves it. A table that you type by hand, and a row that you type below a table, stay as source until then too.
    - Tab right after the `- ` of a bullet moves the bullet one level in, as if the cursor were in front of the dash. The same goes for `* ` and `+ `. Elsewhere in a list, Tab does what it does in VS Code.
    - An image on a line of its own shows inline at full size right below the line, fitted to the editor width without upscaling past its natural size. Putting the cursor on the line reveals its Markdown source directly above the image without shifting the layout. An image inside a sentence shows as its description with a picture on hover. An image with an `https` address is fetched when its part of the file is drawn, and shows as source until it has arrived.
    - Frontmatter is dimmed, diffs stay as they are written, and `<` does not auto-close with `>` in Markdown (while `{`, `[`, and `(` still do).
    - Headings do not collect at the top of the editor while scrolling, and the first line has a little room above it. Both are defaults for Markdown files, so they also apply while this feature is off. To change them, set `editor.stickyScroll.enabled` or `editor.padding.top` under `[markdown]` in the user settings.
    - Settings: `ideCustomizations.markdownEditing.enabled`, `ideCustomizations.markdownEditing.imageMaxHeight` (default `600`, `0` for unlimited), `ideCustomizations.markdownEditing.imageMaxWidth` (default `0`, fit editor width)
- `markdown-code-intel`: checks the CUDA, C++, C, Python, TypeScript and JavaScript code blocks of a Markdown file, and explains the names in them. It only shows things and never changes the text.
    - Hovering over a name shows its signature, types and documentation, and the header or module that it comes from. Go to Definition opens that place.
    - Errors get a red underline, and warnings and unused code a yellow one. A name that the language does not know, such as a typo, also gets a dotted red frame, and its hover often suggests the right name.
    - Blocks may be in a quote or a list, and pasted line numbers do not count as code. Code outside of a function is checked as if it were inside of one, and C, C++ and CUDA blocks without an `#include` get the standard headers.
    - The Python blocks of a file are read as one program from top to bottom. Every other block stands alone.
    - It needs a language server for each group of languages: clangd for CUDA, C++ and C (`brew install llvm`), basedpyright for Python (`uv tool install basedpyright`), and for TypeScript and JavaScript the one that comes with the editor. A missing one is named in the "IDE Customizations" output channel, and the other languages still work. A server starts with the first block that needs it and stops after five minutes without use.
    - CUDA blocks need a clangd settings file (`~/Library/Preferences/clangd/config.yaml`) with the flags for `.cu` files and the path of the CUDA headers.
    - Settings: `ideCustomizations.markdownCodeIntel.enabled`, `.joinPythonBlocks`, `.idleMinutes`, `.clangdPath`, `.basedpyrightPath` and `.tsserverPath`

## Limits of markdown-code-intel

- It works in trusted folders and on files on this computer only, because clangd reads the settings files next to a note and in every folder above it, and basedpyright runs the project's Python to find its packages. For a note from outside the opened folder, the files around it do not count.
- Python comes from the Python extension. Without it, the nearest `.venv` inside the opened folder counts, and then `python3`.
- A block that uses names from an earlier block in another language than Python shows them as unknown.
- In Python, the blocks below a bracket that is never closed get no findings, since they count as a part of it.
- When a later Python block defines a class or a function again, some mistakes in earlier blocks that use it are not reported. When one Python block has a variable or an import with the name of a function or class in another, only errors of syntax and unknown names and modules are reported on a line with that name.
- In JavaScript, an unknown property of the window, or of a page element, event or error whose exact kind TypeScript does not know, is reported only when TypeScript suggests another spelling, since the code may be right.
- JavaScript converts basic types, a variable may change its type, and an object may lack a property that a function reads, so none of these is reported unless a comment in the block states the types.
- In every language but Python, the outermost variables, functions and types of an excerpt are not reported as unused, since the part that is not shown may use them. Unused imports are. A block of C, C++ or CUDA with a `main` function counts as a whole program.
- In TypeScript, a member that only some types of a union have is not reported when the block contains `: true` or `: false`, since only strict mode tells types apart by such a property.
- Every block of TypeScript counts as a module, so an interface with the name of a built-in type, such as `Window`, adds members to that type only inside of `declare global`.
- Members of a TypeScript or JavaScript class that stand outside of their class are reported as errors.

## Limits of markdown-editing

An extension can restyle the text of a line, but it cannot change where a line wraps or how tall it is.

- VS Code counts hidden symbols when it wraps a line, so a row with a long hidden address or formula ends early.
- Every line keeps the same height. Headings go up to twice the text size, which is as large as they can be without touching the lines around them. A tall formula uses the blank lines around it or shrinks to fit.
- Full-size images on their own line use inline comment zones. If `comments.visible` is `false` or comments are set to floating style, they fall back to inline decorations that borrow blank lines around them and show a full preview on hover.
- A heading that would not fit on one line of the window gets a smaller size, down to the size of the text.
- A table is as tall as the lines its source takes, and its rows share that height. If the text needs more room than that, the table gets wider than the window instead of taller. The whole editor scrolls sideways then, with the paragraphs. A table shows as source while a part of it is folded.
- A table is drawn as a picture, so the matches of a search are not marked in it, and a link in it gets no underline while Cmd is held. A Cmd+click opens the link all the same.
- In a table, Up and Down move by row, and Home and End go to the ends of the cell, also where the text of a cell takes several lines.
- The strips that add a column or a row to a table show only while word wrap is on, and not for a table with a row that ends without a pipe. The strip below a table needs a blank line there.
- A click on a table row that is partly scrolled out of view can scroll the row into view first. The next click lands on the character.
- The colors of tables and code come from the theme's own file, so `workbench.colorCustomizations` and `editor.tokenColorCustomizations` do not change them.

## Building

```bash
npm install
```

```bash
npm run install:ides
```

The second command checks the types, runs the tests, builds `ide-customizations.vsix` and installs it in each of the three editors that is present. It looks for them in `/Applications`, so it works on macOS only. Reload their windows afterwards.

`test/diff-safe-auto-save.js` and `test/markdown-code-intel.js` run inside a separate window of the editor. The command is at the top of each file.

```bash
npm run test:lsp
```

This compares code blocks with real files in the real language servers, and checks that none of them stays behind. It needs clangd with settings for CUDA, basedpyright, Node.js, and VS Code or Antigravity IDE.

## Adding a feature

1. Create `src/features/<name>/index.ts` with an `activate` function that returns a disposable.
2. Add it to the list in `src/extension.ts` and to the entry points in `esbuild.mjs`.
3. Add its `enabled` setting to `package.json`.
