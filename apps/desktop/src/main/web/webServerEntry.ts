/**
 * Pure-Node entry point for Fatiao WebUI mode.
 *
 * Installs the Electron runtime shim hook before importing the full main-process
 * host (`../index`), resolves data/resource layout paths, starts the auth-gated
 * HTTP + WebSocket server and handles graceful shutdown. No Electron binary or
 * Xvfb display is required.
 */
import NodeModule from 'node:module'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

interface ElectronShimNamespace {
  ipcMain: { hasHandler(channel: string): boolean }
  app: { emit(event: string, ...args: unknown[]): boolean }
  configureElectronRuntimeShim(opts: {
    dataRoot?: string
    appPath?: string
    isPackaged?: boolean
    version?: string
  }): void
  setCdpBridge(bridge: unknown): void
}

type ModuleLoader = {
  _load: (request: string, parent: unknown, isMain: boolean) => unknown
}

function resolveDesktopVersion(desktopRoot: string): string {
  try {
    const pkgPath = resolve(desktopRoot, 'package.json')
    if (existsSync(pkgPath)) {
      const raw = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: unknown }
      if (typeof raw.version === 'string' && raw.version.trim().length > 0) {
        return raw.version.trim()
      }
    }
  } catch {
    // fall through to the pinned fallback
  }
  return '3.6.7'
}

function writeReadyFileAtomic(
  readyFile: string,
  payload: { url: string; host: string; port: number; tokenFilePath: string },
): void {
  mkdirSync(dirname(readyFile), { recursive: true })
  const tempFile = `${readyFile}.tmp-${process.pid}-${Date.now()}`
  writeFileSync(tempFile, JSON.stringify(payload), 'utf8')
  renameSync(tempFile, readyFile)
}

async function main(): Promise<void> {
  // 1. Install the runtime `Module._load` hook for 'electron' FIRST so any
  //    dynamic require('electron') / createRequire(...)('electron') anywhere in
  //    bundled or external modules returns the pure-Node shim.
  const loader = NodeModule as unknown as ModuleLoader
  const originalLoad = loader._load
  let shimNamespace: unknown = null
  if (typeof originalLoad === 'function') {
    loader._load = function patchedLoad(
      this: unknown,
      request: string,
      parent: unknown,
      isMain: boolean,
    ): unknown {
      if (request === 'electron') {
        if (shimNamespace) return shimNamespace
        const globalShim = (globalThis as { __fatiaoElectronShim?: unknown }).__fatiaoElectronShim
        if (globalShim) return globalShim
      }
      return originalLoad.call(this, request, parent, isMain)
    }
  }

  const shim = (await import('./electronRuntimeShim')) as unknown as ElectronShimNamespace
  shimNamespace = shim
  const { initNodeSafeStorage } = await import('./nodeSafeStorage')
  const { createCdpElectronBridge } = await import('./cdpElectronBridge')
  const { initWebAuth } = await import('./webAuth')
  const { startWebServer } = await import('./httpServer')

  // 2. Resolve runtime layout paths (repo out/web, Docker /app, tarball).
  const webOutDir = __dirname
  const desktopRoot = resolve(webOutDir, '../..')
  const rendererDir = process.env.FATIAO_WEB_RENDERER_DIR?.trim() || resolve(webOutDir, '../renderer')
  const resourcesDir = process.env.FATIAO_RESOURCES_DIR?.trim() || resolve(desktopRoot, 'resources')
  const processWithResources = process as NodeJS.Process & { resourcesPath?: string }
  if (!processWithResources.resourcesPath && existsSync(resourcesDir)) {
    processWithResources.resourcesPath = resourcesDir
  }
  const version = resolveDesktopVersion(desktopRoot)

  // 3. Resolve dataRoot and initialize the runtime foundation.
  const dataRoot =
    process.env.FATIAO_DATA_ROOT?.trim() || join(homedir(), '.config', 'Fatiao')
  mkdirSync(dataRoot, { recursive: true })
  process.env.FATIAO_DATA_ROOT = dataRoot
  process.env.FATIAO_RUNTIME = 'web'
  initNodeSafeStorage(dataRoot)
  shim.configureElectronRuntimeShim({
    dataRoot,
    appPath: desktopRoot,
    isPackaged: process.env.FATIAO_WEB_PACKAGED === '1',
    version,
  })
  const cdpBridge = createCdpElectronBridge({
    binaryPath: process.env.FATIAO_CHROMIUM_PATH,
    idleMs: Number(process.env.FATIAO_CHROMIUM_IDLE_MS) || 300_000,
  })
  shim.setCdpBridge(cdpBridge)
  const auth = initWebAuth(dataRoot, process.env.FATIAO_WEB_TOKEN)

  // 4. Boot the full Fatiao Agent host (`src/main/index.ts`) after the runtime
  //    environment above is fully wired.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require('../index')

  const bootDeadline = Date.now() + 5000
  const coreChannels = [
    'settings:get',
    'session:listIndex',
    'bots:list',
    'desktopView:getState',
    'tray:setLocale',
  ]
  while (Date.now() < bootDeadline) {
    if (coreChannels.every((channel) => shim.ipcMain.hasHandler(channel))) break
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 25))
  }
  await new Promise((resolveDelay) => setTimeout(resolveDelay, 50))

  // 5. Start the authenticated HTTP + WebSocket WebUI server.
  const { workspaceRegistry } = await import('../workspace/registry')
  const host = process.env.FATIAO_WEB_HOST?.trim() || '127.0.0.1'
  const port = Number.parseInt(process.env.FATIAO_WEB_PORT ?? '18790', 10)
  const server = await startWebServer({
    host,
    port: Number.isFinite(port) ? port : 18790,
    dataRoot,
    rendererDir,
    auth,
    version,
    getChromiumStatus: () => cdpBridge.getChromiumStatus(),
    isAllowedWorkspacePort: (p) =>
      workspaceRegistry.getAll().some((state) => state.port === p),
  })

  const chromium = cdpBridge.getChromiumStatus()
  console.log(`[web-server] Fatiao WebUI listening at ${server.url}`)
  console.log(`[web-server] dataRoot: ${dataRoot}`)
  console.log(
    `[web-server] chromium: ${chromium.available ? 'available' : 'not found'}` +
      `${chromium.binaryPath ? ` (${chromium.binaryPath})` : ''}`,
  )
  if (auth.generated || process.env.FATIAO_WEB_PRINT_TOKEN === '1') {
    console.log(`[web-server] token file: ${auth.tokenFilePath}`)
  }

  const readyFile = process.env.FATIAO_WEB_READY_FILE?.trim()
  if (readyFile) {
    writeReadyFileAtomic(readyFile, {
      url: server.url,
      host,
      port: server.port,
      tokenFilePath: auth.tokenFilePath,
    })
  }

  // 6. Graceful shutdown.
  let shuttingDown = false
  const shutdown = async (): Promise<void> => {
    if (shuttingDown) return
    shuttingDown = true
    const hardExit = setTimeout(() => process.exit(0), 8000)
    try {
      await server.close()
    } catch {
      // ignore close errors and continue teardown
    }
    try {
      shim.app.emit('before-quit', { preventDefault(): void {} })
    } catch {
      // ignore quit listener errors
    }
    try {
      await cdpBridge.shutdown()
    } catch {
      // ignore chromium teardown errors
    }
    clearTimeout(hardExit)
    process.exit(0)
  }

  process.on('SIGINT', () => {
    void shutdown()
  })
  process.on('SIGTERM', () => {
    void shutdown()
  })
}

main().catch((err: unknown) => {
  console.error('[web-server] fatal startup error:', err instanceof Error ? err.stack ?? err.message : String(err))
  process.exit(1)
})
