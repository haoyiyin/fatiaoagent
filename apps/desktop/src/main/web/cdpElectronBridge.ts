/**
 * cdpElectronBridge.ts — headless Electron surface implemented on CdpWebContents.
 *
 * Provides the frozen runtime contract consumed by the pure-Node Linux WebUI shell:
 * offscreen BrowserWindow-like pages, WebContentsView tabs, per-partition Session
 * shims, VirtualNativeImage, Chromium status and shutdown. No Electron/Xvfb imports.
 */
import { EventEmitter } from 'node:events'
import {
  ChromiumManager,
  type ChromiumManagerOptions,
  type ChromiumStatus,
} from './chromiumManager'
import { CdpSession, CdpWebContents } from './cdpPage'
import {
  createEmpty,
  createFromBuffer,
  createFromPath,
  type VirtualNativeImage,
} from './virtualNativeImage'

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

export interface CreateCdpElectronBridgeOptions extends ChromiumManagerOptions {
  /** Optional pre-built manager (mainly for tests / host reuse). */
  manager?: ChromiumManager
}

type Rect = { x: number; y: number; width: number; height: number }
type WebPreferences = {
  partition?: string
  [key: string]: unknown
}
type WindowOptions = {
  width?: number
  height?: number
  webPreferences?: WebPreferences
  session?: unknown
  idleDestroyMs?: number
  [key: string]: unknown
}

function optionDimension(value: unknown, fallback: number): number {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.round(n) : fallback
}

function partitionFromOptions(options: WindowOptions): string | undefined {
  const wp = options.webPreferences
  if (wp && typeof wp.partition === 'string' && wp.partition) return wp.partition
  if (typeof (options as any).partition === 'string' && (options as any).partition) {
    return (options as any).partition
  }
  return undefined
}

export class CdpBrowserWindow extends EventEmitter {
  readonly webContents: CdpWebContents
  readonly contentView: {
    addChildView: (view: unknown) => void
    removeChildView: (view: unknown) => void
  }
  private readonly children: unknown[] = []
  private bounds: Rect
  private destroyed = false
  private visible = false
  private minimized = false
  private maximized = false
  private fullScreen = false
  private readonly idleDestroyMs: number
  private idleTimer: ReturnType<typeof setTimeout> | null = null

  constructor(
    manager: ChromiumManager,
    session: CdpSession,
    options: WindowOptions = {},
  ) {
    super()
    const width = optionDimension(options.width, 800)
    const height = optionDimension(options.height, 600)
    this.bounds = { x: 0, y: 0, width, height }
    const rawIdle = options.idleDestroyMs
    this.idleDestroyMs =
      typeof rawIdle === 'number' && Number.isFinite(rawIdle)
        ? rawIdle
        : Number(process.env.FATIAO_CHROMIUM_IDLE_MS) || 300_000
    const webPreferences =
      (options.webPreferences as Record<string, unknown> | undefined) ?? undefined
    this.webContents = new CdpWebContents(manager, session, {
      width,
      height,
      javascript: webPreferences?.javascript !== false,
      onActivity: () => this.touchActivity(),
    })
    this.webContents.on('destroyed', () => {
      this.clearIdleTimer()
      if (!this.destroyed) {
        this.destroyed = true
        this.visible = false
        this.emit('closed')
      }
    })
    this.touchActivity()
    this.contentView = {
      addChildView: (view: unknown) => {
        if (!this.children.includes(view)) this.children.push(view)
      },
      removeChildView: (view: unknown) => {
        const idx = this.children.indexOf(view)
        if (idx >= 0) this.children.splice(idx, 1)
      },
    }
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
  }

  private touchActivity(): void {
    if (this.destroyed) return
    this.clearIdleTimer()
    if (!(this.idleDestroyMs > 0)) return
    const delay = Math.max(100, Math.floor(this.idleDestroyMs / 2))
    const timer = setTimeout(() => {
      if (this.idleTimer === timer) this.idleTimer = null
      if (this.destroyed) return
      if (this.webContents.isLoading() || this.webContents.hasActiveOperation()) {
        this.touchActivity()
        return
      }
      void this.destroy()
    }, delay)
    timer.unref?.()
    this.idleTimer = timer
  }

  async loadURL(url: string): Promise<void> {
    this.touchActivity()
    try {
      return await this.webContents.loadURL(url)
    } finally {
      this.touchActivity()
    }
  }

  async loadFile(filePath: string): Promise<void> {
    this.touchActivity()
    try {
      return await this.webContents.loadFile(filePath)
    } finally {
      this.touchActivity()
    }
  }

  setContentSize(width: number, height: number): void {
    const w = Math.max(1, Math.round(Number(width) || 0))
    const h = Math.max(1, Math.round(Number(height) || 0))
    this.bounds = { ...this.bounds, width: w, height: h }
    void this.webContents.setViewportSize(w, h)
  }

  setBounds(rect: Partial<Rect>): void {
    const width = Number.isFinite(Number(rect.width))
      ? Math.max(1, Math.round(Number(rect.width)))
      : this.bounds.width
    const height = Number.isFinite(Number(rect.height))
      ? Math.max(1, Math.round(Number(rect.height)))
      : this.bounds.height
    this.bounds = {
      x: Number.isFinite(Number(rect.x)) ? Math.round(Number(rect.x)) : this.bounds.x,
      y: Number.isFinite(Number(rect.y)) ? Math.round(Number(rect.y)) : this.bounds.y,
      width,
      height,
    }
    if (this.bounds.width > 0 && this.bounds.height > 0) {
      void this.webContents.setViewportSize(this.bounds.width, this.bounds.height)
    }
  }

  getBounds(): Rect {
    return { ...this.bounds }
  }

  getNormalBounds(): Rect {
    return { ...this.bounds }
  }

  getContentBounds(): Rect {
    return { ...this.bounds }
  }

  getContentSize(): [number, number] {
    return [this.bounds.width, this.bounds.height]
  }

  show(): void {
    if (this.destroyed) return
    this.visible = true
    this.emit('show')
  }

  showInactive(): void {
    if (this.destroyed) return
    this.visible = true
    this.emit('show')
  }

  hide(): void {
    if (this.destroyed) return
    this.visible = false
    this.emit('hide')
  }

  focus(): void {
    if (this.destroyed) return
    this.emit('focus')
  }

  blur(): void {
    if (this.destroyed) return
    this.emit('blur')
  }

  isVisible(): boolean {
    return this.visible && !this.destroyed
  }

  isMinimized(): boolean {
    return this.minimized
  }

  isMaximized(): boolean {
    return this.maximized
  }

  isFullScreen(): boolean {
    return this.fullScreen
  }

  setIgnoreMouseEvents(_ignore: boolean, _options?: Record<string, unknown>): void {
    /* no native window to configure */
  }

  restore(): void {
    this.minimized = false
  }

  maximize(): void {
    this.maximized = true
  }

  unmaximize(): void {
    this.maximized = false
  }

  setFullScreen(flag: boolean): void {
    this.fullScreen = Boolean(flag)
  }

  isDestroyed(): boolean {
    return this.destroyed
  }

  close(): Promise<void> {
    if (this.destroyed) return Promise.resolve()
    this.emit('close')
    return this.destroy()
  }

  destroy(): Promise<void> {
    if (this.destroyed) return Promise.resolve()
    this.clearIdleTimer()
    this.destroyed = true
    this.visible = false
    this.children.length = 0
    const done = this.webContents.destroy()
    this.emit('closed')
    return done
  }
}

export class CdpWebContentsView {
  readonly webContents: CdpWebContents
  private bounds: Rect = { x: 0, y: 0, width: 0, height: 0 }
  private destroyed = false

  constructor(
    manager: ChromiumManager,
    session: CdpSession,
    options: WebPreferences | Record<string, unknown> = {},
  ) {
    const opts = options as WebPreferences
    this.webContents = new CdpWebContents(manager, session, {
      width: optionDimension((opts as any).width, 1280),
      height: optionDimension((opts as any).height, 800),
    })
  }

  setBounds(rect: Partial<Rect>): void {
    const width = Number.isFinite(Number(rect.width))
      ? Math.max(0, Math.round(Number(rect.width)))
      : this.bounds.width
    const height = Number.isFinite(Number(rect.height))
      ? Math.max(0, Math.round(Number(rect.height)))
      : this.bounds.height
    this.bounds = {
      x: Number.isFinite(Number(rect.x)) ? Math.round(Number(rect.x)) : this.bounds.x,
      y: Number.isFinite(Number(rect.y)) ? Math.round(Number(rect.y)) : this.bounds.y,
      width,
      height,
    }
    if (width > 0 && height > 0) {
      void this.webContents.setViewportSize(width, height)
    }
  }

  getBounds(): Rect {
    return { ...this.bounds }
  }

  destroy(): Promise<void> {
    if (this.destroyed) return Promise.resolve()
    this.destroyed = true
    return this.webContents.destroy()
  }
}

export function createCdpElectronBridge(
  opts: CreateCdpElectronBridgeOptions = {},
): CdpBridgeRuntime {
  const manager = opts.manager ?? new ChromiumManager(opts)
  const sessions = new Map<string, CdpSession>()

  const getSession = (partition: string): CdpSession => {
    const key = String(partition || 'default')
    let session = sessions.get(key)
    if (!session) {
      session = new CdpSession(manager, key)
      sessions.set(key, session)
    }
    return session
  }

  const sessionForOptions = (options: WindowOptions): CdpSession => {
    const partition = partitionFromOptions(options)
    if (partition) return getSession(partition)
    if (options.session instanceof CdpSession) return options.session
    return getSession('default')
  }

  const defaultIdleDestroyMs =
    typeof opts.idleMs === 'number' && Number.isFinite(opts.idleMs)
      ? opts.idleMs
      : Number(process.env.FATIAO_CHROMIUM_IDLE_MS) || 300_000

  const createOffscreenBrowserWindow = (options: Record<string, unknown> = {}): CdpBrowserWindow => {
    const o = options as WindowOptions
    const windowOptions: WindowOptions = {
      ...o,
      idleDestroyMs: o.idleDestroyMs ?? defaultIdleDestroyMs,
    }
    return new CdpBrowserWindow(manager, sessionForOptions(o), windowOptions)
  }

  const createWebContentsView = (options: Record<string, unknown> = {}): CdpWebContentsView => {
    const o = options as WindowOptions
    return new CdpWebContentsView(manager, sessionForOptions(o), o)
  }

  const runtime: CdpBridgeRuntime = {
    createOffscreenBrowserWindow,
    createWebContentsView,
    fromPartition: (partition: string) => getSession(partition),
    getDefaultSession: () => getSession('default'),
    nativeImage: {
      createFromBuffer: (buf: Buffer) => createFromBuffer(buf),
      createFromPath: (p: string) => createFromPath(p),
      createEmpty: () => createEmpty(),
    },
    getChromiumStatus: (): ChromiumStatus => manager.getStatus(),
    shutdown: async () => {
      await manager.shutdown()
    },
  }
  return Object.freeze(runtime)
}
