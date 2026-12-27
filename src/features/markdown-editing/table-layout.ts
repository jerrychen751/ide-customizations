import { setLru, touchLru } from './lru.ts';

// The widest editor that a layout follows.
export const MAX_COLUMNS = 500;
export const graphemeSegmenter = new Intl.Segmenter();

// One thing in a cell that cannot be split: a character, or a whole formula. Its width is in columns.
export interface CellUnit {
    width: number;
    isSpace?: boolean;
    // A long path or name breaks after a slash or a hyphen.
    canBreakAfter?: boolean;
}

export interface TableLayout {
    // The widths of the columns, and the space on both sides of the text of a cell together. In columns.
    widths: number[];
    padding: number;
    // How tall a line of text is in a cell, and where each row starts and how tall it is below the top of the table. All in pixels.
    lineHeight: number;
    tops: number[];
    heights: number[];
    // The lines of text that the tallest cell of each row takes.
    lines: number[];
}

interface Word {
    // The index of its first unit.
    start: number;
    width: number;
    // The spaces in front of it.
    gap: number;
    // A wide character or a formula, which stays whole.
    isAtomic: boolean;
}

function normalizeTabSize(tabSize: number): number {
    return Number.isFinite(tabSize) && tabSize >= 1 ? Math.floor(tabSize) : 4;
}

// How many columns a text at the start of a line takes.
export function countColumns(text: string, tabSize: number): number {
    const step = normalizeTabSize(tabSize);
    return [...text].reduce((columns, char) => columns + (char === '\t' ? step - (columns % step) : 1), 0);
}

// What was counted for the last lines of source. Most of them are the same in the next drawing.
const sourceCounts = new Map<string, number[]>();

export function clearSourceCountsCache(): void {
    sourceCounts.clear();
}

// How many lines VS Code breaks a line of source into, for each wrap column from 1 up. An extension cannot ask, so this follows createLineBreaks in VS Code's monospaceLineBreaksComputer.ts.
export function countSourceLines(line: string, maxColumn: number, tabSize: number): number[] {
    const step = normalizeTabSize(tabSize);
    const key = `${maxColumn} ${step} ${line}`;
    let counts = touchLru(sourceCounts, key);
    if (!counts) {
        const breakSource = createSourceBreaker(line, step);
        counts = Array.from({ length: maxColumn }, (_value, i) => breakSource(i + 1).length);
        setLru(sourceCounts, key, counts, 1000);
    }
    return counts;
}

// Gives the places of a line of source that a line of the editor starts with, for a wrap column.
export function createSourceBreaker(line: string, tabSize: number): (wrapColumn: number) => number[] {
    const characters = readSourceCharacters(line, tabSize);
    const total = characters.reduce((sum, { width }) => sum + width, 0);
    const indent = countColumns(/^\s*/.exec(line)![0], tabSize);
    return (wrapColumn) => {
        const starts = [0];
        if (total <= wrapColumn) return starts;
        const wrappedWidth = wrapColumn - (indent < wrapColumn ? indent : 0);
        let limit = wrapColumn;
        let place = 0;
        let column = 0;
        let stop: { place: number; column: number } | undefined;
        for (const { char, width, canBreak } of characters) {
            if (canBreak) stop = { place, column };
            if (column + width > limit) {
                if (!stop || column + width - stop.column > wrappedWidth) stop = { place, column };
                starts.push(stop.place);
                limit = stop.column + wrappedWidth;
                stop = undefined;
            }
            place += char.length;
            column += width;
        }
        return starts;
    };
}

// Whether VS Code can start a new line of the editor with each place of a line of source, at this wrap column or any wider one. A line breaks where the kinds of two characters allow it, and anywhere once a stretch without such a place is wider than a line.
export function findLineStarts(line: string, wrapColumn: number, tabSize: number): boolean[] {
    const wrappedWidth = Math.max(1, wrapColumn - countColumns(/^\s*/.exec(line)![0], tabSize));
    const starts: boolean[] = [];
    let place = 0;
    let column = 0;
    let stretchColumn = 0;
    for (const { char, width, canBreak } of readSourceCharacters(line, tabSize)) {
        if (canBreak) stretchColumn = column;
        column += width;
        starts[place] = canBreak || column - stretchColumn > wrappedWidth;
        place += char.length;
    }
    return starts;
}

// The width of each character of a line of source in columns, and whether VS Code may break the line in front of it.
function readSourceCharacters(line: string, tabSize: number): { char: string; width: number; canBreak: boolean }[] {
    const step = normalizeTabSize(tabSize);
    const breakAfter = ' \t})]?|/&.,;¢°′″‰℃、。｡､￠，．：；？！％・･ゝゞヽヾーァィゥェォッャュョヮヵヶぁぃぅぇぉっゃゅょゎゕゖㇰㇱㇲㇳㇴㇵㇶㇷㇸㇹㇺㇻㇼㇽㇾㇿ々〻ｧｨｩｪｫｬｭｮｯｰ”〉》」』】〕）］｝｣';
    const breakBefore = '([{‘“〈《「『【〔（［｛｢£¥＄￡￥+＋';
    let previous: string | undefined;
    let total = 0;
    return [...line].map((char) => {
        const kind = breakAfter.includes(char) ? 'after' : breakBefore.includes(char) ? 'before' : /[぀-ヿ㐀-䶿一-鿿]/.test(char) ? 'ideograph' : 'other';
        const canBreak = previous !== undefined && char !== ' ' && (
            (previous === 'after' && kind !== 'after') || (previous !== 'before' && kind === 'before')
            || (previous === 'ideograph' && kind !== 'after') || (kind === 'ideograph' && previous !== 'before'));
        previous = kind;
        // VS Code counts wide characters by their real width, which is one em in a font whose letters are 0.6 em wide. It counts an emoji as two columns, and one of the first Unicode plane as one.
        const width = char === '\t' ? step - (total % step) : char.length > 1 ? 2 : /[\u2e80-\ud7af\uf900-\ufaff\uff01-\uff5e]/.test(char) ? 1 / 0.602 : 1;
        total += width;
        return { char, width, canBreak };
    });
}

// How many columns a character takes in a cell. A cell draws a wide character in a box of this width, so the count is exact.
export function measureCharacter(char: string): number {
    return /\p{Emoji_Presentation}|\ufe0f|[ᄀ-ᅟ⺀-꓏가-힣豈-﫿︰-﹯＀-｠￠-￦]/u.test(char) ? 2 : 1;
}

// How many lines a cell takes at each width from 1 up.
export function countCellLines(units: CellUnit[], maxWidth: number): number[] {
    const words = splitWords(units);
    return Array.from({ length: maxWidth }, (_value, i) => {
        let lines = 1;
        return wrapWords(words, i + 1, () => lines++) ? lines : Infinity;
    });
}

// The widest word that stays whole. A longer one is an address or a path, which has to be cut in most tables.
export const LONGEST_WHOLE_WORD = 20;

// How much it counts, in lines, that words of a cell are cut in two at each width from 1 up. A name or a price in two pieces is worse than any new line, and a longer word counts as much as it is told to.
export function weighCutWords(units: CellUnit[], maxWidth: number, longWeight: number): number[] {
    const words = splitWords(units);
    return Array.from({ length: maxWidth }, (_value, i) => words.reduce((sum, { width }) => sum + (width <= i + 1 ? 0 : width > LONGEST_WHOLE_WORD ? longWeight : 100), 0));
}

// The width of the longest word of a cell, among those up to a limit.
export function measureLongestWord(units: CellUnit[], limit = Infinity): number {
    return Math.max(1, ...splitWords(units).map(({ width }) => width).filter((width) => width <= limit));
}

// The unit that each line of a cell starts with at one width. The cell is drawn with exactly these breaks, so the lines on screen are the lines that were counted.
export function breakCellLines(units: CellUnit[], width: number): number[] {
    const starts = [0];
    wrapWords(splitWords(units), width, (start) => starts.push(start));
    return starts;
}

const wordsByUnits = new WeakMap<CellUnit[], Word[]>();

function splitWords(units: CellUnit[]): Word[] {
    const cached = wordsByUnits.get(units);
    if (cached) return cached;
    const words: Word[] = [];
    let isInWord = false;
    let gap = 0;
    for (const [start, { width, isSpace, canBreakAfter }] of units.entries()) {
        if (isSpace) {
            isInWord = false;
            gap += width;
            continue;
        }
        const isAtomic = width !== 1;
        if (!isInWord || isAtomic) words.push({ start, width: 0, gap, isAtomic });
        isInWord = !canBreakAfter && !isAtomic;
        gap = 0;
        words.at(-1)!.width += width;
    }
    wordsByUnits.set(units, words);
    return words;
}

// Fills one line after the other, and reports the unit that every line after the first starts with. False when something that stays whole is wider than the limit.
function wrapWords(words: Word[], limit: number, addLine: (start: number) => void): boolean {
    let used = 0;
    for (const { start, width, gap, isAtomic } of words) {
        if (isAtomic && width > limit) return false;
        if (used + gap + width <= limit) {
            used += gap + width;
            continue;
        }
        if (used > 0) addLine(start);
        // A word longer than the column is split.
        for (let split = limit; split < width; split += limit) addLine(start + split);
        used = width % limit || limit;
    }
    return true;
}

// Shares the room there is among the columns: each one gets its longest word, and the rest goes in equal parts to the columns that want more, so that a short label stays on one line next to a long text. The widths then change little by little while the user types. Undefined when there is no room for the longest words.
export function shareWidths(leastWidths: number[], naturalWidths: number[]): (room: number) => number[] | undefined {
    const least = leastWidths.reduce((sum, width) => sum + width, 0);
    const wanted = naturalWidths.map((natural, column) => ({ column, more: natural - leastWidths[column] })).sort((a, b) => a.more - b.more);
    return (room) => {
        if (room < least) return undefined;
        const widths = [...leastWidths];
        let free = room - least;
        for (const [i, { column, more }] of wanted.entries()) {
            const share = Math.min(more, Math.floor(free / (wanted.length - i)));
            widths[column] += share;
            free -= share;
        }
        return widths;
    };
}

// Plans the widths of the columns for every room there can be. The answer for a room is the widths at which the whole table takes the fewest lines of text, or undefined when something that cannot be split is too wide. The cell lines are by row, column and width. With the cut words of each column by width, the columns keep their words whole where there is room for that.
export function planWidths(cellLines: (number[] | undefined)[][], naturalWidths: number[], cutWords?: number[][]): (room: number) => number[] | undefined {
    const countLines = (row: number, column: number, width: number) => cellLines[row][column]?.[width - 1] ?? 1;
    const countCuts = (column: number, width: number) => cutWords?.[column][width - 1] ?? 0;
    // The plans go from the natural widths down to the least ones. Each step narrows the column that costs the fewest new lines for every column of room it frees. A row is as tall as its tallest cell, so lines that a row already has cost nothing in its other cells.
    const widths = [...naturalWidths];
    const tallest = cellLines.map(() => 1);
    const plans: { widths: number[]; tallest: number[]; costs?: number[][] }[] = [{ widths: [...widths], tallest: [...tallest] }];
    for (;;) {
        let best: { column: number; width: number; rate: number } | undefined;
        for (const [column, current] of widths.entries()) {
            // How far past the first step that costs a line the search goes. A larger step can cost less for each column it frees.
            let reach = 32;
            for (let width = current - 1; width >= 1 && reach > 0; width--) {
                const cost = tallest.reduce((sum, lines, row) => sum + Math.max(0, countLines(row, column, width) - lines), countCuts(column, width) - countCuts(column, current));
                if (cost === Infinity) break;
                if (cost > 0) reach--;
                const rate = cost / (current - width);
                if (!best || rate < best.rate || (rate === 0 && column === best.column)) best = { column, width, rate };
            }
        }
        if (!best) break;
        const { column, width } = best;
        widths[column] = width;
        tallest.forEach((lines, row) => (tallest[row] = Math.max(lines, countLines(row, column, width))));
        plans.push({ widths: [...widths], tallest: [...tallest] });
    }
    // The power makes the tallest cell of a row count far more than the others.
    const measureCosts = (allowed: number[]) => naturalWidths.map((natural, column) => Array.from({ length: natural }, (_value, i) => cellLines.reduce((sum, _row, row) => sum + (countLines(row, column, i + 1) / allowed[row]) ** 4, countCuts(column, i + 1))));

    return (room) => {
        const plan = plans.find((candidate) => candidate.widths.reduce((sum, width) => sum + width, 0) <= room);
        if (!plan) return undefined;
        // A step can free more room than was asked for. What is left over goes to the columns that gain the most from it.
        const chosen = [...plan.widths];
        const costs = (plan.costs ??= measureCosts(plan.tallest));
        let free = room - chosen.reduce((sum, width) => sum + width, 0);
        while (free > 0) {
            let widening: { column: number; width: number; gain: number } | undefined;
            for (const [column, width] of chosen.entries()) {
                const cost = costs[column][width - 1];
                for (let wider = width + 1; wider <= Math.min(naturalWidths[column], width + free); wider++) {
                    const gain = (cost - costs[column][wider - 1]) / (wider - width);
                    if (gain > (widening?.gain ?? 0)) widening = { column, width: wider, gain };
                }
            }
            if (!widening) break;
            free -= widening.width - chosen[widening.column];
            chosen[widening.column] = widening.width;
        }
        // The steps are not always the best ones, so room moves from one column to another for as long as that saves a line.
        for (;;) {
            // The tallest cells of every row. Two of them can be the cells that change, and the third is then the tallest of the rest.
            const ranked = cellLines.map((_cells, row) => chosen.map((width, column) => ({ column, lines: countLines(row, column, width) })).sort((a, b) => b.lines - a.lines).slice(0, 3));
            let move: { to: number; from: number; step: number } | undefined;
            search: for (const [to, wide] of chosen.entries()) {
                // Most columns save nothing even with the most room they can get here, whichever column it comes from.
                const widest = Math.min(wide + 16, naturalWidths[to]);
                const mostSaved = ranked.reduce((sum, cells, row) => sum + cells[0].lines - Math.max(cells.find(({ column }) => column !== to)?.lines ?? 1, countLines(row, to, widest)), countCuts(to, wide) - countCuts(to, widest));
                if (mostSaved < 1e-6) continue;
                for (const [from, narrow] of chosen.entries()) {
                    if (to === from) continue;
                    const others = ranked.map((cells) => cells.find(({ column }) => column !== to && column !== from)?.lines ?? 1);
                    for (let step = 1; step <= Math.min(narrow - 1, widest - wide); step++) {
                        const saved = ranked.reduce((sum, cells, row) => sum + cells[0].lines - Math.max(others[row], countLines(row, to, wide + step), countLines(row, from, narrow - step)), countCuts(to, wide) + countCuts(from, narrow) - countCuts(to, wide + step) - countCuts(from, narrow - step));
                        // Cut words can count as a part of a line, so what saves nothing can come out a little above zero. Two columns would hand the same room to each other without an end.
                        if (saved < 1e-6) continue;
                        move = { to, from, step };
                        break search;
                    }
                }
            }
            if (move) {
                chosen[move.to] += move.step;
                chosen[move.from] -= move.step;
                continue;
            }
            // Several columns together can have room that costs no line, where none of them alone has enough. So this takes a line from one row after the other and looks for the least widths that the rows need then.
            const least = cellLines.map((_cells, row) => chosen.map((width, column) => {
                const findLeast = (lines: number) => {
                    let wanted = width;
                    while (wanted < naturalWidths[column] && countLines(row, column, wanted) > lines) wanted++;
                    while (wanted > 1 && countLines(row, column, wanted - 1) <= lines && countCuts(column, wanted - 1) <= countCuts(column, width)) wanted--;
                    return wanted;
                };
                return { asTall: findLeast(ranked[row][0].lines), lower: ranked[row][0].lines > 1 ? findLeast(ranked[row][0].lines - 1) : Infinity };
            }));
            const highest = chosen.map((_width, column) => least.map((cells) => cells[column].asTall).sort((a, b) => b - a));
            const narrower = least.map((cells) => cells.map(({ asTall, lower }, column) => Math.max(highest[column][0] === asTall ? highest[column][1] ?? 1 : highest[column][0], lower))).find((widths) => widths.reduce((sum, width) => sum + width, 0) <= room);
            if (!narrower) break;
            chosen.splice(0, chosen.length, ...narrower);
        }
        // Room that saves no line goes to all the columns that are narrower than they want to be, so that the table keeps its width while the user types.
        return shareWidths(chosen, naturalWidths)(room);
    };
}

// Widens the columns in which a cell takes more lines than its row had with the cell lines from before, where the room allows it, so that the row stays as tall as it was. Only a column whose cells each took one line widens, because the text of its other cells stays where it is then.
export function widenColumns(widths: number[], room: number, linesBefore: (number[] | undefined)[][], cellLines: (number[] | undefined)[][], longestWords: number[]): number[] {
    const widened = [...widths];
    let free = room - widths.reduce((sum, width) => sum + width, 0);
    const countBefore = (row: number, column: number) => linesBefore[row][column]?.[widths[column] - 1] ?? 1;
    const tallest = cellLines.map((cells, row) => Math.max(...cells.map((_lines, column) => countBefore(row, column))));
    for (const [row, cells] of cellLines.entries()) {
        for (const [column, lines] of cells.entries()) {
            if (!lines || lines === linesBefore[row][column] || linesBefore.some((_cells, other) => countBefore(other, column) > 1)) continue;
            // A column that cannot get wide enough stays as it is, so that no column moves for nothing.
            const needed = lines.findIndex((count, i) => i >= widened[column] - 1 && count <= tallest[row]) + 1;
            if (needed <= widened[column]) continue;
            const missing = needed - widened[column] - free;
            if (missing > 0) {
                // The column with the most room past its longest word gives what is missing, if it has that much without a new line in any row.
                const spare = widened.map((width, other) => (other === column || cellLines.some((others, i) => (others[other]?.[width - missing - 1] ?? 1) > tallest[i]) ? -1 : width - longestWords[other]));
                const giver = spare.indexOf(Math.max(...spare));
                if (spare[giver] < missing) continue;
                widened[giver] -= missing;
                free += missing;
            }
            free -= needed - widened[column];
            widened[column] = needed;
        }
    }
    return widened;
}

// How many columns of the editor the lines between the columns of a table and the space next to them take. Every column has a line of one pixel on its left, and the table has one on its right. A character is at least half as wide as the font size.
export function countFrameColumns(columns: number, padding: number, fontSize: number): number {
    return padding * columns + Math.ceil((columns + 1) / (fontSize * 0.5));
}

// The space between lines that the fonts people use for code have by themselves, and the space at which letters still do not touch the ones in the next line. For a font size of one pixel.
const CLOSE_LINES = 1.15;
export const CLOSEST_LINES = 1.02;

// Fits fixed column widths and padding into the lines of source, or returns undefined when text cannot fit at its full size.
export function fitTableRows(widths: number[], padding: number, cellLines: (number[] | undefined)[][], sourceLines: number[], fontSize: number, lineHeight: number, overhang = 0, closest = CLOSE_LINES): TableLayout | undefined {
    const tightest = Math.ceil(fontSize * closest);
    const natural = sourceLines.map((lines) => lines * lineHeight);
    const total = natural.reduce((sum, height) => sum + height, 0);
    // With half the space around the text of a cell, there is no free pixel above the line under a row either.
    const border = padding;
    const tallest = cellLines.map((row) => Math.max(1, ...row.map((lines, column) => lines?.[widths[column] - 1] ?? 1)));
    // The first row also has a line above it.
    const textHeight = Math.min(lineHeight, Math.floor((total - border * tallest.length - 1) / tallest.reduce((sum, lines) => sum + lines, 0)));
    if (textHeight < tightest) return undefined;
    const needed = tallest.map((lines, row) => lines * textHeight + border + (row === 0 ? 1 : 0));
    // A row starts where its source does, unless the rows above need that room or the rows below need it to start sooner.
    const tops: number[] = [];
    let above = 0;
    let below = needed.reduce((sum, height) => sum + height, 0);
    let start = 0;
    for (const [row, height] of needed.entries()) {
        tops.push(Math.max(above, Math.min(row === 0 ? overhang : start, total - below)));
        above = tops[row] + height;
        below -= height;
        start += natural[row];
    }
    return { widths, padding, lineHeight: textHeight, tops, heights: tops.map((top, row) => (tops[row + 1] ?? total) - top), lines: tallest };
}

// Fits the whole table into the lines its source takes, with the lines of text as far apart as that allows and the first padding that fits. The closest lines are for a font size of one pixel. The rows share the height: a row that needs more than its own source lines takes it from the rows that need less. The table starts a little lower, by the overhang, where it has the room for that. Undefined when the text does not fit at its full size.
export function layoutTable(chooseWidths: (room: number) => number[] | undefined, cellLines: (number[] | undefined)[][], sourceLines: number[], wrapColumn: number, fontSize: number, lineHeight: number, overhang = 0, paddings = [2, 1], closest = CLOSE_LINES): TableLayout | undefined {
    for (const padding of paddings) {
        const widths = chooseWidths(wrapColumn - countFrameColumns(cellLines[0].length, padding, fontSize));
        if (!widths) continue;
        const layout = fitTableRows(widths, padding, cellLines, sourceLines, fontSize, lineHeight, overhang, closest);
        if (layout) return layout;
    }
    return undefined;
}
