// One thing in a cell that cannot be split: a character, or a whole formula. Its width is in columns.
export interface CellUnit {
    width: number;
    isSpace?: boolean;
    // A long path or name breaks after a slash or a hyphen.
    canBreakAfter?: boolean;
}

export interface TableLayout {
    // The widths of the columns, without the space around their text. Undefined when no widths fit every row into its lines.
    widths?: number[];
    fontScale: number;
    // In pixels.
    lineHeight: number;
}

// How many columns a text at the start of a line takes.
export function countColumns(text: string, tabSize: number): number {
    return [...text].reduce((columns, char) => columns + (char === '\t' ? tabSize - (columns % tabSize) : 1), 0);
}

// How many lines VS Code breaks a line of source into, for each wrap column from the first to the last. An extension cannot ask, so this follows createLineBreaks in VS Code's monospaceLineBreaksComputer.ts.
export function countSourceLines(line: string, first: number, last: number, tabSize: number): number[] {
    const breakAfter = ' \t})]?|/&.,;¢°′″‰℃、。｡､￠，．：；？！％・･ゝゞヽヾーァィゥェォッャュョヮヵヶぁぃぅぇぉっゃゅょゎゕゖㇰㇱㇲㇳㇴㇵㇶㇷㇸㇹㇺㇻㇼㇽㇾㇿ々〻ｧｨｩｪｫｬｭｮｯｰ”〉》」』】〕）］｝｣';
    const breakBefore = '([{‘“〈《「『【〔（［｛｢£¥＄￡￥+＋';
    let previous: string | undefined;
    let total = 0;
    const characters = [...line].map((char) => {
        const kind = breakAfter.includes(char) ? 'after' : breakBefore.includes(char) ? 'before' : /[぀-ヿ㐀-䶿一-鿿]/.test(char) ? 'ideograph' : 'other';
        const canBreak = previous !== undefined && char !== ' ' && (
            (previous === 'after' && kind !== 'after') || (previous !== 'before' && kind === 'before')
            || (previous === 'ideograph' && kind !== 'after') || (kind === 'ideograph' && previous !== 'before'));
        previous = kind;
        // VS Code counts wide characters by their real width, which is one em in a font whose letters are 0.6 em wide, and emoji of the first Unicode plane as one column.
        const width = char === '\t' ? tabSize - (total % tabSize) : char.length > 1 || /[\u2e80-\ud7af\uf900-\ufaff\uff01-\uff5e]/.test(char) ? 1 / 0.602 : 1;
        total += width;
        return { width, canBreak };
    });
    const indent = countColumns(/^\s*/.exec(line)![0], tabSize);
    return Array.from({ length: last - first + 1 }, (_value, i) => {
        const wrapColumn = first + i;
        if (total <= wrapColumn) return 1;
        const wrappedWidth = wrapColumn - (indent < wrapColumn ? indent : 0);
        let lines = 1;
        let limit = wrapColumn;
        let column = 0;
        let breakColumn: number | undefined;
        for (const { width, canBreak } of characters) {
            if (canBreak) breakColumn = column;
            column += width;
            if (column <= limit) continue;
            if (breakColumn === undefined || column - breakColumn > wrappedWidth) breakColumn = column - width;
            lines++;
            limit = breakColumn + wrappedWidth;
            breakColumn = undefined;
        }
        return lines;
    });
}

// How many columns a character takes in a cell. Wide characters and emoji take a little less than this, so a cell never gets more lines than counted.
export function measureCharacter(char: string): number {
    if (/\p{Emoji_Presentation}/u.test(char)) return 3;
    return /[ᄀ-ᅟ⺀-꓏가-힣豈-﫿︰-﹯＀-｠￠-￦]/.test(char) ? 2 : 1;
}

// How many lines a cell takes at each width from 1 up.
export function countCellLines(units: CellUnit[], maxWidth: number): number[] {
    const words: { width: number; widest: number; gap: number }[] = [];
    let isInWord = false;
    let gap = 0;
    for (const { width, isSpace, canBreakAfter } of units) {
        if (isSpace) {
            isInWord = false;
            gap = 1;
            continue;
        }
        if (!isInWord) words.push({ width: 0, widest: 0, gap });
        isInWord = !canBreakAfter;
        gap = 0;
        const word = words.at(-1)!;
        word.width += width;
        word.widest = Math.max(word.widest, width);
    }
    return Array.from({ length: maxWidth }, (_value, i) => {
        const limit = i + 1;
        let lines = 1;
        let used = 0;
        for (const { width, widest, gap } of words) {
            if (widest > limit) return Infinity;
            if (used > 0 && used + gap + width <= limit) {
                used += gap + width;
                continue;
            }
            if (used > 0) lines++;
            // A word longer than the column is split.
            lines += Math.ceil(width / limit) - 1;
            used = width % limit || limit;
        }
        return lines;
    });
}

// Finds the largest text at which every row fits into the lines its source takes. The cell lines are by row, column and width.
export function layoutTable(cellLines: (number[] | undefined)[][], naturalWidths: number[], sourceLines: number[], wrapColumn: number, fontSize: number, lineHeight: number): TableLayout {
    // Lines closer together than this are hard to read.
    const tightest = 1.25;
    // Two pixels stay free for the line under the row.
    const heights = sourceLines.map((lines) => lines * lineHeight - 2);
    for (const fontScale of [1, 0.92, 0.85, 0.8]) {
        // Every column has a space on both sides of its text, a line of one pixel, and a pixel for rounding. A character is at least half as wide as the font size.
        const pixels = Math.ceil((2 * naturalWidths.length + 1) / (fontSize * fontScale * 0.5));
        const room = Math.floor(wrapColumn / fontScale) - 2 * naturalWidths.length - pixels;
        const widths = chooseWidths(cellLines, naturalWidths, heights.map((height) => Math.floor(height / (fontSize * fontScale * tightest))), room);
        if (!widths) continue;
        const tallest = cellLines.map((row) => Math.max(1, ...row.map((lines, column) => lines?.[widths[column] - 1] ?? 1)));
        return { widths, fontScale, lineHeight: Math.min(lineHeight, ...heights.map((height, r) => height / tallest[r])) };
    }
    return { fontScale: 0.85, lineHeight: fontSize * 0.85 * tightest };
}

// Gives every column the least width at which its cells fit into their rows, and then keeps widening the one that gains the most, until the room is used up.
function chooseWidths(cellLines: (number[] | undefined)[][], naturalWidths: number[], allowedLines: number[], room: number): number[] | undefined {
    const widths = naturalWidths.map((natural, column) => {
        let width = natural;
        while (width > 1 && cellLines.every((row, r) => (row[column]?.[width - 2] ?? 0) <= allowedLines[r])) width--;
        return width;
    });
    let free = room - widths.reduce((sum, width) => sum + width, 0);
    if (free < 0 || cellLines.some((row, r) => row.some((lines, column) => lines && lines[widths[column] - 1] > allowedLines[r]))) return undefined;
    // The power makes the tallest cell of a row count far more than the others.
    const costs = naturalWidths.map((natural, column) => Array.from({ length: natural }, (_value, i) => cellLines.reduce((sum, row, r) => sum + ((row[column]?.[i] ?? 0) / allowedLines[r]) ** 4, 0)));
    while (free > 0) {
        let best: { column: number; width: number; gain: number } | undefined;
        for (const [column, width] of widths.entries()) {
            const cost = costs[column][width - 1];
            for (let wider = width + 1; wider <= Math.min(naturalWidths[column], width + free); wider++) {
                const gain = (cost - costs[column][wider - 1]) / (wider - width);
                if (gain > (best?.gain ?? 0)) best = { column, width: wider, gain };
            }
        }
        if (!best) break;
        free -= best.width - widths[best.column];
        widths[best.column] = best.width;
    }
    return widths;
}
