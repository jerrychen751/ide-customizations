import { open, stat } from 'node:fs/promises';
import * as vscode from 'vscode';
import { setLru, touchLru } from './lru.ts';
import { clampInt } from './styles.ts';

export interface ImageSettings {
    // Maximum height in pixels; 0 means unlimited height fitted to editor width.
    imageMaxHeight: number;
    // Maximum width in pixels; 0 means fit available editor width without upscaling past natural width.
    imageMaxWidth: number;
}

export interface LocatedImage {
    // For a hover, and for the url() of a style.
    uri: string;
    cssAddress: string;
    // For CommentAuthorInformation.iconPath, which the editor maps to a browser-loadable img src.
    iconUri: vscode.Uri;
    size?: ImageSize;
    // Increments when a cached local image changes on disk so callers refresh rendered img nodes.
    revision: number;
}

// In pixels.
export interface ImageSize {
    width: number;
    height: number;
}

interface ImageLocator extends vscode.Disposable {
    locate: (document: vscode.TextDocument, address: string, allowRemoteFetch?: boolean | (() => boolean)) => LocatedImage | undefined;
}

export function readImageSettings(): ImageSettings {
    const config = vscode.workspace.getConfiguration('ideCustomizations.markdownEditing');
    return {
        imageMaxHeight: clampInt(config.get<unknown>('imageMaxHeight', 600), 600, 0, 100_000),
        imageMaxWidth: clampInt(config.get<unknown>('imageMaxWidth', 0), 0, 0, 100_000),
    };
}

// Computes the target CSS max-width in pixels for a known natural size without upscaling past natural dimensions.
export function computeImageMaxWidth(size: ImageSize | undefined, { imageMaxHeight, imageMaxWidth }: ImageSettings): number | undefined {
    if (!size || !Number.isFinite(size.width) || !Number.isFinite(size.height) || size.width <= 0 || size.height <= 0) return undefined;
    let maxWidth = imageMaxWidth > 0 ? Math.min(size.width, imageMaxWidth) : size.width;
    if (imageMaxHeight > 0) maxWidth = Math.min(maxWidth, Math.floor(imageMaxHeight * (size.width / size.height)));
    return Math.max(1, Math.floor(maxWidth));
}

// Computes a readable hover preview width in pixels that honors configured limits without exceeding the natural image size.
export function computeHoverWidth(size: ImageSize | undefined, settings: ImageSettings): number {
    const maxWidth = computeImageMaxWidth(size, settings);
    if (maxWidth !== undefined) return settings.imageMaxWidth > 0 ? maxWidth : Math.min(maxWidth, 600);
    if (settings.imageMaxWidth > 0) return settings.imageMaxWidth;
    return settings.imageMaxHeight > 0 ? Math.min(settings.imageMaxHeight, 600) : 600;
}

interface CachedImage {
    size?: ImageSize;
    mtime?: number;
    fileSize?: number;
    checkedAt?: number;
    revision: number;
}

// Maximum bytes read from local or remote image files to parse their dimension headers.
const MAX_HEADER_BYTES = 64 * 1024;
const MAX_CACHED_IMAGES = 500;

// Gives the addresses the window can load an image from. The image is looked for first, and onFound runs when it turns out to be there or changes on disk.
export function createImageLocator(onFound: () => void): ImageLocator {
    const found = new Map<string, CachedImage>();
    const asking = new Set<string>();
    const askedAt = new Map<string, number>();
    const controller = new AbortController();
    let isDisposed = false;

    const locate = (document: vscode.TextDocument, address: string, allowRemoteFetch: boolean | (() => boolean) = true): LocatedImage | undefined => {
        if (isDisposed) return undefined;
        if (/^https:/i.test(address)) {
            if (!URL.canParse(address)) return undefined;
            const { href } = new URL(address);
            const cached = touchLru(found, href);
            if (cached) return { uri: escapeAddress(href), cssAddress: escapeAddress(href), iconUri: vscode.Uri.parse(href), size: cached.size, revision: cached.revision };
            const allowed = typeof allowRemoteFetch === 'function' ? allowRemoteFetch() : allowRemoteFetch;
            if (!allowed) return undefined;
            // An image that did not load is left alone for a minute.
            if (Date.now() - (askedAt.get(href) ?? -Infinity) > 60_000) {
                setLru(askedAt, href, Date.now(), MAX_CACHED_IMAGES);
                void fetch(href, { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)]) }).then(async (response) => {
                    if (isDisposed) {
                        await response.body?.cancel().catch(() => undefined);
                        return;
                    }
                    // Some servers do not name the type of a file that they send.
                    if (!response.ok || !/^(image\/|application\/octet-stream)/i.test(response.headers.get('content-type') ?? 'application/octet-stream')) {
                        await response.body?.cancel().catch(() => undefined);
                        return;
                    }
                    const header = response.body ? await readHeaderBytes(response.body) : undefined;
                    if (isDisposed || !header || header.byteLength === 0) return;
                    setLru(found, href, { size: readImageSize(header), revision: 0 }, MAX_CACHED_IMAGES);
                    onFound();
                }).catch(() => undefined);
            }
            return undefined;
        }
        if (/^[a-z][a-z\d+.-]+:/i.test(address) || document.uri.scheme !== 'file') return undefined;
        // Strip URL fragment/query (e.g. diagram.svg#dark, img.png?v=1) before decoding percent-escapes so literal %23/%3F stay intact.
        const cleanAddress = stripLocalQueryAndFragment(address);
        if (!cleanAddress) return undefined;
        let path = cleanAddress;
        try {
            path = decodeURIComponent(cleanAddress);
        } catch {
            // A bare % is allowed in a file name, so an address that cannot be decoded is taken as it is written.
        }
        const root = path.startsWith('/') ? vscode.workspace.getWorkspaceFolder(document.uri)?.uri : vscode.Uri.joinPath(document.uri, '..');
        if (!root) return undefined;
        const file = vscode.Uri.joinPath(root, path);
        if (file.scheme !== 'file') return undefined;
        const key = file.toString();
        const cached = touchLru(found, key);
        if (cached) {
            // Periodically re-stat cached local files so disk edits, replacements, or deletions update live.
            if (!asking.has(key) && Date.now() - (cached.checkedAt ?? 0) > 2_000) {
                asking.add(key);
                void refreshLocalImage(file, key, cached, found, () => isDisposed, onFound).finally(() => asking.delete(key));
            }
            const cacheBust = cached.mtime ? `?t=${cached.mtime}` : '';
            return {
                uri: key,
                cssAddress: `vscode-file://vscode-app${escapeAddress(encodeURI(file.path).replace(/[?#]/g, encodeURIComponent))}${cacheBust}`,
                iconUri: file,
                size: cached.size,
                revision: cached.revision,
            };
        }
        // A window loads only these types from a disk.
        if (!asking.has(key) && /\.(svg|png|jpe?g|gif|bmp|webp)$/i.test(path)) {
            asking.add(key);
            // Nothing is remembered about a missing file, so one that is added later shows up at the next change.
            void readLocalImageHead(file.fsPath).then((head) => {
                if (isDisposed || !head) return;
                setLru(found, key, { size: readImageSize(head.bytes), mtime: head.mtime, fileSize: head.fileSize, checkedAt: Date.now(), revision: 0 }, MAX_CACHED_IMAGES);
                onFound();
            }, () => undefined).finally(() => asking.delete(key));
        }
        return undefined;
    };

    const dispose = () => {
        isDisposed = true;
        controller.abort();
        found.clear();
        asking.clear();
        askedAt.clear();
    };

    return { locate, dispose };
}

// Reads at most MAX_HEADER_BYTES from a regular local file without loading multi-megabyte images into extension host memory.
async function readLocalImageHead(filePath: string): Promise<{ bytes: Buffer; mtime: number; fileSize: number } | undefined> {
    const handle = await open(filePath, 'r');
    try {
        const info = await handle.stat();
        if (!info.isFile() || info.size === 0) return undefined;
        const length = Math.min(info.size, MAX_HEADER_BYTES);
        const buffer = Buffer.allocUnsafe(length);
        const { bytesRead } = await handle.read(buffer, 0, length, 0);
        if (bytesRead === 0) return undefined;
        return {
            bytes: bytesRead === length ? buffer : buffer.subarray(0, bytesRead),
            mtime: info.mtimeMs,
            fileSize: info.size,
        };
    } finally {
        await handle.close();
    }
}

async function refreshLocalImage(file: vscode.Uri, key: string, cached: CachedImage, found: Map<string, CachedImage>, isDisposed: () => boolean, onFound: () => void): Promise<void> {
    const evict = () => {
        found.delete(key);
        onFound();
    };
    try {
        const info = await stat(file.fsPath);
        if (isDisposed()) return;
        if (!info.isFile() || info.size === 0) return evict();
        if (info.mtimeMs === cached.mtime && info.size === cached.fileSize) {
            cached.checkedAt = Date.now();
            return;
        }
        const head = await readLocalImageHead(file.fsPath);
        if (isDisposed()) return;
        if (!head) return evict();
        setLru(found, key, { size: readImageSize(head.bytes), mtime: head.mtime, fileSize: head.fileSize, checkedAt: Date.now(), revision: cached.revision + 1 }, MAX_CACHED_IMAGES);
        onFound();
    } catch {
        if (isDisposed()) return;
        evict();
    }
}

export function stripLocalQueryAndFragment(address: string): string {
    return address.replace(/[?#].*$/, '');
}

// Reads chunks up to MAX_HEADER_BYTES, stopping as soon as image dimensions can be parsed.
async function readHeaderBytes(body: ReadableStream<Uint8Array>): Promise<Uint8Array | undefined> {
    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
        while (total < MAX_HEADER_BYTES) {
            const { value, done } = await reader.read();
            if (done) break;
            if (!value || value.byteLength === 0) continue;
            const take = Math.min(value.byteLength, MAX_HEADER_BYTES - total);
            chunks.push(take === value.byteLength ? value : value.subarray(0, take));
            total += take;
            const combined = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total);
            if (readImageSize(combined)) return combined;
        }
    } finally {
        await reader.cancel().catch(() => undefined);
    }
    if (total === 0) return undefined;
    return chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total);
}

// The address comes from the file being edited and ends up in VS Code's own style sheet, so nothing in it may end the url() it is put in. In a hover, a parenthesis or a | would end it too.
function escapeAddress(address: string): string {
    return address.replace(/["'()\\<>{};|\s]/g, (char) => `%${char.charCodeAt(0).toString(16).padStart(2, '0')}`);
}

// The size that a picture has of its own, as the start of its file gives it. Undefined where the size is not there.
export function readImageSize(bytes: Uint8Array): ImageSize | undefined {
    if (bytes.byteLength === 0) return undefined;
    const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const head = buffer.toString('latin1', 0, Math.min(16, buffer.length));
    try {
        if (head.startsWith('\x89PNG')) return validateImageSize(buffer.readUInt32BE(16), buffer.readUInt32BE(20));
        if (head.startsWith('GIF8')) return validateImageSize(buffer.readUInt16LE(6), buffer.readUInt16LE(8));
        if (head.startsWith('BM')) return validateImageSize(buffer.readInt32LE(18), Math.abs(buffer.readInt32LE(22)));
        if (buffer.length >= 16 && head.startsWith('RIFF')) {
            if (head.endsWith('WEBPVP8X')) return validateImageSize(buffer.readUIntLE(24, 3) + 1, buffer.readUIntLE(27, 3) + 1);
            if (head.endsWith('WEBPVP8L')) return validateImageSize((buffer.readUInt32LE(21) & 0x3fff) + 1, ((buffer.readUInt32LE(21) >> 14) & 0x3fff) + 1);
            if (head.endsWith('WEBPVP8 ')) return validateImageSize(buffer.readUInt16LE(26) & 0x3fff, buffer.readUInt16LE(28) & 0x3fff);
        }
        if (head.startsWith('\xff\xd8')) return readJpegSize(buffer);
    } catch {
        // The file ends before its size.
        return undefined;
    }
    return readSvgSize(buffer);
}

function readJpegSize(buffer: Buffer): ImageSize | undefined {
    // A JPEG is a sequence of 0xff-prefixed markers; scan until a Start of Frame (SOF) marker carries width and height.
    let part = 2;
    while (part < buffer.length) {
        if (buffer[part] !== 0xff) return undefined;
        while (part < buffer.length && buffer[part] === 0xff) part++;
        if (part >= buffer.length) return undefined;
        const type = buffer[part];
        if (type === 0xd9 || type === 0xda) return undefined;
        if (type === 0xd8 || type === 0x01 || (type >= 0xd0 && type <= 0xd7)) {
            part++;
            continue;
        }
        if (part + 2 >= buffer.length) return undefined;
        const length = buffer.readUInt16BE(part + 1);
        if (length < 2) return undefined;
        if (type >= 0xc0 && type <= 0xcf && type !== 0xc4 && type !== 0xc8 && type !== 0xcc) {
            if (length < 7 || part + 7 >= buffer.length) return undefined;
            return validateImageSize(buffer.readUInt16BE(part + 6), buffer.readUInt16BE(part + 4));
        }
        part += 1 + length;
    }
    return undefined;
}

function readSvgSize(buffer: Buffer): ImageSize | undefined {
    const tag = /<svg\b[^>]*>/i.exec(buffer.toString('utf8', 0, Math.min(16384, buffer.length)))?.[0];
    if (!tag) return undefined;
    const width = Number(/\swidth\s*=\s*["']\s*([\d.]+)(?:px)?\s*["']/i.exec(tag)?.[1]);
    const height = Number(/\sheight\s*=\s*["']\s*([\d.]+)(?:px)?\s*["']/i.exec(tag)?.[1]);
    const explicit = validateImageSize(width, height);
    if (explicit) return explicit;
    const viewBox = /\sviewBox\s*=\s*["']\s*[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?[\s,]+[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?[\s,]+([\d.]+(?:e[-+]?\d+)?)[\s,]+([\d.]+(?:e[-+]?\d+)?)\s*["']/i.exec(tag);
    if (!viewBox) return undefined;
    const [boxWidth, boxHeight] = [Number(viewBox[1]), Number(viewBox[2])];
    const box = validateImageSize(boxWidth, boxHeight);
    if (!box) return undefined;
    if (Number.isFinite(width) && width > 0) return validateImageSize(width, width * (box.height / box.width));
    if (Number.isFinite(height) && height > 0) return validateImageSize(height * (box.width / box.height), height);
    return box;
}

function validateImageSize(width: number, height: number): ImageSize | undefined {
    return Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0 ? { width, height } : undefined;
}
