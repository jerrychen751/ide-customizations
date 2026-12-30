import * as vscode from 'vscode';
import { computeEffectiveMaxHeight, computeImageMaxWidth, type ImageSettings, type ImageSize, type LocatedImage, readImageSettings } from './images.ts';
import { type ImageHint, ITEM_PREFIX, type Markup } from './markup.ts';
import { createCssRule, injectOverlayCss, readEditorTypography, VIEWPORT_MARGIN } from './styles.ts';
import { countColumns } from './table-layout.ts';

type LocateImage = (document: vscode.TextDocument, address: string, allowRemoteFetch?: boolean | (() => boolean)) => LocatedImage | undefined;

interface ImageZoneTarget {
    line: number;
    indent: number;
    address: string;
    iconUri: vscode.Uri;
    iconUriString: string;
    imageKey: string;
    size?: ImageSize;
    hint?: ImageHint;
    fontSize: number;
    compensation: number;
    settings: ImageSettings;
}

interface TrackedThread {
    thread: vscode.CommentThread;
    comment: vscode.Comment;
    line: number;
    address: string;
    iconUriString: string;
    imageKey: string;
    hasKnownSize: boolean;
    isDisposed: boolean;
    unknownSizeTimers: NodeJS.Timeout[];
}

const IMAGE_AUTHOR_PREFIX = 'ide-customizations-image:';
const IMAGE_ZONE = `.zone-widget:has(.review-comment[aria-label^="${IMAGE_AUTHOR_PREFIX}"])`;
// Kept across disable/enable cycles because Antigravity 1.107's ExtHostCommentController.dispose() re-disposes already-disposed threads and throws "Error: unknown thread".
let sharedController: vscode.CommentController | undefined;

// Inline CommentZoneWidgets require comments to be visible and not switched to floating widgets.
export function canUseInlineCommentZones(commentsVisible: unknown, threadStyle: unknown, experimentalThreadStyle: unknown): boolean {
    if (commentsVisible === false) return false;
    if (threadStyle === 'floating' || experimentalThreadStyle === 'floating') return false;
    return true;
}

function isInlineCommentZonesEnabled(): boolean {
    const comments = vscode.workspace.getConfiguration('comments');
    return canUseInlineCommentZones(
        comments.get<unknown>('visible', true),
        comments.get<unknown>('thread.style'),
        comments.get<unknown>('thread.experimental.style'),
    );
}

// Compensates for the hidden .head, arrow, and frame margins added inside CommentZoneWidget._refresh while keeping .body height strictly positive so threads never auto-collapse.
export function computeZoneCompensation(lineHeight: number): number {
    const headHeight = Math.ceil(lineHeight * 1.2);
    const arrowHeight = Math.round(lineHeight / 3);
    const frameHeight = Math.round(lineHeight / 9) * 2;
    return Math.max(0, headHeight + arrowHeight + frameHeight + 3);
}

// Computes rendered indent in columns for a line prefix before an imageBlock, accounting for task checkboxes replacing "- [ ]" or "[ ]".
export function computeImageIndent(prefix: string, tabSize: number): number {
    const unorderedTask = /^([\s>]*)(?:[-*+])\s+\[.\]\s+$/.exec(prefix);
    if (unorderedTask) return countColumns(unorderedTask[1], tabSize) + 2;
    const orderedTask = /^([\s>]*\d+[.)]\s+)\[.\]\s+$/.exec(prefix);
    if (orderedTask) return countColumns(orderedTask[1], tabSize) + 2;
    return countColumns(prefix, tabSize);
}

// Encodes only CSS sizing, alignment, and local-file revision into a safe ASCII key for aria-label matching.
export function buildImageKey(size: ImageSize | undefined, settings: ImageSettings, indent: number, fontSize: number, compensation: number, revision = 0, hint?: ImageHint): string {
    const rev = revision > 0 ? `-r${revision}` : '';
    const alignPart = hint?.align === 'center' ? '-ac' : hint?.align === 'right' ? '-ar' : '';
    const hwPart = hint?.width !== undefined ? `-hw${Math.round(hint.width)}` : '';
    const hhPart = hint?.height !== undefined ? `-hh${Math.round(hint.height)}` : '';
    const hpPart = hint?.widthPercent !== undefined ? `-hp${String(Math.round(hint.widthPercent * 10) / 10).replace('.', 'p')}` : '';
    const hintSuffix = `${alignPart}${hwPart}${hhPart}${hpPart}`;
    const maxWidth = computeImageMaxWidth(size, settings, hint);
    if (size && maxWidth !== undefined) {
        const cap = computeEffectiveMaxHeight(settings, hint);
        const capPart = cap > 0 ? `-m${cap}` : '';
        return `s-${Math.round(size.width)}x${Math.round(size.height)}-w${maxWidth}${capPart}-i${indent}-f${fontSize}-c${compensation}${hintSuffix}${rev}`;
    }
    return `u-w${settings.imageMaxWidth}-h${settings.imageMaxHeight}-i${indent}-f${fontSize}-c${compensation}${hintSuffix}${rev}`;
}

interface ReconciliationEntry {
    line: number;
    iconUriString: string;
    imageKey: string;
}

interface ReconciliationPlan {
    reuse: { existingIndex: number; targetIndex: number; needsMove: boolean; needsCommentUpdate: boolean }[];
    create: number[];
    dispose: number[];
}

// Matches existing CommentThreads to desired targets in place so lines shifting, edits, and duplicates avoid unnecessary thread churn.
export function planThreadReconciliation(existing: readonly ReconciliationEntry[], targets: readonly ReconciliationEntry[]): ReconciliationPlan {
    const matchedExisting = new Set<number>();
    const matchedTargets = new Set<number>();
    const reuse: ReconciliationPlan['reuse'] = [];

    const pair = (existingIndex: number, targetIndex: number) => {
        matchedExisting.add(existingIndex);
        matchedTargets.add(targetIndex);
        const current = existing[existingIndex];
        const next = targets[targetIndex];
        reuse.push({
            existingIndex,
            targetIndex,
            needsMove: current.line !== next.line,
            needsCommentUpdate: current.iconUriString !== next.iconUriString || current.imageKey !== next.imageKey,
        });
    };

    // Pass 1: exact match on both image URI and line number.
    for (let t = 0; t < targets.length; t++) {
        for (let e = 0; e < existing.length; e++) {
            if (matchedExisting.has(e)) continue;
            if (existing[e].iconUriString === targets[t].iconUriString && existing[e].line === targets[t].line) {
                pair(e, t);
                break;
            }
        }
    }

    // Pass 2: match remaining entries with the same image URI by closest line distance so inserts/deletes shift threads cleanly, including duplicate images.
    const sameUriPairs: { existingIndex: number; targetIndex: number; distance: number }[] = [];
    for (let t = 0; t < targets.length; t++) {
        if (matchedTargets.has(t)) continue;
        for (let e = 0; e < existing.length; e++) {
            if (matchedExisting.has(e)) continue;
            if (existing[e].iconUriString === targets[t].iconUriString) {
                sameUriPairs.push({ existingIndex: e, targetIndex: t, distance: Math.abs(existing[e].line - targets[t].line) });
            }
        }
    }
    sameUriPairs.sort((a, b) => a.distance - b.distance || a.existingIndex - b.existingIndex || a.targetIndex - b.targetIndex);
    for (const { existingIndex, targetIndex } of sameUriPairs) {
        if (matchedExisting.has(existingIndex) || matchedTargets.has(targetIndex)) continue;
        pair(existingIndex, targetIndex);
    }

    // Pass 3: match remaining entries on the exact same line (e.g., user edited the image path in place).
    for (let t = 0; t < targets.length; t++) {
        if (matchedTargets.has(t)) continue;
        for (let e = 0; e < existing.length; e++) {
            if (matchedExisting.has(e)) continue;
            if (existing[e].line === targets[t].line) {
                pair(e, t);
                break;
            }
        }
    }

    const create: number[] = [];
    for (let t = 0; t < targets.length; t++) {
        if (!matchedTargets.has(t)) create.push(t);
    }
    const dispose: number[] = [];
    for (let e = 0; e < existing.length; e++) {
        if (!matchedExisting.has(e)) dispose.push(e);
    }
    reuse.sort((a, b) => a.targetIndex - b.targetIndex);
    return { reuse, create, dispose };
}

// Chooses the right visible editor when focusing an image line, keeping split pane 2 active instead of jumping to pane 1.
export function selectTargetEditor<Editor extends Pick<vscode.TextEditor, 'document' | 'viewColumn' | 'visibleRanges'>>(
    editors: readonly Editor[],
    activeEditor: Editor | undefined,
    uriKey: string,
    line: number,
): Editor | undefined {
    const matches = editors.filter((candidate) => candidate.document.uri.toString() === uriKey && candidate.viewColumn !== undefined);
    if (matches.length === 0) return undefined;
    const isLineVisible = (editor: Editor) => editor.visibleRanges.some(({ start, end }) => start.line <= line && line <= end.line);
    const activeMatch = activeEditor && matches.includes(activeEditor) ? activeEditor : undefined;
    if (activeMatch && isLineVisible(activeMatch)) return activeMatch;
    return matches.find(isLineVisible) ?? activeMatch ?? matches[0];
}

interface ImageZones {
    isActiveForDocument: (document: vscode.TextDocument) => boolean;
    sync: (editors: readonly vscode.TextEditor[]) => void;
    invalidate: () => void;
    scheduleRelayout: (editor?: vscode.TextEditor) => void;
    dispose: () => void;
}

export function createImageZones({ parseDocument, locateImage, onError }: {
    parseDocument: (document: vscode.TextDocument) => Markup[];
    locateImage: LocateImage;
    onError?: (error: unknown) => void;
}): ImageZones {
    // No commentingRangeProvider so no '+' gutter buttons appear anywhere.
    const controller = sharedController ??= vscode.comments.createCommentController('ide-customizations-markdown-images', 'Markdown Images');
    // Hides the ZoneWidget arrow on image lines without touching other lines.
    const imageLineType = vscode.window.createTextEditorDecorationType({
        rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed,
        isWholeLine: true,
        ...injectOverlayCss('.view-overlays > div:has(> &) > [class*="arrow-decoration-"] { display: none !important; }'),
    });
    const baseRuleType = createCssRule(writeBaseChromeCss());
    const clampLineEnd = (document: vscode.TextDocument, rawLine: number) => {
        const line = Math.min(rawLine, document.lineCount - 1);
        return new vscode.Position(line, document.lineAt(line).text.length);
    };
    const focusCommand = vscode.commands.registerCommand('ideCustomizations.markdownImage.focus', async (thread?: vscode.CommentThread) => {
        if (isDisposed || !thread?.uri) return;
        try {
            const uriKey = thread.uri.toString();
            const rawLine = Math.max(0, thread.range?.start.line ?? 0);
            const editor = selectTargetEditor(vscode.window.visibleTextEditors, vscode.window.activeTextEditor, uriKey, rawLine);
            if (!editor || editor.document.isClosed || editor.document.lineCount <= 0) return;
            const position = clampLineEnd(editor.document, rawLine);
            const shown = await vscode.window.showTextDocument(editor.document, {
                viewColumn: editor.viewColumn,
                preserveFocus: false,
                selection: new vscode.Range(position, position),
            });
            if (isDisposed || shown.document.isClosed || shown.document.lineCount <= 0) return;
            const clampedPosition = clampLineEnd(shown.document, rawLine);
            shown.selection = new vscode.Selection(clampedPosition, clampedPosition);
        } catch (error) {
            if (!isDisposed) onError?.(error);
        }
    });
    const imageCssTypes = new Map<string, vscode.TextEditorDecorationType>();
    const uriGutterTypes = new Map<string, vscode.TextEditorDecorationType>();
    const threadsByUri = new Map<string, TrackedThread[]>();
    const decoratedLines = new WeakMap<vscode.TextEditor, string>();
    const pendingUnknownTimers = new Set<NodeJS.Timeout>();
    let relayoutTimer: NodeJS.Timeout | undefined;
    let pendingRelayout: 'all' | Set<string> | undefined;
    let relayoutTick = 0;
    let syncGeneration = 0;
    let lastSyncSignature = '';
    let isDisposed = false;

    const clearEntryTimers = (entry: TrackedThread) => {
        for (const timer of entry.unknownSizeTimers) {
            clearTimeout(timer);
            pendingUnknownTimers.delete(timer);
        }
        entry.unknownSizeTimers.length = 0;
    };

    const disposeEntry = (entry: TrackedThread) => {
        clearEntryTimers(entry);
        if (entry.isDisposed) return;
        entry.isDisposed = true;
        entry.thread.dispose();
    };

    const collectEligibleEditors = (editors: readonly vscode.TextEditor[]) => {
        const blockedDiffUris = new Set<string>();
        for (const editor of editors) {
            if (editor.viewColumn === undefined) blockedDiffUris.add(editor.document.uri.toString());
        }
        // Deduplicate by URI (multiple normal splits of one file share one set of CommentThreads on that URI).
        const editorsByUri = new Map<string, vscode.TextEditor[]>();
        const ineligible: vscode.TextEditor[] = [];
        for (const editor of editors) {
            const uriKey = editor.document.uri.toString();
            if (editor.document.languageId !== 'markdown' || editor.viewColumn === undefined || editor.visibleRanges.length === 0 || blockedDiffUris.has(uriKey)) {
                ineligible.push(editor);
                continue;
            }
            const list = editorsByUri.get(uriKey);
            if (list) list.push(editor);
            else editorsByUri.set(uriKey, [editor]);
        }
        return { blockedDiffUris, editorsByUri, ineligible };
    };

    const isActiveForDocument = (document: vscode.TextDocument): boolean => {
        if (isDisposed || document.languageId !== 'markdown' || !isInlineCommentZonesEnabled()) return false;
        return collectEligibleEditors(vscode.window.visibleTextEditors).editorsByUri.has(document.uri.toString());
    };

    const setImageLines = (editor: vscode.TextEditor, lines: number[]) => {
        const lineKey = lines.join(',');
        if (decoratedLines.get(editor) === lineKey) return;
        decoratedLines.set(editor, lineKey);
        editor.setDecorations(imageLineType, lines.map((line) => ({ range: new vscode.Range(line, 0, line, 0) })));
    };

    const disposeUriThreads = (uriKey: string) => {
        const entries = threadsByUri.get(uriKey);
        if (!entries) return;
        for (const entry of entries) disposeEntry(entry);
        threadsByUri.delete(uriKey);
    };

    const createComment = (target: ImageZoneTarget): vscode.Comment => ({
        // Empty body is required so both VS Code and Antigravity exclude the thread from the Comments Panel and skip openCommentsView.
        body: '',
        mode: vscode.CommentMode.Preview,
        author: { name: `${IMAGE_AUTHOR_PREFIX}${target.imageKey};`, iconPath: target.iconUri },
    });

    const nudgeEntry = (entry: TrackedThread) => {
        if (isDisposed || entry.isDisposed) return;
        // Reusing the same Comment object keeps uniqueIdInThread unchanged (zero img reload) while mutating the hidden label fires MutationObserver to re-sync ViewZone height.
        entry.comment.label = String(++relayoutTick);
        entry.thread.comments = [entry.comment];
    };

    const scheduleUnknownSizeRelayout = (entry: TrackedThread) => {
        clearEntryTimers(entry);
        // Staggered nudges catch both fast local SVGs and slower remote https images without polling indefinitely.
        for (const delay of [300, 1200, 3000]) {
            const timer = setTimeout(() => {
                pendingUnknownTimers.delete(timer);
                const index = entry.unknownSizeTimers.indexOf(timer);
                if (index !== -1) entry.unknownSizeTimers.splice(index, 1);
                if (isDisposed || entry.isDisposed) return;
                nudgeEntry(entry);
            }, delay);
            entry.unknownSizeTimers.push(timer);
            pendingUnknownTimers.add(timer);
        }
    };

    const buildSyncSignature = (editors: readonly vscode.TextEditor[], enabled: boolean, openMarkdownUris: Set<string>): string => {
        const visibleUriSet = new Set<string>();
        // Bucket visible ranges to 100-line bands so cursor moves and short scrolls skip redundant config/markup scans.
        const editorPart = editors.map((editor) => {
            const uriKey = editor.document.uri.toString();
            visibleUriSet.add(uriKey);
            const band = editor.visibleRanges.length > 0
                ? `${Math.floor(editor.visibleRanges[0].start.line / 100)}-${Math.floor(editor.visibleRanges.at(-1)!.end.line / 100)}`
                : 'none';
            return `${uriKey}|${editor.document.languageId}|${editor.document.version}|${editor.viewColumn ?? 'diff'}|${band}`;
        }).join(';');
        // Include background tabs' open-markdown state so closing or re-typing a background tab always invalidates the cache.
        const backgroundPart = [...threadsByUri.keys()]
            .filter((uriKey) => !visibleUriSet.has(uriKey))
            .map((uriKey) => `${uriKey}:${openMarkdownUris.has(uriKey) ? 1 : 0}`)
            .join(';');
        return `${syncGeneration}|${enabled ? 1 : 0}|${editorPart}|bg:${backgroundPart}`;
    };

    const invalidate = () => {
        syncGeneration++;
        lastSyncSignature = '';
    };

    const sync = (editors: readonly vscode.TextEditor[]) => {
        if (isDisposed) return;
        const enabled = isInlineCommentZonesEnabled();
        const openMarkdownUris = new Set<string>();
        for (const document of vscode.workspace.textDocuments ?? []) {
            if (!document.isClosed && document.languageId === 'markdown') openMarkdownUris.add(document.uri.toString());
        }
        const signature = buildSyncSignature(editors, enabled, openMarkdownUris);
        if (signature === lastSyncSignature) return;

        if (!enabled) {
            for (const uriKey of [...threadsByUri.keys()]) disposeUriThreads(uriKey);
            for (const editor of editors) setImageLines(editor, []);
            pruneUnusedCss(new Set(), new Set());
            lastSyncSignature = signature;
            return;
        }

        const { blockedDiffUris, editorsByUri, ineligible } = collectEligibleEditors(editors);
        for (const editor of ineligible) setImageLines(editor, []);

        const targetsByUri = new Map<string, ImageZoneTarget[]>();
        const activeImageKeys = new Set<string>();
        const activeUriKeys = new Set<string>();

        for (const [uriKey, uriEditors] of editorsByUri) {
            const document = uriEditors[0].document;
            const targets = collectImageTargets(document, uriEditors, parseDocument(document), locateImage, threadsByUri.get(uriKey));
            targetsByUri.set(uriKey, targets);
            if (targets.length > 0) activeUriKeys.add(uriKey);
            for (const target of targets) {
                activeImageKeys.add(target.imageKey);
                // Inject per-image sizing CSS BEFORE creating or updating the CommentThread so show() measures the final dimensions on frame 0.
                if (!imageCssTypes.has(target.imageKey)) imageCssTypes.set(target.imageKey, createCssRule(writePerImageCss(target)));
            }
            if (targets.length > 0 && !uriGutterTypes.has(uriKey)) uriGutterTypes.set(uriKey, createCssRule(writeUriGutterCss(uriKey)));
            const lines = targets.map(({ line }) => line);
            for (const editor of uriEditors) setImageLines(editor, lines);
        }

        // Dispose threads for URIs that closed, changed language, or opened in a diff editor; retain still-open background Markdown tabs up to 20 to avoid thread churn on tab switches.
        for (const uriKey of [...threadsByUri.keys()]) {
            if (targetsByUri.has(uriKey)) continue;
            if (!openMarkdownUris.has(uriKey) || blockedDiffUris.has(uriKey)) disposeUriThreads(uriKey);
        }

        // Reconcile threads per visible Markdown URI and touch each URI for LRU recency.
        for (const [uriKey, targets] of targetsByUri) {
            const document = editorsByUri.get(uriKey)![0].document;
            const current = threadsByUri.get(uriKey) ?? [];
            if (targets.length === 0) {
                disposeUriThreads(uriKey);
                continue;
            }
            const plan = planThreadReconciliation(current, targets);
            for (const index of plan.dispose) disposeEntry(current[index]);

            const next: TrackedThread[] = new Array(targets.length);
            for (const { existingIndex, targetIndex, needsMove, needsCommentUpdate } of plan.reuse) {
                const entry = current[existingIndex];
                const target = targets[targetIndex];
                if (needsMove) {
                    entry.line = target.line;
                    entry.thread.range = new vscode.Range(target.line, 0, target.line, 0);
                }
                if (needsCommentUpdate) {
                    // Creating a new Comment object refreshes CommentNode's aria-label and iconPath.
                    entry.comment = createComment(target);
                    entry.address = target.address;
                    entry.iconUriString = target.iconUriString;
                    entry.imageKey = target.imageKey;
                    entry.hasKnownSize = target.size !== undefined;
                    entry.thread.comments = [entry.comment];
                    if (entry.hasKnownSize) clearEntryTimers(entry);
                    else scheduleUnknownSizeRelayout(entry);
                }
                if (entry.thread.collapsibleState !== vscode.CommentThreadCollapsibleState.Expanded) {
                    entry.thread.collapsibleState = vscode.CommentThreadCollapsibleState.Expanded;
                }
                next[targetIndex] = entry;
            }

            for (const targetIndex of plan.create) {
                const target = targets[targetIndex];
                const comment = createComment(target);
                const thread = controller.createCommentThread(document.uri, new vscode.Range(target.line, 0, target.line, 0), [comment]);
                thread.collapsibleState = vscode.CommentThreadCollapsibleState.Expanded;
                thread.canReply = false;
                thread.state = vscode.CommentThreadState.Resolved;
                const entry: TrackedThread = {
                    thread,
                    comment,
                    line: target.line,
                    address: target.address,
                    iconUriString: target.iconUriString,
                    imageKey: target.imageKey,
                    hasKnownSize: target.size !== undefined,
                    isDisposed: false,
                    unknownSizeTimers: [],
                };
                if (!entry.hasKnownSize) scheduleUnknownSizeRelayout(entry);
                next[targetIndex] = entry;
            }
            threadsByUri.delete(uriKey);
            threadsByUri.set(uriKey, next);
        }

        // Evict oldest retained background tabs past 20 and preserve CSS for remaining background tabs.
        const backgroundUris = [...threadsByUri.keys()].filter((uriKey) => !targetsByUri.has(uriKey));
        while (backgroundUris.length > 20) {
            disposeUriThreads(backgroundUris.shift()!);
        }
        for (const uriKey of backgroundUris) {
            const entries = threadsByUri.get(uriKey);
            if (!entries || entries.length === 0) continue;
            activeUriKeys.add(uriKey);
            for (const entry of entries) activeImageKeys.add(entry.imageKey);
        }

        pruneUnusedCss(activeImageKeys, activeUriKeys);
        lastSyncSignature = signature;
    };

    const pruneTypeMap = (types: Map<string, vscode.TextEditorDecorationType>, activeKeys: Set<string>) => {
        for (const [key, type] of types) {
            if (activeKeys.has(key)) continue;
            type.dispose();
            types.delete(key);
        }
    };

    const pruneUnusedCss = (activeImageKeys: Set<string>, activeUriKeys: Set<string>) => {
        pruneTypeMap(imageCssTypes, activeImageKeys);
        pruneTypeMap(uriGutterTypes, activeUriKeys);
    };

    const scheduleRelayout = (editor?: vscode.TextEditor) => {
        if (isDisposed || threadsByUri.size === 0) return;
        if (!editor) {
            pendingRelayout = 'all';
        } else if (pendingRelayout !== 'all') {
            pendingRelayout ??= new Set();
            pendingRelayout.add(editor.document.uri.toString());
        }
        clearTimeout(relayoutTimer);
        relayoutTimer = setTimeout(() => {
            relayoutTimer = undefined;
            const targets = pendingRelayout;
            pendingRelayout = undefined;
            if (isDisposed || !targets) return;
            const visibleUris = new Set(vscode.window.visibleTextEditors.map((candidate) => candidate.document.uri.toString()));
            const uriKeys = targets === 'all' ? threadsByUri.keys() : targets;
            for (const uriKey of uriKeys) {
                if (!visibleUris.has(uriKey)) continue;
                for (const entry of threadsByUri.get(uriKey) ?? []) nudgeEntry(entry);
            }
        }, 150);
    };

    const dispose = () => {
        isDisposed = true;
        clearTimeout(relayoutTimer);
        relayoutTimer = undefined;
        pendingRelayout = undefined;
        for (const timer of pendingUnknownTimers) clearTimeout(timer);
        pendingUnknownTimers.clear();
        for (const uriKey of [...threadsByUri.keys()]) disposeUriThreads(uriKey);
        // Only keep sharedController on Antigravity (1.107 re-disposes already-disposed threads). On VS Code/Cursor, dispose normally.
        const appName = vscode.env?.appName;
        if (appName !== undefined && !/antigravity/i.test(appName) && sharedController === controller) {
            sharedController = undefined;
            controller.dispose();
        }
        vscode.Disposable.from(focusCommand, imageLineType, baseRuleType, ...imageCssTypes.values(), ...uriGutterTypes.values()).dispose();
        imageCssTypes.clear();
        uriGutterTypes.clear();
    };

    return { isActiveForDocument, sync, invalidate, scheduleRelayout, dispose };
}

function collectImageTargets(document: vscode.TextDocument, editors: readonly vscode.TextEditor[], markups: Markup[], locateImage: LocateImage, existing?: readonly TrackedThread[]): ImageZoneTarget[] {
    const { fontSize, lineHeight, tabSize } = readEditorTypography(document);
    const settings = readImageSettings();
    const compensation = computeZoneCompensation(lineHeight);
    const trackedAddresses = new Set(existing?.map(({ address }) => address));

    const targets: ImageZoneTarget[] = [];
    for (const markup of markups) {
        if (markup.kind !== 'imageBlock' || !markup.address) continue;
        const address = markup.address;
        const startPos = document.positionAt(markup.from);
        const endPos = document.positionAt(markup.to);
        const line = endPos.line;
        // Defer fetching remote https images far from the viewport until their area is drawn, while keeping already-tracked ones stable.
        const image = locateImage(
            document,
            address,
            () => trackedAddresses.has(address) || editors.some(({ visibleRanges }) => visibleRanges.some(({ start, end }) => line >= start.line - VIEWPORT_MARGIN && line <= end.line + VIEWPORT_MARGIN)),
        );
        if (!image) continue;
        const startLineText = document.lineAt(startPos.line).text;
        const indent = computeEffectiveImageIndent(startLineText, startPos.character, tabSize, markup);
        const hint = markup.imageHint;
        const imageKey = buildImageKey(image.size, settings, indent, fontSize, compensation, image.revision, hint);
        targets.push({
            line,
            indent,
            address,
            iconUri: image.iconUri,
            iconUriString: image.iconUri.toString(),
            imageKey,
            size: image.size,
            hint,
            fontSize,
            compensation,
            settings,
        });
    }
    return targets;
}

export function computeEffectiveImageIndent(startLineText: string, startChar: number, tabSize: number, markup: Pick<Markup, 'isHtml' | 'imageHint'>): number {
    const isHtmlOrAligned = Boolean(markup.isHtml || markup.imageHint?.align === 'center' || markup.imageHint?.align === 'right');
    if (!isHtmlOrAligned) return computeImageIndent(startLineText.slice(0, startChar), tabSize);
    const prefix = ITEM_PREFIX.exec(startLineText)?.[0] ?? '';
    if (!prefix || !/[>\-*+\d]/.test(prefix)) return 0;
    if (/^[\s>]+$/.test(prefix)) {
        const lastGt = prefix.lastIndexOf('>');
        const normalized = prefix.slice(0, prefix[lastGt + 1] === ' ' ? lastGt + 2 : lastGt + 1);
        return computeImageIndent(normalized, tabSize);
    }
    return computeImageIndent(prefix, tabSize);
}

function writeBaseChromeCss(): string {
    const focusAction = '.action-label[aria-label^="Edit Markdown Image"]';
    return `
        ${IMAGE_ZONE}:not(&) { anchor-name: --ide-img-zone; anchor-scope: --ide-img-zone; pointer-events: none !important; background: transparent !important; box-shadow: none !important; overflow: visible !important; }
        ${IMAGE_ZONE} .zone-widget-container:not(&),
        ${IMAGE_ZONE} .review-widget:not(&) { background: transparent !important; border: none !important; box-shadow: none !important; margin-top: 0 !important; padding: 0 !important; overflow: visible !important; pointer-events: none !important; }
        ${IMAGE_ZONE} > .review-widget:not(&) { position: fixed !important; top: anchor(--ide-img-zone top) !important; left: anchor(--ide-img-margin right, 0px) !important; right: calc(anchor(--ide-img-zone right, 0px) + 8px) !important; width: auto !important; height: anchor-size(--ide-img-zone height, auto) !important; }
        ${IMAGE_ZONE} .head:not(&) { position: absolute !important; inset: 0 !important; width: 100% !important; height: 100% !important; margin: 0 !important; padding: 0 !important; background: transparent !important; border: none !important; box-shadow: none !important; pointer-events: none !important; z-index: 2 !important; overflow: hidden !important; }
        ${IMAGE_ZONE} .head .review-title:not(&),
        ${IMAGE_ZONE} .head .action-item:not(&) { display: none !important; }
        ${IMAGE_ZONE} .head .review-actions:not(&),
        ${IMAGE_ZONE} .head .monaco-action-bar:not(&),
        ${IMAGE_ZONE} .head .actions-container:not(&) { position: static !important; display: block !important; width: 100% !important; height: 100% !important; margin: 0 !important; padding: 0 !important; pointer-events: none !important; }
        ${IMAGE_ZONE} .head .action-item:has(> ${focusAction}):not(&) { display: block !important; position: absolute !important; inset: 0 !important; width: 100% !important; height: 100% !important; margin: 0 !important; padding: 0 !important; pointer-events: none !important; }
        ${IMAGE_ZONE} .head ${focusAction}:not(&) { display: block !important; position: absolute !important; inset: 0 !important; width: 100% !important; height: 100% !important; margin: 0 !important; padding: 0 !important; border: none !important; outline: none !important; background: transparent !important; opacity: 0 !important; cursor: text !important; pointer-events: auto !important; }
        .monaco-workbench:has(.review-widget > .head ${focusAction}:hover) .workbench-hover-container:not(&) { display: none !important; }
        ${IMAGE_ZONE} .review-comment-contents:not(&),
        ${IMAGE_ZONE} .monaco-sash:not(&),
        ${IMAGE_ZONE} .comment-form-container:not(&),
        ${IMAGE_ZONE} .comment-additional-actions-container:not(&) { display: none !important; }
        ${IMAGE_ZONE} .body:not(&) { background: transparent !important; border: none !important; margin: 0 !important; padding: 4px 0 1px 0 !important; min-height: 1px !important; height: auto !important; display: block !important; overflow: visible !important; pointer-events: none !important; }
        ${IMAGE_ZONE} .comments-container:not(&),
        ${IMAGE_ZONE} .avatar-container:not(&) { background: transparent !important; border: none !important; box-shadow: none !important; margin: 0 !important; padding: 0 !important; width: 100% !important; display: block !important; overflow: visible !important; pointer-events: none !important; animation: none !important; }
        ${IMAGE_ZONE} .review-comment:not(&) { background: transparent !important; border: none !important; box-shadow: none !important; margin-top: 0 !important; margin-left: 0 !important; margin-right: 0 !important; padding-top: 0 !important; padding-right: 0 !important; padding-bottom: 0 !important; display: block !important; overflow: visible !important; pointer-events: none !important; animation: none !important; }
    `;
}

function writePerImageCss({ imageKey, indent, fontSize, compensation, size, hint, settings }: ImageZoneTarget): string {
    const comment = `${IMAGE_ZONE} .review-comment[aria-label^="${IMAGE_AUTHOR_PREFIX}${imageKey};"]`;
    const maxWidth = computeImageMaxWidth(size, settings, hint);
    const maxHeight = computeEffectiveMaxHeight(settings, hint);
    const maxHeightRule = maxHeight > 0 ? `max-height: ${maxHeight}px !important;` : 'max-height: none !important;';
    const pctLimit = hint?.widthPercent !== undefined ? `${hint.widthPercent}%` : '100%';
    let imageRules: string;
    if (size && maxWidth !== undefined) {
        imageRules = `width: min(${maxWidth}px, ${pctLimit}) !important; height: auto !important; aspect-ratio: ${size.width} / ${size.height} !important; max-width: ${pctLimit} !important; ${maxHeightRule}`;
    } else if (maxWidth !== undefined) {
        const aspect = hint?.width !== undefined && hint?.height !== undefined
            ? `aspect-ratio: ${hint.width} / ${hint.height} !important;`
            : 'aspect-ratio: auto !important;';
        imageRules = `width: min(${maxWidth}px, ${pctLimit}) !important; height: auto !important; ${aspect} max-width: ${pctLimit} !important; ${maxHeightRule}`;
    } else if (hint?.widthPercent !== undefined) {
        const widthBound = settings.imageMaxWidth > 0 ? `min(${settings.imageMaxWidth}px, ${pctLimit})` : pctLimit;
        imageRules = `width: ${widthBound} !important; height: auto !important; aspect-ratio: auto !important; max-width: ${widthBound} !important; ${maxHeightRule}`;
    } else {
        imageRules = `width: auto !important; height: auto !important; aspect-ratio: auto !important; max-width: ${settings.imageMaxWidth > 0 ? `min(${settings.imageMaxWidth}px, 100%)` : '100%'} !important; ${maxHeightRule}`;
    }
    const alignRules = hint?.align === 'center'
        ? 'margin-left: auto !important; margin-right: auto !important; object-position: center !important;'
        : hint?.align === 'right'
            ? 'margin-left: auto !important; margin-right: 0 !important; object-position: right center !important;'
            : 'object-position: left center !important;';
    return `
        ${comment}:not(&) { box-sizing: border-box !important; padding-left: ${indent}ch !important; margin-bottom: -${compensation}px !important; font: ${fontSize}px var(--monaco-monospace-font) !important; }
        ${comment} img.avatar:not(&) { ${imageRules} ${alignRules} border-radius: 4px !important; object-fit: contain !important; display: block !important; pointer-events: none !important; }
    `;
}

// Scopes anchor containing block, margin anchor, and resolved comment gutter hiding strictly to Markdown editors with active image ViewZones.
function writeUriGutterCss(uriKey: string): string {
    const escaped = uriKey.replace(/[\0\\"'\n\r\f]/g, (char) => `\\${char.codePointAt(0)!.toString(16)} `);
    const editor = `.monaco-editor[data-uri="${escaped}"]:not(&)`;
    return `
        ${editor} > .overflow-guard { contain: layout paint; anchor-scope: --ide-img-margin; }
        ${editor} > .overflow-guard > .margin { anchor-name: --ide-img-margin; }
        ${editor} .margin-view-overlays > div > .comment-range-glyph.comment-thread,
        ${editor} .margin-view-overlays > div:has(> .comment-range-glyph.comment-thread) > .comment-range-glyph.comment-thread-bar { display: none !important; }
    `;
}
