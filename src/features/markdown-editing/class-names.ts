import { readFile, stat } from 'node:fs/promises';
import * as vscode from 'vscode';

// What VS Code puts in front of the key of a decoration type when it names the classes of its elements.
let prefix: string | undefined;
let learning: Promise<void> | undefined;

// The prefix is a number that goes up each time the extensions start anew in a window, and no part of the API tells it. VS Code names it in its log, in the warning that it writes when a type is used that is gone already.
async function learnPrefix(logFolder: vscode.Uri): Promise<void> {
    if (vscode.window.visibleTextEditors.length === 0) {
        await new Promise<void>((resolve) => {
            const listener = vscode.window.onDidChangeVisibleTextEditors((editors) => {
                if (editors.length === 0) return;
                listener.dispose();
                resolve();
            });
        });
    }
    if (vscode.env.logLevel === vscode.LogLevel.Off || vscode.env.logLevel > vscode.LogLevel.Warning) return;
    const file = vscode.Uri.joinPath(logFolder, '..', 'exthost.log').fsPath;
    const type = vscode.window.createTextEditorDecorationType({});
    type.dispose();
    // What the extensions wrote before they started anew can name the same key with another number.
    const { size } = await stat(file);
    for (let i = 0; i < 50 && !prefix; i++) {
        // An editor can close before VS Code gets to it.
        if (i % 10 === 0) vscode.window.visibleTextEditors[0]?.setDecorations(type, [new vscode.Range(0, 0, 0, 0)]);
        await new Promise((resolve) => setTimeout(resolve, 10));
        prefix = new RegExp(`\\b\\d+-(?=${type.key}\\b)`).exec((await readFile(file)).subarray(size).toString())?.[0];
    }
}

export function learnClassNames(logFolder: vscode.Uri): Promise<void> {
    // Without the log, the selectors below still work.
    learning ??= learnPrefix(logFolder).catch(() => undefined);
    return learning;
}

// The selector for what the text of a decoration type gets, for a rule of another type: 0 is the background, 1 the text itself, 3 what stands before it and 4 what stands after it. With only a part of a name the browser checks all elements again whenever one changes, which takes several times as long.
export function selectPart({ key }: vscode.TextEditorDecorationType, part: 0 | 1 | 3 | 4): string {
    return prefix ? `.ced-${prefix}${key}-${part}` : `[class*="-${key}-${part}"]`;
}
