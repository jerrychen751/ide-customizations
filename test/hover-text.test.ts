import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseHoverText } from '../src/features/markdown-code-intel/core/hover-text.ts';

test('reads what clangd writes', () => {
    assert.deepEqual(parseHoverText('### function  \n\n---\n```cpp\nint half(int n)\n```\n\nprovided by `<half.h>`  \n\n---\n- `int n` - The number  \n  to halve\n  - inner'), [
        { kind: 'heading', runs: [{ kind: 'text', text: 'function' }] },
        { kind: 'rule' },
        { kind: 'code', language: 'cpp', code: 'int half(int n)' },
        { kind: 'paragraph', runs: [{ kind: 'text', text: 'provided by ' }, { kind: 'code', text: '<half.h>' }] },
        { kind: 'rule' },
        { kind: 'item', marker: '-', depth: 0, runs: [{ kind: 'code', text: 'int n' }, { kind: 'text', text: ' - The number\nto halve' }] },
        { kind: 'item', marker: '-', depth: 1, runs: [{ kind: 'text', text: 'inner' }] },
    ]);
});

test('reads emphasis, links, escapes, and entities', () => {
    const read = (markdown: string) => parseHoverText(markdown).flatMap((block) => ('runs' in block ? block.runs : []));
    assert.deepEqual(read('**Bold** and *thin*'), [{ kind: 'strong', text: 'Bold' }, { kind: 'text', text: ' and ' }, { kind: 'emphasis', text: 'thin' }]);
    assert.deepEqual(read('one\ntwo'), [{ kind: 'text', text: 'one two' }]);
    assert.deepEqual(read('see [the page](https://example.com/a_b).'), [{ kind: 'text', text: 'see the page.' }]);
    assert.deepEqual(read('a \\* b \\_c\\_ &lt;T&gt;&nbsp;x &amp;lt;'), [{ kind: 'text', text: 'a * b _c_ <T>\u00a0x &lt;' }]);
    assert.deepEqual(read('2 * 3 * 4 and __init__'), [{ kind: 'text', text: '2 * 3 * 4 and __init__' }]);
    assert.deepEqual(read('``a ` b``'), [{ kind: 'code', text: 'a ` b' }]);
    assert.deepEqual(read('` ` is a space'), [{ kind: 'code', text: ' ' }, { kind: 'text', text: ' is a space' }]);
    assert.deepEqual(read('`` `a` ``'), [{ kind: 'code', text: '`a`' }]);
    assert.deepEqual(read('a \\` and `b`'), [{ kind: 'text', text: 'a ` and ' }, { kind: 'code', text: 'b' }]);
});

test('keeps what a full renderer would run or load as plain text', () => {
    for (const text of ['![[Secret note]]', '<img src=x onerror=alert(1)>', '`= this.file.name`', '$= dv.pages()']) {
        const [block] = parseHoverText(text);
        assert(block?.kind === 'paragraph' && block.runs.length === 1, text);
        assert.equal(block.runs[0]?.text, text.replaceAll('`', ''));
    }
    assert.deepEqual(parseHoverText('```dataviewjs\nalert(1)\n```'), [{ kind: 'code', language: 'dataviewjs', code: 'alert(1)' }]);
});

test('reads other ways to write code and lists', () => {
    assert.deepEqual(parseHoverText('~~~py\r\nx = 1\r\n  ~~~\r\nafter'), [{ kind: 'code', language: 'py', code: 'x = 1' }, { kind: 'paragraph', runs: [{ kind: 'text', text: 'after' }] }]);
    const readItems = (markdown: string) => parseHoverText(markdown).map((block) => (block.kind === 'item' ? [block.depth, block.marker, block.runs[0]?.text] : block.kind));
    assert.deepEqual(readItems('1. one\n2) two\n\t* tab\n\n03. three'), [[0, '1.', 'one'], [0, '2.', 'two'], [1, '-', 'tab'], [0, '3.', 'three']]);
    assert.deepEqual(readItems('  - a\n        - b\n     - c\n - d\n\nend\n\n    - e'), [[0, '-', 'a'], [1, '-', 'b'], [1, '-', 'c'], [0, '-', 'd'], 'paragraph', [0, '-', 'e']], 'the depth is that of the list, whatever its indentation');
    assert.deepEqual(readItems('as in RFC\n1766.  code'), ['paragraph'], 'a number that a sentence breaks before');
    assert.deepEqual(readItems('Steps:\n1. one\n2. two'), ['paragraph', [0, '1.', 'one'], [0, '2.', 'two']]);
});

test('reads the headings and tables of Python documentation', () => {
    assert.deepEqual(parseHoverText('Main API  \n========\nrun(...)\n\nReturns\n-------\nint\n\n=====\na').map((block) => ('runs' in block ? [block.kind, block.runs[0]?.text] : block.kind)), [['heading', 'Main API'], ['paragraph', 'run(...)'], ['heading', 'Returns'], ['paragraph', 'int'], 'rule', ['paragraph', 'a']]);
    assert.deepEqual(parseHoverText("|Character  |Meaning |\n|---------|:----:|\n|'r'       |open `a\\|b`|\n|'w'|\n\n<br/>\n\nEnd"), [
        { kind: 'code', language: '', code: "Character  Meaning\n---------  --------\n'r'        open a|b\n'w'" },
        { kind: 'paragraph', runs: [{ kind: 'text', text: 'End' }] },
    ]);
    assert.deepEqual(parseHoverText('the value of\n|a - b| and more').map((block) => ('runs' in block ? block.runs[0]?.text : block)), ['the value of |a - b| and more'], 'a line without a table');
});

test('ends a paragraph where something else follows at once', () => {
    assert.deepEqual(parseHoverText('Example:\n```\nf(1)\n```\nMore\n***\nLast\n### Returns\nSee\n|a|\n|-|\nEnd').map((block) => ('runs' in block ? [block.kind, block.runs[0]?.text] : block.kind)), [['paragraph', 'Example:'], 'code', ['paragraph', 'More'], 'rule', ['paragraph', 'Last'], ['heading', 'Returns'], ['paragraph', 'See'], 'code', ['paragraph', 'End']]);
});

test('reads code that is never closed, and no text at all', () => {
    assert.deepEqual(parseHoverText('```py\nx = 1'), [{ kind: 'code', language: 'py', code: 'x = 1' }]);
    assert.deepEqual(parseHoverText('````\n```\n````'), [{ kind: 'code', language: '', code: '```' }]);
    assert.deepEqual(parseHoverText(''), []);
    assert.deepEqual(parseHoverText('```TypeScript\nx;\n```'), [{ kind: 'code', language: 'typescript', code: 'x;' }]);
});

test('reads any text in a moment, and no more of it than a card needs', () => {
    const fences = Array.from({ length: 600 }, (_, i) => '`'.repeat(i + 1)).join('a');
    for (const text of [fences, '**a '.repeat(100_000), '[a'.repeat(100_000)]) {
        const [block, ...others] = parseHoverText(`b ${text}`);
        assert(block?.kind === 'paragraph' && others.length === 0);
        assert(block.runs.map((run) => run.text).join('').length <= 20_000);
    }
});
