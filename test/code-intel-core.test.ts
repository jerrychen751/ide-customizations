import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { classifyFindings, type RawFinding, removeVirtualNames } from '../src/features/markdown-code-intel/core/classify.ts';
import { findCodeBlocks } from '../src/features/markdown-code-intel/core/fences.ts';
import { findProgram, locateServer } from '../src/features/markdown-code-intel/core/locate.ts';
import { startServerProcess } from '../src/features/markdown-code-intel/core/process.ts';
import { addOrigin, isSameSnippet, toFileUri, toPath } from '../src/features/markdown-code-intel/core/servers.ts';
import { createCodeIntelService } from '../src/features/markdown-code-intel/core/service.ts';
import { buildVirtualDocuments, toNotePosition, toNoteRange, toVirtualPosition, type VirtualDocument } from '../src/features/markdown-code-intel/core/virtual.ts';

function buildOne(note: string): VirtualDocument {
    const documents = buildVirtualDocuments(note, true);
    assert.equal(documents.length, 1);
    return documents[0]!;
}

function buildFenced(name: string, code: string): VirtualDocument {
    return buildOne(`\`\`\`${name}\n${code}\n\`\`\``);
}

// The code as the server sees it, with "+" in front of each added line and the standard headers left out together with what keeps their names apart.
function showLines({ lines }: VirtualDocument): string[] {
    return lines.filter(({ source, text }) => source || !/^#(?:include|define|undef|if __has_include)\b|^#endif$/.test(text)).map(({ source, text }) => (source ? text : `+${text}`));
}

function report(code: string | undefined, line: number, from: number, to: number, changes: Partial<RawFinding> = {}): RawFinding {
    return { range: { start: { line, character: from }, end: { line, character: to } }, severity: 'error', code, message: 'Message', isUnnecessary: false, related: [], ...changes };
}

const FIXTURES: Record<string, { note: string; codeLines: Record<number, string> }> = {
    plain: { note: 'Text\n\n```cpp\nint main() {\n  return 0;\n}\n```\nMore', codeLines: { 3: 'int main() {', 4: '  return 0;', 5: '}' } },
    quoted: { note: '> [!note]\n> ```py\n> x = 1\n>\n>   # deeper\n>y = 2\n> ```', codeLines: { 2: 'x = 1', 3: '', 4: '  # deeper', 5: 'y = 2' } },
    'nested quote': { note: '> > ```js\n> > let a;\n> > ```', codeLines: { 1: 'let a;' } },
    'list item': { note: '- Item\n\n  ```ts\n  let a = 1;\n    let b = 2;\n\n  ```\n- Next', codeLines: { 3: 'let a = 1;', 4: '  let b = 2;', 5: '' } },
    'fence on the list marker': { note: '1. ```c\n   int x;\n\n   int y;\n   ```', codeLines: { 1: 'int x;', 2: '', 3: 'int y;' } },
    'indented fence with less indented code': { note: '  ```c\n  int x;\nint y;\n ```', codeLines: { 1: 'int x;', 2: 'int y;' } },
    'tab-indented list': { note: '- Item\n\t```python\n\tx = 1\n\tif x:\n\t\ty = 2\n\t```', codeLines: { 2: 'x = 1', 3: 'if x:', 4: '\ty = 2' } },
    'list in a quote': { note: '> - ```js\n>   let a;\n>   ```', codeLines: { 1: 'let a;' } },
    'line numbers': { note: '```cuda\n09  __global__ void k() {\n10\n11      return;\n12  }\n```', codeLines: { 1: '__global__ void k() {', 2: '', 3: '    return;', 4: '}' } },
    'line numbers with a blank line between them': { note: '```c\n8  int a = 1;\n\n9  int b = 2;\n```', codeLines: { 1: 'int a = 1;', 2: '', 3: 'int b = 2;' } },
    'line numbers that get longer': { note: '```c\n9  int a = 1;\n10  int b = 2;\n```', codeLines: { 1: 'int a = 1;', 2: 'int b = 2;' } },
    'line numbers in a quote': { note: '> ```cpp\n> 1 int f() {\n> 2   return 1;\n> 3 }\n> ```', codeLines: { 1: 'int f() {', 2: '  return 1;', 3: '}' } },
    'Windows line ends': { note: 'A\r\n```python\r\nx = 1\r\n\r\ny = x\r\n```\r\nB', codeLines: { 2: 'x = 1', 3: '', 4: 'y = x' } },
    emoji: { note: '```js\nconst s = "👩‍💻é"; s.at(0);\n```', codeLines: { 1: 'const s = "👩‍💻é"; s.at(0);' } },
    wrapped: { note: '```cuda\n#include <vector>\nfloat* d;\ncudaMalloc(&d, 4);\n__global__ void k() {}\n```', codeLines: { 1: '#include <vector>', 2: 'float* d;', 3: 'cudaMalloc(&d, 4);', 4: '__global__ void k() {}' } },
    'several blocks': { note: '```python\nimport math\n```\nProse\n~~~py title="b.py"\nmath.pi\n~~~', codeLines: { 1: 'import math', 5: 'math.pi' } },
    'raise above another block': { note: '```python\nraise ValueError(1)\n```\n```python\nx = 1\n```', codeLines: { 1: 'raise ValueError(1)', 4: 'x = 1' } },
    'tab behind a quote mark': { note: '> ```py\n> if x:\n>\ty = 1\n> ```', codeLines: { 1: 'if x:', 2: '\ty = 1' } },
    'tab behind a quote mark, before the fence': { note: '>\t```c\n>\tint x;\n>\t\tint y;\n>\t```', codeLines: { 1: 'int x;', 2: '\tint y;' } },
    'tab wider than the list': { note: '- ```py\n  if x:\n\ty = 1\n  ```', codeLines: { 1: 'if x:', 2: '\ty = 1' } },
    'endless loop above another block': { note: '```python\nwhile True:\n    x = 1\n```\n```python\ny = 1\n```', codeLines: { 1: 'while True:', 2: '    x = 1', 5: 'y = 1' } },
    'indented Python below a comment': { note: '```python\n# Scales\n    def f(self):\n        return 1\n```', codeLines: { 1: '# Scales', 2: 'def f(self):', 3: '    return 1' } },
    'Python that starts further in than it goes on': { note: '```python\n        return 1\n    x = 2\n```', codeLines: { 1: '    return 1', 2: 'x = 2' } },
    'indented JavaScript': { note: '```js\n    const a = 1;\n    if (a) {\n      a;\n    }\n```', codeLines: { 1: 'const a = 1;', 2: 'if (a) {', 3: '  a;', 4: '}' } },
    'indented Python': { note: '```python\n    def f(self):\n\n        return 1\n```', codeLines: { 1: 'def f(self):', 2: '', 3: '    return 1' } },
};

for (const [name, { note, codeLines }] of Object.entries(FIXTURES)) {
    test(`maps every position of a block back to itself: ${name}`, () => {
        const document = buildOne(note);
        const noteLines = note.split(/\r?\n/);
        for (const [line, text] of noteLines.entries()) {
            const code = codeLines[line];
            const start = code === undefined ? Infinity : text.length - code.length;
            for (let character = 0; character <= text.length + 1; character++) {
                const position = { line, character };
                const virtual = toVirtualPosition(document, position);
                if (character < start || character > text.length) {
                    assert.equal(virtual, null, `${line}:${character} is not code`);
                    continue;
                }
                assert(virtual, `${line}:${character} is code`);
                assert.equal(document.text.split('\n')[virtual.line]!.slice(virtual.character), text.slice(character));
                assert.deepEqual(toNotePosition(document, virtual), position);
            }
        }
        for (const [line, { source }] of document.lines.entries()) if (!source) assert.equal(toNotePosition(document, { line, character: 0 }), null);
        assert.equal(document.lines.filter(({ source }) => source).length, Object.keys(codeLines).length);
    });
}

test('knows every name of the six languages, in any case and with text behind it', () => {
    const names = {
        cu: ['cuda', 'cu', 'cuh', 'cuda-cpp', 'cuda-c++', 'nvcc', 'CUDA'],
        cpp: ['cpp', 'c++', 'cc', 'cxx', 'hpp', 'hxx', 'hh', 'C++', 'cpp title="a.cpp"', 'cpp{1,3}', 'cpp:main.cpp'],
        c: ['c', 'h'],
        py: ['python', 'py', 'py3', 'python3', 'Python'],
        ts: ['typescript', 'ts'],
        tsx: ['tsx'],
        js: ['javascript', 'js', 'mjs', 'cjs'],
        jsx: ['jsx'],
    };
    for (const [extension, fences] of Object.entries(names)) for (const fence of fences) assert.equal(findCodeBlocks(`\`\`\`${fence}\nx\n\`\`\``)[0]?.extension, extension, fence);
    for (const fence of ['', 'output', 'pseudo', 'no_lint', 'json', 'bash', 'constructor', '__proto__']) assert.deepEqual(findCodeBlocks(`\`\`\`${fence}\nx\n\`\`\``), [], fence);
});

test('finds blocks where Markdown does', () => {
    const read = (note: string) => findCodeBlocks(note).map(({ lines }) => lines.map(({ text }) => text));
    assert.deepEqual(read('```js\nopen'), [], 'a block without an end is still being typed');
    assert.deepEqual(read('Run ```js x``` now'), []);
    assert.deepEqual(read('```js npm install```\ntext\n```js\na\n```'), [['a']]);
    assert.deepEqual(read('````js\n```\na\n````'), [['```', 'a']], 'a shorter fence is code');
    assert.deepEqual(read('```js\na\n`````\n```js\nb\n```'), [['a'], ['b']], 'a longer fence closes the block');
    assert.deepEqual(read('```js\na\n~~~\n```'), [['a', '~~~']], 'the other kind of fence is code');
    assert.deepEqual(read('```js\na\n    ```\n```'), [['a', '    ```']], 'an indented fence is code');
    assert.deepEqual(read('> ```js\n> a\nprose\n```js\nb\n```'), [['a'], ['b']], 'leaving the quote ends the block');
    assert.deepEqual(read('- ```js\n  a\nprose'), [['a']], 'leaving the list ends the block');
    for (const marker of ['*', '+', '1)']) assert.deepEqual(read(`${marker} \`\`\`js\n${' '.repeat(marker.length + 1)}a\n${' '.repeat(marker.length + 1)}\`\`\`\nprose`), [['a']], marker);
    assert.deepEqual(read('``` js\na\n``` \nprose'), [['a']], 'spaces around the name and behind the end');
    assert.deepEqual(read('```js\n\n  \n```'), [], 'an empty block needs no server');
    assert.deepEqual(read('<!-- hidden\n```js\na\n```\n-->\n```js\nb\n```\n<!-- one line -->\n```js\nc\n```'), [['b'], ['c']], 'a comment has no blocks');
    assert.deepEqual(read('> <!-- hidden\n> ```js\n> a\n> ```\n> -->\n> ```js\n> b\n> ```'), [['b']], 'a comment in a quote');
    assert.deepEqual(read('```js\n<!--\na\n```'), [['<!--', 'a']]);
});

test('keeps complete definitions as they are, and hoists them above bare statements', () => {
    const unwrapped = [
        '__global__ void k(float* x) {\n  x[threadIdx.x] = 1;\n}',
        '__global__ void k(float* x);',
        '__device__ int counter;\nint main() {\n}',
        'struct P {\n  int x;\n} p;\nP q = {1};',
        'template <typename T>\nT add(T a, T b) {\n  return a + b;\n}',
        'namespace a {\nint x;\n}',
        'Foo::Foo(int x) : x_(x), y_{1} {\n}\nbool operator==(const P& a, const P& b) {\n  return true;\n}',
        'auto f() -> int {\n  return 1;\n}',
        '#include <vector>\n#define N 3\nusing std::vector;',
        '#define SWAP(a, b) \\\n  foo(a); \\\n  foo(b)\nint main() {\n}',
        '#ifdef A\nint f() {\n}\n#if B\n#endif\nint g() {\n}\n#endif',
        'struct P {\n  int x;\n}\n;\nint f() {\n}',
        'int f() try {\n}\ncatch (...) {\n}',
    ];
    for (const code of unwrapped) assert.deepEqual(showLines(buildFenced('cuda', code)), code.split('\n'));
    assert.deepEqual(showLines(buildFenced('cuda', 'const int N = 3;\n__global__ void k(int* a) {\n  a[0] = N;\n}\nint* d;\ncudaMalloc(&d, N);\n#include <vector>\nusing namespace std;\nk<<<1, 1>>>(d);')), [
        'const int N = 3;', '__global__ void k(int* a) {', '  a[0] = N;', '}', '#include <vector>', 'using namespace std;',
        '+void __md_snippet__() {', 'int* d;', 'cudaMalloc(&d, N);', 'k<<<1, 1>>>(d);', '+}',
    ]);
    assert.deepEqual(showLines(buildFenced('cpp', '#define SIZE 4\n#include <array>\nint counter = 0;\nfoo();\nint limit = SIZE;\nint next() {\n  return ++counter;\n}\nnext();')), [
        '#define SIZE 4', '#include <array>', 'int counter = 0;', 'int next() {', '  return ++counter;', '}',
        '+void __md_snippet__() {', 'foo();', 'int limit = SIZE;', 'next();', '+}',
    ], 'only what the code outside uses goes with it');
    assert.deepEqual(showLines(buildFenced('cpp', "int n = 1'000;\nint twice(int x) {\n  return 2 * x;\n}\nfoo(twice(n));")), [
        'int twice(int x) {', '  return 2 * x;', '}', '+void __md_snippet__() {', "int n = 1'000;", 'foo(twice(n));', '+}',
    ], 'a quote mark inside a number starts no text');
    assert.deepEqual(showLines(buildFenced('cpp', '#define LIST ITEM(a)\n#define ITEM(x) x,\nenum E { LIST };\n#undef ITEM\n#define ITEM(x) #x,\nfoo(LIST);')), [
        '#define LIST ITEM(a)', '#define ITEM(x) x,', 'enum E { LIST };', '+void __md_snippet__() {', '#undef ITEM', '#define ITEM(x) #x,', 'foo(LIST);', '+}',
    ], 'macros keep their order');
    assert.deepEqual(showLines(buildFenced('cuda', '__device__ int twice(int x) {\n  return 2 * x;\n}\nint y = twice(2);')), [
        '__device__ int twice(int x) {', '  return 2 * x;', '}', '+__device__ void __md_snippet__() {', 'int y = twice(2);', '+}',
    ], 'only device code can call a device function');
    assert.deepEqual(showLines(buildFenced('cpp', '#ifdef A\nfor (;;) {\n#else\n#if B\n#else\n#endif\nwhile (a) {\n#endif\n  foo();\n}')).at(-1), '+}', 'only the first branch opens the brace');
    assert.deepEqual(showLines(buildFenced('cuda', '__host__ __device__ int twice(int x) {\n  return 2 * x;\n}\nfoo(twice(2));')).at(-3), '+void __md_snippet__() {', 'both kinds of code can call this one');
    assert.deepEqual(showLines(buildFenced('cpp', '#ifdef A\n#include <vector>\n#endif\nfoo();')), ['#ifdef A', '#include <vector>', '#endif', '+void __md_snippet__() {', 'foo();', '+}']);
    const wrapped: [string, string][] = [
        ['#pragma omp parallel for\nfor (;;) {\n}', 'a pragma stays with its loop'],
        ['#ifdef A\nfoo();\n#else\nbar();\n#endif', 'a conditional with statements'],
        ['#if A\n#if B\n#endif\nfoo();\n#endif\nbar();', 'a nested conditional'],
        ['FOR(i, n) {\n  foo();\n}', 'a macro that starts a loop'],
        ['if (a) {\n}\nelse {\n}\ndo {\n}\nwhile (a);', 'statements that go on after a brace'],
        ['#ifdef A\nfor (;;) {\n#else\nwhile (a) {\n#endif\n  foo();\n}', 'two branches that open the same brace'],
        ['int n = 5;\nauto f = [&] { return n; };', 'a lambda that captures variables'],
    ];
    for (const [code, reason] of wrapped) assert.deepEqual(showLines(buildFenced('cpp', code)), ['+void __md_snippet__() {', ...code.split('\n'), '+}'], reason);
});

test('reads very long code in a moment', () => {
    const start = process.cpuUsage();
    for (const [name, code] of [
        ['c', 'a = 1; '.repeat(40_000)],
        ['cpp', `auto /* ${'x'.repeat(400_000)} */ y;`],
        ['cuda', 'a'.repeat(400_000)],
        ['cpp', 'a::\n'.repeat(200_000)],
        ['c', "'".repeat(400_000)],
        ['cpp', `struct A b{${'{'.repeat(400_000)}`],
        ['c', 'word '.repeat(80_000)],
        ['c', `struct a { ${'b'.repeat(400_000)} };`],
    ] as const) assert.equal(buildFenced(name, code).lines.filter(({ source }) => source).length, code.split('\n').length, name);
    assert.deepEqual(classifyFindings(buildFenced('python', `x = "${'0'.repeat(400_000)}"`), []), []);
    // Takes 0.3 s, and minutes with a pattern that reads the rest of the text again at every character.
    assert(process.cpuUsage(start).user < 10_000_000);
});

test('picks a device function only for device code', () => {
    const readWrapper = (code: string) => showLines(buildFenced('cuda', code)).find((line) => line.startsWith('+void') || line.startsWith('+__device__'));
    for (const code of ['atomicAdd(&x, 1);', 'int v = __shfl_down_sync(m, v, 1);', '__shared__ int b[4];', 'int i = threadIdx.x;', '__syncthreads();', 'printf("%d", blockIdx.x);', 'unsigned mask = __activemask();', '__threadfence();', '__threadfence_block();', '__syncthreads_count(1);', 'int n = __popc(3u);', 'float f = __fadd_rn(1.f, 2.f);', 'long long c = clock64();']) assert.equal(readWrapper(code), '+__device__ void __md_snippet__() {', code);
    for (const code of ['cudaMalloc(&p, 4);', 'k<<<1, 1>>>(p);', 'int x = 1;', '// threadIdx.x\nfoo();', 'puts("threadIdx.x");', 'cudaMalloc(&p, blockDim.x);', 'int n = __builtin_popcount(3);']) assert.equal(readWrapper(code), '+void __md_snippet__() {', code);
});

test('is not misled by brackets and semicolons in literals and comments', () => {
    for (const code of ['const char* s = "{;";\nputs(s);', "char c = '{';\nfoo(c);", 'int big = 1\'000\'000;\nfoo(big);', 'auto r = R"(}{;)";\nfoo(r);', '/* { */ foo();\n// }\nbar();', "auto c = u8'{';\nfoo(c);", 'auto w = LR"(" {{ )";\nfoo(w);', "case'{': foo();", 'foo(); // } \\\n } \nbar();']) {
        assert.deepEqual(showLines(buildFenced('cpp', code)), ['+void __md_snippet__() {', ...code.split('\n'), '+}'], code);
    }
});

test('leaves cut-off code without a closing brace of its own', () => {
    assert.deepEqual(showLines(buildFenced('cpp', 'for (;;) {\n  foo();')), ['+void __md_snippet__() {', 'for (;;) {', '  foo();']);
    assert.deepEqual(showLines(buildFenced('c', 'int main(void) {\n  foo();')), ['int main(void) {', '  foo();']);
    assert.deepEqual(showLines(buildFenced('c', '  foo();\n}')), ['  foo();', '}']);
    assert.deepEqual(showLines(buildFenced('c', 'foo();\nvoid f(void) {\n  bar();')), ['foo();', 'void f(void) {', '  bar();']);
});

test('adds the standard headers only to a block without an include', () => {
    const readHeaders = (name: string, code: string) => buildFenced(name, code).lines.filter(({ source }) => !source).map(({ text }) => text).filter((text) => text.startsWith('#include'));
    assert(readHeaders('c', 'printf("x");').includes('#include <stdio.h>'));
    assert(readHeaders('cpp', 'std::vector<int> v;').includes('#include <vector>'));
    assert(readHeaders('cuda', 'std::vector<int> v;').includes('#include <vector>'));
    assert(readHeaders('cpp', '// #include <vector>\nstd::vector<int> v;').includes('#include <vector>'));
    assert(readHeaders('cuda', 'printf("x");').includes('#include <stdio.h>'));
    assert(!readHeaders('cuda', 'printf("x");').includes('#include <vector>'), 'the C++ headers are slow next to those of CUDA');
    assert.deepEqual(readHeaders('cpp', '#include <list>\nstd::vector<int> v;'), []);
    assert.deepEqual(readHeaders('cpp', 'import std;\nstd::vector<int> v;'), []);
});

test('lets a block of C use the names of the standard headers for something else', () => {
    const readNames = (name: string, code: string) => {
        const lines = buildFenced(name, code).lines.filter(({ source }) => !source).map(({ text }) => text);
        const firstHeader = lines.findIndex((text) => text.startsWith('#include') || text.startsWith('#if __has_include'));
        const before = lines.slice(0, Math.max(firstHeader, 0)).map((text) => /^#define (\w+) __system_\1$/.exec(text)?.[1] ?? text);
        const behind = lines.slice(firstHeader).flatMap((text) => /^#undef (\w+)$/.exec(text)?.[1] ?? []);
        assert.deepEqual(behind.slice(0, before.length), before, code);
        return [before.join(' '), behind.slice(before.length).join(' ')];
    };
    const expected: [string, string, string?][] = [
        ['struct dirent {\n  int inum;\n};\nunion semun\n{ int val; } arg;\nstruct pollfd fds[2];', 'dirent semun arg', 'inum val'],
        ['typedef enum { false, true = MAX, } bool;\ntypedef unsigned int uint;\ntypedef struct { union { int a; } u; } FILE;', 'uint bool u FILE false true', 'a'],
        ['int getline(char line[], int max);\nstatic char *read(int (*f)(int), int n)\n{\n  return copy(n);\n}', 'getline read'],
        ['#define COUNT 3\nint poll(void);\ndouble area(double a, double t) {\n  double b = strlen(a) +\n    2 * strcmp(a);\n  return 0.5 *\n    a * b * sin(t); int close(int);\n}', 'poll area close', 'COUNT'],
        ['enum color { RED, GREEN = 2 };\nconst char *show(enum color c) {\n  const char *names[] = { "red", "green" };\n  if (c) { c = 0; } return names[c];\n}', 'color RED GREEN show'],
        ['int count __attribute__((unused));\nasm volatile ("nop");\nwhile (count) { count--; } continue;\nif (count) { count--; } return;', ''],
        ['if (a) {\n  return copy(1);\n} else if (b) {\n  a = send(2);\n} else\n  poll(3);\ndo\n  wait(4);\nwhile (c);', ''],
        ['int stat(const char *path, struct stat *buf);\ntypedef struct timeval timeval;', ''],
        ['struct stat { int size; };\nint stat(const char *path, struct stat *buf);', 'stat', 'size'],
        ['struct stat;\nint stat(const char *path, struct stat *buf);\nint exit(int code) __attribute__((noreturn));', 'stat exit'],
        ['struct a {\n  void (*sa_handler)(bool, int);\n  int b[NAME_MAX][2], c;\n  struct { union { int d; }; int bits : 3; } e;\n};', 'a e', 'sa_handler b c d bits'],
        ['struct a {\n  enum { NUM, END = EOF, PLUS } kind;\n  unsigned b : CHAR_BIT, c;\n};', 'a kind NUM END PLUS', 'b c'],
        ['typedef struct { int fd; } FILE, *FILE_PTR;', 'FILE', 'fd'],
        ['#define NULL 0\n#ifdef _WIN32\n#define PATH_MAX MAX_PATH\n#endif\n#  define assert(x) check(x)\nint x = 1;', '', 'NULL assert'],
        ['// struct a { int b; };\nchar *c = "struct d { int e; };";', ''],
    ];
    for (const [code, names, macros = ''] of expected) assert.deepEqual(readNames('c', code), [names, macros], code);
    assert.deepEqual(readNames('cpp', '#define EOF 0\nstruct tm { int hour = INT_MAX; tm* next = NULL; };'), ['', 'EOF'], 'C++ has most of the names in a namespace, and code in its structs');
    assert.deepEqual(readNames('c', '#include <stdio.h>\n#define NULL 0\nstruct tm { int hour; };'), ['', '']);
});

test('joins the Python blocks of a note, or keeps them apart', () => {
    const note = '```python\nx = 1\n```\n```js\nx\n```\n```py\nprint(x)\n```';
    assert.deepEqual(buildVirtualDocuments(note, true).map(({ language, text }) => [language, text]), [['javascript', 'x'], ['python', 'x = 1\n...\nprint(x)']]);
    assert.deepEqual(buildVirtualDocuments(note, false).map(({ text }) => text), ['x', 'x = 1', 'print(x)']);

    const readText = (...blocks: string[]) => buildOne(blocks.map((code) => `\`\`\`python\n${code}\n\`\`\``).join('\n')).text;
    assert.equal(readText('raise A(\n  1)', 'sys.exit(1)', 'raise B'), 'if input(): raise A(\n  1)\n...\nif input(): sys.exit(1)\n...\nraise B', 'later blocks stay reachable');
    assert.equal(readText('def f():\n  raise A', 'raised = 1'), 'def f():\n  raise A\n...\nraised = 1');
    assert.equal(readText('os._exit(1)', 'assert False, 1', 'x'), 'if input(): os._exit(1)\n...\nif input(): assert False, 1\n...\nx');
    assert.equal(readText('while True:\n  a()\n# end\nb()', 'while 1: # on\n  a()', 'while True:\n  a()'), 'while True:\n  a()\n# end\n  if input(): break\nb()\n...\nwhile 1: # on\n  a()\n  if input(): break\n...\nwhile True:\n  a()');
    assert.equal(readText('while True:\n  for x in y: break', 'return x', 'break', 'os.abort()', 'x'), 'while True:\n  for x in y: break\n  if input(): break\n...\nif input(): return x\n...\nif input(): break\n...\nif input(): os.abort()\n...\nx');
    for (const loop of ['while True:\n  a(\n)', 'while True:\n  a = """', 'while x:\n  a()']) assert.equal(readText(loop, 'x'), `${loop}\n...\nx`, loop);
});

test('ends a range at the end of its block', () => {
    const document = buildOne('```python\nprint("A label")\nx = 1\ny = 2\n```\nProse\n```python\nz = 3\n```');
    assert.deepEqual(toNoteRange(document, { start: { line: 1, character: 0 }, end: { line: 4, character: 5 } }), { start: { line: 2, character: 0 }, end: { line: 3, character: 5 } });
    assert.deepEqual(toNoteRange(document, { start: { line: 0, character: 6 }, end: { line: 1, character: 0 } }), { start: { line: 1, character: 6 }, end: { line: 1, character: 16 } });
    assert.equal(toNoteRange(document, { start: { line: 3, character: 0 }, end: { line: 4, character: 5 } }), null, 'the added line between two blocks has no place in the note');
});

test('tells unknown names from other errors and from warnings', () => {
    const document = buildFenced('ts', 'aaa bbb ccc ddd eee fff');
    const unknown = ['undeclared_var_use', 'undeclared_var_use_suggest', 'unknown_typename', 'unknown_typename_suggest', 'no_member', 'no_member_suggest', 'no_member_template', 'no_member_template_suggest', '-Wimplicit-function-declaration', '2304', '2552', '2339', '2551', '2305', '2724', '2307', 'reportUndefinedVariable', 'reportMissingImports', 'reportMissingModuleSource'];
    for (const code of unknown) {
        for (const severity of ['error', 'warning'] as const) assert.deepEqual(classifyFindings(document, [report(code, 0, 0, 3, { severity })]).map(({ isUnknownName }) => isUnknownName), [true], `${code} as ${severity}`);
    }
    for (const code of ['init_conversion_failed', '-Wformat', '2322', '6133', 'reportArgumentType', undefined]) assert.equal(classifyFindings(document, [report(code, 0, 0, 3)])[0]?.isUnknownName, false, code);
    const isAttributeUnknown = (message: string) => classifyFindings(document, [report('reportAttributeAccessIssue', 0, 0, 3, { message })])[0]?.isUnknownName;
    assert.equal(isAttributeUnknown('Cannot access attribute "foo" for class "str"\n  Attribute "foo" is unknown'), true);
    assert.equal(isAttributeUnknown('"sqr" is not a known attribute of module "math"'), true);
    assert.equal(isAttributeUnknown('Cannot assign to attribute "x" for class "A"\n  "str" is not assignable to "int"'), false, 'the attribute exists');
    const levels = classifyFindings(document, [
        report('a', 0, 0, 3),
        report('b', 0, 4, 7, { severity: 'warning' }),
        report('c', 0, 8, 11, { severity: 'hint', isUnnecessary: true }),
        report('d', 0, 12, 15, { severity: 'hint' }),
        report('e', 0, 16, 19, { severity: 'information' }),
    ]);
    assert.deepEqual(levels.map(({ code, severity }) => [code, severity]), [['a', 'error'], ['b', 'warning'], ['c', 'warning']]);
});

test('keeps suggestions, and removes notes for editors and the name of the wrapper', () => {
    const document = buildFenced('js', 'aaa bbb');
    const readMessage = (changes: Partial<RawFinding>) => classifyFindings(document, [report('x', 0, 0, 3, changes)])[0]?.message;
    assert.equal(readMessage({ message: "Use of undeclared identifier 'cudaMaloc'; did you mean 'cudaMalloc'? (fix available)" }), "Use of undeclared identifier 'cudaMaloc'; did you mean 'cudaMalloc'?");
    assert.equal(readMessage({ message: "Call to undeclared function 'prinf' (fix available)", related: [{ message: "Did you mean 'printf'?", range: report('', 0, 0, 3).range }] }), "Call to undeclared function 'prinf'. Did you mean 'printf'?");
    assert.equal(readMessage({ message: "Unknown type name 'foo' (fixes available)" }), "Unknown type name 'foo'");
    assert.equal(readMessage({ message: "Unused label in '__md_snippet__'" }), 'Unused label in this code block');
    assert.equal(removeVirtualNames('Type: `int`\n// In __md_snippet__\nint i'), 'Type: `int`\nint i');
    assert.equal(removeVirtualNames('```// In __md_snippet__\n```'), '```// In this code block\n```', 'backticks do not come together');
    assert.equal(removeVirtualNames("'union (unnamed at /notes (old)/.md-snippet-12.c:1:9)' vs 'struct (unnamed at /usr/include/x.h:2:1)'"), "'union (unnamed)' vs 'struct (unnamed at /usr/include/x.h:2:1)'");
    const card = '- `Text{" at /"}`: from /.md-snippet-1.cpp:1:1) on';
    assert.equal(removeVirtualNames('DIR *opendir(struct __system_dirent *)'), 'DIR *opendir(struct dirent *)');
    assert.equal(removeVirtualNames(card), card, 'what is code on a card stays code');
});

test('takes a block that is only objects for a list of values', () => {
    assert.deepEqual(showLines(buildFenced('js', '// Reply\n{ "id": 1 }')), ['+[', '// Reply', '{ "id": 1 }', '+]']);
    assert.deepEqual(showLines(buildFenced('js', '{ a: 1 } // {\n\n{\n  b: [\n{ c: 1 },\n{ c: 2 }\n] }\n// Last\n{ d }')), ['{ a: 1 } // {', '', '{', '  b: [', '{ c: 1 },', '{ c: 2 }', '] }', '// Last', '{ d }']);
    assert.deepEqual(showLines(buildFenced('js', '{ a: 1 } // {\n\n{\n  b: [\n{ c: 1 },\n{ c: 2 }\n] }\n// Last\n{ d: 1 }')), ['+[', '{ a: 1 } // {', '', '+,', '{', '  b: [', '{ c: 1 },', '{ c: 2 }', '] }', '// Last', '+,', '{ d: 1 }', '+]']);
    for (const code of ['{ a, b: 1 }', '{\n  ...a,\n  b: { c: 1\n}']) assert.equal(showLines(buildFenced('ts', code))[0], '+[', code);
    assert.equal(showLines(buildFenced('js', '{ url: `https://example.com/${id}`, method: "GET" }'))[0], '+[', 'a template string holds no comment');
    for (const code of ['{ const a: number = 1; }', '{ a: 1 }\n{ const b = 2; }', '{ a: { b } }\nconst b = () => { return 1; }', '{ let a = b ? 1 : 2; }', '{ a: 1 }.a', 'const a = { b: 1 }', '{ a: 1', '{}']) assert.deepEqual(showLines(buildFenced('ts', code)), code.split('\n'), code);
});

test('drops what only the excerpt causes', () => {
    const wrapped = buildFenced('cpp', '#include <vector>\nint x = 5;\nif (y) {\n  int z = 1;\n}\nreturn x;');
    const unused = { severity: 'warning' as const };
    assert.deepEqual(showLines(wrapped).slice(0, 3), ['#include <vector>', '+void __md_snippet__() {', 'int x = 5;']);
    for (const code of ['-Wunused-variable', '-Wunused-but-set-variable', '-Wunused-but-set-global', '-Wunused-local-typedef']) assert.deepEqual(classifyFindings(wrapped, [report(code, 2, 4, 5, unused)]), [], 'the wrapper makes the names of the snippet local');
    assert.equal(classifyFindings(wrapped, [report('-Wunused-variable', 4, 6, 7, unused)]).length, 1, 'a variable in a nested block is really unused');
    assert.deepEqual(classifyFindings(wrapped, [report('-Wreturn-mismatch', 6, 0, 6, { message: "Void function '__md_snippet__' should not return a value" })]), []);
    assert.deepEqual(classifyFindings(wrapped, [report('return_init_list', 6, 0, 6, { message: "Void function '__md_snippet__' must not return a value" })]), []);
    assert.equal(classifyFindings(wrapped, [report('-Wreturn-mismatch', 6, 0, 6, { message: "Void function 'f' should not return a value" })]).length, 1);

    const excerpt = buildFenced('cpp', 'int x = 5;\nfoo();');
    assert.deepEqual(classifyFindings(excerpt, [report('-Wunused-variable', excerpt.wrapperStart!, 4, 5, unused)]), [], 'with standard headers above it');
    assert.equal(excerpt.lines[excerpt.wrapperStart!]!.text, 'int x = 5;');

    const script = buildFenced('js', "process.exit(1);\nrequire('fs');");
    for (const code of ['1108', '2580', '2581', '2582', '2584', '2591', '2592', '2593', '2867', '2868']) assert.deepEqual(classifyFindings(script, [report(code, 0, 0, 7)]), [], code);
    for (const name of ['fs', 'node:fs/promises', 'node:test']) assert.deepEqual(classifyFindings(script, [report('2307', 1, 8, 12, { message: `Cannot find module '${name}' or its corresponding type declarations.` })]), [], name);
    assert.equal(classifyFindings(script, [report('2307', 1, 8, 12, { message: "Cannot find module 'lodash' or its corresponding type declarations." })]).length, 1);

    const versions = buildOne('```python\nclass A: ...\nclass A: ...\n```\n```python\nclass A: ...\n```');
    const redeclare = (line: number, other: number) => report('reportRedeclaration', line, 6, 7, { related: [{ message: 'See class declaration', range: report('', other, 6, 7).range }] });
    assert.deepEqual(classifyFindings(versions, [redeclare(1, 3)]), [], 'a second version in another block');
    assert.equal(classifyFindings(versions, [redeclare(0, 1)]).length, 1, 'the same block');

    const future = { message: 'Imports from __future__ must be at the beginning of the file' };
    assert.deepEqual(classifyFindings(versions, [report('x', 1, 0, 1, future), report('x', 3, 0, 1, future)]).map(({ range }) => range.start.line), [2], 'the beginning of a block is a beginning');
    const unclosed = report('x', 0, 6, 7, { message: '"(" was not closed' });
    assert.deepEqual(classifyFindings(versions, [report('y', 1, 0, 1), unclosed, report('z', 3, 0, 1)]).map(({ range }) => range.start.line), [2, 1], 'blocks below an open bracket belong to it');
    const unclosedBelow = report('x', 3, 6, 7, { message: '"(" was not closed' });
    assert.deepEqual(classifyFindings(versions, [report('y', 1, 0, 1), unclosedBelow]).map(({ range }) => range.start.line), [2, 5], 'but not the blocks above it');
});

test('tells a note about another file from one about the snippet', () => {
    const readLines = (document: VirtualDocument, changes: Partial<RawFinding>, code = 'x', line = 99) => classifyFindings(document, [report(code, line, 0, 1, changes)]).map(({ range }) => range.start.line);
    const createNote = (message: string, line: number, path?: string) => ({ related: [{ message, range: report('', line, 0, 1).range, ...(path ? { path } : {}) }] });
    const header = '/usr/include/x.h';

    const wrapped = buildFenced('cpp', '#include <vector>\nfor (;;) {\n  foo();');
    assert.deepEqual(readLines(wrapped, createNote('Declared here', 2)), [2], 'an error behind the snippet moves to its note');
    assert.deepEqual(readLines(wrapped, createNote('Declared here', 2, header)), [3], 'and to the end of the code without one');
    assert.deepEqual(readLines(wrapped, createNote("To match this '{'", 1), 'expected', 2), []);
    assert.deepEqual(readLines(wrapped, createNote("To match this '{'", 1, header), 'expected', 2), [2]);

    const python = buildOne('```python\nclass A: ...\n```\n```python\nclass A: ...\n```');
    assert.deepEqual(readLines(python, createNote('See class declaration', 2), 'reportRedeclaration', 0), []);
    assert.deepEqual(readLines(python, createNote('See class declaration', 2, header), 'reportRedeclaration', 0), [1]);
});

test('reports a missing brace in the snippet, once', () => {
    const complete = buildFenced('c', '#include <stdio.h>\nint main(void) {\n  foo();');
    assert.deepEqual(classifyFindings(complete, [report('expected', 2, 8, 8)]).map(({ range }) => range.start), [{ line: 3, character: 8 }]);
    const wrapped = buildFenced('cpp', '#include <vector>\nfor (;;) {\n  foo();');
    const reportMissing = (opener: number) => report('expected', 3, 8, 8, { message: "Expected '}'", related: [{ message: "To match this '{'", range: report('', opener, 0, 1).range }] });
    assert.equal(classifyFindings(wrapped, [reportMissing(2), reportMissing(1)]).length, 1);
    const behind = report('expected', 9, 0, 0, { message: "Expected '}'", related: [{ message: "To match this '{'", range: report('', 2, 9, 10).range }] });
    assert.deepEqual(classifyFindings(wrapped, [behind]).map(({ range }) => range.start), [{ line: 2, character: 9 }]);
    const cutOff = buildFenced('cpp', '#include <vector>\nfoo();\nint y = 3 +\n');
    assert.deepEqual(classifyFindings(cutOff, [report('expected_expression', cutOff.lines.length - 1, 0, 1)]).map(({ range }) => range.start), [{ line: 3, character: 11 }], 'without a note, at the end of the code');
    const blankAtEnd = buildFenced('ts', 'const s = `abc\n');
    for (const character of [14, 15]) assert.deepEqual(classifyFindings(blankAtEnd, [report('1160', 0, character, character)]).map(({ range }) => range.start), [{ line: 1, character: 14 }], 'tsserver counts one empty line as a part of the line above it');
});

test('shows one finding for a name that is both unknown and unused', () => {
    const document = buildFenced('ts', 'aaa bbb\nccc');
    const unused = { severity: 'hint' as const, isUnnecessary: true };
    assert.equal(classifyFindings(document, [report('2304', 0, 0, 3), report('6133', 1, 0, 3, unused)]).length, 2, 'the same column of another line');
    assert.equal(classifyFindings(document, [report('2322', 0, 0, 3), report('6133', 0, 0, 3, unused)]).length, 2, 'another error says nothing about its use');
    assert.deepEqual(classifyFindings(document, [report('reportMissingImports', 0, 0, 3), report('reportUnusedImport', 0, 0, 3, unused), report('reportUnusedImport', 0, 4, 7, unused)]).map(({ code, range }) => [code, range.start.character]), [['reportMissingImports', 0], ['reportUnusedImport', 4]]);
});

test('ignores findings on added lines', () => {
    const document = buildFenced('cpp', 'std::vectr<int> v;');
    assert.deepEqual(classifyFindings(document, [report('unused-includes', 0, 0, 8, { severity: 'warning' }), report('x', document.wrapperStart! - 1, 0, 1), report('x', document.lines.length - 1, 0, 1, { severity: 'warning' })]), []);
});

test('finds each server where it is installed', () => {
    const locate = (kind: Parameters<typeof locateServer>[0], files: string[], options: Partial<Parameters<typeof locateServer>[1]> = {}) =>
        locateServer(kind, { configuredPaths: {}, env: { PATH: '/usr/bin:tools:/opt/bin' }, homeFolder: '/home', tsserverPaths: [], statSync: (path) => ({ isFile: () => files.includes(path) }), ...options });
    const appTsserver = '/Applications/Visual Studio Code.app/Contents/Resources/app/extensions/node_modules/typescript/lib/tsserver.js';

    const homebrew = '/opt/homebrew/opt/llvm/bin/clangd';
    assert.equal(locate('clangd', ['/usr/bin/clangd', '/opt/bin/clangd', homebrew]).command, homebrew);
    assert.equal(locate('clangd', ['/usr/bin/clangd', '/opt/bin/clangd']).command, '/opt/bin/clangd', "Apple's comes last");
    assert.equal(locate('clangd', ['/usr/bin/clangd']).command, '/usr/bin/clangd');
    assert.deepEqual(locate('clangd', [homebrew, '/opt/homebrew/opt/llvm/bin/clang', '/opt/homebrew/opt/llvm/bin/clang++']).compilers, { c: '/opt/homebrew/opt/llvm/bin/clang', cpp: '/opt/homebrew/opt/llvm/bin/clang++' });
    assert.deepEqual(locate('clangd', [homebrew]).compilers, { c: 'clang', cpp: 'clang++' });
    assert.equal(locate('clangd', [homebrew, '/home/my/clangd'], { configuredPaths: { clangd: ' ~/my/clangd ' } }).command, '/home/my/clangd');
    assert.throws(() => locate('clangd', [homebrew], { configuredPaths: { clangd: '/gone/clangd' } }), /no file at \/gone\/clangd/);
    assert.throws(() => locate('clangd', ['tools/clangd']), /brew install llvm/, 'a relative folder in PATH does not count');

    assert.equal(locate('basedpyright', ['/home/.local/bin/basedpyright-langserver']).command, '/home/.local/bin/basedpyright-langserver');
    assert.equal(locate('basedpyright', ['/opt/bin/basedpyright-langserver', '/my/server'], { configuredPaths: { basedpyright: '/my/server' } }).command, '/my/server');
    assert.throws(() => locate('basedpyright', []), /uv tool install basedpyright/);

    const node = ['/opt/bin/node'];
    assert.deepEqual([locate('tsserver', [...node, appTsserver, '/editor/tsserver.js'], { tsserverPaths: ['/editor/tsserver.js'] })].map(({ command, args }) => [command, args[0], args.includes('--disableAutomaticTypingAcquisition')]), [['/opt/bin/node', '/editor/tsserver.js', true]]);
    assert.equal(locate('tsserver', [...node, appTsserver]).args[0], appTsserver);
    assert.equal(locate('tsserver', [...node, appTsserver, '/my/tsserver.js'], { configuredPaths: { tsserver: '/my/tsserver.js' } }).args[0], '/my/tsserver.js');
    assert.equal(locate('tsserver', [...node, '/opt/lib/node_modules/typescript/lib/tsserver.js']).args[0], '/opt/lib/node_modules/typescript/lib/tsserver.js');
    const nodeLaunch = { command: '/editor', env: { ELECTRON_RUN_AS_NODE: '1' } };
    const { command, env } = locate('tsserver', [appTsserver], { nodeLaunch });
    assert.deepEqual({ command, env }, nodeLaunch, 'the editor itself can stand in for Node.js');
    assert.throws(() => locate('tsserver', [appTsserver]), /Node\.js was not found/);
    assert.throws(() => locate('tsserver', node), /tsserver\.js was not found/);

    const statSync = (path: string) => {
        if (path.startsWith('/locked/')) throw new Error('EACCES: permission denied');
        return { isFile: () => path === '/venv/bin/python' };
    };
    assert.equal(findProgram('/venv/bin/python', { env: {}, statSync }), '/venv/bin/python');
    assert.equal(findProgram('/gone/bin/python', { env: {}, statSync }), undefined);
    assert.equal(findProgram('python', { env: {}, statSync }), undefined);
    assert.equal(findProgram('python', { env: { PATH: '/locked/bin:/venv/bin' }, statSync }), '/venv/bin/python', 'a folder that cannot be read is skipped');

    const locateLinux = (kind: Parameters<typeof locateServer>[0], files: string[], options: Partial<Parameters<typeof locateServer>[1]> = {}) =>
        locateServer(kind, { configuredPaths: {}, env: { PATH: '/usr/local/bin:/usr/bin' }, homeFolder: '/home/u', tsserverPaths: [], platform: 'linux', statSync: (p) => ({ isFile: () => files.includes(p) }), ...options });
    assert.equal(locateLinux('clangd', ['/usr/bin/clangd-18']).command, '/usr/bin/clangd-18');
    assert.equal(locateLinux('clangd', ['/usr/lib/llvm-19/bin/clangd']).command, '/usr/lib/llvm-19/bin/clangd');
    assert.equal(locateLinux('clangd', ['/usr/bin/clangd-18'], { configuredPaths: { clangd: 'clangd-18' } }).command, '/usr/bin/clangd-18');
    assert.throws(() => locateLinux('clangd', []), /apt install clangd/);
    assert.equal(locateLinux('tsserver', ['/usr/bin/node', '/usr/share/code/resources/app/extensions/node_modules/typescript/lib/tsserver.js']).args[0], '/usr/share/code/resources/app/extensions/node_modules/typescript/lib/tsserver.js');

    const locateWin = (kind: Parameters<typeof locateServer>[0], files: string[], options: Partial<Parameters<typeof locateServer>[1]> = {}) =>
        locateServer(kind, {
            configuredPaths: {},
            env: { Path: 'C:\\Tools;C:\\Program Files\\nodejs', LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local', APPDATA: 'C:\\Users\\u\\AppData\\Roaming', PATHEXT: '.EXE;.CMD' },
            homeFolder: 'C:\\Users\\u',
            tsserverPaths: [],
            platform: 'win32',
            statSync: (p) => ({ isFile: () => files.includes(p) }),
            ...options,
        });
    assert.equal(locateWin('clangd', ['C:\\Program Files\\LLVM\\bin\\clangd.exe', 'C:\\Program Files\\LLVM\\bin\\clang.exe', 'C:\\Program Files\\LLVM\\bin\\clang++.exe']).command, 'C:\\Program Files\\LLVM\\bin\\clangd.exe');
    assert.deepEqual(locateWin('clangd', ['C:\\Program Files\\LLVM\\bin\\clangd.exe', 'C:\\Program Files\\LLVM\\bin\\clang.exe']).compilers, { c: 'C:\\Program Files\\LLVM\\bin\\clang.exe', cpp: 'clang++' });
    assert.equal(locateWin('basedpyright', ['C:\\Users\\u\\AppData\\Roaming\\npm\\basedpyright-langserver.cmd']).command, 'C:\\Users\\u\\AppData\\Roaming\\npm\\basedpyright-langserver.cmd');
    assert.equal(locateWin('tsserver', ['C:\\Program Files\\nodejs\\node.exe', 'C:\\Users\\u\\AppData\\Local\\Programs\\Microsoft VS Code\\resources\\app\\extensions\\node_modules\\typescript\\lib\\tsserver.js']).args[0], 'C:\\Users\\u\\AppData\\Local\\Programs\\Microsoft VS Code\\resources\\app\\extensions\\node_modules\\typescript\\lib\\tsserver.js');
    assert.throws(() => locateWin('clangd', []), /winget install LLVM\.LLVM/);
});

test('handles Windows URIs, paths, snippet matching, and origins safely', () => {
    const winPath = 'C:\\Users\\a b\\.md-snippet-1.py';
    assert.equal(toFileUri(winPath), 'file:///C:/Users/a%20b/.md-snippet-1.py');
    assert.equal(toPath('file:///C:/Users/a%20b/.md-snippet-1.py'), winPath);
    assert.equal(toPath('file:///bad%ZZ'), 'file:///bad%ZZ');
    assert.equal(isSameSnippet('C:\\a\\.md-snippet-1.cpp', 'C:\\b\\.md-snippet-2.cpp'), false);
    assert.equal(isSameSnippet('C:\\a\\.md-snippet-1.cpp', 'D:\\b\\.md-snippet-1.cpp'), true);
    assert.match(addOrigin({ markdown: 'x' }, 'C:\\a\\.md-snippet-1.py', [{ path: 'C:\\Python312\\Lib\\site-packages\\numpy\\__init__.py', range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } } }]).markdown, /provided by `numpy`/);
    assert.equal(removeVirtualNames('bad (at C:\\Users\\u\\.md-snippet-1.ts:1:2)'), 'bad (at C:\\Users\\u\\.md-snippet-1.ts:1:2)');
    assert.equal(removeVirtualNames('bad (x at C:\\Users\\u\\.md-snippet-1.ts:1:2)'), 'bad (x)');
});

test('guards synthetic headers, regex metacharacters, oversized LSP frames, and huge blocks', async () => {
    const cDoc = buildFenced('c', 'printf("hi");');
    assert(cDoc.text.includes('#if __has_include(<unistd.h>)'));
    assert.deepEqual(toNotePosition(cDoc, toVirtualPosition(cDoc, { line: 1, character: 2 })!), { line: 1, character: 2 });

    const weirdDoc = buildFenced('c', 'foo(bar)[1];');
    assert.doesNotThrow(() => classifyFindings(weirdDoc, [report('-Wimplicit-function-declaration', weirdDoc.wrapperStart!, 0, 9)]));

    for (const badHeader of ['X-Content-Length: 2\r\n\r\n{}', 'Content-Length: 999999999\r\n\r\n{}']) {
        const stdout = new PassThrough();
        const stdin = new PassThrough();
        const stderr = new PassThrough();
        const fakeChild = Object.assign(new EventEmitter(), { pid: undefined, stdout, stdin, stderr, kill: () => true }) as unknown as ChildProcess;
        let exitReason = '';
        const proc = startServerProcess(() => fakeChild, { command: 'fake', args: [], env: {} }, () => undefined, (reason) => { exitReason = reason; });
        stdout.write(Buffer.from(badHeader, 'utf8'));
        fakeChild.emit('exit', 1, null);
        await proc.exited;
        assert.match(exitReason, /without a length|oversized/);
    }

    let spawnCount = 0;
    const service = createCodeIntelService({
        spawn: () => {
            spawnCount++;
            throw new Error('should not spawn for oversized block');
        },
        findServer: async () => ({ command: 'fake', args: [], env: {} }),
        idleMilliseconds: 60_000,
        isPythonJoined: true,
        log: () => undefined,
        onFindingsChanged: () => undefined,
    });
    const hugeBlock = `\`\`\`ts\n${'const a = 1;\n'.repeat(2500)}\`\`\``;
    service.updateNote({ id: 'huge.md', text: hugeBlock });
    assert.equal(spawnCount, 0);
    await service.stop();
});
