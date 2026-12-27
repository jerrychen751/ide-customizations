import * as vscode from 'vscode';
import { setLru, touchLru } from './lru.ts';
import { collectMarkup, findLineStart, isTouching, listTables, type Markup, type Selection, type Span, type Table } from './markup.ts';
import { applyEdits, canStartCell, type CellPlace, commitTableEdits, type Edit, findButtons, findCell, findColumnGoal, findEdges, findGoal, findHeldTable, findLineEnd, findPadding, fitEdit, guardPipe, hasOuterPipe, isDashes, isWholeLines, measureGoal, readGoal, readPrefix, readSheet, replaceCellSpan, type RowGoal, snapCursor, splitRow, stepCursor, stepInText, stepRow, writeCellText, writeEmptyRow } from './table-cursor.ts';
import { createSourceBreaker, graphemeSegmenter, MAX_COLUMNS, measureCharacter } from './table-layout.ts';

interface TableKeys extends vscode.Disposable {
    // The tables that show as they are written, because the user asked to edit one of them that way.
    findSourceTables: (editor: vscode.TextEditor) => Table[];
    // Looks again at where the cursor is, for when the tables start to be drawn.
    refresh: () => void;
}

type Move = 'left' | 'right' | 'wordLeft' | 'wordRight' | 'start' | 'end' | 'up' | 'down';

// An end outside of the cells of the drawn tables has no place.
interface CellSelection extends Span, Selection {
    anchorPlace?: CellPlace;
    activePlace?: CellPlace;
    // Whether it has text of more than one cell, or of a cell and of what is around the table.
    isSpanning: boolean;
}

// What a selection takes of a cell, by the row and the column of the cell.
interface CopiedCell {
    row: number;
    column: number;
    text: string;
    isWhole: boolean;
}

// What to change in the file, and the selections to leave behind as places in the changed file.
interface Plan {
    edits: Edit[];
    selections: Selection[];
    // Whether Undo stops in front of the change.
    isOwnStep?: boolean;
    // What the next Backspace goes on with.
    deleted?: { rows?: Span; isNewRow?: boolean };
}

// Where the end of a selection is while the mouse drags it outside of the window, to the left or the right of a table, and how many rows further down than the lines of VS Code say.
interface SideExit {
    offset: number;
    isLeft: boolean;
    shift: number;
}

// The file and the cursors after all that the keys asked for.
interface Target {
    document: vscode.TextDocument;
    text: string;
    selections: Selection[];
    // What to change in the file as it is now, when the user typed nothing since.
    edits?: Edit[];
    // Whether Undo stops in front of the change.
    isOwnStep: boolean;
}

// A drawn table has no place for a cursor on a pipe or in the line of dashes, and a key that works on the source would break the rows apart. So in a table the cursor stays in the cells, and the keys move and edit by cell. The shortcuts in package.json are on while the cursor is in a drawn table.
export function registerTableKeys(parseDocument: (document: vscode.TextDocument) => Markup[], isDrawing: () => boolean, redraw: () => void, onError?: (error: unknown) => void): TableKeys {
    const contexts = new Map<string, boolean>();
    let isDisposed = false;
    const reportError = (error: unknown) => {
        if (!isDisposed) onError?.(error);
    };
    // What the editor is being brought to. The user types on while a change is on its way to the editor, and those letters land where the cursor still is. They are added to the target where they belong, so that keys and letters count in the order they were pressed.
    let target: Target | undefined;
    let arrival: Promise<void> | undefined;
    // The edits on their way to the editor, and the version of the file that they are for.
    let sent: { version: number; edits: Edit[] } | undefined;
    // Where the cursors of the editor can be while it is being brought to the target. Only a letter in one of these places comes from the user.
    let landings: Span[] = [];
    // The selections on their way to the editor. A letter that gets there before them does not move them.
    let placed: readonly vscode.Selection[] = [];
    // The selections that the last changes left behind, by the text after each one. VS Code does not know them when it does a change again.
    let reached: { document: vscode.TextDocument; selections: Map<string, Selection[]> } | undefined;
    // The lines of the table that shows as source in each file. They move along with the edits above them and in them.
    const sourceLines = new WeakMap<vscode.TextDocument, Span & { isTyped?: boolean; isTakenBack?: boolean; isUndone?: boolean }>();
    // Where the cursors were before they last moved, which tells the way a cursor was going.
    let lastActives: { editor: vscode.TextEditor; version: number; offsets: number[]; anchors: number[]; isByMouse: boolean } | undefined;
    // The line of the cursor, and the column that it goes up and down in outside of the tables.
    let lastLine: number | undefined;
    let lastColumn = 0;
    // Where the cursors that go up and down want to be in every row, so that a short cell or a short row on the way does not keep them to the left.
    let goals: { actives: number[]; values: RowGoal[] } | undefined;
    // The whole lines that the mouse began to select, with the number of a line or a third click, and where the selection starts since it was snapped to the cells.
    let pressed: { document: vscode.TextDocument; version: number; time: number; anchor: number; selected: Selection; lines?: Span } | undefined;
    // Where the end of the selection that the mouse drags was last, and where it was before that.
    let drag: { from?: number; to: number; exit?: SideExit } | undefined;
    // The place of the button of a table that was just clicked, and the cell that it made.
    let clicked: { document: vscode.TextDocument; offset: number; timer: NodeJS.Timeout } | undefined;
    let made: { document: vscode.TextDocument; version: number; active: number } | undefined;
    let madeTime = 0;
    // When the mouse was last seen to drag from that cell.
    let dragTime = 0;
    // When the mouse last selected a part of a line, as a second click does.
    let wordTime = 0;
    // What the last delete left behind: the text, the cursor, and the rows that it took all text out of. Deletes that follow each other are undone together, as VS Code does with its own.
    let lastDelete: { text: string; active: number; rows?: Span; isNewRow?: boolean } | undefined;
    // The file in front as it was when its cursors last moved or its text last changed, with its drawn tables.
    let settled: { document: vscode.TextDocument; version: number; text: string; tables: Table[]; selections: Span[] } | undefined;
    // A change of a saved file, and the file before it. The news that the file is now different from the one on the disk comes right after it, unless the change itself came from the disk.
    let unsure: { event: vscode.TextDocumentChangeEvent; before: typeof settled } | undefined;
    // Texts of a file that came about by a change that a second one set right. Undo and Redo do not stop at them.
    let halves: { document: vscode.TextDocument; texts: string[] } | undefined;
    // What was last copied or cut from several cells, cell by cell.
    // A paste right after rows were cut puts them back where they were, which is below the cursor for the last rows of a table.
    let copied: { text: string; cells: CopiedCell[]; isRows: boolean; cutAt?: { text: string; active: number; isBelow: boolean } } | undefined;
    // The version of a file that came about by Redo.
    let redone: { document: vscode.TextDocument; version: number } | undefined;
    // Whether Cursor Undo is on its way through the places where the cursor was.
    let isGoingBack = false;
    let selectionCount = 0;
    let moveCount = 0;
    let settleTimer: NodeJS.Timeout | undefined;
    let pendingContext: NodeJS.Immediate | undefined;
    // How many tables the file in front had when the cursor last moved.
    let tableCount = 0;

    const findLines = (document: vscode.TextDocument, table: Table): Span => ({ from: document.positionAt(table.rows[0].from).line, to: document.positionAt(table.to).line });

    const findTableAtLine = (document: vscode.TextDocument, tables: Table[], line: number) => tables.find((candidate) => {
        const { from, to } = findLines(document, candidate);
        return from <= line && line <= to;
    });

    const collectSourceSpans = (editor: vscode.TextEditor): Span[] => {
        // A table cannot be drawn over lines that are not there.
        const spans = findFolds(editor);
        const lines = sourceLines.get(editor.document);
        if (lines && !lines.isTakenBack) spans.push(lines);
        return spans;
    };

    const findSourceTables = (editor: vscode.TextEditor) => {
        const spans = collectSourceSpans(editor);
        if (spans.length === 0) return [];
        return listTables(parseDocument(editor.document)).filter((table) => {
            const lines = findLines(editor.document, table);
            return spans.some((span) => isTouching(lines, span));
        });
    };

    const partitionTables = (editor: vscode.TextEditor): { all: Table[]; source: Table[]; drawn: Table[] } => {
        if (!isDrawing() || editor.document.languageId !== 'markdown' || editor.viewColumn === undefined) return { all: [], source: [], drawn: [] };
        const all = listTables(parseDocument(editor.document));
        const spans = collectSourceSpans(editor);
        const source = spans.length === 0 ? [] : all.filter((table) => {
            const lines = findLines(editor.document, table);
            return spans.some((span) => isTouching(lines, span));
        });
        const drawn = source.length === 0 ? all : all.filter((table) => !source.includes(table));
        return { all, source, drawn };
    };

    // The tables whose cells the keys work in: none while tables are not drawn, and not the ones that show their source.
    const findDrawnTables = (editor: vscode.TextEditor) => partitionTables(editor).drawn;

    // The tables in the text that the keys are to work on.
    const findTargetTables = (editor: vscode.TextEditor) => {
        if (target?.document !== editor.document || target.text === editor.document.getText()) return findDrawnTables(editor);
        const { all, source } = partitionTables(editor);
        const shown = source.map((table) => all.indexOf(table));
        return isDrawing() ? listTables(collectMarkup(target.text)).filter((_table, i) => !shown.includes(i)) : [];
    };

    // Undefined when no end of a selection is in a cell of a drawn table, unless the key also means something next to one. A key then does what it does in any other text.
    const readSelections = (editor: vscode.TextEditor, tables: Table[], isNextToTable = false): CellSelection[] | undefined => {
        const ends = target?.document === editor.document ? target.selections : editor.selections.map(({ anchor, active }) => ({ anchor: editor.document.offsetAt(anchor), active: editor.document.offsetAt(active) }));
        const found = ends.map(({ anchor, active }): CellSelection => {
            const [anchorPlace, activePlace] = [findCell(tables, anchor), findCell(tables, active)];
            return { anchor, active, from: Math.min(anchor, active), to: Math.max(anchor, active), anchorPlace, activePlace, isSpanning: anchorPlace?.cell !== activePlace?.cell };
        });
        return isNextToTable || found.some(({ anchorPlace, activePlace }) => anchorPlace || activePlace) ? found : undefined;
    };

    // VS Code scrolls to a cursor that its own keys move, but not to one that an extension sets. A row is drawn over all of its lines, so the ends of the rows next to it come into view with it.
    const revealCursor = (editor: vscode.TextEditor) => {
        const { document, selection } = editor;
        const place = findCell(findDrawnTables(editor), document.offsetAt(selection.active));
        if (!place) return revealPlace(editor, selection.active);
        const { rows } = place.table;
        // Showing a range of several lines would scroll a wide table back to its left end, and this command only scrolls up and down.
        for (const offset of [rows[place.row - 1]?.to, rows[place.row + 1]?.from]) {
            if (offset === undefined || isInView(editor, offset)) continue;
            void Promise.resolve(vscode.commands.executeCommand('revealLine', { lineNumber: document.positionAt(offset).line })).catch(() => undefined);
        }
        revealPlace(editor, selection.active);
    };

    // Where VS Code wraps a row, it takes a place alone for the end of the line above, which can be far to the left. Together with the character behind it, the place is in the line below. A character that can be hidden has no width to show.
    const revealPlace = (editor: vscode.TextEditor, position: vscode.Position) => {
        const next = position.translate(0, 1);
        editor.revealRange(new vscode.Range(position, /[^\s|*_`~[$<!\\]/.test(editor.document.getText(new vscode.Range(position, next))) ? next : position));
    };

    // Carries out a plan, starting from where the plans before it lead. False when no cursor is in a drawn table, or when there is no plan because the key is for VS Code. By then the editor has done all that came before.
    const perform = async (makePlan: (text: string, selections: CellSelection[], tables: Table[]) => Plan | undefined, isNextToTable = false): Promise<boolean> => {
        const editor = vscode.window.activeTextEditor;
        const tables = editor ? findTargetTables(editor) : [];
        const selections = editor && readSelections(editor, tables, isNextToTable);
        const text = target?.document === editor?.document ? target!.text : editor?.document.getText() ?? '';
        const plan = selections && makePlan(text, selections, tables);
        if (plan) await aimAt(editor!, text, tables, plan);
        else await arrival;
        return plan !== undefined;
    };

    const aimAt = (editor: vscode.TextEditor, text: string, tables: Table[], { edits, selections, isOwnStep = false, deleted }: Plan, committed?: ReturnType<typeof commitTableEdits>) => {
        const { text: nextText, selections: nextSelections, hasSeparated } = committed ?? commitTableEdits(text, tables, edits, selections);
        if (!target) landings = editor.selections.map(({ start, end }) => ({ from: editor.document.offsetAt(start), to: editor.document.offsetAt(end) }));
        target = {
            document: editor.document,
            text: nextText,
            selections: nextSelections,
            edits: target || hasSeparated || text !== editor.document.getText() ? undefined : edits.filter(({ from, to, text: written }) => text.slice(from, to) !== written),
            isOwnStep: isOwnStep || Boolean(target?.isOwnStep),
        };
        lastDelete = deleted && { text: target.text, active: target.selections[0].active, ...deleted };
        return (arrival ??= reachTarget(editor).finally(() => {
            [target, arrival, sent, placed] = [undefined, undefined, undefined, []];
            if (!isDisposed) refresh();
        }));
    };

    const reachTarget = async (editor: vscode.TextEditor) => {
        const { document } = editor;
        const toPosition = (offset: number) => document.positionAt(offset);
        let isEdited = false;
        // Every letter that the user types on the way takes another round.
        for (let round = 0; target && round < 100; round++) {
            const wanted = target;
            const text = document.getText();
            if (text !== wanted.text) {
                isEdited = true;
                const edits = wanted.edits ?? [findDifference(text, wanted.text)];
                const { version } = document;
                sent = { version, edits };
                // VS Code refuses an edit when the text has changed since.
                const isDone = await editor.edit((builder) => edits.forEach(({ from, to, text: added }) => builder.replace(new vscode.Range(toPosition(from), toPosition(to)), added)), { undoStopBefore: wanted.isOwnStep, undoStopAfter: false });
                sent = undefined;
                // Nothing can change a file that is open for reading only, where VS Code still says that it did.
                if (document.version === version) return;
                if (target) target = { ...target, edits: undefined, isOwnStep: target.isOwnStep && !isDone };
                continue;
            }
            // VS Code undoes what is typed in one go together. Its own moves of the cursor end that, but setting the selections does not. This move does not scroll (2), because the place behind a link is far to the left until the row is drawn with the cursor in it.
            const { line, character } = toPosition(wanted.selections[0].active);
            if (wanted.isOwnStep) void Promise.resolve(vscode.commands.executeCommand('_moveTo', { position: { lineNumber: line + 1, column: character + 1 }, revealType: 2 })).catch(() => undefined);
            placed = wanted.selections.map(({ anchor, active }) => new vscode.Selection(toPosition(anchor), toPosition(active)));
            editor.selections = placed;
            landings.push(...placed.map(({ start, end }) => ({ from: document.offsetAt(start), to: document.offsetAt(end) })));
            if (reached?.document !== document) reached = { document, selections: new Map() };
            setLru(reached.selections, text, wanted.selections, 20);
            // The answer comes after all that was typed before the cursor was there.
            await catchUp();
            placed = [];
            if (target !== wanted) continue;
            revealCursor(editor);
            if (isEdited) void revealInDrawing(editor).catch(reportError);
            return;
        }
    };

    // VS Code scrolls sideways to a cursor as soon as the text has changed, before the table is drawn with it. A letter that is typed in the meantime brings a call of its own. The place in front of it is far to the left until the table is drawn with it, so a call that comes too late would throw the view there.
    const revealInDrawing = async (editor: vscode.TextEditor) => {
        if (isDisposed) return;
        const { document, selection } = editor;
        const { version } = document;
        redraw();
        await catchUp();
        if (isDisposed) return;
        if (document.version === version && editor.selection.isEqual(selection)) revealPlace(editor, selection.active);
    };

    const moveLandings = ({ document, contentChanges }: vscode.TextDocumentChangeEvent) => {
        // A cursor next to an edit stays in front of what went in or goes behind it. One in the middle of what was replaced can also stay where it was.
        const move = (offset: number, side: 'front' | 'middle' | 'behind') => contentChanges.reduce((sum, { rangeOffset: from, rangeLength, text: { length } }) => {
            if (offset < from || (offset === from && side === 'front')) return sum;
            if (offset >= from + rangeLength) return sum + length - rangeLength;
            return sum + (side === 'middle' ? Math.min(0, from + length - offset) : from - offset + (side === 'behind' ? length : 0));
        }, offset);
        const moved = landings.flatMap(({ from, to }) => (['front', 'middle', 'behind'] as const).map((side) => ({ from: move(from, side), to: move(to, side) })));
        const late = placed.map(({ start, end }) => ({ from: document.offsetAt(start), to: document.offsetAt(end) }));
        landings = [...moved, ...late].filter((span, i, all) => all.findIndex(({ from, to }) => from === span.from && to === span.to) === i).slice(-20);
    };

    // Adds what the user typed since the last key to the target. Any other change of the file, such as Undo, takes the place of the target.
    const followTyping = (event: vscode.TextDocumentChangeEvent) => {
        const { document, contentChanges, reason } = event;
        if (!target || target.document !== document) return;
        const isLanding = contentChanges.every(({ rangeOffset, rangeLength }) => landings.some((landing) => isTouching({ from: rangeOffset, to: rangeOffset + rangeLength }, landing)));
        moveLandings(event);
        const isSent = ({ rangeOffset, rangeLength, text }: vscode.TextDocumentContentChangeEvent) => sent!.edits.some((edit) => edit.from === rangeOffset && edit.to - edit.from === rangeLength && edit.text === text);
        if (sent && document.version === sent.version + 1 && contentChanges.length === sent.edits.length && contentChanges.every(isSent)) return;
        const typed = contentChanges[0].text;
        const editor = vscode.window.activeTextEditor;
        const { text, selections } = target;
        if (!editor || !isLanding || reason !== undefined || typed === '' || typed.length > 2 || typed.includes('\n') || contentChanges.length !== selections.length) return (target = undefined);
        const places = selections.map(({ anchor, active }): CellSelection => ({ anchor, active, from: Math.min(anchor, active), to: Math.max(anchor, active), isSpanning: true }));
        // Most letters need no look at the tables: only a pipe or a backslash, a selection, and a line right below a row do.
        const isPlain = !/[\\|]/.test(typed) && places.every(({ from, to }) => from === to && !/\|[^\n]*\n[\s>]*$/.test(text.slice(Math.max(0, from - 1000), from)));
        const tables = isPlain ? [] : findTargetTables(editor);
        // A bracket can come with its pair, and the cursor goes between them.
        void aimAt(editor, text, tables, planText(text, places, tables, () => typed, /^[^\uD800-\uDFFF]{2}$/.test(typed) ? 1 : undefined)).catch(reportError);
    };

    const moveCursor = async ({ to, select: isSelecting = false }: { to: Move; select?: boolean }) => {
        const isForward = to === 'right' || to === 'wordRight' || to === 'end' || to === 'down';
        const isVertical = to === 'up' || to === 'down';
        // How many columns of the screen the cursor was from the left when it left the table up or down.
        let x: number | undefined;
        const isDone = await perform((text, selections, tables) => {
            const remembered = goals?.actives.length === selections.length && goals.actives.every((offset, i) => offset === selections[i].active) ? goals.values : undefined;
            // A cursor that just left the table up or down goes back to the column it was in. The line right above or below the table counts as a row of it.
            const entered = isVertical && remembered ? selections.map(({ active, activePlace }) => {
                const table = activePlace ? undefined : tables.find((candidate) => findRowBeside(text, candidate, active, isForward) !== undefined);
                return table && { table, row: findRowBeside(text, table, active, isForward)! };
            }) : [];
            if (!selections.every(({ activePlace }, i) => activePlace || entered[i])) {
                // One line further, such as from a blank line to a paragraph.
                const left = remembered && tables.find((table) => findRowBeside(text, table, selections[0].active, !isForward) !== undefined);
                if (left) x = measureGoal(text, left, remembered[0]);
                return undefined;
            }
            const values = selections.map(({ active, activePlace }, i) => remembered?.[i] ?? readGoal(text, activePlace!, active));
            const places = selections.map(({ anchor, active, from, to: end, activePlace }, i) => {
                if (!activePlace) return stepRow(text, entered[i]!, values[i], isForward);
                const { cell, table } = activePlace;
                // Without Shift, a step left or right from a selection only puts the cursor at that end of it.
                if (!isSelecting && from !== end && (to === 'left' || to === 'right')) return isForward ? end : from;
                if (to === 'start' || to === 'end') return isForward ? cell.to : cell.from;
                const place = isVertical ? stepRow(text, activePlace, values[i], isForward) : stepCursor(text, activePlace, active, isForward, to.startsWith('word'), isSelecting ? anchor : undefined);
                if (place !== undefined) return place;
                // Past the first or the last cell, the cursor leaves the table for the end of the line above it or the start of the line below, which is behind the > of a quote.
                const { top, bottom } = findEdges(text, table);
                if (isVertical) x = measureGoal(text, table, values[i]);
                const below = text.indexOf('\n', bottom) + 1;
                return isForward ? below && below + readPrefix(text.slice(below)).length || undefined : top > 0 ? text.slice(0, top).replace(/\r?\n$/, '').length : undefined;
            });
            goals = undefined;
            // A table at the very start or end of the file has no line to leave to, so Up and Down make one.
            if (places.length === 1 && places[0] === undefined && isVertical && !isSelecting) {
                const lineEnd = findLineEnd(text);
                const [edge, active] = isForward ? [text.length, text.length + lineEnd.length] : [0, 0];
                return { edits: [{ from: edge, to: edge, text: lineEnd }], selections: [{ anchor: active, active }], isOwnStep: true };
            }
            const moved = selections.map(({ anchor, active }, i) => ({ anchor: isSelecting ? anchor : places[i] ?? active, active: places[i] ?? active }));
            if (isVertical) goals = { actives: moved.map(({ active }) => active), values };
            return { edits: [], selections: moved, isOwnStep: true };
        }, isVertical);
        const native = { left: 'cursorLeft', right: 'cursorRight', wordLeft: 'cursorWordLeft', wordRight: 'cursorWordEndRight', start: 'cursorHome', end: 'cursorEnd', up: 'cursorUp', down: 'cursorDown' }[to];
        const count = ++moveCount;
        if (!isDone) await vscode.commands.executeCommand(`${native}${isSelecting ? 'Select' : ''}`);
        else if (isSelecting && !isVertical) await revealCell();
        const editor = vscode.window.activeTextEditor;
        if (x === undefined || !editor || editor.selections.length !== 1 || (isDone && editor.document.lineAt(editor.selection.active.line).isEmptyOrWhitespace)) return;
        // VS Code counts from the start of a line as the screen shows it.
        if (isDone && !isForward) await vscode.commands.executeCommand('cursorMove', { to: 'wrappedLineStart', select: isSelecting });
        if (target || count !== moveCount) return;
        const { document, selection: { anchor, active: { line } } } = editor;
        // The place that is x columns of the screen further than the start of the line.
        let character = isForward ? 0 : editor.selection.active.character;
        let width = 0;
        for (const { segment } of graphemeSegmenter.segment(document.lineAt(line).text.slice(character))) {
            width += measureCharacter(segment);
            if (width > x) break;
            character += segment.length;
        }
        const active = document.offsetAt(new vscode.Position(line, character));
        await aimAt(editor, document.getText(), [], { edits: [], selections: [{ anchor: isSelecting ? document.offsetAt(anchor) : active, active }] });
    };

    // Puts one more cursor into the same column of the next row.
    const addCursor = async ({ to }: { to: 'up' | 'down' }) => {
        const isDone = await perform((text, selections) => {
            if (!selections.every(({ activePlace }) => activePlace)) return undefined;
            const added = selections.flatMap(({ active, activePlace }) => {
                const place = stepRow(text, activePlace!, readGoal(text, activePlace!, active), to === 'down');
                return place === undefined || selections.some((selection) => selection.from <= place && place <= selection.to) ? [] : [{ anchor: place, active: place }];
            });
            return { edits: [], selections: [...selections, ...added].map(({ anchor, active }) => ({ anchor, active })) };
        });
        if (!isDone) await vscode.commands.executeCommand(to === 'up' ? 'editor.action.insertCursorAbove' : 'editor.action.insertCursorBelow');
    };

    const goToCell = async ({ to }: { to: 'next' | 'previous' | 'below' }) => {
        const isDone = await perform((text, selections, tables) => {
            // With one cursor in a table and another one outside, only the one that the key means something for does it.
            if (to === 'below' && selections.some(({ activePlace }) => !activePlace)) return { ...planText(text, selections, tables, ({ activePlace }) => (activePlace ? undefined : findLineEnd(text))), isOwnStep: true };
            const places = selections.map(({ active, activePlace }) => {
                if (!activePlace) return active;
                if (to === 'below') return stepRow(text, activePlace, { column: activePlace.column, distance: Infinity }, true);
                const cells = activePlace.table.rows.flatMap((row) => row.cells);
                return cells[cells.indexOf(activePlace.cell) + (to === 'next' ? 1 : -1)]?.to;
            });
            // Two cursors that meet would be one.
            if (new Set(places.map((place, i) => place ?? selections[i].active)).size < selections.length) return { edits: [], selections };
            if (selections.length === 1 && selections[0].activePlace && to !== 'previous') {
                const { table, row, column } = selections[0].activePlace;
                const { cells } = table.rows[row];
                // A row can have fewer cells than the table has columns. Tab makes the next one.
                if (to === 'next' && column === cells.length - 1 && cells.length < table.alignments.length) {
                    const added = addCells(text, table.rows[row], ['']);
                    const active = added.from + added.text.length - 2;
                    return { edits: [added], selections: [{ anchor: active, active }], isOwnStep: true };
                }
                // Past the last cell, the table gets a new row.
                if (places[0] === undefined) return planRow(text, selections, () => ({ above: table.rows.length - 1, column: to === 'below' ? column : 0 }));
            }
            return { edits: [], selections: places.map((place, i) => ({ anchor: place ?? selections[i].active, active: place ?? selections[i].active })), isOwnStep: true };
        });
        if (isDone) return revealCell();
        if (to === 'below') await vscode.commands.executeCommand('type', { text: '\n' });
        else await vscode.commands.executeCommand(to === 'next' ? 'tab' : 'outdent');
    };

    // Brings the whole cell that a key went to into view: the side toward the next cell, then its start, and last the cursor, which counts most where the cell is wider than the window. VS Code scrolls sideways once for each time that it draws.
    const revealCell = async () => {
        const editor = vscode.window.activeTextEditor;
        const selection = editor?.selection;
        const place = editor && findCell(findDrawnTables(editor), editor.document.offsetAt(selection!.active));
        if (!place) return;
        const { document } = editor;
        const active = document.offsetAt(selection!.active);
        // Only a place that stands for the button at the right edge is next to that edge, and only where a space is in front of the last pipe.
        const [edge] = findButtons(document.getText(), place.table).forColumn.filter((offset, row) => {
            const { to, room } = place.table.rows[row].cells.at(-1)!;
            return to < room.to && isInView(editor, offset);
        }).sort((a, b) => Math.abs(a - active) - Math.abs(b - active));
        for (const offset of [place.table.rows[place.row].cells[place.column + 1]?.from ?? edge ?? place.cell.to, place.cell.from, active]) {
            await new Promise((resolve) => setTimeout(resolve, 30));
            if (isDisposed || document.isClosed || !editor.selection.isEqual(selection!)) return;
            revealPlace(editor, document.positionAt(offset));
        }
    };

    const addRow = async ({ above: isAbove = false }: { above?: boolean } = {}) => {
        const isDone = await perform((text, selections) => (
            // The first row is the header, and a table has no row above it.
            selections.some(({ activePlace }) => activePlace) ? planRow(text, selections, ({ row, column }) => (isAbove && row === 0 ? undefined : { above: isAbove ? row - 1 : row, column })) : undefined
        ));
        if (!isDone) await vscode.commands.executeCommand(isAbove ? 'editor.action.insertLineBefore' : 'editor.action.insertLineAfter');
    };

    // Puts an empty row below a row for every cursor in a table, and the cursor into it. Backspace takes the last one away again.
    const planRow = (text: string, selections: CellSelection[], findRow: (place: CellPlace) => { above: number; column: number } | undefined): Plan => {
        const plan = planChanges(selections, ({ activePlace }) => {
            const found = activePlace && findRow(activePlace);
            if (!found) return undefined;
            const { rows, alignments } = activePlace.table;
            const { to: end } = rows[found.above];
            const row = writeEmptyRow(text.slice(findLineStart(text, end), end), alignments.length);
            const lineEnd = findLineEnd(text);
            return { edits: [{ from: end, to: end, text: `${lineEnd}${row.line}` }], cursor: lineEnd.length + row.rooms[Math.min(found.column, row.rooms.length - 1)] };
        });
        const [{ activePlace: first }] = selections;
        const above = selections.length === 1 && first ? findRow(first)?.above : undefined;
        return { ...plan, isOwnStep: true, deleted: above === undefined ? undefined : { rows: { from: above + 1, to: above + 1 }, isNewRow: true } };
    };

    // Whether the mouse is on a button at the edge of a table, which adds a column or a row. VS Code does not tell when a button of the mouse is up, and takes every move of the mouse until then as a drag from the cursor. So the new cell comes a moment later, and the cursor stays in it when a drag still follows.
    const followButtonClick = (editor: vscode.TextEditor): boolean => {
        const { document, selections, selection } = editor;
        const anchor = document.offsetAt(selection.anchor);
        // A drag that still follows does so soon, and its moves come close together. A later one starts with a press in the new cell.
        if (made?.document === document && made.active === anchor && made.version === document.version && Date.now() - madeTime < 2000 && Date.now() - dragTime < 1000) {
            if (!selection.isEmpty) editor.selection = new vscode.Selection(selection.anchor, selection.anchor);
            dragTime = Date.now();
            return true;
        }
        made = undefined;
        if (clicked?.document === document && clicked.offset === anchor) return true;
        clearTimeout(clicked?.timer);
        clicked = undefined;
        const text = document.getText();
        if (selections.length > 1 || !selection.isEmpty || vscode.workspace.getConfiguration('editor', document).get('wordWrap') === 'off' || !findButtonAt(text, findDrawnTables(editor), anchor)) return false;
        const { version } = document;
        const timer = setTimeout(() => {
            void (async () => {
                clicked = undefined;
                if (isDisposed) return;
                const tables = findDrawnTables(editor);
                const found = editor === vscode.window.activeTextEditor && document.version === version && !target ? findButtonAt(text, tables, anchor) : undefined;
                if (!found) return refresh();
                const { table, isForRow } = found;
                const last = table.rows.length - 1;
                const place = { table, row: last, column: 0, cell: table.rows[last].cells[0] };
                const plan = isForRow ? planRow(text, [{ anchor, active: anchor, from: anchor, to: anchor, anchorPlace: place, activePlace: place, isSpanning: false }], () => ({ above: last, column: 0 })) : planColumn(text, table, isInView(editor, table.from) ? table.rows[0].to : anchor);
                // Undo puts the cursor where it is when the edit comes. That is where it was before the click, or at the start of the last row when that place is out of view.
                const isBack = lastActives?.editor === editor && lastActives.version === version && isInView(editor, lastActives!.offsets[0]);
                if (isBack) editor.selections = lastActives!.offsets.map((active, i) => new vscode.Selection(document.positionAt(lastActives!.anchors[i]), document.positionAt(active)));
                else if (isForRow) editor.selection = new vscode.Selection(document.positionAt(place.cell.from), document.positionAt(place.cell.from));
                await aimAt(editor, text, tables, plan);
                if (isDisposed) return;
                made = { document, version: document.version, active: document.offsetAt(editor.selection.active) };
                madeTime = dragTime = Date.now();
            })().catch(reportError);
        }, 100);
        clicked = { document, offset: anchor, timer };
        return true;
    };

    // Puts an empty column behind the last one, and the cursor into its cell in the row that ends at an offset, or in the last one above that has one. A row with fewer cells than the table has columns already has an empty one there.
    const planColumn = (text: string, table: Table, rowEnd: number): Plan => {
        const edits = [...widenHeader(text, table, ['']), ...table.rows.slice(1).filter(({ cells }) => cells.length === table.alignments.length).map((row) => addCells(text, row, ['']))];
        // The first two are for the two lines of the header.
        const found = edits.filter(({ from }) => from <= rowEnd).length - 1;
        const index = found > 1 ? found : 0;
        const active = edits[index].from + edits.slice(0, index + 1).reduce((sum, edit) => sum + edit.text.length, 0) - 2;
        return { edits, selections: [{ anchor: active, active }], isOwnStep: true };
    };

    // Puts an empty table on the line of the cursor, or below the paragraph, the list or the block there when that line is not empty. The cursor goes into its first cell.
    const insertTable = async () => {
        await arrival;
        const editor = vscode.window.activeTextEditor;
        if (editor?.document.languageId !== 'markdown') return;
        const { document } = editor;
        const text = document.getText();
        const lineEnd = findLineEnd(text);
        const isBlank = (line: number) => line < 0 || line >= document.lineCount || /^[\s>]*$/.test(document.lineAt(line).text);
        const markups = parseDocument(document);
        const tables = listTables(markups);
        const blocks = [...tables.map((table) => findLines(document, table)), ...markups.flatMap(({ kind, from, to }, i) => {
            const end = /^codeBlock(Raised)?Top$/.test(kind) ? markups.slice(i).find((markup) => markup.kind === 'codeBlockBottom')?.to ?? to : to;
            const lines = { from: document.positionAt(from).line, to: document.positionAt(end).line };
            return /^(heading|codeBlock|frontmatter)/.test(kind) || (kind === 'formula' && lines.to > lines.from) ? [lines] : [];
        })];
        const findBlock = (line: number) => blocks.find(({ from, to }) => from <= line && line <= to);
        const { line: first } = editor.selection.active;
        const isInPlace = isBlank(first) && !findBlock(first);
        let last = first;
        while (!isInPlace) {
            const block = findBlock(last);
            last = block?.to ?? last;
            let next = last + 1;
            while (next < document.lineCount && isBlank(next)) next++;
            // A line that is further to the right below a blank one still belongs to the list above it.
            if (block || next >= document.lineCount || (next === last + 1 ? findBlock(next) : !/^[\s>]*(\s{2}|\t)\S/.test(document.lineAt(next).text))) break;
            last = next;
        }
        const { text: written, range } = document.lineAt(last);
        const quote = written.trimStart().startsWith('>') ? `${readPrefix(written).trimEnd()} ` : '';
        // On an empty line in a list, the table belongs to the item when it is as far to the right.
        const plans = [isInPlace && !quote ? written : quote, quote].map((prefix) => {
            const blank = prefix.trimEnd();
            const row = writeEmptyRow(prefix, 2);
            const above = isInPlace ? (isBlank(last - 1) ? '' : `${blank}${lineEnd}`) : `${lineEnd}${blank}${lineEnd}`;
            const below = last + 1 < document.lineCount && isBlank(last + 1) ? '' : `${lineEnd}${blank}`;
            const edit = { from: document.offsetAt(isInPlace ? range.start : range.end), to: document.offsetAt(range.end), text: `${above}${row.line}${lineEnd}${prefix}|${' --- |'.repeat(2)}${lineEnd}${row.line}${below}` };
            const active = edit.from + above.length + row.rooms[0];
            return { edits: [edit], selections: [{ anchor: active, active }], isOwnStep: true };
        });
        const plan = plans.find(({ edits }) => listTables(collectMarkup(applyEdits(text, edits))).length > tables.length);
        if (plan) await aimAt(editor, text, tables, plan);
        else vscode.window.setStatusBarMessage('A table cannot go here, because the text around the cursor is code or a comment.', 5000);
    };

    // Moves, copies or deletes whole lines, with the commands of VS Code. The header stays in front of the line of dashes, and a row does not leave the table.
    const changeRows = async ({ command }: { command: string }) => {
        await arrival;
        const editor = vscode.window.activeTextEditor;
        if (!editor) return;
        const { document } = editor;
        const text = document.getText();
        const tables = findDrawnTables(editor);
        const isUp = command.endsWith('moveLinesUpAction');
        const isDeleting = command.endsWith('deleteLines');
        const covered = editor.selections.map(findWholeLines);
        for (const table of tables) {
            const lines = findLines(document, table);
            const touching = covered.filter((span) => isTouching(span, lines));
            if (touching.length === 0) continue;
            const rows = table.rows.flatMap(({ from }, row) => {
                const { line } = document.positionAt(from);
                return touching.some((span) => span.from <= line && line <= span.to) ? [row] : [];
            });
            const isWhole = rows.length === table.rows.length;
            const isPart = touching.every(({ from, to }) => from >= lines.from && to <= lines.to);
            const last = rows.at(-1)!;
            const isFromAbove = rows[0] === 0 && !isWhole && covered[0].from < lines.from;
            if (isDeleting && covered.length === 1 && (isPart ? last > 0 || isWhole : isFromAbove)) {
                // A table cannot be without its header, so the header stays when only some of the other rows go.
                const removal = last > 0 || isWhole ? planRemoval(text, table, { from: isWhole ? 0 : Math.max(rows[0], 1), to: last }) : undefined;
                const above = isFromAbove ? [{ from: document.offsetAt(new vscode.Position(covered[0].from, 0)), to: document.offsetAt(new vscode.Position(lines.from, 0)), text: '' }] : [];
                const edits = [...above, ...removal?.edits ?? []];
                const offset = document.offsetAt(editor.selection.active);
                const place = isWhole ? undefined : findCell([table], offset);
                const next = last > 0 && table.rows[last + 1] ? last + 1 : Math.max(rows[0] - 1, 0);
                const goal = place ? findGoal(text, table, next, readGoal(text, place, offset)) : isFromAbove ? table.rows[0].cells[0].from : undefined;
                const active = goal === undefined ? removal!.selections[0].active : edits.reduce((sum, { from, to }) => (from < goal ? sum - to + from : sum), goal);
                return aimAt(editor, text, tables, { edits, selections: [{ anchor: active, active }], isOwnStep: true });
            }
            // Rows cannot move or be copied together with lines from outside of the table.
            if (isDeleting ? rows[0] === 0 && !isWhole : isWhole && covered.length === 1 ? covered[0].from > lines.from || covered[0].to < lines.to : !isPart || rows[0] === 0 || (rows[0] === 1 && isUp) || (rows.at(-1) === table.rows.length - 1 && command.endsWith('moveLinesDownAction'))) return;
        }
        const jump = isUp || command.endsWith('moveLinesDownAction') ? planJump(editor, text, tables, isUp) : undefined;
        if (jump) return aimAt(editor, text, tables, jump);
        // The text below a blank line that moves down from a table would be a row of it.
        const isHolding = command.endsWith('moveLinesDownAction') && covered.some(({ from, to }) => to + 1 < document.lineCount && !document.lineAt(to + 1).isEmptyOrWhitespace && tables.some((table) => findLines(document, table).to === from - 1));
        if (!isHolding) await vscode.commands.executeCommand(command);
    };

    // Moves lines that are next to a table to the other side of it. One line further they would be rows of it. A whole table moves over the line or the table that is next to it.
    const planJump = ({ document, selections }: vscode.TextEditor, text: string, tables: Table[], isUp: boolean): Plan | undefined => {
        if (selections.length !== 1) return undefined;
        const block = findWholeLines(selections[0]);
        const lineEnd = findLineEnd(text);
        const readSpan = ({ from, to }: Span): Span => ({ from: document.offsetAt(new vscode.Position(from, 0)), to: document.offsetAt(document.lineAt(to).range.end) });
        const spans = tables.map((table) => ({ table, lines: findLines(document, table) }));
        const whole = spans.find(({ lines }) => block.from <= lines.from && lines.to <= block.to)?.table;
        if (whole) {
            // The lines between the paragraphs of a quote have a > and nothing else. For a table outside of the quote they are a part of it.
            const isBlank = (line: number) => isBlankLine(document, line, whole.isInQuote);
            // The blank lines around the table stay between the paragraphs.
            while (isBlank(block.from)) block.from++;
            while (isBlank(block.to)) block.to--;
            const step = isUp ? -1 : 1;
            const next = isUp ? block.from - 1 : block.to + 1;
            const line = isBlank(next) ? next + step : next;
            if (line < 0 || line >= document.lineCount || isBlank(line)) return undefined;
            // It passes a whole paragraph, list or block of code at once, because a blank line goes in between.
            const markups = parseDocument(document);
            const findBlock = (kinds: string, number: number) => markups.find(({ kind, from, to }) => kind.startsWith(kinds) && document.positionAt(from).line <= number && number <= document.positionAt(to).line);
            // Below another text, the frontmatter would be none.
            if (findBlock('frontmatter', line)) return { edits: [], selections: selections.map(({ anchor, active }) => ({ anchor: document.offsetAt(anchor), active: document.offsetAt(active) })), isOwnStep: true };
            const isInBlock = (number: number) => !isBlank(number) || markups.some(({ kind, from, to }) => (kind === 'codeBlock' || kind === 'formula') && from <= document.offsetAt(new vscode.Position(number, 0)) && document.offsetAt(new vscode.Position(number, 0)) < to);
            const isTable = (number: number) => spans.some(({ lines }) => lines.from <= number && number <= lines.to);
            const heading = findBlock('heading', line);
            let last = heading ? document.positionAt(isUp ? heading.from : heading.to).line : line;
            while (!heading && last + step >= 0 && last + step < document.lineCount && isInBlock(last + step) && !findBlock('heading', last + step) && isTable(last + step) === isTable(line)) last += step;
            const [moving, passed] = [readSpan(block), readSpan({ from: Math.min(line, last), to: Math.max(line, last) })];
            const written = text.slice(passed.from, passed.to);
            const gap = `${lineEnd}${whole.isInQuote ? '>' : ''}${lineEnd}`;
            // The blank lines stay behind, so the selection goes no further than the table.
            const move = (position: vscode.Position) => Math.min(Math.max(document.offsetAt(position), moving.from), moving.to) + (isUp ? passed.from - moving.from : written.length + gap.length);
            return {
                edits: isUp ? [{ from: passed.from, to: moving.from, text: '' }, { from: moving.to, to: moving.to, text: `${gap}${written}` }] : [{ from: moving.from, to: moving.from, text: `${written}${gap}` }, { from: moving.to, to: passed.to, text: '' }],
                selections: selections.map(({ anchor, active }) => ({ anchor: move(anchor), active: move(active) })),
                isOwnStep: true,
            };
        }
        const table = tables.find((candidate) => {
            const { from, to } = findLines(document, candidate);
            const [first, last] = isUp ? [to, block.from] : [block.to, from];
            return last === first + 1 || (last === first + 2 && isBlankLine(document, first + 1, candidate.isInQuote));
        });
        if (!table) return undefined;
        const { top, bottom } = findEdges(text, table);
        const { from, to } = readSpan(block);
        const gap = `${lineEnd}${table.isInQuote ? '>' : ''}${lineEnd}`;
        const lines = text.slice(from, to);
        const start = isUp ? top : bottom - (top - from) + gap.length;
        return {
            edits: isUp ? [{ from: top, to: top, text: `${lines}${gap}` }, { from: bottom, to, text: '' }] : [{ from, to: top, text: '' }, { from: bottom, to: bottom, text: `${gap}${lines}` }],
            selections: selections.map(({ anchor, active }) => ({ anchor: document.offsetAt(anchor) - from + start, active: document.offsetAt(active) - from + start })),
            isOwnStep: true,
        };
    };

    const insertText = async ({ text, otherwise }: { text: string; otherwise: string }) => {
        // After a pipe that starts a cell, the row shows as it is written while the user goes on typing it.
        const isDone = await perform((source, selections, tables) => (text === '|' && selections.some(({ active, activePlace, isSpanning }) => activePlace && !isSpanning && canStartCell(activePlace, active)) ? undefined : planText(source, selections, tables, ({ activePlace }) => (activePlace ? text : otherwise))));
        if (!isDone) await vscode.commands.executeCommand('type', { text: otherwise });
    };

    const deleteText = async ({ to }: { to: Exclude<Move, 'up' | 'down'> }) => {
        const isForward = to === 'right' || to === 'wordRight' || to === 'end';
        const editor = vscode.window.activeTextEditor;
        const tablesInFront = editor && !target ? findDrawnTables(editor) : [];
        const text = editor?.document.getText() ?? '';
        const offset = editor?.selections.length === 1 && editor.selection.isEmpty ? editor.document.offsetAt(editor.selection.active) : undefined;
        const held = offset === undefined ? undefined : findHeldTable(text, tablesInFront, offset, isForward);
        // Without the line break next to a table, the text below would be a row of it, or the text above a part of its header. Backspace goes into the table instead.
        if (held) {
            const { to: end } = held.rows.flatMap(({ cells }) => cells).at(-1)!;
            return isForward ? undefined : aimAt(editor!, text, tablesInFront, { edits: [], selections: [{ anchor: end, active: end }], isOwnStep: true });
        }
        // Without the blank line above a table, the cursor is in front of the first pipe, which the next press would take. So it goes into the first cell together with the line.
        const lineFrom = (offset ?? 0) - (editor?.selection.active.character ?? 0);
        const below = isForward && offset !== undefined && text.slice(lineFrom, offset).trim() === '' && !findCell(tablesInFront, offset) ? tablesInFront.find((table) => offset <= table.from && /^\r?\n?$/.test(text.slice(offset, findEdges(text, table).top))) : undefined;
        if (below) {
            const { top } = findEdges(text, below);
            const start = below.rows[0].cells[0].from - Math.max(0, top - lineFrom);
            return aimAt(editor!, text, tablesInFront, { edits: lineFrom < top ? [{ from: lineFrom, to: top, text: '' }] : [], selections: [{ anchor: start, active: start }], isOwnStep: true });
        }
        const isInStep = !target;
        const isDone = await perform((text, selections, tables) => {
            const [{ active, activePlace, anchorPlace, isSpanning, from: start, to: end }] = selections;
            const run = lastDelete?.active === active && lastDelete.text === text ? lastDelete : undefined;
            let emptied: Span | undefined;
            let plan: Plan | undefined;
            // VS Code knows whether it put in the second bracket of a pair by itself.
            if (to === 'left' && isInStep && selections.every(({ from, to: last }) => from === last && /^(\(\)|\[\]|\{\}|""|''|``)$/.test(text.slice(from - 1, from + 1)))) return undefined;
            // Whole rows without text have nothing to empty, so they go at once, also when the line break behind the last one is selected too.
            const table = selections.length === 1 ? (activePlace ?? anchorPlace)?.table : undefined;
            const selectedTable = isSpanning && /^[\s>|]*$/.test(text.slice(start, end)) ? table : undefined;
            // Text behind the last column is not drawn, but it is still text.
            const isBlank = (row: Table['rows'][number]) => hasNoText(row) && /^[\s|]*$/.test(text.slice(row.cells.at(-1)!.to, row.to));
            const selectedRows = selectedTable?.rows.filter(({ cells }, index) => index > 0 && start <= cells[0].from && end >= cells.at(-1)!.to) ?? [];
            if (selectedRows.length > 0 && selectedRows.every(isBlank) && /^[ \t]*(\r?\n[ \t>]*)?$/.test(text.slice(selectedTable!.to, Math.max(end, selectedTable!.to)))) plan = planRemoval(text, selectedTable!, { from: selectedTable!.rows.indexOf(selectedRows[0]), to: selectedTable!.rows.indexOf(selectedRows.at(-1)!) }, 0);
            else if (table) {
                // A second press takes away the rows that the first one emptied. So does one at the very start of a row without text. The header stays, unless the whole table goes.
                const isEmpty = !isForward && activePlace && activePlace.row > 0 && activePlace.column === 0 && start === end && active <= activePlace.cell.from && isBlank(table.rows[activePlace.row]);
                const rows = run?.isNewRow && isForward ? undefined : run?.rows ?? (isEmpty ? { from: activePlace.row, to: activePlace.row } : undefined);
                if (rows && activePlace) plan = planRemoval(text, table, rows, activePlace.column);
                else if (isSpanning && (!anchorPlace || !activePlace || anchorPlace.table === activePlace.table)) {
                    const covered = table.rows.flatMap(({ cells }, index) => (cells.length > 0 && start <= cells[0].from && end >= cells.at(-1)!.to ? [index] : []));
                    const body = covered.length === table.rows.length ? covered : covered.filter((index) => index > 0);
                    if (body.length > 0) emptied = { from: body[0], to: body.at(-1)! };
                }
            }
            plan ??= planChanges(selections, ({ from, to: last, activePlace: place, isSpanning: isWide }) => {
                if (isWide) return fitEdit(text, tables, { from, to: last, text: '' });
                // Outside of a table a step can cross the end of a line.
                const prevNl = text.lastIndexOf('\n', from - 1);
                const prevLineEnd = prevNl > 0 && text[prevNl - 1] === '\r' ? prevNl - 1 : Math.max(0, prevNl);
                const line = place?.cell ?? { from: prevLineEnd, to: text.indexOf('\n', from) + 1 || text.length };
                const span = isForward ? { from, to: Math.max(line.to, from) } : { from: Math.min(line.from, from), to: from };
                // At the edge of the text of a cell there is nothing of the cell left to delete, and the pipe stays.
                const reach = from < last ? last : to === 'start' ? span.from : to === 'end' ? span.to : span.from === span.to ? from : stepInText(text, span, from, isForward, to.startsWith('word'));
                return fitEdit(text, tables, { from: Math.min(from, reach), to: Math.max(from, reach), text: '' });
            });
            // Undo brings back a new row that was taken away again.
            return { ...plan, isOwnStep: !run || Boolean(run.isNewRow), deleted: { rows: emptied } };
        });
        if (!isDone) await vscode.commands.executeCommand({ left: 'deleteLeft', right: 'deleteRight', wordLeft: 'deleteWordLeft', wordRight: 'deleteWordRight', start: 'deleteAllLeft', end: 'deleteAllRight' }[to]);
    };

    const copy = async () => {
        await arrival;
        const isDone = readCopied();
        if (isDone) await vscode.env.clipboard.writeText(copied!.text);
        else await vscode.commands.executeCommand('editor.action.clipboardCopyAction');
    };

    // Remembers the cells that a selection goes through, because the text in the clipboard does not tell a cell from a text with a pipe in it. Whole rows are copied with their outer pipes, which the selection does not reach. Gives whether the text is another one than the selected one.
    const readCopied = (): boolean => {
        const editor = vscode.window.activeTextEditor;
        const tables = editor ? findDrawnTables(editor) : [];
        const [selection, ...others] = (editor && readSelections(editor, tables)) ?? [];
        copied = undefined;
        if (!selection?.isSpanning || others.length > 0) return false;
        const { from, to } = selection;
        const text = editor!.document.getText();
        const table = findCell(tables, from)?.table;
        if (!table) return false;
        // A selection of the last rows can end at the start of the line below the table.
        const { top, bottom } = findEdges(text, table);
        const isToEnd = from > top && to > bottom && text.slice(bottom, to).trim() === '';
        if (!isToEnd && findCell(tables, to)?.table !== table) return false;
        const cells = table.rows.flatMap((row, i) => row.cells.flatMap((cell, column) => {
            const part = { from: Math.max(from, cell.from), to: Math.min(to, cell.to) };
            return from > cell.room.to || to < cell.room.from ? [] : [{ row: i, column, text: text.slice(part.from, Math.max(part.from, part.to)), isWhole: from <= cell.from && to >= cell.to }];
        }));
        const [first, last] = [cells[0], cells.at(-1)!];
        const isRows = first.isWhole && first.column === 0 && last.isWhole && last.column === table.rows[last.row].cells.length - 1;
        const span = isRows ? { from: Math.min(from, table.rows[first.row].from), to: Math.max(to, table.rows[last.row].to) } : { from, to };
        copied = { text: text.slice(span.from, span.to), cells, isRows };
        return span.from < from || span.to > to;
    };

    const cut = async () => {
        await arrival;
        const editor = vscode.window.activeTextEditor;
        const selections = editor && readSelections(editor, findDrawnTables(editor));
        // A selection in one cell has no pipe in it, so VS Code can cut it. For a cursor that selects nothing it cuts the whole line, which takes a row out of the table, but the table is none without its header.
        if (selections?.some(({ from, to, activePlace }) => from === to && activePlace?.row === 0)) return;
        if (!editor || !selections?.some(({ isSpanning }) => isSpanning)) return vscode.commands.executeCommand('editor.action.clipboardCutAction');
        const isDone = readCopied();
        await vscode.env.clipboard.writeText(isDone ? copied!.text : editor.selections.map((selection) => editor.document.getText(selection)).join(editor.document.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n'));
        await perform((text, held, tables) => {
            const table = copied?.isRows ? findCell(tables, held[0].from)?.table : undefined;
            const rows = { from: copied?.cells[0].row ?? 0, to: copied?.cells.at(-1)!.row ?? 0 };
            // Only the text of the header goes, unless the whole table does.
            if (!table || (rows.from === 0 && rows.to < table.rows.length - 1)) return { ...planText(text, held, tables, () => ''), isOwnStep: true };
            // The cursor goes to the row below, where a paste brings the rows back to their place.
            const plan = planRemoval(text, table, rows);
            const below = table.rows[rows.to + 1]?.cells[0]?.from;
            const active = below === undefined ? plan.selections[0].active : below - (plan.edits[0].to - plan.edits[0].from);
            copied!.cutAt = { text: applyEdits(text, plan.edits), active, isBelow: below === undefined };
            return { ...plan, selections: [{ anchor: active, active }], isOwnStep: true };
        });
    };

    const paste = async () => {
        await arrival;
        const pasted = contexts.get('inMarkdownTable') ? await vscode.env.clipboard.readText() : '';
        const isDone = pasted !== '' && pasted.length <= 512_000 && await perform((text, selections, tables) => {
            // VS Code pastes what fits in a cell as it is, and it knows how to paste a picture or a link.
            const isPlain = !selections.some(({ isSpanning }) => isSpanning) && !/[\n|\t]/.test(pasted);
            return isPlain ? undefined : { ...planPaste(text, selections, tables, pasted), isOwnStep: true };
        });
        if (!isDone) await vscode.commands.executeCommand('editor.action.clipboardPasteAction');
    };

    // What comes from a table goes into the cells, and anything else into one cell. A line break or a pipe would break the row apart there.
    const planPaste = (text: string, selections: CellSelection[], tables: Table[], pasted: string): Plan => {
        const plan = selections.length === 1 && selections[0].activePlace ? (copied?.text === pasted && !copied.isRows ? undefined : planRows(text, selections[0], pasted)) ?? planCells(text, tables, selections[0], pasted) : undefined;
        if (plan) return plan;
        // As many lines as there are cursors go one to each.
        const lines = pasted.replace(/\r?\n$/, '').split(/\r?\n/);
        const order = [...selections].sort((a, b) => a.from - b.from);
        return planText(text, selections, tables, (selection) => (lines.length === selections.length ? lines[order.indexOf(selection)] : pasted.replace(/\r?\n/g, findLineEnd(text))));
    };

    // Lines that start with a pipe are rows, as VS Code cuts or copies one for a cursor that selects nothing. They go in above the row of the cursor, and below the header. A row without text makes way for them.
    const planRows = (text: string, { from, to, active, activePlace }: CellSelection, pasted: string): Plan | undefined => {
        if (from !== to || !activePlace) return undefined;
        const { table, row } = activePlace;
        const lines = readRows(table, pasted);
        if (!lines) return undefined;
        const { from: start, to: end } = table.rows[row];
        const cutAt = copied?.text === pasted && copied.cutAt?.active === active && copied.cutAt.text === text ? copied.cutAt : undefined;
        const isEmpty = !cutAt && hasNoText(table.rows[row]);
        // Rows that were copied fill as many empty ones, so a header that was cut can come back.
        if (isEmpty && copied?.text === pasted && row + lines.length <= table.rows.length && table.rows.slice(row, row + lines.length).every(hasNoText)) return undefined;
        const missing = Math.max(...lines.map((line) => splitRow(line).length)) - table.alignments.length;
        const added = missing > 0 ? widenHeader(text, table, Array.from({ length: missing }, () => '')) : [];
        const lineStart = findLineStart(text, start);
        const prefix = readPrefix(text.slice(lineStart, start + 1));
        const rows = lines.map((line) => `${prefix}${text[start] === '|' && !line.startsWith('|') ? '| ' : ''}${line}`).join(findLineEnd(text));
        if (row === 0 || cutAt?.isBelow) return { edits: [...added, { from: end, to: end, text: `${findLineEnd(text)}${rows}` }], selections: [{ anchor: active, active }] };
        const shifted = added.reduce((sum, edit) => sum + edit.text.length, isEmpty ? lineStart + rows.length : active + rows.length + findLineEnd(text).length);
        return { edits: [...added, { from: lineStart, to: isEmpty ? end : lineStart, text: isEmpty ? rows : `${rows}${findLineEnd(text)}` }], selections: [{ anchor: shifted, active: shifted }] };
    };

    // The lines of a pasted text that are rows of a table.
    const readRows = ({ alignments, rows }: Table, pasted: string): string[] | undefined => {
        // The first row of a table in a list comes with the bullet or the number of its item.
        const lines = pasted.trimEnd().split(/\r?\n/).map((line) => line.replace(/^([ \t>]*)([-*+]|\d+[.)])\s+(?=\|)/, '$1'));
        // A text with pipes of its own can look like a row, and so can a line that does not start with a pipe, such as a shell command. Such a line is one only in a table whose own rows have no pipe at the start, and has as many cells as the table.
        const isBare = !hasOuterPipe(rows[0].lines[0]);
        const isMeant = (line: string) => {
            const isPiped = hasOuterPipe(line);
            return line.includes('|') && (splitRow(line).length === alignments.length ? isPiped || (isBare && pasted.endsWith('\n') && !line.includes('\t')) : isPiped && /[^\s>|]/.test(line) && (pasted.endsWith('\n') || lines.length > 1));
        };
        if (copied?.text !== pasted && !lines.every(isMeant)) return undefined;
        // The line of dashes of a whole table stays out.
        return lines.filter((line, i) => i !== 1 || !isDashes(line)).map((line) => line.slice(readPrefix(line).length).trimEnd());
    };

    // Cells that were copied from a table or from a spreadsheet go into the cells from the one with the cursor on, and the table gets the rows and the columns that are missing. What was only a part of a cell goes in next to the text that is there.
    const planCells = (text: string, tables: Table[], selection: CellSelection, pasted: string): Plan | undefined => {
        const isCopied = copied?.text === pasted;
        const { table, row, column } = findCell(tables, selection.from) ?? selection.activePlace!;
        // Rows take the place of several selected cells.
        const pastedRows = selection.isSpanning && !isCopied ? readRows(table, pasted)?.map(splitRow) : undefined;
        const cells = isCopied ? copied!.cells.filter((cell) => cell.isWhole || cell.text !== '') : (pastedRows ?? readSheet(pasted)?.map((line) => line.map((cell) => writeCellText(cell))))?.flatMap((line, i) => line.map((cell, at) => ({ row: i, column: at, text: cell, isWhole: true })));
        if (!cells || cells.length === 0) return undefined;
        const { alignments, rows } = table;
        const left = Math.min(...cells.map((cell) => cell.column));
        // The cells of a whole row, or of several rows that were not copied as a block, stay in their columns.
        const isShifted = (!isCopied && !pastedRows) || (cells.every((cell) => cell.row === cells[0].row) && cells.length < alignments.length);
        const shift = isShifted ? column - left : 0;
        const wanted = cells.map((cell) => ({ ...cell, row: cell.row - cells[0].row + row, column: cell.column + shift }));
        const last = wanted.at(-1)!;
        const width = Math.max(alignments.length, ...wanted.map((cell) => cell.column + 1));
        const readText = (i: number, at: number) => wanted.find((cell) => cell.row === i && cell.column === at)?.text ?? '';
        const { from, to } = selection;
        let cursor = 0;
        const edits = rows.flatMap((source, i) => {
            const { cells: old } = source;
            // An empty cell without a pipe on its outside would be none.
            const write = (span: Span, written: string) => [replaceCellSpan(text, source, span, written)];
            const inCells = old.flatMap((cell, at): Edit[] => {
                const found = wanted.find((other) => other.row === i && other.column === at);
                const covered = { from: Math.max(from, cell.from), to: Math.max(from, Math.min(to, cell.to)) };
                const isCovered = isTouching({ from, to }, cell.room);
                if (!found) return isCovered && from < to ? write(covered, '') : [];
                const span = found.isWhole ? { from: cell.from, to: cell.to } : isCovered ? covered : { from: cell.from, to: cell.from };
                if (found === last) cursor = span.from - cell.from + found.text.length;
                return write(span, found.text);
            });
            const needed = Math.max(width > alignments.length ? width : 0, ...wanted.map((cell) => (cell.row === i ? cell.column + 1 : 0)));
            if (needed <= old.length) return inCells;
            if (i === last.row && last.column >= old.length) cursor = last.text.length;
            const missing = Array.from({ length: needed - old.length }, (_value, k) => readText(i, old.length + k));
            return [...inCells, ...(i === 0 ? widenHeader(text, table, missing) : [addCells(text, source, missing)])];
        });
        const end = table.to;
        const lineAbove = text.slice(findLineStart(text, end), end);
        const added = Array.from({ length: Math.max(0, last.row - rows.length + 1) }, (_value, i) => `${findLineEnd(text)}${readPrefix(lineAbove)}| ${Array.from({ length: width }, (_cell, at) => readText(rows.length + i, at)).join(' | ')} |`).join('');
        if (last.row >= rows.length) cursor = last.text.length;
        const all = [...edits, ...(added ? [{ from: end, to: end, text: added }] : [])];
        const result = applyEdits(text, all);
        const cell = listTables(collectMarkup(result)).find((other) => other.rows[0].from === rows[0].from)?.rows[last.row]?.cells[last.column];
        const active = cell ? Math.min(cell.from + cursor, cell.to) : selection.from;
        return { edits: all, selections: [{ anchor: active, active }] };
    };

    // Cursor Undo goes back through the places where the cursor was. From one between the cells, the cursor went on into a cell, and it would do so again, so that place is passed over.
    const undoCursor = async () => {
        await arrival;
        const editor = vscode.window.activeTextEditor;
        isGoingBack = true;
        try {
            for (let step = 0; editor && step < 20; step++) {
                const { selections } = editor;
                await vscode.commands.executeCommand('cursorUndo');
                if (editor.selections === selections || !snapSelections(editor)) break;
            }
        } finally {
            isGoingBack = false;
            if (!isDisposed) refresh();
        }
    };

    // Shows the table that the cursor is in as it is written, pipes and dashes included, until the cursor leaves it. That is the way to add or take away a column, or to change which way one is aligned.
    const editAsSource = () => {
        const editor = vscode.window.activeTextEditor;
        if (!editor || editor.document.languageId !== 'markdown') return;
        const { document } = editor;
        const table = findTableAtLine(document, listTables(parseDocument(document)), editor.selection.active.line);
        const lines = table && findLines(document, table);
        const shown = sourceLines.get(document);
        if (shown && !shown.isTakenBack) sourceLines.delete(document);
        else if (lines) sourceLines.set(document, lines);
        redraw();
        refresh();
    };

    const moveSourceLines = ({ document, contentChanges, reason }: vscode.TextDocumentChangeEvent) => {
        const lines = sourceLines.get(document);
        if (!lines) return;
        // Every change says where it was in the text before all of them.
        let [from, to] = [lines.from, lines.to];
        for (const { range, text } of contentChanges) {
            const added = text.split('\n').length - 1 - (range.end.line - range.start.line);
            if (range.end.line < lines.from) from += added;
            if (range.start.line <= lines.to) to += added;
        }
        sourceLines.set(document, { ...lines, from, to });
        const isAdded = contentChanges.some(({ text }) => text !== '');
        if (lines.isTakenBack && isAdded) {
            // Only Redo brings back what Undo took, and only Undo what a key took.
            if (reason === (lines.isUndone ? vscode.TextDocumentChangeReason.Redo : vscode.TextDocumentChangeReason.Undo) && contentChanges.some(({ range, text }) => text.includes('|') && range.start.line >= lines.to)) sourceLines.set(document, { from, to, isTyped: true });
            else sourceLines.delete(document);
            redraw();
        } else if (lines.isTakenBack && contentChanges.some(({ range }) => range.start.line < lines.to)) sourceLines.delete(document);
        if (!lines.isTyped || lines.isTakenBack || isAdded) return;
        // A row typed by hand that is deleted or undone again leaves a blank line below the table, and nothing to show as it is written until Undo or Redo brings it back.
        const below = contentChanges.map(({ range }) => range.start.line).filter((line) => from < line && line <= lines.to && /^[\s>]*$/.test(document.lineAt(Math.min(line, document.lineCount - 1)).text));
        const line = below.length === 0 ? undefined : listTables(parseDocument(document)).map((table) => findLines(document, table).to + 1).find((end) => below.includes(end));
        if (line === undefined) return;
        sourceLines.set(document, { from, to: line, isTyped: true, isTakenBack: true, isUndone: reason === vscode.TextDocumentChangeReason.Undo });
        redraw();
    };

    // A table that the user types by hand is one as soon as its line of dashes is valid, with the cursor still in that line. A row typed below a table starts with a pipe alone. Drawn at once, such a table would take the cursor away from where the user types, so it shows as it is written until the cursor leaves it.
    const keepTypedSource = ({ document, contentChanges, reason }: vscode.TextDocumentChangeEvent) => {
        const editor = vscode.window.activeTextEditor;
        if (!editor || editor.document !== document || reason !== undefined || contentChanges.length !== 1) return;
        const [{ range, rangeOffset, text }] = contentChanges;
        // The selection is still the one from before the edit, and an edit by anyone else is rarely on its line. A key puts in a character, or a pair of brackets.
        if (text.length > 2 || text.includes('\n') || !range.isSingleLine || range.start.line !== editor.selection.active.line) return;
        const tables = findDrawnTables(editor);
        const table = findTableAtLine(document, tables, range.start.line);
        const isNewRow = text === '|' && /^[\s>]*\|$/.test(document.lineAt(range.start.line).text);
        if (!table || (!isNewRow && findCell([table], rangeOffset + text.length) && listTables(parseDocument(document)).length <= tableCount)) return;
        sourceLines.set(document, { ...findLines(document, table), isTyped: true });
    };

    // A cursor on a table but not in a cell would be on a pipe or in the line of dashes, which the drawn table has no place for. It goes to a cell.
    const snapSelections = (editor: vscode.TextEditor, kind?: vscode.TextEditorSelectionChangeKind): Selection[] | undefined => {
        const tables = findDrawnTables(editor);
        if (tables.length === 0) return undefined;
        const { document } = editor;
        const text = document.getText();
        const spans = tables.map((table) => ({ table, lines: findLines(document, table), ...findEdges(text, table) }));
        const isClick = kind === vscode.TextEditorSelectionChangeKind.Mouse;
        const again = redone?.document === document && redone.version === document.version && reached?.document === document ? touchLru(reached.selections, text) : undefined;
        if (again) {
            redone = undefined;
            return again;
        }
        const previous = lastActives?.editor === editor && lastActives.version === document.version && lastActives.offsets.length === editor.selections.length ? lastActives.offsets : undefined;
        const findTable = ({ line }: vscode.Position) => spans.find(({ lines }) => lines.from <= line && line <= lines.to)?.table;
        const snap = (position: vscode.Position, direction: -1 | 0 | 1) => {
            const [offset, table] = [document.offsetAt(position), findTable(position)];
            const place = table && findCell([table], offset);
            // The mouse can put a cursor or the end of a selection behind the space next to a pipe, which is drawn nowhere, and so can a key that comes from outside of the cell.
            if (place && (isClick || ((kind === vscode.TextEditorSelectionChangeKind.Keyboard || editor.selections.every(({ isEmpty }) => isEmpty)) && previous?.every((from) => findCell([table], from)?.cell !== place.cell)))) return Math.min(offset, findPadding(place.cell));
            return !table || place ? offset : snapCursor(table, offset, direction);
        };
        const snapped = editor.selections.map((selection, i) => {
            const { active } = selection;
            const cameFrom = previous && document.positionAt(previous[i]);
            // The end of a selection comes into a table from the line next to it. From further away it is Select All, or a selection up to the start or the end of the file.
            const isStep = cameFrom && (selection.isEmpty ? cameFrom.line !== active.line : Math.abs(cameFrom.line - active.line) === 1 && !findTable(cameFrom));
            const entered = isStep && kind === vscode.TextEditorSelectionChangeKind.Keyboard ? findEnteredPlace(document, tables, previous![i], active) : undefined;
            const isHeld = isClick && pressed?.document === document && pressed.version === document.version && pressed.anchor === document.offsetAt(selection.anchor);
            if (selection.isEmpty) {
                // While the button is down after a third click or on the number of a line, VS Code takes every move of the mouse as a drag from where the selection starts. One that stays in the line would select nothing.
                if (isHeld && findTable(active) && Date.now() - pressed!.time < 500) {
                    pressed = { ...pressed!, time: Date.now(), anchor: pressed!.selected.anchor };
                    return pressed.selected;
                }
                if (isClick) drag = undefined;
                if (isClick && !isHeld) pressed = undefined;
                if (entered !== undefined) return { anchor: entered, active: entered };
                // A cursor that a key was moving along its line goes on to the next cell that way.
                const offset = snap(active, !isClick && cameFrom?.line === active.line ? Math.sign(active.character - cameFrom.character) as -1 | 0 | 1 : 0);
                return { anchor: offset, active: offset };
            }
            const anchorNow = document.offsetAt(selection.anchor);
            let activeNow = entered ?? document.offsetAt(active);
            // A drag over the numbers of lines goes on from the cell that the first line was snapped to. It ends at the start of a line of the editor, or at the end of the file. In a long row that can be in the middle of the text, at a place where the row breaks in a window of 40 columns or more. The drag takes in the whole row then.
            let lines = isHeld && (active.character === 0 || active.isEqual(document.lineAt(document.lineCount - 1).range.end)) ? pressed!.lines : undefined;
            if (isHeld && !lines && pressed!.lines && (activeNow < pressed!.lines.from || activeNow > pressed!.lines.to) && findTable(active) && canBreakAt(editor, active)) {
                const { range, rangeIncludingLineBreak } = document.lineAt(active.line);
                lines = pressed!.lines;
                activeNow = document.offsetAt(activeNow < lines.from ? range.start : rangeIncludingLineBreak.end);
            }
            if (isClick) {
                const exit = isHeld || !previous || lastActives!.anchors[i] !== anchorNow ? undefined : findSideExit(editor, tables, anchorNow, previous[i], active);
                activeNow = exit?.offset ?? activeNow;
                drag = { from: previous?.[i], to: activeNow, exit };
            }
            const anchor = !lines ? anchorNow : activeNow <= lines.from ? lines.to : lines.from;
            const isReversed = anchor > activeNow;
            const [first, last] = [Math.min(anchor, activeNow), Math.max(anchor, activeNow)];
            const [start, end] = [document.positionAt(first), document.positionAt(last)];
            const isToLineStart = end.character === 0 && end.line > start.line;
            const isWholeLine = start.character === 0 && (isToLineStart || end.isEqual(document.lineAt(end.line).range.end));
            const press = (selected: Selection, pressedLines?: Span): Selection => {
                pressed = { document, version: document.version, time: Date.now(), anchor: selected.anchor, selected: lines ? pressed!.selected : selected, lines: pressedLines };
                return selected;
            };
            // A third click selects the whole line, pipes included, as a click on the number of the line does. In a table it selects the text of the cell that the click was in.
            const clicked = isClick && isWholeLine && cameFrom?.line === start.line && end.line <= start.line + 1 && Date.now() - wordTime < 600 ? findCell(tables, previous![i])?.cell : undefined;
            if (clicked) return press({ anchor: clicked.from, active: clicked.to });
            // Quick clicks on a button end up in the new cell, where the fourth one would select the whole file. VS Code reports that as if a key did it.
            if (first === 0 && last === text.length && pressed?.document === document && pressed.version === document.version && Date.now() - pressed.time < 500 && Date.now() - madeTime < 5000) return press(pressed.selected);
            if (isClick && !isWholeLine) wordTime = Date.now();
            // A drag over text starts where the mouse was before. One that takes in whole lines is still none over the numbers of lines.
            const isPress = isClick && isWholeLine && !(previous && lastActives!.isByMouse && lastActives!.anchors[i] === anchorNow);
            // A whole table keeps its outer pipes, so that it can be copied and deleted.
            const isWhole = (position: vscode.Position) => spans.some(({ table, top, bottom }) => table === findTable(position) && first <= top && last >= bottom);
            // A selection that ends at the start of a line ends after the line above. At the first line of a table it has nothing of the table in it. Below the last row a key has to get out of the table, but the mouse means the row.
            const tableAbove = isToLineStart ? findTable(end.translate(-1)) : undefined;
            const isInTable = tableAbove !== undefined && (findTable(end) === tableAbove || (isClick && findTable(start) === tableAbove && !isWhole(start)));
            const from = isWhole(start) ? first : snap(start, 1);
            const to = isWhole(end) || (isToLineStart && !isInTable) ? last : snap(isInTable ? document.lineAt(end.line - 1).range.end : end, -1);
            // Between two cells there is nothing to select, but a search can find a pipe there, and goes on from what is selected.
            if (from > to && kind !== vscode.TextEditorSelectionChangeKind.Keyboard && !isClick) return { anchor, active: activeNow };
            if (from > to) return isReversed ? { anchor: from, active: from } : { anchor: to, active: to };
            const snapped = isReversed ? { anchor: to, active: from } : { anchor: from, active: to };
            if (lines || isPress) return press(snapped, lines ?? { from: first, to: last });
            if (isClick) pressed = undefined;
            return snapped;
        });
        return snapped.some(({ anchor, active }, i) => anchor !== document.offsetAt(editor.selections[i].anchor) || active !== document.offsetAt(editor.selections[i].active)) ? snapped : undefined;
    };

    // Where the end of a selection goes when the mouse drags it out at the left or the right edge of the window. VS Code puts it at the start or the end of its own line next to the mouse then, which can be in the middle of the source of a row, or belong to the row above or below the drawn one. In the table it goes to that end of the row, so a drag that goes too far selects what is up to the edge.
    const findSideExit = (editor: vscode.TextEditor, tables: Table[], anchor: number, previous: number, active: vscode.Position): SideExit | undefined => {
        const { document } = editor;
        const [place, anchored] = [findCell(tables, previous), findCell(tables, anchor)];
        const offset = document.offsetAt(active);
        if (!place || !anchored || offset < place.table.from || offset > place.table.to) return undefined;
        const { rows } = place.table;
        const now = findCell([place.table], offset);
        const [isAtStart, isAtEnd] = [!now && active.character === 0, !now && active.isEqual(document.lineAt(active.line).range.end)];
        const { from, exit } = drag?.to === previous ? drag : {};
        const isGoingLeft = from === undefined || findCell([place.table], from)?.row !== place.row ? undefined : previous < from;
        // In the middle of the source, VS Code puts it where one of its lines starts, which is behind a space. A mouse that goes to the left over the cells comes to the end of a text instead, and one that goes to the right can come to such a place in the next column, or in its own one before it is at the end of a line of text.
        const isInNextCell = now?.row === place.row && now.column === place.column + 1;
        const isJump = now !== undefined && isGoingLeft !== undefined && (now.column !== place.column ? isGoingLeft || !isInNextCell : !isGoingLeft && offset < previous && /^(\s|$)/.test(document.getText().slice(previous, previous + 1)));
        if (!isAtStart && !isAtEnd && !((exit || isJump) && canBreakAt(editor, active))) return undefined;
        const isLeft = isAtStart || (!isAtEnd && (exit?.isLeft ?? isGoingLeft!));
        const row = rows.filter((candidate) => document.positionAt(candidate.from).line <= active.line).length - 1;
        // A drag along one row leaves the window next to that row, whatever line VS Code has there. From then on the rows count from it.
        const shift = exit?.shift ?? (anchored.row === place.row ? place.row - row : 0);
        const { cells } = rows[Math.min(Math.max(row + shift, 0), rows.length - 1)];
        return cells.length === 0 ? undefined : { offset: isLeft ? cells[0].from : cells.at(-1)!.to, isLeft, shift };
    };

    // VS Code counts the columns of the source when it moves a cursor to another line, and the drawn cells are elsewhere. So a cursor that comes into a table goes to the cell that is drawn below or above it, and Page Up and Page Down keep the column.
    const findEnteredPlace = (document: vscode.TextDocument, tables: Table[], previous: number, active: vscode.Position): number | undefined => {
        const text = document.getText();
        const table = findTableAtLine(document, tables, active.line);
        const row = table?.rows.findIndex(({ to }) => document.offsetAt(active) <= to) ?? -1;
        if (!table || row < 0) return undefined;
        const place = findCell([table], previous);
        if (place) return findGoal(text, table, row, readGoal(text, place, previous));
        const isFromBelow = document.positionAt(previous).line > active.line;
        const isAtEnd = active.character === document.lineAt(active.line).text.length;
        // A step to the left from the start of a line also comes from below, to the end of the last row. A cursor that goes up gets there only from a column further right.
        if (isFromBelow && isAtEnd && document.positionAt(previous).character === 0 && lastColumn < active.character) return undefined;
        // From below, the cursor comes to the last of the lines that a long row wraps to, so it counts from the start of that one. The end of a short row keeps it to the left.
        const x = !isFromBelow ? active.character : isAtEnd ? lastColumn : Math.min(active.character, lastColumn);
        const goal = findColumnGoal(text, table, x);
        const entered = findGoal(text, table, row, goal);
        if (entered !== undefined) goals = { actives: [entered], values: [goal] };
        return entered;
    };

    // VS Code changes a table like any other text when a key or a menu has no command of its own here: when the user types over several cells, drops text, picks Paste from a menu, or deletes the line break next to a table. What it did is done again in a way that leaves the tables whole.
    const repairTables = (event: vscode.TextDocumentChangeEvent, before = settled) => {
        const { document, contentChanges, reason } = event;
        const editor = vscode.window.activeTextEditor;
        if (!editor || editor.document !== document || before?.document !== document || document.version !== before.version + 1 || reason !== undefined || (before.tables.length === 0 && !contentChanges.some(({ text: written }) => written.includes('|') && written.includes('\n')))) return;
        const { text, tables } = before;
        const changes = contentChanges.map(({ rangeOffset: from, rangeLength, text: written }) => ({ from, to: from + rangeLength, text: written })).sort((a, b) => a.from - b.from);
        // Another extension can change the file anywhere. What the user does is at a cursor.
        const isAtCursor = (span: Span) => before.selections.some((selection) => isTouching(span, selection));
        const isDropped = changes.length === 2 && changes.filter((change) => change.text === '').length === 1 && changes.some(({ from, to, text: written }) => written === '' && before.selections.some((selection) => from < to && selection.from === from && selection.to === to));
        if (!isDropped && !changes.every(isAtCursor)) return;
        // In a table without outer pipes, all cells of a row are also the whole line. A text in their place goes into the cells.
        const isLines = changes.every((part) => isWholeLines(text, part) && (part.from === part.to || part.text === '' || part.text.includes('\n') || !findCell(tables, part.from) || !findCell(tables, part.to)));
        const [change] = changes;
        const [place, lastPlace] = [findCell(tables, change.from), findCell(tables, change.to)];
        // A suggestion can complete the row and write others below it. Any other text with a line break or a pipe in it was pasted.
        const isLoose = (part: Edit) => {
            const start = findCell(tables, part.from);
            if (!start || start.cell !== findCell(tables, part.to)?.cell || isDropped || part.text.length < 2) return false;
            if (!/[\n|]/.test(part.text)) return !part.text.includes('\t');
            const [first, ...others] = part.text.split(/\r?\n/);
            const rest = /^[^\r\n]*/.exec(text.slice(part.to))![0];
            const isPiped = hasOuterPipe(start.table.rows[0].lines[0]);
            return /^\s*\|?\s*$/.test(rest) && start.column + splitRow(`|${first}${others.length > 0 ? '' : rest}`).length <= start.table.alignments.length && others.every((line) => (isPiped ? hasOuterPipe(line) : line.includes('|')));
        };
        const isPasted = changes.length === 1 && change.text.length > 1 && /[\t\n|]/.test(change.text) && (!isLines || (place && lastPlace && change.text.includes('\t'))) && (place ?? lastPlace) !== undefined && !isLoose(change);
        const fits = changes.map((part) => (
            isLines ? { edits: [part], cursor: part.text.length }
                : isLoose(part) ? { edits: [guardPipe(text, part)], cursor: part.text.length }
                    : fitEdit(text, tables, part)
        ));
        const plan = isPasted
            ? planPaste(text, [{ ...change, anchor: change.from, active: change.to, anchorPlace: place, activePlace: lastPlace, isSpanning: place?.cell !== lastPlace?.cell }], tables, change.text)
            : planChanges(changes, (part) => fits[changes.indexOf(part)]);
        // Lines that move or are copied stay selected, and so does what was dropped. A block of lines has one cursor however many edits move it.
        const isBeside = isLines && before.selections.every((selection) => selection.from < selection.to && changes.every(({ from, to }) => to <= selection.from || from >= selection.to));
        const shift = (offset: number) => changes.reduce((sum, { from, to, text: written }) => (to <= offset ? sum + written.length - (to - from) : sum), 0);
        const selections = isBeside ? before.selections.map(({ from, to }) => ({ anchor: from + shift(from), active: to + shift(from) })) : isDropped ? plan.selections.flatMap(({ active }, i) => (changes[i].text === '' ? [] : [{ anchor: active - fits[i].cursor, active }])) : plan.selections.slice(0, before.selections.length);
        const committed = commitTableEdits(text, tables, plan.edits, selections);
        if (!committed.hasSeparated && committed.text === document.getText()) return;
        if (halves?.document !== document) halves = { document, texts: [] };
        halves.texts = [...halves.texts.slice(-20), document.getText()];
        void aimAt(editor, text, tables, { edits: plan.edits, selections }, committed).catch(reportError);
        // VS Code tells of a change before it tells where the cursor went.
        moveLandings(event);
    };

    const updateContext = () => {
        if (isDisposed) return;
        const editor = vscode.window.activeTextEditor;
        const tables = editor ? findDrawnTables(editor) : [];
        const selections = editor && readSelections(editor, tables);
        const text = editor?.document.getText() ?? '';
        settled = editor && { document: editor.document, version: editor.document.version, text, tables, selections: editor.selections.map(({ start, end }) => ({ from: editor.document.offsetAt(start), to: editor.document.offsetAt(end) })) };
        const lines = editor?.selections.length === 1 ? findWholeLines(editor.selection) : undefined;
        const isNextToTable = lines && tables.some((table) => {
            const { from, to } = findLines(editor!.document, table);
            return (lines.from > to && lines.from <= to + 2) || (lines.to < from && lines.to >= from - 2) || (lines.from <= from && lines.to >= to);
        });
        for (const [name, isOn] of Object.entries({ inMarkdownTable: Boolean(selections), nextToMarkdownTable: Boolean(isNextToTable) })) {
            if ((contexts.get(name) ?? false) === isOn) continue;
            contexts.set(name, isOn);
            void Promise.resolve(vscode.commands.executeCommand('setContext', `ideCustomizations.${name}`, isOn)).catch(() => undefined);
        }
    };

    // What VS Code has told can be older than the cursors on the screen. Its answer to a command comes after all that it told before.
    const catchUp = () => vscode.commands.executeCommand('setContext', 'ideCustomizations.inMarkdownTable', Boolean(contexts.get('inMarkdownTable')));

    const refreshAfter = (delay: number) => {
        clearTimeout(settleTimer);
        settleTimer = setTimeout(() => {
            void (async () => {
                if (isDisposed) return;
                await catchUp();
                if (isDisposed) return;
                refresh();
            })().catch(reportError);
        }, delay);
    };

    // VS Code shows a file with the cursor at its start, and then puts it where it was or where a search result is.
    const startOver = () => {
        updateContext();
        refreshAfter(100);
    };

    const refresh = (kind?: vscode.TextEditorSelectionChangeKind) => {
        if (isDisposed || target || isGoingBack) return;
        const editor = vscode.window.activeTextEditor;
        const line = editor?.selection.active.line;
        // The line below the table belongs to it while the user types a new row there, but not the next one.
        const end = (editor && findSourceTables(editor).map((table) => findLines(editor.document, table).to + 1).at(-1)) ?? -1;
        // The user can look at another file and come back.
        const lines = editor && sourceLines.get(editor.document);
        if (lines && (line! < lines.from || line! > (lines.isTakenBack ? lines.to : Math.min(lines.to, end)))) {
            sourceLines.delete(editor.document);
            redraw();
        }
        const snapped = editor && snapSelections(editor, kind);
        if (snapped) {
            editor.selections = snapped.map(({ anchor, active }) => new vscode.Selection(editor.document.positionAt(anchor), editor.document.positionAt(active)));
            // A click on a row that is partly scrolled out of view can land between the cells, because the lines out of view take no clicks. With the whole row in view, the next click lands where it should.
            if (kind === vscode.TextEditorSelectionChangeKind.Mouse && snapped.length === 1 && snapped[0].anchor === snapped[0].active) revealCursor(editor);
        }
        updateContext();
        if (editor && kind === vscode.TextEditorSelectionChangeKind.Keyboard && contexts.get('inMarkdownTable')) void revealInDrawing(editor).catch(reportError);
        tableCount = editor?.document.languageId === 'markdown' ? listTables(parseDocument(editor.document)).length : 0;
        if (goals && editor?.selections.map(({ active }) => editor.document.offsetAt(active)).join() !== goals.actives.join()) goals = undefined;
        const { active } = editor?.selection ?? {};
        // A short line on the way does not change the column that a cursor goes up or down in.
        if (active && !(kind === vscode.TextEditorSelectionChangeKind.Keyboard && active.line !== lastLine && active.character <= lastColumn)) lastColumn = active.character;
        lastLine = active?.line;
        lastActives = editor && { editor, version: editor.document.version, offsets: editor.selections.map(({ active }) => editor.document.offsetAt(active)), anchors: editor.selections.map(({ anchor }) => editor.document.offsetAt(anchor)), isByMouse: kind === vscode.TextEditorSelectionChangeKind.Mouse };
    };

    const commands = { move: moveCursor, goToCell, addCursor, addRow, insertTable, changeRows, insert: insertText, delete: deleteText, copy, cut, paste, undoCursor, editAsSource };
    const listeners = [
        ...Object.entries(commands).map(([name, run]) => vscode.commands.registerCommand(`ideCustomizations.markdownTable.${name}`, run)),
        vscode.window.onDidChangeTextEditorSelection(({ textEditor, kind }) => {
            void (async () => {
                if (isDisposed || textEditor !== vscode.window.activeTextEditor) return;
                const count = ++selectionCount;
                if (kind === vscode.TextEditorSelectionChangeKind.Keyboard) made = undefined;
                if (kind === vscode.TextEditorSelectionChangeKind.Mouse && !target && followButtonClick(textEditor)) return;
                // A snippet puts the cursor behind it and then into its first gap. An answer to the first move would undo the second.
                if (kind === undefined) await catchUp();
                if (isDisposed) return;
                if (count === selectionCount) refresh(kind);
            })().catch(reportError);
        }),
        vscode.window.onDidChangeActiveTextEditor(() => startOver()),
        // The language of a file that is open can change.
        vscode.workspace.onDidOpenTextDocument(({ languageId }) => languageId === 'markdown' && startOver()),
        vscode.workspace.onDidChangeTextDocument((event) => {
            if (isDisposed) return;
            const { document, contentChanges, reason } = event;
            if (document.languageId !== 'markdown') return;
            if (reason === vscode.TextDocumentChangeReason.Redo) redone = { document, version: document.version };
            moveSourceLines(event);
            // A save tells of a change too, but of none in the text.
            const isText = contentChanges.length > 0;
            if (isText && target) followTyping(event);
            else if (isText) {
                keepTypedSource(event);
                if (document.isDirty) repairTables(event);
            } else if (unsure?.event.document === document && document.isDirty && !target) repairTables(unsure.event, unsure.before);
            unsure = isText && !target && !document.isDirty ? { event, before: settled } : undefined;
            if (!isText) return;
            if (reason !== undefined && halves?.document === document && halves.texts.includes(document.getText())) void Promise.resolve(vscode.commands.executeCommand(reason === vscode.TextDocumentChangeReason.Undo ? 'undo' : 'redo')).catch(() => undefined);
            const editor = vscode.window.activeTextEditor;
            if (document !== editor?.document) return;
            // Undo and Redo move the cursor after the change, and then it can go to a cell from there. The second answer comes after both.
            if (reason !== undefined) {
                void Promise.resolve(catchUp()).then(() => (isDisposed ? undefined : catchUp())).then(() => {
                    if (!isDisposed && !target && contexts.get('inMarkdownTable')) return revealInDrawing(editor);
                    return undefined;
                }).catch(reportError);
            }
            // The cursor follows an edit in a moment of its own. An edit that moves no cursor can still change what is next to it, or take away the line above a table that the cursor was in.
            pendingContext ??= setImmediate(() => {
                pendingContext = undefined;
                void (async () => {
                    if (isDisposed) return;
                    if (!target) updateContext();
                    // VS Code does not tell of cursors that stay where they are.
                    const isRedone = () => redone?.document === document && redone.version === document.version;
                    if (!isRedone()) return;
                    await catchUp();
                    if (isDisposed) return;
                    if (isRedone()) refresh();
                })().catch(reportError);
            });
            if (contentChanges.some(({ range, text }) => !range.isSingleLine || text.includes('\n'))) refreshAfter(50);
        }),
    ];
    startOver();
    return {
        findSourceTables,
        refresh: startOver,
        dispose: () => {
            isDisposed = true;
            vscode.Disposable.from(...listeners).dispose();
            clearTimeout(settleTimer);
            settleTimer = undefined;
            clearTimeout(clicked?.timer);
            clearImmediate(pendingContext);
            pendingContext = undefined;
            target = undefined;
            arrival = undefined;
            sent = undefined;
            placed = [];
            landings = [];
            reached = undefined;
            lastActives = undefined;
            goals = undefined;
            pressed = undefined;
            drag = undefined;
            clicked = undefined;
            made = undefined;
            lastDelete = undefined;
            settled = undefined;
            unsure = undefined;
            halves = undefined;
            copied = undefined;
            redone = undefined;
            for (const name of contexts.keys()) void Promise.resolve(vscode.commands.executeCommand('setContext', `ideCustomizations.${name}`, false)).catch(() => undefined);
            contexts.clear();
        },
    };
}

// The button whose place an offset is.
function findButtonAt(text: string, tables: Table[], offset: number): { table: Table; isForRow: boolean } | undefined {
    for (const table of tables) {
        if (offset < table.from || offset > table.to) continue;
        const { forColumn, forRow } = findButtons(text, table);
        if (offset === forRow || forColumn.includes(offset)) return { table, isForRow: offset === forRow };
    }
    return undefined;
}

function hasNoText({ cells }: Table['rows'][number]): boolean {
    return cells.every(({ from, to }) => from === to);
}

// Puts cells behind the last one of a row. Text that the row has beyond the last column, which does not show, stays behind them.
function addCells(text: string, { cells: old }: Table['rows'][number], cells: string[]): Edit {
    const { to } = old.at(-1)!.room;
    const isClosed = text[to] === '|';
    return writeCells(isClosed ? to + 1 : to, isClosed, cells);
}

// Adds columns to a table. The header has the line of dashes below it.
function widenHeader(text: string, { rows: [header] }: Table, cells: string[]): Edit[] {
    const end = text.slice(0, header.to).trimEnd().length;
    return [addCells(text, header, cells), writeCells(end, text[end - 1] === '|', cells.map(() => '---'))];
}

function writeCells(offset: number, isClosed: boolean, cells: string[]): Edit {
    return { from: offset, to: offset, text: `${isClosed ? '' : ' |'}${cells.map((cell) => ` ${cell} |`).join('')}` };
}

// Folded lines are missing between the ranges in view.
export function findFolds({ visibleRanges }: vscode.TextEditor): Span[] {
    return visibleRanges.slice(1).map(({ start }, i) => ({ from: visibleRanges[i].end.line + 1, to: start.line - 1 }));
}

// The lines of a selection. One that ends at the start of a line has nothing of that line.
function findWholeLines({ start, end }: vscode.Selection): Span {
    return { from: start.line, to: end.character === 0 && end.line > start.line ? end.line - 1 : end.line };
}

function isBlankLine(document: vscode.TextDocument, line: number, isInQuote: boolean): boolean {
    return line >= 0 && line < document.lineCount && (isInQuote ? /^[\s>]*$/ : /^\s*$/).test(document.lineAt(line).text);
}

function isInView(editor: vscode.TextEditor, offset: number): boolean {
    const position = editor.document.positionAt(offset);
    return editor.visibleRanges.some((range) => range.contains(position));
}

// Whether a line of the editor can start at a place in the source, in a window of 40 columns or more.
function canBreakAt({ document, options }: vscode.TextEditor, { line, character }: vscode.Position): boolean {
    const findBreaks = createSourceBreaker(document.lineAt(line).text, Number(options.tabSize));
    for (let columns = 40; columns < MAX_COLUMNS; columns++) {
        if (findBreaks(columns).includes(character)) return true;
    }
    return false;
}

// The one edit that turns a text into another one.
function findDifference(text: string, wanted: string): Edit {
    let from = 0;
    while (from < Math.min(text.length, wanted.length) && text[from] === wanted[from]) from++;
    let rest = 0;
    while (rest < Math.min(text.length, wanted.length) - from && text[text.length - 1 - rest] === wanted[wanted.length - 1 - rest]) rest++;
    // An edit can start or end neither in the middle of an emoji nor in the middle of a Windows line end.
    if (/[\uD800-\uDBFF\r]/.test(text[from - 1])) from--;
    if (/[\uDC00-\uDFFF\n]/.test(text[text.length - rest]) && rest > 0) rest--;
    return { from, to: text.length - rest, text: wanted.slice(from, wanted.length - rest) };
}

// A plan that is made from the first stretch of the file to the last. For each one comes what to change, and where in the first changed text the cursor goes. Where nothing comes, the cursors stay as they are.
function planChanges<T extends Span & Partial<Selection>>(spans: T[], change: (span: T) => { edits: Edit[]; cursor: number } | undefined): Plan {
    const plan: Plan = { edits: [], selections: [] };
    let shift = 0;
    let end = 0;
    for (const [i, span] of [...spans.entries()].sort(([, a], [, b]) => a.from - b.from)) {
        const changed = change(span);
        if (!changed) {
            plan.selections[i] = { anchor: (span.anchor ?? span.from) + shift, active: (span.active ?? span.to) + shift };
            continue;
        }
        // Two cursors in one word can take out the same letters.
        const edits = changed.edits.map(({ from, to, text }) => ({ from: Math.max(from, end), to: Math.max(to, end), text }));
        const active = edits[0].from + shift + changed.cursor;
        plan.edits.push(...edits);
        plan.selections[i] = { anchor: active, active };
        shift += edits.reduce((sum, { from, to, text }) => sum + text.length - (to - from), 0);
        end = edits.at(-1)!.to;
    }
    return plan;
}

// Puts a text in place of every selection, with the cursor behind it or after its first letters.
function planText(text: string, selections: CellSelection[], tables: Table[], write: (selection: CellSelection) => string | undefined, cursor = Infinity): Plan {
    return planChanges(selections, (selection) => {
        const written = write(selection);
        if (written === undefined) return undefined;
        const fit = fitEdit(text, tables, { from: selection.from, to: selection.to, text: written });
        return { ...fit, cursor: Math.min(cursor, fit.cursor) };
    });
}

// Takes whole rows out of a table, and puts the cursor into the row above them: into the column it was in, or behind the last cell when it was in the first one.
function planRemoval(text: string, table: Table, rows: Span, column = 0): Plan {
    const [top, bottom] = [findLineStart(text, table.rows[rows.from].from), table.rows[rows.to].to];
    const below = text.indexOf('\n', bottom) + 1;
    // The last line of the file has no line break after it to take along, so the one in front of the rows goes.
    const edit = below > 0 ? { from: top, to: below, text: '' } : { from: text.slice(0, top).replace(/\r?\n$/, '').length, to: text.length, text: '' };
    const cells = table.rows.slice(0, rows.from).filter((row) => row.cells.length > 0).at(-1)?.cells ?? [];
    const above = ((column > 0 && cells[column]) || cells.at(-1))?.to ?? (rows.from > 0 ? table.rows[0].from : edit.from);
    return { edits: [edit], selections: [{ anchor: above, active: above }] };
}

// The row past the end of a table that a place in the line right above or below it counts as, when the table is further that way.
function findRowBeside(text: string, table: Table, offset: number, isForward: boolean): number | undefined {
    const { top, bottom } = findEdges(text, table);
    const [from, to] = isForward ? [offset, top] : [bottom, offset];
    return from < to && text.slice(from, to).split('\n').length === 2 ? (isForward ? -1 : table.rows.length) : undefined;
}
