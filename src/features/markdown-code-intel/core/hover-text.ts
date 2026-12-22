export interface TextRun {
    kind: 'text' | 'code' | 'strong' | 'emphasis';
    text: string;
}

function parseRuns(text: string): TextRun[] {
    const entities: Record<string, string> = { nbsp: '\u00a0', lt: '<', gt: '>', amp: '&', quot: '"' };
    const runs: TextRun[] = [];
    const add = (kind: TextRun['kind'], added: string): void => {
        const last = runs.at(-1);
        if (kind === 'text' && last?.kind === 'text') last.text += added;
        else if (added !== '') runs.push({ kind, text: added });
    };
    const removeEscapes = (part: string): string => part.replace(/\\([!-/:-@[-`{-~])|&(nbsp|lt|gt|amp|quot);/g, (_, escaped?: string, entity?: string) => escaped ?? entities[entity ?? ''] ?? '');
    // Two spaces at the end of a line keep the line break. Any other line goes on in the same paragraph.
    const joined = text.trimEnd().replace(/ {2,}\n[ \t]*/g, '\u2028').replace(/\s*\n\s*/g, ' ').replaceAll('\u2028', '\n');
    let end = 0;
    // In this order: an escaped character, code, bold, italic, and a link, of which only the text is shown.
    for (const match of joined.matchAll(/\\.|(?<!`)(`+)(?!`)([\s\S]*?[^`])\1(?!`)|\*\*(?=\S)([\s\S]*?\S)\*\*|\*(?=[^\s*])([^*]*[^\s*])\*|\[([^\]]+)\]\([^)\s]*\)/g)) {
        const [whole, , code, strong, emphasis, link] = match;
        add('text', removeEscapes(joined.slice(end, match.index)));
        if (code !== undefined) add('code', code.trim() || ' ');
        else if (strong !== undefined) add('strong', removeEscapes(strong));
        else if (emphasis !== undefined) add('emphasis', removeEscapes(emphasis));
        else add('text', removeEscapes(link ?? whole));
        end = match.index + whole.length;
    }
    add('text', removeEscapes(joined.slice(end)));
    return runs;
}

// Writes a table as text in columns, since a card is too narrow for most tables. A very long cell is wider than its column.
function formatTable(lines: string[]): string {
    const rows = lines.map((line) => line.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map((cell) => parseRuns(cell.replaceAll('\\|', '|')).map(({ text }) => text).join('').trim()));
    const widths = rows.reduce<number[]>((widest, cells) => cells.map((cell, i) => Math.max(widest[i] ?? 0, /^:?-+:?$/.test(cell) ? 0 : Math.min(cell.length, 80))).concat(widest.slice(cells.length)), []);
    return rows.map((cells) => cells.map((cell, i) => (/^:?-+:?$/.test(cell) ? '-'.repeat(widths[i] ?? 0) : cell.padEnd(widths[i] ?? 0))).join('  ').trimEnd()).join('\n');
}

type HoverBlock =
    | { kind: 'code'; language: string; code: string }
    | { kind: 'rule' }
    | { kind: 'heading' | 'paragraph'; runs: TextRun[] }
    // marker is a number with a dot or a dash, and depth says in how many other items it is.
    | { kind: 'item'; marker: string; depth: number; runs: TextRun[] };

// Reads the part of Markdown that language servers write. A full renderer would also load or run what a comment happens to contain, such as a picture, HTML, or in Obsidian a query of another plugin.
export function parseHoverText(markdown: string): HoverBlock[] {
    const blocks: HoverBlock[] = [];
    // More than anyone reads on a card, and little enough for the patterns above.
    const lines = markdown.slice(0, 20_000).split(/\r?\n/);
    let open: { block: Exclude<HoverBlock, { kind: 'code' | 'rule' }>; text: string } | undefined;
    // Where the last item and the ones that it is in start.
    let indentations: number[] = [];
    const close = (): void => {
        if (open) blocks.push({ ...open.block, runs: parseRuns(open.text) });
        open = undefined;
    };
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i] ?? '';
        const isInParagraph = open?.block.kind === 'paragraph';
        // basedpyright writes the tag below a table.
        if (/^\s*(?:<br\/>)?$/.test(line)) {
            close();
            continue;
        }
        const [, indentation = '', bullet = '', itemText] = /^([ \t]*)([-*+]|\d{1,9}[.)])[ \t]+(.*)$/.exec(line) ?? [];
        // A line of a paragraph may start with a number that belongs to its sentence.
        if (itemText !== undefined && !(isInParagraph && /^\d/.test(bullet) && Number.parseInt(bullet) !== 1)) {
            close();
            const width = indentation.replaceAll('\t', '    ').length;
            indentations = [...indentations.filter((other) => other + 2 <= width), width];
            open = { block: { kind: 'item', marker: /^\d/.test(bullet) ? `${Number.parseInt(bullet)}.` : '-', depth: indentations.length - 1, runs: [] }, text: itemText };
            continue;
        }
        if (open && isInParagraph && /^ {0,3}(?:={2,}|-{2,})\s*$/.test(line)) {
            open.block = { kind: 'heading', runs: [] };
            close();
            continue;
        }
        const [, fence, language = ''] = /^ {0,3}(`{3,}|~{3,})([\w+#-]*)/.exec(line) ?? [];
        const [, heading] = /^ {0,3}#{1,6} +(.*)$/.exec(line) ?? [];
        const isRule = /^ {0,3}(?:-{3,}|\*{3,}|_{3,}|={3,})\s*$/.test(line);
        const isTable = line.startsWith('|') && /^\|[\s:|-]+$/.test(lines[i + 1] ?? '');
        if (open && fence === undefined && heading === undefined && !isRule && !isTable) {
            open.text += '\n' + line;
            continue;
        }
        close();
        indentations = [];
        const start = i;
        if (fence !== undefined) {
            i++;
            while (i < lines.length && !lines[i]!.trimStart().startsWith(fence)) i++;
            blocks.push({ kind: 'code', language: language.toLowerCase(), code: lines.slice(start + 1, i).join('\n') });
        } else if (heading !== undefined) blocks.push({ kind: 'heading', runs: parseRuns(heading) });
        else if (isRule) blocks.push({ kind: 'rule' });
        else if (isTable) {
            while (lines[i + 1]?.startsWith('|')) i++;
            blocks.push({ kind: 'code', language: '', code: formatTable(lines.slice(start, i + 1)) });
        } else open = { block: { kind: 'paragraph', runs: [] }, text: line };
    }
    close();
    return blocks;
}

// Returns a fence that nothing in the code can close.
export function getFence(code: string, lengthMin: number): string {
    return '`'.repeat(Math.max(lengthMin, ...[...code.matchAll(/`+/g)].map(([run]) => run.length + 1)));
}
