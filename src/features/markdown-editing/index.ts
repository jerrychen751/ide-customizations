import * as vscode from 'vscode';
import { drawMarkup, type Drawing, type Renderers, type TokenStyle } from './draw.ts';
import type { Formula } from './formula.ts';
import type { CodeHighlighter } from './highlighter.ts';
import { createImageLocator } from './images.ts';
import { registerLinkText } from './links.ts';
import { collectMarkup, type Markup, type Span } from './markup.ts';
import { createMarkupTypes, styleFont } from './styles.ts';
import { createTableRenderer } from './table.ts';

interface DrawnState {
    version: number;
    lines: Span;
    keys: Map<vscode.TextEditorDecorationType, string>;
}

// Lines drawn above and below the ones in view, so that scrolling does not show plain source first.
const MARGIN = 300;

export function activate(log: vscode.LogOutputChannel): vscode.Disposable {
    const markupTypes = createMarkupTypes();
    const tokenTypes = new Map<string, vscode.TextEditorDecorationType>();
    const backgroundTypes = new Map<string, vscode.TextEditorDecorationType>();
    const parsed = new WeakMap<vscode.TextDocument, { version: number; markups: Markup[] }>();
    const drawn = new WeakMap<vscode.TextEditor, DrawnState>();
    let highlighter: CodeHighlighter | undefined;
    let isDisposed = false;
    let pendingDraw: NodeJS.Immediate | undefined;

    const reportError = (error: unknown) => log.error('markdown-editing:', error instanceof Error ? error : String(error));

    const parseDocument = (document: vscode.TextDocument): Markup[] => {
        let entry = parsed.get(document);
        if (entry?.version !== document.version) {
            entry = { version: document.version, markups: collectMarkup(document.getText()) };
            parsed.set(document, entry);
        }
        return entry.markups;
    };

    const applyDrawing = (editor: vscode.TextEditor, lines: Span, { markup, tokens, backgrounds }: Drawing) => {
        const { version } = editor.document;
        const previous = drawn.get(editor);
        const keys: DrawnState['keys'] = new Map();
        const apply = (type: vscode.TextEditorDecorationType, options: vscode.DecorationOptions[]) => {
            const key = JSON.stringify(options);
            keys.set(type, key);
            // VS Code moves decorations along with edits, so what was drawn for an older version says nothing about where things are now.
            if (previous?.version !== version || (previous.keys.get(type) ?? '[]') !== key) editor.setDecorations(type, options);
        };

        for (const [key, options] of tokens) {
            const { color, isItalic, isBold } = JSON.parse(key) as TokenStyle;
            apply(getType(tokenTypes, key, () => ({ color, ...styleFont({ isBold, isItalic }) })), options);
        }
        for (const [css, options] of backgrounds) apply(getType(backgroundTypes, css, () => ({ backgroundColor: `transparent; ${css}` })), options);
        for (const [kind, type] of markupTypes) apply(type, markup.get(kind) ?? []);
        for (const type of previous?.keys.keys() ?? []) if (!keys.has(type)) editor.setDecorations(type, []);
        drawn.set(editor, { version, lines, keys });
    };

    const getType = (types: Map<string, vscode.TextEditorDecorationType>, key: string, createOptions: () => vscode.DecorationRenderOptions) => {
        let type = types.get(key);
        if (!type) {
            type = vscode.window.createTextEditorDecorationType({ rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed, ...createOptions() });
            types.set(key, type);
        }
        return type;
    };

    const drawEditor = (editor: vscode.TextEditor) => {
        const { document, visibleRanges } = editor;
        if (document.languageId !== 'markdown') {
            drawn.get(editor)?.keys.forEach((_key, type) => editor.setDecorations(type, []));
            drawn.delete(editor);
            return;
        }
        // Only a diff and the small editors inside other views have no column, and in a diff the symbols are part of what changed.
        if (editor.viewColumn === undefined || visibleRanges.length === 0) return;
        const lines = {
            from: Math.max(0, visibleRanges[0].start.line - MARGIN),
            to: Math.min(document.lineCount - 1, visibleRanges.at(-1)!.end.line + MARGIN),
        };
        const cursors = editor === vscode.window.activeTextEditor
            ? editor.selections.map(({ start, end }) => ({ from: document.offsetAt(start), to: document.offsetAt(end) }))
            : [];
        applyDrawing(editor, lines, drawMarkup(document, parseDocument(document), cursors, lines, renderers));
    };

    // One keystroke sends a change and a cursor move, and this draws once for both.
    const scheduleDraw = () => {
        // A library or a language can finish loading after the feature is turned off.
        if (isDisposed) return;
        pendingDraw ??= setImmediate(() => {
            pendingDraw = undefined;
            for (const editor of vscode.window.visibleTextEditors) {
                // An error in one editor leaves the others drawn.
                try {
                    drawEditor(editor);
                } catch (error) {
                    reportError(error);
                }
            }
            // Each keystroke in a formula or a table makes new images with types of their own.
            const used = new Set(vscode.window.visibleTextEditors.flatMap((editor) => [...(drawn.get(editor)?.keys.keys() ?? [])]));
            for (const [css, type] of backgroundTypes) {
                if (used.has(type)) continue;
                type.dispose();
                backgroundTypes.delete(css);
            }
        });
    };
    const renderers: Renderers = { locateImage: createImageLocator(scheduleDraw) };

    const redrawAfterScroll = ({ textEditor, visibleRanges }: vscode.TextEditorVisibleRangesChangeEvent) => {
        const lines = drawn.get(textEditor)?.lines;
        if (!lines || visibleRanges.length === 0) return;
        const isNearEdge = (lines.from > 0 && visibleRanges[0].start.line - lines.from < MARGIN / 2)
            || (lines.to < textEditor.document.lineCount - 1 && lines.to - visibleRanges.at(-1)!.end.line < MARGIN / 2);
        if (isNearEdge) scheduleDraw();
    };

    const loadFormulas = async () => {
        const { renderFormula } = await import('./formula.ts');
        const cache = new Map<string, Formula | undefined>();
        renderers.renderFormula = (tex, isDisplayMath) => {
            const key = `${isDisplayMath}${tex}`;
            if (!cache.has(key)) {
                if (cache.size >= 1000) cache.delete(cache.keys().next().value!);
                cache.set(key, renderFormula(tex, isDisplayMath));
            }
            return cache.get(key);
        };
        scheduleDraw();
    };

    let themeRun = 0;
    const loadTheme = async () => {
        const run = ++themeRun;
        const [{ loadHighlighter }, { readActiveTheme }] = await Promise.all([import('./highlighter.ts'), import('./theme.ts')]);
        const theme = await readActiveTheme();
        const next = theme && await loadHighlighter(theme, scheduleDraw, reportError);
        // The theme may have changed again in the meantime.
        if (isDisposed || run !== themeRun) return next?.dispose();
        highlighter?.dispose();
        highlighter = next;
        renderers.highlight = next?.highlight;
        renderers.renderTable = next && createTableRenderer({ link: theme.colors['textLink.foreground'] ?? next.foreground, ...next });
        for (const type of tokenTypes.values()) {
            type.dispose();
            vscode.window.visibleTextEditors.forEach((editor) => drawn.get(editor)?.keys.delete(type));
        }
        tokenTypes.clear();
        scheduleDraw();
    };

    // The libraries for formulas and code are large, so they load when the first Markdown file is in view.
    let isLoaded = false;
    const start = () => {
        if (!isLoaded && vscode.window.visibleTextEditors.some(({ document }) => document.languageId === 'markdown')) {
            isLoaded = true;
            // Without formulas, or without code colors and tables, the rest of the feature still works.
            loadFormulas().catch(reportError);
            loadTheme().catch(reportError);
        }
        scheduleDraw();
    };
    start();

    const listeners = [
        registerLinkText(parseDocument),
        vscode.window.onDidChangeVisibleTextEditors(start),
        vscode.workspace.onDidOpenTextDocument(start),
        vscode.window.onDidChangeActiveTextEditor(scheduleDraw),
        vscode.window.onDidChangeTextEditorSelection(scheduleDraw),
        vscode.window.onDidChangeTextEditorVisibleRanges(redrawAfterScroll),
        vscode.window.onDidChangeActiveColorTheme(() => isLoaded && loadTheme().catch(reportError)),
        vscode.workspace.onDidChangeTextDocument(({ document }) => document.languageId === 'markdown' && scheduleDraw()),
        vscode.workspace.onDidChangeConfiguration((event) => {
            if (event.affectsConfiguration('editor')) scheduleDraw();
        }),
    ];
    return new vscode.Disposable(() => {
        isDisposed = true;
        clearImmediate(pendingDraw);
        vscode.Disposable.from(...listeners, ...markupTypes.values(), ...tokenTypes.values(), ...backgroundTypes.values()).dispose();
        highlighter?.dispose();
    });
}
