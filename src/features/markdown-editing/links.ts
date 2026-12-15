import * as vscode from 'vscode';
import type { Markup } from './markup.ts';

// VS Code's own Markdown support makes the address of a link clickable, and that is the part that gets hidden. This gives the link's text the same target.
export function registerLinkText(parseDocument: (document: vscode.TextDocument) => Markup[]): vscode.Disposable {
    const asking = new Set<string>();
    return vscode.languages.registerDocumentLinkProvider({ language: 'markdown' }, {
        async provideDocumentLinks(document) {
            const uri = document.uri.toString();
            // Asking VS Code for the links of a file calls this provider again.
            if (asking.has(uri)) return [];
            asking.add(uri);
            try {
                const labels = parseDocument(document).filter(({ kind }) => kind === 'link');
                const links = await vscode.commands.executeCommand<vscode.DocumentLink[]>('vscode.executeLinkProvider', document.uri, labels.length);
                return labels.flatMap(({ from, to, wholeLink }) => {
                    const whole = new vscode.Range(document.positionAt(wholeLink!.from), document.positionAt(wholeLink!.to));
                    const target = links.find(({ range }) => whole.contains(range))?.target;
                    return target ? [new vscode.DocumentLink(new vscode.Range(document.positionAt(from), document.positionAt(to)), target)] : [];
                });
            } finally {
                asking.delete(uri);
            }
        },
    });
}
