import type { SyntaxNode } from '@lezer/common';
import * as vscode from 'vscode';
import { markdownParser } from './syntax.ts';
import { countColumns } from './table-layout.ts';

export function normalizeIndentOptions(options: vscode.TextEditorOptions): { tabSize: number; indentSize: number; insertSpaces: boolean } {
    const rawTab = options.tabSize;
    const tabSize = typeof rawTab === 'number' && Number.isFinite(rawTab) && rawTab >= 1 ? Math.min(32, Math.floor(rawTab)) : 4;
    const rawIndent = options.indentSize;
    const indentSize = typeof rawIndent === 'number' && Number.isFinite(rawIndent) && rawIndent >= 1 ? Math.min(32, Math.floor(rawIndent)) : tabSize;
    return { tabSize, indentSize, insertSpaces: options.insertSpaces !== false };
}

// Tab right behind the marker of a bullet moves the bullet, as it does with the cursor in front of the marker. The shortcut in package.json is on while the cursor is at a marker.
export function registerBulletKeys(): vscode.Disposable {
    let isAtBullet = false;
    const setContext = (isOn: boolean) => {
        if (isOn === isAtBullet) return;
        isAtBullet = isOn;
        void Promise.resolve(vscode.commands.executeCommand('setContext', 'ideCustomizations.atMarkdownBullet', isOn)).catch(() => undefined);
    };

    // The marker counts without its space too. VS Code hears of the context a moment after a key, and a fast Tab would come before that if it began with the space.
    const isAtMarker = (document: vscode.TextDocument, { line, character }: vscode.Position) => document.languageId === 'markdown' && /^[ \t>]*[-*+] ?$/.test(document.lineAt(line).text.slice(0, character));

    const updateContext = (editor: vscode.TextEditor | undefined) => setContext(Boolean(editor?.selections.every(({ isEmpty, active }) => isEmpty && isAtMarker(editor.document, active))));

    const indentBullet = async () => {
        const editor = vscode.window.activeTextEditor;
        if (!editor) return;
        const { document, selections } = editor;
        const tree = markdownParser.parse(document.getText());
        const isBehindMarker = selections.every(({ isEmpty, active }) => {
            if (!isEmpty || !/^[ \t>]*[-*+] $/.test(document.lineAt(active).text.slice(0, active.character))) return false;
            // In a code block or a formula, a dash is part of the code. A bullet that is so far in that it reads as code by its indentation alone still moves.
            for (let node: SyntaxNode | null = tree.resolveInner(document.offsetAt(active), -1); node; node = node.parent) if (['FencedCode', 'BlockMath', 'OpenMath'].includes(node.name)) return false;
            return true;
        });
        if (!isBehindMarker) {
            await vscode.commands.executeCommand('tab');
            return;
        }
        const { tabSize, indentSize, insertSpaces } = normalizeIndentOptions(editor.options);
        // VS Code refuses an edit when the user typed on in the meantime. Text behind the marker does not matter to the bullet, so the same edit still fits. When a key took the bullet away from its line, nothing moves.
        for (let attempt = 0; attempt < 5; attempt++) {
            if (!selections.every(({ active: { line } }) => line < document.lineCount && /^[ \t>]*[-*+] /.test(document.lineAt(line).text))) return;
            const isDone = await editor.edit((edit) => {
                for (const { active: { line } } of selections) {
                    const [prefix] = /^[ \t>]*/.exec(document.lineAt(line).text)!;
                    edit.insert(new vscode.Position(line, prefix.length), insertSpaces ? ' '.repeat(indentSize - (countColumns(prefix, tabSize) % indentSize)) : '\t');
                }
            });
            if (isDone) return;
        }
    };

    updateContext(vscode.window.activeTextEditor);
    const listeners = [
        vscode.commands.registerCommand('ideCustomizations.markdownBullet.indent', indentBullet),
        vscode.window.onDidChangeActiveTextEditor(updateContext),
        // The language of a file that is open can change.
        vscode.workspace.onDidOpenTextDocument((document) => document === vscode.window.activeTextEditor?.document && updateContext(vscode.window.activeTextEditor)),
        // The news of where the cursor went comes after the change, and after the drawing of the file in between, which takes long enough in a long note for a fast Tab to come first. A change only turns the shortcut on, because an edit can be far from the cursor. The places of a change with several parts are from before all of them, so a line can be gone.
        vscode.workspace.onDidChangeTextDocument(({ document, contentChanges }) => {
            if (contentChanges.length > 0 && document === vscode.window.activeTextEditor?.document && contentChanges.every(({ range: { start }, text }) => start.line < document.lineCount && isAtMarker(document, start.translate(0, text.length)))) setContext(true);
        }),
        vscode.window.onDidChangeTextEditorSelection(({ textEditor }) => textEditor === vscode.window.activeTextEditor && updateContext(textEditor)),
    ];
    return new vscode.Disposable(() => {
        vscode.Disposable.from(...listeners).dispose();
        setContext(false);
    });
}
