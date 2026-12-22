import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, describe, test } from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import type { Finding } from '../../src/features/markdown-code-intel/core/classify.ts';
import type { Hover } from '../../src/features/markdown-code-intel/core/servers.ts';
import type { Position, Range } from '../../src/features/markdown-code-intel/core/virtual.ts';
import { openRealFile, retryUntil, startService } from './harness.ts';

// Each fixture is a complete file. Its code in a note must give the same findings and hovers as the file itself gives in the same server.

const FIXTURES = ['valid.cu', 'typos.cu', 'valid.cpp', 'typos.cpp', 'warnings.cpp', 'valid.c', 'typos.c', 'valid.py', 'typos.py', 'valid.ts', 'typos.ts', 'valid.js', 'typos.js'];

interface Variant {
    text: string;
    // Where a position of the real file is in the note.
    toNote: (position: Position) => Position;
}

function buildVariants(name: string, code: string): Record<string, Variant> {
    const lines = code.split('\n');
    const fenceNames: Record<string, string> = { cu: 'cuda', cpp: 'cpp', c: 'c', py: 'python', ts: 'typescript', js: 'javascript' };
    const fence = fenceNames[name.split('.')[1]!]!;
    const shift = (line: number, character: number) => (position: Position) => ({ line: position.line + line, character: position.character + character });
    const digits = String(lines.length).length;
    const variants: Record<string, Variant> = {
        plain: { text: ['# Title', '', `\`\`\`${fence}`, ...lines, '```'].join('\n'), toNote: shift(3, 0) },
        quoted: { text: ['> [!example]', `> \`\`\`${fence}`, ...lines.map((line) => `> ${line}`), '> ```', 'After'].join('\n'), toNote: shift(2, 2) },
        'list-indented': { text: ['- Item', '', `  \`\`\`${fence}`, ...lines.map((line) => (line === '' ? '' : `  ${line}`)), '  ```'].join('\n'), toNote: shift(3, 2) },
        'line-numbered': { text: [`\`\`\`${fence}`, ...lines.map((line, i) => `${String(i + 1).padStart(digits, '0')}  ${line}`), '```'].join('\n'), toNote: shift(1, digits + 2) },
        'Windows line ends': { text: [`\`\`\`${fence}`, ...lines, '```'].join('\r\n'), toNote: shift(1, 0) },
        'several blocks': { text: ['```js', 'const other = 1;', 'console.log(other);', '```', 'Text', `~~~${fence}`, ...lines, '~~~', '```c', 'int other(void);', '```'].join('\n'), toNote: shift(6, 0) },
    };
    if (fence === 'python') {
        // The second block starts at the last blank line and goes on with the names of the first one.
        const cut = lines.lastIndexOf('');
        const text = ['```python', ...lines.slice(0, cut), '```', '', 'And then:', '', '```py', ...lines.slice(cut), '```'].join('\n');
        variants['split in two'] = { text, toNote: ({ line, character }) => ({ line: line < cut ? line + 1 : line + 6, character }) };
    }
    return variants;
}

let harness: Awaited<ReturnType<typeof startService>>;
before(async () => {
    harness = await startService();
});
after(() => harness.stop());

describe('gives the same results in a note as in the file', { concurrency: 5 }, () => {
    for (const name of FIXTURES) {
        test(name, async () => {
            const code = readFileSync(new URL(`fixtures/${name}`, import.meta.url), 'utf8').trimEnd();
            const real = await openRealFile(name, code);
            try {
                const names = code.split('\n').flatMap((text, line) => [...text.matchAll(/[A-Za-z_]\w*/g)].map(({ index }) => ({ line, character: index })));
                if (name.startsWith('valid')) assert.deepEqual(real.findings, []);
                else assert(real.findings.length > 0);

                for (const [variantName, { text, toNote }] of Object.entries(buildVariants(name, code))) {
                    const { note } = await harness.check(text, `${variantName} ${name}.md`);
                    const toNoteRange = ({ start, end }: Range) => ({ start: toNote(start), end: toNote(end) });
                    const wanted = real.findings.map((finding: Finding) => ({ ...finding, range: toNoteRange(finding.range) }));
                    // With several files to check, basedpyright may report on one before it has finished it, and again afterwards.
                    assert.deepEqual(await retryUntil(() => harness.service.getFindings(note.id), (findings) => isDeepStrictEqual(findings, wanted)), wanted, `findings, ${variantName}`);

                    const readHovers = async () => {
                        const pairs: { place: string; file: Hover | null; note: Hover | null }[] = [];
                        for (const position of names) {
                            const hover = await real.readHover(position);
                            pairs.push({
                                place: `${position.line}:${position.character}`,
                                file: hover && { ...hover, ...(hover.range ? { range: toNoteRange(hover.range) } : {}) },
                                note: await harness.service.readHover(note, toNote(position)),
                            });
                        }
                        return pairs;
                    };
                    // clangd adds the comments from headers a moment after it has opened a file.
                    const pairs = await retryUntil(readHovers, (each) => each.every((pair) => isDeepStrictEqual(pair.file, pair.note)));
                    for (const pair of pairs) assert.deepEqual(pair.note, pair.file, `hover at ${pair.place}, ${variantName}`);
                    assert(pairs.filter(({ file }) => file).length > names.length / 2, 'most names have a hover');
                    harness.service.removeNote(note.id);
                }
            } finally {
                await real.stop();
            }
        });
    }
});
