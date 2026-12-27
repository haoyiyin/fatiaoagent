/**
 * cdpPage.ts — Electron-shaped Session/WebContents adapters over the pure-Node
 * ChromiumManager CDP transport.
 *
 * `CdpWebContents` lazily creates one page target per instance, forwards the
 * WebContents surface used by browserTabPool / browserViewHost / pdf generate /
 * rasterPdf / deckThumbRender / browserFetch, and keeps all CDP traffic on the
 * owning session's browser context partition.
 */
import { EventEmitter } from 'node:events'
import { pathToFileURL } from 'node:url'
import type { ChromiumManager, PageTargetInfo, WsLike } from './chromiumManager'
import { createFromBuffer, type VirtualNativeImage } from './virtualNativeImage'

const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36'

export type PermissionRequestHandler = (
  webContents: unknown,
  permission: string,
  callback: (granted: boolean) => void,
) => void

export type BeforeRequestHandler = (
  details: { url: string; resourceType: string; method: string; id?: string; webContents?: unknown },
  callback: (decision?: { cancel?: boolean; redirectURL?: string; requestHeaders?: Record<string, string> }) => void,
) => void

export type BeforeSendHeadersHandler = (
  details: Record<string, unknown>,
  callback: (response?: { cancel?: boolean; requestHeaders?: Record<string, string> }) => void,
) => void

type SessionPageHooks = {
  enableFetchInterceptor(): void
  applyUserAgent(): void
}

export class CdpSession extends EventEmitter {
  readonly partition: string
  readonly manager: ChromiumManager
  permissionHandler: PermissionRequestHandler | null = null
  beforeRequestHandler: BeforeRequestHandler | null = null
  beforeSendHeadersHandler: BeforeSendHeadersHandler | null = null

  private userAgent: string = DEFAULT_USER_AGENT
  private readonly pages = new Set<SessionPageHooks>()

  webRequest: {
    onBeforeRequest: (fn: BeforeRequestHandler | null) => void
    onBeforeSendHeaders: (fn: BeforeSendHeadersHandler | null) => void
  }

  constructor(manager: ChromiumManager, partition: string) {
    super()
    this.manager = manager
    this.partition = partition
    this.webRequest = {
      onBeforeRequest: (fn) => {
        this.beforeRequestHandler = typeof fn === 'function' ? fn : null
        if (this.beforeRequestHandler) {
          for (const page of this.pages) {
            try {
              page.enableFetchInterceptor()
            } catch {
              /* ignore per-page wiring errors */
            }
          }
        }
      },
      onBeforeSendHeaders: (fn) => {
        this.beforeSendHeadersHandler = typeof fn === 'function' ? fn : null
      },
    }
  }

  setPermissionRequestHandler(fn: PermissionRequestHandler | null): void {
    this.permissionHandler = typeof fn === 'function' ? fn : null
  }

  /** Use the Electron `webRequest.onHeadersReceived` style no-op only where callers expect it. */
  setPermissionCheckHandler(_fn?: unknown): void {
    /* permission check handler unused in headless CDP mode */
  }

  async clearStorageData(): Promise<void> {
    try {
      await this.manager.disposeBrowserContext(this.partition)
    } catch {
      /* ignore teardown errors */
    }
    try {
      await this.manager.getOrCreateBrowserContext(this.partition)
    } catch {
      /* lazy recreate: failure here must not crash purge */
    }
  }

  async clearCache(): Promise<void> {
    try {
      await this.manager.send('Network.clearBrowserCache', {})
    } catch {
      /* no target / connection down — Electron clearCache is best-effort too */
    }
  }

  getUserAgent(): string {
    return this.userAgent
  }

  setUserAgent(ua: string): void {
    this.userAgent = String(ua)
    for (const page of this.pages) {
      try {
        page.applyUserAgent()
      } catch {
        /* ignore */
      }
    }
  }

  _registerPage(page: SessionPageHooks): void {
    this.pages.add(page)
  }

  _unregisterPage(page: SessionPageHooks): void {
    this.pages.delete(page)
  }
}

export interface CdpWebContentsOptions {
  width?: number
  height?: number
  navigationTimeoutMs?: number
  session?: CdpSession
  partition?: string
  javascript?: boolean
  onActivity?: () => void
}

export interface CdpDebugger {
  attach(protocolVersion?: string): void
  detach(): void
  isAttached(): boolean
  sendCommand(method: string, params?: Record<string, unknown>): Promise<any>
  on(event: string, listener: (...args: any[]) => void): CdpDebugger
  once(event: string, listener: (...args: any[]) => void): CdpDebugger
  removeListener(event: string, listener: (...args: any[]) => void): CdpDebugger
  removeAllListeners?(event?: string): CdpDebugger
}

type NavigationWaiter = {
  url: string
  gen: number
  loaderId?: string
  frameId?: string
  resolve: () => void
  reject: (err: Error) => void
  timer: ReturnType<typeof setTimeout>
  settled: boolean
}

type HistoryEntry = { id: number; url: string; title?: string }

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])

const PAPER_SIZES_IN: Record<string, { width: number; height: number }> = {
  A3: { width: 297 / 25.4, height: 420 / 25.4 },
  A4: { width: 210 / 25.4, height: 297 / 25.4 },
  A5: { width: 148 / 25.4, height: 210 / 25.4 },
  LEGAL: { width: 8.5, height: 14 },
  LETTER: { width: 8.5, height: 11 },
  TABLOID: { width: 11, height: 17 },
}

function netErrorCode(errorText: string): number {
  const text = String(errorText ?? '')
  if (/ERR_ABORTED/.test(text)) return -3
  if (/ERR_BLOCKED_BY_CLIENT/.test(text)) return -20
  if (/ERR_TIMED_OUT/.test(text)) return -7
  if (/ERR_CONNECTION_REFUSED/.test(text)) return -102
  if (/ERR_CONNECTION_RESET/.test(text)) return -101
  if (/ERR_NAME_NOT_RESOLVED/.test(text)) return -105
  if (/ERR_INTERNET_DISCONNECTED/.test(text)) return -106
  if (/ERR_INVALID_URL/.test(text)) return -300
  return -2
}

function makeNavigationError(errorText: string, url: string): Error & { code?: number } {
  const code = netErrorCode(errorText)
  const clean = String(errorText || 'ERR_FAILED').replace(/^net::/, '')
  const err = new Error(`${clean} (${code}) loading '${url}'`) as Error & { code?: number }
  err.code = code
  return err
}

function headerLocation(headers: unknown): string | null {
  if (!headers) return null
  if (Array.isArray(headers)) {
    for (const h of headers) {
      if (!h || typeof h !== 'object') continue
      const name = String((h as any).name ?? '').toLowerCase()
      if (name === 'location') return String((h as any).value ?? '')
    }
    return null
  }
  if (typeof headers === 'string') {
    const m = /(?:^|\r?\n)\s*location\s*:\s*([^\r\n]+)/i.exec(headers)
    return m ? m[1].trim() : null
  }
  if (typeof headers === 'object') {
    for (const [name, value] of Object.entries(headers as Record<string, unknown>)) {
      if (name.toLowerCase() === 'location') {
        return Array.isArray(value) ? String(value[0] ?? '') : String(value ?? '')
      }
    }
  }
  return null
}

/**
 * Translate Electron `webContents.printToPDF` options into CDP `Page.printToPDF`
 * inch parameters. Accepts pageSize strings, inch objects, and micron objects
 * (values > 500 are treated as microns, matching Electron's Object size form).
 */
export function convertPrintToPDFOptions(
  options: Record<string, unknown> = {},
): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (typeof options.landscape === 'boolean') out.landscape = options.landscape
  if (typeof options.displayHeaderFooter === 'boolean') {
    out.displayHeaderFooter = options.displayHeaderFooter
  }
  if (typeof options.printBackground === 'boolean') out.printBackground = options.printBackground
  if (typeof options.scale === 'number' && Number.isFinite(options.scale)) out.scale = options.scale
  if (typeof options.preferCSSPageSize === 'boolean') {
    out.preferCSSPageSize = options.preferCSSPageSize
  }
  if (typeof options.pageRanges === 'string' && options.pageRanges) out.pageRanges = options.pageRanges
  if (typeof options.headerTemplate === 'string') out.headerTemplate = options.headerTemplate
  if (typeof options.footerTemplate === 'string') out.footerTemplate = options.footerTemplate
  if (typeof options.generateTaggedPDF === 'boolean') out.generateTaggedPDF = options.generateTaggedPDF
  if (typeof options.generateDocumentOutline === 'boolean') {
    out.generateDocumentOutline = options.generateDocumentOutline
  }

  let paperWidth: number | undefined
  let paperHeight: number | undefined
  const pageSize = options.pageSize
  if (typeof pageSize === 'string') {
    const named = PAPER_SIZES_IN[pageSize.toUpperCase()]
    if (named) {
      paperWidth = named.width
      paperHeight = named.height
    }
  } else if (pageSize && typeof pageSize === 'object') {
    const w = Number((pageSize as any).width)
    const h = Number((pageSize as any).height)
    if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) {
      const microns = Math.max(w, h) > 500
      paperWidth = microns ? w / 25400 : w
      paperHeight = microns ? h / 25400 : h
    }
  }
  if (paperWidth !== undefined && paperHeight !== undefined) {
    out.paperWidth = paperWidth
    out.paperHeight = paperHeight
  }

  const margins = options.margins
  if (margins && typeof margins === 'object') {
    const m = margins as Record<string, unknown>
    const sides: Array<[string, string]> = [
      ['top', 'marginTop'],
      ['bottom', 'marginBottom'],
      ['left', 'marginLeft'],
      ['right', 'marginRight'],
    ]
    for (const [src, dst] of sides) {
      const v = Number(m[src])
      if (Number.isFinite(v) && v >= 0) out[dst] = v
    }
  } else if (options.marginsType !== undefined) {
    const mt = Number(options.marginsType)
    if (mt === 1) {
      out.marginTop = 0
      out.marginBottom = 0
      out.marginLeft = 0
      out.marginRight = 0
    } else if (mt === 2) {
      const minimum = 0.4
      out.marginTop = minimum
      out.marginBottom = minimum
      out.marginLeft = minimum
      out.marginRight = minimum
    }
  }
  return out
}

export class CdpWebContents extends EventEmitter {
  readonly session: CdpSession
  readonly debugger: CdpDebugger
  private readonly manager: ChromiumManager
  private readonly navigationTimeoutMs: number

  private viewportWidth: number
  private viewportHeight: number
  private targetInfo: PageTargetInfo | null = null
  private targetPromise: Promise<PageTargetInfo> | null = null
  private unsubscribeEvents: (() => void) | null = null
  private fetchEnabledSessionId: string | null = null

  private destroyed = false
  private destroyPromise: Promise<void> | null = null
  private loading = false
  private currentUrl = ''
  private title = ''
  private windowOpenHandler: ((details: { url: string }) => { action: string }) | null = null
  private attached = false
  private readonly debugEvents = new EventEmitter()
  private navWaiter: NavigationWaiter | null = null
  private navGeneration = 0
  private mainFrameId: string | null = null
  private readonly docRequests = new Map<string, { frameId?: string; loaderId?: string }>()
  private readonly javascriptEnabled: boolean
  private readonly onActivity?: () => void
  private activeOperations = 0

  private historyEntries: HistoryEntry[] = []
  private historyIndex = -1
  private historySyncPromise: Promise<void> | null = null

  readonly navigationHistory: {
    canGoBack(): boolean
    canGoForward(): boolean
    goBack(): void
    goForward(): void
  }

  constructor(
    manager: ChromiumManager,
    sessionOrPartition?: CdpSession | string,
    options: CdpWebContentsOptions = {},
  ) {
    super()
    this.manager = manager
    let session: CdpSession
    if (sessionOrPartition instanceof CdpSession) {
      session = sessionOrPartition
    } else if (options.session instanceof CdpSession) {
      session = options.session
    } else {
      const partition =
        typeof sessionOrPartition === 'string'
          ? sessionOrPartition
          : options.partition ?? 'default'
      session = new CdpSession(manager, partition)
    }
    this.session = session
    this.session._registerPage(this)
    this.viewportWidth = Math.max(1, Math.round(options.width ?? 1280))
    this.viewportHeight = Math.max(1, Math.round(options.height ?? 800))
    this.navigationTimeoutMs = options.navigationTimeoutMs ?? 30_000
    this.javascriptEnabled = options.javascript !== false
    this.onActivity = options.onActivity

    this.navigationHistory = {
      canGoBack: () => this.historyIndex > 0,
      canGoForward: () =>
        this.historyIndex >= 0 && this.historyIndex < this.historyEntries.length - 1,
      goBack: () => {
        if (!this.navigationHistory.canGoBack()) return
        const entry = this.historyEntries[this.historyIndex - 1]
        if (entry) this.navigateToHistoryEntry(entry)
      },
      goForward: () => {
        if (!this.navigationHistory.canGoForward()) return
        const entry = this.historyEntries[this.historyIndex + 1]
        if (entry) this.navigateToHistoryEntry(entry)
      },
    }

    this.debugger = {
      attach: (_protocolVersion?: string): void => {
        if (this.destroyed) throw new TypeError('Object has been destroyed')
        this.attached = true
      },
      detach: (): void => {
        if (!this.attached) return
        this.attached = false
        this.debugEvents.emit('detach', {}, 'target closed')
      },
      isAttached: (): boolean => this.attached,
      sendCommand: async (
        method: string,
        params?: Record<string, unknown>,
      ): Promise<any> => {
        if (this.destroyed) throw new TypeError('Object has been destroyed')
        return await this.runActivity(async () => {
          const target = await this.ensureTarget()
          return await this.manager.send(method, params ?? {}, target.sessionId)
        })
      },
      on: (event: string, listener: (...args: any[]) => void): CdpDebugger => {
        this.debugEvents.on(event, listener)
        return this.debugger
      },
      once: (event: string, listener: (...args: any[]) => void): CdpDebugger => {
        this.debugEvents.once(event, listener)
        return this.debugger
      },
      removeListener: (event: string, listener: (...args: any[]) => void): CdpDebugger => {
        this.debugEvents.removeListener(event, listener)
        return this.debugger
      },
      removeAllListeners: (event?: string): CdpDebugger => {
        this.debugEvents.removeAllListeners(event)
        return this.debugger
      },
    }
  }

  // ── Target lifecycle ────────────────────────────────────────────────────

  hasActiveOperation(): boolean {
    return this.activeOperations > 0
  }

  private async runActivity<T>(fn: () => Promise<T>): Promise<T> {
    this.activeOperations++
    this.onActivity?.()
    try {
      return await fn()
    } finally {
      if (this.activeOperations > 0) this.activeOperations--
      if (!this.destroyed) this.onActivity?.()
    }
  }

  async ensureTarget(): Promise<PageTargetInfo> {
    if (this.destroyed) throw new TypeError('Object has been destroyed')
    if (this.targetInfo) return this.targetInfo
    if (!this.targetPromise) {
      const promise = this.initTarget()
      this.targetPromise = promise
      promise.catch(() => {
        if (this.targetPromise === promise) this.targetPromise = null
      })
    }
    return await this.targetPromise
  }

  private async initTarget(): Promise<PageTargetInfo> {
    const info = await this.manager.createPageTarget({
      partition: this.session.partition,
      width: this.viewportWidth,
      height: this.viewportHeight,
    })
    if (this.destroyed) {
      try {
        await this.manager.closePageTarget(info.targetId)
      } catch {
        /* ignore */
      }
      throw new TypeError('Object has been destroyed')
    }
    this.targetInfo = info
    this.mainFrameId = info.targetId
    this.unsubscribeEvents = this.manager.onEvent(info.sessionId, (method, params) => {
      this.handleCdpEvent(method, params)
    })
    if (this.session.beforeRequestHandler) {
      try {
        await this.manager.send(
          'Fetch.enable',
          { patterns: [{ urlPattern: '*' }] },
          info.sessionId,
        )
        this.fetchEnabledSessionId = info.sessionId
      } catch {
        /* fetch interception is best-effort; loading must still work */
      }
    }
    try {
      await this.manager.send(
        'Emulation.setUserAgentOverride',
        { userAgent: this.session.getUserAgent() },
        info.sessionId,
      )
    } catch {
      /* older/fake CDP transports may not implement UA override */
    }
    if (!this.javascriptEnabled) {
      try {
        await this.manager.send(
          'Emulation.setScriptExecutionDisabled',
          { value: true },
          info.sessionId,
        )
      } catch {
        /* best-effort Electron webPreferences.javascript:false parity */
      }
    }
    return info
  }

  enableFetchInterceptor(): void {
    if (this.destroyed) return
    if (!this.session.beforeRequestHandler) return
    void (async () => {
      try {
        const target = await this.ensureTarget()
        if (this.fetchEnabledSessionId === target.sessionId) return
        await this.manager.send(
          'Fetch.enable',
          { patterns: [{ urlPattern: '*' }] },
          target.sessionId,
        )
        this.fetchEnabledSessionId = target.sessionId
      } catch {
        /* ignore */
      }
    })()
  }

  applyUserAgent(): void {
    if (this.destroyed || !this.targetInfo) return
    const sessionId = this.targetInfo.sessionId
    void this.manager
      .send(
        'Emulation.setUserAgentOverride',
        { userAgent: this.session.getUserAgent() },
        sessionId,
      )
      .catch(() => undefined)
  }

  setViewportSize(width: number, height: number): Promise<void> {
    const w = Math.max(1, Math.round(Number(width) || 0))
    const h = Math.max(1, Math.round(Number(height) || 0))
    this.viewportWidth = w
    this.viewportHeight = h
    if (this.destroyed || !this.targetInfo) return Promise.resolve()
    return this.manager
      .send(
        'Emulation.setDeviceMetricsOverride',
        { width: w, height: h, deviceScaleFactor: 1, mobile: false },
        this.targetInfo.sessionId,
      )
      .then(() => undefined)
      .catch(() => undefined)
  }

  // ── Navigation ──────────────────────────────────────────────────────────

  private createNavWaiter(url: string, gen: number): { promise: Promise<void>; waiter: NavigationWaiter } {
    let waiter!: NavigationWaiter
    const promise = new Promise<void>((resolveNav, rejectNav) => {
      const timer = setTimeout(() => {
        if (this.navWaiter !== waiter) return
        this.navWaiter = null
        if (!waiter.settled) {
          waiter.settled = true
          const err = makeNavigationError('net::ERR_TIMED_OUT', url)
          this.failLoad(url, 'net::ERR_TIMED_OUT', true, err)
          rejectNav(err)
        }
      }, this.navigationTimeoutMs)
      timer.unref?.()
      waiter = {
        url,
        gen,
        resolve: () => {
          if (waiter.settled) return
          waiter.settled = true
          clearTimeout(timer)
          resolveNav()
        },
        reject: (err: Error) => {
          if (waiter.settled) return
          waiter.settled = true
          clearTimeout(timer)
          rejectNav(err)
        },
        timer,
        settled: false,
      }
    })
    return { promise, waiter }
  }

  private clearNavWaiterForNewNavigation(): void {
    const prev = this.navWaiter
    if (!prev) return
    this.navWaiter = null
    if (!prev.settled) {
      prev.settled = true
      clearTimeout(prev.timer)
      prev.reject(makeNavigationError('net::ERR_ABORTED', prev.url))
    }
  }

  async loadURL(url: string): Promise<void> {
    const gen = ++this.navGeneration
    this.clearNavWaiterForNewNavigation()
    await this.runActivity(async () => {
      const target = await this.ensureTarget()
      if (this.destroyed) throw new TypeError('Object has been destroyed')
      if (gen !== this.navGeneration) {
        throw makeNavigationError('net::ERR_ABORTED', url)
      }
      const { promise, waiter } = this.createNavWaiter(url, gen)
      this.navWaiter = waiter
      // Mark handled up front so a synchronous navigation failure never surfaces as unhandled.
      void promise.catch(() => undefined)
      this.loading = true
      this.emit('did-start-loading')
      try {
        const res = await this.manager.send('Page.navigate', { url }, target.sessionId)
        if (res?.frameId) {
          this.mainFrameId = String(res.frameId)
          waiter.frameId = String(res.frameId)
        }
        if (res?.loaderId) waiter.loaderId = String(res.loaderId)
        if (gen !== this.navGeneration) {
          throw makeNavigationError('net::ERR_ABORTED', url)
        }
        if (res?.errorText) {
          this.failLoad(url, String(res.errorText), true)
        }
        await promise
        if (!this.currentUrl && !this.destroyed) this.currentUrl = url
        await this.syncNavigationHistory()
        if (!this.title) await this.fetchTitleFallback()
      } catch (err) {
        if (this.navWaiter === waiter) this.navWaiter = null
        throw err
      }
    })
  }

  async loadFile(filePath: string): Promise<void> {
    return await this.loadURL(pathToFileURL(filePath).href)
  }

  async reload(): Promise<void> {
    const navUrl = this.currentUrl || 'about:blank'
    const gen = ++this.navGeneration
    this.clearNavWaiterForNewNavigation()
    await this.runActivity(async () => {
      const target = await this.ensureTarget()
      if (this.destroyed) throw new TypeError('Object has been destroyed')
      if (gen !== this.navGeneration) {
        throw makeNavigationError('net::ERR_ABORTED', navUrl)
      }
      const { promise, waiter } = this.createNavWaiter(navUrl, gen)
      this.navWaiter = waiter
      void promise.catch(() => undefined)
      this.loading = true
      this.emit('did-start-loading')
      try {
        const res = await this.manager.send('Page.reload', { ignoreCache: true }, target.sessionId)
        if (gen !== this.navGeneration) {
          throw makeNavigationError('net::ERR_ABORTED', navUrl)
        }
        if (res?.errorText) {
          this.failLoad(navUrl, String(res.errorText), true)
        }
        await promise
        await this.syncNavigationHistory()
        if (!this.title) await this.fetchTitleFallback()
      } catch (err) {
        if (this.navWaiter === waiter) this.navWaiter = null
        throw err
      }
    })
  }

  stop(): void {
    if (this.destroyed) return
    const target = this.targetInfo
    if (target) {
      void this.manager.send('Page.stopLoading', {}, target.sessionId).catch(() => undefined)
    }
    const waiter = this.navWaiter
    if (waiter) {
      this.navWaiter = null
      if (!waiter.settled) {
        waiter.settled = true
        clearTimeout(waiter.timer)
        waiter.reject(makeNavigationError('net::ERR_ABORTED', waiter.url))
      }
    }
    if (this.loading) {
      this.loading = false
      this.emit('did-stop-loading')
    }
  }

  private failLoad(
    url: string,
    errorText: string,
    isMainFrame = true,
    prebuiltError?: Error & { code?: number },
  ): void {
    const err = prebuiltError ?? makeNavigationError(errorText, url)
    const wasLoading = this.loading
    this.loading = false
    const event = { preventDefault(): void {}, defaultPrevented: false }
    if (isMainFrame) {
      this.emit('did-fail-load', event, err.code ?? -2, errorText, url, isMainFrame)
    }
    if (wasLoading) this.emit('did-stop-loading')
    const waiter = this.navWaiter
    if (waiter && !waiter.settled) {
      this.navWaiter = null
      waiter.reject(err)
    }
  }

  private completeNavigation(): void {
    const wasLoading = this.loading
    this.loading = false
    if (!this.destroyed) this.emit('did-finish-load')
    if (wasLoading && !this.destroyed) this.emit('did-stop-loading')
    const waiter = this.navWaiter
    if (waiter && !waiter.settled) {
      this.navWaiter = null
      waiter.resolve()
    }
    void this.syncNavigationHistory()
  }

  private handleCdpEvent(method: string, params: any): void {
    if (this.destroyed) return
    if (this.attached) {
      try {
        this.debugEvents.emit('message', {}, method, params, this.targetInfo?.sessionId)
      } catch {
        /* listener errors never break event handling */
      }
    }
    switch (method) {
      case 'Network.requestWillBeSent': {
        if (!params?.type || params.type === 'Document') {
          const requestId = params?.requestId != null ? String(params.requestId) : ''
          if (requestId) {
            if (this.docRequests.size >= 64) {
              const oldest = this.docRequests.keys().next().value
              if (oldest !== undefined) this.docRequests.delete(oldest)
            }
            const info: { frameId?: string; loaderId?: string } = {}
            if (params?.frameId != null) info.frameId = String(params.frameId)
            if (params?.loaderId != null) info.loaderId = String(params.loaderId)
            this.docRequests.set(requestId, info)
          }
        }
        return
      }
      case 'Page.frameNavigated': {
        const frame = params?.frame
        if (frame && !frame.parentId) {
          if (frame.id) this.mainFrameId = String(frame.id)
          if (frame.loaderId && this.navWaiter && !this.navWaiter.loaderId) {
            this.navWaiter.loaderId = String(frame.loaderId)
          }
          const url = String(frame.url ?? '')
          this.currentUrl = url
          const event = { preventDefault(): void {}, defaultPrevented: false, url }
          this.emit('did-navigate', event, url)
          void this.syncNavigationHistory()
        }
        return
      }
      case 'Page.navigatedWithinDocument': {
        const url = String(params?.url ?? '')
        if (url) {
          this.currentUrl = url
          const event = { preventDefault(): void {}, defaultPrevented: false, url }
          this.emit('did-navigate-in-page', event, url, true)
        }
        return
      }
      case 'Page.frameStartedLoading': {
        if (!this.loading) {
          this.loading = true
          this.emit('did-start-loading')
        }
        return
      }
      case 'Page.frameStoppedLoading': {
        if (this.loading) {
          this.loading = false
          this.emit('did-stop-loading')
        }
        return
      }
      case 'Page.loadEventFired': {
        this.completeNavigation()
        return
      }
      case 'Network.loadingFailed': {
        const type = params?.type
        if (type && type !== 'Document') return
        const requestId = params?.requestId != null ? String(params.requestId) : ''
        const reqInfo = requestId ? this.docRequests.get(requestId) : undefined
        if (requestId) this.docRequests.delete(requestId)
        if (reqInfo?.frameId && this.mainFrameId && reqInfo.frameId !== this.mainFrameId) {
          return
        }
        const failedLoaderId = params?.loaderId
          ? String(params.loaderId)
          : reqInfo?.loaderId
        if (
          this.navWaiter?.loaderId &&
          failedLoaderId &&
          failedLoaderId !== this.navWaiter.loaderId
        ) {
          return
        }
        const errorText = String(params?.errorText ?? 'net::ERR_FAILED')
        if (
          params?.canceled === true &&
          /ERR_ABORTED/i.test(errorText) &&
          this.navWaiter &&
          !this.navWaiter.loaderId
        ) {
          return
        }
        const url = this.navWaiter?.url || this.currentUrl
        this.failLoad(url, errorText, true)
        return
      }
      case 'Page.javascriptDialogOpening': {
        void this.manager
          .send('Page.handleJavaScriptDialog', { accept: false }, this.targetInfo?.sessionId)
          .catch(() => undefined)
        return
      }
      case 'Inspector.targetCrashed': {
        const event = { preventDefault(): void {} }
        this.emit('render-process-gone', event, { reason: 'crashed', exitCode: 1 })
        return
      }
      case 'Fetch.requestPaused': {
        this.handleFetchRequestPaused(params ?? {})
        return
      }
      default:
        return
    }
  }

  private handleFetchRequestPaused(params: any): void {
    const requestId = String(params.requestId ?? '')
    if (!requestId) return
    const request = params.request ?? {}
    const url = String(request.url ?? '')
    const method = String(request.method ?? 'GET')
    const resourceType = String(params.resourceType ?? '')
    const sessionId = this.targetInfo?.sessionId
    const sendFetch = (m: string, p: Record<string, unknown>): void => {
      if (!sessionId) return
      void this.manager.send(m, p, sessionId).catch(() => undefined)
    }

    const status = Number(params.responseStatusCode)
    const location = REDIRECT_STATUSES.has(status) ? headerLocation(params.responseHeaders) : null
    if (location) {
      let prevented = false
      const event = {
        url: location,
        isMainFrame: true,
        defaultPrevented: false,
        preventDefault(): void {
          prevented = true
          event.defaultPrevented = true
        },
      }
      this.emit('will-redirect', event, location, false, true, 0, 0)
      if (prevented) {
        sendFetch('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' })
        return
      }
    }

    const handler = this.session.beforeRequestHandler
    if (!handler) {
      sendFetch('Fetch.continueRequest', { requestId })
      return
    }
    let settled = false
    const reply = (decision?: { cancel?: boolean; redirectURL?: string; requestHeaders?: Record<string, string> }): void => {
      if (settled) return
      settled = true
      if (decision?.cancel) {
        sendFetch('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' })
        return
      }
      if (decision?.redirectURL) {
        sendFetch('Fetch.continueRequest', { requestId, url: decision.redirectURL })
        return
      }
      sendFetch('Fetch.continueRequest', { requestId })
    }
    try {
      handler({ url, resourceType, method }, reply)
    } catch {
      reply({ cancel: true })
    }
  }

  private async fetchTitleFallback(): Promise<void> {
    const target = this.targetInfo
    if (!target || this.destroyed) return
    try {
      const res = await this.manager.send(
        'Runtime.evaluate',
        { expression: 'document.title', awaitPromise: true, returnByValue: true },
        target.sessionId,
      )
      if (res?.exceptionDetails) return
      const title = res?.result?.value
      if (typeof title === 'string' && title && title !== this.title) {
        this.title = title
        this.emit('page-title-updated', { preventDefault(): void {} }, this.title)
      }
    } catch {
      /* title is metadata only */
    }
  }

  private navigateToHistoryEntry(entry: HistoryEntry): void {
    if (this.destroyed || !this.targetInfo) return
    const target = this.targetInfo
    void this.manager
      .send('Page.navigateToHistoryEntry', { entryId: entry.id }, target.sessionId)
      .catch(() => undefined)
  }

  private syncNavigationHistory(): Promise<void> {
    if (this.destroyed) return Promise.resolve()
    if (this.historySyncPromise) return this.historySyncPromise
    const target = this.targetInfo
    if (!target) return Promise.resolve()
    const run = (async () => {
      try {
        const res = await this.manager.send('Page.getNavigationHistory', {}, target.sessionId)
        if (res && Array.isArray(res.entries)) {
          this.historyEntries = res.entries.map((e: any) => ({
            id: Number(e.id),
            url: String(e.url ?? ''),
            title: e.title !== undefined ? String(e.title) : undefined,
          }))
          const idx = Number(res.currentIndex)
          this.historyIndex = Number.isFinite(idx) ? idx : this.historyEntries.length - 1
          const current = this.historyEntries[this.historyIndex]
          if (current?.title !== undefined && current.title !== this.title) {
            this.title = current.title
            this.emit('page-title-updated', { preventDefault(): void {} }, this.title)
          }
          if (current?.url) this.currentUrl = current.url
        }
      } catch {
        /* history is advisory; a failed query must not fail navigation */
      }
    })()
    const tracked = run.finally(() => {
      if (this.historySyncPromise === tracked) this.historySyncPromise = null
    })
    this.historySyncPromise = tracked
    return tracked
  }

  // ── Electron WebContents surface ────────────────────────────────────────

  isDestroyed(): boolean {
    return this.destroyed
  }

  getURL(): string {
    if (this.destroyed) throw new TypeError('Object has been destroyed')
    return this.currentUrl
  }

  getTitle(): string {
    if (this.destroyed) throw new TypeError('Object has been destroyed')
    return this.title
  }

  isLoading(): boolean {
    return this.loading
  }

  getUserAgent(): string {
    return this.session.getUserAgent()
  }

  setUserAgent(ua: string): void {
    this.session.setUserAgent(ua)
  }

  setWindowOpenHandler(fn: ((details: { url: string }) => { action: string }) | null): void {
    this.windowOpenHandler = typeof fn === 'function' ? fn : null
  }

  setBackgroundThrottling(_value: boolean): void {
    /* headless Chromium is launched with background throttling disabled */
  }

  async executeJavaScript(code: string, _userGesture?: boolean): Promise<any> {
    if (this.destroyed) throw new TypeError('Object has been destroyed')
    return await this.runActivity(async () => {
      const target = await this.ensureTarget()
      const res = await this.manager.send(
        'Runtime.evaluate',
        { expression: code, awaitPromise: true, returnByValue: true },
        target.sessionId,
      )
      if (res?.exceptionDetails) {
        const msg =
          res.exceptionDetails?.exception?.description ??
          res.exceptionDetails?.text ??
          JSON.stringify(res.exceptionDetails)
        throw new Error(`Runtime.evaluate failed: ${msg}`)
      }
      return res?.result?.value
    })
  }

  async printToPDF(options: Record<string, unknown> = {}): Promise<Buffer> {
    if (this.destroyed) throw new TypeError('Object has been destroyed')
    return await this.runActivity(async () => {
      const target = await this.ensureTarget()
      const params = convertPrintToPDFOptions(options)
      const res = await this.manager.send('Page.printToPDF', params, target.sessionId)
      const data = typeof res?.data === 'string' ? res.data : ''
      return Buffer.from(data, 'base64')
    })
  }

  async capturePage(rect?: {
    x: number
    y: number
    width: number
    height: number
  }): Promise<VirtualNativeImage> {
    if (this.destroyed) throw new TypeError('Object has been destroyed')
    return await this.runActivity(async () => {
      const target = await this.ensureTarget()
      const params: Record<string, unknown> = { format: 'png' }
      if (rect) {
        params.clip = {
          x: rect.x,
          y: rect.y,
          width: rect.width,
          height: rect.height,
          scale: 1,
        }
      }
      const res = await this.manager.send('Page.captureScreenshot', params, target.sessionId)
      const data = typeof res?.data === 'string' ? res.data : ''
      return createFromBuffer(Buffer.from(data, 'base64'))
    })
  }

  close(): Promise<void> {
    return this.destroy()
  }

  destroy(): Promise<void> {
    if (this.destroyPromise) return this.destroyPromise
    this.destroyed = true
    const waiter = this.navWaiter
    this.navWaiter = null
    if (waiter && !waiter.settled) {
      waiter.settled = true
      clearTimeout(waiter.timer)
      waiter.reject(makeNavigationError('net::ERR_ABORTED', waiter.url))
    }
    this.loading = false
    this.session._unregisterPage(this)
    try {
      this.unsubscribeEvents?.()
    } catch {
      /* ignore */
    }
    this.unsubscribeEvents = null
    if (this.attached) {
      this.attached = false
      this.debugEvents.emit('detach', {}, 'target closed')
    }
    this.emit('destroyed')
    const target = this.targetInfo
    this.targetInfo = null
    const pending = this.targetPromise
    this.targetPromise = null
    this.destroyPromise = (async () => {
      if (target) {
        try {
          await this.manager.closePageTarget(target.targetId)
        } catch {
          /* already gone */
        }
      } else if (pending) {
        try {
          const info = await pending
          await this.manager.closePageTarget(info.targetId)
        } catch {
          /* launch failed / already gone */
        }
      }
    })()
    return this.destroyPromise
  }
}

/** Minimal helper for callers that only need a WebSocket-shaped object. */
export type CdpWs = WsLike
