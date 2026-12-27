/**
 * Pure-Node HTTP + WebSocket server for the browser WebUI.
 *
 * It exposes the shimmed IPC registry over authenticated `/api/rpc`, streams
 * main-process events over `/api/events`, bridges interactive dialogs and
 * uploads/downloads, and proxies WebSocket/HTTP previews strictly on
 * allowlisted loopback ports.
 */
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'
import { createRequire } from 'node:module'
import { createReadStream, mkdirSync, statSync, writeFileSync } from 'node:fs'
import { createGzip } from 'node:zlib'
import { readdir, stat as statPromise } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { randomUUID } from 'node:crypto'
import { decodeRpcValue, encodeRpcValue } from './rpcCodec'
import type { WebAuthController } from './webAuth'
import {
  cancelAllPendingDialogs,
  invokeIpcChannel,
  lookupDownload,
  resolvePendingDialog,
  setDialogRequestHandler,
  setElectronRuntimeDataRoot,
  setEventBroadcaster,
} from './electronRuntimeShim'

interface WsClientLike extends NodeJS.EventEmitter {
  readyState: number
  send(data: unknown, opts?: unknown): void
  close(code?: number, reason?: string): void
  terminate?: () => void
  ping?: () => void
}

interface WsServerLike extends NodeJS.EventEmitter {
  handleUpgrade(
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    callback: (ws: WsClientLike) => void,
  ): void
  close(callback?: () => void): void
  clients?: Set<WsClientLike>
}

interface WsModuleLike {
  WebSocketServer: new (opts: Record<string, unknown>) => WsServerLike
  WebSocket: new (
    url: string,
    protocols?: string | string[],
    options?: Record<string, unknown>,
  ) => WsClientLike
}

const nodeRequire = createRequire(import.meta.url)
const wsModule = nodeRequire('ws') as WsModuleLike

export interface WebServerConfig {
  host: string
  port: number
  dataRoot: string
  rendererDir: string
  auth: WebAuthController
  version: string
  getChromiumStatus?: () => unknown
  isAllowedWorkspacePort?: (port: number) => boolean
  isAllowedVdPort?: (port: number) => boolean
  isAllowedOAuthCallbackPort?: (port: number) => boolean
  rpcKeepaliveIntervalMs?: number
}

export interface RunningWebServer {
  host: string
  port: number
  url: string
  baseUrl: string
  server: http.Server
  wss: WsServerLike
  auth: WebAuthController
  address(): { host: string; port: number }
  close(): Promise<void>
}

const MAX_RPC_BYTES = 64 * 1024 * 1024
const MAX_UPLOAD_FILE_BYTES = 100 * 1024 * 1024
const MAX_UPLOAD_JSON_BYTES = 150 * 1024 * 1024
const MAX_SMALL_JSON_BYTES = 64 * 1024
const WS_OPEN = 1
const WS_CONNECTING = 0
const RPC_ID_RE = /^[A-Za-z0-9_-]{8,128}$/
const MAX_RPC_JOBS = 256
const RPC_RESULT_TTL_MS = 5 * 60_000
const DEFAULT_RPC_KEEPALIVE_INTERVAL_MS = 12_000
const MIN_RPC_KEEPALIVE_INTERVAL_MS = 25

type EncodedRpcPayload =
  | { ok: true; result: unknown; downloads: unknown }
  | { ok: false; error: string }

type RpcJobEntry =
  | { status: 'pending'; promise: Promise<EncodedRpcPayload> }
  | { status: 'done'; encodedPayload: EncodedRpcPayload; settledAt: number }

class HttpError extends Error {
  status: number
  headers?: Record<string, string>
  constructor(status: number, message: string, headers?: Record<string, string>) {
    super(message)
    this.name = 'HttpError'
    this.status = status
    this.headers = headers
  }
}

function getHeader(req: IncomingMessage, name: string): string | null {
  const wanted = name.toLowerCase()
  for (const key of Object.keys(req.headers)) {
    if (key.toLowerCase() !== wanted) continue
    const value = req.headers[key]
    if (Array.isArray(value)) {
      const first = value.find((v) => typeof v === 'string' && v.length > 0)
      return first ?? null
    }
    return typeof value === 'string' ? value : null
  }
  return null
}

function setBaseHeaders(res: ServerResponse): void {
  if (!res.headersSent) res.setHeader('X-Content-Type-Options', 'nosniff')
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  if (res.headersSent) return
  setBaseHeaders(res)
  res.statusCode = status
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.setHeader('Cache-Control', 'no-store')
  const body = JSON.stringify(payload)
  res.end(body ?? 'null')
}

function sendError(res: ServerResponse, status: number, message: string): void {
  sendJson(res, status, { ok: false, error: message })
}

function requireAuth(req: IncomingMessage, res: ServerResponse, auth: WebAuthController): boolean {
  if (auth.isAuthenticated(req)) return true
  sendJson(res, 401, { ok: false, error: 'Unauthorized' })
  return false
}

function readBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise<Buffer>((resolvePromise, rejectPromise) => {
    const contentLengthRaw = getHeader(req, 'content-length')
    if (contentLengthRaw) {
      const declared = Number(contentLengthRaw)
      if (Number.isFinite(declared) && declared > maxBytes) {
        req.resume()
        rejectPromise(new HttpError(413, 'Payload too large'))
        return
      }
    }

    const chunks: Buffer[] = []
    let total = 0
    let settled = false

    const cleanup = (): void => {
      req.off('data', onData)
      req.off('end', onEnd)
      req.off('error', onError)
      req.off('aborted', onAborted)
    }
    const fail = (err: Error, drain = false): void => {
      if (settled) return
      settled = true
      cleanup()
      if (drain) req.resume()
      rejectPromise(err)
    }
    const onData = (chunk: Buffer | string): void => {
      if (settled) return
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      total += buf.length
      if (total > maxBytes) {
        chunks.length = 0
        fail(new HttpError(413, 'Payload too large'), true)
        return
      }
      chunks.push(buf)
    }
    const onEnd = (): void => {
      if (settled) return
      settled = true
      cleanup()
      resolvePromise(Buffer.concat(chunks, total))
    }
    const onError = (err: Error): void => fail(err)
    const onAborted = (): void => fail(new HttpError(400, 'Request aborted'))

    req.on('data', onData)
    req.on('end', onEnd)
    req.on('error', onError)
    req.on('aborted', onAborted)
  })
}

async function readJsonObject(
  req: IncomingMessage,
  maxBytes: number,
): Promise<Record<string, unknown>> {
  const raw = await readBody(req, maxBytes)
  if (raw.length === 0) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(raw.toString('utf8'))
  } catch {
    throw new HttpError(400, 'Invalid JSON body')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(400, 'JSON body must be an object')
  }
  return parsed as Record<string, unknown>
}

function sanitizeFilename(input: unknown): string {
  let name = typeof input === 'string' ? input : ''
  name = name.replace(/\\/g, '/')
  const slash = name.lastIndexOf('/')
  if (slash >= 0) name = name.slice(slash + 1)
  name = name
    .replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '_')
    .replace(/[/\\]/g, '_')
    .trim()
    .replace(/[. ]+$/g, '')
  if (!name || name === '.' || name === '..') name = 'upload.bin'
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(name)) name = `_${name}`
  const chars = Array.from(name)
  while (chars.length > 0 && Buffer.byteLength(chars.join(''), 'utf8') > 200) chars.pop()
  name = chars.join('').replace(/[. ]+$/g, '')
  return name || 'upload.bin'
}

function decodeHeaderFilename(value: string): string {
  if (!value.includes('%')) return value
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

function resolveUserPath(input: string | null): string {
  if (input === null || input.length === 0) return homedir()
  if (input.includes('\0')) throw new HttpError(400, 'Invalid path')
  if (input === '~') return homedir()
  if (input.startsWith('~/') || input.startsWith('~\\')) return resolve(join(homedir(), input.slice(2)))
  return resolve(isAbsolute(input) ? input : join(homedir(), input))
}

function isWithin(root: string, target: string): boolean {
  const rel = relative(resolve(root), resolve(target))
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`))
}

function mapLoopbackViewerUrl(
  raw: string,
  onDiscoveredPort?: (port: number) => void,
): string {
  const match = /^http:\/\/(?:127\.0\.0\.1|localhost):(\d{1,5})(\/.*)?$/i.exec(raw)
  if (!match) return raw
  const port = Number(match[1])
  if (!Number.isInteger(port) || port < 1 || port > 65535) return raw
  onDiscoveredPort?.(port)
  return `/api/proxy/vd/${port}${match[2] ?? '/'}`
}

function rewriteViewerUrls(
  value: unknown,
  onDiscoveredPort?: (port: number) => void,
  seen = new WeakSet<object>(),
): unknown {
  if (!value || typeof value !== 'object') return value
  if (seen.has(value)) return value
  seen.add(value)
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++)
      value[i] = rewriteViewerUrls(value[i], onDiscoveredPort, seen)
    return value
  }
  const obj = value as Record<string, unknown>
  for (const key of Object.keys(obj)) {
    if (key === 'viewerUrl' && typeof obj[key] === 'string') {
      obj[key] = mapLoopbackViewerUrl(obj[key] as string, onDiscoveredPort)
    } else if (obj[key] && typeof obj[key] === 'object') {
      obj[key] = rewriteViewerUrls(obj[key], onDiscoveredPort, seen)
    }
  }
  return value
}

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.txt': 'text/plain; charset=utf-8',
}

function contentTypeFor(filePath: string): string {
  return MIME_TYPES[extname(filePath).toLowerCase()] ?? 'application/octet-stream'
}

function headerSafeAsciiFilename(name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_')
  return ascii.length > 0 ? ascii : 'download.bin'
}

function rfc5987Encode(value: string): string {
  return encodeURIComponent(value).replace(/['()*]/g, (c) =>
    `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  )
}

function parseProxyRoute(
  pathname: string,
): { kind: 'workspace' | 'vd'; port: number; rest: string } | null {
  const match = /^\/api\/proxy\/(workspace|vd)\/([^/]+)(\/.*)?$/.exec(pathname)
  if (!match) return null
  const portRaw = match[2]!
  if (!/^\d+$/.test(portRaw)) return null
  const port = Number(portRaw)
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null
  return {
    kind: match[1] === 'workspace' ? 'workspace' : 'vd',
    port,
    rest: match[3] && match[3].length > 0 ? match[3] : '/',
  }
}

function isProxyPortAllowed(
  config: WebServerConfig,
  kind: 'workspace' | 'vd',
  port: number,
  discoveredVdPorts?: Set<number>,
): boolean {
  if (kind === 'vd' && discoveredVdPorts?.has(port) === true) return true
  const checker = kind === 'workspace' ? config.isAllowedWorkspacePort : config.isAllowedVdPort
  if (typeof checker !== 'function') return false
  try {
    return checker(port) === true
  } catch {
    return false
  }
}

function filterProxyRequestHeaders(req: IncomingMessage, targetPort: number): Record<string, string> {
  const out: Record<string, string> = {}
  const skip = new Set([
    'host',
    'connection',
    'keep-alive',
    'proxy-authenticate',
    'proxy-authorization',
    'te',
    'trailer',
    'transfer-encoding',
    'upgrade',
    'cookie',
    'authorization',
  ])
  for (const [key, value] of Object.entries(req.headers)) {
    if (skip.has(key.toLowerCase())) continue
    if (value === undefined) continue
    out[key] = Array.isArray(value) ? value.join(', ') : value
  }
  out.host = `127.0.0.1:${targetPort}`
  return out
}

function filterProxyResponseHeaders(headers: http.IncomingHttpHeaders): http.OutgoingHttpHeaders {
  const out: http.OutgoingHttpHeaders = {}
  const skip = new Set([
    'connection',
    'keep-alive',
    'proxy-authenticate',
    'proxy-authorization',
    'te',
    'trailer',
    'transfer-encoding',
    'upgrade',
  ])
  for (const [key, value] of Object.entries(headers)) {
    if (skip.has(key.toLowerCase())) continue
    if (value !== undefined) out[key] = value
  }
  return out
}

function proxyHttpRequest(
  req: IncomingMessage,
  res: ServerResponse,
  port: number,
  targetPath: string,
  search: string,
): void {
  const headers = filterProxyRequestHeaders(req, port)
  const upstream = http.request(
    {
      host: '127.0.0.1',
      port,
      method: req.method,
      path: `${targetPath}${search}`,
      headers,
    },
    (upstreamRes) => {
      if (res.headersSent) {
        upstreamRes.resume()
        return
      }
      setBaseHeaders(res)
      res.writeHead(upstreamRes.statusCode ?? 502, filterProxyResponseHeaders(upstreamRes.headers))
      upstreamRes.pipe(res)
      upstreamRes.on('error', () => res.destroy())
    },
  )
  upstream.on('error', () => {
    if (!res.headersSent) sendJson(res, 502, { ok: false, error: 'Upstream preview unavailable' })
    else res.destroy()
  })
  req.on('aborted', () => upstream.destroy())
  req.pipe(upstream)
}

function rejectUpgrade(socket: Duplex, status: number, statusText: string): void {
  try {
    socket.end(
      `HTTP/1.1 ${status} ${statusText}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
    )
  } catch {
    // ignore
  }
  try {
    socket.destroy()
  } catch {
    // ignore
  }
}

function normalizeCloseCode(code: number): number {
  if (!Number.isInteger(code)) return 1000
  if (code === 1005 || code === 1006 || code === 1015 || code < 1000 || code > 4999) return 1000
  return code
}

function truncateUtf8Reason(reason: unknown, maxBytes = 123): string {
  if (typeof reason !== 'string' && !Buffer.isBuffer(reason)) return ''
  const text = Buffer.isBuffer(reason) ? reason.toString('utf8') : reason
  const chars = Array.from(text)
  while (chars.length > 0 && Buffer.byteLength(chars.join(''), 'utf8') > maxBytes) chars.pop()
  return chars.join('')
}

export async function startWebServer(config: WebServerConfig): Promise<RunningWebServer> {
  setElectronRuntimeDataRoot(config.dataRoot)
  const startedAt = Date.now()
  const eventClients = new Set<WsClientLike>()
  const proxyUpstreams = new Set<WsClientLike>()
  const discoveredVdPorts = new Set<number>()
  let boundPort = config.port
  let closing = false
  const rpcKeepaliveIntervalMs = Math.max(
    MIN_RPC_KEEPALIVE_INTERVAL_MS,
    typeof config.rpcKeepaliveIntervalMs === 'number' &&
      Number.isFinite(config.rpcKeepaliveIntervalMs)
      ? config.rpcKeepaliveIntervalMs
      : DEFAULT_RPC_KEEPALIVE_INTERVAL_MS,
  )
  const rpcJobs = new Map<string, RpcJobEntry>()
  const rpcKeepaliveTimers = new Set<NodeJS.Timeout>()

  function pruneExpiredRpcJobs(now = Date.now()): void {
    for (const [id, entry] of rpcJobs) {
      if (entry.status === 'done' && now - entry.settledAt > RPC_RESULT_TTL_MS) {
        rpcJobs.delete(id)
      }
    }
  }

  function evictRpcJobsIfNeeded(): void {
    pruneExpiredRpcJobs()
    while (rpcJobs.size >= MAX_RPC_JOBS) {
      let oldestSettledId: string | null = null
      let oldestSettledAt = Number.POSITIVE_INFINITY
      for (const [id, entry] of rpcJobs) {
        if (entry.status === 'done' && entry.settledAt < oldestSettledAt) {
          oldestSettledAt = entry.settledAt
          oldestSettledId = id
        }
      }
      if (oldestSettledId !== null) {
        rpcJobs.delete(oldestSettledId)
        continue
      }
      const oldestId = rpcJobs.keys().next().value
      if (oldestId === undefined) break
      rpcJobs.delete(oldestId)
    }
  }

  async function executeRpcEncoded(
    channel: string,
    args: unknown[],
  ): Promise<EncodedRpcPayload> {
    const outcome = await invokeIpcChannel(channel, args)
    if (outcome.ok) {
      const result =
        channel.startsWith('desktopView:container') &&
        outcome.result &&
        typeof outcome.result === 'object'
          ? rewriteViewerUrls(outcome.result, (port) => discoveredVdPorts.add(port))
          : outcome.result
      return encodeRpcValue({
        ok: true,
        result,
        downloads: outcome.downloads,
      }) as EncodedRpcPayload
    }
    return encodeRpcValue({ ok: false, error: outcome.error }) as EncodedRpcPayload
  }

  function getOrStartRpcJob(
    rpcId: string | null,
    channel: string,
    args: unknown[],
  ): RpcJobEntry {
    if (rpcId) {
      pruneExpiredRpcJobs()
      const existing = rpcJobs.get(rpcId)
      if (existing) return existing
      evictRpcJobsIfNeeded()
    }
    let pendingEntry: RpcJobEntry | null = null
    const promise = executeRpcEncoded(channel, args).then(
      (encodedPayload) => {
        const doneEntry: RpcJobEntry = {
          status: 'done',
          encodedPayload,
          settledAt: Date.now(),
        }
        if (rpcId && pendingEntry && rpcJobs.get(rpcId) === pendingEntry) {
          rpcJobs.set(rpcId, doneEntry)
        }
        return encodedPayload
      },
      (err: unknown) => {
        if (rpcId && pendingEntry && rpcJobs.get(rpcId) === pendingEntry) {
          rpcJobs.delete(rpcId)
        }
        throw err
      },
    )
    pendingEntry = { status: 'pending', promise }
    if (rpcId) rpcJobs.set(rpcId, pendingEntry)
    return pendingEntry
  }

  const wss = new wsModule.WebSocketServer({ noServer: true, maxPayload: 8 * 1024 * 1024 })

  function broadcastEvent(channel: string, args: unknown[]): void {
    let frame: string
    try {
      frame = JSON.stringify({ type: 'event', channel, args: encodeRpcValue(args) })
    } catch {
      return
    }
    for (const ws of eventClients) {
      if (ws.readyState !== WS_OPEN) continue
      try {
        ws.send(frame)
      } catch {
        // A broken client is cleaned up by its close handler.
      }
    }
  }

  setEventBroadcaster((channel, args) => broadcastEvent(channel, args))
  setDialogRequestHandler((request) => {
    broadcastEvent('web:dialog:request', [request])
  })

  const keepalive = setInterval(() => {
    for (const ws of eventClients) {
      const tracked = ws as WsClientLike & { isAlive?: boolean }
      if (tracked.isAlive === false) {
        try {
          ws.terminate?.()
        } catch {
          // ignore
        }
        continue
      }
      tracked.isAlive = false
      try {
        ws.ping?.()
      } catch {
        // ignore
      }
    }
  }, 30_000)
  keepalive.unref?.()

  function attachEventClient(ws: WsClientLike): void {
    const tracked = ws as WsClientLike & { isAlive?: boolean }
    tracked.isAlive = true
    eventClients.add(ws)
    ws.on('pong', () => {
      tracked.isAlive = true
    })
    ws.on('close', () => {
      eventClients.delete(ws)
      if (eventClients.size === 0) cancelAllPendingDialogs()
    })
    ws.on('error', () => {
      eventClients.delete(ws)
    })
  }

  function proxyWsUpgrade(
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    port: number,
    rest: string,
    search: string,
  ): void {
    wss.handleUpgrade(req, socket, head, (clientWs) => {
      const targetUrl = `ws://127.0.0.1:${port}${rest}${search}`
      const protoHeader = getHeader(req, 'sec-websocket-protocol')
      const protocols = protoHeader
        ? protoHeader
            .split(',')
            .map((p) => p.trim())
            .filter((p) => p.length > 0)
        : undefined
      let upstream: WsClientLike
      try {
        upstream = new wsModule.WebSocket(
          targetUrl,
          protocols && protocols.length > 0 ? protocols : undefined,
          { origin: `http://127.0.0.1:${port}` },
        )
      } catch {
        try {
          clientWs.close(1011, 'Upstream unavailable')
        } catch {
          // ignore
        }
        return
      }
      proxyUpstreams.add(upstream)

      const pending: Array<{ data: unknown; isBinary: boolean }> = []
      let clientClosed = false

      const cleanup = (): void => {
        proxyUpstreams.delete(upstream)
      }

      clientWs.on('message', (data: unknown, isBinary?: boolean) => {
        const binary = isBinary === true
        if (upstream.readyState === WS_OPEN) {
          try {
            upstream.send(data, { binary })
          } catch {
            // upstream error handler closes both sides
          }
        } else if (upstream.readyState === WS_CONNECTING) {
          pending.push({ data, isBinary: binary })
        }
      })

      clientWs.on('close', (code?: number, reason?: unknown) => {
        clientClosed = true
        const closeCode = normalizeCloseCode(typeof code === 'number' ? code : 1000)
        const closeReason = truncateUtf8Reason(reason)
        try {
          if (upstream.readyState === WS_OPEN) upstream.close(closeCode, closeReason)
          else if (upstream.readyState === WS_CONNECTING) upstream.terminate?.()
        } catch {
          // ignore
        }
      })

      clientWs.on('error', () => {
        try {
          upstream.terminate?.()
        } catch {
          // ignore
        }
      })

      upstream.on('open', () => {
        for (const item of pending.splice(0)) {
          if (upstream.readyState !== WS_OPEN) break
          try {
            upstream.send(item.data, { binary: item.isBinary })
          } catch {
            break
          }
        }
      })

      upstream.on('message', (data: unknown, isBinary?: boolean) => {
        if (clientWs.readyState !== WS_OPEN) return
        try {
          clientWs.send(data, { binary: isBinary === true })
        } catch {
          // ignore
        }
      })

      upstream.on('close', (code?: number, reason?: unknown) => {
        cleanup()
        if (clientClosed || clientWs.readyState !== WS_OPEN) return
        const closeCode = normalizeCloseCode(typeof code === 'number' ? code : 1001)
        try {
          clientWs.close(closeCode, truncateUtf8Reason(reason))
        } catch {
          // ignore
        }
      })

      upstream.on('error', () => {
        cleanup()
        if (!clientClosed && clientWs.readyState === WS_OPEN) {
          try {
            clientWs.close(1011, 'Upstream error')
          } catch {
            // ignore
          }
        }
      })
    })
  }

  async function handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    let pathname = '/'
    let search = ''
    try {
      const parsed = new URL(req.url ?? '/', 'http://localhost')
      pathname = parsed.pathname
      search = parsed.search
    } catch {
      rejectUpgrade(socket, 400, 'Bad Request')
      return
    }

    if (!config.auth.isAllowedOrigin(req, true)) {
      rejectUpgrade(socket, 403, 'Forbidden')
      return
    }

    if (pathname === '/api/events') {
      if (!config.auth.isAuthenticated(req)) {
        rejectUpgrade(socket, 401, 'Unauthorized')
        return
      }
      wss.handleUpgrade(req, socket, head, (ws) => attachEventClient(ws))
      return
    }

    if (pathname.startsWith('/api/proxy/')) {
      if (!config.auth.isAuthenticated(req)) {
        rejectUpgrade(socket, 401, 'Unauthorized')
        return
      }
      const route = parseProxyRoute(pathname)
      if (!route) {
        rejectUpgrade(socket, 400, 'Bad Request')
        return
      }
      if (!isProxyPortAllowed(config, route.kind, route.port, discoveredVdPorts)) {
        rejectUpgrade(socket, 403, 'Forbidden')
        return
      }
      proxyWsUpgrade(req, socket, head, route.port, route.rest, search)
      return
    }

    rejectUpgrade(socket, 404, 'Not Found')
  }

  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!req.url) throw new HttpError(400, 'Missing URL')
    let parsedUrl: URL
    try {
      parsedUrl = new URL(req.url, 'http://localhost')
    } catch {
      throw new HttpError(400, 'Invalid URL')
    }
    const method = (req.method ?? 'GET').toUpperCase()
    const pathname = parsedUrl.pathname
    const search = parsedUrl.search

    setBaseHeaders(res)

    if (method === 'POST' || method === 'PUT' || method === 'DELETE' || method === 'PATCH') {
      if (!config.auth.isAllowedOrigin(req)) {
        sendError(res, 403, 'Origin not allowed')
        return
      }
    }

    // ---- health / auth -----------------------------------------------------
    if (pathname === '/api/health' && method === 'GET') {
      let chromium: unknown = null
      if (typeof config.getChromiumStatus === 'function') {
        try {
          chromium = config.getChromiumStatus() ?? null
        } catch {
          chromium = null
        }
      }
      const mem = process.memoryUsage()
      sendJson(res, 200, {
        ok: true,
        runtime: 'web',
        version: config.version,
        uptimeSec: Math.max(0, Math.round((Date.now() - startedAt) / 1000)),
        memoryMb: {
          rss: Math.round((mem.rss / (1024 * 1024)) * 10) / 10,
          heapUsed: Math.round((mem.heapUsed / (1024 * 1024)) * 10) / 10,
        },
        chromium,
      })
      return
    }

    if (pathname === '/api/auth/status' && method === 'GET') {
      sendJson(res, 200, { authenticated: config.auth.isAuthenticated(req) })
      return
    }

    if (pathname === '/api/auth/login' && method === 'POST') {
      const ip = config.auth.getClientIp(req)
      const limit = config.auth.checkRateLimit(ip)
      if (!limit.allowed) {
        req.resume()
        res.setHeader('Retry-After', String(limit.retryAfterSec))
        sendJson(res, 429, {
          ok: false,
          error: 'Too many failed login attempts',
          retryAfterSec: limit.retryAfterSec,
        })
        return
      }
      const body = await readJsonObject(req, MAX_SMALL_JSON_BYTES)
      const token = typeof body.token === 'string' ? body.token : ''
      if (!config.auth.verifyToken(token)) {
        config.auth.recordFailedLogin(ip)
        sendError(res, 401, 'Invalid token')
        return
      }
      config.auth.recordSuccessfulLogin(ip)
      res.setHeader(
        'Set-Cookie',
        config.auth.createSessionCookie(config.auth.shouldUseSecureCookie(req)),
      )
      sendJson(res, 200, { ok: true })
      return
    }

    if (pathname === '/api/auth/logout' && method === 'POST') {
      res.setHeader(
        'Set-Cookie',
        config.auth.clearSessionCookie(config.auth.shouldUseSecureCookie(req)),
      )
      sendJson(res, 200, { ok: true })
      return
    }

    // ---- RPC ---------------------------------------------------------------
    if (pathname === '/api/rpc' && method === 'POST') {
      if (!requireAuth(req, res, config.auth)) return
      const body = await readJsonObject(req, MAX_RPC_BYTES)
      const channel = typeof body.channel === 'string' ? body.channel : ''
      if (!channel) throw new HttpError(400, 'Missing IPC channel')
      const argsRaw = body.args === undefined ? [] : body.args
      if (!Array.isArray(argsRaw)) throw new HttpError(400, 'RPC args must be an array')
      const args = decodeRpcValue(argsRaw) as unknown[]
      const rpcId =
        typeof body.rpcId === 'string' && RPC_ID_RE.test(body.rpcId)
          ? body.rpcId
          : null
      const entry = getOrStartRpcJob(rpcId, channel, args)
      if (entry.status === 'done') {
        sendJson(res, 200, entry.encodedPayload)
        return
      }
      if (!res.headersSent) {
        setBaseHeaders(res)
        res.setHeader('Cache-Control', 'no-store')
        res.setHeader('X-Accel-Buffering', 'no')
      }
      let keepaliveTimer: NodeJS.Timeout | null = null
      const stopKeepalive = (): void => {
        if (keepaliveTimer !== null) {
          clearInterval(keepaliveTimer)
          rpcKeepaliveTimers.delete(keepaliveTimer)
          keepaliveTimer = null
        }
      }
      const onReqClose = (): void => {
        if (!req.complete || req.aborted) stopKeepalive()
      }
      const onResClose = (): void => {
        stopKeepalive()
      }
      req.on('close', onReqClose)
      res.on('close', onResClose)
      keepaliveTimer = setInterval(() => {
        if (res.writableEnded || res.destroyed) return
        if (!res.headersSent) {
          res.statusCode = 200
          res.setHeader('Content-Type', 'application/json; charset=utf-8')
          res.setHeader('Cache-Control', 'no-store')
          res.setHeader('X-Accel-Buffering', 'no')
          res.flushHeaders?.()
        }
        if (res.writableEnded || res.destroyed) return
        try {
          res.write(' ')
        } catch {
          stopKeepalive()
        }
      }, rpcKeepaliveIntervalMs)
      keepaliveTimer.unref?.()
      rpcKeepaliveTimers.add(keepaliveTimer)
      try {
        const encodedPayload = await entry.promise
        stopKeepalive()
        if (res.writableEnded || res.destroyed) return
        if (res.headersSent) {
          res.write(JSON.stringify(encodedPayload))
          res.end()
        } else {
          sendJson(res, 200, encodedPayload)
        }
      } finally {
        stopKeepalive()
        req.off('close', onReqClose)
        res.off('close', onResClose)
      }
      return
    }

    if (pathname.startsWith('/api/rpc/result/') && method === 'GET') {
      if (!requireAuth(req, res, config.auth)) return
      let rpcId: string
      try {
        rpcId = decodeURIComponent(pathname.slice('/api/rpc/result/'.length))
      } catch {
        throw new HttpError(400, 'Invalid rpcId')
      }
      if (!RPC_ID_RE.test(rpcId)) {
        sendError(res, 400, 'Invalid rpcId')
        return
      }
      pruneExpiredRpcJobs()
      const entry = rpcJobs.get(rpcId)
      if (!entry) {
        sendError(res, 404, 'RPC result not found')
        return
      }
      if (entry.status === 'pending') {
        sendJson(res, 200, { ok: true, status: 'pending' })
        return
      }
      sendJson(res, 200, { ok: true, status: 'done', payload: entry.encodedPayload })
      return
    }

    // ---- interactive dialog response --------------------------------------
    if (pathname === '/api/dialog/respond' && method === 'POST') {
      if (!requireAuth(req, res, config.auth)) return
      const body = await readJsonObject(req, MAX_SMALL_JSON_BYTES)
      const reqId = typeof body.reqId === 'string' ? body.reqId : ''
      if (!reqId) throw new HttpError(400, 'Missing reqId')
      const resolved = resolvePendingDialog(reqId, body.result)
      if (!resolved) {
        sendError(res, 404, 'No pending dialog')
        return
      }
      sendJson(res, 200, { ok: true })
      return
    }

    // ---- uploads -----------------------------------------------------------
    if (pathname === '/api/upload' && method === 'POST') {
      if (!requireAuth(req, res, config.auth)) return
      const rawFilename = getHeader(req, 'x-filename')
      const jobs: Array<{ name: string; bytes: Buffer }> = []
      if (rawFilename !== null) {
        const bytes = await readBody(req, MAX_UPLOAD_FILE_BYTES)
        jobs.push({ name: decodeHeaderFilename(rawFilename), bytes })
      } else {
        const body = await readJsonObject(req, MAX_UPLOAD_JSON_BYTES)
        if (!Array.isArray(body.files)) throw new HttpError(400, 'Expected files array')
        for (const item of body.files) {
          if (!item || typeof item !== 'object' || Array.isArray(item)) {
            throw new HttpError(400, 'Invalid file entry')
          }
          const entry = item as Record<string, unknown>
          if (typeof entry.name !== 'string' || typeof entry.b64 !== 'string') {
            throw new HttpError(400, 'Invalid file entry')
          }
          if (entry.b64.length > Math.ceil((MAX_UPLOAD_FILE_BYTES * 4) / 3) + 8) {
            throw new HttpError(413, 'File too large')
          }
          const bytes = Buffer.from(entry.b64, 'base64')
          if (bytes.length > MAX_UPLOAD_FILE_BYTES) throw new HttpError(413, 'File too large')
          jobs.push({ name: entry.name, bytes })
        }
      }

      const paths: string[] = []
      if (jobs.length > 0) {
        const uploadRoot = resolve(config.dataRoot, 'tmp-uploads')
        const uploadDir = resolve(uploadRoot, randomUUID())
        mkdirSync(uploadDir, { recursive: true, mode: 0o700 })
        for (const job of jobs) {
          const safeName = sanitizeFilename(job.name)
          const target = resolve(uploadDir, safeName)
          if (!isWithin(uploadDir, target) || dirname(target) !== uploadDir) {
            throw new HttpError(400, 'Invalid filename')
          }
          writeFileSync(target, job.bytes, { mode: 0o600 })
          paths.push(target)
        }
      }
      sendJson(res, 200, { ok: true, paths })
      return
    }

    // ---- downloads ---------------------------------------------------------
    if (pathname.startsWith('/api/download/') && (method === 'GET' || method === 'HEAD')) {
      if (!requireAuth(req, res, config.auth)) return
      let token: string
      try {
        token = decodeURIComponent(pathname.slice('/api/download/'.length))
      } catch {
        throw new HttpError(400, 'Invalid download token')
      }
      const entry = lookupDownload(token)
      if (!entry) {
        sendError(res, 404, 'Download not found')
        return
      }
      let st: ReturnType<typeof statSync>
      try {
        st = statSync(entry.filePath)
      } catch {
        sendError(res, 404, 'Download not found')
        return
      }
      if (!st.isFile()) {
        sendError(res, 404, 'Download not found')
        return
      }
      setBaseHeaders(res)
      res.statusCode = 200
      res.setHeader('Content-Type', 'application/octet-stream')
      res.setHeader('Content-Length', String(st.size))
      res.setHeader('Cache-Control', 'no-store')
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${headerSafeAsciiFilename(entry.fileName)}"; filename*=UTF-8''${rfc5987Encode(entry.fileName)}`,
      )
      if (method === 'HEAD') {
        res.end()
        return
      }
      const stream = createReadStream(entry.filePath)
      stream.on('error', () => {
        if (!res.headersSent) sendError(res, 500, 'Failed to read download')
        else res.destroy()
      })
      stream.pipe(res)
      return
    }

    // ---- filesystem picker + mkdir ----------------------------------------
    if (pathname === '/api/fs/list' && method === 'GET') {
      if (!requireAuth(req, res, config.auth)) return
      const requested = parsedUrl.searchParams.get('path')
      const currentPath = resolveUserPath(requested)
      let dirents
      try {
        dirents = await readdir(currentPath, { withFileTypes: true })
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code
        if (code === 'ENOENT') throw new HttpError(404, 'Directory not found')
        if (code === 'ENOTDIR') throw new HttpError(400, 'Not a directory')
        if (code === 'EACCES' || code === 'EPERM') throw new HttpError(403, 'Permission denied')
        throw new HttpError(400, 'Unable to list directory')
      }
      const entries: Array<{ name: string; path: string; isDirectory: boolean }> = []
      for (const dirent of dirents) {
        const fullPath = join(currentPath, dirent.name)
        let isDirectory = dirent.isDirectory()
        if (dirent.isSymbolicLink()) {
          try {
            const st = await statPromise(fullPath)
            isDirectory = st.isDirectory()
          } catch {
            isDirectory = false
          }
        }
        entries.push({ name: dirent.name, path: fullPath, isDirectory })
      }
      entries.sort((a, b) => {
        if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1
        return a.name.localeCompare(b.name)
      })
      const parent = dirname(currentPath)
      sendJson(res, 200, {
        ok: true,
        currentPath,
        parentPath: parent === currentPath ? null : parent,
        entries,
      })
      return
    }

    if (pathname === '/api/fs/mkdir' && method === 'POST') {
      if (!requireAuth(req, res, config.auth)) return
      const body = await readJsonObject(req, MAX_SMALL_JSON_BYTES)
      if (typeof body.parentPath !== 'string' || typeof body.name !== 'string') {
        throw new HttpError(400, 'parentPath and name are required')
      }
      const name = body.name.trim()
      if (
        !name ||
        name === '.' ||
        name === '..' ||
        name.includes('/') ||
        name.includes('\\') ||
        name.includes('\0')
      ) {
        throw new HttpError(400, 'Invalid directory name')
      }
      const parentPath = resolveUserPath(body.parentPath)
      try {
        const pst = statSync(parentPath)
        if (!pst.isDirectory()) throw new HttpError(400, 'Parent is not a directory')
      } catch (err) {
        if (err instanceof HttpError) throw err
        throw new HttpError(404, 'Parent directory not found')
      }
      const target = resolve(parentPath, name)
      if (dirname(target) !== resolve(parentPath)) throw new HttpError(400, 'Invalid directory path')
      try {
        mkdirSync(target, { recursive: false })
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code
        if (code === 'EEXIST') {
          try {
            if (!statSync(target).isDirectory()) throw new HttpError(409, 'Path already exists as a file')
          } catch (inner) {
            if (inner instanceof HttpError) throw inner
            throw new HttpError(400, 'Unable to create directory')
          }
        } else if (code === 'EACCES' || code === 'EPERM') {
          throw new HttpError(403, 'Permission denied')
        } else {
          throw new HttpError(400, 'Unable to create directory')
        }
      }
      sendJson(res, 200, { ok: true, path: target })
      return
    }

    // ---- OAuth loopback callback relay ------------------------------------
    if (pathname === '/api/oauth/relay-callback' && method === 'POST') {
      if (!requireAuth(req, res, config.auth)) return
      const body = await readJsonObject(req, MAX_SMALL_JSON_BYTES)
      if (typeof body.callbackUrl !== 'string' || body.callbackUrl.length === 0) {
        throw new HttpError(400, 'callbackUrl is required')
      }
      let callbackUrl: URL
      try {
        callbackUrl = new URL(body.callbackUrl)
      } catch {
        throw new HttpError(400, 'Invalid callbackUrl')
      }
      if (callbackUrl.protocol !== 'http:') throw new HttpError(400, 'Callback URL must use http')
      if (callbackUrl.username || callbackUrl.password) {
        throw new HttpError(400, 'Callback URL must not contain credentials')
      }
      const hostname = callbackUrl.hostname.toLowerCase()
      if (hostname !== '127.0.0.1' && hostname !== 'localhost') {
        throw new HttpError(400, 'Callback URL must target loopback')
      }
      if (!callbackUrl.port) throw new HttpError(400, 'Callback URL must include a port')
      const callbackPort = Number(callbackUrl.port)
      if (
        !/^\d+$/.test(callbackUrl.port) ||
        !Number.isInteger(callbackPort) ||
        callbackPort < 1024 ||
        callbackPort > 65535
      ) {
        throw new HttpError(400, 'Callback port must be between 1024 and 65535')
      }
      if (callbackPort === boundPort) {
        throw new HttpError(403, 'Callback URL cannot target the WebUI server')
      }
      if (typeof config.isAllowedOAuthCallbackPort === 'function') {
        let allowed = false
        try {
          allowed = config.isAllowedOAuthCallbackPort(callbackPort) === true
        } catch {
          allowed = false
        }
        if (!allowed) throw new HttpError(403, 'Callback port is not allowlisted')
      }
      const target = `http://127.0.0.1:${callbackPort}${callbackUrl.pathname}${callbackUrl.search}`
      let upstreamStatus: number
      try {
        const upstream = await fetch(target, {
          method: 'GET',
          redirect: 'manual',
          signal: AbortSignal.timeout(10_000),
        })
        upstreamStatus = upstream.status
        try {
          await upstream.body?.cancel()
        } catch {
          // ignore body cancellation errors
        }
      } catch {
        sendError(res, 502, 'OAuth callback unreachable')
        return
      }
      sendJson(res, 200, { ok: true, status: upstreamStatus })
      return
    }

    // ---- loopback preview proxies ----------------------------------------
    if (pathname.startsWith('/api/proxy/')) {
      if (!requireAuth(req, res, config.auth)) return
      const route = parseProxyRoute(pathname)
      if (!route) throw new HttpError(400, 'Invalid proxy route')
      if (!isProxyPortAllowed(config, route.kind, route.port, discoveredVdPorts)) {
        sendError(res, 403, 'Proxy port is not allowlisted')
        return
      }
      proxyHttpRequest(req, res, route.port, route.rest, search)
      return
    }

    // ---- unknown API routes ----------------------------------------------
    if (pathname.startsWith('/api/')) {
      sendError(res, 404, 'Not found')
      return
    }

    // ---- static SPA -------------------------------------------------------
    if (method !== 'GET' && method !== 'HEAD') {
      sendError(res, 405, 'Method not allowed')
      return
    }
    await serveStatic(req, res, pathname, config.rendererDir, method === 'HEAD')
  }

  const server = http.createServer((req, res) => {
    void handleRequest(req, res).catch((err: unknown) => {
      if (res.headersSent) {
        try {
          res.destroy()
        } catch {
          // ignore
        }
        return
      }
      if (err instanceof HttpError) {
        if (err.headers) for (const [k, v] of Object.entries(err.headers)) res.setHeader(k, v)
        sendError(res, err.status, err.message)
        return
      }
      console.error(
        '[web-server] request failed:',
        err instanceof Error ? err.message : String(err),
      )
      sendError(res, 500, 'Internal server error')
    })
  })
  server.requestTimeout = 0
  server.headersTimeout = 60_000

  server.on('upgrade', (req, socket, head) => {
    void handleUpgrade(req, socket as Duplex, head).catch(() => {
      rejectUpgrade(socket as Duplex, 500, 'Internal Server Error')
    })
  })

  await new Promise<void>((resolveListen, rejectListen) => {
    const onError = (err: Error): void => {
      server.off('listening', onListening)
      rejectListen(err)
    }
    const onListening = (): void => {
      server.off('error', onError)
      resolveListen()
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(config.port, config.host)
  })

  const address = server.address()
  if (address && typeof address === 'object') boundPort = address.port
  const hostForUrl = config.host.includes(':') ? `[${config.host}]` : config.host
  const url = `http://${hostForUrl}:${boundPort}`

  server.on('error', (err: Error) => {
    if (!closing) console.error('[web-server] server error:', err.message)
  })

  async function close(): Promise<void> {
    if (closing) return
    closing = true
    clearInterval(keepalive)
    for (const timer of rpcKeepaliveTimers) clearInterval(timer)
    rpcKeepaliveTimers.clear()
    rpcJobs.clear()
    cancelAllPendingDialogs()
    setEventBroadcaster(null)
    setDialogRequestHandler(null)
    for (const ws of eventClients) {
      try {
        ws.terminate?.()
      } catch {
        // ignore
      }
    }
    eventClients.clear()
    for (const upstream of proxyUpstreams) {
      try {
        upstream.terminate?.()
      } catch {
        // ignore
      }
    }
    proxyUpstreams.clear()
    try {
      wss.close()
    } catch {
      // ignore
    }
    await new Promise<void>((resolveClose) => {
      server.close(() => resolveClose())
      server.closeAllConnections?.()
    })
  }

  return {
    host: config.host,
    port: boundPort,
    url,
    baseUrl: url,
    server,
    wss,
    auth: config.auth,
    address: () => ({ host: config.host, port: boundPort }),
    close,
  }
}

export const startHttpServer = startWebServer
export const createWebServer = startWebServer
export const createHttpServer = startWebServer

async function serveStatic(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  rendererDir: string,
  headOnly: boolean,
): Promise<void> {
  let decodedPath: string
  try {
    decodedPath = decodeURIComponent(pathname)
  } catch {
    sendError(res, 400, 'Invalid path')
    return
  }
  if (decodedPath.includes('\0')) {
    sendError(res, 400, 'Invalid path')
    return
  }
  const root = resolve(rendererDir)
  const target = resolve(root, `.${decodedPath}`)
  if (!isWithin(root, target)) {
    sendError(res, 403, 'Forbidden')
    return
  }

  let filePath = target
  let fileStat: ReturnType<typeof statSync> | null = null
  let isAssetsPath = relative(root, target).split(sep).join('/').startsWith('assets/')
  try {
    const st = statSync(filePath)
    if (st.isFile()) fileStat = st
  } catch {
    fileStat = null
  }

  if (!fileStat) {
    // SPA fallback for every non-/api/ route (including hashed assets that no
    // longer exist after an update, matching Electron's loadFile behavior).
    isAssetsPath = false
    filePath = join(root, 'index.html')
    try {
      const st = statSync(filePath)
      if (st.isFile()) fileStat = st
    } catch {
      fileStat = null
    }
  }

  if (!fileStat) {
    sendError(res, 404, 'Not found')
    return
  }

  const contentType = contentTypeFor(filePath)
  setBaseHeaders(res)
  res.statusCode = 200
  res.setHeader('Content-Type', contentType)
  if (isAssetsPath) {
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable')
  } else {
    res.setHeader('Cache-Control', 'no-cache')
  }
  const acceptEncoding = (getHeader(req, 'accept-encoding') ?? '').toLowerCase()
  const compressible =
    contentType.startsWith('text/') ||
    contentType.includes('application/javascript') ||
    contentType.includes('application/json') ||
    contentType.includes('image/svg+xml') ||
    contentType.includes('application/wasm')
  const shouldGzip =
    !headOnly && fileStat.size >= 1024 && acceptEncoding.includes('gzip') && compressible
  if (shouldGzip) {
    res.setHeader('Content-Encoding', 'gzip')
    res.setHeader('Vary', 'Accept-Encoding')
  } else {
    res.setHeader('Content-Length', String(fileStat.size))
  }
  if (headOnly) {
    res.end()
    return
  }
  const stream = createReadStream(filePath)
  stream.on('error', () => {
    if (!res.headersSent) sendError(res, 500, 'Failed to read file')
    else res.destroy()
  })
  if (shouldGzip) {
    const gzip = createGzip()
    gzip.on('error', () => res.destroy())
    stream.pipe(gzip).pipe(res)
  } else {
    stream.pipe(res)
  }
  // Ensure the incoming request body (if any) is drained even for static GETs.
  req.resume()
}


export default { startWebServer, startHttpServer, createWebServer, createHttpServer }
