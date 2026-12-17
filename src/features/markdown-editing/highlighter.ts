import { type BundledLanguage, bundledLanguages, type BundledTheme, createHighlighter, type ThemeRegistration } from 'shiki';
import type { ColorTheme } from './theme.ts';

export interface CodeToken {
    from: number;
    to: number;
    color: string;
    isItalic: boolean;
    isBold: boolean;
}

export interface CodeHighlighter {
    foreground: string;
    background: string;
    highlight: (code: string, language: string) => CodeToken[];
    dispose: () => void;
}

export async function loadHighlighter(theme: ColorTheme, onLanguageLoaded: () => void, onError: (error: unknown) => void): Promise<CodeHighlighter> {
    // Names people write after a fence that no grammar declares.
    const extraNames: Record<string, BundledLanguage> = {
        py3: 'python', python3: 'python', golang: 'go', h: 'c', cc: 'cpp', cxx: 'cpp', hh: 'cpp', hpp: 'cpp', postgres: 'sql', psql: 'sql', svg: 'xml',
    };
    const shiki = await createHighlighter({ themes: [theme as ThemeRegistration], langs: [] });
    const { fg, bg: background } = shiki.getTheme(theme.name);
    const foreground = fg.toLowerCase();
    const loaded = new Set<string>();
    const requested = new Set<string>();
    const cache = new Map<string, CodeToken[]>();

    const highlight = (code: string, name: string): CodeToken[] => {
        const language = extraNames[name.toLowerCase()] ?? name.toLowerCase();
        if (!(language in bundledLanguages)) return [];
        if (!requested.has(language)) {
            requested.add(language);
            void shiki.loadLanguage(language as BundledLanguage).then(() => {
                loaded.add(language);
                onLanguageLoaded();
            }).catch(onError);
        }
        if (!loaded.has(language)) return [];

        const key = `${language}\n${code}`;
        let tokens = cache.get(key);
        if (!tokens) {
            tokens = shiki.codeToTokensBase(code, { lang: language as BundledLanguage, theme: theme.name as BundledTheme }).flat()
                // Text in the plain color needs nothing drawn, which also leaves the editor's own bracket colors in place.
                .filter(({ content, color, fontStyle }) => content.trim() !== '' && (color?.toLowerCase() !== foreground || fontStyle))
                // Shiki packs font styles into bit flags: 1 is italic and 2 is bold.
                .map(({ offset, content, color, fontStyle }) => ({ from: offset, to: offset + content.length, color: color ?? foreground, isItalic: Boolean((fontStyle ?? 0) & 1), isBold: Boolean((fontStyle ?? 0) & 2) }));
            if (cache.size >= 200) cache.delete(cache.keys().next().value!);
            cache.set(key, tokens);
        }
        return tokens;
    };

    return { foreground, background, highlight, dispose: () => shiki.dispose() };
}
