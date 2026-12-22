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
}

function findFile(paths: (string | undefined)[], statSync: LocateOptions['statSync']): string | undefined {
    return paths.find((path) => {
        try {
            return path !== undefined && statSync(path).isFile();
        } catch {
            // Missing, or in a folder that cannot be read, which a shell skips in PATH as well.
            return false;
        }
    });
}

// Finds a program by name in PATH. A path is returned as it is when there is a file at it.
export function findProgram(name: string, { env, statSync }: Pick<LocateOptions, 'env' | 'statSync'>): string | undefined {
    const folders = (env.PATH ?? '').split(':').filter((folder) => folder.startsWith('/'));
    return findFile(name.includes('/') ? [name] : folders.map((folder) => `${folder}/${name}`), statSync);
}

export function locateServer(kind: ServerKind, options: LocateOptions): ServerSetup {
    const { configuredPaths, env, homeFolder, tsserverPaths, nodeLaunch, statSync } = options;
    const configured = configuredPaths[kind]?.trim().replace(/^~(?=\/)/, homeFolder);
    if (configured && !findFile([configured], statSync)) throw new Error(`There is no file at ${configured}, which the settings name.`);

    if (kind === 'tsserver') {
        const nodePath = findProgram('node', options);
        const node = nodeLaunch ?? (nodePath === undefined ? undefined : { command: nodePath, env });
        if (!node) throw new Error('Node.js was not found.');
        // TypeScript 7 no longer has this file, so a global installation counts only up to version 6.
        const globalPath = nodePath?.replace(/\/bin\/node$/, '/lib/node_modules/typescript/lib/tsserver.js');
        const appPaths = ['Visual Studio Code', 'Antigravity IDE'].map((name) => `/Applications/${name}.app/Contents/Resources/app/extensions/node_modules/typescript/lib/tsserver.js`);
        const path = configured || findFile([...tsserverPaths, ...appPaths, globalPath], statSync);
        if (!path) throw new Error('tsserver.js was not found. It comes with VS Code and with TypeScript up to version 6.');
        return { ...node, args: [path, '--disableAutomaticTypingAcquisition', '--suppressDiagnosticEvents', '--locale', 'en'] };
    }
    if (kind === 'basedpyright') {
        const command = configured || findProgram('basedpyright-langserver', options) || findFile([`${homeFolder}/.local/bin/basedpyright-langserver`], statSync);
        if (!command) throw new Error('basedpyright-langserver was not found. It can be installed with: uv tool install basedpyright');
        return { command, args: ['--stdio'], env };
    }
    // Homebrew's clangd knows C++23 and CUDA, while Apple's in /usr/bin is older, so that one comes last.
    const inPath = findProgram('clangd', { env: { PATH: (env.PATH ?? '').split(':').filter((folder) => folder !== '/usr/bin').join(':') }, statSync });
    const command = configured || findFile(['/opt/homebrew/opt/llvm/bin/clangd', '/usr/local/opt/llvm/bin/clangd', inPath, '/usr/bin/clangd'], statSync);
    if (!command) throw new Error('clangd was not found. It can be installed with: brew install llvm');
    const findCompiler = (name: string) => findFile([`${command.slice(0, command.lastIndexOf('/'))}/${name}`], statSync) ?? name;
    return {
        command,
        args: ['--background-index=false', '--clang-tidy=false', '--header-insertion=never', '--pch-storage=memory', '--log=error', '-j=4'],
        env,
        compilers: { c: findCompiler('clang'), cpp: findCompiler('clang++') },
    };
}
