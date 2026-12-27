#!/usr/bin/env node
/**
 * Bundles the pure-Node WebUI server entry into apps/desktop/out/web/server.cjs.
 *
 * Mirrors electron.vite.config.ts's externalization policy so native/external
 * packages (better-sqlite3, @ff-labs/fff-node, photon, ws, pi-*, pdfjs-dist,
 * steamworks.js, linkedom, @electron-toolkit/utils) stay external while the
 * small pure-JS allowlist is bundled, and maps `electron` to the runtime shim.
 */
import { createRequire } from 'node:module'
import { mkdirSync, statSync } from 'node:fs'
import { builtinModules } from 'node:module'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const esbuild = require('esbuild')

const __dirname = dirname(fileURLToPath(import.meta.url))
const desktopRoot = resolve(__dirname, '..')
const repoRoot = resolve(desktopRoot, '../..')
const entry = resolve(desktopRoot, 'src/main/web/webServerEntry.ts')
const outfile = resolve(desktopRoot, 'out/web/server.cjs')
const shimPath = resolve(desktopRoot, 'src/main/web/electronRuntimeShim.ts')
const sharedEntry = resolve(repoRoot, 'packages/shared/src/index.ts')

const BUNDLED_PACKAGES = new Set([
  'zod',
  '@fatiao/shared',
  'turndown',
  '@mozilla/readability',
  'exceljs',
  'jszip',
])

const builtinSet = new Set([
  ...builtinModules,
  ...builtinModules.map((name) => `node:${name}`),
])

function packageRoot(importPath) {
  if (importPath.startsWith('@')) {
    const parts = importPath.split('/')
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : importPath
  }
  return importPath.split('/')[0]
}

const webShimPlugin = {
  name: 'fatiao-web-server-shim',
  setup(build) {
    build.onResolve({ filter: /^electron$/ }, () => ({ path: shimPath }))
    build.onResolve({ filter: /^@fatiao\/shared$/ }, () => ({ path: sharedEntry }))
    build.onResolve({ filter: /^[^./]/ }, (args) => {
      if (args.path === shimPath) return undefined
      if (args.path.startsWith('node:') || builtinSet.has(args.path)) return undefined
      const root = packageRoot(args.path)
      if (BUNDLED_PACKAGES.has(root)) return undefined
      return { path: args.path, external: true }
    })
  },
}

mkdirSync(dirname(outfile), { recursive: true })
await esbuild.build({
  entryPoints: [entry],
  outfile,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  sourcemap: false,
  minify: false,
  minifySyntax: true,
  logLevel: 'info',
  plugins: [webShimPlugin],
  define: {
    'import.meta.url': '__fatiaoImportMetaUrl',
    'import.meta.dirname': '__fatiaoImportMetaDirname',
  },
  banner: {
    js: [
      "const __fatiaoImportMetaUrl = require('node:url').pathToFileURL(__filename).href;",
      'const __fatiaoImportMetaDirname = __dirname;',
    ].join('\n'),
  },
})

const size = statSync(outfile).size
if (!size || size <= 0) {
  throw new Error(`build-web-server: output is empty: ${outfile}`)
}
console.log(`[build-web-server] wrote ${outfile} (${(size / 1024).toFixed(1)} KB)`)
