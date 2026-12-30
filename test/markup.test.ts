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

test('renders HTML centered images, links, standalone images, and inline italic blocks', () => {
    const readmeTop = [
        '<p align="center">',
        '  <img src="images/lld_repo_logo.png" width="350" height="200">',
        '</p>',
        '<p align="center">',
        '  <a href="https://blog.algomaster.io/">Join Free Newsletter</a>',
        '</p>',
        '',
        '<img src="images/interview_template.png" width="350" height="250">',
        '',
        '<p align="center">',
        '  <i>If you find this resource helpful, please give it a star!</i>',
        '</p>',
    ].join('\n');

    const markups = collectMarkup(readmeTop);
    const blocks = markups.filter(({ kind }) => kind === 'imageBlock');
    assert.equal(blocks.length, 2);
    assert.equal(blocks[0].address, 'images/lld_repo_logo.png');
    assert.deepEqual(blocks[0].imageHint, { width: 350, height: 200, align: 'center' });
    assert.equal(blocks[1].address, 'images/interview_template.png');
    assert.deepEqual(blocks[1].imageHint, { width: 350, height: 250 });

    const links = markups.filter(({ kind }) => kind === 'link');
    assert.equal(links.length, 1);
    assert.equal(readmeTop.slice(links[0].from, links[0].to), 'Join Free Newsletter');
    assert.equal(links[0].address, 'https://blog.algomaster.io/');
    assert.equal(links[0].isHtml, true);

    assert.deepEqual(read(readmeTop, 'emphasis'), ['If you find this resource helpful, please give it a star!']);
    assert.deepEqual(read(readmeTop, 'alignCenter'), ['Join Free Newsletter', 'If you find this resource helpful, please give it a star!']);
    // Hiding markup leaves only the visible link text, italic text, and blank lines (no raw HTML tags or leading indent).
    assert.equal(
        hideMarkup(readmeTop).replaceAll('\n', '|'),
        '|<img src="images/lld_repo_logo.png" width="350" height="200">|||Join Free Newsletter|||<img src="images/interview_template.png" width="350" height="250">|||If you find this resource helpful, please give it a star!|',
    );
});

test('supports multi-block alignment containers, right alignment, style text-align, and align overrides', () => {
    const text = [
        '<div align="center">',
        '',
        '# Centered Title',
        '',
        '![pic](a.png)',
        '',
        '<p align="left">Left override</p>',
        '',
        '</div>',
        '',
        '<center>Always centered</center>',
        '',
        '<p style="color: red; text-align: right;">Right text</p>',
    ].join('\n');

    const markups = collectMarkup(text);
    const mdImg = markups.find(({ kind }) => kind === 'imageBlock');
    assert.equal(mdImg?.address, 'a.png');
    assert.deepEqual(mdImg?.imageHint, { align: 'center' });
    assert.deepEqual(read(text, 'alignCenter'), ['# Centered Title', 'Always centered']);
    assert.deepEqual(read(text, 'alignRight'), ['Right text']);
    // Multi-block <div align="center"> has no source on alignCenter so editing the heading keeps it centered.
    const headingAlign = markups.find(({ kind, from, to }) => kind === 'alignCenter' && text.slice(from, to) === '# Centered Title');
    assert.equal(headingAlign?.source, undefined);
    // Single-block <center> keeps source on alignCenter so cursor reveals raw HTML cleanly.
    const singleAlign = markups.find(({ kind, from, to }) => kind === 'alignCenter' && text.slice(from, to) === 'Always centered');
    assert.ok(singleAlign?.source);
});

test('supports HTML headings, inline formatting, links wrapping images, picture, figure, details, hr, and br', () => {
    const text = [
        '<h1 align="center">Big Title</h1>',
        'A <b>bold</b> <strong>strong</strong> <i>it</i> <em>em</em> <u>un</u> <ins>in</ins> <s>s</s> <del>d</del> <code>c</code> <mark>m</mark> H<sub>2</sub>O x<sup>2</sup> <kbd>Cmd</kbd>.',
        '<a href="https://example.com"><img src="logo.png" width="50%"></a>',
        '<p align="center"><a href="https://ci.example.com"><img src="ci.svg" alt="Build"></a> <a href="https://mit.example.com"><img src="mit.svg" alt="MIT"></a></p>',
        '<picture>\n  <source media="(prefers-color-scheme: dark)" srcset="dark.png">\n  <img src="light.png" width="300">\n</picture>',
        '<figure>\n  <img src="fig.png">\n  <figcaption>Figure caption</figcaption>\n</figure>',
        '<details>\n  <summary>Click me</summary>\n\n  Body text\n</details>',
        '<hr>',
        'Line one<br>\nLine two<br>mid break',
        '<a id="top"></a>',
    ].join('\n\n');

    const markups = collectMarkup(text);
    assert.deepEqual(read(text, 'heading1'), ['Big Title']);
    const hiddenSpans = markups.filter(({ kind }) => kind === 'hidden');
    assert.deepEqual(
        markups
            .filter(({ kind }) => kind === 'alignCenter')
            .map(({ from, to }) => [...text.slice(from, to)].filter((_ch, idx) => !hiddenSpans.some((h) => h.from <= from + idx && from + idx < h.to)).join('')),
        ['Big Title', 'Build MIT'],
    );
    assert.deepEqual(read(text, 'strong'), ['bold', 'strong', 'Click me']);
    assert.deepEqual(read(text, 'emphasis'), ['it', 'em', 'Figure caption']);
    assert.deepEqual(read(text, 'underline'), ['un', 'in']);
    assert.deepEqual(read(text, 'strikethrough'), ['s', 'd']);
    assert.deepEqual(read(text, 'inlineCode'), ['c']);
    assert.deepEqual(read(text, 'highlight'), ['m']);
    assert.deepEqual(read(text, 'subscript'), ['2']);
    assert.deepEqual(read(text, 'superscript'), ['2']);
    assert.deepEqual(read(text, 'keyboard'), ['Cmd']);
    assert.deepEqual(read(text, 'summaryMark'), ['']);
    assert.deepEqual(read(text, 'rule'), ['<hr>']);
    assert.deepEqual(read(text, 'lineBreak'), ['<br>']);

    const blocks = markups.filter(({ kind }) => kind === 'imageBlock');
    assert.deepEqual(blocks.map(({ address, imageHint }) => [address, imageHint]), [
        ['logo.png', { widthPercent: 50 }],
        ['light.png', { width: 300 }],
        ['fig.png', undefined],
    ]);
    // Badge row with two <img> tags on one line stays inline image with exposed alt text and outer <a href>.
    const inlineImgs = markups.filter(({ kind }) => kind === 'image');
    assert.equal(inlineImgs.length, 2);
    assert.equal(text.slice(inlineImgs[0].iconAt!, inlineImgs[0].iconTo!), 'Build');
    assert.equal(text.slice(inlineImgs[1].iconAt!, inlineImgs[1].iconTo!), 'MIT');
    const htmlLinks = markups.filter(({ kind }) => kind === 'link');
    assert.deepEqual(htmlLinks.map(({ from, to, address }) => [text.slice(from, to), address]), [
        ['Build', 'https://ci.example.com'],
        ['MIT', 'https://mit.example.com'],
    ]);
    // Empty <a id="top"></a> is hidden.
    assert.equal(hideMarkup('<a id="top"></a>'), '');
});

test('handles HTML safely: ignores comments, generics, unclosed tags, opaque containers, class divs, and code/math', () => {
    const safeCases = [
        'Use `<b>code</b>` and $a < b > c$ and vector<int> here',
        '<!-- <img src="old.png"> <b>commented</b> -->',
        '<b>unclosed bold\n\n<b>closed</b>',
        '<p align="center">\n  unclosed paragraph',
        '<pre><code><b>raw</b></code></pre>',
        '<script>const x = "<b>hi</b>";</script>',
        '<style>p { color: red; }</style>',
        '<svg><a href="https://x.com">svg</a></svg>',
        '<table><tr><td><b>cell</b></td></tr></table>',
        '<div class="design-doc">\n<p class="lead">Keep class wrappers</p>\n</div>',
    ];

    assert.equal(hideMarkup(safeCases[0]), 'Use <b>code</b> and  and vector<int> here');
    assert.equal(read(safeCases[1], 'imageBlock').length, 0);
    assert.equal(read(safeCases[1], 'strong').length, 0);
    assert.deepEqual(read(safeCases[2], 'strong'), ['closed']);
    assert.equal(read(safeCases[3], 'alignCenter').length, 0);
    assert.equal(read(safeCases[3], 'hidden').length, 0);
    for (const opaque of safeCases.slice(4, 9)) {
        assert.equal(read(opaque, 'strong').length, 0, opaque);
        assert.equal(read(opaque, 'link').length, 0, opaque);
        assert.equal(read(opaque, 'hidden').length, 0, opaque);
    }
    assert.equal(read(safeCases[9], 'hidden').length, 0);

    // Deeply nested tags (> 64) never throw or overflow the stack.
    const deep = `${'<div>'.repeat(120)}hello${'</div>'.repeat(120)}`;
    assert.doesNotThrow(() => collectMarkup(deep));

    // Windows line endings and quoted HTML blocks work cleanly.
    const crlf = '<p align="center">\r\n  <i>Windows</i>\r\n</p>';
    assert.deepEqual(read(crlf, 'emphasis'), ['Windows']);
    assert.deepEqual(read(crlf, 'alignCenter'), ['Windows']);

    const quoted = '> <p align="center">\n>   <i>Quoted</i>\n> </p>';
    assert.deepEqual(read(quoted, 'emphasis'), ['Quoted']);
    assert.ok(read(quoted, 'quoteText').some((part) => part.includes('Quoted')));
});

test('renders inline HTML tags inside Markdown table cells', () => {
    const text = '| <a href="https://x.com">Link</a> | <b>Bold</b> | <img src="a.png" width="20"> |\n| - | - | - |\n| <i>it</i> | <code>x</code> | a<br>b |';
    const table = collectMarkup(text).find(({ kind }) => kind === 'tableRow')?.table;
    assert.ok(table);
    assert.deepEqual(table.rows[0].cells[0].inside.map(({ kind }) => kind), ['hidden', 'hidden', 'link']);
    assert.deepEqual(table.rows[0].cells[1].inside.map(({ kind }) => kind), ['hidden', 'hidden', 'strong']);
    assert.deepEqual(table.rows[0].cells[2].inside.map(({ kind }) => kind), ['hidden', 'image']);
    assert.deepEqual(table.rows[1].cells[0].inside.map(({ kind }) => kind), ['hidden', 'hidden', 'emphasis']);
    assert.deepEqual(table.rows[1].cells[1].inside.map(({ kind }) => kind), ['hidden', 'hidden', 'inlineCode']);
    assert.deepEqual(table.rows[1].cells[2].inside.map(({ kind }) => kind), ['lineBreak']);

    // HTML headings inside table cells must not leak top-level heading or alignment markups.
    const tableWithHeading = '| <h1>Title</h1> | <h2 align="center">Sub</h2> |\n| - | - |\n| a | b |';
    const headingMarkups = collectMarkup(tableWithHeading);
    assert.equal(headingMarkups.some(({ kind }) => kind.startsWith('heading') || kind === 'alignCenter'), false);
    const headingTable = headingMarkups.find(({ kind }) => kind === 'tableRow')?.table;
    assert.equal(headingTable?.rows[0].cells[1].inside.some(({ kind }) => kind === 'alignCenter'), false);
});

test('handles HTML edge cases: nested class divs, unclosed opaque tags, quoted HTML alignment/opaque, tiny percentages, and large docs', () => {
    // Nested <div class="inner"> must not steal the closing </div> of outer <div align="center">.
    const nestedClassDiv = '<div align="center">\n<div class="inner">\nhello\n</div>\nworld\n</div>';
    assert.deepEqual(read(nestedClassDiv, 'alignCenter'), ['<div class="inner">', 'hello', '</div>', 'world']);
    assert.deepEqual(read(nestedClassDiv, 'hidden'), ['<div align="center">', '</div>']);
    // Outer </div> is the last one, not the inner </div>.
    const hiddenDivs = collectMarkup(nestedClassDiv).filter(({ kind }) => kind === 'hidden');
    assert.equal(hiddenDivs[1].to, nestedClassDiv.length);

    // Unclosed <table> above a later closed <table>...</table> must not suppress HTML in the rest of the document.
    const unclosedOpaque = '<table>\n\n<b>one</b>\n\n<table><tr><td>x</td></tr></table>\n\n<b>rest</b>';
    assert.deepEqual(read(unclosedOpaque, 'strong'), ['rest']);

    // Literal "<!--" inside <script> must not swallow </script> and suppress later HTML.
    const commentInScript = '<script>\nconst s = "<!--";\n</script>\n\n<b>between</b>\n\n<script>1</script>';
    assert.deepEqual(read(commentInScript, 'strong'), ['between']);

    // Quoted <script> containing "<!--" followed by another quoted line must close at </script> and not swallow later HTML.
    const quotedScript = '> <script>\n> const s = "<!--";\n> </script>\n> <b>after</b>\n\n<script>1</script>';
    assert.deepEqual(read(quotedScript, 'strong'), ['after']);

    // Quoted aligned HTML blocks must not emit alignCenter on quote bars or lazy continuation lines, and sibling opaque/class HTML in the same block must not get quoteText.
    const quotedAligned = '> <p align="center">\n>   <img src="a.png">\n> </p>\n>\n> <p align="center">\n>   <i>Quoted</i>\n> </p>';
    assert.equal(read(quotedAligned, 'alignCenter').length, 0);
    assert.deepEqual(read(quotedAligned, 'emphasis'), ['Quoted']);
    const centeredLazyQuote = '<div align="center">\n\n> quoted line\nlazy continuation\n\n</div>';
    assert.equal(read(centeredLazyQuote, 'alignCenter').length, 0);
    const quotedMixed = '> <p>hi</p>\n> <pre><code>raw-pre</code></pre>\n> <div class="design-doc">\n>   <b>bold</b>\n> </div>';
    const mixedQuoteText = read(quotedMixed, 'quoteText').join(' ');
    assert.ok(mixedQuoteText.includes('hi'));
    assert.ok(mixedQuoteText.includes('bold'));
    assert.equal(mixedQuoteText.includes('raw-pre'), false);
    assert.equal(mixedQuoteText.includes('design-doc'), false);
    const quotedNestedOpaque = '> <div>\n> <table>\n> unclosed\n\n> <table><tr><td>ok-inside-table</td></tr></table>\n> </div>';
    assert.equal(read(quotedNestedOpaque, 'quoteText').join(' ').includes('ok-inside-table'), false);

    // Sub-0.05% width rounds to 0 and is ignored rather than emitting widthPercent: 0.
    const tinyPct = '<img src="a.png" width="0.04%">';
    assert.equal(collectMarkup(tinyPct).find(({ kind }) => kind === 'imageBlock')?.imageHint, undefined);

    // Large badge-heavy HTML document emits every inline image and link cleanly.
    const manyBadges = '<p align="center">' + '<a href="https://x.com"><img src="a.png" alt="B"></a> '.repeat(2_000) + '</p>';
    const badgeMarkups = collectMarkup(manyBadges);
    assert.equal(badgeMarkups.filter(({ kind }) => kind === 'image').length, 2_000);
    assert.equal(badgeMarkups.filter(({ kind }) => kind === 'link').length, 2_000);
    assert.equal(badgeMarkups.filter(({ kind }) => kind === 'imageBlock').length, 0);
    assert.equal(badgeMarkups.filter(({ kind }) => kind === 'alignCenter').length, 1);
});
