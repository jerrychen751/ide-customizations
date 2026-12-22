// Run in a throwaway window of VS Code or Antigravity IDE, never in the everyday profile, after "node esbuild.mjs":
//   open -g -W -n -a "Visual Studio Code" --args --user-data-dir=<empty dir> --extensions-dir=<empty dir> --extensionDevelopmentPath=<this repository> --extensionTestsPath=<this file> --disable-workspace-trust --skip-welcome <empty folder> < /dev/null
// Needs clangd, basedpyright and a CUDA SDK. The outcome goes to test-result.json in the opened folder, with the process ids of the language servers, all of which have to be gone once the window is.
const assert = require('assert');
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vscode = require('vscode');

const { Error: ERROR, Warning: WARNING } = vscode.DiagnosticSeverity;

const TYPOS = `# Typos

\`\`\`cuda
__global__ void scale(float* values) {
  values[threadIdx.x] = blockIdy.x;
}
\`\`\`

> \`\`\`cpp
> std::vectr<int> sizes;
> int count = std::string("x");
> \`\`\`

- \`\`\`c
  prinf("%d\\n", 1);
  printf("%d\\n", "text");
  \`\`\`

\`\`\`python
import os
undefined_name(1)
\`\`\`

\`\`\`ts
const total: number = "three";
\`\`\`

\`\`\`js
console.logg("x");
\`\`\`
`;

const VALID = `# Correct code

| Name | Meaning |
| --- | --- |
| \`n\` | $n^2$ |

\`\`\`cuda
int* d;
cudaMalloc(&d, 4);
\`\`\`

\`\`\`cuda
int i = blockIdx.x;
\`\`\`

\`\`\`cpp
std::vector<int> v;
v.push_back(1);
\`\`\`

\`\`\`c
printf("x");
\`\`\`

\`\`\`python
import math
root = math.sqrt(2.0)
\`\`\`

\`\`\`ts
const twice = (n: number) => n * 2;
twice(2);
\`\`\`

\`\`\`js
[1].map((n) => String(n));
\`\`\`
`;

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(isDone, what, timeoutMilliseconds = 30000) {
    const deadline = Date.now() + timeoutMilliseconds;
    while (!(await isDone())) {
        assert(Date.now() < deadline, `timed out after ${timeoutMilliseconds} ms waiting for ${what}`);
        await sleep(50);
    }
}

// The language servers are started by the extension host, which is also the process of this script.
function listServers() {
    try {
        return execFileSync('pgrep', ['-lf', '-P', String(process.pid), 'clangd|basedpyright|tsserver'], { encoding: 'utf8' }).trim().split('\n').map((line) => Number(line.split(' ')[0]));
    } catch {
        return [];
    }
}

// No API tells which decorations an editor has, so the editors that the feature gets write down what it sets.
const decorations = new Map();
const readEditors = Object.getOwnPropertyDescriptor(vscode.window, 'visibleTextEditors').get;
Object.defineProperty(vscode.window, 'visibleTextEditors', {
    configurable: true,
    get: () => {
        const editors = readEditors.call(vscode.window);
        if (!new Error().stack.includes('markdown-code-intel/index.js')) return editors;
        return editors.map((editor) => new Proxy({}, {
            get: (_target, key) => (key === 'setDecorations' ? (type, ranges) => {
                decorations.set(path.basename(editor.document.uri.fsPath), ranges);
                editor.setDecorations(type, ranges);
            } : editor[key]),
        }));
    },
});

async function runChecks(folder, results) {
    const servers = new Set();
    const check = async (name, body) => {
        try {
            await body();
            results.push({ name, ok: true });
        } catch (error) {
            results.push({ name, ok: false, error: String(error.stack ?? error) });
        }
        listServers().forEach((pid) => servers.add(pid));
        fs.writeFileSync(path.join(folder, 'test-result.json'), JSON.stringify({ done: false, results, servers: [...servers] }, null, 2));
    };
    const setSetting = (key, value, target = vscode.ConfigurationTarget.Workspace) => vscode.workspace.getConfiguration('ideCustomizations.markdownCodeIntel').update(key, value, target);
    const openNote = async (name, content) => {
        const file = path.join(folder, name);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, content);
        const document = await vscode.workspace.openTextDocument(file);
        return vscode.window.showTextDocument(document, { preview: false });
    };
    const read = ({ document }) => vscode.languages.getDiagnostics(document.uri).filter(({ source }) => source === 'code block')
        .sort((a, b) => a.range.start.compareTo(b.range.start)).map(({ range, severity, message }) => ({ text: document.getText(range), line: range.start.line, severity, message }));
    const readMarked = ({ document }) => (decorations.get(path.basename(document.uri.fsPath)) ?? []).map((range) => document.getText(range));
    const findPlace = ({ document }, text) => {
        const at = document.getText().indexOf(text);
        assert(at >= 0, `${text} is in the note`);
        return document.positionAt(at + 1);
    };
    const readHover = async (editor, text) => (await vscode.commands.executeCommand('vscode.executeHoverProvider', editor.document.uri, findPlace(editor, text)))
        .flatMap(({ contents }) => contents.map((content) => content.value ?? content)).join('\n');
    const replace = (editor, from, to) => {
        const at = editor.document.getText().indexOf(from);
        assert(at >= 0, `${from} is in the note`);
        return editor.edit((builder) => builder.replace(new vscode.Range(editor.document.positionAt(at), editor.document.positionAt(at + from.length)), to));
    };

    await check('starts no server for prose and for other languages', async () => {
        const editor = await openNote('prose.md', '# Title\n\nText with `code`.\n\n```bash\nls\n```\n\n```json\n{}\n```\n\n```output\nx = 1\n```\n');
        await sleep(3000);
        await readHover(editor, 'code');
        assert.deepStrictEqual(listServers(), []);
        assert.deepStrictEqual(read(editor), []);
    });

    await check('marks errors, warnings and unknown names in all six languages', async () => {
        const editor = await openNote('typos.md', TYPOS);
        await waitFor(() => read(editor).length === 9, 'nine findings');
        const found = read(editor);
        assert.deepStrictEqual(found.map(({ text, line, severity }) => [text, line, severity]), [
            ['blockIdy', 4, ERROR],
            ['vectr', 9, ERROR],
            ['count', 10, ERROR],
            ['prinf', 14, ERROR],
            ['"text"', 15, WARNING],
            ['os', 19, WARNING],
            ['undefined_name', 20, ERROR],
            ['total', 24, ERROR],
            ['logg', 28, ERROR],
        ]);
        for (const [i, suggestion] of [[0, 'blockIdx'], [1, 'vector'], [3, 'printf'], [8, 'log']]) assert.match(found[i].message, new RegExp(`did you mean '${suggestion}'`, 'i'));
        assert.deepStrictEqual(readMarked(editor), ['blockIdy', 'vectr', 'prinf', 'undefined_name', 'logg']);
        assert.strictEqual(listServers().length, 3);
    });

    await check('shows types, documentation and origins on hover, with the same servers', async () => {
        const before = listServers();
        const picture = await openNote('picture.md', '```js\n/** ![a](https://example.invalid/) <code><img/src=b></code> */\nconst size = 1;\n```\n');
        assert.match(await readHover(picture, 'size'), /\\!a \\<code\\>\\<img/, 'a comment cannot load a picture');
        const editor = await openNote('valid.md', VALID);
        await waitFor(async () => /provided by/.test(await readHover(editor, 'sqrt')), 'the first hover');
        for (const [text, pattern] of [
            ['cudaMalloc', /cudaError_t[\s\S]*size_t[\s\S]*cuda_runtime/],
            ['blockIdx', /__cuda_builtin_blockIdx_t/],
            ['push_back', /void push_back\(/],
            ['printf', /int printf\(const char \*/],
            ['sqrt', /-> float[\s\S]*square root[\s\S]*provided by ` math `/],
            ['twice', /const twice: \(n: number\) => number/],
            ['map(', /map<string>\([\s\S]*lib\.es5\.d\.ts/],
        ]) assert.match(await readHover(editor, text), pattern, text);
        assert.strictEqual(await readHover(editor, 'Correct code'), '');
        await sleep(1500);
        assert.deepStrictEqual(read(editor), [], 'correct code has no findings');
        assert.deepStrictEqual(readMarked(editor), []);
        assert.deepStrictEqual(listServers(), before);
    });

    await check('goes to definitions in the note and in headers', async () => {
        const editor = vscode.window.activeTextEditor;
        const find = (text) => vscode.commands.executeCommand('vscode.executeDefinitionProvider', editor.document.uri, findPlace(editor, text));
        const [inNote] = await find('twice(2)');
        assert.strictEqual(inNote.uri.toString(), editor.document.uri.toString());
        assert.strictEqual(editor.document.getText(inNote.range), 'twice');
        const [inHeader] = await find('cudaMalloc');
        assert.match(inHeader.uri.fsPath, /cuda_runtime(_api)?\.h$/);
        const callback = await openNote('callback.md', '```ts\n[1].map((x) => {\n  return x * 2;\n});\n```\n');
        const [inCallback] = await vscode.commands.executeCommand('vscode.executeDefinitionProvider', callback.document.uri, findPlace(callback, 'return'));
        assert.deepStrictEqual([inCallback.range.start.line, inCallback.range.isEmpty], [1, true], 'only the place of a definition with several lines');
    });

    await check('follows edits, and clears a finding once its cause is gone', async () => {
        const editor = await openNote('edits.md', '# Edits\n\n```cuda\nint i = threadIdz.x;\n```\n');
        await waitFor(() => read(editor).length === 1, 'the finding');
        await editor.edit((builder) => builder.insert(new vscode.Position(0, 0), 'New first line\n'));
        await waitFor(() => read(editor)[0]?.line === 4, 'the finding on its new line');
        assert.deepStrictEqual(readMarked(editor), ['threadIdz']);
        await replace(editor, 'threadIdz', 'threadIdx');
        await waitFor(() => read(editor).length === 0, 'the finding to go');
        await waitFor(() => readMarked(editor).length === 0, 'the mark to go');
        await replace(editor, 'threadIdx', 'threadIdz');
        await waitFor(() => readMarked(editor)[0] === 'threadIdz', 'the mark to come back');
        await replace(editor, '```cuda', '```text');
        await waitFor(() => read(editor).length === 0, 'the findings of a block that is no longer code');
        await vscode.commands.executeCommand('workbench.action.files.save');
        await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
    });

    await check('uses the Python and the settings files of the opened folder, and none next to a note from elsewhere', async () => {
        const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'code-intel-'));
        try {
            // In a folder of its own, because the servers remember what was in a folder that they know.
            const opened = path.join(folder, 'local');
            for (const [root, note] of [[opened, 'notes/local.md'], [elsewhere, 'elsewhere.md']]) {
                fs.mkdirSync(path.join(root, '.venv/bin'), { recursive: true });
                fs.writeFileSync(path.join(root, '.venv/bin/python'), `#!/bin/sh\ntouch "${root}/was-run"\nexec python3 "$@"\n`, { mode: 0o755 });
                fs.writeFileSync(path.join(root, '.clangd'), 'CompileFlags:\n  Add: [-DLOCAL_NAME=1]\n');
                const editor = await openNote(path.relative(folder, path.join(root, note)), '```python\nundefined_name\n```\n\n```cpp\nint value = LOCAL_NAME;\nint other = undefined_name;\n```\n');
                await waitFor(() => new Set(read(editor).map(({ line }) => line > 3)).size === 2, 'the findings in both blocks');
                assert.strictEqual(read(editor).some(({ text }) => text === 'LOCAL_NAME'), root === elsewhere);
                listServers().forEach((pid) => servers.add(pid));
                await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
            }
            assert(fs.existsSync(path.join(opened, 'was-run')));
            assert(!fs.existsSync(path.join(elsewhere, 'was-run')));
        } finally {
            fs.rmSync(elsewhere, { recursive: true });
        }
    });

    await check('runs the interpreter that the Python extension names, also after a change', async () => {
        const changes = new vscode.EventEmitter();
        let active = 'first';
        const environments = {
            getActiveEnvironmentPath: () => ({ id: active, path: active }),
            resolveEnvironment: async ({ id }) => ({ executable: { uri: vscode.Uri.file(path.join(folder, id)) } }),
            onDidChangeActiveEnvironmentPath: changes.event,
        };
        const { getExtension } = vscode.extensions;
        vscode.extensions.getExtension = (id) => (id === 'ms-python.python' ? { activate: async () => ({ environments }) } : getExtension(id));
        try {
            for (const name of ['first', 'second']) fs.writeFileSync(path.join(folder, name), `#!/bin/sh\ntouch "${folder}/${name}-was-run"\nexec python3 "$@"\n`, { mode: 0o755 });
            await openNote('extension/python.md', '```python\nundefined_name\n```\n');
            await waitFor(() => fs.existsSync(path.join(folder, 'first-was-run')), 'the first interpreter');
            assert(!fs.existsSync(path.join(folder, 'second-was-run')));
            active = 'second';
            changes.fire(undefined);
            await waitFor(() => fs.existsSync(path.join(folder, 'second-was-run')), 'the second interpreter');
            listServers().forEach((pid) => servers.add(pid));
        } finally {
            vscode.extensions.getExtension = getExtension;
        }
    });

    await check('follows its settings', async () => {
        const editor = await openNote('settings.md', '```python\nearlier = 1\n```\n\n```python\nprint(earlier, undefined_name)\n```\n\n```c\nint x;\n```\n\n```ts\nlet y;\n```\n');
        await waitFor(() => read(editor).length === 1, 'one finding');
        await setSetting('joinPythonBlocks', false);
        await waitFor(() => read(editor).length === 2, 'a finding for the name from the earlier block');
        for (const name of ['clangdPath', 'basedpyrightPath', 'tsserverPath']) {
            const program = path.join(folder, name);
            fs.writeFileSync(program, name === 'tsserverPath' ? `require('fs').writeFileSync(${JSON.stringify(`${program}-was-run`)}, '');\n` : `#!/bin/sh\ntouch "${program}-was-run"\n`, { mode: 0o755 });
            // A folder may not name programs.
            await assert.rejects(async () => setSetting(name, program));
            await setSetting(name, program, vscode.ConfigurationTarget.Global);
            await waitFor(() => fs.existsSync(`${program}-was-run`), `the program of ${name}`);
            await setSetting(name, undefined, vscode.ConfigurationTarget.Global);
        }
        await setSetting('joinPythonBlocks', undefined);
        await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
    });

    await check('starts no server in a folder until it is trusted', async () => {
        const trust = new vscode.EventEmitter();
        const { isTrusted, onDidGrantWorkspaceTrust } = Object.getOwnPropertyDescriptors(vscode.workspace);
        Object.defineProperty(vscode.workspace, 'isTrusted', { configurable: true, get: () => false });
        Object.defineProperty(vscode.workspace, 'onDidGrantWorkspaceTrust', { configurable: true, get: () => trust.event });
        try {
            await setSetting('enabled', false);
            await setSetting('enabled', undefined);
            await waitFor(() => listServers().length === 0, 'the servers to stop', 10000);
            const editor = await openNote('untrusted.md', TYPOS);
            assert.strictEqual(await readHover(editor, 'printf'), '');
            await sleep(1500);
            assert.deepStrictEqual(listServers(), []);
            assert.deepStrictEqual(read(editor), []);
            Object.defineProperty(vscode.workspace, 'isTrusted', isTrusted);
            trust.fire();
            await waitFor(() => read(editor).length === 9, 'nine findings');
            await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
        } finally {
            Object.defineProperties(vscode.workspace, { isTrusted, onDidGrantWorkspaceTrust });
            await setSetting('enabled', false);
            await setSetting('enabled', undefined);
        }
    });

    await check('starts again after a server was killed', async () => {
        const editor = await openNote('again.md', TYPOS.replace('# Typos', '# Again'));
        await waitFor(() => read(editor).length === 9 && listServers().length === 3, 'nine findings');
        const [killed] = listServers();
        process.kill(-killed, 'SIGKILL');
        await waitFor(() => !listServers().includes(killed), 'the end of the server');
        await replace(editor, '# Again', '# Once more');
        for (const [from, to] of [['blockIdy', 'blockIdz'], ['undefined_name', 'undefined_word'], ['console.logg', 'console.logs']]) await replace(editor, from, to);
        await waitFor(() => read(editor).length === 9 && listServers().length === 3, 'nine findings of three servers');
    });

    await check('stops every server when it is turned off, and starts again', async () => {
        const editor = vscode.window.activeTextEditor;
        listServers().forEach((pid) => servers.add(pid));
        await setSetting('enabled', false);
        await waitFor(() => listServers().length === 0, 'the servers to stop', 10000);
        assert.deepStrictEqual(read(editor), []);
        assert.strictEqual(await readHover(editor, 'printf'), '');
        await setSetting('enabled', true);
        await waitFor(() => read(editor).length === 9, 'nine findings');
    });

    await check('stops idle servers, and starts them again for a hover', async () => {
        const editor = vscode.window.activeTextEditor;
        // Longer than a timer can wait.
        await setSetting('idleMinutes', 100000);
        await waitFor(() => read(editor).length === 9, 'nine findings');
        await sleep(1500);
        assert.strictEqual(listServers().length, 3);
        await setSetting('idleMinutes', 0.1);
        await waitFor(() => read(editor).length === 9, 'nine findings');
        listServers().forEach((pid) => servers.add(pid));
        await waitFor(() => listServers().length === 0, 'the servers to stop', 20000);
        assert.strictEqual(read(editor).length, 9, 'the findings stay');
        assert.match(await readHover(editor, 'printf'), /int printf/);
        assert.strictEqual(listServers().length, 1);
        await setSetting('idleMinutes', undefined);
        await waitFor(() => listServers().length === 3, 'all servers, which the end of this window has to stop');
    });
}

async function run() {
    const folder = vscode.workspace.workspaceFolders[0].uri.fsPath;
    assert.deepStrictEqual(fs.readdirSync(folder), [], 'the folder has to be empty, because the test writes files into it and deletes them');
    const results = [];
    const timeout = sleep(170000).then(() => results.push({ name: 'whole run', ok: false, error: 'timed out after 170 s' }));
    await Promise.race([runChecks(folder, results), timeout]);
    const { servers } = JSON.parse(fs.readFileSync(path.join(folder, 'test-result.json'), 'utf8'));
    fs.writeFileSync(path.join(folder, 'test-result.json'), JSON.stringify({ done: true, results, servers }, null, 2));
    const failed = results.filter((result) => !result.ok);
    assert.strictEqual(failed.length, 0, `${failed.length} check(s) failed`);
}

module.exports = { run };
