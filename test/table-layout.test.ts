import assert from 'node:assert/strict';
import { test } from 'node:test';
import { breakCellLines, countCellLines, countColumns, countSourceLines, findLineStarts, fitTableRows, layoutTable, measureCharacter, measureLongestWord, planWidths, shareWidths, weighCutWords, widenColumns } from '../src/features/markdown-editing/table-layout.ts';

const split = (text: string) => [...text].map((char) => ({ width: measureCharacter(char), isSpace: char === ' ', canBreakAfter: char === '/' }));

test('wraps a line of source where VS Code does', () => {
    const count = (line: string, column: number) => countSourceLines(line, column, 4)[column - 1];
    assert.equal(count('aaaa bbbb', 9), 1);
    assert.equal(count('aaaa bbbb', 8), 2);
    // A space that does not fit takes the word in front of it along.
    assert.equal(count('aaaa bbbb cc', 9), 2);
    assert.equal(count('a'.repeat(25), 10), 3);
    assert.equal(count('漢字漢字', 4), 2);
    assert.equal(count('漢字漢字', 7), 1);
    // VS Code counts an emoji as two columns, however wide it is drawn.
    assert.equal(count('😀😀😀', 6), 1);
    assert.equal(count('😀😀😀', 5), 2);
    assert.equal(count('', 10), 1);
    // A tab reaches to the next multiple of the tab size, and the lines after the first one are indented as far.
    assert.equal(count('\taaaa', 8), 1);
    assert.equal(count('\taaaa', 7), 2);
    assert.equal(count('\taaaa bbbb cc', 9), 3);
    // Invalid tab sizes fall back cleanly to 4 columns.
    assert.equal(countColumns('\tab', 0), 6);
    assert.equal(countColumns('\tab', Number.NaN), 6);
});

test('finds every place where VS Code can start a line at a width or a wider one', () => {
    const find = (line: string, column: number) => findLineStarts(line, column, 4).flatMap((isStart, place) => (isStart ? [place] : []));
    assert.deepEqual(find('aa bb cc', 20), [3, 6]);
    // A stretch without such a place breaks anywhere past the width.
    assert.deepEqual(find('aa bbbbbb', 4), [3, 7, 8]);
    // A pipe or a space stays on the line of what is in front of it.
    assert.deepEqual(find('| a/b |', 20), [2, 4]);
    // The lines after the first one are indented by a tab as well.
    assert.deepEqual(find('\tbbbbbb', 8), [1, 5, 6]);
});

test('counts the lines of a cell at every width', () => {
    assert.deepEqual(countCellLines(split('ab cd'), 5), [4, 2, 2, 2, 1]);
    assert.deepEqual(countCellLines([{ width: 3 }], 3), [Infinity, Infinity, 1]);
    assert.deepEqual(countCellLines([], 2), [1, 1]);
    assert.deepEqual(countCellLines(split('ab/cde'), 6), [6, 4, 2, 2, 2, 1]);
});

test('breaks the lines of a cell where they were counted', () => {
    assert.deepEqual(breakCellLines(split('ab cd ef'), 5), [0, 6]);
    assert.deepEqual(breakCellLines(split('abcdefgh'), 3), [0, 3, 6]);
    assert.deepEqual(breakCellLines(split('a/bc/d'), 3), [0, 2, 5]);
    assert.deepEqual(breakCellLines([], 3), [0]);
});

const texts = [['name', 'what it does'], ['a', 'word '.repeat(30).trim()]];
const natural = [4, 149];
const lines = texts.map((row) => row.map((text, column) => countCellLines(split(text), natural[column])));

test('plans the widths of the columns for the room there is', () => {
    const chooseWidths = planWidths(lines, natural);
    assert.deepEqual(chooseWidths(153), [4, 149]);
    // The long cell takes two lines at 74 columns. It gets the rest of the room too, and a wide table does not shrink while the user types.
    assert.deepEqual(chooseWidths(100), [4, 96]);
    assert.deepEqual(chooseWidths(8), [4, 4]);
    assert.deepEqual(planWidths([[countCellLines([{ width: 3 }], 3)]], [3])(2), undefined);
});

test('cuts a word in two only where there is no room for it', () => {
    assert.deepEqual(weighCutWords(split('ab 漢 cdef'), 5, 1), [300, 100, 100, 0, 0]);
    // An address is long enough to be cut in most tables.
    assert.equal(weighCutWords(split('x'.repeat(40)), 30, 0.01)[29], 0.01);
    assert.equal(measureLongestWord(split(`ab cdef ${'x'.repeat(40)}`)), 40);
    assert.equal(measureLongestWord(split(`ab cdef ${'x'.repeat(40)}`), 20), 4);
    const rows = [['topic', 'notes'], ['budget', 'word '.repeat(12).trim()]];
    const widths = [6, 59];
    const cells = rows.map((row) => row.map((text, column) => countCellLines(split(text), widths[column])));
    const cutWords = widths.map((width, column) => rows.map((row) => weighCutWords(split(row[column]), width, 1)).reduce((sums, cuts) => sums.map((sum, i) => sum + cuts[i])));
    // Four lines with the word cut, or five with the word as it is.
    assert.deepEqual(planWidths(cells, widths)(24), [5, 19]);
    assert.deepEqual(planWidths(cells, widths, cutWords)(24), [6, 18]);
    // Where a cut word counts as a part of a line, the search for the widths still ends.
    const [x, y] = ['x'.repeat(21), 'y'.repeat(24)];
    const long = [['table', 'meeting'], ['meeting budget', 'table table'], ['budget budget budget word', `meeting ${x}`], ['to word word of of', 'word budget a word budget'], [`${x} ${y}`, 'table']];
    const longest = [46, 29];
    const weights = longest.map((width, column) => long.map((row) => weighCutWords(split(row[column]), width, 0.01)).reduce((sums, cuts) => sums.map((sum, i) => sum + cuts[i])));
    assert.deepEqual(planWidths(long.map((row) => row.map((text, column) => countCellLines(split(text), longest[column]))), longest, weights)(7)?.reduce((sum, width) => sum + width), 7);
});

test('shares the room among the columns in equal parts', () => {
    const chooseWidths = shareWidths([4, 6, 5], [4, 26, 15]);
    assert.deepEqual(chooseWidths(60), [4, 26, 15]);
    assert.deepEqual(chooseWidths(45), [4, 26, 15]);
    assert.deepEqual(chooseWidths(30), [4, 14, 12]);
    // A column that wants less than its part gets all that it wants.
    assert.deepEqual(chooseWidths(37), [4, 18, 15]);
    assert.deepEqual(chooseWidths(15), [4, 6, 5]);
    assert.deepEqual(chooseWidths(14), undefined);
});

test('widens a column for a cell that got longer, when that keeps its row as tall as it was', () => {
    const count = (text: string, width: number) => countCellLines(split(text), width);
    const before = [[count('name', 4), count('note', 9)], [count('code', 4), count('some text', 9)]];
    // The cell shows its two symbols, and would take a second line.
    const after = [before[0], [count('`code`', 6), before[1][1]]];
    assert.deepEqual(widenColumns([4, 9], 15, before, after, [4, 4]), [6, 9]);
    assert.deepEqual(widenColumns([4, 9], 14, before, after, [4, 4]), [4, 9]);
    // Without free room, another column gives what it does not need.
    assert.deepEqual(widenColumns([4, 12], 16, before, after, [4, 4]), [6, 10]);
    // Not when that would cut a word of its own.
    assert.deepEqual(widenColumns([4, 12], 16, before, after, [4, 11]), [4, 12]);
    // Another cell of the column takes two lines, and its text would move.
    const wrapped = [...before, [count('ab cd', 5), count('', 9)]];
    assert.deepEqual(widenColumns([4, 9], 15, wrapped, [...after, wrapped[2]], [4, 4]), [4, 9]);
});

test('keeps the text at its full size, and has no layout when it cannot fit', () => {
    const chooseWidths = planWidths(lines, natural);
    // The header takes two lines of source with its line of dashes, and needs one line of text.
    const roomy = layoutTable(chooseWidths, lines, [2, 2], 100, 12, 18)!;
    assert.deepEqual(roomy.widths, [4, 91]);
    assert.equal(roomy.lineHeight, 18);
    assert.deepEqual([roomy.tops, roomy.heights], [[0, 34], [34, 38]]);
    // A large heading above the table reaches into its first line.
    const lowered = layoutTable(chooseWidths, lines, [2, 2], 100, 12, 18, 4)!;
    assert.deepEqual([lowered.tops, lowered.heights], [[4, 34], [30, 38]]);
    // In a narrow editor the lines of text move closer together, down to what the font allows.
    const narrow = layoutTable(chooseWidths, lines, [2, 2], 76, 12, 18)!;
    assert.deepEqual(narrow.widths, [4, 67]);
    assert.equal(narrow.lineHeight, 16);
    assert.equal(layoutTable(chooseWidths, lines, [2, 1], 76, 12, 18), undefined);
    // A row that needs more than its own lines takes the room that another row leaves free.
    const shared = layoutTable(chooseWidths, lines, [2, 4], 40, 12, 18)!;
    assert.deepEqual([shared.tops, shared.heights], [[0, 21], [21, 87]]);
    // fitTableRows matches layoutTable directly on fixed widths and padding without a dummy wrapColumn.
    assert.deepEqual(fitTableRows(roomy.widths, roomy.padding, lines, [2, 2], 12, 18), roomy);
    assert.deepEqual(fitTableRows(lowered.widths, lowered.padding, lines, [2, 2], 12, 18, 4), lowered);
    assert.equal(fitTableRows(narrow.widths, narrow.padding, lines, [2, 1], 12, 18), undefined);
});
