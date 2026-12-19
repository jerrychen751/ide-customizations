import * as vscode from 'vscode';
import type { Formula, FormulaRenderer } from './formula.ts';
import type { CodeToken } from './highlighter.ts';
import type { LocatedImage } from './images.ts';
import { type CodeBlock, type HeadingKind, listTables, type Markup, type MarkupKind, type Span, type Table } from './markup.ts';
import { HEADING_SIZES, injectCss, MUTED } from './styles.ts';
import { countColumns, countSourceLines, createSourceBreaker, measureCharacter } from './table-layout.ts';
import { type ColumnWidths, type DrawnRow, type DrawnTable, type EditorMetrics, PART_SIZE, type Selection, styleRowPicture, type TableRenderer } from './table.ts';

export interface TokenStyle {
    color: string;
    isItalic: boolean;
    isBold: boolean;
}

// What one editor should show. The keys are markup kinds, token styles as JSON, and the CSS of a formula on its own line, which is as wide as the editor. What belongs to a table has the table, or the table and a row, as its key, which stays while the CSS changes with every keystroke.
export interface Drawing {
    markup: Map<MarkupKind, vscode.DecorationOptions[]>;
    // The stretches of hidden symbols outside of tables.
    hidden: Span[];
    // Text whose size depends on what it is, by its CSS.
    sized: Map<string, vscode.DecorationOptions[]>;
    tokens: Map<string, vscode.DecorationOptions[]>;
    // Each with the CSS of the backgrounds that it stands in for, which draw the same from other lines.
    backgrounds: Map<string, { range: vscode.Range; preferred: string[] }>;
    tableSources: Map<string, { css: string; ranges: vscode.DecorationOptions[] }>;
    rowSources: Map<string, Pick<DrawnRow, 'places' | 'lineStyle'> & { range: vscode.Range }>;
    // What is over the first and the last line of a row. The CSS stays the same.
    rowPictures: Map<string, { css: string; range: vscode.Range }>;
    carets: Map<string, { css: string; range: vscode.Range }>;
    // The rules for the pictures that the rows of a table share, by the table and the place of the picture in it.
    parts: Map<string, string>;
    // The columns of each table, by its number and its header.
    columns: { number: number; header: string; widths: ColumnWidths[] }[];
    // The rows that no selection touches, with the text of their lines.
    rowsAtRest: Map<string, { text: string; drawn: DrawnRow }>;
    targets: Map<string, vscode.DecorationOptions[]>;
    rowTargets: { starts: vscode.DecorationOptions[]; ends: vscode.DecorationOptions[] };
    // The rules for the lines of the editor, for a drag over them and for the formulas in them.
    lineRules: string[];
}

export interface Renderers {
    findFormulaRenderer?: (formulas: string[]) => FormulaRenderer;
    highlight?: (code: string, language: string) => CodeToken[];
    renderTable?: TableRenderer;
    // Finds nothing until it is known that the image is there.
    locateImage?: (document: vscode.TextDocument, address: string) => LocatedImage | undefined;
}

// The TeX fonts have smaller letters than the fonts people use for code.
const FORMULA_SCALE = 1.2;
// The widest editor that the drawing follows.
const MAX_COLUMNS = 500;

// The lines are the ones to draw. Click targets are many, so only the tables on the lines near the ones in view get them. The symbols show around the settled selections, which lag behind the selections while the mouse moves the cursor. The tables to show as source are the ones that the user asked to see as they are written. While the user types, some of the last drawing stays, and the lines in view are drawn anew.
export function drawMarkup(document: vscode.TextDocument, markups: Markup[], selections: Selection[], settled: Selection[], lines: Span, targetLines: Span, { findFormulaRenderer, highlight, renderTable, locateImage }: Renderers, sourceTables: Table[], columnsBefore: Drawing['columns'], typing?: { view: Span } & Pick<Drawing, 'parts' | 'rowsAtRest'>): Drawing {
    const drawing: Drawing = { markup: new Map(), hidden: [], sized: new Map(), tokens: new Map(), backgrounds: new Map(), tableSources: new Map(), rowSources: new Map(), rowPictures: new Map(), carets: new Map(), parts: new Map(), columns: [], rowsAtRest: new Map(), targets: new Map(), rowTargets: { starts: [], ends: [] }, lineRules: [] };
    const toSpan = ({ from, to }: Span) => ({ from: document.offsetAt(new vscode.Position(from, 0)), to: document.offsetAt(document.lineAt(to).range.end) });
    const window = toSpan(lines);
    const targetWindow = toSpan(targetLines);
    const view = typing && toSpan(typing.view);
    const toRange = ({ from, to }: Span) => new vscode.Range(document.positionAt(from), document.positionAt(to));
    const cursors = settled.map(({ anchor, active }) => growToSymbols({ from: Math.min(anchor, active), to: Math.max(anchor, active) }, markups));
    const tables = listTables(markups);
    const drawnTables = new Map<Table, DrawnTable>();
    const formulas = findFormulaRenderer?.(markups.flatMap(({ tex }) => tex ?? []));
    const text = document.getText();
    const settings = vscode.workspace.getConfiguration('editor', document);
    const lineSetting = settings.get<number>('lineHeight', 0);
    // The height of a line in em, by VS Code's own rules: 0 means automatic, a small number is a multiple of the font size instead of pixels, and the height is in whole pixels.
    const automatic = process.platform === 'darwin' ? 1.5 : 1.35;
    const fontSize = settings.get<number>('fontSize', 12);
    const lineHeight = Math.round(lineSetting === 0 ? automatic * fontSize : lineSetting < 8 ? lineSetting * fontSize : lineSetting) / fontSize;
    const wordWrapColumn = settings.get<number>('wordWrapColumn', 80);
    const wordWrap = settings.get<string>('wordWrap', 'on');
    const metrics: EditorMetrics = {
        fontFamily: settings.get<string>('fontFamily', 'monospace'),
        fontSize,
        lineHeight: lineHeight * fontSize,
        tabSize: settings.get<number>('tabSize', 4),
        // VS Code leaves two pixels free beside the scroll bar.
        rightMargin: settings.get<number>('scrollbar.verticalScrollbarSize', 14) + 2,
        findWrapColumn: (columns) => ({ off: Infinity, wordWrapColumn, bounded: Math.min(columns, wordWrapColumn) })[wordWrap] ?? columns,
        // VS Code draws a cursor of no width as two pixels.
        cursorWidth: settings.get<number>('cursorWidth', 0) || 2,
        cursorBlinking: settings.get<string>('cursorBlinking', 'blink'),
    };

    const hidden: Span[] = [];
    // The formulas in the text, by where they start, with their width in columns. The first character of each takes clicks.
    const formulaWidths = new Map<number, number>();
    const inlineFormulas: { markup: Markup; css: string }[] = [];
    const headings: Markup[] = [];
    // How often each picture was drawn over whole lines so far.
    const copies = new Map<string, number>();
    // Draws something over whole lines, centered on them, and over the blank lines around them where there are any. VS Code draws only the lines in view, so several lines can each draw it, and of those in view the first one in this list does. The anchor is a place and not a character, because VS Code draws no background whose end it cannot measure, and the second character of a hidden line is such an end.
    const drawOverLines = ({ start, end }: vscode.Range, style: string, isInText: boolean, place: (middle: number, room: number) => string) => {
        const free = measureFree(start.line, end.line, document);
        const counts = Array.from({ length: end.line - start.line + 1 }, (_line, i) => countSourceLines(document.lineAt(start.line + i).text, 1, MAX_COLUMNS, metrics.tabSize));
        const widest = Math.max(...counts.map((line) => line.indexOf(1) + 1 || MAX_COLUMNS));
        const [middle, first, last] = [Math.floor((start.line + end.line) / 2), start.line - (free > 0 ? 1 : 0), end.line + (free > 0 ? 1 : 0)];
        const anchors = [middle, first, last];
        for (let line = first + 8; line < last; line += 8) anchors.push(line);
        const copy = copies.get(style) ?? 0;
        copies.set(style, copy + 1);
        const preferred: string[] = [];
        for (const line of new Set(anchors)) {
            // The line of a picture in the text only says that the picture is in view.
            const css = `--copy: ${copy}; ${style} ${isInText && line === middle ? 'display: none;' : writeByWidth(widest, metrics.rightMargin, (columns) => {
                const rows = counts.map((line) => line[metrics.findWrapColumn(columns) - 1] ?? 1);
                const above = line < start.line ? -1 : rows.slice(0, line - start.line).reduce((sum, count) => sum + count, 0);
                const total = isInText ? 1 : rows.reduce((sum, count) => sum + count, 0);
                return place((total / 2 - above) * lineHeight, (total + 2 * free) * lineHeight);
            })}`;
            drawing.backgrounds.set(css, { range: new vscode.Range(line, 0, line, 0), preferred: [...preferred] });
            preferred.push(css);
        }
    };
    // A picture stands behind the first character of the hidden source that it is drawn for. VS Code measures the place in front of that source at the character, which is then at the left of the picture.
    const toPictureRange = ({ from, to }: Span) => toRange({ from: from + 1, to });

    for (const [i, markup] of markups.entries()) {
        const { kind, source } = markup;
        if (!isTouching(markup, window)) continue;
        if (source && cursors.some((cursor) => isTouching(cursor, source))) continue;
        const range = toRange(markup);

        if (kind === 'formula') {
            const formula = formulas?.render(markup.tex!, markup.isDisplayMath!);
            if (!formula) continue;
            hidden.push(markup);
            if (markup.isDisplayMath) {
                addTo(drawing.markup, 'formulaLine', { range });
                // Only a background can be centered, because the text of a line is as wide as its content. Where lines do not wrap, the background is as wide as the longest line, and the formula is at its left.
                const isCentered = wordWrap !== 'off';
                const left = isCentered ? 0 : countColumns(document.lineAt(range.start.line).text.slice(0, range.start.character), metrics.tabSize);
                const style = `left: ${left}ch !important; width: 100% !important; background-color: var(--vscode-editor-foreground); -webkit-mask: url("${formula.image}") ${isCentered ? 'center' : 'left center'} / 100% auto no-repeat;`;
                drawOverLines(range, style, false, (middle, room) => {
                    const scale = Math.min(FORMULA_SCALE, room / formula.height);
                    return `top: ${middle - (formula.height * scale) / 2}em; height: ${formula.height * scale}em !important; -webkit-mask-size: min(100%, ${formula.width * scale}em) auto;`;
                });
            } else {
                // A formula may reach a little into the space between two lines, but not into their text. In a heading it can be as tall as the letters there. All of this is in em of the text around the formula, whose baseline is about 0.35 em below the middle of the line.
                const line = lineHeight / (markup.headingLevel ? HEADING_SIZES[`heading${markup.headingLevel}` as HeadingKind] : 1);
                const { css, width, height, depth } = formatInlineFormula(formula, Math.max(line * 1.15, 1));
                const below = Math.max(line * 0.6 - 0.35, 0.25);
                const shift = depth > below ? below - depth : Math.max(0, height - depth - Math.max(line * 0.55 + 0.35, 1.1));
                inlineFormulas.push({ markup, css: `${css} position: relative; top: ${shift}em;` });
                // A letter of the fonts that people use for code is about 0.6 em wide.
                formulaWidths.set(markup.from, width / 0.6);
                // The first character of the source lies over the left half of the picture and is as wide as all of it, so a click there is in front of the formula. It starts a pixel further to the left, because a click on the first pixel of a box does not hit its text.
                const half = Math.round(width * 4) / 8;
                addTo(drawing.sized, `display: inline-block; position: relative; z-index: 2 !important; width: ${half}em; height: 1lh; margin-right: -${half}em; overflow: hidden; vertical-align: top; letter-spacing: ${half * 2}em !important; text-indent: -1px; opacity: 0;`, { range: toRange({ from: markup.from, to: markup.from + 1 }) });
            }
        } else if (kind === 'imageBlock' || kind === 'image') {
            const image = markup.address ? locateImage?.(document, markup.address) : undefined;
            const hoverMessage = image && new vscode.MarkdownString(`![](${image.uri}|width=600)`);
            if (kind === 'image' || image) addTo(drawing.markup, kind, { range, hoverMessage });
            if (kind === 'image') addTo(drawing.markup, kind, { range: toPictureRange(markup), renderOptions: { before: { contentText: '▣ ', color: MUTED } } });
            if (kind === 'image' || !image) continue;
            const { width = Infinity, height: ownHeight = Infinity } = image.size ?? {};
            const measureHeight = (room: number) => Math.min(room - 0.5, ownHeight / fontSize);
            const height = measureHeight((1 + 2 * measureFree(range.start.line, range.end.line, document)) * lineHeight);
            const top = (lineHeight - height) / 2;
            const background = `background: url("${image.cssAddress}") left center / contain no-repeat;`;
            // The margins let the picture reach over the blank lines around it without pushing its own line down.
            const css = `display: inline-block; vertical-align: top; width: ${height * Math.min(6, image.size ? width / ownHeight : 6)}em; height: ${height}em; margin: ${top}em 0; ${background}`;
            hidden.push(markup);
            addTo(drawing.markup, kind, { range: toPictureRange(markup), renderOptions: { before: { contentText: '', ...injectCss(css) } } });
            const left = countColumns(document.lineAt(range.start.line).text.slice(0, range.start.character), metrics.tabSize);
            drawOverLines(range, `left: ${left}ch !important; width: 100% !important; ${background}`, true, (middle, room) => `top: ${middle - measureHeight(room) / 2}em; height: ${measureHeight(room)}em !important;`);
        } else if (kind === 'tableRow') {
            const table = markup.table!;
            if (sourceTables.includes(table)) continue;
            // Two tables with the same text are drawn the same way, and the number keeps their click targets apart.
            const number = tables.indexOf(table);
            let drawnTable = drawnTables.get(table);
            if (!drawnTable) {
                // The letters of a large heading reach this far into the line below, in pixels: they end about 0.56 em below the middle of their line.
                const heading = markups.find(({ kind, to }) => kind.startsWith('heading') && to === text.lastIndexOf('\n', table.from - 1));
                const overhang = heading ? Math.max(0, Math.ceil((0.56 * HEADING_SIZES[heading.kind as HeadingKind] - lineHeight / 2) * fontSize)) : 0;
                const [header] = table.rows[0].lines;
                const before = columnsBefore.find((other) => other.number === number && other.header === header) ?? columnsBefore.find((other) => other.header === header) ?? columnsBefore.find((other) => other.number === number);
                drawnTable = renderTable?.(text, table, number, metrics, selections, cursors, overhang, formulas, before?.widths);
                if (!drawnTable) continue;
                drawnTables.set(table, drawnTable);
                drawing.columns.push({ number, header, widths: drawnTable.columns });
            }
            const index = table.rows.findIndex(({ from }) => from === markup.from);
            const key = `${number} ${index}`;
            const tableSource = drawing.tableSources.get(`${number}`) ?? { css: drawnTable.source, ranges: [] };
            tableSource.ranges.push({ range });
            drawing.tableSources.set(`${number}`, tableSource);
            const [firstCharacter, lastCharacter] = [toRange({ from: markup.from, to: markup.from + 1 }), toRange({ from: markup.to - 1, to: markup.to })];
            drawing.rowPictures.set(`${key} top`, { css: styleRowPicture(number, index, 'top', metrics.lineHeight), range: firstCharacter });
            drawing.rowPictures.set(`${key} bottom`, { css: styleRowPicture(number, index, 'bottom', metrics.lineHeight), range: lastCharacter });

            // A letter typed in one row changes the pictures and the click targets of most rows at some width of the editor. So while the user types, a picture out of view stays as it is, and a row at rest keeps the targets that it was drawn with, because VS Code builds every line anew whose targets move. A click finds them where the row was until the drawing after the typing.
            const part = Math.floor(index / PART_SIZE);
            const partKey = `${number} ${part}`;
            if (!drawing.parts.has(partKey)) {
                const rows = table.rows.slice(part * PART_SIZE, (part + 1) * PART_SIZE);
                const isInView = !view || isTouching({ from: rows[0].from, to: rows.at(-1)!.to }, view);
                drawing.parts.set(partKey, (isInView ? undefined : typing!.parts.get(partKey)) ?? drawnTable.drawPart(part));
            }
            const lineFrom = text.lastIndexOf('\n', markup.from - 1) + 1;
            const rowText = text.slice(lineFrom, markup.to);
            const isAtRest = ![...cursors, ...selections.map(({ anchor, active }) => ({ from: Math.min(anchor, active), to: Math.max(anchor, active) }))].some((selection) => isTouching(selection, { from: lineFrom, to: markup.to }));
            const hasTargets = isTouching(markup, targetWindow);
            const before = isAtRest ? typing?.rowsAtRest.get(key) : undefined;
            const row = !hasTargets && isAtRest ? undefined : before?.text === rowText ? before.drawn : drawnTable.drawRow(index);
            drawing.rowSources.set(key, { places: hasTargets ? row!.places : '', lineStyle: hasTargets ? row!.lineStyle : '', range });
            if (row?.carets) {
                drawing.carets.set(`${key} carets top`, { css: row.carets.fromTop, range: firstCharacter });
                drawing.carets.set(`${key} carets bottom`, { css: row.carets.fromBottom, range: lastCharacter });
                if (row.carets.drag) drawing.lineRules.push(row.carets.drag);
            }
            if (!hasTargets) continue;
            if (isAtRest) drawing.rowsAtRest.set(key, { text: rowText, drawn: row! });
            for (const { from, to, key: kind } of row!.targets) addTo(drawing.targets, kind, { range: toRange({ from: markup.from + from, to: markup.from + to }) });
            // One character inside the row, where an element without text gets the CSS of the row: at the very ends it does not.
            drawing.rowTargets.starts.push({ range: toRange({ from: markup.from + 1, to: markup.from + 1 }) });
            drawing.rowTargets.ends.push({ range: toRange({ from: markup.to - 1, to: markup.to - 1 }) });
        } else if (kind === 'codeLanguage') {
            const lift = markup.isRaised ? 'position: relative; top: -0.2em;' : '';
            addTo(drawing.markup, kind, { range: toPictureRange(markup), renderOptions: { before: { contentText: markup.code!.language, ...injectCss(`color: var(--vscode-editor-foreground); opacity: 0.8; ${lift}`) } } });
        } else if (kind.startsWith('heading')) {
            headings.push(markup);
        } else if (kind === 'hidden') {
            hidden.push(markup);
        } else if (kind === 'inlineCode' && !cursors.some((cursor) => isTouching(cursor, markup))) {
            // Where another symbol touches the hidden ones of the code, VS Code can measure only the letters.
            const marks = /^`+/.exec(text.slice(markup.from, markup.to))![0].length;
            addTo(drawing.markup, kind, { range: toRange({ from: markup.from + marks, to: markup.to - marks }) });
        } else if (kind === 'quoteLine') {
            addTo(drawing.markup, kind, { range });
            addTo(drawing.markup, 'quoteStart', { range: toRange({ from: markup.from, to: markup.from + 1 }) });
        } else if (kind === 'bullet' || kind === 'openTask' || kind === 'doneTask') {
            addTo(drawing.markup, kind, { range: toPictureRange(markup) });
        } else {
            addTo(drawing.markup, kind, { range });
        }

        if (kind === 'codeBlock' && markup.code && highlight) {
            for (const { from, to, ...style } of locateTokens(text, markup.code, highlight)) {
                if (isTouching({ from, to }, window)) addTo(drawing.tokens, JSON.stringify(style satisfies TokenStyle), { range: toRange({ from, to }) });
            }
        }
    }

    // Hidden symbols that touch are hidden as one, so that a click lands in front of them or behind them, and not between two of them. Each line of a long stretch is one of its own, because VS Code can only draw a background from a place that it can measure, and a formula is drawn at the start of a line.
    hidden.sort((a, b) => a.from - b.from);
    const measureDrawn = (from: number, to: number, isGap: (span: Span) => boolean = () => true) => measureDrawnLines(text, document, { from, to }, hidden.filter(isGap).map((span) => ({ ...span, width: formulaWidths.get(span.from) ?? 0 })), metrics);
    for (const markup of headings) {
        const { kind, from } = markup;
        // The line under a heading, as in another way to write one, is not a part of its text.
        const to = /^#{1,6}\s/.test(text.slice(from, from + 7)) ? markup.to : text.lastIndexOf('\n', markup.to - 1);
        // The symbols that take little room count whether they show or not, so the size stays the same when the cursor comes.
        const drawn = measureDrawn(from, to, (span) => formulaWidths.has(span.from) || text[span.from] === ']');
        const indent = drawn.measure(drawn.from, from);
        const sizes = Object.values(HEADING_SIZES).filter((size) => size <= HEADING_SIZES[kind as HeadingKind]);
        const pickSize = (columns: number) => {
            const starts = drawn.findStarts(columns);
            const rows = starts.map((start, i) => drawn.measure(Math.max(start, from), Math.min(starts[i + 1] ?? to, to))).filter((row) => row > 0);
            // The letters of one row must not run into those of the next one. Steps of four columns keep the size the same for most letters that the user types.
            return sizes.find((size) => (rows.length === 1 || size <= lineHeight / 1.2) && indent + size * Math.ceil(Math.max(...rows) / 4) * 4 <= columns) ?? 1;
        };
        // VS Code wraps a line as if all of it had the normal size, so a heading gets the largest size that fits into the width of the editor, where a line wraps at all.
        const widest = Math.max(drawn.widest, Math.ceil(indent + sizes[0] * (drawn.measure(from, to) + 4)));
        // The large letters reach into the line below, and stay in front of a table that is drawn there.
        addTo(drawing.sized, `font-weight: bold; position: relative; z-index: 1; ${wordWrap === 'off' ? `font-size: ${pickSize(Infinity)}em;` : `.view-lines:has(&) { container-type: inline-size; } ${writeByWidth(widest, metrics.rightMargin, (columns) => `font-size: ${pickSize(columns)}em;`)}`}`, { range: toRange(markup) });
    }
    for (const { markup, css } of inlineFormulas) {
        const { from, to } = markup;
        const drawn = measureDrawn(from, to);
        const width = formulaWidths.get(from)!;
        // VS Code can wrap a line in the middle of the source. The formula is then at the end of the source, on the next line, or at the start where only the text there leaves room for it.
        const isAtEnd = (columns: number) => {
            const starts = drawn.findStarts(columns);
            const endRow = starts.filter((start) => start < to).at(-1)!;
            if (endRow <= from + 1) return false;
            const roomAtStart = columns - drawn.measure(starts.filter((start) => start <= from + 1).at(-1)!, from);
            const roomAtEnd = columns - drawn.measure(endRow, starts.find((start) => start >= to) ?? drawn.to);
            return roomAtEnd >= width || roomAtEnd > roomAtStart;
        };
        const writeLimits = (writeFor: (isAtEnd: boolean) => string) => (wordWrap === 'off' ? writeFor(false) : writeByWidth(drawn.widest, metrics.rightMargin, (columns) => writeFor(isAtEnd(columns))));
        const atStart = writeLimits((isAtEnd) => (isAtEnd ? 'display: none !important;' : ''));
        // Behind a picture at the start, a box over its right half takes the clicks that mean the place behind the formula.
        const target = `position: absolute; z-index: 2; top: 0; width: ${width * 0.3}em; height: 1lh; margin: 0 0 0 ${width * -0.3}em; background: none; -webkit-mask: none;`;
        const atEnd = writeLimits((isAtEnd) => (isAtEnd ? '' : target));
        addTo(drawing.markup, 'formula', { range: toPictureRange(markup), renderOptions: { before: { contentText: '', ...injectCss(`${css} ${atStart}`) }, after: { contentText: '', ...injectCss(`${atEnd === target ? '' : css} ${atEnd}`) } } });
    }
    // VS Code wraps a line by the width of its source, and many formulas are drawn wider than that. The formulas in such a line get smaller together until it fits.
    if (inlineFormulas.length > 0 && wordWrap !== 'off') {
        drawing.lineRules.push(`
            .view-lines:has(<formula>):not(&) { container-type: inline-size; }
            .view-line > span:has(> <formula>):not(&) { display: inline-flex; align-items: baseline; height: 1lh; max-width: calc(100% - ${metrics.rightMargin}px); }
            .view-line > span:has(> <formula>) > :not(&) { flex: none; }
            .view-line > span > <formula>:not(&) { flex: 0 1 auto; min-width: 0; }`);
    }
    for (let i = 0; i < hidden.length; i++) {
        let { from, to } = hidden[i];
        while (i + 1 < hidden.length && hidden[i + 1].from <= to) to = Math.max(to, hidden[++i].to);
        for (const [number, whole] of text.slice(from, to).split('\n').entries()) {
            const next = from + whole.length + 1;
            // With the first half of a Windows line ending hidden as well, a click to the right of the line would not find its end.
            const end = from + whole.replace(/\r$/, '').length;
            // The indentation of a line stays, and so do the symbols of a quote in front of it.
            if (number > 0) from += /^[ \t>]*/.exec(whole)![0].length;
            const line = text.slice(from, end);
            if (line.length === 1 && !formulaWidths.has(from)) addTo(drawing.markup, 'hidden', { range: toRange({ from, to: end }) });
            else if (line.length > 1) {
                drawing.hidden.push({ from, to: end });
                if (!formulaWidths.has(from)) addTo(drawing.markup, 'hiddenStart', { range: toRange({ from, to: from + 1 }) });
                addTo(drawing.markup, 'hiddenRest', { range: toRange({ from: from + 1, to: end }) });
            }
            from = next;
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

// A cursor next to one of several symbols that touch, such as the stars of ***both***, is next to all of them.
export function growToSymbols({ from, to }: Span, markups: Markup[]): Span {
    const symbol = markups.find((markup) => markup.kind === 'hidden' && isTouching(markup, { from, to }) && (markup.from < from || markup.to > to));
    return symbol ? growToSymbols({ from: Math.min(from, symbol.from), to: Math.max(to, symbol.to) }, markups) : { from, to };
}

export function formatInlineFormula({ image, width, height, depth }: Formula, maxHeight: number): { css: string; width: number; height: number; depth: number } {
    const scale = Math.min(FORMULA_SCALE, maxHeight / height);
    // The margins make the line see a box no taller than a letter, so a tall formula does not push its line down.
    const margin = `${0.8 - (height - depth) * scale}em 0 ${-depth * scale}em`;
    return { css: `display: inline-block; width: ${width * scale}em; height: ${height * scale}em; max-width: 100%; margin: ${margin}; background: currentColor; -webkit-mask: url("${image}") center / contain no-repeat;`, width: width * scale, height: height * scale, depth: depth * scale };
}

// How much of each blank line around something on lines of its own it can take, as a part of the line.
function measureFree(first: number, last: number, document: vscode.TextDocument): number {
    const readLine = (number: number) => (number >= 0 && number < document.lineCount ? document.lineAt(number).text.trim() : undefined);
    // The lines between the paragraphs of a quote have a > and nothing else.
    const isQuoted = readLine(first)!.startsWith('>');
    const [above, below] = [[first - 1, first - 2], [last + 1, last + 2]].map(([blank, beyond]) => {
        const neighbor = readLine(beyond) ?? '';
        if (!(isQuoted ? /^[\s>]*$/ : /^$/).test(readLine(blank) ?? 'none')) return 0;
        // A blank line between two pictures or formulas is shared by both, and a block of code can reach a little into the one above it.
        return /^[\s>]*(?:(?:[-*+]|\d+[.)])\s+)?(?:!\[|\$\$)|\$\$$/.test(neighbor) ? 0.5 : /^[\s>]*(?:```|~~~)/.test(neighbor) ? 0.75 : 1;
    });
    return Math.min(above, below);
}

// Measures the lines around some text as they are drawn: the places that VS Code starts a row with, in an editor of so many columns, and the columns that the text between two places takes where each gap is drawn with a width of its own.
function measureDrawnLines(text: string, document: vscode.TextDocument, span: Span, gaps: (Span & { width: number })[], { tabSize, findWrapColumn }: EditorMetrics) {
    const from = text.lastIndexOf('\n', span.from - 1) + 1;
    const to = document.offsetAt(document.lineAt(document.positionAt(span.to).line).range.end);
    const inside = gaps.filter((gap) => gap.from >= from && gap.to <= to);
    let offset = from;
    const lines = text.slice(from, to).split('\n').map((line) => {
        const breaker = { offset, columns: countColumns(line, tabSize), breakSource: createSourceBreaker(line, tabSize) };
        offset += line.length + 1;
        return breaker;
    });
    const drawn = [0];
    for (let at = from; at < to; at++) {
        const gap = inside.find((gap) => gap.from <= at && at < gap.to);
        drawn.push(drawn.at(-1)! + (gap ? (gap.from === at ? gap.width : 0) : /\s/.test(text[at]) && text[at] !== ' ' ? 0 : measureCharacter(text[at])));
    }
    return {
        from,
        to,
        // Wide characters take more room than one column.
        widest: Math.min(MAX_COLUMNS, Math.ceil(Math.max(...lines.map(({ columns }) => columns)) * 1.7)),
        findStarts: (columns: number) => lines.flatMap(({ offset, breakSource }) => breakSource(findWrapColumn(columns)).map((start) => start + offset)),
        measure: (start: number, end: number) => Math.max(0, drawn[end - from] - drawn[start - from]),
    };
}

// Writes CSS that depends on how many columns the editor has room for, which an extension cannot ask. It is the same for all widths from the widest one on.
function writeByWidth(widest: number, rightMargin: number, write: (columns: number) => string): string {
    const stretches: { columns: number; css: string }[] = [];
    for (let columns = Math.min(20, widest); columns <= widest; columns++) {
        const css = write(columns);
        if (css !== stretches.at(-1)?.css) stretches.push({ columns, css });
    }
    return stretches.map(({ columns, css }, i) => {
        const limits = [i > 0 && `(width >= calc(${columns}ch + ${rightMargin}px))`, i + 1 < stretches.length && `(width < calc(${stretches[i + 1]?.columns}ch + ${rightMargin}px))`].filter(Boolean);
        return !css || limits.length === 0 ? css : `@container ${limits.join(' and ')} { ${css} }`;
    }).filter(Boolean).join(' ');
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
