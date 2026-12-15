import * as vscode from 'vscode';

export interface LocatedImage {
    // For a hover, and for the url() of a style.
    uri: string;
    cssAddress: string;
}

// Gives the addresses the window can load an image from. A file on disk is looked for first, and onFound runs when it turns out to be there.
export function createImageLocator(onFound: () => void): (document: vscode.TextDocument, address: string) => LocatedImage | undefined {
    const found = new Set<string>();
    const asking = new Set<string>();

    return (document, address) => {
        if (/^https:/i.test(address)) {
            if (!URL.canParse(address)) return undefined;
            const uri = escapeAddress(new URL(address).href);
            return { uri, cssAddress: uri };
        }
        if (/^[a-z][a-z\d+.-]+:/i.test(address) || document.uri.scheme !== 'file') return undefined;
        let path = address;
        try {
            path = decodeURIComponent(address);
        } catch {
            // A bare % is allowed in a file name, so an address that cannot be decoded is taken as it is written.
        }
        const root = path.startsWith('/') ? vscode.workspace.getWorkspaceFolder(document.uri)?.uri : vscode.Uri.joinPath(document.uri, '..');
        if (!root) return undefined;
        const file = vscode.Uri.joinPath(root, path);
        const key = file.toString();
        if (found.has(key)) return { uri: key, cssAddress: `vscode-file://vscode-app${escapeAddress(encodeURI(file.path).replace(/[?#]/g, encodeURIComponent))}` };
        if (!asking.has(key)) {
            asking.add(key);
            // Nothing is remembered about a missing file, so one that is added later shows up at the next change.
            void vscode.workspace.fs.stat(file).then(() => {
                found.add(key);
                onFound();
            }, () => undefined).then(() => asking.delete(key));
        }
        return undefined;
    };
}

// The address comes from the file being edited and ends up in VS Code's own style sheet, so nothing in it may end the url() it is put in. In a hover, a parenthesis or a | would end it too.
function escapeAddress(address: string): string {
    return address.replace(/["'()\\<>{};|\s]/g, (char) => `%${char.charCodeAt(0).toString(16).padStart(2, '0')}`);
}
