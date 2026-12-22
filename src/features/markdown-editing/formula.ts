import { liteAdaptor } from 'mathjax-full/js/adaptors/liteAdaptor.js';
import { RegisterHTMLHandler } from 'mathjax-full/js/handlers/html.js';
import { TeX } from 'mathjax-full/js/input/tex.js';
import { AllPackages } from 'mathjax-full/js/input/tex/AllPackages.js';
import { mathjax } from 'mathjax-full/js/mathjax.js';
import { SVG } from 'mathjax-full/js/output/svg.js';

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

// A command that one formula defines is there for all formulas of its file, and for no other file. MathJax keeps what it has once read, so every set of definitions has a MathJax of its own.
export function findFormulaRenderer(formulas: string[]): FormulaRenderer {
    const defining = formulas.filter((tex) => /\\(?:(?:re)?new(?:command|environment)|Declare[A-Z]\w+|definecolor|def|let)(?![a-z])/.test(tex));
    const definitions = defining.join('\n');
    const renderer = renderers.get(definitions) ?? createFormulaRenderer(definitions, defining);
    // The one that was asked for last goes last, and the first one goes.
    renderers.delete(definitions);
    renderers.set(definitions, renderer);
    if (renderers.size > 4) renderers.delete(renderers.keys().next().value!);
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
    size: () => number;
    chars: () => number;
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
        size: () => drawn.size,
        chars: () => totalChars,
    };
}

function renderFormula(page: ReturnType<typeof mathjax.document>, tex: string, isDisplayMath: boolean): Formula | undefined {
    // An equation number would stretch the image to the width of a page that does not exist here, and a label may be used only once, which editing the formula breaks.
    const source = tex.replace(/\\label\{[^}]*\}/g, '').replace(/\\tag\*?\{([^}]*)\}/g, '\\qquad(\\text{$1})');
    let svg: Parameters<typeof adaptor.outerHTML>[0];
    try {
        svg = adaptor.firstChild(page.convert(source, { display: isDisplayMath })) as typeof svg;
    } catch {
        // MathJax reports bad TeX in its output, but a very deeply nested formula can still overflow the stack, which would stop everything else from being drawn.
        return undefined;
    }
    // A formula is drawn in one color, so a box filled with another color would cover what is in it.
    const markup = adaptor.outerHTML(svg).replace(/<rect[^>]* data-bgcolor="true"[^>]*><\/rect>/g, '');
    if (markup.includes('data-mjx-error')) return undefined;
    // MathJax draws 1000 units to the em and puts the baseline at 0.
    const [, top, width, height] = adaptor.getAttribute(svg, 'viewBox').split(' ').map((value: string) => Number(value) / 1000);
    if (!(width > 0 && height > 0)) return undefined;
    return {
        image: `data:image/svg+xml;base64,${Buffer.from(markup).toString('base64')}`,
        width,
        height,
        depth: height + top,
    };
}
