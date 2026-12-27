import type { ServerLaunch } from './process.ts';
import type { ServerKind, ServerSetup } from './servers.ts';

interface LocateOptions {
    // Paths from the settings. An empty one means that the server is searched for.
    configuredPaths: Partial<Record<ServerKind, string>>;
    env: Record<string, string | undefined>;
    homeFolder: string;
    // The tsserver.js files to try, best first.
    tsserverPaths: string[];
    // What runs tsserver.js, such as the editor itself. Without it, node is searched for.
    nodeLaunch?: Omit<ServerLaunch, 'args'>;
    statSync: (path: string) => { isFile: () => boolean };
    platform?: NodeJS.Platform;
}

function readEnvVar(env: Record<string, string | undefined>, name: string): string | undefined {
    if (env[name] !== undefined) return env[name];
    const target = name.toLowerCase();
    for (const [key, value] of Object.entries(env)) {
        if (key.toLowerCase() === target && value !== undefined) return value;
    }
    return undefined;
}

function isAbsolutePath(filePath: string, platform: NodeJS.Platform): boolean {
    return platform === 'win32' ? /^(?:[A-Za-z]:[/\\]|\\\\)/.test(filePath) : filePath.startsWith('/');
}

function joinPath(platform: NodeJS.Platform, ...parts: string[]): string {
    const sep = platform === 'win32' ? '\\' : '/';
    return parts.map((part, i) => {
        let value = platform === 'win32' ? part.replaceAll('/', '\\') : part;
        if (i > 0) value = value.replace(/^[/\\]+/, '');
        if (i < parts.length - 1) value = value.replace(/[/\\]+$/, '');
        return value;
    }).filter((part, i) => part !== '' || i === 0).join(sep);
}

function readDirname(filePath: string, platform: NodeJS.Platform): string {
    const cut = platform === 'win32' ? Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\')) : filePath.lastIndexOf('/');
    if (cut < 0) return '.';
    if (cut === 0) return '/';
    return filePath.slice(0, cut);
}

function expandHomePath(filePath: string, homeFolder: string, platform: NodeJS.Platform): string {
    return filePath.trim().replace(platform === 'win32' ? /^~(?=[/\\]|$)/ : /^~(?=\/|$)/, homeFolder);
}

function listExecutableCandidates(candidate: string, env: Record<string, string | undefined>, platform: NodeJS.Platform): string[] {
    if (platform !== 'win32' || /\.[^/\\]+$/.test(candidate)) return [candidate];
    const exts = (readEnvVar(env, 'PATHEXT') ?? '.EXE;.CMD;.BAT;.COM').split(';').filter((ext) => ext.startsWith('.'));
    return [...new Set([candidate, ...exts.map((ext) => `${candidate}${ext.toLowerCase()}`), ...exts.map((ext) => `${candidate}${ext}`)])];
}

function findFile(paths: (string | undefined)[], statSync: LocateOptions['statSync']): string | undefined {
    return paths.find((filePath) => {
        try {
            return filePath !== undefined && statSync(filePath).isFile();
        } catch {
            // Missing, or in a folder that cannot be read, which a shell skips in PATH as well.
            return false;
        }
    });
}

// Finds a program by name in PATH. A path is returned as it is when there is a file at it.
export function findProgram(name: string, { env, statSync, platform = process.platform }: Pick<LocateOptions, 'env' | 'statSync' | 'platform'>): string | undefined {
    const delimiter = platform === 'win32' ? ';' : ':';
    const hasSeparator = name.includes('/') || (platform === 'win32' && name.includes('\\'));
    if (hasSeparator) return findFile(listExecutableCandidates(name, env, platform), statSync);
    const folders = (readEnvVar(env, 'PATH') ?? '').split(delimiter).filter((folder) => isAbsolutePath(folder, platform));
    return findFile(folders.flatMap((folder) => listExecutableCandidates(joinPath(platform, folder, name), env, platform)), statSync);
}

export function locateServer(kind: ServerKind, options: LocateOptions): ServerSetup {
    const { configuredPaths, env, homeFolder, tsserverPaths, nodeLaunch, statSync, platform = process.platform } = options;
    const rawConfigured = configuredPaths[kind]?.trim() ?? '';
    const expandedConfigured = rawConfigured === '' ? '' : expandHomePath(rawConfigured, homeFolder, platform);
    let configured: string | undefined;
    if (expandedConfigured !== '') {
        const hasSeparator = expandedConfigured.includes('/') || (platform === 'win32' && expandedConfigured.includes('\\'));
        configured = hasSeparator
            ? findFile(listExecutableCandidates(expandedConfigured, env, platform), statSync)
            : findProgram(expandedConfigured, { env, statSync, platform });
        if (!configured) throw new Error(`There is no file at ${expandedConfigured}, which the settings name.`);
    }

    const appData = readEnvVar(env, 'APPDATA');
    const localAppData = readEnvVar(env, 'LOCALAPPDATA');

    if (kind === 'tsserver') {
        const nodePath = findProgram('node', { env, statSync, platform });
        const node = nodeLaunch ?? (nodePath === undefined ? undefined : { command: nodePath, env });
        if (!node) throw new Error('Node.js was not found.');
        // TypeScript 7 no longer has this file, so a global installation counts only up to version 6.
        const globalPaths = platform === 'win32'
            ? [
                nodePath?.replace(/[/\\]node(?:\.exe)?$/i, '\\node_modules\\typescript\\lib\\tsserver.js'),
                appData ? joinPath(platform, appData, 'npm', 'node_modules', 'typescript', 'lib', 'tsserver.js') : undefined,
            ]
            : [
                nodePath?.replace(/\/bin\/node$/, '/lib/node_modules/typescript/lib/tsserver.js'),
                '/usr/local/lib/node_modules/typescript/lib/tsserver.js',
                '/usr/lib/node_modules/typescript/lib/tsserver.js',
            ];
        const appPaths = platform === 'darwin'
            ? ['/Applications', joinPath(platform, homeFolder, 'Applications')].flatMap((root) =>
                ['Visual Studio Code', 'Visual Studio Code - Insiders', 'Antigravity IDE', 'Cursor', 'VSCodium', 'Windsurf']
                    .map((name) => `${root}/${name}.app/Contents/Resources/app/extensions/node_modules/typescript/lib/tsserver.js`))
            : platform === 'win32'
                ? [...(localAppData ? [joinPath(platform, localAppData, 'Programs')] : []), 'C:\\Program Files'].flatMap((root) =>
                    ['Microsoft VS Code', 'Microsoft VS Code Insiders', 'Cursor', 'VSCodium']
                        .map((name) => joinPath(platform, root, name, 'resources', 'app', 'extensions', 'node_modules', 'typescript', 'lib', 'tsserver.js')))
                : ['/usr/share/code', '/usr/share/code-insiders', '/usr/share/codium', '/usr/share/cursor', '/opt/visual-studio-code']
                    .map((root) => `${root}/resources/app/extensions/node_modules/typescript/lib/tsserver.js`);
        const serverPath = configured || findFile([...tsserverPaths, ...appPaths, ...globalPaths], statSync);
        if (!serverPath) throw new Error('tsserver.js was not found. It comes with VS Code and with TypeScript up to version 6.');
        return { ...node, args: [serverPath, '--disableAutomaticTypingAcquisition', '--suppressDiagnosticEvents', '--locale', 'en'] };
    }
    if (kind === 'basedpyright') {
        const extraCandidates = platform === 'win32'
            ? [
                joinPath(platform, homeFolder, '.local', 'bin', 'basedpyright-langserver.exe'),
                ...(appData ? [joinPath(platform, appData, 'npm', 'basedpyright-langserver.cmd')] : []),
            ]
            : [
                joinPath(platform, homeFolder, '.local', 'bin', 'basedpyright-langserver'),
                ...(platform === 'darwin' ? ['/opt/homebrew/bin/basedpyright-langserver', '/usr/local/bin/basedpyright-langserver'] : ['/usr/local/bin/basedpyright-langserver']),
            ];
        const command = configured || findProgram('basedpyright-langserver', { env, statSync, platform }) || findFile(extraCandidates, statSync);
        if (!command) throw new Error('basedpyright-langserver was not found. It can be installed with: uv tool install basedpyright (or pipx install basedpyright)');
        return { command, args: ['--stdio'], env };
    }

    let command = configured;
    if (!command) {
        if (platform === 'darwin') {
            // Homebrew's clangd knows C++23 and CUDA, while Apple's in /usr/bin is older, so that one comes last.
            const filteredPath = (readEnvVar(env, 'PATH') ?? '').split(':').filter((folder) => folder !== '/usr/bin').join(':');
            const inPath = findProgram('clangd', { env: { PATH: filteredPath }, statSync, platform });
            command = findFile(['/opt/homebrew/opt/llvm/bin/clangd', '/usr/local/opt/llvm/bin/clangd', inPath, '/usr/bin/clangd'], statSync);
        } else if (platform === 'win32') {
            const inPath = findProgram('clangd', { env, statSync, platform });
            command = findFile([
                inPath,
                'C:\\Program Files\\LLVM\\bin\\clangd.exe',
                'C:\\msys64\\ucrt64\\bin\\clangd.exe',
                'C:\\msys64\\mingw64\\bin\\clangd.exe',
                ...(localAppData ? [joinPath(platform, localAppData, 'Programs', 'LLVM', 'bin', 'clangd.exe')] : []),
            ], statSync);
        } else {
            const versions = [21, 20, 19, 18, 17, 16];
            const inPath = findProgram('clangd', { env, statSync, platform })
                ?? versions.map((version) => findProgram(`clangd-${version}`, { env, statSync, platform })).find(Boolean);
            command = findFile([
                inPath,
                ...versions.map((version) => `/usr/lib/llvm-${version}/bin/clangd`),
                '/usr/local/bin/clangd',
                '/usr/bin/clangd',
            ], statSync);
        }
    }
    if (!command) {
        const installHint = platform === 'darwin'
            ? 'brew install llvm'
            : platform === 'win32'
                ? 'winget install LLVM.LLVM'
                : 'apt install clangd (or dnf install clang-tools-extra / pacman -S clang)';
        throw new Error(`clangd was not found. It can be installed with: ${installHint}`);
    }
    const dir = readDirname(command, platform);
    const findCompiler = (name: string) => {
        const fileName = platform === 'win32' ? `${name}.exe` : name;
        return findFile([joinPath(platform, dir, fileName)], statSync) ?? name;
    };
    const concurrency = typeof navigator === 'object' && typeof navigator.hardwareConcurrency === 'number' ? navigator.hardwareConcurrency : 4;
    const jobs = Math.min(4, Math.max(1, Math.floor(concurrency)));
    return {
        command,
        args: ['--background-index=false', '--clang-tidy=false', '--header-insertion=never', '--pch-storage=memory', '--log=error', `-j=${jobs}`],
        env,
        compilers: { c: findCompiler('clang'), cpp: findCompiler('clang++') },
    };
}
