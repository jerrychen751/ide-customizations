# IDE Customizations

My own editor features for VS Code, Antigravity IDE and Cursor, in one extension. Each feature has a folder in `src/features` and a setting that turns it on or off right away. If one fails to start, the others still run, and the error is in the "IDE Customizations" output channel.

## Features

- `diff-safe-auto-save`: saves the file or notebook in front after `files.autoSaveDelay`, except while an Antigravity inline diff is under review in it. It does nothing unless `files.autoSave` is `off`.
    - Setting: `ideCustomizations.diffSafeAutoSave.enabled`
- `markdown-editing`: shows Markdown as it reads while you edit it, in the normal text editor.
    - Headings, bold, italic, links, lists, checkboxes, quotes, formulas and code blocks look the way they read. Symbols such as `**`, `#`, `$` and `` ``` `` show only in the part the cursor is in.
    - Code blocks get the colors of the active theme in every language [Shiki](https://shiki.style) knows.
    - Formulas are drawn by [MathJax](https://www.mathjax.org), which Obsidian uses too. A formula with an error stays as source.
    - Tables have lines and aligned columns instead of pipes, and long text wraps inside its column. The row the cursor is in shows its source.
    - An image on a line of its own shows as a small picture, and at a readable size when the mouse is over it. An image inside a sentence shows as its description, with the same picture on hover. An image with an `https` address is fetched when its part of the file is drawn.
    - Frontmatter is dimmed, and diffs stay as they are written.
    - Headings do not collect at the top of the editor while scrolling, and the first line has a little room above it. Both are defaults for Markdown files, so they also apply while this feature is off. To change them, set `editor.stickyScroll.enabled` or `editor.padding.top` under `[markdown]` in the user settings.
    - Setting: `ideCustomizations.markdownEditing.enabled`

## Limits of markdown-editing

An extension can restyle the text of a line, but it cannot change where a line wraps or how tall it is.

- VS Code counts hidden symbols when it wraps a line, so a row with a long hidden address or formula ends early.
- Every line keeps the same height. Headings go up to twice the text size, which is as large as they can be without touching the lines around them. A tall formula uses the blank lines around it or shrinks to fit.
- A picture is at most three lines high, and only with a blank line above and below it. Without them it is one line high, and two pictures share the blank line between them.
- A heading that would not fit in 100 columns gets a smaller size.
- A table row is as tall as the lines its source takes. When the text needs more room than that, the whole table gets smaller letters, down to 80% of the text size. If that is still not enough, its rows show as running text without columns.
- A table is drawn as a picture, so a link in it opens only from the row's source, after a click on the row.
- The colors of tables and code come from the theme's own file, so `workbench.colorCustomizations` and `editor.tokenColorCustomizations` do not change them.

## Building

```bash
npm install
```

```bash
npm run install:ides
```

The second command checks the types, runs the tests, builds `ide-customizations.vsix` and installs it in each of the three editors that is present. It looks for them in `/Applications`, so it works on macOS only. Reload their windows afterwards.

`test/diff-safe-auto-save.js` runs inside a separate VS Code window. The command is at the top of the file.

## Adding a feature

1. Create `src/features/<name>/index.ts` with an `activate` function that returns a disposable.
2. Add it to the list in `src/extension.ts` and to the entry points in `esbuild.mjs`.
3. Add its `enabled` setting to `package.json`.
