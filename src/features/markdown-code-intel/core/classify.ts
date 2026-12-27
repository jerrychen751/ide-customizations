import { blankLiterals, countOpenBrackets, isOutermost, type Position, type Range, toNotePosition, toNoteRange, SYSTEM_PREFIX, type VirtualDocument, WRAPPER_NAME } from './virtual.ts';

export interface RelatedLocation {
    message: string;
    // The file that the location is in, or undefined for the virtual file itself.
    path?: string;
    range: Range;
}

// What a language server reported, in positions of the virtual file.
export interface RawFinding {
    range: Range;
    severity: 'error' | 'warning' | 'information' | 'hint';
    code: string | undefined;
    message: string;
    isUnnecessary: boolean;
    related: RelatedLocation[];
}

// What the reader sees, in positions of the note.
export interface Finding {
    range: Range;
    severity: 'error' | 'warning';
    code: string | undefined;
    message: string;
    // The language server does not know the name: a typo, a missing import, or something that does not exist.
    isUnknownName: boolean;
}

const UNKNOWN_NAME_CODES = new Set([
    // clangd: variables and functions, types, members and what is in a namespace, templates, namespaces, and headers.
    'undeclared_var_use', 'undeclared_var_use_suggest', '-Wimplicit-function-declaration', 'undeclared_label_use',
    'unknown_typename', 'unknown_typename_suggest', 'unknown_nested_typename_suggest', 'typename_nested_not_found', 'expected_class_name',
    'no_member', 'no_member_suggest', 'member_decl_does_not_match_suggest', 'field_designator_unknown', 'field_designator_unknown_suggest', 'mem_init_not_member_or_class', 'mem_init_not_member_or_class_suggest',
    'no_template', 'no_template_suggest', 'no_member_template', 'no_member_template_suggest',
    'expected_namespace_name', 'using_directive_suggest', 'using_directive_member_suggest', 'pp_file_not_found',
    // TypeScript: names, members, properties of an object literal, and modules.
    '2304', '2552', '2503', '2833', '18004', '2339', '2551', '2694', '2305', '2724', '2353', '2561', '2307', '2882',
    // basedpyright
    'reportUndefinedVariable', 'reportMissingImports', 'reportMissingModuleSource',
]);

// The errors about meaning, and not syntax, that are a mistake in JavaScript without types too.
const MISTAKE_CODES_JAVASCRIPT = new Set([
    // Names, members, and modules.
    '2304', '2552', '2662', '2663', '2693', '2339', '2551', '2353', '2561', '2576', '2305', '2307', '2613', '2614', '2724', '2882',
    // Declarations and what is assigned to.
    '2300', '2392', '2448', '2449', '2451', '2322', '2357', '2364', '2540', '2588', '2629', '2630', '2632', '2703', '2779', '2462', '2492', '2528',
    // Calls, classes, loops, comparisons, and JSX.
    '2345', '2349', '2350', '2351', '2554', '2555', '2769', '2335', '2337', '2377', '2506', '2507', '2488', '2367', '2839', '2845', '2657',
]);

// Finds where the outermost function starts that a line of Python is in, as far as its block shows it.
function findFunctionStart({ lines }: VirtualDocument, line: number): number | undefined {
    const block = lines[line]?.source?.block;
    let start: number | undefined;
    let indentation = Infinity;
    for (let i = line; i >= 0 && indentation > 0 && lines[i]?.source?.block === block; i--) {
        const { text } = lines[i]!;
        const width = text.search(/\S/);
        // The end of a list of parameters is as far left as its function, and a comment can be anywhere.
        if (width < 0 || width >= indentation || /^\s*[)\]}#]/.test(text)) continue;
        if (/^\s*(?:async\s+)?def\b/.test(text)) start = i;
        indentation = width;
    }
    return start;
}

function getText({ lines }: VirtualDocument, { start, end }: Range): string {
    return lines.slice(start.line, end.line + 1).map(({ text }, i) => text.slice(i === 0 ? start.character : 0, start.line + i === end.line ? end.character : undefined)).join('\n');
}

// Tells whether a declaration of TypeScript or JavaScript stands outside of any function, where its lines are not indented.
function isDeclaredAtTop(document: VirtualDocument, { start, end }: Range): boolean {
    let { line } = start;
    while (line > 0 && /^(?:[\s)\]}]|$)/.test(document.lines[line]?.text ?? '')) line--;
    const code = blankLiterals(getText(document, { start: { line, character: 0 }, end: start }));
    // Several statements can share a line.
    const statementStart = code.lastIndexOf(';') + 1;
    const before = (countOpenBrackets(code.slice(0, statementStart)) === 0 ? code.slice(statementStart) : code).trimStart();
    // When a statement declares several names and none is used, the finding is about the whole statement.
    if (before === '') return /^(?:const|let|var)\b/.test(getText(document, { start, end }));
    if (/^(?:(?:export|default|declare|abstract|async|const)\s+)*(?:function|class|interface|type|enum|namespace)\b[\s*]*$/.test(before)) return true;
    if (!/^(?:(?:export|declare)\s+)*(?:const|let|var)\b/.test(before)) return false;
    // Each bracket that is still open has to belong to a pattern, as in "const { a, b: [c", and not to a function or a value.
    const openings: number[] = [];
    for (const { 0: bracket, index } of before.matchAll(/[()[\]{}]/g)) {
        if ('([{'.includes(bracket)) openings.push(index);
        else openings.pop();
    }
    return [...openings, before.length].every((position) => /(?:\b(?:const|let|var)|[,:[{]|\.\.\.)\s*$/.test(before.slice(0, position)));
}

// Finds the types of TypeScript and JavaScript that have more members than the server knows, because it does not know their parent or because the code replaces their prototype.
function findOpenTypes(document: VirtualDocument, raw: RawFinding[]): Set<string> {
    const unknownNames = new Set<string>();
    for (const { code, range } of raw) {
        if (code === '2304' || code === '2552') unknownNames.add(getText(document, range));
        // Nothing is known about what comes from a module that was not found. For those of Node.js, the code is that of its names.
        if (code !== '2307' && !(code === '2591' && /^['"]/.test(getText(document, range)))) continue;
        const [, names = ''] = /\b(?:import|const|let|var)\s([^;='"]*)(?:=\s*require\(\s*)?$/.exec(getText(document, { start: { line: 0, character: 0 }, end: range.start })) ?? [];
        for (const [name] of names.matchAll(/[\p{L}\p{N}_$]+/gu)) unknownNames.add(name);
    }
    const types = new Set([...document.text.matchAll(/^\s*([\p{L}\p{N}_$]+)\.prototype = |\binherits\(([\p{L}\p{N}_$]+),/gmu)].map(([, replaced, heir]) => replaced ?? heir ?? ''));
    for (const [, type = '', parents = ''] of document.text.matchAll(/\b(?:class|interface)\s+([\p{L}\p{N}_$]+)[^{]{0,200}?\bextends\s+([^{]{1,200})/gu)) {
        if (![...parents.matchAll(/[\p{L}\p{N}_$]+/gu)].some(([name]) => unknownNames.has(name) || types.has(name))) continue;
        types.add(type);
    }
    return types;
}

// Finds the names that a Python block sets outside of its functions and classes, and some text that is no name.
function findSetNames(block: string): Set<string> {
    let outside = block.replace(/^(?:async[ \t]+def|def|class)\b.*(?:\n(?:[ \t#)\]}].*)?)*/gm, '');
    // Within the brackets of a call, "name=" is an argument.
    for (let level = 0; level < 10; level++) outside = outside.replace(/(?<=[\p{L}\p{N}_)\]])\([^()]*\)/gu, '');
    const lists = [
        /^[ \t]*(?:async[ \t]+)?for\b(.*?)\bin\b/gm,
        /^[ \t]*(?:from\b.*?)?\bimport\b[ \t]*(\([^)]*\)|[^\n#]*)/gm,
        /(?<=^[ \t]*(?:(?:async[ \t]+)?with|except)\b.*)\bas\s+([\p{L}\p{N}_]+)/gmu,
        // One or several assignments. A bracket or quote before the = is part of a call or an index.
        /^[ \t]*(\(?(?:[^=("'#\n]+=(?!=))+)/gm,
        /(?<![\p{L}\p{N}_])([\p{L}\p{N}_]+)\s*:=/gu,
    ].flatMap((pattern) => [...outside.matchAll(pattern)].map(([, list = '']) => list.replace(/:[^=]*=/g, '=')));
    return new Set(lists.flatMap((list) => list.split(/[,()*=]/)).map((name) => name.replace(/^.*\bas\b/s, '').trim()));
}

// Finds the names that one Python block defines as a function or class, and another one sets to something else.
function findReusedNames({ language, lines }: VirtualDocument): Set<string> {
    if (language !== 'python') return new Set();
    const blocks = new Map<number, string>();
    for (const { text, source } of lines) if (source) blocks.set(source.block, `${blocks.get(source.block) ?? ''}${text}\n`);
    const names = [...blocks.values()].map((block) => ({
        defined: [...block.matchAll(/^(?:(?:async[ \t]+)?def|class)[ \t]+([\p{L}\p{N}_]+)/gmu)].map(([, name = '']) => name),
        set: findSetNames(block),
    }));
    return new Set(names.flatMap(({ defined }, i) => defined.filter((name) => names.some(({ set }, j) => i !== j && set.has(name)))));
}

interface SnippetContext {
    unclosedBrackets: RawFinding[];
    redeclarations: RawFinding[];
    // The variables of JavaScript that change their type.
    changedNames: Set<string>;
    // A comment states types.
    hasTypes: boolean;
    openTypes: Set<string>;
    // The names that Python blocks give to a function or class as well as to a variable or module. The former is their type in every block.
    reusedNames: Set<string>;
    // The functions that the snippet declares more than once.
    repeatedFunctions: string[];
}

// Findings that are no mistake, since the snippet is not the real file or its language allows what they are about.
function isNoMistake(document: VirtualDocument, finding: RawFinding, { unclosedBrackets, redeclarations, changedNames, hasTypes, openTypes, reusedNames, repeatedFunctions }: SnippetContext): boolean {
    const { range, severity, code = '', message, related } = finding;
    const getBlock = ({ line }: Position) => document.lines[line]?.source?.block ?? 0;
    if (document.wrapperStart !== undefined) {
        // An excerpt of a function body may return a value, which the wrapper function cannot.
        if (/^(?:-Wreturn-mismatch|return_init_list)$/.test(code) && message.includes(WRAPPER_NAME)) return true;
        // The wrapper function lacks its brace only because the snippet lacks one too, which has its own finding.
        if (related.some(({ message: text, path, range: { start } }) => /^to match this/i.test(text) && path === undefined && start.line === document.wrapperStart! - 1)) return true;
    }
    // The snippet has a type of its own with the name of one in a header, which it may well pass to a function of that header.
    if (message.includes(SYSTEM_PREFIX) && !UNKNOWN_NAME_CODES.has(code)) return true;
    // A header can have a function with the name of that type, such as stat, which the snippet then lacks.
    const implicitName = code === '-Wimplicit-function-declaration' ? getText(document, range) : '';
    if (/^\w+$/.test(implicitName) && new RegExp(`^#define (\\w+) ${SYSTEM_PREFIX}\\1$[^]*\\bstruct\\s+${implicitName}\\s*[{;]`, 'm').test(document.text)) return true;
    // Code that is not shown may use the outermost names, unless the snippet is a whole program.
    if (/^-Wunused-(?:(?:but-set-|const-)?variable|but-set-global|local-typedef|function)$/.test(code) && !/\bmain\s*\(/.test(document.text) && (code === '-Wunused-function' || isOutermost(document, range.start))) return true;
    // An excerpt of a function body may also return in TypeScript, and return or await in Python.
    if (code === '1108') return true;
    if (/^(?:Use of )?"(?:return|yield|await|async)" (?:can be used only|not allowed outside|allowed only)/.test(message) && findFunctionStart(document, range.start.line) === undefined) return true;
    // For Python, the self or cls of a method without its class is an unused parameter, and super() works only in a class.
    if (/^"(?:self|cls)" is not accessed|^Zero-argument form of "super" call /.test(message)) return true;
    // TypeScript takes a block for a module, so it does not expect that code outside of it uses its names, sets its this, or declares another module.
    if (/^(?:6133|6196|6198|6199)$/.test(code) && isDeclaredAtTop(document, range)) return true;
    if (code === '2532' && getText(document, range) === 'this') return true;
    if (code === '2664') return true;
    // An excerpt may show a function without its body.
    if (code === '2390' || code === '2391') return true;
    const before = getText(document, { start: { line: range.start.line, character: 0 }, end: range.start });
    const [, type] = /^Property '.+' does not exist on type '(?:typeof )?([\p{L}\p{N}_$]+|\{\})(?:<.*>)?'/u.exec(message) ?? [];
    if (type !== undefined && openTypes.has(type)) return true;
    // Without strict mode, TypeScript does not tell the types of a union apart by a property that is true or false.
    if (code === '2339' && message.includes('\n') && /:\s*(?:true|false)\b/.test(document.text)) return true;
    if (/^Property '(?:env|dirname|filename)' does not exist on type 'ImportMeta'/.test(message)) return true;
    if (code === '2554' && openTypes.has(/\bnew ([\p{L}\p{N}_$]+)(?:<.*>)?\($/u.exec(before)?.[1] ?? '')) return true;
    if (/^jsx?$/.test(document.extension)) {
        // Only a module reserves a name such as package.
        if (code === '1212' || code === '1214') return true;
        // Of several versions of a function, the last one counts, and not the first as in TypeScript.
        if (code === '2554' && repeatedFunctions.some((name) => before.includes(`${name}(`))) return true;
        // JavaScript cannot say which kind of element, event or error a variable has, and it may add properties to the window.
        if (/^Property '(.+)' does not exist on type '(?:(?:HTML)?Element|Event(?:Target)?|(?:Child|Parent)?Node|Window & typeof globalThis|Error)'\.(?: Did you mean 'on\1'\?)?$/.test(message)) return true;
        if (/^Argument of type '(?:(?:HTML)?Element|EventTarget|(?:Child|Parent)?Node)' is not assignable to parameter of type '(?:Node|\w*Element)'/.test(message)) return true;
        if (!hasTypes) {
            if (/^2\d{3}$/.test(code) && !MISTAKE_CODES_JAVASCRIPT.has(code)) return true;
            // It converts basic types, a variable may change its type, and an object may lack a property.
            if (code === '2322' && !/^Type 'void' is not |Property '.+' does not exist on type /.test(message)) return true;
            if (code === '2353' && !/ in type '[\w.]+(?:<.*>)?'/.test(message)) return true;
            if (code === '2367' && !(/ types '(?:string|number|boolean)' and '(?:string|number|boolean)' have no overlap/.test(message) && /[=!]==/.test(getText(document, range)))) return true;
            if (/Argument of type '(?:string|number|boolean)' is not assignable to parameter of type '(?:string|number|boolean)(?:'| \|)|^Argument of type [^]* is missing in type |Iterable<readonly \[/.test(message)) return true;
            const owner = /(?:^|[^\p{L}\p{N}_$.])([\p{L}\p{N}_$.]+)\??\.$/u.exec(before)?.[1] ?? getText(document, range);
            if (code !== '2322' && changedNames.has(owner)) return true;
            if (code === '6133' && owner === 'this') return true;
            if (type === '{}') return true;
        }
    }
    // TypeScript knows these names and modules from Node.js, a test runner, or jQuery, and only misses the package with their types.
    if (/^(?:2580|2581|2582|2584|2591|2592|2593|2867|2868)$/.test(code)) return true;
    if (/^(?:2304|2503|2552)$/.test(code) && /'(?:NodeJS|__dirname|__filename|global|setImmediate|clearImmediate)'/.test(message)) return true;
    if (code === '2307' && /'(?:node:)?(?:assert|async_hooks|buffer|child_process|cluster|console|crypto|dgram|diagnostics_channel|dns|events|fs|http|http2|https|inspector|module|net|os|path|perf_hooks|process|querystring|readline|repl|sqlite|stream|string_decoder|test|timers|tls|tty|url|util|v8|vm|worker_threads|zlib)(?:\/[\w/]+)?'/.test(message)) return true;
    // An import that has to come first is first in its own block.
    if (message.startsWith('Imports from __future__ ') && getBlock(range.start) > 0) return true;
    // Python takes the blocks below an open bracket as a part of what is in it.
    if (unclosedBrackets.some((other) => getBlock(other.range.start) < getBlock(range.start))) return true;
    // Notes often show the same class or function several times, one version per block. For Python, the last of them counts for a class that is named as a type and for every call in the body of a function.
    const isReplacedBelow = (other: RawFinding) => other.related.some(({ path, range: { start } }) => path === undefined && getBlock(start) > getBlock(range.start));
    if (code === 'reportRedeclaration') return isReplacedBelow(finding);
    if (redeclarations.length === 0 && reusedNames.size === 0) return false;
    // Names and modules that are unknown, and errors of syntax, which have no code, are a mistake in every version.
    if ((code === '' && severity === 'error') || /^report(?:UndefinedVariable|UnboundVariable|MissingImports|MissingModuleSource)$/.test(code) || / is (?:unknown import symbol|not a known attribute of module )/.test(message)) return false;
    const readNames = (texts: string[]) => new Set(texts.map((text) => text.replace(/(?:\bdef\s+|\.\s*)[\p{L}\p{N}_]+/gu, '')).concat(message).join(' ').split(/[^\p{L}\p{N}_]+/u));
    if ([...readNames([document.lines[range.start.line]?.text ?? ''])].some((name) => reusedNames.has(name))) return true;
    // At the left edge, the version above counts. The name of a function where it is defined, and the name of a member, are no use of it.
    const start = findFunctionStart(document, range.start.line);
    const names = readNames(start === undefined ? [] : document.lines.slice(start, range.start.line + 1).map(({ text }) => text));
    return redeclarations.some((other) => {
        const [, kind, name] = /^(Class|Function) declaration "(.+)" is/.exec(other.message) ?? [];
        return name !== undefined && (kind === 'Class' || start !== undefined) && names.has(name) && isReplacedBelow(other);
    });
}

// Takes out the names that exist only in the virtual file. clangd names the function around a variable in a comment line of its own, and tells where a type without a name is, which never goes beyond the code that the name stands in.
export function removeVirtualNames(text: string): string {
    return text.replace(new RegExp(`^// In ${WRAPPER_NAME}\n`, 'gm'), '').replaceAll(`'${WRAPPER_NAME}'`, 'this code block').replaceAll(WRAPPER_NAME, 'this code block').replaceAll(SYSTEM_PREFIX, '').replace(/ at (?:\/|[A-Za-z]:[/\\])[^\n`]*?[/\\]\.md-snippet-\d+\.\w+:\d+:\d+(?=\))/g, '');
}

export function classifyFindings(document: VirtualDocument, raw: RawFinding[]): Finding[] {
    const findings: Finding[] = [];
    // Where the code ends, for an error that the server finds only behind it.
    let last = document.lines.length - 1;
    while (last > 0 && (!document.lines[last]?.source || document.lines[last]?.text.trim() === '')) last--;
    const end = { line: last, character: document.lines[last]?.text.trimEnd().length ?? 0 };
    const functions = [...document.text.matchAll(/\bfunction\b[\s*]*([\p{L}\p{N}_$]+)/gu)].map(([, name = '']) => name);
    const context: SnippetContext = {
        unclosedBrackets: raw.filter(({ message }) => message.endsWith(' was not closed')),
        redeclarations: raw.filter(({ code }) => code === 'reportRedeclaration'),
        changedNames: new Set(raw.filter(({ code }) => /^(?:2322|2739|2740|2741)$/.test(code ?? '')).map(({ range }) => getText(document, range))),
        hasTypes: /@\w+ \{/.test(document.text),
        openTypes: findOpenTypes(document, raw),
        reusedNames: findReusedNames(document),
        repeatedFunctions: functions.filter((name, i) => functions.indexOf(name) !== i),
    };
    for (const each of raw) {
        const severity = each.severity === 'error' ? 'error' : each.severity === 'warning' || each.isUnnecessary ? 'warning' : undefined;
        if (!severity || isNoMistake(document, each, context)) continue;
        // An error at the very end, such as a missing brace, may point behind the snippet, but its note points into it.
        const related = each.severity === 'error' ? each.related.find(({ path, range }) => path === undefined && toNotePosition(document, range.start)) : undefined;
        const { line, character } = each.range.start;
        const isBehind = each.severity === 'error' && (line > end.line || (line === end.line && character > end.character));
        const range = toNoteRange(document, each.range) ?? (related || isBehind ? toNoteRange(document, related?.range ?? { start: end, end }) : null);
        if (!range) continue;
        const text = removeVirtualNames(each.message.replace(/ \(fix(?:es)? available\)/g, '')).trimEnd();
        // For a call of an unknown C function, clang keeps its suggestion in a note.
        const suggestion = each.related.find(({ message }) => /^did you mean /i.test(message))?.message;
        const message = suggestion && !/did you mean/i.test(text) ? `${text.replace(/\.$/, '')}. ${suggestion}` : text;
        // This code also stands for an attribute that exists and cannot take the value.
        const isUnknownName = each.code === 'reportAttributeAccessIssue' ? / is unknown\b| is not a known /.test(text) : UNKNOWN_NAME_CODES.has(each.code ?? '');
        findings.push({ range, severity, code: each.code, message, isUnknownName });
    }
    // A name that is both unknown and unused needs only the first of the two.
    return findings.filter((finding) => finding.severity === 'error' || !findings.some((other) => other.isUnknownName && other.severity === 'error' && other.range.start.line === finding.range.start.line && other.range.start.character === finding.range.start.character));
}
