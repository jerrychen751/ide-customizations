import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { findCodeBlocks } from '../../src/features/markdown-code-intel/core/fences.ts';
import { retryUntil, startService } from './harness.ts';

let harness: Awaited<ReturnType<typeof startService>>;
before(async () => {
    harness = await startService();
});
after(() => harness.stop());

async function readHoverOf(name: string, code: string, word: string): Promise<string> {
    const lines = code.split('\n');
    const line = lines.findIndex((text) => text.includes(word));
    assert(line >= 0, `${word} is in the code`);
    const { note } = await harness.check(`\`\`\`${name}\n${code}\n\`\`\``, 'hover.md');
    const hover = await harness.service.readHover(note, { line: line + 1, character: lines[line]!.indexOf(word) });
    assert(hover, `${word} has a hover`);
    return hover.markdown;
}

test('shows signatures, types, documentation, and origin', async () => {
    const expected: [string, string, string, RegExp[]][] = [
        ['cuda', 'void* p;\ncudaMalloc(&p, 4);', 'cudaMalloc', [/cudaError_t cudaMalloc\(void \*\*devPtr, size_t size\)/, /provided by `<cuda_runtime(?:_api)?\.h>`/, /### Returns\s+`cudaError_t/, /[Aa]llocates/, /^- `void \*\* devPtr` - Pointer to/m, /^- `size_t size.*` - Requested/m]],
        ['cuda', 'int i = blockIdx.x;', 'blockIdx', [/__cuda_builtin_blockIdx_t blockIdx/]],
        ['cpp', '#include <vector>\nstd::vector<int> v;\nv.push_back(1);', 'push_back', [/void push_back\(value_type &&__x\)/, /provided by `<vector>`/]],
        ['cpp', '#include <expected>\nstd::expected<int, char> e = 1;', 'expected<int', [/class expected<int, char>/, /provided by `<expected>`/]],
        ['cpp', 'auto n = 3.5f;', 'n =', [/auto n = 3\.5f/, /Type: `float`/]],
        ['c', '#include <stdlib.h>\nint main(void) { free(malloc(4)); }', 'malloc', [/void \*malloc\(size_t __size\)/, /provided by `<stdlib\.h>`/]],
        ['c', 'printf("x");', 'printf', [/int printf\(const char \*restrict, \.\.\.\)/, /provided by `<stdio\.h>`/]],
        ['python', 'import math\nmath.sqrt(2.0)', 'sqrt', [/def sqrt\(/, /-> float/, /Return the square root of x\./, /provided by `math`/]],
        ['python', 'def area(r: float) -> float:\n    """Area of a circle."""\n    return r', 'area', [/\(function\) def area\(r: float\) -> float/, /Area of a circle\./]],
        ['python', 'rows = [(1, "a")]', 'rows', [/rows: list\[tuple\[int, str\]\]/]],
        ['ts', '/** Gr\u00f6\u00dfe \u2192 size */\nconst size = 1;', 'size =', [/Gr\u00f6\u00dfe \u2192 size/]],
        ['ts', '[1].map((n) => String(n));', 'map', [/Array<number>\.map<string>\(/, /=> string/, /@param\* `callbackfn`: /, /provided by `lib\.es5\.d\.ts`/]],
        ['ts', '/**\n * Adds.\n * @example\n * add(1);\n * add(2);\n */\nfunction add(a: number) { return a; }', 'add(a', [/@example\*\n```typescript\nadd\(1\);\nadd\(2\);\n```/]],
        ['ts', '/**\n * @param a - the first\n * @example Twice\n * ```js\n * half(2);\n * ```\n */\nfunction half(a: number) { return a / 2; }', 'half(a', [/@param\* `a`: the first/, /@example\*[^`]*Twice\n```js\nhalf\(2\);\n```/]],
        ['tsx', 'const list = <T,>(item: T) => <li>{item as string}</li>;', 'list', [/const list: <T>\(item: T\) => /]],
        ['js', '/** Adds. @param {number} a first */\nfunction add(a) { return a + 1; }', 'add(', [/function add\(a: number\): number/, /Adds\./]],
    ];
    for (const [name, code, word, patterns] of expected) {
        // clangd adds the comments from headers a moment after it has opened a file.
        const hover = await retryUntil(() => readHoverOf(name, code, word), (markdown) => patterns.every((pattern) => pattern.test(markdown)));
        for (const pattern of patterns) assert.match(hover, pattern, `${name}: ${word}`);
        assert.doesNotMatch(hover, /__md_snippet__/);
    }
});

test('keeps the code on a card together when a comment in it holds backticks', async () => {
    const { note } = await harness.check('~~~~ts\nconst key = "x";\nconst item = { [/*\n````\n![image](https://example.invalid/) */ key]: 1 };\nitem.x;\n~~~~', 'fence.md');
    const hover = await harness.service.readHover(note, { line: 5, character: 5 });
    assert.match(hover?.markdown ?? '', /^(`{5})typescript\n\(property\)[^]*\n````\n[^]*: number\n\1$/);
});

test('marks typos as unknown names, with a suggestion where the server has one', async () => {
    const expected: [string, string, string, RegExp][] = [
        ['cuda', 'float* p;\ncudaMaloc(&p, 4);', 'cudaMaloc', /did you mean 'cudaMalloc'/],
        ['cuda', 'int i = threadIdz.x;', 'threadIdz', /did you mean 'threadIdx'/],
        ['cpp', 'std::vectr<int> v;', 'vectr', /did you mean 'vector'/],
        ['cpp', '#include <vector>\nstd::vectr<int> v;', 'vectr', /did you mean 'vector'/],
        ['c', 'prinf("x");', 'prinf', /Did you mean 'printf'\?/],
        ['c', '#include <stdio.h>\nint main(void) {\n  prinf("x");\n}', 'prinf', /Did you mean 'printf'\?/],
        ['python', 'print(undefined_name)', 'undefined_name', /is not defined/],
        ['js', 'console.logg("x");', 'logg', /Did you mean 'log'/],
        ['ts', 'const count = 1;\nconsole.log(cuont);', 'cuont', /Did you mean 'count'/],
    ];
    for (const [name, code, word, pattern] of expected) {
        const text = `\`\`\`${name}\n${code}\n\`\`\``;
        const { findings } = await harness.check(text, 'typo.md');
        const unknown = findings.filter(({ isUnknownName }) => isUnknownName)[0];
        assert(unknown, `${word} is unknown`);
        const { start, end } = unknown.range;
        assert.equal(text.split('\n')[start.line]!.slice(start.character, end.character), word);
        assert.equal(start.line, end.line);
        assert.equal(unknown.severity, 'error');
        assert.match(unknown.message, pattern);
        assert.doesNotMatch(unknown.message, /available\)|__md_snippet__/);
    }
});

test('knows an unknown name wherever it stands', async () => {
    const unknown: Record<string, [string, string][]> = {
        cpp: [
            ['std::strng x;', 'strng'], ['std::vector<int>::itertor x;', 'itertor'], ['typename std::vector<int>::itr x;', 'typename std::vector<int>::itr'], ['using namespace std;\nvectr<int> x;', 'vectr'], ['foo<int> x;', 'foo'],
            ['using std::vectr;', 'vectr'], ['using namespace stdd;', 'stdd'], ['using namespace std::rangs;', 'rangs'], ['namespace r = foo;', 'foo'], ['#include <vectr>', '<vectr>'], ['struct A : Bse {};', 'Bse'], ['goto lbl;', 'lbl'],
            ['struct A { int abc; };\nA x{.b = 1};', '.b = 1'], ['struct A { int abc; };\nA x{.abd = 1};', 'abd'], ['struct A { int abc; A() : b(1) {} };', 'b(1)'], ['struct A { int abc; A() : abd(1) {} };', 'abd'], ['struct A { void abc(); };\nvoid A::abd() {}', 'abd'],
        ],
        cuda: [['#include <foo.cuh>', '<foo.cuh>'], ['threadIdx.w;', 'w'], ['cudaErorr_t e;', 'cudaErorr_t'], ['__globl__ void f() {}', '__globl__']],
        c: [['struct A { int abc; };\nstruct A x = {.abd = 1};', 'abd'], ['foo_t x;', 'foo_t']],
        ts: [
            ['let x: Foo.Bar;', 'Foo'], ['namespace Abcdef { export type T = 1 }\nlet x: Abcdeg.T;', 'Abcdeg'], ['let x: Intl.Foo;', 'Foo'], ['const x = { foo };', 'foo'], ['import "foo";', '"foo"'], ['import x from "foo";', '"foo"'],
            ['interface A { a: 1 }\nconst x: A = { a: 1, b: 1 };', 'b'], ['interface A { abcdef: 1 }\nconst x: A = { abcdeg: 1 };', 'abcdeg'],
        ],
        python: [['import foo_bar', 'foo_bar'], ['from math import sqr', 'sqr'], ['import math\nmath.sqr(1)', 'sqr'], ['"a".uper()', 'uper']],
    };
    const examples = Object.entries(unknown).flatMap(([name, list]) => list.map(([code, word]) => ({ name, code, word })));
    const readWords = () => Promise.all(examples.map(async ({ name, code }, i) => {
        const { note, findings } = await harness.check(`\`\`\`${name}\n${code}\n\`\`\``, `unknown ${i}.md`);
        const lines = note.text.split('\n');
        const words = findings.filter(({ isUnknownName }) => isUnknownName).map(({ range: { start, end } }) => lines[start.line]!.slice(start.character, end.character));
        return { name, code, word: words.join(', ') };
    }));
    // With several files to check, basedpyright may report on one before it has finished it, and again afterwards.
    assert.deepEqual(await retryUntil(readWords, (found) => isDeepStrictEqual(found, examples)), examples);
});

test('tells errors, warnings, and unused code apart', async () => {
    const expected: [string, string, [string, string, boolean][]][] = [
        ['cpp', 'void f() { int unused = 1; }', [['warning', '-Wunused-variable', false]]],
        ['c', 'static int count = 0;\nstatic void help(void) {}\nint main(void) { return 0; }', [['warning', '-Wunused-variable', false], ['warning', '-Wunused-function', false]]],
        ['c', 'printf("%s", 1);', [['warning', '-Wformat', false]]],
        ['cpp', 'int x = "a";', [['error', 'init_conversion_failed', false]]],
        ['python', 'import math', [['warning', 'reportUnusedImport', false]]],
        ['python', 'class A:\n    x: int = 1\n\nA().x = "s"', [['error', 'reportAttributeAccessIssue', false]]],
        ['c', 'int getline(char line[], int max);\ngetlin(0, 1);\ngetline(2);', [['error', '-Wimplicit-function-declaration', true], ['error', 'typecheck_call_too_few_args', false]]],
        ['c', 'struct dirent { int inum; };\nint main(void) { return readdir(0)->d_nam[0]; }', [['error', 'no_member', true]]],
        ['c', '#include <stdio.h>\nstruct stat { int x; };\nint main(void) { return stat(1); }', [['error', '-Wimplicit-function-declaration', true]]],
        ['ts', 'import { readFileSync } from "node:fs";', [['warning', '6133', false]]],
        ['ts', 'const x: number = "a";', [['error', '2322', false]]],
        ['js', 'const area = (r) => {\n  const pi = Math.round(3.1), unused = 2;\n  return pi * r;\n};', [['warning', '6133', false]]],
        ['js', 'const first = (a, b) => a;', [['warning', '6133', false]]],
        ['js', 'const f = (a) => { const b = a; const unused = 2; return b; };', [['warning', '6133', false]]],
        ['js', 'const { a = () => {\n  const x = 1, unused = 2;\n  return x;\n}, b } = {};', [['warning', '6133', false]]],
        ['js', 'const [value] = [1].map((x) => {\n  const unused = 2;\n  return x * 3;\n});\nvalue;', [['warning', '6133', false]]],
        ['js', 'const api = {\n  save(data) {\n    const { x, y } = data;\n    return x;\n  },\n};', [['warning', '6133', false]]],
    ];
    for (const [i, [name, code, wanted]] of expected.entries()) {
        // In a file that is open already, clangd first answers with the headers of the code before.
        const { findings } = await harness.check(`\`\`\`${name}\n${code}\n\`\`\``, `level-${i}.md`);
        assert.deepEqual(findings.map(({ severity, code: found, isUnknownName }) => [severity, found, isUnknownName]), wanted, code);
    }
    const { note } = await harness.check('```ts\nfoo;\n```', 'level.md');
    assert.equal(await harness.service.readHover(note, { line: 1, character: 1 }), null, 'nothing is known about an unknown name');
});

test('has no findings for correct excerpts that are not complete files', async () => {
    const text = readFileSync(new URL('fixtures/excerpts.md', import.meta.url), 'utf8');
    const blocks = text.split(/^(?=```\w)/m).slice(1);
    assert.equal(findCodeBlocks(text).length, blocks.length, 'every block is checked');
    const python = blocks.filter((block) => block.startsWith('```python'));
    const others = blocks.filter((block) => !python.includes(block));
    // In parts, so that each gets enough time on a busy computer.
    const parts = [python, ...Array.from({ length: Math.ceil(others.length / 20) }, (_, i) => others.slice(20 * i, 20 * i + 20))];
    for (const [i, part] of parts.entries()) {
        // Python is finished once it has found the mistake at the end.
        const { note } = await harness.check([...part, '```python\nmissing\n```'].join('\n'), `excerpts-${i}.md`);
        const lines = note.text.split('\n');
        const findings = await retryUntil(() => harness.service.getFindings(note.id), (found) => found.some(({ range }) => range.start.line === lines.length - 2));
        assert.deepEqual(findings.map(({ range, message }) => `${lines[range.start.line]}: ${message}`), ['missing: "missing" is not defined']);
    }
});

test('reports mistakes in excerpts where they are', async () => {
    const mistakes: [string, string, string][] = [
        ['cpp', 'std::puts("a");\nint y = 3 +', '2:11'],
        ['cpp', 'int f() {\n  return 1;\n}\nint y = f()', '4:11'],
        ['cpp', 'if (std::rand()) {\n  std::puts("a");', '2:17'],
        ['cpp', 'struct A { int x; };\nA a{1};\na.y = 2;', '3:2'],
        ['c', 'int main(void) {\n  int x = "a";\n  return x;\n}', '2:6'],
        ['cuda', '__device__ int twice(int x) { return 2 * x; }\nint y = twise(threadIdx.x);', '2:8'],
        ['python', 'def f():\n    return x', '2:11'],
        ['python', 'import asyncio\ndef main(\n    count=1,\n):\n    if count:\n# Waits.\n        await asyncio.sleep(count)', '7:8'],
        ['python', 'import asyncio\ndef main():\n    async with asyncio.Lock():\n        pass', '3:4'],
        ['ts', 'const count: number = "a";', '1:6'],
        ['ts', 'document.getElementById("name")!.value = "a";', '1:33'],
        ['js', 'document.getElementById("name").innerHtml = "a";', '1:32'],
        ['js', 'parseInt(document.body);', '1:9'],
        ['js', 'JSON.parse({ a: 1 });', '1:11'],
        ['js', 'const age = 5;\nif (age === "5") console.log(age);', '2:4'],
        ['js', 'let age = 5;\nage = "5";\nconst word = "a";\nword.push(age);', '4:5'],
        ['js', 'const button = document.createElement("button");\nbutton.onclick = console.log("a");', '2:0'],
        ['jsx', 'const Hello = ({ name, size }) => <b>{name}{size}</b>;\nconst hello = <Hello name="a" siz={3} />;', '2:30'],
        ['js', 'const count = 1;\ncount();', '2:0'],
        ['js', 'const count = 1;\ncount = 2;', '2:0'],
        ['js', 'for (const x of { a: 1 }) console.log(x);', '1:16'],
        ['js', 'function Dog() {}\nDog.prototype.bark = () => 1;\nnew Dog().brak();', '3:10'],
        ['ts', 'const s = `abc\n', '1:14'],
        ['jsx', 'class Counter extends React.Component {\n  add() { this.setState({ n: this.props.n }); }\n}\nclass Double extends Counter {}\nnew Double({ n: 1 }).forceUpdate();\nDouble.create();', '1:22'],
        ['ts', 'import {\n  Agent,\n} from "agent-base";\nclass MyAgent<T> extends Agent {\n  run() { return this.options; }\n}\nnew MyAgent<string>({ size: 1 }).close();', '3:7'],
        ['js', 'function Dog() { this.age = 1; }\nutil.inherits(Dog, Animal);\nnew Dog().speak();', '2:0,2:19'],
        ['js', 'class Animal {}\nconst fast = require("fast");\nclass Dog extends Animal {}\nnew Dog().speak(fast);', '2:21,4:10'],
        ['ts', 'class Animal {}\nclass Dog extends Animal {}\nnew Dog(1);\nnew Dog().speak();\nmissing;', '3:8,4:10,5:0'],
        ['js', '{ id: 1, name: missing }', '1:15'],
        ['ts', 'type Shape = { kind: "a"; x: 1 } | { kind: "b"; y: 1 };\nexport const read = (shape: Shape) => shape.y;', '2:44'],
        ['js', 'import.meta.missing;', '1:12'],
        ['ts', 'const options: { deep: true } = { deep: true };\nexport const size = options.size;', '2:28'],
        ['js', 'const sides = 4\nclass Shape {}\nclass Square extends Shape {}\nnew Square().aera()\nmodule.exports = require("missing")', '4:13,5:25'],
        ['js', 'let sides\nclass Shape {}\nclass Square extends Shape {}\nprocess.nextTick(() => new Square().aera(sides))', '4:36'],
        ['js', 'function half(n) { return n; }\nfunction twice(n) { return n; }\nhalf(1, 2);', '3:8'],
        ['js', '{\n  id: 1\n  name: 2\n}', '3:2'],
        ['js', '/** @type {number} */\nlet count = "a";', '2:4'],
        ['js', '/** @param {string} name */\nfunction greet(name) { return name; }\ngreet(5);', '3:6'],
    ];
    for (const [name, code, place] of mistakes) {
        const { findings } = await harness.check(`\`\`\`${name}\n${code}\n\`\`\``, 'mistake.md');
        const places = findings.filter(({ severity }) => severity === 'error').map(({ range: { start } }) => `${start.line}:${start.character}`);
        assert.equal([...new Set(places)].join(), place, code);
    }
    const [call] = (await harness.check('```ts\nconst n: number = Math.random;\n```', 'mistake.md')).findings;
    assert.equal(call?.message, "Type '() => number' is not assignable to type 'number'. Did you mean to call this expression?");
    // The later block belongs to the open bracket for Python, so nothing can be said about it.
    const { findings } = await harness.check('```python\nprint(1,\n```\n```python\nx = 1\n```', 'mistake.md');
    assert.deepEqual(findings.map(({ range }) => range.start.line), [1]);
});

test('reports in JavaScript what is a mistake there too', async () => {
    writeFileSync(path.join(harness.folder, 'area.js'), 'export const circleArea = 1;\n');
    writeFileSync(path.join(harness.folder, 'size.js'), 'export default function size() {}\n');
    const mistakes: Record<string, string> = {
        2300: 'class A {}\nclass A {}',
        2304: 'missing();',
        2305: 'import { size } from "./area.js";\nsize();',
        2307: 'import x from "missing";\nx();',
        2322: 'document.body.onclick = console.log(1);',
        2335: 'class A { constructor() { super(); } }',
        2337: 'function f() { super(); }',
        2339: '"a".missing;',
        2345: 'JSON.parse({});',
        2349: 'const a = 1;\na();',
        2350: 'const f = () => 1;\nnew f();',
        2351: 'const a = 1;\nnew a();',
        2353: 'fetch("/a", { missing: 1 });',
        2357: '5++;',
        2364: '5 = 3;',
        2367: '1 === "1";',
        2377: 'class A {}\nclass B extends A { constructor() { this.a = 1; } }',
        2392: 'class A { constructor() {} constructor() {} }',
        2448: 'console.log(a);\nconst a = 1;',
        2449: 'new A();\nclass A {}',
        2451: 'let a = 1;\nlet a = 2;',
        2462: 'const [...a, b] = [1, 2];',
        2488: 'for (const each of 5) console.log(each);',
        2492: 'try {} catch (error) { let error = 1; }',
        2506: 'class A extends A {}',
        2507: 'class A extends 5 {}',
        2528: 'export default 1;\nexport default 2;',
        2540: 'const a = Object.freeze({ b: 1 });\na.b = 2;',
        2551: 'console.logg(1);',
        2552: 'const total = 1;\nconsole.log(totl);',
        2554: 'Math.pow(2);',
        2555: 'Object.assign();',
        2561: 'fetch("/a", { metod: "POST" });',
        2576: 'class A { static f() {} }\nnew A().f();',
        2588: 'const a = 1;\na = 2;',
        2613: 'import circleArea from "./area.js";\ncircleArea;',
        2614: 'import { missing } from "./size.js";\nmissing;',
        2629: 'class A {}\nA = 1;',
        2630: 'function f() {}\nf = 1;',
        2632: 'import { circleArea } from "./area.js";\ncircleArea = 2;',
        2657: 'const a = <b></b><i></i>;',
        2662: 'class A { static f() {} g() { f(); } }',
        2663: 'class A { f() {} g() { f(); } }',
        2693: 'number;',
        2703: 'const a = 1;\ndelete a;',
        2724: 'import { circelArea } from "./area.js";\ncircelArea;',
        2769: 'Array.from(5);',
        2779: 'const a = {};\na?.b = 1;',
        2839: 'if ([] === []) console.log(1);',
        2845: 'NaN === NaN;',
        2882: 'import "missing";',
    };
    for (const [code, text] of Object.entries(mistakes)) {
        const { findings } = await harness.check(`\`\`\`jsx\n${text}\n\`\`\``, 'mistake.md');
        assert(findings.some((finding) => finding.code === code && finding.severity === 'error'), `${code}: ${text}\n${JSON.stringify(findings)}`);
    }
});

test('checks each version of a class or function as if it were the only one', async () => {
    const { findings } = await harness.check([
        '```python', 'class Node:', '    def __init__(self, val):', '        self.val = val', 'def show(head: Node) -> list[Node]:', '    print(head.val)', '    return [head]', 'nodes: list[Node] = show(Node(1))', 'print(missing)', '```',
        '```python', 'class Node:', '    def __init__(self, key):', '        self.key = key', 'def show(head: Node):', '    print(head.val)', '```',
        '```python', 'class Twice:', '    def run(self): pass', '    def run(self): pass', '```',
        '```python', 'class Thrice:', '    def run(self): pass', '    def run(self): pass', '```',
        '```python', 'def fib(n: int):', '    if n < 2: return missing(fib)', '    return fib(n - 1) + fib(n - 2)', 'print(fib(5), fib("a"))', '```',
        '```python', 'def fib(n, memo):', '    memo[n] = fib(n - 1)', '    return memo[n]', '```',
        '```python', 'import math', 'def load(path: str, size=1): return [path] * size', 'def main():', '    names = load("a")', '    def add():', '        names.append("b")', '    add()', '    load(', '        "a",', '        size=2,', '    )', '    return math.sqr(2)', 'if main():', '    load(', '        5,', '    )', '```',
        '```python', 'def load(path): return {path: 1}', '```',
        '```python', 'import collections', 'def size(name: str, shape):', '    count = shape.size + name.lenght()', '    if count: return size("a", shape)', '    import pandsa', '    from json import laod', '    cuont += laod(pandsa)', 'class Orderedict: pass', 'def order(): return collections.Orderedict()', '```',
        '```python', 'def size(name): return len(name)', 'class Orderedict: pass', '```',
    ].join('\n'), 'versions.md');
    assert.deepEqual(findings.map(({ code, range }) => [code, range.start.line]), [
        ['reportUndefinedVariable', 8], ['reportAttributeAccessIssue', 15], ['reportRedeclaration', 19], ['reportRedeclaration', 24],
        ['reportUndefinedVariable', 29], ['reportArgumentType', 31], ['reportCallIssue', 35],
        ['reportAttributeAccessIssue', 50], ['reportArgumentType', 53],
        ['reportAttributeAccessIssue', 62], ['reportMissingImports', 64], ['reportAttributeAccessIssue', 65], ['reportUnboundVariable', 66], ['reportAttributeAccessIssue', 68],
    ]);
});

test('lets Python blocks give one name to a function and to a variable', async () => {
    const { note, findings } = await harness.check([
        '```python', 'def rate(n: int): return str(n)', 'count: int = 0', 'for word in ["a", "b"]:', '    count += 1', 'print(count + 1)', '```',
        '```python', 'from math import dist', 'from collections import namedtuple', 'Point = namedtuple("Point", "x y")', 'p = Point(1, 2)', 'print(p.x, dist([1.0], [2.0]))', 'number: int = rate(1)', '```',
        '```python', 'class Point:', '    pass', 'def count(words): return len(words)', 'async def dist(a, b): return a - b', '```',
        '```python', 'def half(n: int): return n / 2', 'half = half("a")', 'print(missing)', '```',
        '```python', 'from functools import cache', '@cache', 'def table(i: int): return i', 'def data(): return 1', 'def step(x): return x', 'def f(x): return x', 'def g(x): return x', 'def left(x): return x', 'def size(x): return x', 'def fault(x): return x', 'def shared(x): return x', 'class Node:', '    pass', '```',
        '```python', 'import json', 'table = [0] * 5', 'for i in range(5): table[i] = i', 'data = json.loads("{}")', 'print(data["a"])', 'for i, (step, _) in enumerate([(1, 2)]): print(step + 1)', 'with open("a") as f, open("b") as g: print(f.read(), g.read())', '(left, right) = 1, 2', 'print(left + right)', 'if (size := 3) > 2: print(size + 1)', 'try: pass', 'except ValueError as fault: print(fault.args)', '```',
        '```python', 'from missing_module import (', '    first,', '    second as shared,', ')', 'print(first, shared[0])', 'Node.head = 3', 'def g2():', '    width = 1', '    return width', '```',
        '```python', 'def width(x): return x', 'width(1, 2)', 'Node(1)', 'on_click: type[Node] = Node()', 'on_click = Node', '```',
        '```python', 'settings = dict(', '    name=str(max(1, 2)),', '    width=width,', ')', '```',
    ].join('\n'), 'names.md');
    assert.deepEqual(findings.map(({ code, range }) => [code, note.text.split('\n')[range.start.line]]), [
        ['reportAssignmentType', 'number: int = rate(1)'], ['reportAssignmentType', 'half = half("a")'], ['reportArgumentType', 'half = half("a")'], ['reportUndefinedVariable', 'print(missing)'],
        ['reportMissingImports', 'from missing_module import ('], ['reportAttributeAccessIssue', 'Node.head = 3'],
        ['reportCallIssue', 'width(1, 2)'], ['reportCallIssue', 'Node(1)'], ['reportAssignmentType', 'on_click: type[Node] = Node()'],
    ]);
    for (const mistake of ['data = dict(a=1', 'data = = 3', 'def show(n): return data(n) + * 2']) {
        const text = `\`\`\`python\ndef data(n): return n\n\`\`\`\n\`\`\`python\n${mistake}\n\`\`\`\n\`\`\`python\ndata = 1\ndef show(): pass\n\`\`\``;
        const { findings: [found] } = await harness.check(text, 'syntax.md');
        assert.deepEqual([found?.code, found?.range.start.line], [undefined, 4], mistake);
    }
});

test('checks the Python below code that would end the program', async () => {
    for (const end of ['return 1', 'raise ValueError', 'while True:\n    for x in []: break', 'break', 'continue', 'exit(1)', 'quit()']) {
        const { findings } = await harness.check(`\`\`\`python\n${end}\n\`\`\`\n\`\`\`python\nmissing\n\`\`\``, 'end.md');
        assert.equal(findings.at(-1)?.code, 'reportUndefinedVariable', end);
    }
});

test('keeps blocks apart, except those in Python', async () => {
    const { findings } = await harness.check([
        '```js', 'const limit = 1;', 'console.log(limit);', '```',
        '```js', 'const limit = 2;', 'console.log(limit);', '```',
        '```c', 'int main(void) { return 0; }', '```',
        '```c', 'int main(void) { return 1; }', '```',
        '```python', 'class Solution:', '    size = 1', '```',
        '```python', 'class Solution:', '    size = "a"', '', 'raise ValueError(Solution.size)', '```',
        '```python', 'print(Solution.size, missing)', '```',
    ].join('\n'), 'apart.md');
    assert.deepEqual(findings.map(({ code, range }) => [code, range.start.line]), [['reportUndefinedVariable', 25]]);
});

test('finds definitions in the note and in headers', async () => {
    const text = '> ```cuda\n> __device__ int twice(int x) { return 2 * x; }\n> int four = twice(2);\n> cudaFree(nullptr);\n> ```\n```python\nimport math\ndef area(r): return r\n```\n```python\narea(math.pi)\n```';
    const { note } = await harness.check(text, 'definitions.md');
    assert.deepEqual(await harness.service.findDefinitions(note, { line: 2, character: 14 }), [{ range: { start: { line: 1, character: 17 }, end: { line: 1, character: 22 } } }]);
    const [header] = await harness.service.findDefinitions(note, { line: 3, character: 4 });
    assert.match(header?.path ?? '', /cuda_runtime(?:_api)?\.h$/);
    assert.deepEqual(await harness.service.findDefinitions(note, { line: 10, character: 1 }), [{ range: { start: { line: 7, character: 4 }, end: { line: 7, character: 8 } } }]);
    assert.deepEqual(await harness.service.findDefinitions(note, { line: 0, character: 4 }), []);
    assert.equal(await harness.service.readHover(note, { line: 4, character: 3 }), null);
});
