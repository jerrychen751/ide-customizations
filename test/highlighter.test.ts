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
