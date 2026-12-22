import { getFence, parseHoverText, type TextRun } from './core/hover-text.ts';

function formatRuns(runs: TextRun[]): string {
    const text = runs.map((run) => {
        // The editors can take the marks of bold and italic text for the start of something in the code behind it, so there are none.
        if (run.kind !== 'code') return run.text.replace(/[!-/:-@[-`{-~]/g, '\\$&').replaceAll('\n', '  \n');
        const fence = getFence(run.text, 1);
        return `${fence} ${run.text.replace(/\s+/g, ' ')} ${fence}`;
    }).join('');
    // Four spaces before a line would make it code.
    return text.replace(/^[ \t]+/, '');
}

// Writes a hover card again from its parts, with every punctuation mark outside of code escaped. The renderer of VS Code would otherwise load a picture that a comment holds as soon as the card opens, and its address could hold the text of a file that the block includes.
export function buildCard(markdown: string): string {
    let card = '';
    let previous: string | undefined;
    for (const block of parseHoverText(markdown)) {
        let text = block.kind !== 'item' || previous !== 'item' ? '\n' : '';
        previous = block.kind;
        if (block.kind === 'rule') text += '---\n';
        else if (block.kind === 'item') text += `${'    '.repeat(block.depth)}${block.marker} ${formatRuns(block.runs)}\n`;
        else if (block.kind === 'code') {
            const fence = getFence(block.code, 3);
            text += `${fence}${block.language}\n${block.code}\n${fence}\n`;
        } else text += `${block.kind === 'heading' ? '### ' : ''}${formatRuns(block.runs)}\n`;
        // The editors cut off what is longer, and code without its end would be read as Markdown.
        if (card.length + text.length > 100_000) break;
        card += text;
    }
    return card.trim();
}
