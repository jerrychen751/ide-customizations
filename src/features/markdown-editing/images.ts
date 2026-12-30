import { lookup } from 'node:dns/promises';
import { open, realpath, stat } from 'node:fs/promises';
import { isIP } from 'node:net';
import path from 'node:path';
import * as vscode from 'vscode';
import { setLru, touchLru } from './lru.ts';
import type { ImageHint } from './markup.ts';
import { clampInt } from './styles.ts';

export type RemoteImagesPolicy = 'off' | 'trustedWorkspaces' | 'always';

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

export interface ImageLocatorOptions {
    resolveHost?: (hostname: string) => Promise<string[]> | string[];
}

export function readImageSettings(): ImageSettings {
    const config = vscode.workspace.getConfiguration('ideCustomizations.markdownEditing');
    return {
        imageMaxHeight: clampInt(config.get<unknown>('imageMaxHeight', 600), 600, 0, 100_000),
        imageMaxWidth: clampInt(config.get<unknown>('imageMaxWidth', 0), 0, 0, 100_000),
    };
}

function readRemoteImagesPolicy(): RemoteImagesPolicy {
    const raw = vscode.workspace.getConfiguration('ideCustomizations.markdownEditing').get<unknown>('remoteImages', 'trustedWorkspaces');
    return raw === 'off' || raw === 'always' ? raw : 'trustedWorkspaces';
}

// Computes the effective max-height in pixels, honoring any explicit HTML height attribute capped by user settings.
export function computeEffectiveMaxHeight({ imageMaxHeight }: ImageSettings, hint?: ImageHint): number {
    const htmlHeight = hint?.height !== undefined && Number.isFinite(hint.height) && hint.height > 0 ? Math.floor(hint.height) : 0;
    if (htmlHeight > 0) return imageMaxHeight > 0 ? Math.min(imageMaxHeight, htmlHeight) : htmlHeight;
    return imageMaxHeight;
}

// Computes the target CSS max-width in pixels for a known natural size (or explicit HTML width), without upscaling Markdown images past natural dimensions.
export function computeImageMaxWidth(size: ImageSize | undefined, { imageMaxHeight, imageMaxWidth }: ImageSettings, hint?: ImageHint): number | undefined {
    const htmlWidth = hint?.width !== undefined && Number.isFinite(hint.width) && hint.width > 0 ? Math.floor(hint.width) : undefined;
    const htmlHeight = hint?.height !== undefined && Number.isFinite(hint.height) && hint.height > 0 ? Math.floor(hint.height) : undefined;
    const capWidth = imageMaxWidth > 0 ? imageMaxWidth : Infinity;
    const capHeight = imageMaxHeight > 0 ? imageMaxHeight : Infinity;
    const limitWidth = htmlWidth !== undefined ? Math.min(htmlWidth, capWidth) : capWidth;
    const limitHeight = htmlHeight !== undefined ? Math.min(htmlHeight, capHeight) : capHeight;

    if (!size || !Number.isFinite(size.width) || !Number.isFinite(size.height) || size.width <= 0 || size.height <= 0) {
        if (htmlWidth !== undefined) {
            let maxWidth = limitWidth;
            if (htmlHeight !== undefined && Number.isFinite(limitHeight)) {
                maxWidth = Math.min(maxWidth, Math.floor(limitHeight * (htmlWidth / htmlHeight)));
            }
            return Math.max(1, Math.floor(maxWidth));
        }
        return undefined;
    }

    const ratio = size.width / size.height;
    let maxWidth = htmlWidth !== undefined
        ? limitWidth
        : htmlHeight !== undefined
            ? Math.min(limitWidth, Math.floor(limitHeight * ratio))
            : Math.min(size.width, limitWidth);
    if (Number.isFinite(limitHeight)) maxWidth = Math.min(maxWidth, Math.floor(limitHeight * ratio));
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
    finalHref?: string;
    mtime?: number;
    fileSize?: number;
    checkedAt?: number;
    revision: number;
}

// Maximum bytes read from local or remote image files to parse their dimension headers.
const MAX_HEADER_BYTES = 64 * 1024;
const MAX_REMOTE_WORKSPACE_FILE_BYTES = 10 * 1024 * 1024;
const MAX_CACHED_IMAGES = 500;
const MAX_REDIRECT_HOPS = 5;
const MAX_IMAGE_DIMENSION = 65_536;

function parseIpv6Hextets(address: string): number[] | undefined {
    const zoneIndex = address.indexOf('%');
    const clean = zoneIndex >= 0 ? address.slice(0, zoneIndex) : address;
    const sides = clean.split('::');
    if (sides.length > 2) return undefined;
    const parsePart = (part: string): number[] | undefined => {
        if (part === '') return [];
        const tokens = part.split(':');
        const out: number[] = [];
        for (let i = 0; i < tokens.length; i++) {
            const token = tokens[i]!;
            if (token.includes('.')) {
                if (i !== tokens.length - 1 || isIP(token) !== 4) return undefined;
                const octets = token.split('.').map(Number);
                if (octets.length !== 4) return undefined;
                out.push(((octets[0]! << 8) | octets[1]!), ((octets[2]! << 8) | octets[3]!));
            } else {
                if (!/^[\da-f]{1,4}$/i.test(token)) return undefined;
                out.push(parseInt(token, 16));
            }
        }
        return out;
    };
    const left = parsePart(sides[0]!);
    if (!left) return undefined;
    if (sides.length === 1) return left.length === 8 ? left : undefined;
    const right = parsePart(sides[1]!);
    if (!right || left.length + right.length >= 8) return undefined;
    return [...left, ...Array.from({ length: 8 - left.length - right.length }, () => 0), ...right];
}

function isBlockedIpv4(address: string): boolean {
    const octets = address.split('.').map(Number);
    if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
    const [a, b] = octets as [number, number, number, number];
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 198 && (b === 18 || b === 19)) return true;
    if (a >= 224) return true;
    return false;
}

export function isBlockedIpAddress(address: string): boolean {
    const lower = address.trim().toLowerCase().replace(/^\[|\]$/g, '');
    const family = isIP(lower.split('%')[0] ?? lower);
    if (family === 4) return isBlockedIpv4(lower);
    if (family === 6) {
        const h = parseIpv6Hextets(lower);
        if (!h) return true;
        const zeroPrefix = (count: number) => h.slice(0, count).every((v) => v === 0);
        // Unspecified (::/128), loopback (::1/128), IPv4-compatible (::/96).
        if (zeroPrefix(6)) return true;
        // IPv4-mapped (::ffff:0:0/96) and IPv4-translated (::ffff:0:0:0/96).
        if ((zeroPrefix(5) && h[5] === 0xffff) || (zeroPrefix(4) && h[4] === 0xffff && h[5] === 0)) {
            const hi = h[6]!;
            const lo = h[7]!;
            return isBlockedIpv4(`${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`);
        }
        // NAT64 well-known (64:ff9b::/96) and local (64:ff9b:1::/48).
        if (h[0] === 0x0064 && h[1] === 0xff9b && (h[2] === 0x0001 || (h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0))) return true;
        // Discard (100::/64) and 6to4 (2002::/16).
        if ((h[0] === 0x0100 && h[1] === 0 && h[2] === 0 && h[3] === 0) || h[0] === 0x2002) return true;
        // ULA (fc00::/7), link-local (fe80::/10), deprecated site-local (fec0::/10), multicast (ff00::/8).
        if ((h[0]! & 0xfe00) === 0xfc00) return true;
        if ((h[0]! & 0xffc0) === 0xfe80) return true;
        if ((h[0]! & 0xffc0) === 0xfec0) return true;
        if ((h[0]! & 0xff00) === 0xff00) return true;
        return false;
    }
    return true;
}

function isBlockedHostname(hostname: string): boolean {
    const clean = hostname.trim().toLowerCase().replace(/\.$/, '');
    if (!clean || clean === 'localhost' || clean.endsWith('.localhost') || clean.endsWith('.local') || clean.endsWith('.internal')) return true;
    const bare = clean.replace(/^\[|\]$/g, '');
    if (isIP(bare) !== 0) return isBlockedIpAddress(bare);
    return false;
}

async function resolveHostDefault(hostname: string): Promise<string[]> {
    const records = await lookup(hostname, { all: true, verbatim: true });
    return records.map(({ address }) => address);
}

// Gives the addresses the window can load an image from. The image is looked for first, and onFound runs when it turns out to be there or changes on disk.
export function createImageLocator(onFound: () => void, options: ImageLocatorOptions = {}): ImageLocator {
    const found = new Map<string, CachedImage>();
    const asking = new Set<string>();
    const askedAt = new Map<string, number>();
    const dnsCache = new Map<string, { safe: boolean; at: number }>();
    const controller = new AbortController();
    let isDisposed = false;
    const resolveHost = options.resolveHost ?? resolveHostDefault;

    const verifyRemoteUrl = async (rawUrl: string): Promise<URL | undefined> => {
        if (!URL.canParse(rawUrl)) return undefined;
        const parsed = new URL(rawUrl);
        if (parsed.protocol !== 'https:') return undefined;
        const host = parsed.hostname;
        if (isBlockedHostname(host)) return undefined;
        const bare = host.replace(/^\[|\]$/g, '');
        if (isIP(bare) !== 0) return parsed;
        const cached = dnsCache.get(host);
        if (cached && Date.now() - cached.at < 60_000) return cached.safe ? parsed : undefined;
        try {
            const addresses = await resolveHost(host);
            const safe = addresses.length > 0 && addresses.every((addr) => !isBlockedIpAddress(addr));
            setLru(dnsCache, host, { safe, at: Date.now() }, 200);
            return safe ? parsed : undefined;
        } catch {
            return undefined;
        }
    };

    const fetchSafeRemoteHeader = async (initialHref: string): Promise<{ bytes: Uint8Array; isExplicitImage: boolean; finalHref: string } | undefined> => {
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)]);
        let currentHref = initialHref;
        for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
            const safeUrl = await verifyRemoteUrl(currentHref);
            if (!safeUrl || isDisposed) return undefined;
            const response = await fetch(safeUrl.href, { signal, redirect: 'manual' });
            if (isDisposed) {
                await response.body?.cancel().catch(() => undefined);
                return undefined;
            }
            if (response.status >= 300 && response.status < 400) {
                const location = response.headers.get('location');
                await response.body?.cancel().catch(() => undefined);
                if (!location || hop === MAX_REDIRECT_HOPS) return undefined;
                try {
                    currentHref = new URL(location, safeUrl).href;
                } catch {
                    return undefined;
                }
                continue;
            }
            const contentType = (response.headers.get('content-type') ?? '').trim();
            const isExplicitImage = /^image\//i.test(contentType);
            const isOctetStream = contentType === '' || /^application\/octet-stream\b/i.test(contentType);
            if (!response.ok || (!isExplicitImage && !isOctetStream)) {
                await response.body?.cancel().catch(() => undefined);
                return undefined;
            }
            const bytes = response.body ? await readHeaderBytes(response.body) : undefined;
            if (isDisposed || !bytes || bytes.byteLength === 0) return undefined;
            return { bytes, isExplicitImage, finalHref: safeUrl.href };
        }
        return undefined;
    };

    const locate = (document: vscode.TextDocument, address: string, allowRemoteFetch: boolean | (() => boolean) = true): LocatedImage | undefined => {
        if (isDisposed) return undefined;
        if (/^https:/i.test(address)) {
            if (!URL.canParse(address)) return undefined;
            const parsed = new URL(address);
            if (isBlockedHostname(parsed.hostname)) return undefined;
            const isUntrusted = vscode.workspace.isTrusted === false;
            const remotePolicy = readRemoteImagesPolicy();
            const isRemoteAllowed = remotePolicy === 'always' || (remotePolicy === 'trustedWorkspaces' && !isUntrusted);
            if (!isRemoteAllowed) return undefined;
            const { href } = parsed;
            const cached = touchLru(found, href);
            if (cached) {
                const resolvedHref = cached.finalHref ?? href;
                return { uri: escapeAddress(resolvedHref), cssAddress: escapeAddress(resolvedHref), iconUri: vscode.Uri.parse(resolvedHref), size: cached.size, revision: cached.revision };
            }
            const allowed = typeof allowRemoteFetch === 'function' ? allowRemoteFetch() : allowRemoteFetch;
            if (!allowed) return undefined;
            // An image that did not load is left alone for a minute.
            if (Date.now() - (askedAt.get(href) ?? -Infinity) > 60_000) {
                setLru(askedAt, href, Date.now(), MAX_CACHED_IMAGES);
                void fetchSafeRemoteHeader(href).then((result) => {
                    if (isDisposed || !result) return;
                    const size = readImageSize(result.bytes);
                    // Non-image content types (or missing headers) must prove valid image magic bytes.
                    if (!result.isExplicitImage && !size) return;
                    setLru(found, href, { size, finalHref: result.finalHref, revision: 0 }, MAX_CACHED_IMAGES);
                    onFound();
                }).catch(() => undefined);
            }
            return undefined;
        }
        if (/^[a-z][a-z\d+.-]*:/i.test(address)) return undefined;
        // Strip URL fragment/query (e.g. diagram.svg#dark, img.png?v=1) before decoding percent-escapes so literal %23/%3F stay intact.
        const cleanAddress = stripLocalQueryAndFragment(address);
        if (!cleanAddress) return undefined;
        let decodedPath = cleanAddress;
        try {
            decodedPath = decodeURIComponent(cleanAddress);
        } catch {
            // A bare % is allowed in a file name, so an address that cannot be decoded is taken as it is written.
        }
        // Reject Windows absolute drive paths or UNC paths in Markdown links; normalize relative backslashes to forward slashes.
        if (/^(?:[A-Za-z]:[/\\]|\\\\)/.test(decodedPath)) return undefined;
        const normalizedPath = decodedPath.replaceAll('\\', '/');
        const workspaceRoot = vscode.workspace.getWorkspaceFolder(document.uri)?.uri;
        const docDir = vscode.Uri.joinPath(document.uri, '..');
        const root = normalizedPath.startsWith('/') ? workspaceRoot : docDir;
        if (!root) return undefined;
        const file = vscode.Uri.joinPath(root, normalizedPath);
        if (file.scheme !== document.uri.scheme) return undefined;
        const isLocalFile = file.scheme === 'file';
        const isUntrusted = vscode.workspace.isTrusted === false;
        const boundaryRoot = workspaceRoot ?? docDir;
        if (isUntrusted && !isUriWithinRoot(boundaryRoot, file)) return undefined;

        const key = file.toString();
        const cached = touchLru(found, key);
        if (cached) {
            // Periodically re-stat cached local files so disk edits, replacements, or deletions update live.
            if (isLocalFile && !asking.has(key) && Date.now() - (cached.checkedAt ?? 0) > 2_000) {
                asking.add(key);
                void refreshLocalImage(file, key, cached, found, isUntrusted ? boundaryRoot.fsPath : undefined, () => isDisposed, onFound).finally(() => asking.delete(key));
            }
            const cacheBust = cached.mtime ? `?t=${cached.mtime}` : '';
            const authorityPrefix = file.authority ? `/${encodeURIComponent(file.authority)}` : '';
            const cssAddress = isLocalFile
                ? `vscode-file://vscode-app${authorityPrefix}${escapeAddress(encodeURI(file.path).replace(/[?#]/g, encodeURIComponent))}${cacheBust}`
                : escapeAddress(key);
            return {
                uri: escapeAddress(key),
                cssAddress,
                iconUri: file,
                size: cached.size,
                revision: cached.revision,
            };
        }
        // A window loads only these types from a disk.
        if (!asking.has(key) && /\.(svg|png|jpe?g|gif|bmp|webp)$/i.test(normalizedPath)) {
            asking.add(key);
            // Nothing is remembered about a missing file, so one that is added later shows up at the next change.
            const readPromise = isLocalFile
                ? readLocalImageHead(file.fsPath, isUntrusted ? boundaryRoot.fsPath : undefined)
                : readWorkspaceFsImageHead(file);
            void readPromise.then((head) => {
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
        dnsCache.clear();
    };

    return { locate, dispose };
}

export function isUriWithinRoot(root: vscode.Uri, candidate: vscode.Uri): boolean {
    if (root.scheme !== candidate.scheme || root.authority !== candidate.authority) return false;
    const rootPath = root.path.replace(/\/+$/, '');
    return candidate.path === rootPath || candidate.path.startsWith(`${rootPath}/`);
}

async function isRealPathWithinRoot(rootFsPath: string, candidateFsPath: string): Promise<boolean> {
    try {
        const [realRoot, realCandidate] = await Promise.all([realpath(rootFsPath), realpath(candidateFsPath)]);
        const rel = path.relative(realRoot, realCandidate);
        return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
    } catch {
        return false;
    }
}

// Reads at most MAX_HEADER_BYTES from a regular local file without loading multi-megabyte images into extension host memory.
async function readLocalImageHead(filePath: string, confineRootFsPath?: string): Promise<{ bytes: Buffer; mtime: number; fileSize: number } | undefined> {
    if (confineRootFsPath !== undefined && !(await isRealPathWithinRoot(confineRootFsPath, filePath))) return undefined;
    // Check stat() before open() so POSIX FIFOs/named pipes cannot block a libuv thread in open().
    const preInfo = await stat(filePath);
    if (!preInfo.isFile() || preInfo.size === 0) return undefined;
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

async function readWorkspaceFsImageHead(file: vscode.Uri): Promise<{ bytes: Buffer; mtime: number; fileSize: number } | undefined> {
    const info = await vscode.workspace.fs.stat(file);
    if ((info.type & vscode.FileType.File) === 0 || info.size === 0 || info.size > MAX_REMOTE_WORKSPACE_FILE_BYTES) return undefined;
    const data = await vscode.workspace.fs.readFile(file);
    if (data.byteLength === 0) return undefined;
    const slice = data.byteLength > MAX_HEADER_BYTES ? data.subarray(0, MAX_HEADER_BYTES) : data;
    return { bytes: Buffer.from(slice.buffer, slice.byteOffset, slice.byteLength), mtime: info.mtime, fileSize: info.size };
}

async function refreshLocalImage(file: vscode.Uri, key: string, cached: CachedImage, found: Map<string, CachedImage>, confineRootFsPath: string | undefined, isDisposed: () => boolean, onFound: () => void): Promise<void> {
    const evict = () => {
        found.delete(key);
        onFound();
    };
    try {
        if (confineRootFsPath !== undefined && !(await isRealPathWithinRoot(confineRootFsPath, file.fsPath))) return evict();
        const info = await stat(file.fsPath);
        if (isDisposed()) return;
        if (!info.isFile() || info.size === 0) return evict();
        if (info.mtimeMs === cached.mtime && info.size === cached.fileSize) {
            cached.checkedAt = Date.now();
            return;
        }
        const head = await readLocalImageHead(file.fsPath, confineRootFsPath);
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
    return address.replace(/["'()\\<>{};| \t\r\n\f\v]/g, (char) => `%${char.charCodeAt(0).toString(16).padStart(2, '0')}`);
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
    return Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0 && width <= MAX_IMAGE_DIMENSION && height <= MAX_IMAGE_DIMENSION ? { width, height } : undefined;
}
