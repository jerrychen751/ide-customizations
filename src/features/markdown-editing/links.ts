import * as vscode from 'vscode';
import { isUriWithinRoot } from './images.ts';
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
                const labels = parseDocument(document)
                    .filter((markup): markup is Markup & { wholeLink: NonNullable<Markup['wholeLink']> } => markup.kind === 'link' && markup.wholeLink !== undefined)
                    .sort((a, b) => a.wholeLink.from - b.wholeLink.from || a.from - b.from);
                // VS Code works out where a link to a file leads only for as many links as it is told to, and it counts every address in the text.
                const rawLinks = (await vscode.commands.executeCommand<vscode.DocumentLink[] | undefined>('vscode.executeLinkProvider', document.uri, 1_000)) ?? [];
                if (token.isCancellationRequested) return [];
                const links = rawLinks
                    .map(({ range: { start, end }, target }) => ({ from: document.offsetAt(start), to: document.offsetAt(end), target }))
                    .sort((a, b) => a.from - b.from);
                let next = 0;
                let labelEnd = 0;
                return labels.flatMap(({ from, to, wholeLink, address, isHtml }) => {
                    // A picture in the label of a link leads where the link does.
                    if (wholeLink.to <= labelEnd) return [];
                    labelEnd = to;
                    while (next < links.length && links[next].from < wholeLink.from) next++;
                    let target: vscode.Uri | undefined;
                    if (isHtml) {
                        // Resolve the parsed HTML href directly so nested <img src="..."> or blocked schemes never override <a href="...">.
                        target = address ? resolveHtmlHref(document, address) : undefined;
                    } else {
                        // The address comes last. The label can be a picture, which has an address of its own.
                        for (; next < links.length && links[next].to <= wholeLink.to; next++) target = links[next].target;
                    }
                    return target ? [new vscode.DocumentLink(new vscode.Range(document.positionAt(from), document.positionAt(to)), target)] : [];
                });
            } finally {
                asking.delete(uri);
            }
        },
    });
}

function resolveHtmlHref(document: vscode.TextDocument, rawAddress: string): vscode.Uri | undefined {
    const address = rawAddress.trim();
    if (!address || /[\x00-\x1f\x7f]/.test(address) || address.startsWith('//')) return undefined;
    if (address.startsWith('#')) {
        const fragment = decodeSafe(address.slice(1));
        if (/[\x00-\x1f\x7f]/.test(fragment)) return undefined;
        return typeof document.uri.with === 'function' ? document.uri.with({ fragment }) : undefined;
    }
    const schemeMatch = /^([a-z][a-z\d+.-]*):/i.exec(address);
    if (schemeMatch) {
        const scheme = schemeMatch[1].toLowerCase();
        if (scheme !== 'https' && scheme !== 'http' && scheme !== 'mailto') return undefined;
        if (!URL.canParse(address)) return undefined;
        return vscode.Uri.parse(address);
    }
    const hashIndex = address.indexOf('#');
    const withoutHash = hashIndex === -1 ? address : address.slice(0, hashIndex);
    const fragment = hashIndex === -1 ? '' : decodeSafe(address.slice(hashIndex + 1));
    if (/[\x00-\x1f\x7f]/.test(fragment)) return undefined;
    const queryIndex = withoutHash.indexOf('?');
    const pathPart = decodeSafe(queryIndex === -1 ? withoutHash : withoutHash.slice(0, queryIndex)).replaceAll('\\', '/');
    if (!pathPart || /[\x00-\x1f\x7f]/.test(pathPart) || pathPart.startsWith('//') || /^[A-Za-z]:\//.test(pathPart)) {
        return undefined;
    }
    const workspaceRoot = vscode.workspace.getWorkspaceFolder?.(document.uri)?.uri;
    const docDir = vscode.Uri.joinPath(document.uri, '..');
    const isRootRelative = pathPart.startsWith('/');
    const root = isRootRelative ? workspaceRoot : docDir;
    if (!root) return undefined;
    const resolved = vscode.Uri.joinPath(root, pathPart);
    if (resolved.scheme !== document.uri.scheme) return undefined;
    if (isRootRelative && !isUriWithinRoot(root, resolved)) return undefined;
    if (vscode.workspace.isTrusted === false && !isUriWithinRoot(workspaceRoot ?? docDir, resolved)) return undefined;
    if (fragment && typeof resolved.with === 'function') return resolved.with({ fragment });
    return resolved;
}

function decodeSafe(value: string): string {
    try {
        return decodeURIComponent(value);
    } catch {
        return value;
    }
}
