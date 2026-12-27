/**
 * WebUI authentication, signed session cookies and Origin/CSRF checks.
 *
 * The HTTP server exposes the whole desktop IPC surface, so every request is
 * authenticated with either the generated access token (`Authorization:
 * Bearer`) or a short-lived signed `fatiao_session` cookie. State-changing
 * requests and WebSocket upgrades additionally require same-host Origin.
 */
import { createHmac, createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import type { IncomingMessage } from 'node:http'

const TOKEN_FILE = '.web-token'
const COOKIE_NAME = 'fatiao_session'
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000
const LOGIN_WINDOW_MS = 5 * 60 * 1000
const MAX_FAILED_LOGINS = 10
const HEX_64 = /^[0-9a-fA-F]{64}$/

type HeaderValue = string | string[] | undefined
type HeaderMap = Record<string, HeaderValue>
export interface WebAuthRequest {
  method?: string
  headers?: HeaderMap
  socket?: { remoteAddress?: string; encrypted?: boolean }
  connection?: { encrypted?: boolean }
}

export interface LoginRateLimit {
  allowed: boolean
  retryAfterSec: number
}

export interface WebAuthController {
  readonly token: string
  readonly generated: boolean
  readonly tokenFilePath: string

  verifyToken(candidate: string): boolean

  /** Issue a fresh signed cookie value: v1.<expMs>.<nonce>.<sigHex>. */
  createSessionCookieValue(now?: number): string
  /** Verify a signed cookie value. */
  verifySessionCookie(value: string, now?: number): boolean
  /** Read the fatiao_session value from a request. */
  getSessionCookie(req: WebAuthRequest | IncomingMessage): string | null
  /** Whether a request carries a valid session cookie or Bearer token. */
  isAuthenticated(req: WebAuthRequest | IncomingMessage): boolean
  shouldUseSecureCookie(req: WebAuthRequest | IncomingMessage): boolean
  /** Full Set-Cookie header value for a newly issued session. */
  createSessionCookie(secure?: boolean, now?: number): string
  /** Full Set-Cookie header value that clears the session. */
  clearSessionCookie(secure?: boolean): string
  issueSessionCookie(secure?: boolean, now?: number): string
  clearSessionCookieHeader(secure?: boolean): string

  checkRateLimit(ip: string, now?: number): LoginRateLimit
  isRateLimited(ip: string, now?: number): boolean
  retryAfterSec(ip: string, now?: number): number
  recordFailedLogin(ip: string, now?: number): void
  recordSuccessfulLogin(ip: string): void

  isAllowedOrigin(req: WebAuthRequest | IncomingMessage, isUpgrade?: boolean): boolean
  getClientIp(req: WebAuthRequest | IncomingMessage): string
}

function getHeader(headers: HeaderMap | undefined, name: string): string | null {
  if (!headers) return null
  const wanted = name.toLowerCase()
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() !== wanted) continue
    const value = headers[key]
    if (Array.isArray(value)) {
      const first = value.find((v) => typeof v === 'string' && v.length > 0)
      return first ?? null
    }
    return typeof value === 'string' ? value : null
  }
  return null
}

function atomicWritePrivate(filePath: string, contents: string): void {
  const tempPath = `${filePath}.tmp-${process.pid}-${randomBytes(8).toString('hex')}`
  let fd: number | null = null
  try {
    fd = openSync(tempPath, 'wx', 0o600)
    writeFileSync(fd, contents, { encoding: 'utf8' })
    try {
      chmodSync(tempPath, 0o600)
    } catch {
      // best effort
    }
    closeSync(fd)
    fd = null
    renameSync(tempPath, filePath)
    try {
      chmodSync(filePath, 0o600)
    } catch {
      // best effort
    }
  } catch (err) {
    if (fd !== null) {
      try {
        closeSync(fd)
      } catch {
        // ignore
      }
    }
    try {
      if (existsSync(tempPath)) unlinkSync(tempPath)
    } catch {
      // ignore
    }
    throw err
  }
}

function readOrCreateToken(dataRoot: string): { token: string; generated: boolean; tokenFilePath: string } {
  if (!dataRoot || typeof dataRoot !== 'string') throw new Error('dataRoot is required')
  mkdirSync(dataRoot, { recursive: true })
  const tokenFilePath = join(dataRoot, TOKEN_FILE)

  let existing: string | null = null
  try {
    existing = readFileSync(tokenFilePath, 'utf8').trim()
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
  }
  if (existing && existing.length > 0) {
    try {
      chmodSync(tokenFilePath, 0o600)
    } catch {
      // best effort
    }
    return { token: existing, generated: false, tokenFilePath }
  }

  const token = randomBytes(32).toString('hex')
  try {
    atomicWritePrivate(tokenFilePath, token)
    return { token, generated: true, tokenFilePath }
  } catch (err) {
    // Losing a concurrent creation race is fine as long as the winner wrote a token.
    try {
      if (existsSync(tokenFilePath)) {
        const raced = readFileSync(tokenFilePath, 'utf8').trim()
        if (raced.length > 0) return { token: raced, generated: false, tokenFilePath }
      }
    } catch {
      // fall through to original error
    }
    throw err
  }
}

function getRequestPath(req: WebAuthRequest): string | null {
  return getHeader(req.headers, 'cookie')
}

export function initWebAuth(dataRoot: string, envToken?: string): WebAuthController {
  const explicit =
    typeof envToken === 'string' && envToken.length > 0
      ? envToken
      : typeof process.env.FATIAO_WEB_TOKEN === 'string' && process.env.FATIAO_WEB_TOKEN.length > 0
        ? process.env.FATIAO_WEB_TOKEN
        : ''

  const tokenFilePath = join(dataRoot, TOKEN_FILE)
  let token: string
  let generated = false
  if (explicit.length > 0) {
    token = explicit
  } else {
    const loaded = readOrCreateToken(dataRoot)
    token = loaded.token
    generated = loaded.generated
  }

  const expectedTokenHash = createHash('sha256').update(token, 'utf8').digest()
  const sessionKey = createHmac('sha256', token).update('fatiao-webui-session-v1').digest()
  const failures = new Map<string, number[]>()

  function verifyToken(candidate: string): boolean {
    if (typeof candidate !== 'string' || candidate.length === 0) return false
    const candidateHash = createHash('sha256').update(candidate, 'utf8').digest()
    try {
      return timingSafeEqual(candidateHash, expectedTokenHash)
    } catch {
      return false
    }
  }

  function signPayload(payload: string): string {
    return createHmac('sha256', sessionKey).update(payload, 'utf8').digest('hex')
  }

  function createSessionCookieValue(now: number = Date.now()): string {
    const expMs = Math.floor(now + SESSION_TTL_MS)
    const nonce = randomBytes(16).toString('hex')
    const payload = `v1.${expMs}.${nonce}`
    return `${payload}.${signPayload(payload)}`
  }

  function verifySessionCookie(value: string, now: number = Date.now()): boolean {
    if (typeof value !== 'string' || value.length === 0 || value.length > 4096) return false
    const parts = value.split('.')
    if (parts.length !== 4) return false
    const [version, expRaw, nonce, sigHex] = parts
    if (version !== 'v1' || !/^\d{1,16}$/.test(expRaw)) return false
    if (!nonce || nonce.length > 128) return false
    if (!/^[0-9a-fA-F]{64}$/.test(sigHex)) return false
    const expMs = Number(expRaw)
    if (!Number.isSafeInteger(expMs) || expMs <= now) return false

    const expected = Buffer.from(signPayload(`v1.${expRaw}.${nonce}`), 'hex')
    const supplied = Buffer.from(sigHex, 'hex')
    if (expected.length !== supplied.length) return false
    try {
      return timingSafeEqual(expected, supplied)
    } catch {
      return false
    }
  }

  function getSessionCookie(req: WebAuthRequest | IncomingMessage): string | null {
    const cookieHeader = getRequestPath(req as WebAuthRequest)
    if (!cookieHeader) return null
    for (const part of cookieHeader.split(';')) {
      const trimmed = part.trim()
      if (!trimmed) continue
      const eq = trimmed.indexOf('=')
      if (eq <= 0) continue
      const name = trimmed.slice(0, eq).trim()
      if (name !== COOKIE_NAME) continue
      const value = trimmed.slice(eq + 1).trim()
      return value.length > 0 ? value : null
    }
    return null
  }

  function getBearer(req: WebAuthRequest | IncomingMessage): string | null {
    const header = getHeader((req as WebAuthRequest).headers, 'authorization')
    if (!header) return null
    const match = /^Bearer[ \t]+(.+)$/i.exec(header.trim())
    if (!match) return null
    const candidate = match[1].trim()
    return candidate.length > 0 ? candidate : null
  }

  function isAuthenticated(req: WebAuthRequest | IncomingMessage): boolean {
    const cookie = getSessionCookie(req)
    if (cookie && verifySessionCookie(cookie)) return true
    const bearer = getBearer(req)
    return bearer !== null && verifyToken(bearer)
  }

  function shouldUseSecureCookie(req: WebAuthRequest | IncomingMessage): boolean {
    const request = req as WebAuthRequest
    if (request.socket?.encrypted === true || request.connection?.encrypted === true) return true
    const proto = getHeader(request.headers, 'x-forwarded-proto')
    if (!proto) return false
    return proto.split(',')[0]!.trim().toLowerCase() === 'https'
  }

  function cookieAttributes(secure: boolean): string {
    return `HttpOnly; SameSite=Lax; Path=/${secure ? '; Secure' : ''}`
  }

  function createSessionCookie(secure = false, now: number = Date.now()): string {
    const value = createSessionCookieValue(now)
    return `${COOKIE_NAME}=${value}; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}; ${cookieAttributes(secure)}`
  }

  function clearSessionCookie(secure = false): string {
    return `${COOKIE_NAME}=; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; ${cookieAttributes(secure)}`
  }

  function pruneFailures(ip: string, now: number): number[] {
    const key = ip || 'unknown'
    const existing = failures.get(key)
    if (!existing) return []
    const cutoff = now - LOGIN_WINDOW_MS
    const fresh = existing.filter((t) => t > cutoff)
    if (fresh.length === 0) failures.delete(key)
    else failures.set(key, fresh)
    return fresh
  }

  function checkRateLimit(ip: string, now: number = Date.now()): LoginRateLimit {
    const arr = pruneFailures(ip, now)
    if (arr.length < MAX_FAILED_LOGINS) return { allowed: true, retryAfterSec: 0 }
    const oldest = arr[arr.length - MAX_FAILED_LOGINS] ?? arr[0]!
    const retryAfterSec = Math.max(1, Math.ceil((oldest + LOGIN_WINDOW_MS - now) / 1000))
    return { allowed: false, retryAfterSec }
  }

  function recordFailedLogin(ip: string, now: number = Date.now()): void {
    const key = ip || 'unknown'
    const arr = pruneFailures(key, now)
    arr.push(now)
    failures.set(key, arr)
    if (failures.size > 4096) {
      for (const existingIp of failures.keys()) pruneFailures(existingIp, now)
    }
  }

  function recordSuccessfulLogin(ip: string): void {
    failures.delete(ip || 'unknown')
  }

  function isAllowedOrigin(req: WebAuthRequest | IncomingMessage, isUpgrade = false): boolean {
    const request = req as WebAuthRequest
    const method = typeof request.method === 'string' ? request.method.toUpperCase() : 'GET'
    const upgradeHeader = getHeader(request.headers, 'upgrade')
    const upgrade = isUpgrade || (typeof upgradeHeader === 'string' && upgradeHeader.length > 0)
    const stateChanging = method === 'POST' || method === 'PUT' || method === 'DELETE' || method === 'PATCH'
    if (!stateChanging && !upgrade) return true

    const originRaw = getHeader(request.headers, 'origin')
    // Non-browser clients (curl, local RPC bridge) send no Origin header.
    if (originRaw === null || originRaw === '') return true

    let origin: URL
    try {
      origin = new URL(originRaw)
    } catch {
      return false
    }
    if (origin.protocol !== 'http:' && origin.protocol !== 'https:') return false
    if (origin.username || origin.password) return false
    if (origin.pathname !== '/' || origin.search !== '' || origin.hash !== '') return false

    const allowRaw = process.env.FATIAO_WEB_ALLOWED_ORIGINS ?? ''
    if (allowRaw.trim().length > 0) {
      for (const entry of allowRaw.split(',')) {
        const trimmed = entry.trim()
        if (!trimmed) continue
        try {
          const allowed = new URL(trimmed)
          if (allowed.protocol !== 'http:' && allowed.protocol !== 'https:') continue
          if (origin.origin.toLowerCase() === allowed.origin.toLowerCase()) return true
        } catch {
          if (origin.host.toLowerCase() === trimmed.replace(/\/+$/, '').toLowerCase()) return true
        }
      }
    }

    const forwardedHost = getHeader(request.headers, 'x-forwarded-host')
    const hostHeader = getHeader(request.headers, 'host')
    const rawHost = (forwardedHost && forwardedHost.length > 0 ? forwardedHost : hostHeader) ?? ''
    const requestHost = rawHost.split(',')[0]!.trim().toLowerCase()
    if (!requestHost) return false
    return origin.host.toLowerCase() === requestHost
  }

  function getClientIp(req: WebAuthRequest | IncomingMessage): string {
    const request = req as WebAuthRequest
    return request.socket?.remoteAddress || 'unknown'
  }

  const controller: WebAuthController = {
    token,
    generated,
    tokenFilePath,
    verifyToken,
    createSessionCookieValue,
    verifySessionCookie,
    getSessionCookie,
    isAuthenticated,
    shouldUseSecureCookie,
    createSessionCookie,
    clearSessionCookie,
    issueSessionCookie: createSessionCookie,
    clearSessionCookieHeader: clearSessionCookie,
    checkRateLimit,
    isRateLimited: (ip: string, now?: number) => !checkRateLimit(ip, now).allowed,
    retryAfterSec: (ip: string, now?: number) => checkRateLimit(ip, now).retryAfterSec,
    recordFailedLogin,
    recordSuccessfulLogin,
    isAllowedOrigin,
    getClientIp,
  }
  activeAuth = controller
  return controller
}

// Module-level convenience wrappers for callers that keep the most recently
// initialised WebAuth controller as ambient state (mirrors nodeSafeStorage).
let activeAuth: WebAuthController | null = null

export function setActiveWebAuth(auth: WebAuthController | null): void {
  activeAuth = auth
}

export function verifyToken(candidate: string): boolean {
  return activeAuth ? activeAuth.verifyToken(candidate) : false
}

export function verifySessionCookie(value: string, now?: number): boolean {
  return activeAuth ? activeAuth.verifySessionCookie(value, now) : false
}

export function isAuthenticated(req: WebAuthRequest | IncomingMessage): boolean {
  return activeAuth ? activeAuth.isAuthenticated(req) : false
}

export function isAllowedOrigin(req: WebAuthRequest | IncomingMessage, isUpgrade?: boolean): boolean {
  return activeAuth ? activeAuth.isAllowedOrigin(req, isUpgrade) : false
}

export function createSessionCookieValue(now?: number): string {
  if (!activeAuth) throw new Error('WebAuth is not initialised')
  return activeAuth.createSessionCookieValue(now)
}

export function createSessionCookie(secure?: boolean, now?: number): string {
  if (!activeAuth) throw new Error('WebAuth is not initialised')
  return activeAuth.createSessionCookie(secure, now)
}

export function clearSessionCookie(secure?: boolean): string {
  if (!activeAuth) throw new Error('WebAuth is not initialised')
  return activeAuth.clearSessionCookie(secure)
}

export function getSessionCookie(req: WebAuthRequest | IncomingMessage): string | null {
  return activeAuth ? activeAuth.getSessionCookie(req) : null
}

export function shouldUseSecureCookie(req: WebAuthRequest | IncomingMessage): boolean {
  return activeAuth ? activeAuth.shouldUseSecureCookie(req) : false
}

export function checkRateLimit(ip: string, now?: number): LoginRateLimit {
  return activeAuth ? activeAuth.checkRateLimit(ip, now) : { allowed: true, retryAfterSec: 0 }
}

export function recordFailedLogin(ip: string, now?: number): void {
  activeAuth?.recordFailedLogin(ip, now)
}

export function recordSuccessfulLogin(ip: string): void {
  activeAuth?.recordSuccessfulLogin(ip)
}

export function getClientIp(req: WebAuthRequest | IncomingMessage): string {
  return activeAuth ? activeAuth.getClientIp(req) : 'unknown'
}
