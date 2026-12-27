import { liteAdaptor } from 'mathjax-full/js/adaptors/liteAdaptor.js';
import { RegisterHTMLHandler } from 'mathjax-full/js/handlers/html.js';
import { TeX } from 'mathjax-full/js/input/tex.js';
import { AllPackages } from 'mathjax-full/js/input/tex/AllPackages.js';
import { mathjax } from 'mathjax-full/js/mathjax.js';
import { SVG } from 'mathjax-full/js/output/svg.js';
import { setLru } from './lru.ts';

// Sizes are in em of the text around the formula.
export interface Formula {
    image: string;
    width: number;
    height: number;
    depth: number;
}

// Draws the formulas of one file.
export interface FormulaRenderer {
    // The formulas that define commands for the others.
    definitions: string;
    render(tex: string, isDisplayMath: boolean): Formula | undefined;
}

const adaptor = liteAdaptor();
RegisterHTMLHandler(adaptor);
// The renderers of the last few files, by their definitions.
const renderers = new Map<string, FormulaRenderer>();
const MAX_FORMULA_CHARS = 4_000;

export function clearFormulaCache(): void {
    renderers.clear();
}

// A command that one formula defines is there for all formulas of its file, and for no other file. MathJax keeps what it has once read, so every set of definitions has a MathJax of its own.
export function findFormulaRenderer(formulas: string[]): FormulaRenderer {
    const defining = formulas.filter((tex) => /\\(?:(?:re)?new(?:command|environment)|Declare[A-Z]\w+|definecolor|def|let)(?![a-z])/.test(tex));
    const definitions = defining.join('\n');
    const renderer = renderers.get(definitions) ?? createFormulaRenderer(definitions, defining);
    // The one that was asked for last goes last, and the first one goes.
    setLru(renderers, definitions, renderer, 4);
    return renderer;
}

function createFormulaRenderer(definitions: string, defining: string[]): FormulaRenderer {
    const page = mathjax.document('', {
        // Without noundefined, an unknown command is an error instead of red text, so the source stays in view.
        InputJax: new TeX({ packages: AllPackages.filter((name) => name !== 'noundefined') }),
        OutputJax: new SVG({ fontCache: 'local' }),
    });
    for (const tex of defining) renderFormula(page, tex, false);
    const cache = createFormulaCache(1_500, 6_000_000);
    return {
        definitions,
        render: (tex, isDisplayMath) => {
            const key = `${isDisplayMath}${tex}`;
            const hit = cache.get(key);
            if (hit.isHit) return hit.value;
            const formula = renderFormula(page, tex, isDisplayMath);
            cache.set(key, formula);
            return formula;
        },
    };
}

export function createFormulaCache(maxCount: number, maxChars: number): {
    get: (key: string) => { isHit: boolean; value: Formula | undefined };
    set: (key: string, formula: Formula | undefined) => void;
    countEntries: () => number;
    countChars: () => number;
} {
    const drawn = new Map<string, Formula | undefined>();
    let totalChars = 0;
    const measureEntry = (formula: Formula | undefined) => formula?.image.length ?? 0;

    return {
        get: (key) => {
            if (!drawn.has(key)) return { isHit: false, value: undefined };
            const value = drawn.get(key);
            drawn.delete(key);
            drawn.set(key, value);
            return { isHit: true, value };
        },
        set: (key, formula) => {
            if (drawn.has(key)) {
                totalChars -= measureEntry(drawn.get(key));
                drawn.delete(key);
            }
            const chars = measureEntry(formula);
            if (chars > maxChars || maxCount <= 0) return;
            while (drawn.size > 0 && (drawn.size >= maxCount || totalChars + chars > maxChars)) {
                const oldestKey = drawn.keys().next().value!;
                totalChars -= measureEntry(drawn.get(oldestKey));
                drawn.delete(oldestKey);
            }
            drawn.set(key, formula);
            totalChars += chars;
        },
        countEntries: () => drawn.size,
        countChars: () => totalChars,
    };
}

function renderFormula(page: ReturnType<typeof mathjax.document>, tex: string, isDisplayMath: boolean): Formula | undefined {
    if (tex.length > MAX_FORMULA_CHARS) return undefined;
    // An equation number would stretch the image to the width of a page that does not exist here, and a label may be used only once, which editing the formula breaks.
    const source = tex.replace(/\\label\{[^}]*\}/g, '').replace(/\\tag\*?\{([^}]*)\}/g, '\\qquad(\\text{$1})');
    let markup: string;
    let viewBox: string | undefined;
    try {
        const svg = adaptor.firstChild(page.convert(source, { display: isDisplayMath })) as Parameters<typeof adaptor.outerHTML>[0] | null;
        if (!svg || adaptor.kind(svg) !== 'svg') return undefined;
        // A formula is drawn in one color, so a box filled with another color would cover what is in it.
        markup = adaptor.outerHTML(svg).replace(/<rect[^>]* data-bgcolor="true"[^>]*><\/rect>/g, '');
        viewBox = adaptor.getAttribute(svg, 'viewBox');
    } catch {
        // MathJax reports bad TeX in its output, but a very deeply nested formula can still overflow the stack, which would stop everything else from being drawn.
        return undefined;
    }
    if (markup.includes('data-mjx-error') || !viewBox) return undefined;
    // MathJax draws 1000 units to the em and puts the baseline at 0.
    const [, top, width, height] = viewBox.split(' ').map((value: string) => Number(value) / 1000);
    if (!(width > 0 && height > 0)) return undefined;
    return {
        image: `data:image/svg+xml;base64,${Buffer.from(markup).toString('base64')}`,
        width,
        height,
        depth: height + top,
    };
}
