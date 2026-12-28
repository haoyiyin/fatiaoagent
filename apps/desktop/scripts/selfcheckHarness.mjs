import { registerHooks } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join, resolve } from 'node:path';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
// REPO_ROOT = 3 levels up from /apps/desktop/scripts/selfcheckHarness.mjs
const REPO_ROOT = resolve(__dirname, '..', '..', '..');

let installed = false;

export function installTsHooks() {
  if (installed) return;

  registerHooks({
    resolve(specifier, context, nextResolve) {
      // Resolve '@fatiao/shared' to packages/shared/src/index.ts
      if (specifier === '@fatiao/shared') {
        const resolved = resolve(REPO_ROOT, 'packages/shared/src/index.ts');
        return nextResolve(pathToFileURL(resolved).href, context);
      }

      // Resolve extensionless relative specifiers to '.ts'
      if (specifier.startsWith('./') || specifier.startsWith('../')) {
        // Relative '.js' with an optional ?query/#hash still counts as an extension.
        const jsSpec = /^(\.\.?\/.*)\.js([?#].*)?$/.exec(specifier);
        // Skip if already has known extension
        if (/\.[tj]sx?$|\.mjs$|\.cjs$|\.json$/.test(specifier) || jsSpec) {
          // TypeScript ESM imports write relative '.js' paths for '.ts' files.
          // Keep real '.js' files first; only fall back to the '.ts' stem on a
          // missing '.js' import from a TypeScript parent.
          let parentIsTs = false;
          if (jsSpec && context.parentURL?.startsWith('file:')) {
            try {
              parentIsTs = /\.(?:ts|mts|cts)$/.test(fileURLToPath(context.parentURL));
            } catch {
              parentIsTs = false;
            }
          }
          if (!jsSpec || !parentIsTs) {
            return nextResolve(specifier, context);
          }
          try {
            return nextResolve(specifier, context);
          } catch (err) {
            if (err.code !== 'ERR_MODULE_NOT_FOUND') throw err;
            try {
              return nextResolve(jsSpec[1] + '.ts' + (jsSpec[2] || ''), context);
            } catch (err2) {
              if (err2.code === 'ERR_MODULE_NOT_FOUND') throw err;
              throw err2;
            }
          }
        }

        try {
          return nextResolve(specifier + '.ts', context);
        } catch (err) {
          if (err.code === 'ERR_MODULE_NOT_FOUND') {
            try {
              return nextResolve(specifier + '/index.ts', context);
            } catch (err2) {
              if (err2.code === 'ERR_MODULE_NOT_FOUND') {
                throw err;
              }
              throw err2;
            }
          }
          throw err;
        }
      }

      // Pass through all else
      return nextResolve(specifier, context);
    },
  });

  installed = true;
}
