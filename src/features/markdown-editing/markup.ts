import type { SyntaxNode } from '@lezer/common';
import { collectHtmlMarkup, type HtmlRegion, type ImageHint } from './html.ts';
import { markdownParser } from './syntax.ts';

export type { ImageHint };

export interface Span {
    from: number;
    to: number;
}

export interface Selection {
    anchor: number;
    active: number;
}

// Matches optional quote/list/task markers in front of a line's content.
export const ITEM_PREFIX = /^[\s>]*(?:(?:[-*+]|\d+[.)])\s+(?:\[.\]\s+)?)?/;

const tablesByMarkup = new WeakMap<Markup[], Table[]>();

export type HeadingKind = 'heading1' | 'heading2' | 'heading3' | 'heading4' | 'heading5' | 'heading6';

export type MarkupKind =
    | HeadingKind
    | 'strong'
    | 'emphasis'
    | 'strikethrough'
    | 'underline'
    | 'highlight'
    | 'subscript'
    | 'superscript'
    | 'keyboard'
    | 'summaryMark'
    | 'alignCenter'
    | 'alignRight'
    | 'inlineCode'
    | 'link'
    | 'codeBlock'
    | 'codeBlockTop'
    | 'codeBlockRaisedTop'
    | 'codeBlockBottom'
    | 'codeLanguage'
    | 'formula'
    | 'formulaLine'
    | 'bullet'
    | 'orderedMark'
    | 'openTask'
    | 'doneTask'
    | 'doneTaskText'
    | 'quoteBar'
    | 'quoteLine'
    | 'quoteStart'
    | 'quoteText'
    | 'quoteCode'
    | 'rule'
    | 'quotedRule'
    | 'image'
    | 'imageBlock'
    | 'tableRow'
    | 'lineBreak'
    | 'frontmatter'
    | 'hidden'
    | 'hiddenStart'
    | 'hiddenRest';

export interface CodeBlock {
    language: string;
    // In a list or a quote, the code is in pieces, without the indentation or the > in front of each line.
    pieces: Span[];
}

export interface TableCell extends Span {
    inside: Markup[];
    // Where the cursor can be: in the text of the cell, in any spaces in front of it past the one next to the pipe, and in all the spaces behind it, because a space that the user types at the end of the text can be the one next to the pipe.
    room: Span;
}

interface TableRow extends Span {
    // The whole lines the row takes in the file. The first row takes two, because the line of dashes belongs to it.
    lines: string[];
    cells: TableCell[];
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
    // Where an image or HTML link points, as the file says it.
    address?: string;
    imageHint?: ImageHint;
    isHtml?: boolean;
    isSetext?: boolean;
    // For inline HTML images with exposed alt text, where the icon and hover attach.
    iconAt?: number;
    iconTo?: number;
    isRaised?: boolean;
    table?: Table;
}

export function collectMarkup(source: string): Markup[] {
    // The parser finds no table when anything follows the last pipe of the row of dashes, even a space or the first half of a Windows line ending. Moving the space in front of that pipe keeps every position the same.
    const text = source.replaceAll('\r\n', ' \n').replace(/^([ \t>]*[:|-][ \t:|-]*)\|([ \t]+)$/gm, '$1$2|');
    const found: Markup[] = [];
    const tables: Table[] = [];
    const quoteSpans: Span[] = [];
    const htmlRegions: HtmlRegion[] = [];
    const inlineScopeIds = new Map<string, number>();
    let nextBlockId = 1;
    let table: { inside: Markup[]; htmlRegions: HtmlRegion[] } | undefined;
    let quoteEnd = 0;
    let quoteLine: Markup | undefined;

    const resolveInlineBlockId = (node: SyntaxNode): number => {
        let parent = node.parent;
        while (parent && !/^(?:Paragraph|TableCell|ATXHeading\d|SetextHeading\d|Blockquote|ListItem|Document)$/.test(parent.name)) {
            parent = parent.parent;
        }
        const key = parent ? `${parent.from}:${parent.to}` : `${node.from}:${node.to}`;
        let id = inlineScopeIds.get(key);
        if (id === undefined) {
            id = nextBlockId++;
            inlineScopeIds.set(key, id);
        }
        return id;
    };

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
    // Something like dp[i][j] parses as a link to the address named j, so a name counts only where the file gives it an address. The name of a footnote has none. Of two addresses with the same name, the first one counts.
    const addresses = new Map(Array.from(text.matchAll(/^[ \t>]*\[(?!\^)([^\]]+)\]:[ \t]*(\S*)/gm), ([, name, address]): [string, string] => [normalizeName(name), address]).reverse());
    const findAddress = (link: SyntaxNode) => {
        const [, close] = link.getChildren('LinkMark');
        const label = link.getChild('LinkLabel');
        const name = label && (text.slice(label.from + 1, label.to - 1) || text.slice(link.getChild('LinkMark')!.to, close.from));
        const url = link.getChild('URL');
        return (url ? text.slice(url.from, url.to) : name ? addresses.get(normalizeName(name)) : undefined)?.replace(/^<|>$/g, '');
    };
    const hideMarks = (node: SyntaxNode, markName: string) => node.getChildren(markName).forEach((mark) => hide(mark, node));

    // A line of dashes at the top is a rule, unless a name with a colon or a comment is below it and more dashes follow.
    const frontmatterEnd = /^---[ \t]*\n(?:(?:#|[^\s:][^:\n]*:(?=[ \t\n]))[^]*?\n)?---(?=[ \t]*(?:\n|$))/.exec(text)?.[0].length ?? 0;
    if (frontmatterEnd > 0) add('frontmatter', { from: 0, to: frontmatterEnd });

    // With blanks in place of the frontmatter, the rest keeps its place in the file.
    markdownParser.parse(text.slice(0, frontmatterEnd).replace(/[^\n]/g, ' ') + text.slice(frontmatterEnd)).iterate({
        enter(ref) {
            const { name, from, to } = ref;
            const node = ref.node;
            if (name.startsWith('ATXHeading') || name.startsWith('SetextHeading')) {
                const level = Number(name.at(-1));
                const isUnderlined = name.startsWith('Setext');
                // One or two dashes below a paragraph already make it a heading, but the user who types them may be starting a list.
                const underline = isUnderlined ? node.getChild('HeaderMark') : null;
                add(`heading${level}` as HeadingKind, node, {
                    ...(isUnderlined ? { isSetext: true } : {}),
                    ...(underline && underline.to - underline.from < 3 ? { source: findLine(text, underline.from) } : {}),
                });
                for (const mark of node.getChildren('HeaderMark')) {
                    const isOpening = mark.from === from && !isUnderlined;
                    const isClosing = !isOpening && !isUnderlined;
                    hide({ from: isClosing ? text.slice(0, mark.from).trimEnd().length : mark.from, to: isOpening ? skipSpace(text, mark.to) : mark.to }, node);
                }
                return;
            }
            switch (name) {
                case 'Table': {
                    // A table draws the bar of its quote itself.
                    if (quoteLine && quoteLine.to > from) found.splice(found.lastIndexOf(quoteLine), 1);
                    table = { inside: [], htmlRegions: [] };
                    return;
                }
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
                        // In a quote, a formula over two lines has a > in front of the second one.
                        tex: parts.map((part) => text.slice(part.from, part.to)).join('\n').replace(/\n[ \t>]+/g, '\n'),
                        isDisplayMath,
                    });
                    return;
                }
                case 'HTMLBlock':
                    if (!table) {
                        htmlRegions.push({
                            from,
                            to,
                            isBlock: true,
                            isInTable: false,
                            isInQuote: from < quoteEnd,
                            blockId: nextBlockId++,
                        });
                    }
                    return;
                case 'HTMLTag': {
                    const region: HtmlRegion = {
                        from,
                        to,
                        isBlock: false,
                        isInTable: Boolean(table),
                        isInQuote: from < quoteEnd,
                        blockId: resolveInlineBlockId(node),
                    };
                    if (table) table.htmlRegions.push(region);
                    else htmlRegions.push(region);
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
                    quoteSpans.push({ from, to });
                    return addQuoteText(node);
                case 'QuoteMark': {
                    const line = findLine(text, from);
                    add('quoteBar', node, { source: line });
                    if (!table && quoteLine?.to !== line.to) {
                        quoteLine = { kind: 'quoteLine', from, to: line.to };
                        found.push(quoteLine);
                    }
                    return;
                }
                case 'HorizontalRule':
                    add(from < quoteEnd ? 'quotedRule' : 'rule', node, { source: node });
                    return hide(node, node);
            }
        },
        leave({ name, node }) {
            if (name !== 'Table') return;
            const { inside, htmlRegions: tableHtmlRegions } = table!;
            if (tableHtmlRegions.length > 0) {
                collectHtmlMarkup(text, tableHtmlRegions, [], [], add);
            }
            table = undefined;
            addTable(node, inside);
        },
    });
    if (htmlRegions.length > 0) {
        collectHtmlMarkup(text, htmlRegions, quoteSpans, found, add);
    }
    tablesByMarkup.set(found, tables);
    return found;

    function addTable(node: SyntaxNode, inside: Markup[]): void {
        const [rule] = node.getChildren('TableDelimiter');
        const alignments = text.slice(rule.from, rule.to).replace(/^\||\|\s*$/g, '').split('|').map((mark): Table['alignments'][number] => {
            const [isStart, isEnd] = [mark.trim().startsWith(':'), mark.trim().endsWith(':')];
            return isStart && isEnd ? 'center' : isEnd ? 'right' : 'left';
        });
        const rows = [...node.getChildren('TableHeader'), ...node.getChildren('TableRow')].map((row, i): TableRow => {
            const to = findRowEnd(i === 0 ? rule.to : row.to);
            // Cells past the last column are not part of the table.
            return { from: row.from, to, lines: source.slice(findLine(text, row.from).from, findLine(text, to).to).replaceAll('\r', '').split('\n'), cells: readCells(row, inside).slice(0, alignments.length) };
        });
        if (rows.every(({ cells }) => cells.length === 0)) return;
        const whole: Table = { from: node.from, to: rows.at(-1)!.to, alignments, isInQuote: node.from < quoteEnd, rows };
        tables.push(whole);
        for (const row of rows) add('tableRow', row, { table: whole });
    }

    // A row reaches to the end of its line. The parser leaves out the spaces there, and it sees the first half of a Windows line ending as one more.
    function findRowEnd(pos: number): number {
        const { to } = findLine(text, pos);
        return source[to - 1] === '\r' ? to - 1 : to;
    }

    function readCells(row: SyntaxNode, inside: Markup[]): TableCell[] {
        const rowEnd = findRowEnd(row.to);
        const rowInside = inside.filter((markup) => markup.from >= row.from && markup.to <= rowEnd);
        const cells: TableCell[] = [];
        let open = row.from;
        let content: Span | undefined;
        let isAfterDelimiter = false;
        const addCell = (close: number) => {
            const start = text[open] === ' ' && open < close ? open + 1 : open;
            const { from, to } = content ?? { from: start, to: start };
            cells.push({ from, to, inside: rowInside.filter((markup) => markup.from >= from && markup.to <= to), room: { from: Math.min(start, from), to: Math.max(start, close) } });
        };
        for (let child = row.firstChild; child; child = child.nextSibling) {
            if (child.name === 'TableCell') content = child;
            if (child.name === 'TableDelimiter') {
                // Two pipes with nothing between them still make a cell. A row of only pipes had its text changed above, so the pipe is looked up in the file itself.
                if (content || isAfterDelimiter) addCell(source.lastIndexOf('|', child.from));
                open = child.to;
                content = undefined;
            }
            isAfterDelimiter = child.name === 'TableDelimiter';
        }
        // The last cell of a row needs no pipe after it. A pipe alone is a row with one empty cell.
        if (content || (cells.length === 0 && row.name === 'TableRow')) addCell(findRowEnd(row.to));
        return cells;
    }

    function addLink(node: SyntaxNode): void {
        const [open, close] = node.getChildren('LinkMark');
        // "[draft]" parses as a link too, although nothing says where it points.
        const address = close && findAddress(node);
        if (address === undefined) return;
        if (node.name === 'Image') {
            const line = findLine(text, node.from);
            // An image with a line to itself is drawn there. In the middle of a sentence there is no room for it.
            if (address && text.slice(line.from, line.to).replace(ITEM_PREFIX, '').trimEnd() === text.slice(node.from, node.to)) return add('imageBlock', node, { source: node, address });
            add('image', node, { source: node, address });
        }
        // An image without a description is only its icon, and a link without a label would leave nothing to see or click.
        if (open.to === close.from) return node.name === 'Image' ? hide(node, node) : undefined;
        add('link', { from: open.to, to: close.from }, { wholeLink: { from: node.from, to: node.to } });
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
        const { from: lineStart, to: firstLineEnd } = findLine(text, node.from);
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
                if (!colored.test(child.name) || (child.name === 'Link' && findAddress(child) === undefined)) {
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
        const isOrdered = item?.parent?.name === 'OrderedList';
        if (isOrdered) add('orderedMark', mark);
        // The parser wants a space behind the box, and sees the first half of a Windows line ending as one.
        if (marker && source[marker.to] !== '\r') {
            // A box in an ordered list stands behind its number.
            const box = { from: isOrdered ? marker.from : mark.from, to: marker.to };
            const isDone = text[marker.from + 1] !== ' ';
            add(isDone ? 'doneTask' : 'openTask', box, { source: box });
            hide(box, box);
            // Neither the spaces around a line nor the > of a quote in front of a further one are done.
            if (isDone) {
                let offset = marker.to;
                const taskEnd = marker.parent!.to;
                while (offset < taskEnd) {
                    const nl = text.indexOf('\n', offset);
                    const lineEnd = nl === -1 || nl > taskEnd ? taskEnd : nl;
                    let start = offset;
                    if (offset > marker.to) {
                        while (start < lineEnd && (text[start] === ' ' || text[start] === '\t' || text[start] === '>')) start++;
                    } else {
                        while (start < lineEnd && (text[start] === ' ' || text[start] === '\t')) start++;
                    }
                    let end = lineEnd;
                    while (end > start && (text[end - 1] === ' ' || text[end - 1] === '\t' || text[end - 1] === '\r')) end--;
                    if (end > start) add('doneTaskText', { from: start, to: end });
                    offset = lineEnd + 1;
                }
            }
        } else if (!isOrdered) {
            add('bullet', mark, { source: mark });
            hide(mark, mark);
        }
    }
}

// The tables of a file, each one time. Every row of a table has a markup of its own.
export function listTables(markups: Markup[]): Table[] {
    return tablesByMarkup.get(markups) ?? [...new Set(markups.flatMap(({ table }) => (table ? [table] : [])))];
}

export function isTouching(a: Span, b: Span): boolean {
    return a.from <= b.to && a.to >= b.from;
}

// A cursor next to one of several symbols that touch, such as the stars of ***both***, is next to all of them.
export function growToSymbols({ from, to }: Span, markups: Markup[]): Span {
    let start = from;
    let end = to;
    let grew = true;
    while (grew) {
        grew = false;
        for (const markup of markups) {
            if (markup.kind !== 'hidden' || !isTouching(markup, { from: start, to: end })) continue;
            if (markup.from < start) {
                start = markup.from;
                grew = true;
            }
            if (markup.to > end) {
                end = markup.to;
                grew = true;
            }
        }
    }
    return { from: start, to: end };
}

export function findLineStart(text: string, offset: number): number {
    return offset <= 0 ? 0 : text.lastIndexOf('\n', offset - 1) + 1;
}

// Upper case and lower case, and how many spaces there are, make no difference in the name of an address.
function normalizeName(name: string): string {
    return name.trim().replace(/\s+/g, ' ').toLowerCase();
}

function skipSpace(text: string, pos: number): number {
    while (text[pos] === ' ' || text[pos] === '\t') pos++;
    return pos;
}

function findLine(text: string, pos: number): Span {
    const end = text.indexOf('\n', pos);
    return { from: findLineStart(text, pos), to: end === -1 ? text.length : end };
}
