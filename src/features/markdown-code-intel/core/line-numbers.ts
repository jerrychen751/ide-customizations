interface StrippedLineNumbers {
    code: string;
    lineDeltas: number[];
    numberSpans: { from: number; to: number }[];
}

// Strips pasted sequential textbook line-number gutters (e.g. "01  code" .. "14  code") so digits are not parsed as octal/decimal literals.
export function stripLineNumberPrefixes(code: string): StrippedLineNumbers | undefined {
    const parts = code.split(/(\r?\n)/);
    const lines: { text: string; ending: string; start: number }[] = [];
    let offset = 0;
    for (let i = 0; i < parts.length; i += 2) {
        const text = parts[i] ?? '';
        const ending = parts[i + 1] ?? '';
        lines.push({ text, ending, start: offset });
        offset += text.length + ending.length;
    }

    const parsed: { lineIndex: number; indentLength: number; digitsLength: number; value: number; sepLength: number; rest: string }[] = [];
    for (const [lineIndex, { text }] of lines.entries()) {
        if (/^[ \t]*$/.test(text)) continue;
        const match = /^([ \t]*)(\d+)(?:([ \t]+)(?=\S)|[ \t]*$)/.exec(text);
        if (!match) return undefined;
        const [, indent = '', digits = '', sep] = match;
        const value = Number(digits);
        if (!Number.isSafeInteger(value)) return undefined;
        const sepLength = sep?.length ?? 0;
        const rest = sep ? text.slice(indent.length + digits.length + sepLength) : '';
        parsed.push({ lineIndex, indentLength: indent.length, digitsLength: digits.length, value, sepLength, rest });
    }
    if (parsed.length < 2) return undefined;

    let isLeftAligned = true;
    let isRightAligned = true;
    for (const [i, curr] of parsed.entries()) {
        const prev = parsed[i - 1];
        if (!prev) continue;
        if (curr.value !== prev.value + 1) return undefined;
        const digitGrowth = curr.digitsLength - prev.digitsLength;
        if (digitGrowth !== 0 && digitGrowth !== 1) return undefined;
        if (curr.indentLength !== prev.indentLength) isLeftAligned = false;
        const isValidRightStep = digitGrowth === 0
            ? curr.indentLength === prev.indentLength
            : curr.indentLength === prev.indentLength - 1 || (prev.indentLength === 0 && curr.indentLength === 0);
        if (!isValidRightStep) isRightAligned = false;
    }
    if (!isLeftAligned && !isRightAligned) return undefined;

    // Require at least one line with non-numeric code so pure number lists and numeric matrices stay untouched.
    let minSeparator = Infinity;
    let hasNonNumericCode = false;
    for (const { sepLength, rest } of parsed) {
        if (sepLength === 0) continue;
        if (sepLength < minSeparator) minSeparator = sepLength;
        if (/[^0-9.,eE+\-\s]/.test(rest)) hasNonNumericCode = true;
    }
    if (!hasNonNumericCode) return undefined;

    const byLine = new Map(parsed.map((entry) => [entry.lineIndex, entry]));
    const strippedParts: string[] = [];
    const lineDeltas: number[] = [];
    const numberSpans: { from: number; to: number }[] = [];
    let strippedOffset = 0;
    for (const [lineIndex, { text, ending, start }] of lines.entries()) {
        const entry = byLine.get(lineIndex);
        let stripLength = 0;
        if (entry) {
            const digitStart = start + entry.indentLength;
            numberSpans.push({ from: digitStart, to: digitStart + entry.digitsLength });
            stripLength = entry.sepLength > 0 ? entry.indentLength + entry.digitsLength + minSeparator : text.length;
        }
        const strippedText = text.slice(stripLength);
        lineDeltas.push(start + stripLength - strippedOffset);
        strippedParts.push(strippedText, ending);
        strippedOffset += strippedText.length + ending.length;
    }
    return { code: strippedParts.join(''), lineDeltas, numberSpans };
}
