import * as vscode from 'vscode';
import { registerBulletKeys } from './bullet-keys.ts';
import { type DecorationPart, learnClassNames, selectPart } from './class-names.ts';
import { clearDrawCaches, drawMarkup, type Drawing, type Renderers } from './draw.ts';
import type { CodeHighlighter } from './highlighter.ts';
import { createImageZones } from './image-zones.ts';
import { createImageLocator } from './images.ts';
import { registerLinkText } from './links.ts';
import { collectMarkup, type Markup, type Selection, type Span } from './markup.ts';
import { createCssRule, createMarkupTypes, injectCss, injectOverlayCss, LINE_COLOR, styleFont, VIEWPORT_MARGIN } from './styles.ts';
import { findFolds, registerTableKeys } from './table-keys.ts';
import { clearSourceCountsCache } from './table-layout.ts';
import { createTableRenderer, PART_SIZE, styleButtons, styleColumnButton, styleLines, styleRowButton, styleRowTarget, styleTarget } from './table.ts';

interface DrawnState extends Pick<Drawing, 'parts' | 'columns' | 'rowsAtRest' | 'hidden'> {
    version: number;
    lines: Span;
    targetLines: Span;
    // The folded lines in view.
    folds: string;
    keys: Map<vscode.TextEditorDecorationType, string>;
    // The types that only carry a rule for this editor.
    rules: Set<vscode.TextEditorDecorationType>;
    // Target keys referenced directly or through piece rules for this editor.
    targetKeys: Set<string>;
    // The rules for the pictures of tables, each with the names of the rows that it was made for.
    partRules: Map<string, { css: string; rows: string; type: vscode.TextEditorDecorationType }>;
    // What edits did since: the version of the file after them, the stretch of lines that they changed, and the first line that moved.
    edits: { version: number; lines: Span; movedFrom: number };
}

// Click targets of tables are many, so they reach less far above and below the viewport than VIEWPORT_MARGIN.
const TARGET_MARGIN = 40;
const MAX_DOCUMENT_CHARS = 500_000;
const MAX_DOCUMENT_LINES = 10_000;

// The rules for tables name the classes of decorations, so the names come first.
export const prepare = learnClassNames;

export function activate(log: vscode.LogOutputChannel): vscode.Disposable {
    const markupTypes = createMarkupTypes();
    const sizedTypes = new Map<string, vscode.TextEditorDecorationType>();
    const tokenTypes = new Map<string, vscode.TextEditorDecorationType>();
    const backgroundTypes = new Map<string, vscode.TextEditorDecorationType>();
    // The source of a row of a table and the pictures over it keep their type while the cursor moves in the row, so that VS Code does not build the lines of the row anew for every key. What changes is a rule that names the type. Two editors can show one table with different selections, so each editor has types of its own.
    const rowTypes = new Map<string, vscode.TextEditorDecorationType>();
    const editorNumbers = new WeakMap<vscode.TextEditor, number>();
    let editorCount = 0;
    const targetTypes = new Map<string, { type: vscode.TextEditorDecorationType; part: DecorationPart; deps: Set<string> }>();
    const targetRuleTypes = new Map<string, vscode.TextEditorDecorationType>();
    // A decoration cannot say how it looks while the mouse is on something, or while another decoration is on screen. VS Code copies the CSS of a type into its style sheet when the type is made, so a type that no text ever gets carries such a rule. The rules that change with the text have their CSS as the key.
    const ruleTypes: vscode.TextEditorDecorationType[] = [];
    const changingRuleTypes = new Map<string, vscode.TextEditorDecorationType>();
    // The targets for whole rows come after their place, because a click target of a cell can come before the same place.
    const rowStartType = vscode.window.createTextEditorDecorationType({ rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed, after: { contentText: '', ...injectCss(styleRowTarget()) } });
    const rowEndType = vscode.window.createTextEditorDecorationType({ rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed, after: { contentText: '', ...injectCss(styleRowTarget()) } });
    ruleTypes.push(createCssRule(styleLines(selectPart(rowStartType, 'after'), selectPart(rowEndType, 'after'))));
    const columnButtonType = vscode.window.createTextEditorDecorationType({ rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed, after: { contentText: '', ...injectCss(styleColumnButton()) } });
    const rowButtonType = vscode.window.createTextEditorDecorationType({ rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed, before: { contentText: '', ...injectCss(styleRowButton()) } });
    ruleTypes.push(createCssRule(styleButtons(selectPart(columnButtonType, 'after'), selectPart(rowButtonType, 'before'))));
    // Of a long line, VS Code starts every row but the first one at the left edge, so the bar of a quote takes a part of the space there that VS Code keeps free for the scroll bar.
    const quoteLine = selectPart(markupTypes.get('quoteLine')!, 'text');
    const quoteRow = `.view-line:not(:has(> span > ${selectPart(markupTypes.get('quoteStart')!, 'text')})) > span > ${quoteLine}:not(${quoteLine} ~ ${quoteLine}):not(&)`;
    ruleTypes.push(createCssRule(`${quoteRow} { margin-left: 8px; } ${quoteRow}::before { content: ''; position: absolute; top: 0; bottom: 0; margin-left: -8px; border-left: 3px solid ${LINE_COLOR}; }`));
    // Antigravity's empty-line and marker inlay hints paint an opaque line-highlight strip past the cursor, covering the code-block tint on the right part of the line.
    ruleTypes.push(createCssRule('[data-mode-id="markdown"] .antigravity-inlay-hint-widget .background:not(&) { display: none !important; }'));
    const parsed = new WeakMap<vscode.TextDocument, { version: number; markups: Markup[] }>();
    const drawn = new WeakMap<vscode.TextEditor, DrawnState>();
    // The selections that show their symbols, and the version of the file that their places are in. While the mouse moves the cursor, they stay as they were.
    const settled = new WeakMap<vscode.TextEditor, { version: number; selections: Selection[] }>();
    let mouseTimer: NodeJS.Timeout | undefined;
    // Text that the mouse selected does not move, because the button can still be down.
    let isMouseSelection = false;
    let typingTimer: NodeJS.Timeout | undefined;
    let highlighter: CodeHighlighter | undefined;
    let isDisposed = false;
    let pendingDraw: NodeJS.Immediate | undefined;

    const reportError = (error: unknown) => {
        if (!isDisposed) log.error('markdown-editing:', error instanceof Error ? error : String(error));
    };

    const parseDocument = (document: vscode.TextDocument): Markup[] => {
        let entry = parsed.get(document);
        if (entry?.version !== document.version) {
            const text = document.lineCount > MAX_DOCUMENT_LINES ? '' : document.getText();
            const markups = text.length === 0 || text.length > MAX_DOCUMENT_CHARS ? [] : collectMarkup(text);
            entry = { version: document.version, markups };
            parsed.set(document, entry);
        }
        return entry.markups;
    };

    const applyDrawing = (editor: vscode.TextEditor, lines: Span, targetLines: Span, { markup, sized, tokens, backgrounds, tableSources, rowSources, rowPictures, carets, parts, columns, rowsAtRest, targets, rowTargets, buttons, lineRules, hidden }: Drawing) => {
        const { version } = editor.document;
        const previous = drawn.get(editor);
        const keys: DrawnState['keys'] = new Map();
        const rules: DrawnState['rules'] = new Set();
        const targetKeys = new Set<string>();
        if (!editorNumbers.has(editor)) editorNumbers.set(editor, editorCount++);
        const number = editorNumbers.get(editor);
        const apply = (type: vscode.TextEditorDecorationType, options: vscode.DecorationOptions[]) => {
            const key = options.map((option) => (option.renderOptions || option.hoverMessage ? JSON.stringify(option) : `${option.range.start.line} ${option.range.start.character} ${option.range.end.line} ${option.range.end.character}`)).join();
            keys.set(type, key);
            if (previous?.edits.version !== version || (previous.keys.get(type) ?? '') !== key || options.some(isMoved)) editor.setDecorations(type, options);
        };
        // VS Code moves decorations along with edits, so what was drawn on a changed line before says nothing about where it is now.
        const isMoved = ({ range }: vscode.DecorationOptions) => range.end.line >= previous!.edits.movedFrom || (range.start.line <= previous!.edits.lines.to && range.end.line >= previous!.edits.lines.from);

        // The letter spacing has no effect of its own. It makes VS Code measure the line instead of assuming that every character is one cell wide, which keeps the cursor where the text is. What is typed at the end of a heading belongs to it.
        for (const [css, options] of sized) apply(getType(sizedTypes, css, () => ({ letterSpacing: '0px', ...injectCss(css), rangeBehavior: vscode.DecorationRangeBehavior.ClosedOpen })), options);
        for (const [key, { style: { color, isItalic, isBold }, options }] of tokens) {
            apply(getType(tokenTypes, key, () => ({ color, ...styleFont({ isBold, isItalic }) })), options);
        }
        const backgroundNames = new Map<string, string>();
        for (const [css, { range, preferred }] of backgrounds) {
            const hiding = preferred.length > 0 ? `.view-overlays:has(${preferred.map((other) => backgroundNames.get(other)).join()}) & { display: none; }` : '';
            const type = getType(backgroundTypes, `${css} ${hiding}`, (rule) => injectOverlayCss(rule));
            backgroundNames.set(css, selectPart(type, 'background'));
            apply(type, [{ range }]);
        }
        // The rules name what they are for by its table and its row. What is not drawn has no elements that a rule could mean.
        const formulaType = markupTypes.get('formula')!;
        const names = new Map([['start', selectPart(rowStartType, 'after')], ['end', selectPart(rowEndType, 'after')], ['formula', `:is(${selectPart(formulaType, 'before')}, ${selectPart(formulaType, 'after')})`]]);
        const addRule = (css: string) => {
            const resolved = css.replace(/<([a-z]+[\d ]*)>/g, (_name, name: string) => {
                const known = names.get(name);
                if (known) return known;
                if (name.startsWith('piece')) {
                    targetKeys.add(name);
                    return nameTarget(name);
                }
                return ':not(*)';
            });
            let type = changingRuleTypes.get(resolved);
            if (!type) {
                type = createCssRule(resolved);
                changingRuleTypes.set(resolved, type);
            }
            rules.add(type);
            return type;
        };
        for (const [key, { css, ranges }] of tableSources) {
            const type = getType(rowTypes, `${number} ${key} source`, () => ({ letterSpacing: '0px' }));
            apply(type, ranges);
            addRule(`${selectPart(type, 'text')}:not(&) { ${css} }`);
        }
        for (const [key, { places, lineStyle, range }] of rowSources) {
            // The letter spacing makes VS Code measure the line, as it does for other hidden text. VS Code remembers where it found the characters of a line for as long as it keeps the line, so a row whose click targets move gets a new type, for which VS Code makes the lines of the row anew.
            const type = getType(rowTypes, `${number} ${key} ${places}`, () => ({ letterSpacing: '0px', ...injectCss(places) }));
            names.set(`row ${key}`, selectPart(type, 'text'));
            apply(type, [{ range }]);
            if (lineStyle) addRule(`${selectPart(type, 'text')}:not(&) { ${lineStyle} }`);
        }
        const getPictureType = (key: string, css: string) => getType(rowTypes, `${number} ${key}`, () => injectOverlayCss(css));
        // The picture from the first line of a row has the key of the one from the last line but for the last word, and comes before it.
        const nameTop = (key: string) => selectPart(rowTypes.get(`${number} ${key.replace(/bottom$/, 'top')}`)!, 'background');
        for (const [key, { css, range }] of rowPictures) {
            const type = getPictureType(key, css.replaceAll('<top>', () => nameTop(key)));
            const part = key.replace(/(\d+) \w+$/, (_row, row: string) => `${Math.floor(Number(row) / PART_SIZE)}`);
            names.set(`part ${part}`, [names.get(`part ${part}`), selectPart(type, 'background')].filter(Boolean).join());
            apply(type, [{ range }]);
        }
        for (const [key, { css, range }] of carets) {
            const type = getPictureType(key, '');
            apply(type, [{ range }]);
            addRule(`.cdr${selectPart(type, 'background')}:not(&) { ${css.replaceAll('<top>', () => nameTop(key))} }`);
        }
        // A picture is a long text, so its rule is made anew only when the picture or the rows that show it change.
        const partRules: DrawnState['partRules'] = new Map();
        for (const [key, css] of parts) {
            const rows = names.get(`part ${key}`)!;
            const before = previous?.partRules.get(key);
            const type = before?.css === css && before.rows === rows ? before.type : addRule(css);
            rules.add(type);
            partRules.set(key, { css, rows, type });
        }
        for (const css of lineRules) addRule(css);
        for (const [key, options] of targets) {
            targetKeys.add(key);
            apply(getTargetEntry(key).type, options);
        }
        apply(rowStartType, rowTargets.starts);
        apply(rowEndType, rowTargets.ends);
        apply(columnButtonType, buttons.columns);
        apply(rowButtonType, buttons.rows);
        for (const [kind, type] of markupTypes) apply(type, markup.get(kind) ?? []);
        for (const type of previous?.keys.keys() ?? []) if (!keys.has(type)) editor.setDecorations(type, []);
        drawn.set(editor, { version, lines, targetLines, folds: JSON.stringify(findFolds(editor)), keys, rules, targetKeys, partRules, edits: { version, lines: { from: Infinity, to: -1 }, movedFrom: Infinity }, parts, columns, rowsAtRest, hidden });
    };

    const getTargetEntry = (key: string) => {
        const known = targetTypes.get(key);
        if (known) return known;
        const { source, before, growth, rules } = styleTarget(key);
        // VS Code scrolls to the cursor before the table is drawn with the letter that was just typed, so the letter needs its place in the cell at once. It gets that from the targets that grow with it.
        const { ClosedClosed, OpenClosed, OpenOpen } = vscode.DecorationRangeBehavior;
        const rangeBehavior = growth === 'open' ? OpenOpen : growth === 'open-closed' ? OpenClosed : ClosedClosed;
        const type = vscode.window.createTextEditorDecorationType({ rangeBehavior, ...(source !== undefined && injectCss(source)), ...(before !== undefined && { before: { contentText: '', ...injectCss(before) } }) });
        const part: DecorationPart = before === undefined ? 'text' : 'before';
        const deps = new Set<string>();
        const entry = { type, part, deps };
        targetTypes.set(key, entry);
        if (rules) {
            targetRuleTypes.set(key, createCssRule(rules(selectPart(type, part), (depKey) => {
                deps.add(depKey);
                return nameTarget(depKey);
            })));
        }
        return entry;
    };

    const nameTarget = (key: string) => {
        const { type, part } = getTargetEntry(key);
        return selectPart(type, part);
    };

    const getType = (types: Map<string, vscode.TextEditorDecorationType>, key: string, createOptions: (key: string) => vscode.DecorationRenderOptions) => {
        let type = types.get(key);
        if (!type) {
            type = vscode.window.createTextEditorDecorationType({ rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed, ...createOptions(key) });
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
        const reach = (margin: number) => ({
            from: Math.max(0, visibleRanges[0].start.line - margin),
            to: Math.min(document.lineCount - 1, visibleRanges.at(-1)!.end.line + margin),
        });
        const [lines, targetLines] = [reach(VIEWPORT_MARGIN), reach(TARGET_MARGIN)];
        const selections = editor === vscode.window.activeTextEditor
            ? editor.selections.map(({ anchor, active }) => ({ anchor: document.offsetAt(anchor), active: document.offsetAt(active) }))
            : [];
        const previous = drawn.get(editor);
        // An edit moves the text, so the places from before it say nothing.
        if ((!mouseTimer && !isMouseSelection) || settled.get(editor)?.version !== document.version) settled.set(editor, { version: document.version, selections });
        applyDrawing(editor, lines, targetLines, drawMarkup({
            document,
            markups: parseDocument(document),
            selections,
            settled: settled.get(editor)!.selections,
            lines,
            targetLines,
            renderers,
            sourceTables: tableKeys.findSourceTables(editor),
            folds: findFolds(editor),
            columnsBefore: previous?.columns,
            typing: typingTimer && previous ? { view: reach(3), ...previous } : undefined,
        }));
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
            try {
                imageZones.sync(vscode.window.visibleTextEditors);
            } catch (error) {
                reportError(error);
            }
            // Each keystroke in a formula or a table makes new images and new rules with types of their own. The old ones go after the new ones are there, so that no row is without its rule in between.
            const used = new Set(vscode.window.visibleTextEditors.flatMap((editor) => [...(drawn.get(editor)?.keys.keys() ?? []), ...(drawn.get(editor)?.rules ?? [])]));
            for (const types of [sizedTypes, backgroundTypes, rowTypes, changingRuleTypes]) {
                for (const [css, type] of types) {
                    if (used.has(type)) continue;
                    type.dispose();
                    types.delete(css);
                }
            }
            // Prune unused table target types once typing settles so long multi-table sessions do not accumulate unbounded CSS rules.
            if (!typingTimer && targetTypes.size > 500) {
                const keepTargets = new Set<string>();
                const markTarget = (key: string) => {
                    if (keepTargets.has(key)) return;
                    keepTargets.add(key);
                    for (const dep of targetTypes.get(key)?.deps ?? []) markTarget(dep);
                };
                for (const editor of vscode.window.visibleTextEditors) {
                    for (const key of drawn.get(editor)?.targetKeys ?? []) markTarget(key);
                }
                for (const [key, { type }] of targetTypes) {
                    if (keepTargets.has(key)) continue;
                    type.dispose();
                    targetTypes.delete(key);
                    targetRuleTypes.get(key)?.dispose();
                    targetRuleTypes.delete(key);
                }
            }
        });
    };
    // Draws the rows of tables that stayed as they were during the typing, from the cursor outward. VS Code takes a few milliseconds for each of them, so the next key comes between two small groups of rows and does not wait for all of them.
    const finishTyping = () => {
        typingTimer = undefined;
        for (const editor of vscode.window.visibleTextEditors) {
            const { rowsAtRest } = drawn.get(editor) ?? {};
            if (!rowsAtRest) continue;
            // The rows in view come first.
            const measureDistance = ({ line }: { line: number }) => Math.abs(line - editor.selection.active.line) + (editor.visibleRanges.some(({ start, end }) => start.line <= line && line <= end.line) ? 0 : editor.document.lineCount);
            const old = [...rowsAtRest].filter(([, { version }]) => version !== editor.document.version).sort(([, a], [, b]) => measureDistance(a) - measureDistance(b));
            for (const [key] of old.slice(0, 8)) rowsAtRest.delete(key);
            if (old.length > 8) typingTimer ??= setTimeout(finishTyping, 70);
        }
        scheduleDraw();
    };
    const imageLocator = createImageLocator(() => {
        imageZones.invalidate();
        scheduleDraw();
    });
    const imageZones = createImageZones({ parseDocument, locateImage: imageLocator.locate, onError: reportError });
    const renderers: Renderers = { locateImage: imageLocator.locate, hasImageZones: imageZones.isActiveForDocument };
    const tableKeys = registerTableKeys(parseDocument, () => Boolean(renderers.renderTable), scheduleDraw, reportError);
    const lastVisibleSpan = new WeakMap<vscode.TextEditor, number>();

    const refreshZones = (editor?: vscode.TextEditor) => {
        imageZones.invalidate();
        scheduleDraw();
        imageZones.scheduleRelayout(editor);
    };

    // VS Code can break a line inside a long hidden address, and takes a click to the right of that line as a click at the break. The cursor goes in front of the address then, which is where the text that shows ends.
    const leaveHidden = (editor: vscode.TextEditor) => {
        const state = drawn.get(editor);
        if (state?.version !== editor.document.version) return;
        const places = editor.selections.map(({ active, isEmpty }) => {
            const offset = editor.document.offsetAt(active);
            return isEmpty ? state.hidden.find(({ from, to }) => from < offset && offset < to)?.from : undefined;
        });
        if (places.every((place) => place === undefined)) return;
        editor.selections = editor.selections.map((selection, i) => (places[i] === undefined ? selection : new vscode.Selection(editor.document.positionAt(places[i]), editor.document.positionAt(places[i]))));
    };

    const redrawAfterScroll = ({ textEditor, visibleRanges }: vscode.TextEditorVisibleRangesChangeEvent) => {
        if (!typingTimer && textEditor.document.languageId === 'markdown' && visibleRanges.length > 0) {
            const span = visibleRanges.reduce((sum, { start, end }) => sum + (end.line - start.line), 0);
            const previousSpan = lastVisibleSpan.get(textEditor);
            lastVisibleSpan.set(textEditor, span);
            // Trigger ViewZone height re-sync only when the visible line span changes (window/split resize or wrap reflow), avoiding IPC churn on plain scrolling.
            if (previousSpan !== undefined && previousSpan !== span) imageZones.scheduleRelayout(textEditor);
        }
        const state = drawn.get(textEditor);
        if (!state || visibleRanges.length === 0) return;
        const isNearEdge = (lines: Span, margin: number) => (lines.from > 0 && visibleRanges[0].start.line - lines.from < margin / 2)
            || (lines.to < textEditor.document.lineCount - 1 && lines.to - visibleRanges.at(-1)!.end.line < margin / 2);
        if (isNearEdge(state.lines, VIEWPORT_MARGIN) || isNearEdge(state.targetLines, TARGET_MARGIN) || JSON.stringify(findFolds(textEditor)) !== state.folds) scheduleDraw();
    };

    let clearFormulaCacheFn: (() => void) | undefined;
    const loadFormulas = async () => {
        const { clearFormulaCache, findFormulaRenderer } = await import('./formula.ts');
        if (isDisposed) return;
        clearFormulaCacheFn = clearFormulaCache;
        renderers.findFormulaRenderer = findFormulaRenderer;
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
        // A theme that leaves one of these colors out gets the color that VS Code would use.
        const selection = theme?.colors['editor.selectionBackground'] ?? (theme?.type === 'light' ? '#add6ff' : '#264f78');
        renderers.renderTable = next && createTableRenderer({
            link: theme.colors['textLink.foreground'] ?? (theme.type === 'light' ? '#006ab1' : '#3794ff'),
            muted: theme.colors['descriptionForeground'] ?? (theme.type === 'light' ? '#717171' : `color-mix(in srgb, ${next.foreground} 70%, transparent)`),
            cursor: theme.colors['editorCursor.foreground'] ?? (theme.type === 'light' ? '#000000' : '#aeafad'),
            highlightBackground: theme.type === 'light' ? 'color-mix(in srgb, #f5c518 35%, transparent)' : 'color-mix(in srgb, #e5c07b 28%, transparent)',
            selection,
            inactiveSelection: theme.colors['editor.inactiveSelectionBackground'] ?? `color-mix(in srgb, ${selection} 50%, transparent)`,
            ...next,
        });
        tableKeys.refresh();
        forgetTypes(tokenTypes);
        scheduleDraw();
    };

    const forgetTypes = (types: Map<string, vscode.TextEditorDecorationType>) => {
        for (const type of types.values()) {
            type.dispose();
            vscode.window.visibleTextEditors.forEach((editor) => drawn.get(editor)?.keys.delete(type));
        }
        types.clear();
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

    let angleBracketConfig: vscode.Disposable | undefined;
    const syncAngleBracketConfig = () => {
        angleBracketConfig?.dispose();
        angleBracketConfig = undefined;
        const autoClose = vscode.workspace.getConfiguration('ideCustomizations.markdownEditing').get<boolean>('autoCloseAngleBrackets', true);
        if (!autoClose) {
            // Built-in markdown-basics auto-closes < with >, which gets in the way of inequalities, arrows, and CUDA <<< launches.
            angleBracketConfig = vscode.languages.setLanguageConfiguration('markdown', {
                autoClosingPairs: [
                    { open: '{', close: '}' },
                    { open: '[', close: ']' },
                    { open: '(', close: ')' },
                ],
            });
        }
    };
    syncAngleBracketConfig();

    const listeners = [
        registerLinkText(parseDocument),
        registerBulletKeys(),
        tableKeys,
        vscode.window.onDidChangeVisibleTextEditors(() => {
            imageZones.invalidate();
            start();
            imageZones.scheduleRelayout();
        }),
        vscode.workspace.onDidOpenTextDocument(start),
        vscode.workspace.onDidCloseTextDocument(() => {
            scheduleDraw();
        }),
        vscode.window.onDidChangeActiveTextEditor((editor) => {
            isMouseSelection = false;
            scheduleDraw();
            if (editor?.document.languageId === 'markdown') imageZones.scheduleRelayout(editor);
        }),
        vscode.window.onDidChangeTextEditorOptions(({ textEditor }) => {
            if (textEditor.document.languageId !== 'markdown') return;
            refreshZones(textEditor);
        }),
        vscode.window.onDidChangeWindowState(({ focused }) => {
            if (!focused) return;
            refreshZones();
        }),
        vscode.window.onDidChangeTextEditorSelection(({ textEditor, kind }) => {
            if (textEditor.document.languageId !== 'markdown') {
                isMouseSelection = false;
                return;
            }
            scheduleDraw();
            // This extension can move what the mouse selects a little, which is still part of the click.
            if (mouseTimer && kind === vscode.TextEditorSelectionChangeKind.Command) return;
            clearTimeout(mouseTimer);
            mouseTimer = undefined;
            isMouseSelection = kind === vscode.TextEditorSelectionChangeKind.Mouse && textEditor.selections.some((selection) => !selection.isEmpty);
            if (kind !== vscode.TextEditorSelectionChangeKind.Mouse) return;
            // The symbols at the cursor wait this long to show after a click. Text that moves under the mouse during a click gets selected by the smallest move of the hand, and the second click of a double click lands on another word.
            mouseTimer = setTimeout(() => {
                mouseTimer = undefined;
                scheduleDraw();
            }, 500);
            leaveHidden(textEditor);
        }),
        vscode.window.onDidChangeTextEditorVisibleRanges(redrawAfterScroll),
        vscode.window.onDidChangeActiveColorTheme(() => isLoaded && loadTheme().catch(reportError)),
        vscode.workspace.onDidChangeTextDocument(({ document, contentChanges }) => {
            if (document.languageId !== 'markdown') return;
            for (const editor of vscode.window.visibleTextEditors) {
                const edits = editor.document === document ? drawn.get(editor)?.edits : undefined;
                if (!edits) continue;
                edits.version = document.version;
                for (const { range: { start, end }, text } of contentChanges) {
                    if (text.split('\n').length - 1 !== end.line - start.line) edits.movedFrom = Math.min(edits.movedFrom, start.line);
                    edits.lines = { from: Math.min(edits.lines.from, start.line), to: Math.max(edits.lines.to, end.line) };
                }
            }
            // For a moment after an edit, the rows of a table that the edit left alone keep their click targets, and the rows out of view their pictures. Typing is slow in a long table when every key changes them. The moment is longer than the time between two keys, and shorter than the way of a hand from the keys to the mouse.
            clearTimeout(typingTimer);
            typingTimer = setTimeout(finishTyping, 250);
            scheduleDraw();
        }),
        vscode.workspace.onDidChangeConfiguration((event) => {
            if (event.affectsConfiguration('workbench.colorCustomizations') && isLoaded) loadTheme().catch(reportError);
            if (event.affectsConfiguration('ideCustomizations.markdownEditing.autoCloseAngleBrackets')) syncAngleBracketConfig();
            const isEditor = event.affectsConfiguration('editor');
            const isMarkdown = event.affectsConfiguration('ideCustomizations.markdownEditing');
            const isComments = event.affectsConfiguration('comments');
            if (!isEditor && !isMarkdown && !isComments) return;
            // The types of the rows of a table know the height of a line.
            if (isEditor) forgetTypes(rowTypes);
            refreshZones();
        }),
    ];
    return new vscode.Disposable(() => {
        isDisposed = true;
        clearImmediate(pendingDraw);
        pendingDraw = undefined;
        clearTimeout(mouseTimer);
        mouseTimer = undefined;
        clearTimeout(typingTimer);
        typingTimer = undefined;
        angleBracketConfig?.dispose();
        angleBracketConfig = undefined;
        clearDrawCaches();
        clearSourceCountsCache();
        clearFormulaCacheFn?.();
        const allTypeMaps = [markupTypes, sizedTypes, tokenTypes, backgroundTypes, rowTypes, targetRuleTypes, changingRuleTypes];
        vscode.Disposable.from(
            imageLocator,
            imageZones,
            ...listeners,
            ...allTypeMaps.flatMap((types) => [...types.values()]),
            ...[...targetTypes.values()].map(({ type }) => type),
            rowStartType,
            rowEndType,
            columnButtonType,
            rowButtonType,
            ...ruleTypes,
        ).dispose();
        for (const types of allTypeMaps) types.clear();
        targetTypes.clear();
        ruleTypes.length = 0;
        highlighter?.dispose();
    });
}
