import * as vscode from 'vscode';

export interface LocatedImage {
    // For a hover, and for the url() of a style.
    uri: string;
    cssAddress: string;
    size?: ImageSize;
}

// In pixels.
interface ImageSize {
    width: number;
    height: number;
}

// Gives the addresses the window can load an image from. The image is looked for first, and onFound runs when it turns out to be there.
export function createImageLocator(onFound: () => void): (document: vscode.TextDocument, address: string) => LocatedImage | undefined {
    const found = new Map<string, ImageSize | undefined>();
    const asking = new Set<string>();
    const askedAt = new Map<string, number>();

    return (document, address) => {
        if (/^https:/i.test(address)) {
            if (!URL.canParse(address)) return undefined;
            const { href } = new URL(address);
            if (found.has(href)) return { uri: escapeAddress(href), cssAddress: escapeAddress(href), size: found.get(href) };
            // An image that did not load is left alone for a minute.
            if (Date.now() - (askedAt.get(href) ?? -Infinity) > 60_000) {
                askedAt.set(href, Date.now());
                void fetch(href, { signal: AbortSignal.timeout(20_000) }).then(async (response) => {
                    const reader = response.body?.getReader();
                    const start = await reader?.read();
                    await reader?.cancel();
                    // Some servers do not name the type of a file that they send.
                    if (!response.ok || !/^(image\/|application\/octet-stream)/i.test(response.headers.get('content-type') ?? 'application/octet-stream')) return;
                    found.set(href, start?.value && readImageSize(start.value));
                    onFound();
                }).catch(() => undefined);
            }
            return undefined;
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
        if (found.has(key)) return { uri: key, cssAddress: `vscode-file://vscode-app${escapeAddress(encodeURI(file.path).replace(/[?#]/g, encodeURIComponent))}`, size: found.get(key) };
        // A window loads only these types from a disk.
        if (!asking.has(key) && /\.(svg|png|jpe?g|gif|bmp|webp)$/i.test(path)) {
            asking.add(key);
            // Nothing is remembered about a missing file, so one that is added later shows up at the next change.
            void vscode.workspace.fs.readFile(file).then((bytes) => {
                if (bytes.length === 0) return;
                found.set(key, readImageSize(bytes));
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

// The size that a picture has of its own, as the start of its file gives it. Undefined where the size is not there.
function readImageSize(bytes: Uint8Array): ImageSize | undefined {
    const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const head = buffer.toString('latin1', 0, 16);
    try {
        if (head.startsWith('\x89PNG')) return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
        if (head.startsWith('GIF8')) return { width: buffer.readUInt16LE(6), height: buffer.readUInt16LE(8) };
        if (head.startsWith('BM')) return { width: buffer.readInt32LE(18), height: Math.abs(buffer.readInt32LE(22)) };
        if (head.endsWith('WEBPVP8X')) return { width: buffer.readUIntLE(24, 3) + 1, height: buffer.readUIntLE(27, 3) + 1 };
        if (head.endsWith('WEBPVP8L')) return { width: (buffer.readUInt32LE(21) & 0x3fff) + 1, height: ((buffer.readUInt32LE(21) >> 14) & 0x3fff) + 1 };
        if (head.endsWith('WEBPVP8 ')) return { width: buffer.readUInt16LE(26) & 0x3fff, height: buffer.readUInt16LE(28) & 0x3fff };
        if (head.startsWith('\xff\xd8')) {
            // A JPEG is a row of parts, each with its length, and one of the first has the size.
            for (let part = 2; ; part += 2 + buffer.readUInt16BE(part + 2)) {
                const type = buffer[part + 1];
                if (type >= 0xc0 && type <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(type)) return { width: buffer.readUInt16BE(part + 7), height: buffer.readUInt16BE(part + 5) };
            }
        }
    } catch {
        // The file ends before its size.
        return undefined;
    }
    const tag = /<svg\b[^>]*>/.exec(buffer.toString('utf8', 0, 5000))?.[0] ?? '';
    const [width, height] = ['width', 'height'].map((name) => Number(new RegExp(`\\s${name}\\s*=\\s*["']\\s*([\\d.]+)(?:px)?\\s*["']`).exec(tag)?.[1]));
    return width > 0 && height > 0 ? { width, height } : undefined;
}
