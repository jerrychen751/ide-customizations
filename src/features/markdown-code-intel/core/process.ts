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

function wait(milliseconds: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

// clangd, basedpyright, and tsserver all put a Content-Length header in front of each JSON message they send.
function createMessageReader(onMessage: (message: unknown) => void): (chunk: Buffer) => void {
    let chunks: Buffer[] = [];
    let size = 0;
    let wanted = 0;
    return (chunk) => {
        chunks.push(chunk);
        size += chunk.length;
        // A long message arrives in many chunks, which are joined only once it is complete.
        if (size < wanted) return;
        let buffer = Buffer.concat(chunks);
        while (true) {
            const headerEnd = buffer.indexOf('\r\n\r\n');
            const length = headerEnd < 0 ? undefined : /Content-Length: *(\d+)/i.exec(buffer.toString('latin1', 0, headerEnd))?.[1];
            if (length === undefined && (headerEnd >= 0 || buffer.length > 10_000)) throw new Error('The language server sent a message without a length.');
            wanted = length === undefined ? 0 : headerEnd + 4 + Number(length);
            if (length === undefined || buffer.length < wanted) break;
            const body = buffer.toString('utf8', headerEnd + 4, wanted);
            buffer = buffer.subarray(wanted);
            onMessage(JSON.parse(body));
        }
        chunks = [buffer];
        size = buffer.length;
    };
}

export function startServerProcess(spawn: Spawn, { command, args, env }: ServerLaunch, onMessage: (message: unknown) => void, onExit: (reason: string) => void): ServerProcess {
    // A process group of its own lets one signal reach the server and everything that it started, such as the Node process behind the basedpyright command.
    const child = spawn(command, args, { env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let isGone = false;
    let errorOutput = '';
    let killReason: string | undefined;
    const signalGroup = (signal: 'SIGTERM' | 'SIGKILL') => {
        if (child.pid === undefined) return;
        try {
            process.kill(-child.pid, signal);
        } catch {
            // The group has already ended.
        }
    };
    const exited = new Promise<void>((resolve) => {
        const finish = (reason: string) => {
            if (isGone) return;
            isGone = true;
            // The launcher can end before the server that it started.
            signalGroup('SIGKILL');
            onExit([reason, killReason, errorOutput.trim()].filter(Boolean).join(': '));
            resolve();
        };
        child.on('exit', (code, signal) => finish(`ended with ${signal ?? `code ${code}`}`));
        child.on('error', (error) => finish(error.message));
    });
    const kill = (reason?: string) => {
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
    child.stderr?.on('data', (chunk: Buffer) => {
        errorOutput = (errorOutput + chunk.toString('utf8')).slice(-2000);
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
            await Promise.race([exited, askToExit().catch(() => undefined), wait(stepMilliseconds)]);
            child.stdin?.end();
            await Promise.race([exited, wait(stepMilliseconds)]);
            if (!isGone) signalGroup('SIGTERM');
            await Promise.race([exited, wait(stepMilliseconds)]);
            if (!isGone) signalGroup('SIGKILL');
            await exited;
        },
        kill,
    };
}
