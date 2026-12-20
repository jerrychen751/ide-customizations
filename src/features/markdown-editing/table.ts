import { formatInlineFormula, growToSymbols } from './draw.ts';
import type { FormulaRenderer } from './formula.ts';
import type { CodeHighlighter, CodeToken } from './highlighter.ts';
import type { Span, Table, TableCell } from './markup.ts';
import { writeWidthLimit } from './styles.ts';
import { breakCellLines, type CellUnit, CLOSEST_LINES, countCellLines, countColumns, countFrameColumns, countSourceLines, createSourceBreaker, findLineStarts, layoutTable, LONGEST_WHOLE_WORD, measureCharacter, measureLongestWord, planWidths, shareWidths, type TableLayout, weighCutWords, widenColumns } from './table-layout.ts';

export interface EditorMetrics {
    fontFamily: string;
    // In pixels.
    fontSize: number;
    lineHeight: number;
    // In columns.
    tabSize: number;
    // What the editor keeps free at the right end of a line.
    rightMargin: number;
    // The wrap column that the settings ask for, when the window has room for this many columns.
    findWrapColumn: (columns: number) => number;
    // The CSS that makes the widths in the CSS of an element in a layer of the editor depend on the width of the window, or of the longest line where lines do not wrap. The name stands for the element.
    styleContainer: (layer: '.view-lines' | '.view-overlays', name?: string) => string;
    // The width of the cursor in pixels, and VS Code's name for the way it blinks.
    cursorWidth: number;
    cursorBlinking: string;
}

// Both ends of a selection as places in the file. A cursor has both at the same place.
export interface Selection {
    anchor: number;
    active: number;
}

// A stretch of the source of a row that takes clicks, or that tells such stretches where they are drawn. Its places are counted from the start of the row, and styleTarget turns its key into CSS.
interface ClickTarget {
    from: number;
    to: number;
    key: string;
}

export interface DrawnRow {
    // The CSS for the source of the row, which tells the click targets where the row is drawn, and the CSS for the lines of the editor that hold the row. Only a row with targets needs them.
    places: string;
    lineStyle: string;
    // The CSS that draws the cursors of the row, in two pictures of their own. A cursor that moves leaves the pictures of the table as they are. The third is the rule for a drag along the line of text of a cursor, which styleLines tells about.
    carets?: { fromTop: string; fromBottom: string; drag: string };
    targets: ClickTarget[];
}

// How wide the columns of a table are from this width of the editor on, and the longest word of each column by then.
export interface ColumnWidths {
    from: number;
    // The width that they were planned for, which can be a little less. It is more for a table that is wider than the editor.
    planned: number;
    isWide: boolean;
    widths: number[];
    padding: number;
    lineHeight: number;
    longestWords: number[];
}

// A table as it is drawn. A long table has many rows and a key changes only a few of them, so a row or a picture is drawn when it is asked for. The rules name the targets for whole rows as <start> and <end>, the source of a row by its table and its place in it as <row 1 2>, and what is over the rows that share a picture as <part 1 0>.
export interface DrawnTable {
    // The CSS for the source of all rows, which hides it.
    source: string;
    columns: ColumnWidths[];
    drawRow: (row: number) => DrawnRow;
    // The rules that give up to PART_SIZE rows the pictures that they share.
    drawPart: (part: number) => string[];
}

// How thick the buttons at the edges of a table are, in pixels.
const BUTTON_SIZE = 11;

// The rows that share a picture. The browser makes a picture anew when anything in it changes, and that takes about as long for one row as for many.
export const PART_SIZE = 20;

// The selections are drawn in the cells. The cursors are the stretches of the file whose symbols show. The overhang is how far the line above the table reaches into it, in pixels. The columns are the ones from before the last edit.
export type TableRenderer = (text: string, table: Table, id: number, metrics: EditorMetrics, selections: Selection[], cursors: Span[], overhang: number, formulas?: FormulaRenderer, columnsBefore?: ColumnWidths[]) => DrawnTable;

interface Unit extends CellUnit {
    // The places in the file in front of it and behind it.
    at: number;
    end: number;
    // How its source takes clicks: as the characters that it is, as one character in a box of its width, or as two halves, which are the first and the last character of the source.
    target: 'text' | 'box' | 'halves';
    html: string;
    css: string;
    isCode: boolean;
}

// The layout of the table from one width of the editor up to the next. Without a layout the lines of the editor are too close for a line between two rows, and the source shows instead.
interface Bucket {
    columns: number;
    // The width that the layout was wanted for.
    planned: number;
    // Whether the text needs more room than the editor has. The table is wider than the editor then, which scrolls sideways.
    isWide: boolean;
    // The lines that the source of each row takes, and the lines up to the end of each row.
    counts: number[];
    ends: number[];
    layout?: TableLayout;
    // The place of the first bucket whose columns are as wide. The text of a cell breaks and lines up the same way in both.
    shape: number;
}

// The table is a small web page inside pictures, each for a few rows. Each row of the source shows the stretch of its picture that lies over its lines. The page picks the layout for the width it gets, because an extension cannot ask how wide the editor is. The cursor is a picture as well: the real one stays in the hidden source.
export function createTableRenderer({ foreground, background, link, muted, cursor, selection, inactiveSelection, highlight }: { link: string; muted: string; cursor: string; selection: string; inactiveSelection: string } & Pick<CodeHighlighter, 'foreground' | 'background' | 'highlight'>): TableRenderer {
    // The narrowest and the widest editor that a table has a layout for.
    const [minColumns, maxColumns] = [10, 500];
    // Each picture of the table is for the widths of the editor from one of these up to the next. The browser draws only the picture for the width that it has, so a letter that changes the columns at other widths alone costs it nothing.
    const pictureWidths = [minColumns, 26, 42, 58, 74, 90, 110, 135, 165, 205, 255];
    const segmenter = new Intl.Segmenter();
    const cache = new Map<string, { size: number; table: DrawnTable }>();
    let cacheSize = 0;
    return (text, table, id, metrics, selections, cursors, overhang, formulas, columnsBefore = []) => {
        const tokens = highlight(text.slice(table.from, table.to), 'markdown');
        const firstLine = text.lastIndexOf('\n', table.rows[0].from - 1) + 1;
        const marks = selections.map(({ anchor, active }) => ({ active, from: Math.min(anchor, active), to: Math.max(anchor, active) })).filter(({ from, to }) => from <= table.to && to >= firstLine);
        // The colors and the formulas can arrive after the first drawing.
        const key = JSON.stringify([text.slice(table.from, table.to), table.rows[0].lines[0], id, overhang, metrics, metrics.styleContainer('.view-lines'), metrics.findWrapColumn(minColumns), metrics.findWrapColumn(maxColumns), tokens.length, formulas?.definitions, columnsBefore, [...marks.map(({ active, from, to }) => [active, from, to]), ...cursors.filter(({ from, to }) => from <= table.to && to >= table.from).map(({ from, to }) => [from, to])].map((offsets) => offsets.map((offset) => Math.max(-1, Math.min(offset, table.to + 1) - table.from)))]);
        const known = cache.get(key);
        if (known) {
            // The tables that were used last are the last ones to go.
            cache.delete(key);
            cache.set(key, known);
            return known.table;
        }
        // Each keystroke and each move of the cursor in a table draws it again, and a long table takes a few megabytes.
        for (const [oldKey, { size }] of cache) {
            if (cacheSize < 25_000_000) break;
            cache.delete(oldKey);
            cacheSize -= size;
        }
        const { source, columns, drawRow, drawPart } = planTable();
        const count = (size: number) => {
            if (cache.get(key) !== entry) return;
            entry.size += size;
            cacheSize += size;
        };
        const entry = {
            size: 0,
            table: {
                source,
                columns,
                drawRow: remember((row) => {
                    const drawn = drawRow(row);
                    count(drawn.places.length + (drawn.carets ? drawn.carets.fromTop.length + drawn.carets.fromBottom.length : 0));
                    return drawn;
                }),
                drawPart: remember((part) => {
                    const rules = drawPart(part);
                    count(rules.join('').length);
                    return rules;
                }),
            },
        };
        cache.set(key, entry);
        return entry.table;

        function planTable(): DrawnTable {
            const { alignments } = table;
            const { fontFamily, fontSize, lineHeight, tabSize, rightMargin, findWrapColumn, cursorWidth, cursorBlinking } = metrics;
            // A cell with an end of a selection in it draws the cursor and the selection. The spaces that only line up the pipes of the source show as far as an end of a selection is among them. The symbols that a cursor touches show, as they do in the text outside of tables.
            let nextToken = 0;
            const contents = table.rows.map(({ from: rowFrom, to: rowTo, cells }) => {
                const colors: CodeToken[] = [];
                while (nextToken < tokens.length && tokens[nextToken].to + table.from <= rowFrom) nextToken++;
                for (let i = nextToken; i < tokens.length && tokens[i].from + table.from < rowTo; i++) colors.push({ ...tokens[i], from: tokens[i].from + table.from, to: tokens[i].to + table.from });
                return alignments.map((_alignment, column) => {
                    const cell = cells[column];
                    if (!cell) return undefined;
                    const ends = marks.flatMap(({ from, to }) => [from, to]).filter((offset) => cell.room.from <= offset && offset <= cell.room.to);
                    const span = { from: Math.min(cell.from, ...ends), to: Math.max(cell.to, ...ends) };
                    // A cell in the middle of a selection stays as it is, so that the table keeps its shape while the mouse selects over many rows.
                    const touching = cursors.filter((cursor) => [cursor.from, cursor.to].some((end) => cell.room.from <= end && end <= cell.room.to));
                    const unitsAtRest = readCell(cell, cell, [], colors);
                    const units = ends.length > 0 || touching.length > 0 ? readCell(cell, span, touching, colors) : unitsAtRest;
                    // Symbols and spaces only add units to a cell, so a cell with as many units as at rest is as it is at rest.
                    return { cell, span, hasEnd: ends.length > 0, units: units.length === unitsAtRest.length ? unitsAtRest : units, unitsAtRest };
                });
            });
            // A column with nothing in it is wide enough to see and click.
            const measureColumn = (column: number, key: 'units' | 'unitsAtRest') => Math.max(...contents.map((cells) => (cells[column]?.[key] ?? []).reduce((sum, { width }) => sum + width, 0))) || 5;
            // The columns are planned for the table as it is without a selection, so that a click in a cell moves no column.
            const widthsAtRest = alignments.map((_alignment, column) => measureColumn(column, 'unitsAtRest'));
            const linesAtRest = contents.map((cells) => cells.map((content, column) => content && countCellLines(content.unitsAtRest, widthsAtRest[column])));
            // The widths at which no cell takes a second line.
            const naturalWidths = alignments.map((_alignment, column) => Math.max(widthsAtRest[column], measureColumn(column, 'units')));
            const cellLines = contents.map((cells, row) => cells.map((content, column) => content && (content.units === content.unitsAtRest ? linesAtRest[row][column] : countCellLines(content.units, naturalWidths[column]))));
            const longestWords = alignments.map((_alignment, column) => Math.max(...contents.map((cells) => measureLongestWord(cells[column]?.unitsAtRest ?? []))));
            // A table that is wider than the editor anyway has the room to keep longer words whole, such as an email address.
            const [wholeWords, wholeWordsIfWide] = [LONGEST_WHOLE_WORD, LONGEST_WHOLE_WORD * 2].map((limit) => alignments.map((_alignment, column) => Math.max(...contents.map((cells) => measureLongestWord(cells[column]?.unitsAtRest ?? [], limit)))));
            const addCuts = (widths: number[], key: 'units' | 'unitsAtRest', longWeight: number) => widths.map((width, column) => contents.map((cells) => weighCutWords(cells[column]?.[key] ?? [], width, longWeight)).reduce((sums, cuts) => sums.map((sum, at) => sum + cuts[at])));
            // The plans for a table: the one that changes least while the user types, the one where a cut in a long word counts as a line, the one where it counts next to nothing, and the one that takes the fewest lines.
            const cutWeights = [0, 1, 0.01, 0];
            const readPlan = remember((i) => {
                const plan = i === 0 ? shareWidths(longestWords, widthsAtRest) : planWidths(linesAtRest, widthsAtRest, addCuts(widthsAtRest, 'unitsAtRest', cutWeights[i]));
                return remember((room) => {
                    const widths = plan(room);
                    return widths && widenColumns(widths, room, linesAtRest, cellLines, longestWords);
                });
            });
            // The same plans for the text with the symbols that show in it now.
            const readPlanNow = remember((i) => remember(planWidths(cellLines, naturalWidths, addCuts(naturalWidths, 'units', cutWeights[i]))));
            const widest = readPlan(0)(Infinity)!;
            const isAtRest = cellLines.every((lines, row) => lines.every((cell, column) => cell === linesAtRest[row][column]));
            const prefix = text.slice(firstLine, table.rows[0].from);
            const indent = countColumns(prefix, tabSize);
            // What is next to the columns in an editor of so many columns: the text in front of the table, and the button behind it that adds a column.
            const buttonColumns = Math.ceil(BUTTON_SIZE / (fontSize * 0.6));
            const findRoom = (columns: number) => columns - indent - buttonColumns;
            const keepLayout = (counts: number[], columns: number, before: ColumnWidths, closest?: number) => {
                const isKeeping = findRoom(columns) >= countFrameColumns(alignments.length, before.padding, fontSize) + before.widths.reduce((sum, width) => sum + width, 0) && before.widths.length === alignments.length && before.widths.every((width, column) => width >= longestWords[column] || (before.longestWords[column] >= longestWords[column] && width >= wholeWords[column]));
                return isKeeping ? layoutTable((all) => widenColumns(before.widths, all, linesAtRest, cellLines, longestWords), cellLines, counts, findRoom(columns), fontSize, lineHeight, overhang, [before.padding], closest) : undefined;
            };
            // A table that is wider than the editor has room on its right. So while the user types, the column with the cursor gets wider before the lines move closer together or a word is cut.
            const widenForTyping = (counts: number[], before: ColumnWidths): ColumnWidths => {
                const column = contents.map((cells) => cells.findIndex((content) => content && marks.some(({ active }) => content.cell.room.from <= active && active <= content.cell.room.to))).find((index) => index >= 0);
                if (column === undefined || before.widths.length !== alignments.length) return before;
                const replace = (width: number) => before.widths.map((other, i) => (i === column ? width : other));
                const isEnough = (width: number) => (layoutTable(() => replace(width), linesAtRest, counts, 0, fontSize, lineHeight, overhang, [before.padding], CLOSEST_LINES)?.lineHeight ?? 0) >= before.lineHeight;
                let least = Math.max(before.widths[column], wholeWordsIfWide[column]);
                let most = Math.max(least, widthsAtRest[column]);
                while (least < most) {
                    const middle = Math.floor((least + most) / 2);
                    if (isEnough(middle)) most = middle;
                    else least = middle + 1;
                }
                if (least === before.widths[column] || !isEnough(least)) return before;
                // A change of the widths draws the whole table anew, so the column gets room for the next letters too.
                const width = least + 10;
                return { ...before, widths: replace(width), planned: before.planned + width - before.widths[column], longestWords: before.longestWords.map((length, i) => (i === column ? Math.max(length, longestWords[column]) : length)) };
            };
            // The layout by the first of the plans whose text fits, with every word whole that is not too long for that.
            const planLayout = (counts: number[], columns: number, plans: number[], closest?: number, isWide = false) => {
                for (const read of isAtRest ? [readPlan] : [readPlan, readPlanNow]) {
                    for (const i of read === readPlan ? plans : plans.filter((plan) => plan > 0)) {
                        const layout = layoutTable(read(i), cellLines, counts, findRoom(columns), fontSize, lineHeight, overhang, isWide ? [2] : undefined, closest);
                        if (layout?.widths.every((width, column) => width >= (isWide ? wholeWordsIfWide : wholeWords)[column])) return layout;
                    }
                }
                return undefined;
            };
            const findLayout = (counts: number[], columns: number, before?: ColumnWidths, closest?: number): { layout?: TableLayout; isKept?: boolean } => {
                // The columns stay as they were for as long as the text fits, so that they do not move to and fro while the user types. Once no cursor is in the table, they stay only where that takes no more lines, cuts no word and leaves no column much too wide. Lines that are very close are better than columns that move.
                const kept = before && (keepLayout(counts, columns, before) ?? (marks.length > 0 ? keepLayout(counts, columns, before, CLOSEST_LINES) : undefined));
                if (kept && marks.length > 0) return { layout: kept, isKept: true };
                const planned = planLayout(counts, columns, [0, 1], closest) ?? planLayout(counts, columns, [2], closest) ?? planLayout(counts, columns, [3], closest);
                return kept && planned && countLines(kept) <= countLines(planned) && kept.padding >= planned.padding && kept.lineHeight >= planned.lineHeight && kept.widths.every((width, column) => width <= planned.widths[column] * 1.5 && width >= Math.min(longestWords[column], planned.widths[column])) ? { layout: kept, isKept: true } : { layout: planned };
            };
            const countLines = ({ lines }: TableLayout) => lines.reduce((sum, count) => sum + count, 0);
            const sourceLines = table.rows.map(({ lines }) => lines.map((line) => countSourceLines(line, maxColumns, tabSize)));
            const buckets: Bucket[] = [];
            const columnsNow: ColumnWidths[] = [];
            const shapes = new Map<string, number>();
            // From here on the whole table fits with every cell on one line.
            const widestColumns = indent + buttonColumns + countFrameColumns(widest.length, 2, fontSize) + widest.reduce((sum, width) => sum + width, 0);
            // A few columns more or less do not change much, so a layout is for the widths up to the next step. The steps are the same for every table, so a letter that the user types does not move them.
            const steps = [minColumns];
            while (steps.at(-1)! < Math.max(maxColumns, widestColumns)) steps.push(steps.at(-1)! + Math.ceil(Math.max(4, steps.at(-1)! / 20)));
            // The least width past the editor at which the text fits. With every cell on one line it always does, unless the lines of the editor are too close for that.
            const findWideLayout = (counts: number[], columns: number, closest?: number): { layout?: TableLayout; size: number } => {
                const sizes = [...steps.filter((step) => step > columns && step < widestColumns), widestColumns];
                const readLayout = remember((i) => planLayout(counts, sizes[i], [0, 1], closest, true));
                let [first, last] = [0, sizes.length - 1];
                while (first < last) {
                    const middle = Math.floor((first + last) / 2);
                    if (readLayout(middle)) last = middle;
                    else first = middle + 1;
                }
                return { layout: readLayout(last), size: sizes[last] };
            };
            for (let columns = minColumns; columns <= maxColumns; columns++) {
                const wrapColumn = findWrapColumn(columns);
                const counts = sourceLines.map((lines) => lines.reduce((sum, line) => sum + (line[wrapColumn - 1] ?? 1), 0));
                const previous = buckets.at(-1);
                const widthsBefore = columnsBefore.filter(({ from }) => from <= columns).at(-1);
                const isBeforeWide = columns < widestColumns && Boolean(widthsBefore?.isWide);
                const before = isBeforeWide && marks.length > 0 ? widenForTyping(counts, widthsBefore!) : widthsBefore;
                // The widths from before need the room that they were planned for, which can be more than the step.
                const planned = columns < widestColumns ? Math.max(steps.filter((step) => step <= columns).at(-1)!, before?.isWide ? 0 : before?.planned ?? 0) : widestColumns;
                if (previous?.planned === planned && previous.counts.join() === counts.join() && before?.from !== columns && !pictureWidths.includes(columns)) continue;
                // A table that was wider than the editor stays as it was while the user types in it. Where all of a table fits, each column is as wide as its text.
                let layout = isBeforeWide && marks.length > 0 ? keepLayout(counts, before!.planned, before!) ?? keepLayout(counts, before!.planned, before!, CLOSEST_LINES) : undefined;
                let [isKept, isWide, size] = [Boolean(layout), Boolean(layout), layout ? before!.planned : planned];
                // Lines that are very close are for an editor with such lines, where no text fits otherwise.
                for (const closest of [undefined, CLOSEST_LINES]) {
                    if (layout) break;
                    ({ layout, isKept = false } = findLayout(counts, planned, columns < widestColumns && !isBeforeWide ? before : undefined, closest));
                    if (layout) break;
                    const wide = findWideLayout(counts, planned, closest);
                    if (wide.layout) [layout, size, isWide] = [wide.layout, wide.size, true];
                }
                let end = 0;
                const widths = layout ? `${layout.padding} ${layout.widths.join(' ')}` : '';
                if (!shapes.has(widths)) shapes.set(widths, buckets.length);
                // Columns that are wider only while symbols show in a cell count as they were.
                const chosen = layout && !isKept ? { widths: layout.widths, padding: layout.padding, lineHeight: layout.lineHeight, longestWords, planned: size, isWide } : before;
                if (chosen && JSON.stringify([chosen.padding, chosen.lineHeight, chosen.widths]) !== JSON.stringify([columnsNow.at(-1)?.padding, columnsNow.at(-1)?.lineHeight, columnsNow.at(-1)?.widths])) columnsNow.push({ ...chosen, from: columns });
                buckets.push({ columns, planned, isWide, counts, ends: counts.map((count) => (end += count)), layout, shape: shapes.get(widths)! });
            }
            // The widths of the editor that a bucket is for, as the page in the picture sees them and as the lines of the editor do.
            const limitWidth = (first: number, last: number, margins: string) => [first > 0 && `(width >= ${writeWidthLimit(buckets[first].columns, margins)})`, last + 1 < buckets.length && `(width < ${writeWidthLimit(buckets[last + 1].columns, margins)})`].filter(Boolean).join(' and ') || '(width >= 0px)';
            const limitPage = (first: number, last: number) => limitWidth(first, last, `- ${indent}ch`);
            const limitEditor = (first: number, last: number) => limitWidth(first, last, `+ ${rightMargin}px`);
            // The buckets next to each other that have the same value, as one stretch of widths each.
            const mergeBuckets = (values: (string | undefined)[], limit = limitEditor) => values.flatMap((value, first) => {
                if (value === undefined || values[first - 1] === value) return [];
                let last = first;
                while (values[last + 1] === value) last++;
                return [{ limit: limit(first, last), value }];
            });
            const writeLimits = (stretches: { limit: string; value: string }[]) => stretches.map(({ limit, value }) => ` @container ${limit} { ${value} }`).join('');
            const writeRight = ({ widths, padding }: TableLayout) => `${indent + widths.reduce((sum, width) => sum + width + padding, 0)}ch + ${widths.length + 1}px`;
            // How wide the lines and the pictures of a table are that is wider than the editor, with its button and what the editor keeps free behind a line.
            const writeWidth = (layout: TableLayout) => `calc(${writeRight(layout)} + ${BUTTON_SIZE + rightMargin}px)`;
            // The page in a picture sees the width of the editor only where the table fits into it. A wider table has a wider picture, which tells the page its bucket by its height instead: it is taller by 8 pixels for each bucket.
            const growPicture = ({ layout, isWide }: Bucket, bucket: number) => (isWide ? `--wide: ${writeWidth(layout!)}; --taller: ${8 * (bucket + 1)}px;` : '');
            const writePage = (rules: (string | undefined)[], height: number) => {
                const fitting = writeLimits(mergeBuckets(rules.map((rule, i) => (buckets[i].isWide ? undefined : rule)), limitPage));
                const wide = mergeBuckets(rules.map((rule, i) => (buckets[i].isWide ? rule : undefined)), (first, last) => `(height >= ${height + 8 * first + 4}px) and (height < ${height + 8 * last + 12}px)`);
                return wide.length === 0 ? fitting : `@media (height < ${height + 4}px) {${fitting} }${wide.map(({ limit, value }) => ` @media ${limit} { ${value} }`).join('')}`;
            };

            // Where the text does not fit, the source shows as VS Code lays it out.
            const shows = writeLimits(mergeBuckets(buckets.map(({ layout }) => (layout ? undefined : 'font-size: inherit !important;'))));
            // The browser checks every line of the editor against each rule for the lines of a table, so those rules are few and hold only what a line itself reads: whether the table is drawn at a width (--d, --i), and what stays the same at every width.
            // VS Code scrolls sideways as far as its widest line reaches. The text in a line is as wide as the line with its padding, and the rules that ask the line for its width see it without. VS Code also scrolls to the place of a click, and a click on a button of the table is one on the end of a row, so that end is next to the right edge of the table (--behind).
            const linePlaces = writeLimits(mergeBuckets(buckets.map(({ layout, isWide }) => (layout ? `--d: block; --i: inline;${isWide ? ` --behind: calc(${writeRight(layout)} - 30px); box-sizing: content-box; padding-right: calc(${writeWidth(layout)} - 100cqw);` : ''}` : undefined))));
            const half = Math.floor(lineHeight / 2);
            const source = `font-size: 0 !important; ${metrics.styleContainer('.view-lines')}${shows} .view-line:has(&) { anchor-name: --markdown-line; --f: ${fontSize}px; --b: ${lineHeight}px; --m: ${half}px; --table: --markdown-table-${id}; --start: --markdown-table-${id}-start; --end: --markdown-table-${id}-end;${linePlaces} }`;

            // In lines this close, the tail of a letter such as g reaches a pixel below its line, and there is a free pixel above the letters.
            const isClose = (textHeight: number) => textHeight < 1.2 * fontSize;
            // Where the text of a row starts below the top of the row. The text is in the middle of its row. The first row has a line above it, and every row has one below.
            const findTextTop = ({ heights, lines, lineHeight: textHeight }: TableLayout, row: number) => {
                const top = row === 0 ? 1 : 0;
                const free = heights[row] - top - 1 - lines[row] * textHeight;
                return top + (free < 1 && isClose(textHeight) ? -1 : Math.floor(free / 2));
            };
            const findPlainTop = (layout: TableLayout) => Math.floor((lineHeight - 1 - layout.lineHeight) / 2);
            const readRow = remember((row) => {
                const cells = contents[row];
                // The unit that each line of text starts with, by bucket and column.
                const readStarts = remember((shape) => cells.map((content, column) => {
                    const width = buckets[shape].layout!.widths[column];
                    return content && (cellLines[row][column]![width - 1] ?? 1) > 1 ? breakCellLines(content.units, width) : [0];
                }));
                const starts = buckets.map(({ layout, shape }) => layout && readStarts(shape));
                // Every unit that starts a line at some width has an element in front of it, which breaks the line at the widths that need it.
                const breaks = cells.map((_content, column) => new Map([...new Set(starts.flatMap((columns) => columns?.[column].slice(1) ?? []))].map((unit) => [unit, `b${row}-${column}-${unit}`])));
                // A cell that a selection takes all of on its way to another cell is selected as a whole.
                const isSelected = cells.map((content) => Boolean(content) && marks.some(({ from, to }) => from < to && from <= content!.span.from && to >= content!.span.to && (from < content!.cell.room.from || to > content!.cell.room.to)));
                // The row in the picture for some of the buckets, with the line breaks of those alone. Most cells have the same breaks in many pictures.
                const written = cells.map(() => new Map<string, string>());
                const writeRow = (first: number, last: number) => {
                    const html = cells.map((content, column) => {
                        const used = new Set(starts.slice(first, last + 1).flatMap((columns) => columns?.[column].slice(1) ?? []));
                        const key = [...used].join();
                        if (!written[column].has(key)) written[column].set(key, `<div class="cell${isSelected[column] ? ' all' : ''}"><div class="text${content?.units.length === 1 ? ' lone' : ''}" style="text-align: ${alignments[column]}">${content ? writeCell(content, new Map([...breaks[column]].filter(([unit]) => used.has(unit))), isSelected[column]) : ''}</div></div>`);
                        return written[column].get(key);
                    });
                    return `<div class="row r${row}">${html.join('')}</div>`;
                };
                // The rules for the row at one width. A row of one line with its text in the middle needs none. The browser looks up a rule by the classes in its selector but not by those in an :is(), which it would try on every element.
                const writeRules = (bucket: number) => {
                    const layout = buckets[bucket].layout!;
                    const top = findTextTop(layout, row) - (row === 0 ? 1 : 0);
                    const broken = starts[bucket]!.flatMap((lines, column) => lines.slice(1).map((unit) => `.${breaks[column].get(unit)}`));
                    return `${layout.heights[row] === lineHeight && top === findPlainTop(layout) ? '' : ` .r${row} { height: ${layout.heights[row]}px; --top: ${Math.max(0, top)}px; --tall: ${layout.heights[row] - Math.max(0, top) - (row === 0 ? 4 : 3)}px;${top < 0 ? ` .text { margin-top: ${top}px; }` : ''} }`}${broken.length > 0 ? ` ${broken.join()} { display: block; &.gap { display: inline-block; width: 0; } }` : ''}`;
                };
                // The text of a cell is cut into pieces at every unit that starts a line at some width, so a piece stays on one line at every width.
                const pieces = breaks.map((units) => [0, ...[...units.keys()].sort((a, b) => a - b)]);
                return { writeRow, writeRules, starts, pieces, hasSelection: cells.some((content, column) => isSelected[column] || (content?.hasEnd && marks.some(({ from, to }) => from < to && from < content.cell.room.to && to > content.cell.room.from))) };
            });

            const line = 'color-mix(in srgb, currentColor 30%, transparent)';
            // A bar for each > of a quote, because the picture covers the bars that the lines of the quote have.
            const bars = [...prefix].flatMap((char, i) => (char === '>' ? [`<div class="bar" style="left: ${countColumns(prefix.slice(0, i), tabSize)}ch"></div>`] : [])).join('');
            // A list item can start with the table, and the picture covers its bullet or number too.
            const listMarks = [...prefix.matchAll(/(?:[-*+]|\d+[.)])(?=\s)/g)].map(({ 0: mark, index }) => `<div class="mark r0" style="left: ${countColumns(prefix.slice(0, index), tabSize) - indent}ch">${mark.length > 1 ? mark : '•'}</div>`).join('');
            // The page of a picture is as wide as the text of the editor from the start of the table on, so that the page picks a layout by that width.
            const page = `.page { container-type: inline-size; margin: 0 ${rightMargin}px 0 ${indent}ch; color: ${foreground}; font: ${fontSize}px ${fontFamily}; -webkit-font-smoothing: antialiased; }`;
            const style = `
                ${page}
                .band { position: relative; height: 0; margin: 0 -${rightMargin}px 0 -${indent}ch; overflow: hidden; background: ${background}; }
                .bar { position: absolute; top: 0; bottom: 0; border-left: 3px solid color-mix(in srgb, ${foreground} 55%, transparent); }
                .table { position: absolute; left: ${indent}ch; right: ${rightMargin}px; }
                .row { display: grid; box-sizing: border-box; height: ${lineHeight}px; grid-template-columns: var(--columns); width: max-content; overflow: hidden; border: solid ${line}; border-width: 0 1px 1px 0; }
                .r0 { border-top-width: 1px; font-weight: bold; }
                .mark { position: absolute; top: 1px; padding-top: var(--top); font-weight: normal; color: ${muted}; }
                .cell { border-left: 1px solid ${line}; padding: var(--top) var(--space) 0; overflow: hidden; }
                .text { white-space: pre; }
                .text:not(.lone) { --tall: var(--room); }
                .code { background: color-mix(in srgb, ${foreground} 8%, transparent); border-radius: 3px; }
                .all, .sel { background: ${selection}; }
                .sel { display: inline-block; }
                .away .all, .away .sel { background: ${inactiveSelection}; }
                b { display: inline-block; width: 1ch; font-weight: inherit; text-align: center; }
                .wide { width: 2ch; }
                i { height: 0; overflow: hidden; font-style: inherit; }`;
            const blink = { blink: 'blink 1s step-end infinite', smooth: 'fade 0.5s ease-in-out infinite alternate', phase: 'fade 0.5s ease-in-out infinite alternate', expand: 'fade 0.5s ease-in-out infinite alternate' }[cursorBlinking] ?? 'none';
            const caretStyle = `
                ${page}
                .page { position: relative; height: 100%; }
                u { display: none; position: absolute; width: ${cursorWidth}px; background: ${cursor}; animation: ${blink}; }
                @keyframes blink { 50% { opacity: 0; } }
                @keyframes fade { 0%, 20% { opacity: 1; } 60%, 100% { opacity: 0; } }`;

            // The narrowest editor that draws the table. A line of the editor can start at more places of the source there than in any wider one.
            const narrowest = buckets.find(({ layout }) => layout);
            const encode = (page: string, attributes: string) => `url("data:image/svg+xml;base64,${Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg"><foreignObject width="100%" height="100%"><div xmlns="http://www.w3.org/1999/xhtml" ${attributes}>${page}</div></foreignObject></svg>`).toString('base64')}")`;

            const drawPart = (part: number) => {
                const first = part * PART_SIZE;
                const last = Math.min(first + PART_SIZE, contents.length) - 1;
                const spans = buckets.map(({ counts, ends, layout }) => layout && { top: (ends[first] - counts[first]) * lineHeight, bottom: ends[last] * lineHeight });
                // The rows share their height, so over the lines of these rows there can be others.
                let [from, to] = [first, last];
                for (const [i, { layout }] of buckets.entries()) {
                    if (!layout) continue;
                    from = Math.min(from, layout.tops.findIndex((top, row) => top + layout.heights[row] > spans[i]!.top));
                    while (layout.tops[to + 1] < spans[i]!.bottom) to++;
                }
                const shown = contents.slice(from, to + 1).map((_cells, i) => readRow(from + i));
                const height = sourceLines.slice(first, last + 1).flat().reduce((sum, lines) => sum + lines[minColumns - 1], 0) * lineHeight;
                const bucketRules = buckets.map(({ layout }, i) => layout && `.band { height: ${spans[i]!.bottom - spans[i]!.top}px; } .table { top: ${layout.tops[from] - spans[i]!.top}px; line-height: ${layout.lineHeight}px; --columns: ${layout.widths.map((width) => `calc(${width + layout.padding}ch + 1px)`).join(' ')}; --space: ${layout.padding / 2}ch; --room: ${layout.lineHeight - (isClose(layout.lineHeight) ? 2 : 1)}px; --top: ${findPlainTop(layout)}px; --tall: ${lineHeight - findPlainTop(layout) - 3}px; }${shown.map(({ writeRules }) => writeRules(i)).join('')}`);
                const pictures = pictureWidths.flatMap((columns, k) => {
                    const firstBucket = buckets.findIndex((bucket) => bucket.columns === columns);
                    const lastBucket = k + 1 < pictureWidths.length ? buckets.findIndex((bucket) => bucket.columns === pictureWidths[k + 1]) - 1 : buckets.length - 1;
                    // The first and the last bucket of a picture have no limit outward, so it is never empty.
                    const rules = bucketRules.map((_rule, i) => bucketRules[Math.min(Math.max(i, firstBucket), lastBucket)]);
                    if (!rules.some(Boolean)) return [];
                    const body = `<style>${escapeXml(style + writePage(rules, height))}</style><div class="page"><div class="band">${bars}<div class="table">${from === 0 ? listMarks : ''}${shown.map(({ writeRow }) => writeRow(firstBucket, lastBucket)).join('')}</div></div></div>`;
                    // While the editor is not the place that keys go to, a selection is pale.
                    const away = shown.some(({ hasSelection }) => hasSelection) ? ` .view-overlays:not(.focused) & { background-image: ${encode(body, 'class="away"')}; }` : '';
                    return [`.cdr:is(<part ${id} ${part}>):not(&) { @container ${limitEditor(firstBucket, lastBucket)} { background-image: ${encode(body, '')};${away} } }`];
                });
                // The lines of each row and the lines above it in the picture, which styleRowPicture reads. The picture is as tall as the rows can get, and the page in it fills only the lines that they take at its width.
                const slices = writeLimits(mergeBuckets(buckets.map((bucket, i) => bucket.layout && `${bucket.counts.slice(first, last + 1).map((count, k) => `--o${k}: ${bucket.ends[first + k] - count - bucket.ends[first] + bucket.counts[first]}; --n${k}: ${count};`).join(' ')} --right: calc(${writeRight(bucket.layout)}); ${last === contents.length - 1 ? `--foot${last - first}: ${bucket.ends[last] * lineHeight - bucket.layout.tops[last] - bucket.layout.heights[last]}px;` : ''} ${growPicture(bucket, i)}`)));
                return [`.cdr:is(<part ${id} ${part}>):not(&) { --left: ${indent}ch;${last === contents.length - 1 ? ` --last${last - first}: --markdown-table-${id}-end;` : ''} background-size: 100% calc(${height}px + var(--taller, 0px));${slices} } ${metrics.styleContainer('.view-overlays', `<part ${id} ${part}>`)}`, ...pictures];
            };

            // A piece whose source is in this line of the editor as a whole, at every width of the bucket, and so in no other line of the row.
            const findPiece = (row: number, line: number, bucket: number) => {
                const { from, lines: [source] } = table.rows[row];
                const breakSource = createSourceBreaker(source, tabSize);
                const [narrow, wide] = [buckets[bucket].columns, (buckets[bucket + 1]?.columns ?? maxColumns + 1) - 1].map((columns) => breakSource(findWrapColumn(columns)));
                const lineFrom = text.lastIndexOf('\n', from - 1) + 1;
                for (const [column, pieces] of readRow(row).pieces.entries()) {
                    const units = contents[row][column]?.units ?? [];
                    const piece = pieces.findIndex((first, k) => units.length > 0 && units[first].at >= lineFrom + wide[line] && units[(pieces[k + 1] ?? units.length) - 1].end <= lineFrom + (narrow[line + 1] ?? source.length));
                    if (piece >= 0) return `<piece ${column} ${piece}>`;
                }
                return undefined;
            };

            const drawRow = (row: number) => {
                const cells = contents[row];
                // The source of a piece is the click target for it, and each width says where the pieces are.
                const { starts, pieces } = readRow(row);
                // The columns in front of each unit of each cell.
                const positions = cells.map((content) => (content?.units ?? []).reduce((sums, { width }) => [...sums, sums.at(-1)! + width], [0]));
                const lastCell = cells.filter(Boolean).length - 1;
                const bucketPlaces: (string | undefined)[] = [];
                // VS Code takes a click to the nearest place that it can measure. The place in front of the last pipe, where the text can end, is for clicks in the cell, and the one behind the pipe stands for a button. Where no space is between the two, both measure the same, so that a click on either stays where it is. Behind a hidden symbol, the place where the text can end measures a little further left, so there the one for the button is 2 pixels to the left as well.
                const tails: (string | undefined)[] = [];
                const isTight = lastCell >= 0 && cells[lastCell]!.span.to === table.rows[row].cells[lastCell].room.to;
                // The cursors of the row, each in front of a unit of its cell, and where the picture of the cursors draws them at each width: as far below the top of the lines of the row as top says, and as far above their bottom as bottom says.
                const carets = cells.flatMap((content, column) => (content?.hasEnd ? findCarets(content.cell, content.units).map((slot) => ({ column, slot })) : []));
                const caretSpots: ({ top: number; bottom: number; left: string; height: number }[] | undefined)[] = [];
                // The lines of the editor whose middle is close to the middle of a line of text with a cursor, at each width.
                const openLines: (string | undefined)[] = [];
                // What depends on the widths of the columns alone: the lines of text, and where the columns and the pieces are from left to right.
                const readShape = remember((shape) => {
                    const { widths, padding } = buckets[shape].layout!;
                    // The last cell of the row reaches to the right end of the editor.
                    const lefts = [...widths, 0].map((_width, column) => `--l${column}: ${column > lastCell ? '200000px' : `calc(${indent + widths.slice(0, column).reduce((sum, width) => sum + width + padding, 0)}ch + ${column}px)`};`);
                    // The units of a line of text of a cell that are drawn, the columns that stay free beside them, and how many of those the alignment puts in front.
                    const measureLine = (column: number, line: number) => {
                        const units = cells[column]!.units;
                        const cellStarts = starts[shape]![column];
                        const start = cellStarts[line];
                        let end = cellStarts[line + 1] ?? units.length;
                        // The spaces in front of a line break are not drawn.
                        if (line + 1 < cellStarts.length) while (end > start && units[end - 1].isSpace) end--;
                        // A line that is too wide for its column starts at the left edge.
                        const free = Math.max(0, widths[column] - (positions[column][end] - positions[column][start]));
                        return { start, end, free, shift: { left: 0, center: free / 2, right: free }[alignments[column]] };
                    };
                    const findLine = (column: number, unit: number) => starts[shape]![column].filter((start) => start <= unit).length - 1;
                    const piecePlaces = starts[shape]!.flatMap((cellStarts, column) => {
                        const content = cells[column];
                        const units = content?.units ?? [];
                        if (units.length === 0) return [];
                        return pieces[column].flatMap((piece, k) => {
                            const line = findLine(column, piece);
                            const { start, free, shift } = measureLine(column, line);
                            const isLast = (pieces[column][k + 1] ?? units.length) === (cellStarts[line + 1] ?? units.length);
                            // Where the piece is, as one number: twice the columns in front of it on its line, then whether it starts and whether it ends its line and whether that line is the first and the last of the cell, then its line. The first line of a cell reaches up to the top of the row, and the last line down to its bottom. styleTarget reads them.
                            const place = ((((line * 2 + Number(line + 1 === cellStarts.length)) * 2 + Number(line === 0)) * 2 + Number(isLast)) * 2 + Number(piece === start)) * 4096 + (positions[column][piece] - positions[column][start] + shift) * 2;
                            // The columns that stay free behind the line of the piece.
                            const room = column === lastCell ? 30000 : free - shift;
                            return [`--v${column}-${k}: ${place};`, ...(isLast && room > 0 ? [`--w${column}-${k}: ${room};`] : [])];
                        });
                    });
                    return { places: `--pad: ${padding / 2}; ${[...lefts, ...piecePlaces].join(' ')}`, measureLine, findLine };
                });
                for (const [i, { counts, ends, layout, shape }] of buckets.entries()) {
                    if (!layout) continue;
                    const { places, measureLine, findLine } = readShape(shape);
                    const { widths, padding } = layout;
                    const height = counts[row] * lineHeight;
                    const top = ends[row] * lineHeight - height;
                    const textTop = findTextTop(layout, row);
                    const rowTop = layout.tops[row] - top;
                    // What a click target needs to find its place: how many pixels the lines of the row reach above the last of them, where the row is below their top, where each column starts, and where each piece is. The browser checks every element of the row against every rule of the row, so each width has one rule for all of these.
                    bucketPlaces[i] = `--n: ${height - lineHeight}; --tt: ${rowTop}px; --g: ${layout.heights[row]}px; --y: ${textTop}px; --h: ${layout.lineHeight}px; ${places}`;
                    if (isTight) {
                        const { units } = cells[lastCell]!;
                        const { start, end, shift } = units.length > 0 ? measureLine(lastCell, findLine(lastCell, units.length - 1)) : { start: 0, end: 0, shift: 0 };
                        tails[i] = `--tail: calc(${indent + widths.slice(0, lastCell).reduce((sum, width) => sum + width + padding, 0) + padding / 2 + shift + positions[lastCell][end] - positions[lastCell][start]}ch + ${lastCell + (units.length > 0 && units.at(-1)!.end < cells[lastCell]!.span.to ? -1 : 1)}px);`;
                    }
                    caretSpots[i] = carets.map(({ column, slot }) => {
                        const line = findLine(column, slot);
                        const { start, end, shift } = measureLine(column, line);
                        const top = rowTop + textTop + line * layout.lineHeight;
                        // The text of a cell starts behind the lines to the left of the columns up to its own, and behind half the space between two columns.
                        const columns = widths.slice(0, column).reduce((sum, width) => sum + width + padding, 0) + padding / 2 + shift + positions[column][Math.min(slot, end)] - positions[column][start];
                        return { top, bottom: height - top, left: `calc(${columns}ch + ${column + 1}px)`, height: layout.lineHeight };
                    });
                    openLines[i] = [...new Set(carets.flatMap(({ column, slot }) => {
                        const middle = rowTop + textTop + (findLine(column, slot) + 0.5) * layout.lineHeight;
                        const below = Math.round((middle - half) / lineHeight);
                        const index = top / lineHeight + below;
                        const other = ends.findIndex((end) => end > index);
                        if (Math.abs(below * lineHeight + half - middle) > layout.lineHeight / 4 || index < 0 || other === -1) return [];
                        // A line of the editor has no name. It is known by the row whose source it holds, by the target for a whole row that the first and the last line of a row hold, and by a piece where there are several lines in between.
                        const source = `> span > <row ${id} ${other}>`;
                        if (counts[other] === 1) return [`:has(${source})`];
                        if (index === ends[other] - counts[other]) return [`:has(${source}<start>)`];
                        if (index === ends[other] - 1) return [`:has(${source}<end>)`];
                        if (counts[other] === 3) return [`:has(${source}):not(:has(> span > :is(<start>, <end>)))`];
                        const piece = findPiece(other, index - ends[other] + counts[other], i);
                        return piece ? [`:has(${source}${piece})`] : [];
                    }))].map((line) => `.view-lines:active .view-line${line}:not(&)::before`).join() || undefined;
                }

                // The text of a row can be drawn above or below the lines of its source, so the picture of the cursors is as tall as it takes to hold them at every width. While the editor is not the place that keys go to, no cursor is drawn.
                const drawCarets = (edge: 'top' | 'bottom') => {
                    const spots = caretSpots.map((bucket) => bucket?.map(({ top, bottom, left, height: caretHeight }) => ({ top: edge === 'top' ? top : -bottom, left, height: caretHeight })));
                    const first = Math.min(...spots.flatMap((bucket) => bucket ?? []).map(({ top }) => top));
                    const last = Math.max(...spots.flatMap((bucket) => bucket ?? []).map((spot) => spot.top + spot.height));
                    const places = writePage(spots.map((bucket) => bucket?.map(({ top, left, height: caretHeight }, caret) => `.c${caret} { display: block; left: ${left}; top: ${top - first}px; height: ${caretHeight}px; }`).join(' ')), last - first);
                    const picture = encode(`<style>${escapeXml(caretStyle + places)}</style><div class="page">${carets.map((_caret, caret) => `<u class="c${caret}"></u>`).join('')}</div>`, 'style="height: 100%"');
                    return `z-index: 2; pointer-events: none; left: 0 !important; width: var(--wide, 100cqw) !important; top: ${(edge === 'top' ? 0 : lineHeight) + first}px; height: ${last - first}px !important; background: ${picture} 0 0 / 100% calc(100% + var(--taller, 0px)) no-repeat;${writeLimits(mergeBuckets(buckets.map((bucket, i) => growPicture(bucket, i) || undefined)))} .view-overlays:not(.focused) & { background-image: none; }${edge === 'top' ? '' : ` display: var(${nameAnchor(id, row, 'hidden')}, block);`}`;
                };

                const { from, to, lines } = table.rows[row];
                const lineFrom = text.lastIndexOf('\n', from - 1) + 1;
                const lineStarts = narrowest ? findLineStarts(lines[0], findWrapColumn(narrowest.columns), tabSize) : [];
                const targets: ClickTarget[] = [];
                const addTarget = (start: number, end: number, key: string) => targets.push({ from: start - from, to: end - from, key });
                for (const [column, content] of cells.entries()) {
                    if (!content) continue;
                    const { units } = content;
                    for (const { kind, from, to } of table.rows[row].cells[column].inside) if (kind === 'image') addTarget(from, to, 'picture');
                    // A cell without text is one box.
                    if (units.length === 0) {
                        const place = content.span.from;
                        for (const key of ['marker 0', `cell ${column}`]) addTarget(place, place, key);
                        if (place === from + 1 || place === to - 1) addTarget(place - 1, place + 1, `edge ${column} 0`);
                    } else pieces[column].forEach((first, k) => {
                        const next = pieces[column][k + 1] ?? units.length;
                        // The stretches of source that are drawn, each with the columns in front of it in the piece.
                        const parts = units.slice(first, next).flatMap(({ at, end, width, target }, i) => {
                            const q = positions[column][first + i] - positions[column][first];
                            if (target === 'halves') return [{ from: at, to: at + 1, q, key: `front ${width}` }, { from: end - 1, to: end, q: q + width / 2, key: `back ${width}` }];
                            return [{ from: at, to: end, q, key: target === 'box' ? `box ${width}` : undefined }];
                        });
                        const [pieceFrom, pieceTo] = [parts[0].from, parts.at(-1)!.to];
                        // The symbols that are hidden in front of the text of a piece belong to the piece, and so do the ones behind the text of the cell.
                        const source = { from: k === 0 ? content.span.from : units[first - 1].end, to: next === units.length ? content.span.to : pieceTo };
                        // The hidden symbols of the piece, each with the columns in front of it in the piece.
                        const symbols = Array.from({ length: next - first + 1 }, (_unit, i) => ({ from: i === 0 ? source.from : units[first + i - 1].end, to: first + i === next ? source.to : units[first + i].at, q: positions[column][first + i] - positions[column][first] })).filter((symbol) => symbol.from < symbol.to);
                        // The last character of the symbol behind the text of a cell takes the clicks in the room behind the text, so that they land behind the symbol.
                        const closing = next === units.length ? symbols.find((symbol) => symbol.from === pieceTo) : undefined;
                        // VS Code takes a click to the nearest place that it can measure, so the place behind the text of a cell must measure where the text ends, and the ones after it nowhere. The character behind the text, a space or a pipe, belongs to the piece as well for that, and the rest up to the next cell is gone.
                        const hasNext = next === units.length && /[ \t|]/.test(text[source.to] ?? '');
                        addTarget(source.from, hasNext ? source.to + 1 : source.to, `piece ${column} ${k}`);
                        // A target for the whole row stands behind the first or in front of the last character of the row. Between two pieces it is in none of them.
                        if (pieceFrom === from + 1 || pieceFrom === to - 1) addTarget(pieceFrom - 1, pieceFrom + 1, `edge ${column} ${k}`);
                        if (hasNext) {
                            addTarget(source.to, source.to + 1, `symbol ${(positions[column][next] - positions[column][first]) * 2}`);
                            const nextCell = cells[column + 1]?.span.from ?? 0;
                            if (source.to + 1 < nextCell) addTarget(source.to + 1, nextCell, 'rest');
                        }
                        if (k === 0 && cells[column - 1]?.span.to === source.from - 1) addTarget(source.from, symbols[0]?.from === source.from ? source.from + 1 : parts[0].to, `next ${column}`);
                        for (const symbol of symbols) {
                            const length = symbol.to - symbol.from;
                            const end = symbol === closing ? symbol.to - 1 : symbol.to;
                            if (symbol.from < end) addTarget(symbol.from, symbol.from + 1, `symbol ${symbol.q * 2}${length === 1 ? ' 1' : ''}`);
                            if (symbol.from + 1 < end) addTarget(symbol.from + 1, end, 'rest');
                            if (symbol === closing) for (const key of ['text', 'last', `end ${length}`]) addTarget(end, symbol.to, key);
                        }
                        // The source is laid out from the left edge of its line of the editor, and an extension cannot know where VS Code breaks that line. A marker starts the layout anew with the columns that are in front of it in the piece, so there is one at the start of the piece and at every place where a line of the editor can start.
                        const markers = new Map([[pieceFrom, 0]]);
                        for (let place = pieceFrom + 1; place < pieceTo; place++) {
                            if (!lineStarts[place - lineFrom]) continue;
                            const part = parts.find((candidate) => candidate.to > place)!;
                            markers.set(Math.max(place, part.from), part.q + Math.max(0, place - part.from));
                        }
                        if (closing && Array.from({ length: closing.to - pieceTo }, (_place, i) => pieceTo + i).some((place) => lineStarts[place - lineFrom])) markers.set(closing.to - 1, closing.q);
                        for (const [place, q] of markers) addTarget(place, place, `marker ${q * 2}`);
                        let stretchFrom = pieceFrom;
                        for (const { at, end, target } of units.slice(first, next)) if (target === 'halves' && at + 1 < end - 1) addTarget(at + 1, end - 1, 'rest');
                        for (const [i, part] of parts.entries()) {
                            if (part.key) addTarget(part.from, part.to, part.key);
                            if (symbols.some((symbol) => symbol.to === part.from)) addTarget(part.from, part.to, 'behind');
                            if (parts[i + 1]?.from === part.to) continue;
                            addTarget(stretchFrom, part.to, 'text');
                            stretchFrom = parts[i + 1]?.from ?? pieceTo;
                        }
                        // The last character of the piece that is not a space reaches to the right edge of the cell where the piece ends its line, and the spaces behind it take no room there.
                        let last = next - 1;
                        while (last >= first && units[last].isSpace) last--;
                        if (last >= first && !closing) addTarget(units[last].target === 'box' ? units[last].at : units[last].end - 1, units[last].end, 'last');
                        if (last + 1 < next && next < units.length) addTarget(units[last + 1].at, units[next - 1].end, 'gap');
                    });
                }
                // The targets say where they are from the top of the lines of the row. The last line of the row is not moved there, so its targets start further up: styleLines makes that line one pixel tall and the others none, and a percent is of that height. The lines between the first and the last are tied to the pictures of the row (--at, --ab): styleLines says how.
                const places = `--t: calc(var(--tt) - 100% * var(--n));${writeLimits(mergeBuckets(bucketPlaces))}${isTight ? ` .view-line:has(&) { ${writeLimits(mergeBuckets(tails))} }` : ''}`;
                const lineStyle = `.view-line:has(&) { --at: ${nameAnchor(id, row, 'top')}; --ab: ${nameAnchor(id, row, 'bottom')}; }
                    ${['&', ...(row > 0 && row === table.rows.length - 1 ? [`<row ${id} ${row - 1}>`] : [])].map((shown) => `.view-lines:has(> .view-line:hover > span > &) ${shown} ~ <button> { --hovered: block; }`).join(' ')}`;
                return { places, lineStyle, carets: carets.length > 0 && narrowest ? { fromTop: drawCarets('top'), fromBottom: drawCarets('bottom'), drag: writeLimits(mergeBuckets(openLines).map(({ limit, value }) => ({ limit, value: `${value} { visibility: hidden; transition-delay: 60ms; }` }))) } : undefined, targets };
            };
            return { source, columns: columnsNow, drawRow, drawPart };

            function writeCell({ cell, hasEnd, units }: { cell: TableCell; hasEnd: boolean; units: Unit[] }, breaks: Map<number, string>, isSelected: boolean): string {
                const { room } = cell;
                const selected = hasEnd && !isSelected ? marks.filter(({ from, to }) => from < to && from < room.to && to > room.from).map(({ from, to }) => [findSlot(units, Math.max(from, room.from)), findSlot(units, Math.min(to, room.to))]) : [];
                // The spaces in front of a line break take no room.
                const gaps = new Map<number, string>();
                for (const [unit, name] of breaks) for (let space = unit - 1; space >= 0 && units[space].isSpace; space--) gaps.set(space, name);
                let html = '';
                let style: string | undefined;
                let isSelecting = false;
                const closeSelection = () => {
                    if (isSelecting) html += '</span>';
                    isSelecting = false;
                };
                const closeStyle = () => {
                    closeSelection();
                    if (style) html += '</span>';
                    style = undefined;
                };
                for (let slot = 0; slot <= units.length; slot++) {
                    const unit = units[slot];
                    const nextStyle = unit && `${unit.isCode ? ' class="code"' : ''}${unit.css && ` style="${escapeXml(unit.css)}"`}`;
                    if (breaks.has(slot)) closeSelection();
                    if (nextStyle !== style) closeStyle();
                    if (breaks.has(slot)) html += `<i class="${breaks.get(slot)}"></i>`;
                    if (!unit) break;
                    if (nextStyle && !style) html += `<span${nextStyle}>`;
                    style = nextStyle;
                    const isSelected = selected.some(([from, to]) => from <= slot && slot < to);
                    // A selected stretch is a box as tall as its line, so that the lines of a selection touch.
                    if (isSelected && !isSelecting) html += '<span class="sel">';
                    else if (!isSelected) closeSelection();
                    isSelecting = isSelected;
                    html += gaps.has(slot) ? `<i class="${gaps.get(slot)} gap">${unit.html}</i>` : unit.html;
                }
                closeStyle();
                return html;
            }

            // The places in front of the units of a cell where a cursor is.
            function findCarets({ room }: TableCell, units: Unit[]): number[] {
                return marks.filter(({ active }) => room.from <= active && active <= room.to).map(({ active }) => findSlot(units, active));
            }

            function findSlot(units: Unit[], offset: number): number {
                const slot = units.findIndex(({ at }) => at >= offset);
                return slot < 0 ? units.length : slot;
            }
        }

        function readCell(cell: TableCell, { from, to }: Span, touching: Span[], rowColors: CodeToken[]): Unit[] {
            const { inside } = cell;
            const spans = touching.map((cursor) => growToSymbols(cursor, inside));
            const isTouched = (span: Span) => spans.some((cursor) => cursor.from <= span.to && cursor.to >= span.from);
            // What a cursor touches shows as it is written.
            const drawn = inside.filter(({ source }) => !source || !isTouched(source));
            const colors = rowColors.filter((token) => token.from < to && token.to > from);
            const edges = [...new Set([from, to, ...[...inside, ...colors].flatMap((span) => [span.from, span.to])])].filter((edge) => edge >= from && edge <= to).sort((a, b) => a - b);
            const units: Unit[] = [];
            for (const [i, start] of edges.slice(0, -1).entries()) {
                const around = drawn.filter((markup) => markup.from <= start && start < markup.to);
                const has = (kind: string) => around.some((markup) => markup.kind === kind);
                const formulaMarkup = around.find(({ kind }) => kind === 'formula');
                const formula = formulaMarkup && formulas?.render(formulaMarkup.tex!, false);
                if (formula) {
                    if (formulaMarkup!.from !== start) continue;
                    const { css, width, height, depth } = formatInlineFormula(formula, Infinity);
                    // A column is about 0.6 em in the fonts people use for code. A formula that is taller than a line shrinks to it. One that is a little wider than its columns reaches over them by up to 0.15 columns on each side, such as a single letter, or shrinks to them, which leaves less empty space next to it.
                    const wanted = Math.min(1, metrics.lineHeight / metrics.fontSize / height) * width / 0.6;
                    const columns = Math.ceil(Math.min(wanted * 0.95, wanted - 0.3));
                    const size = `min(1em, var(--tall) / ${height}, ${columns + 0.3}ch / ${width})`;
                    // A row cuts off what hangs out of it, so a formula that reaches far above or below its line moves into the row. A formula that is alone in its cell can take all of the row below the top of its line, and one with text around it only its line. The middle of a line is about 0.35 em above the bottom of its letters, and browsers round that down.
                    const middle = '(0.35em - 0.5px)';
                    const top = `max(${height - depth} * ${size} - var(--room) / 2 - ${middle}, min(0px, var(--tall) - var(--room) / 2 - ${middle} - ${depth} * ${size}))`;
                    units.push({ at: start, end: formulaMarkup!.to, width: columns, target: 'halves', html: `<b style="width: ${columns}ch; position: relative; top: ${top}"><span style="font-size: ${size}; ${escapeXml(css)} max-width: none; margin-left: -1em; margin-right: -1em;"></span></b>`, css: '', isCode: false });
                    continue;
                }
                if (around.some((markup) => markup.kind === 'image' && markup.from === start)) units.push({ at: start, end: start + 2, width: 2, target: 'text', html: '<b>▣</b> ', css: `color: ${link}`, isCode: false });
                if (has('hidden')) continue;
                // A row is as tall as its source, which a line break does not change, so it shows as a sign.
                if (has('lineBreak')) {
                    const { from: at, to: end } = around.find(({ kind }) => kind === 'lineBreak')!;
                    if (at === start) units.push({ at, end, width: 2, target: 'halves', html: '<b class="wide">↵</b>', css: 'opacity: 0.55', isCode: false });
                    continue;
                }
                // Many themes make quotes a gray that is hard to read.
                const color = table.isInQuote && around.length === 0 ? undefined : colors.find((token) => token.from <= start && start < token.to);
                const css = [
                    has('link') ? `color: ${link}` : color && `color: ${color.color}`,
                    (has('strong') || color?.isBold) && 'font-weight: bold',
                    (has('emphasis') || color?.isItalic) && 'font-style: italic',
                    (has('link') || has('strikethrough')) && `text-decoration: ${has('link') ? 'underline' : ''} ${has('strikethrough') ? 'line-through' : ''}; text-underline-offset: 0.2em`,
                ].filter(Boolean).join('; ');
                for (const { segment, index } of segmenter.segment(text.slice(start, edges[i + 1]))) {
                    const at = start + index;
                    // A pipe with a backslash in front is a pipe in the text of the cell.
                    if (segment === '\\' && text[at + 1] === '|' && !isTouched({ from: at, to: at + 2 })) continue;
                    const width = measureCharacter(segment);
                    const isSpace = /^\s+$/.test(segment);
                    // Only the letters and signs of English are sure to be one column wide, so every other character gets a box of its width.
                    const isPlain = /^[!-~]$/.test(segment);
                    const html = isSpace ? ' ' : isPlain ? escapeXml(segment) : `<b${width === 2 ? ' class="wide"' : ''}>${escapeXml(segment)}</b>`;
                    // The spaces around the text of a cell are only read while an end of a selection is among them. They take room as text does, so that the cursor shows among them.
                    const isOuterSpace = isSpace && (at < cell.from || at >= cell.to);
                    // The last character that is drawn in front of this one, and the next one of the source.
                    const [before, after] = [text[(units.at(-1)?.end ?? cell.from) - 1], text[at + 1]];
                    // A long word can go on in the next line behind a dash or a slash, but not a short one with a slash such as TCP/IP or $20/h, not in the middle of a date, a number such as 3/4, an arrow or an option such as --dry-run, and not right behind the ~ or the dots that a path starts with.
                    const isShort = () => /[^\s|]*$/.exec(text.slice(cell.from, at))![0].length + /^[^\s|]*/.exec(text.slice(at, cell.to))![0].length <= 12;
                    const isBreak = /[/-]/.test(segment) && !(segment === '/' && isShort()) && !/[\s|([{"'<-]/.test(before) && !/[/>-]/.test(after) && !(/\d/.test(after) && (segment === '-' || /\d/.test(before))) && !/(^|[\s|([{"'`])(-[^\s|`]*|[.~]+)$/.test(text.slice(cell.from, at));
                    units.push({ at, end: at + segment.length, width, isSpace: isSpace && !isOuterSpace, canBreakAfter: isBreak || isOuterSpace, target: isPlain || segment === ' ' ? 'text' : 'box', html, css, isCode: has('inlineCode') });
                }
            }
            return units;
        }
    };
}

// The CSS for what is over the first or the last line of a row: the stretch of the picture of its part that lies over the lines of the row (--n), below the ones above it (--o). VS Code draws only what belongs to a line in view, so together the two keep the lines covered while one end of the row is scrolled out. Being in front covers the real cursor and the marks that a search leaves on the hidden source, and clicks pass through. The name is for the lines of the row that styleLines ties to the picture. A box over the cells has names for the buttons at the edges of the table, and ends above the space that the last row can leave free (--foot). Which row is the last one can change while its picture stays, so that comes from the rule for its part (--last).
export function styleRowPicture(id: number, row: number, edge: 'top' | 'bottom', lineHeight: number): string {
    const [lines, above] = [`var(--n${row % PART_SIZE}, 0)`, `var(--o${row % PART_SIZE}, 0)`];
    return `anchor-name: ${nameAnchor(id, row, edge)}; z-index: 1; pointer-events: none; left: 0 !important; width: var(--wide, 100cqw) !important; top: ${edge === 'top' ? '0' : `calc((1 - ${lines}) * ${lineHeight}px)`}; height: calc(${lines} * ${lineHeight}px) !important; background-position: 0 calc(${above} * -${lineHeight}px); background-repeat: no-repeat; &::after { content: ''; position: absolute; left: var(--left); top: 0; width: calc(var(--right) - var(--left)); bottom: var(--foot${row % PART_SIZE}, 0); anchor-name: --markdown-table-${id}, ${row === 0 ? `--markdown-table-${id}-start, ` : ''}var(--last${row % PART_SIZE}, --markdown-table-${id}); }${edge === 'top' ? '' : ` display: var(${nameAnchor(id, row, 'hidden')}, block); .view-overlays:has(<top>):not(&) { ${nameAnchor(id, row, 'hidden')}: none; }`}`;
}

// The names of the two pictures of a row, and the name in which the layer of the pictures says that the second one is hidden. Of two pictures that draw the same, the one from the last line of a row is there only while the one from its first line, <top>, is out of view. A rule that starts at the layer and ends at a picture would make the browser check every picture again after each change of a line.
function nameAnchor(id: number, row: number, edge: 'top' | 'bottom' | 'hidden'): string {
    return `--markdown-table-${id}-${row}-${edge}`;
}

// The CSS of one kind of click target, and the rules that it needs outside of its own elements, which name the kind and the marker at the start of a piece. The source of a cell is its own click target: the row moves its lines of the editor to the top of its picture, and each stretch of source that is drawn lies invisibly over its drawn text, where VS Code finds the character under the mouse. A stretch gets from its row where the row and the columns are (--t, --g, --y, --h, --pad, --l, --f, --b, --m), and from its piece where the piece is (--v, which the row writes as one number, and --w for the columns that stay free behind its line).
export function styleTarget(key: string): { source?: string; before?: string; rules?: (target: string, nameTarget: (key: string) => string) => string } {
    const [kind, ...numbers] = key.split(' ');
    const [first, second] = numbers.map(Number);
    const read = (divisor: number, size: number) => `mod(round(down, calc(var(--v) / ${divisor}), 1), ${size})`;
    const [isStart, isLast, isOnFirst, isOnLast] = [read(4096, 2), read(8192, 2), read(16384, 2), read(32768, 2)];
    // The rules apply only where the row is drawn, which the row says in --d. A rule that changes a stretch of text names its line too, so that it counts for more than the rule for all text.
    const drawn = (css: string) => `@container style(--d: block) { ${css} }`;
    const change = (css: string) => drawn(`.view-line > span > &:not(:empty) { ${css} }`);
    const tooltip = '.overflowingContentWidgets > [widgetid="editor.contrib.resizableContentHoverWidget"]';
    switch (kind) {
        // A stretch of drawn source. It is a box of its own on the line of text of its piece, one pixel larger than the text to the left and at the bottom: a point on the edge between two boxes would hit neither as text. The mouse on it puts it in front of its neighbors.
        case 'text': return {
            source: drawn(`.view-line &:not(:empty) {
                --isOnFirst: ${isOnFirst};
                --line: round(down, calc(var(--v) / 65536), 1);
                display: inline-block;
                position: relative;
                left: var(--x);
                top: calc(var(--t) + (1 - var(--isOnFirst)) * var(--y) + var(--line) * var(--h));
                height: 1lh;
                margin: 0 calc(0px - var(--lp, 0px)) -1lh calc(-1px - var(--fp, 0px));
                padding: 0 var(--lp, 0px) 0 calc(1px + var(--fp, 0px));
                border: 0 !important;
                background: none !important;
                color: transparent !important;
                font-size: var(--f) !important;
                line-height: calc(var(--h) + 1px + var(--isOnFirst) * var(--y) + ${isOnLast} * (var(--g) - var(--y) - (var(--line) + 1) * var(--h)));
                vertical-align: top;
                z-index: 2;
                clip-path: inset(0);
                pointer-events: auto;
                &:hover { z-index: 3; }
            }`),
            // The first stretch of a piece that starts its line reaches to the left edge of the cell. The target for the whole row can be between the two.
            // VS Code puts its tooltip for a link next to the source of the link, which can be right over the drawn link, where it takes the clicks. So none shows in a table, except the one with the preview of a picture, also in the moment after the mouse leaves the link, when VS Code still keeps it. One that just appeared lets the mouse through, until the browser has looked again at what is under the mouse.
            rules: (target, nameTarget) => `${drawn(`:is(${nameTarget('marker 0')}, ${nameTarget('marker 0')} + :empty) + ${target}:not(:empty):not(&) { --fp: calc(${isStart} * (var(--x) - var(--e))); }`)}
                ${tooltip}:not(&) { transition: opacity 0s 0.5s, pointer-events 0s 0.5s allow-discrete; }
                ${tooltip} > .monaco-hover:not(&) { transition: pointer-events 0s 0.1s allow-discrete; @starting-style { pointer-events: none; } }
                .monaco-editor:has(${target}:is(.detected-link, .detected-link-active):not(${nameTarget('picture')}):hover) > ${tooltip}:not(&) { opacity: 0; pointer-events: none; transition: none; }`,
        };
        // The place between two pieces, where the second one starts. The numbers are the ones of that piece. A cell without text has no pieces.
        case 'edge': return { source: `--next: calc(var(--l${first}) + 1px + (var(--pad) + mod(var(--v${first}-${second}, 0), 4096) / 2) * 1ch);` };
        // The whole source of a piece, drawn or not. The numbers are its column and its place among the pieces of its cell. Its text is drawn from --x on.
        case 'piece': return { source: `--v: var(--v${first}-${second}); --w: var(--w${first}-${second}, 0); --l: var(--l${first}); --e: ${first === 0 ? '0px' : `var(--l${first})`}; --x: calc(var(--l) + 1px + (var(--pad) + mod(var(--v), 4096) / 2) * 1ch);` };
        // The first character of a hidden symbol. VS Code takes a click to the nearest place that it can measure, so the place in front of a symbol measures where the symbol is in the drawn text, and not where its source is laid out. The numbers are twice the columns in front of the symbol in its piece, and whether the symbol is one character long: the place behind such a symbol is one more that VS Code can measure, and the two must not measure the same, so the symbol is almost a pixel to the left.
        case 'symbol': return { source: change(`position: absolute; left: calc(var(--x) + ${first / 2}ch${second ? ' - 0.9px' : ''}); top: 0; width: 0; height: 0; overflow: hidden; font-size: var(--f) !important;`) };
        // Source that a click must not land in, such as the other characters of a hidden symbol. VS Code cannot measure a place among them.
        case 'rest': return { source: change('display: none;') };
        // The last character of the hidden symbol behind the text of a cell, as a box of no width that reaches over the room behind the text as the last character of a piece does. It starts a little less than half a pixel inside the text, so that a pixel belongs to the last character of the text when most of it is on that character. A click in the box is behind the character of the symbol, which is behind the symbol. VS Code takes such a click back to the place in front of the character when that place measures at the click or to the right of it, so the character is to the left of the box. The number is the length of the symbol. A character that is the whole symbol is a little more than a pixel to the left, because the place in front of it is the place behind the text, and the last character of a longer symbol is far to the left.
        case 'end': return { source: change(`width: 0; margin-left: -0.4px; padding-left: 0; overflow: hidden; letter-spacing: -1ch; text-indent: ${first === 1 ? '-1.25px' : '-99999px'};`) };
        // The first drawn character behind a hidden symbol, half a pixel to the right, with its right edge where it was. A box reaches one pixel into the box to its left, and at a symbol that pixel is the last one of another place, so this box reaches only half a pixel: a pixel then belongs to the character that most of it is on. The half pixel also keeps the places in front of a symbol of one character and behind it apart: VS Code rounds what it measures to whole pixels, and on a line of plain English it moves a place by up to a pixel to where a letter of the normal width would be.
        case 'behind': return { source: change('left: calc(var(--x) + 0.5px); clip-path: inset(0 0.5px 0 0);') };
        // The source of a picture. It has no look of its own.
        case 'picture': return { source: '--picture: 1;' };
        // A place where the layout of the source starts anew. The number is twice the columns in front of the place in its piece.
        case 'marker': return { before: `content: '\\A\\200B'; display: var(--i, none); padding-right: ${first / 2}ch; font-size: var(--f); vertical-align: top; white-space: pre;` };
        // A character that may not be one column wide, in a box of the width that it has in the picture. The number is that width in columns.
        case 'box': return { source: change(`display: inline-flex; justify-content: center; width: ${first}ch; overflow: hidden;`) };
        // The first and the last character of the source of a formula, each as wide as half the formula, so that a click on a half puts the cursor on that side of the formula. The first character is stretched to the whole width of the formula, so a click on the half that shows is in front of it. The last one is far to the left, so a click is behind it. The number is the width of the formula in columns.
        case 'front': return { source: change(`width: ${first / 2}ch; overflow: hidden; letter-spacing: ${first - 1}ch;`) };
        case 'back': return { source: change(`width: 0; padding-right: calc(var(--lp, 0px) + ${first / 2}ch); overflow: hidden; text-indent: -99999px;`) };
        // The last character of a piece that is not a space. Where the piece ends its line, it reaches to the right edge of the cell.
        case 'last': return { source: change(`--lp: calc(${isLast} * min((var(--w) + var(--pad)) * 1ch, 99999px));`) };
        // The first character of a cell right behind the pipe of the cell before it. The number is its column. VS Code takes a click to the nearest place that it can measure, so a click in the room behind the text of the cell before could land here. While the mouse is on that cell, the character is out of reach.
        case 'next': return { source: '', rules: (target, nameTarget) => drawn(`.view-line > span > :is(${nameTarget('last')}, ${nameTarget(`cell ${first - 1}`)}):hover ~ ${target}:not(:empty):not(&) { left: -99999px; }`) };
        // The spaces at the end of a piece. Where the piece ends its line, they are not drawn and take no room.
        case 'gap': return { source: change(`max-width: calc((1 - ${isLast}) * 99999px); margin-left: calc((${isLast} - 1) * 1px); padding-left: calc((1 - ${isLast}) * 1px); overflow: hidden;`) };
        // A cell without text, as a box over the whole cell. The number is its column. VS Code scrolls to the cursor in it, whose place is the one of the element behind the box. So that element is where the text would start, from a marker on, and takes no room.
        case 'cell': {
            const left = first === 0 ? '0px' : `var(--l${first})`;
            // A marker and the target for the whole row can stand between the two. A letter that was just typed is the source of the box, and what follows it starts at its right edge.
            return { source: change('margin-right: 0 !important; letter-spacing: 0 !important;'), rules: (target) => drawn(`.view-line > span > :is(${target}, ${target} + :empty, ${target} + :empty + :empty) + :not(:empty):not(&) { --at-x: calc(var(--l${first}) + 1px + var(--pad) * 1ch); margin: 0 calc(0px - var(--at-x)) 0 var(--at-x); color: transparent !important; font-size: var(--f) !important; letter-spacing: -1ch; vertical-align: top; }`), before: `content: ''; display: var(--d, none); position: absolute; font-size: var(--f); left: ${left}; top: var(--t); width: calc(var(--l${first + 1}) - ${left}); height: var(--g); z-index: 2; pointer-events: auto;` };
        }
        default: throw new Error(`No click target is called ${kind}.`);
    }
}

// The CSS of a target for a whole row, which the first and the last line of every row hold as a box behind the whole drawn row. VS Code keeps only the lines in view, so the targets on the lines of a row that are scrolled out of view are missing, and a click on a character that is drawn in view finds this box instead. It puts the cursor one character inside that end of the source, where the extension sees it and scrolls to the row. The mouse on the box also tells the row to put its other lines in place.
export function styleRowTarget(): string {
    return 'display: var(--d, none); position: absolute; left: 0; top: var(--t); width: 100%; height: var(--g); z-index: 1; pointer-events: auto;';
}

// The rules for the lines of the editor that hold a part of a drawn row, which name the targets for whole rows at the start and at the end of a row. The click targets of a row say where they are from the top of the lines of the row. A line has no height and its text no size, so that only the targets take room in it. Only the targets take clicks, and they are in front of the lines of the editor that they reach over. VS Code takes a click to the right of the end of a line as a click on that end, and a line wider than the editor would make the editor scroll sideways, so the line is as wide as the editor, or as the table where that is wider.
// The first and the last line of a row stay where they are. No rule can say how far below the first line a line in between is, so such a line is tied to the pictures of the row (--at, --ab), which come before every line in the page: the browser ties a line only to what comes before it, and VS Code adds the lines that scroll into view behind all others. The picture of the first line puts such a line at the top of the lines of the row. Where the first line is out of view, the picture of the last line puts it on the last line. The last line and the lines on it are one pixel tall, by which their targets know to start further up. While neither picture is there, the line is far above the editor. It keeps its place from left to right and its width there (--markdown-line is the line itself), because VS Code measures where each line starts when it draws the line, and scrolls sideways as far as the widest line in view.
// The targets in the cells are in front of the targets for whole rows. A line in between is in front as a whole, and in front of its neighbors while the mouse is on a target in it. During a drag a target for a whole row would pull the selection to its end of the row, so only the one that the mouse went down on stays.
// VS Code looks for the cursor in the middle of the line of the editor that the mouse is on, which can be half a line above or below the mouse and so on another target. So every line of the editor in a drawn table has a strip across that middle, in front of all targets, where VS Code finds nothing and looks under the mouse instead. The strip is one whole pixel tall, because VS Code looks at whole pixels and the browser at parts of one, and a thinner strip would be in the way for one and not for the other. With the mouse on the strip VS Code would find nothing there either, so a strip that the mouse goes down on is gone until the button is up, and a moment longer, while VS Code looks again. During a drag the browser does not say what the mouse is on, and a drag along a strip would select nothing. So a moment after the mouse went down, a strip close to the middle of the line of text with the cursor goes away, which the row of the cursor says in a rule of its own: the selection follows the mouse on every pixel of that line, and leaves it a few pixels late on one side. Near the edge of a line of text the strip stays, because the selection would leave the line half a line late.
// In a row without outer pipes, the targets for the whole row stand between two letters, and VS Code measures the place between the letters on them. So they stand where the letters are drawn.
export function styleLines(rowStart: string, rowEnd: string): string {
    const edge = `:is(${rowStart}, ${rowEnd})`;
    return `@container style(--d: block) {
            .view-line > span:not(&) { display: inline-block; width: 100%; height: 0; position: absolute !important; top: 0 !important; bottom: auto !important; left: 0; font-size: 0; line-height: 0; pointer-events: none; }
            .view-line > span:has(> ${rowEnd}):not(&) { height: 1px; }
            .view-line > span > ${edge}:not(&) { --at-x: var(--x, var(--next, 0px)); margin: 0 calc(0px - var(--at-x)) 0 var(--at-x); font-size: var(--f) !important; vertical-align: top; }
            .view-line > span:not(:has(> ${edge})):not(&) { height: calc(1px - min(1px, anchor-size(var(--at) height, 0px))); position: fixed !important; top: anchor(var(--at) top, calc(anchor(var(--ab) bottom, -99999px) - var(--b))) !important; left: anchor(--markdown-line left, 0px); width: anchor-size(--markdown-line width, 100cqw); z-index: 2; }
            .view-line > span:not(:has(> ${edge})):has(> span:hover):not(&) { z-index: 3; }
            .view-line:not(&)::before { content: ''; position: absolute; left: 0; top: var(--m); width: 100%; height: 1px; z-index: 4; pointer-events: auto; transition: visibility 0s 1ms; }
            .view-line:active:not(:has(:active)):not(&)::before { visibility: hidden; transition-delay: 0s !important; }
        }
        .view-lines:active:not(&) span${edge}:not(:hover)::after { display: none; }`;
}

// The CSS of the button at the right edge of a table, which adds a column. The row that the mouse is on shows it for the whole table. The end of the last row stands for the other button, so for that row the one above it does.
export function styleColumnButton(): string {
    return `display: var(--hovered, none); position: fixed; left: anchor(var(--table) right, -99999px); top: anchor(var(--start) top, -99999px); bottom: anchor(var(--end) bottom, -99999px); width: ${BUTTON_SIZE}px; ${paintButton('y')}`;
}

// The rules that show the buttons of a table while the mouse is on one of its rows. They go with the CSS for the source of the table.
export function styleHoveredTable(id: number, hasRowButton: boolean): string {
    const lines = '.view-lines:has(> .view-line:hover > span > &)';
    return `${lines}::before { --table: --markdown-table-${id}; --start: --markdown-table-${id}-start; --end: --markdown-table-${id}-end; }${hasRowButton ? ` ${lines}::after { --end: --markdown-table-${id}-end; }` : ''}`;
}

// The rules for both buttons. The button below a table, which adds a row, lies over the blank line there. In a blank line VS Code takes a click on anything that is in a line for a click on the blank line itself, so this button belongs to the element around all lines. It shows when the mouse comes from the table, whose rows give it a name from the picture of the last row (--end). With the mouse on the button it is on no line, so a change of the name that takes a day keeps it. A mouse that comes from below finds the blank line, where a click still puts the cursor. VS Code makes a row anew for each letter that is typed in it, and the mouse is on no line then until the next picture. So the button at the right edge is drawn a second time behind itself, in the same way as the other one, and the darker shade comes a little later. Both buttons are gone while something is dragged over them.
export function styleButtons(column: string, row: string): string {
    return `.view-line > span > :is(${column}, ${row}):not(&) { font-size: var(--f) !important; }
        .view-line > span > ${column}:not(&) { position: absolute; left: var(--tail, var(--behind, auto)); }
        .view-line > span > ${row}:not(&) { position: absolute; left: var(--tail, auto); }
        .view-lines:not(&) ${column}:hover::after { background-color: ${mixShade(20)}; }
        .view-lines:active:not(&) ${column}:not(:hover)::after { display: none; }
        .view-lines:hover:not(&)::before { content: ''; position: fixed; left: anchor(var(--table, --none) right, -99999px); top: anchor(var(--start, --none) top, -99999px); bottom: anchor(var(--end, --none) bottom, -99999px); width: ${BUTTON_SIZE}px; ${paintButton('y')} pointer-events: none; transition: none; }
        .view-lines:hover:not(&)::after { content: ''; position: fixed; left: anchor(var(--end, --none) left, -99999px); top: anchor(var(--end, --none) bottom, -99999px); width: anchor-size(var(--end, --none) width, 0px); height: calc(round(down, 0.5lh, 1px) - 1px); transition: none; ${paintButton('x')} }
        .view-lines:hover:not(:has(> .view-line:hover)):not(&)::before { transition: --table 0s 99999s allow-discrete, --start 0s 99999s allow-discrete, --end 0s 99999s allow-discrete; }
        .view-lines:hover:not(:has(> .view-line:hover)):not(&)::after { background-color: ${mixShade(20)}; transition: --end 0s 99999s allow-discrete, background-color 0s 50ms; }
        .view-lines:active:not(:has(> .view-line:active)):not(&) ${row}::before { display: block; }
        .view-lines:active:has(> .view-line:active):not(:has(${column}:active)):not(&)::before, .view-lines:active:has(> .view-line:active):not(:has(${column}:active)):not(&)::after { display: none; }`;
}

// For a click on the button below a table, VS Code looks for the cursor in the middle of the line that the mouse is on. While the button is down, a box one pixel tall is there, which belongs to the end of the last row.
export function styleRowButton(): string {
    return 'display: none; position: fixed; left: anchor(var(--table) left); top: calc(anchor(var(--end) bottom) + var(--m)); width: anchor-size(var(--table) width); height: 1px; z-index: 5; pointer-events: auto;';
}

const mixShade = (percent: number) => `color-mix(in srgb, var(--vscode-editor-foreground) ${percent}%, var(--vscode-editor-background))`;
// A button has a plus in its middle, and more of them at equal distances, because only a part of it can be in view.
const paintButton = (axis: 'x' | 'y') => {
    const strokes = [[7, 1], [1, 7]].map(([length, width]) => `linear-gradient(${axis === 'x' ? 90 : 0}deg, transparent calc(50% - ${length / 2}px), var(--vscode-editor-foreground) 0 calc(50% + ${length / 2}px), transparent 0) center / ${axis === 'x' ? `400px ${width}px` : `${width}px 200px`} repeat-${axis}`);
    return `z-index: 5; pointer-events: auto; cursor: pointer; background: ${strokes.join()} ${mixShade(8)};`;
};

// Works out the answer for each number one time, when it is first asked for.
function remember<Answer>(compute: (index: number) => Answer): (index: number) => Answer {
    const answers: Answer[] = [];
    return (index) => (answers[index] ??= compute(index));
}

function escapeXml(text: string): string {
    // A character that XML does not allow would leave the whole picture empty.
    return text.replace(/[\0-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/g, '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}
