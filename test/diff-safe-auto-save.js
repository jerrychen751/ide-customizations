// Run in a throwaway VS Code instance, never in the everyday profile:
//   open -g -W -n -a "Visual Studio Code" --args --user-data-dir=<empty dir> --extensions-dir=<empty dir> --extensionDevelopmentPath=<this repository> --extensionTestsPath=<this file> --disable-workspace-trust <empty folder>
// Settings are written to the opened folder's .vscode/settings.json, and the outcome to test-result.json beside it.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vscode = require('vscode');

const DELAY = 1000;

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(isDone, timeout) {
    const deadline = Date.now() + timeout;
    while (!isDone()) {
        assert(Date.now() < deadline, `timed out after ${timeout} ms waiting for: ${isDone}`);
        await sleep(25);
    }
}

async function runChecks(folder, results) {
    const saves = [];
    const willSaves = [];
    const notebookSaves = [];
    const lensQueries = [];
    const filesUnderReview = new Set();
    let formatCalls = 0;
    let handleLensQuery = () => {};

    const readName = (uri) => path.basename(uri.fsPath);
    const countSaves = (name) => saves.filter((save) => save.name === name).length;
    const countQueries = (name) => lensQueries.filter((query) => query === name).length;
    const setSetting = (key, value) => vscode.workspace.getConfiguration().update(key, value, vscode.ConfigurationTarget.Workspace);
    const typeText = (editor, text) => editor.edit((builder) => builder.insert(new vscode.Position(0, 0), text));
    const openFile = async (name, content) => {
        fs.writeFileSync(path.join(folder, name), content);
        const document = await vscode.workspace.openTextDocument(path.join(folder, name));
        return vscode.window.showTextDocument(document, { preview: false });
    };
    const check = async (name, body) => {
        try {
            await body();
            results.push({ name, ok: true });
        } catch (error) {
            results.push({ name, ok: false, error: String(error.message ?? error) });
        }
        fs.writeFileSync(path.join(folder, 'test-result.json'), JSON.stringify({ done: false, results }, null, 2));
    };

    vscode.workspace.onDidSaveTextDocument((document) => saves.push({ name: readName(document.uri), at: Date.now() }));
    vscode.workspace.onWillSaveTextDocument((event) => willSaves.push({ name: readName(event.document.uri), reason: event.reason }));
    vscode.workspace.onDidSaveNotebookDocument((notebook) => notebookSaves.push(readName(notebook.uri)));
    vscode.languages.registerDocumentFormattingEditProvider({ scheme: 'file', language: 'plaintext' }, {
        provideDocumentFormattingEdits() {
            formatCalls++;
            return [vscode.TextEdit.insert(new vscode.Position(0, 0), 'FORMATTED ')];
        },
    });
    // Stands in for Antigravity, whose provider returns these lenses for every file with an inline diff under review.
    vscode.languages.registerCodeLensProvider([{ scheme: 'file' }, { scheme: 'vscode-notebook-cell' }, { scheme: 'untitled' }], {
        provideCodeLenses(document) {
            const name = document.uri.scheme === 'file' ? readName(document.uri) : document.uri.scheme;
            lensQueries.push(name);
            const lenses = filesUnderReview.has(name)
                ? [new vscode.CodeLens(new vscode.Range(0, 0, 0, 0), { title: 'Accept', command: 'antigravity.inlineDiff.accept' })]
                : [];
            handleLensQuery(name);
            return lenses;
        },
    });

    // With the editor's own lenses off, every query the provider sees comes from the extension under test.
    await setSetting('ideCustomizations.diffSafeAutoSave.enabled', true);
    await setSetting('editor.codeLens', false);
    await setSetting('editor.formatOnSave', true);
    await setSetting('files.autoSave', 'off');
    await sleep(500);

    await check('saves the file in front after the delay, with no formatter and no will-save event', async () => {
        const editor = await openFile('a.txt', 'one\n');
        await typeText(editor, 'x');
        const editedAt = Date.now();
        assert(editor.document.isDirty, 'file should be dirty after the edit');
        await waitFor(() => countSaves('a.txt') === 1, 4000);
        const took = saves.find((save) => save.name === 'a.txt').at - editedAt;
        assert(took >= DELAY && took < DELAY + 1200, `saved ${took} ms after the edit`);
        assert.strictEqual(fs.readFileSync(path.join(folder, 'a.txt'), 'utf8'), 'xone\n');
        assert(!editor.document.isDirty, 'file should be clean after the save');
        assert.strictEqual(formatCalls, 0, 'formatter ran on the automatic save');
        assert.strictEqual(willSaves.filter((event) => event.name === 'a.txt').length, 0, 'will-save fired on the automatic save');
        assert.strictEqual(countQueries('a.txt'), 1, 'expected one lens query per save');

        // Control: document.save(), the route this extension avoids, does format and does count as a manual save.
        await typeText(editor, 'y');
        await editor.document.save();
        assert(formatCalls >= 1, 'control: formatter should run on document.save()');
        assert(willSaves.some((event) => event.name === 'a.txt' && event.reason === vscode.TextDocumentSaveReason.Manual), 'control: document.save() should be a manual save');
        await sleep(DELAY + 700);
        assert.strictEqual(countSaves('a.txt'), 2, 'extension saved a file that was already clean');
    });

    await check('waits until typing stops, then saves once', async () => {
        const editor = await openFile('typing.txt', 'one\n');
        for (let i = 0; i < 6; i++) {
            await typeText(editor, 'x');
            await sleep(300);
        }
        assert.strictEqual(countSaves('typing.txt'), 0, 'saved in the middle of typing');
        await waitFor(() => countSaves('typing.txt') === 1, 4000);
        await sleep(DELAY + 700);
        assert.strictEqual(countSaves('typing.txt'), 1);
        assert.strictEqual(countQueries('typing.txt'), 1, 'lens query ran while typing');
    });

    await check('leaves a file alone while an inline diff is under review, and saves it afterwards', async () => {
        const editor = await openFile('review.txt', 'one\n');
        filesUnderReview.add('review.txt');
        await typeText(editor, 'x');
        await sleep(DELAY + 1500);
        assert(editor.document.isDirty, 'file under review should stay dirty');
        assert.strictEqual(countSaves('review.txt'), 0, 'saved a file under review');
        assert.strictEqual(fs.readFileSync(path.join(folder, 'review.txt'), 'utf8'), 'one\n');

        filesUnderReview.delete('review.txt');
        await typeText(editor, 'y');
        await waitFor(() => countSaves('review.txt') === 1, 4000);
        assert.strictEqual(fs.readFileSync(path.join(folder, 'review.txt'), 'utf8'), 'yxone\n');
    });

    await check('does not save when a diff is registered just after the lens query', async () => {
        const editor = await openFile('gap.txt', 'one\n');
        let gapHits = 0;
        handleLensQuery = (name) => {
            if (name !== 'gap.txt' || gapHits > 0) return;
            gapHits++;
            filesUnderReview.add('gap.txt');
            setTimeout(() => typeText(editor, 'agent rewrite\n'), 20);
        };
        await typeText(editor, 'x');
        await sleep(2 * DELAY + 1500);
        handleLensQuery = () => {};
        assert.strictEqual(gapHits, 1, 'the gap was never exercised');
        assert.strictEqual(countSaves('gap.txt'), 0, 'saved a file whose diff was being registered');
        assert.strictEqual(fs.readFileSync(path.join(folder, 'gap.txt'), 'utf8'), 'one\n');
    });

    await check('leaves a background file dirty and saves it once it is in front again', async () => {
        const editor = await openFile('background.txt', 'one\n');
        await typeText(editor, 'x');
        await openFile('front.txt', 'two\n');
        await sleep(DELAY + 1500);
        assert(editor.document.isDirty, 'background file should still be dirty');
        assert.strictEqual(countSaves('background.txt'), 0);
        assert.strictEqual(countSaves('front.txt'), 0, 'saved the clean file in front');

        await vscode.window.showTextDocument(editor.document, { preview: false });
        await waitFor(() => countSaves('background.txt') === 1, 4000);
        assert.strictEqual(fs.readFileSync(path.join(folder, 'background.txt'), 'utf8'), 'xone\n');
    });

    await check('ignores an untitled file', async () => {
        const document = await vscode.workspace.openTextDocument({ content: 'untitled\n' });
        const editor = await vscode.window.showTextDocument(document, { preview: false });
        await typeText(editor, 'x');
        await sleep(DELAY + 1200);
        assert(document.isUntitled && document.isDirty && !document.isClosed, 'untitled file should be untouched');
        assert.strictEqual(countQueries('untitled'), 0);
        await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
    });

    await check('saves the notebook in front, without a second pass for its cell', async () => {
        const file = path.join(folder, 'notebook.ipynb');
        fs.writeFileSync(file, JSON.stringify({ cells: [], metadata: {}, nbformat: 4, nbformat_minor: 5 }));
        const notebook = await vscode.workspace.openNotebookDocument(vscode.Uri.file(file));
        await vscode.window.showNotebookDocument(notebook);
        const insertCell = new vscode.WorkspaceEdit();
        insertCell.set(notebook.uri, [vscode.NotebookEdit.insertCells(0, [new vscode.NotebookCellData(vscode.NotebookCellKind.Code, 'print(1)', 'python')])]);
        await vscode.workspace.applyEdit(insertCell);
        assert(notebook.isDirty, 'notebook should be dirty after the edit');
        await waitFor(() => notebookSaves.length >= 1 && !notebook.isDirty, 5000);
        assert(fs.readFileSync(file, 'utf8').includes('print(1)'), 'new cell missing on disk');

        const editCell = new vscode.WorkspaceEdit();
        editCell.insert(notebook.cellAt(0).document.uri, new vscode.Position(0, 0), 'x = 2\n');
        await vscode.workspace.applyEdit(editCell);
        await waitFor(() => !notebook.isDirty && fs.readFileSync(file, 'utf8').includes('x = 2'), 5000);
        await sleep(DELAY + 700);
        assert.strictEqual(countQueries('vscode-notebook-cell'), 0, 'cell document went through the text-file path');
        assert.strictEqual(countQueries('notebook.ipynb'), 0, 'notebook went through the lens check');
        await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
    });

    await check('stays out of the way when VS Code auto save is on', async () => {
        await setSetting('files.autoSave', 'afterDelay');
        await sleep(300);
        const editor = await openFile('native.txt', 'one\n');
        const queriesBefore = lensQueries.length;
        await typeText(editor, 'x');
        await waitFor(() => countSaves('native.txt') >= 1, 4000);
        await sleep(DELAY + 800);
        assert.strictEqual(countSaves('native.txt'), 1, 'file was saved twice');
        assert.deepStrictEqual(willSaves.filter((event) => event.name === 'native.txt').map((event) => event.reason), [vscode.TextDocumentSaveReason.AfterDelay]);
        assert.strictEqual(lensQueries.length, queriesBefore, 'extension ran its check with auto save on');
        await setSetting('files.autoSave', 'off');
    });
}

async function run() {
    const folder = vscode.workspace.workspaceFolders[0].uri.fsPath;
    const results = [];
    const timeout = sleep(120000).then(() => results.push({ name: 'whole run', ok: false, error: 'timed out after 120 s' }));
    await Promise.race([runChecks(folder, results), timeout]);
    fs.writeFileSync(path.join(folder, 'test-result.json'), JSON.stringify({ done: true, results }, null, 2));
    const failed = results.filter((result) => !result.ok);
    assert.strictEqual(failed.length, 0, `${failed.length} check(s) failed`);
}

module.exports = { run };
