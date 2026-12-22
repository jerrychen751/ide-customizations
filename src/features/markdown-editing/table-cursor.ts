import { collectMarkup, findLineStart, listTables, type Selection, type Span, type Table, type TableCell } from './markup.ts';
import { graphemeSegmenter, measureCharacter } from './table-layout.ts';

export interface CellPlace {
    table: Table;
    row: number;
    column: number;
    cell: TableCell;
}

// Where a cursor that goes up or down wants to be in every row: in this column, this many columns of the screen to the right of where the texts of the cells line up, which is their left end, their middle or their right end.
export interface RowGoal {
    column: number;
    distance: number;
}

// A text that goes in place of a stretch of the file.
export interface Edit extends Span {
    text: string;
}

// The cell that a place in the file is in. A cursor on a pipe, in the line of dashes or in front of a row is in no cell.
export function findCell(tables: Table[], offset: number): CellPlace | undefined {
    for (const table of tables) {
        if (offset < table.from || offset > table.to) continue;
        for (const [row, { cells }] of table.rows.entries()) {
            const column = cells.findIndex(({ room }) => room.from <= offset && offset <= room.to);
            if (column >= 0) return { table, row, column, cell: cells[column] };
        }
    }
    return undefined;
}

// Where a cursor ends up one character or one word further in a stretch of text. At the end of the stretch it stays.
export function stepInText(text: string, span: Span, offset: number, isForward: boolean, isByWord: boolean): number {
    let least = offset + (isForward ? 1 : -1);
    if (isByWord) {
        // A word is letters and digits, or signs, with the spaces on the way to it.
        const word = '(?:[\\p{L}\\p{M}\\p{N}_]+|[^\\s\\p{L}\\p{M}\\p{N}_]+)';
        least = isForward
            ? offset + new RegExp(`^\\s*${word}?`, 'u').exec(text.slice(offset, span.to))![0].length
            : offset - new RegExp(`${word}?\\s*$`, 'u').exec(text.slice(span.from, offset))![0].length;
    }
    const stops = listStops(text, span);
    return isForward ? stops.find((stop) => stop >= least) ?? span.to : stops.filter((stop) => stop <= least).at(-1) ?? span.from;
}

// The places in a stretch of text where a cursor can be. An emoji or a letter with an accent can take several places in the file. So do a pipe, which has a backslash in front of it in a cell, and a line break, and both are drawn as one character.
function listStops(text: string, { from, to }: Span): number[] {
    const stretch = text.slice(from, to);
    const symbols = [...stretch.matchAll(/\\\||<br\s*\/?>/gi)].map(({ index, 0: symbol }) => ({ from: index, to: index + symbol.length }));
    return [...[...graphemeSegmenter.segment(stretch)].map(({ index }) => index), stretch.length]
        .filter((stop) => !symbols.some((symbol) => symbol.from < stop && stop < symbol.to))
        .map((stop) => from + stop);
}

// Where a cursor ends up after one step left or right: further in the text of its cell, or in the cell next to it. A cursor that moves on goes to the near end of that cell. A selection has an anchor, and where it grows it takes the whole cell. Undefined past the first or the last cell of the table.
export function stepCursor(text: string, { table, cell }: CellPlace, offset: number, isForward: boolean, isByWord: boolean, anchor?: number): number | undefined {
    // The spaces that only line up the pipes of the source are not drawn, so a step does not go through them.
    if (isForward ? offset >= cell.to : offset <= cell.from) {
        const cells = table.rows.flatMap((row) => row.cells);
        const next = cells[cells.indexOf(cell) + (isForward ? 1 : -1)];
        const isGrowing = anchor !== undefined && (isForward ? offset >= anchor : offset <= anchor);
        return next && (isForward === isGrowing ? next.to : next.from);
    }
    return stepInText(text, { from: Math.min(cell.from, offset), to: Math.max(cell.to, offset) }, offset, isForward, isByWord);
}

// Where a cursor ends up one row up or down. Undefined above the first row and below the last.
export function stepRow(text: string, { table, row }: Pick<CellPlace, 'table' | 'row'>, goal: RowGoal, isDown: boolean): number | undefined {
    for (let next = row + (isDown ? 1 : -1); table.rows[next]; next += isDown ? 1 : -1) {
        const offset = findGoal(text, table, next, goal);
        // A header that is a lone pipe has no cell to stand in.
        if (offset !== undefined) return offset;
    }
    return undefined;
}

// The place in a row that a cursor wants to be at. A row can have fewer cells than the table has columns.
export function findGoal(text: string, table: Table, row: number, { column, distance }: RowGoal): number | undefined {
    const { cells } = table.rows[row];
    if (!cells[column]) return cells.at(-1)?.to;
    const stops = measureStops(text, cells[column]);
    const width = distance + measureLead(table, column, stops.at(-1)!.width);
    return stops.reduce((best, stop) => (stop.width <= width && stop.width > best.width ? stop : best)).offset;
}

// What a cursor in a cell wants to keep while it goes up and down.
export function readGoal(text: string, { table, column, cell }: CellPlace, offset: number): RowGoal {
    const stops = measureStops(text, cell);
    const { width } = stops.filter((stop) => stop.offset <= offset).at(-1) ?? stops[0];
    return { column, distance: width - measureLead(table, column, stops.at(-1)!.width) };
}

// What a cursor wants that comes into a table from outside, this many columns of the screen from the start of the line.
export function findColumnGoal(text: string, table: Table, x: number): RowGoal {
    const tableX = x - readPrefix(table.rows[0].lines[0]).length;
    const columns = measureColumns(text, table);
    const found = columns.findIndex(({ left, width }) => tableX <= left + width);
    const column = found < 0 ? columns.length - 1 : found;
    const { left, width } = columns[column];
    return { column, distance: tableX - left - measureLead(table, column, width) };
}

// How many columns of the screen a goal is from the start of the line, when every column is as wide as its longest text.
export function measureGoal(text: string, table: Table, { column, distance }: RowGoal): number {
    const columns = measureColumns(text, table);
    // A goal from a wider table is past the last column.
    const last = Math.min(column, columns.length - 1);
    const { left, width } = columns[last];
    return readPrefix(table.rows[0].lines[0]).length + left + measureLead(table, last, width) + distance;
}

// Where the text of each column starts, and how wide the column is. The line in front of a column and the space next to its text take about two columns of the screen.
function measureColumns(text: string, table: Table): { left: number; width: number }[] {
    let left = 1;
    return table.alignments.map((_alignment, column) => {
        const width = Math.max(1, ...table.rows.map(({ cells }) => (cells[column] ? measureStops(text, cells[column]).at(-1)!.width : 0)));
        const start = left;
        left += width + 2;
        return { left: start, width };
    });
}

// How much of a text of this width is in front of the place where the texts of its column line up.
function measureLead({ alignments }: Table, column: number, width: number): number {
    return alignments[column] === 'right' ? width : alignments[column] === 'center' ? width / 2 : 0;
}

// The places in a cell where a cursor can be that comes from another row, each with the width of the drawn text in front of it. What a cell hides, such as the address of a link, has no such place in it.
function measureStops(text: string, cell: TableCell): { offset: number; width: number }[] {
    const closed = cell.inside.filter(({ kind }) => kind === 'hidden' || kind === 'formula');
    const stops = listStops(text, cell);
    let width = 0;
    return stops.flatMap((offset, i) => {
        const around = closed.filter(({ from, to }) => from <= offset && offset < to);
        const stop = { offset, width };
        const symbol = text.slice(offset, stops[i + 1] ?? offset);
        const tex = around.find(({ from }) => from === offset)?.tex;
        // A formula is about as wide as its letters, a line break shows as a sign of two columns, and of a pipe only the backslash is hidden.
        if (tex !== undefined) width += tex.replace(/\\[a-z]+/gi, 'x').replace(/[\s{}^_\\]/g, '').length;
        else if (symbol === '\\|') width += 1;
        else if (around.length === 0 && symbol !== '') width += symbol.length > 1 && symbol.startsWith('<') ? 2 : measureCharacter(symbol);
        return around.some(({ from }) => from < offset) ? [] : [stop];
    });
}

// The place in a cell for a cursor that landed between the cells of a table, such as on a pipe or in the line of dashes. A cursor that was moving along its line goes on to the next cell in its direction. Any other one goes to the nearest cell of its row, and in the line of dashes to the header of its column.
export function snapCursor(table: Table, offset: number, direction: -1 | 0 | 1): number {
    const cells = table.rows.flatMap((row) => row.cells);
    if (direction > 0) return cells.find(({ room }) => room.from >= offset)?.from ?? cells.at(-1)!.to;
    if (direction < 0) return cells.filter(({ room }) => room.to <= offset).at(-1)?.to ?? cells[0].from;
    // What is in front of a row belongs to it: the line break, and the spaces or the > of a list or a quote.
    const filled = table.rows.filter((row) => row.cells.length > 0);
    const row = filled.find(({ to }) => offset <= to) ?? filled.at(-1)!;
    const dashes = table.rows[0].lines[1];
    if (row === table.rows[0] && offset >= row.to - dashes.length) {
        const before = dashes.slice(0, offset - row.to + dashes.length).replace(/^[\s>]*\|?/, '');
        const { from, to } = row.cells[Math.min(before.split('|').length, row.cells.length) - 1];
        return before === '' ? from : to;
    }
    const measure = ({ room }: TableCell) => Math.max(room.from - offset, offset - room.to);
    const nearest = row.cells.reduce((best, cell) => (measure(cell) < measure(best) ? cell : best));
    return offset < nearest.room.from ? nearest.from : nearest.to;
}

// The edits that do what an edit was meant to do and leave the tables whole, and where in the text of the first one the cursor goes. A text that goes into a cell can hold no line break and no bare pipe. Text of other cells goes away with the edit, and what holds the table together stays.
export function fitEdit(text: string, tables: Table[], edit: Edit): { edits: Edit[]; cursor: number } {
    const { from, to, text: written } = edit;
    const [first, last] = [findCell(tables, from), findCell(tables, to)];
    if (!first && !last) return { edits: [edit], cursor: written.length };
    const readFrame = (stretch: string) => stretch.match(/\\?\||\n/g)?.filter((sign) => sign !== '\\|').join('');
    const isInCell = first?.cell === last?.cell;
    // The same text in upper case, or with stars around it, has the same pipes as before. A single pipe is typed.
    if (!isInCell && written !== '|' && readFrame(written) === readFrame(text.slice(from, to))) return { edits: [guardPipe(text, edit)], cursor: written.length };
    const row = first?.table.rows[first.row];
    if (written === '|' && isInCell && canStartCell(first!, from)) return { edits: [edit], cursor: 1 };
    const parts = isInCell ? [{ from, to, ...keepCell(text, row!, edit) }] : coverText(text, tables, edit);
    // Between two cells there is nothing to put the text in place of.
    const head = parts[0]?.from <= from ? parts.shift()! : { from, to: from, text: '', cursor: 0 };
    const fitted = row ? writeCellText(written, text.slice(row.from, from)) : written;
    // A cell that gets nothing but spaces is as empty as before.
    const [before, after] = fitted.trim() ? ['', ''] : [head.text.slice(0, head.cursor), head.text.slice(head.cursor)];
    const edits = [{ from: head.from, to: head.to, text: `${before}${fitted}${after}` }, ...parts.map((part) => ({ from: part.from, to: part.to, text: part.text }))];
    return { edits: edits.map((part) => guardPipe(text, part)), cursor: before.length + fitted.length };
}

// Whether a pipe in this place starts a new cell. A row can have fewer cells than the table has columns, and a pipe at its end starts the next one.
export function canStartCell({ table, row }: CellPlace, offset: number): boolean {
    const { cells } = table.rows[row];
    return cells.length < table.alignments.length && offset >= cells.at(-1)!.to;
}

// An edit with what has to go in behind it so that the next pipe stays what it is, the border of a cell or a pipe in its text. A backslash right in front of it makes the difference.
export function guardPipe(text: string, edit: Edit): Edit {
    const { from, to, text: written } = edit;
    const slashes = /^\\*(?=\|)/.exec(text.slice(to, to + 100))?.[0];
    if (slashes === undefined) return edit;
    const isEscaped = (before: string) => /\\*$/.exec(before)![0].length % 2 === 1;
    const start = findLineStart(text, from);
    const wasEscaped = isEscaped(text.slice(start, to + slashes.length));
    if (isEscaped(`${text.slice(start, from)}${written}${slashes}`) === wasEscaped) return edit;
    return wasEscaped ? { from, to, text: `${written}\\` } : { from, to: to + slashes.length, text: `${written}${slashes} ` };
}

// Replaces a span inside one cell while preserving outer-pipe-less cells and guarding any pipe that follows.
export function replaceCellSpan(text: string, row: Table['rows'][number], span: Span, written: string): Edit {
    return guardPipe(text, { ...span, text: written || keepCell(text, row, span).text });
}

// The parts of the file that a selection covers, without what holds together a table that it covers only a part of: the pipes, the space next to each pipe when the selection reaches past the cell, and the line breaks above and below the table. Each part comes with what has to stay in place of it.
export function coverText(text: string, tables: Table[], { from, to }: Span): (Edit & { cursor: number })[] {
    const parts: (Edit & { cursor: number })[] = [];
    const add = (part: Span, row?: Table['rows'][number]) => {
        if (part.from < part.to) parts.push({ ...part, ...(row ? keepCell(text, row, part) : { text: '', cursor: 0 }) });
    };
    let start = from;
    let isIndented = false;
    for (const table of tables) {
        const { top, bottom } = findEdges(text, table);
        if (bottom < from || top > to || (from <= top && bottom <= to)) continue;
        add({ from: start, to: Math.min(to, text.slice(0, top).replace(/\r?\n$/, '').length) });
        for (const row of table.rows) {
            for (const cell of row.cells) add({ from: Math.max(from, cell.room.from), to: Math.min(to, to > cell.room.to || from < cell.room.from ? findPadding(cell) : cell.room.to) }, row);
        }
        start = bottom + (text[bottom] === '\r' ? 2 : 1);
        isIndented = readPrefix(table.rows.at(-1)!.lines[0]) !== '';
    }
    // The rest of a line stays in the quote or in the list that the table is in.
    const lineStart = findLineStart(text, to);
    const prefix = start > from && lineStart >= start ? readPrefix(text.slice(lineStart, to)) : '';
    if (start < to) parts.push({ from: start, to, text: isIndented ? prefix : '', cursor: 0 });
    return parts;
}

// What has to go into a changed file so that its tables stay apart from the text around them, as places in the changed file. Text in the line right below a table would be one more row of it, and so would the paragraph that it starts. Text in front of the first line would be a part of the header.
export function separateTables(text: string, tables: Table[], edits: Edit[]): (Edit & { isAboveCursor: boolean })[] {
    const result = applyEdits(text, edits);
    const move = (offset: number) => edits.reduce((sum, edit) => (edit.to <= offset && edit.from < offset ? sum + edit.text.length - (edit.to - edit.from) : sum), offset);
    const readLineBelow = (source: string, end: number) => {
        const lineEnd = /^\r?\n/.exec(source.slice(end, end + 2));
        const start = end + (lineEnd?.[0].length ?? 0);
        const line = lineEnd ? /^[^\r\n]*/.exec(source.slice(start))![0] : '';
        return { start, line: line.trimEnd(), end: start + line.length };
    };
    const lineEnd = findLineEnd(text);
    const readLineAbove = (source: string, start: number) => (start <= 0 ? '' : source.slice(findLineStart(source, start - 1), start).trimEnd());
    // A whole table that goes in right above a text, or in front of it, would take it in as a row.
    const added = edits.filter(({ text: written }) => written.split('\n').some((line, i, lines) => i > 0 && isDashes(line) && lines[i - 1].includes('|'))).flatMap((edit) => {
        const end = move(edit.from) + edit.text.length;
        const table = listTables(collectMarkup(result)).find((candidate) => findEdges(result, candidate).top < end && end <= findEdges(result, candidate).bottom);
        if (!table) return [];
        const isLineEnd = edit.text.endsWith('\n');
        const rest = /^[^\r\n]*/.exec(result.slice(end))![0];
        const prefix = readPrefix(table.rows.at(-1)!.lines[0]);
        if (!isLineEnd && rest.trim()) return rest.includes('|') ? [] : [{ from: end, to: end, text: `${lineEnd}${prefix.trimEnd()}${lineEnd}${prefix}`, isAboveCursor: false }];
        const below = isLineEnd ? { start: end, line: rest } : readLineBelow(result, end + rest.length);
        return below.start >= findEdges(result, table).bottom || below.line.includes('|') ? [] : [{ from: below.start, to: below.start, text: `${readPrefix(below.line).trimEnd()}${lineEnd}`, isAboveCursor: isLineEnd }];
    });
    return tables.flatMap((table) => {
        const { top, bottom } = findEdges(text, table);
        // The header went away, or the last rows with the line break below them.
        if (edits.some(({ from, to, text: written }) => (from < bottom && to > bottom && (from <= top || written !== '')) || (from < top && to > top))) return [];
        const cut = edits.find(({ from, to }) => from < bottom && to > bottom);
        const end = cut ? result.slice(0, move(cut.from)).replace(/\r?\n$/, '').length : move(bottom);
        // Lines that went in right above the table.
        const pushed = edits.filter(({ from, to, text: written }) => from === top && to === top && written.endsWith('\n')).reduce((sum, { text: { length } }) => sum + length, 0);
        const start = move(top) + pushed;
        const isCut = start > 0 && result[start - 1] !== '\n';
        // A line with a pipe would be the header of the table. It gets there with new lines, or when the lines below it go away.
        const lineAbove = readLineAbove(result, start);
        const isNew = pushed > 0 || lineAbove !== readLineAbove(text, top);
        const gap = `${isCut ? lineEnd : ''}${isNew && lineAbove.includes('|') ? `${readPrefix(lineAbove).trimEnd()}${lineEnd}` : ''}`;
        const above = gap ? [{ from: start, to: start, text: gap, isAboveCursor: !isCut }] : [];
        const isPiped = hasOuterPipe(table.rows[0].lines[0]);
        const readText = (line: string) => (table.isInQuote ? line.slice(readPrefix(line).length) : line.trim());
        // A line that starts with a pipe is meant as a row. Without a pipe at its start it can only be meant as one where the rows of the table have none either.
        const isMeant = (line: string) => line.startsWith('|') || (!isPiped && line.includes('|') && edits.every(({ from, to }) => from === to));
        let below = readLineBelow(result, end);
        if (below.line === readLineBelow(text, bottom).line) return above;
        // A row that goes into the blank line below a table can have text in the line below it.
        const isHeader = ({ line, end: lineStop }: typeof below) => line.includes('|') && isDashes(readLineBelow(result, lineStop).line);
        while (isMeant(readText(below.line)) && !isHeader(below)) below = readLineBelow(result, below.end);
        return isRow(readText(below.line)) ? [...above, { from: below.start, to: below.start, text: `${readPrefix(below.line).trimEnd()}${lineEnd}`, isAboveCursor: true }] : above;
    }).concat(added).filter(({ from }, i, all) => all.findIndex((other) => other.from === from) === i);
}

// Applies edits, separates any tables that would merge with surrounding text, and shifts selections past inserted gaps.
export function commitTableEdits(text: string, tables: Table[], edits: Edit[], selections: Selection[]): { text: string; selections: Selection[]; hasSeparated: boolean } {
    const added = edits.length > 0 ? separateTables(text, tables, edits) : [];
    const move = (offset: number) => added.reduce((sum, { from, text: { length }, isAboveCursor }) => (from < offset || (from === offset && isAboveCursor) ? sum + length : sum), offset);
    return {
        text: applyEdits(applyEdits(text, edits), added),
        selections: selections.map(({ anchor, active }) => ({ anchor: move(anchor), active: move(active) })),
        hasSeparated: added.length > 0,
    };
}

export function applyEdits(text: string, edits: Edit[]): string {
    // Texts put in at the same place stay in the order of the edits, as VS Code does it.
    return [...edits].reverse().sort((a, b) => b.from - a.from || b.to - a.to).reduce((result, { from, to, text: added }) => `${result.slice(0, from)}${added}${result.slice(to)}`, text);
}

// Whether a line is the one of dashes between a header and its rows. A row can have a single dash in each cell.
export function isDashes(line: string): boolean {
    return /^[\s>|]*(:?-{2,}:?|:-+:?|-+:)\s*(\|\s*:?-+:?\s*)*\|?\s*$/.test(line) && line.includes('|');
}

// How the file ends its lines.
export function findLineEnd(text: string): string {
    return text.includes('\r\n') ? '\r\n' : '\n';
}

// The table that the line break next to a cursor keeps apart from the text around it.
export function findHeldTable(text: string, tables: Table[], offset: number, isForward: boolean): Table | undefined {
    const end = isForward ? offset : text[offset - 2] === '\r' ? offset - 2 : offset - 1;
    const rest = /^\r?\n/.exec(text.slice(end, end + 2));
    if (!rest) return undefined;
    const start = end + rest[0].length;
    const above = text.slice(findLineStart(text, end), end).trim();
    const [below, next = ''] = text.slice(start).split('\n', 2).map((line) => line.trim());
    return tables.find((table) => {
        const edges = findEdges(text, table);
        if (edges.top === start) return above !== '';
        if (edges.bottom === end) return below !== '' || isRow(next);
        return above === '' && isRow(below) && text.slice(edges.bottom, end).trim() === '' && text.slice(edges.bottom, end).split('\n').length === 2;
    });
}

// Whether a line right below a table is one more row of it. A line that starts a block of its own, such as a heading or a list, is not. Only a list that starts with 1 can follow a text without a blank line.
function isRow(line: string): boolean {
    return line !== '' && !/^(#{1,6}\s|>|[-*+]\s|1[.)]\s|```|~~~)/.test(line);
}

// The start of the first line of a table and the end of its last line.
export function findEdges(text: string, { from, to }: Table): { top: number; bottom: number } {
    return { top: findLineStart(text, from), bottom: to };
}

// Where the space next to the pipe behind a cell starts, or the end of the cell when there is none. Only a space that the user types at the end of the text puts a cursor behind it.
export function findPadding({ to, room }: TableCell): number {
    return Math.max(to, room.to - 1);
}

// What has to stay behind in place of a part that is deleted from a row, and where in it the cursor goes. The first and the last cell of a row need no pipe on the outside, but without text such a cell would be none.
export function keepCell(text: string, { from: start, cells }: Table['rows'][number], { from, to }: Span): { text: string; cursor: number } {
    if (cells.length > 1 && from <= cells[0].from && to >= cells[0].to && !text.slice(start, cells[0].room.from).includes('|')) return { text: '| ', cursor: 2 };
    const last = cells.at(-1);
    return cells.length > 1 && from <= last!.from && to >= last!.to && text[last!.room.to] !== '|' ? { text: '|', cursor: 0 } : { text: '', cursor: 0 };
}

// Whether a row has a pipe in front of its first cell. A table can start right behind the bullet or the number of a list item.
export function hasOuterPipe(line: string): boolean {
    return /^[\s>]*([-*+]\s+|\d+[.)]\s+)?\|/.test(line);
}

// The places that stand for the buttons of a table. A click on a button puts the cursor there, behind the last pipe of a line, where no other click does. So every row has to end with a pipe. The button for a new column stands for the ends of all rows but the last, and the button for a new row for the end of the last one, where the line below has to be blank. A header without rows has both, each behind one of its two lines.
export function findButtons(text: string, { rows }: Table): { forColumn: number[]; forRow?: number } {
    const { to } = rows.at(-1)!;
    if (rows.some(({ cells }) => text[cells.at(-1)?.room.to ?? -1] !== '|')) return { forColumn: [] };
    return {
        forColumn: rows.length === 1 ? [rows[0].from + text.slice(rows[0].from).search(/[ \t]*\r?\n/)] : rows.slice(0, -1).map((row) => row.to),
        forRow: /^[ \t]*\r?\n[ \t>]*(\r?\n|$)/.test(text.slice(to)) ? to : undefined,
    };
}

// What is in front of the first pipe of a row, as in a quote or a list.
export function readPrefix(line: string): string {
    return /^[ \t>]*/.exec(line)![0];
}

// A new line for a table with nothing in its cells, and where in that line each cell is. It starts as the line above it does.
export function writeEmptyRow(lineAbove: string, columns: number): { line: string; rooms: number[] } {
    const prefix = readPrefix(lineAbove);
    return { line: `${prefix}|${'  |'.repeat(columns)}`, rooms: Array.from({ length: columns }, (_value, column) => prefix.length + 2 + 3 * column) };
}

// What a text becomes in a cell, which can hold neither a line break nor a pipe without a backslash in front of it. That backslash can be at the end of what is in front of the text.
export function writeCellText(written: string, before = ''): string {
    const slashes = /\\*$/.exec(before)![0];
    const cell = `${slashes}${written.replace(/\r?\n$/, '').replace(/\r?\n/g, '<br>')}`;
    return cell.replace(/(\\*)\|/g, (pipe, { length }: string) => (length % 2 === 1 ? pipe : `${pipe.slice(0, -1)}\\|`)).slice(slashes.length);
}

// Whether an edit puts in, takes out or replaces whole lines, as the keys for lines do, or another program.
export function isWholeLines(text: string, { from, to, text: written }: Edit): boolean {
    const isStart = (offset: number) => offset === 0 || text[offset - 1] === '\n';
    const isEnd = (offset: number) => /^(\r?\n|$)/.test(text.slice(offset, offset + 2));
    if (from < to && isStart(from) && isEnd(to)) return true;
    return (isStart(from) && isStart(to) && (from < to || written !== '') && /(^|\n)$/.test(written)) || (isEnd(from) && isEnd(to) && (from < to || written !== '') && /^(\r?\n|$)/.test(written));
}

// The text of each cell in a line of a table.
export function splitRow(line: string): string[] {
    const cells = [''];
    for (const [part] of line.slice(readPrefix(line).length).trim().matchAll(/\\.?|[^\\|]+|\|/gs)) {
        if (part === '|') cells.push('');
        else cells[cells.length - 1] += part;
    }
    if (cells.length > 1 && cells[0] === '') cells.shift();
    if (cells.length > 1 && cells.at(-1) === '') cells.pop();
    return cells.map((cell) => cell.trim());
}

// The cells of a block that was copied from a spreadsheet, with a tab between two cells. A cell with a line break or a tab in it is in quotes. Undefined for any other text, such as code that starts with tabs.
export function readSheet(block: string): string[][] | undefined {
    const rows: string[][] = [[]];
    for (const [, quoted, plain, end] of block.replace(/\r?\n$/, '').matchAll(/(?:"((?:[^"]|"")*)"|([^\t\n]*?))(\t|\r?\n|$)/g)) {
        rows.at(-1)!.push(quoted === undefined ? plain : /[\t\n]|""/.test(quoted) ? quoted.replace(/""/g, '"') : `"${quoted}"`);
        if (end === '') break;
        if (end !== '\t') rows.push([]);
    }
    return rows.every((cells) => cells.length > 1) && rows.some(([first]) => first !== '') ? rows : undefined;
}
