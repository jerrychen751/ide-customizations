import * as vscode from 'vscode';
import type { Formula } from './formula.ts';
import type { CodeToken } from './highlighter.ts';
import type { LocatedImage } from './images.ts';
import type { CodeBlock, HeadingKind, Markup, MarkupKind, Span, TableCell } from './markup.ts';
import { HEADING_SIZES, injectCss } from './styles.ts';

export interface TokenStyle {
    color: string;
    isItalic: boolean;
    isBold: boolean;
}

// What one editor should show. The keys are markup kinds, token styles as JSON, and the CSS of formulas that stand on their own line.
export interface Drawing {
    markup: Map<MarkupKind, vscode.DecorationOptions[]>;
    tokens: Map<string, vscode.DecorationOptions[]>;
    blockFormulas: Map<string, vscode.DecorationOptions[]>;
}

export interface Renderers {
    renderFormula?: (tex: string, isDisplayMath: boolean) => Formula | undefined;
    highlight?: (code: string, language: string) => CodeToken[];
    // Finds nothing until it is known that the image is there.
    locateImage?: (document: vscode.TextDocument, address: string) => LocatedImage | undefined;
}

// The TeX fonts have smaller letters than the fonts people use for code.
const FORMULA_SCALE = 1.2;

export function drawMarkup(document: vscode.TextDocument, markups: Markup[], cursors: Span[], lines: Span, { renderFormula, highlight, locateImage }: Renderers): Drawing {
    const drawing: Drawing = { markup: new Map(), tokens: new Map(), blockFormulas: new Map() };
    const window = { from: document.offsetAt(new vscode.Position(lines.from, 0)), to: document.offsetAt(document.lineAt(lines.to).range.end) };
    const toRange = ({ from, to }: Span) => new vscode.Range(document.positionAt(from), document.positionAt(to));
    const text = document.getText();
    const settings = vscode.workspace.getConfiguration('editor', document);
    const lineSetting = settings.get<number>('lineHeight', 0);
    // The height of a line in em, by VS Code's own rules: 0 means automatic, and a small number is a multiple of the font size instead of pixels.
    const automatic = process.platform === 'darwin' ? 1.5 : 1.35;
    const lineHeight = lineSetting === 0 ? automatic : lineSetting < 8 ? lineSetting : lineSetting / settings.get<number>('fontSize', 12);
    const measureCell = ({ columns, formulas }: TableCell) => {
        let em = 0;
        for (const { from, to, tex } of formulas) {
            const formula = renderFormula?.(tex, false);
            if (formula) em += formula.width * scaleInlineFormula(formula, 1, lineHeight);
            else columns += to - from;
        }
        return { columns, em };
    };
    const widths = new Map<TableCell[], string>();
    // A cell with a formula is measured in two units, and only the window knows how many columns there are in an em, so the widest cell is left to CSS.
    const measureColumn = (cells: TableCell[]) => {
        let width = widths.get(cells);
        if (!width) {
            const sizes = cells.map(measureCell);
            const widest = Math.max(0, ...sizes.filter(({ em }) => !em).map(({ columns }) => columns));
            width = `max(${[`${widest}ch`, ...sizes.filter(({ em }) => em).map(formatSize)].join(', ')})`;
            widths.set(cells, width);
        }
        return width;
    };

    for (const markup of markups) {
        const { kind, source } = markup;
        if (!isTouching(markup, window)) continue;
        if (source && cursors.some((cursor) => isTouching(cursor, source))) continue;
        const range = toRange(markup);

        if (kind === 'formula') {
            const formula = renderFormula?.(markup.tex!, markup.isDisplayMath!);
            if (!formula) continue;
            addTo(drawing.markup, 'hidden', { range });
            if (markup.isDisplayMath) addTo(drawing.blockFormulas, formatBlockFormula(formula, range, document, lineHeight), { range: findAnchor(range) });
            else {
                const { image, width, height, depth } = formula;
                const scale = scaleInlineFormula(formula, markup.headingLevel ? HEADING_SIZES[`heading${markup.headingLevel}` as HeadingKind] : 1, lineHeight);
                // The margins make the line see a box no taller than a letter, so a tall formula does not push its line down.
                const margin = `${0.8 - (height - depth) * scale}em 0 ${-depth * scale}em`;
                const css = `display: inline-block; width: ${width * scale}em; height: ${height * scale}em; margin: ${margin}; background: currentColor; -webkit-mask: url("${image}") center / 100% 100% no-repeat;`;
                addTo(drawing.markup, 'formula', { range, renderOptions: { before: { contentText: '', ...injectCss(css) } } });
            }
        } else if (kind === 'imageBlock' || kind === 'image') {
            const image = markup.address ? locateImage?.(document, markup.address) : undefined;
            const hoverMessage = image && new vscode.MarkdownString(`![](${image.uri}|width=600)`);
            if (kind === 'image') addTo(drawing.markup, kind, { range, hoverMessage });
            if (kind === 'image' || !image) continue;
            const { room, middle } = measureRoom(range, document, lineHeight);
            const height = room - 0.5;
            const top = middle - height / 2;
            // The margins let the picture reach over the blank lines around it without pushing its own line down.
            const css = `display: inline-block; vertical-align: top; width: ${height * 6}em; height: ${height}em; margin: ${top}em 0 ${lineHeight - height - top}em; background: url("${image.cssAddress}") left center / contain no-repeat;`;
            addTo(drawing.markup, 'hidden', { range });
            addTo(drawing.markup, kind, { range, hoverMessage, renderOptions: { before: { contentText: '', ...injectCss(css) } } });
        } else if (kind === 'tableGap' || kind === 'tableRule') {
            const parts = ['0px'];
            if (markup.gap) {
                const { table: { columns, alignments }, column, left, right } = markup.gap;
                const formatFreeSpace = (cell: TableCell, at: number) => `(${measureColumn(columns[at])} - ${formatSize(measureCell(cell))}) * ${alignments[at] === 'center' ? 0.5 : 1}`;
                parts[0] = left ? '2ch' : '1ch';
                if (left && alignments[column - 1] !== 'right') parts.push(formatFreeSpace(left, column - 1));
                if (alignments[column] !== 'left') parts.push(formatFreeSpace(right, column));
            }
            const width = `calc(${parts.join(' + ')})`;
            const grid = markup.table ? formatGrid(markup.table.columns.map(measureColumn), width, markup.rowLine!) : '';
            if (markup.gap) addTo(drawing.markup, 'hidden', { range });
            addTo(drawing.markup, kind, { range, renderOptions: { before: { contentText: '', ...injectCss(`display: inline-block; width: ${width}; ${grid}`) } } });
        } else if (kind === 'codeLanguage') {
            const lift = markup.isRaised ? 'position: relative; top: -0.2em;' : '';
            addTo(drawing.markup, kind, { range, renderOptions: { before: { contentText: markup.code!.language, ...injectCss(`color: var(--vscode-editor-foreground); opacity: 0.8; ${lift}`) } } });
        } else if (kind.startsWith('heading')) {
            // VS Code wraps a line as if all of it had the normal size, so a long heading gets the largest size at which it takes no more than 100 columns.
            const kinds = Object.keys(HEADING_SIZES) as HeadingKind[];
            const fitting = kinds.slice(kinds.indexOf(kind as HeadingKind)).find((candidate) => HEADING_SIZES[candidate] * (markup.to - markup.from) <= 100);
            addTo(drawing.markup, fitting ?? 'heading6', { range });
        } else {
            addTo(drawing.markup, kind, { range });
        }

        if (kind === 'codeBlock' && markup.code && highlight) {
            for (const { from, to, ...style } of locateTokens(text, markup.code, highlight)) {
                if (isTouching({ from, to }, window)) addTo(drawing.tokens, JSON.stringify(style satisfies TokenStyle), { range: toRange({ from, to }) });
            }
        }
    }
    return drawing;
}

function isTouching(a: Span, b: Span): boolean {
    return a.from <= b.to && a.to >= b.from;
}

function addTo<Key>(map: Map<Key, vscode.DecorationOptions[]>, key: Key, option: vscode.DecorationOptions): void {
    const options = map.get(key);
    if (options) options.push(option);
    else map.set(key, [option]);
}

// A formula may reach a little into the space between two lines, but not into their text.
function scaleInlineFormula({ height }: Formula, textSize: number, lineHeight: number): number {
    return Math.min(FORMULA_SCALE * textSize, (lineHeight * 1.15) / height);
}

function formatSize({ columns, em }: { columns: number; em: number }): string {
    return em ? `(${columns}ch + ${em}em)` : `${columns}ch`;
}

// The lines of a table, drawn behind one of its rows. They belong to the space in front of the first cell, whose box reaches under the rest of the row without pushing it aside.
function formatGrid(columnWidths: string[], gapWidth: string, rowLine: NonNullable<Markup['rowLine']>): string {
    const widths = columnWidths.map((width) => `${width} + 2ch`);
    const total = `${widths.join(' + ')} + 1px`;
    const color = 'color-mix(in srgb, var(--vscode-editor-foreground) 30%, transparent)';
    const line = `linear-gradient(${color}, ${color})`;
    const backgrounds = [
        `${line} ${rowLine} / 100% 1px no-repeat`,
        ...[...widths, ''].map((_width, i) => `${line} calc(${['0px', ...widths.slice(0, i)].join(' + ')}) 0 / 1px 100% no-repeat`),
    ];
    return `height: 1lh; vertical-align: top; padding-right: calc(${total} - ${gapWidth}); margin-right: calc(${gapWidth} - (${total})); pointer-events: none; background: ${backgrounds.join(', ')};`;
}

// A formula on its own line is drawn as the background of one character, stretched to the width of the editor. Only a background can be centered, because the text of a line is as wide as its content.
function formatBlockFormula({ image, width, height }: Formula, range: vscode.Range, document: vscode.TextDocument, lineHeight: number): string {
    const { room, middle } = measureRoom(range, document, lineHeight);
    const scale = Math.min(FORMULA_SCALE, room / height);
    return [
        'left: 0 !important; width: 100% !important',
        `top: ${middle - (height * scale) / 2}em; height: ${height * scale}em !important`,
        'background-color: var(--vscode-editor-foreground)',
        `-webkit-mask: url("${image}") center / min(100%, ${width * scale}em) auto no-repeat`,
    ].join('; ');
}

// How tall something on lines of its own can be, with the blank lines around it, and where its middle is below the top of its anchor. Both are in em.
function measureRoom({ start, end }: vscode.Range, document: vscode.TextDocument, lineHeight: number): { room: number; middle: number } {
    const readLine = (line: number) => (line >= 0 && line < document.lineCount ? document.lineAt(line).text.trim() : undefined);
    // A blank line between two pictures or formulas is shared by both.
    const countFree = (blank: number, beyond: number) => (readLine(blank) !== '' ? 0 : /^[\s>]*(?:(?:[-*+]|\d+[.)])\s+)?(?:!\[|\$\$)|\$\$$/.test(readLine(beyond) ?? '') ? 0.5 : 1);
    const free = Math.min(countFree(start.line - 1, start.line - 2), countFree(end.line + 1, end.line + 2));
    return { room: (end.line - start.line + 1 + 2 * free) * lineHeight, middle: ((start.line + end.line) / 2 - findAnchor({ start, end }).start.line + 0.5) * lineHeight };
}

// VS Code draws only the lines in view. With the middle line as the anchor, a formula disappears when it is halfway out of view and not as soon as its first line is.
function findAnchor({ start, end }: Pick<vscode.Range, 'start' | 'end'>): vscode.Range {
    const line = Math.floor((start.line + end.line) / 2);
    return new vscode.Range(line, 0, line, 1);
}

function* locateTokens(text: string, { language, pieces }: CodeBlock, highlight: NonNullable<Renderers['highlight']>): Generator<CodeToken> {
    const code = pieces.map(({ from, to }) => text.slice(from, to)).join('');
    let index = 0;
    let pieceStart = 0;
    for (const token of highlight(code, language)) {
        while (token.from >= pieceStart + pieces[index].to - pieces[index].from) {
            pieceStart += pieces[index].to - pieces[index].from;
            index++;
        }
        const shift = pieces[index].from - pieceStart;
        yield { ...token, from: token.from + shift, to: token.to + shift };
    }
}
