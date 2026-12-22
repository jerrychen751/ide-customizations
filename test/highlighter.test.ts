import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bundledLanguages, bundledLanguagesInfo } from 'shiki';
import { type CodeToken, EXTRA_NAMES, loadHighlighter } from '../src/features/markdown-editing/highlighter.ts';
import type { ColorTheme } from '../src/features/markdown-editing/theme.ts';

const TEST_THEME: ColorTheme = {
    name: 'test-dark',
    type: 'dark',
    colors: {
        'editor.foreground': '#abb2bf',
        'editor.background': '#23272e',
    },
    tokenColors: [
        { scope: ['comment'], settings: { foreground: '#7f848e' } },
        { scope: ['string'], settings: { foreground: '#98c379' } },
        { scope: ['keyword', 'storage.type', 'storage.modifier'], settings: { foreground: '#c678dd' } },
        { scope: ['entity.name.function'], settings: { foreground: '#61afef' } },
        { scope: ['support.function'], settings: { foreground: '#56b6c2' } },
        { scope: ['variable.language', 'entity.name.type'], settings: { foreground: '#e5c07b' } },
        { scope: ['constant.numeric'], settings: { foreground: '#d19a66' } },
        { scope: ['punctuation.section.angle-brackets.begin.cuda', 'punctuation.section.angle-brackets.end.cuda'], settings: { foreground: '#ff79c6' } },
        { scope: ['markup.inserted'], settings: { foreground: '#98c379' } },
        { scope: ['markup.deleted'], settings: { foreground: '#e06c75' } },
    ],
};

async function highlightAfterLoad(code: string, language: string): Promise<CodeToken[]> {
    let resolveLoaded: (() => void) | undefined;
    const loaded = new Promise<void>((resolve) => {
        resolveLoaded = resolve;
    });
    const errors: unknown[] = [];
    const highlighter = await loadHighlighter(TEST_THEME, () => resolveLoaded?.(), (error) => errors.push(error));
    try {
        assert.deepEqual(highlighter.highlight(code, language), []);
        await loaded;
        assert.deepEqual(errors, []);
        return highlighter.highlight(code, language);
    } finally {
        highlighter.dispose();
    }
}

function findColor(code: string, tokens: CodeToken[], needle: string, startIndex = 0): string | undefined {
    const at = code.indexOf(needle, startIndex);
    assert.notEqual(at, -1, `needle not found: ${needle}`);
    return tokens.find((token) => token.from <= at && at + needle.length <= token.to)?.color.toLowerCase();
}

function flushTurn(): Promise<void> {
    return new Promise((resolve) => setImmediate(resolve));
}

test('highlights CUDA qualifiers, built-ins, types, intrinsics, and launches without coloring comments or strings', async () => {
    const code = [
        '// __global__ threadIdx dim3 kernel<float><<<1, 1>>>()',
        '/* __shared__ blockIdx cudaStream_t atomicAdd */',
        '__global__ __launch_bounds__(256, 2) void kernel(const float* __restrict__ a, half2 b, __nv_bfloat16 c, float4 d) {',
        '    const char* s = "__shared__ blockIdx kernel<float><<<1, 1>>>()";',
        '    __shared__ float tile[16];',
        '    __constant__ int lut[4];',
        '    cudaError_t err; cudaStream_t st; cudaEvent_t ev; cudaDeviceProp prop; cudaMemcpyKind kind;',
        '    int i = blockIdx.x * blockDim.x + threadIdx.x + gridDim.x + warpSize;',
        '    __syncthreads();',
        '    __syncwarp();',
        '    __threadfence_block();',
        '    atomicAdd(&tile[0], 1.0f);',
        '    dim3 gd(1, 1);',
        '    kernel <<< gd, gd >>>(a, b, c, d);',
        '}',
        'static __device__ __host__ __forceinline__ float helper(float x) { return x; }',
        '__managed__ int buf[4];',
        '__noinline__ __device__ void g(const __grid_constant__ int n) {}',
        'float y = obj.half + ptr->half;',
    ].join('\n');

    const tokens = await highlightAfterLoad(code, 'cuda');
    const bodyStart = code.indexOf('__global__', code.indexOf('\n'));
    const afterString = code.indexOf('\n    __shared__');

    assert.equal(findColor(code, tokens, '// __global__ threadIdx dim3 kernel<float><<<1, 1>>>()'), '#7f848e');
    assert.equal(findColor(code, tokens, '/* __shared__ blockIdx cudaStream_t atomicAdd */'), '#7f848e');
    assert.equal(findColor(code, tokens, '"__shared__ blockIdx kernel<float><<<1, 1>>>()"'), '#98c379');
    for (const qualifier of ['__global__', '__launch_bounds__', '__restrict__']) {
        assert.equal(findColor(code, tokens, qualifier, bodyStart), '#c678dd', qualifier);
    }
    for (const qualifier of ['__shared__', '__constant__', '__device__', '__host__', '__forceinline__', '__managed__', '__noinline__', '__grid_constant__']) {
        assert.equal(findColor(code, tokens, qualifier, afterString), '#c678dd', qualifier);
    }
    for (const builtin of ['blockIdx', 'blockDim', 'threadIdx', 'gridDim', 'warpSize']) {
        assert.equal(findColor(code, tokens, builtin, afterString), '#e5c07b', builtin);
    }
    for (const typeName of ['half2', '__nv_bfloat16', 'float4']) {
        assert.equal(findColor(code, tokens, typeName, bodyStart), '#e5c07b', typeName);
    }
    for (const typeName of ['cudaError_t', 'cudaStream_t', 'cudaEvent_t', 'cudaDeviceProp', 'cudaMemcpyKind', 'dim3']) {
        assert.equal(findColor(code, tokens, typeName, afterString), '#e5c07b', typeName);
    }
    for (const intrinsic of ['__syncthreads', '__syncwarp', '__threadfence_block', 'atomicAdd']) {
        assert.equal(findColor(code, tokens, intrinsic, afterString), '#56b6c2', intrinsic);
    }
    assert.equal(findColor(code, tokens, 'kernel', code.indexOf('kernel <<<')), '#61afef');
    assert.equal(findColor(code, tokens, '<<<', code.indexOf('kernel <<<')), '#ff79c6');
    assert.equal(findColor(code, tokens, '>>>', code.indexOf('kernel <<<')), '#ff79c6');
    assert.equal(findColor(code, tokens, 'half', code.indexOf('obj.half')), undefined);
    assert.equal(findColor(code, tokens, 'half', code.indexOf('ptr->half')), undefined);
});

test('highlights template, namespaced, and multi-line CUDA kernel launches without mis-coloring C++ templates', async () => {
    const code = [
        'void launch() {',
        '    kernel<float, 16><<<grid, block>>>(a, b);',
        '    ns::kernel<T><<<g, b, smem, stream>>>(a, b);',
        '    ns::sub::kernel<std::pair<int, float>, 16><<<dim3(4, 4), dim3(16, 16)>>>(a);',
        '    brace_kernel<<<dim3{4, 4}, dim3{16, 16}>>>(a);',
        '    init_kernel<float><<<{4, 4}, {16, 16}>>>(a);',
        '    ::global_kernel<(1 << 2)><<<grid, block>>>(a);',
        '    multiline_kernel<float><<<',
        '        grid,',
        '        block',
        '    >>>(a);',
        '    a = b < c; k1<<<g, b>>>(); k2<<<g, b>>>();',
        '    std::vector<std::vector<std::vector<int>>> nested;',
        '}',
    ].join('\n');

    const tokens = await highlightAfterLoad(code, 'cuda');

    assert.equal(findColor(code, tokens, 'kernel', code.indexOf('kernel<float')), '#61afef');
    assert.equal(findColor(code, tokens, 'float', code.indexOf('kernel<float')), '#c678dd');
    assert.equal(findColor(code, tokens, '16', code.indexOf('kernel<float')), '#d19a66');
    assert.equal(findColor(code, tokens, '<<<', code.indexOf('kernel<float')), '#ff79c6');
    assert.equal(findColor(code, tokens, '>>>', code.indexOf('kernel<float')), '#ff79c6');

    assert.equal(findColor(code, tokens, 'kernel', code.indexOf('ns::kernel')), '#61afef');
    assert.equal(findColor(code, tokens, 'kernel', code.indexOf('ns::sub::kernel')), '#61afef');
    assert.equal(findColor(code, tokens, 'dim3', code.indexOf('dim3(4, 4)')), '#e5c07b');
    assert.equal(findColor(code, tokens, 'brace_kernel', code.indexOf('brace_kernel')), '#61afef');
    assert.equal(findColor(code, tokens, 'dim3', code.indexOf('dim3{4, 4}')), '#e5c07b');
    assert.equal(findColor(code, tokens, '>>>', code.indexOf('dim3{16, 16}>>>')), '#ff79c6');
    assert.equal(findColor(code, tokens, 'init_kernel', code.indexOf('init_kernel')), '#61afef');
    assert.equal(findColor(code, tokens, '<<<', code.indexOf('init_kernel<float><<<')), '#ff79c6');
    assert.equal(findColor(code, tokens, '>>>', code.indexOf('{16, 16}>>>')), '#ff79c6');
    assert.equal(findColor(code, tokens, 'global_kernel', code.indexOf('::global_kernel')), '#61afef');
    assert.equal(findColor(code, tokens, 'multiline_kernel', code.indexOf('multiline_kernel')), '#61afef');
    assert.equal(findColor(code, tokens, '>>>', code.indexOf('    >>>(a);')), '#ff79c6');

    assert.equal(findColor(code, tokens, 'b', code.indexOf('a = b < c')), undefined);
    assert.equal(findColor(code, tokens, 'k1', code.indexOf('k1<<<')), '#61afef');
    assert.equal(findColor(code, tokens, 'k2', code.indexOf('k2<<<')), '#61afef');
    assert.notEqual(findColor(code, tokens, '>>>', code.indexOf('int>>>')), '#ff79c6');
});

test('deduplicates concurrent cpp and cuda loads in either order and reuses loaded cpp dependency', async () => {
    const cppCode = 'int main() { return 0; }';
    const cudaCode = '__global__ void k() { __syncthreads(); }';

    // Concurrent cpp + cuda loads in both orders, including Shiki alias c++ and EXTRA_NAMES alias cu.
    const pairs: [[string, string], [string, string]][] = [
        [[cppCode, 'cpp'], [cudaCode, 'cuda']],
        [[cudaCode, 'cuda'], [cppCode, 'cpp']],
        [[cppCode, 'c++'], [cudaCode, 'cu']],
    ];
    for (const [[firstCode, firstLang], [secondCode, secondLang]] of pairs) {
        let loads = 0;
        let resolveAll: (() => void) | undefined;
        const bothLoaded = new Promise<void>((resolve) => {
            resolveAll = resolve;
        });
        const errors: unknown[] = [];
        const highlighter = await loadHighlighter(TEST_THEME, () => {
            loads++;
            if (loads === 2) resolveAll?.();
        }, (error) => errors.push(error));
        try {
            assert.deepEqual(highlighter.highlight(firstCode, firstLang), []);
            assert.deepEqual(highlighter.highlight(secondCode, secondLang), []);
            await bothLoaded;
            await flushTurn();
            assert.equal(loads, 2);
            assert.deepEqual(errors, []);
            assert.ok(highlighter.highlight(cppCode, 'cpp').length > 0);
            assert.ok(highlighter.highlight(cudaCode, 'cuda').length > 0);
        } finally {
            highlighter.dispose();
        }
    }

    // Loading cuda alone marks its cpp dependency ready without firing a second load callback.
    let loads = 0;
    let resolveCuda: (() => void) | undefined;
    const cudaLoaded = new Promise<void>((resolve) => {
        resolveCuda = resolve;
    });
    const errors: unknown[] = [];
    const highlighter = await loadHighlighter(TEST_THEME, () => {
        loads++;
        resolveCuda?.();
    }, (error) => errors.push(error));
    try {
        assert.deepEqual(highlighter.highlight(cudaCode, 'cuda'), []);
        await cudaLoaded;
        await flushTurn();
        assert.equal(loads, 1);
        assert.ok(highlighter.highlight(cppCode, 'cpp').length > 0);
        assert.equal(loads, 1);
        assert.deepEqual(errors, []);
    } finally {
        highlighter.dispose();
    }
});

test('disposing during in-flight language loads suppresses callbacks, errors, and unhandled rejections', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
        // Immediate disposal while cpp/cuda and python loads are in flight.
        {
            const errors: unknown[] = [];
            let loads = 0;
            const highlighter = await loadHighlighter(TEST_THEME, () => { loads++; }, (error) => errors.push(error));
            assert.deepEqual(highlighter.highlight('__global__ void f() {}', 'cuda'), []);
            assert.deepEqual(highlighter.highlight('def f(): return 1', 'python'), []);
            highlighter.dispose();
            highlighter.dispose();
            await Promise.all([bundledLanguages.cpp(), bundledLanguages.python()]);
            await flushTurn();
            await flushTurn();
            assert.equal(loads, 0);
            assert.deepEqual(errors, []);
            assert.deepEqual(highlighter.highlight('__global__ void f() {}', 'cuda'), []);
        }

        // Mid-chain disposal right after cpp resolves while cuda grammar registration is next.
        {
            const errors: unknown[] = [];
            let loads = 0;
            let resolveCpp: (() => void) | undefined;
            const cppDone = new Promise<void>((resolve) => {
                resolveCpp = resolve;
            });
            const highlighter = await loadHighlighter(TEST_THEME, () => {
                loads++;
                if (loads === 1) {
                    highlighter.dispose();
                    resolveCpp?.();
                }
            }, (error) => errors.push(error));
            assert.deepEqual(highlighter.highlight('int main() { return 0; }', 'cpp'), []);
            assert.deepEqual(highlighter.highlight('__global__ void f() {}', 'cuda'), []);
            await cppDone;
            await flushTurn();
            await flushTurn();
            assert.equal(loads, 1);
            assert.deepEqual(errors, []);
        }

        assert.deepEqual(unhandled, []);
    } finally {
        process.off('unhandledRejection', onUnhandled);
    }
});

test('every EXTRA_NAMES entry maps a non-bundled alias to cuda or a canonical Shiki bundled language', () => {
    const canonicalIds = new Set(bundledLanguagesInfo.map(({ id }) => id));
    for (const [alias, target] of Object.entries(EXTRA_NAMES)) {
        assert.equal(alias, alias.trim().toLowerCase(), `alias should be lowercase and trimmed: ${alias}`);
        assert.equal(alias in bundledLanguages, false, `redundant alias already in bundledLanguages: ${alias}`);
        assert.ok(target === 'cuda' || canonicalIds.has(target), `invalid or non-canonical target ${target} for ${alias}`);
    }
});

test('supports CUDA aliases, C++, and other common fence aliases', async () => {
    const cases: [string, string][] = [
        ['CU', '__device__ int f(int x) { return x; }'],
        ['cuda-cpp', '__global__ void k() {}'],
        ['cuda-c++', '__global__ void k() {}'],
        ['cpp', 'int main() { return 0; }'],
        ['c++', 'int main() { return 0; }'],
        ['hxx', 'struct S { int x; };'],
        ['metal', 'kernel void k(device float* a) {}'],
        ['opencl', 'int f(int x) { return x + 1; }'],
        ['ptx', 'mov.u32 %r1, %tid.x;'],
        ['wat', '(module (func (export "f") (result i32) i32.const 1))'],
        ['sbatch', 'echo "hello"'],
        ['fortran', 'program main\nend program'],
        ['systemverilog', 'module m; endmodule'],
        ['postgresql', 'SELECT 1 FROM t;'],
        ['env', 'FOO=bar'],
        ['patch', '+added line\n-removed line'],
        ['py3', 'def f(x): return x + 1'],
    ];

    for (const [language, code] of cases) {
        const tokens = await highlightAfterLoad(code, language);
        assert.ok(tokens.length > 0, `expected tokens for ${language}`);
    }
});

test('returns empty tokens for unknown or prototype property names and ignores calls after dispose', async () => {
    const errors: unknown[] = [];
    let loads = 0;
    const highlighter = await loadHighlighter(TEST_THEME, () => { loads++; }, (error) => errors.push(error));
    assert.deepEqual(highlighter.highlight('abc', 'not-a-real-language'), []);
    assert.deepEqual(highlighter.highlight('abc', 'constructor'), []);
    assert.deepEqual(highlighter.highlight('abc', 'toString'), []);
    highlighter.dispose();
    assert.deepEqual(highlighter.highlight('__global__ void f() {}', 'cuda'), []);
    assert.deepEqual(errors, []);
    assert.equal(loads, 0);
});

test('strips zero-padded textbook line numbers in cuda and cpp blocks and maps code tokens to exact original offsets', async () => {
    const code = [
        ' 01  __global__ void foo_kernel(float* a, float* b, unsigned int M, unsigned int N) {',
        ' 02      unsigned int row = blockIdx.y*blockDim.y + threadIdx.y;',
        ' 03      unsigned int col = blockIdx.x*blockDim.x + threadIdx.x;',
        ' 04      if(row < M && col < N) {',
        ' 05          b[row*N + col] = a[row*N + col]/2.1f + 4.8f;',
        ' 06      }',
        ' 07  }',
        ' 08  void foo(float* a_d, float* b_d) {',
        ' 09      unsigned int M = 150;',
        ' 10      unsigned int N = 300;',
        ' 11      dim3 bd(16, 32);',
        ' 12      dim3 gd((N - 1)/16 + 1, (M - 1)/32 + 1);',
        ' 13      foo_kernel <<< gd, bd >>>(a_d, b_d, M, N);',
        ' 14  }',
    ].join('\n');

    for (const language of ['cuda', 'cpp'] as const) {
        const tokens = await highlightAfterLoad(code, language);
        // Tokens must be strictly ordered so locateTokens can advance monotonically across pieces.
        for (let i = 1; i < tokens.length; i++) {
            assert.ok(tokens[i - 1].to <= tokens[i].from, `tokens overlap or out of order at ${i} in ${language}`);
        }

        const lines = code.split('\n');
        let lineStart = 0;
        for (let i = 0; i < lines.length; i++) {
            const label = String(i + 1).padStart(2, '0');
            const from = lineStart + 1;
            const to = from + 2;
            const numToken = tokens.find((token) => token.from === from && token.to === to);
            assert.deepEqual(numToken, { from, to, color: '#abb2bf', isItalic: false, isBold: false }, `line ${label} in ${language}`);
            lineStart += lines[i].length + 1;
        }

        // Verify code tokens align at exact original offsets in the unstripped string.
        assert.equal(findColor(code, tokens, 'void', code.indexOf('void foo_kernel')), '#c678dd');
        assert.equal(findColor(code, tokens, 'foo_kernel', code.indexOf('void foo_kernel')), '#61afef');
        assert.equal(findColor(code, tokens, 'bd', code.indexOf('dim3 bd')), '#61afef');
        assert.equal(findColor(code, tokens, 'gd', code.indexOf('dim3 gd')), '#61afef');
        assert.equal(findColor(code, tokens, '150'), '#d19a66');
        assert.equal(findColor(code, tokens, '300'), '#d19a66');
        if (language === 'cuda') {
            assert.equal(findColor(code, tokens, '__global__'), '#c678dd');
            assert.equal(findColor(code, tokens, 'blockIdx'), '#e5c07b');
            assert.equal(findColor(code, tokens, 'blockDim'), '#e5c07b');
            assert.equal(findColor(code, tokens, 'threadIdx'), '#e5c07b');
            assert.equal(findColor(code, tokens, 'dim3', code.indexOf('dim3 bd')), '#e5c07b');
            assert.equal(findColor(code, tokens, 'foo_kernel', code.indexOf('foo_kernel <<<')), '#61afef');
            assert.equal(findColor(code, tokens, '<<<', code.indexOf('foo_kernel <<<')), '#ff79c6');
            assert.equal(findColor(code, tokens, '>>>', code.indexOf('foo_kernel <<<')), '#ff79c6');
        }
    }
});

test('handles right-aligned line numbers, numbered blank lines, CRLF endings, and Python indentation', async () => {
    // Right-aligned 9 -> 10 with numbered blank line and CRLF endings.
    const crlfCpp = [
        ' 9  void f() {',
        '10',
        '11      return;',
        '12  }',
    ].join('\r\n');
    const cppTokens = await highlightAfterLoad(crlfCpp, 'cpp');
    for (const [needle, expectedFrom] of [['9', 1], ['10', crlfCpp.indexOf('10')], ['11', crlfCpp.indexOf('11')], ['12', crlfCpp.indexOf('12')]] as const) {
        assert.deepEqual(
            cppTokens.find((token) => token.from === expectedFrom && token.to === expectedFrom + needle.length),
            { from: expectedFrom, to: expectedFrom + needle.length, color: '#abb2bf', isItalic: false, isBold: false },
        );
    }
    assert.equal(findColor(crlfCpp, cppTokens, 'void'), '#c678dd');
    assert.equal(findColor(crlfCpp, cppTokens, 'return'), '#c678dd');

    // Blank numbered line with trailing spaces in LF code.
    const blankNumbered = '01  void f() {\n02  \n03      return;\n04  }';
    const blankTokens = await highlightAfterLoad(blankNumbered, 'cpp');
    const at02 = blankNumbered.indexOf('02');
    assert.deepEqual(
        blankTokens.find((token) => token.from === at02 && token.to === at02 + 2),
        { from: at02, to: at02 + 2, color: '#abb2bf', isItalic: false, isBold: false },
    );
    assert.equal(findColor(blankNumbered, blankTokens, 'return'), '#c678dd');

    // Python relative indentation preserved after stripping minSeparator.
    const pyCode = '01  def f():\n02      if True:\n03          return 1';
    const pyTokens = await highlightAfterLoad(pyCode, 'python');
    for (const label of ['01', '02', '03']) {
        const at = pyCode.indexOf(label);
        assert.deepEqual(pyTokens.find((token) => token.from === at && token.to === at + 2), { from: at, to: at + 2, color: '#abb2bf', isItalic: false, isBold: false });
    }
    assert.equal(findColor(pyCode, pyTokens, 'def'), '#c678dd');
    assert.equal(findColor(pyCode, pyTokens, 'f', pyCode.indexOf('f():')), '#61afef');
    assert.equal(findColor(pyCode, pyTokens, 'if'), '#c678dd');
    assert.equal(findColor(pyCode, pyTokens, 'return'), '#c678dd');
    assert.equal(findColor(pyCode, pyTokens, '1', pyCode.indexOf('return')), '#d19a66');
});

test('does not strip line numbers for non-matching sequences, numeric data, colons, markdown, or diff', async () => {
    const cases: { name: string; language: string; code: string; digitAt: number; expectedColor: string | undefined }[] = [
        { name: 'single numbered line', language: 'cpp', code: '01  int x = 1;', digitAt: 1, expectedColor: '#d19a66' },
        { name: 'non-consecutive numbers', language: 'cpp', code: '1  int a = 0;\n3  int b = 0;', digitAt: 0, expectedColor: '#d19a66' },
        { name: 'pure number list', language: 'cpp', code: '1\n2\n3', digitAt: 0, expectedColor: '#d19a66' },
        { name: 'numeric matrix', language: 'cpp', code: '1 2 3\n2 4 6\n3 6 9', digitAt: 0, expectedColor: '#d19a66' },
        { name: 'colon syntax', language: 'yaml', code: '1: value\n2: value', digitAt: 0, expectedColor: '#d19a66' },
    ];
    for (const { name, language, code, digitAt, expectedColor } of cases) {
        const tokens = await highlightAfterLoad(code, language);
        const tok = tokens.find((token) => token.from <= digitAt && digitAt < token.to);
        assert.equal(tok?.color.toLowerCase(), expectedColor, name);
    }

    // Markdown and diff skip line-number stripping (never emit plain-foreground prefix overrides).
    const mdTokens = await highlightAfterLoad('01  # Heading\n02  body', 'markdown');
    assert.equal(mdTokens.some((token) => token.from === 0 && token.to === 2 && token.color === '#abb2bf'), false);
    const diffTokens = await highlightAfterLoad('01  +added\n02  -removed', 'diff');
    assert.equal(diffTokens.some((token) => token.from === 0 && token.to === 2 && token.color === '#abb2bf'), false);
});
