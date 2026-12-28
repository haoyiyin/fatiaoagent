/**
 * chromiumManager.ts — pure-Node lazy headless Chromium supervisor + CDP multiplexer.
 *
 * One browser-level CDP WebSocket is shared across all page targets; each target gets
 * its own flattened CDP session id and events are routed by `sessionId`. Chromium is
 * spawned lazily on the first request and reaped after `idleMs` with zero active
 * targets, so pure-Node Linux WebUI mode has no X11/Electron dependency.
 */
import { spawn as nodeSpawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createRequire } from 'node:module'

const requireCjs = createRequire(import.meta.url)

export interface WsLike {
  readyState?: number
  send(data: string, cb?: (err?: Error) => void): void
  close(): void
  terminate?: () => void
  on(event: string, listener: (...args: any[]) => void): unknown
  once?(event: string, listener: (...args: any[]) => void): unknown
  removeListener?(event: string, listener: (...args: any[]) => void): unknown
  off?(event: string, listener: (...args: any[]) => void): unknown
}

export interface ChildProcessLike {
  pid?: number
  exitCode?: number | null
  signalCode?: string | null
  killed?: boolean
  stdout?: any
  stderr?: any
  kill?(signal?: string): boolean
  on(event: string, listener: (...args: any[]) => void): unknown
  once?(event: string, listener: (...args: any[]) => void): unknown
  removeListener?(event: string, listener: (...args: any[]) => void): unknown
  off?(event: string, listener: (...args: any[]) => void): unknown
}

export type SpawnFn = (command: string, args: string[], options: Record<string, unknown>) => ChildProcessLike
export type WsFactory = (url: string) => WsLike

export interface ChromiumManagerOptions {
  binaryPath?: string
  idleMs?: number
  userDataDir?: string
  spawnFn?: SpawnFn
  wsFactory?: WsFactory
  startupTimeoutMs?: number
  requestTimeoutMs?: number
}

export interface ChromiumStatus {
  available: boolean
  running: boolean
  binaryPath: string | null
  activeTargets: number
  pid: number | null
}

export interface PageTargetInfo {
  targetId: string
  sessionId: string
  browserContextId?: string
}

type PendingRequest = {
  resolve: (value: any) => void
  reject: (err: Error) => void
  timer: ReturnType<typeof setTimeout>
}

type EventListener = (method: string, params: any) => void

type ContextFlight = {
  epoch: number
  socket: WsLike | null
  invalidated: boolean
  promise: Promise<string | undefined>
}

const COMMON_CHROMIUM_PATHS = [
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/snap/bin/chromium',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
]

/** Resolve a usable Chromium executable without spawning anything. */
export function findChromiumBinary(override?: string): string | null {
  const candidates = [
    override,
    process.env.FATIAO_CHROMIUM_PATH,
    process.env.CHROME_PATH,
    ...COMMON_CHROMIUM_PATHS,
  ]
  for (const candidate of candidates) {
    if (!candidate) continue
    try {
      if (existsSync(candidate)) return candidate
    } catch {
      /* unreadable candidate — try the next */
    }
  }
  return null
}

export class ChromiumManager {
  private readonly opts: ChromiumManagerOptions
  private readonly idleMs: number
  private readonly startupTimeoutMs: number
  private readonly requestTimeoutMs: number
  private readonly spawnFn: SpawnFn
  private readonly wsFactory: WsFactory

  private child: ChildProcessLike | null = null
  private socket: WsLike | null = null
  private connecting: Promise<void> | null = null
  private running = false
  private abortStartup: (() => void) | null = null
  private activeCreations = 0
  private connectionEpoch = 0

  private nextId = 1
  private readonly pending = new Map<number, PendingRequest>()
  private readonly eventListeners = new Map<string | null, Set<EventListener>>()
  private readonly browserContexts = new Map<string, string>()
  private readonly contextFlights = new Map<string, ContextFlight>()
  private readonly targets = new Map<string, PageTargetInfo>()

  private idleTimer: ReturnType<typeof setTimeout> | null = null
  private currentUserDataDir: string | null = null
  private ownsCurrentUserDataDir = false
  private readonly killTimers = new Set<ReturnType<typeof setTimeout>>()

  constructor(opts: ChromiumManagerOptions = {}) {
    this.opts = opts
    const envIdle = Number(process.env.FATIAO_CHROMIUM_IDLE_MS)
    this.idleMs =
      typeof opts.idleMs === 'number' && Number.isFinite(opts.idleMs)
        ? opts.idleMs
        : envIdle > 0
          ? envIdle
          : 300_000
    this.startupTimeoutMs = opts.startupTimeoutMs ?? 15_000
    this.requestTimeoutMs = opts.requestTimeoutMs ?? 30_000
    this.spawnFn =
      opts.spawnFn ??
      ((command, args, options) => nodeSpawn(command, args, options as any) as unknown as ChildProcessLike)
    this.wsFactory = opts.wsFactory ?? defaultWsFactory
  }

  private resolveBinary(): string | null {
    return findChromiumBinary(this.opts.binaryPath)
  }

  getStatus(): ChromiumStatus {
    return {
      available: this.resolveBinary() !== null || this.opts.spawnFn !== undefined,
      running: this.running && this.child !== null,
      binaryPath: this.resolveBinary(),
      activeTargets: this.targets.size,
      pid: this.child?.pid ?? null,
    }
  }

  /** Spawn Chromium + connect the browser-level CDP socket, once. */
  async ensureConnected(): Promise<void> {
    if (this.socket && this.isSocketOpen(this.socket)) return
    if (this.connecting) return this.connecting
    const promise = this.launch()
    this.connecting = promise
    try {
      await promise
    } finally {
      if (this.connecting === promise) this.connecting = null
    }
  }

  /** Send one CDP command over the shared browser-level WebSocket. */
  async send(
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string,
    timeoutMs: number = this.requestTimeoutMs,
  ): Promise<any> {
    await this.ensureConnected()
    return await this.sendRaw(method, params, sessionId, timeoutMs)
  }

  private sendRaw(
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string,
    timeoutMs: number = this.requestTimeoutMs,
  ): Promise<any> {
    const socket = this.socket
    if (!socket || !this.isSocketOpen(socket)) {
      return Promise.reject(new Error('Chromium CDP connection is not open'))
    }
    const id = this.nextId++
    return new Promise<any>((resolveReq, rejectReq) => {
      const timer = setTimeout(() => {
        const entry = this.pending.get(id)
        if (!entry) return
        this.pending.delete(id)
        rejectReq(new Error(`CDP command timed out after ${timeoutMs}ms: ${method}`))
      }, timeoutMs)
      timer.unref?.()
      this.pending.set(id, { resolve: resolveReq, reject: rejectReq, timer })
      const payload: Record<string, unknown> = { id, method }
      if (params !== undefined) payload.params = params
      if (sessionId) payload.sessionId = sessionId
      try {
        socket.send(JSON.stringify(payload), (err?: Error) => {
          if (!err) return
          const entry = this.pending.get(id)
          if (!entry) return
          this.pending.delete(id)
          clearTimeout(entry.timer)
          entry.reject(err instanceof Error ? err : new Error(String(err)))
        })
      } catch (err) {
        const entry = this.pending.get(id)
        if (entry) {
          this.pending.delete(id)
          clearTimeout(entry.timer)
        }
        rejectReq(err instanceof Error ? err : new Error(String(err)))
      }
    })
  }

  /** Subscribe to CDP events for one session (`null` = browser-level events). */
  onEvent(sessionId: string | null, listener: EventListener): () => void {
    let set = this.eventListeners.get(sessionId)
    if (!set) {
      set = new Set()
      this.eventListeners.set(sessionId, set)
    }
    set.add(listener)
    return () => {
      const cur = this.eventListeners.get(sessionId)
      if (!cur) return
      cur.delete(listener)
      if (cur.size === 0) this.eventListeners.delete(sessionId)
    }
  }

  /** Create (once) the isolated BrowserContext for a partition name. */
  async getOrCreateBrowserContext(partition: string): Promise<string | undefined> {
    const existing = this.browserContexts.get(partition)
    if (existing) return existing
    await this.ensureConnected()
    return await this.resolveBrowserContext(partition, this.connectionEpoch, this.socket)
  }

  private isConnectionCurrent(epoch: number, socket: WsLike | null): boolean {
    return (
      this.connectionEpoch === epoch &&
      this.running &&
      socket !== null &&
      this.socket === socket &&
      this.isSocketOpen(socket)
    )
  }

  private sendOnConnection(
    epoch: number,
    socket: WsLike | null,
    method: string,
    params?: Record<string, unknown>,
  ): Promise<any> {
    if (!this.isConnectionCurrent(epoch, socket)) {
      return Promise.reject(
        new Error('Chromium connection changed during browser context creation'),
      )
    }
    return this.sendRaw(method, params)
  }

  private resolveBrowserContext(
    partition: string,
    epoch: number,
    socket: WsLike | null,
  ): Promise<string | undefined> {
    if (!this.isConnectionCurrent(epoch, socket)) {
      return Promise.reject(
        new Error('Chromium connection changed during browser context creation'),
      )
    }
    const cached = this.browserContexts.get(partition)
    if (cached) return Promise.resolve(cached)
    const existingFlight = this.contextFlights.get(partition)
    if (
      existingFlight &&
      existingFlight.epoch === epoch &&
      existingFlight.socket === socket &&
      !existingFlight.invalidated
    ) {
      return existingFlight.promise
    }
    if (existingFlight) existingFlight.invalidated = true
    const flight: ContextFlight = {
      epoch,
      socket,
      invalidated: false,
      promise: Promise.resolve(undefined),
    }
    const promise = (async (): Promise<string | undefined> => {
      try {
        const res = await this.sendOnConnection(
          epoch,
          socket,
          'Target.createBrowserContext',
          { disposeOnDetach: true },
        )
        const id = res?.browserContextId as string | undefined
        const current = this.isConnectionCurrent(epoch, socket)
        if (flight.invalidated || !current) {
          if (id && current) {
            try {
              await this.sendOnConnection(epoch, socket, 'Target.disposeBrowserContext', {
                browserContextId: id,
              })
            } catch {
              /* ignore release failure on a dying connection */
            }
          }
          if (!current) {
            throw new Error('Chromium connection changed during browser context creation')
          }
          throw new Error('Chromium browser context disposed during creation')
        }
        if (!id) {
          if (partition) {
            throw new Error(`Chromium browser context id missing for partition ${partition}`)
          }
          return undefined
        }
        this.browserContexts.set(partition, id)
        return id
      } finally {
        if (this.contextFlights.get(partition) === flight) {
          this.contextFlights.delete(partition)
        }
      }
    })()
    flight.promise = promise
    this.contextFlights.set(partition, flight)
    return promise
  }

  private invalidateContextFlights(partition?: string): void {
    if (partition !== undefined) {
      const flight = this.contextFlights.get(partition)
      if (!flight) return
      flight.invalidated = true
      this.contextFlights.delete(partition)
      return
    }
    for (const flight of this.contextFlights.values()) flight.invalidated = true
    this.contextFlights.clear()
  }

  async disposeBrowserContext(partition: string): Promise<void> {
    this.invalidateContextFlights(partition)
    const id = this.browserContexts.get(partition)
    if (!id) return
    this.browserContexts.delete(partition)
    if (this.socket && this.isSocketOpen(this.socket)) {
      try {
        await this.sendRaw('Target.disposeBrowserContext', { browserContextId: id })
      } catch {
        /* already gone / connection torn down */
      }
    }
    for (const [targetId, info] of [...this.targets]) {
      if (info.browserContextId === id) this.targets.delete(targetId)
    }
    if (this.targets.size === 0) this.armIdleTimer()
  }

  /** Create an about:blank page in the partition context and enable core domains. */
  async createPageTarget(opts: { partition?: string; width?: number; height?: number } = {}): Promise<PageTargetInfo> {
    this.activeCreations++
    this.clearIdleTimer()
    try {
      await this.ensureConnected()
      const epoch = this.connectionEpoch
      const socket = this.socket
      const isCurrent = (): boolean => this.isConnectionCurrent(epoch, socket)
      const ensureCurrent = (): void => {
        if (!isCurrent()) throw new Error('Chromium connection changed during page creation')
      }
      const sendCurrent = (
        method: string,
        params?: Record<string, unknown>,
        sessionId?: string,
      ): Promise<any> => {
        if (!isCurrent()) {
          return Promise.reject(new Error('Chromium connection changed during page creation'))
        }
        return this.sendRaw(method, params, sessionId)
      }

      ensureCurrent()
      const browserContextId = opts.partition
        ? await this.resolveBrowserContext(opts.partition, epoch, socket)
        : undefined
      if (opts.partition && !browserContextId) {
        throw new Error(`Chromium browser context id missing for partition ${opts.partition}`)
      }
      ensureCurrent()
      const createParams: Record<string, unknown> = { url: 'about:blank' }
      if (browserContextId) createParams.browserContextId = browserContextId
      const created = await sendCurrent('Target.createTarget', createParams)
      ensureCurrent()
      const targetId = created?.targetId as string | undefined
      if (!targetId) throw new Error('Target.createTarget returned no targetId')
      let sessionId: string
      try {
        const attached = await sendCurrent('Target.attachToTarget', { targetId, flatten: true })
        ensureCurrent()
        sessionId = attached?.sessionId as string
        if (!sessionId) throw new Error('Target.attachToTarget returned no sessionId')
      } catch (err) {
        if (isCurrent()) {
          try {
            await this.sendRaw('Target.closeTarget', { targetId })
          } catch {
            /* ignore */
          }
        }
        throw err
      }
      const info: PageTargetInfo = {
        targetId,
        sessionId,
        ...(browserContextId ? { browserContextId } : {}),
      }
      ensureCurrent()
      this.targets.set(targetId, info)
      try {
        await sendCurrent('Page.enable', {}, sessionId)
        await sendCurrent('Runtime.enable', {}, sessionId)
        await sendCurrent('Network.enable', {}, sessionId)
        const width = Math.max(1, Math.round(opts.width ?? 1280))
        const height = Math.max(1, Math.round(opts.height ?? 800))
        await sendCurrent(
          'Emulation.setDeviceMetricsOverride',
          { width, height, deviceScaleFactor: 1, mobile: false },
          sessionId,
        )
        ensureCurrent()
      } catch (err) {
        if (this.targets.get(targetId) === info) this.targets.delete(targetId)
        if (isCurrent()) {
          try {
            await this.sendRaw('Target.closeTarget', { targetId })
          } catch {
            /* ignore */
          }
        }
        throw err
      }
      return info
    } finally {
      this.activeCreations--
      if (this.targets.size === 0 && this.activeCreations === 0) this.armIdleTimer()
    }
  }

  async closePageTarget(targetId: string): Promise<void> {
    const existed = this.targets.delete(targetId)
    if (this.socket && this.isSocketOpen(this.socket)) {
      try {
        await this.sendRaw('Target.closeTarget', { targetId })
      } catch {
        /* already gone */
      }
    }
    if (existed && this.targets.size === 0) this.armIdleTimer()
  }

  /** Idempotent full teardown (used by shutdown and idle reap). */
  async shutdown(): Promise<void> {
    this.abortStartup?.()
    this.abortStartup = null
    this.teardown(true)
  }

  // ── Connection lifecycle ────────────────────────────────────────────────

  private async launch(): Promise<void> {
    if (this.running && this.child) return
    this.clearIdleTimer()
    const found = this.resolveBinary()
    if (!found && !this.opts.spawnFn) {
      throw new Error(
        'Chromium binary not found (set FATIAO_CHROMIUM_PATH / CHROME_PATH or install chromium)',
      )
    }
    const binary = found ?? this.opts.binaryPath ?? 'chromium'
    const userDataDir = this.prepareUserDataDir()
    const args = [
      '--headless=new',
      '--remote-debugging-port=0',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-backgrounding-occluded-windows',
      '--no-first-run',
      '--no-default-browser-check',
      '--mute-audio',
      `--user-data-dir=${userDataDir}`,
    ]
    if (process.getuid?.() === 0 || process.env.FATIAO_CHROMIUM_NO_SANDBOX !== '0') {
      args.push('--no-sandbox')
    }

    let child: ChildProcessLike
    try {
      child = this.spawnFn(binary, args, { stdio: ['ignore', 'ignore', 'pipe'] })
    } catch (err) {
      this.cleanupUserDataDir()
      throw err
    }
    this.child = child
    this.running = true

    let startupSettled = false
    let startupReject: ((err: Error) => void) | null = null

    const onChildExit = (code: number | null, signal: string | null): void => {
      if (this.child !== child) return
      this.connectionEpoch++
      this.invalidateContextFlights()
      this.clearIdleTimer()
      this.child = null
      this.running = false
      const sock = this.socket
      if (sock) {
        this.socket = null
        try {
          sock.close()
        } catch {
          /* ignore */
        }
      }
      this.rejectAllPending(
        new Error(`Chromium exited (${code ?? signal ?? 'unknown'})`),
      )
      if (!startupSettled) {
        startupSettled = true
        startupReject?.(new Error(`Chromium exited before DevTools started (${code ?? signal ?? 'unknown'})`))
      }
      this.targets.clear()
      this.browserContexts.clear()
      this.cleanupUserDataDir()
    }
    const onChildError = (err: unknown): void => {
      if (this.child !== child) return
      this.connectionEpoch++
      this.invalidateContextFlights()
      this.clearIdleTimer()
      this.child = null
      this.running = false
      this.cleanupUserDataDir()
      if (!startupSettled) {
        startupSettled = true
        startupReject?.(err instanceof Error ? err : new Error(String(err)))
      }
    }
    child.on('exit', onChildExit)
    child.on('error', onChildError)

    let devtoolsUrl: string
    try {
      devtoolsUrl = await new Promise<string>((resolveStart, rejectStart) => {
        let done = false
        let output = ''
        const finishResolve = (url: string): void => {
          if (done) return
          done = true
          startupSettled = true
          clearTimeout(timer)
          cleanupOutput()
          resolveStart(url)
        }
        const finishReject = (err: Error): void => {
          if (done) return
          done = true
          startupSettled = true
          clearTimeout(timer)
          cleanupOutput()
          rejectStart(err)
        }
        startupReject = finishReject
        this.abortStartup = () => finishReject(new Error('Chromium startup aborted'))
        const cleanupOutput = (): void => {
          try {
            child.stderr?.removeListener?.('data', onData)
            child.stdout?.removeListener?.('data', onData)
          } catch {
            /* ignore */
          }
        }
        const onData = (chunk: unknown): void => {
          const text =
            typeof chunk === 'string'
              ? chunk
              : Buffer.isBuffer(chunk)
                ? chunk.toString('utf8')
                : String(chunk ?? '')
          output = (output + text).slice(-65_536)
          const match = /DevTools listening on (ws:\/\/[^\s]+)/.exec(output)
          if (match) finishResolve(match[1])
        }
        child.stderr?.on?.('data', onData)
        child.stdout?.on?.('data', onData)
        const timer = setTimeout(() => {
          finishReject(
            new Error(`Chromium DevTools startup timeout after ${this.startupTimeoutMs}ms`),
          )
        }, this.startupTimeoutMs)
        timer.unref?.()
      })
    } catch (err) {
      if (this.child === child) {
        this.connectionEpoch++
        this.invalidateContextFlights()
        this.child = null
        this.running = false
        this.killChildProcess(child)
        this.cleanupUserDataDir()
      }
      if (this.abortStartup) this.abortStartup = null
      try {
        child.removeListener?.('exit', onChildExit)
        child.removeListener?.('error', onChildError)
      } catch {
        /* ignore */
      }
      throw err
    }
    this.abortStartup = null
    if (this.child !== child) {
      throw new Error('Chromium exited during startup')
    }

    let socket: WsLike
    try {
      socket = this.wsFactory(devtoolsUrl)
    } catch (err) {
      this.teardownChild(child)
      throw err
    }
    try {
      await this.waitForSocketOpen(socket, this.startupTimeoutMs)
    } catch (err) {
      try {
        socket.close()
      } catch {
        /* ignore */
      }
      this.teardownChild(child)
      throw err
    }
    if (this.child !== child) {
      try {
        socket.close()
      } catch {
        /* ignore */
      }
      throw new Error('Chromium exited during CDP connect')
    }
    this.socket = socket
    this.attachSocketListeners(socket)
    this.armIdleTimer()
  }

  private attachSocketListeners(socket: WsLike): void {
    socket.on('message', (data: unknown) => this.handleSocketMessage(socket, data))
    socket.on('close', () => this.handleSocketClosed(socket))
    socket.on('error', () => {
      // A close follows; closing rejects all pending requests through handleSocketClosed.
    })
  }

  private handleSocketMessage(socket: WsLike, raw: unknown): void {
    if (this.socket !== socket) return
    let text: string
    try {
      if (typeof raw === 'string') text = raw
      else if (Buffer.isBuffer(raw)) text = raw.toString('utf8')
      else if (Array.isArray(raw)) text = Buffer.concat(raw).toString('utf8')
      else if (raw instanceof ArrayBuffer) text = Buffer.from(raw).toString('utf8')
      else if (ArrayBuffer.isView(raw)) {
        text = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString('utf8')
      } else text = String(raw)
    } catch {
      return
    }
    let msg: any
    try {
      msg = JSON.parse(text)
    } catch {
      return
    }
    if (!msg || typeof msg !== 'object') return
    if (msg.id !== undefined) {
      const entry = this.pending.get(msg.id)
      if (entry) {
        this.pending.delete(msg.id)
        clearTimeout(entry.timer)
        if (msg.error) {
          const err = new Error(
            `CDP ${msg.error.message ?? 'error'}${msg.error.code !== undefined ? ` (${msg.error.code})` : ''}`,
          ) as Error & { code?: number; data?: unknown }
          if (msg.error.code !== undefined) err.code = msg.error.code
          if (msg.error.data !== undefined) err.data = msg.error.data
          entry.reject(err)
        } else {
          entry.resolve(msg.result)
        }
      }
    }
    if (typeof msg.method === 'string') {
      const key = typeof msg.sessionId === 'string' ? msg.sessionId : null
      const set = this.eventListeners.get(key)
      if (set) {
        for (const listener of [...set]) {
          try {
            listener(msg.method, msg.params ?? {})
          } catch {
            /* listener errors must never kill the CDP dispatcher */
          }
        }
      }
    }
  }

  private handleSocketClosed(socket: WsLike): void {
    if (this.socket !== socket) return
    this.connectionEpoch++
    this.invalidateContextFlights()
    this.socket = null
    this.rejectAllPending(new Error('Chromium CDP connection closed'))
    this.targets.clear()
    this.browserContexts.clear()
    this.clearIdleTimer()
    const child = this.child
    this.child = null
    this.running = false
    if (child) this.killChildProcess(child)
    this.cleanupUserDataDir()
  }

  private waitForSocketOpen(socket: WsLike, timeoutMs: number): Promise<void> {
    if (socket.readyState === 1) return Promise.resolve()
    return new Promise<void>((resolveOpen, rejectOpen) => {
      let done = false
      const cleanup = (): void => {
        clearTimeout(timer)
        const off = socket.removeListener ?? socket.off
        try {
          off?.call(socket, 'open', onOpen)
          off?.call(socket, 'error', onError)
          off?.call(socket, 'close', onClose)
        } catch {
          /* ignore */
        }
      }
      const timer = setTimeout(
        () => finish(new Error(`Chromium CDP socket open timeout after ${timeoutMs}ms`)),
        timeoutMs,
      )
      timer.unref?.()
      const finish = (err?: Error): void => {
        if (done) return
        done = true
        cleanup()
        if (err) rejectOpen(err)
        else resolveOpen()
      }
      const onOpen = (): void => finish()
      const onError = (err: unknown): void =>
        finish(err instanceof Error ? err : new Error(String(err ?? 'WebSocket error')))
      const onClose = (): void => finish(new Error('Chromium CDP socket closed during connect'))
      socket.on('open', onOpen)
      socket.on('error', onError)
      socket.on('close', onClose)
    })
  }

  private isSocketOpen(socket: WsLike): boolean {
    return socket.readyState === undefined || socket.readyState === 1
  }

  // ── Idle reap + teardown ────────────────────────────────────────────────

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
  }

  private armIdleTimer(): void {
    this.clearIdleTimer()
    if (!this.running || this.targets.size > 0 || this.activeCreations > 0 || this.idleMs <= 0) return
    const timer = setTimeout(() => {
      if (this.idleTimer !== timer) return
      this.idleTimer = null
      if (this.running && this.targets.size === 0 && this.activeCreations === 0) this.teardown(true)
    }, this.idleMs)
    timer.unref?.()
    this.idleTimer = timer
  }

  private prepareUserDataDir(): string {
    if (this.opts.userDataDir) {
      const dir = resolve(this.opts.userDataDir)
      mkdirSync(dir, { recursive: true })
      this.currentUserDataDir = dir
      this.ownsCurrentUserDataDir = false
      return dir
    }
    const dir = mkdtempSync(join(tmpdir(), 'fatiao-chromium-'))
    this.currentUserDataDir = dir
    this.ownsCurrentUserDataDir = true
    return dir
  }

  private cleanupUserDataDir(): void {
    const dir = this.currentUserDataDir
    const owned = this.ownsCurrentUserDataDir
    this.currentUserDataDir = null
    this.ownsCurrentUserDataDir = false
    if (!dir || !owned) return
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      /* best effort */
    }
  }

  private killChildProcess(child: ChildProcessLike): void {
    try {
      child.kill?.('SIGTERM')
    } catch {
      /* ignore */
    }
    const timer = setTimeout(() => {
      this.killTimers.delete(timer)
      try {
        if (child.exitCode == null) child.kill?.('SIGKILL')
      } catch {
        /* ignore */
      }
    }, 3_000)
    timer.unref?.()
    this.killTimers.add(timer)
    const clear = (): void => {
      clearTimeout(timer)
      this.killTimers.delete(timer)
    }
    try {
      if (child.once) child.once('exit', clear)
      else child.on?.('exit', clear)
    } catch {
      /* ignore */
    }
  }

  private teardownChild(child: ChildProcessLike): void {
    if (this.child === child) {
      this.connectionEpoch++
      this.invalidateContextFlights()
      this.clearIdleTimer()
      this.child = null
      this.running = false
      const socket = this.socket
      this.socket = null
      if (socket) {
        try {
          socket.close()
        } catch {
          /* ignore */
        }
      }
      this.rejectAllPending(new Error('Chromium torn down'))
      this.targets.clear()
      this.browserContexts.clear()
      this.cleanupUserDataDir()
    }
    this.killChildProcess(child)
  }

  private teardown(removeTemp: boolean): void {
    this.connectionEpoch++
    this.invalidateContextFlights()
    this.clearIdleTimer()
    const child = this.child
    this.child = null
    this.running = false
    const socket = this.socket
    this.socket = null
    if (socket) {
      try {
        socket.close()
      } catch {
        /* ignore */
      }
    }
    this.rejectAllPending(new Error('Chromium shutdown'))
    this.targets.clear()
    this.browserContexts.clear()
    if (child) this.killChildProcess(child)
    if (removeTemp) this.cleanupUserDataDir()
  }

  private rejectAllPending(err: Error): void {
    for (const [id, entry] of [...this.pending]) {
      this.pending.delete(id)
      clearTimeout(entry.timer)
      entry.reject(err)
    }
  }
}

function defaultWsFactory(url: string): WsLike {
  const mod = requireCjs('ws') as any
  const Ctor = typeof mod === 'function' ? mod : mod?.WebSocket ?? mod?.default
  if (typeof Ctor !== 'function') throw new Error('ws module is not available')
  return new Ctor(url) as WsLike
}
