import assert from 'node:assert/strict';
import { test } from 'node:test';
import { countCellLines, countSourceLines, layoutTable, measureCharacter } from '../src/features/markdown-editing/table-layout.ts';

const split = (text: string) => [...text].map((char) => ({ width: measureCharacter(char), isSpace: char === ' ', canBreakAfter: char === '/' }));

test('wraps a line of source where VS Code does', () => {
    const count = (line: string, column: number) => countSourceLines(line, column, column, 4)[0];
    assert.equal(count('aaaa bbbb', 9), 1);
    assert.equal(count('aaaa bbbb', 8), 2);
    // A space that does not fit takes the word in front of it along.
    assert.equal(count('aaaa bbbb cc', 9), 2);
    assert.equal(count('a'.repeat(25), 10), 3);
    assert.equal(count('漢字漢字', 4), 2);
    assert.equal(count('漢字漢字', 7), 1);
    assert.equal(count('', 10), 1);
    // A tab reaches to the next multiple of the tab size, and the lines after the first one are indented as far.
    assert.equal(count('\taaaa', 8), 1);
    assert.equal(count('\taaaa', 7), 2);
    assert.equal(count('\taaaa bbbb cc', 9), 3);
});

test('counts the lines of a cell at every width', () => {
    assert.deepEqual(countCellLines(split('ab cd'), 5), [4, 2, 2, 2, 1]);
    assert.deepEqual(countCellLines([{ width: 3 }], 3), [Infinity, Infinity, 1]);
    assert.deepEqual(countCellLines([], 2), [1, 1]);
    assert.deepEqual(countCellLines(split('ab/cde'), 6), [6, 4, 2, 2, 2, 1]);
});

test('gives the room to the column that needs it, and shrinks the text only when that is not enough', () => {
    const texts = [['name', 'what it does'], ['a', 'word '.repeat(30).trim()]];
    const natural = [4, 149];
    const lines = texts.map((row) => row.map((text, column) => countCellLines(split(text), natural[column])));
    const roomy = layoutTable(lines, natural, [2, 2], 100, 12, 18);
    assert.equal(roomy.fontScale, 1);
    assert.equal(roomy.widths![0], 4);
    assert.ok(lines[1][1][roomy.widths![1] - 1] <= 2);
    assert.ok(layoutTable(lines, natural, [2, 2], 76, 12, 18).fontScale < 1);
    assert.equal(layoutTable(lines, natural, [2, 1], 76, 12, 18).widths, undefined);
});
