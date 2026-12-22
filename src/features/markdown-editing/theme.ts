import { parse } from 'jsonc-parser';
import * as vscode from 'vscode';

interface ThemeFile {
    include?: string;
    colors?: Record<string, string>;
    tokenColors?: object[] | string;
}

export interface ColorTheme {
    name: string;
    type: 'light' | 'dark';
    colors: Record<string, string>;
    tokenColors: object[];
}

async function readThemeFile(file: vscode.Uri, depth = 0, seen = new Set<string>()): Promise<Pick<ColorTheme, 'colors' | 'tokenColors'>> {
    const key = file.toString();
    if (depth >= 16 || seen.has(key)) return { colors: {}, tokenColors: [] };
    seen.add(key);
    const parsed = parse(new TextDecoder().decode(await vscode.workspace.fs.readFile(file)), [], { allowTrailingComma: true }) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { colors: {}, tokenColors: [] };
    const theme = parsed as ThemeFile;
    let base: Pick<ColorTheme, 'colors' | 'tokenColors'> = { colors: {}, tokenColors: [] };
    if (typeof theme.include === 'string' && theme.include.length > 0) {
        try {
            base = await readThemeFile(vscode.Uri.joinPath(file, '..', theme.include), depth + 1, seen);
        } catch {
            base = { colors: {}, tokenColors: [] };
        }
    }
    const ownColors = theme.colors && typeof theme.colors === 'object' && !Array.isArray(theme.colors) ? theme.colors : {};
    return {
        colors: { ...base.colors, ...ownColors },
        // An older theme can name a .tmTheme file here instead of listing its colors.
        tokenColors: [...base.tokenColors, ...(Array.isArray(theme.tokenColors) ? theme.tokenColors : [])],
    };
}

// VS Code tells extensions whether the theme is light or dark but not its colors, so they come from the theme's own file.
export async function readActiveTheme(): Promise<ColorTheme | undefined> {
    const { kind } = vscode.window.activeColorTheme;
    const isLight = kind === vscode.ColorThemeKind.Light || kind === vscode.ColorThemeKind.HighContrastLight;
    const settings = vscode.workspace.getConfiguration();
    const followsSystem = settings.get<boolean>('window.autoDetectColorScheme');
    const name = settings.get<string>(followsSystem ? `workbench.preferred${isLight ? 'Light' : 'Dark'}ColorTheme` : 'workbench.colorTheme');
    const themes = vscode.extensions.all.flatMap(({ packageJSON, extensionUri }) => {
        const contributed = (packageJSON as { contributes?: { themes?: unknown } } | undefined)?.contributes?.themes;
        if (!Array.isArray(contributed)) return [];
        return contributed.flatMap((entry: unknown) => {
            if (!entry || typeof entry !== 'object') return [];
            const { id, label, path } = entry as { id?: unknown; label?: unknown; path?: unknown };
            const themeName = id ?? label;
            if (typeof themeName !== 'string' || typeof path !== 'string') return [];
            return [{ name: themeName, file: vscode.Uri.joinPath(extensionUri, path) }];
        });
    });
    // Newer versions of VS Code have shorter names for their own themes and still take the ones from before. For a theme that is gone, VS Code shows one of its own.
    const candidates = new Set([
        ...(typeof name === 'string' ? [name, name.replace(/^Default (?=Dark|Light)/, '')] : []),
        `Visual Studio ${isLight ? 'Light' : 'Dark'}`,
    ]);
    for (const candidate of candidates) {
        const theme = themes.find((other) => other.name === candidate);
        if (!theme) continue;
        try {
            return { name: theme.name, type: isLight ? 'light' : 'dark', ...(await readThemeFile(theme.file)) };
        } catch {
            continue;
        }
    }
    return undefined;
}
