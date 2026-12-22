import * as vscode from 'vscode';
import type { Markup } from './markup.ts';

// VS Code's own Markdown support makes the address of a link clickable, and that is the part that gets hidden. This gives the link's text the same target.
export function registerLinkText(parseDocument: (document: vscode.TextDocument) => Markup[]): vscode.Disposable {
    const asking = new Set<string>();
    return vscode.languages.registerDocumentLinkProvider({ language: 'markdown' }, {
        async provideDocumentLinks(document, token) {
            if (token.isCancellationRequested) return [];
            const uri = document.uri.toString();
            // Asking VS Code for the links of a file calls this provider again.
            if (asking.has(uri)) return [];
            asking.add(uri);
            try {
                const labels = parseDocument(document).filter((markup): markup is Markup & { wholeLink: NonNullable<Markup['wholeLink']> } => markup.kind === 'link' && markup.wholeLink !== undefined);
                // VS Code works out where a link to a file leads only for as many links as it is told to, and it counts every address in the text.
                const rawLinks = (await vscode.commands.executeCommand<vscode.DocumentLink[] | undefined>('vscode.executeLinkProvider', document.uri, Number.MAX_SAFE_INTEGER)) ?? [];
                if (token.isCancellationRequested) return [];
                const links = rawLinks
                    .map(({ range: { start, end }, target }) => ({ from: document.offsetAt(start), to: document.offsetAt(end), target }))
                    .sort((a, b) => a.from - b.from);
                let next = 0;
                let labelEnd = 0;
                return labels.flatMap(({ from, to, wholeLink }) => {
                    // A picture in the label of a link leads where the link does.
                    if (wholeLink.to <= labelEnd) return [];
                    labelEnd = to;
                    while (next < links.length && links[next].from < wholeLink.from) next++;
                    // The address comes last. The label can be a picture, which has an address of its own.
                    let target: vscode.Uri | undefined;
                    for (; next < links.length && links[next].to <= wholeLink.to; next++) target = links[next].target;
                    return target ? [new vscode.DocumentLink(new vscode.Range(document.positionAt(from), document.positionAt(to)), target)] : [];
                });
            } finally {
                asking.delete(uri);
            }
        },
    });
}
