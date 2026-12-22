import assert from 'node:assert/strict';
import { test } from 'node:test';
import { collectMarkup, listTables } from '../src/features/markdown-editing/markup.ts';
import { applyEdits, commitTableEdits, coverText, findButtons, findCell, findColumnGoal, findGoal, findHeldTable, findPadding, fitEdit, guardPipe, isDashes, isWholeLines, keepCell, measureGoal, readGoal, readSheet, replaceCellSpan, separateTables, snapCursor, splitRow, stepCursor, stepInText, stepRow, writeCellText, writeEmptyRow } from '../src/features/markdown-editing/table-cursor.ts';

const text = '| a1 | bb1    |\n|----|--------|\n| a2 | **b2** |\n|  | b3 |';
const table = collectMarkup(text).find(({ kind }) => kind === 'tableRow')!.table!;
// The place in the file in front of the first time a piece of the text shows up.
const findText = (piece: string) => text.indexOf(piece);
const findPlace = (offset: number) => findCell([table], offset)!;

test('finds the cell of a place in the file, and none between the cells', () => {
    assert.deepEqual([findPlace(findText('a1')).row, findPlace(findText('a1')).column], [0, 0]);
    assert.deepEqual([findPlace(findText('b2')).row, findPlace(findText('b2')).column], [1, 1]);
    // In front of the first pipe, on a pipe, in the line of dashes, and past the last pipe.
    for (const offset of [0, findText(' | bb1') + 2, findText('----'), text.length]) assert.equal(findCell([table], offset), undefined);
    // The spaces that line up the pipes are in the cell.
    assert.equal(findPlace(findText('bb1') + 7).column, 1);
    assert.equal(findPadding(findPlace(findText('bb1')).cell), findText('bb1') + 6);
    assert.equal(findPadding(findPlace(findText('a1')).cell), findText('a1') + 2);
    // An empty cell has one place.
    assert.equal(findPlace(findText('|  |') + 2).row, 2);
});

test('steps through the text of a cell, and on to the cell next to it', () => {
    const step = (offset: number, isForward: boolean, isByWord = false, anchor?: number) => stepCursor(text, findPlace(offset), offset, isForward, isByWord, anchor);
    assert.equal(step(findText('a1'), true), findText('a1') + 1);
    assert.equal(step(findText('a1') + 2, true), findText('bb1'));
    assert.equal(step(findText('bb1'), false), findText('a1') + 2);
    // The spaces that line up the pipes are skipped, and the line of dashes too.
    assert.equal(step(findText('bb1') + 3, true), findText('a2'));
    assert.equal(step(findText('a2'), false), findText('bb1') + 3);
    // The end of a selection that grows takes the whole cell.
    assert.equal(step(findText('a1') + 2, true, false, findText('a1')), findText('bb1') + 3);
    assert.equal(step(findText('bb1'), false, false, findText('bb1') + 3), findText('a1'));
    // One that shrinks gives the whole cell back.
    assert.equal(step(findText('bb1'), false, false, findText('a1')), findText('a1') + 2);
    assert.equal(step(findText('a1') + 2, true, false, findText('bb1') + 3), findText('bb1'));
    assert.equal(step(findText('a2') + 2, true, true), findText('**b2'));
    assert.equal(step(findText('**b2'), true, true), findText('**b2') + 2);
    assert.equal(step(findText('**b2') + 2, true, true), findText('**b2') + 4);
    assert.equal(step(findText('a1'), false), undefined);
    assert.equal(step(findText('b3') + 2, true), undefined);
});

test('steps over a whole character or a whole word', () => {
    const emoji = 'a 👩‍👩‍👧 née';
    const whole = { from: 0, to: emoji.length };
    assert.equal(stepInText(emoji, whole, 2, true, false), 10);
    assert.equal(stepInText(emoji, whole, 10, false, false), 2);
    assert.equal(stepInText(emoji, whole, emoji.length, true, false), emoji.length);
    assert.equal(stepInText('one, two', { from: 0, to: 8 }, 0, true, true), 3);
    assert.equal(stepInText('one, two', { from: 0, to: 8 }, 3, true, true), 4);
    assert.equal(stepInText('one, two', { from: 0, to: 8 }, 8, false, true), 5);
    assert.equal(stepInText('one, two', { from: 2, to: 8 }, 3, false, true), 2);
    // A pipe and a line break are one character in a cell.
    assert.equal(stepInText('a\\|b<br>c', { from: 0, to: 9 }, 1, true, false), 3);
    assert.equal(stepInText('a\\|b<br>c', { from: 0, to: 9 }, 3, false, false), 1);
    assert.equal(stepInText('a\\|b<br>c', { from: 0, to: 9 }, 8, false, false), 4);
});

test('goes up and down in the same column', () => {
    const step = (offset: number, column: number, distance: number, isDown: boolean) => stepRow(text, findPlace(offset), { column, distance }, isDown);
    // The stars do not show, so they do not count.
    assert.equal(step(findText('bb1') + 1, 1, 1, true), findText('**b2') + 3);
    assert.equal(step(findText('bb1') + 3, 1, 3, true), findText('**b2') + 4);
    assert.equal(step(findText('**b2') + 6, 1, 6, true), findText('b3') + 2);
    assert.equal(step(findText('a2'), 0, 1, true), findText('|  |') + 2);
    assert.equal(step(findText('a2'), 0, 0, false), findText('a1'));
    assert.equal(step(findText('a1'), 0, 0, false), undefined);
    assert.equal(step(findText('b3'), 1, 0, true), undefined);
    // A row can be short, and a lone pipe has one empty cell. The column stays the same on the way.
    const uneven = '| a | b |\n|---|---|\n| c |\n|\n| d\\|e | f |';
    const { table: rows } = collectMarkup(uneven).find(({ kind }) => kind === 'tableRow')!;
    const down = (offset: number, column: number, distance: number) => stepRow(uneven, findCell([rows!], offset)!, { column, distance }, true);
    assert.equal(down(uneven.indexOf('b') + 1, 1, 1), uneven.indexOf('c') + 1);
    const pipe = uneven.indexOf('\n|\n') + 2;
    assert.equal(down(uneven.indexOf('c') + 1, 1, 1), pipe);
    assert.equal(down(pipe, 1, 1), uneven.indexOf('f') + 1);
    // A pipe with its backslash is drawn as one character.
    assert.equal(down(pipe, 0, 2), uneven.indexOf('d') + 3);
});

test('keeps its place on the screen between rows and at the edge of a table', () => {
    const source = '| Guide | Price | Note |\n|---|--:|:-:|\n| [Guide](https://example.com) to it | 5 | a |\n| `b` | 12345 | abcde |';
    const { table: rows } = collectMarkup(source).find(({ kind }) => kind === 'tableRow')!;
    const place = (piece: string, add = 0) => source.indexOf(piece) + add;
    const down = (offset: number) => stepRow(source, findCell([rows!], offset)!, readGoal(source, findCell([rows!], offset)!, offset), true);
    // The cursor stays out of the hidden address.
    assert.equal(down(place('Guide', 5)), place('Guide](', 5));
    // A column that is lined up on the right counts from there, and a centered one from the middle.
    assert.equal(down(place('Price', 5)), place('5', 1));
    assert.equal(down(place('5 |', 0)), place('12345', 4));
    assert.equal(down(place('a |', 1)), place('abcde', 3));
    const enter = (x: number, row = 0) => findGoal(source, rows!, row, findColumnGoal(source, rows!, x));
    assert.deepEqual([enter(0), enter(3), enter(100)], [place('Guide'), place('Guide', 2), place('Note', 4)]);
    const measure = (offset: number) => measureGoal(source, rows!, readGoal(source, findCell([rows!], offset)!, offset));
    assert.equal(measure(place('Guide', 2)), 3);
    assert.equal(enter(measure(place('12345', 4)), 2), place('12345', 4));
});

test('puts a cursor that is between the cells into a cell', () => {
    // On its way along the line, the cursor goes on to the next cell.
    assert.equal(snapCursor(table, findText(' | bb1') + 2, 1), findText('bb1'));
    assert.equal(snapCursor(table, findText(' | bb1') + 2, -1), findText('a1') + 2);
    assert.equal(snapCursor(table, text.length, 1), findText('b3') + 2);
    assert.equal(snapCursor(table, 0, -1), findText('a1'));
    // From anywhere else it goes to the nearest cell of its row. The line of dashes belongs to the first row.
    assert.equal(snapCursor(table, 0, 0), findText('a1'));
    assert.equal(snapCursor(table, findText('|----'), 0), findText('a1'));
    assert.equal(snapCursor(table, findText('----') + 2, 0), findText('a1') + 2);
    assert.equal(snapCursor(table, findText('----') + 8, 0), findText('bb1') + 3);
    assert.equal(snapCursor(table, findText('| a2'), 0), findText('a2'));
    assert.equal(snapCursor(table, text.length, 0), findText('b3') + 2);
});

test('covers the text of a selection without what holds the table together', () => {
    const cover = (source: string, from: number, to: number) => coverText(source, collectMarkup(source).flatMap(({ kind, table: rows }) => (kind === 'tableRow' ? [rows!] : [])).slice(0, 1), { from, to }).map((span) => source.slice(span.from, span.to));
    assert.deepEqual(cover(text, findText('1 | bb1'), findText('2** |')), ['1', 'bb1   ', 'a2', '**b']);
    assert.deepEqual(cover(text, findText('a1') + 2, findText('bb1')), []);
    // Inside of one cell, the space next to the pipe can be selected like any other.
    assert.deepEqual(cover(text, findText('b2** |') + 4, findText('b2** |') + 5), [' ']);
    // Around the table all of the text goes, but not the line breaks next to it. A table that is covered as a whole goes too.
    const between = `above\n\n${text}\n\nbelow`;
    assert.deepEqual(cover(between, 2, between.indexOf('a1') + 1), ['ove\n', 'a']);
    assert.deepEqual(cover(between, between.indexOf('b3'), between.length - 2), ['b3', '\nbel']);
    assert.deepEqual(cover(between, 0, between.length), [between]);
});

test('keeps the cells of a row without outer pipes', () => {
    const open = 'a | b\n--|--\nc | d';
    const row = collectMarkup(open).find(({ kind }) => kind === 'tableRow')!.table!.rows[1];
    assert.deepEqual(keepCell(open, row, { from: open.indexOf('c'), to: open.indexOf('c') + 1 }), { text: '| ', cursor: 2 });
    assert.deepEqual(keepCell(open, row, { from: open.indexOf('d'), to: open.indexOf('d') + 1 }), { text: '|', cursor: 0 });
    assert.deepEqual(keepCell(text, table.rows[1], { from: findText('a2'), to: findText('a2') + 2 }), { text: '', cursor: 0 });
    // The closing pipe of the row above is not one of this row.
    const closed = 'a | b |\n--|--|\nc | d |\ne | f |';
    const last = collectMarkup(closed).find(({ kind }) => kind === 'tableRow')!.table!.rows[2];
    assert.deepEqual(keepCell(closed, last, { from: closed.indexOf('e'), to: closed.indexOf('e') + 1 }), { text: '| ', cursor: 2 });
});

test('changes a table without breaking it apart', () => {
    // «» stand around what is replaced, and ^ shows where the cursor goes.
    const change = (marked: string, written: string) => {
        const from = marked.indexOf('«');
        const source = marked.replace(/[«»]/g, '');
        const rows = listTables(collectMarkup(source));
        const { edits, cursor } = fitEdit(source, rows, { from, to: marked.indexOf('»') - 1, text: written });
        const added = separateTables(source, rows, edits);
        const changed = applyEdits(applyEdits(source, edits), added);
        const active = edits[0].from + cursor;
        return `${changed.slice(0, active)}^${changed.slice(active)}`;
    };
    const head = '| a | b |\n|---|---|\n';
    assert.equal(change(`${head}| c«» | d |`, '|'), `${head}| c\\|^ | d |`);
    assert.equal(change(`${head}| c\\«» | d |`, '|'), `${head}| c\\|^ | d |`);
    assert.equal(change(`${head}| c«»\\|x | d |`, '\\'), `${head}| c\\^\\\\|x | d |`);
    assert.equal(change(`${head}|c«»|d|`, '\\'), `${head}|c\\^ |d|`);
    assert.equal(change(`${head}| c\\« »| d |`, ''), `${head}| c\\^ | d |`);
    assert.equal(change(`${head}| c\\«»\\| d |`, 'x'), `${head}| c\\x^\\ | d |`);
    assert.equal(change(`${head}| c«\\»\\| d |`, ''), `${head}| c^\\ | d |`);
    // Over several cells the pipes stay, and so does text that comes back with the same pipes.
    assert.equal(change(`${head}| «c | d» |`, 'x'), `${head}| x^ |  |`);
    assert.equal(change(`${head}| «c | d» |`, 'C | D'), `${head}| C | D^ |`);
    assert.equal(change(`${head}| «c | d\\»|e |`, 'C | D'), `${head}| C | D^\\|e |`);
    assert.equal(change(`${head}| «c | d» |`, 'x | y | z'), `${head}| x \\| y \\| z^ |  |`);
    // Without outer pipes, the first and the last cell need one to stay cells.
    assert.equal(change('a | b | c\n--|--|--\n«d | e» | f', ''), 'a | b | c\n--|--|--\n| ^ |  | f');
    assert.equal(change('a | «b | c»\n--|--|--\nd | e | f', ''), 'a | ^ | |\n--|--|--\nd | e | f');
    assert.equal(change('a | b\n--|--\n«c» | d', ' '), 'a | b\n--|--\n|  ^ | d');
    assert.equal(change('a | b\n--|--\nc | «d»', ' '), 'a | b\n--|--\nc |  ^|');
    // The paragraph below a table stays one.
    assert.equal(change(`${head}| c | «d |\n\nThe »end.`, ''), `${head}| c | ^ |\n\nend.`);
    assert.equal(change(`${head}| c | «d |\n\nThe end.»\n\nMore.`, ''), `${head}| c | ^ |\n\n\nMore.`);
    // A row can be short, and a pipe at its end starts the next cell.
    assert.equal(change(`${head}| c«» |`, '|'), `${head}| c|^ |`);
});

test('puts the buttons of a table behind the last pipes of its lines', () => {
    // Writes + at the places for a new column, and ^ at the place for a new row.
    const markButtons = (source: string) => {
        const { forColumn, forRow } = findButtons(source, listTables(collectMarkup(source))[0]);
        return applyEdits(source, [...forColumn.map((from) => ({ from, to: from, text: '+' })), ...(forRow === undefined ? [] : [{ from: forRow, to: forRow, text: '^' }])]);
    };
    assert.equal(markButtons('| a | b |\n|---|---|\n| c | d |\n| e | f |\n\nx'), '| a | b |\n|---|---|+\n| c | d |+\n| e | f |^\n\nx');
    assert.equal(markButtons('| a | b |\r\n|---|---|\r\n\r\nx'), '| a | b |+\r\n|---|---|^\r\n\r\nx');
    assert.equal(markButtons('> | a |\n> |---|\n> | c |\n>\n> x'), '> | a |\n> |---|+\n> | c |^\n>\n> x');
    assert.equal(markButtons('| a |  \n|---|  \n\nx'), '| a |+  \n|---|  ^\n\nx');
    // With a row or a header without a pipe at its end, with text right below, and at the end of the file.
    assert.equal(markButtons('| a | b\n|---|---|\n\nx'), '| a | b\n|---|---|\n\nx');
    assert.equal(markButtons('| a | b |\n|---|---|\n| c | d\n| e | f |\n\nx'), '| a | b |\n|---|---|\n| c | d\n| e | f |\n\nx');
    assert.equal(markButtons('| a |\n|---|\n| c |\n# x'), '| a |\n|---|+\n| c |\n# x');
    assert.equal(markButtons('| a |\n|---|\n| c |'), '| a |\n|---|+\n| c |');
});

test('keeps a table apart from the text next to it', () => {
    const separate = (marked: string, written: string) => {
        const source = marked.replace(/[«»]/g, '');
        const edits = [{ from: marked.indexOf('«'), to: marked.indexOf('»') - 1, text: written }];
        const added = separateTables(source, listTables(collectMarkup(source)), edits);
        return applyEdits(applyEdits(source, edits), added);
    };
    const rows = '| a | b |\n|---|---|\n| c | d |\n';
    assert.equal(separate(`${rows}«»\nNext.`, 'Text.'), `${rows}\nText.\nNext.`);
    assert.equal(separate(`${rows}«»`, 'Text.'), `${rows}\nText.`);
    assert.equal(separate(`${rows}«\n»Next.`, ''), `${rows}\nNext.`);
    assert.equal(separate(`Text.«\n»${rows}`, ''), `Text.\n${rows}`);
    assert.equal(separate(`> | a | b |\n> |---|---|\n> «»\n> end`, 'x'), `> | a | b |\n> |---|---|\n>\n> x\n> end`);
    // A row, a heading and a text further down are meant to be there.
    assert.equal(separate(`${rows}«»`, '| e |'), `${rows}| e |`);
    assert.equal(separate(`${rows}«\n»# Next`, ''), `${rows}# Next`);
    assert.equal(separate(`${rows}\n«»`, 'x'), `${rows}\nx`);
    // Only a list that starts with 1 can follow a table without a blank line.
    assert.equal(separate(`${rows}«\n»1. Next`, ''), `${rows}1. Next`);
    assert.equal(separate(`${rows}«\n»2. Next`, ''), `${rows}\n2. Next`);
    // Without a pipe at the start of the rows, only a line with a pipe in it is one.
    assert.equal(separate('a | b\n--|--\nc | d\n«»', 'e'), 'a | b\n--|--\nc | d\n\ne');
    assert.equal(separate('a | b\n--|--\nc | d\n«»', 'e | f'), 'a | b\n--|--\nc | d\ne | f');
    assert.equal(separate('名 | 值\n--|--\nc | d\n«»', 'e | f'), '名 | 值\n--|--\nc | d\ne | f');
    // A row on the only blank line below a table, and rows that go away together with that line.
    assert.equal(separate(`${rows}«»\nNext.`, '|'), `${rows}|\n\nNext.`);
    assert.equal(separate(`${rows}«»\r\nNext.`.replace(/(?<!\r)\n/g, '\r\n'), '|'), `${rows}|\n\nNext.`.replace(/\n/g, '\r\n'));
    assert.equal(separate(`${rows}«| e | f |\n\n»Next.`, ''), `${rows}\nNext.`);
    assert.equal(separate(`${rows}«| e | f |\n»# Next`, ''), `${rows}# Next`);
    assert.equal(separate('a | b\n--|--\nc | d\n«\n»Next.', ''), 'a | b\n--|--\nc | d\n\nNext.');
    // The line between two tables keeps them apart, and a line that is the header of the next table is no row of this one.
    assert.equal(separate(`${rows}«\n»${rows}`, ''), `${rows}\n${rows}`);
    assert.equal(separate(`a | b\n«x\n\n»${rows}`, ''), `a | b\n\n${rows}`);
    assert.equal(separate(`a | b\n«\n»${rows}`, ''), `a | b\n\n${rows}`);
    assert.equal(separate(`a | b«\n»\n${rows}`, ''), `a | b\n\n${rows}`);
    // A whole table that goes in above a text does not take it in.
    assert.equal(separate('Text.\n\n«»Next.', rows), `Text.\n\n${rows}\nNext.`);
    assert.equal(separate('Text.\n\n«»# Next', rows), `Text.\n\n${rows}# Next`);
    assert.equal(separate('```\n«»Next.\n```', rows), `\`\`\`\n${rows}Next.\n\`\`\``);
    assert.equal(separate('```js``` is code\n\n«»Next.', rows), `\`\`\`js\`\`\` is code\n\n${rows}\nNext.`);
    assert.equal(separate('| a | b |\n| --- | --- «»|\nfoo\n| c | d |', '| --- '), '| a | b |\n| --- | --- | --- |\nfoo\n| c | d |');
    // A copied table can come without a line break at its end.
    assert.equal(separate('Text.\n«»\nNext.', rows.trimEnd()), `Text.\n${rows}\nNext.`);
    assert.equal(separate('Text.\n\n«»Next.', rows.trimEnd()), `Text.\n\n${rows}\nNext.`);
    assert.equal(separate('Text.\n\n«»', rows.trimEnd()), `Text.\n\n${rows.trimEnd()}`);
    assert.equal(separate('> Text.\n«»> Next.', rows.replace(/^(?=.)/gm, '> ')), `> Text.\n${rows.replace(/^(?=.)/gm, '> ')}>\n> Next.`);
    assert.equal(separate(`${rows.trimEnd()}«\n\n»${rows}`, ''), `${rows}\n${rows}`);
    assert.equal(separate(`${rows}«»\n${rows}`, '| e | f |'), `${rows}| e | f |\n\n${rows}`);
    const held = (marked: string, isForward: boolean) => findHeldTable(marked.replace('^', ''), listTables(collectMarkup(marked.replace('^', ''))), marked.indexOf('^'), isForward) !== undefined;
    assert.deepEqual([held(`${rows}\n^Next.`, false), held(`${rows}^\nNext.`, true), held(`Text.^\n${rows}`, true), held(`${rows}\n\n^Next.`, false)], [true, true, true, false]);
});

test('keeps the order of edits at one place', () => {
    assert.equal(applyEdits('ab', [{ from: 1, to: 1, text: '1' }, { from: 1, to: 1, text: '2' }, { from: 0, to: 0, text: '0' }]), '0a12b');
    assert.deepEqual(['|---|:-:|', '> | --- |', '--|--', '| a | b |', '| - a |', ''].map(isDashes), [true, true, true, false, false, false]);
});

test('writes an empty row and the text of a paste', () => {
    assert.deepEqual(writeEmptyRow('  > | a | b |', 2), { line: '  > |  |  |', rooms: [6, 9] });
    assert.equal(writeCellText('one\r\ntwo | three \\| four\n'), 'one<br>two \\| three \\| four');
    assert.equal(writeCellText('x \\\\| y'), 'x \\\\\\| y');
});

test('tells blocks of cells and whole lines from other text', () => {
    assert.deepEqual(readSheet('a\tb\r\nc\td\r\n'), [['a', 'b'], ['c', 'd']]);
    assert.deepEqual(readSheet('a\tb\n\tc\te'), [['a', 'b'], ['', 'c', 'e']]);
    assert.deepEqual(readSheet('"two\nlines"\t"a ""b"""\t"c"\t'), [['two\nlines', 'a "b"', '"c"', '']]);
    assert.deepEqual([readSheet('a\nb'), readSheet('if a:\n\tb'), readSheet('\ta\n\tb')], [undefined, undefined, undefined]);
    assert.deepEqual(['| a | b |', 'a | b', '> | a \\| b |', '|a|b', 'a', '| a | |'].map(splitRow), [['a', 'b'], ['a', 'b'], ['a \\| b'], ['a', 'b'], ['a'], ['a', '']]);
    const isWhole = (marked: string, written = '') => isWholeLines(marked.replace(/[«»]/g, ''), { from: marked.indexOf('«'), to: marked.indexOf('»') - 1, text: written });
    assert.deepEqual([isWhole('a\n«b\n»c'), isWhole('a«\nb»\nc'), isWhole('a\n«»b', 'c\n'), isWhole('a«»\r\nb', '\r\nc'), isWhole('a\n«b»', 'c')], [true, true, true, true, true]);
    assert.deepEqual([isWhole('a\n«»\nb', 'c'), isWhole('a\nb«\n»c'), isWhole('a«b\n»c'), isWhole('a«»b', '\n')], [false, false, false, false]);
});

test('replaceCellSpan guards trailing border pipes when clearing backslashes', () => {
    const source = '| a | b |\n|---|---|\n| x\\\\| y |';
    const [parsed] = listTables(collectMarkup(source));
    const row = parsed.rows[1];
    const span = { from: row.cells[0].to - 1, to: row.cells[0].to };
    const updated = applyEdits(source, [replaceCellSpan(source, row, span, '')]);
    assert.equal(updated, '| a | b |\n|---|---|\n| x\\ | y |');
    assert.equal(listTables(collectMarkup(updated))[0].rows[1].cells.length, 2);
});

test('handles leading newline safely in guardPipe, findHeldTable, and separateTables', () => {
    // guardPipe at offset 0 on leading-newline text must scan from 0, not index 1.
    assert.deepEqual(guardPipe('\n| a |', { from: 0, to: 1, text: '\\' }), { from: 0, to: 1, text: '\\ ' });
    // findHeldTable on a leading-newline table must treat the line above as blank.
    const leadingTable = '\n| a | b |\n|---|---|\n| c | d |';
    const tables = listTables(collectMarkup(leadingTable));
    assert.equal(findHeldTable(leadingTable, tables, 0, true), undefined);
    // separateTables / readLineAbove must not misread start <= 1 when text starts with a newline.
    const added = separateTables(leadingTable, tables, [{ from: 0, to: 0, text: 'x' }]);
    assert.equal(applyEdits(applyEdits(leadingTable, [{ from: 0, to: 0, text: 'x' }]), added), 'x\n| a | b |\n|---|---|\n| c | d |');
    const pipeAbove = separateTables(leadingTable, tables, [{ from: 0, to: 0, text: 'x | y' }]);
    assert.equal(applyEdits(applyEdits(leadingTable, [{ from: 0, to: 0, text: 'x | y' }]), pipeAbove), 'x | y\n\n| a | b |\n|---|---|\n| c | d |');
    // Replacing line 0 + newline with a bare pipe leaves start === 1 with source[0] === '|' and must still separate the table.
    const topPipe = 'a\n| c | d |\n| - | - |\n';
    const topPipeTables = listTables(collectMarkup(topPipe));
    const topPipeEdit = [{ from: 0, to: 2, text: '|' }];
    const topPipeResult = applyEdits(applyEdits(topPipe, topPipeEdit), separateTables(topPipe, topPipeTables, topPipeEdit));
    assert.equal(topPipeResult, '|\n\n| c | d |\n| - | - |\n');
    assert.equal(listTables(collectMarkup(topPipeResult)).length, 1);
});

test('commitTableEdits separates tables and shifts selections past inserted gaps', () => {
    const source = '| a | b |\n|---|---|\n| c | d |\n';
    const tables = listTables(collectMarkup(source));
    const atEnd = source.length;
    const separated = commitTableEdits(source, tables, [{ from: atEnd, to: atEnd, text: 'Next' }], [{ anchor: atEnd + 4, active: atEnd + 4 }]);
    assert.equal(separated.hasSeparated, true);
    assert.equal(separated.text, '| a | b |\n|---|---|\n| c | d |\n\nNext');
    assert.deepEqual(separated.selections, [{ anchor: atEnd + 5, active: atEnd + 5 }]);

    const inCell = source.indexOf('c');
    const plain = commitTableEdits(source, tables, [{ from: inCell, to: inCell + 1, text: 'C' }], [{ anchor: inCell + 1, active: inCell + 1 }]);
    assert.equal(plain.hasSeparated, false);
    assert.equal(plain.text, '| a | b |\n|---|---|\n| C | d |\n');
    assert.deepEqual(plain.selections, [{ anchor: inCell + 1, active: inCell + 1 }]);
});

test('measureGoal and findColumnGoal include the line prefix of a quoted table', () => {
    const quoted = '> | Guide | Price |\n> |---|---|\n> | alpha | 42 |';
    const [parsed] = listTables(collectMarkup(quoted));
    const offset = quoted.indexOf('Price') + 2;
    const goal = readGoal(quoted, findCell([parsed], offset)!, offset);
    const x = measureGoal(quoted, parsed, goal);
    // Prefix '> ' (2) + left of col 0 (1) + 'Guide' (5) + gap (2) + 2 = 12.
    assert.equal(x, 12);
    assert.equal(findGoal(quoted, parsed, 0, findColumnGoal(quoted, parsed, x)), offset);
});
