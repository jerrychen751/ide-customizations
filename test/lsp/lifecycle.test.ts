import assert from 'node:assert/strict';
import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { type Mock, test, type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { locateServer } from '../../src/features/markdown-code-intel/core/locate.ts';
import type { Spawn } from '../../src/features/markdown-code-intel/core/process.ts';
import { connectServer } from '../../src/features/markdown-code-intel/core/servers.ts';
import type { CodeIntelOptions } from '../../src/features/markdown-code-intel/core/service.ts';
import { isAlive, locateOptions, retryUntil, startService, waitUntil } from './harness.ts';

const ALL_LANGUAGES = ['```cuda\nint i = threadIdx.x;\n```', '```cpp\nint a = 1;\n```', '```c\nint b = 1;\n```', '```python\nc = 1\n```', '```ts\nlet d = 1;\n```', '```js\nlet e = 1;\n```'].join('\n');

// Also stops the servers of a test that failed, which would otherwise keep the test run alive.
async function start(t: TestContext, options?: Partial<CodeIntelOptions>) {
    const started = await startService(options);
    t.after(async () => {
        started.service.kill();
        await started.stop();
    });
    return started;
}

// The service with a server in place of tsserver that refuses some commands.
const startWithFake = (t: TestContext, args: string[], options?: Partial<CodeIntelOptions>) =>
    start(t, { findServer: async () => ({ command: process.execPath, args: [fileURLToPath(new URL('fixtures/fake-tsserver.mts', import.meta.url)), ...args], env: process.env }), ...options });

// A server that was started leads its own process group, which also holds what it starts itself.
function listGroup(pid: number): number[] {
    try {
        return execFileSync('pgrep', ['-g', String(pid)], { encoding: 'utf8' }).split('\n').filter((line) => line !== '').map(Number);
    } catch {
        return [];
    }
}

test('starts nothing for prose and for other languages', async (t) => {
    const { service, started, check } = await start(t);
    await check('# Title\n\nSome `code` and ``` a run ``` of it.\n\n- cpp\n- python\n');
    await check(['output', 'pseudo', 'no_lint', 'json', 'bash', ''].map((name) => `\`\`\`${name}\nint x = 1;\n\`\`\``).join('\n'), 'other.md');
    await check('```python\nstill typing', 'open.md');
    await check('```python\n\n```', 'empty.md');
    await service.readHover({ id: 'other.md', text: 'Prose' }, { line: 0, character: 2 });
    assert.deepEqual(started, []);
});

test('starts one server for each group of languages, and shares it between notes', async (t) => {
    const { service, started, check, stop } = await start(t);
    await check('```c\nint x = 1;\n```', 'first.md');
    assert.deepEqual(started.map(({ command }) => command), ['clangd'], 'only the server that the note needs');
    await check(ALL_LANGUAGES, 'second.md');
    await check(ALL_LANGUAGES.replaceAll('1', '2'), 'third.md');
    assert.deepEqual(started.map(({ command }) => command).sort(), ['basedpyright-langserver', 'clangd', 'node']);
    assert.deepEqual(service.getServerPids().sort(), started.map(({ pid }) => pid).sort());
    const groups = started.map(({ pid }) => listGroup(pid));
    assert(groups.every((group) => group.length > 0));
    assert(groups.some((group) => group.length > 1), 'the basedpyright command starts Node.js as a second process');

    await stop();
    for (const pid of groups.flat()) assert(!isAlive(pid), `process ${pid} is gone`);
});

test('stops an idle server, and starts it again when it is needed', async (t) => {
    const { service, started, check, createNote } = await start(t, { idleMilliseconds: 400 });
    const { note, findings } = await check('```python\nfoo(1)\n```');
    assert.equal(findings.length, 1);
    const [first] = started;
    assert(first);
    const group = listGroup(first.pid);
    assert(group.length > 0);
    await waitUntil(() => group.every((pid) => !isAlive(pid)), 'the idle server to stop', 10_000);
    assert.deepEqual(service.getServerPids(), []);
    assert.equal(service.getFindings(note.id).length, 1, 'findings stay on screen');

    const hover = await service.readHover(createNote('```python\nlen("a")\n```'), { line: 1, character: 1 });
    assert.match(hover?.markdown ?? '', /def len/);
    assert.equal(started.length, 2);

    const busy = await start(t, { idleMilliseconds: 1 });
    assert.equal((await busy.check('```python\nfoo(1)\n```')).findings.length, 1);
    assert.equal(busy.started.length, 1, 'a server that is checking is not idle');
});

test('counts the idle time from the last use', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { service, messages, check } = await startWithFake(t, [], { idleMilliseconds: 1000 });
    const { note } = await check('```ts\nx\n```');
    for (let i = 0; i < 3; i++) {
        t.mock.timers.tick(900);
        await service.readHover(note, { line: 1, character: 0 });
    }
    assert.deepEqual(messages, ['tsserver started']);
    t.mock.timers.tick(1000);
    assert.deepEqual(messages, ['tsserver started', 'tsserver stopped after being idle']);
});

test('goes on after a server was killed', async (t) => {
    const { service, started, messages, check } = await start(t);
    await check('```c\nint x = 1;\n```\n```c\nfoo_t y;\n```');
    process.kill(started[0]!.pid, 'SIGKILL');
    await waitUntil(() => service.getServerPids().length === 0, 'the service to notice', 5000);
    assert(messages.some((message) => message.includes('SIGKILL')), messages.join('; '));
    const { note, findings } = await check('```c\nint x = 2;\nbar_t z;\n```\n```c\nfoo_t y;\n```');
    assert.deepEqual(findings.map(({ range }) => range.start.line), [2, 5]);
    assert.equal(started.length, 2);

    // One that ends in the middle of a check starts again by itself.
    service.updateNote({ ...note, text: '```c\nint x = 3;\nbar_t z;\n```' });
    process.kill(started[1]!.pid, 'SIGKILL');
    await waitUntil(() => started.length === 3 && service.isSettled(note.id), 'the third server');
    assert.equal(service.getFindings(note.id).length, 1);

    // The command of basedpyright only launches the real server.
    await check('```python\nx = 1\n```', 'python.md');
    const launcher = started.at(-1)!.pid;
    const group = listGroup(launcher);
    assert(group.length > 1);
    process.kill(launcher, 'SIGKILL');
    await waitUntil(() => group.every((pid) => !isAlive(pid)), 'the rest of its group to end', 5000);
});

test('ends a hover whose server has ended', async (t) => {
    const { service, started, check } = await start(t);
    for (const [i, code] of ['```c\nint x = 1;\n```', '```ts\nlet x = 1;\n```'].entries()) {
        const { note } = await check(code, `${i}.md`);
        const { pid } = started[i]!;
        process.kill(pid, 'SIGSTOP');
        let hover: unknown;
        void service.readHover(note, { line: 1, character: 4 }).then((result) => (hover = result));
        await setImmediate();
        process.kill(pid, 'SIGKILL');
        await waitUntil(() => hover !== undefined, 'the hover', 5000);
        assert.equal(hover, null);
    }
});

test('goes on when a server cannot be started, or sends nonsense', async (t) => {
    const readMessage = async (command: string, args: string[]) => {
        const { service, messages, createNote } = await start(t, { findServer: async () => ({ command, args, env: process.env }) });
        service.updateNote(createNote('```c\nint x;\n```'));
        await waitUntil(() => messages.length > 0, 'the message', 5000);
        assert.equal(messages.length, 1);
        return messages[0];
    };
    assert.equal(await readMessage('/no/such/clangd', []), 'clangd: spawn /no/such/clangd ENOENT');
    assert.equal(await readMessage('/bin/sh', ['-c', 'echo "a problem" >&2; exit 3']), 'clangd: ended with code 3: a problem');
    assert.match(await readMessage('/bin/sh', ['-c', "echo 'a problem' >&2; printf 'Hello\\r\\n\\r\\n'; sleep 60"]) ?? '', /ended with SIGKILL: Error: The language server sent a message without a length\.: a problem/);

    // The edit comes before the end of the server is noticed, so it is written to a closed pipe. Nothing is awaited in between, since Node.js would notice the end then.
    const { service, started, check, createNote } = await start(t);
    await check('```c\nint x = 1;\n```');
    process.kill(started[0]!.pid, 'SIGKILL');
    for (let tries = 0; !execFileSync('ps', ['-o', 'stat=', '-p', String(started[0]!.pid)], { encoding: 'utf8' }).startsWith('Z'); tries++) assert(tries < 1000, 'the server has ended');
    service.updateNote(createNote('```c\nfoo_t x;\n```'));
    await waitUntil(() => started.length === 2 && service.isSettled('note.md'), 'the second server');
    assert.equal(service.getFindings('note.md').length, 1);
});

test('starts nothing after it was stopped', async (t) => {
    let release = () => undefined as void;
    const isReleased = new Promise<void>((resolve) => (release = resolve));
    const { service, started, createNote, stop } = await start(t, {
        findServer: async (kind) => {
            await isReleased;
            return locateServer(kind, locateOptions);
        },
    });
    service.updateNote(createNote('```c\nint x;\n```'));
    await stop();
    release();
    await setImmediate();
    service.updateNote(createNote('```c\nint y;\n```'));
    await setImmediate();
    assert.deepEqual(started, []);
});

test('reports nothing more once it was stopped', async (t) => {
    let callCount = 0;
    const { service, createNote } = await startWithFake(t, [], {
        onFindingsChanged: () => {
            callCount++;
            void service.stop();
        },
    });
    service.updateNote(createNote(Array.from({ length: 4 }, (_, i) => `\`\`\`ts\n${i}\n\`\`\``).join('\n')));
    await waitUntil(() => callCount > 0, 'the first report');
    await service.stop();
    assert.equal(callCount, 1);
});

test('reads the messages of a server on a computer in another language', async (t) => {
    const { check } = await start(t, { findServer: async (kind) => locateServer(kind, { ...locateOptions, env: { ...locateOptions.env, LANG: 'de_DE.UTF-8', LC_ALL: 'de_DE.UTF-8' } }) });
    const { findings } = await check('```python\n"a".uper()\n```\n```python\nfrom __future__ import annotations\n```');
    assert.deepEqual(findings.map(({ range, isUnknownName }) => [range.start.line, isUnknownName]), [[1, true]]);
});

test('uses the packages of the interpreter and of the folder that a note names', async (t) => {
    const { service, folder, started, messages, createNote } = await start(t);
    const python = createNote('').pythonPath!;
    execFileSync(python, ['-m', 'venv', '--without-pip', path.join(folder, '.venv')]);
    const pythonPath = path.join(folder, '.venv/bin/python');
    const packages = execFileSync(pythonPath, ['-c', 'import site; print(site.getsitepackages()[0])'], { encoding: 'utf8' }).trim();
    await writeFile(path.join(packages, 'only_here.py'), 'size = 1\n');
    await mkdir(path.join(packages, 'typed-stubs'));
    await writeFile(path.join(packages, 'typed-stubs/__init__.pyi'), 'size: int\n');
    await mkdir(path.join(folder, '.other'));
    await writeFile(path.join(folder, '.other/beside.py'), 'size = 1\n');

    const note = createNote('```python\nimport only_here, beside\nprint(only_here.size, beside.size)\n```');
    const readUnknown = async (changes: object) => {
        service.updateNote({ ...note, ...changes });
        await waitUntil(() => service.isSettled(note.id), 'the check');
        return service.getFindings(note.id).map(({ message }) => /"(\w+)"/.exec(message)?.[1]);
    };
    assert.deepEqual(await readUnknown({}), ['only_here', 'beside']);
    assert.deepEqual(await readUnknown({ pythonPath }), ['beside']);
    assert.deepEqual(await readUnknown({ pythonPath, folder: path.join(folder, '.other') }), []);
    assert.deepEqual(await readUnknown({ pythonPath }), ['beside'], 'also back from a folder to the one above it');
    assert.equal(started.length, 2, 'one server for each interpreter');
    assert(messages.includes(`basedpyright for ${pythonPath} started`));

    const readHover = async (text: string, character: number) => (await service.readHover({ ...createNote(text, 'origin.md'), pythonPath }, { line: 2, character }))?.markdown ?? '';
    assert.match(await readHover('```python\nimport only_here\nonly_here.size\n```', 11), /provided by `only_here`/);
    assert.match(await readHover('```python\nimport typed\ntyped.size\n```', 7), /size: int[^]*provided by `typed`/);
    for (const [name, origin] of [['@types/thing', 'thing'], ['@scope/thing', '@scope/thing']]) {
        await mkdir(path.join(folder, 'node_modules', name!), { recursive: true });
        await writeFile(path.join(folder, 'node_modules', name!, 'index.d.ts'), 'export const size: number;\n');
        assert.match(await readHover(`\`\`\`ts\nimport { size } from '${origin}';\nsize;\n\`\`\``, 1), new RegExp(`const size: number[^]*provided by \`${origin}\``));
    }
});

test('gives up for a while on a server that is missing or keeps ending', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const createText = (value: number) => `\`\`\`c\nint x = ${value};\n\`\`\``;
    const missing = await start(t, { findServer: async () => Promise.reject(new Error('It is not installed.')) });
    missing.service.updateNote(missing.createNote(createText(1)));
    await waitUntil(() => missing.messages.length > 0, 'the message');
    assert.equal(await missing.service.readHover(missing.createNote(createText(2)), { line: 1, character: 5 }), null);
    missing.service.updateNote({ ...missing.createNote('```python\nx\n```'), pythonPath: '/usr/bin/python3' });
    await waitUntil(() => missing.messages.length > 1, 'the message');
    assert.deepEqual(missing.messages, ['clangd: It is not installed.', 'basedpyright: It is not installed.']);

    const failing = await start(t, { findServer: async () => ({ command: '/usr/bin/false', args: [], env: {} }) });
    failing.service.updateNote(failing.createNote(createText(1)));
    await waitUntil(() => failing.messages.length > 0, 'the message');
    assert.equal(await failing.service.readHover(failing.createNote(createText(2)), { line: 1, character: 5 }), null);
    assert.deepEqual(failing.messages, ['clangd: ended with code 1']);
    assert.equal(failing.started.length, 1);

    const broken = await start(t, { findServer: async () => ({ command: '/bin/sh', args: ['-c', 'echo "sh[$$] has no library" >&2; exit 1'], env: {} }) });
    broken.service.updateNote(broken.createNote(createText(1)));
    for (let i = 1; i <= 3; i++) {
        await waitUntil(() => broken.started.length === i && broken.service.getServerPids().length === 0, `try ${i}`);
        t.mock.timers.tick(60_000);
    }
    assert.deepEqual(broken.messages, [`clangd: ended with code 1: sh[${broken.started[0]!.pid}] has no library`], 'told once, although the process id differs');

    const { service, started, messages, check } = await start(t);
    const readPauseCount = () => messages.filter((message) => message.includes('gets a pause')).length;
    const { note } = await check(createText(1));
    for (let i = 1; i <= 3; i++) {
        await waitUntil(() => started.length === i && service.getServerPids().length === 1 && service.isSettled(note.id), `start ${i}`);
        process.kill(started[i - 1]!.pid, 'SIGKILL');
        await waitUntil(() => service.getServerPids().length === 0, 'the service to notice', 5000);
        service.updateNote({ ...note, text: createText(i + 1) });
    }
    assert.equal(await service.readHover({ ...note, text: createText(9) }, { line: 1, character: 5 }), null);
    assert.equal(started.length, 3);
    assert.equal(readPauseCount(), 1, messages.join('; '));

    t.mock.timers.tick(300_000);
    await waitUntil(() => started.length === 4 && service.isSettled(note.id), 'the start after the pause');
    process.kill(started[3]!.pid, 'SIGKILL');
    await waitUntil(() => readPauseCount() === 2, 'another pause');
});

test('gives no pause to a server that ends now and then', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const { service, started, messages, check } = await start(t, { idleMilliseconds: 10 ** 9 });
    for (let i = 1; i <= 4; i++) {
        await check(`\`\`\`c\nint x = ${i};\n\`\`\``);
        process.kill(started[i - 1]!.pid, 'SIGKILL');
        await waitUntil(() => service.getServerPids().length === 0, 'the service to notice', 5000);
        t.mock.timers.tick(200_000);
    }
    assert(!messages.some((message) => message.includes('gets a pause')), messages.join('; '));
});

test('stops a server that ignores the request to exit, and one that is still starting', async (t) => {
    const script = "trap '' TERM; while true; do sleep 1; done";
    const stubborn = await start(t, { findServer: async () => ({ command: '/bin/sh', args: ['-c', script], env: process.env }) });
    stubborn.service.updateNote(stubborn.createNote('```c\nint x;\n```'));
    await waitUntil(() => stubborn.started.length === 1, 'the start');
    const group = listGroup(stubborn.started[0]!.pid);
    assert(group.length > 0);
    await stubborn.stop();
    await waitUntil(() => group.every((pid) => !isAlive(pid)), 'every process to end', 5000);
    assert.deepEqual(stubborn.messages, [], 'stopping is no failure');

    // One that is being stopped for being idle still counts.
    const idle = await startWithFake(t, ['stubborn'], { idleMilliseconds: 50 });
    await idle.check('```ts\nx\n```');
    await waitUntil(() => idle.messages.some((message) => message.includes('idle')), 'the idle stop');
    assert.deepEqual(idle.service.getServerPids(), idle.started.map(({ pid }) => pid));
    idle.service.kill();
    await waitUntil(() => !isAlive(idle.started[0]!.pid), 'the process to end', 1500);

    t.mock.timers.enable({ apis: ['setTimeout'] });
    const frozen = await start(t);
    await frozen.check('```c\nint x;\n```');
    process.kill(frozen.started[0]!.pid, 'SIGSTOP');
    let isStopped = false;
    void frozen.service.stop().then(() => (isStopped = true));
    for (let i = 0; i < 3; i++) {
        t.mock.timers.tick(1000);
        await setImmediate();
    }
    await waitUntil(() => isStopped, 'the end of a server that hangs', 5000);
    t.mock.timers.reset();

    const starting = await start(t);
    starting.service.updateNote(starting.createNote(ALL_LANGUAGES));
    await waitUntil(() => starting.started.length === 3, 'three servers to start');
    starting.service.kill();
    await waitUntil(() => starting.started.every(({ pid }) => listGroup(pid).length === 0), 'every process to end', 5000);
});

test('leaves no server behind when the editor itself is killed', async (t) => {
    const host = spawn(process.execPath, [...process.execArgv, fileURLToPath(new URL('fixtures/host.mts', import.meta.url))], { stdio: ['ignore', 'pipe', 'ignore'] });
    t.after(() => host.kill('SIGKILL'));
    let output = '';
    host.stdout.on('data', (chunk) => (output += chunk));
    await waitUntil(() => output.includes('\n'), 'the servers of the host');
    const { folder, pids }: { folder: string; pids: number[] } = JSON.parse(output);
    t.after(() => rm(folder, { recursive: true }));
    const groups = pids.flatMap(listGroup);
    assert.equal(pids.length, 3);
    assert(groups.every(isAlive));
    host.kill('SIGKILL');
    await once(host, 'exit');
    await waitUntil(() => groups.every((pid) => !isAlive(pid)), 'the servers to notice', 15_000);
});

test('checks a long note without keeping every block open', async (t) => {
    const { service, check } = await start(t);
    const createText = (name: string) => Array.from({ length: 24 }, (_, i) => `\`\`\`${name}\nint value${i} = ${i};\nunknown_${i} x;\n\`\`\``).join('\n');
    const { note, findings } = await check(createText('c'));
    assert.equal(findings.length, 24);
    const hover = await service.readHover(note, { line: 1, character: 5 });
    assert.match(hover?.markdown ?? '', /int value0 = 0/);
    assert.equal(service.getFindings(note.id).length, 24, 'closing a file does not clear its findings');

    const counting = await startWithFake(t, []);
    const { note: counted } = await counting.check(createText('ts'));
    assert.match((await counting.service.readHover(counted, { line: 1, character: 5 }))?.markdown ?? '', /\b8 open, at most 8\b/);
    assert.match((await counting.service.readHover({ ...counted, text: '```ts\nx\n```' }, { line: 1, character: 0 }))?.markdown ?? '', /\b1 open/, 'removed blocks are closed');
});

test('does not check a block again that a hover had checked', async (t) => {
    const { service, createNote } = await startWithFake(t, []);
    const note = createNote(Array.from({ length: 20 }, (_, i) => `\`\`\`ts\nvalue${i};\n\`\`\``).join('\n'));
    service.updateNote(note);
    await service.readHover(note, { line: 58, character: 1 });
    await waitUntil(() => service.isSettled(note.id), 'the whole note');
    assert.match((await service.readHover(note, { line: 55, character: 1 }))?.markdown ?? '', /\bopened 20\b/);
});

test('checks what is being read or edited before the rest', async (t) => {
    const messages: string[] = [];
    const { service, createNote } = await start(t, { onFindingsChanged: (id) => messages.push(...service.getFindings(id).map(({ message }) => message)) });
    const createLong = (name: string) => createNote(Array.from({ length: 30 }, (_, i) => `\`\`\`ts\n${name}${i};\n\`\`\``).join('\n'), `${name}.md`);
    const [first, second] = [createLong('first'), createLong('second')];
    const edited = { ...first, text: first.text.replace('first29', 'edited') };
    for (const note of [first, edited, second, edited]) service.updateNote(note);
    await waitUntil(() => service.isSettled(first.id) && service.isSettled(second.id), 'both notes');
    const order = [...new Set(messages.map((message) => /'(\w+)'/.exec(message)?.[1]))];
    assert.equal(order.length, 60);
    const findPlace = (name: string) => order.indexOf(name);
    assert(findPlace('edited') < 10, `the edited block came after ${findPlace('edited')} others`);
    assert(findPlace('first28') < 40 && findPlace('second29') > 50, 'the note that the reader came back to is finished first');
});

test('keeps findings in place while a note is edited', async (t) => {
    const { service, check } = await start(t);
    const { note } = await check('```c\nint x = 1;\nfoo_t a;\nbar_t b;\n```\n```c\nbaz_t c;\n```');
    const readLines = () => service.getFindings(note.id).map(({ range }) => range.start.line);
    assert.deepEqual(readLines(), [2, 3, 6]);
    service.updateNote({ ...note, text: note.text.replace('bar_t b', 'bar_t bb') });
    assert.deepEqual(readLines(), [2, 6], 'also above the edited line');
    await check(note.text);
    service.updateNote({ ...note, text: 'New prose\n\n```c\nint x = 1;\nint y = 2;\nfoo_t a;\nbar_t b;\n```\n```c\nbaz_t c;\n```' });
    assert.deepEqual(readLines(), [5, 6, 9], 'before the server has answered');
    await waitUntil(() => service.isSettled(note.id), 'the new check');
    assert.deepEqual(readLines(), [5, 6, 9]);
    service.updateNote({ ...note, text: '```c\nbaz_t c;\n```' });
    assert.deepEqual(readLines(), [1]);
    assert(service.isSettled(note.id), 'a block that only moved is not checked again');
    service.updateNote({ ...note, text: '```c\nbaz_t d;\n```' });
    assert.deepEqual(readLines(), [], 'an edited line loses its findings at once');
    await waitUntil(() => service.isSettled(note.id), 'the edited block');
    assert.deepEqual(readLines(), [1]);
    service.updateNote({ ...note, text: 'Only prose' });
    assert.deepEqual(readLines(), [], 'the last block was deleted');
    await check(note.text);
    service.removeNote(note.id);
    assert.deepEqual(readLines(), []);
});

test('replaces the whole text of an edited block in tsserver', async (t) => {
    const { check } = await start(t);
    const { note } = await check('```ts\nconst total = 1;\nconst half = total;\nhalf\n```');
    assert.deepEqual((await check(note.text.replace('1', '2'))).findings, []);
});

test('keeps a server whose check was overtaken by an edit or by the end of a note', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { service, started, messages, check } = await start(t, { idleMilliseconds: 10 ** 9 });
    const { note } = await check('```c\nint x;\n```');
    service.updateNote({ ...note, text: '```c\nfoo_t x;\n```' });
    // Now the check is running.
    await setImmediate();
    service.updateNote({ ...note, text: '```c\nfoo_t x;\nfoo_t y;\n```' });
    await waitUntil(() => service.isSettled(note.id), 'the last text');
    assert.equal(service.getFindings(note.id).length, 2);

    service.updateNote({ ...note, text: '```c\nfoo_t z;\n```' });
    await setImmediate();
    service.removeNote(note.id);
    t.mock.timers.tick(30_000);
    await check('```c\nint y;\n```');
    assert.equal(started.length, 1);
    assert.deepEqual(messages, ['clangd started']);
});

test('waits for the report on the last of several quick edits', async (t) => {
    const { service, createNote } = await start(t);
    for (const [name, code] of [['cpp', 'foo_t x;'], ['python', 'foo(1)'], ['ts', 'foo(1);']] as const) {
        const createText = (text: string) => createNote(`\`\`\`${name}\n${text}\n\`\`\``, name);
        service.updateNote(createText('1;'));
        service.updateNote(createText('2;'));
        service.updateNote(createText(code));
        assert(!service.isSettled(name));
        await waitUntil(() => service.isSettled(name), name);
        assert.equal(service.getFindings(name).filter(({ isUnknownName }) => isUnknownName).length, 1, name);
    }
});

test('keeps a finding when an edit is undone before it was checked', async (t) => {
    let reportCount = 0;
    const { service, check } = await start(t, { onFindingsChanged: () => reportCount++ });
    for (const [name, code] of [['cuda', 'foo_t x;'], ['cpp', 'foo_t x;'], ['c', 'foo_t x;'], ['python', 'foo(1)'], ['ts', 'foo(1);']] as const) {
        const { note } = await check(`\`\`\`${name}\n${code}\n\`\`\``, name);
        const edited = { ...note, text: note.text.replace(code, `${code}  `) };
        service.updateNote(edited);
        service.updateNote(note);
        await waitUntil(() => service.isSettled(name), name);
        assert.equal(service.getFindings(name).length, 1, name);

        service.updateNote(edited);
        // Now the edit is being checked.
        await setImmediate();
        reportCount = 0;
        service.updateNote(note);
        await waitUntil(() => reportCount > 0 && service.isSettled(name), name);
        assert.equal(service.getFindings(name).length, 1, name);

        service.updateNote(edited);
        await setImmediate();
        await service.readHover(note, { line: 1, character: 1 });
        assert(service.isSettled(name), 'a hover waits for the check too');
        assert.equal(service.getFindings(name).length, 1, name);
    }
});

test('keeps the findings of a file that is closed and opened again', async (t) => {
    const counts: number[] = [];
    const { service, check } = await start(t, { onFindingsChanged: (id) => counts.push(service.getFindings(id).length) });
    const { note, findings } = await check(Array.from({ length: 12 }, (_, i) => `\`\`\`c\nfoo_t x${i};\n\`\`\``).join('\n'));
    assert.equal(findings.length, 12);
    counts.length = 0;
    await Promise.all([0, 4, 1, 5, 2, 6].map((block) => service.readHover(note, { line: 3 * block + 1, character: 1 })));
    assert(counts.length > 0);
    assert.deepEqual([...new Set(counts)], [12]);
});

test('does not close a file that is being checked', async (t) => {
    const { check } = await start(t);
    const createText = (value: number) => ['```cpp', `foo_t${value} a;`, '```', ...Array.from({ length: 14 }, (_, i) => ['```c', `int x${i} = ${value};`, '```']).flat()].join('\n');
    for (const value of [1, 2]) assert.equal((await check(createText(value))).findings.length, 1);
});

test('keeps findings and hovers of an older text away from the wrong lines', async (t) => {
    const createText = (comment: string) => Array.from({ length: 8 }, () => `\`\`\`c\n${comment}foo_t x;\n\`\`\``).join('\n');
    const shown = new Set<string | undefined>();
    let text = createText('');
    const { service, createNote } = await start(t, {
        onFindingsChanged: (id) => {
            // Several other blocks are being checked at the time of this edit.
            if (text === createText('')) {
                text = createText('// one\n// two\n');
                service.updateNote(createNote(text));
            }
            for (const { range } of service.getFindings(id)) shown.add(text.split('\n')[range.start.line]);
        },
    });
    service.updateNote(createNote(text));
    await waitUntil(() => service.isSettled('note.md'), 'all blocks');
    assert.deepEqual([...shown], ['foo_t x;']);

    const hover = service.readHover(createNote('```c\nint alpha;\nint beta;\n```', 'hover.md'), { line: 2, character: 4 });
    service.updateNote(createNote('```c\nint first;\nint alpha;\nint beta;\n```', 'hover.md'));
    assert.equal(await hover, null);
});

test('checks TypeScript with unusual line breaks', async (t) => {
    const { check } = await start(t);
    const { findings } = await check("```ts\nconst a = 'x\u2028y';\nfoo(a);\n```");
    assert.deepEqual(findings.map(({ range }) => range.start), [{ line: 2, character: 0 }]);
});

test('opens nothing for a note that was closed while the server started', async (t) => {
    const { service, createNote } = await startWithFake(t, []);
    service.updateNote(createNote('```ts\na\n```\n```ts\nb\n```', 'closed.md'));
    service.removeNote('closed.md');
    const hover = await service.readHover(createNote('```ts\nc\n```'), { line: 1, character: 0 });
    assert.match(hover?.markdown ?? '', /1 open/);
});

test('starts a server again that does not answer any more', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    for (const [server, valid, mistake] of [['clangd', '```c\nint x;\n```', '```c\nfoo_t x;\n```'], ['tsserver', '```ts\nlet x;\n```', '```ts\nfoo;\n```']] as const) {
        const { service, started, messages, check, createNote } = await start(t);
        await check(valid);
        process.kill(started[0]!.pid, 'SIGSTOP');
        service.updateNote(createNote(mistake));
        await setImmediate();
        t.mock.timers.tick(30_000);
        await waitUntil(() => service.isSettled('note.md'), 'the second server');
        assert.equal(service.getFindings('note.md').length, 1);
        assert.equal(started.length, 2);
        assert(messages.includes(`${server} ended with SIGKILL: no answer within 30 seconds`), messages.join('; '));
    }
});

test('tries again after a pause', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let isInstalled = false;
    const { service, started, messages, createNote } = await start(t, {
        findServer: async (kind) => {
            if (!isInstalled) throw new Error('It is not installed.');
            return locateServer(kind, locateOptions);
        },
    });
    service.updateNote(createNote('```c\nfoo_t x;\n```'));
    await setImmediate();
    t.mock.timers.tick(60_000);
    await setImmediate();
    isInstalled = true;
    t.mock.timers.tick(60_000);
    await waitUntil(() => service.isSettled('note.md'), 'the server');
    assert.equal(service.getFindings('note.md').length, 1);
    assert.deepEqual(messages, ['clangd: It is not installed.', 'clangd started']);

    isInstalled = false;
    process.kill(started[0]!.pid, 'SIGKILL');
    await waitUntil(() => messages.length === 3, 'the end of the server');
    service.updateNote(createNote('```c\nbar_t x;\n```'));
    await waitUntil(() => messages.length === 4, 'the second message');
    assert.equal(messages[3], 'clangd: It is not installed.', 'said again, because the server had started since');
});

test('reports a refused request, and asks again at the next edit', async (t) => {
    const { service, messages, check, createNote } = await startWithFake(t, ['suggestionDiagnosticsSync', 'definition']);
    service.updateNote(createNote('```ts\nx\n```'));
    await waitUntil(() => messages.length === 2, 'the failure');
    assert.deepEqual(messages, ['tsserver started', 'tsserver: suggestionDiagnosticsSync was refused.']);
    assert(!service.isSettled('note.md'));
    const { note, findings } = await check('Prose\n```ts\nx\n```');
    assert.equal(findings.length, 1);

    assert.match((await service.readHover(note, { line: 2, character: 0 }))?.markdown ?? '', /1 open/, 'a hover needs no definition');
    assert.deepEqual(await service.findDefinitions(note, { line: 2, character: 0 }), []);
    assert.equal(messages.at(-1), 'tsserver: definition was refused.');
});

test('tells a request that a language server refuses from one without a result', async (t) => {
    const events = { onStart: () => undefined, onFindings: () => undefined, onNotice: () => undefined, onExit: () => undefined };
    const connection = await connectServer('clangd', spawn, locateServer('clangd', locateOptions), events, undefined);
    t.after(connection.stop);
    await assert.rejects(connection.readHover('/not-open.c', { line: 0, character: 0 }), /non-added document/);
});

test('gives a file that is opened again a version that it never had', async (t) => {
    const children: ChildProcess[] = [];
    const spawnRecorded: Spawn = (...args) => {
        const started = spawn(...args);
        t.mock.method(started.stdin!, 'write');
        children.push(started);
        return started;
    };
    const events = { onStart: () => undefined, onFindings: () => undefined, onNotice: () => undefined, onExit: () => undefined };
    const connection = await connectServer('clangd', spawnRecorded, locateServer('clangd', locateOptions), events, undefined);
    t.after(connection.stop);
    for (const text of ['int a;', 'int b;']) {
        await connection.check({ path: '/opened-again.c', extension: 'c', text });
        connection.close('/opened-again.c');
    }
    const { write } = children[0]!.stdin as unknown as { write: Mock<(text: string) => boolean> };
    const versions = write.mock.calls.flatMap(({ arguments: [text] }) => /"version":(\d+)/.exec(text)?.[1] ?? []);
    assert.equal(versions.length, 2);
    assert.notEqual(versions[0], versions[1], 'a late report on the first text is told from one on the second');
});

test('goes on when the editor fails to show findings', async (t) => {
    const { messages, check } = await start(t, { onFindingsChanged: () => assert.fail('a mistake in the editor') });
    const { findings } = await check(Array.from({ length: 6 }, (_, i) => `\`\`\`c\nfoo_t x${i};\n\`\`\``).join('\n'));
    assert.equal(findings.length, 6);
    assert(messages.some((message) => message.includes('a mistake in the editor')));
});

test('passes on what a server says about its own settings, once', async (t) => {
    const clangd = await start(t, {
        findServer: async (kind) => locateServer(kind, {
            ...locateOptions,
            env: process.platform === 'linux'
                ? { ...process.env, HOME: clangd.folder, XDG_CONFIG_HOME: path.join(clangd.folder, '.config') }
                : process.platform === 'win32'
                    ? { ...process.env, USERPROFILE: clangd.folder, LOCALAPPDATA: path.join(clangd.folder, 'AppData', 'Local') }
                    : { ...process.env, HOME: clangd.folder },
        }),
    });
    const settings = process.platform === 'darwin'
        ? path.join(clangd.folder, 'Library/Preferences/clangd')
        : process.platform === 'win32'
            ? path.join(clangd.folder, 'AppData/Local/clangd')
            : path.join(clangd.folder, '.config/clangd');
    await mkdir(settings, { recursive: true });
    await writeFile(path.join(settings, 'config.yaml'), 'CompileFlag:\n  Add: [-DX]\n');
    await clangd.check('```c\nint x;\n```\n```c\nint y;\n```');
    assert.equal(clangd.messages.filter((message) => message.includes("Unknown Config key 'CompileFlag'")).length, 1, clangd.messages.join('; '));

    const python = await start(t);
    python.service.updateNote({ ...python.createNote('```python\nx = 1\n```'), pythonPath: '/nowhere/python' });
    await waitUntil(() => python.messages.some((message) => message.startsWith('basedpyright for /nowhere/python: Unable to get Python version')), 'the message about the interpreter', 10_000);
    assert(python.messages.includes('basedpyright for /nowhere/python started'), python.messages.join('; '));
});

test('keeps apart what belongs to other blocks', async (t) => {
    const separate = await start(t, { isPythonJoined: false });
    const { note: blocks } = await separate.check('```python\na = 1\n```\n```python\nprint(a)\n```');
    // With several files to check, basedpyright may report on one before it has finished it, and again afterwards.
    assert.deepEqual((await retryUntil(() => separate.service.getFindings(blocks.id), (findings) => findings.length > 0)).map(({ range }) => range.start.line), [4]);

    const { service, folder, check } = await start(t);
    const classes = await check('```python\nclass A: ...\n```\n```python\nclass A: ...\n```', 'classes.md');
    assert.deepEqual(classes.findings, []);
    service.updateNote({ ...classes.note, text: classes.note.text.replace('...\n', '...\n\nx = 1\ny = 2\n') });
    assert.deepEqual(service.getFindings('classes.md'), [], 'also before the server has answered');

    const { note } = await check('```c\nint twice(int x) { return 2 * x; }\n```\n```c\nint twice(int x);\nint four(void) { return twice(2); }\n```', 'functions.md');
    const definitions = await service.findDefinitions(note, { line: 5, character: 26 });
    assert.deepEqual(definitions, [{ range: { start: { line: 1, character: 4 }, end: { line: 1, character: 9 } } }]);

    service.removeNote(note.id);
    const { note: later } = await check('```c\nint twice(int x);\nint four(void) { return twice(2); }\n```', 'later.md');
    assert.deepEqual(await service.findDefinitions(later, { line: 2, character: 26 }), [], 'the definition was in a note that is closed');

    const inPackage = { id: 'package.md', text: '```js\nconst local = 1;\n```', folder: path.join(folder, 'node_modules/some-package') };
    assert.doesNotMatch((await service.readHover(inPackage, { line: 1, character: 6 }))?.markdown ?? '', /provided by/);
});
