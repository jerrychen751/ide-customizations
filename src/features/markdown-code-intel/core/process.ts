import type { ChildProcess, SpawnOptions } from 'node:child_process';

export type Spawn = (command: string, args: string[], options: SpawnOptions) => ChildProcess;

export interface ServerLaunch {
    command: string;
    args: string[];
    env: Record<string, string | undefined>;
}

export interface ServerProcess {
    pid: number | undefined;
    exited: Promise<void>;
    write: (text: string) => void;
    // Asks the server to exit, and forces it when it does not. Resolves once it has ended and what it had started was killed.
    stop: (askToExit: () => Promise<unknown>) => Promise<void>;
    // Ends the server at once. The reason is reported with its exit.
    kill: (reason?: string) => void;
}

const MAX_MESSAGE_BYTES = 32 * 1024 * 1024;
const MAX_HEADER_BYTES = 10_000;

function raceWithTimeout(promise: Promise<unknown>, milliseconds: number): Promise<void> {
    return new Promise((resolve) => {
        const timer = setTimeout(resolve, milliseconds);
        void promise.finally(() => {
            clearTimeout(timer);
            resolve();
        });
    });
}

// clangd, basedpyright, and tsserver all put a Content-Length header in front of each JSON message they send.
function createMessageReader(onMessage: (message: unknown) => void): (chunk: Buffer) => void {
    let chunks: Buffer[] = [];
    let size = 0;
    let wanted = 0;
    return (chunk) => {
        chunks.push(chunk);
        size += chunk.length;
        if (size > MAX_MESSAGE_BYTES + MAX_HEADER_BYTES) throw new Error('The language server sent an oversized message.');
        // A long message arrives in many chunks, which are joined only once it is complete.
        if (size < wanted) return;
        let buffer = Buffer.concat(chunks);
        while (true) {
            const headerEnd = buffer.indexOf('\r\n\r\n');
            const lengthText = headerEnd < 0 ? undefined : /(?:^|\r\n)Content-Length:[ \t]*(\d+)[ \t]*(?:\r\n|$)/i.exec(buffer.toString('latin1', 0, headerEnd))?.[1];
            if (lengthText === undefined && (headerEnd >= 0 || buffer.length > MAX_HEADER_BYTES)) throw new Error('The language server sent a message without a length.');
            if (lengthText === undefined) {
                wanted = 0;
                break;
            }
            const bodyBytes = Number(lengthText);
            if (!Number.isSafeInteger(bodyBytes) || bodyBytes < 0 || bodyBytes > MAX_MESSAGE_BYTES) throw new Error('The language server sent an oversized message.');
            wanted = headerEnd + 4 + bodyBytes;
            if (buffer.length < wanted) break;
            const body = buffer.toString('utf8', headerEnd + 4, wanted);
            buffer = buffer.subarray(wanted);
            onMessage(JSON.parse(body));
        }
        chunks = buffer.length > 0 ? [Buffer.from(buffer)] : [];
        size = buffer.length;
    };
}

export function startServerProcess(spawn: Spawn, { command, args, env }: ServerLaunch, onMessage: (message: unknown) => void, onExit: (reason: string) => void): ServerProcess {
    const isWindows = process.platform === 'win32';
    const useShell = isWindows && /\.(?:cmd|bat)$/i.test(command);
    if (useShell) {
        if (/["\r\n&|<>^%]/.test(command)) throw new Error('Refusing to execute an unsafe Windows command shim path.');
        if (!args.every((arg) => /^[\w./:=+-]+$/.test(arg))) throw new Error('Refusing to pass unsafe arguments to a Windows command shim.');
    }
    const spawnCommand = useShell ? (process.env.ComSpec || 'cmd.exe') : command;
    const spawnArgs = useShell ? ['/d', '/s', '/c', `"\"${command}\"${args.length > 0 ? ` ${args.join(' ')}` : ''}"`] : args;
    // A process group of its own lets one signal reach the server and everything that it started, such as the Node process behind the basedpyright command.
    const child = spawn(spawnCommand, spawnArgs, { env, detached: !isWindows, windowsHide: true, ...(useShell ? { windowsVerbatimArguments: true } : {}), stdio: ['pipe', 'pipe', 'pipe'] });
    let isGone = false;
    let errorOutput = '';
    let killReason: string | undefined;
    const signalGroup = (signal: 'SIGTERM' | 'SIGKILL') => {
        if (child.pid === undefined) return;
        try {
            if (!isWindows) {
                process.kill(-child.pid, signal);
            } else if (isGone) {
                return;
            } else if (signal === 'SIGTERM') {
                child.kill();
            } else {
                const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
                killer.on('error', () => {
                    try { child.kill(); } catch { /* The process has already ended. */ }
                });
            }
        } catch {
            // The group has already ended.
        }
    };
    const exited = new Promise<void>((resolve) => {
        const finish = (reason: string) => {
            if (isGone) return;
            isGone = true;
            // On POSIX the launcher can end before the server it started; on Windows skip taskkill after exit to avoid recycled PIDs.
            if (!isWindows) signalGroup('SIGKILL');
            onExit([reason, killReason, errorOutput.trim()].filter(Boolean).join(': '));
            resolve();
        };
        child.on('exit', (code, signal) => finish(`ended with ${signal ?? `code ${code}`}`));
        child.on('error', (error) => finish(error.message));
    });
    const kill = (reason?: string) => {
        if (isGone) return;
        killReason ??= reason;
        signalGroup('SIGKILL');
    };
    const read = createMessageReader(onMessage);
    child.stdout?.on('data', (chunk: Buffer) => {
        try {
            read(chunk);
        } catch (error) {
            kill(String(error));
        }
    });
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
        errorOutput = (errorOutput + chunk).slice(-2000);
    });
    // Writing to a server that has just ended fails here first, and its exit is reported right after.
    child.stdin?.on('error', () => undefined);
    return {
        pid: child.pid,
        exited,
        write: (text) => {
            if (!isGone) child.stdin?.write(text);
        },
        stop: async (askToExit) => {
            const stepMilliseconds = 1000;
            await raceWithTimeout(Promise.race([exited, askToExit().catch(() => undefined)]), stepMilliseconds);
            child.stdin?.end();
            await raceWithTimeout(exited, stepMilliseconds);
            if (!isGone) signalGroup('SIGTERM');
            await raceWithTimeout(exited, stepMilliseconds);
            if (!isGone) signalGroup('SIGKILL');
            await exited;
        },
        kill,
    };
}
