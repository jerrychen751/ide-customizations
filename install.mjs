import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';

const COMMANDS = [
    '/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code',
    '/Applications/Antigravity IDE.app/Contents/Resources/app/bin/antigravity-ide',
    '/Applications/Cursor.app/Contents/Resources/app/bin/cursor',
];

for (const command of COMMANDS.filter((path) => existsSync(path))) {
    execFileSync(command, ['--install-extension', 'ide-customizations.vsix', '--force'], { stdio: 'inherit' });
}
