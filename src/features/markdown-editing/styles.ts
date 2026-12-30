import * as vscode from 'vscode';
import type { Formula } from './formula.ts';
import type { HeadingKind, MarkupKind } from './markup.ts';

export type StyledMarkupKind = Exclude<MarkupKind, HeadingKind | 'tableRow' | 'alignCenter' | 'alignRight'>;

// The TeX fonts have smaller letters than the fonts people use for code.
export const FORMULA_SCALE = 1.2;
// Lines drawn above and below the ones in view, so scrolling does not show plain source first.
export const VIEWPORT_MARGIN = 300;

// VS Code has no option for most of what rendered text needs, such as a font size. It copies a decoration's text into its style sheet as is, so whatever follows the first semicolon applies as plain CSS. Nothing in front of the semicolon means that a line under or through the same text stays.
export function injectCss(css: string): { textDecoration: string } {
    return { textDecoration: `; ${css}` };
}

export function injectOverlayCss(css: string): { backgroundColor: string } {
    return { backgroundColor: `transparent; ${css}` };
}

export function createCssRule(css: string): vscode.TextEditorDecorationType {
    return vscode.window.createTextEditorDecorationType(injectCss(css));
}

export function formatInlineFormula({ image, width, height, depth }: Formula, maxHeight: number): { css: string; width: number; height: number; depth: number } {
    const scale = Math.min(FORMULA_SCALE, maxHeight / height);
    // The margins make the line see a box no taller than a letter, so a tall formula does not push its line down.
    const margin = `${0.8 - (height - depth) * scale}em 0 ${-depth * scale}em`;
    return { css: `display: inline-block; width: ${width * scale}em; height: ${height * scale}em; max-width: 100%; margin: ${margin}; background: currentColor; -webkit-mask: url("${image}") center / contain no-repeat;`, width: width * scale, height: height * scale, depth: depth * scale };
}

// The narrowest width with room for so many columns, beside what else (margins) takes of it. VS Code takes the width of a letter from 256 of them, as a whole number of pixels, which is a little off from 1ch. The text has a whole number of pixels too, so a limit half a pixel below such a number is the same one to VS Code, to the browser and to the page in a picture. At a few sizes with fractions of a pixel, as in a zoomed window, the browser first puts the 256 letters on its grid of 1/64 pixel, and then the limit can be a pixel off.
export function writeWidthLimit(columns: number, margins: string): string {
    return `calc(round(up, ${columns / 256} * round(256ch, 1px), 1px) - 0.5px ${margins})`;
}

// While macOS reports an app that reads the screen, VS Code leaves out every decoration that uses its own options for bold and italic, even with screen reader support turned off in the settings.
export function styleFont({ isBold, isItalic }: { isBold?: boolean; isItalic?: boolean }): { textDecoration?: string } {
    return isBold || isItalic ? injectCss(`${isBold ? 'font-weight: bold;' : ''} ${isItalic ? 'font-style: italic;' : ''}`) : {};
}

export const HEADING_SIZES: Record<HeadingKind, number> = { heading1: 2, heading2: 1.7, heading3: 1.45, heading4: 1.25, heading5: 1.1, heading6: 1 };

export const MUTED = new vscode.ThemeColor('descriptionForeground');
export const LINE_COLOR = 'color-mix(in srgb, var(--vscode-editor-foreground) 55%, transparent)';
const CODE_BACKGROUND = 'color-mix(in srgb, var(--vscode-editor-foreground) 8%, transparent)';
// A dashed border would pick its own dash length, so the dashes are a repeated gradient.
const CODE_LINE = 'background-image: repeating-linear-gradient(90deg, color-mix(in srgb, var(--vscode-editor-foreground) 45%, transparent) 0 6px, transparent 6px 12px); background-size: 100% 1px; background-repeat: no-repeat; background-position:';
const CHECKBOX = 'display: inline-block; box-sizing: border-box; width: 1.1em; height: 1.1em; margin-right: 0.1em; vertical-align: -0.2em; border-radius: 0.25em;';
const CHECK_IMAGE = `data:image/svg+xml;base64,${Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><path d="M3.5 8.5l3 3 6-7" fill="none" stroke="#fff" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>').toString('base64')}`;

const STYLES: Record<StyledMarkupKind, vscode.DecorationRenderOptions> = {
    strong: styleFont({ isBold: true }),
    emphasis: styleFont({ isItalic: true }),
    strikethrough: { textDecoration: 'line-through' },
    highlight: {
        borderRadius: '2px',
        dark: { backgroundColor: 'color-mix(in srgb, #e5c07b 28%, transparent)' },
        light: { backgroundColor: 'color-mix(in srgb, #f5c518 35%, transparent)' },
    },
    subscript: { letterSpacing: '0px', ...injectCss('font-size: 0.75em; position: relative; top: 0.25em;') },
    superscript: { letterSpacing: '0px', ...injectCss('font-size: 0.75em; position: relative; top: -0.35em;') },
    // Keep background, border, radius, and padding on the inline span together so slot 0 (.cdr) does not draw a mismatched backdrop.
    keyboard: { letterSpacing: '0px', ...injectCss(`background: ${CODE_BACKGROUND}; border: 1px solid color-mix(in srgb, var(--vscode-editor-foreground) 30%, transparent); border-radius: 3px; padding: 0 3px; box-sizing: border-box; line-height: 1.25;`) },
    summaryMark: { before: { contentText: '▾\u00a0', color: MUTED } },
    lineBreak: { before: { contentText: '↵', color: MUTED } },
    inlineCode: { backgroundColor: CODE_BACKGROUND, borderRadius: '3px' },
    // Of two styles for the same text, the one further up here counts, and a link or underline in a task that is done looks done.
    doneTaskText: { textDecoration: 'line-through', color: MUTED },
    underline: { textDecoration: 'underline; text-underline-position: auto !important; text-underline-offset: 0.2em !important' },
    link: { color: new vscode.ThemeColor('textLink.foreground'), textDecoration: 'underline; text-underline-position: auto !important; text-underline-offset: 0.2em !important' },
    // The lines at the top and bottom keep two blocks apart when the cursor is between them, because the highlight of the cursor's line can look much like the background of a block.
    codeBlock: { isWholeLine: true, backgroundColor: CODE_BACKGROUND },
    codeBlockTop: { isWholeLine: true, backgroundColor: `${CODE_BACKGROUND}; ${CODE_LINE} top` },
    // With a blank line above, the block starts a little higher, which gives the name of the language more room.
    codeBlockRaisedTop: { isWholeLine: true, backgroundColor: `${CODE_BACKGROUND}; ${CODE_LINE} top; margin-top: -0.5em; padding-bottom: 0.5em` },
    codeBlockBottom: { isWholeLine: true, backgroundColor: `${CODE_BACKGROUND}; ${CODE_LINE} bottom` },
    // What these show differs from place to place, so it is set where they are drawn.
    codeLanguage: {},
    formula: {},
    // The lines that show how far text is indented would go through the formula.
    formulaLine: { isWholeLine: true, ...injectOverlayCss('.view-overlays > div:has(> &) > .core-guide { display: none; }') },
    image: {},
    imageBlock: {},
    bullet: { before: { contentText: '•', color: MUTED, ...injectCss('display: inline-block; width: 1ch; text-align: center;') } },
    orderedMark: { color: MUTED },
    openTask: { before: { contentText: '', ...injectCss(`${CHECKBOX} border: 1px solid ${LINE_COLOR};`) } },
    doneTask: { before: { contentText: '', ...injectCss(`${CHECKBOX} background: var(--vscode-textLink-foreground) url("${CHECK_IMAGE}") center / 90% no-repeat;`) } },
    quoteBar: { opacity: '0', before: { contentText: '', ...injectCss(`position: absolute; top: 0; bottom: 0; border-left: 3px solid ${LINE_COLOR};`) } },
    // The letter spacing makes VS Code measure where the text is.
    quoteLine: { letterSpacing: '0px' },
    quoteStart: { letterSpacing: '0px' },
    // Many themes make quotes a gray that is hard to read.
    quoteText: { color: new vscode.ThemeColor('editor.foreground') },
    // VS Code marks the color option as important, which would cover the colors of the code.
    quoteCode: injectCss('color: var(--vscode-editor-foreground);'),
    rule: { isWholeLine: true, ...injectOverlayCss(`background-image: linear-gradient(${LINE_COLOR}, ${LINE_COLOR}); background-size: 100% 1px; background-position: center; background-repeat: no-repeat`) },
    // In a quote, the line starts behind the bar.
    quotedRule: { isWholeLine: true, ...injectOverlayCss(`background-image: linear-gradient(${LINE_COLOR}, ${LINE_COLOR}); background-size: 100% 1px; background-position: 2ch center; background-repeat: no-repeat`) },
    frontmatter: { color: MUTED },
    // VS Code takes a click to the nearest place that it can measure, and every place in hidden text measures the same, so a click on a letter next to a hidden symbol could land behind the symbol or inside it. A symbol of one character moves the text behind it by a pixel, and its two places measure a pixel and a half apart: VS Code rounds what it measures to whole pixels, and on a line of plain English it moves a place by up to a pixel to where a letter of the normal width would be.
    hidden: { letterSpacing: '0px', ...injectCss('font-size: 0 !important; margin: 0 1.5px 0 -0.5px;') },
    // Of a longer symbol only the first character is in the line, which is the place in front of the symbol. VS Code cannot measure a place in the rest, so no click lands there.
    hiddenStart: { letterSpacing: '0px', ...injectCss('font-size: 0 !important;') },
    // VS Code skips a background or a selection that starts or ends where it cannot measure, and the end of a line is such a place for a selection, so the rest that starts or ends a line stays in the line. A picture that another kind draws inside the rest is an element without text, and stays as well.
    hiddenRest: { letterSpacing: '0px', ...injectCss('&:not(:empty) { display: none; } &:first-child:not(:empty) { display: inline; font-size: 0 !important; margin-right: 1.5px; } &:nth-last-child(1 of :not(:empty)) { display: inline; font-size: 0 !important; }') },
};

export function createMarkupTypes(): Map<StyledMarkupKind, vscode.TextEditorDecorationType> {
    return new Map((Object.entries(STYLES) as [StyledMarkupKind, vscode.DecorationRenderOptions][]).map(([kind, style]) => [
        kind,
        vscode.window.createTextEditorDecorationType({ rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed, ...style }),
    ]));
}

export function clampFloat(value: unknown, fallback: number, min: number, max: number): number {
    if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
    if (min > 0 ? value <= 0 : value < 0) return fallback;
    return Math.min(max, Math.max(min, value));
}

export function clampInt(value: unknown, fallback: number, min: number, max: number): number {
    if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
    if (min > 0 ? value <= 0 : value < 0) return fallback;
    return Math.min(max, Math.max(min, Math.floor(value)));
}

export function readEditorTypography(document: vscode.TextDocument, settings = vscode.workspace.getConfiguration('editor', document)): { fontSize: number; lineHeight: number; tabSize: number } {
    const defaultFontSize = process.platform === 'darwin' ? 12 : 14;
    const fontSize = clampFloat(settings.get<unknown>('fontSize', defaultFontSize), defaultFontSize, 6, 128);
    const lineSetting = clampFloat(settings.get<unknown>('lineHeight', 0), 0, 0, 256);
    // VS Code's own rules for the height of a line: 0 means automatic, a small number is a multiple of the font size instead of pixels, and the height is in whole pixels.
    const automatic = process.platform === 'darwin' ? 1.5 : 1.35;
    const rawLineHeight = Math.round(lineSetting === 0 ? automatic * fontSize : lineSetting < 8 ? lineSetting * fontSize : lineSetting);
    const lineHeight = Math.min(256, Math.max(8, Number.isFinite(rawLineHeight) ? rawLineHeight : Math.round(automatic * fontSize)));
    const tabSize = clampInt(settings.get<unknown>('tabSize', 4), 4, 1, 32);
    return { fontSize, lineHeight, tabSize };
}
