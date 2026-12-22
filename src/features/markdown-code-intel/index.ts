import { spawn } from 'node:child_process';
import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import * as vscode from 'vscode';
import { clampFloat } from '../markdown-editing/styles.ts';
import { buildCard } from './card.ts';
import { findCodeBlocks } from './core/fences.ts';
import { findProgram, locateServer } from './core/locate.ts';
import { createCodeIntelService, type Note } from './core/service.ts';
import type { Range } from './core/virtual.ts';

// The part of the Python extension's API that tells which interpreter a folder uses.
interface PythonApi {
    environments: {
        getActiveEnvironmentPath: (resource: vscode.Uri) => { id: string; path: string };
        resolveEnvironment: (environment: { id: string; path: string }) => Promise<{ executable: { uri?: vscode.Uri } } | undefined>;
        onDidChangeActiveEnvironmentPath: vscode.Event<unknown>;
    };
}

const SECTION = 'ideCustomizations.markdownCodeIntel';

async function findPython(note: vscode.Uri, environments: PythonApi['environments'] | undefined): Promise<string | undefined> {
    const active = await environments?.resolveEnvironment(environments.getActiveEnvironmentPath(note));
    if (active?.executable.uri) return active.executable.uri.fsPath;
    const options = { env: process.env, statSync };
    // Python is run, so only the folder that was opened, and trusted, counts.
    const opened = vscode.workspace.getWorkspaceFolder(note)?.uri.fsPath;
    for (let folder = path.dirname(note.fsPath); opened !== undefined; folder = path.dirname(folder)) {
        const python = findProgram(path.join(folder, '.venv/bin/python'), options);
        if (python !== undefined) return python;
        if (folder.length <= opened.length) break;
    }
    return findProgram('python3', options);
}

function toVsCodeRange({ start, end }: Range): vscode.Range {
    return new vscode.Range(start.line, start.character, end.line, end.character);
}

function startSession(log: vscode.LogOutputChannel): vscode.Disposable {
    const typingPauseMilliseconds = 400;
    const notes: vscode.DocumentSelector = { language: 'markdown', scheme: 'file' };
    const settings = vscode.workspace.getConfiguration(SECTION);
    const diagnostics = vscode.languages.createDiagnosticCollection('markdown-code-intel');
    const unknownNameType = vscode.window.createTextEditorDecorationType({
        rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed,
        borderWidth: '1px',
        borderStyle: 'dotted',
        borderColor: new vscode.ThemeColor('editorError.foreground'),
        borderRadius: '3px',
        backgroundColor: 'color-mix(in srgb, var(--vscode-editorError-foreground) 16%, transparent)',
    });
    // The version of each note that the service knows, and with it every note that has been looked at.
    const versions = new Map<string, number>();
    const timers = new Map<string, NodeJS.Timeout>();
    // By folder. Asking the Python extension takes too long to do it at every pause in typing.
    const pythonPaths = new Map<string, Promise<string | undefined>>();
    let pythonListener: vscode.Disposable | undefined;
    let isDisposed = false;

    const reportError = (error: unknown) => {
        if (!isDisposed) log.error('markdown-code-intel:', error instanceof Error ? error : String(error));
    };

    const service = createCodeIntelService({
        spawn,
        findServer: async (kind) => locateServer(kind, {
            configuredPaths: { clangd: settings.get('clangdPath'), basedpyright: settings.get('basedpyrightPath'), tsserver: settings.get('tsserverPath') },
            env: process.env,
            homeFolder: homedir(),
            tsserverPaths: [path.join(vscode.env.appRoot, 'extensions/node_modules/typescript/lib/tsserver.js')],
            // The editor's own program runs a script like Node.js does when it is told to.
            nodeLaunch: { command: process.execPath, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } },
            statSync,
        }),
        idleMilliseconds: clampFloat(settings.get<unknown>('idleMinutes', 5), 5, 0.1, 35_000) * 60_000,
        isPythonJoined: settings.get('joinPythonBlocks', true),
        log: (level, message) => log[level](`markdown-code-intel: ${message}`),
        onFindingsChanged: (id) => {
            const document = vscode.workspace.textDocuments.find(({ uri }) => uri.toString() === id);
            // After an edit, the places are those of the text before it. The check of the new text is on its way.
            if (document && versions.get(id) === document.version) showFindings(document);
        },
    });

    const showFindings = (document: vscode.TextDocument) => {
        const findings = service.getFindings(document.uri.toString());
        diagnostics.set(document.uri, findings.map(({ range, severity, code, message }) => {
            const diagnostic = new vscode.Diagnostic(toVsCodeRange(range), message, severity === 'error' ? vscode.DiagnosticSeverity.Error : vscode.DiagnosticSeverity.Warning);
            diagnostic.source = 'code block';
            if (code !== undefined) diagnostic.code = code;
            return diagnostic;
        }));
        const unknownNames = findings.filter(({ isUnknownName }) => isUnknownName).map(({ range }) => toVsCodeRange(range));
        for (const editor of vscode.window.visibleTextEditors) if (editor.document === document) editor.setDecorations(unknownNameType, unknownNames);
    };

    const readPythonPath = (note: vscode.Uri): Promise<string | undefined> => {
        const folder = path.dirname(note.fsPath);
        let found = pythonPaths.get(folder);
        if (!found) {
            found = (async () => {
                const api = await vscode.extensions.getExtension<PythonApi>('ms-python.python')?.activate();
                if (api && !pythonListener && !isDisposed) {
                    pythonListener = api.environments.onDidChangeActiveEnvironmentPath(() => {
                        pythonPaths.clear();
                        checkVisibleNotes();
                    });
                }
                return findPython(note, api?.environments);
            })().catch((error: unknown) => {
                reportError(error);
                return findPython(note, undefined);
            });
            pythonPaths.set(folder, found);
        }
        return found;
    };

    // Undefined when the note was closed while its interpreter was searched for.
    const createNote = async (document: vscode.TextDocument): Promise<Note | undefined> => {
        const hasPython = findCodeBlocks(document.getText()).some(({ language }) => language === 'python');
        const pythonPath = hasPython ? await readPythonPath(document.uri) : undefined;
        if (isDisposed || document.isClosed) return undefined;
        // Only the opened folder was trusted.
        const folder = vscode.workspace.getWorkspaceFolder(document.uri) && path.dirname(document.uri.fsPath);
        return { id: document.uri.toString(), text: document.getText(), folder, pythonPath };
    };

    const checkNote = async (document: vscode.TextDocument) => {
        const note = await createNote(document);
        if (!note) return;
        versions.set(note.id, document.version);
        service.updateNote(note);
        showFindings(document);
    };

    const scheduleCheck = (document: vscode.TextDocument, delayMilliseconds: number) => {
        if (vscode.languages.match(notes, document) === 0) return;
        const id = document.uri.toString();
        clearTimeout(timers.get(id));
        timers.set(id, setTimeout(() => {
            timers.delete(id);
            checkNote(document).catch(reportError);
        }, delayMilliseconds));
    };

    const checkVisibleNotes = () => {
        for (const { document } of vscode.window.visibleTextEditors) scheduleCheck(document, 0);
    };

    checkVisibleNotes();
    // The servers also notice by themselves that the editor is gone, but only this is certain to leave none behind.
    process.once('exit', service.kill);
    return vscode.Disposable.from(
        diagnostics,
        unknownNameType,
        vscode.languages.registerHoverProvider(notes, {
            provideHover: async (document, position) => {
                const note = await createNote(document);
                const hover = note && await service.readHover(note, position);
                return hover && new vscode.Hover(new vscode.MarkdownString(buildCard(hover.markdown)), hover.range && toVsCodeRange(hover.range));
            },
        }),
        vscode.languages.registerDefinitionProvider(notes, {
            provideDefinition: async (document, position) => {
                const note = await createNote(document);
                const definitions = note ? await service.findDefinitions(note, position) : [];
                // Antigravity shows the text of a range as Markdown, and a comment could end the code block around it, so a range of several lines is only a place.
                return definitions.map(({ path: file, range }) => new vscode.Location(file === undefined ? document.uri : vscode.Uri.file(file), range.start.line === range.end.line ? toVsCodeRange(range) : toVsCodeRange(range).start));
            },
        }),
        vscode.window.onDidChangeVisibleTextEditors(checkVisibleNotes),
        vscode.workspace.onDidChangeTextDocument(({ document, contentChanges }) => {
            if (contentChanges.length > 0 && versions.has(document.uri.toString())) scheduleCheck(document, typingPauseMilliseconds);
        }),
        vscode.workspace.onDidCloseTextDocument(({ uri }) => {
            const id = uri.toString();
            clearTimeout(timers.get(id));
            timers.delete(id);
            versions.delete(id);
            service.removeNote(id);
            diagnostics.delete(uri);
        }),
        new vscode.Disposable(() => {
            isDisposed = true;
            timers.forEach((timer) => clearTimeout(timer));
            pythonListener?.dispose();
            service.stop().then(() => process.off('exit', service.kill), reportError);
        }),
    );
}

export function activate(log: vscode.LogOutputChannel): vscode.Disposable {
    const settings = ['clangdPath', 'basedpyrightPath', 'tsserverPath', 'idleMinutes', 'joinPythonBlocks'];
    let session: vscode.Disposable | undefined;
    const restart = () => {
        session?.dispose();
        // A language server follows settings files next to a note, and Python's runs the interpreter it finds there, so the folder has to be trusted first.
        session = vscode.workspace.isTrusted ? startSession(log) : undefined;
    };
    restart();
    return vscode.Disposable.from(
        vscode.workspace.onDidGrantWorkspaceTrust(restart),
        vscode.workspace.onDidChangeConfiguration((event) => {
            if (settings.some((name) => event.affectsConfiguration(`${SECTION}.${name}`))) restart();
        }),
        new vscode.Disposable(() => session?.dispose()),
    );
}
