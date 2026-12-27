import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { statSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { classifyFindings, type RawFinding } from '../../src/features/markdown-code-intel/core/classify.ts';
import { findCodeBlocks, type SnippetExtension } from '../../src/features/markdown-code-intel/core/fences.ts';
import { findProgram, locateServer } from '../../src/features/markdown-code-intel/core/locate.ts';
import type { Spawn } from '../../src/features/markdown-code-intel/core/process.ts';
import { connectServer, SERVER_BY_LANGUAGE } from '../../src/features/markdown-code-intel/core/servers.ts';
import type { Position, VirtualDocument } from '../../src/features/markdown-code-intel/core/virtual.ts';
import { type CodeIntelOptions, type CodeIntelService, createCodeIntelService, type Note } from '../../src/features/markdown-code-intel/core/service.ts';

// Has characters that need care in the address of a file.
const FOLDER_PREFIX = 'code intel \u00e9\u2028#%25-';

export const locateOptions = {
    configuredPaths: {},
    env: { ...process.env, PATH: `${process.env.PATH ?? process.env.Path ?? ''}${path.delimiter}/opt/homebrew/bin` },
    homeFolder: homedir(),
    tsserverPaths: [],
    statSync,
};

// Tests of the time limits replace setTimeout, and waiting has to go on meanwhile.
const setRealTimeout = setTimeout;

function wait(milliseconds: number): Promise<void> {
    return new Promise((resolve) => setRealTimeout(resolve, milliseconds));
}

// Ends before the 30 seconds after which the service itself gives up on an answer, so that a lost answer does not pass as a slow one.
export async function waitUntil(isDone: () => boolean, what: string, timeoutMilliseconds = 25_000): Promise<void> {
    const deadline = performance.now() + timeoutMilliseconds;
    while (!isDone()) {
        assert(performance.now() < deadline, `timed out after ${timeoutMilliseconds} ms waiting for ${what}`);
        await wait(20);
    }
}

// Returns the last result, whether it was the wanted one or not, so that a test can show the difference.
export async function retryUntil<T>(read: () => Promise<T> | T, isWanted: (result: T) => boolean): Promise<T> {
    let result = await read();
    for (let i = 0; i < 30 && !isWanted(result); i++) {
        await wait(200);
        result = await read();
    }
    return result;
}

export function isAlive(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        assert.equal((error as NodeJS.ErrnoException).code, 'ESRCH');
        return false;
    }
}

// Runs the service with the real servers, in an empty folder, and records every process that it starts.
export async function startService(options: Partial<CodeIntelOptions> = {}) {
    const folder = await mkdtemp(path.join(tmpdir(), FOLDER_PREFIX));
    const python = findProgram('python3', locateOptions);
    assert(python, 'python3 is missing');
    const started: { command: string; pid: number }[] = [];
    const messages: string[] = [];
    const recordSpawn: Spawn = (command, args, spawnOptions) => {
        const child = spawn(command, args, spawnOptions);
        if (child.pid !== undefined) started.push({ command: path.basename(command), pid: child.pid });
        return child;
    };
    const service: CodeIntelService = createCodeIntelService({
        spawn: recordSpawn,
        findServer: async (kind) => locateServer(kind, locateOptions),
        idleMilliseconds: 60_000,
        isPythonJoined: true,
        log: (_level, message) => messages.push(message),
        onFindingsChanged: () => undefined,
        ...options,
    });
    const createNote = (text: string, id = 'note.md'): Note => ({ id, text, folder, pythonPath: python });
    return {
        service,
        folder,
        started,
        messages,
        createNote,
        check: async (text: string, id?: string) => {
            const note = createNote(text, id);
            service.updateNote(note);
            await waitUntil(() => service.isSettled(note.id), `the servers (${messages.join('; ')})`);
            return { note, findings: service.getFindings(note.id) };
        },
        stop: async () => {
            await service.stop();
            await rm(folder, { recursive: true, force: true });
        },
    };
}

// Opens a file as it is, without a note around it.
export async function openRealFile(name: string, code: string) {
    const folder = await mkdtemp(path.join(tmpdir(), FOLDER_PREFIX));
    const file = path.join(folder, name);
    await writeFile(file, code);
    const extension = path.extname(name).slice(1) as SnippetExtension;
    const [language] = findCodeBlocks(`\`\`\`${extension}\nx\n\`\`\``).map((block) => block.language);
    assert(language);
    const found: { findings?: RawFinding[] } = {};
    const events = { onStart: () => undefined, onNotice: () => undefined, onFindings: (_path: string, _text: string, findings: RawFinding[]) => void (found.findings = findings), onExit: () => undefined };
    const kind = SERVER_BY_LANGUAGE[language];
    const connection = await connectServer(kind, spawn, locateServer(kind, locateOptions), events, findProgram('python3', locateOptions));
    const stop = async () => {
        await connection.stop();
        await rm(folder, { recursive: true, force: true });
    };
    try {
        await connection.check({ path: file, extension, text: code });
        assert(found.findings, `${name} was checked`);
    } catch (error) {
        // A server that is left behind would keep the test run alive.
        await stop();
        throw error;
    }
    const lines = code.split(/\r?\n/).map((text, line) => ({ text, source: { block: 0, line, character: 0 } }));
    const document: VirtualDocument = { language, extension, text: code, lines };
    return {
        findings: classifyFindings(document, found.findings).sort((a, b) => a.range.start.line - b.range.start.line || a.range.start.character - b.range.start.character),
        readHover: (position: Position) => connection.readHover(file, position),
        stop,
    };
}
