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

async function readThemeFile(file: vscode.Uri): Promise<Pick<ColorTheme, 'colors' | 'tokenColors'>> {
    const theme = parse(new TextDecoder().decode(await vscode.workspace.fs.readFile(file)), [], { allowTrailingComma: true }) as ThemeFile;
    const base = theme.include ? await readThemeFile(vscode.Uri.joinPath(file, '..', theme.include)) : { colors: {}, tokenColors: [] };
    return {
        colors: { ...base.colors, ...theme.colors },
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
    const name = settings.get<string>(followsSystem ? `workbench.preferred${isLight ? 'Light' : 'Dark'}ColorTheme` : 'workbench.colorTheme')!;
    const themes = vscode.extensions.all.flatMap(({ packageJSON, extensionUri }) => ((packageJSON.contributes?.themes ?? []) as { id?: string; label: string; path: string }[]).map(({ id, label, path }) => ({ name: id ?? label, file: vscode.Uri.joinPath(extensionUri, path) })));
    // Newer versions of VS Code have shorter names for their own themes and still take the ones from before. For a theme that is gone, VS Code shows one of its own.
    for (const candidate of [name, name.replace(/^Default (?=Dark|Light)/, ''), `Visual Studio ${isLight ? 'Light' : 'Dark'}`]) {
        const theme = themes.find((other) => other.name === candidate);
        if (theme) return { name: theme.name, type: isLight ? 'light' : 'dark', ...(await readThemeFile(theme.file)) };
    }
    return undefined;
}
