import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, truncate, unlink, utimes, writeFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

// Minimal in-memory vscode shim so images.ts, image-zones.ts, and draw.ts helpers can be unit-tested directly under node --test.
const configStore = new Map<string, Record<string, unknown>>();
const events: string[] = [];
const visibleTextEditors: unknown[] = [];
const openTextDocuments: unknown[] = [];
let activeTextEditor: unknown;
let showTextDocumentImpl: ((document: unknown, options: unknown) => Promise<unknown>) | undefined;

class MockPosition {
    line: number;
    character: number;
    constructor(line: number, character: number) {
        this.line = line;
        this.character = character;
    }
}

class MockRange {
    start: MockPosition;
    end: MockPosition;
    constructor(startLineOrPos: number | MockPosition, startCharOrEnd: number | MockPosition, endLine?: number, endChar?: number) {
        if (typeof startLineOrPos === 'number') {
            this.start = new MockPosition(startLineOrPos, startCharOrEnd as number);
            this.end = new MockPosition(endLine!, endChar!);
        } else {
            this.start = startLineOrPos;
            this.end = startCharOrEnd as MockPosition;
        }
    }
}

class MockSelection extends MockRange {
    anchor: MockPosition;
    active: MockPosition;
    constructor(anchor: MockPosition, active: MockPosition) {
        super(anchor, active);
        this.anchor = anchor;
        this.active = active;
    }
}

class MockUri {
    scheme: string;
    path: string;
    private raw: string;
    constructor(raw: string, scheme = 'file', path = raw) {
        this.raw = raw;
        this.scheme = scheme;
        this.path = path;
    }
    get fsPath(): string {
        return this.path;
    }
    toString(): string {
        return this.raw;
    }
    static parse(value: string): MockUri {
        const scheme = value.split(':', 1)[0] || 'file';
        return new MockUri(value, scheme, value);
    }
    static file(filePath: string): MockUri {
        return new MockUri(`file://${filePath}`, 'file', filePath);
    }
    static joinPath(base: MockUri, ...parts: string[]): MockUri {
        const normalizedBase = base.path.replaceAll('\\', '/');
        const segments = normalizedBase.split('/').filter(Boolean);
        for (const part of parts) {
            for (const segment of part.replaceAll('\\', '/').split('/')) {
                if (!segment || segment === '.') continue;
                if (segment === '..') segments.pop();
                else segments.push(segment);
            }
        }
        const joined = `/${segments.join('/')}`;
        return new MockUri(`${base.scheme}://${joined}`, base.scheme, joined);
    }
}

interface MockThread {
    uri: MockUri;
    range: MockRange;
    comments: unknown[];
    collapsibleState: number;
    canReply: boolean;
    state: number;
    disposed: boolean;
    disposeCount: number;
    dispose: () => void;
}

const createdControllers: { id: string; label: string; commentingRangeProvider?: unknown; threads: MockThread[]; disposed: boolean }[] = [];
const createdDecorationTypes: { options: unknown; disposed: boolean }[] = [];
const registeredCommands = new Map<string, (...args: unknown[]) => unknown>();
const shownDocuments: { document: unknown; options: unknown }[] = [];

const vscodeMock = {
    Position: MockPosition,
    Range: MockRange,
    Selection: MockSelection,
    Uri: MockUri,
    Disposable: {
        from(...items: { dispose: () => void }[]) {
            return {
                dispose() {
                    for (const item of items) item.dispose();
                },
            };
        },
    },
    ThemeColor: class {
        id: string;
        constructor(id: string) {
            this.id = id;
        }
    },
    MarkdownString: class {
        value: string;
        constructor(value = '') {
            this.value = value;
        }
    },
    DecorationRangeBehavior: { ClosedClosed: 1, OpenClosed: 2, ClosedOpen: 3, OpenOpen: 0 },
    CommentMode: { Editing: 0, Preview: 1 },
    CommentThreadCollapsibleState: { Collapsed: 0, Expanded: 1 },
    CommentThreadState: { Unresolved: 0, Resolved: 1 },
    commands: {
        registerCommand(id: string, callback: (...args: unknown[]) => unknown) {
            registeredCommands.set(id, callback);
            return {
                dispose() {
                    if (registeredCommands.get(id) === callback) registeredCommands.delete(id);
                },
            };
        },
    },
    window: {
        get visibleTextEditors() {
            return visibleTextEditors;
        },
        get activeTextEditor() {
            return activeTextEditor;
        },
        async showTextDocument(document: unknown, options: unknown) {
            shownDocuments.push({ document, options });
            if (showTextDocumentImpl) return showTextDocumentImpl(document, options);
            const viewColumn = (options as { viewColumn?: number } | undefined)?.viewColumn;
            return visibleTextEditors.find((candidate) => (candidate as { document: unknown; viewColumn?: number }).document === document && (viewColumn === undefined || (candidate as { viewColumn?: number }).viewColumn === viewColumn))
                ?? { document, selection: undefined };
        },
        createTextEditorDecorationType(options: unknown) {
            const record = { options, disposed: false };
            createdDecorationTypes.push(record);
            const css = typeof (options as { textDecoration?: string }).textDecoration === 'string'
                ? (options as { textDecoration: string }).textDecoration
                : '';
            if (css.includes('max-height:')) events.push(`css:${css}`);
            return {
                key: `mock-${createdDecorationTypes.length}`,
                dispose() {
                    record.disposed = true;
                },
            };
        },
    },
    comments: {
        createCommentController(id: string, label: string) {
            const record = { id, label, commentingRangeProvider: undefined as unknown, threads: [] as MockThread[], disposed: false };
            createdControllers.push(record);
            return {
                id,
                label,
                get commentingRangeProvider() {
                    return record.commentingRangeProvider;
                },
                set commentingRangeProvider(value: unknown) {
                    record.commentingRangeProvider = value;
                },
                createCommentThread(uri: MockUri, range: MockRange, comments: unknown[]) {
                    events.push(`thread:create:${range.start.line}`);
                    const thread: MockThread = {
                        uri,
                        range,
                        comments,
                        collapsibleState: 0,
                        canReply: true,
                        state: 0,
                        disposed: false,
                        disposeCount: 0,
                        dispose() {
                            this.disposed = true;
                            this.disposeCount++;
                            events.push(`thread:dispose:${this.range.start.line}`);
                        },
                    };
                    record.threads.push(thread);
                    return thread;
                },
                dispose() {
                    record.disposed = true;
                },
            };
        },
    },
    env: { appName: 'Antigravity IDE' },
    workspace: {
        isTrusted: true,
        get textDocuments() {
            return openTextDocuments;
        },
        getConfiguration(section?: string, scope?: unknown) {
            if (section === 'ideCustomizations.markdownEditing') assert.equal(scope, undefined, 'window-scoped markdownEditing settings must not be queried with a resource scope');
            const sectionValues = configStore.get(section ?? '') ?? {};
            return {
                get<T>(key: string, defaultValue?: T): T {
                    return (key in sectionValues ? sectionValues[key] : defaultValue) as T;
                },
            };
        },
        getWorkspaceFolder(uri: MockUri) {
            const dir = uri.path.slice(0, uri.path.lastIndexOf('/')) || '/';
            return { uri: MockUri.file(dir) };
        },
    },
};

const vscodeUrl = 'data:text/javascript,export default globalThis.__vscodeMock;';
(globalThis as Record<string, unknown>).__vscodeMock = vscodeMock;

registerHooks({
    resolve(specifier, context, nextResolve) {
        if (specifier === 'vscode') return { url: vscodeUrl, shortCircuit: true };
        return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
        if (url === vscodeUrl) {
            const names = Object.keys(vscodeMock);
            const exports = names.map((name) => `export const ${name} = globalThis.__vscodeMock.${name};`).join('\n');
            return { format: 'module', source: `${exports}\nexport default globalThis.__vscodeMock;`, shortCircuit: true };
        }
        return nextLoad(url, context);
    },
});

const { computeEffectiveMaxHeight, computeHoverWidth, computeImageMaxWidth, createImageLocator, readImageSettings, readImageSize, stripLocalQueryAndFragment } = await import('../src/features/markdown-editing/images.ts');
const {
    buildImageKey,
    canUseInlineCommentZones,
    computeImageIndent,
    computeZoneCompensation,
    createImageZones,
    planThreadReconciliation,
    selectTargetEditor,
} = await import('../src/features/markdown-editing/image-zones.ts');
const { drawMarkup, measureBlankSpace } = await import('../src/features/markdown-editing/draw.ts');
const { collectMarkup } = await import('../src/features/markdown-editing/markup.ts');

function makePng(width: number, height: number, totalBytes = 24): Buffer {
    const buf = Buffer.alloc(Math.max(24, totalBytes));
    buf.write('\x89PNG\r\n\x1a\n', 0, 'latin1');
    buf.writeUInt32BE(width, 16);
    buf.writeUInt32BE(height, 20);
    return buf;
}

function makeGif(width: number, height: number, version = 'GIF89a'): Buffer {
    const buf = Buffer.alloc(10);
    buf.write(version, 0, 'latin1');
    buf.writeUInt16LE(width, 6);
    buf.writeUInt16LE(height, 8);
    return buf;
}

function makeBmp(width: number, height: number): Buffer {
    const buf = Buffer.alloc(26);
    buf.write('BM', 0, 'latin1');
    buf.writeInt32LE(width, 18);
    buf.writeInt32LE(height, 22);
    return buf;
}

function makeJpeg(width: number, height: number, sofMarker = 0xc0): Buffer {
    const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x08, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
    const sof = Buffer.alloc(11);
    sof[0] = 0xff;
    sof[1] = 0xff;
    sof[2] = sofMarker;
    sof.writeUInt16BE(8, 3);
    sof[5] = 8;
    sof.writeUInt16BE(height, 6);
    sof.writeUInt16BE(width, 8);
    return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, sof]);
}

function makeWebpVp8x(width: number, height: number): Buffer {
    const buf = Buffer.alloc(30);
    buf.write('RIFF', 0, 'latin1');
    buf.write('WEBPVP8X', 8, 'latin1');
    buf.writeUIntLE(width - 1, 24, 3);
    buf.writeUIntLE(height - 1, 27, 3);
    return buf;
}

function makeWebpVp8l(width: number, height: number): Buffer {
    const buf = Buffer.alloc(25);
    buf.write('RIFF', 0, 'latin1');
    buf.write('WEBPVP8L', 8, 'latin1');
    const packed = ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14);
    buf.writeUInt32LE(packed >>> 0, 21);
    return buf;
}

function makeWebpVp8(width: number, height: number): Buffer {
    const buf = Buffer.alloc(30);
    buf.write('RIFF', 0, 'latin1');
    buf.write('WEBPVP8 ', 8, 'latin1');
    buf.writeUInt16LE(width & 0x3fff, 26);
    buf.writeUInt16LE(height & 0x3fff, 28);
    return buf;
}

async function waitForCondition(predicate: () => boolean, attempts = 50): Promise<void> {
    for (let i = 0; i < attempts; i++) {
        if (predicate()) return;
        await new Promise((resolve) => setTimeout(resolve, 5));
    }
}

test('readImageSize parses PNG, JPEG, GIF, BMP, and WebP headers', () => {
    assert.deepEqual(readImageSize(makePng(1280, 720)), { width: 1280, height: 720 });
    assert.deepEqual(readImageSize(makeJpeg(1920, 1080, 0xc0)), { width: 1920, height: 1080 });
    assert.deepEqual(readImageSize(makeJpeg(640, 480, 0xc2)), { width: 640, height: 480 });
    assert.deepEqual(readImageSize(makeGif(320, 240, 'GIF87a')), { width: 320, height: 240 });
    assert.deepEqual(readImageSize(makeGif(800, 600, 'GIF89a')), { width: 800, height: 600 });
    assert.deepEqual(readImageSize(makeBmp(512, 256)), { width: 512, height: 256 });
    assert.deepEqual(readImageSize(makeBmp(512, -256)), { width: 512, height: 256 });
    assert.deepEqual(readImageSize(makeWebpVp8x(1024, 768)), { width: 1024, height: 768 });
    assert.deepEqual(readImageSize(makeWebpVp8l(400, 300)), { width: 400, height: 300 });
    assert.deepEqual(readImageSize(makeWebpVp8(640, 360)), { width: 640, height: 360 });
});

test('readImageSize parses SVG explicit dimensions, viewBox-only, and partial attributes', () => {
    assert.deepEqual(readImageSize(Buffer.from('<svg width="400" height="250"></svg>')), { width: 400, height: 250 });
    assert.deepEqual(readImageSize(Buffer.from("<svg width='320px' height='180px'></svg>")), { width: 320, height: 180 });
    assert.deepEqual(readImageSize(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 450"></svg>')), { width: 800, height: 450 });
    assert.deepEqual(readImageSize(Buffer.from('<svg viewBox="-10, -20, 120.5, 60.25"></svg>')), { width: 120.5, height: 60.25 });
    assert.deepEqual(readImageSize(Buffer.from('<svg width="100%" viewBox="0 0 600 300"></svg>')), { width: 600, height: 300 });
    assert.deepEqual(readImageSize(Buffer.from('<svg width="300" viewBox="0 0 600 400"></svg>')), { width: 300, height: 200 });
    assert.deepEqual(readImageSize(Buffer.from('<svg height="200" viewBox="0 0 600 400"></svg>')), { width: 300, height: 200 });
});

test('readImageSize rejects corrupt, truncated, short SOF, and zero-size inputs safely', () => {
    assert.equal(readImageSize(Buffer.alloc(0)), undefined);
    assert.equal(readImageSize(Buffer.from('not an image')), undefined);
    assert.equal(readImageSize(makePng(0, 100)), undefined);
    assert.equal(readImageSize(makePng(100, 0)), undefined);
    assert.equal(readImageSize(makePng(100, 100).subarray(0, 18)), undefined);
    assert.equal(readImageSize(makeGif(0, 50)), undefined);
    assert.equal(readImageSize(makeBmp(-10, 50)), undefined);
    assert.equal(readImageSize(makeJpeg(0, 100)), undefined);
    assert.equal(readImageSize(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x08, 0x08, 0x00, 0x64, 0x00, 0x64])), undefined);
    assert.equal(readImageSize(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x01, 0x00, 0x00])), undefined);
    assert.equal(readImageSize(Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x04, 0x08, 0x00, 0x64, 0x00, 0x64])), undefined);
    assert.equal(readImageSize(Buffer.from([0xff, 0xd8, 0xff, 0xda, 0x00, 0x02])), undefined);
    assert.equal(readImageSize(Buffer.from('<svg viewBox="0 0 0 100"></svg>')), undefined);
    assert.equal(readImageSize(Buffer.from('<svg width="0" height="0"></svg>')), undefined);
});

test('createImageLocator reads head-only local files, bumps revision on edit, evicts truncated/deleted files, rejects directories, aborts fetches on dispose, and bounds LRU cache', async () => {
    assert.equal(stripLocalQueryAndFragment('diagram.svg#dark'), 'diagram.svg');
    assert.equal(stripLocalQueryAndFragment('photo.png?v=2#top'), 'photo.png');
    assert.equal(stripLocalQueryAndFragment('a%23b.png#frag'), 'a%23b.png');

    const tempDir = await mkdtemp(join(tmpdir(), 'ide-customizations-img-'));
    const originalNow = Date.now;
    const originalFetch = globalThis.fetch;
    let fakeNow = originalNow();
    Date.now = () => fakeNow;

    try {
        const bigPngPath = join(tempDir, 'big.png');
        const svgPath = join(tempDir, 'diagram.svg');
        const spacedPath = join(tempDir, 'my diagram.png');
        const dirPngPath = join(tempDir, 'folder.png');
        await writeFile(bigPngPath, makePng(1600, 900, 200 * 1024));
        await writeFile(svgPath, '<svg viewBox="0 0 300 150"></svg>');
        await writeFile(spacedPath, makePng(640, 480));
        await mkdir(dirPngPath);

        let foundCalls = 0;
        const locator = createImageLocator(() => { foundCalls++; }, { resolveHost: () => ['93.184.216.34'] });
        const doc = { uri: MockUri.file(join(tempDir, 'doc.md')) } as never;

        try {
            // Head-only read on >128 KB PNG, query/fragment stripping, percent-encoded space, and directory rejection.
            assert.equal(locator.locate(doc, 'big.png'), undefined);
            assert.equal(locator.locate(doc, 'diagram.svg#dark'), undefined);
            assert.equal(locator.locate(doc, 'my%20diagram.png?v=1'), undefined);
            assert.equal(locator.locate(doc, 'folder.png'), undefined);
            await waitForCondition(() => foundCalls >= 3);

            const big = locator.locate(doc, 'big.png');
            assert.deepEqual(big?.size, { width: 1600, height: 900 });
            assert.equal(big?.revision, 0);
            assert.deepEqual(locator.locate(doc, 'diagram.svg#dark')?.size, { width: 300, height: 150 });
            assert.deepEqual(locator.locate(doc, 'my%20diagram.png?v=1')?.size, { width: 640, height: 480 });
            // Directory with .png suffix must be rejected.
            assert.equal(locator.locate(doc, 'folder.png'), undefined);

            // Editing local PNG on disk after TTL bumps revision and updates size.
            const callsBeforeEdit = foundCalls;
            await writeFile(bigPngPath, makePng(800, 400, 150 * 1024));
            await utimes(bigPngPath, new Date(fakeNow + 10_000), new Date(fakeNow + 10_000));
            fakeNow += 3_000;
            locator.locate(doc, 'big.png');
            await waitForCondition(() => foundCalls > callsBeforeEdit);
            const edited = locator.locate(doc, 'big.png');
            assert.deepEqual(edited?.size, { width: 800, height: 400 });
            assert.equal(edited?.revision, 1);

            // Truncating local file to 0 bytes evicts it from cache.
            const callsBeforeTruncate = foundCalls;
            await truncate(bigPngPath, 0);
            fakeNow += 3_000;
            locator.locate(doc, 'big.png');
            await waitForCondition(() => foundCalls > callsBeforeTruncate);
            assert.equal(locator.locate(doc, 'big.png'), undefined);

            // Deleting local file evicts it from cache.
            const callsBeforeDelete = foundCalls;
            await unlink(spacedPath);
            fakeNow += 3_000;
            locator.locate(doc, 'my%20diagram.png?v=1');
            await waitForCondition(() => foundCalls > callsBeforeDelete);
            assert.equal(locator.locate(doc, 'my%20diagram.png?v=1'), undefined);

            // 0-byte 200 OK remote response must not be cached as found.
            const callsBeforeEmptyRemote = foundCalls;
            globalThis.fetch = (async () => new Response(new Uint8Array(0), { status: 200, headers: { 'content-type': 'image/png' } })) as typeof fetch;
            assert.equal(locator.locate(doc, 'https://example.com/empty.png'), undefined);
            await new Promise((resolve) => setTimeout(resolve, 20));
            assert.equal(foundCalls, callsBeforeEmptyRemote);
            assert.equal(locator.locate(doc, 'https://example.com/empty.png'), undefined);

            // allowRemoteFetch=false or lazy callback returning false skips network fetch for uncached https URLs.
            let deferredFetches = 0;
            globalThis.fetch = (async () => {
                deferredFetches++;
                return new Response(new Uint8Array(makePng(10, 10)), { status: 200, headers: { 'content-type': 'image/png' } });
            }) as typeof fetch;
            assert.equal(locator.locate(doc, 'https://example.com/offscreen.png', () => false), undefined);
            assert.equal(deferredFetches, 0);

            // 500-entry LRU bound: cache 505 distinct remote URLs (touching url-0 so it stays hot while url-1 is evicted).
            const pngBytes = makePng(100, 50);
            globalThis.fetch = (async () => new Response(new Uint8Array(pngBytes), { status: 200, headers: { 'content-type': 'image/png' } })) as typeof fetch;
            const lruStart = foundCalls;
            for (let i = 0; i < 499; i++) locator.locate(doc, `https://example.com/img-${i}.png`);
            await waitForCondition(() => foundCalls >= lruStart + 499, 100);
            // Touch img-0 so it moves to MRU before inserting more entries past 500.
            assert.deepEqual(locator.locate(doc, 'https://example.com/img-0.png')?.size, { width: 100, height: 50 });
            const lruOverflowStart = foundCalls;
            for (let i = 499; i < 505; i++) locator.locate(doc, `https://example.com/img-${i}.png`);
            await waitForCondition(() => foundCalls >= lruOverflowStart + 6, 100);
            assert.deepEqual(locator.locate(doc, 'https://example.com/img-0.png')?.size, { width: 100, height: 50 });
            // img-1 was oldest untouched and must have been evicted (returns undefined synchronously).
            assert.equal(locator.locate(doc, 'https://example.com/img-1.png'), undefined);
        } finally {
            locator.dispose();
        }

        // dispose() aborts in-flight remote fetch and suppresses post-dispose onFound().
        let capturedSignal: AbortSignal | undefined;
        let resolveFetch: ((response: Response) => void) | undefined;
        let postDisposeCalls = 0;
        const abortLocator = createImageLocator(() => { postDisposeCalls++; }, { resolveHost: () => ['93.184.216.34'] });
        globalThis.fetch = ((_url: unknown, init?: RequestInit) => {
            capturedSignal = init?.signal ?? undefined;
            return new Promise<Response>((resolve) => {
                resolveFetch = resolve;
            });
        }) as typeof fetch;
        assert.equal(abortLocator.locate(doc, 'https://example.com/slow.png'), undefined);
        await waitForCondition(() => capturedSignal !== undefined);
        assert.ok(capturedSignal);
        assert.equal(capturedSignal.aborted, false);
        abortLocator.dispose();
        assert.equal(capturedSignal.aborted, true);
        resolveFetch?.(new Response(new Uint8Array(makePng(10, 10)), { status: 200, headers: { 'content-type': 'image/png' } }));
        await new Promise((resolve) => setTimeout(resolve, 20));
        assert.equal(postDisposeCalls, 0);
    } finally {
        Date.now = originalNow;
        globalThis.fetch = originalFetch;
        await rm(tempDir, { recursive: true, force: true });
    }
});

test('computeImageMaxWidth scales wide, tall, tiny, capped, and unlimited images without upscaling', () => {
    assert.equal(computeImageMaxWidth({ width: 1600, height: 400 }, { imageMaxHeight: 600, imageMaxWidth: 0 }), 1600);
    assert.equal(computeImageMaxWidth({ width: 800, height: 1600 }, { imageMaxHeight: 600, imageMaxWidth: 0 }), 300);
    assert.equal(computeImageMaxWidth({ width: 48, height: 48 }, { imageMaxHeight: 600, imageMaxWidth: 0 }), 48);
    assert.equal(computeImageMaxWidth({ width: 48, height: 48 }, { imageMaxHeight: 600, imageMaxWidth: 500 }), 48);
    assert.equal(computeImageMaxWidth({ width: 1200, height: 800 }, { imageMaxHeight: 600, imageMaxWidth: 500 }), 500);
    assert.equal(computeImageMaxWidth({ width: 1200, height: 800 }, { imageMaxHeight: 200, imageMaxWidth: 500 }), 300);
    assert.equal(computeImageMaxWidth({ width: 800, height: 1600 }, { imageMaxHeight: 0, imageMaxWidth: 0 }), 800);
    assert.equal(computeImageMaxWidth({ width: 800, height: 1600 }, { imageMaxHeight: 0, imageMaxWidth: 400 }), 400);
    assert.equal(computeImageMaxWidth({ width: 10, height: 10000 }, { imageMaxHeight: 600, imageMaxWidth: 0 }), 1);
    assert.equal(computeImageMaxWidth(undefined, { imageMaxHeight: 600, imageMaxWidth: 0 }), undefined);
    assert.equal(computeImageMaxWidth({ width: 0, height: 100 }, { imageMaxHeight: 600, imageMaxWidth: 0 }), undefined);
});

test('computeHoverWidth, computeZoneCompensation, computeImageIndent, and buildImageKey', () => {
    assert.equal(computeHoverWidth({ width: 1200, height: 800 }, { imageMaxHeight: 600, imageMaxWidth: 0 }), 600);
    assert.equal(computeHoverWidth({ width: 200, height: 100 }, { imageMaxHeight: 600, imageMaxWidth: 0 }), 200);
    assert.equal(computeHoverWidth({ width: 1200, height: 800 }, { imageMaxHeight: 600, imageMaxWidth: 750 }), 750);
    assert.equal(computeHoverWidth(undefined, { imageMaxHeight: 600, imageMaxWidth: 420 }), 420);
    assert.equal(computeZoneCompensation(18), 35);
    assert.equal(computeImageIndent('', 4), 0);
    assert.equal(computeImageIndent('> ', 4), 2);
    assert.equal(computeImageIndent('- ', 4), 2);
    assert.equal(computeImageIndent('- [ ] ', 4), 2);
    assert.equal(computeImageIndent('  - [x] ', 4), 4);
    assert.equal(computeImageIndent('1. ', 4), 3);
    assert.equal(computeImageIndent('1. [ ] ', 4), 5);
    assert.match(buildImageKey({ width: 800, height: 600 }, { imageMaxHeight: 600, imageMaxWidth: 0 }, 2, 12, 35), /^[a-z0-9-]+$/);
    assert.match(buildImageKey(undefined, { imageMaxHeight: 600, imageMaxWidth: 0 }, 0, 12, 35, 2), /^[a-z0-9-]+$/);
});

test('measureBlankSpace prevents fallback overlap between adjacent images across any blank-line gap', () => {
    const makeDoc = (lines: string[]) => ({
        lineCount: lines.length,
        lineAt: (line: number) => ({ text: lines[line] }),
    });

    for (const gap of [1, 3, 6, 8, 14]) {
        const lines = ['![a](a.png)', ...Array(gap).fill(''), '![b](b.png)'];
        const doc = makeDoc(lines);
        const first = measureBlankSpace(0, doc);
        const second = measureBlankSpace(gap + 1, doc);
        assert.ok(first.below + second.above <= gap, `gap=${gap}: ${first.below} + ${second.above} > ${gap}`);
        assert.equal(first.below, Math.min(6, gap / 2));
        assert.equal(second.above, Math.min(6, gap / 2));
    }

    const docMath1 = makeDoc(['![a](a.png)', '', '$$', 'x', '$$']);
    assert.equal(measureBlankSpace(0, docMath1).below, 0.5);
    const docMath3 = makeDoc(['![a](a.png)', '', '', '', '$$', 'x', '$$']);
    assert.equal(measureBlankSpace(0, docMath3).below, 2);

    const docAsym = makeDoc(['### Heading', '![a](a.png)', '', '', '', 'Paragraph']);
    assert.deepEqual(measureBlankSpace(1, docAsym), { above: 0, below: 3 });

    // Task-list images split shared blank space cleanly and out-of-range lines return zero.
    const docTaskImages = makeDoc(['- [ ] ![a](a.png)', '', '- [ ] ![b](b.png)']);
    assert.equal(measureBlankSpace(0, docTaskImages).below, 0.5);
    assert.equal(measureBlankSpace(2, docTaskImages).above, 0.5);
    assert.deepEqual(measureBlankSpace(-1, docAsym), { above: 0, below: 0 });
    assert.deepEqual(measureBlankSpace(docAsym.lineCount, docAsym), { above: 0, below: 0 });
});

test('readImageSettings clamps oversized pixel limits and preserves zero', () => {
    configStore.clear();
    configStore.set('ideCustomizations.markdownEditing', { imageMaxHeight: 1e300, imageMaxWidth: 1e300 });
    assert.deepEqual(readImageSettings(), { imageMaxHeight: 100_000, imageMaxWidth: 100_000 });
    configStore.set('ideCustomizations.markdownEditing', { imageMaxHeight: 0, imageMaxWidth: 0 });
    assert.deepEqual(readImageSettings(), { imageMaxHeight: 0, imageMaxWidth: 0 });
    configStore.set('ideCustomizations.markdownEditing', { imageMaxHeight: -10, imageMaxWidth: Number.NaN });
    assert.deepEqual(readImageSettings(), { imageMaxHeight: 600, imageMaxWidth: 0 });
});

test('fallback image mode honors imageMaxWidth for known-size and unknown-size images', () => {
    configStore.clear();
    configStore.set('editor', { fontSize: 12, lineHeight: 18, tabSize: 4, wordWrap: 'on' });
    configStore.set('ideCustomizations.markdownEditing', { imageMaxHeight: 600, imageMaxWidth: 120 });

    const text = '\n\n\n\n\n\n![known](known.png)\n\n\n\n\n\n![unknown](unknown.png)\n\n\n\n\n\n';
    const editor = createMockEditor(MockUri.file('/notes/fallback.md'), text);
    const knownUri = MockUri.file('/notes/known.png');
    const unknownUri = MockUri.file('/notes/unknown.png');
    const lines = { from: 0, to: editor.document.lineCount - 1 };
    const drawing = drawMarkup({
        document: editor.document as never,
        markups: collectMarkup(text),
        selections: [],
        settled: [],
        lines,
        targetLines: lines,
        renderers: {
            hasImageZones: () => false,
            locateImage: (_doc, address) => (address === 'known.png'
                ? { uri: knownUri.toString(), cssAddress: knownUri.toString(), iconUri: knownUri as unknown as never, size: { width: 400, height: 200 }, revision: 0 }
                : { uri: unknownUri.toString(), cssAddress: unknownUri.toString(), iconUri: unknownUri as unknown as never, size: undefined, revision: 0 }),
        },
    });

    const rendered = (drawing.markup.get('imageBlock') ?? [])
        .map((option) => option.renderOptions?.before?.textDecoration ?? '')
        .filter(Boolean);
    assert.equal(rendered.length, 2);
    // Known 400x200 image capped at 120px width -> 60px height = 5em tall, 10em wide at 12px fontSize.
    assert.match(rendered[0], /width: 10em; height: 5em;/);
    // Unknown-size image width is capped at 120px / 12px = 10em, and overlay rules carry max-width: 120px.
    assert.match(rendered[1], /width: 10em;/);
    assert.ok([...drawing.backgrounds.keys()].some((css) => css.includes('max-width: 120px !important;')));
});

test('canUseInlineCommentZones detects disabled or floating comment settings', () => {
    assert.equal(canUseInlineCommentZones(true, undefined, undefined), true);
    assert.equal(canUseInlineCommentZones(true, 'inline', 'inline'), true);
    assert.equal(canUseInlineCommentZones(false, undefined, undefined), false);
    assert.equal(canUseInlineCommentZones(true, 'floating', undefined), false);
    assert.equal(canUseInlineCommentZones(true, undefined, 'floating'), false);
    assert.equal(canUseInlineCommentZones(false, 'floating', 'floating'), false);
});

test('planThreadReconciliation handles insert, move, edit, delete, and duplicate images without thrashing', () => {
    const moved = planThreadReconciliation(
        [{ line: 3, iconUriString: 'file:///a.png', imageKey: 'k1' }],
        [{ line: 5, iconUriString: 'file:///a.png', imageKey: 'k1' }],
    );
    assert.deepEqual(moved, {
        reuse: [{ existingIndex: 0, targetIndex: 0, needsMove: true, needsCommentUpdate: false }],
        create: [],
        dispose: [],
    });

    const edited = planThreadReconciliation(
        [{ line: 5, iconUriString: 'file:///a.png', imageKey: 'k1' }],
        [{ line: 5, iconUriString: 'file:///b.png', imageKey: 'k2' }],
    );
    assert.deepEqual(edited, {
        reuse: [{ existingIndex: 0, targetIndex: 0, needsMove: false, needsCommentUpdate: true }],
        create: [],
        dispose: [],
    });

    const inserted = planThreadReconciliation(
        [
            { line: 2, iconUriString: 'file:///a.png', imageKey: 'k1' },
            { line: 10, iconUriString: 'file:///b.png', imageKey: 'k2' },
        ],
        [
            { line: 2, iconUriString: 'file:///a.png', imageKey: 'k1' },
            { line: 6, iconUriString: 'file:///c.png', imageKey: 'k3' },
            { line: 12, iconUriString: 'file:///b.png', imageKey: 'k2' },
        ],
    );
    assert.deepEqual(inserted, {
        reuse: [
            { existingIndex: 0, targetIndex: 0, needsMove: false, needsCommentUpdate: false },
            { existingIndex: 1, targetIndex: 2, needsMove: true, needsCommentUpdate: false },
        ],
        create: [1],
        dispose: [],
    });

    const deletedDup = planThreadReconciliation(
        [
            { line: 2, iconUriString: 'file:///dup.png', imageKey: 'k1' },
            { line: 20, iconUriString: 'file:///dup.png', imageKey: 'k1' },
        ],
        [{ line: 20, iconUriString: 'file:///dup.png', imageKey: 'k1' }],
    );
    assert.deepEqual(deletedDup, {
        reuse: [{ existingIndex: 1, targetIndex: 0, needsMove: false, needsCommentUpdate: false }],
        create: [],
        dispose: [0],
    });

    const shiftedDups = planThreadReconciliation(
        [
            { line: 2, iconUriString: 'file:///dup.png', imageKey: 'k1' },
            { line: 20, iconUriString: 'file:///dup.png', imageKey: 'k1' },
        ],
        [
            { line: 3, iconUriString: 'file:///dup.png', imageKey: 'k1' },
            { line: 21, iconUriString: 'file:///dup.png', imageKey: 'k1' },
        ],
    );
    assert.deepEqual(shiftedDups, {
        reuse: [
            { existingIndex: 0, targetIndex: 0, needsMove: true, needsCommentUpdate: false },
            { existingIndex: 1, targetIndex: 1, needsMove: true, needsCommentUpdate: false },
        ],
        create: [],
        dispose: [],
    });
});

function createMockEditor(uri: MockUri, text: string, options: { languageId?: string; viewColumn?: number; version?: number; emptyVisibleRanges?: boolean; isClosed?: boolean } = {}) {
    const lines = text.split('\n');
    const offsets: number[] = [];
    let offset = 0;
    for (const line of lines) {
        offsets.push(offset);
        offset += line.length + 1;
    }
    const document = {
        uri,
        languageId: options.languageId ?? 'markdown',
        version: options.version ?? 1,
        isClosed: options.isClosed ?? false,
        lineCount: lines.length,
        getText: () => text,
        lineAt: (line: number) => ({
            text: lines[line],
            range: new MockRange(line, 0, line, lines[line].length),
        }),
        offsetAt: (position: { line: number; character: number }) => offsets[position.line] + position.character,
        positionAt: (pos: number) => {
            let line = 0;
            while (line + 1 < offsets.length && offsets[line + 1] <= pos) line++;
            return { line, character: pos - offsets[line] };
        },
    };
    const appliedDecorations: { type: unknown; ranges: unknown[] }[] = [];
    return {
        document,
        selection: new MockSelection(new MockPosition(0, 0), new MockPosition(0, 0)),
        viewColumn: 'viewColumn' in options ? options.viewColumn : 1,
        visibleRanges: options.emptyVisibleRanges ? [] : [new MockRange(0, 0, Math.max(0, lines.length - 1), 0)],
        appliedDecorations,
        setDecorations(type: unknown, ranges: unknown[]) {
            appliedDecorations.push({ type, ranges });
        },
    };
}

test('selectTargetEditor picks the active or visible split pane without jumping to pane 1', () => {
    const uri = MockUri.file('/notes/split.md');
    const text = Array.from({ length: 40 }, (_, i) => (i === 5 ? '![a](a.png)' : `line ${i}`)).join('\n');
    const pane1 = createMockEditor(uri, text, { viewColumn: 1 });
    const pane2 = createMockEditor(uri, text, { viewColumn: 2 });
    const diff = createMockEditor(uri, text, { viewColumn: undefined });
    pane1.visibleRanges = [new MockRange(0, 0, 20, 0)];
    pane2.visibleRanges = [new MockRange(0, 0, 20, 0)];

    assert.equal(selectTargetEditor([pane1, pane2, diff] as never, pane2 as never, uri.toString(), 5), pane2);

    pane1.visibleRanges = [new MockRange(25, 0, 39, 0)];
    assert.equal(selectTargetEditor([pane1, pane2] as never, pane1 as never, uri.toString(), 5), pane2);

    pane2.visibleRanges = [new MockRange(25, 0, 39, 0)];
    assert.equal(selectTargetEditor([pane1, pane2] as never, pane2 as never, uri.toString(), 5), pane2);

    const other = createMockEditor(MockUri.file('/notes/other.md'), 'hi', { viewColumn: 3 });
    assert.equal(selectTargetEditor([pane1, pane2, other] as never, other as never, uri.toString(), 5), pane1);
    assert.equal(selectTargetEditor([diff] as never, diff as never, uri.toString(), 5), undefined);
});

test('createImageZones injects CSS before thread creation, aligns with fixed anchor, keeps focus on click, and never double-disposes across toggles', async () => {
    configStore.clear();
    configStore.set('comments', { visible: true });
    configStore.set('ideCustomizations.markdownEditing', { imageMaxHeight: 600, imageMaxWidth: 0 });
    configStore.set('editor', { fontSize: 12, lineHeight: 0, tabSize: 4 });
    events.length = 0;
    createdControllers.length = 0;
    createdDecorationTypes.length = 0;
    registeredCommands.clear();
    shownDocuments.length = 0;
    visibleTextEditors.length = 0;
    openTextDocuments.length = 0;
    showTextDocumentImpl = undefined;

    const imgUri = MockUri.file('/notes/tall.png');
    const locateImage = (_doc: unknown, address: string) => (address === 'tall.png'
        ? { uri: imgUri.toString(), cssAddress: imgUri.toString(), iconUri: imgUri as unknown as never, size: { width: 10, height: 10000 }, revision: 0 }
        : undefined);
    const zones = createImageZones({ parseDocument: (doc) => collectMarkup(doc.getText()), locateImage });
    try {
        assert.equal(createdControllers.length, 1);
        assert.equal(createdControllers[0].id, 'ide-customizations-markdown-images');
        assert.equal(createdControllers[0].commentingRangeProvider, undefined);

        const docUri = MockUri.file('/notes/demo.md');
        const hiddenRangesEditor = createMockEditor(docUri, '![tall](tall.png)', { emptyVisibleRanges: true });
        visibleTextEditors.push(hiddenRangesEditor);
        openTextDocuments.push(hiddenRangesEditor.document);
        assert.equal(zones.isActiveForDocument(hiddenRangesEditor.document as never), false);

        const editor = createMockEditor(docUri, 'Intro\n\n![tall](tall.png)\n\nOutro', { version: 1 });
        visibleTextEditors[0] = editor;
        openTextDocuments[0] = editor.document;

        assert.equal(zones.isActiveForDocument(editor.document as never), true);
        zones.sync(visibleTextEditors as never);

        const cssIndex = events.findIndex((entry) => entry.startsWith('css:'));
        const createIndex = events.indexOf('thread:create:2');
        assert.notEqual(cssIndex, -1);
        assert.notEqual(createIndex, -1);
        assert.ok(cssIndex < createIndex);
        assert.ok(events[cssIndex].includes('max-height: 600px !important;'));
        assert.ok(events[cssIndex].includes('.zone-widget:has(.review-comment[aria-label^="ide-customizations-image:"]) .review-comment[aria-label^="ide-customizations-image:'));

        const allCss = createdDecorationTypes.map(({ options }) => (options as { textDecoration?: string }).textDecoration ?? '');
        const baseCss = allCss.find((css) => css.includes('anchor-name: --ide-img-zone'));
        assert.ok(baseCss?.includes('position: fixed !important;'));
        assert.ok(baseCss?.includes('left: anchor(--ide-img-margin right, 0px) !important;'));
        assert.ok(baseCss?.includes('top: anchor(--ide-img-zone top) !important;'));
        assert.ok(baseCss?.includes('height: anchor-size(--ide-img-zone height, auto) !important;'));
        assert.ok(baseCss?.includes('.monaco-workbench:has(.review-widget > .head .action-label[aria-label^="Edit Markdown Image"]:hover) .workbench-hover-container:not(&) { display: none !important; }'));
        assert.ok(!baseCss?.includes('.review-comment:not(&) { background: transparent !important; border: none !important; box-shadow: none !important; margin: 0 !important;'));

        const gutterCss = allCss.find((css) => css.includes('comment-thread-bar'));
        assert.ok(gutterCss?.includes('> .overflow-guard { contain: layout paint; anchor-scope: --ide-img-margin; }'));
        assert.ok(gutterCss?.includes('> .overflow-guard > .margin { anchor-name: --ide-img-margin; }'));
        assert.ok(gutterCss?.includes(':has(> .comment-range-glyph.comment-thread) > .comment-range-glyph.comment-thread-bar'));

        const [thread] = createdControllers[0].threads;
        assert.equal(thread.range.start.line, 2);
        assert.equal(thread.range.end.line, 2);
        assert.equal(thread.collapsibleState, 1);
        assert.equal(thread.canReply, false);
        assert.equal(thread.state, 1);
        const comment = thread.comments[0] as { body: string; mode: number; label?: string; author: { name: string; iconPath: MockUri } };
        assert.equal(comment.body, '');
        assert.equal(comment.mode, 1);
        assert.ok(comment.author.name.startsWith('ide-customizations-image:'));
        assert.equal(comment.author.iconPath.toString(), imgUri.toString());

        const focusHandler = registeredCommands.get('ideCustomizations.markdownImage.focus');
        assert.ok(focusHandler);
        const editorSplit2 = createMockEditor(docUri, 'Intro\n\n![tall](tall.png)\n\nOutro', { version: 1, viewColumn: 2 });
        visibleTextEditors.push(editorSplit2);
        activeTextEditor = editorSplit2;
        await focusHandler(thread);
        assert.equal(shownDocuments.length, 1);
        assert.equal((shownDocuments[0].options as { preserveFocus?: boolean; viewColumn?: number }).preserveFocus, false);
        assert.equal((shownDocuments[0].options as { viewColumn?: number }).viewColumn, 2);
        assert.equal(editorSplit2.selection.active.line, 2);
        assert.equal(editor.selection.active.line, 0);
        visibleTextEditors.pop();
        activeTextEditor = editor;

        const docUriB = MockUri.file('/notes/second.md');
        const editorB = createMockEditor(docUriB, '![tall](tall.png)', { version: 1, viewColumn: 2 });
        visibleTextEditors.push(editorB);
        openTextDocuments.push(editorB.document);
        zones.sync(visibleTextEditors as never);
        const threadB = createdControllers[0].threads[1];
        const commentB = threadB.comments[0] as { label?: string };
        zones.scheduleRelayout();
        zones.scheduleRelayout(editorB as never);
        await new Promise((resolve) => setTimeout(resolve, 200));
        assert.notEqual(comment.label, undefined);
        assert.notEqual(commentB.label, undefined);
        visibleTextEditors.pop();
        openTextDocuments.pop();

        // Opening the same URI in a diff editor (viewColumn === undefined) suppresses zones and disposes threads.
        const diffEditor = createMockEditor(docUri, 'Intro\n\n![tall](tall.png)\n\nOutro', { viewColumn: undefined });
        visibleTextEditors.push(diffEditor);
        assert.equal(zones.isActiveForDocument(editor.document as never), false);
        zones.sync(visibleTextEditors as never);
        assert.equal(thread.disposed, true);

        // Closing the diff editor restores the zone; disabling comments.visible tears it back down.
        visibleTextEditors.pop();
        zones.sync(visibleTextEditors as never);
        const restored = createdControllers[0].threads.at(-1)!;
        assert.equal(restored.disposed, false);

        configStore.set('comments', { visible: false });
        assert.equal(zones.isActiveForDocument(editor.document as never), false);
        zones.sync(visibleTextEditors as never);
        assert.equal(restored.disposed, true);

        configStore.set('comments', { visible: true, 'thread.style': 'floating' });
        assert.equal(zones.isActiveForDocument(editor.document as never), false);
        configStore.set('comments', { visible: true, 'thread.experimental.style': 'floating' });
        assert.equal(zones.isActiveForDocument(editor.document as never), false);

        // Re-enable, test moving line in place, config change updating key in place, and language switch cleanup.
        configStore.set('comments', { visible: true });
        zones.sync(visibleTextEditors as never);
        const liveThread = createdControllers[0].threads.at(-1)!;
        const threadCountBeforeMove = createdControllers[0].threads.length;

        const movedEditor = createMockEditor(docUri, 'Intro\nLine 2\nLine 3\n\n![tall](tall.png)\n\nOutro', { version: 2 });
        visibleTextEditors[0] = movedEditor;
        openTextDocuments[0] = movedEditor.document;
        zones.sync(visibleTextEditors as never);
        assert.equal(createdControllers[0].threads.length, threadCountBeforeMove);
        assert.equal(liveThread.disposed, false);
        assert.equal(liveThread.range.start.line, 4);

        const keyBefore = (liveThread.comments[0] as { author: { name: string } }).author.name;
        configStore.set('ideCustomizations.markdownEditing', { imageMaxHeight: 300, imageMaxWidth: 0 });
        zones.invalidate();
        zones.sync(visibleTextEditors as never);
        const keyAfter = (liveThread.comments[0] as { author: { name: string } }).author.name;
        assert.notEqual(keyBefore, keyAfter);
        assert.equal(liveThread.disposed, false);

        const plainEditor = createMockEditor(docUri, 'Intro\n\n![tall](tall.png)', { languageId: 'plaintext', version: 3 });
        visibleTextEditors[0] = plainEditor;
        openTextDocuments[0] = plainEditor.document;
        zones.sync(visibleTextEditors as never);
        assert.equal(liveThread.disposed, true);
    } finally {
        zones.dispose();
        visibleTextEditors.length = 0;
        openTextDocuments.length = 0;
    }

    assert.equal(createdControllers.length, 1);
    assert.equal(createdControllers[0].disposed, false);
    assert.equal(registeredCommands.has('ideCustomizations.markdownImage.focus'), false);
    for (const thread of createdControllers[0].threads) {
        assert.equal(thread.disposeCount, 1);
    }

    const docUri = MockUri.file('/notes/toggle.md');
    const toggleEditor = createMockEditor(docUri, '![tall](tall.png)', { version: 1 });
    visibleTextEditors.push(toggleEditor);
    openTextDocuments.push(toggleEditor.document);
    const locateToggle = () => ({ uri: imgUri.toString(), cssAddress: imgUri.toString(), iconUri: imgUri as unknown as never, size: { width: 400, height: 200 }, revision: 0 });
    const zones2 = createImageZones({ parseDocument: (doc) => collectMarkup(doc.getText()), locateImage: locateToggle });
    try {
        zones2.sync(visibleTextEditors as never);
        assert.equal(createdControllers.length, 1);
    } finally {
        zones2.dispose();
        visibleTextEditors.length = 0;
        openTextDocuments.length = 0;
    }
    assert.equal(createdControllers[0].disposed, false);
    for (const thread of createdControllers[0].threads) {
        assert.equal(thread.disposeCount, 1);
    }
});

test('createImageZones retains background tabs up to LRU limit, cleans up on close/language/diff, clamps invalid typography, guards focusCommand errors, and cancels unknown-size timers', async () => {
    configStore.clear();
    configStore.set('comments', { visible: true });
    configStore.set('ideCustomizations.markdownEditing', { imageMaxHeight: 600, imageMaxWidth: 0 });
    // Invalid typography values must clamp cleanly rather than producing NaN/0px CSS keys.
    configStore.set('editor', { fontSize: 0, lineHeight: Number.NaN, tabSize: 0 });
    visibleTextEditors.length = 0;
    openTextDocuments.length = 0;
    showTextDocumentImpl = undefined;

    const reportedErrors: unknown[] = [];
    const imgUri = MockUri.file('/notes/pic.png');
    const locateKnown = () => ({ uri: imgUri.toString(), cssAddress: imgUri.toString(), iconUri: imgUri as unknown as never, size: { width: 400, height: 200 }, revision: 0 });
    const locateUnknown = () => ({ uri: imgUri.toString(), cssAddress: imgUri.toString(), iconUri: imgUri as unknown as never, size: undefined, revision: 0 });
    let currentLocate: () => { uri: string; cssAddress: string; iconUri: never; size: { width: number; height: number } | undefined; revision: number } = locateKnown;
    const zones = createImageZones({
        parseDocument: (doc) => collectMarkup(doc.getText()),
        locateImage: () => currentLocate(),
        onError: (error) => reportedErrors.push(error),
    });
    const controller = createdControllers[0];
    const startThreadCount = controller.threads.length;

    try {
        // Tab A becomes visible -> creates thread with clamped valid typography key (tabSize 0 falls back to 4).
        const editorA = createMockEditor(MockUri.file('/notes/tab-a.md'), '- \t![pic](pic.png)');
        const editorB = createMockEditor(MockUri.file('/notes/tab-b.md'), '![pic](pic.png)');
        openTextDocuments.push(editorA.document, editorB.document);
        visibleTextEditors.push(editorA);
        zones.sync(visibleTextEditors as never);
        const threadA = controller.threads[startThreadCount];
        assert.equal(threadA.disposed, false);
        const keyA = (threadA.comments[0] as { author: { name: string } }).author.name;
        const expectedFont = process.platform === 'darwin' ? 12 : 14;
        const expectedComp = process.platform === 'darwin' ? 35 : 37;
        assert.equal(keyA, `ide-customizations-image:s-400x200-w400-m600-i4-f${expectedFont}-c${expectedComp};`);

        // Switch from Tab A to Tab B (Tab A remains open in background) -> Tab A thread stays alive, switching back creates 0 new threads.
        visibleTextEditors[0] = editorB;
        zones.sync(visibleTextEditors as never);
        assert.equal(threadA.disposed, false);
        const countAfterSwitchToB = controller.threads.length;
        visibleTextEditors[0] = editorA;
        zones.sync(visibleTextEditors as never);
        assert.equal(controller.threads.length, countAfterSwitchToB);
        assert.equal(threadA.disposed, false);

        // Background Tab B closes -> sync detects closed status in background signature and disposes Tab B's thread.
        const threadB = controller.threads[startThreadCount + 1];
        assert.equal(threadB.disposed, false);
        editorB.document.isClosed = true;
        zones.sync(visibleTextEditors as never);
        assert.equal(threadB.disposed, true);

        // Language change on a background tab also disposes its thread cleanly.
        const editorC = createMockEditor(MockUri.file('/notes/tab-c.md'), '![pic](pic.png)');
        openTextDocuments.push(editorC.document);
        visibleTextEditors[0] = editorC;
        zones.sync(visibleTextEditors as never);
        const threadC = controller.threads.at(-1)!;
        visibleTextEditors[0] = editorA;
        zones.sync(visibleTextEditors as never);
        assert.equal(threadC.disposed, false);
        editorC.document.languageId = 'plaintext';
        zones.sync(visibleTextEditors as never);
        assert.equal(threadC.disposed, true);

        // Opening a retained background tab in a diff editor disposes its thread.
        const editorD = createMockEditor(MockUri.file('/notes/tab-d.md'), '![pic](pic.png)');
        openTextDocuments.push(editorD.document);
        visibleTextEditors[0] = editorD;
        zones.sync(visibleTextEditors as never);
        const threadD = controller.threads.at(-1)!;
        const diffD = createMockEditor(editorD.document.uri, '![pic](pic.png)', { viewColumn: undefined });
        visibleTextEditors[0] = editorA;
        visibleTextEditors.push(diffD);
        zones.sync(visibleTextEditors as never);
        assert.equal(threadD.disposed, true);
        visibleTextEditors.pop();

        // >20 background tabs evict the oldest retained background tab (LRU).
        const bgEditors: ReturnType<typeof createMockEditor>[] = [];
        const bgThreads: MockThread[] = [];
        for (let i = 0; i < 22; i++) {
            const ed = createMockEditor(MockUri.file(`/notes/bg-${i}.md`), '![pic](pic.png)');
            bgEditors.push(ed);
            openTextDocuments.push(ed.document);
            visibleTextEditors[0] = ed;
            zones.sync(visibleTextEditors as never);
            bgThreads.push(controller.threads.at(-1)!);
        }
        // Tab A was oldest background (before bg-0..bg-20); Tab A and bg-0 must be evicted once 21 background tabs exist.
        assert.equal(threadA.disposed, true);
        assert.equal(bgThreads[0].disposed, true);
        assert.equal(bgThreads[21].disposed, false);

        // focusCommand reports errors via onError instead of throwing unhandled rejections.
        const focusHandler = registeredCommands.get('ideCustomizations.markdownImage.focus');
        assert.ok(focusHandler);
        showTextDocumentImpl = async () => {
            throw new Error('editor closed');
        };
        await focusHandler(bgThreads[21]);
        assert.equal(reportedErrors.length, 1);
        showTextDocumentImpl = undefined;

        // Per-entry unknown-size timer cancellation on dispose prevents post-dispose label nudges.
        const unknownEditor = createMockEditor(MockUri.file('/notes/unknown.md'), '![pic](pic.png)');
        openTextDocuments.push(unknownEditor.document);
        visibleTextEditors[0] = unknownEditor;
        currentLocate = locateUnknown;
        zones.sync(visibleTextEditors as never);
        const unknownThread = controller.threads.at(-1)!;
        const unknownComment = unknownThread.comments[0] as { label?: string };
        zones.dispose();
        assert.equal(unknownThread.disposed, true);
        await new Promise((resolve) => setTimeout(resolve, 350));
        assert.equal(unknownComment.label, undefined);
    } finally {
        zones.dispose();
        showTextDocumentImpl = undefined;
        visibleTextEditors.length = 0;
        openTextDocuments.length = 0;
    }
});

test('createImageLocator blocks SSRF, untrusted remote fetches, untrusted local path traversal, huge BMP dimensions, and escapes local parentheses', async () => {
    const tempDir = await mkdtemp(join(tmpdir(), 'ide-customizations-sec-'));
    const subDir = join(tempDir, 'sub');
    const originalFetch = globalThis.fetch;
    try {
        await mkdir(subDir, { recursive: true });
        await writeFile(join(tempDir, 'secret.png'), makePng(20, 20));
        await writeFile(join(subDir, 'diagram (1).png'), makePng(120, 60));
        await writeFile(join(subDir, 'nested.png'), makePng(30, 30));

        let fetchCount = 0;
        const locator = createImageLocator(() => undefined, {
            resolveHost: (host) => (host === 'private.example' ? ['10.0.0.5'] : host === 'public.example' ? ['93.184.216.34'] : []),
        });
        const doc = { uri: MockUri.file(join(subDir, 'note.md')) } as never;

        // Direct loopback, metadata, private IPs, and .local hosts are blocked before fetch.
        globalThis.fetch = (async () => {
            fetchCount++;
            return new Response(new Uint8Array(makePng(10, 10)), { status: 200, headers: { 'content-type': 'image/png' } });
        }) as typeof fetch;
        for (const blocked of [
            'https://localhost/a.png',
            'https://127.0.0.1/a.png',
            'https://169.254.169.254/latest/meta-data/',
            'https://10.0.0.1/a.png',
            'https://[::1]/a.png',
            'https://[::ffff:127.0.0.1]/a.png',
            'https://printer.local/a.png',
            'https://private.example/a.png',
        ]) {
            locator.locate(doc, blocked);
        }
        await new Promise((resolve) => setTimeout(resolve, 30));
        assert.equal(fetchCount, 0);

        // Redirect from a public HTTPS host to loopback is rejected.
        globalThis.fetch = (async (url: unknown) => {
            if (String(url).includes('public.example')) return new Response(null, { status: 302, headers: { location: 'http://127.0.0.1:8080/admin' } });
            fetchCount++;
            return new Response(new Uint8Array(makePng(10, 10)), { status: 200, headers: { 'content-type': 'image/png' } });
        }) as typeof fetch;
        locator.locate(doc, 'https://public.example/redirect.png');
        await new Promise((resolve) => setTimeout(resolve, 30));
        assert.equal(fetchCount, 0);

        // Unverified application/octet-stream without image magic bytes is not cached.
        globalThis.fetch = (async () => new Response(Buffer.from('not-an-image-body'), { status: 200, headers: { 'content-type': 'application/octet-stream' } })) as typeof fetch;
        locator.locate(doc, 'https://public.example/not-image.bin');
        await new Promise((resolve) => setTimeout(resolve, 30));
        assert.equal(locator.locate(doc, 'https://public.example/not-image.bin'), undefined);

        // remoteImages: 'off' blocks remote fetches even in trusted workspaces.
        configStore.set('ideCustomizations.markdownEditing', { remoteImages: 'off' });
        globalThis.fetch = (async () => {
            fetchCount++;
            return new Response(new Uint8Array(makePng(10, 10)), { status: 200, headers: { 'content-type': 'image/png' } });
        }) as typeof fetch;
        locator.locate(doc, 'https://public.example/disabled.png');
        await new Promise((resolve) => setTimeout(resolve, 30));
        assert.equal(fetchCount, 0);
        configStore.delete('ideCustomizations.markdownEditing');

        // Untrusted workspace blocks remote fetches and ../ traversal outside workspace root.
        vscodeMock.workspace.isTrusted = false;
        locator.locate(doc, 'https://public.example/untrusted.png');
        assert.equal(locator.locate(doc, '../secret.png'), undefined);
        await new Promise((resolve) => setTimeout(resolve, 30));
        assert.equal(fetchCount, 0);
        assert.equal(locator.locate(doc, '../secret.png'), undefined);
        vscodeMock.workspace.isTrusted = true;

        // Parentheses in local filenames are escaped in uri so hover Markdown stays intact; relative Windows backslashes resolve.
        let localFound = 0;
        const localLocator = createImageLocator(() => { localFound++; });
        localLocator.locate(doc, 'diagram (1).png');
        localLocator.locate(doc, '.\\nested.png');
        await waitForCondition(() => localFound >= 2);
        const withParens = localLocator.locate(doc, 'diagram (1).png');
        assert.ok(withParens);
        assert.ok(!withParens.uri.includes('(') && !withParens.uri.includes(')'));
        assert.deepEqual(localLocator.locate(doc, '.\\nested.png')?.size, { width: 30, height: 30 });
        assert.equal(localLocator.locate(doc, 'C:\\secret\\a.png'), undefined);

        // Crafted BMP header with huge dimensions is rejected.
        const hugeBmp = Buffer.alloc(26);
        hugeBmp.write('BM', 0, 'latin1');
        hugeBmp.writeInt32LE(1_000_000, 18);
        hugeBmp.writeInt32LE(1_000_000, 22);
        assert.equal(readImageSize(hugeBmp), undefined);

        locator.dispose();
        localLocator.dispose();
    } finally {
        vscodeMock.workspace.isTrusted = true;
        configStore.delete('ideCustomizations.markdownEditing');
        globalThis.fetch = originalFetch;
        await rm(tempDir, { recursive: true, force: true });
    }
});

test('HTML image sizing, alignment, ViewZones, fallback mode, and drawMarkup HTML handling', () => {
    // computeImageMaxWidth & computeEffectiveMaxHeight with HTML hints.
    const defaultSettings = { imageMaxHeight: 600, imageMaxWidth: 0 };
    assert.equal(computeImageMaxWidth({ width: 786, height: 496 }, defaultSettings, { width: 350, height: 200 }), 316);
    assert.equal(computeImageMaxWidth({ width: 2526, height: 1572 }, defaultSettings, { width: 350, height: 250 }), 350);
    assert.equal(computeImageMaxWidth({ width: 1400, height: 800 }, defaultSettings, { width: 900 }), 900);
    assert.equal(computeImageMaxWidth({ width: 24, height: 24 }, defaultSettings, { width: 100 }), 100);
    assert.equal(computeImageMaxWidth({ width: 800, height: 1600 }, defaultSettings, { height: 200 }), 100);
    assert.equal(computeImageMaxWidth(undefined, defaultSettings, { width: 350, height: 200 }), 350);
    // Unknown natural size with explicit width+height must clamp width when imageMaxHeight caps height.
    assert.equal(computeImageMaxWidth(undefined, { imageMaxHeight: 200, imageMaxWidth: 0 }, { width: 800, height: 400 }), 400);
    assert.equal(computeImageMaxWidth({ width: 1400, height: 800 }, { imageMaxHeight: 600, imageMaxWidth: 500 }, { width: 900 }), 500);
    assert.equal(computeEffectiveMaxHeight(defaultSettings, { height: 200 }), 200);
    assert.equal(computeEffectiveMaxHeight({ imageMaxHeight: 150, imageMaxWidth: 0 }, { height: 200 }), 150);

    // buildImageKey encodes HTML hints cleanly and remains identical when hint is absent.
    const baseKey = buildImageKey({ width: 786, height: 496 }, defaultSettings, 0, 12, 35);
    const hintedKey = buildImageKey({ width: 786, height: 496 }, defaultSettings, 0, 12, 35, 0, { width: 350, height: 200, align: 'center' });
    assert.notEqual(baseKey, hintedKey);
    assert.match(hintedKey, /-ac-hw350-hh200$/);

    // createImageZones handles single-line <p align="center"><img ...></p>, multi-line <img>, and live width/align edits.
    configStore.clear();
    configStore.set('comments', { visible: true });
    configStore.set('ideCustomizations.markdownEditing', defaultSettings);
    configStore.set('editor', { fontSize: 12, lineHeight: 18, tabSize: 4, wordWrap: 'on' });
    createdDecorationTypes.length = 0;
    visibleTextEditors.length = 0;
    openTextDocuments.length = 0;

    const imgUri = MockUri.file('/notes/logo.png');
    const locateImage = () => ({ uri: imgUri.toString(), cssAddress: imgUri.toString(), iconUri: imgUri as unknown as never, size: { width: 786, height: 496 }, revision: 0 });
    const zones = createImageZones({ parseDocument: (doc) => collectMarkup(doc.getText()), locateImage });
    const controller = createdControllers[0];
    const startThreadCount = controller.threads.length;
    try {
        const docUri = MockUri.file('/notes/html.md');
        const text = '<p align="center"><img src="logo.png" width="350" height="200"></p>\n\n<img\n  src="logo.png"\n  width="50%"\n/>';
        const editor = createMockEditor(docUri, text, { version: 1 });
        visibleTextEditors.push(editor);
        openTextDocuments.push(editor.document);
        zones.sync(visibleTextEditors as never);

        const thread1 = controller.threads[startThreadCount];
        const thread2 = controller.threads[startThreadCount + 1];
        assert.equal(thread1.range.start.line, 0);
        // Multi-line <img> anchors on its closing line (line 5) so source reveals above the image.
        assert.equal(thread2.range.start.line, 5);
        // Single-line <p align="center"><img ...></p> must compute 0ch indent, not 18ch.
        const name1 = (thread1.comments[0] as { author: { name: string } }).author.name;
        assert.match(name1, /-i0-f12-c35-ac-hw350-hh200;$/);
        const cssRules = createdDecorationTypes.map(({ options }) => (options as { textDecoration?: string }).textDecoration ?? '');
        assert.ok(cssRules.some((css) => css.includes('margin-left: auto !important; margin-right: auto !important;')));
        assert.ok(cssRules.some((css) => css.includes('50%')));

        // Editing width/align in place updates the existing thread without creating a new one.
        const countBeforeEdit = controller.threads.length;
        const edited = createMockEditor(docUri, '<p align="right"><img src="logo.png" width="400"></p>', { version: 2 });
        visibleTextEditors[0] = edited;
        openTextDocuments[0] = edited.document;
        zones.sync(visibleTextEditors as never);
        assert.equal(controller.threads.length, countBeforeEdit);
        assert.match((thread1.comments[0] as { author: { name: string } }).author.name, /-ar-hw400;$/);
        assert.equal(thread2.disposed, true);
    } finally {
        zones.dispose();
        visibleTextEditors.length = 0;
        openTextDocuments.length = 0;
    }

    // drawMarkup handles centered HTML, HTML <code> with literal backticks, HTML headings, mid-line <br>, and wordWrap: off.
    const htmlDocText = '<p align="center">\n  <a href="https://example.com">Join</a>\n</p>\n\n<h1>Title</h1>\n\n<p><code>`tick`</code> and a<br>b and c<br>\nd</p>';
    const htmlEditor = createMockEditor(MockUri.file('/notes/draw.md'), htmlDocText);
    const allLines = { from: 0, to: htmlEditor.document.lineCount - 1 };
    const drawnWrapOn = drawMarkup({
        document: htmlEditor.document as never,
        markups: collectMarkup(htmlDocText),
        selections: [],
        settled: [],
        lines: allLines,
        targetLines: allLines,
        renderers: { hasImageZones: () => true },
    });
    assert.ok([...drawnWrapOn.sized.keys()].some((css) => css.includes('text-align: center !important;') && css.includes('min-width: calc(100cqw')));
    const codeOpts = drawnWrapOn.markup.get('inlineCode') ?? [];
    assert.equal(codeOpts.length, 1);
    assert.equal(htmlDocText.slice(htmlEditor.document.offsetAt(codeOpts[0].range.start), htmlEditor.document.offsetAt(codeOpts[0].range.end)), '`tick`');
    assert.equal((drawnWrapOn.markup.get('lineBreak') ?? []).length, 1);
    assert.ok([...drawnWrapOn.sized.keys()].some((css) => css.includes('font-size: 2em;')));

    configStore.set('editor', { fontSize: 12, lineHeight: 18, tabSize: 4, wordWrap: 'wordWrapColumn' });
    const drawnWrapCol = drawMarkup({
        document: htmlEditor.document as never,
        markups: collectMarkup(htmlDocText),
        selections: [],
        settled: [],
        lines: allLines,
        targetLines: allLines,
        renderers: { hasImageZones: () => true },
    });
    assert.equal([...drawnWrapCol.sized.keys()].some((css) => css.includes('text-align: center')), false);

    configStore.set('editor', { fontSize: 12, lineHeight: 18, tabSize: 4, wordWrap: 'off' });
    const drawnWrapOff = drawMarkup({
        document: htmlEditor.document as never,
        markups: collectMarkup(htmlDocText),
        selections: [],
        settled: [],
        lines: allLines,
        targetLines: allLines,
        renderers: { hasImageZones: () => true },
    });
    assert.equal([...drawnWrapOff.sized.keys()].some((css) => css.includes('text-align: center')), false);

    // measureBlankSpace splits blank lines cleanly between wrapped HTML images and scans below multi-line <img> tags.
    const wrappedHtmlImgs = ['<p align="center"><img src="a.png"></p>', '', '<a href="https://x.com"><img src="b.png"></a>'];
    const wrappedDoc = { lineCount: wrappedHtmlImgs.length, lineAt: (line: number) => ({ text: wrappedHtmlImgs[line] }) };
    assert.equal(measureBlankSpace(0, wrappedDoc).below, 0.5);
    assert.equal(measureBlankSpace(2, wrappedDoc).above, 0.5);

    const multiLineImg = ['<img', '  src="a.png"', '/>', '', '', 'Next paragraph'];
    const multiDoc = { lineCount: multiLineImg.length, lineAt: (line: number) => ({ text: multiLineImg[line] }) };
    assert.deepEqual(measureBlankSpace(0, multiDoc, 2), { above: 0, below: 2 });

    // Fallback image mode (!hasImageZones): container queries live on slot 1 (drawing.sized), alignment positions boxes without background-size auto cropping, and widthPercent uses cqw units.
    configStore.set('editor', { fontSize: 12, lineHeight: 18, tabSize: 4, wordWrap: 'on' });
    const fallbackText = [
        '<p align="center"><img src="known.png" width="350" height="200"></p>',
        '',
        '<p align="right"><img src="unknown.png" width="50%"></p>',
        '',
        '<img',
        '  src="unknown.png"',
        '  width="40%"',
        '/>',
    ].join('\n');
    const fallbackEditor = createMockEditor(MockUri.file('/notes/fallback.md'), fallbackText);
    const fallbackLines = { from: 0, to: fallbackEditor.document.lineCount - 1 };
    const drawnFallback = drawMarkup({
        document: fallbackEditor.document as never,
        markups: collectMarkup(fallbackText),
        selections: [],
        settled: [],
        lines: fallbackLines,
        targetLines: fallbackLines,
        renderers: {
            hasImageZones: () => false,
            locateImage: (_doc, address) => ({
                uri: `file:///notes/${address}`,
                cssAddress: `file:///notes/${address}`,
                iconUri: MockUri.file(`/notes/${address}`) as unknown as never,
                size: address === 'known.png' ? { width: 786, height: 496 } : undefined,
                revision: 0,
            }),
        },
    });
    const fallbackInlineCss = (drawnFallback.markup.get('imageBlock') ?? [])
        .map((opt) => (opt.renderOptions?.before as { textDecoration?: string } | undefined)?.textDecoration ?? '')
        .filter(Boolean);
    const fallbackOverlayCss = [...drawnFallback.backgrounds.keys()];
    assert.equal(fallbackInlineCss.length, 3);
    // Container queries are registered on drawing.sized (slot 1), never nested inside ::before.
    assert.ok([...drawnFallback.sized.keys()].some((css) => css.includes('.view-lines:has(&)')));
    assert.equal(fallbackInlineCss.some((css) => css.includes('.view-lines:has(&)')), false);
    // Neither inline nor overlay rules use background-size auto cropping, raw % caps, or padding-right hacks.
    for (const css of [...fallbackInlineCss, ...fallbackOverlayCss]) {
        assert.equal(css.includes('background-size:'), false, css);
        assert.equal(css.includes('padding-right: 16px'), false, css);
        assert.equal(/max-width:[^;]*%/.test(css), false, css);
    }
    // Centered and right-aligned images position the box within availWidth using cqw, and widthPercent uses cqw multiplication.
    assert.ok(fallbackInlineCss[0].includes('calc((calc(100cqw - 16px) - min('));
    assert.ok(fallbackInlineCss[1].includes('calc((100cqw - 16px) * 0.5)'));
    assert.ok(fallbackInlineCss[2].includes('calc((100cqw - 16px) * 0.4)'));
    assert.ok(fallbackOverlayCss.some((css) => css.includes('width: min(calc(100cqw - 16px), 316px) !important;') && css.includes('left: calc((calc(100cqw - 16px) - min(calc(100cqw - 16px), 316px)) / 2) !important;')));
    assert.ok(fallbackOverlayCss.some((css) => css.includes('calc((100cqw - 16px) * 0.5)') && css.includes('left: calc(calc(100cqw - 16px) - ')));
    assert.ok(fallbackOverlayCss.some((css) => css.includes('max-width: calc((100cqw - 16px) * 0.4) !important;')));
});
