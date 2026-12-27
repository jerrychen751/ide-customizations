import type { RawFinding, RelatedLocation } from './classify.ts';
import type { SnippetExtension, SnippetLanguage } from './fences.ts';
import { getFence } from './hover-text.ts';
import { type ServerLaunch, type ServerProcess, type Spawn, startServerProcess } from './process.ts';
import type { Position, Range } from './virtual.ts';

export type ServerKind = 'clangd' | 'basedpyright' | 'tsserver';

export const SERVER_BY_LANGUAGE: Record<SnippetLanguage, ServerKind> = { cuda: 'clangd', cpp: 'clangd', c: 'clangd', python: 'basedpyright', typescript: 'tsserver', javascript: 'tsserver' };

export interface ServerSetup extends ServerLaunch {
    // For clangd: the clang and clang++ of the same installation, which know its standard library. Without them, it searches in PATH.
    compilers?: { c: string; cpp: string };
}

interface SnippetFile {
    path: string;
    extension: SnippetExtension;
    text: string;
}

export interface Hover {
    markdown: string;
    range?: Range;
}

export interface Definition {
    path: string;
    range: Range;
}

// One running server, with the files that are open in it.
export interface ServerConnection {
    // Opens the file, or sends its new text, and resolves once the server has reported on that text. Rejects when the file changes or closes before that.
    check: (file: SnippetFile) => Promise<void>;
    close: (path: string) => void;
    readHover: (path: string, position: Position) => Promise<Hover | null>;
    findDefinitions: (path: string, position: Position) => Promise<Definition[]>;
    stop: () => Promise<void>;
}

export interface ConnectionEvents {
    // Called at once, while the server is still getting ready.
    onStart: (process: ServerProcess) => void;
    // The findings come with the text that they belong to.
    onFindings: (path: string, text: string, findings: RawFinding[]) => void;
    // What the server says about its own setup, such as a mistake in its settings file.
    onNotice: (message: string) => void;
    onExit: (reason: string) => void;
}

interface PendingRequest {
    resolve: (result: unknown) => void;
    reject: (error: Error) => void;
}

// Requests that wait for an answer, by number. Each one ends when the server answers or exits, and one that takes too long means that the server hangs.
function createRequestTable(onHang: (reason: string) => void) {
    const pending = new Map<number, PendingRequest>();
    let last = 0;
    let closedBy: string | undefined;
    return {
        add: <T>(send: (id: number) => void, limitSeconds = 30, killOnTimeout = true): Promise<T> => new Promise<T>((resolve, reject) => {
            if (closedBy !== undefined) {
                reject(new Error(closedBy));
                return;
            }
            const id = ++last;
            const timer = setTimeout(() => {
                const reason = `no answer within ${limitSeconds} seconds`;
                if (killOnTimeout) onHang(reason);
                else pending.get(id)?.reject(new Error(reason));
            }, limitSeconds * 1000);
            const settle = () => {
                clearTimeout(timer);
                pending.delete(id);
            };
            pending.set(id, {
                resolve: (result) => {
                    settle();
                    resolve(result as T);
                },
                reject: (error) => {
                    settle();
                    reject(error);
                },
            });
            send(id);
        }),
        get: (id: number | undefined) => (id === undefined ? undefined : pending.get(id)),
        close: (reason: string) => {
            closedBy = reason;
            for (const request of [...pending.values()]) request.reject(new Error(reason));
        },
    };
}

export function toFileUri(filePath: string): string {
    if (/^[A-Za-z]:[/\\]/.test(filePath)) {
        const normalized = filePath.replaceAll('\\', '/');
        return `file:///${normalized.split('/').map((part, i) => (i === 0 ? part : encodeURIComponent(part))).join('/')}`;
    }
    return `file://${filePath.split('/').map(encodeURIComponent).join('/')}`;
}

// Servers escape other characters than encodeURIComponent does, so files are compared by path and never by address.
export function toPath(uri: string): string {
    if (!uri.startsWith('file://')) return uri;
    let rest = uri.slice('file://'.length);
    if (rest.toLowerCase().startsWith('localhost/')) rest = rest.slice('localhost'.length);
    try {
        const decoded = decodeURIComponent(rest);
        if (/^\/[A-Za-z]:\//.test(decoded)) return decoded.slice(1).replaceAll('/', '\\');
        return decoded;
    } catch {
        return uri;
    }
}

function normalizeFilePath(filePath: string): string {
    if (/^[A-Za-z]:[/\\]/.test(filePath)) return `${filePath[0]!.toLowerCase()}${filePath.slice(1).replaceAll('/', '\\')}`;
    return filePath;
}

function readDirname(filePath: string): string {
    const cut = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'));
    if (cut < 0) return '.';
    if (cut === 0) return '/';
    const dir = filePath.slice(0, cut);
    return /^[A-Za-z]:$/.test(dir) ? `${dir}\\` : dir;
}

// Servers may answer with the real path of a folder that was given to them by a link, and each snippet file has a name of its own.
export function isSameSnippet(filePath: string, other: string): boolean {
    const readBase = (value: string) => value.slice(Math.max(value.lastIndexOf('/'), value.lastIndexOf('\\')) + 1);
    const base = readBase(filePath);
    return base !== '' && base === readBase(other);
}

// Names the module that a Python or TypeScript name comes from, unless that is the snippet itself. clangd names the header by itself.
export function addOrigin(hover: Hover, snippetPath: string, [definition]: Definition[]): Hover {
    if (!definition || isSameSnippet(definition.path, snippetPath)) return hover;
    const normalized = definition.path.replaceAll('\\', '/');
    const python = /.*\/(?:typeshed[^/]*\/(?:stdlib|stubs\/[^/]+)|(?:site|dist)-packages|lib\/python3\.\d+t?|Lib(?:\/site-packages)?)\/(.+)\.pyi?$/.exec(normalized)?.[1];
    const origin = python?.replace(/\/__init__$/, '').replace(/^([^/]+)-stubs(?=\/|$)/, '$1').replaceAll('/', '.')
        ?? /\/typescript\/lib\/(lib\.[\w.]+)$/.exec(normalized)?.[1]
        ?? /.*\/node_modules\/(?:@types\/)?((?:@[^/]+\/)?[^/]+)\//.exec(normalized)?.[1];
    return origin ? { ...hover, markdown: `${hover.markdown}\n\nprovided by \`${origin}\`` } : hover;
}

interface LspDiagnostic {
    range: Range;
    severity?: number;
    code?: string | number;
    source?: string;
    message: string;
    tags?: number[];
    relatedInformation?: { message: string; location: { uri: string; range: Range } }[];
}

interface LspMessage {
    id?: number;
    method?: string;
    params?: unknown;
    result?: unknown;
    error?: { message: string };
}

interface LspOptions {
    readLanguageId: (extension: SnippetExtension) => string;
    // What the server gets when it asks for a section of the settings.
    settings: Record<string, unknown>;
    // Sent right before a file is opened.
    prepareFile?: (file: SnippetFile) => { method: string; params: unknown } | undefined;
    hasOwnOrigins: boolean;
}

async function connectLanguageServer(spawn: Spawn, launch: ServerLaunch, events: ConnectionEvents, options: LspOptions): Promise<ServerConnection> {
    // The report on a file is waited for like the answer to a request.
    const files = new Map<string, { path: string; version: number; text: string; reportId: number | undefined; report: Promise<void> }>();
    // Counted for all files together, so that a file that is opened again gets no version that it had before.
    let lastVersion = 0;
    let isColdCheck = true;
    const requests = createRequestTable((reason) => server.kill(reason));
    const severities = ['error', 'warning', 'information', 'hint'] as const;

    const send = (message: LspMessage) => {
        const body = JSON.stringify({ jsonrpc: '2.0', ...message });
        server.write(`Content-Length: ${Buffer.byteLength(body, 'utf8')}\r\n\r\n${body}`);
    };
    const request = <T>(method: string, params: unknown, limitSeconds = 30, killOnTimeout = true) => requests.add<T>((id) => send({ id, method, params }), limitSeconds, killOnTimeout);

    const receiveDiagnostics = ({ uri, version, diagnostics }: { uri: string; version?: number; diagnostics: LspDiagnostic[] }) => {
        const receivedPath = toPath(uri);
        const file = files.get(normalizeFilePath(receivedPath));
        // clangd also reports on its own settings file.
        for (const { source, message } of diagnostics) if (source === 'clangd-config') events.onNotice(`${receivedPath}: ${message}`);
        // A report on an older text (or a didClose clear with no version) is out of date.
        if (!file || version !== file.version) return;
        isColdCheck = false;
        events.onFindings(file.path, file.text, diagnostics.map(({ range, severity, code, message, tags, relatedInformation }): RawFinding => ({
            range,
            severity: severities[(severity ?? 1) - 1] ?? 'error',
            code: code === undefined ? undefined : String(code),
            message,
            isUnnecessary: tags?.includes(1) === true,
            related: (relatedInformation ?? []).map(({ message: text, location }): RelatedLocation => {
                const place = toPath(location.uri);
                return { message: text, range: location.range, ...(isSameSnippet(place, file.path) ? {} : { path: place }) };
            }),
        })));
        requests.get(file.reportId)?.resolve(undefined);
    };

    const server: ServerProcess = startServerProcess(spawn, launch, (raw) => {
        const message = raw as LspMessage;
        if (message.method === undefined) {
            const waiting = requests.get(message.id);
            if (message.error) waiting?.reject(new Error(message.error.message));
            else waiting?.resolve(message.result);
        } else if (message.method === 'textDocument/publishDiagnostics') {
            receiveDiagnostics(message.params as Parameters<typeof receiveDiagnostics>[0]);
        } else if (message.method === 'window/logMessage') {
            const { message: text } = message.params as { message: string };
            // What basedpyright says about an interpreter that it cannot run. The rest is of no use to a reader.
            if (text.startsWith('Unable to get ')) events.onNotice(text);
        } else if (message.id !== undefined) {
            const items = message.method === 'workspace/configuration' ? (message.params as { items: { section?: string }[] }).items : undefined;
            send({ id: message.id, result: items ? items.map(({ section }) => options.settings[section ?? ''] ?? null) : null });
        }
    }, (reason) => {
        requests.close(reason);
        events.onExit(reason);
    });
    events.onStart(server);

    try {
        await request('initialize', {
            processId: process.pid,
            rootUri: null,
            // The classification reads the messages.
            locale: 'en',
            capabilities: {
                general: { positionEncodings: ['utf-16'] },
                workspace: { configuration: true },
                textDocument: {
                    hover: { contentFormat: ['markdown'] },
                    definition: { linkSupport: false },
                    // With related information on, clangd keeps "did you mean" in the message and lists the declaration apart from it.
                    publishDiagnostics: { relatedInformation: true, versionSupport: true, tagSupport: { valueSet: [1] } },
                },
            },
        }, 60);
    } catch (error) {
        server.kill();
        throw error;
    }
    send({ method: 'initialized', params: {} });

    const createPositionParams = (filePath: string, position: Position) => ({ textDocument: { uri: toFileUri(filePath) }, position });
    const findDefinitions = async (filePath: string, position: Position): Promise<Definition[]> => {
        const result = await request<{ uri: string; range: Range } | { uri: string; range: Range }[] | null>('textDocument/definition', createPositionParams(filePath, position), 15, false);
        return (result === null ? [] : [result].flat()).map(({ uri, range }) => ({ path: toPath(uri), range }));
    };
    return {
        check: (file) => {
            const { path: filePath, extension, text } = file;
            const key = normalizeFilePath(filePath);
            const open = files.get(key);
            if (open?.text === text) return open.report;
            requests.get(open?.reportId)?.reject(new Error('The file has changed.'));
            const uri = toFileUri(filePath);
            const version = ++lastVersion;
            let reportId: number | undefined;
            const report = requests.add<void>((id) => {
                reportId = id;
                if (open) {
                    // Without the last field, clangd skips a version that is edited again at once, and never answers when the text is then back to what it was.
                    send({ method: 'textDocument/didChange', params: { textDocument: { uri, version }, contentChanges: [{ text }], wantDiagnostics: true } });
                    return;
                }
                const preparation = options.prepareFile?.(file);
                if (preparation) send(preparation);
                send({ method: 'textDocument/didOpen', params: { textDocument: { uri, languageId: options.readLanguageId(extension), version, text } } });
            }, isColdCheck ? 60 : 30);
            files.set(key, { path: filePath, version, text, reportId, report });
            return report;
        },
        close: (filePath) => {
            const key = normalizeFilePath(filePath);
            const file = files.get(key);
            if (!file) return;
            files.delete(key);
            requests.get(file.reportId)?.reject(new Error('The file was closed.'));
            send({ method: 'textDocument/didClose', params: { textDocument: { uri: toFileUri(filePath) } } });
        },
        readHover: async (filePath, position) => {
            const [result, definitions] = await Promise.all([
                request<{ contents: { value: string }; range?: Range } | null>('textDocument/hover', createPositionParams(filePath, position), 15, false),
                options.hasOwnOrigins ? [] : findDefinitions(filePath, position).catch(() => []),
            ]);
            if (!result) return null;
            // clangd puts a dash in front of each description, and those in many headers, such as the ones of CUDA, bring their own.
            const markdown = result.contents.value.replace(/^(- `.*` - ) *- +/gm, '$1');
            return addOrigin({ markdown, ...(result.range ? { range: result.range } : {}) }, filePath, definitions);
        },
        findDefinitions,
        stop: () => server.stop(async () => {
            await request('shutdown', undefined);
            send({ method: 'exit' });
        }),
    };
}

function connectClangd(spawn: Spawn, setup: ServerSetup, events: ConnectionEvents): Promise<ServerConnection> {
    const compilers = setup.compilers ?? { c: 'clang', cpp: 'clang++' };
    return connectLanguageServer(spawn, setup, events, {
        settings: {},
        hasOwnOrigins: true,
        readLanguageId: (extension) => (extension === 'cu' ? 'cuda-cpp' : extension),
        prepareFile: ({ path: filePath, extension }) => {
            // CUDA files get their flags from the user's own clangd config, which matches them by file name.
            if (extension !== 'c' && extension !== 'cpp') return undefined;
            const compilationCommand = [compilers[extension], extension === 'c' ? '-std=c17' : '-std=c++23', '-Wall', '-Wextra', filePath];
            const compilationDatabaseChanges = { [filePath]: { workingDirectory: readDirname(filePath), compilationCommand } };
            return { method: 'workspace/didChangeConfiguration', params: { settings: { compilationDatabaseChanges } } };
        },
    });
}

function connectBasedpyright(spawn: Spawn, launch: ServerLaunch, events: ConnectionEvents, pythonPath: string | undefined): Promise<ServerConnection> {
    const analysis = { typeCheckingMode: 'basic', diagnosticMode: 'openFilesOnly', autoImportCompletions: false };
    return connectLanguageServer(spawn, launch, events, {
        settings: { python: { pythonPath, analysis }, 'python.analysis': analysis, basedpyright: { analysis }, 'basedpyright.analysis': analysis },
        hasOwnOrigins: false,
        readLanguageId: () => 'python',
    });
}

// tsserver counts lines and columns from 1.
interface TsLocation {
    line: number;
    offset: number;
}

interface TsSpan {
    start: TsLocation;
    end: TsLocation;
}

interface TsDiagnostic extends TsSpan {
    text: string;
    code: number;
    category: string;
    reportsUnnecessary?: boolean;
    relatedInformation?: { message: string; span?: TsSpan & { file: string } }[];
}

interface TsQuickInfo extends TsSpan {
    kind: string;
    displayString: string;
    documentation: string;
    tags: { name: string; text?: string }[];
}

function toRange({ start, end }: TsSpan): Range {
    return { start: { line: start.line - 1, character: start.offset - 1 }, end: { line: end.line - 1, character: end.offset - 1 } };
}

async function connectTsserver(spawn: Spawn, launch: ServerLaunch, events: ConnectionEvents): Promise<ServerConnection> {
    const files = new Map<string, { text: string; report?: Promise<void> }>();
    const requests = createRequestTable((reason) => server.kill(reason));
    const server = startServerProcess(spawn, launch, (raw) => {
        const message = raw as { type: string; request_seq?: number; success?: boolean; message?: string; body?: unknown };
        if (message.type !== 'response') return;
        const waiting = requests.get(message.request_seq);
        if (message.success) waiting?.resolve(message.body);
        // Asking about a place without a symbol counts as a failed request.
        else if (message.message === 'No content available.') waiting?.resolve(undefined);
        else waiting?.reject(new Error(message.message ?? 'tsserver refused a request.'));
    }, (reason) => {
        requests.close(reason);
        events.onExit(reason);
    });
    events.onStart(server);
    // tsserver takes these two characters for the end of a message, like a newline.
    const send = (seq: number, command: string, args: unknown) => server.write(`${JSON.stringify({ seq, type: 'request', command, arguments: args }).replaceAll('\u2028', '\\u2028').replaceAll('\u2029', '\\u2029')}\n`);
    const request = <T>(command: string, args: unknown, limitSeconds = 30, killOnTimeout = true) => requests.add<T>((seq) => send(seq, command, args), limitSeconds, killOnTimeout);

    try {
        await request('compilerOptionsForInferredProjects', {
            options: {
                module: 'ESNext', target: 'ES2022', moduleResolution: 'Bundler', allowJs: true, checkJs: true, strict: false, noEmit: true, jsx: 'Preserve', allowNonTsExtensions: true,
                // A block is no script of a page, where names such as name or Node are taken.
                moduleDetection: 'force',
                // Also knows what is newer than the target.
                lib: ['lib.esnext.full.d.ts'],
            },
        }, 60);
    } catch (error) {
        server.kill();
        throw error;
    }

    const createPositionParams = (file: string, { line, character }: Position) => ({ file, line: line + 1, offset: character + 1 });
    const findDefinitions = async (filePath: string, position: Position): Promise<Definition[]> =>
        ((await request<(TsSpan & { file: string })[] | undefined>('definition', createPositionParams(filePath, position), 15, false)) ?? []).map((each) => ({ path: each.file, range: toRange(each) }));
    let isColdCheck = true;
    return {
        check: ({ path: filePath, extension, text }) => {
            const key = normalizeFilePath(filePath);
            const open = files.get(key);
            if (open?.text === text && open.report) return open.report;
            // TypeScript starts a new line at these two characters, and a note does not.
            const code = text.replace(/[\u2028\u2029]/g, ' ');
            // These two commands have no answer, so they take no number that anything waits for.
            if (!open) send(0, 'open', { file: filePath, fileContent: code, scriptKindName: extension.toUpperCase(), projectRootPath: readDirname(filePath) });
            else if (open.text !== text) {
                const lines = open.text.split('\n');
                send(0, 'change', { file: filePath, line: 1, offset: 1, endLine: lines.length, endOffset: (lines.at(-1)?.length ?? 0) + 1, insertString: code });
            }
            const file: { text: string; report?: Promise<void> } = { text };
            files.set(key, file);
            const checkTimeout = isColdCheck ? 60 : 30;
            file.report = (async () => {
                const reports: TsDiagnostic[][] = await Promise.all(['syntacticDiagnosticsSync', 'semanticDiagnosticsSync', 'suggestionDiagnosticsSync'].map((command) => request<TsDiagnostic[]>(command, { file: filePath }, checkTimeout)));
                isColdCheck = false;
                if (files.get(key) !== file) throw new Error('The file has changed or was closed.');
                events.onFindings(filePath, text, reports.flat().map((each): RawFinding => ({
                    range: toRange(each),
                    severity: each.category === 'error' || each.category === 'warning' ? each.category : 'hint',
                    code: String(each.code),
                    message: each.text,
                    isUnnecessary: each.reportsUnnecessary === true,
                    related: (each.relatedInformation ?? []).flatMap(({ message, span }): RelatedLocation[] => (span ? [{ message, range: toRange(span), ...(isSameSnippet(span.file, filePath) ? {} : { path: span.file }) }] : [])),
                })));
            })();
            // After a refusal, the next check of the same text asks again.
            file.report.catch(() => delete file.report);
            return file.report;
        },
        close: (filePath) => {
            if (files.delete(normalizeFilePath(filePath))) send(0, 'close', { file: filePath });
        },
        readHover: async (filePath, position) => {
            const [info, definitions] = await Promise.all([request<TsQuickInfo | undefined>('quickinfo', createPositionParams(filePath, position), 15, false), findDefinitions(filePath, position).catch(() => [])]);
            // For a name that it cannot resolve, tsserver answers with a bare "any".
            if (!info || (info.kind === '' && info.displayString === 'any')) return null;
            const formatCode = (code: string) => `${getFence(code, 3)}typescript\n${code}\n${getFence(code, 3)}`;
            const tagLines = info.tags.map(({ name, text = '' }) => {
                const [subject = '', ...rest] = name === 'param' || name === 'template' ? text.split(' ') : [];
                if (subject !== '') return `*@${name}* \`${subject}\`${rest.length > 0 ? `: ${rest.join(' ').replace(/^- /, '')}` : ''}`;
                if (name === 'example' && !/^ *(?:`{3}|~{3})/m.test(text)) return `*@example*\n${formatCode(text)}`;
                return `*@${name}*${text.includes('\n') ? '\n' : ' '}${text}`.trimEnd();
            });
            const markdown = [formatCode(info.displayString), info.documentation, ...tagLines].filter((part) => part !== '').join('\n\n');
            return addOrigin({ markdown, range: toRange(info) }, filePath, definitions);
        },
        findDefinitions,
        stop: () => server.stop(async () => send(0, 'exit', undefined)),
    };
}

// pythonPath is the interpreter whose packages the code may import.
export function connectServer(kind: ServerKind, spawn: Spawn, setup: ServerSetup, events: ConnectionEvents, pythonPath: string | undefined): Promise<ServerConnection> {
    if (kind === 'clangd') return connectClangd(spawn, setup, events);
    return kind === 'basedpyright' ? connectBasedpyright(spawn, setup, events, pythonPath) : connectTsserver(spawn, setup, events);
}
