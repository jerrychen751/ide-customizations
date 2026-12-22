import * as vscode from 'vscode';
import type { ImageSize, LocatedImage } from './images.ts';
import type { Markup } from './markup.ts';
import { createImageLineType, injectCss } from './styles.ts';
import { countColumns } from './table-layout.ts';

interface ImageSettings {
    // Maximum height in pixels; 0 means unlimited height fitted to editor width.
    imageMaxHeight: number;
    // Maximum width in pixels; 0 means fit available editor width without upscaling past natural width.
    imageMaxWidth: number;
}

interface ImageZoneTarget {
    line: number;
    indent: number;
    address: string;
    iconUri: vscode.Uri;
    iconUriString: string;
    imageKey: string;
    size?: ImageSize;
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
const MAX_BACKGROUND_URIS = 20;
// Kept across disable/enable cycles because Antigravity 1.107's ExtHostCommentController.dispose() re-disposes already-disposed threads and throws "Error: unknown thread".
let sharedController: vscode.CommentController | undefined;

export function readImageSettings(document?: vscode.TextDocument): ImageSettings {
    const config = vscode.workspace.getConfiguration('ideCustomizations.markdownEditing', document);
    return {
        imageMaxHeight: parseNonNegativePixels(config.get<unknown>('imageMaxHeight', 600), 600),
        imageMaxWidth: parseNonNegativePixels(config.get<unknown>('imageMaxWidth', 0), 0),
    };
}

function parseNonNegativePixels(value: unknown, fallback: number): number {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;
}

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

// Computes the target CSS max-width in pixels for a known natural size without upscaling past natural dimensions.
export function computeImageMaxWidth(size: ImageSize | undefined, { imageMaxHeight, imageMaxWidth }: ImageSettings): number | undefined {
    if (!size || !Number.isFinite(size.width) || !Number.isFinite(size.height) || size.width <= 0 || size.height <= 0) return undefined;
    let maxWidth = imageMaxWidth > 0 ? Math.min(size.width, imageMaxWidth) : size.width;
    if (imageMaxHeight > 0) maxWidth = Math.min(maxWidth, Math.floor(imageMaxHeight * (size.width / size.height)));
    return Math.max(1, Math.floor(maxWidth));
}

// Computes a readable hover preview width in pixels that honors configured limits without exceeding the natural image size.
export function computeHoverWidth(size: ImageSize | undefined, settings: ImageSettings): number {
    const maxWidth = computeImageMaxWidth(size, settings);
    if (maxWidth !== undefined) return settings.imageMaxWidth > 0 ? maxWidth : Math.min(maxWidth, 600);
    if (settings.imageMaxWidth > 0) return settings.imageMaxWidth;
    return settings.imageMaxHeight > 0 ? Math.min(settings.imageMaxHeight, 600) : 600;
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
export function buildImageKey(size: ImageSize | undefined, settings: ImageSettings, indent: number, fontSize: number, compensation: number, revision = 0): string {
    const rev = revision > 0 ? `-r${revision}` : '';
    const maxWidth = computeImageMaxWidth(size, settings);
    if (size && maxWidth !== undefined) {
        const cap = settings.imageMaxHeight > 0 ? `-m${settings.imageMaxHeight}` : '';
        return `s-${Math.round(size.width)}x${Math.round(size.height)}-w${maxWidth}${cap}-i${indent}-f${fontSize}-c${compensation}${rev}`;
    }
    return `u-w${settings.imageMaxWidth}-h${settings.imageMaxHeight}-i${indent}-f${fontSize}-c${compensation}${rev}`;
}

interface ReconciliationEntry {
    line: number;
    iconUriString: string;
    imageKey: string;
}

interface ReconciliationPlan {
    // Pairs of (existing index, target index) to reuse in place.
    reuse: { existingIndex: number; targetIndex: number; needsMove: boolean; needsCommentUpdate: boolean }[];
    // Target indices that need a new CommentThread.
    create: number[];
    // Existing indices to dispose.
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
    const showsLine = (editor: Editor) => editor.visibleRanges.some(({ start, end }) => start.line <= line && line <= end.line);
    const activeMatch = activeEditor && matches.includes(activeEditor) ? activeEditor : undefined;
    if (activeMatch && showsLine(activeMatch)) return activeMatch;
    return matches.find(showsLine) ?? activeMatch ?? matches[0];
}

interface ImageZones {
    isActiveForDocument: (document: vscode.TextDocument) => boolean;
    sync: (editors: readonly vscode.TextEditor[], parseDocument: (document: vscode.TextDocument) => Markup[], locateImage: (document: vscode.TextDocument, address: string) => LocatedImage | undefined) => void;
    invalidate: () => void;
    scheduleRelayout: (editor?: vscode.TextEditor) => void;
    dispose: () => void;
}

export function createImageZones(onError?: (error: unknown) => void): ImageZones {
    // No commentingRangeProvider so no '+' gutter buttons appear anywhere.
    const controller = sharedController ??= vscode.comments.createCommentController('ide-customizations-markdown-images', 'Markdown Images');
    const imageLineType = createImageLineType();
    const baseRuleType = vscode.window.createTextEditorDecorationType(injectCss(writeBaseChromeCss()));
    const focusCommand = vscode.commands.registerCommand('ideCustomizations.markdownImage.focus', async (thread?: vscode.CommentThread) => {
        if (isDisposed || !thread?.uri) return;
        try {
            const uriKey = thread.uri.toString();
            const rawLine = Math.max(0, thread.range?.start.line ?? 0);
            const editor = selectTargetEditor(vscode.window.visibleTextEditors, vscode.window.activeTextEditor, uriKey, rawLine);
            if (!editor || editor.document.isClosed || editor.document.lineCount <= 0) return;
            const line = Math.min(rawLine, editor.document.lineCount - 1);
            const endCharacter = editor.document.lineAt(line).text.length;
            const position = new vscode.Position(line, endCharacter);
            const shown = await vscode.window.showTextDocument(editor.document, {
                viewColumn: editor.viewColumn,
                preserveFocus: false,
                selection: new vscode.Range(position, position),
            });
            if (isDisposed || shown.document.isClosed || shown.document.lineCount <= 0) return;
            const clampedLine = Math.min(rawLine, shown.document.lineCount - 1);
            const clampedPosition = new vscode.Position(clampedLine, shown.document.lineAt(clampedLine).text.length);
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

    const findBlockedDiffUris = (editors: readonly vscode.TextEditor[]): Set<string> => {
        const blocked = new Set<string>();
        for (const editor of editors) {
            if (editor.viewColumn === undefined) blocked.add(editor.document.uri.toString());
        }
        return blocked;
    };

    const findOpenMarkdownUris = (): Set<string> => {
        const openUris = new Set<string>();
        for (const document of vscode.workspace.textDocuments ?? []) {
            if (!document.isClosed && document.languageId === 'markdown') openUris.add(document.uri.toString());
        }
        return openUris;
    };

    const isActiveForDocument = (document: vscode.TextDocument): boolean => {
        if (isDisposed || document.languageId !== 'markdown' || !isInlineCommentZonesEnabled()) return false;
        const uriKey = document.uri.toString();
        let hasNormalEditor = false;
        for (const editor of vscode.window.visibleTextEditors) {
            if (editor.document.uri.toString() !== uriKey) continue;
            if (editor.viewColumn === undefined) return false;
            if (editor.visibleRanges.length > 0) hasNormalEditor = true;
        }
        return hasNormalEditor;
    };

    const clearImageLines = (editor: vscode.TextEditor) => {
        if (decoratedLines.get(editor) === '') return;
        decoratedLines.set(editor, '');
        editor.setDecorations(imageLineType, []);
    };

    const applyImageLines = (editor: vscode.TextEditor, lines: number[]) => {
        const key = lines.join(',');
        if (decoratedLines.get(editor) === key) return;
        decoratedLines.set(editor, key);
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
        author: { name: `${IMAGE_AUTHOR_PREFIX}${target.imageKey}`, iconPath: target.iconUri },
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

    const sync = (editors: readonly vscode.TextEditor[], parseDocument: (document: vscode.TextDocument) => Markup[], locateImage: (document: vscode.TextDocument, address: string) => LocatedImage | undefined) => {
        if (isDisposed) return;
        const enabled = isInlineCommentZonesEnabled();
        const openMarkdownUris = findOpenMarkdownUris();
        const signature = buildSyncSignature(editors, enabled, openMarkdownUris);
        if (signature === lastSyncSignature) return;

        if (!enabled) {
            for (const uriKey of [...threadsByUri.keys()]) disposeUriThreads(uriKey);
            for (const editor of editors) clearImageLines(editor);
            pruneUnusedCss(new Set(), new Set());
            lastSyncSignature = signature;
            return;
        }

        const blockedDiffUris = findBlockedDiffUris(editors);
        // Deduplicate by URI (multiple normal splits of one file share one set of CommentThreads on that URI).
        const editorsByUri = new Map<string, vscode.TextEditor[]>();
        for (const editor of editors) {
            if (editor.document.languageId !== 'markdown' || editor.viewColumn === undefined || editor.visibleRanges.length === 0) {
                clearImageLines(editor);
                continue;
            }
            const uriKey = editor.document.uri.toString();
            if (blockedDiffUris.has(uriKey)) {
                clearImageLines(editor);
                continue;
            }
            const list = editorsByUri.get(uriKey);
            if (list) list.push(editor);
            else editorsByUri.set(uriKey, [editor]);
        }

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
                if (!imageCssTypes.has(target.imageKey)) {
                    imageCssTypes.set(target.imageKey, vscode.window.createTextEditorDecorationType(injectCss(writePerImageCss(target))));
                }
            }
            if (targets.length > 0 && !uriGutterTypes.has(uriKey)) {
                uriGutterTypes.set(uriKey, vscode.window.createTextEditorDecorationType(injectCss(writeUriGutterCss(uriKey))));
            }
            const lines = targets.map(({ line }) => line);
            for (const editor of uriEditors) applyImageLines(editor, lines);
        }

        // Dispose threads for URIs that closed, changed language, or opened in a diff editor; retain still-open background Markdown tabs up to MAX_BACKGROUND_URIS to avoid thread churn on tab switches.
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

        // Evict oldest retained background tabs past MAX_BACKGROUND_URIS and preserve CSS for remaining background tabs.
        const backgroundUris = [...threadsByUri.keys()].filter((uriKey) => !targetsByUri.has(uriKey));
        while (backgroundUris.length > MAX_BACKGROUND_URIS) {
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

    const pruneUnusedCss = (activeImageKeys: Set<string>, activeUriKeys: Set<string>) => {
        for (const [key, type] of imageCssTypes) {
            if (activeImageKeys.has(key)) continue;
            type.dispose();
            imageCssTypes.delete(key);
        }
        for (const [uriKey, type] of uriGutterTypes) {
            if (activeUriKeys.has(uriKey)) continue;
            type.dispose();
            uriGutterTypes.delete(uriKey);
        }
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
            if (targets === 'all') {
                for (const [uriKey, entries] of threadsByUri) {
                    if (!visibleUris.has(uriKey)) continue;
                    for (const entry of entries) nudgeEntry(entry);
                }
                return;
            }
            for (const uriKey of targets) {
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
        // Do not call controller.dispose(): reusing sharedController avoids Antigravity 1.107 re-disposing already-disposed threads.
        vscode.Disposable.from(focusCommand, imageLineType, baseRuleType, ...imageCssTypes.values(), ...uriGutterTypes.values()).dispose();
        imageCssTypes.clear();
        uriGutterTypes.clear();
    };

    return { isActiveForDocument, sync, invalidate, scheduleRelayout, dispose };
}

function collectImageTargets(document: vscode.TextDocument, editors: readonly vscode.TextEditor[], markups: Markup[], locateImage: (document: vscode.TextDocument, address: string) => LocatedImage | undefined, existing?: readonly TrackedThread[]): ImageZoneTarget[] {
    const editorConfig = vscode.workspace.getConfiguration('editor', document);
    const fontSize = readClampedTypography(editorConfig.get<unknown>('fontSize', 12), 12, 6, 128);
    const rawLineSetting = editorConfig.get<unknown>('lineHeight', 0);
    const lineSetting = typeof rawLineSetting === 'number' && Number.isFinite(rawLineSetting) && rawLineSetting >= 0 ? rawLineSetting : 0;
    const automatic = process.platform === 'darwin' ? 1.5 : 1.35;
    const rawLineHeight = Math.round(lineSetting === 0 ? automatic * fontSize : lineSetting < 8 ? lineSetting * fontSize : lineSetting);
    const lineHeight = Math.min(256, Math.max(8, Number.isFinite(rawLineHeight) ? rawLineHeight : Math.round(automatic * fontSize)));
    const tabSize = readClampedTypography(editorConfig.get<unknown>('tabSize', 4), 4, 1, 32, true);
    const settings = readImageSettings(document);
    const compensation = computeZoneCompensation(lineHeight);
    const trackedAddresses = new Set(existing?.map(({ address }) => address));

    const isNearView = (line: number): boolean => editors.some(({ visibleRanges }) => visibleRanges.some(({ start, end }) => line >= start.line - 300 && line <= end.line + 300));

    const targets: ImageZoneTarget[] = [];
    for (const markup of markups) {
        if (markup.kind !== 'imageBlock' || !markup.address) continue;
        const pos = document.positionAt(markup.from);
        const line = pos.line;
        // Defer fetching remote https images far from the viewport until their area is drawn, while keeping already-tracked ones stable.
        if (/^https:/i.test(markup.address) && !isNearView(line) && !trackedAddresses.has(markup.address)) continue;
        const image = locateImage(document, markup.address);
        if (!image) continue;
        const indent = computeImageIndent(document.lineAt(line).text.slice(0, pos.character), tabSize);
        const imageKey = buildImageKey(image.size, settings, indent, fontSize, compensation, image.revision);
        targets.push({
            line,
            indent,
            address: markup.address,
            iconUri: image.iconUri,
            iconUriString: image.iconUri.toString(),
            imageKey,
            size: image.size,
            fontSize,
            compensation,
            settings,
        });
    }
    return targets;
}

function readClampedTypography(value: unknown, fallback: number, min: number, max: number, floor = false): number {
    if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
    const normalized = floor ? Math.floor(value) : value;
    if (min > 0 ? normalized <= 0 : normalized < 0) return fallback;
    return Math.min(max, Math.max(min, normalized));
}

function writeBaseChromeCss(): string {
    const focusAction = '.action-label[aria-label="Edit Markdown Image"]';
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
        ${IMAGE_ZONE} .avatar-container:not(&) { background: transparent !important; border: none !important; box-shadow: none !important; margin: 0 !important; padding: 0 !important; display: block !important; overflow: visible !important; pointer-events: none !important; animation: none !important; }
        ${IMAGE_ZONE} .review-comment:not(&) { background: transparent !important; border: none !important; box-shadow: none !important; margin-top: 0 !important; margin-left: 0 !important; margin-right: 0 !important; padding-top: 0 !important; padding-right: 0 !important; padding-bottom: 0 !important; display: block !important; overflow: visible !important; pointer-events: none !important; animation: none !important; }
    `;
}

function writePerImageCss({ imageKey, indent, fontSize, compensation, size, settings }: ImageZoneTarget): string {
    const comment = `${IMAGE_ZONE} .review-comment[aria-label="${IMAGE_AUTHOR_PREFIX}${imageKey}, "]`;
    const maxWidth = computeImageMaxWidth(size, settings);
    const maxHeightRule = settings.imageMaxHeight > 0 ? `max-height: ${settings.imageMaxHeight}px !important;` : 'max-height: none !important;';
    const imageRules = size && maxWidth !== undefined
        ? `width: min(${maxWidth}px, 100%) !important; height: auto !important; aspect-ratio: ${size.width} / ${size.height} !important; max-width: 100% !important; ${maxHeightRule}`
        : `width: auto !important; height: auto !important; aspect-ratio: auto !important; max-width: ${settings.imageMaxWidth > 0 ? `min(${settings.imageMaxWidth}px, 100%)` : '100%'} !important; ${maxHeightRule}`;
    return `
        ${comment}:not(&) { box-sizing: border-box !important; padding-left: ${indent}ch !important; margin-bottom: -${compensation}px !important; font: ${fontSize}px var(--monaco-monospace-font) !important; }
        ${comment} img.avatar:not(&) { ${imageRules} border-radius: 4px !important; object-fit: contain !important; display: block !important; pointer-events: none !important; }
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
