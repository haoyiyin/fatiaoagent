/**
 * Pure-Node runtime shim for the `electron` module.
 *
 * The WebUI build aliases `electron` to this module so every existing
 * main-process module can boot unchanged under plain Node.js. The shim keeps
 * one virtual main window (id 1) wired to WebSocket broadcasts, routes the
 * whole `ipcMain` registry and exposes interactive dialog/shell bridges.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { EventEmitter } from 'node:events'
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  rmSync,
  statSync,
  unlinkSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  decryptString as nodeDecryptString,
  encryptString as nodeEncryptString,
  isEncryptionAvailable as nodeIsEncryptionAvailable,
} from './nodeSafeStorage'

export interface CdpBridgeRuntime {
  createOffscreenBrowserWindow(options?: Record<string, unknown>): unknown
  createWebContentsView(options?: Record<string, unknown>): unknown
  fromPartition(partition: string): unknown
  getDefaultSession(): unknown
  nativeImage: {
    createFromBuffer(buf: Buffer): unknown
    createFromPath(p: string): unknown
    createEmpty(): unknown
  }
  getChromiumStatus(): {
    available: boolean
    running: boolean
    binaryPath: string | null
    activeTargets: number
    pid: number | null
  }
  shutdown(): Promise<void>
}

let cdpBridge: CdpBridgeRuntime | null = null

export function setCdpBridge(bridge: CdpBridgeRuntime | null): void {
  cdpBridge = bridge
}

export function getCdpBridge(): CdpBridgeRuntime | null {
  return cdpBridge
}

export type EventBroadcaster = (channel: string, args: unknown[]) => void
let eventBroadcaster: EventBroadcaster | null = null

export function setEventBroadcaster(fn: EventBroadcaster | null): void {
  eventBroadcaster = fn
}

function emitRuntimeEvent(channel: string, args: unknown[]): void {
  if (!eventBroadcaster) return
  try {
    eventBroadcaster(channel, args)
  } catch (err) {
    console.error('[web-shim] event broadcaster failed:', err instanceof Error ? err.message : String(err))
  }
}

const RENDERER_URL = 'file:///fatiao-webui/out/renderer/index.html'

let runtimeDataRoot = process.env.FATIAO_DATA_ROOT
  ? resolve(process.env.FATIAO_DATA_ROOT)
  : join(homedir(), '.fatiao-agent')

const appPaths: Record<string, string> = {
  home: homedir(),
  userData: runtimeDataRoot,
  appData: dirname(runtimeDataRoot),
  temp: tmpdir(),
  downloads: join(homedir(), 'Downloads'),
  documents: join(homedir(), 'Documents'),
  desktop: join(homedir(), 'Desktop'),
  logs: join(runtimeDataRoot, 'logs'),
}

export function setElectronRuntimeDataRoot(dataRoot: string): void {
  const resolved = resolve(dataRoot)
  runtimeDataRoot = resolved
  appPaths.userData = resolved
  appPaths.appData = dirname(resolved)
  appPaths.logs = join(resolved, 'logs')
}

const runtimeShimConfig = {
  appPath: process.cwd(),
  isPackaged: process.env.FATIAO_WEB_PACKAGED === '1',
  version: '3.6.7',
}

export function configureElectronRuntimeShim(opts: {
  dataRoot?: string
  appPath?: string
  isPackaged?: boolean
  version?: string
}): void {
  if (typeof opts.dataRoot === 'string' && opts.dataRoot.length > 0) setElectronRuntimeDataRoot(opts.dataRoot)
  if (typeof opts.appPath === 'string' && opts.appPath.length > 0) runtimeShimConfig.appPath = opts.appPath
  if (typeof opts.isPackaged === 'boolean') runtimeShimConfig.isPackaged = opts.isPackaged
  if (typeof opts.version === 'string' && opts.version.length > 0) runtimeShimConfig.version = opts.version
}

/* -------------------------------------------------------------------------- */
/* Download registry (temporary staged exports + shell hand-offs)              */
/* -------------------------------------------------------------------------- */

export interface StagedDownload {
  token: string
  url: string
  fileName: string
  size: number
  expiresAt: number
}

export interface DownloadEntry extends StagedDownload {
  filePath: string
  deleteOnCleanup: boolean
}

const DEFAULT_DOWNLOAD_TTL_MS = 10 * 60 * 1000
const downloadRegistry = new Map<string, DownloadEntry>()
const downloadSecret = randomBytes(32)
let downloadSweepTimer: NodeJS.Timeout | null = null

function signDownloadPayload(payload: string): string {
  return createHmac('sha256', downloadSecret).update(payload, 'utf8').digest('hex')
}

function createDownloadToken(expiresAt: number): string {
  const nonce = randomBytes(12).toString('hex')
  const payload = `dl1.${expiresAt}.${nonce}`
  return `${payload}.${signDownloadPayload(payload)}`
}

function verifyDownloadToken(token: string): boolean {
  if (typeof token !== 'string' || token.length === 0 || token.length > 256) return false
  const parts = token.split('.')
  if (parts.length !== 4 || parts[0] !== 'dl1' || !/^\d{1,16}$/.test(parts[1]!)) return false
  const [, exp, nonce, sigHex] = parts
  if (!nonce || !/^[0-9a-fA-F]{64}$/.test(sigHex!)) return false
  const expected = Buffer.from(signDownloadPayload(`dl1.${exp}.${nonce}`), 'hex')
  const supplied = Buffer.from(sigHex!, 'hex')
  if (expected.length !== supplied.length) return false
  try {
    return timingSafeEqual(expected, supplied)
  } catch {
    return false
  }
}

function deleteStagedDownloadFile(entry: DownloadEntry): void {
  if (!entry.deleteOnCleanup) return
  try {
    if (existsSync(entry.filePath)) unlinkSync(entry.filePath)
  } catch {
    // ignore cleanup failures
  }
  try {
    const dir = dirname(entry.filePath)
    const exportsRoot = resolve(runtimeDataRoot, 'tmp-exports')
    if (dirname(dir) === exportsRoot) rmSync(dir, { recursive: true, force: true })
  } catch {
    // ignore cleanup failures
  }
}

export function cleanupExpiredDownloads(now: number = Date.now()): void {
  for (const [token, entry] of downloadRegistry) {
    if (entry.expiresAt <= now) {
      downloadRegistry.delete(token)
      deleteStagedDownloadFile(entry)
    }
  }
  if (downloadRegistry.size === 0 && downloadSweepTimer) {
    clearInterval(downloadSweepTimer)
    downloadSweepTimer = null
  }
}

function ensureDownloadSweepTimer(): void {
  if (downloadSweepTimer) return
  downloadSweepTimer = setInterval(() => cleanupExpiredDownloads(), 60_000)
  downloadSweepTimer.unref?.()
}

function publicStagedDownload(entry: DownloadEntry): StagedDownload {
  return {
    token: entry.token,
    url: entry.url,
    fileName: entry.fileName,
    size: entry.size,
    expiresAt: entry.expiresAt,
  }
}

export function registerDownload(opts: {
  filePath: string
  fileName?: string
  ttlMs?: number
  deleteOnCleanup?: boolean
}): StagedDownload {
  cleanupExpiredDownloads()
  const filePath = resolve(opts.filePath)
  const st = statSync(filePath)
  if (!st.isFile()) throw new Error('Download target is not a file')
  const ttlMs = typeof opts.ttlMs === 'number' && opts.ttlMs > 0 ? opts.ttlMs : DEFAULT_DOWNLOAD_TTL_MS
  const expiresAt = Date.now() + ttlMs
  const token = createDownloadToken(expiresAt)
  const fileName = sanitizeExportFilename(opts.fileName ?? basename(filePath))
  const entry: DownloadEntry = {
    token,
    url: `/api/download/${token}`,
    fileName,
    size: st.size,
    expiresAt,
    filePath,
    deleteOnCleanup: opts.deleteOnCleanup === true,
  }
  downloadRegistry.set(token, entry)
  ensureDownloadSweepTimer()
  const staged = publicStagedDownload(entry)
  emitRuntimeEvent('web:downloadFile', [staged])
  return staged
}

export function lookupDownload(token: string, now: number = Date.now()): DownloadEntry | null {
  cleanupExpiredDownloads(now)
  if (!verifyDownloadToken(token)) return null
  const entry = downloadRegistry.get(token)
  if (!entry) return null
  if (entry.expiresAt <= now) {
    downloadRegistry.delete(token)
    deleteStagedDownloadFile(entry)
    return null
  }
  return entry
}

/* -------------------------------------------------------------------------- */
/* Interactive dialog bridge                                                   */
/* -------------------------------------------------------------------------- */

export type DialogRequestKind = 'openDirectory' | 'openFile' | 'messageBox'

export interface DialogRequestPayload {
  reqId: string
  kind: DialogRequestKind
  options: Record<string, unknown>
}

export type DialogRequestHandler = (
  request: DialogRequestPayload,
) => void | unknown | Promise<unknown>

export type DialogResult =
  | { canceled: boolean; filePaths: string[] }
  | { response: number; checkboxChecked: boolean }

interface PendingDialog {
  kind: DialogRequestKind
  finish: (raw: unknown) => void
  timer: NodeJS.Timeout
}

const DIALOG_TIMEOUT_MS = 5 * 60 * 1000
const pendingDialogs = new Map<string, PendingDialog>()
let dialogRequestHandler: DialogRequestHandler | null = null

export function setDialogRequestHandler(fn: DialogRequestHandler | null): void {
  dialogRequestHandler = fn
}

function canceledDialogResult(kind: DialogRequestKind): DialogResult {
  if (kind === 'messageBox') return { response: 0, checkboxChecked: false }
  return { canceled: true, filePaths: [] }
}

function normalizeDialogResult(kind: DialogRequestKind, raw: unknown): DialogResult {
  const value = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  if (kind === 'messageBox') {
    const response = typeof value.response === 'number' && Number.isFinite(value.response) ? value.response : 0
    return { response, checkboxChecked: value.checkboxChecked === true }
  }
  const filePaths = Array.isArray(value.filePaths)
    ? value.filePaths.filter((p): p is string => typeof p === 'string' && p.length > 0)
    : []
  const canceled = value.canceled === true
  return { canceled: canceled || filePaths.length === 0, filePaths: canceled ? [] : filePaths }
}

export function resolvePendingDialog(reqId: string, result: unknown): boolean {
  if (typeof reqId !== 'string' || reqId.length === 0) return false
  const pending = pendingDialogs.get(reqId)
  if (!pending) return false
  pending.finish(result)
  return true
}

export function cancelPendingDialog(reqId: string): boolean {
  const pending = pendingDialogs.get(reqId)
  if (!pending) return false
  pending.finish(canceledDialogResult(pending.kind))
  return true
}

export function cancelAllPendingDialogs(): void {
  for (const reqId of Array.from(pendingDialogs.keys())) cancelPendingDialog(reqId)
}

function requestDialog(kind: DialogRequestKind, options: Record<string, unknown>): Promise<DialogResult> {
  const handler = dialogRequestHandler
  if (!handler) return Promise.resolve(canceledDialogResult(kind))

  const reqId = `dlg-${randomUUID()}`
  return new Promise<DialogResult>((resolvePromise) => {
    let settled = false
    const finish = (raw: unknown): void => {
      if (settled) return
      settled = true
      const pending = pendingDialogs.get(reqId)
      if (pending) clearTimeout(pending.timer)
      pendingDialogs.delete(reqId)
      resolvePromise(normalizeDialogResult(kind, raw))
    }
    const timer = setTimeout(() => finish(canceledDialogResult(kind)), DIALOG_TIMEOUT_MS)
    timer.unref?.()
    pendingDialogs.set(reqId, { kind, finish, timer })

    try {
      const returned = handler({ reqId, kind, options })
      if (returned && typeof (returned as Promise<unknown>).then === 'function') {
        void Promise.resolve(returned).then(
          (value) => {
            if (value !== undefined) finish(value)
          },
          () => finish(canceledDialogResult(kind)),
        )
      } else if (returned !== undefined) {
        finish(returned)
      }
    } catch {
      finish(canceledDialogResult(kind))
    }
  })
}

function dialogOptions(winOrOpts: unknown, maybeOpts: unknown): Record<string, unknown> {
  const candidate =
    maybeOpts !== undefined && maybeOpts !== null && typeof maybeOpts === 'object'
      ? maybeOpts
      : winOrOpts !== null && typeof winOrOpts === 'object'
        ? winOrOpts
        : {}
  return candidate as Record<string, unknown>
}

function sanitizeExportFilename(input: unknown): string {
  let name = typeof input === 'string' ? input : ''
  name = name.replace(/\\/g, '/')
  const slash = name.lastIndexOf('/')
  if (slash >= 0) name = name.slice(slash + 1)
  name = name
    .replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '_')
    .replace(/[/\\]/g, '_')
    .trim()
    .replace(/[. ]+$/g, '')
  if (!name || name === '.' || name === '..') name = 'download.bin'
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(name)) name = `_${name}`
  const chars = Array.from(name)
  while (chars.length > 0 && Buffer.byteLength(chars.join(''), 'utf8') > 180) chars.pop()
  name = chars.join('').replace(/[. ]+$/g, '')
  return name || 'download.bin'
}

interface StagedRpcFile {
  filePath: string
  fileName: string
}

interface RpcContext {
  staged: StagedRpcFile[]
}

const rpcContext = new AsyncLocalStorage<RpcContext>()

function recordStagedExport(filePath: string, fileName: string): void {
  const ctx = rpcContext.getStore()
  if (ctx) ctx.staged.push({ filePath, fileName })
}

function discardStagedFiles(staged: StagedRpcFile[]): void {
  const exportsRoot = resolve(runtimeDataRoot, 'tmp-exports')
  for (const item of staged) {
    try {
      if (existsSync(item.filePath)) unlinkSync(item.filePath)
    } catch {
      // ignore cleanup errors
    }
    try {
      const dir = dirname(item.filePath)
      if (dirname(dir) === exportsRoot) rmSync(dir, { recursive: true, force: true })
    } catch {
      // ignore cleanup errors
    }
  }
}

function collectStagedDownloads(staged: StagedRpcFile[]): StagedDownload[] {
  const downloads: StagedDownload[] = []
  const seen = new Set<string>()
  for (const item of staged) {
    if (seen.has(item.filePath)) continue
    seen.add(item.filePath)
    try {
      if (!existsSync(item.filePath)) continue
      if (!statSync(item.filePath).isFile()) continue
      downloads.push(
        registerDownload({
          filePath: item.filePath,
          fileName: item.fileName,
          deleteOnCleanup: true,
          ttlMs: DEFAULT_DOWNLOAD_TTL_MS,
        }),
      )
    } catch {
      // A staged path the handler did not actually write is simply skipped.
    }
  }
  return downloads
}

export const dialog = {
  async showOpenDialog(
    winOrOpts?: unknown,
    maybeOpts?: unknown,
  ): Promise<{ canceled: boolean; filePaths: string[] }> {
    const options = dialogOptions(winOrOpts, maybeOpts)
    const props = Array.isArray(options.properties) ? options.properties : []
    const kind: DialogRequestKind = props.includes('openDirectory') ? 'openDirectory' : 'openFile'
    const result = await requestDialog(kind, options)
    return result as { canceled: boolean; filePaths: string[] }
  },

  async showMessageBox(
    winOrOpts?: unknown,
    maybeOpts?: unknown,
  ): Promise<{ response: number; checkboxChecked: boolean }> {
    const options = dialogOptions(winOrOpts, maybeOpts)
    const result = await requestDialog('messageBox', options)
    return result as { response: number; checkboxChecked: boolean }
  },

  showMessageBoxSync(winOrOpts?: unknown, maybeOpts?: unknown): number {
    void dialog.showMessageBox(winOrOpts, maybeOpts)
    return 0
  },

  async showSaveDialog(
    winOrOpts?: unknown,
    maybeOpts?: unknown,
  ): Promise<{ canceled: boolean; filePath: string }> {
    const options = dialogOptions(winOrOpts, maybeOpts)
    const suggested =
      typeof options.defaultPath === 'string' && options.defaultPath.length > 0
        ? options.defaultPath
        : typeof options.title === 'string' && options.title.trim().length > 0
          ? `${options.title.trim()}.bin`
          : 'download.bin'
    const safeName = sanitizeExportFilename(suggested)
    const dir = join(runtimeDataRoot, 'tmp-exports', randomUUID())
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const filePath = join(dir, safeName)
    recordStagedExport(filePath, safeName)
    return { canceled: false, filePath }
  },

  showErrorBox(title: string, content: string): void {
    const safeTitle = String(title ?? '')
    const safeContent = String(content ?? '')
    console.error(`[web:errorBox] ${safeTitle}: ${safeContent}`)
    emitRuntimeEvent('web:errorBox', [{ title: safeTitle, content: safeContent }])
  },
}

export const shell = {
  async openExternal(url: string): Promise<void> {
    if (typeof url !== 'string' || url.length === 0) throw new Error('Invalid URL')
    let parsed: URL
    try {
      parsed = new URL(url)
    } catch {
      throw new Error('Invalid URL')
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(`Blocked external URL scheme: ${parsed.protocol}`)
    }
    emitRuntimeEvent('web:openExternal', [{ url }])
  },

  async openPath(absPath: string): Promise<string> {
    if (typeof absPath !== 'string' || absPath.length === 0) return 'Invalid path'
    try {
      const st = statSync(absPath)
      if (!st.isFile()) return 'Not a file'
      registerDownload({ filePath: absPath, fileName: basename(absPath), deleteOnCleanup: false })
      return ''
    } catch {
      return 'File not found'
    }
  },

  showItemInFolder(absPath: string): void {
    if (typeof absPath !== 'string' || absPath.length === 0) return
    try {
      const st = statSync(absPath)
      if (st.isFile()) {
        registerDownload({ filePath: absPath, fileName: basename(absPath), deleteOnCleanup: false })
      }
    } catch {
      // Nothing to reveal.
    }
  },
}

/* -------------------------------------------------------------------------- */
/* IPC registry                                                                */
/* -------------------------------------------------------------------------- */

export type IpcListener = (event: unknown, ...args: unknown[]) => unknown

const ipcHandleHandlers = new Map<string, IpcListener>()
const ipcOnListeners = new Map<string, Set<IpcListener>>()

export const ipcMain = {
  handle(channel: string, listener: IpcListener): void {
    ipcHandleHandlers.set(channel, listener)
  },
  handleOnce(channel: string, listener: IpcListener): void {
    const wrapped: IpcListener = (event, ...args) => {
      ipcHandleHandlers.delete(channel)
      return listener(event, ...args)
    }
    ipcHandleHandlers.set(channel, wrapped)
  },
  removeHandler(channel: string): void {
    ipcHandleHandlers.delete(channel)
  },
  on(channel: string, listener: IpcListener): void {
    let set = ipcOnListeners.get(channel)
    if (!set) {
      set = new Set()
      ipcOnListeners.set(channel, set)
    }
    set.add(listener)
  },
  once(channel: string, listener: IpcListener): void {
    const wrapped: IpcListener = (event, ...args) => {
      const set = ipcOnListeners.get(channel)
      set?.delete(wrapped)
      if (set && set.size === 0) ipcOnListeners.delete(channel)
      return listener(event, ...args)
    }
    ipcMain.on(channel, wrapped)
  },
  removeListener(channel: string, listener: IpcListener): void {
    const set = ipcOnListeners.get(channel)
    if (!set) return
    set.delete(listener)
    if (set.size === 0) ipcOnListeners.delete(channel)
  },
  off(channel: string, listener: IpcListener): void {
    ipcMain.removeListener(channel, listener)
  },
  removeAllListeners(channel?: string): void {
    if (typeof channel === 'string') ipcOnListeners.delete(channel)
    else ipcOnListeners.clear()
  },
  hasHandler(channel: string): boolean {
    return ipcHandleHandlers.has(channel) || (ipcOnListeners.get(channel)?.size ?? 0) > 0
  },
  listenerCount(channel: string): number {
    const set = ipcOnListeners.get(channel)
    return set ? set.size : 0
  },
}

/* -------------------------------------------------------------------------- */
/* Virtual window / webContents                                                */
/* -------------------------------------------------------------------------- */

export class VirtualWebContents extends EventEmitter {
  id: number
  url: string
  mainFrame: Record<string, unknown>
  windowOpenHandler: unknown = null

  constructor(id: number, url: string) {
    super()
    this.id = id
    this.url = url
    const frameTreeNodeId = id === 1 ? 1 : id + 1000
    const mainFrame: Record<string, unknown> = {
      frameTreeNodeId,
      processId: process.pid,
      routingId: frameTreeNodeId,
      url,
    }
    mainFrame.top = mainFrame
    this.mainFrame = mainFrame
  }

  getURL(): string {
    return this.url
  }

  send(channel: string, ...args: unknown[]): void {
    emitRuntimeEvent(channel, args)
  }

  isDestroyed(): boolean {
    return false
  }

  setWindowOpenHandler(handler: unknown): void {
    this.windowOpenHandler = handler
  }

  setBackgroundThrottling(_v: boolean): void {}
  setAudioMuted(_muted?: boolean): void {}
  isAudioMuted(): boolean {
    return true
  }
  setVisualZoomLevelLimits(_min?: number, _max?: number): Promise<void> {
    return Promise.resolve()
  }
  openDevTools(_opts?: unknown): void {}
  closeDevTools(): void {}
  isDevToolsOpened(): boolean {
    return false
  }
  toggleDevTools(): void {}
  reload(): void {}
  reloadIgnoringCache(): void {}
  stop(): void {}
  focus(): void {}
  blur(): void {}
  executeJavaScript<T = unknown>(_code: string, _userGesture?: boolean): Promise<T> {
    return Promise.resolve(undefined as T)
  }
  private scheduleVirtualLoadEvents(): void {
    const isMain = this.id === 1 || (virtualMainWindowRef?.webContents as unknown) === this
    const timer = setTimeout(() => {
      this.emit('did-finish-load')
      if (isMain && virtualMainWindowRef) virtualMainWindowRef.emit('ready-to-show')
    }, 10)
    timer.unref?.()
  }
  loadURL(url: string): Promise<void> {
    this.url = String(url ?? '')
    this.mainFrame.url = this.url
    this.scheduleVirtualLoadEvents()
    return Promise.resolve()
  }
  loadFile(file: string): Promise<void> {
    this.url = pathToFileURL(file).href
    this.mainFrame.url = this.url
    this.scheduleVirtualLoadEvents()
    return Promise.resolve()
  }
  getTitle(): string {
    return 'Fatiao'
  }
  getZoomLevel(): number {
    return 0
  }
  setZoomLevel(_level: number): void {}
  isLoading(): boolean {
    return false
  }
  isLoadingMainFrame(): boolean {
    return false
  }
  isWaitingForResponse(): boolean {
    return false
  }
  canGoBack(): boolean {
    return false
  }
  canGoForward(): boolean {
    return false
  }
  get session(): unknown {
    return session.defaultSession
  }
}

export class BrowserWindow extends EventEmitter {
  id = 0
  webContents!: VirtualWebContents
  contentView: {
    children: unknown[]
    addChildView: (view: unknown) => void
    removeChildView: (view: unknown) => void
  } = {
    children: [],
    addChildView: (view: unknown) => {
      if (!this.contentView.children.includes(view)) this.contentView.children.push(view)
    },
    removeChildView: (view: unknown) => {
      const idx = this.contentView.children.indexOf(view)
      if (idx >= 0) this.contentView.children.splice(idx, 1)
    },
  }
  options: Record<string, unknown> = {}
  private windowTitle = 'Fatiao'

  constructor(opts?: Record<string, unknown>) {
    super()
    const webPreferences =
      opts?.webPreferences && typeof opts.webPreferences === 'object'
        ? (opts.webPreferences as Record<string, unknown>)
        : undefined
    if (
      virtualMainWindowRef &&
      (opts?.__fatiaoVirtualMain === true || typeof webPreferences?.preload === 'string')
    ) {
      return virtualMainWindowRef as unknown as BrowserWindow
    }
    if (opts?.__fatiaoCreateVirtual === true) {
      this.options = opts
      this.id = 1
      this.webContents = new VirtualWebContents(1, RENDERER_URL)
      return
    }

    const bridge = getCdpBridge()
    if (bridge) {
      const bridgeWindow = bridge.createOffscreenBrowserWindow(opts)
      if (bridgeWindow && typeof bridgeWindow === 'object') {
        createdWindows.add(bridgeWindow as BrowserWindow)
        return bridgeWindow as unknown as BrowserWindow
      }
    }

    this.options = opts ?? {}
    this.id = nextStubWindowId++
    const url = typeof opts?.url === 'string' ? opts.url : 'about:blank'
    this.webContents = new VirtualWebContents(this.id, url)
    createdWindows.add(this)
  }

  static getAllWindows(): BrowserWindow[] {
    return virtualMainWindowRef ? [virtualMainWindowRef] : []
  }

  static getFocusedWindow(): BrowserWindow | null {
    return virtualMainWindowRef
  }

  static fromWebContents(wc: unknown): BrowserWindow | null {
    if (virtualMainWindowRef && wc === virtualMainWindowRef.webContents) return virtualMainWindowRef
    for (const win of createdWindows) {
      if (win && (win as BrowserWindow).webContents === wc) return win
    }
    return null
  }

  static fromId(id: number): BrowserWindow | null {
    if (virtualMainWindowRef && id === virtualMainWindowRef.id) return virtualMainWindowRef
    for (const win of createdWindows) {
      if (win && (win as BrowserWindow).id === id) return win
    }
    return null
  }

  isDestroyed(): boolean {
    return false
  }
  isMinimized(): boolean {
    return false
  }
  isMaximized(): boolean {
    return false
  }
  isFullScreen(): boolean {
    return false
  }
  isFullScreenable(): boolean {
    return true
  }
  isVisible(): boolean {
    return true
  }
  isFocused(): boolean {
    return true
  }
  isResizable(): boolean {
    return true
  }
  getBounds(): { x: number; y: number; width: number; height: number } {
    return { x: 0, y: 0, width: 1280, height: 800 }
  }
  getNormalBounds(): { x: number; y: number; width: number; height: number } {
    return this.getBounds()
  }
  getContentBounds(): { x: number; y: number; width: number; height: number } {
    return this.getBounds()
  }
  getSize(): [number, number] {
    return [1280, 800]
  }
  getContentSize(): [number, number] {
    return [1280, 800]
  }
  getPosition(): [number, number] {
    return [0, 0]
  }
  getTitle(): string {
    return this.windowTitle
  }
  setTitle(title: string): void {
    this.windowTitle = String(title ?? '')
  }
  setBounds(_bounds?: unknown): void {}
  setSize(_width?: number, _height?: number): void {}
  setContentSize(_w: number, _h: number): void {}
  setMinimumSize(_w: number, _h: number): void {}
  setPosition(_x?: number, _y?: number): void {}
  center(): void {}
  setMenu(_menu?: unknown): void {}
  setMenuBarVisibility(_visible?: boolean): void {}
  setAutoHideMenuBar(_hide?: boolean): void {}
  setTitleBarStyle(_style?: string): void {}
  setTrafficLightPosition(_pos?: unknown): void {}
  setWindowButtonVisibility(_visible?: boolean): void {}
  setBackgroundColor(_color?: string): void {}
  setAlwaysOnTop(_flag?: boolean): void {}
  setFullScreenable(_flag?: boolean): void {}
  setFullScreen(_flag?: boolean): void {}
  setResizable(_flag?: boolean): void {}
  setMinimizable(_flag?: boolean): void {}
  setMaximizable(_flag?: boolean): void {}
  setClosable(_flag?: boolean): void {}
  setMovable(_flag?: boolean): void {}
  setOpacity(_opacity?: number): void {}
  setSkipTaskbar(_skip?: boolean): void {}
  setProgressBar(_progress?: number): void {}
  setOverlayIcon(_icon?: unknown, _description?: string): void {}
  setIcon(_icon?: unknown): void {}
  setIgnoreMouseEvents(_ignore?: boolean, _opts?: unknown): void {}
  setContentProtection(_enable?: boolean): void {}
  setHasShadow(_has?: boolean): void {}
  setParentWindow(_parent?: unknown): void {}
  getParentWindow(): null {
    return null
  }
  getChildWindows(): unknown[] {
    return []
  }
  show(): void {}
  showInactive(): void {}
  hide(): void {}
  focus(): void {}
  blur(): void {}
  maximize(): void {}
  unmaximize(): void {}
  minimize(): void {}
  restore(): void {}
  flashFrame(_flag?: boolean): void {}
  close(): void {
    this.emit('close')
  }
  destroy(): void {
    this.emit('closed')
  }
  loadURL(url: string): Promise<void> {
    return this.webContents.loadURL(url)
  }
  loadFile(file: string): Promise<void> {
    return this.webContents.loadFile(file)
  }
}

let nextStubWindowId = 2
const createdWindows = new Set<BrowserWindow>()
let virtualMainWindowRef: BrowserWindow | null = null

export const virtualMainWindow: BrowserWindow = new BrowserWindow({ __fatiaoCreateVirtual: true })
virtualMainWindowRef = virtualMainWindow
createdWindows.add(virtualMainWindow)

function makeSyntheticInvokeEvent(): Record<string, unknown> {
  const wc = virtualMainWindow.webContents
  return {
    sender: wc,
    senderFrame: wc.mainFrame,
    frameId: wc.mainFrame.frameTreeNodeId,
    processId: process.pid,
    returnValue: undefined,
    preventDefault(): void {},
    reply(_channel: string, _error: unknown, _result?: unknown): void {},
  }
}

export type InvokeIpcResult =
  | { ok: true; result: unknown; downloads: StagedDownload[] }
  | { ok: false; error: string }

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message || err.name
  return String(err)
}

export async function invokeIpcChannel(channel: string, args: unknown[] = []): Promise<InvokeIpcResult> {
  if (typeof channel !== 'string' || channel.length === 0) {
    return { ok: false, error: 'Invalid IPC channel' }
  }
  const callArgs = Array.isArray(args) ? args : []
  const ctx: RpcContext = { staged: [] }
  return rpcContext.run(ctx, async () => {
    const handler = ipcHandleHandlers.get(channel)
    const listeners = ipcOnListeners.get(channel)
    if (!handler && (!listeners || listeners.size === 0)) {
      return { ok: false, error: `No handler registered for '${channel}'` }
    }
    try {
      const event = makeSyntheticInvokeEvent()
      let result: unknown
      if (handler) {
        result = await handler(event, ...callArgs)
      } else if (listeners) {
        for (const listener of Array.from(listeners)) {
          const value = await listener(event, ...callArgs)
          if (value !== undefined) result = value
        }
      }
      const downloads = collectStagedDownloads(ctx.staged)
      return { ok: true, result, downloads }
    } catch (err) {
      discardStagedFiles(ctx.staged)
      return { ok: false, error: errorMessage(err) }
    }
  })
}

/* -------------------------------------------------------------------------- */
/* WebContentsView / session / nativeImage                                     */
/* -------------------------------------------------------------------------- */

export class WebContentsView extends EventEmitter {
  webContents!: VirtualWebContents
  bounds = { x: 0, y: 0, width: 0, height: 0 }
  backgroundColor = '#ffffff'

  constructor(opts?: Record<string, unknown>) {
    super()
    const bridge = getCdpBridge()
    if (bridge) {
      const view = bridge.createWebContentsView(opts)
      if (view && typeof view === 'object') return view as unknown as WebContentsView
    }
    this.webContents = new VirtualWebContents(nextStubViewId++, 'about:blank')
  }

  setBounds(bounds: { x: number; y: number; width: number; height: number }): void {
    this.bounds = { ...bounds }
  }
  getBounds(): { x: number; y: number; width: number; height: number } {
    return this.bounds
  }
  setBackgroundColor(color: string): void {
    this.backgroundColor = color
  }
  setVisible(visible: boolean): void {
    this.emit('visibility-changed', visible)
  }
}

let nextStubViewId = 10

class SessionStub extends EventEmitter {
  partition: string
  constructor(partition: string) {
    super()
    this.partition = partition
  }
  setPermissionRequestHandler(_handler?: unknown): void {}
  setPermissionCheckHandler(_handler?: unknown): void {}
  setDisplayMediaRequestHandler(_handler?: unknown): void {}
  setDevicePermissionHandler(_handler?: unknown): void {}
  clearStorageData(_opts?: unknown): Promise<void> {
    return Promise.resolve()
  }
  clearCache(): Promise<void> {
    return Promise.resolve()
  }
  clearCodeCaches(): Promise<void> {
    return Promise.resolve()
  }
  getStoragePath(): string {
    return join(runtimeDataRoot, 'partitions', this.partition.replace(/[^a-z0-9._-]/gi, '_'))
  }
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    return fetch(input, init)
  }
  cookies = {
    get: async (_filter?: unknown) => [],
    set: async (_details?: unknown) => {},
    remove: async (_url: string, _name: string) => {},
    flushStore: async () => {},
  }
  webRequest = {
    onBeforeRequest: (_filter?: unknown, _listener?: unknown) => {},
    onBeforeSendHeaders: (_filter?: unknown, _listener?: unknown) => {},
    onHeadersReceived: (_filter?: unknown, _listener?: unknown) => {},
    onCompleted: (_filter?: unknown, _listener?: unknown) => {},
    onErrorOccurred: (_filter?: unknown, _listener?: unknown) => {},
  }
}

function ensureSessionSurface(raw: unknown): unknown {
  if (!raw || (typeof raw !== 'object' && typeof raw !== 'function')) return raw
  const target = raw as Record<string, unknown>
  try {
    if (typeof target.setPermissionRequestHandler !== 'function') {
      target.setPermissionRequestHandler = (_handler?: unknown): void => {}
    }
    if (typeof target.setPermissionCheckHandler !== 'function') {
      target.setPermissionCheckHandler = (_handler?: unknown): void => {}
    }
    if (typeof target.clearCache !== 'function') {
      target.clearCache = (): Promise<void> => Promise.resolve()
    }
    if (typeof target.clearStorageData !== 'function') {
      target.clearStorageData = (): Promise<void> => Promise.resolve()
    }
    if (typeof target.setProxy !== 'function') {
      target.setProxy = (): Promise<void> => Promise.resolve()
    }
    let webRequest = target.webRequest
    if (!webRequest || typeof webRequest !== 'object') {
      webRequest = {}
      target.webRequest = webRequest
    }
    const wr = webRequest as Record<string, unknown>
    for (const name of ['onBeforeRequest', 'onBeforeSendHeaders', 'onHeadersReceived']) {
      if (typeof wr[name] !== 'function') wr[name] = (): void => {}
    }
  } catch {
    // Non-extensible host objects keep their own surface.
  }
  return raw
}

const sessionStubs = new Map<string, SessionStub>()
let defaultSessionStub: SessionStub | null = null

export const session = {
  get defaultSession(): unknown {
    const bridge = getCdpBridge()
    if (bridge) return ensureSessionSurface(bridge.getDefaultSession())
    if (!defaultSessionStub) defaultSessionStub = new SessionStub('default')
    return ensureSessionSurface(defaultSessionStub)
  },
  fromPartition(partition: string): unknown {
    const bridge = getCdpBridge()
    if (bridge) return ensureSessionSurface(bridge.fromPartition(partition))
    const key = String(partition ?? '')
    let stub = sessionStubs.get(key)
    if (!stub) {
      stub = new SessionStub(key)
      sessionStubs.set(key, stub)
    }
    return ensureSessionSurface(stub)
  },
  fromPath(path: string): unknown {
    return session.fromPartition(`path:${path}`)
  },
}

function fallbackNativeImage(): Record<string, unknown> {
  const image: Record<string, unknown> = {
    isEmpty: () => true,
    getSize: () => ({ width: 0, height: 0 }),
    getAspectRatio: () => 1,
    toPNG: () => Buffer.alloc(0),
    toJPEG: (_quality?: number) => Buffer.alloc(0),
    toBitmap: () => Buffer.alloc(0),
    toDataURL: () => '',
    resize: () => image,
    crop: () => image,
    setTemplateImage: () => {},
    isTemplateImage: () => false,
    addRepresentation: () => {},
  }
  return image
}

export const nativeImage = {
  createFromBuffer(_buf: Buffer): unknown {
    const bridge = getCdpBridge()
    if (bridge) return bridge.nativeImage.createFromBuffer(_buf)
    return fallbackNativeImage()
  },
  createFromPath(_p: string): unknown {
    const bridge = getCdpBridge()
    if (bridge) return bridge.nativeImage.createFromPath(_p)
    return fallbackNativeImage()
  },
  createEmpty(): unknown {
    const bridge = getCdpBridge()
    if (bridge) return bridge.nativeImage.createEmpty()
    return fallbackNativeImage()
  },
  createFromDataURL(_dataUrl: string): unknown {
    return fallbackNativeImage()
  },
}

/* -------------------------------------------------------------------------- */
/* app / safeStorage / desktop mocks                                           */
/* -------------------------------------------------------------------------- */

class AppShim extends EventEmitter {
  get isPackaged(): boolean {
    return runtimeShimConfig.isPackaged
  }
  readonly dock = undefined
  readonly commandLine = {
    appendSwitch(_name: string, _value?: string): void {},
    appendArgument(_arg: string): void {},
    getSwitchValue(_name: string): string {
      return ''
    },
    hasSwitch(_name: string): boolean {
      return false
    },
  }
  private appName = 'Fatiao'

  getPath(name: string): string {
    const value = appPaths[name]
    if (typeof value !== 'string') throw new Error(`Failed to get '${name}' path`)
    return value
  }

  setPath(name: string, p: string): void {
    appPaths[name] = String(p)
  }

  getVersion(): string {
    return runtimeShimConfig.version
  }

  getName(): string {
    return this.appName
  }

  setName(name: string): void {
    this.appName = String(name ?? '')
  }

  isReady(): boolean {
    return true
  }

  whenReady(): Promise<void> {
    return Promise.resolve()
  }

  getAppPath(): string {
    return runtimeShimConfig.appPath
  }

  relaunch(_opts?: unknown): void {}

  requestSingleInstanceLock(): boolean {
    return true
  }

  releaseSingleInstanceLock(): void {}

  setAppUserModelId(_id: string): void {}
  disableHardwareAcceleration(): void {}
  enableSandbox(): void {}
  setAsDefaultProtocolClient(_protocol: string): boolean {
    return true
  }

  quit(): void {
    const event = { preventDefault(): void {} }
    this.emit('before-quit', event)
    this.emit('will-quit', event)
    this.emit('quit', event, 0)
  }

  exit(code = 0): void {
    const event = { preventDefault(): void {} }
    this.emit('will-quit', event)
    process.exit(code)
  }

  getGPUInfo(): Promise<Record<string, unknown>> {
    return Promise.resolve({})
  }

  getAppMetrics(): unknown[] {
    return []
  }

  getLocale(): string {
    return 'en-US'
  }

  getSystemLocale(): string {
    return 'en-US'
  }

  getLocaleCountryCode(): string {
    return 'US'
  }
}

export const app = new AppShim()

export const safeStorage = {
  isEncryptionAvailable(): boolean {
    return nodeIsEncryptionAvailable()
  },
  encryptString(plain: string): Buffer {
    return nodeEncryptString(plain)
  },
  decryptString(encrypted: Buffer): string {
    return nodeDecryptString(encrypted)
  },
  getSelectedStorageBackend(): string {
    return 'basic_text'
  },
}

class NativeThemeShim extends EventEmitter {
  private source: 'system' | 'light' | 'dark' = 'system'
  get shouldUseDarkColors(): boolean {
    return this.source === 'dark'
  }
  get shouldUseHighContrastColors(): boolean {
    return false
  }
  get shouldUseInvertedColorScheme(): boolean {
    return false
  }
  get inForcedColorsMode(): boolean {
    return false
  }
  get themeSource(): 'system' | 'light' | 'dark' {
    return this.source
  }
  set themeSource(value: 'system' | 'light' | 'dark') {
    this.source = value
    this.emit('updated')
  }
}

export const nativeTheme = new NativeThemeShim()

export const Menu = {
  setApplicationMenu(_menu?: unknown): void {},
  getApplicationMenu(): null {
    return null
  },
  buildFromTemplate(template: unknown[]): Record<string, unknown> {
    return {
      items: Array.isArray(template) ? template : [],
      popup(): void {},
      closePopup(): void {},
    }
  },
  sendActionToFirstResponder(_action: string): void {},
}

export class Tray extends EventEmitter {
  constructor(_image?: unknown) {
    super()
  }
  setToolTip(_tip: string): void {}
  setContextMenu(_menu?: unknown): void {}
  setTitle(_title: string): void {}
  setImage(_image?: unknown): void {}
  setPressedImage(_image?: unknown): void {}
  setIgnoreDoubleClickEvents(_ignore?: boolean): void {}
  setHighlightMode(_mode?: string): void {}
  displayBalloon(_opts?: unknown): void {}
  popUpContextMenu(_menu?: unknown): void {}
  closeContextMenu(): void {}
  destroy(): void {
    this.emit('destroyed')
  }
}

function virtualDisplay(): Record<string, unknown> {
  const bounds = { x: 0, y: 0, width: 1280, height: 800 }
  return {
    id: 1,
    bounds,
    workArea: { ...bounds },
    size: { width: 1280, height: 800 },
    workAreaSize: { width: 1280, height: 800 },
    scaleFactor: 1,
    rotation: 0,
    internal: true,
    label: 'Virtual Display',
    accelerometerSupport: 'unknown',
    colorSpace: 'default',
    colorDepth: 24,
    depth: 24,
    displayFrequency: 60,
    monochrome: false,
    touchSupport: 'unknown',
  }
}

export const screen = Object.assign(new EventEmitter(), {
  getPrimaryDisplay(): Record<string, unknown> {
    return virtualDisplay()
  },
  getAllDisplays(): Record<string, unknown>[] {
    return [virtualDisplay()]
  },
  getDisplayNearestPoint(_point?: unknown): Record<string, unknown> {
    return virtualDisplay()
  },
  getDisplayMatching(_rect?: unknown): Record<string, unknown> {
    return virtualDisplay()
  },
  getCursorScreenPoint(): { x: number; y: number } {
    return { x: 0, y: 0 }
  },
  screenToDipPoint(point: { x: number; y: number }): { x: number; y: number } {
    return { x: point.x, y: point.y }
  },
  dipToScreenPoint(point: { x: number; y: number }): { x: number; y: number } {
    return { x: point.x, y: point.y }
  },
})

let clipboardText = ''

export const clipboard = {
  readText(): string {
    return clipboardText
  },
  writeText(text: string): void {
    clipboardText = String(text ?? '')
  },
  readHTML(): string {
    return ''
  },
  writeHTML(_html: string): void {},
  readImage(): unknown {
    return nativeImage.createEmpty()
  },
  writeImage(_image: unknown): void {},
  readBuffer(_format: string): Buffer {
    return Buffer.alloc(0)
  },
  writeBuffer(_format: string, _buffer: Buffer): void {},
  availableFormats(): string[] {
    return []
  },
  clear(): void {
    clipboardText = ''
  },
  has(_format: string): boolean {
    return false
  },
}

export const powerMonitor = Object.assign(new EventEmitter(), {
  getSystemIdleState(_threshold?: number): string {
    return 'active'
  },
  getSystemIdleTime(): number {
    return 0
  },
  isOnBatteryPower(): boolean {
    return false
  },
})

let nextPowerSaveBlockerId = 1
const activePowerSaveBlockers = new Set<number>()
export const powerSaveBlocker = {
  start(_type: string): number {
    const id = nextPowerSaveBlockerId++
    activePowerSaveBlockers.add(id)
    return id
  },
  stop(id: number): void {
    activePowerSaveBlockers.delete(id)
  },
  isStarted(id: number): boolean {
    return activePowerSaveBlockers.has(id)
  },
}

export const desktopCapturer = {
  async getSources(_opts?: unknown): Promise<unknown[]> {
    return []
  },
}

export const systemPreferences = Object.assign(new EventEmitter(), {
  getMediaAccessStatus(_type: string): string {
    return 'not-determined'
  },
  async askForMediaAccess(_type: string): Promise<boolean> {
    return true
  },
  getUserDefault(_key: string, _type: string): null {
    return null
  },
  setUserDefault(_key: string, _type: string, _value: unknown): void {},
  isDarkMode(): boolean {
    return nativeTheme.shouldUseDarkColors
  },
  getAccentColor(): string {
    return '000000ff'
  },
  getColor(_key: string): string {
    return '#000000'
  },
  subscribeNotification(_callback: unknown): number {
    return 0
  },
  unsubscribeNotification(_id: number): void {},
})

export class Notification extends EventEmitter {
  static isSupported(): boolean {
    return false
  }
  constructor(_opts?: Record<string, unknown>) {
    super()
  }
  show(): void {
    this.emit('show')
  }
  close(): void {
    this.emit('close')
  }
}

const protocolHandlers = new Map<string, unknown>()
export const protocol = Object.assign(new EventEmitter(), {
  registerSchemesAsPrivileged(_schemes: unknown[]): void {},
  handle(scheme: string, handler: unknown): Promise<void> {
    protocolHandlers.set(scheme, handler)
    return Promise.resolve()
  },
  unhandle(scheme: string): Promise<void> {
    protocolHandlers.delete(scheme)
    return Promise.resolve()
  },
  isProtocolHandled(scheme: string): Promise<boolean> {
    return Promise.resolve(protocolHandlers.has(scheme))
  },
  registerFileProtocol(scheme: string, handler: unknown, callback?: () => void): void {
    protocolHandlers.set(scheme, handler)
    callback?.()
  },
  registerBufferProtocol(scheme: string, handler: unknown, callback?: () => void): void {
    protocolHandlers.set(scheme, handler)
    callback?.()
  },
  registerStringProtocol(scheme: string, handler: unknown, callback?: () => void): void {
    protocolHandlers.set(scheme, handler)
    callback?.()
  },
  registerHttpProtocol(scheme: string, handler: unknown, callback?: () => void): void {
    protocolHandlers.set(scheme, handler)
    callback?.()
  },
  interceptHttpProtocol(scheme: string, handler: unknown, callback?: () => void): void {
    protocolHandlers.set(scheme, handler)
    callback?.()
  },
  uninterceptProtocol(scheme: string, callback?: () => void): void {
    protocolHandlers.delete(scheme)
    callback?.()
  },
})

export const net = {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    return fetch(input, init)
  },
  isOnline(): boolean {
    return true
  },
  async resolveHost(host: string): Promise<{ endpoints: Array<{ address: string; family: string }> }> {
    return { endpoints: host ? [{ address: '127.0.0.1', family: 'IPv4' }] : [] }
  },
  request(_opts?: unknown): unknown {
    return new EventEmitter()
  },
}

/* -------------------------------------------------------------------------- */
/* Module singleton + global for dynamic require('electron')                   */
/* -------------------------------------------------------------------------- */

const electronShim = {
  app,
  ipcMain,
  BrowserWindow,
  dialog,
  shell,
  safeStorage,
  session,
  WebContentsView,
  nativeImage,
  nativeTheme,
  Menu,
  Tray,
  screen,
  clipboard,
  powerMonitor,
  powerSaveBlocker,
  desktopCapturer,
  systemPreferences,
  Notification,
  protocol,
  net,
  // Shim helpers are also on the singleton so dynamic require('electron')
  // consumers can reach the exact same runtime wiring.
  virtualMainWindow,
  setCdpBridge,
  getCdpBridge,
  invokeIpcChannel,
  setEventBroadcaster,
  setDialogRequestHandler,
  resolvePendingDialog,
  cancelPendingDialog,
  cancelAllPendingDialogs,
  setElectronRuntimeDataRoot,
  configureElectronRuntimeShim,
  registerDownload,
  lookupDownload,
  cleanupExpiredDownloads,
}

export default electronShim

declare global {
  // eslint-disable-next-line no-var
  var __fatiaoElectronShim: typeof electronShim | undefined
}

;(globalThis as { __fatiaoElectronShim?: typeof electronShim }).__fatiaoElectronShim = electronShim

// Re-export helper names that interact with the shim as named exports too.
export {
  electronShim as electronRuntime,
}
