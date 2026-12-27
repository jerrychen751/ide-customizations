// Answers like tsserver, but refuses the commands named in its arguments. "suggestionDiagnosticsSync" is refused only once. A hover shows how many files are open, how many there ever were at once, and how often one was opened. With "stubborn", nothing but SIGKILL ends it.
import { createInterface } from 'node:readline';

const refused = new Set(process.argv.slice(2));
const openFiles = new Set<string>();
let openCountMax = 0;
let openedCount = 0;

if (refused.has('stubborn')) {
    process.on('SIGTERM', () => undefined);
    setInterval(() => undefined, 1000);
}

createInterface({ input: process.stdin }).on('line', (line) => {
    const { seq, command, arguments: { file } = {} }: { seq: number; command: string; arguments?: { file?: string } } = JSON.parse(line);
    if (command === 'open' && file) {
        openFiles.add(file);
        openedCount++;
    }
    openCountMax = Math.max(openCountMax, openFiles.size);
    if (command === 'close' && file) openFiles.delete(file);
    if (command === 'exit' && !refused.has('stubborn')) process.exit();
    if (seq === 0) return;
    const place = { line: 1, offset: 1 };
    const isRefused = command === 'suggestionDiagnosticsSync' ? refused.delete(command) : refused.has(command);
    const body = command === 'quickinfo' ? { kind: 'const', displayString: `${openFiles.size} open, at most ${openCountMax}, opened ${openedCount}`, documentation: '', tags: [], start: place, end: place }
        : command === 'semanticDiagnosticsSync' ? [{ start: place, end: place, text: 'A finding.', code: 1, category: 'error' }] : [];
    const message = JSON.stringify({ type: 'response', request_seq: seq, success: !isRefused, ...(isRefused ? { message: `${command} was refused.` } : { body }) });
    process.stdout.write(`Content-Length: ${Buffer.byteLength(message, 'utf8')}\r\n\r\n${message}`);
});
