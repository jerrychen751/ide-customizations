import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

const vsixPath = path.join(import.meta.dirname, 'ide-customizations.vsix');
if (!existsSync(vsixPath)) {
    console.error(`VSIX package not found at ${vsixPath}. Run "npm run package" first.`);
    process.exit(1);
}

const isWindows = process.platform === 'win32';
const cliNames = ['code', 'code-insiders', 'antigravity-ide', 'cursor', 'codium'];

function collectPathCandidates() {
    const rawPath = process.env.PATH ?? process.env.Path ?? '';
    const folders = rawPath.split(path.delimiter).filter(Boolean);
    const exts = isWindows ? ['.cmd', '.exe', ''] : [''];
    const found = [];
    for (const name of cliNames) {
        for (const folder of folders) {
            for (const ext of exts) {
                const candidate = path.join(folder, `${name}${ext}`);
                if (existsSync(candidate)) {
                    found.push(candidate);
                    break;
                }
            }
        }
    }
    return found;
}

function collectPlatformCandidates() {
    if (process.platform === 'darwin') {
        const roots = ['/Applications', path.join(homedir(), 'Applications')];
        const apps = [
            ['Visual Studio Code.app', 'code'],
            ['Visual Studio Code - Insiders.app', 'code-insiders'],
            ['Antigravity IDE.app', 'antigravity-ide'],
            ['Cursor.app', 'cursor'],
            ['VSCodium.app', 'codium'],
        ];
        return roots.flatMap((root) => apps.map(([app, bin]) => path.join(root, app, 'Contents/Resources/app/bin', bin)));
    }
    if (isWindows) {
        const roots = [process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Programs') : undefined, 'C:\\Program Files'].filter(Boolean);
        const apps = [
            ['Microsoft VS Code', 'bin\\code.cmd'],
            ['Microsoft VS Code Insiders', 'bin\\code-insiders.cmd'],
            ['Cursor', 'resources\\app\\bin\\cursor.cmd'],
            ['VSCodium', 'bin\\codium.cmd'],
        ];
        return roots.flatMap((root) => apps.map(([app, rel]) => path.join(root, app, rel)));
    }
    return ['/usr/bin', '/usr/local/bin'].flatMap((dir) => cliNames.map((name) => path.join(dir, name)));
}

const uniqueCommands = [];
const seenTargets = new Set();
for (const candidate of [...collectPlatformCandidates(), ...collectPathCandidates()]) {
    if (!existsSync(candidate)) continue;
    let resolved = candidate;
    try {
        resolved = realpathSync(candidate);
    } catch {
        // Keep the original path if realpath fails.
    }
    if (seenTargets.has(resolved)) continue;
    seenTargets.add(resolved);
    uniqueCommands.push(candidate);
}

if (uniqueCommands.length === 0) {
    console.error('No supported editor CLI found (VS Code, VS Code Insiders, Antigravity IDE, Cursor, or VSCodium).');
    console.error(`Install manually with: code --install-extension "${vsixPath}" --force`);
    process.exit(1);
}

for (const command of uniqueCommands) {
    console.log(`Installing into ${command}...`);
    if (isWindows && /\.(?:cmd|bat)$/i.test(command)) {
        const line = `"\"${command}\" --install-extension \"${vsixPath}\" --force"`;
        execFileSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', line], {
            stdio: 'inherit',
            windowsVerbatimArguments: true,
        });
    } else {
        execFileSync(command, ['--install-extension', vsixPath, '--force'], {
            stdio: 'inherit',
        });
    }
}
