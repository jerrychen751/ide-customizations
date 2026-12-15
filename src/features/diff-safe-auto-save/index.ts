import * as vscode from 'vscode';

type SaveTarget = vscode.TextDocument | vscode.NotebookDocument;

async function saveIfSafe(target: SaveTarget): Promise<void> {
    const isActive = () => (isNotebook(target) ? vscode.window.activeNotebookEditor?.notebook : vscode.window.activeTextEditor?.document) === target;
    if (!target.isDirty || target.isUntitled || !isActive()) return;
    if (vscode.workspace.getConfiguration('files', isNotebook(target) ? target.uri : target).get('autoSave') !== 'off') return;

    // Antigravity has no inline diff for notebooks, so only a text file needs the check.
    if (!isNotebook(target)) {
        const version = target.version;
        const lenses = await vscode.commands.executeCommand<vscode.CodeLens[]>('vscode.executeCodeLensProvider', target.uri);
        if (lenses.some((lens) => lens.command?.command.startsWith('antigravity.inlineDiff.'))) return;
        // When the agent edits a file twice, Antigravity drops the first diff a few ms before it registers the second and rewrites the buffer. A check inside that gap finds no diff, so give the rewrite time to arrive as a new version.
        await new Promise((resolve) => setTimeout(resolve, 100));
        if (target.version !== version || !target.isDirty || !isActive()) return;
    }

    // This command saves the active editor only. document.save() could reach any file, but it runs format-on-save and counts as a manual save, which Antigravity takes as "accept every change" in a file under review.
    await vscode.commands.executeCommand('workbench.action.files.saveWithoutFormatting');
}

function isNotebook(target: SaveTarget): target is vscode.NotebookDocument {
    return 'notebookType' in target;
}

export function activate(log: vscode.LogOutputChannel): vscode.Disposable {
    const timers = new Map<SaveTarget, NodeJS.Timeout>();
    const readDelay = () => vscode.workspace.getConfiguration('files').get('autoSaveDelay', 1000);
    let delay = readDelay();

    const scheduleSave = (target: SaveTarget) => {
        // A cell edit also arrives as a change to its notebook, which is the thing that gets saved.
        if (target.uri.scheme === 'vscode-notebook-cell') return;
        clearTimeout(timers.get(target));
        timers.set(target, setTimeout(() => {
            timers.delete(target);
            saveIfSafe(target).catch((error: unknown) => log.error('diff-safe-auto-save:', error instanceof Error ? error : String(error)));
        }, delay));
    };

    return vscode.Disposable.from(
        vscode.workspace.onDidChangeTextDocument((event) => scheduleSave(event.document)),
        vscode.workspace.onDidChangeNotebookDocument((event) => scheduleSave(event.notebook)),
        // A file that was still dirty when its tab went to the background is saved once it is in front again.
        vscode.window.onDidChangeActiveTextEditor((editor) => editor?.document.isDirty && scheduleSave(editor.document)),
        vscode.window.onDidChangeActiveNotebookEditor((editor) => editor?.notebook.isDirty && scheduleSave(editor.notebook)),
        vscode.workspace.onDidChangeConfiguration((event) => {
            if (event.affectsConfiguration('files.autoSaveDelay')) delay = readDelay();
        }),
        new vscode.Disposable(() => timers.forEach((timer) => clearTimeout(timer))),
    );
}
