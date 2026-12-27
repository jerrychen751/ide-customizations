import { classifyFindings, type Finding, type RawFinding, removeVirtualNames } from './classify.ts';
import type { SnippetLanguage } from './fences.ts';
import type { ServerProcess, Spawn } from './process.ts';
import { connectServer, type ConnectionEvents, type Definition, type Hover, isSameSnippet, SERVER_BY_LANGUAGE, type ServerConnection, type ServerKind, type ServerSetup } from './servers.ts';
import { buildVirtualDocuments, type Position, type Range, toNoteRange, toVirtualPosition, type VirtualDocument } from './virtual.ts';

export interface Note {
    id: string;
    text: string;
    // Imports and includes in the note are relative to this folder. A settings file in it or in a folder above it can make a server run any program, so it is given only when the reader trusts it.
    folder?: string;
    pythonPath?: string;
}

export interface CodeIntelOptions {
    spawn: Spawn;
    // Rejects with a message for the reader when the server is not installed.
    findServer: (kind: ServerKind) => Promise<ServerSetup>;
    // At most 2 ** 31 - 1, the longest time that a timer can wait.
    idleMilliseconds: number;
    isPythonJoined: boolean;
    log: (level: 'info' | 'error', message: string) => void;
    onFindingsChanged: (noteId: string) => void;
}

export interface CodeIntelService {
    // Takes the current text of a note. Starts servers only for the languages of its code blocks.
    updateNote: (note: Note) => void;
    removeNote: (noteId: string) => void;
    getFindings: (noteId: string) => Finding[];
    // Whether every block has been checked in its current text.
    isSettled: (noteId: string) => boolean;
    readHover: (note: Note, position: Position) => Promise<Hover | null>;
    // Definitions in the note itself come without a path.
    findDefinitions: (note: Note, position: Position) => Promise<(Omit<Definition, 'path'> & { path?: string })[]>;
    getServerPids: () => number[];
    stop: () => Promise<void>;
    kill: () => void;
}

interface TrackedDocument {
    noteId: string;
    path: string;
    document: VirtualDocument;
    server: Server;
    // The text of the last check that ended.
    checkedText?: string;
    activeChecks: number;
    // The last findings, and the text that they are about, which may be older than the current one.
    report?: { text: string; findings: RawFinding[] };
}

interface Server {
    kind: ServerKind;
    pythonPath: string | undefined;
    // For messages. That of a Python server also names the interpreter, once the server was found.
    name: string;
    connection?: Promise<ServerConnection>;
    // There from the start of the process on, and the running connection once it is ready.
    process?: ServerProcess;
    running?: ServerConnection;
    // Paths of the open files, the one used last at the end.
    openPaths: Set<string>;
    queue: Set<TrackedDocument>;
    activeChecks: number;
    idleTimer?: ReturnType<typeof setTimeout>;
    crashTimes: number[];
    // Set while the server is left alone because it could not start or kept ending.
    retryTimer?: ReturnType<typeof setTimeout>;
    // What was logged about it, to say it only once.
    notices: Set<string>;
    startFailure?: string;
    lastUsedAt: number;
    connectionEpoch: number;
}

// Keeps findings in lines that an edit did not touch where they belong, until the server has checked the new text.
function moveFindings(findings: RawFinding[], oldText: string, newText: string): RawFinding[] {
    if (oldText === newText) return findings;
    const oldLines = oldText.split('\n');
    const newLines = newText.split('\n');
    const shortest = Math.min(oldLines.length, newLines.length);
    let same = 0;
    while (same < shortest && oldLines[same] === newLines[same]) same++;
    let sameAtEnd = 0;
    while (sameAtEnd < shortest - same && oldLines[oldLines.length - 1 - sameAtEnd] === newLines[newLines.length - 1 - sameAtEnd]) sameAtEnd++;
    const shift = newLines.length - oldLines.length;
    const move = ({ start, end }: Range): Range | undefined => {
        if (end.line < same) return { start, end };
        if (start.line < oldLines.length - sameAtEnd) return undefined;
        return { start: { ...start, line: start.line + shift }, end: { ...end, line: end.line + shift } };
    };
    return findings.flatMap((finding) => {
        const range = move(finding.range);
        const related = finding.related.flatMap((each) => {
            const place = each.path === undefined ? move(each.range) : each.range;
            return place ? [{ ...each, range: place }] : [];
        });
        return range && related.length === finding.related.length ? [{ ...finding, range, related }] : [];
    });
}

export function createCodeIntelService({ spawn, findServer, idleMilliseconds, isPythonJoined, log, onFindingsChanged }: CodeIntelOptions): CodeIntelService {
    // clangd keeps the parsed headers of every open file in memory, about 35 MB each, so a note with many blocks cannot keep all of them open.
    const openFileCountMax = 8;
    const checkCountMax = 4;
    const crashCountMax = 3;
    const pyrightServerCountMax = 3;
    const blockCharLimit = 100_000;
    const blockLineLimit = 2_000;
    const pythonJoinedCharLimit = 200_000;
    // Also covers a server that hangs at the same block each time, which takes it half a minute.
    const crashWindowMilliseconds = 300_000;
    const retryMilliseconds = 60_000;

    const servers = new Map<string, Server>();
    // Every process that has not ended yet, also while it is being stopped.
    const processes = new Set<ServerProcess>();
    const notes = new Map<string, { note: Note; documents: TrackedDocument[] }>();
    const documentsByPath = new Map<string, TrackedDocument>();
    let fileCount = 0;
    let isStopped = false;

    const getServer = (language: SnippetLanguage, pythonPath: string | undefined): Server => {
        const kind = SERVER_BY_LANGUAGE[language];
        // A Python server knows the packages of one interpreter, so notes with different interpreters need one each.
        const interpreter = kind === 'basedpyright' ? pythonPath : undefined;
        const key = `${kind}\n${interpreter ?? ''}`;
        let server = servers.get(key);
        if (!server) {
            server = { kind, pythonPath: interpreter, name: kind, openPaths: new Set(), queue: new Set(), activeChecks: 0, crashTimes: [], notices: new Set(), lastUsedAt: Date.now(), connectionEpoch: 0 };
            servers.set(key, server);
        }
        return server;
    };

    const forgetConnection = (server: Server) => {
        server.connectionEpoch++;
        delete server.connection;
        delete server.process;
        delete server.running;
        server.openPaths.clear();
        clearTimeout(server.idleTimer);
    };

    // Runs a request, and reports its failure unless an edit, a closed note, or the end of the server explains it.
    const tryWith = async <T>(tracked: TrackedDocument, run: () => Promise<T>): Promise<T | null> => {
        const { server, document: { text } } = tracked;
        try {
            return await run();
        } catch (error) {
            if (!isStopped && server.running && documentsByPath.get(tracked.path) === tracked && tracked.document.text === text) log('error', `${server.name}: ${error instanceof Error ? error.message : String(error)}`);
            return null;
        }
    };

    const stopServer = async (server: Server): Promise<void> => {
        const { process, running } = server;
        forgetConnection(server);
        await (running ? running.stop() : process?.stop(async () => undefined));
    };

    const restartIdleTimer = (server: Server) => {
        clearTimeout(server.idleTimer);
        server.idleTimer = setTimeout(() => {
            if (server.activeChecks > 0) {
                restartIdleTimer(server);
                return;
            }
            log('info', `${server.name} stopped after being idle`);
            void stopServer(server);
        }, idleMilliseconds);
    };

    const runQueue = (server: Server) => {
        for (const tracked of server.queue) {
            if (server.activeChecks >= checkCountMax || server.retryTimer) return;
            server.queue.delete(tracked);
            // A hover may have checked it meanwhile.
            if (documentsByPath.get(tracked.path) !== tracked || tracked.checkedText === tracked.document.text) continue;
            server.activeChecks++;
            void tryWith(tracked, () => openInServer(tracked)).finally(() => {
                server.activeChecks--;
                runQueue(server);
            });
        }
    };

    const checkRemaining = (server: Server) => {
        for (const tracked of documentsByPath.values()) if (tracked.server === server) server.queue.add(tracked);
        runQueue(server);
    };

    const pause = (server: Server, milliseconds: number) => {
        server.retryTimer = setTimeout(() => {
            delete server.retryTimer;
            checkRemaining(server);
        }, milliseconds);
    };

    const connect = async (server: Server, epoch: number): Promise<ServerConnection> => {
        const setup = await findServer(server.kind);
        if (server.pythonPath !== undefined) server.name = `${server.kind} for ${server.pythonPath}`;
        if (isStopped || server.connectionEpoch !== epoch) throw new Error('Code intelligence has stopped.');
        let started: ServerProcess | undefined;
        let connection: ServerConnection | undefined;
        const events: ConnectionEvents = {
            onStart: (process) => {
                started = process;
                if (isStopped || server.connectionEpoch !== epoch) {
                    process.kill();
                    return;
                }
                server.process = process;
                processes.add(process);
            },
            onFindings: (path, text, findings) => {
                const tracked = documentsByPath.get(path);
                if (isStopped || !tracked || tracked.server !== server) return;
                tracked.report = { text, findings };
                try {
                    onFindingsChanged(tracked.noteId);
                } catch (error) {
                    log('error', `Showing findings failed: ${error instanceof Error ? error.stack : String(error)}`);
                }
            },
            onNotice: (message) => {
                if (!server.notices.has(message)) log('error', `${server.name}: ${message}`);
                server.notices.add(message);
            },
            onExit: (reason) => {
                if (started) processes.delete(started);
                // One that ends while it starts, or because it was stopped, is no crash.
                if (!connection || server.running !== connection) return;
                log('error', `${server.name} ${reason}`);
                forgetConnection(server);
                server.crashTimes = [...server.crashTimes, Date.now()].slice(-crashCountMax);
                const [first = 0] = server.crashTimes;
                if (server.crashTimes.length === crashCountMax && Date.now() - first < crashWindowMilliseconds) {
                    log('error', `${server.name} keeps ending, so it gets a pause.`);
                    pause(server, crashWindowMilliseconds);
                } else checkRemaining(server);
            },
        };
        connection = await connectServer(server.kind, spawn, setup, events, server.pythonPath);
        if (isStopped || !started || !processes.has(started) || server.connectionEpoch !== epoch) {
            void connection.stop().catch(() => undefined);
            throw new Error('It ended while starting.');
        }
        server.running = connection;
        delete server.startFailure;
        log('info', `${server.name} started`);
        return connection;
    };

    // Starts the server when it is not running, and counts its idle time from now.
    const useServer = async (server: Server): Promise<ServerConnection> => {
        if (isStopped || server.retryTimer) throw new Error(`${server.name} is not available.`);
        server.lastUsedAt = Date.now();
        if (!server.connection) {
            if (server.kind === 'basedpyright') {
                const activePyrights = [...servers.values()].filter((other) => other !== server && other.kind === 'basedpyright' && (other.connection || other.running));
                if (activePyrights.length >= pyrightServerCountMax) {
                    const oldestIdle = activePyrights.filter((other) => other.activeChecks === 0).sort((a, b) => a.lastUsedAt - b.lastUsedAt)[0];
                    if (oldestIdle) void stopServer(oldestIdle);
                }
            }
            const epoch = server.connectionEpoch;
            const connection = connect(server, epoch);
            server.connection = connection;
            connection.catch((error: Error) => {
                if (isStopped || server.connection !== connection) return;
                forgetConnection(server);
                // What a server wrote may have its process id or the time in it, which differ at every try.
                const failure = error.message.replace(/0x[\da-f]+|\d+/gi, '');
                if (server.startFailure !== failure) log('error', `${server.name}: ${error.message}`);
                server.startFailure = failure;
                // A missing server would otherwise be searched for at every edit.
                pause(server, retryMilliseconds);
            });
        }
        const connection = await server.connection;
        restartIdleTimer(server);
        return connection;
    };

    // Opens the block in its server and holds activeChecks while run executes so LRU eviction cannot close it mid-request.
    const withOpenDocument = async <T>(tracked: TrackedDocument, run?: (connection: ServerConnection) => Promise<T>): Promise<T | undefined> => {
        const { server, path: filePath } = tracked;
        const connection = await useServer(server);
        if (documentsByPath.get(filePath) !== tracked) throw new Error('The block is gone.');
        const { text, extension } = tracked.document;
        server.openPaths.delete(filePath);
        server.openPaths.add(filePath);
        tracked.activeChecks++;
        for (const other of server.openPaths) {
            if (server.openPaths.size <= openFileCountMax) break;
            if (documentsByPath.get(other)?.activeChecks) continue;
            server.openPaths.delete(other);
            connection.close(other);
        }
        try {
            await connection.check({ path: filePath, extension, text });
            tracked.checkedText = text;
            // An edit that was undone during the check left nothing to check at that time.
            if (tracked.document.text !== text) {
                server.queue.add(tracked);
                runQueue(server);
            }
            return run ? await run(connection) : undefined;
        } finally {
            tracked.activeChecks--;
        }
    };

    const openInServer = async (tracked: TrackedDocument): Promise<void> => {
        await withOpenDocument(tracked);
    };

    const removeDocument = ({ path, server }: TrackedDocument) => {
        documentsByPath.delete(path);
        if (server.openPaths.delete(path)) server.running?.close(path);
    };

    // Checks these blocks before what is left of the others.
    const checkFirst = (waiting: TrackedDocument[]) => {
        for (const server of new Set(waiting.map((tracked) => tracked.server))) {
            server.queue = new Set([...waiting.filter((tracked) => tracked.server === server), ...server.queue]);
            runQueue(server);
        }
    };

    const updateNote = (note: Note) => {
        if (isStopped) return;
        const previous = notes.get(note.id);
        if (previous && previous.note.text === note.text && previous.note.folder === note.folder && previous.note.pythonPath === note.pythonPath) {
            // The reader came back to it.
            checkFirst([...servers.values()].flatMap(({ queue }) => [...queue]).filter(({ noteId }) => noteId === note.id));
            return;
        }
        const remaining = new Set(previous?.documents);
        const isWithinLimits = (document: VirtualDocument): boolean => {
            const sourceLines = document.lines.filter(({ source }) => source !== undefined);
            const charLimit = document.language === 'python' && isPythonJoined ? pythonJoinedCharLimit : blockCharLimit;
            const sourceChars = sourceLines.reduce((sum, { text }) => sum + text.length + 1, 0);
            if (sourceChars > charLimit) return false;
            if (document.language !== 'python' && sourceLines.length > blockLineLimit) return false;
            return true;
        };
        const wanted = buildVirtualDocuments(note.text, isPythonJoined)
            .filter(isWithinLimits)
            .map((document) => ({ document, server: getServer(document.language, note.pythonPath) }));
        const canReuse = (tracked: TrackedDocument, { document, server }: (typeof wanted)[number]) =>
            tracked.server === server && tracked.document.extension === document.extension && previous?.note.folder === note.folder;
        const take = (tracked: TrackedDocument | undefined) => {
            if (tracked) remaining.delete(tracked);
            return tracked;
        };
        const fallbackFolder = typeof process === 'object' && process.platform === 'win32' ? 'C:\\no-folder' : '/no-folder';
        const joinSnippetPath = (folder: string, name: string) => {
            const sep = folder.includes('\\') && !folder.includes('/') ? '\\' : '/';
            return `${folder.replace(/[/\\]+$/, '')}${sep}${name}`;
        };
        // Blocks with the same text keep their results, also when a block was added above them. An edited block takes the place of what is left.
        const reused = wanted.map((each) => take([...remaining].find((tracked) => canReuse(tracked, each) && tracked.document.text === each.document.text)));
        const documents = wanted.map((each, i): TrackedDocument => {
            const tracked = reused[i] ?? take([...remaining].find((other) => canReuse(other, each)));
            // The other folder does not exist, and nothing is above it but the root.
            if (!tracked) return { noteId: note.id, path: joinSnippetPath(note.folder ?? fallbackFolder, `.md-snippet-${++fileCount}.${each.document.extension}`), ...each, activeChecks: 0 };
            tracked.document = each.document;
            return tracked;
        });
        for (const tracked of remaining) removeDocument(tracked);
        if (documents.length === 0) notes.delete(note.id);
        else notes.set(note.id, { note, documents });
        for (const tracked of documents) documentsByPath.set(tracked.path, tracked);
        // The reader is at an edited block now, so it comes before the rest of the note.
        const edited = documents.filter((_, i) => !reused[i]);
        checkFirst([...edited, ...documents]);
    };

    // Finds the block at a position and asks its server, which is started again when it had stopped.
    const ask = async <T>(note: Note, position: Position, run: (tracked: TrackedDocument, connection: ServerConnection, virtual: Position) => Promise<T>): Promise<T | null> => {
        updateNote(note);
        for (const tracked of notes.get(note.id)?.documents ?? []) {
            const { document } = tracked;
            const virtual = toVirtualPosition(document, position);
            if (!virtual) continue;
            return tryWith(tracked, async () => {
                tracked.server.activeChecks++;
                try {
                    const result = await withOpenDocument(tracked, async (connection) =>
                        // After an edit, the position is no longer the one that was asked about.
                        (tracked.document === document ? run(tracked, connection, virtual) : null));
                    return result ?? null;
                } finally {
                    tracked.server.activeChecks--;
                }
            });
        }
        return null;
    };

    return {
        updateNote,
        removeNote: (noteId) => {
            for (const tracked of notes.get(noteId)?.documents ?? []) removeDocument(tracked);
            notes.delete(noteId);
        },
        getFindings: (noteId) => (notes.get(noteId)?.documents ?? [])
            .flatMap(({ document, report }) => (report ? classifyFindings(document, moveFindings(report.findings, report.text, document.text)) : []))
            .sort((a, b) => a.range.start.line - b.range.start.line || a.range.start.character - b.range.start.character),
        isSettled: (noteId) => (notes.get(noteId)?.documents ?? []).every(({ document, checkedText }) => checkedText === document.text),
        readHover: (note, position) => ask(note, position, async ({ path, document }, connection, virtual) => {
            const hover = await connection.readHover(path, virtual);
            if (!hover) return null;
            const range = hover.range && toNoteRange(document, hover.range);
            return { markdown: removeVirtualNames(hover.markdown), ...(range ? { range } : {}) };
        }),
        findDefinitions: async (note, position) => (await ask(note, position, async ({ path: filePath }, connection, virtual) =>
            (await connection.findDefinitions(filePath, virtual)).flatMap((definition) => {
                if (!/[/\\]\.md-snippet-\d+\.\w+$/.test(definition.path)) return [definition];
                // clangd also finds the functions of other blocks, and remembers those of notes that were closed.
                const target = notes.get(note.id)?.documents.find((each) => isSameSnippet(each.path, definition.path));
                const range = target && toNoteRange(target.document, definition.range);
                return range ? [{ range }] : [];
            }))) ?? [],
        getServerPids: () => [...processes].flatMap(({ pid }) => pid ?? []),
        stop: async () => {
            isStopped = true;
            for (const server of servers.values()) {
                clearTimeout(server.retryTimer);
                void stopServer(server);
            }
            await Promise.all([...processes].map(({ exited }) => exited));
        },
        kill: () => {
            isStopped = true;
            for (const process of processes) process.kill();
            for (const server of servers.values()) {
                clearTimeout(server.retryTimer);
                forgetConnection(server);
            }
        },
    };
}
