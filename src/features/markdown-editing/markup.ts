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
    | 'tableRow'
    | 'frontmatter'
    | 'hidden';

export interface CodeBlock {
    language: string;
    // In a list or a quote, the code is in pieces, without the indentation or the > in front of each line.
    pieces: Span[];
}

export interface TableCell extends Span {
    inside: Markup[];
}

interface TableRow extends Span {
    // The whole lines the row takes in the file. The first row takes two, because the line of dashes belongs to it.
    lines: string[];
    // Undefined where the row has nothing between two pipes.
    cells: (TableCell | undefined)[];
}

export interface Table extends Span {
    alignments: ('left' | 'center' | 'right')[];
    isInQuote: boolean;
    rows: TableRow[];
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
    table?: Table;
}

export function collectMarkup(source: string): Markup[] {
    // The parser finds no table when anything follows the last pipe of the row of dashes, even a space or the first half of a Windows line ending. Moving the space in front of that pipe keeps every position the same.
    const text = source.replaceAll('\r\n', ' \n').replace(/^([ \t>]*[:|-][ \t:|-]*)\|([ \t]+)$/gm, '$1$2|');
    const found: Markup[] = [];
    let table: { inside: Markup[] } | undefined;
    let quoteEnd = 0;
    let heading: { level: number; to: number } | undefined;

    const add = (kind: MarkupKind, { from, to }: Span, extra?: Partial<Markup>) => {
        if (from > to) return;
        const markup: Markup = { kind, from, to, ...extra };
        if (table && kind !== 'quoteBar') {
            table.inside.push(markup);
            // A row is drawn as one picture, so nothing inside it is replaced on its own.
            if (markup.source) return;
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
                    table = { inside: [] };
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
            if (name !== 'Table') return;
            const { inside } = table!;
            table = undefined;
            addTable(node, inside);
        },
    });
    return found;

    function addTable(node: SyntaxNode, inside: Markup[]): void {
        const [rule] = node.getChildren('TableDelimiter');
        const alignments = text.slice(rule.from, rule.to).replace(/^\||\|\s*$/g, '').split('|').map((mark): Table['alignments'][number] => {
            const [isStart, isEnd] = [mark.trim().startsWith(':'), mark.trim().endsWith(':')];
            return isStart && isEnd ? 'center' : isEnd ? 'right' : 'left';
        });
        const rows = [...node.getChildren('TableHeader'), ...node.getChildren('TableRow')].map((row, i): TableRow => {
            const end = i === 0 ? rule.to : row.to;
            // The parser sees the first half of a Windows line ending as a space of the row.
            const to = source[end - 1] === '\r' ? end - 1 : end;
            // Cells past the last column are not part of the table.
            return { from: row.from, to, lines: source.slice(findLine(text, row.from).from, findLine(text, to).to).replaceAll('\r', '').split('\n'), cells: readCells(row, inside).slice(0, alignments.length) };
        });
        if (rows.every(({ cells }) => cells.length === 0)) return;
        const whole: Table = { from: node.from, to: node.to, alignments, isInQuote: node.from < quoteEnd, rows };
        for (const row of rows) add('tableRow', row, { source: { from: findLine(text, row.from).from, to: findLine(text, row.to).to }, table: whole });
    }

    function readCells(row: SyntaxNode, inside: Markup[]): TableRow['cells'] {
        const cells: TableRow['cells'] = [];
        let isAfterDelimiter = false;
        for (let child = row.firstChild; child; child = child.nextSibling) {
            const { name, from, to } = child;
            if (name === 'TableCell') cells.push({ from, to, inside: inside.filter((markup) => markup.from >= from && markup.to <= to) });
            else if (isAfterDelimiter) cells.push(undefined);
            isAfterDelimiter = name === 'TableDelimiter';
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
