import { stripLineNumberPrefixes } from './line-numbers.ts';

export type SnippetLanguage = 'cuda' | 'cpp' | 'c' | 'python' | 'typescript' | 'javascript';
export type SnippetExtension = 'cu' | 'cpp' | 'c' | 'py' | 'ts' | 'tsx' | 'js' | 'jsx';

// A line of code without its quote marks, indentation, and line number. The text is copied unchanged from that place in the note, counted in UTF-16 units.
export interface SourceLine {
    text: string;
    line: number;
    character: number;
}

export interface CodeBlock {
    language: SnippetLanguage;
    extension: SnippetExtension;
    lines: SourceLine[];
}

const EXTENSIONS_BY_LANGUAGE: Record<SnippetLanguage, Partial<Record<SnippetExtension, string[]>>> = {
    cuda: { cu: ['cuda', 'cu', 'cuh', 'cuda-cpp', 'cuda-c++', 'nvcc'] },
    cpp: { cpp: ['cpp', 'c++', 'cc', 'cxx', 'hpp', 'hxx', 'hh'] },
    c: { c: ['c', 'h'] },
    python: { py: ['python', 'py', 'py3', 'python3'] },
    typescript: { ts: ['typescript', 'ts'], tsx: ['tsx'] },
    javascript: { js: ['javascript', 'js', 'mjs', 'cjs'], jsx: ['jsx'] },
};

const FENCE_NAMES = new Map(
    Object.entries(EXTENSIONS_BY_LANGUAGE).flatMap(([language, extensions]) =>
        Object.entries(extensions).flatMap(([extension, names]) =>
            names.map((name): [string, Pick<CodeBlock, 'language' | 'extension'>] => [name, { language: language as SnippetLanguage, extension: extension as SnippetExtension }]))),
);

// What surrounds a fence. A list marker requires the lines below it to be indented as far as its text; plain indentation in front of a fence does not.
type Container = { kind: 'quote' } | { kind: 'list' | 'indent'; width: number };

// The column behind some white space and list markers. A tab goes on to the next multiple of four.
function advanceColumn(column: number, text: string): number {
    for (const char of text) column += char === '\t' ? 4 - (column % 4) : 1;
    return column;
}

interface OpenFence {
    containers: Container[];
    marker: string;
    name: string;
}

function parseOpeningFence(line: string): OpenFence | undefined {
    const containers: Container[] = [];
    let rest = line;
    let column = 0;
    while (true) {
        const quote = /^ {0,3}> ?/.exec(rest);
        const list = quote ? null : /^[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+/.exec(rest);
        const indent = quote || list ? null : /^[ \t]+/.exec(rest);
        const match = quote ?? list ?? indent;
        if (!match) break;
        const end = advanceColumn(column, match[0]);
        containers.push(quote ? { kind: 'quote' } : { kind: list ? 'list' : 'indent', width: end - column });
        column = end;
        rest = rest.slice(match[0].length);
    }
    const fence = /^(`{3,}|~{3,})[ \t]*([^\s`{,:]*)(.*)$/.exec(rest);
    if (!fence) return undefined;
    const [, marker = '', name = '', info = ''] = fence;
    // A backtick after the opening run makes the line inline code, such as ```npm install```.
    if (marker.startsWith('`') && info.includes('`')) return undefined;
    return { containers, marker, name: name.toLowerCase() };
}

// Returns how many characters of the line belong to the quote marks and indentation around the block, or undefined where the line has left them, which ends the block.
function measurePrefix(line: string, containers: Container[]): number | undefined {
    let at = 0;
    let column = 0;
    for (const container of containers) {
        if (container.kind === 'quote') {
            const quote = /^[ \t]{0,3}> ?/.exec(line.slice(at));
            if (!quote) return undefined;
            at += quote[0].length;
            column = advanceColumn(column, quote[0]);
            continue;
        }
        const end = column + container.width;
        while (column < end && (line[at] === ' ' || line[at] === '\t')) {
            const next = advanceColumn(column, line[at] ?? '');
            // A tab that reaches further than the container is also indentation of the code, and stays there.
            if (next > end) {
                column = end;
                break;
            }
            column = next;
            at++;
        }
        if (container.kind === 'list' && column < end && at < line.length) return undefined;
    }
    return at;
}

function stripLines(lines: SourceLine[]): SourceLine[] {
    const stripped = stripLineNumberPrefixes(lines.map(({ text }) => text).join('\n'));
    let result = lines;
    if (stripped) {
        // A delta adds up everything removed so far, so the difference to the line before is what this line lost.
        result = lines.map(({ text, line, character }, i) => {
            const removed = (stripped.lineDeltas[i] ?? 0) - (stripped.lineDeltas[i - 1] ?? 0);
            return { text: text.slice(removed), line, character: character + removed };
        });
    }
    // A method copied out of its class is indented as a whole, which Python would reject. In TypeScript and JavaScript, the left edge tells what stands outside of any function.
    const indents = result.filter(({ text }) => /^\s*[^\s#]/.test(text)).map(({ text }) => /^[ \t]*/.exec(text)?.[0] ?? '');
    let common = indents[0] ?? '';
    for (const indent of indents) while (!indent.startsWith(common)) common = common.slice(0, -1);
    if (common === '') return result;
    return result.map((line) => {
        const removed = Math.min(common.length, /^[ \t]*/.exec(line.text)?.[0].length ?? 0);
        return { text: line.text.slice(removed), line: line.line, character: line.character + removed };
    });
}

// Finds the closed code blocks in one of the supported languages. A block that is still missing its closing fence would take in the rest of the note, so it is left out.
export function findCodeBlocks(note: string): CodeBlock[] {
    const blocks: CodeBlock[] = [];
    const noteLines = note.split(/\r\n|\n|\r/);
    let open: (OpenFence & { lines: SourceLine[] }) | undefined;
    let isInComment = false;
    const close = () => {
        const kind = open && FENCE_NAMES.get(open.name);
        if (open && kind && open.lines.some(({ text }) => text.trim() !== '')) blocks.push({ ...kind, lines: stripLines(open.lines) });
        open = undefined;
    };
    for (const [line, text] of noteLines.entries()) {
        if (open) {
            const prefix = measurePrefix(text, open.containers);
            if (prefix !== undefined) {
                const rest = text.slice(prefix);
                // A closing fence is at least as long as the opening one, so it starts with it.
                if (/^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(rest)?.[1]?.startsWith(open.marker)) close();
                else open.lines.push({ text: rest, line, character: prefix });
                continue;
            }
            close();
        }
        if (isInComment || /^[ \t>]*<!--/.test(text)) {
            isInComment = !text.includes('-->');
            continue;
        }
        const fence = parseOpeningFence(text);
        if (fence) open = { ...fence, lines: [] };
    }
    return blocks;
}
