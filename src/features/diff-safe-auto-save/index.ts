import * as vscode from 'vscode';

type SaveTarget = vscode.TextDocument | vscode.NotebookDocument;

const IGNORED_SCHEMES = new Set(['output', 'git', 'debug', 'vscode-notebook-cell', 'comment', 'search-editor', 'walkThroughSnippet']);

function hasAntigravityHost(): boolean {
    const ext = vscode.extensions?.getExtension?.('google.google-antigravity');
    const appName = vscode.env?.appName;
    if (ext || (appName !== undefined && /antigravity/i.test(appName))) return true;
    // If a minimal test mock omits both extensions.getExtension and env.appName, preserve the lens check.
    return vscode.extensions?.getExtension === undefined && appName === undefined;
}

async function saveIfSafe(target: SaveTarget, checkDisposed: () => boolean, failedVersions: Map<string, number>): Promise<void> {
    if (checkDisposed()) return;
    if (target.isClosed) return;
    const isActive = () => (isNotebook(target) ? vscode.window.activeNotebookEditor?.notebook : vscode.window.activeTextEditor?.document) === target;
    if (!target.isDirty || target.isUntitled || !isActive()) return;
    const uriKey = target.uri.toString();
    const currentVersion = isNotebook(target) ? undefined : target.version;
    if (currentVersion !== undefined && failedVersions.get(uriKey) === currentVersion) return;
    if (vscode.workspace.getConfiguration('files', isNotebook(target) ? target.uri : target).get('autoSave') !== 'off') return;

    // Antigravity has no inline diff for notebooks, so only a text file needs the check when Antigravity is present.
    if (!isNotebook(target) && hasAntigravityHost()) {
        const version = target.version;
        const lenses = await vscode.commands.executeCommand<vscode.CodeLens[] | undefined>('vscode.executeCodeLensProvider', target.uri);
        if (checkDisposed() || target.isClosed) return;
        if (lenses?.some((lens) => lens.command?.command.startsWith('antigravity.inlineDiff.'))) return;
        // When the agent edits a file twice, Antigravity drops the first diff a few ms before it registers the second and rewrites the buffer. A check inside that gap finds no diff, so give the rewrite time to arrive as a new version.
        await new Promise((resolve) => setTimeout(resolve, 100));
        if (checkDisposed() || target.isClosed || target.version !== version || !target.isDirty || !isActive()) return;
    }

    // This command saves the active editor only. document.save() could reach any file, but it runs format-on-save and counts as a manual save, which Antigravity takes as "accept every change" in a file under review.
    try {
        await vscode.commands.executeCommand('workbench.action.files.saveWithoutFormatting');
    } catch (error) {
        if (currentVersion !== undefined) failedVersions.set(uriKey, currentVersion);
        throw error;
    }
    if (!target.isDirty) failedVersions.delete(uriKey);
    else if (currentVersion !== undefined) failedVersions.set(uriKey, currentVersion);
}

function isNotebook(target: SaveTarget): target is vscode.NotebookDocument {
    return 'notebookType' in target;
}

export function activate(log: vscode.LogOutputChannel): vscode.Disposable {
    const timers = new Map<SaveTarget, NodeJS.Timeout>();
    const failedVersions = new Map<string, number>();
    let isDisposed = false;
    const readDelay = (target: SaveTarget) => {
        const value = vscode.workspace.getConfiguration('files', isNotebook(target) ? target.uri : target).get<unknown>('autoSaveDelay', 1000);
        return typeof value === 'number' && Number.isFinite(value) && value >= 0
            ? Math.min(Math.floor(value), 2_147_483_647)
            : 1000;
    };

    const cancelSave = (target: SaveTarget) => {
        clearTimeout(timers.get(target));
        timers.delete(target);
        failedVersions.delete(target.uri.toString());
    };

    const scheduleSave = (target: SaveTarget) => {
        if (isDisposed || target.isClosed || target.isUntitled || !target.isDirty) return;
        // A cell edit also arrives as a change to its notebook, which is the thing that gets saved.
        if (IGNORED_SCHEMES.has(target.uri.scheme)) return;
        if (!isNotebook(target) && failedVersions.get(target.uri.toString()) === target.version) return;
        clearTimeout(timers.get(target));
        const delay = readDelay(target);
        timers.set(target, setTimeout(() => {
            timers.delete(target);
            if (isDisposed) return;
            saveIfSafe(target, () => isDisposed, failedVersions).catch((error: unknown) => {
                if (!isDisposed) log.error('diff-safe-auto-save:', error instanceof Error ? error : String(error));
            });
        }, delay));
    };

    return vscode.Disposable.from(
        vscode.workspace.onDidChangeTextDocument((event) => {
            if ((event.contentChanges?.length ?? 1) > 0) failedVersions.delete(event.document.uri.toString());
            scheduleSave(event.document);
        }),
        vscode.workspace.onDidChangeNotebookDocument((event) => scheduleSave(event.notebook)),
        vscode.workspace.onDidCloseTextDocument((document) => cancelSave(document)),
        vscode.workspace.onDidCloseNotebookDocument((notebook) => cancelSave(notebook)),
        // A file that was still dirty when its tab went to the background is saved once it is in front again.
        vscode.window.onDidChangeActiveTextEditor((editor) => editor?.document.isDirty && scheduleSave(editor.document)),
        vscode.window.onDidChangeActiveNotebookEditor((editor) => editor?.notebook.isDirty && scheduleSave(editor.notebook)),
        new vscode.Disposable(() => {
            isDisposed = true;
            timers.forEach((timer) => clearTimeout(timer));
            timers.clear();
            failedVersions.clear();
        }),
    );
}
