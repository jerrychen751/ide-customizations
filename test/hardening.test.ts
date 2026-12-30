import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

type Listener<T> = (event: T) => void;

function createEmitter<T>() {
    const listeners = new Set<Listener<T>>();
    return {
        event(listener: Listener<T>) {
            listeners.add(listener);
            return {
                dispose() {
                    listeners.delete(listener);
                },
            };
        },
        fire(value: T) {
            for (const listener of [...listeners]) listener(value);
        },
        count() {
            return listeners.size;
        },
        clear() {
            listeners.clear();
        },
    };
}

class MockPosition {
    line: number;
    character: number;
    constructor(line: number, character: number) {
        this.line = line;
        this.character = character;
    }
    translate(lines: number, characters: number): MockPosition {
        return new MockPosition(this.line + lines, this.character + characters);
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

class MockUri {
    scheme: string;
    path: string;
    fragment: string;
    private raw: string;
    constructor(raw: string, scheme = 'file', path = raw, fragment = '') {
        this.raw = raw;
        this.scheme = scheme;
        this.path = path;
        this.fragment = fragment;
    }
    get fsPath(): string {
        return this.path;
    }
    toString(): string {
        return this.raw;
    }
    with(change: { fragment?: string }): MockUri {
        const nextFragment = change.fragment ?? this.fragment;
        const base = this.raw.split('#', 1)[0];
        return new MockUri(nextFragment ? `${base}#${nextFragment}` : base, this.scheme, this.path, nextFragment);
    }
    static file(filePath: string): MockUri {
        return new MockUri(`file://${filePath}`, 'file', filePath);
    }
    static parse(value: string): MockUri {
        const scheme = value.split(':', 1)[0] || 'file';
        return new MockUri(value, scheme, value);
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

class MockDisposable {
    private fn: () => void;
    constructor(fn: () => void) {
        this.fn = fn;
    }
    dispose() {
        this.fn();
    }
    static from(...items: { dispose: () => void }[]) {
        return new MockDisposable(() => {
            for (const item of items) item.dispose();
        });
    }
}

class MockDocumentLink {
    range: MockRange;
    target: MockUri | undefined;
    constructor(range: MockRange, target?: MockUri) {
        this.range = range;
        this.target = target;
    }
}

const configStore = new Map<string, Record<string, unknown>>();
const mockFsFiles = new Map<string, Uint8Array>();
const commandHandlers = new Map<string, (...args: unknown[]) => unknown>();
const executedCommands: { command: string; args: unknown[] }[] = [];
const visibleTextEditors: unknown[] = [];
const mockExtensions: { packageJSON: unknown; extensionUri: MockUri }[] = [];
let activeTextEditor: unknown;
let activeNotebookEditor: unknown;
let activeColorTheme = { kind: 2 };
let envLogLevel = 3;
let workspaceIsTrusted = true;
let nextDecorationKey = 'decor';
let registeredLinkProvider: { provideDocumentLinks: (doc: unknown, token: { isCancellationRequested: boolean }) => Promise<MockDocumentLink[]> } | undefined;

const onDidChangeConfiguration = createEmitter<{ affectsConfiguration: (section: string) => boolean }>();
const onDidChangeTextDocument = createEmitter<{ document: unknown; contentChanges?: unknown[] }>();
const onDidChangeNotebookDocument = createEmitter<{ notebook: unknown }>();
const onDidCloseTextDocument = createEmitter<unknown>();
const onDidCloseNotebookDocument = createEmitter<unknown>();
const onDidChangeActiveTextEditor = createEmitter<unknown>();
const onDidOpenTextDocument = createEmitter<unknown>();
const onDidChangeTextEditorSelection = createEmitter<{ textEditor: unknown }>();
const onDidChangeActiveNotebookEditor = createEmitter<unknown>();
const onDidChangeVisibleTextEditors = createEmitter<unknown[]>();

const vscodeMock = {
    Position: MockPosition,
    Range: MockRange,
    Uri: MockUri,
    Disposable: MockDisposable,
    DocumentLink: MockDocumentLink,
    ThemeColor: class {
        id: string;
        constructor(id: string) {
            this.id = id;
        }
    },
    ColorThemeKind: { Light: 1, Dark: 2, HighContrast: 3, HighContrastLight: 4 },
    LogLevel: { Off: 0, Trace: 1, Debug: 2, Info: 3, Warning: 4, Error: 5 },
    env: {
        get logLevel() {
            return envLogLevel;
        },
    },
    extensions: {
        get all() {
            return mockExtensions;
        },
    },
    commands: {
        registerCommand(command: string, handler: (...args: unknown[]) => unknown) {
            commandHandlers.set(command, handler);
            return new MockDisposable(() => commandHandlers.delete(command));
        },
        async executeCommand(command: string, ...args: unknown[]) {
            executedCommands.push({ command, args });
            const handler = commandHandlers.get(command);
            return handler ? handler(...args) : undefined;
        },
    },
    languages: {
        registerDocumentLinkProvider(_selector: unknown, provider: typeof registeredLinkProvider) {
            registeredLinkProvider = provider;
            return new MockDisposable(() => {
                if (registeredLinkProvider === provider) registeredLinkProvider = undefined;
            });
        },
    },
    window: {
        get visibleTextEditors() {
            return visibleTextEditors;
        },
        get activeTextEditor() {
            return activeTextEditor;
        },
        get activeNotebookEditor() {
            return activeNotebookEditor;
        },
        get activeColorTheme() {
            return activeColorTheme;
        },
        onDidChangeActiveTextEditor: onDidChangeActiveTextEditor.event,
        onDidChangeTextEditorSelection: onDidChangeTextEditorSelection.event,
        onDidChangeActiveNotebookEditor: onDidChangeActiveNotebookEditor.event,
        onDidChangeVisibleTextEditors: onDidChangeVisibleTextEditors.event,
        createTextEditorDecorationType() {
            const key = nextDecorationKey;
            return { key, dispose() {} };
        },
        createOutputChannel() {
            return { error() {}, dispose() {} };
        },
    },
    workspace: {
        get isTrusted() {
            return workspaceIsTrusted;
        },
        getWorkspaceFolder(uri: MockUri) {
            const dir = uri.path.slice(0, uri.path.lastIndexOf('/')) || '/';
            return { uri: MockUri.file(dir) };
        },
        getConfiguration(section?: string) {
            const values = configStore.get(section ?? '') ?? {};
            return {
                get<T>(key: string, defaultValue?: T): T {
                    return (key in values ? values[key] : defaultValue) as T;
                },
            };
        },
        onDidChangeConfiguration: onDidChangeConfiguration.event,
        onDidChangeTextDocument: onDidChangeTextDocument.event,
        onDidOpenTextDocument: onDidOpenTextDocument.event,
        onDidChangeNotebookDocument: onDidChangeNotebookDocument.event,
        onDidCloseTextDocument: onDidCloseTextDocument.event,
        onDidCloseNotebookDocument: onDidCloseNotebookDocument.event,
        fs: {
            async readFile(uri: MockUri) {
                const bytes = mockFsFiles.get(uri.toString());
                if (!bytes) throw new Error(`ENOENT: ${uri.toString()}`);
                return bytes;
            },
        },
    },
};

const vscodeUrl = 'data:text/javascript,export default globalThis.__vscodeHardeningMock;';
(globalThis as Record<string, unknown>).__vscodeHardeningMock = vscodeMock;

registerHooks({
    resolve(specifier, context, nextResolve) {
        if (specifier === 'vscode') return { url: vscodeUrl, shortCircuit: true };
        return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
        if (url === vscodeUrl) {
            const names = Object.keys(vscodeMock);
            const exports = names.map((name) => `export const ${name} = globalThis.__vscodeHardeningMock.${name};`).join('\n');
            return { format: 'module', source: `${exports}\nexport default globalThis.__vscodeHardeningMock;`, shortCircuit: true };
        }
        return nextLoad(url, context);
    },
});

const { runFeature } = await import('../src/extension.ts');
const { activate: activateAutoSave } = await import('../src/features/diff-safe-auto-save/index.ts');
const { learnClassNames, readLogTail, selectPart } = await import('../src/features/markdown-editing/class-names.ts');
const { readActiveTheme } = await import('../src/features/markdown-editing/theme.ts');
const { registerBulletKeys } = await import('../src/features/markdown-editing/bullet-keys.ts');
const { registerLinkText } = await import('../src/features/markdown-editing/links.ts');
const { createFormulaCache, findFormulaRenderer } = await import('../src/features/markdown-editing/formula.ts');
const { loadHighlighter } = await import('../src/features/markdown-editing/highlighter.ts');
const { setLru, touchLru } = await import('../src/features/markdown-editing/lru.ts');
const { collectMarkup, findLineStart, listTables } = await import('../src/features/markdown-editing/markup.ts');
const { clampFloat, clampInt } = await import('../src/features/markdown-editing/styles.ts');
const { locateTokens } = await import('../src/features/markdown-editing/draw.ts');

function resetMockState() {
    configStore.clear();
    mockFsFiles.clear();
    commandHandlers.clear();
    executedCommands.length = 0;
    visibleTextEditors.length = 0;
    mockExtensions.length = 0;
    activeTextEditor = undefined;
    activeNotebookEditor = undefined;
    activeColorTheme = { kind: 2 };
    envLogLevel = 3;
    workspaceIsTrusted = true;
    nextDecorationKey = 'decor';
    registeredLinkProvider = undefined;
    onDidChangeConfiguration.clear();
    onDidChangeTextDocument.clear();
    onDidChangeNotebookDocument.clear();
    onDidCloseTextDocument.clear();
    onDidCloseNotebookDocument.clear();
    onDidChangeActiveTextEditor.clear();
    onDidOpenTextDocument.clear();
    onDidChangeTextEditorSelection.clear();
    onDidChangeActiveNotebookEditor.clear();
    onDidChangeVisibleTextEditors.clear();
}

function flushTurn(): Promise<void> {
    return new Promise((resolve) => setImmediate(resolve));
}

function createLog() {
    const errors: unknown[] = [];
    return {
        errors,
        channel: {
            error: (...args: unknown[]) => errors.push(args),
            dispose() {},
        },
    };
}

test('extension runFeature aborts stale prepare on rapid toggle and disposes synchronously', async () => {
    resetMockState();
    const setting = 'ideCustomizations.testFeature.enabled';
    configStore.set('', { [setting]: true });

    let loadCount = 0;
    let activateCount = 0;
    let disposeCount = 0;
    const signals: (AbortSignal | undefined)[] = [];
    const resolvers: (() => void)[] = [];

    const feature = {
        setting,
        load: async () => {
            loadCount++;
            return {
                prepare: async (_logFolder: unknown, signal?: AbortSignal) => {
                    signals.push(signal);
                    await new Promise<void>((resolve) => {
                        resolvers.push(resolve);
                        signal?.addEventListener('abort', () => resolve(), { once: true });
                    });
                },
                activate: () => {
                    activateCount++;
                    return new MockDisposable(() => {
                        disposeCount++;
                    });
                },
            };
        },
    };

    const { channel, errors } = createLog();
    const running = runFeature(feature as never, channel as never, MockUri.file('/logs') as never);
    await flushTurn();
    assert.equal(loadCount, 1);
    assert.equal(signals.length, 1);
    assert.equal(signals[0]?.aborted, false);

    // Disable while prepare #1 is still pending -> aborts signal #1 and never activates it.
    configStore.set('', { [setting]: false });
    onDidChangeConfiguration.fire({ affectsConfiguration: (key) => key === setting });
    assert.equal(signals[0]?.aborted, true);
    await flushTurn();
    assert.equal(activateCount, 0);

    // Re-enable -> starts fresh prepare #2 and activates once #2 resolves.
    configStore.set('', { [setting]: true });
    onDidChangeConfiguration.fire({ affectsConfiguration: (key) => key === setting });
    await flushTurn();
    assert.equal(signals.length, 2);
    assert.equal(signals[1]?.aborted, false);
    resolvers[1]();
    await flushTurn();
    assert.equal(activateCount, 1);
    assert.equal(disposeCount, 0);

    // Disposing tears down synchronously without waiting for an async tick.
    running.dispose();
    assert.equal(disposeCount, 1);
    assert.deepEqual(errors, []);
});

test('diff-safe-auto-save handles undefined lenses, invalid delays, close cleanup, and mid-delay disposal', async () => {
    resetMockState();
    configStore.set('files', { autoSave: 'off', autoSaveDelay: -50 });
    const { channel, errors } = createLog();

    // 1. Invalid negative delay falls back to 1000ms; closing document cancels pending timer before it fires.
    let feature = activateAutoSave(channel as never);
    const closedDoc = { uri: MockUri.file('/a.md'), isDirty: true, isUntitled: false, isClosed: false, version: 1 };
    activeTextEditor = { document: closedDoc };
    onDidChangeTextDocument.fire({ document: closedDoc });
    onDidCloseTextDocument.fire(closedDoc);
    feature.dispose();

    // 2. Undefined lenses from executeCodeLensProvider do not throw and still save cleanly with delay 0.
    resetMockState();
    configStore.set('files', { autoSave: 'off', autoSaveDelay: 0 });
    commandHandlers.set('vscode.executeCodeLensProvider', () => undefined);
    feature = activateAutoSave(channel as never);
    const doc = { uri: MockUri.file('/b.md'), isDirty: true, isUntitled: false, isClosed: false, version: 1 };
    activeTextEditor = { document: doc };
    onDidChangeTextDocument.fire({ document: doc });
    await new Promise((resolve) => setTimeout(resolve, 140));
    assert.ok(executedCommands.some((entry) => entry.command === 'workbench.action.files.saveWithoutFormatting'));
    feature.dispose();

    // 3. Disposing while executeCodeLensProvider is in flight suppresses saveWithoutFormatting.
    resetMockState();
    configStore.set('files', { autoSave: 'off', autoSaveDelay: 0 });
    let releaseLenses: (() => void) | undefined;
    commandHandlers.set('vscode.executeCodeLensProvider', () => new Promise<undefined>((resolve) => {
        releaseLenses = () => resolve(undefined);
    }));
    feature = activateAutoSave(channel as never);
    const midDoc = { uri: MockUri.file('/c.md'), isDirty: true, isUntitled: false, isClosed: false, version: 1 };
    activeTextEditor = { document: midDoc };
    onDidChangeTextDocument.fire({ document: midDoc });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.ok(releaseLenses, 'expected CodeLens query to start');
    feature.dispose();
    releaseLenses();
    await new Promise((resolve) => setTimeout(resolve, 140));
    assert.equal(executedCommands.some((entry) => entry.command === 'workbench.action.files.saveWithoutFormatting'), false);

    // 4. NaN / Infinity / huge delays are safely clamped without throwing.
    for (const badDelay of [Number.NaN, Number.POSITIVE_INFINITY, 9_000_000_000, 'invalid']) {
        configStore.set('files', { autoSave: 'off', autoSaveDelay: badDelay });
        const check = activateAutoSave(channel as never);
        onDidChangeTextDocument.fire({ document: midDoc });
        check.dispose();
    }
    assert.deepEqual(errors, []);
});

test('class-names readLogTail bounds multi-MB files, tolerates ENOENT and rotation, and learnClassNames retries after abort', async () => {
    resetMockState();
    const dir = await mkdtemp(join(tmpdir(), 'ide-custom-log-'));
    try {
        // Missing file returns empty string.
        assert.equal(await readLogTail(join(dir, 'missing.log'), 0), '');

        // Multi-MB log reads only the bounded 64 KB tail.
        const bigLog = join(dir, 'big.log');
        const filler = 'x'.repeat(2 * 1024 * 1024);
        const marker = 'MARKER-AT-END';
        await writeFile(bigLog, filler + marker);
        const tail = await readLogTail(bigLog, 0);
        assert.equal(Buffer.byteLength(tail, 'utf8'), 64 * 1024);
        assert.ok(tail.endsWith(marker));

        // Rotation (size < offset) falls back to reading from 0.
        const rotatedLog = join(dir, 'rotated.log');
        await writeFile(rotatedLog, 'fresh-entry');
        assert.equal(await readLogTail(rotatedLog, 50_000), 'fresh-entry');

        // Aborting learnClassNames while waiting for visible editors disposes listener and resets memoization for retry.
        const logFolder = MockUri.file(join(dir, 'ext'));
        const controller = new AbortController();
        const firstAttempt = learnClassNames(logFolder as never, controller.signal);
        assert.equal(onDidChangeVisibleTextEditors.count(), 1);
        controller.abort();
        await firstAttempt;
        assert.equal(onDidChangeVisibleTextEditors.count(), 0);

        // Retry with a visible editor and regex metacharacters in type.key learns the numeric prefix from exthost.log.
        const exthostLog = join(dir, 'exthost.log');
        nextDecorationKey = 'k.a+b';
        visibleTextEditors.push({
            setDecorations() {
                void writeFile(exthostLog, 'warning: unknown decoration 42-k.a+b\n');
            },
        });
        await learnClassNames(logFolder as never);
        assert.equal(selectPart({ key: 'myKey' } as never, 'text'), '.ced-42-myKey-1');
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('theme readActiveTheme caps deep/cyclic includes, tolerates malformed JSON, and falls back to built-in theme', async () => {
    resetMockState();
    const encode = (text: string) => new TextEncoder().encode(text);
    const extUri = MockUri.file('/ext');

    // 1. Cyclic include terminates and merges colors cleanly.
    configStore.set('', { 'workbench.colorTheme': 'Cyclic' });
    mockExtensions.push(
        {
            extensionUri: extUri,
            packageJSON: {
                contributes: {
                    themes: [
                        { id: 123, label: 'Invalid', path: './bad.json' },
                        { label: 'Cyclic', path: './themes/a.json' },
                        { label: 'Deep', path: './themes/d0.json' },
                        { label: 'Broken', path: './themes/missing.json' },
                        { label: 'Malformed', path: './themes/malformed.json' },
                        { label: 'Visual Studio Dark', path: './themes/vs-dark.json' },
                    ],
                },
            },
        },
    );
    mockFsFiles.set(MockUri.joinPath(extUri, 'themes/a.json').toString(), encode(JSON.stringify({ include: './b.json', colors: { a: '#111' } })));
    mockFsFiles.set(MockUri.joinPath(extUri, 'themes/b.json').toString(), encode(JSON.stringify({ include: './a.json', colors: { b: '#222' } })));
    const cyclic = await readActiveTheme();
    assert.equal(cyclic?.name, 'Cyclic');
    assert.deepEqual(cyclic?.colors, { b: '#222', a: '#111' });

    // 2. Deep include chain (>16) stops at MAX_INCLUDE_DEPTH without stack overflow.
    for (let i = 0; i < 25; i++) {
        mockFsFiles.set(
            MockUri.joinPath(extUri, `themes/d${i}.json`).toString(),
            encode(JSON.stringify({ include: `./d${i + 1}.json`, colors: { [`c${i}`]: '#fff' } })),
        );
    }
    configStore.set('', { 'workbench.colorTheme': 'Deep' });
    const deep = await readActiveTheme();
    assert.equal(deep?.colors.c0, '#fff');
    assert.equal(deep?.colors.c15, '#fff');
    assert.equal(deep?.colors.c20, undefined);

    // 3. Malformed JSON / non-object colors returns empty colors safely without throwing.
    mockFsFiles.set(MockUri.joinPath(extUri, 'themes/malformed.json').toString(), encode('null'));
    configStore.set('', { 'workbench.colorTheme': 'Malformed' });
    const malformed = await readActiveTheme();
    assert.equal(malformed?.name, 'Malformed');
    assert.deepEqual(malformed?.colors, {});
    assert.deepEqual(malformed?.tokenColors, []);

    // 4. Missing primary theme file falls back to Visual Studio Dark.
    mockFsFiles.set(MockUri.joinPath(extUri, 'themes/vs-dark.json').toString(), encode(JSON.stringify({ colors: { 'editor.foreground': '#ddd' }, tokenColors: [] })));
    configStore.set('', { 'workbench.colorTheme': 'Broken' });
    const fallback = await readActiveTheme();
    assert.equal(fallback?.name, 'Visual Studio Dark');
    assert.equal(fallback?.colors['editor.foreground'], '#ddd');

    // 5. Missing colorTheme setting still falls back to Visual Studio Dark without throwing.
    configStore.set('', {});
    const unsetFallback = await readActiveTheme();
    assert.equal(unsetFallback?.name, 'Visual Studio Dark');
});

test('links registerLinkText tolerates undefined link provider results and respects cancellation', async () => {
    resetMockState();
    const doc = {
        uri: MockUri.file('/doc.md'),
        offsetAt: (pos: MockPosition) => pos.character,
        positionAt: (offset: number) => new MockPosition(0, offset),
    };
    const disposable = registerLinkText(() => [
        { kind: 'link', from: 1, to: 5 },
        { kind: 'link', from: 1, to: 5, wholeLink: { from: 0, to: 20 } },
    ]);
    try {
        assert.ok(registeredLinkProvider);

        // Pre-cancelled token returns immediately without invoking executeLinkProvider.
        const cancelled = await registeredLinkProvider.provideDocumentLinks(doc, { isCancellationRequested: true });
        assert.deepEqual(cancelled, []);
        assert.equal(executedCommands.length, 0);

        // Undefined return from executeLinkProvider does not throw.
        commandHandlers.set('vscode.executeLinkProvider', () => undefined);
        const empty = await registeredLinkProvider.provideDocumentLinks(doc, { isCancellationRequested: false });
        assert.deepEqual(empty, []);

        // Cancellation arriving while executeLinkProvider is awaiting returns [].
        const token = { isCancellationRequested: false };
        commandHandlers.set('vscode.executeLinkProvider', async () => {
            token.isCancellationRequested = true;
            return [new MockDocumentLink(new MockRange(0, 6, 0, 19), MockUri.parse('https://example.com'))];
        });
        const cancelledMid = await registeredLinkProvider.provideDocumentLinks(doc, token);
        assert.deepEqual(cancelledMid, []);
    } finally {
        disposable.dispose();
    }
});

test('links registerLinkText resolves HTML links, prefers outer href over nested img src, and blocks unsafe schemes', async () => {
    resetMockState();
    const text = [
        'Badge: <a href="https://target.example.com"><img src="https://img.example.com/badge.png" alt="CI"></a>',
        '<a href="parking_lot.py">Parking Lot</a>',
        '<a href="#start-here">Start</a>',
        '<a href="javascript:alert(1)">BadJS</a>',
        '<a href="data:text/html,hi">BadData</a>',
        '<a href="file:///etc/passwd">BadFile</a>',
        '<a href="C%3A/Windows/win.ini">BadDrive</a>',
        '<a href="%5C%5Cserver%5Cshare">BadUnc</a>',
        '<a href="/\\server\\share">BadMixedUnc1</a>',
        '<a href="\\/server/share">BadMixedUnc2</a>',
        '<a href="%2F%5Cserver%5Cshare">BadEncodedMixedUnc</a>',
        '<a href="foo%00bar.md">BadNull</a>',
        '<a href="#bad%0afrag">BadFrag</a>',
        '<a href="/../../etc/passwd">BadRootTraversal</a>',
        '<a href="../outside.md">ParentOutside</a>',
    ].join('\n');
    const lines = text.split('\n');
    const offsets: number[] = [];
    let offset = 0;
    for (const line of lines) {
        offsets.push(offset);
        offset += line.length + 1;
    }
    const doc = {
        uri: MockUri.file('/repo/lld/README.md'),
        getText: () => text,
        offsetAt: (pos: MockPosition) => offsets[pos.line] + pos.character,
        positionAt: (pos: number) => {
            let line = 0;
            while (line + 1 < offsets.length && offsets[line + 1] <= pos) line++;
            return new MockPosition(line, pos - offsets[line]);
        },
    };
    // Simulate VS Code returning both the outer href URL and the inner img src URL on line 0.
    commandHandlers.set('vscode.executeLinkProvider', () => [
        new MockDocumentLink(new MockRange(0, 16, 0, 42), MockUri.parse('https://target.example.com')),
        new MockDocumentLink(new MockRange(0, 54, 0, 87), MockUri.parse('https://img.example.com/badge.png')),
    ]);
    const disposable = registerLinkText(() => collectMarkup(text));
    try {
        assert.ok(registeredLinkProvider);
        const resolved = await registeredLinkProvider.provideDocumentLinks(doc, { isCancellationRequested: false });
        assert.deepEqual(
            resolved.map((link) => [
                text.slice(doc.offsetAt(link.range.start), doc.offsetAt(link.range.end)),
                link.target?.toString(),
            ]),
            [
                ['CI', 'https://target.example.com'],
                ['Parking Lot', 'file:///repo/lld/parking_lot.py'],
                ['Start', 'file:///repo/lld/README.md#start-here'],
                ['ParentOutside', 'file:///repo/outside.md'],
            ],
        );

        // In untrusted workspaces, parent traversal escaping the workspace root is blocked while in-root links remain active.
        workspaceIsTrusted = false;
        const untrusted = await registeredLinkProvider.provideDocumentLinks(doc, { isCancellationRequested: false });
        assert.deepEqual(
            untrusted.map((link) => [
                text.slice(doc.offsetAt(link.range.start), doc.offsetAt(link.range.end)),
                link.target?.toString(),
            ]),
            [
                ['CI', 'https://target.example.com'],
                ['Parking Lot', 'file:///repo/lld/parking_lot.py'],
                ['Start', 'file:///repo/lld/README.md#start-here'],
            ],
        );
    } finally {
        workspaceIsTrusted = true;
        disposable.dispose();
    }
});

test('formula caches enforce renderer limit (4) and per-renderer count and char-budget LRU bounds', () => {
    // Renderer map keeps at most 4 distinct definition sets in LRU order.
    const r0 = findFormulaRenderer(['\\newcommand{\\fa}{a}']);
    const r1 = findFormulaRenderer(['\\newcommand{\\fb}{b}']);
    const r2 = findFormulaRenderer(['\\newcommand{\\fc}{c}']);
    const r3 = findFormulaRenderer(['\\newcommand{\\fd}{d}']);
    // Touch r0 so r1 becomes least recently used.
    assert.equal(findFormulaRenderer(['\\newcommand{\\fa}{a}']), r0);
    findFormulaRenderer(['\\newcommand{\\fe}{e}']);
    assert.equal(findFormulaRenderer(['\\newcommand{\\fa}{a}']), r0);
    assert.notEqual(findFormulaRenderer(['\\newcommand{\\fb}{b}']), r1);
    assert.ok(r2 && r3);

    // Per-renderer LRU enforces both entry count and SVG char budget.
    const cache = createFormulaCache(3, 25);
    const makeFormula = (size: number) => ({ image: 'x'.repeat(size), width: 1, height: 1, depth: 0 });
    cache.set('a', makeFormula(10));
    cache.set('b', makeFormula(10));
    assert.equal(cache.countEntries(), 2);
    assert.equal(cache.countChars(), 20);
    // Touch 'a' so 'b' becomes LRU; adding 10 chars exceeds budget 25 and evicts 'b'.
    assert.equal(cache.get('a').isHit, true);
    cache.set('c', makeFormula(10));
    assert.equal(cache.get('b').isHit, false);
    assert.equal(cache.get('a').isHit, true);
    assert.equal(cache.get('c').isHit, true);
    assert.equal(cache.countChars(), 20);

    // Oversized entry exceeding maxChars is skipped without evicting existing cached entries.
    cache.set('huge', makeFormula(30));
    assert.equal(cache.get('huge').isHit, false);
    assert.equal(cache.get('a').isHit, true);
    assert.equal(cache.get('c').isHit, true);
    assert.equal(cache.countEntries(), 2);
    assert.equal(cache.countChars(), 20);

    // Count cap (2) evicts LRU even when char budget has room.
    const countCache = createFormulaCache(2, 1000);
    countCache.set('k1', makeFormula(5));
    countCache.set('k2', makeFormula(5));
    assert.equal(countCache.get('k1').isHit, true);
    countCache.set('k3', makeFormula(5));
    assert.equal(countCache.get('k2').isHit, false);
    assert.equal(countCache.get('k1').isHit, true);
    assert.equal(countCache.get('k3').isHit, true);
    assert.equal(countCache.countEntries(), 2);
    assert.equal(countCache.countChars(), 10);
});

test('locateTokens splits multi-piece tokens across blockquote and list prefixes without crashing', () => {
    const text = '> ```c\n> /* one\n> two */\n> ```';
    const piece1From = text.indexOf('/* one\n');
    const piece1To = piece1From + '/* one\n'.length;
    const piece2From = text.indexOf('two */');
    const piece2To = piece2From + 'two */'.length;
    const block = {
        language: 'c',
        pieces: [
            { from: piece1From, to: piece1To },
            { from: piece2From, to: piece2To },
        ],
    };
    const tokens = [...locateTokens(text, block, (code) => [
        // Single comment token spanning across both pieces plus an out-of-range tail token.
        { from: 0, to: code.length, color: '#7f848e', isItalic: true, isBold: false },
        { from: code.length + 5, to: code.length + 10, color: '#ffffff', isItalic: false, isBold: false },
    ])];
    assert.equal(tokens.length, 2);
    assert.equal(text.slice(tokens[0].from, tokens[0].to), '/* one\n');
    assert.equal(text.slice(tokens[1].from, tokens[1].to), 'two */');
    // Neither span may include the '> ' blockquote prefix.
    assert.ok(!text.slice(tokens[0].from, tokens[0].to).includes('>'));
    assert.ok(!text.slice(tokens[1].from, tokens[1].to).includes('>'));
    assert.deepEqual([...locateTokens(text, { language: 'c', pieces: [] }, () => [{ from: 0, to: 2, color: '#fff', isItalic: false, isBold: false }])], []);
});

test('highlighter cache uses true LRU eviction with a 200-entry cap', async () => {
    const theme = {
        name: 'lru-dark',
        type: 'dark' as const,
        colors: { 'editor.foreground': '#abb2bf', 'editor.background': '#23272e' },
        tokenColors: [{ scope: ['keyword', 'storage.type'], settings: { foreground: '#c678dd' } }],
    };
    let resolveLoaded: (() => void) | undefined;
    const loaded = new Promise<void>((resolve) => {
        resolveLoaded = resolve;
    });
    const errors: unknown[] = [];
    const highlighter = await loadHighlighter(theme, () => resolveLoaded?.(), (error) => errors.push(error));
    try {
        assert.deepEqual(highlighter.highlight('int x0 = 0;', 'cpp'), []);
        await loaded;

        const first = highlighter.highlight('int x0 = 0;', 'cpp');
        const second = highlighter.highlight('int x1 = 1;', 'cpp');
        for (let i = 2; i < 200; i++) highlighter.highlight(`int x${i} = ${i};`, 'cpp');

        // Touch x0 so it becomes MRU and x1 becomes LRU.
        assert.equal(highlighter.highlight('int x0 = 0;', 'cpp'), first);
        // Entry 201 evicts x1, keeping x0 in cache.
        highlighter.highlight('int x200 = 200;', 'cpp');
        assert.equal(highlighter.highlight('int x0 = 0;', 'cpp'), first);
        assert.notEqual(highlighter.highlight('int x1 = 1;', 'cpp'), second);
        assert.deepEqual(errors, []);
    } finally {
        highlighter.dispose();
    }
});

test('lru touchLru and setLru enforce recency order, eviction cap, and non-positive cap', () => {
    const map = new Map<string, number>();
    assert.equal(touchLru(map, 'missing'), undefined);
    setLru(map, 'a', 1, 2);
    setLru(map, 'b', 2, 2);
    assert.equal(touchLru(map, 'a'), 1);
    setLru(map, 'c', 3, 2);
    assert.deepEqual([...map.entries()], [['a', 1], ['c', 3]]);
    // Updating existing key moves it to MRU without evicting the other entry.
    setLru(map, 'a', 10, 2);
    assert.deepEqual([...map.entries()], [['c', 3], ['a', 10]]);
    // Non-positive maxEntries deletes existing key and inserts nothing.
    setLru(map, 'c', 99, 0);
    assert.deepEqual([...map.entries()], [['a', 10]]);
    setLru(map, 'd', 4, -1);
    assert.deepEqual([...map.entries()], [['a', 10]]);
});

test('markup findLineStart handles offset 0 on newline-prefixed text and listTables caches in O(1)', () => {
    assert.equal(findLineStart('\nhello\nworld', 0), 0);
    assert.equal(findLineStart('\nhello\nworld', 1), 1);
    assert.equal(findLineStart('\nhello\nworld', 6), 1);
    assert.equal(findLineStart('\nhello\nworld', 7), 7);

    const markups = collectMarkup('| a | b |\n| - | - |\n| 1 | 2 |\n');
    const first = listTables(markups);
    const second = listTables(markups);
    assert.equal(first.length, 1);
    assert.equal(first, second);
});

test('styles clampInt and clampFloat validate bounds before flooring', () => {
    assert.equal(clampInt(0.5, 4, 1, 32), 1);
    assert.equal(clampInt(0, 4, 1, 32), 4);
    assert.equal(clampInt(-5, 4, 1, 32), 4);
    assert.equal(clampInt(0, 600, 0, 100_000), 0);
    assert.equal(clampInt(1e300, 600, 0, 100_000), 100_000);
    assert.equal(clampInt(Number.NaN, 4, 1, 32), 4);
    assert.equal(clampFloat(0.5, 12, 6, 128), 6);
    assert.equal(clampFloat(0, 12, 6, 128), 12);
    assert.equal(clampFloat(1.5, 0, 0, 256), 1.5);
});

test('Tab behind the marker of a bullet moves the bullet, and stays a plain Tab everywhere else', async () => {
    resetMockState();
    // Each cursor is a | in the text. A refused edit stands for a key that came in the meantime.
    const pressTab = async (marked: string, { languageId = 'markdown', tabSize = 4, indentSize = 0, insertSpaces = true, refusals = 0, typeOn = (text: string) => `${text}x` } = {}) => {
        const pieces = marked.split('|');
        let text = pieces.join('');
        const cursors = pieces.slice(0, -1).map((_piece, i) => pieces.slice(0, i + 1).join('').length);
        const document = {
            languageId,
            get lineCount() {
                return text.split('\n').length;
            },
            getText: () => text,
            lineAt: (at: number | MockPosition) => {
                const line = text.split('\n')[typeof at === 'number' ? at : at.line];
                if (line === undefined) throw new Error('Illegal value for `line`');
                return { text: line };
            },
            offsetAt: ({ line, character }: MockPosition) => text.split('\n').slice(0, line).join('\n').length + (line > 0 ? 1 : 0) + character,
        };
        const editor = {
            document,
            options: { tabSize, indentSize: indentSize || tabSize, insertSpaces },
            selections: cursors.map((offset) => {
                const before = text.slice(0, offset).split('\n');
                return { isEmpty: true, active: new MockPosition(before.length - 1, before.at(-1)!.length) };
            }),
            edit: async (change: (builder: { insert: (at: MockPosition, added: string) => void }) => void) => {
                const inserts: { offset: number; added: string }[] = [];
                change({ insert: (at, added) => inserts.push({ offset: document.offsetAt(at), added }) });
                if (refusals-- > 0) {
                    text = typeOn(text);
                    return false;
                }
                for (const { offset, added } of inserts.sort((a, b) => b.offset - a.offset)) text = text.slice(0, offset) + added + text.slice(offset);
                return true;
            },
        };
        activeTextEditor = editor;
        executedCommands.length = 0;
        const keys = registerBulletKeys();
        const isOn = executedCommands.some(({ command, args }) => command === 'setContext' && args[1] === true);
        await commandHandlers.get('ideCustomizations.markdownBullet.indent')!();
        const isPlain = executedCommands.some(({ command }) => command === 'tab');
        keys.dispose();
        assert.equal(commandHandlers.size, 0);
        assert.equal(onDidChangeTextEditorSelection.count(), 0);
        if (isOn) assert.deepEqual(executedCommands.at(-1), { command: 'setContext', args: ['ideCustomizations.atMarkdownBullet', false] });
        return isOn ? (isPlain ? 'plain' : text) : 'off';
    };

    assert.equal(await pressTab('- c. What?\n- |'), '- c. What?\n    - ');
    assert.equal(await pressTab('- a\n    - |'), '- a\n        - ');
    assert.equal(await pressTab('* a\n* |'), '* a\n    * ');
    assert.equal(await pressTab('+ |text'), '    + text');
    // The bullet goes to the next tab stop, not always four further.
    assert.equal(await pressTab('- a\n  - |'), '- a\n    - ');
    assert.equal(await pressTab('- a\n- |', { tabSize: 2 }), '- a\n  - ');
    assert.equal(await pressTab('- a\n\t- |', { insertSpaces: false }), '- a\n\t\t- ');
    assert.equal(await pressTab('- a\n\t- |', { tabSize: 8, indentSize: 4 }), '- a\n\t    - ');
    // In a quote, the bullet moves and the > stays.
    assert.equal(await pressTab('> - a\n> - |'), '> - a\n>   - ');
    assert.equal(await pressTab('- |\n- b\n- |'), '    - \n- b\n    - ');
    // Indented this far, a bullet reads as code, but it is still the bullet that moves.
    assert.equal(await pressTab('    - |'), '        - ');
    assert.equal(await pressTab('- a\n- |', { refusals: 2 }), '- a\n    - xx');
    // Backspace took the bullet or its line away before it could move.
    for (const rest of ['- a', '- a\n', '- a\ntext']) assert.equal(await pressTab('- a\n- |', { refusals: 1, typeOn: () => rest }), rest);

    for (const text of ['-|', '```\n- |\n```', '```yaml\n- |', '$$\n- |\n$$', '$$\nx\n- |', '- |\n```\n- |\n```']) assert.equal(await pressTab(text), 'plain', text);
    for (const text of ['- a|', '- a |', '-  |', '1. |', '- [ ] |', '|- ', '- |\ntext|', 'a - |', '|']) assert.equal(await pressTab(text), 'off', text);
    assert.equal(await pressTab('- |', { languageId: 'yaml' }), 'off');
});

test('the bullet Tab shortcut follows the cursor, and an edit alone never turns it off', () => {
    resetMockState();
    let lines = [''];
    const document = {
        languageId: 'markdown',
        get lineCount() {
            return lines.length;
        },
        lineAt: (at: number | MockPosition) => {
            const text = lines[typeof at === 'number' ? at : at.line];
            if (text === undefined) throw new Error('Illegal value for `line`');
            return { text };
        },
    };
    const editor = { document, selections: [{ isEmpty: true, active: new MockPosition(0, 0) }] };
    activeTextEditor = editor;
    const keys = registerBulletKeys();
    const isOn = () => executedCommands.filter(({ command }) => command === 'setContext').at(-1)?.args[1] ?? false;
    const change = (next: string[], ...parts: { line: number; character: number; text: string }[]) => {
        lines = next;
        onDidChangeTextDocument.fire({ document, contentChanges: parts.map(({ line, character, text }) => ({ range: new MockRange(line, character, line, character), text })) });
    };
    const moveCursor = (line: number, character: number, isEmpty = true) => {
        editor.selections = [{ isEmpty, active: new MockPosition(line, character) }];
        onDidChangeTextEditorSelection.fire({ textEditor: editor });
    };

    assert.equal(isOn(), false);
    // The typed dash is enough, before the news of the cursor.
    change(['-'], { line: 0, character: 0, text: '-' });
    assert.equal(isOn(), true);
    moveCursor(0, 1);
    change(['- '], { line: 0, character: 1, text: ' ' });
    moveCursor(0, 2);
    // Tab itself puts spaces in front of the dash, and the next Tab can come before the cursor.
    change(['    - '], { line: 0, character: 0, text: '    ' });
    assert.equal(isOn(), true);
    moveCursor(0, 6);
    change(['    - ', 'new'], { line: 1, character: 0, text: 'new' });
    assert.equal(isOn(), true);
    // The second part is on a line that the first one took away.
    change(['    - '], { line: 0, character: 6, text: '' }, { line: 7, character: 0, text: 'x' });
    assert.equal(isOn(), true);
    // A letter behind the marker, a selection, and another file in front turn it off.
    change(['    - a'], { line: 0, character: 6, text: 'a' });
    moveCursor(0, 7);
    assert.equal(isOn(), false);
    moveCursor(0, 6);
    assert.equal(isOn(), true);
    moveCursor(0, 6, false);
    assert.equal(isOn(), false);
    // The language of the open file changes, which VS Code reports as a file that opens.
    document.languageId = 'plaintext';
    moveCursor(0, 6);
    assert.equal(isOn(), false);
    document.languageId = 'markdown';
    onDidOpenTextDocument.fire(document);
    assert.equal(isOn(), true);
    activeTextEditor = undefined;
    onDidChangeActiveTextEditor.fire(undefined);
    assert.equal(isOn(), false);
    keys.dispose();
    assert.equal(onDidOpenTextDocument.count(), 0);
    assert.equal(onDidChangeTextDocument.count(), 0);
    assert.equal(onDidChangeActiveTextEditor.count(), 0);
});

test('handles adversarial Markdown, malformed theme colors, and non-numeric indentSize safely', async () => {
    const { collectMarkup, growToSymbols } = await import('../src/features/markdown-editing/markup.ts');
    const { sanitizeThemeColors } = await import('../src/features/markdown-editing/theme.ts');
    const { normalizeIndentOptions } = await import('../src/features/markdown-editing/bullet-keys.ts');

    // 15,000 adjacent hidden spans must not overflow the call stack in growToSymbols.
    const manyHidden = collectMarkup('![](a)'.repeat(15_000));
    const grown = growToSymbols({ from: 0, to: 0 }, manyHidden);
    assert.equal(grown.from, 0);
    assert.ok(grown.to > 0);

    // Many spaces/quotes across lines in a completed task item must stay linear (no quadratic ReDoS in doneTaskText).
    const started = performance.now();
    const taskMarkups = collectMarkup(`- [x] start\n${'>   item\n'.repeat(2_000)}  ${' '.repeat(5_000)}end`);
    assert.ok(performance.now() - started < 200, 'doneTaskText scan stayed linear');
    assert.ok(taskMarkups.some((m) => m.kind === 'doneTaskText'));

    // Non-string and CSS-injection theme colors are stripped.
    assert.deepEqual(sanitizeThemeColors({
        'editor.foreground': '#ffffff',
        'editor.background': '#1e1e1eff',
        badNum: 123,
        cssInject: '#fff; } * { display: none',
    }), {
        'editor.foreground': '#ffffff',
        'editor.background': '#1e1e1eff',
    });

    // Non-numeric editor.options.indentSize / tabSize never produce NaN.
    assert.deepEqual(normalizeIndentOptions({ tabSize: 'auto', indentSize: 'tabSize', insertSpaces: true }), { tabSize: 4, indentSize: 4, insertSpaces: true });
    assert.deepEqual(normalizeIndentOptions({ tabSize: 2, indentSize: 'tabSize', insertSpaces: false }), { tabSize: 2, indentSize: 2, insertSpaces: false });

    // Expanded, NAT64, IPv4-compatible, 6to4, and site-local IPv6 addresses are all blocked.
    const { isBlockedIpAddress } = await import('../src/features/markdown-editing/images.ts');
    for (const ip of ['0:0:0:0:0:0:0:1', '0:0:0:0:0:0:0:0', '::127.0.0.1', '0:0:0:0:0:ffff:127.0.0.1', '64:ff9b::127.0.0.1', '2002:7f00:1::1', 'fec0::1', '198.18.0.1']) {
        assert.equal(isBlockedIpAddress(ip), true, `expected ${ip} to be blocked`);
    }
    assert.equal(isBlockedIpAddress('2606:2800:220:1:248:1893:25c8:1946'), false);
    assert.equal(isBlockedIpAddress('93.184.216.34'), false);
});
