import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildCard } from '../src/features/markdown-code-intel/card.ts';

test('writes the parts of a card again', () => {
    assert.equal(
        buildCard('### function  \n\n---\n~~~cpp\nint half(int n)\n~~~\n\nprovided by `<half.h>`  \n\n---\n- `int n` - The *whole*  \n  **number**\n  - inner\n\nEnd'),
        '### function\n\n---\n\n```cpp\nint half(int n)\n```\n\nprovided by ` <half.h> `\n\n---\n\n- ` int n ` \\- The whole  \nnumber\n    - inner\n\nEnd',
    );
    assert.equal(buildCard('````ts\n```\n````\n`` a`b ``'), '````ts\n```\n````\n\n`` a`b ``');
    assert.equal(buildCard(''), '');
});

test('starts a line of text or a list at the left edge, where it cannot be code', () => {
    assert.equal(buildCard('one\n\n    two'), 'one\n\ntwo');
    assert.equal(buildCard('one\n    - two\n      - three\n  - four'), 'one\n\n- two\n    - three\n- four');
    assert.equal(buildCard('1. one\n   - two\n2. three'), '1. one\n    - two\n2. three');
});

test('ends a long card between two parts, before the editors would cut it off', () => {
    const table = (rowCount: number) => `|${'a'.repeat(80)}|b|\n|---|---|\n${'|a|b|\n'.repeat(rowCount)}`;
    const card = buildCard(`${table(1100)}\n\`${'b'.repeat(10_000)}\`\n\nEnd`);
    assert(card.length > 90_000 && card.length <= 100_000, String(card.length));
    assert.match(card, / b\n```$/);
    assert.equal(buildCard(`Start\n${table(2000)}`), 'Start');
    const rows = buildCard(`|${'a'.repeat(1000)}|b|\n|---|---|\n${'|a|b|\n'.repeat(1000)}`);
    assert.equal(rows.split('\n').at(-2), `a${' '.repeat(79)}  b`, 'a very long cell does not widen the others');
});

test('writes what a comment holds so that no renderer loads a picture', () => {
    const escaped: [string, string][] = [
        ['![a](https://example.invalid/)', '\\!a'],
        ['[!\\[a\\](https://example.invalid/)](b)', '\\!\\[a\\\\\\]\\(b\\)'],
        ['<code><img/src="https&#58;//example.invalid/x"></code>', '\\<code\\>\\<img\\/src\\=\\"https\\&\\#58\\;\\/\\/example\\.invalid\\/x\\"\\>\\<\\/code\\>'],
        ['\\`<code>`<img/src=x>`', '\\`\\<code\\>` <img/src=x> `'],
        ['`a  \n<img/src=x>`', '` a <img/src=x> `'],
        ['`a\r\r<img/src=x>`', '` a <img/src=x> `'],
        // Marks for bold text would end at the ones in the code.
        ['**Note:**half, see \\` and `c** ![x](y)`', 'Note\\:half\\, see \\` and ` c** ![x](y) `'],
        ['*Note*`![x](y)` and `a`\\\u{1f600}', 'Note` ![x](y) ` and ` a `\\\\\u{1f600}'],
    ];
    for (const [markdown, card] of escaped) assert.equal(buildCard(markdown), card, markdown);
});
