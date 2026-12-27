import { parse } from 'jsonc-parser';
import * as vscode from 'vscode';

interface ThemeFile {
    include?: string;
    colors?: Record<string, unknown>;
    tokenColors?: object[] | string;
}

export interface ColorTheme {
    name: string;
    type: 'light' | 'dark';
    colors: Record<string, string>;
    tokenColors: object[];
}

const HEX_COLOR = /^#(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})$/i;

export function sanitizeThemeColors(raw: unknown): Record<string, string> {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const valid: Record<string, string> = {};
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
        if (typeof value === 'string' && HEX_COLOR.test(value.trim())) valid[key] = value.trim();
    }
    return valid;
}

function readColorCustomizations(settings: vscode.WorkspaceConfiguration, themeNames: string[]): Record<string, string> {
    const raw = settings.get<unknown>('workbench.colorCustomizations');
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const record = raw as Record<string, unknown>;
    const merged = sanitizeThemeColors(record);
    const wanted = new Set(themeNames.filter(Boolean));
    for (const [scopeKey, scopedColors] of Object.entries(record)) {
        if (!scopeKey.startsWith('[') || !scopeKey.endsWith(']')) continue;
        const names = scopeKey.match(/\[([^\]]+)\]/g)?.map((part) => part.slice(1, -1)) ?? [];
        if (names.some((name) => wanted.has(name))) Object.assign(merged, sanitizeThemeColors(scopedColors));
    }
    return merged;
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
    const ownColors = sanitizeThemeColors(theme.colors);
    return {
        colors: { ...base.colors, ...ownColors },
        // An older theme can name a .tmTheme file here instead of listing its colors.
        tokenColors: [...base.tokenColors, ...(Array.isArray(theme.tokenColors) ? theme.tokenColors : [])],
    };
}

function createFallbackTheme(isLight: boolean): ColorTheme {
    return {
        name: isLight ? 'Fallback Light' : 'Fallback Dark',
        type: isLight ? 'light' : 'dark',
        colors: {
            'editor.foreground': isLight ? '#333333' : '#cccccc',
            'editor.background': isLight ? '#ffffff' : '#1e1e1e',
        },
        tokenColors: [],
    };
}

// VS Code tells extensions whether the theme is light or dark but not its colors, so they come from the theme's own file.
export async function readActiveTheme(): Promise<ColorTheme> {
    const { kind } = vscode.window.activeColorTheme;
    const isLight = kind === vscode.ColorThemeKind.Light || kind === vscode.ColorThemeKind.HighContrastLight;
    const isHighContrast = kind === vscode.ColorThemeKind.HighContrast || kind === vscode.ColorThemeKind.HighContrastLight;
    const settings = vscode.workspace.getConfiguration();
    const configuredTheme = settings.get<string>('workbench.colorTheme');
    const followsHighContrast = isHighContrast && settings.get<boolean>('window.autoDetectHighContrast', true);
    const followsSystem = settings.get<boolean>('window.autoDetectColorScheme', false);
    const preferredTheme = followsHighContrast
        ? settings.get<string>(isLight ? 'workbench.preferredHighContrastLightColorTheme' : 'workbench.preferredHighContrastColorTheme')
        : followsSystem
            ? settings.get<string>(isLight ? 'workbench.preferredLightColorTheme' : 'workbench.preferredDarkColorTheme')
            : undefined;
    const themes = vscode.extensions.all.flatMap(({ packageJSON, extensionUri }) => {
        const contributed = (packageJSON as { contributes?: { themes?: unknown } } | undefined)?.contributes?.themes;
        if (!Array.isArray(contributed)) return [];
        return contributed.flatMap((entry: unknown) => {
            if (!entry || typeof entry !== 'object') return [];
            const { id, label, uiTheme, path } = entry as { id?: unknown; label?: unknown; uiTheme?: unknown; path?: unknown };
            if (typeof path !== 'string') return [];
            const names = [id, label].filter((item): item is string => typeof item === 'string' && item.length > 0);
            if (names.length === 0) return [];
            return [{ name: names[0]!, names, uiTheme: typeof uiTheme === 'string' ? uiTheme : '', file: vscode.Uri.joinPath(extensionUri, path) }];
        });
    });
    const matchesActiveKind = (uiTheme: string) => (isHighContrast
        ? uiTheme === (isLight ? 'hc-light' : 'hc-black')
        : uiTheme === (isLight ? 'vs' : 'vs-dark'));
    const configuredEntry = typeof configuredTheme === 'string'
        ? themes.find((other) => other.names.includes(configuredTheme) || other.names.includes(configuredTheme.replace(/^Default (?=Dark|Light|High Contrast)/, '')))
        : undefined;
    // Respect a user's manually chosen High Contrast theme when its uiTheme already matches the active kind.
    const primaryName = (isHighContrast && configuredEntry && matchesActiveKind(configuredEntry.uiTheme))
        ? configuredTheme
        : (preferredTheme ?? configuredTheme);
    // Newer versions of VS Code have shorter names for their own themes and still take the ones from before. For a theme that is gone, VS Code shows one of its own.
    const candidates = new Set([
        ...(typeof primaryName === 'string' && primaryName.length > 0 ? [primaryName, primaryName.replace(/^Default (?=Dark|Light|High Contrast)/, '')] : []),
        ...(typeof configuredTheme === 'string' && configuredTheme.length > 0 ? [configuredTheme, configuredTheme.replace(/^Default (?=Dark|Light|High Contrast)/, '')] : []),
        ...(isHighContrast ? [isLight ? 'Default High Contrast Light' : 'Default High Contrast'] : []),
        `Visual Studio ${isLight ? 'Light' : 'Dark'}`,
    ]);
    for (const candidate of candidates) {
        const theme = themes.find((other) => other.names.includes(candidate));
        if (!theme) continue;
        try {
            const loaded = await readThemeFile(theme.file);
            const customizations = readColorCustomizations(settings, [...theme.names, ...(typeof primaryName === 'string' ? [primaryName] : [])]);
            return {
                name: theme.name,
                type: isLight ? 'light' : 'dark',
                colors: { ...loaded.colors, ...customizations },
                tokenColors: loaded.tokenColors,
            };
        } catch {
            continue;
        }
    }
    const fallback = createFallbackTheme(isLight);
    return { ...fallback, colors: { ...fallback.colors, ...readColorCustomizations(settings, [fallback.name]) } };
}
