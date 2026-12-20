import assert from 'node:assert/strict';
import { test } from 'node:test';
import { collectMarkup } from '../src/features/markdown-editing/markup.ts';

function read(text: string, kind: string): string[] {
    return collectMarkup(text).filter((markup) => markup.kind === kind).map(({ from, to }) => text.slice(from, to));
}

// What is left on screen while the cursor is somewhere else.
function hideMarkup(text: string): string {
    const hidden = collectMarkup(text).filter(({ kind }) => ['hidden', 'formula'].includes(kind));
    return [...text].filter((_char, i) => !hidden.some(({ from, to }) => from <= i && i < to)).join('');
}

test('hides the symbols of inline formatting', () => {
    assert.equal(hideMarkup('A **bold** and *italic* and ***both*** and ~~gone~~ and `code` end'), 'A bold and italic and both and gone and code end');
    assert.equal(hideMarkup('# Title\n\n## Closed ##\n\nText \\* star'), 'Title\n\nClosed\n\nText * star');
});

test('hides the address of a link, and leaves brackets that are not a link', () => {
    assert.equal(hideMarkup('See [the docs](https://example.com "Docs") and [draft] and <https://example.com>'), 'See the docs and [draft] and https://example.com');
});

test('tells formulas from prices', () => {
    assert.deepEqual(read('It costs $5 or $10, while $x_1 + \\$2$ is math and `$y$` is code', 'formula'), ['$x_1 + \\$2$']);
    assert.deepEqual(read('Text\n$$\na + b\n$$\nand $$c$$ here', 'formula'), ['$$\na + b\n$$', '$$c$$']);
    assert.deepEqual(read('Set $HOME or `$PATH` first', 'formula'), []);
});

test('keeps a formula that is still open from taking in the text after it', () => {
    const text = '$$\na + b\n\nA **bold** word';
    assert.deepEqual(read(text, 'formula'), []);
    assert.deepEqual(read(text, 'strong'), ['**bold**']);
});

test('reads the formula inside a quote without the > of each line', () => {
    const [formula] = collectMarkup('> $$\n> a\n> + b\n> $$').filter(({ kind }) => kind === 'formula');
    assert.equal(formula.tex, 'a\n+ b');
    const [inline] = collectMarkup('> So $a +\n> b$ holds').filter(({ kind }) => kind === 'formula');
    assert.equal(inline.tex, 'a +\nb');
});

test('leaves out of the text of a quote what has a color of its own', () => {
    assert.deepEqual(read('> A *b* and ~~c~~ `d`\n>\n> > e **f**\n\ng', 'quoteText'), ['> A ', ' and ~~c~~ ', '\n>\n> > e ']);
});

test('hides both fences of a code block, and none while it is still open', () => {
    const closed = '```python title="a"\nx = 1\n```';
    assert.equal(hideMarkup(closed), '\nx = 1\n');
    const [block] = collectMarkup(closed).filter(({ kind }) => kind === 'codeBlock');
    assert.equal(block.code?.language, 'python');
    assert.equal(hideMarkup('```python\nx = 1'), '```python\nx = 1');
});

test('gives two code blocks in a row their own top and bottom', () => {
    const text = '```\na\n```\n\n```\nb\n```';
    assert.deepEqual([read(text, 'codeBlockTop').length, read(text, 'codeBlockRaisedTop').length], [1, 1]);
    assert.deepEqual(read(text, 'codeBlock'), ['a', 'b']);
});

test('reads code in a list without its indentation', () => {
    const text = '- item\n\n  ```js\n  if (a) {\n      b();\n  }\n  ```';
    const [block] = collectMarkup(text).filter(({ kind }) => kind === 'codeBlock');
    assert.equal(block.code?.pieces.map(({ from, to }) => text.slice(from, to)).join(''), 'if (a) {\n    b();\n}');
});

test('replaces list symbols and checkboxes', () => {
    assert.equal(hideMarkup('- one\n- [ ] two\n- [x] three\n1. four\n2. [ ] five'), ' one\n two\n three\n1. four\n2.  five');
    assert.deepEqual(read('- [ ] two\n- [x] three', 'doneTaskText'), ['three']);
    assert.deepEqual(read('> - [x] > 3  \n>   four ', 'doneTaskText'), ['> 3', 'four']);
});

test('sees no checkbox without a space behind it, with both kinds of line endings', () => {
    for (const end of ['\n', '\r\n']) assert.equal(read(`- [ ]${end}- [ ] a`, 'openTask').length, 1);
});

test('leaves frontmatter as it is written, and takes no other text between two rules for it', () => {
    const text = '---\ntitle: a\n---';
    for (const whole of [text, `${text}\n\nA word`, text.replaceAll('\n', '\r\n'), '---\n# note\na:\n  - b\n---']) {
        assert.equal(hideMarkup(whole), whole);
        assert.equal(read(whole, 'frontmatter').length, 1);
    }
    assert.deepEqual(read('---\ntags:\n---\n# Top\n\n---', 'frontmatter'), ['---\ntags:\n---']);
    for (const other of ['---\ntitle: a\n\nA **bold** word', '---\n\nA **bold** word\n\n---', '---\nhttps://example.com **bold**\n\n---']) {
        assert.deepEqual(read(other, 'frontmatter'), []);
        assert.deepEqual(read(other, 'strong'), ['**bold**']);
    }
    assert.deepEqual(read(`${text}\n\n# Top\n\nA **bold** word`, 'strong'), ['**bold**']);
    assert.deepEqual(read(`${text}\n\n# Top\n\nA **bold** word`, 'heading1'), ['# Top']);
});

test('reads two pairs of brackets as a link only where the file gives the name an address', () => {
    for (const plain of ['The recurrence is dp[i][j] here', 'A note[^1][^2]\n\n[^1]: one\n[^2]: two']) assert.equal(hideMarkup(plain), plain);
    assert.equal(hideMarkup('See [the guide][Setup  page] and [setup page][]\n\n[setup page]: setup.md'), 'See the guide and setup page\n\n[setup page]: setup.md');
});

test('shows an image without a description as nothing but its icon', () => {
    assert.equal(hideMarkup('An ![](a.png) here, and [](b.md)'), 'An  here, and [](b.md)');
});

test('reads a table by row, with the line of dashes in the first one', () => {
    const readTable = (text: string) => collectMarkup(text).find(({ kind }) => kind === 'tableRow')?.table;
    const text = '| **a** | `b` |\n| :-: | --: |\n| x \\| y |  | extra |';
    assert.deepEqual(read(text, 'tableRow'), ['| **a** | `b` |\n| :-: | --: |', '| x \\| y |  | extra |']);
    const table = readTable(text)!;
    assert.deepEqual(table.alignments, ['center', 'right']);
    assert.deepEqual(table.rows.map(({ cells }) => cells.map((cell) => text.slice(cell.from, cell.to))), [['**a**', '`b`'], ['x \\| y', '']]);
    assert.deepEqual(table.rows[0].cells[0].inside.map(({ kind }) => kind), ['strong', 'hidden', 'hidden']);
    assert.equal(readTable('|\n|-|'), undefined);
    assert.deepEqual(readTable('| a |\r\n| --- |\r\n| b |\r\n')?.rows.map(({ from, to, lines }) => [from, to, lines]), [[0, 14, ['| a |', '| --- |']], [16, 21, ['| b |']]]);
    assert.equal(readTable('| a |\n| - |  \n| b |')?.rows.length, 2);
    const quoted = readTable('> | a |\n> | - |\n> | b |')!;
    assert.equal(quoted.isInQuote, true);
    assert.deepEqual(quoted.rows.map(({ lines }) => lines), [['> | a |', '> | - |'], ['> | b |']]);
});

test('gives every cell of a table a place for the cursor', () => {
    const readRooms = (text: string) => collectMarkup(text).find(({ kind }) => kind === 'tableRow')!.table!.rows.map(({ cells }) => cells.map(({ room }) => [room.from, room.to]));
    // The space behind the first pipe is not a place for the cursor, and all the spaces behind the text are.
    assert.deepEqual(readRooms('| a |   b   ||  |\n|-|-|-|-|'), [[[2, 4], [6, 12], [13, 13], [15, 16]]]);
    // A row needs no pipe at its ends, and a cell past the last column is not part of the table.
    assert.deepEqual(readRooms('a | b\n-|-\nc |'), [[[0, 2], [4, 5]], [[10, 12]]]);
    assert.deepEqual(readRooms('| h | i |\n|-|-|\n| x \\| y |  | extra |')[1], [[18, 25], [27, 28]]);
    // The parser leaves out the spaces at the end of a row, which the user types on the way to the next word.
    assert.deepEqual(readRooms('a | b \n-|-\nc | d  \r\n'), [[[0, 2], [4, 6]], [[11, 13], [15, 18]]]);
});

test('draws an image only where it has a line to itself', () => {
    const text = 'See ![a](b.png) here\n\n> ![c](<d e.png>)\n\n- ![f](g.png)';
    assert.deepEqual(read(text, 'image'), ['![a](b.png)']);
    assert.deepEqual(collectMarkup(text).filter(({ kind }) => kind === 'imageBlock').map(({ address }) => address), ['d e.png', 'g.png']);
    const named = '![one][Pic]\n\n![pic][]\n\n![none][other]\n\n[pic]: <h.png>\n[pic]: i.png';
    assert.deepEqual(collectMarkup(named).filter(({ kind }) => kind === 'imageBlock').map(({ address }) => address), ['h.png', 'h.png']);
});

test('shows no heading yet while the user types the first dashes below a paragraph', () => {
    const readSources = (text: string) => collectMarkup(text).filter(({ kind }) => kind.startsWith('heading')).map(({ source }) => source);
    assert.deepEqual(readSources('To buy\n- '), [{ from: 7, to: 9 }]);
    assert.deepEqual(readSources('To buy\n---'), [undefined]);
    assert.deepEqual(readSources('# To buy'), [undefined]);
});

test('marks each line of a quote once, and a rule inside of it', () => {
    assert.deepEqual(read('> > deep\n>\n> ---\n> two\n\n---', 'quoteLine'), ['> > deep', '>', '> ---', '> two']);
    assert.deepEqual(read('> > deep\n>\n> ---\n> two\n\n---', 'quotedRule'), ['---']);
    assert.deepEqual(read('> one\n\n---', 'rule'), ['---']);
});

test('draws a picture behind the box of a list item', () => {
    assert.deepEqual(read('- [ ] ![pic](a.png)\n1. ![pic](b.png)\n\nText ![pic](c.png)', 'imageBlock'), ['![pic](a.png)', '![pic](b.png)']);
});
