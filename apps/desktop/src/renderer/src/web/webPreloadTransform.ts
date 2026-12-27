// Pure source transform used by the WebUI build to compile the real
// `apps/desktop/src/preload/index.ts` for the browser. There is no Node, Vite,
// or DOM dependency here so the selfcheck can load this module under plain
// Node/tsx and verify the transform against the shipped preload source.
//
// The transformed preload imports the transport shims from
// `@renderer/web/webIpcClient`, reports `linux` as the desktop platform (the
// browser cannot observe the host OS from `process.platform`), and always takes
// the context-isolated expose branch so `window.api` / `window.fatiao` are
// installed by the shim's `contextBridge`.

const IMPORT_TYPE_LINE =
  /^import\s+type\b[\s\S]*?from\s+['"][^'"]+['"]\s*;?[ \t]*$/gm
const ELECTRON_IMPORT =
  /(import\s*\{[^}]*\}\s*from\s*)['"]electron['"]/g

export function transformPreloadSourceForWeb(source: string): string {
  let out = source
  // Type-only imports are erased at build time in Electron; strip them so the
  // transformed module stays valid TS/JS for the browser bundle.
  out = out.replace(IMPORT_TYPE_LINE, '')
  // Point the Electron import at the browser transport shim. The `if (true)`
  // rewrite below keeps the identifiers in the same module scope.
  out = out.replace(ELECTRON_IMPORT, "$1'@renderer/web/webIpcClient'")
  // The browser runtime has no `process`. `platform` is only ever used for
  // title-bar chrome decisions; `linux` picks the non-darwin branch.
  out = out.replace(/process\.platform/g, "'linux'")
  // Always take the contextIsolated branch so exposeInMainWorld installs the
  // typed API bag on `window`.
  out = out.replace(
    /if\s*\(\s*process\.contextIsolated\s*\)/g,
    'if (true)',
  )
  return out
}
