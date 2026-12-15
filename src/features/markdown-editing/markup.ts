import type { SyntaxNode } from '@lezer/common';
import { markdownParser } from './syntax.ts';

export interface Span {
    from: number;
    to: number;
}

export type HeadingKind = 'heading1' | 'heading2' | 'heading3' | 'heading4' | 'heading5' | 'heading6';

export type MarkupKind =
    | HeadingKind
    | 'strong'
    | 'emphasis'
    | 'strikethrough'
    | 'inlineCode'
    | 'link'
    | 'codeBlock'
    | 'codeBlockTop'
    | 'codeBlockRaisedTop'
    | 'codeBlockBottom'
    | 'codeLanguage'
    | 'formula'
    | 'bullet'
    | 'orderedMark'
    | 'openTask'
    | 'doneTask'
    | 'doneTaskText'
    | 'quoteBar'
    | 'quoteText'
    | 'quoteCode'
    | 'rule'
    | 'image'
    | 'imageBlock'
    | 'tableRule'
    | 'tableGap'
    | 'tableHeader'
    | 'frontmatter'
    | 'hidden';

export interface CodeBlock {
    language: string;
    // In a list or a quote, the code is in pieces, without the indentation or the > in front of each line.
    pieces: Span[];
}

export interface TableCell extends Span {
    // The width of the text that shows, apart from the formulas.
    columns: number;
    formulas: (Span & { tex: string })[];
}

interface Table {
    // The cells of each column, from top to bottom.
    columns: TableCell[][];
    alignments: ('left' | 'center' | 'right')[];
}

// The stretch between the text of two cells, or in front of the first one, where there is no left cell.
interface TableGap {
    table: Table;
    column: number;
    left?: TableCell;
    right: TableCell;
}

export interface Markup extends Span {
    kind: MarkupKind;
    // While the cursor is in this stretch, the markup is not drawn and the plain source shows instead.
    source?: Span;
    // A link with its brackets and address.
    wholeLink?: Span;
    tex?: string;
    code?: CodeBlock;
    isDisplayMath?: boolean;
    headingLevel?: number;
    // Where an image is, as the file says it.
    address?: string;
    isRaised?: boolean;
    // The line of dashes in a table, and the start of every other row, draw the lines of the table for their row.
    table?: Table;
    rowLine?: 'top' | 'center' | 'bottom';
    gap?: TableGap;
}

export function collectMarkup(source: string): Markup[] {
    // The parser finds no table when anything follows the last pipe of the row of dashes, even a space or the first half of a Windows line ending. Moving the space in front of that pipe keeps every position the same.
    const text = source.replaceAll('\r\n', ' \n').replace(/^([ \t>]*[:|-][ \t:|-]*)\|([ \t]+)$/gm, '$1$2|');
    const found: Markup[] = [];
    let table: { to: number; firstMarkup: number; isDrawn: boolean } | undefined;
    let quoteEnd = 0;
    let heading: { level: number; to: number } | undefined;

    const add = (kind: MarkupKind, { from, to }: Span, extra?: Partial<Markup>) => {
        if (from > to) return;
        const markup: Markup = { kind, from, to, ...extra };
        if (markup.source && table && from < table.to && kind !== 'quoteBar') {
            if (!table.isDrawn) return;
            // The cells of a row line up only if all of the row is drawn.
            markup.source = findLine(text, from);
        }
        found.push(markup);
    };
    const hide = (span: Span, source: Span) => add('hidden', span, { source });
    const hideMarks = (node: SyntaxNode, markName: string) => node.getChildren(markName).forEach((mark) => hide(mark, node));

    markdownParser.parse(text).iterate({
        enter(ref) {
            const { name, from, to } = ref;
            const node = ref.node;
            if (name.startsWith('ATXHeading') || name.startsWith('SetextHeading')) {
                const level = Number(name.at(-1));
                heading = { level, to };
                add(`heading${level}` as HeadingKind, node);
                const isUnderlined = name.startsWith('Setext');
                for (const mark of node.getChildren('HeaderMark')) {
                    const isOpening = mark.from === from && !isUnderlined;
                    const isClosing = !isOpening && !isUnderlined;
                    hide({ from: isClosing ? text.slice(0, mark.from).trimEnd().length : mark.from, to: isOpening ? skipSpace(text, mark.to) : mark.to }, node);
                }
                return;
            }
            switch (name) {
                case 'Table':
                    // VS Code wraps a line by the length of its source, and a row that wraps cannot be lined up. A table with a row too long for a window of ordinary width stays as it is written.
                    table = { to, firstMarkup: found.length, isDrawn: text.slice(from, to).split('\n').every((row) => row.trimEnd().length <= 100) };
                    return;
                case 'StrongEmphasis':
                    add('strong', node);
                    return hideMarks(node, 'EmphasisMark');
                case 'Emphasis':
                    add('emphasis', node);
                    return hideMarks(node, 'EmphasisMark');
                case 'Strikethrough':
                    add('strikethrough', node);
                    return hideMarks(node, 'StrikethroughMark');
                case 'InlineCode':
                    add('inlineCode', node);
                    return hideMarks(node, 'CodeMark');
                case 'Escape':
                    return hide({ from, to: from + 1 }, node);
                case 'Autolink':
                    return hideMarks(node, 'LinkMark');
                case 'Link':
                case 'Image':
                    return addLink(node);
                case 'InlineMath':
                case 'BlockMath': {
                    const parts = node.getChildren('MathText');
                    if (parts.length === 0) return;
                    const isDisplayMath = name === 'BlockMath';
                    add('formula', node, {
                        source: node,
                        tex: parts.map((part) => text.slice(part.from, part.to)).join('\n'),
                        isDisplayMath,
                        headingLevel: heading && heading.to >= to ? heading.level : undefined,
                    });
                    return;
                }
                case 'FencedCode':
                    return addFencedCode(node);
                case 'CodeBlock':
                    add('codeBlock', node);
                    return;
                case 'ListMark':
                    return addListMark(node);
                case 'Blockquote':
                    if (from < quoteEnd) return;
                    quoteEnd = to;
                    return addQuoteText(node);
                case 'QuoteMark':
                    add('quoteBar', node, { source: findLine(text, from) });
                    return;
                case 'HorizontalRule':
                    add('rule', node, { source: node });
                    return hide(node, node);
                case 'Frontmatter':
                    add('frontmatter', node);
                    return;
            }
        },
        leave({ name, node }) {
            if (name === 'Table' && table!.isDrawn) addTable(node, found.slice(table!.firstMarkup));
        },
    });
    return found;

    function addTable(node: SyntaxNode, inside: Markup[]): void {
        const [rule] = node.getChildren('TableDelimiter');
        const alignments = text.slice(rule.from, rule.to).replace(/^\||\|\s*$/g, '').split('|').map((mark): Table['alignments'][number] => {
            const [isStart, isEnd] = [mark.trim().startsWith(':'), mark.trim().endsWith(':')];
            return isStart && isEnd ? 'center' : isEnd ? 'right' : 'left';
        });
        const rows = [...node.getChildren('TableHeader'), ...node.getChildren('TableRow')].map((row) => ({ from: row.from, to: row.to, cells: readCells(row, inside) })).filter(({ cells }) => cells.length > 0);
        if (rows.length === 0) return;
        const layout: Table = { columns: alignments.map((_alignment, column) => rows.flatMap(({ cells }) => cells[column] ?? [])), alignments };

        rows[0].cells.forEach((cell) => add('tableHeader', cell));
        add('tableRule', rule, { source: rule, table: layout, rowLine: 'center' });
        hide(rule, rule);
        for (const row of rows) {
            // Cells past the last column are not part of the table.
            const cells = row.cells.slice(0, alignments.length);
            const rowLine = row === rows[0] ? 'top' : 'bottom';
            cells.forEach((right, column) => {
                const left = cells[column - 1];
                add('tableGap', { from: left?.to ?? row.from, to: right.from }, { source: row, gap: { table: layout, column, left, right }, ...(column === 0 && { table: layout, rowLine }) });
            });
            hide({ from: cells.at(-1)!.to, to: row.to }, row);
        }
    }

    function readCells(row: SyntaxNode, inside: Markup[]): TableCell[] {
        const cells: TableCell[] = [];
        let isAfterDelimiter = false;
        for (let child = row.firstChild; child; child = child.nextSibling) {
            const { from, to } = child;
            if (child.name === 'TableCell') {
                const isIn = (markup: Markup) => markup.from >= from && markup.to <= to;
                const formulas = inside.filter((markup) => markup.kind === 'formula' && isIn(markup)).map((markup) => ({ from: markup.from, to: markup.to, tex: markup.tex! }));
                const unseen = [...formulas, ...inside.filter((markup) => markup.kind === 'hidden' && isIn(markup))];
                let columns = 2 * inside.filter((markup) => markup.kind === 'image' && isIn(markup)).length;
                let pos = from;
                for (const char of text.slice(from, to)) {
                    const at = pos;
                    pos += char.length;
                    // Chinese, Japanese and Korean characters and emoji are two cells wide.
                    if (!unseen.some((span) => span.from <= at && at < span.to)) columns += /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6]|\p{Emoji_Presentation}/u.test(char) ? 2 : 1;
                }
                cells.push({ from, to, columns, formulas });
            } else if (isAfterDelimiter) {
                // The parser leaves out a cell with nothing in it.
                cells.push({ from, to: from, columns: 0, formulas: [] });
            }
            isAfterDelimiter = child.name === 'TableDelimiter';
        }
        return cells;
    }

    function addLink(node: SyntaxNode): void {
        const [open, close] = node.getChildren('LinkMark');
        // "[draft]" parses as a link too, although nothing says where it points.
        if (!close || !hasAddress(node)) return;
        if (node.name === 'Image') {
            const url = node.getChild('URL');
            const address = url ? text.slice(url.from, url.to).replace(/^<|>$/g, '') : undefined;
            const line = findLine(text, node.from);
            // An image with a line to itself is drawn there. In the middle of a sentence there is no room for it.
            if (address && text.slice(line.from, line.to).replace(/^[\s>]*(?:(?:[-*+]|\d+[.)])\s+)?/, '').trimEnd() === text.slice(node.from, node.to)) return add('imageBlock', node, { source: node, address });
            add('image', node, { source: node, address });
        }
        add('link', { from: open.to, to: close.from }, { wholeLink: { from: node.from, to: node.to } });
        // With no label there would be nothing left to see or click.
        if (open.to === close.from) return;
        hide(open, node);
        hide({ from: close.from, to: node.to }, node);
    }

    function addFencedCode(node: SyntaxNode): void {
        const info = node.getChild('CodeInfo');
        // Other tools put options after the language, as in ```python {3-5} or ```js,ignore.
        const language = info && text.slice(info.from, info.to).split(/[\s{,:]/, 1)[0];
        const code = language ? { language, pieces: node.getChildren('CodeText').map(({ from, to }) => ({ from, to })) } : undefined;
        const [open, close] = node.getChildren('CodeMark');
        // A block that is still being typed keeps its opening fence in view until the closing one exists.
        if (!close) return add('codeBlock', node, { code });
        const firstLineEnd = findLine(text, node.from).to;
        const lineStart = findLine(text, node.from).from;
        const isBelowBlank = lineStart > 0 && text.slice(findLine(text, lineStart - 1).from, lineStart).trim() === '';
        add(isBelowBlank ? 'codeBlockRaisedTop' : 'codeBlockTop', { from: node.from, to: firstLineEnd });
        add('codeBlock', { from: firstLineEnd + 1, to: findLine(text, close.from).from - 1 }, { code });
        add('codeBlockBottom', close);
        hide({ from: open.from, to: firstLineEnd }, node);
        hide(close, node);
        if (code) add('codeLanguage', open, { source: node, code, isRaised: isBelowBlank });
    }

    function addQuoteText(quote: SyntaxNode): void {
        // Themes give these a color of their own, which a quote keeps.
        const colored = /^(StrongEmphasis|Emphasis|InlineCode|Link|Image|Autolink|HTML.*|FencedCode|CodeBlock|.*Heading\d)$/;
        let { from } = quote;
        const skipColored = (node: SyntaxNode) => {
            for (let child = node.firstChild; child; child = child.nextSibling) {
                if (!colored.test(child.name) || (child.name === 'Link' && !hasAddress(child))) {
                    skipColored(child);
                    continue;
                }
                if (from < child.from) add('quoteText', { from, to: child.from });
                if (child.name === 'FencedCode' || child.name === 'CodeBlock') add('quoteCode', child);
                from = child.to;
            }
        };
        skipColored(quote);
        if (from < quote.to) add('quoteText', { from, to: quote.to });
    }

    function addListMark(mark: SyntaxNode): void {
        const item = mark.parent;
        const marker = item?.getChild('Task')?.getChild('TaskMarker');
        if (marker) {
            const source = { from: mark.from, to: marker.to };
            const isDone = text[marker.from + 1] !== ' ';
            add(isDone ? 'doneTask' : 'openTask', source, { source });
            hide(source, source);
            if (isDone) add('doneTaskText', { from: skipSpace(text, marker.to), to: marker.parent!.to });
        } else if (item?.parent?.name === 'OrderedList') {
            add('orderedMark', mark);
        } else {
            add('bullet', mark, { source: mark });
            hide(mark, mark);
        }
    }
}

function hasAddress(link: SyntaxNode): boolean {
    return Boolean(link.getChild('URL') ?? link.getChild('LinkLabel'));
}

function skipSpace(text: string, pos: number): number {
    while (text[pos] === ' ' || text[pos] === '\t') pos++;
    return pos;
}

function findLine(text: string, pos: number): Span {
    const end = text.indexOf('\n', pos);
    return { from: text.lastIndexOf('\n', pos - 1) + 1, to: end === -1 ? text.length : end };
}
