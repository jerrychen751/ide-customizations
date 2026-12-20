import * as vscode from 'vscode';

interface Feature {
    setting: string;
    load: () => Promise<{ prepare?: (logFolder: vscode.Uri) => Promise<void>; activate: (log: vscode.LogOutputChannel) => vscode.Disposable }>;
}

const FEATURES: Feature[] = [
    { setting: 'ideCustomizations.diffSafeAutoSave.enabled', load: () => import('./features/diff-safe-auto-save/index.ts') },
    { setting: 'ideCustomizations.markdownEditing.enabled', load: () => import('./features/markdown-editing/index.ts') },
];

export function activate(context: vscode.ExtensionContext): void {
    const log = vscode.window.createOutputChannel('IDE Customizations', { log: true });
    context.subscriptions.push(log, ...FEATURES.map((feature) => runFeature(feature, log, context.logUri)));
}

function runFeature({ setting, load }: Feature, log: vscode.LogOutputChannel, logFolder: vscode.Uri): vscode.Disposable {
    let running: vscode.Disposable | undefined;
    let isDisposed = false;

    // A feature that fails to start is logged here, so the others still run.
    const applySetting = async () => {
        const isEnabled = () => !isDisposed && vscode.workspace.getConfiguration().get<boolean>(setting) === true;
        try {
            if (!isEnabled()) {
                running?.dispose();
                running = undefined;
                return;
            }
            const feature = await load();
            await feature.prepare?.(logFolder);
            if (isEnabled()) running ??= feature.activate(log);
        } catch (error) {
            log.error(`${setting}:`, error instanceof Error ? error : String(error));
        }
    };

    void applySetting();
    const listener = vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration(setting)) void applySetting();
    });
    return new vscode.Disposable(() => {
        isDisposed = true;
        listener.dispose();
        void applySetting();
    });
}
