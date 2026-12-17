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
});

test('keeps a formula that is still open from taking in the text after it', () => {
    const text = '$$\na + b\n\nA **bold** word';
    assert.deepEqual(read(text, 'formula'), []);
    assert.deepEqual(read(text, 'strong'), ['**bold**']);
});

test('reads the formula inside a quote without the > of each line', () => {
    const [formula] = collectMarkup('> $$\n> a\n> + b\n> $$').filter(({ kind }) => kind === 'formula');
    assert.equal(formula.tex, 'a\n+ b');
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
    assert.equal(hideMarkup('- one\n- [ ] two\n- [x] three\n1. four'), ' one\n two\n three\n1. four');
    assert.deepEqual(read('- [ ] two\n- [x] three', 'doneTaskText'), ['three']);
});

test('leaves frontmatter as it is written', () => {
    const text = '---\ntitle: a\n---';
    assert.equal(hideMarkup(text), text);
});

test('reads a table by row, with the line of dashes in the first one', () => {
    const readTable = (text: string) => collectMarkup(text).find(({ kind }) => kind === 'tableRow')?.table;
    const text = '| **a** | `b` |\n| :-: | --: |\n| x \\| y |  | extra |';
    assert.deepEqual(read(text, 'tableRow'), ['| **a** | `b` |\n| :-: | --: |', '| x \\| y |  | extra |']);
    const table = readTable(text)!;
    assert.deepEqual(table.alignments, ['center', 'right']);
    assert.deepEqual(table.rows.map(({ cells }) => cells.map((cell) => cell && text.slice(cell.from, cell.to))), [['**a**', '`b`'], ['x \\| y', undefined]]);
    assert.deepEqual(table.rows[0].cells[0]!.inside.map(({ kind }) => kind), ['strong', 'hidden', 'hidden']);
    assert.equal(readTable('|\n|-|'), undefined);
    assert.deepEqual(readTable('| a |\r\n| --- |\r\n| b |\r\n')?.rows.map(({ from, to, lines }) => [from, to, lines]), [[0, 14, ['| a |', '| --- |']], [16, 21, ['| b |']]]);
    assert.equal(readTable('| a |\n| - |  \n| b |')?.rows.length, 2);
    const quoted = readTable('> | a |\n> | - |\n> | b |')!;
    assert.equal(quoted.isInQuote, true);
    assert.deepEqual(collectMarkup('- a\n\n  | b |\n  | - |').find(({ kind }) => kind === 'tableRow')!.source, { from: 5, to: 20 });
    assert.deepEqual(quoted.rows.map(({ lines }) => lines), [['> | a |', '> | - |'], ['> | b |']]);
});

test('draws an image only where it has a line to itself', () => {
    const text = 'See ![a](b.png) here\n\n> ![c](<d e.png>)\n\n- ![f](g.png)';
    assert.deepEqual(read(text, 'image'), ['![a](b.png)']);
    assert.deepEqual(collectMarkup(text).filter(({ kind }) => kind === 'imageBlock').map(({ address }) => address), ['d e.png', 'g.png']);
});
