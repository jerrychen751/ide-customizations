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
    for (const { packageJSON, extensionUri } of vscode.extensions.all) {
        const themes: { id?: string; label: string; path: string }[] = packageJSON.contributes?.themes ?? [];
        const theme = themes.find(({ id, label }) => (id ?? label) === name);
        if (theme) return { name, type: isLight ? 'light' : 'dark', ...(await readThemeFile(vscode.Uri.joinPath(extensionUri, theme.path))) };
    }
    return undefined;
}
