import { rmSync } from 'node:fs';
import { build } from 'esbuild';

rmSync('dist', { recursive: true, force: true });

await build({
    entryPoints: [
        'src/extension.ts',
        'src/features/diff-safe-auto-save/index.ts',
        'src/features/markdown-code-intel/index.ts',
        'src/features/markdown-editing/index.ts',
        'src/features/markdown-editing/formula.ts',
        'src/features/markdown-editing/highlighter.ts',
        'src/features/markdown-editing/theme.ts',
    ],
    outdir: 'dist',
    outbase: 'src',
    bundle: true,
    external: ['vscode'],
    format: 'cjs',
    platform: 'node',
    // jsonc-parser's CommonJS build loads its own files in a way esbuild cannot follow.
    mainFields: ['module', 'main'],
    target: 'node20',
    minify: true,
    keepNames: true,
    plugins: [
        {
            // Each import() target is its own entry point above, so a feature's code is read from disk only when that feature needs it.
            name: 'keep-dynamic-imports-separate',
            setup({ onResolve }) {
                onResolve({ filter: /^\./ }, ({ kind, path }) => (kind === 'dynamic-import' ? { path: path.replace(/\.ts$/, '.js'), external: true } : undefined));
            },
        },
    ],
});
