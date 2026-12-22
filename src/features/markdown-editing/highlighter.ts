import { type BundledLanguage, bundledLanguagesInfo, type BundledTheme, createHighlighter, type LanguageRegistration, type ThemeRegistration } from 'shiki';
import type { ColorTheme } from './theme.ts';

export interface CodeToken {
    from: number;
    to: number;
    color: string;
    isItalic: boolean;
    isBold: boolean;
}

export interface CodeHighlighter {
    foreground: string;
    background: string;
    highlight: (code: string, language: string) => CodeToken[];
    dispose: () => void;
}

type SupportedLanguage = BundledLanguage | 'cuda';

// Extends Shiki's C++ grammar with CUDA qualifiers, built-ins, types, and kernel launch syntax while skipping comments and strings.
const CUDA_GRAMMAR: LanguageRegistration = {
    name: 'cuda',
    scopeName: 'source.cuda-cpp',
    embeddedLangs: ['cpp'],
    patterns: [{ include: 'source.cpp' }],
    repository: {},
};

// Shiki's C++ rules match leading whitespace (\s*+), so injected rules also consume leading whitespace in an unscoped prefix to tie at the same offset and win via L:.
const CUDA_INJECTION: LanguageRegistration = {
    name: 'cuda-injection',
    scopeName: 'cuda.injection',
    injectTo: ['source.cuda-cpp'],
    injectionSelector: 'L:source.cuda-cpp -comment -string',
    patterns: [
        {
            match: '\\s*(?<!\\.)(?<!->)\\b(__global__|__device__|__host__|__shared__|__constant__|__managed__|__grid_constant__|__restrict__|__forceinline__|__noinline__|__launch_bounds__)\\b',
            captures: {
                '1': { name: 'storage.modifier.cuda' },
            },
        },
        {
            // Match plain, namespaced, and templated kernel names before <<< while leaving template arguments for source.cpp to color.
            match: '\\s*(?<!\\.)(?<!->)((?:::)?(?:[A-Za-z_][A-Za-z0-9_]*::)*)([A-Za-z_][A-Za-z0-9_]*)(?=\\s*(?:<(?:[^<>;{}()]++|\\([^()]*+\\)|<(?:[^<>;{}]++|<[^<>;{}]*+>)*+>)*+>\\s*)?<<<)',
            captures: {
                '1': {
                    patterns: [
                        { match: '::', name: 'punctuation.separator.scope-resolution.cpp' },
                        { match: '[A-Za-z_][A-Za-z0-9_]*', name: 'entity.name.scope-resolution.cpp' },
                    ],
                },
                '2': { name: 'entity.name.function.cuda' },
            },
        },
        {
            begin: '\\s*(<<<)',
            beginCaptures: {
                '1': { name: 'punctuation.section.angle-brackets.begin.cuda' },
            },
            end: '(>>>)|(?=;)',
            endCaptures: {
                '1': { name: 'punctuation.section.angle-brackets.end.cuda' },
            },
            patterns: [{ include: 'source.cpp' }],
        },
        {
            match: '\\s*(?<!\\.)(?<!->)\\b(threadIdx|blockIdx|blockDim|gridDim|warpSize)\\b',
            captures: {
                '1': { name: 'variable.language.cuda' },
            },
        },
        {
            match: '\\s*(?<!\\.)(?<!->)\\b(dim3|cudaError_t|cudaStream_t|cudaEvent_t|cudaDeviceProp|cudaMemcpyKind|half|half2|__half|__half2|__nv_bfloat16|__nv_bfloat162|(?:u?char|u?short|u?int|u?long|u?longlong|float|double)[1-4])\\b',
            captures: {
                '1': { name: 'entity.name.type.cuda' },
            },
        },
        {
            match: '\\s*(?<!\\.)(?<!->)\\b(__syncthreads(?:_count|_and|_or)?|__syncwarp|__threadfence(?:_block|_system)?|__shfl_(?:up_|down_|xor_)?sync|__ballot_sync|__any_sync|__all_sync|__activemask|atomic(?:Add|Sub|Exch|Min|Max|Inc|Dec|CAS|And|Or|Xor))\\b',
            captures: {
                '1': { name: 'support.function.cuda' },
            },
        },
    ],
    repository: {},
};

// Names people write after a fence that no bundled grammar declares.
export const EXTRA_NAMES: Record<string, SupportedLanguage> = {
    cu: 'cuda', cuh: 'cuda', 'cuda-cpp': 'cuda', 'cuda-c++': 'cuda', nvcc: 'cuda',
    py3: 'python', python3: 'python', pyi: 'python', pyx: 'python', cython: 'python',
    golang: 'go',
    h: 'c', opencl: 'c', cl: 'c',
    cc: 'cpp', cxx: 'cpp', hh: 'cpp', hpp: 'cpp', hxx: 'cpp', ipp: 'cpp', tpp: 'cpp', ino: 'cpp', metal: 'cpp', msl: 'cpp',
    ptx: 'asm', nasm: 'asm', masm: 'asm', gas: 'asm', x86: 'asm', x86asm: 'asm', x64: 'asm', arm: 'asm', armasm: 'asm', aarch64: 'asm', s: 'asm',
    ir: 'llvm', ll: 'llvm', wat: 'wasm', wast: 'wasm',
    vert: 'glsl', frag: 'glsl', comp: 'glsl', geom: 'glsl', fx: 'hlsl',
    sbatch: 'shellscript', slurm: 'shellscript', ksh: 'shellscript', csh: 'shellscript', tcsh: 'shellscript',
    mk: 'make', cmakelists: 'cmake', containerfile: 'docker',
    fortran: 'fortran-free-form', octave: 'matlab', rmd: 'markdown',
    postgres: 'sql', psql: 'sql', postgresql: 'sql', pgsql: 'sql', mysql: 'sql', sqlite: 'sql', sqlite3: 'sql', tsql: 'sql',
    sv: 'system-verilog', systemverilog: 'system-verilog', vhd: 'vhdl',
    cfg: 'ini', conf: 'ini', gitignore: 'ini', env: 'dotenv', ndjson: 'jsonl',
    svg: 'xml', xhtml: 'xml', htm: 'html', bib: 'bibtex', patch: 'diff',
    sol: 'solidity', ml: 'ocaml', mli: 'ocaml', ex: 'elixir', exs: 'elixir', pl: 'perl', dos: 'bat', rest: 'http',
    'obj-c': 'objective-c', objcpp: 'objective-cpp', gradle: 'groovy', scm: 'scheme', rkt: 'racket',
};

const BUNDLED_ALIASES = new Map<string, BundledLanguage>(
    bundledLanguagesInfo.flatMap(({ id, aliases }) => [
        [id, id as BundledLanguage],
        ...(aliases ?? []).map((alias): [string, BundledLanguage] => [alias, id as BundledLanguage]),
    ]),
);

export async function loadHighlighter(theme: ColorTheme, onLanguageLoaded: () => void, onError: (error: unknown) => void): Promise<CodeHighlighter> {
    const shiki = await createHighlighter({ themes: [theme as ThemeRegistration], langs: [] });
    const { fg, bg: background } = shiki.getTheme(theme.name);
    const foreground = fg.toLowerCase();
    const loaded = new Set<SupportedLanguage>();
    const loading = new Map<SupportedLanguage, Promise<void>>();
    const requested = new Set<SupportedLanguage>();
    const cache = new Map<string, CodeToken[]>();
    let isDisposed = false;

    const loadLanguage = (language: SupportedLanguage): Promise<void> => {
        let pending = loading.get(language);
        if (!pending) {
            pending = (language === 'cuda'
                ? loadLanguage('cpp').then(() => (isDisposed ? undefined : shiki.loadLanguage(CUDA_GRAMMAR, CUDA_INJECTION)))
                : shiki.loadLanguage(language)
            ).then(() => {
                if (!isDisposed) loaded.add(language);
            });
            loading.set(language, pending);
        }
        return pending;
    };

    const highlight = (code: string, name: string): CodeToken[] => {
        if (isDisposed) return [];
        const language = resolveLanguage(name);
        if (!language) return [];
        if (!loaded.has(language)) {
            if (!requested.has(language)) {
                requested.add(language);
                void loadLanguage(language).then(() => {
                    if (!isDisposed) onLanguageLoaded();
                }).catch((error) => {
                    if (!isDisposed) onError(error);
                });
            }
            return [];
        }

        const key = `${language}\n${code}`;
        let tokens = cache.get(key);
        if (!tokens) {
            tokens = shiki.codeToTokensBase(code, { lang: language as BundledLanguage, theme: theme.name as BundledTheme }).flat().flatMap(({ offset, content, color, fontStyle }) => (
                // Text in the plain color needs nothing drawn, which also leaves the editor's own bracket colors in place.
                content.trim() === '' || (color?.toLowerCase() === foreground && !fontStyle)
                    ? []
                    // Shiki packs font styles into bit flags: 1 is italic and 2 is bold.
                    : [{ from: offset, to: offset + content.length, color: color ?? foreground, isItalic: Boolean((fontStyle ?? 0) & 1), isBold: Boolean((fontStyle ?? 0) & 2) }]
            ));
            if (cache.size >= 200) cache.delete(cache.keys().next().value!);
            cache.set(key, tokens);
        }
        return tokens;
    };

    return {
        foreground,
        background,
        highlight,
        dispose: () => {
            if (isDisposed) return;
            isDisposed = true;
            cache.clear();
            loaded.clear();
            loading.clear();
            requested.clear();
            shiki.dispose();
        },
    };
}

function resolveLanguage(name: string): SupportedLanguage | undefined {
    const normalized = name.trim().toLowerCase();
    if (normalized === 'cuda') return 'cuda';
    if (Object.hasOwn(EXTRA_NAMES, normalized)) return EXTRA_NAMES[normalized];
    return BUNDLED_ALIASES.get(normalized);
}
