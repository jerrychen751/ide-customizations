import * as vscode from 'vscode';
import type { Formula, FormulaRenderer } from './formula.ts';
import type { CodeToken } from './highlighter.ts';
import { computeHoverWidth, readImageSettings } from './image-zones.ts';
import type { LocatedImage } from './images.ts';
import { type CodeBlock, type HeadingKind, listTables, type Markup, type MarkupKind, type Span, type Table } from './markup.ts';
import { HEADING_SIZES, injectCss, MUTED, writeWidthLimit } from './styles.ts';
import { findButtons } from './table-cursor.ts';
import { countColumns, countSourceLines, createSourceBreaker, measureCharacter } from './table-layout.ts';
import { type ColumnWidths, type DrawnRow, type DrawnTable, type EditorMetrics, PART_SIZE, type Selection, styleHoveredTable, styleRowPicture, type TableRenderer } from './table.ts';

export interface TokenStyle {
    color: string;
    isItalic: boolean;
    isBold: boolean;
}

// What one editor should show. The keys are markup kinds, token styles as JSON, and the CSS of a formula or a picture on lines of its own, which is as wide as the editor. What belongs to a table has the table, or the table and a row, as its key, which stays while the CSS changes with every keystroke.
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
    // The rows that no selection touches, with the text of their lines, and the version of the file and the line that they were drawn at.
    rowsAtRest: Map<string, { text: string; drawn: DrawnRow; version: number; line: number }>;
    targets: Map<string, vscode.DecorationOptions[]>;
    rowTargets: { starts: vscode.DecorationOptions[]; ends: vscode.DecorationOptions[] };
    buttons: { columns: vscode.DecorationOptions[]; rows: vscode.DecorationOptions[] };
    // The rules for the lines of the editor, for a drag over them and for the formulas in them.
    lineRules: string[];
}

export interface Renderers {
    findFormulaRenderer?: (formulas: string[]) => FormulaRenderer;
    highlight?: (code: string, language: string) => CodeToken[];
    renderTable?: TableRenderer;
    // Finds nothing until it is known that the image is there.
    locateImage?: (document: vscode.TextDocument, address: string) => LocatedImage | undefined;
    hasImageZones?: (document: vscode.TextDocument) => boolean;
}

// The TeX fonts have smaller letters than the fonts people use for code.
const FORMULA_SCALE = 1.2;
// The widest editor that the drawing follows.
const MAX_COLUMNS = 500;
// The CSS that was written for text in some lines, by those lines, what is drawn in them, and where the text is. Most lines are the same in the next drawing.
const writtenCss = new Map<string, string[]>();

// The lines are the ones to draw. Click targets are many, so only the tables on the lines near the ones in view get them. The symbols show around the settled selections, which lag behind the selections while the mouse moves the cursor. The tables to show as source are the ones that the user asked to see as they are written. While the user types, some of the last drawing stays, and the lines in view are drawn anew.
export function drawMarkup(document: vscode.TextDocument, markups: Markup[], selections: Selection[], settled: Selection[], lines: Span, targetLines: Span, { findFormulaRenderer, highlight, renderTable, locateImage, hasImageZones: checkImageZones }: Renderers, sourceTables: Table[], folds: Span[], columnsBefore: Drawing['columns'], typing?: { view: Span } & Pick<Drawing, 'parts' | 'rowsAtRest'>): Drawing {
    const drawing: Drawing = { markup: new Map(), hidden: [], sized: new Map(), tokens: new Map(), backgrounds: new Map(), tableSources: new Map(), rowSources: new Map(), rowPictures: new Map(), carets: new Map(), parts: new Map(), columns: [], rowsAtRest: new Map(), targets: new Map(), rowTargets: { starts: [], ends: [] }, buttons: { columns: [], rows: [] }, lineRules: [] };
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
    const { metrics, wordWrap, wordWrapColumn } = readMetrics(document);
    const imageSettings = readImageSettings(document);
    const hasImageZones = checkImageZones?.(document) ?? false;
    const { fontSize } = metrics;
    // In em.
    const lineHeight = metrics.lineHeight / fontSize;
    const isWrapped = wordWrap !== 'off';

    const hidden: Span[] = [];
    // The formulas in the text, by where they start, with their width in columns. The first character of each takes clicks.
    const formulaWidths = new Map<number, number>();
    const inlineFormulas: { markup: Markup; css: string }[] = [];
    const headings: Markup[] = [];
    // How often each picture was drawn over whole lines so far.
    const copies = new Map<string, number>();
    // Draws something over whole lines, centered on them, and over the blank lines around them where there are any. VS Code draws only the lines in view, so several lines can each draw it, and of those in view the first one in this list does. The anchor is a place and not a character, because VS Code draws no background whose end it cannot measure, and the second character of a hidden line is such an end.
    const drawOverLines = ({ start, end }: vscode.Range, left: number, style: string, isInText: boolean, place: (middle: number, room: number) => string, extraSpace?: { above: number; below: number }) => {
        // The blank line below something that is folded can still be in view.
        if (folds.some(({ from, to }) => from <= start.line && end.line <= to)) return;
        const free = extraSpace ? 0 : measureFree(start.line, end.line, document);
        const freeAbove = extraSpace ? extraSpace.above : free;
        const freeBelow = extraSpace ? extraSpace.below : free;
        const counts = Array.from({ length: end.line - start.line + 1 }, (_line, i) => countSourceLines(document.lineAt(start.line + i).text, MAX_COLUMNS, metrics.tabSize));
        const widest = Math.max(...counts.map((line) => line.indexOf(1) + 1 || MAX_COLUMNS));
        const [middle, first, last] = [Math.floor((start.line + end.line) / 2), start.line - Math.ceil(freeAbove), end.line + Math.ceil(freeBelow)];
        const anchors = [middle, first, last];
        for (let line = first + 8; line < last; line += 8) anchors.push(line);
        const copy = copies.get(style) ?? 0;
        copies.set(style, copy + 1);
        const preferred: string[] = [];
        for (const line of new Set(anchors)) {
            // The line of a picture in the text only says that the picture is in view.
            const css = `--copy: ${copy}; left: ${left}ch !important; width: 100cqw !important; ${metrics.styleContainer('.view-overlays')} ${style} ${isInText && line === middle ? 'display: none;' : writeByWidth(widest, metrics.rightMargin, (columns) => {
                const rows = counts.map((line) => line[metrics.findWrapColumn(columns) - 1] ?? 1);
                const above = line < start.line
                    ? line - start.line
                    : line <= end.line
                        ? rows.slice(0, line - start.line).reduce((sum, count) => sum + count, 0)
                        : rows.reduce((sum, count) => sum + count, 0) + (line - end.line - 1);
                const total = isInText ? 1 : rows.reduce((sum, count) => sum + count, 0);
                return place((total / 2 - above) * lineHeight, (total + freeAbove + freeBelow) * lineHeight);
            })}`;
            drawing.backgrounds.set(css, { range: new vscode.Range(line, 0, line, 0), preferred: [...preferred] });
            preferred.push(css);
        }
    };
    // A picture stands behind the first character of the hidden source that it is drawn for. VS Code measures the place in front of that source at the character, which is then at the left of the picture.
    const toPictureRange = ({ from, to }: Span) => toRange({ from: from + 1, to });

    // The formulas in the text that fill the height of a line, by line. Two of them that can be right above each other have to stay in their own lines.
    const tallFormulas = new Map<number, number[]>();
    for (const { from, to, kind, tex, isDisplayMath } of markups) {
        if (kind !== 'formula' || isDisplayMath || !isTouching({ from, to }, window) || (formulas?.render(tex!, false)?.height ?? 0) * FORMULA_SCALE <= lineHeight * 0.9) continue;
        const { line, character } = document.positionAt(from);
        tallFormulas.set(line, [...(tallFormulas.get(line) ?? []), character]);
    }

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
                const left = isWrapped ? 0 : countColumns(document.lineAt(range.start.line).text.slice(0, range.start.character), metrics.tabSize);
                const style = `background-color: var(--vscode-editor-foreground); -webkit-mask: url("${formula.image}") ${isWrapped ? 'center' : 'left center'} / 100% auto no-repeat;`;
                drawOverLines(range, left, style, false, (middle, room) => {
                    const scale = Math.min(FORMULA_SCALE, room / formula.height);
                    return `top: ${middle - (formula.height * scale) / 2}em; height: ${formula.height * scale}em !important; -webkit-mask-size: min(100%, ${formula.width * scale}em) auto;`;
                });
            } else {
                // A formula may reach a little into the space between two lines, but not into their text. In a heading it can be as tall as the letters there. All of this is in em of the text around the formula, whose baseline is about 0.35 em below the middle of the line.
                const heading = headings.at(-1);
                const line = lineHeight / (heading && heading.to >= markup.to ? HEADING_SIZES[heading.kind as HeadingKind] : 1);
                const { start } = range;
                // A long line can wrap, and a formula further on in it is then in the next row.
                const isTight = tallFormulas.has(start.line - 1) || tallFormulas.has(start.line + 1) || tallFormulas.get(start.line)?.some((character) => Math.abs(character - start.character) > 40);
                const [reachAbove, reachBelow] = isTight ? [0.45, 0.45] : [0.55, 0.6];
                const { css, width, height, depth } = formatInlineFormula(formula, Math.max(line * (reachAbove + reachBelow), 1));
                const below = Math.max(line * reachBelow - 0.35, 0.17);
                const shift = depth > below ? below - depth : Math.max(0, height - depth - Math.max(line * reachAbove + 0.35, 1.1));
                inlineFormulas.push({ markup, css: `${css} min-width: ${Math.min(width * 0.6, 3)}em; position: relative; top: ${shift}em;` });
                // A letter of the fonts that people use for code is about 0.6 em wide.
                formulaWidths.set(markup.from, width / 0.6);
                // The first character of the source lies over the left half of the picture and is as wide as all of it, so a click there is in front of the formula. It starts a pixel further to the left, because a click on the first pixel of a box does not hit its text.
                const half = Math.round(width * 4) / 8;
                addTo(drawing.sized, `display: inline-block; position: relative; z-index: 2 !important; width: ${half}em; height: 1lh; margin-right: -${half}em; overflow: hidden; vertical-align: top; letter-spacing: ${half * 2}em !important; text-indent: -1px; opacity: 0;`, { range: toRange({ from: markup.from, to: markup.from + 1 }) });
            }
        } else if (kind === 'imageBlock' || kind === 'image') {
            const image = markup.address ? locateImage?.(document, markup.address) : undefined;
            if (kind === 'image') {
                const hoverMessage = image && new vscode.MarkdownString(`![](${image.uri}|width=${computeHoverWidth(image.size, imageSettings)})`);
                addTo(drawing.markup, kind, { range, hoverMessage });
                addTo(drawing.markup, kind, { range: toPictureRange(markup), renderOptions: { before: { contentText: '▣\u00a0', color: MUTED } } });
                continue;
            }
            if (!image) continue;
            if (hasImageZones) {
                // Full-size image renders in the CommentThread ViewZone below this line; hide raw source while cursor is away.
                hidden.push(markup);
                continue;
            }
            // Fallback when CommentZoneWidgets are disabled: borrow asymmetric blank lines above and below, plus hover preview.
            const hoverMessage = new vscode.MarkdownString(`![](${image.uri}|width=${computeHoverWidth(image.size, imageSettings)})`);
            addTo(drawing.markup, kind, { range, hoverMessage });
            const { width = Infinity, height: ownHeight = Infinity } = image.size ?? {};
            const maxFallbackHeight = imageSettings.imageMaxHeight > 0 ? imageSettings.imageMaxHeight / fontSize : Infinity;
            const { above, below } = measureBlankSpace(range.start.line, document);
            const measureHeight = (room: number) => Math.min(room - 0.5, ownHeight / fontSize, maxFallbackHeight);
            const height = measureHeight((1 + above + below) * lineHeight);
            const top = ((1 + below - above) / 2) * lineHeight - height / 2;
            const background = `background: url("${image.cssAddress}") left center / contain no-repeat;`;
            // The margins let the picture reach over the blank lines around it without pushing its own line down.
            const css = `display: inline-block; vertical-align: top; width: ${height * Math.min(6, image.size ? width / ownHeight : 6)}em; height: ${height}em; margin: ${top}em 0 ${lineHeight - height - top}em; ${background}`;
            hidden.push(markup);
            addTo(drawing.markup, kind, { range: toPictureRange(markup), renderOptions: { before: { contentText: '', ...injectCss(css) } } });
            const left = countColumns(document.lineAt(range.start.line).text.slice(0, range.start.character), metrics.tabSize);
            drawOverLines(range, left, background, true, (middle, room) => `top: ${middle + ((below - above) / 2) * lineHeight - measureHeight(room) / 2}em; height: ${measureHeight(room)}em !important;`, { above, below });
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

            // A letter typed in one row changes the pictures and the click targets of most rows at some width of the editor. So while the user types, a picture out of view stays as it is, and a row at rest keeps the targets that it was drawn with, because VS Code builds every line anew whose targets move. A click finds them where the row was until it is drawn after the typing.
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
            const isKept = before?.text === rowText;
            const row = !hasTargets && isAtRest ? undefined : isKept ? before.drawn : drawnTable.drawRow(index);
            drawing.rowSources.set(key, { places: hasTargets ? row!.places : '', lineStyle: hasTargets ? row!.lineStyle : '', range });
            if (row?.carets) {
                drawing.carets.set(`${key} carets top`, { css: row.carets.fromTop, range: firstCharacter });
                drawing.carets.set(`${key} carets bottom`, { css: row.carets.fromBottom, range: lastCharacter });
                if (row.carets.drag) drawing.lineRules.push(row.carets.drag);
            }
            if (!hasTargets) continue;
            if (isAtRest) drawing.rowsAtRest.set(key, isKept ? before : { text: rowText, drawn: row!, version: document.version, line: range.start.line });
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
    const gaps = hidden.map(({ from, to }) => ({ from, to, width: formulaWidths.get(from) ?? 0 }));
    const linesNow = new Map<string, DrawnLines>();
    // Writes CSS for a text whose look depends on the lines around it. The places that the function gets are counted from the start of those lines.
    const writeInLines = (span: Span, gaps: (Span & { width: number })[], kind: string, write: (lines: DrawnLines, from: number, to: number) => string[]): string[] => {
        const start = text.lastIndexOf('\n', span.from - 1) + 1;
        const end = text.indexOf('\n', span.to);
        const source = text.slice(start, end === -1 ? text.length : end);
        const inside = gaps.filter(({ from, to }) => from >= start && to <= start + source.length).map(({ from, to, width }) => ({ from: from - start, to: to - start, width }));
        const linesKey = JSON.stringify([source, inside, wordWrap, wordWrapColumn, metrics.tabSize, metrics.rightMargin, lineHeight]);
        const key = `${kind} ${span.from - start} ${span.to - start} ${linesKey}`;
        let css = writtenCss.get(key);
        if (css) {
            writtenCss.delete(key);
            writtenCss.set(key, css);
        } else {
            const lines = linesNow.get(linesKey) ?? measureDrawnLines(source, inside, metrics);
            linesNow.set(linesKey, lines);
            css = write(lines, span.from - start, span.to - start);
            if (writtenCss.size >= 1500) writtenCss.delete(writtenCss.keys().next().value!);
            writtenCss.set(key, css);
        }
        return css;
    };
    // The symbols of a heading that take little room count whether they show or not, so the size stays the same when the cursor comes.
    const headingGaps = gaps.filter(({ from }) => formulaWidths.has(from) || text[from] === ']');
    for (const markup of headings) {
        const { kind, from } = markup;
        // The line under a heading, as in another way to write one, is not a part of its text.
        const to = /^#{1,6}\s/.test(text.slice(from, from + 7)) ? markup.to : text.lastIndexOf('\n', markup.to - 1);
        const [size] = writeInLines({ from, to }, headingGaps, kind, (lines, start, end) => {
            const indent = lines.measure(0, start);
            const sizes = Object.values(HEADING_SIZES).filter((size) => size <= HEADING_SIZES[kind as HeadingKind]);
            const pickSize = (columns: number) => {
                const starts = lines.findStarts(columns);
                const rows = starts.map((rowStart, i) => lines.measure(Math.max(rowStart, start), Math.min(starts[i + 1] ?? end, end))).filter((row) => row > 0);
                // The letters of one row must not run into those of the next one. Steps of four columns keep the size the same for most letters that the user types.
                return sizes.find((size) => (rows.length === 1 || size <= lineHeight / 1.2) && indent + size * Math.ceil(Math.max(...rows) / 4) * 4 <= columns) ?? 1;
            };
            // VS Code wraps a line as if all of it had the normal size, so a heading gets the largest size that fits into the width of the editor, where a line wraps at all.
            const widest = Math.max(lines.widest, Math.ceil(indent + sizes[0] * (lines.measure(start, end) + 4)));
            return [isWrapped ? writeByWidth(widest, metrics.rightMargin, (columns) => `font-size: ${pickSize(columns)}em;`) : `font-size: ${pickSize(Infinity)}em;`];
        });
        // The large letters reach into the line below, and stay in front of a table that is drawn there.
        addTo(drawing.sized, `font-weight: bold; position: relative; z-index: 1; &:empty { position: static; } ${metrics.styleContainer('.view-lines')} ${size}`, { range: toRange(markup) });
    }
    for (const { markup, css } of inlineFormulas) {
        const width = formulaWidths.get(markup.from)!;
        const [atStart, atEnd] = writeInLines(markup, gaps, 'formula', (lines, start, end) => {
            // VS Code can wrap a line in the middle of the source. The formula is then at the end of the source, on the next line, or at the start where only the text there leaves room for it.
            const known: boolean[] = [];
            const isAtEnd = (columns: number) => {
                const starts = lines.findStarts(columns);
                let row = 0;
                while (starts[row + 1] <= start + 1) row++;
                let endRow = row;
                while (starts[endRow + 1] < end) endRow++;
                if (row === endRow) return false;
                const roomAtStart = columns - lines.measure(starts[row], start);
                const roomAtEnd = columns - lines.measure(starts[endRow], starts[endRow + 1] ?? lines.length);
                return roomAtEnd >= width || roomAtEnd > roomAtStart;
            };
            const writeLimits = (writeFor: (isAtEnd: boolean) => string) => (isWrapped ? writeByWidth(lines.widest, metrics.rightMargin, (columns) => writeFor(known[columns] ??= isAtEnd(columns))) : writeFor(false));
            // Behind a picture at the start, a box over its right half takes the clicks that mean the place behind the formula.
            const target = `position: absolute; z-index: 2; top: 0; width: ${width * 0.3}em; height: 1lh; margin: 0 0 0 ${width * -0.3}em; background: none; -webkit-mask: none;`;
            return [writeLimits((isAtEnd) => (isAtEnd ? 'display: none !important;' : '')), writeLimits((isAtEnd) => (isAtEnd ? '' : target))];
        });
        // Where the formula is never at the end, only the box is there.
        const isOnlyTarget = atStart === '';
        addTo(drawing.markup, 'formula', { range: toPictureRange(markup), renderOptions: { before: { contentText: '', ...injectCss(`${css} ${atStart}`) }, after: { contentText: '', ...injectCss(`${isOnlyTarget ? '' : css} ${atEnd}`) } } });
    }
    // Without word wrap, VS Code takes every click far to the right of a row for one at its end, which is the place of a button.
    for (const table of isWrapped ? drawnTables.keys() : []) {
        const { forColumn, forRow } = findButtons(text, table);
        if (forColumn.length === 0) continue;
        drawing.tableSources.get(`${tables.indexOf(table)}`)!.css += ` ${styleHoveredTable(tables.indexOf(table), forRow !== undefined)}`;
        const toPlaces = (offsets: number[]) => offsets.filter((offset) => targetWindow.from <= offset && offset <= targetWindow.to).map((offset) => ({ range: toRange({ from: offset, to: offset }) }));
        drawing.buttons.columns.push(...toPlaces(forColumn));
        if (forRow !== undefined) drawing.buttons.rows.push(...toPlaces([forRow]));
    }
    // VS Code wraps a line by the width of its source, and many formulas are drawn wider than that. The formulas in such a line get smaller together until it fits. The large number keeps the text around them as it is. A rule for that text would be tried on every element of the editor, which makes typing slow.
    if (inlineFormulas.length > 0 && isWrapped) {
        drawing.lineRules.push(`
            ${metrics.styleContainer('.view-lines', '<formula>')}
            .view-line > span:has(> <formula>):not(&) { display: inline-flex; align-items: baseline; height: 1lh; max-width: calc(100cqw - ${metrics.rightMargin}px); }
            .view-line > span > <formula>:not(&) { flex: 0 1000000 auto; }`);
    }
    for (let i = 0; i < hidden.length; i++) {
        let { from, to } = hidden[i];
        while (i + 1 < hidden.length && hidden[i + 1].from <= to && !(hidden[i + 1].from === to && formulaWidths.has(to))) to = Math.max(to, hidden[++i].to);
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

// The functions in the metrics live as long as the tables that are kept, so they are made here, away from the rest of a drawing.
function readMetrics(document: vscode.TextDocument): { metrics: EditorMetrics; wordWrap: string; wordWrapColumn: number } {
    const settings = vscode.workspace.getConfiguration('editor', document);
    const rawLineSetting = settings.get<unknown>('lineHeight', 0);
    const lineSetting = typeof rawLineSetting === 'number' && Number.isFinite(rawLineSetting) && rawLineSetting >= 0 ? rawLineSetting : 0;
    // VS Code's own rules for the height of a line: 0 means automatic, a small number is a multiple of the font size instead of pixels, and the height is in whole pixels.
    const automatic = process.platform === 'darwin' ? 1.5 : 1.35;
    const fontSize = clampMetric(settings.get<unknown>('fontSize', 12), 12, 6, 128);
    const rawLineHeight = Math.round(lineSetting === 0 ? automatic * fontSize : lineSetting < 8 ? lineSetting * fontSize : lineSetting);
    const lineHeight = Math.min(256, Math.max(8, Number.isFinite(rawLineHeight) ? rawLineHeight : Math.round(automatic * fontSize)));
    const wordWrapColumn = clampMetric(settings.get<unknown>('wordWrapColumn', 80), 80, 1, 10000, true);
    const wordWrap = settings.get<string>('wordWrap', 'on');
    const isWrapped = wordWrap !== 'off';
    const scrollbarWidth = clampMetric(settings.get<unknown>('scrollbar.verticalScrollbarSize', 14), 14, 0, 64, true);
    const hasMinimap = settings.get<boolean>('minimap.enabled', false);
    const tabSize = clampMetric(settings.get<unknown>('tabSize', 4), 4, 1, 32, true);
    const cursorWidth = clampMetric(settings.get<unknown>('cursorWidth', 0), 2, 1, 32, true);
    // Everything that scrolls is as wide as the text and the minimap together. Only VS Code's scroll bar at the bottom says how wide the text is, without the width of the other scroll bar. It stands in front of the text here, because the browser can only ask for the size of what comes before.
    const styleWindow = (name: string) => (hasMinimap
        ? `.editor-scrollable:has(${name}) > .scrollbar.horizontal:not(&) { position: relative !important; top: 100% !important; translate: 0 -100%; anchor-name: --text; }
            .editor-scrollable:has(${name}) > .lines-content:not(&) { container-type: inline-size; box-sizing: content-box; width: calc(anchor-size(--text width) + ${scrollbarWidth}px) !important; padding-right: 100000px; }`
        : `.editor-scrollable:has(${name}):not(&) { container-type: inline-size; }`);
    const metrics: EditorMetrics = {
        fontFamily: settings.get<string>('fontFamily', 'monospace'),
        fontSize,
        lineHeight,
        tabSize,
        // VS Code leaves two pixels free beside the scroll bar.
        rightMargin: scrollbarWidth + 2,
        findWrapColumn: (columns) => ({ off: Infinity, wordWrapColumn, bounded: Math.min(columns, wordWrapColumn) })[wordWrap] ?? columns,
        // VS Code makes its layers as wide as the widest line, and a line with emoji can be wider than the window although it wraps. So a layer gets the width of the window, and behind it enough room for any line.
        // What is in a line asks the line for the width. An older browser engine keeps the answer to every rule for as long as the element that it asked is there, so with the layer alone every key would take longer than the one before.
        styleContainer: (layer, name = '&') => `${isWrapped ? styleWindow(name) : ''} ${layer}:has(${name}):not(&) { container-type: inline-size; ${isWrapped ? 'box-sizing: content-box; width: 100cqw !important; padding-right: 100000px;' : ''} }${layer === '.view-lines' ? ` .view-lines:has(${name}) > .view-line:not(&) { width: 100cqw !important; container-type: inline-size; }` : ''}`,
        // VS Code draws a cursor of no width as two pixels.
        cursorWidth,
        cursorBlinking: settings.get<string>('cursorBlinking', 'blink'),
    };
    return { metrics, wordWrap, wordWrapColumn };
}

function clampMetric(value: unknown, fallback: number, min: number, max: number, floor = false): number {
    if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
    const normalized = floor ? Math.floor(value) : value;
    if (min > 0 ? normalized <= 0 : normalized < 0) return fallback;
    return Math.min(max, Math.max(min, normalized));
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

// Counts consecutive blank lines above and below an image line (up to 6 each) for fallback rendering when inline CommentZoneWidgets are disabled.
export function measureBlankSpace(line: number, document: { lineCount: number; lineAt: (line: number) => { text: string } }): { above: number; below: number } {
    const readLine = (number: number) => (number >= 0 && number < document.lineCount ? document.lineAt(number).text.trim() : undefined);
    const isQuoted = readLine(line)!.startsWith('>');
    const blankPattern = isQuoted ? /^[\s>]*$/ : /^$/;
    const maxBorrow = 6;
    const countSide = (step: -1 | 1): number => {
        let count = 0;
        // Scan up to 2 * maxBorrow blank lines so two adjacent images sharing up to 12 blank lines still split the space without overlapping.
        while (count < maxBorrow * 2 && blankPattern.test(readLine(line + step * (count + 1)) ?? 'none')) count++;
        if (count === 0) return 0;
        const beyond = readLine(line + step * (count + 1)) ?? '';
        if (/^[\s>]*(?:(?:[-*+]|\d+[.)])\s+)?!\[/.test(beyond)) return Math.min(maxBorrow, count / 2);
        if (/^[\s>]*(?:(?:[-*+]|\d+[.)])\s+)?\$\$|\$\$$/.test(beyond)) return Math.min(maxBorrow, count === 1 ? 0.5 : count - 1);
        if (/^[\s>]*(?:```|~~~)/.test(beyond)) return Math.min(maxBorrow, count - 0.25);
        return Math.min(maxBorrow, count);
    };
    return { above: countSide(-1), below: countSide(1) };
}

// Some lines as they are drawn. All places are counted from the start of the lines.
interface DrawnLines {
    length: number;
    // From this many columns on, every line fits into one row.
    widest: number;
    // The places that VS Code starts a row with, in an editor of so many columns.
    findStarts: (columns: number) => number[];
    // The columns that the text between two places takes.
    measure: (start: number, end: number) => number;
}

// Each gap is hidden source that is drawn with a width of its own.
function measureDrawnLines(source: string, gaps: (Span & { width: number })[], { tabSize, findWrapColumn }: EditorMetrics): DrawnLines {
    let offset = 0;
    const drawn = [0];
    const lines = source.split('\n').map((line) => {
        const breaker = { offset, columns: countColumns(line, tabSize), breakSource: createSourceBreaker(line.replace(/\r$/, ''), tabSize) };
        let column = 0;
        for (const [i, char] of `${line}\n`.split('').entries()) {
            const gap = gaps.find(({ from, to }) => from <= offset + i && offset + i < to);
            const width = char === '\t' ? tabSize - (column % tabSize) : /[\r\n]/.test(char) ? 0 : measureCharacter(char);
            column += width;
            drawn.push(drawn.at(-1)! + (gap ? (gap.from === offset + i ? gap.width : 0) : width));
        }
        offset += line.length + 1;
        return breaker;
    });
    const starts: number[][] = [];
    return {
        length: source.length,
        // Wide characters take more room than one column.
        widest: Math.min(MAX_COLUMNS, Math.ceil(Math.max(...lines.map(({ columns }) => columns)) * 1.7)),
        findStarts: (columns) => (starts[columns] ??= lines.flatMap(({ offset, breakSource }) => breakSource(findWrapColumn(columns)).map((start) => start + offset))),
        measure: (start, end) => Math.max(0, drawn[end] - drawn[start]),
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
        const limits = [i > 0 && `(width >= ${writeWidthLimit(columns, `+ ${rightMargin}px`)})`, i + 1 < stretches.length && `(width < ${writeWidthLimit(stretches[i + 1]?.columns, `+ ${rightMargin}px`)})`].filter(Boolean);
        return !css || limits.length === 0 ? css : `@container ${limits.join(' and ')} { ${css} }`;
    }).filter(Boolean).join(' ');
}

export function* locateTokens(text: string, { language, pieces }: CodeBlock, highlight: NonNullable<Renderers['highlight']>): Generator<CodeToken> {
    if (pieces.length === 0) return;
    const code = pieces.map(({ from, to }) => text.slice(from, to)).join('');
    let index = 0;
    let pieceStart = 0;
    for (const token of highlight(code, language)) {
        let from = token.from;
        const to = token.to;
        while (from < to) {
            while (index < pieces.length && from >= pieceStart + pieces[index].to - pieces[index].from) {
                pieceStart += pieces[index].to - pieces[index].from;
                index++;
            }
            if (index >= pieces.length) return;
            const pieceEnd = pieceStart + pieces[index].to - pieces[index].from;
            const end = Math.min(to, pieceEnd);
            const shift = pieces[index].from - pieceStart;
            yield { ...token, from: from + shift, to: end + shift };
            from = end;
        }
    }
}
