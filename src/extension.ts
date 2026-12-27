import * as vscode from 'vscode';

type FeatureDisposable = vscode.Disposable & { stop?: () => Promise<void> };

interface Feature {
    setting: string;
    load: () => Promise<{
        prepare?: (logFolder: vscode.Uri, signal?: AbortSignal) => Promise<void>;
        activate: (log: vscode.LogOutputChannel) => FeatureDisposable;
    }>;
}

const FEATURES: Feature[] = [
    { setting: 'ideCustomizations.diffSafeAutoSave.enabled', load: () => import('./features/diff-safe-auto-save/index.ts') },
    { setting: 'ideCustomizations.markdownCodeIntel.enabled', load: () => import('./features/markdown-code-intel/index.ts') },
    { setting: 'ideCustomizations.markdownEditing.enabled', load: () => import('./features/markdown-editing/index.ts') },
];

const activeStoppers = new Set<() => Promise<void>>();

export function activate(context: vscode.ExtensionContext): void {
    const log = vscode.window.createOutputChannel('IDE Customizations', { log: true });
    // Push features before log so each feature can still log during disposal.
    context.subscriptions.push(...FEATURES.map((feature) => runFeature(feature, log, context.logUri)), log);
}

export async function deactivate(): Promise<void> {
    const stoppers = [...activeStoppers];
    activeStoppers.clear();
    await Promise.allSettled(stoppers.map((stop) => stop()));
}

export function runFeature({ setting, load }: Feature, log: vscode.LogOutputChannel, logFolder: vscode.Uri): vscode.Disposable {
    let running: FeatureDisposable | undefined;
    let isDisposed = false;
    let generation = 0;
    let prepareController: AbortController | undefined;
    let stopPromise: Promise<void> | undefined;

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
    const stopRunning = (): Promise<void> => {
        if (stopPromise) return stopPromise;
        isDisposed = true;
        generation++;
        prepareController?.abort();
        prepareController = undefined;
        listener.dispose();
        const current = running;
        running = undefined;
        if (current?.stop) {
            stopPromise = (async () => {
                try {
                    await current.stop!();
                } finally {
                    current.dispose();
                    activeStoppers.delete(stopRunning);
                }
            })();
        } else {
            current?.dispose();
            activeStoppers.delete(stopRunning);
            stopPromise = Promise.resolve();
        }
        return stopPromise;
    };
    activeStoppers.add(stopRunning);
    return new vscode.Disposable(() => {
        void stopRunning();
    });
}
