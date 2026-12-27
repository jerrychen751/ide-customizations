import { open, stat } from 'node:fs/promises';
import * as vscode from 'vscode';

// What VS Code puts in front of the key of a decoration type when it names the classes of its elements.
let prefix: string | undefined;
let learning: Promise<void> | undefined;

// Reads at most 64 KB from the tail of a log file past offset, falling back to 0 on rotation and '' on read failure.
export async function readLogTail(file: string, offset: number): Promise<string> {
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    try {
        handle = await open(file, 'r');
        const { size } = await handle.stat();
        const safeOffset = Number.isFinite(offset) && offset > 0 ? Math.floor(offset) : 0;
        const from = size < safeOffset ? 0 : safeOffset;
        const available = size - from;
        if (available <= 0) return '';
        const length = Math.min(available, 64 * 1024);
        const start = size - length;
        const buffer = Buffer.allocUnsafe(length);
        const { bytesRead } = await handle.read(buffer, 0, length, start);
        return buffer.toString('utf8', 0, bytesRead);
    } catch {
        return '';
    } finally {
        await handle?.close();
    }
}

// The prefix is a number that goes up each time the extensions start anew in a window, and no part of the API tells it. VS Code names it in its log, in the warning that it writes when a type is used that is gone already.
async function learnPrefix(logFolder: vscode.Uri, signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) return false;
    if (vscode.window.visibleTextEditors.length === 0) {
        await new Promise<void>((resolve) => {
            const finish = () => {
                listener.dispose();
                signal?.removeEventListener('abort', finish);
                resolve();
            };
            const listener = vscode.window.onDidChangeVisibleTextEditors((editors) => {
                if (editors.length > 0) finish();
            });
            signal?.addEventListener('abort', finish, { once: true });
        });
    }
    if (signal?.aborted) return false;
    if (logFolder.scheme !== 'file' || vscode.env.logLevel === vscode.LogLevel.Off || vscode.env.logLevel > vscode.LogLevel.Warning) return true;
    const candidates = [
        vscode.Uri.joinPath(logFolder, '..', 'exthost.log').fsPath,
        vscode.Uri.joinPath(logFolder, '..', 'remoteexthost.log').fsPath,
    ];
    const type = vscode.window.createTextEditorDecorationType({});
    type.dispose();
    // What the extensions wrote before they started anew can name the same key with another number.
    const startOffsets = await Promise.all(candidates.map((file) => stat(file).then((info) => info.size, () => 0)));
    const escapedKey = type.key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pattern = new RegExp(`\\b\\d+-(?=${escapedKey}\\b)`);
    for (let i = 0; i < 50 && !prefix && !signal?.aborted; i++) {
        // An editor can close before VS Code gets to it.
        if (i % 10 === 0) vscode.window.visibleTextEditors[0]?.setDecorations(type, [new vscode.Range(0, 0, 0, 0)]);
        await waitAbortable(10, signal);
        if (signal?.aborted) return false;
        for (let j = 0; j < candidates.length && !prefix; j++) {
            prefix = pattern.exec(await readLogTail(candidates[j], startOffsets[j]))?.[0];
        }
    }
    return Boolean(prefix);
}

function waitAbortable(ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.resolve();
    return new Promise<void>((resolve) => {
        const onAbort = () => {
            clearTimeout(timer);
            resolve();
        };
        const timer = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
        }, ms);
        signal?.addEventListener('abort', onAbort, { once: true });
    });
}

export function learnClassNames(logFolder: vscode.Uri, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.resolve();
    // Without the log, the selectors below still work. Retry later if an earlier attempt aborted or missed the warning.
    if (!learning) {
        const onAbort = () => {
            if (learning === current) learning = undefined;
        };
        const current = learnPrefix(logFolder, signal)
            .catch(() => false)
            .then((isSettled) => {
                signal?.removeEventListener('abort', onAbort);
                if (!isSettled && learning === current) learning = undefined;
            });
        learning = current;
        signal?.addEventListener('abort', onAbort, { once: true });
    }
    return learning;
}

export type DecorationPart = 'background' | 'text' | 'before' | 'after';

// The selector for what the text of a decoration type gets, for a rule of another type. With only a part of a name the browser checks all elements again whenever one changes, which takes several times as long.
export function selectPart({ key }: vscode.TextEditorDecorationType, part: DecorationPart): string {
    const slot = part === 'background' ? 0 : part === 'text' ? 1 : part === 'before' ? 3 : 4;
    return prefix ? `.ced-${prefix}${key}-${slot}` : `[class*="-${key}-${slot}"]`;
}
