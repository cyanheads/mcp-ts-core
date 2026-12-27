/**
 * @fileoverview Module hooks that let real Node run the framework's own `src/`, for a test that needs a
 * child process: `node --import <this file> <entry.ts>`. Node's built-in type stripping rejects the
 * `enum`s `src/` declares and resolves neither `@/` nor a `.js` specifier naming a `.ts` file, so these
 * resolve both and transpile what is under `src/`. Bun runs `src/` as it is and needs none of this.
 * @module tests/helpers/source-hooks
 */

import { existsSync, readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript-v6';

const SRC = pathToFileURL(join(import.meta.dirname, '..', '..', 'src', '/')).href;

registerHooks({
  resolve(specifier, context, nextResolve) {
    const target = specifier.startsWith('@/') ? SRC + specifier.slice(2) : specifier;
    if (target.endsWith('.js') && (target.startsWith('file:') || target.startsWith('.'))) {
      const source = new URL(target.replace(/\.js$/, '.ts'), context.parentURL);
      if (existsSync(source)) return nextResolve(source.href, context);
    }
    return nextResolve(target, context);
  },
  load(url, context, nextLoad) {
    if (!url.startsWith(SRC) || !url.endsWith('.ts')) return nextLoad(url, context);
    const { outputText } = ts.transpileModule(readFileSync(new URL(url), 'utf8'), {
      compilerOptions: {
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2022,
        verbatimModuleSyntax: true,
      },
    });
    return { format: 'module', source: outputText, shortCircuit: true };
  },
});
