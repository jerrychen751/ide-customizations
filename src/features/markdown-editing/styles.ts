import * as vscode from 'vscode';
import type { HeadingKind, MarkupKind } from './markup.ts';

// VS Code has no option for most of what rendered text needs, such as a font size. It copies a decoration's text into its style sheet as is, so whatever follows the first semicolon applies as plain CSS. Nothing in front of the semicolon means that a line under or through the same text stays.
export function injectCss(css: string): { textDecoration: string } {
    return { textDecoration: `; ${css}` };
}

// While macOS reports an app that reads the screen, VS Code leaves out every decoration that uses its own options for bold and italic, even with screen reader support turned off in the settings.
export function styleFont({ isBold, isItalic }: { isBold?: boolean; isItalic?: boolean }): { textDecoration?: string } {
    return isBold || isItalic ? injectCss(`${isBold ? 'font-weight: bold;' : ''} ${isItalic ? 'font-style: italic;' : ''}`) : {};
}

export const HEADING_SIZES: Record<HeadingKind, number> = { heading1: 2, heading2: 1.7, heading3: 1.45, heading4: 1.25, heading5: 1.1, heading6: 1 };

const MUTED = new vscode.ThemeColor('descriptionForeground');
const LINE_COLOR = 'color-mix(in srgb, var(--vscode-editor-foreground) 55%, transparent)';
const CODE_BACKGROUND = 'color-mix(in srgb, var(--vscode-editor-foreground) 8%, transparent)';
// A dashed border would pick its own dash length, so the dashes are a repeated gradient.
const CODE_LINE = 'background-image: repeating-linear-gradient(90deg, color-mix(in srgb, var(--vscode-editor-foreground) 45%, transparent) 0 6px, transparent 6px 12px); background-size: 100% 1px; background-repeat: no-repeat; background-position:';
const CHECKBOX = 'display: inline-block; box-sizing: border-box; width: 1.1em; height: 1.1em; margin-right: 0.1em; vertical-align: -0.2em; border-radius: 0.25em;';
const CHECK_IMAGE = `data:image/svg+xml;base64,${Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><path d="M3.5 8.5l3 3 6-7" fill="none" stroke="#fff" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>').toString('base64')}`;

const STYLES: Record<MarkupKind, vscode.DecorationRenderOptions> = {
    heading1: styleHeading('heading1'),
    heading2: styleHeading('heading2'),
    heading3: styleHeading('heading3'),
    heading4: styleHeading('heading4'),
    heading5: styleHeading('heading5'),
    heading6: styleHeading('heading6'),
    strong: styleFont({ isBold: true }),
    emphasis: styleFont({ isItalic: true }),
    strikethrough: { textDecoration: 'line-through' },
    inlineCode: { backgroundColor: CODE_BACKGROUND, borderRadius: '3px' },
    link: { color: new vscode.ThemeColor('textLink.foreground'), textDecoration: 'underline; text-underline-position: auto !important; text-underline-offset: 0.2em !important' },
    image: { before: { contentText: '▣ ', color: MUTED } },
    // The lines at the top and bottom keep two blocks apart when the cursor is between them, because the highlight of the cursor's line can look much like the background of a block.
    codeBlock: { isWholeLine: true, backgroundColor: CODE_BACKGROUND },
    codeBlockTop: { isWholeLine: true, backgroundColor: `${CODE_BACKGROUND}; ${CODE_LINE} top` },
    // With a blank line above, the block starts a little higher, which gives the name of the language more room.
    codeBlockRaisedTop: { isWholeLine: true, backgroundColor: `${CODE_BACKGROUND}; ${CODE_LINE} top; margin-top: -0.5em; padding-bottom: 0.5em` },
    codeBlockBottom: { isWholeLine: true, backgroundColor: `${CODE_BACKGROUND}; ${CODE_LINE} bottom` },
    // What these show differs from place to place, so it is set where they are drawn.
    codeLanguage: {},
    formula: {},
    tableRule: {},
    tableGap: {},
    imageBlock: {},
    tableHeader: styleFont({ isBold: true }),
    bullet: { before: { contentText: '•', color: MUTED, ...injectCss('display: inline-block; width: 1ch; text-align: center;') } },
    orderedMark: { color: MUTED },
    openTask: { before: { contentText: '', ...injectCss(`${CHECKBOX} border: 1px solid ${LINE_COLOR};`) } },
    doneTask: { before: { contentText: '', ...injectCss(`${CHECKBOX} background: var(--vscode-textLink-foreground) url("${CHECK_IMAGE}") center / 90% no-repeat;`) } },
    doneTaskText: { textDecoration: 'line-through', color: MUTED },
    quoteBar: { opacity: '0', before: { contentText: '', ...injectCss(`position: absolute; top: 0; bottom: 0; border-left: 3px solid ${LINE_COLOR};`) } },
    // Many themes make quotes a gray that is hard to read.
    quoteText: { color: new vscode.ThemeColor('editor.foreground') },
    // VS Code marks the color option as important, which would cover the colors of the code.
    quoteCode: injectCss('color: var(--vscode-editor-foreground);'),
    rule: { isWholeLine: true, backgroundColor: `transparent; background-image: linear-gradient(${LINE_COLOR}, ${LINE_COLOR}); background-size: 100% 1px; background-position: center; background-repeat: no-repeat` },
    frontmatter: { color: MUTED },
    // With "display: none", VS Code could not measure where the hidden text is, and would skip any background or selection that starts in it.
    hidden: { letterSpacing: '0px', ...injectCss('font-size: 0 !important;') },
};

// The letter spacing has no effect of its own. It makes VS Code measure the line instead of assuming that every character is one cell wide, which keeps the cursor where the text is.
function styleHeading(kind: HeadingKind): vscode.DecorationRenderOptions {
    return { letterSpacing: '0px', ...injectCss(`font-weight: bold; font-size: ${HEADING_SIZES[kind]}em;`), rangeBehavior: vscode.DecorationRangeBehavior.ClosedOpen };
}

export function createMarkupTypes(): Map<MarkupKind, vscode.TextEditorDecorationType> {
    return new Map(Object.entries(STYLES).map(([kind, style]) => [
        kind as MarkupKind,
        vscode.window.createTextEditorDecorationType({ rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed, ...style }),
    ]));
}
