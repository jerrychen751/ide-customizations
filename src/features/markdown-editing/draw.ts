import * as vscode from 'vscode';
import type { Formula } from './formula.ts';
import type { CodeToken } from './highlighter.ts';
import type { LocatedImage } from './images.ts';
import type { CodeBlock, HeadingKind, Markup, MarkupKind, Span } from './markup.ts';
import { HEADING_SIZES, injectCss } from './styles.ts';
import type { EditorMetrics, TableRenderer } from './table.ts';

export interface TokenStyle {
    color: string;
    isItalic: boolean;
    isBold: boolean;
}

// What one editor should show. The keys are markup kinds, token styles as JSON, and the CSS of what is as wide as the editor: formulas on their own line and rows of tables.
export interface Drawing {
    markup: Map<MarkupKind, vscode.DecorationOptions[]>;
    tokens: Map<string, vscode.DecorationOptions[]>;
    backgrounds: Map<string, vscode.DecorationOptions[]>;
}

export interface Renderers {
    renderFormula?: (tex: string, isDisplayMath: boolean) => Formula | undefined;
    highlight?: (code: string, language: string) => CodeToken[];
    renderTable?: TableRenderer;
    // Finds nothing until it is known that the image is there.
    locateImage?: (document: vscode.TextDocument, address: string) => LocatedImage | undefined;
}

// The TeX fonts have smaller letters than the fonts people use for code.
const FORMULA_SCALE = 1.2;

export function drawMarkup(document: vscode.TextDocument, markups: Markup[], cursors: Span[], lines: Span, { renderFormula, highlight, renderTable, locateImage }: Renderers): Drawing {
    const drawing: Drawing = { markup: new Map(), tokens: new Map(), backgrounds: new Map() };
    const window = { from: document.offsetAt(new vscode.Position(lines.from, 0)), to: document.offsetAt(document.lineAt(lines.to).range.end) };
    const toRange = ({ from, to }: Span) => new vscode.Range(document.positionAt(from), document.positionAt(to));
    const text = document.getText();
    const settings = vscode.workspace.getConfiguration('editor', document);
    const lineSetting = settings.get<number>('lineHeight', 0);
    // The height of a line in em, by VS Code's own rules: 0 means automatic, and a small number is a multiple of the font size instead of pixels.
    const automatic = process.platform === 'darwin' ? 1.5 : 1.35;
    const fontSize = settings.get<number>('fontSize', 12);
    const lineHeight = lineSetting === 0 ? automatic : lineSetting < 8 ? lineSetting : lineSetting / fontSize;
    const wordWrapColumn = settings.get<number>('wordWrapColumn', 80);
    const metrics: EditorMetrics = {
        fontFamily: settings.get<string>('fontFamily', 'monospace'),
        fontSize,
        lineHeight: Math.round(lineHeight * fontSize),
        tabSize: settings.get<number>('tabSize', 4),
        // VS Code leaves two pixels free beside the scroll bar.
        rightMargin: settings.get<number>('scrollbar.verticalScrollbarSize', 14) + 2,
        findWrapColumn: (columns) => ({ off: Infinity, wordWrapColumn, bounded: Math.min(columns, wordWrapColumn) })[settings.get<string>('wordWrap', 'on')] ?? columns,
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
            if (markup.isDisplayMath) addTo(drawing.backgrounds, formatBlockFormula(formula, range, document, lineHeight), { range: findAnchor(range) });
            else {
                // A formula may reach a little into the space between two lines, but not into their text.
                const { css } = formatInlineFormula(formula, markup.headingLevel ? HEADING_SIZES[`heading${markup.headingLevel}` as HeadingKind] : 1, lineHeight * 1.15);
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
        } else if (kind === 'tableRow') {
            const { table } = markup;
            const row = renderTable?.(text, table!, metrics, renderFormula)[table!.rows.findIndex(({ from }) => from === markup.from)];
            if (!row) continue;
            addTo(drawing.markup, 'hidden', { range });
            addTo(drawing.backgrounds, row.fromTop, { range: toRange({ from: markup.from, to: markup.from + 1 }) });
            addTo(drawing.backgrounds, row.fromBottom, { range: toRange({ from: markup.to - 1, to: markup.to }) });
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

export function formatInlineFormula({ image, width, height, depth }: Formula, textSize: number, maxHeight: number): { css: string; width: number; depth: number } {
    const scale = Math.min(FORMULA_SCALE * textSize, maxHeight / height);
    // The margins make the line see a box no taller than a letter, so a tall formula does not push its line down.
    const margin = `${0.8 - (height - depth) * scale}em 0 ${-depth * scale}em`;
    return { css: `display: inline-block; width: ${width * scale}em; height: ${height * scale}em; margin: ${margin}; background: currentColor; -webkit-mask: url("${image}") center / 100% 100% no-repeat;`, width: width * scale, depth: depth * scale };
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
