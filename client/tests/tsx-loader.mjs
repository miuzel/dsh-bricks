/**
 * `client/tests/tsx-loader.mjs` — a `.tsx` load hook for `node --test`.
 *
 * Node's built-in type-stripping handles `.ts` but not `.tsx` (`ERR_UNKNOWN_FILE_EXTENSION`), and the
 * component suite must import the **real** components rather than a transpiled copy produced
 * elsewhere (a copy could drift from what ships). So we register a minimal loader that runs the same
 * transform the build does: esbuild with `loader: tsx`, `jsx: automatic`, ESM output.
 *
 * Usage: `node --import ./client/tests/tsx-loader.mjs --test client/tests/*.test.ts`
 *
 * `.ts` files are deliberately left to Node's own stripping — one transpiler per extension keeps the
 * suite's behaviour aligned with `node --test` elsewhere in this repo.
 *
 * @module client/tests/tsx-loader
 */

import { registerHooks } from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

/** esbuild's JS API; the binary package the repo already depends on. */
function loadEsbuild() {
  try {
    return require('esbuild');
  } catch (error) {
    throw new Error(
      `client/tests/tsx-loader: esbuild is required to run the .tsx component suite (npm install): ${String(error)}`,
    );
  }
}

const esbuild = loadEsbuild();

registerHooks({
  load(url, context, nextLoad) {
    if (!url.startsWith('file:') || !url.endsWith('.tsx')) return nextLoad(url, context);
    const source = readFileSync(fileURLToPath(url), 'utf8');
    const { code } = esbuild.transformSync(source, {
      loader: 'tsx',
      format: 'esm',
      target: 'es2022',
      jsx: 'automatic',
      sourcefile: fileURLToPath(url),
      // Type-only imports of `../core/model.ts` are erased; no define needed.
      legalComments: 'none',
    });
    return { format: 'module', source: code, shortCircuit: true };
  },
});
