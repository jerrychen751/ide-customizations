import * as vscode from 'vscode';

interface Feature {
    setting: string;
    load: () => Promise<{ prepare?: (logFolder: vscode.Uri, signal?: AbortSignal) => Promise<void>; activate: (log: vscode.LogOutputChannel) => vscode.Disposable }>;
}

const FEATURES: Feature[] = [
    { setting: 'ideCustomizations.diffSafeAutoSave.enabled', load: () => import('./features/diff-safe-auto-save/index.ts') },
    { setting: 'ideCustomizations.markdownCodeIntel.enabled', load: () => import('./features/markdown-code-intel/index.ts') },
    { setting: 'ideCustomizations.markdownEditing.enabled', load: () => import('./features/markdown-editing/index.ts') },
];

export function activate(context: vscode.ExtensionContext): void {
    const log = vscode.window.createOutputChannel('IDE Customizations', { log: true });
    // Push features before log so each feature can still log during disposal.
    context.subscriptions.push(...FEATURES.map((feature) => runFeature(feature, log, context.logUri)), log);
}

export function runFeature({ setting, load }: Feature, log: vscode.LogOutputChannel, logFolder: vscode.Uri): vscode.Disposable {
    let running: vscode.Disposable | undefined;
    let isDisposed = false;
    let generation = 0;
    let prepareController: AbortController | undefined;

    // A feature that fails to start is logged here, so the others still run.
    const applySetting = async () => {
        const run = ++generation;
        prepareController?.abort();
        prepareController = undefined;
        const isEnabled = () => !isDisposed && vscode.workspace.getConfiguration().get<boolean>(setting) === true;
        if (!isEnabled()) {
            running?.dispose();
            running = undefined;
            return;
        }
        const controller = new AbortController();
        prepareController = controller;
        try {
            const feature = await load();
            if (run !== generation || !isEnabled()) return;
            await feature.prepare?.(logFolder, controller.signal);
            if (run !== generation || !isEnabled()) return;
            if (prepareController === controller) prepareController = undefined;
            running ??= feature.activate(log);
        } catch (error) {
            if (prepareController === controller) prepareController = undefined;
            if (!isDisposed) log.error(`${setting}:`, error instanceof Error ? error : String(error));
        }
    };

    void applySetting();
    const listener = vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration(setting)) void applySetting();
    });
    return new vscode.Disposable(() => {
        isDisposed = true;
        generation++;
        prepareController?.abort();
        prepareController = undefined;
        listener.dispose();
        running?.dispose();
        running = undefined;
    });
}
