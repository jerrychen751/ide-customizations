import { findLineStart, ITEM_PREFIX, type Markup, type MarkupKind, type Span } from './markup.ts';

type TextAlign = 'left' | 'center' | 'right';

export interface ImageHint {
    width?: number;
    height?: number;
    widthPercent?: number;
    align?: TextAlign;
}

export interface HtmlRegion {
    from: number;
    to: number;
    isBlock: boolean;
    isInTable: boolean;
    isInQuote: boolean;
    blockId: number;
}

interface HtmlAttr {
    value: string;
    valueFrom: number;
    valueTo: number;
}

interface HtmlTagToken {
    kind: 'open' | 'close';
    tag: string;
    from: number;
    to: number;
    isSelfClosing: boolean;
    attrs: Map<string, HtmlAttr>;
    blockId: number;
    isBlockNode: boolean;
    isInTable: boolean;
    isInQuote: boolean;
}

interface MatchedElement {
    tag: string;
    open: HtmlTagToken;
    close: HtmlTagToken;
    from: number;
    to: number;
    isMultiBlock: boolean;
    align?: TextAlign;
}

const MAX_NESTING_DEPTH = 64;

const INLINE_TAG_KINDS: Record<string, MarkupKind> = {
    b: 'strong',
    strong: 'strong',
    i: 'emphasis',
    em: 'emphasis',
    figcaption: 'emphasis',
    s: 'strikethrough',
    del: 'strikethrough',
    strike: 'strikethrough',
    u: 'underline',
    ins: 'underline',
    code: 'inlineCode',
    mark: 'highlight',
    sub: 'subscript',
    sup: 'superscript',
    kbd: 'keyboard',
    summary: 'strong',
};

export function collectHtmlMarkup(
    text: string,
    regions: readonly HtmlRegion[],
    quoteSpans: readonly Span[],
    existingMarkups: readonly Markup[],
    emit: (kind: MarkupKind, span: Span, extra?: Partial<Markup>) => void,
): void {
    if (regions.length === 0) return;

    const rawTokens: HtmlTagToken[] = [];
    for (const region of regions) {
        if (region.isBlock) {
            scanHtmlBlock(text, region, rawTokens);
        } else {
            const parsed = parseHtmlTag(text, region.from, region.to, region.isInQuote);
            if (parsed && parsed.to === region.to) {
                rawTokens.push({
                    ...parsed,
                    blockId: region.blockId,
                    isBlockNode: false,
                    isInTable: region.isInTable,
                    isInQuote: region.isInQuote,
                });
            }
        }
    }
    if (rawTokens.length === 0) return;

    const { tokens, opaqueSpans } = filterOpaqueTokens(rawTokens, regions);
    const { containers, headings, inlines, voids } = matchHtmlTokens(tokens);

    const singleBlockContainers = containers.filter((el) => !el.isMultiBlock);
    const pictures = containers.filter((el) => el.tag === 'picture');
    const links = inlines.filter((el) => el.tag === 'a');

    // Pre-sort matched wrapper tag spans once so line/region checks run in O(log N + K) instead of quadratic time.
    const matchedWrapperTagSpans: Span[] = [];
    for (const el of [...containers, ...links]) {
        matchedWrapperTagSpans.push({ from: el.open.from, to: el.open.to }, { from: el.close.from, to: el.close.to });
    }
    const pictureSources: { token: HtmlTagToken; picture: MatchedElement }[] = [];
    for (const token of voids) {
        if (token.tag !== 'source') continue;
        const picture = findInnermostElement(pictures, token.from, token.to);
        if (!picture) continue;
        pictureSources.push({ token, picture });
        matchedWrapperTagSpans.push({ from: token.from, to: token.to });
    }
    matchedWrapperTagSpans.sort((a, b) => a.from - b.from || a.to - b.to);

    const findEnclosingSingleBlock = (from: number, to: number): Span | undefined => {
        let best: MatchedElement | undefined;
        for (const container of singleBlockContainers) {
            if (container.from <= from && to <= container.to) {
                if (!best || container.from < best.from || (container.from === best.from && container.to > best.to)) {
                    best = container;
                }
            }
        }
        return best ? { from: best.from, to: best.to } : undefined;
    };

    const alignedOwners: MatchedElement[] = [
        ...containers.filter((el) => el.align !== undefined),
        ...headings.filter((el) => el.align !== undefined),
    ].sort((a, b) => a.from - b.from || b.to - a.to);

    // Propagate container alignment onto Markdown imageBlocks that lack an explicit HTML align hint.
    for (const markup of existingMarkups) {
        if (markup.kind !== 'imageBlock' || markup.imageHint?.align !== undefined) continue;
        const inherited = findInnermostAlignedOwner(alignedOwners, markup.from, markup.to)?.align;
        if (inherited && inherited !== 'left') {
            markup.imageHint = { ...markup.imageHint, align: inherited };
        }
    }

    // Track hidden spans emitted by HTML so line alignment can check which lines still have visible content.
    const htmlHiddenSpans: Span[] = [];
    const hideHtml = (span: Span, source: Span) => {
        if (span.from >= span.to) return;
        htmlHiddenSpans.push(span);
        emit('hidden', span, { source, isHtml: true });
    };

    // Classify <img> void tags into block images vs inline images using a monotonic line window so single-line badge rows stay linear.
    const blockImages: HtmlTagToken[] = [];
    const inlineImages: { token: HtmlTagToken; src: string; altSpan?: Span }[] = [];
    const imageBlockSpans: Span[] = [];
    const maxVisibleAltLength = 60;
    const imgCountByLine = new Map<number, number>();
    const imgLineStarts = new Map<HtmlTagToken, number>();
    let imgLineStart = 0;
    let imgLineEnd = -1;
    for (const token of voids) {
        if (token.tag !== 'img') continue;
        if (token.from > imgLineEnd) {
            imgLineStart = findLineStart(text, token.from);
            imgLineEnd = findLineEnd(text, token.from);
        }
        imgLineStarts.set(token, imgLineStart);
        imgCountByLine.set(imgLineStart, (imgCountByLine.get(imgLineStart) ?? 0) + 1);
    }

    for (const token of voids) {
        if (token.tag !== 'img') continue;
        const src = token.attrs.get('src')?.value.trim();
        if (!src) continue;
        const lineStart = imgLineStarts.get(token)!;
        if (!token.isInTable && imgCountByLine.get(lineStart) === 1 && isStandaloneOnLine(text, token, matchedWrapperTagSpans)) {
            blockImages.push(token);
            imageBlockSpans.push({ from: token.from, to: token.to });
        } else {
            const altAttr = token.attrs.get('alt');
            const rawAlt = altAttr && altAttr.valueFrom < altAttr.valueTo ? text.slice(altAttr.valueFrom, altAttr.valueTo) : '';
            const altSpan = !token.isInTable
                && altAttr
                && altAttr.value.length > 0
                && altAttr.value.length <= maxVisibleAltLength
                && rawAlt === altAttr.value
                && !/[\r\n]/.test(rawAlt)
                && rawAlt.trim().length > 0
                ? { from: altAttr.valueFrom, to: altAttr.valueTo }
                : undefined;
            inlineImages.push({ token, src, altSpan });
        }
    }
    imageBlockSpans.sort((a, b) => a.from - b.from || a.to - b.to);

    // Emit quoteText only on non-tag inner content of matched elements inside quoted HTMLBlocks (leaving opaque and raw class-bearing HTML untouched).
    emitQuotedHtmlText(regions, rawTokens, opaqueSpans, containers, headings, inlines, emit);

    // Determine which <a> elements exclusively wrap one or more block images (no other visible content).
    const imageWrapperLinks = new Set<MatchedElement>();
    for (const linkEl of links) {
        if (!hasOverlap(imageBlockSpans, linkEl.open.to, linkEl.close.from)) continue;
        const allowed = [
            ...sliceOverlapping(imageBlockSpans, linkEl.open.to, linkEl.close.from),
            ...sliceOverlapping(matchedWrapperTagSpans, linkEl.open.to, linkEl.close.from),
        ].sort((a, b) => a.from - b.from);
        if (isRegionOnlySpaceAndAllowed(text, linkEl.open.to, linkEl.close.from, allowed)) {
            imageWrapperLinks.add(linkEl);
        }
    }

    // Emit matched block containers (hide open/close tags and leading HTML pretty-print indentation).
    for (const container of containers) {
        if (container.isMultiBlock) {
            hideHtml({ from: container.open.from, to: container.open.to }, findLine(text, container.open.from));
            hideHtml({ from: container.close.from, to: container.close.to }, findLine(text, container.close.from));
        } else {
            const source = { from: container.from, to: container.to };
            hideHtml({ from: container.open.from, to: container.open.to }, source);
            hideHtml({ from: container.close.from, to: container.close.to }, source);
            hideInteriorIndentation(text, container, source, hideHtml);
        }
    }

    // Hide <source> tags inside matched <picture> containers.
    for (const { token, picture } of pictureSources) {
        const source = picture.isMultiBlock ? findLine(text, token.from) : { from: picture.from, to: picture.to };
        hideHtml({ from: token.from, to: token.to }, source);
    }

    // Emit block <img> elements.
    for (const img of blockImages) {
        const src = img.attrs.get('src')!.value.trim();
        const enclosingLink = findInnermostElement(links, img.from, img.to);
        const containerSource = findEnclosingSingleBlock(img.from, img.to)
            ?? (enclosingLink && imageWrapperLinks.has(enclosingLink) ? { from: enclosingLink.from, to: enclosingLink.to } : undefined)
            ?? { from: img.from, to: img.to };
        const align = extractAlign(img) ?? findInnermostAlignedOwner(alignedOwners, img.from, img.to)?.align;
        const imageHint = buildImageHint(img, align);
        emit('imageBlock', { from: img.from, to: img.to }, {
            source: containerSource,
            address: src,
            imageHint,
            isHtml: true,
        });
    }

    // Emit matched <a> elements before inline <img> so outer <a href> wins in links.ts.
    const inlineImgLinks = new Map<HtmlTagToken, MatchedElement>();
    const inlineImageSpans = inlineImages.map(({ token }) => ({ from: token.from, to: token.to }));
    for (const linkEl of links) {
        const linkSpan = { from: linkEl.from, to: linkEl.to };
        const containerSource = findEnclosingSingleBlock(linkEl.from, linkEl.to) ?? linkSpan;
        if (imageWrapperLinks.has(linkEl)) {
            hideHtml({ from: linkEl.open.from, to: linkEl.open.to }, containerSource);
            hideHtml({ from: linkEl.close.from, to: linkEl.close.to }, containerSource);
            continue;
        }
        const href = linkEl.open.attrs.get('href')?.value.trim();
        const inner = trimSpan(text, linkEl.open.to, linkEl.close.from);
        if (!href) {
            // Empty anchor markers like <a id="top"></a> or <a name="sec"></a> are hidden cleanly.
            if (!inner && (linkEl.open.attrs.has('id') || linkEl.open.attrs.has('name'))) {
                hideHtml(linkSpan, containerSource);
            }
            continue;
        }
        hideHtml({ from: linkEl.open.from, to: linkEl.open.to }, linkSpan);
        hideHtml({ from: linkEl.close.from, to: linkEl.close.to }, linkSpan);
        if (!inner) continue;

        const nestedImages: typeof inlineImages = [];
        for (let i = findFirstOverlap(inlineImageSpans, linkEl.open.to); i < inlineImages.length && inlineImages[i].token.from < linkEl.close.from; i++) {
            const candidate = inlineImages[i];
            if (linkEl.open.to <= candidate.token.from && candidate.token.to <= linkEl.close.from) {
                nestedImages.push(candidate);
                inlineImgLinks.set(candidate.token, linkEl);
            }
        }

        let labelSpan = inner;
        if (nestedImages.length === 1 && nestedImages[0].altSpan && nestedImages[0].token.from === inner.from && nestedImages[0].token.to === inner.to) {
            labelSpan = nestedImages[0].altSpan;
        }
        emit('link', labelSpan, { wholeLink: linkSpan, address: href, isHtml: true });
    }

    // Emit inline <img> elements.
    for (const { token, src, altSpan } of inlineImages) {
        const enclosingLink = inlineImgLinks.get(token);
        const source = enclosingLink ? { from: enclosingLink.from, to: enclosingLink.to } : { from: token.from, to: token.to };
        if (altSpan) {
            hideHtml({ from: token.from, to: altSpan.from }, source);
            hideHtml({ from: altSpan.to, to: token.to }, source);
            if (!enclosingLink) {
                emit('link', altSpan, { wholeLink: { from: token.from, to: token.to }, address: src, isHtml: true });
            }
            emit('image', { from: token.from, to: token.to }, {
                source,
                address: src,
                iconAt: altSpan.from,
                iconTo: altSpan.to,
                isHtml: true,
            });
        } else {
            hideHtml({ from: token.from, to: token.to }, source);
            emit('image', { from: token.from, to: token.to }, {
                source,
                address: src,
                isHtml: true,
            });
        }
    }

    // Emit matched HTML headings (<h1>..<h6>).
    for (const heading of headings) {
        const span = { from: heading.from, to: heading.to };
        const inner = trimSpan(text, heading.open.to, heading.close.from);
        hideHtml({ from: heading.open.from, to: heading.open.to }, span);
        hideHtml({ from: heading.close.from, to: heading.close.to }, span);
        if (!inner) continue;
        const level = Number(heading.tag.slice(1));
        emit(`heading${level}` as MarkupKind, inner, { isHtml: true });
    }

    // Emit matched inline formatting elements.
    for (const el of inlines) {
        if (el.tag === 'a') continue;
        const kind = INLINE_TAG_KINDS[el.tag];
        if (!kind) continue;
        const span = { from: el.from, to: el.to };
        hideHtml({ from: el.open.from, to: el.open.to }, span);
        hideHtml({ from: el.close.from, to: el.close.to }, span);
        const inner = { from: el.open.to, to: el.close.from };
        if (inner.from >= inner.to) continue;
        if (el.tag === 'summary') {
            const trimmed = trimSpan(text, inner.from, inner.to);
            if (trimmed) {
                emit('strong', trimmed, { isHtml: true });
                emit('summaryMark', { from: trimmed.from, to: trimmed.from }, { source: span, isHtml: true });
            }
        } else {
            emit(kind, inner, { isHtml: true });
        }
    }

    // Emit <hr> and <br> void tags.
    let brLineEnd = -1;
    for (const token of voids) {
        if (token.tag === 'hr') {
            if (token.isInTable) continue;
            if (!isStandaloneOnLine(text, token, matchedWrapperTagSpans)) continue;
            const span = { from: token.from, to: token.to };
            const inQuote = token.isInQuote || quoteSpans.some((quote) => quote.from <= span.from && span.to <= quote.to);
            emit(inQuote ? 'quotedRule' : 'rule', span, { source: span, isHtml: true });
            hideHtml(span, span);
        } else if (token.tag === 'br') {
            const span = { from: token.from, to: token.to };
            if (token.isInTable) {
                emit('lineBreak', span);
                continue;
            }
            if (token.to > brLineEnd) brLineEnd = findLineEnd(text, token.to);
            const trailingClosingTags = sliceOverlapping(matchedWrapperTagSpans, token.to, brLineEnd)
                .filter((wrapper) => wrapper.from >= token.to && wrapper.to <= brLineEnd && text.startsWith('</', wrapper.from));
            if (isRegionOnlySpaceAndAllowed(text, token.to, brLineEnd, trailingClosingTags)) {
                hideHtml(span, span);
            } else {
                emit('lineBreak', span, { source: span, isHtml: true });
                hideHtml(span, span);
            }
        }
    }

    // Emit text alignment (alignCenter / alignRight) for visible non-quoted interior lines of aligned containers and headings.
    emitAlignedLines(text, alignedOwners, quoteSpans, existingMarkups, imageBlockSpans, htmlHiddenSpans, emit);
}

function emitQuotedHtmlText(
    regions: readonly HtmlRegion[],
    rawTokens: readonly HtmlTagToken[],
    opaqueSpans: readonly Span[],
    containers: readonly MatchedElement[],
    headings: readonly MatchedElement[],
    inlines: readonly MatchedElement[],
    emit: (kind: MarkupKind, span: Span, extra?: Partial<Markup>) => void,
): void {
    const quotedBlocks = regions.filter((region) => region.isBlock && region.isInQuote && region.from < region.to);
    if (quotedBlocks.length === 0) return;

    const allMatched = [...containers, ...headings, ...inlines];
    const matchedInteriors = mergeSortedSpans(
        allMatched
            .filter((el) => el.open.to < el.close.from)
            .map((el) => ({ from: el.open.to, to: el.close.from })),
    );
    if (matchedInteriors.length === 0) return;

    const excludedSpans = mergeSortedSpans([
        ...rawTokens.map((token) => ({ from: token.from, to: token.to })),
        ...opaqueSpans,
    ]);

    for (const block of quotedBlocks) {
        for (const interior of sliceOverlapping(matchedInteriors, block.from, block.to)) {
            const segFrom = Math.max(block.from, interior.from);
            const segTo = Math.min(block.to, interior.to);
            if (segFrom >= segTo) continue;
            let cursor = segFrom;
            for (const excluded of sliceOverlapping(excludedSpans, segFrom, segTo)) {
                if (excluded.from > cursor) emit('quoteText', { from: cursor, to: Math.min(excluded.from, segTo) });
                cursor = Math.max(cursor, excluded.to);
            }
            if (cursor < segTo) emit('quoteText', { from: cursor, to: segTo });
        }
    }
}

function scanHtmlBlock(text: string, region: HtmlRegion, out: HtmlTagToken[]): void {
    const rawTextOpaqueTags = new Set(['script', 'style', 'textarea', 'pre']);
    let pos = region.from;
    const limit = region.to;
    while (pos < limit) {
        if (text.startsWith('<!--', pos)) {
            const close = text.indexOf('-->', pos + 4);
            pos = close === -1 || close + 3 > limit ? limit : close + 3;
            continue;
        }
        if (text[pos] === '<') {
            const next = text[pos + 1];
            if (next === '!' || next === '?') {
                const close = text.indexOf('>', pos + 2);
                pos = close === -1 || close + 1 > limit ? limit : close + 1;
                continue;
            }
            const parsed = parseHtmlTag(text, pos, limit, region.isInQuote);
            if (parsed) {
                const token: HtmlTagToken = {
                    ...parsed,
                    blockId: region.blockId,
                    isBlockNode: true,
                    isInTable: region.isInTable,
                    isInQuote: region.isInQuote,
                };
                out.push(token);
                pos = parsed.to;
                // Inside raw-text/preformatted opaque blocks, scan directly for the matching close tag so literal "<!--" in JS/code never swallows it.
                if (token.kind === 'open' && !token.isSelfClosing && rawTextOpaqueTags.has(token.tag)) {
                    const closeRe = new RegExp(`</${token.tag}(?=[\\s>])`, 'gi');
                    closeRe.lastIndex = pos;
                    let foundClose = false;
                    for (let closeMatch = closeRe.exec(text); closeMatch && closeMatch.index < limit; closeMatch = closeRe.exec(text)) {
                        const closeParsed = parseHtmlTag(text, closeMatch.index, limit, region.isInQuote);
                        if (closeParsed && closeParsed.kind === 'close' && closeParsed.tag === token.tag) {
                            out.push({
                                ...closeParsed,
                                blockId: region.blockId,
                                isBlockNode: true,
                                isInTable: region.isInTable,
                                isInQuote: region.isInQuote,
                            });
                            pos = closeParsed.to;
                            foundClose = true;
                            break;
                        }
                    }
                    if (!foundClose) pos = limit;
                }
                continue;
            }
        }
        pos++;
    }
}

function parseHtmlTag(
    text: string,
    from: number,
    limit: number,
    allowQuoteContinuation: boolean,
): Omit<HtmlTagToken, 'blockId' | 'isBlockNode' | 'isInTable' | 'isInQuote'> | undefined {
    const maxAttributes = 64;
    if (from >= limit || text[from] !== '<') return undefined;
    let pos = from + 1;
    if (pos >= limit) return undefined;

    const isClose = text[pos] === '/';
    if (isClose) pos++;

    const nameStart = pos;
    if (pos >= limit || !isAsciiLetter(text.charCodeAt(pos))) return undefined;
    pos++;
    while (pos < limit) {
        const code = text.charCodeAt(pos);
        if (!isAsciiLetter(code) && (code < 48 || code > 57) && code !== 45) break;
        pos++;
    }
    const tag = text.slice(nameStart, pos).toLowerCase();

    if (isClose) {
        pos = skipTagSpace(text, pos, limit, allowQuoteContinuation);
        if (pos >= limit || text[pos] !== '>') return undefined;
        return { kind: 'close', tag, from, to: pos + 1, isSelfClosing: false, attrs: new Map() };
    }

    if (pos >= limit) return undefined;
    const afterName = text[pos];
    if (afterName !== '>' && afterName !== '/' && !isWhitespace(afterName)) return undefined;

    const attrs = new Map<string, HtmlAttr>();
    let attrCount = 0;
    while (pos < limit) {
        pos = skipTagSpace(text, pos, limit, allowQuoteContinuation);
        if (pos >= limit) return undefined;
        if (text[pos] === '>') {
            return { kind: 'open', tag, from, to: pos + 1, isSelfClosing: false, attrs };
        }
        if (text[pos] === '/' && pos + 1 < limit && text[pos + 1] === '>') {
            return { kind: 'open', tag, from, to: pos + 2, isSelfClosing: true, attrs };
        }
        if (++attrCount > maxAttributes) return undefined;

        const attrStart = pos;
        while (pos < limit && !isWhitespace(text[pos]) && !/["'=<>`/]/.test(text[pos])) pos++;
        if (pos === attrStart) return undefined;
        const attrName = text.slice(attrStart, pos).toLowerCase();

        pos = skipTagSpace(text, pos, limit, allowQuoteContinuation);
        let value = '';
        let valueFrom = pos;
        let valueTo = pos;

        if (pos < limit && text[pos] === '=') {
            pos = skipTagSpace(text, pos + 1, limit, allowQuoteContinuation);
            if (pos >= limit) return undefined;
            const quote = text[pos];
            if (quote === '"' || quote === "'") {
                pos++;
                valueFrom = pos;
                const endQuote = text.indexOf(quote, pos);
                if (endQuote === -1 || endQuote >= limit) return undefined;
                valueTo = endQuote;
                value = decodeBasicEntities(text.slice(valueFrom, valueTo));
                pos = endQuote + 1;
            } else {
                valueFrom = pos;
                while (pos < limit && !isWhitespace(text[pos]) && !/["'=<>`]/.test(text[pos])) pos++;
                valueTo = pos;
                value = decodeBasicEntities(text.slice(valueFrom, valueTo));
            }
        }
        if (!attrs.has(attrName)) attrs.set(attrName, { value, valueFrom, valueTo });
    }
    return undefined;
}

// Skips tokens inside opaque containers (pre, script, style, svg, textarea, math, template, table).
// Cross-block opaque entries only persist across block boundaries while unmatched closing tags still remain ahead.
function filterOpaqueTokens(tokens: readonly HtmlTagToken[], regions: readonly HtmlRegion[]): { tokens: HtmlTagToken[]; opaqueSpans: Span[] } {
    const opaqueTags = new Set(['pre', 'script', 'style', 'svg', 'textarea', 'math', 'template', 'table']);
    const blockEnds = new Map<number, number>();
    for (const region of regions) {
        blockEnds.set(region.blockId, Math.max(blockEnds.get(region.blockId) ?? 0, region.to));
    }
    const remainingCloses = new Map<string, number>();
    for (const token of tokens) {
        if (token.kind === 'close' && opaqueTags.has(token.tag)) {
            remainingCloses.set(token.tag, (remainingCloses.get(token.tag) ?? 0) + 1);
        }
    }

    const filtered: HtmlTagToken[] = [];
    const opaqueSpans: Span[] = [];
    const opaqueStack: { tag: string; blockId: number; openFrom: number; suppressedTo: number; crossBlock: boolean }[] = [];

    for (const token of tokens) {
        while (opaqueStack.length > 0) {
            const top = opaqueStack.at(-1)!;
            if (top.blockId === token.blockId) break;
            if (!top.crossBlock || (remainingCloses.get(top.tag) ?? 0) === 0) {
                opaqueStack.pop();
                opaqueSpans.push({ from: top.openFrom, to: top.suppressedTo });
            } else {
                break;
            }
        }
        if (token.kind === 'close' && opaqueTags.has(token.tag)) {
            remainingCloses.set(token.tag, Math.max(0, (remainingCloses.get(token.tag) ?? 0) - 1));
            for (let i = opaqueStack.length - 1; i >= 0; i--) {
                if (opaqueStack[i].tag === token.tag) {
                    const closed = opaqueStack[i];
                    opaqueStack.length = i;
                    opaqueSpans.push({ from: closed.openFrom, to: token.to });
                    break;
                }
            }
            for (const entry of opaqueStack) entry.suppressedTo = Math.max(entry.suppressedTo, token.to);
            continue;
        }
        if (token.kind === 'open' && opaqueTags.has(token.tag)) {
            for (const entry of opaqueStack) entry.suppressedTo = Math.max(entry.suppressedTo, token.to);
            if (!token.isSelfClosing && opaqueStack.length < MAX_NESTING_DEPTH) {
                const openSameTag = opaqueStack.reduce((count, entry) => count + (entry.tag === token.tag ? 1 : 0), 0);
                const hasDedicatedLaterClose = (remainingCloses.get(token.tag) ?? 0) > openSameTag;
                opaqueStack.push({
                    tag: token.tag,
                    blockId: token.blockId,
                    openFrom: token.from,
                    suppressedTo: blockEnds.get(token.blockId) ?? token.to,
                    crossBlock: hasDedicatedLaterClose,
                });
            }
            continue;
        }
        if (opaqueStack.length === 0) {
            filtered.push(token);
        } else {
            for (const entry of opaqueStack) entry.suppressedTo = Math.max(entry.suppressedTo, token.to);
        }
    }
    for (const entry of opaqueStack) {
        opaqueSpans.push({ from: entry.openFrom, to: entry.suppressedTo });
    }
    return { tokens: filtered, opaqueSpans };
}

function matchHtmlTokens(tokens: readonly HtmlTagToken[]): {
    containers: MatchedElement[];
    headings: MatchedElement[];
    inlines: MatchedElement[];
    voids: HtmlTagToken[];
} {
    const blockContainers = new Set(['p', 'div', 'center', 'figure', 'picture', 'details']);
    const headingTags = new Set(['h1', 'h2', 'h3', 'h4', 'h5', 'h6']);
    const voidTags = new Set(['img', 'br', 'hr', 'source']);

    const containers: MatchedElement[] = [];
    const headings: MatchedElement[] = [];
    const inlines: MatchedElement[] = [];
    const voids: HtmlTagToken[] = [];

    // Track skipped class-bearing div/p wrappers on containerStack so their closing tag never pops an outer container.
    const containerStack: { token: HtmlTagToken; skip: boolean }[] = [];
    const inlineStack: HtmlTagToken[] = [];

    for (const token of tokens) {
        if (voidTags.has(token.tag)) {
            if (token.kind === 'open') voids.push(token);
            continue;
        }

        if (blockContainers.has(token.tag)) {
            if (token.isInTable) continue;
            if (token.kind === 'open') {
                if (token.isSelfClosing) continue;
                const skip = (token.tag === 'div' || token.tag === 'p') && token.attrs.has('class');
                if (containerStack.length < MAX_NESTING_DEPTH) containerStack.push({ token, skip });
            } else {
                let matchIndex = -1;
                for (let i = containerStack.length - 1; i >= 0; i--) {
                    if (containerStack[i].token.tag === token.tag) {
                        matchIndex = i;
                        break;
                    }
                }
                if (matchIndex !== -1) {
                    const { token: open, skip } = containerStack[matchIndex];
                    containerStack.length = matchIndex;
                    if (!skip) {
                        containers.push({
                            tag: open.tag,
                            open,
                            close: token,
                            from: open.from,
                            to: token.to,
                            isMultiBlock: open.blockId !== token.blockId,
                            align: extractAlign(open),
                        });
                    }
                }
            }
            continue;
        }

        const isHeading = !token.isInTable && headingTags.has(token.tag);
        const isInline = token.tag === 'a' || token.tag in INLINE_TAG_KINDS;
        if (!isHeading && !isInline) continue;

        if (token.kind === 'open') {
            if (token.isSelfClosing) continue;
            if (inlineStack.length < MAX_NESTING_DEPTH) inlineStack.push(token);
        } else {
            // Inline tags and headings match only within the same blockId (never across paragraphs or table cells).
            let matchIndex = -1;
            for (let i = inlineStack.length - 1; i >= 0; i--) {
                if (inlineStack[i].blockId !== token.blockId) break;
                if (inlineStack[i].tag === token.tag) {
                    matchIndex = i;
                    break;
                }
            }
            if (matchIndex !== -1) {
                const open = inlineStack[matchIndex];
                inlineStack.length = matchIndex;
                const matched: MatchedElement = {
                    tag: open.tag,
                    open,
                    close: token,
                    from: open.from,
                    to: token.to,
                    isMultiBlock: false,
                    align: isHeading ? extractAlign(open) : undefined,
                };
                if (isHeading) headings.push(matched);
                else inlines.push(matched);
            }
        }
    }

    // Sort outer-first (by opening offset ascending, then span length descending) so outer <a> precedes inner spans.
    const byDocumentOrder = (a: MatchedElement, b: MatchedElement) => a.from - b.from || b.to - a.to;
    containers.sort(byDocumentOrder);
    headings.sort(byDocumentOrder);
    inlines.sort(byDocumentOrder);
    return { containers, headings, inlines, voids };
}

function isStandaloneOnLine(text: string, tag: HtmlTagToken, sortedWrapperSpans: readonly Span[]): boolean {
    const lineStart = findLineStart(text, tag.from);
    const lineEnd = findLineEnd(text, tag.to);
    const prefix = ITEM_PREFIX.exec(text.slice(lineStart, lineEnd))?.[0].length ?? 0;
    const allowed = [...sliceOverlapping(sortedWrapperSpans, lineStart, lineEnd), { from: tag.from, to: tag.to }];
    allowed.sort((a, b) => a.from - b.from);
    return isRegionOnlySpaceAndAllowed(text, lineStart + prefix, lineEnd, allowed);
}

function isRegionOnlySpaceAndAllowed(text: string, from: number, to: number, sortedAllowed: readonly Span[]): boolean {
    let pos = from;
    let idx = 0;
    while (pos < to) {
        while (idx < sortedAllowed.length && sortedAllowed[idx].to <= pos) idx++;
        if (idx < sortedAllowed.length && sortedAllowed[idx].from <= pos) {
            pos = Math.min(to, sortedAllowed[idx].to);
            continue;
        }
        const ch = text[pos];
        if (ch === ' ' || ch === '\t' || ch === '\r') {
            pos++;
            continue;
        }
        if (ch === '\n') {
            pos++;
            while (pos < to && (text[pos] === ' ' || text[pos] === '\t' || text[pos] === '>')) pos++;
            continue;
        }
        return false;
    }
    return true;
}

function mergeSortedSpans(spans: readonly Span[]): Span[] {
    if (spans.length <= 1) return spans.map((span) => ({ from: span.from, to: span.to }));
    const sorted = [...spans].sort((a, b) => a.from - b.from || a.to - b.to);
    const merged: Span[] = [{ from: sorted[0].from, to: sorted[0].to }];
    for (let i = 1; i < sorted.length; i++) {
        const next = sorted[i];
        const last = merged[merged.length - 1];
        if (next.from <= last.to) {
            if (next.to > last.to) last.to = next.to;
        } else {
            merged.push({ from: next.from, to: next.to });
        }
    }
    return merged;
}

// Requires disjoint spans (strictly increasing .from and .to); merge overlapping inputs with mergeSortedSpans first.
function findFirstOverlap(sortedSpans: readonly Span[], from: number): number {
    let lo = 0;
    let hi = sortedSpans.length;
    while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (sortedSpans[mid].to <= from) lo = mid + 1;
        else hi = mid;
    }
    return lo;
}

function sliceOverlapping(sortedSpans: readonly Span[], from: number, to: number): Span[] {
    const result: Span[] = [];
    for (let i = findFirstOverlap(sortedSpans, from); i < sortedSpans.length && sortedSpans[i].from < to; i++) {
        if (sortedSpans[i].to > from) result.push(sortedSpans[i]);
    }
    return result;
}

function hasOverlap(sortedSpans: readonly Span[], from: number, to: number): boolean {
    for (let i = findFirstOverlap(sortedSpans, from); i < sortedSpans.length && sortedSpans[i].from < to; i++) {
        if (sortedSpans[i].to > from) return true;
    }
    return false;
}

function hideInteriorIndentation(
    text: string,
    container: MatchedElement,
    source: Span,
    hideHtml: (span: Span, source: Span) => void,
): void {
    const firstNewline = text.indexOf('\n', container.open.from);
    if (firstNewline === -1 || firstNewline >= container.close.from) return;

    let lineStart = firstNewline + 1;
    while (lineStart < container.close.from) {
        const lineEnd = findLineEnd(text, lineStart);
        const contentLimit = Math.min(lineEnd, container.close.from);
        const lineText = text.slice(lineStart, contentLimit);
        if (lineText.trim().length > 0) {
            const prefixMatch = ITEM_PREFIX.exec(lineText)?.[0] ?? '';
            let prefixLen = 0;
            if (prefixMatch && /[>\-*+\d]/.test(prefixMatch)) {
                // Keep one space after the last > when a quoted line also has HTML indentation spaces.
                if (/^[\s>]+$/.test(prefixMatch)) {
                    const lastGt = prefixMatch.lastIndexOf('>');
                    prefixLen = prefixMatch[lastGt + 1] === ' ' ? lastGt + 2 : lastGt + 1;
                } else {
                    prefixLen = prefixMatch.length;
                }
            }
            let indentEnd = lineStart + prefixLen;
            while (indentEnd < contentLimit && (text[indentEnd] === ' ' || text[indentEnd] === '\t')) indentEnd++;
            if (indentEnd > lineStart + prefixLen) {
                hideHtml({ from: lineStart + prefixLen, to: indentEnd }, source);
            }
        }
        lineStart = lineEnd + 1;
    }
}

function emitAlignedLines(
    text: string,
    alignedOwners: readonly MatchedElement[],
    quoteSpans: readonly Span[],
    existingMarkups: readonly Markup[],
    imageBlockSpans: readonly Span[],
    htmlHiddenSpans: readonly Span[],
    emit: (kind: MarkupKind, span: Span, extra?: Partial<Markup>) => void,
): void {
    if (alignedOwners.length === 0) return;

    // Exclude blockquotes (centering .view-line > span shifts quoteBar's ::before away from the left margin) and non-text blocks.
    const blockedSpans: Span[] = [...imageBlockSpans, ...quoteSpans];
    for (const markup of existingMarkups) {
        if (
            markup.kind === 'imageBlock'
            || markup.kind === 'tableRow'
            || markup.kind === 'codeBlock'
            || markup.kind === 'codeBlockTop'
            || markup.kind === 'codeBlockRaisedTop'
            || markup.kind === 'codeBlockBottom'
            || markup.kind === 'rule'
            || markup.kind === 'quotedRule'
            || markup.kind === 'quoteLine'
            || (markup.kind === 'formula' && markup.isDisplayMath)
        ) {
            blockedSpans.push({ from: markup.from, to: markup.to });
        }
    }
    const mergedBlocked = mergeSortedSpans(blockedSpans);
    const sortedHidden = mergeSortedSpans(htmlHiddenSpans);
    const seenLines = new Set<number>();

    for (const owner of alignedOwners) {
        if (owner.align !== 'center' && owner.align !== 'right') continue;
        if (owner.open.isInQuote) continue;
        let lineStart = findLineStart(text, owner.open.to);
        while (lineStart <= owner.close.from) {
            const lineEnd = findLineEnd(text, lineStart);
            if (!seenLines.has(lineStart)) {
                const segStart = Math.max(lineStart, owner.open.to);
                const segEnd = Math.min(lineEnd, owner.close.from);
                if (segStart < segEnd && !hasOverlap(mergedBlocked, lineStart, Math.max(lineStart + 1, lineEnd))) {
                    const visible = findVisibleSpanOnLine(text, segStart, segEnd, sortedHidden);
                    if (visible) {
                        const effective = findInnermostAlignedOwner(alignedOwners, visible.from, visible.to);
                        if (effective && (effective.align === 'center' || effective.align === 'right')) {
                            seenLines.add(lineStart);
                            const kind: MarkupKind = effective.align === 'center' ? 'alignCenter' : 'alignRight';
                            const source = effective.isMultiBlock ? undefined : { from: effective.from, to: effective.to };
                            emit(kind, visible, source ? { source, isHtml: true } : { isHtml: true });
                        }
                    }
                }
            }
            if (lineEnd >= text.length) break;
            lineStart = lineEnd + 1;
        }
    }
}

function findInnermostAlignedOwner(alignedOwners: readonly MatchedElement[], from: number, to: number): MatchedElement | undefined {
    let best: MatchedElement | undefined;
    for (const owner of alignedOwners) {
        if (owner.open.to <= from && to <= owner.close.from) {
            if (!best || (owner.to - owner.from) < (best.to - best.from)) best = owner;
        }
    }
    return best;
}

function findVisibleSpanOnLine(text: string, from: number, to: number, sortedHidden: readonly Span[]): Span | undefined {
    let visFrom: number | undefined;
    let visTo: number | undefined;
    let pos = from;
    let idx = findFirstOverlap(sortedHidden, from);
    while (pos < to) {
        while (idx < sortedHidden.length && sortedHidden[idx].to <= pos) idx++;
        if (idx < sortedHidden.length && sortedHidden[idx].from <= pos) {
            pos = Math.min(to, sortedHidden[idx].to);
            continue;
        }
        const ch = text[pos];
        if (ch !== ' ' && ch !== '\t' && ch !== '\r') {
            visFrom ??= pos;
            visTo = pos + 1;
        }
        pos++;
    }
    return visFrom !== undefined && visTo !== undefined && visTo > visFrom ? { from: visFrom, to: visTo } : undefined;
}

function extractAlign(token: HtmlTagToken): TextAlign | undefined {
    if (token.tag === 'center') return 'center';
    const rawAlign = token.attrs.get('align')?.value.trim().toLowerCase();
    if (rawAlign === 'left' || rawAlign === 'center' || rawAlign === 'right') return rawAlign;
    const style = token.attrs.get('style')?.value;
    if (style) {
        const match = /(?:^|;)\s*text-align\s*:\s*(left|center|right)\b/i.exec(style);
        if (match) return match[1].toLowerCase() as TextAlign;
    }
    return undefined;
}

function buildImageHint(token: HtmlTagToken, align: TextAlign | undefined): ImageHint | undefined {
    const style = token.attrs.get('style')?.value;
    const rawWidth = token.attrs.get('width')?.value ?? extractStyleProp(style, 'width');
    const rawHeight = token.attrs.get('height')?.value ?? extractStyleProp(style, 'height');
    const parsedWidth = parseDimension(rawWidth, true);
    const parsedHeight = parseDimension(rawHeight, false);
    const hint: ImageHint = {};
    if (parsedWidth?.px !== undefined) hint.width = parsedWidth.px;
    if (parsedWidth?.percent !== undefined) hint.widthPercent = parsedWidth.percent;
    if (parsedHeight?.px !== undefined) hint.height = parsedHeight.px;
    if (align && align !== 'left') hint.align = align;
    return Object.keys(hint).length > 0 ? hint : undefined;
}

function extractStyleProp(style: string | undefined, prop: string): string | undefined {
    if (!style) return undefined;
    const match = new RegExp(`(?:^|;)\\s*${prop}\\s*:\\s*([^;]+)`, 'i').exec(style);
    return match?.[1].trim();
}

function parseDimension(raw: string | undefined, allowPercent: boolean): { px?: number; percent?: number } | undefined {
    const maxHtmlDimension = 65_536;
    if (!raw) return undefined;
    const trimmed = raw.trim();
    const pxMatch = /^(\d+(?:\.\d+)?)\s*(?:px)?$/i.exec(trimmed);
    if (pxMatch) {
        const value = Number(pxMatch[1]);
        if (Number.isFinite(value) && value > 0) return { px: Math.min(maxHtmlDimension, Math.max(1, Math.round(value))) };
        return undefined;
    }
    if (allowPercent) {
        const pctMatch = /^(\d+(?:\.\d+)?)\s*%$/.exec(trimmed);
        if (pctMatch) {
            const value = Number(pctMatch[1]);
            const percent = Math.round(value * 10) / 10;
            if (Number.isFinite(value) && percent > 0 && value <= 100) return { percent };
        }
    }
    return undefined;
}

function findInnermostElement(elements: readonly MatchedElement[], from: number, to: number): MatchedElement | undefined {
    let best: MatchedElement | undefined;
    for (const el of elements) {
        if (el.from <= from && to <= el.to) {
            if (!best || (el.to - el.from) < (best.to - best.from)) best = el;
        }
    }
    return best;
}

function trimSpan(text: string, from: number, to: number): Span | undefined {
    let start = from;
    let end = to;
    while (start < end && isWhitespace(text[start])) start++;
    while (end > start && isWhitespace(text[end - 1])) end--;
    return start < end ? { from: start, to: end } : undefined;
}

function findLineEnd(text: string, pos: number): number {
    const nl = text.indexOf('\n', pos);
    return nl === -1 ? text.length : nl;
}

function findLine(text: string, pos: number): Span {
    return { from: findLineStart(text, pos), to: findLineEnd(text, pos) };
}

function skipTagSpace(text: string, pos: number, limit: number, allowQuoteContinuation: boolean): number {
    while (pos < limit) {
        const ch = text[pos];
        if (ch === ' ' || ch === '\t' || ch === '\r') {
            pos++;
            continue;
        }
        if (ch === '\n') {
            pos++;
            if (allowQuoteContinuation) {
                while (pos < limit && (text[pos] === ' ' || text[pos] === '\t' || text[pos] === '>')) pos++;
            }
            continue;
        }
        break;
    }
    return pos;
}

function decodeBasicEntities(raw: string): string {
    if (!raw.includes('&')) return raw;
    return raw.replace(/&(amp|quot|apos|lt|gt|#39|#x27);/gi, (match, name: string) => {
        switch (name.toLowerCase()) {
            case 'amp': return '&';
            case 'quot': return '"';
            case 'apos':
            case '#39':
            case '#x27': return "'";
            case 'lt': return '<';
            case 'gt': return '>';
            default: return match;
        }
    });
}

function isAsciiLetter(code: number): boolean {
    return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isWhitespace(ch: string): boolean {
    return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f';
}
