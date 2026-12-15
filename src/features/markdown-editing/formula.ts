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

const adaptor = liteAdaptor();
RegisterHTMLHandler(adaptor);
const page = mathjax.document('', {
    // Without noundefined, an unknown command is an error instead of red text, so the source stays in view.
    InputJax: new TeX({ packages: AllPackages.filter((name) => name !== 'noundefined') }),
    OutputJax: new SVG({ fontCache: 'local' }),
});

export function renderFormula(tex: string, isDisplayMath: boolean): Formula | undefined {
    // An equation number would stretch the image to the width of a page that does not exist here, and a label may be used only once, which editing the formula breaks.
    const source = tex.replace(/\\label\{[^}]*\}/g, '').replace(/\\tag\*?\{([^}]*)\}/g, '\\qquad(\\text{$1})');
    let svg: Parameters<typeof adaptor.outerHTML>[0];
    try {
        svg = adaptor.firstChild(page.convert(source, { display: isDisplayMath })) as typeof svg;
    } catch {
        // MathJax reports bad TeX in its output, but a very deeply nested formula can still overflow the stack, which would stop everything else from being drawn.
        return undefined;
    }
    const markup = adaptor.outerHTML(svg);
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
