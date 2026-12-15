import { type BlockContext, GFM, type InlineContext, type Line, type MarkdownConfig, parser } from '@lezer/markdown';

const DOLLAR = 36;

function parseInlineMath(cx: InlineContext, next: number, from: number): number {
    if (next !== DOLLAR) return -1;
    const size = cx.char(from + 1) === DOLLAR ? 2 : 1;
    const start = from + size;
    // "$5 and $10" is money: a formula never starts or ends with a space, and no digit follows it.
    if (size === 1 && /\s/.test(cx.slice(start, start + 1))) return -1;
    for (let pos = start; pos < cx.end; pos++) {
        const char = cx.slice(pos, pos + 1);
        if (char === '\\') pos++;
        else if (char === '$') {
            const isClosing = size === 2
                ? cx.char(pos + 1) === DOLLAR
                : pos > start && !/\s/.test(cx.slice(pos - 1, pos)) && !/\d/.test(cx.slice(pos + 1, pos + 2));
            if (!isClosing) return -1;
            return cx.addElement(cx.elt('InlineMath', from, pos + size, [
                cx.elt('MathMark', from, start),
                cx.elt('MathText', start, pos),
                cx.elt('MathMark', pos, pos + size),
            ]));
        }
    }
    return -1;
}

function isBlockMathStart(line: Line): boolean {
    if (line.next !== DOLLAR || line.text.charCodeAt(line.pos + 1) !== DOLLAR) return false;
    const close = line.text.indexOf('$$', line.pos + 2);
    return close === -1 || line.text.slice(close + 2).trim() === '';
}

// The parser sets depth on every line but leaves it out of its types. It falls below the depth of the context once a line leaves the quote or list the block is in.
function parseBlockMath(cx: BlockContext, line: Line & { depth?: number }): boolean {
    if (!isBlockMathStart(line)) return false;
    const from = cx.lineStart + line.pos;
    const parts = [cx.elt('MathMark', from, from + 2)];
    let start = line.pos + 2;
    do {
        const close = line.text.indexOf('$$', start);
        const end = close === -1 ? line.text.length : close;
        if (start < end) parts.push(cx.elt('MathText', cx.lineStart + start, cx.lineStart + end));
        if (close !== -1) {
            parts.push(cx.elt('MathMark', cx.lineStart + close, cx.lineStart + close + 2));
            cx.addElement(cx.elt('BlockMath', from, cx.lineStart + close + 2, parts));
            cx.nextLine();
            return true;
        }
        if (!cx.nextLine()) break;
        parts.push(...line.markers);
        start = line.pos;
        // TeX allows no blank line inside a formula, so stopping at one keeps a formula that is still being typed from taking in the rest of the file.
    } while (line.depth! >= cx.depth && line.text.slice(line.pos).trim() !== '');
    cx.addElement(cx.elt('OpenMath', from, cx.prevLineEnd()));
    return true;
}

function parseFrontmatter(cx: BlockContext, line: Line): boolean {
    if (cx.lineStart !== 0 || line.text.trimEnd() !== '---') return false;
    while (cx.nextLine()) {
        if (line.text.trimEnd() !== '---') continue;
        cx.addElement(cx.elt('Frontmatter', 0, cx.lineStart + 3));
        cx.nextLine();
        return true;
    }
    cx.addElement(cx.elt('Frontmatter', 0, cx.prevLineEnd()));
    return true;
}

const EXTRA_SYNTAX: MarkdownConfig = {
    defineNodes: [
        'InlineMath',
        'MathMark',
        'MathText',
        { name: 'BlockMath', block: true },
        { name: 'OpenMath', block: true },
        { name: 'Frontmatter', block: true },
    ],
    parseInline: [{ name: 'InlineMath', parse: parseInlineMath }],
    parseBlock: [
        { name: 'Frontmatter', before: 'LinkReference', parse: parseFrontmatter },
        { name: 'BlockMath', before: 'FencedCode', parse: parseBlockMath, endLeaf: (_cx, line) => isBlockMathStart(line) },
    ],
};

export const markdownParser = parser.configure([GFM, EXTRA_SYNTAX]);
