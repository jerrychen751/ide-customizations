import { type CodeBlock, findCodeBlocks, type SnippetExtension, type SnippetLanguage, type SourceLine } from './fences.ts';

export interface Position {
    line: number;
    character: number;
}

export interface Range {
    start: Position;
    end: Position;
}

// A line without a source was added here and has no place in the note.
interface VirtualLine {
    text: string;
    source?: { block: number; line: number; character: number };
    // How many characters were added in front of the code.
    addedLength?: number;
}

// The file that a language server sees in place of one block, or of all Python blocks of a note.
export interface VirtualDocument {
    language: SnippetLanguage;
    extension: SnippetExtension;
    text: string;
    lines: VirtualLine[];
    // The first line inside the wrapper function, when the code needed one.
    wrapperStart?: number;
}

export const WRAPPER_NAME = '__md_snippet__';
// Stands before the names of a header that the snippet uses for something of its own.
export const SYSTEM_PREFIX = '__system_';

// Blocks without any #include are excerpts that take these for granted. Without them every printf and std::vector would count as unknown.
const HEADERS_C = ['arpa/inet', 'assert', 'ctype', 'dirent', 'errno', 'fcntl', 'float', 'inttypes', 'limits', 'math', 'netdb', 'poll', 'pthread', 'semaphore', 'signal', 'stdarg', 'stdatomic', 'stdbool', 'stddef', 'stdint', 'stdio', 'stdlib', 'string', 'sys/mman', 'sys/socket', 'sys/stat', 'sys/time', 'sys/types', 'sys/wait', 'time', 'unistd'];
const OPTIONAL_HEADERS_C = new Set(['arpa/inet.h', 'dirent.h', 'netdb.h', 'poll.h', 'pthread.h', 'semaphore.h', 'sys/mman.h', 'sys/socket.h', 'sys/time.h', 'sys/wait.h', 'unistd.h']);
const HEADERS_CPP = ['algorithm', 'any', 'array', 'atomic', 'barrier', 'bit', 'bitset', 'cassert', 'cctype', 'cerrno', 'cfloat', 'charconv', 'chrono', 'climits', 'cmath', 'compare', 'complex', 'concepts', 'condition_variable', 'coroutine', 'csignal', 'cstdarg', 'cstddef', 'cstdint', 'cstdio', 'cstdlib', 'cstring', 'ctime', 'deque', 'exception', 'expected', 'filesystem', 'format', 'fstream', 'functional', 'future', 'initializer_list', 'iomanip', 'iostream', 'iterator', 'latch', 'limits', 'list', 'map', 'memory', 'mutex', 'new', 'numbers', 'numeric', 'optional', 'print', 'queue', 'random', 'ranges', 'ratio', 'regex', 'semaphore', 'set', 'shared_mutex', 'source_location', 'span', 'sstream', 'stack', 'stdexcept', 'string', 'string_view', 'system_error', 'thread', 'tuple', 'type_traits', 'typeinfo', 'unordered_map', 'unordered_set', 'utility', 'variant', 'vector'];
const OPTIONAL_HEADERS_CPP = new Set(['expected', 'print']);

// Replaces comments, strings, and character literals with spaces of the same length, so that brackets and semicolons can be counted. A quote mark inside a number, as in 1'000, is no literal.
export function blankLiterals(code: string): string {
    return code.replace(/\/\/(?:\\\n|[^\n])*|\/\*[\s\S]*?(?:\*\/|$)|\b(?:u8|[uUL])?R"([^()\\\s]{0,16})\([\s\S]*?(?:\)\1"|$)|"(?:\\[\s\S]|[^"\\\n])*"?|`(?:\\[\s\S]|[^`\\])*`?|'(?<!\b\d[\w']{0,40}')(?:\\[\s\S]|[^'\\\n])*'?/g, (literal) => literal.replace(/[^\n]/g, ' '));
}

// Of a conditional such as #if, only the first branch counts, because every branch may open the same brace.
function blankElseBranches(lines: string[]): string[] {
    let nesting = 0;
    let skippedNesting = 0;
    return lines.map((line) => {
        const directive = /^\s*#\s*(\w+)/.exec(line)?.[1] ?? '';
        if (directive.startsWith('if')) nesting++;
        else if (directive.startsWith('el') && skippedNesting === 0) skippedNesting = nesting;
        const isEnd = directive === 'endif' && nesting === skippedNesting;
        const isSkipped = skippedNesting > 0 && !isEnd;
        if (isEnd) skippedNesting = 0;
        if (directive === 'endif') nesting--;
        return isSkipped ? '' : line;
    });
}

// Stops at the first closing bracket that has no opening one, with a negative number.
export function countOpenBrackets(blanked: string, depth = 0): number {
    for (const char of blanked) {
        if ('([{'.includes(char)) depth++;
        else if (')]}'.includes(char)) depth--;
        if (depth < 0) return depth;
    }
    return depth;
}

// From strict to loose: a 'statement' is only valid inside a function, a 'definition' (which has a body) and 'top' code only outside, and the others in both places.
const ITEM_KINDS = ['statement', 'definition', 'top', 'declaration', 'directive'] as const;
type ItemKind = (typeof ITEM_KINDS)[number];

// A whole-line piece of a block.
interface Item {
    kind: ItemKind;
    code: string;
    // The names that it declares, and possibly a few more.
    names: string[];
    // Line numbers within the block. The end is exclusive.
    from: number;
    to: number;
}

const DEVICE_VARIABLES = /\b(?:threadIdx|blockIdx|blockDim|gridDim)\b/;

function classifyPart(part: string, blanked: string, language: SnippetLanguage): ItemKind {
    if (/^(?:if|else|for|while|do|switch|case|default|try|catch|return|break|continue|goto|throw|delete|new|co_return|co_await|co_yield|asm|__asm__)\b/.test(part) || part.startsWith('{')) return 'statement';
    if (/^(?:template|namespace|inline namespace|extern ?\{\})/.test(part)) return 'definition';
    if (/^(?:using (?:namespace|enum|[\w:]+$)|concept|import|export|module)\b/.test(part)) return 'top';

    const type = /^(?:(?:typedef|static|const|constexpr|extern|inline|volatile) )*(?:struct|class|union|enum)\b[^=(]*?\{\}(.*)$/.exec(part);
    // "struct P p{1, 2}" has a body as well, but without a semicolon in it.
    const isVariable = /^(?:struct|union|enum) (?!class\b|struct\b)\w+ (?!final\b)\w+ ?\{\}/.test(part) && !/\{[^{}]*;/.test(blanked);
    if (type) return isVariable || type[1]?.includes('=') ? 'declaration' : 'definition';
    if (/^(?:using|typedef|static_assert)\b/.test(part)) return 'declaration';

    const functionHead = /^([^=]*?) ?\(\)[^=]*\{\}$/.exec(part)?.[1];
    // A macro such as FOR(i, n) { ... } looks like a definition without a return type.
    if (functionHead !== undefined && !/\b(?:if|for|while|switch)$/.test(functionHead) && (/[\w>][\s*&]+[~\w:]+$|::/.test(functionHead) || functionHead === 'main')) return 'definition';
    if (/^(?:static |inline |const |extern )*__(?:global|device|host|constant|managed)__\b/.test(part)) return 'top';
    if (/^(?:extern|inline|constinit|consteval)\b/.test(part)) return 'top';
    // A static function without its body, and the members of a class, which are defined outside of it.
    if (/^static\b[^={}]*\(\)(?: noexcept)?$|::~?\w+ ?\(\)[^={}]*= ?(?:default|delete)$|^(?:[\w:]+[\s*&]+)+\w+(?:::\w+)+ ?(?:=|\[\]|\{\}|$)/.test(part)) return 'top';

    // Values that only code inside a function can use.
    if (/\[\s*[&=]/.test(blanked) || (language === 'cuda' && DEVICE_VARIABLES.test(blanked))) return 'statement';
    if (language === 'c' && /^[^=]*=[\s\S]*?\b(?!(?:sizeof|[A-Z][A-Z_\d]*)\b)[A-Za-z_]\w*\s*\(|^[^=]*\[\s*[a-z]\w*\s*\]/.test(blanked)) return 'statement';
    const declaration = /^(?:(?:const|constexpr|static|volatile|register|thread_local|struct|class|enum|union|typename|__shared__|unsigned|signed|long|short) ){0,6}(?:::)?\w+(?:::\w+)*(?: (?:long|int|char|double|short|unsigned|signed|const)){0,4}(?: ?[*&]+ ?(?:(?:const|restrict|__restrict__|__restrict) )?| (?:__restrict__ )?)(?:\[\]|\w+|\(\)(?= ?\(\))) ?(?:[=,:]|\(\)|\[\]|\{\}|$)/;
    return declaration.test(part) ? 'declaration' : 'statement';
}

function classifyCode(blanked: string, language: SnippetLanguage): Pick<Item, 'kind' | 'names'> {
    // Empties every bracket pair, and adds the closing ones that a cut-off snippet lacks.
    let collapsed = '';
    const open: string[] = [];
    for (const char of blanked.trim()) {
        if ('([{'.includes(char)) {
            if (open.length === 0) collapsed += char;
            open.push(char === '(' ? ')' : char === '[' ? ']' : '}');
        } else if (')]}'.includes(char)) {
            const closer = open.pop();
            if (open.length === 0) collapsed += closer ?? char;
        } else if (open.length === 0) collapsed += char;
    }
    if (open[0]) collapsed += open[0];
    let flat = collapsed.replace(/\s+/g, ' ').slice(0, 600)
        .replace(/^(?:\[\] ?)+|\b(?:alignas|__attribute__) ?\(\) ?/g, '')
        .replace(/\boperator ?(?:\(\)|\[\]|[^\s\w(]+)/g, 'operator_')
        .replace(/\bdecltype ?\(\)/g, 'auto');
    // Template arguments go too, innermost first. The arrows of "<<" and "->" are not theirs.
    for (let previous = ''; flat !== previous;) {
        previous = flat;
        flat = flat.replace(/(?<!<) ?<(?!<)[^<>;]*(?<!-)>/g, '');
    }
    const parts = flat.split(';').map((part) => part.trim()).filter((part) => part !== '');
    const kinds = parts.map((part) => classifyPart(part, blanked, language));
    // The names of these are inside of brackets.
    const names = /\b(?:enum|typedef)\b|\bauto\s*(?:&+\s*)?\[|\(\s*\*/.test(blanked) ? blanked.match(/\w+/g) : parts.flatMap((part) => part.match(/[A-Za-z_]\w*(?= ?(?:[=,[({]|:(?!:)|$))/g) ?? []);
    return { kind: ITEM_KINDS.find((kind) => kinds.includes(kind)) ?? 'declaration', names: names ?? [] };
}

// Cuts a block into whole-line pieces. Comments go with the code below them.
function splitItems(lines: string[], language: SnippetLanguage): Item[] {
    const items: Item[] = [];
    // Where the code of the next item starts, after its comments.
    let start: number | undefined;
    let depth = 0;
    const push = (item: Pick<Item, 'kind' | 'names'>, code: string, to: number) => {
        items.push({ ...item, code, from: items.at(-1)?.to ?? 0, to });
        start = undefined;
        depth = 0;
    };
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i] ?? '';
        if (line.trim() === '') continue;
        const [, directive, name = ''] = (start === undefined && /^\s*#\s*(\w+)\s*(\w*)/.exec(line)) || [];
        const from = i;
        if (directive?.startsWith('if')) {
            for (let nesting = 1; nesting > 0 && i + 1 < lines.length;) {
                i++;
                const inner = /^\s*#\s*(\w+)/.exec(lines[i] ?? '')?.[1] ?? '';
                nesting += inner.startsWith('if') ? 1 : inner === 'endif' ? -1 : 0;
            }
            // What is in a nested conditional counts as if it were directly in this one.
            const inner = splitItems(lines.slice(from + 1, i).map((each) => (/^\s*#\s*(?:if|endif)/.test(each) ? '' : each)), language);
            const code = lines.slice(from, i + 1).join('\n');
            const kind = ITEM_KINDS.find((each) => inner.some((item) => item.kind === each));
            push({ kind: kind ?? 'directive', names: inner.flatMap(({ names }) => names) }, code, i + 1);
            continue;
        }
        if (directive) {
            while (/\\\s*$/.test(lines[i] ?? '') && i + 1 < lines.length) i++;
            // A pragma such as "#pragma unroll" belongs to the loop below it.
            if (directive !== 'pragma') push({ kind: directive === 'include' ? 'top' : 'directive', names: [name] }, lines.slice(from, i + 1).join('\n'), i + 1);
            continue;
        }
        start ??= i;
        depth = countOpenBrackets(line, depth);
        if (depth > 0) continue;
        const readCode = () => lines.slice(start, i + 1).join('\n');
        if (/\}\s*$/.test(line)) {
            let below = i + 1;
            while (lines[below]?.trim() === '') below++;
            const next = lines[below]?.trimStart() ?? '';
            // "} catch", "};" and an initializer list go on after the brace, and so does a constructor that sets its members with braces.
            if (/^(?:catch\b|[;,.)])/.test(next) || (next.startsWith('{') && /^[^{};]*\)[^{};]*:[^:]/.test(readCode()))) continue;
        } else if (!/;\s*$/.test(line) && !(start === i && /^\s*(?:public|private|protected|default|case\b[^:]*)\s*:\s*$/.test(line))) continue;
        const code = readCode();
        push(classifyCode(code, language), code, i + 1);
    }
    const last = items.at(-1);
    if (start !== undefined) {
        const code = lines.slice(start).join('\n');
        push(classifyCode(code, language), code, lines.length);
    } else if (last) last.to = lines.length;
    return items;
}

function wrapCode(lines: VirtualLine[], blanked: string, language: SnippetLanguage): { lines: VirtualLine[]; wrapperStart?: number } {
    const blankedLines = blankElseBranches(blanked.split('\n'));
    const depth = countOpenBrackets(blankedLines.join('\n').replace(/^[ \t]*#(?:\\\n|[^\n])*/gm, ''));
    // More closing than opening brackets means a cut-off end of something, which no wrapper can complete.
    if (depth < 0) return { lines };

    const items = splitItems(blankedLines, language);
    const deviceFunctions = new Set(items.filter(({ code }) => /\b__device__\b/.test(code) && !/\b__host__\b/.test(code)).flatMap(({ names }) => names));
    const isDeviceCall = (code: string) => [...code.matchAll(/\b(\w+)\s*\(/g)].some(([, name = '']) => deviceFunctions.has(name));
    // Outside a function, only host code can give a variable its value.
    for (const item of items) if (item.kind === 'declaration' && isDeviceCall(item.code)) item.kind = 'statement';
    const hasKind = (...kinds: ItemKind[]) => items.some(({ kind }) => kinds.includes(kind));
    if (!hasKind('statement') && (hasKind('definition') || !hasKind('declaration'))) return { lines };
    if (depth > 0 && items.at(-1)?.kind === 'definition') return { lines };

    // Code outside the wrapper takes the declarations above it along that it uses, and an #include the directives that may configure it.
    const outside = new Set<Item>();
    const usedNames = new Set<string>();
    const macros = new Map<string, string>();
    for (const { kind, code, names } of items) if (kind === 'directive') for (const name of names) macros.set(name, `${macros.get(name) ?? ''} ${code}`);
    let isAboveInclude = false;
    for (const item of [...items].reverse()) {
        const { kind, code, names } = item;
        if (kind === 'statement') continue;
        if (kind !== 'top' && kind !== 'definition' && !names.some((name) => usedNames.has(name)) && !(kind === 'directive' && isAboveInclude)) continue;
        outside.add(item);
        const used: string[] = code.match(/\w+/g) ?? [];
        for (const name of used) {
            if (usedNames.has(name)) continue;
            usedNames.add(name);
            // What a macro uses counts where the macro is used.
            used.push(...(macros.get(name)?.match(/\w+/g) ?? []));
        }
        isAboveInclude ||= /#\s*include\b/.test(code);
    }
    const takeLines = (wanted: Item[]) => wanted.flatMap(({ from, to }) => lines.slice(from, to));
    const hoisted = takeLines(items.filter((item) => outside.has(item)));
    const wrapped = items.filter((item) => !outside.has(item));

    const bare = wrapped.map(({ code }) => code).join('\n');
    // Nearly every function with a name such as __popc or __threadfence is for the device, except for what belongs to the compiler.
    const isDeviceUsed = DEVICE_VARIABLES.test(bare) || /\bclock64\s*\(|\b__(?!builtin_|attribute__|asm|typeof|alignof|extension__)\w+\s*\(/.test(bare) || isDeviceCall(bare);
    const isDevice = language === 'cuda' && (/\b(?:atomic(?:Add|Sub|Exch|Min|Max|Inc|Dec|CAS|And|Or|Xor)|__shfl_\w+|__shared__|__ldg|__(?:ballot|any|all)_sync|__syncwarp)\b/.test(bare)
        || (isDeviceUsed && !/\bcuda[A-Z]\w*\s*\(|<<<|\bstd\s*::\s*(?:cout|cerr|vector|string)\b/.test(bare)));
    return {
        lines: [
            ...hoisted,
            { text: `${isDevice ? '__device__ ' : ''}void ${WRAPPER_NAME}() {` },
            ...takeLines(wrapped),
            // Without a closing brace of its own, the snippet's missing brace is reported in the snippet.
            ...(depth > 0 ? [] : [{ text: '}' }]),
        ],
        wrapperStart: hoisted.length + 1,
    };
}

function toVirtualLines(lines: SourceLine[], block: number): VirtualLine[] {
    return lines.map(({ text, line, character }) => ({ text, source: { block, line, character } }));
}

function createDocument({ language, extension }: CodeBlock, lines: VirtualLine[], wrapperStart?: number): VirtualDocument {
    return { language, extension, text: lines.map(({ text }) => text).join('\n'), lines, ...(wrapperStart === undefined ? {} : { wrapperStart }) };
}

// Finds the names that a block of C gives to types, constants and functions of its own.
function findOwnNames(blanked: string): string[] {
    const code = blanked.replace(/^[ \t]*#(?:\\\n|[^\n])*/gm, '');
    const findNames = (pattern: RegExp) => [...code.matchAll(pattern)].map(([, name = '']) => name);
    const types = findNames(/\b(?:struct|union|enum)\s+(\w+)\s*[{;]/g);
    const aliases = [...findNames(/\btypedef\b[^;{}]*?(\w+)\s*;/g), ...findNames(/\}[\s*]*([a-z_]\w*)\s*[;,]/gi)];
    const constants = findNames(/\benum(?:\s+\w+)?\s*\{([^}]*)/g).flatMap((list) => list.split(',')).flatMap((constant) => /[a-z_]\w*/i.exec(constant)?.[0] ?? []);
    const functions = findNames(/(?:^|[;{}])\s*(?:(?!(?:return|else|do|goto|case)\b)\w+[\s*]+)+([a-z_]\w*)\s*\((?:[^()]|\([^()]*\))*\)\s*(?:__attribute__\s*\(\([^;{]*\)\)\s*)?(?=[{;])/gi);
    // A header can have a struct of the same name that the snippet needs, as in "int stat(const char *path, struct stat *buf)".
    const names = [...types, ...[...aliases, ...constants, ...functions].filter((name) => !new RegExp(`\\b(?:struct|union)\\s+${name}\\b`).test(code))];
    // A keyword can stand where a name is expected, as in "int count __attribute__((unused))" or behind the bracket in "} return;".
    return names.filter((name) => !/^(?:break|continue|return|volatile|__\w+)$/.test(name));
}

// Finds the names for which a snippet does not want a macro of a header: those of its own macros, and in C, where a struct holds no code, of the members of its structs.
function findPlainNames(blanked: string, language: SnippetLanguage): string[] {
    const bodies = language !== 'c' ? [] : [...blanked.matchAll(/\b(?:struct|union)(?:\s+\w+)?\s*\{((?:[^{}]|\{(?:[^{}]|\{[^{}]*\})*\})*)\}/g)].map(([, body = '']) => body.replace(/\)\s*\([^()]*\)/g, ')').replace(/[=:][^,;{}]*/g, ';'));
    const members = bodies.flatMap((body) => [...body.matchAll(/\b([a-z_]\w*)\s*(?:\[[^\]]*\]\s*)*[;,]|\(\s*\*\s*(\w+)\s*\)/gi)].map(([, name = '', pointer = name]) => pointer));
    // A macro below an #if may belong to another system.
    const macros = [...blanked.replace(/^[ \t]*#[ \t]*if[^]*?^[ \t]*#[ \t]*endif/gm, '').matchAll(/^[ \t]*#[ \t]*define[ \t]+(\w+)/gm)].map(([, name = '']) => name);
    return [...members, ...macros];
}

function buildNativeDocument(block: CodeBlock): VirtualDocument {
    const { language, lines } = block;
    const blanked = blankLiterals(lines.map(({ text }) => text).join('\n'));
    const wrapped = wrapCode(toVirtualLines(lines, 0), blanked, language);
    const added: string[] = [];
    if (!/^[ \t]*(?:#\s*include\b|import\s)/m.test(blanked)) {
        // Next to those of CUDA, the C++ headers make a check three times as slow.
        const needsCpp = language === 'cpp' || (language === 'cuda' && /\bstd\b/.test(blanked));
        // The headers are not in the snippet, so it may use their names for something else. C++ has most of them in a namespace.
        const ownNames = new Set(language === 'c' ? findOwnNames(blanked) : []);
        const optionalHeaders = needsCpp ? OPTIONAL_HEADERS_CPP : OPTIONAL_HEADERS_C;
        const headers = (needsCpp ? HEADERS_CPP : HEADERS_C.map((name) => `${name}.h`)).flatMap((name) =>
            (optionalHeaders.has(name) ? [`#if __has_include(<${name}>)`, `#include <${name}>`, '#endif'] : [`#include <${name}>`]));
        added.push(
            ...[...ownNames].map((name) => `#define ${name} ${SYSTEM_PREFIX}${name}`),
            ...headers,
            ...new Set([...ownNames, ...findPlainNames(blanked, language)].map((name) => `#undef ${name}`)),
        );
    }
    return createDocument(block, [...added.map((text) => ({ text })), ...wrapped.lines], wrapped.wrapperStart && added.length + wrapped.wrapperStart);
}

// The server does not look at code behind a raise, a return, an exit, or an endless loop, which would leave out all blocks below. Here these depend on a condition.
function keepRunning(lines: VirtualLine[]): VirtualLine[] {
    const result: VirtualLine[] = [];
    let loop: VirtualLine[] | undefined;
    const endLoop = (next: string) => {
        const code = loop?.map(({ text }) => text).join('\n') ?? '';
        const indent = /^[ \t]+(?=[^\s#])/m.exec(code)?.[0];
        // A bracket or string that is still open would take in the added line.
        const isOpen = /'''|"""/.test(code) || /^[)\]}]/.test(next);
        if (indent && !isOpen) result.push({ text: `${indent}if input(): break` });
        loop = undefined;
    };
    for (const line of lines) {
        if (loop && /^[^\s#]/.test(line.text)) endLoop(line.text);
        loop?.push(line);
        if (/^while (?:True|1)\s*:\s*(?:#.*)?$/.test(line.text)) loop = [];
        const added = /^(?:(?:raise|return|break|continue)\b|assert False\b|(?:sys\.|os\._)?exit\(|os\.abort\(|quit\()/.test(line.text) ? 'if input(): ' : '';
        result.push(added === '' ? line : { ...line, text: added + line.text, addedLength: added.length });
    }
    if (loop) endLoop('');
    return result;
}

function buildPythonDocument(first: CodeBlock, others: CodeBlock[]): VirtualDocument {
    return createDocument(first, [first, ...others].flatMap((block, i) => [
        // This line keeps a block that ends in the middle of a definition from reporting its error in the next block.
        ...(i > 0 ? [{ text: '...' }] : []),
        ...(i < others.length ? keepRunning(toVirtualLines(block.lines, i)) : toVirtualLines(block.lines, i)),
    ]));
}

// Makes a list of an excerpt that is only objects, one below the other, which would count as blocks of statements.
function joinObjects(lines: VirtualLine[]): VirtualLine[] {
    const code = blankLiterals(lines.map(({ text }) => text).join('\n'));
    const isObject = (part: string) => /^\{\s*(?:[\w$.]+\s*,\s*)*[\w$]*\s*:[^]*\}$/.test(part) && countOpenBrackets(part.slice(1, -1)) >= 0;
    if (!code.trim().split(/(?<=\})\s*\n(?=\{)/).every(isObject)) return lines;
    let previous = '';
    const blanked = code.split('\n').map((line) => line.trimEnd());
    const joined = lines.flatMap((line, i) => {
        const isNext = previous.endsWith('}') && blanked[i]?.startsWith('{');
        previous = blanked[i] || previous;
        return isNext ? [{ text: ',' }, line] : [line];
    });
    return [{ text: '[' }, ...joined, { text: ']' }];
}

export function buildVirtualDocuments(note: string, isPythonJoined: boolean): VirtualDocument[] {
    const blocks = findCodeBlocks(note);
    const python = blocks.filter(({ language }) => language === 'python');
    const documents = blocks.filter(({ language }) => language !== 'python').map((block) => {
        if (block.language === 'cuda' || block.language === 'cpp' || block.language === 'c') return buildNativeDocument(block);
        return createDocument(block, joinObjects(toVirtualLines(block.lines, 0)));
    });
    const [first, ...others] = python;
    if (!first) return documents;
    return [...documents, ...(isPythonJoined ? [buildPythonDocument(first, others)] : python.map((block) => buildPythonDocument(block, [])))];
}

export function toVirtualPosition({ lines }: VirtualDocument, { line, character }: Position): Position | null {
    const virtualLine = lines.findIndex(({ source }) => source?.line === line);
    const found = lines[virtualLine];
    if (!found?.source) return null;
    const { addedLength = 0 } = found;
    const column = character - found.source.character + addedLength;
    return column < addedLength || column > found.text.length ? null : { line: virtualLine, character: column };
}

export function toNotePosition({ lines }: VirtualDocument, { line, character }: Position): Position | null {
    const found = lines[line];
    const addedLength = found?.addedLength ?? 0;
    if (!found?.source || character < addedLength || character > found.text.length) return null;
    return { line: found.source.line, character: found.source.character + character - addedLength };
}

// A range that runs over several lines ends where its lines stop following each other in the note, so it never covers prose or a fence.
export function toNoteRange(document: VirtualDocument, { start, end }: Range): Range | null {
    const from = toNotePosition(document, start);
    if (!from) return null;
    if (end.line === start.line) {
        const to = toNotePosition(document, end);
        return to && { start: from, end: to };
    }
    let last = start.line;
    while (last < end.line && document.lines[last + 1]?.source?.line === from.line + last + 1 - start.line) last++;
    if (last === end.line && end.character === 0) last--;
    const lastLine = document.lines[last];
    if (!lastLine) return null;
    const to = toNotePosition(document, { line: last, character: last === end.line ? end.character : lastLine.text.length });
    return to && { start: from, end: to };
}

// Whether a position is in no function, block, loop, or lambda of the snippet itself.
export function isOutermost({ lines, wrapperStart = 0 }: VirtualDocument, { line, character }: Position): boolean {
    const first = line < wrapperStart ? 0 : wrapperStart;
    const before = lines.slice(first, line + 1).map(({ text }, i) => (first + i === line ? text.slice(0, character) : text)).join('\n');
    return countOpenBrackets(blankLiterals(before)) === 0;
}
