import { formatInlineFormula } from './draw.ts';
import type { Formula } from './formula.ts';
import type { CodeHighlighter } from './highlighter.ts';
import type { Table, TableCell } from './markup.ts';
import { type CellUnit, countCellLines, countColumns, countSourceLines, layoutTable, measureCharacter, type TableLayout } from './table-layout.ts';

export interface EditorMetrics {
    fontFamily: string;
    // In pixels.
    fontSize: number;
    lineHeight: number;
    // In columns.
    tabSize: number;
    // What the editor keeps free at the right end of a line.
    rightMargin: number;
    // The wrap column that the settings ask for, when the window has room for this many columns.
    findWrapColumn: (columns: number) => number;
}

// The CSS that draws a row down from its first line, and up from its last. VS Code draws only what belongs to a line in view, so together they keep a row whole while one end of it is scrolled out.
interface DrawnRow {
    fromTop: string;
    fromBottom: string;
}

export type TableRenderer = (text: string, table: Table, metrics: EditorMetrics, renderFormula?: (tex: string, isDisplayMath: boolean) => Formula | undefined) => DrawnRow[];

// A row is a picture with a small web page in it, placed over the lines its source takes. The page picks the layout for the width it gets, because an extension cannot ask how wide the editor is.
export function createTableRenderer({ foreground, background, link, highlight }: { link: string } & Pick<CodeHighlighter, 'foreground' | 'background' | 'highlight'>): TableRenderer {
    // The narrowest and the widest editor that a row has a layout for.
    const [minColumns, maxColumns] = [10, 500];
    const cache = new Map<string, DrawnRow[]>();
    let cacheSize = 0;
    return (text, table, metrics, renderFormula) => {
        const tokens = highlight(text.slice(table.from, table.to), 'markdown');
        // The colors and the formulas can arrive after the first drawing.
        const key = JSON.stringify([text.slice(table.from, table.to), table.rows[0].lines[0], metrics, metrics.findWrapColumn(minColumns), metrics.findWrapColumn(maxColumns), tokens.length, Boolean(renderFormula)]);
        let rows = cache.get(key);
        if (!rows) {
            rows = renderRows();
            cache.set(key, rows);
            cacheSize += measureSize(rows);
            // Each keystroke in a table draws it again, and a long table takes a few megabytes.
            for (const [oldKey, oldRows] of cache) {
                if (cacheSize < 50_000_000 || oldKey === key) break;
                cache.delete(oldKey);
                cacheSize -= measureSize(oldRows);
            }
        }
        return rows;

        function renderRows(): DrawnRow[] {
            const { alignments } = table;
            const contents = table.rows.map(({ cells }) => cells.map((cell) => cell && renderCell(cell)));
            const naturalWidths = alignments.map((_alignment, column) => Math.max(1, ...contents.map((cells) => (cells[column]?.units ?? []).reduce((sum, { width }) => sum + width, 0))));
            const cellLines = contents.map((cells) => cells.map((cell, column) => cell && countCellLines(cell.units, naturalWidths[column])));
            const { fontFamily, fontSize, lineHeight, tabSize, rightMargin, findWrapColumn } = metrics;
            const indent = countColumns(text.slice(text.lastIndexOf('\n', table.rows[0].from - 1) + 1, table.rows[0].from), tabSize);
            const sourceLines = table.rows.map(({ lines }) => lines.map((line) => countSourceLines(line, 1, maxColumns, tabSize)));
            const styles = table.rows.map(() => '');
            let previous: { columns: number; counts: string; layout: TableLayout } | undefined;
            for (let columns = minColumns; columns <= maxColumns; columns++) {
                const wrapColumn = findWrapColumn(columns);
                const counts = sourceLines.map((lines) => lines.reduce((sum, line) => sum + (line[wrapColumn - 1] ?? 1), 0));
                const isNatural = previous?.layout.fontScale === 1 && previous.layout.widths?.every((width, i) => width === naturalWidths[i]);
                // A few columns more or less do not change much, so most widths share a layout with the one before.
                if (previous?.counts === counts.join() && (isNatural || columns - previous.columns < Math.max(4, columns / 20))) continue;
                const layout = layoutTable(cellLines, naturalWidths, counts, columns - indent, fontSize, lineHeight);
                previous = { columns, counts: counts.join(), layout };
                const { widths, fontScale } = layout;
                const grid = widths ? `display: grid; grid-template-columns: ${widths.map((width) => `calc(${width + 2}ch + 2px)`).join(' ')}` : 'display: block';
                counts.forEach((count, row) => {
                    styles[row] += `@container (min-width: ${columns === minColumns ? 0 : columns - indent}ch) { .row { height: ${count * lineHeight}px; ${grid}; font-size: ${fontSize * fontScale}px; line-height: ${layout.lineHeight}px; } .cell { display: ${widths ? 'grid' : 'inline'}; } .text { display: ${widths ? 'block' : 'inline'}; } }`;
                });
            }

            return contents.map((cells, row) => {
                const line = 'color-mix(in srgb, currentColor 30%, transparent)';
                const style = `
                    .page { container-type: inline-size; margin: 0 ${rightMargin}px 0 ${indent}ch; color: ${foreground}; font: ${fontSize}px ${fontFamily}; -webkit-font-smoothing: antialiased; }
                    .row { box-sizing: border-box; background: ${background}; grid-template-rows: 1fr auto 1fr; width: max-content; max-width: 100%; overflow: hidden; border: solid ${line}; border-width: ${row === 0 ? 1 : 0}px 1px 1px 0; ${row === 0 ? 'font-weight: bold;' : ''} }
                    .cell { grid-row: 1 / 4; grid-template-rows: subgrid; padding: 0 1ch; border-left: 1px solid ${line}; }
                    .text { grid-row: 2; min-width: 0; overflow-wrap: anywhere; }
                    .code { background: color-mix(in srgb, ${foreground} 8%, transparent); border-radius: 3px; }
                    ${styles[row]}`;
                const body = alignments.map((alignment, column) => `<div class="cell"><div class="text" style="text-align: ${alignment}">${cells[column]?.html ?? ''}</div></div>`).join('');
                const height = sourceLines[row].reduce((sum, line) => sum + line[minColumns - 1], 0) * lineHeight;
                const draw = (edge: 'top' | 'bottom') => {
                    const svg = `<svg xmlns="http://www.w3.org/2000/svg"><foreignObject width="100%" height="100%"><div xmlns="http://www.w3.org/1999/xhtml" style="display: grid; height: 100%; align-items: ${edge === 'top' ? 'start' : 'end'}"><style>${escapeXml(style)}</style><div class="page"><div class="row">${body}</div></div></div></foreignObject></svg>`;
                    // Being in front covers the marks that a search leaves on the hidden source. The picture also reaches over the lines around its row, so clicks must pass through it.
                    return `z-index: 1; pointer-events: none; left: 0 !important; width: 100% !important; top: ${edge === 'top' ? 0 : lineHeight - height}px; height: ${height}px !important; background: url("data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}") 0 0 / 100% 100% no-repeat`;
                };
                return { fromTop: draw('top'), fromBottom: draw('bottom') };
            });
        }

        function renderCell({ from, to, inside }: TableCell): { html: string; units: CellUnit[] } {
            const colors = tokens.map((token) => ({ ...token, from: token.from + table.from, to: token.to + table.from })).filter((token) => token.from < to && token.to > from);
            const edges = [...new Set([from, to, ...[...inside, ...colors].flatMap((span) => [span.from, span.to])])].filter((edge) => edge >= from && edge <= to).sort((a, b) => a - b);
            const units: CellUnit[] = [];
            let html = '';
            let previous = ' ';
            for (const [i, start] of edges.slice(0, -1).entries()) {
                const around = inside.filter((markup) => markup.from <= start && start < markup.to);
                const formulaMarkup = around.find(({ kind }) => kind === 'formula');
                const formula = formulaMarkup && renderFormula?.(formulaMarkup.tex!, false);
                if (formula) {
                    if (formulaMarkup.from !== start) continue;
                    const { css, width, depth } = formatInlineFormula(formula, 1, (metrics.lineHeight - 3) / metrics.fontSize);
                    // A row cuts off what hangs out of it, so a formula that reaches far below its line moves up.
                    html += `<span style="${escapeXml(css)} position: relative; top: ${Math.min(0, 0.25 - depth)}em"></span>`;
                    // A column is about 0.6 em in the fonts people use for code.
                    units.push({ width: Math.ceil(width / 0.55) });
                    continue;
                }
                if (around.some(({ kind }) => kind === 'hidden')) continue;
                const has = (kind: string) => around.some((markup) => markup.kind === kind);
                // Many themes make quotes a gray that is hard to read.
                const color = table.isInQuote && around.length === 0 ? undefined : colors.find((token) => token.from <= start && start < token.to);
                const css = [
                    has('link') ? `color: ${link}` : color && `color: ${color.color}`,
                    (has('strong') || color?.isBold) && 'font-weight: bold',
                    (has('emphasis') || color?.isItalic) && 'font-style: italic',
                    (has('link') || has('strikethrough')) && `text-decoration: ${has('link') ? 'underline' : ''} ${has('strikethrough') ? 'line-through' : ''}; text-underline-offset: 0.2em`,
                ].filter(Boolean).join('; ');
                const content = `${around.some((markup) => markup.kind === 'image' && markup.from === start - 2) ? '▣ ' : ''}${text.slice(start, edges[i + 1]).replaceAll('\\|', '|')}`;
                let breakable = '';
                for (const char of content) {
                    const canBreakAfter = char === '/' || char === '-';
                    units.push({ width: measureCharacter(char), isSpace: /\s/.test(char), canBreakAfter });
                    // The browser would also break a line at other signs, which the count of lines does not expect. A word joiner stops that.
                    if (/[^\s/-]/.test(previous) && (isSign(previous) || isSign(char))) breakable += '\u2060';
                    breakable += escapeXml(char) + (canBreakAfter ? '<wbr/>' : '');
                    previous = char;
                }
                html += `<span${has('inlineCode') ? ' class="code"' : ''}${css && ` style="${escapeXml(css)}"`}>${breakable}</span>`;
            }
            return { html, units };
        }
    };
}

function measureSize(rows: DrawnRow[]): number {
    return rows.reduce((sum, { fromTop, fromBottom }) => sum + fromTop.length + fromBottom.length, 0);
}

function isSign(char: string): boolean {
    return /[!-/:-@[-`{-~\u2010-\u2027\u2030-\u205e]/.test(char);
}

function escapeXml(text: string): string {
    // A character that XML does not allow would leave the whole picture empty.
    return text.replace(/[\0-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/g, '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}
