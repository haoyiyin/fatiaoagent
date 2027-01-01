/**
 * FatiaoAI OAuth adapter — id: 'fatiaoai-oauth'.
/**
 * FatiaoAI OAuth adapter — id: 'fatiaoai-oauth'.
 *
 * FatiaoAI sign-in is Steam-only; email/password login and Steam email binding
 * were retired. Two flows share the same server-side session payload:
 *  - `steam_ticket`: POST /api/auth/steam/ticket (local Steam session ticket,
 *    one-click sign-in / background auto-connect);
 *  - browser OAuth PKCE (`google` / `github` / `steam_web` / `browser_oauth`,
 *    the default): a loopback `http://127.0.0.1:<port>/callback` listener plus
 *    a manual callback-URL / one-time-code paste fallback, exchanged at
 *    `POST /api/auth/exchange` with the PKCE verifier (S256).
 *
 * Inference uses the OAuth `access` token directly: the local OAuth gateway
 * forwards `/oauth/v1/*` model calls with `Authorization: Bearer <accessToken>`
 * while the token never leaves the main process. Legacy v3.6.4 credentials
 * carrying a minted consumer API key (`extra.consumerApiKey`) are migrated
 * on first use: forwarded with `access` to `/oauth/v1/*`, the legacy fields
 * are stripped from the store, and the old key is revoked best-effort.
 *
 * Invariants (see AGENTS.md §7):
 *  - Tokens/keys stay in the credential store; errors are sanitized and never
 *    echo the password, Steam ticket or a minted key.
 *  - EVERY outbound request uses `redirect: 'error'`: a bearer token is never
 *    replayed to a 3xx target on another origin.
 *  - The origin is pinned and validated (`resolveFatiaoAiOrigin`): https only,
 *    except loopback http for local tests; credentials and fragments rejected.
 *  - No top-level `electron` import: the module stays importable by plain-node
 *    selfchecks. The Steam ticket helper is loaded lazily.
 *  - `globalThis.fetch` is resolved per request (not captured at module load),
 *    so offline selfchecks can stub it.
 */

import * as http from 'node:http'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { Credential } from '@earendil-works/pi-ai'
import { OAuthCredentialExpiredError, normalizeOAuthInputModalities } from '../types.js'
import type {
  FatiaoCredentialStore,
  OAuthAdapterContext,
  OAuthForwardContext,
  OAuthForwardRequest,
  OAuthInputModality,
  OAuthLoginContext,
  OAuthModelDef,
  OAuthStoredCredential,
  OAuthSubscriptionAdapter,
  QuotaSnapshot,
  QuotaWindow,
} from '../types.js'
import { getOAuthCredentialStore } from '../storeRef.js'
import { markFallbackModelList, OAUTH_LIST_MODELS_TIMEOUT_MS, sanitizeOAuthError } from './shared.js'
import { singleFlightRefresh } from './shared.js'

export const DEFAULT_FATIAOAI_ORIGIN = 'https://fatiaoai.com'
export const FATIAOAI_ORIGIN_ENV = 'FATIAO_AI_BASE_URL'

const API_TIMEOUT_MS = 15_000
const QUOTA_TIMEOUT_MS = 10_000
const LOGOUT_TIMEOUT_MS = 5_000
const REFRESH_BUFFER_MS = 120_000
const DEFAULT_EXPIRES_IN_SECONDS = 1800

/** Structural view of `workshop/steamProfile.ts#SteamTicketResult`. */
export type FatiaoSteamTicketResult = {
  ok: boolean
  ticketHex?: string
  reason?: string
}

/**
 * Reasoning-effort levels FatiaoAI's openai-completions gateway accepts. Without
 * this explicit declaration pi-ai marks `xhigh`/`max` unsupported (they require
 * explicit map entries), so `xhigh`/`max`/`ultra` silently collapsed to `high`.
 */
export const FATIAOAI_THINKING_LEVEL_MAP = Object.freeze({
  minimal: 'minimal',
  low: 'low',
  medium: 'medium',
  high: 'high',
  xhigh: 'xhigh',
  max: 'max',
} as const)

export const FATIAOAI_OPENAI_COMPAT = Object.freeze({ supportsDeveloperRole: false } as const)

const FLASH_NAME = 'DeepSeek V4.1 Flash 1214'

export const FATIAOAI_FALLBACK_MODELS: readonly OAuthModelDef[] = [
  {
    id: 'claude-sonnet-5-6',
    name: 'Claude Sonnet 5.6',
    api: 'openai-completions',
    reasoning: true,
    thinkingLevelMap: { ...FATIAOAI_THINKING_LEVEL_MAP },
    compat: { ...FATIAOAI_OPENAI_COMPAT },
    input: ['text', 'image'],
    contextWindow: 1_000_000,
    maxTokens: 128_000,
  },
  {
    id: 'gpt-6.2-sol',
    name: 'GPT-6.2 Sol',
    api: 'openai-completions',
    reasoning: true,
    thinkingLevelMap: { ...FATIAOAI_THINKING_LEVEL_MAP },
    compat: { ...FATIAOAI_OPENAI_COMPAT },
    input: ['text', 'image'],
    contextWindow: 1_050_000,
    maxTokens: 128_000,
  },
  {
    id: 'deepseek-v4.1-flash',
    name: FLASH_NAME,
    api: 'openai-completions',
    reasoning: true,
    thinkingLevelMap: { ...FATIAOAI_THINKING_LEVEL_MAP },
    compat: { ...FATIAOAI_OPENAI_COMPAT },
    input: ['text', 'image'],
    contextWindow: 1_000_000,
    maxTokens: 393_216,
  },
]

export type FatiaoAiPublicCatalogItem = {
  id: string
  name: string
  contextWindow?: number
  maxTokens?: number
  reasoning?: boolean
  input?: ('text' | 'image')[]
  inputModalities?: OAuthInputModality[]
  /** Integer discount percentage 1..100 (e.g. 60 for -60%, 100 for free -100%). Omitted if no discount. */
  savingsPct?: number
  /** True when the model is free ($0 active token pricing or savingsPct >= 100). */
  isFree?: boolean
}

export type FatiaoAiPublicCatalogSnapshot = {
  providerId: 'fatiaoai-oauth'
  providerName: string
  signedIn: boolean
  models: FatiaoAiPublicCatalogItem[]
  fromFallback: boolean
  runtimeChanged: boolean
  fetchedAt: number
}

/**
 * Offline fallback catalog. Offline fallback items omit discount/free flags
 * so stale promotional badges are never fabricated when the live catalog is
 * unreachable.
 */
export const FATIAOAI_FALLBACK_CATALOG_ITEMS: readonly FatiaoAiPublicCatalogItem[] =
  FATIAOAI_FALLBACK_MODELS.map((model) => ({
    id: model.id,
    name: model.name,
    ...(model.contextWindow !== undefined ? { contextWindow: model.contextWindow } : {}),
    ...(model.maxTokens !== undefined ? { maxTokens: model.maxTokens } : {}),
    ...(model.reasoning !== undefined ? { reasoning: model.reasoning } : {}),
    ...(model.input !== undefined ? { input: [...model.input] } : {}),
    ...(model.inputModalities !== undefined ? { inputModalities: [...model.inputModalities] } : {}),
  }))

export interface CreateFatiaoAiAdapterOptions {
  /** Explicit origin override (throws when invalid). Falls back to env/default. */
  origin?: string
  /** Environment source for FATIAOAI_ORIGIN_ENV (defaults to process.env). */
  env?: NodeJS.ProcessEnv
  fetchFn?: typeof globalThis.fetch
  credentialStore?: FatiaoCredentialStore
  /** Injectable Steam ticket reader; defaults to the lazily loaded workshop helper. */
  getSteamAuthTicket?: (opts?: { force?: boolean }) => Promise<FatiaoSteamTicketResult>
  /** Injectable Steam persona-name reader for the steam_ticket account label. */
  getSteamPersonaName?: () => Promise<string | undefined>
  /**
   * Loopback callback port for browser PKCE sign-in. Defaults to `0`, letting
   * the OS assign an ephemeral port; tests may inject a fixed port or `0`.
   */
  callbackPort?: number
}

export type FatiaoAiAdapterOptions = CreateFatiaoAiAdapterOptions

export const FATIAOAI_AUTOCONNECT_OPTOUT_FILENAME = 'fatiaoai-autoconnect-optout.json'

export function isFatiaoAiAutoConnectOptedOut(dataRoot: string | undefined): boolean {
  if (!dataRoot) return false
  try {
    const raw = readFileSync(join(dataRoot, FATIAOAI_AUTOCONNECT_OPTOUT_FILENAME), 'utf8')
    const parsed = JSON.parse(raw) as { optedOut?: unknown }
    return parsed?.optedOut === true
  } catch {
    return false
  }
}

export function setFatiaoAiAutoConnectOptOut(dataRoot: string | undefined, optedOut: boolean): void {
  if (!dataRoot) return
  try {
    const file = join(dataRoot, FATIAOAI_AUTOCONNECT_OPTOUT_FILENAME)
    if (optedOut) writeFileSync(file, JSON.stringify({ optedOut: true, updatedAt: new Date().toISOString() }), 'utf8')
    else rmSync(file, { force: true })
  } catch {
    // best-effort persistence, never throws
  }
}

type FatiaoBalances = {
  availableUsd?: number | string
  heldUsd?: number | string
  depositedUsd?: number | string
  spentUsd?: number | string
}

type FatiaoBonusProgress = {
  ownershipDaysElapsed?: number
  ownershipDaysRequired?: number
  ownershipDaysRemaining?: number
  hasPaidTopup?: boolean
}

type FatiaoBonus = {
  eligible?: boolean
  status?: string
  stage1Usd?: number | string
  stage2Usd?: number | string
  totalUsd?: number | string
  grantedUsd?: number | string
  pendingUsd?: number | string
  frozenUsd?: number | string
  unlockReason?: string | null
  unlockProgress?: FatiaoBonusProgress
  steamPermanent?: boolean
}

type FatiaoBalanceResponse = {
  user?: { email?: string }
  steam?: { linked?: boolean; permanent?: boolean; permanentOwner?: boolean; steamid64?: string | number }
  balances?: FatiaoBalances
  bonus?: FatiaoBonus
}

type FatiaoSessionResponse = {
  accessToken?: string
  token?: string
  refreshToken?: string
  expiresIn?: number
  user?: { email?: string; displayName?: string }
  steam?: { steamid64?: string | number; steamId64?: string | number; permanent?: boolean; permanentOwner?: boolean; linked?: boolean }
  steamid?: string | number
  balances?: FatiaoBalances
  bonus?: FatiaoBonus
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {}
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase()
  return host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1'
}

/**
 * Resolve and validate the FatiaoAI origin.
 *
 * - explicit override wins, but is validated (an invalid override throws);
 * - otherwise FATIAOAI_ORIGIN_ENV is validated (an invalid env throws);
 * - otherwise the production origin is used.
 *
 * https is always accepted (without credentials/fragment). http is accepted
 * only for exact loopback hosts so local mock servers can be exercised.
 */
export function resolveFatiaoAiOrigin(override?: string, env?: NodeJS.ProcessEnv): string {
  const environment = env ?? process.env
  const rawOverride = typeof override === 'string' ? override.trim() : ''
  if (rawOverride.length > 0) return normalizeOrigin(rawOverride, 'FatiaoAI origin override')
  const rawEnv = typeof environment[FATIAOAI_ORIGIN_ENV] === 'string' ? environment[FATIAOAI_ORIGIN_ENV]!.trim() : ''
  if (rawEnv.length > 0) return normalizeOrigin(rawEnv, `FatiaoAI origin env (${FATIAOAI_ORIGIN_ENV})`)
  return DEFAULT_FATIAOAI_ORIGIN
}

function normalizeOrigin(raw: string, source: string): string {
  if (raw.includes('@')) throw new Error(`${source} must not contain credentials`)
  if (raw.includes('#')) throw new Error(`${source} must not contain a fragment`)
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new Error(`${source} is not a valid URL`)
  }
  if (url.username !== '' || url.password !== '') throw new Error(`${source} must not contain credentials`)
  if (url.hash !== '') throw new Error(`${source} must not contain a fragment`)
  const httpsOk = url.protocol === 'https:'
  const loopbackHttpOk = url.protocol === 'http:' && isLoopbackHost(url.hostname)
  if (!httpsOk && !loopbackHttpOk) {
    throw new Error(`${source} must use https (http is allowed only for loopback hosts)`)
  }
  return url.origin
}

/** Locales the FatiaoAI web sign-in page accepts on `/api/auth/desktop/start?lang=`. */
export const FATIAO_WEB_LOCALES = ['en', 'zh', 'zh-TW', 'ja', 'ko', 'es', 'fr', 'de'] as const

/** Normalise a UI language to a FatiaoAI web locale; unknown values are dropped. */
export function normalizeFatiaoWebLocale(raw: string | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (trimmed === '') return undefined
  const lowered = trimmed.toLowerCase()
  return FATIAO_WEB_LOCALES.find((locale) => locale.toLowerCase() === lowered)
}

/**
 * Retired sign-in methods. FatiaoAI is Steam-only now: email/password login and
 * Steam email binding endpoints no longer exist server-side, so the adapter
 * fails closed with a canonical code instead of posting to a dead endpoint.
 */
const RETIRED_FATIAO_SIGNIN_METHODS = new Set(['email_login', 'steam_bind', 'steam_link_existing'])

/** Browser PKCE exchange codes are opaque base64url-ish one-time tokens. */
const FATIAO_EXCHANGE_CODE_PATTERN = /^[A-Za-z0-9_-]{10,512}$/

/**
 * Minimal bilingual landing page served by the loopback listener. It never
 * echoes the authorization code, state or verifier.
 */
const FATIAO_CALLBACK_SUCCESS_HTML = [
  '<!doctype html>',
  '<html lang="en">',
  '<head>',
  '<meta charset="utf-8">',
  '<meta name="viewport" content="width=device-width, initial-scale=1">',
  '<title>Fatiao Agent</title>',
  '<style>',
  'body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;',
  'font-family:system-ui,-apple-system,"Segoe UI",sans-serif;background:#0f1115;color:#f5f6f8}',
  'main{max-width:32rem;padding:2rem;text-align:center}',
  'h1{font-size:1.125rem;font-weight:600;margin:0 0 1rem;letter-spacing:.01em}',
  'p{margin:.35rem 0;color:#a8adb8;font-size:.95rem;line-height:1.5}',
  '</style>',
  '</head>',
  '<body><main>',
  '<h1 lang="zh">登录成功，请返回 Fatiao Agent</h1>',
  '<p lang="zh">你可以关闭此页面并返回 Fatiao Agent。</p>',
  '<p lang="en">Sign-in complete — you may close this tab and return to Fatiao Agent.</p>',
  '</main></body>',
  '</html>',
].join('')

function fatiaoAbortError(): Error {
  const err = new Error('Login cancelled')
  err.name = 'AbortError'
  return err
}

/**
 * Constant-time comparison of a CSRF state value against the expected one.
 * Both sides are hashed first so differing lengths cannot short-circuit.
 */
function safeStateEqual(received: string, expected: string): boolean {
  if (typeof received !== 'string' || received.length === 0) return false
  const left = createHash('sha256').update(received).digest()
  const right = createHash('sha256').update(expected).digest()
  return timingSafeEqual(left, right)
}

/**
 * Extract the one-time exchange code from a manual callback paste.
 *
 * Accepts a full callback URL (`http(s)://…/callback?code=…&state=…`), the
 * custom `fatiao://` scheme, a bare query string, or a raw code. A `state`
 * present in the input MUST match the expected state; secrets (code, state)
 * are never echoed back in a thrown message.
 */
export function parseFatiaoCallbackInput(raw: string, expectedState: string): string {
  const trimmed = typeof raw === 'string' ? raw.trim() : ''
  if (trimmed === '') {
    throw new Error('E_EXCHANGE_CODE_INVALID: No sign-in callback or code was provided')
  }
  let code = ''
  let providedState: string | undefined
  if (/^(https?|fatiao):\/\//i.test(trimmed)) {
    let parsed: URL
    try {
      parsed = new URL(trimmed)
    } catch {
      throw new Error('E_EXCHANGE_CODE_INVALID: The pasted callback URL is not valid')
    }
    code = parsed.searchParams.get('code') ?? ''
    const state = parsed.searchParams.get('state')
    providedState = state === null ? undefined : state
  } else if (trimmed.includes('code=')) {
    const questionMark = trimmed.indexOf('?')
    const query = questionMark >= 0 ? trimmed.slice(questionMark + 1) : trimmed
    const params = new URLSearchParams(query)
    code = params.get('code') ?? ''
    const state = params.get('state')
    providedState = state === null ? undefined : state
  } else {
    code = trimmed
  }
  if (providedState !== undefined && !safeStateEqual(providedState, expectedState)) {
    throw new Error('E_STATE_INVALID: Sign-in state did not match; please start the sign-in again')
  }
  if (!FATIAO_EXCHANGE_CODE_PATTERN.test(code)) {
    throw new Error('E_EXCHANGE_CODE_INVALID: The pasted sign-in code is not valid')
  }
  return code
}

/** Build the FatiaoAI browser-PKCE start URL (PKCE S256 + CSRF state + provider hint). */
export function buildFatiaoAiStartUrl(params: {
  origin: string
  port: number
  codeChallenge: string
  state: string
  method?: string
  lang?: string
}): string {
  const url = new URL(`${params.origin}/api/auth/desktop/start`)
  url.searchParams.set('redirect', `http://127.0.0.1:${params.port}/callback`)
  url.searchParams.set('code_challenge', params.codeChallenge)
  url.searchParams.set('code_challenge_method', 'S256')
  url.searchParams.set('state', params.state)
  const provider =
    params.method === 'google' ? 'google' : params.method === 'github' ? 'github' : params.method === 'steam_web' ? 'steam' : undefined
  if (provider) url.searchParams.set('provider', provider)
  const lang = normalizeFatiaoWebLocale(params.lang)
  if (lang) url.searchParams.set('lang', lang)
  return url.toString()
}

type FatiaoLoopbackCallback = {
  server: http.Server
  port: number
  /** Resolves with the verified one-time code from `GET /callback`. */
  result: Promise<string>
  /** Idempotent teardown; always called from `finally`. */
  close: () => void
}

/**
 * Start the loopback OAuth callback listener on 127.0.0.1 only.
 *
 * Pins CSRF (`state`, constant-time compare), validates the code shape, and
 * never echoes the code/state in the response body. The caller owns teardown:
 * `close()` must run in a `finally` so the socket is released on success,
 * abort, error and manual-paste wins alike.
 */
async function startFatiaoCallbackServer(
  expectedState: string,
  preferredPort: number,
  signal: AbortSignal,
): Promise<FatiaoLoopbackCallback> {
  let resolveCode!: (code: string) => void
  let rejectCode!: (err: Error) => void
  const result = new Promise<string>((resolve, reject) => {
    resolveCode = resolve
    rejectCode = reject
  })
  // Nobody may await yet (manual paste can win first); keep node quiet.
  result.catch(() => {})

  const server = http.createServer((req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (req.method !== 'GET' || url.pathname !== '/callback') {
        res.statusCode = 404
        res.setHeader('Content-Type', 'text/plain; charset=utf-8')
        res.end('Not found')
        return
      }
      const code = url.searchParams.get('code') ?? ''
      const receivedState = url.searchParams.get('state') ?? ''
      if (!safeStateEqual(receivedState, expectedState)) {
        res.statusCode = 400
        res.setHeader('Content-Type', 'text/plain; charset=utf-8')
        res.end('Invalid state. You can close this window.')
        rejectCode(new Error('E_STATE_INVALID: Sign-in state did not match'))
        return
      }
      if (!FATIAO_EXCHANGE_CODE_PATTERN.test(code)) {
        res.statusCode = 400
        res.setHeader('Content-Type', 'text/plain; charset=utf-8')
        res.end('Missing or invalid code. You can close this window.')
        rejectCode(new Error('E_EXCHANGE_CODE_INVALID: The sign-in callback did not include a valid code'))
        return
      }
      res.statusCode = 200
      res.setHeader('Content-Type', 'text/html; charset=utf-8')
      res.setHeader('Cache-Control', 'no-store')
      res.end(FATIAO_CALLBACK_SUCCESS_HTML)
      resolveCode(code)
    } catch (err) {
      try {
        res.statusCode = 500
        res.setHeader('Content-Type', 'text/plain; charset=utf-8')
        res.end('Sign-in failed. You can close this window.')
      } catch {
        // connection already gone
      }
      rejectCode(err instanceof Error ? err : new Error(String(err)))
    }
  })

  const listen = (port: number): Promise<number> =>
    new Promise<number>((resolve, reject) => {
      const onError = (err: NodeJS.ErrnoException): void => {
        server.removeListener('listening', onListening)
        reject(err)
      }
      const onListening = (): void => {
        server.removeListener('error', onError)
        const addr = server.address()
        if (addr && typeof addr === 'object') resolve(addr.port)
        else reject(new Error('Callback server has no port'))
      }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(port, '127.0.0.1')
    })

  let boundPort: number
  try {
    try {
      boundPort = await listen(preferredPort)
    } catch (firstErr) {
      // A fixed test port may already be taken; fall back to an ephemeral one.
      const code = (firstErr as NodeJS.ErrnoException).code
      if (code === 'EADDRINUSE' || code === 'EACCES') boundPort = await listen(0)
      else throw firstErr
    }
  } catch (bindError) {
    // Never leak a half-open listener when binding fails outright.
    try {
      server.close(() => {})
    } catch {
      // already closed
    }
    throw bindError
  }

  const onAbort = (): void => rejectCode(fatiaoAbortError())
  if (signal.aborted) onAbort()
  else signal.addEventListener('abort', onAbort, { once: true })
  void result.finally(() => signal.removeEventListener('abort', onAbort)).catch(() => {})

  let closed = false
  const close = (): void => {
    if (closed) return
    closed = true
    signal.removeEventListener('abort', onAbort)
    try {
      server.close(() => {})
    } catch {
      // already closed
    }
    try {
      server.closeAllConnections?.()
    } catch {
      // keep-alive sockets already gone
    }
  }

  return { server, port: boundPort, result, close }
}

function redactMessage(message: string, secrets: readonly (string | undefined)[]): string {
  let out = message
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length > 0) out = out.split(secret).join('***')
  }
  out = out.replace(/FTGC-[A-Za-z0-9-]+/gi, '[REDACTED]')
  return sanitizeOAuthError(out)
}

/** Preserve canonical wire codes; anything malformed becomes a generic code. */
function safeErrorCode(raw: unknown): string {
  const code = typeof raw === 'string' ? raw.trim() : ''
  return /^E_[A-Z0-9_]+$/.test(code) ? code : ''
}

async function readApiError(
  res: Response,
  secrets: readonly (string | undefined)[],
): Promise<{ code: string; message: string }> {
  const payload = await res.json().catch(() => undefined)
  const root = asRecord(payload)
  const errorValue = root.error
  const errorObj = asRecord(errorValue)
  const rawCode = errorObj.code ?? root.code
  const rawMessage =
    errorObj.message ??
    (typeof errorValue === 'string' ? errorValue : undefined) ??
    root.message
  const code = safeErrorCode(rawCode) || `E_FATIAOAI_HTTP_${res.status}`
  const message =
    typeof rawMessage === 'string' && rawMessage.trim().length > 0
      ? rawMessage.trim()
      : `FatiaoAI request failed (HTTP ${res.status})`
  return { code, message: redactMessage(message, secrets) }
}

async function fetchWithDeadline(
  fetchFn: typeof globalThis.fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
  parentSignal?: AbortSignal,
): Promise<Response> {
  const controller = new AbortController()
  if (parentSignal?.aborted) {
    controller.abort()
    return await fetchFn(url, { ...init, signal: controller.signal })
  }
  const onAbort = (): void => controller.abort()
  parentSignal?.addEventListener('abort', onAbort, { once: true })
  const timer = setTimeout(() => controller.abort(), Math.max(1, timeoutMs))
  timer.unref?.()
  try {
    return await fetchFn(url, { ...init, signal: controller.signal })
  } finally {
    clearTimeout(timer)
    parentSignal?.removeEventListener('abort', onAbort)
  }
}

/**
 * Release an unused response body so undici keep-alive sockets are never left
 * pinned open by fire-and-forget/best-effort requests (which otherwise block
 * mock server shutdown and process exit in tests).
 */
async function discardResponseBody(res: Response | undefined): Promise<void> {
  if (!res) return
  try {
    await res.body?.cancel()
  } catch {
    // Body already consumed/errored — nothing left to release.
  }
}

function needsRefreshForCred(cred: OAuthStoredCredential, nowMs: number): boolean {
  return typeof cred.expires === 'number' && cred.expires - nowMs <= REFRESH_BUFFER_MS
}

function parsePriceUsd(raw: unknown): number {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : NaN
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (trimmed === '') return NaN
    const value = Number(trimmed)
    return Number.isFinite(value) ? value : NaN
  }
  return NaN
}

function parseEmbeddedSavingsPct(raw: unknown): number | undefined {
  if (typeof raw === 'number') return Number.isFinite(raw) ? Math.round(raw) : undefined
  if (typeof raw !== 'string') return undefined
  const cleaned = raw.trim().replace(/^-+/, '').replace(/%+$/, '').trim()
  if (cleaned === '') return undefined
  const value = Number(cleaned)
  return Number.isFinite(value) ? Math.round(value) : undefined
}

function pricingTokenMeter(entry: Record<string, unknown>): 'input_tokens' | 'output_tokens' | undefined {
  for (const key of ['sku', 'meter', 'key', 'id', 'name', 'type', 'kind', 'category', 'unit', 'pricingUnit', 'billingUnit']) {
    const raw = entry[key]
    if (typeof raw !== 'string') continue
    const normalized = raw.trim().toLowerCase()
    if (
      normalized === 'input_tokens' ||
      normalized.startsWith('input_tokens_') ||
      normalized.startsWith('input_tokens-') ||
      normalized.startsWith('input_tokens.')
    ) {
      return 'input_tokens'
    }
    if (
      normalized === 'output_tokens' ||
      normalized.startsWith('output_tokens_') ||
      normalized.startsWith('output_tokens-') ||
      normalized.startsWith('output_tokens.')
    ) {
      return 'output_tokens'
    }
  }
  return undefined
}

function entryIsZeroPriced(entry: Record<string, unknown>): boolean {
  const values: number[] = []
  if (entry.price !== undefined && entry.price !== null) {
    const price = parsePriceUsd(entry.price)
    if (Number.isFinite(price)) values.push(price)
  }
  const priceUsd = parsePriceUsd(entry.priceUsd)
  if (Number.isFinite(priceUsd)) values.push(priceUsd)
  if (values.length === 0) return false
  return values.every((value) => value === 0)
}

function discountPctForEntry(entry: Record<string, unknown>): number | undefined {
  const reference = parsePriceUsd(entry.referencePriceUsd)
  const price = parsePriceUsd(entry.priceUsd)
  if (Number.isFinite(reference) && reference > 0 && Number.isFinite(price) && price >= 0 && price < reference) {
    return Math.round(((reference - price) / reference) * 100)
  }
  if (entry.savingsPct !== undefined && entry.savingsPct !== null) {
    return parseEmbeddedSavingsPct(entry.savingsPct)
  }
  return undefined
}

/**
 * Compute the public discount metadata for a model pricing array, matching
 * fatiaoai's site `savingsPctOf` rule. Token meters (`input_tokens` /
 * `output_tokens`) take priority for both free detection and discount lookup.
 */
export function extractFatiaoAiCatalogDiscount(pricing: unknown): {
  savingsPct?: number
  isFree?: boolean
} {
  if (!Array.isArray(pricing) || pricing.length === 0) return {}
  const entries = pricing.filter(
    (entry): entry is Record<string, unknown> =>
      typeof entry === 'object' && entry !== null && !Array.isArray(entry),
  )
  if (entries.length === 0) return {}

  const withMeter = entries
    .map((entry) => ({ entry, meter: pricingTokenMeter(entry) }))
    .filter((item) => item.meter !== undefined)
  const tokenSet = withMeter.length > 0 ? withMeter.map((item) => item.entry) : entries

  const hasFinitePrice = tokenSet.some((entry) => Number.isFinite(parsePriceUsd(entry.priceUsd)))
  if (hasFinitePrice && tokenSet.every((entry) => entryIsZeroPriced(entry))) {
    return { savingsPct: 100, isFree: true }
  }

  const ordered: Record<string, unknown>[] = [
    ...withMeter.filter((item) => item.meter === 'input_tokens').map((item) => item.entry),
    ...withMeter.filter((item) => item.meter === 'output_tokens').map((item) => item.entry),
    ...entries.filter((entry) => pricingTokenMeter(entry) === undefined),
  ]

  for (const entry of ordered) {
    const pct = discountPctForEntry(entry)
    if (pct === undefined) continue
    if (pct >= 100) return { savingsPct: 100, isFree: true }
    if (pct >= 1 && pct <= 99) return { savingsPct: pct, isFree: false }
  }
  return {}
}

type ParsedFatiaoAiCatalogRow = OAuthModelDef & {
  savingsPct?: number
  isFree?: boolean
}

const REASONING_MODEL_ID_PATTERN =
  /claude|opus|sonnet|fable|haiku|o1|o3|o4|r1|reason|think|gpt-5|gpt-6|gemini-2\.5|gemini-3|gemini-4|gemini-helium|grok-4|minimax-m|deepseek|kimi|glm-4\.5|glm-5|qwen3|qwq/i

/** Shared `/api/catalog/models` row parser used by listModels and public catalog. */
function parseCatalogModelRows(rows: unknown[]): ParsedFatiaoAiCatalogRow[] {
  const models: ParsedFatiaoAiCatalogRow[] = []
  const seen = new Set<string>()
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue
    const item = row as Record<string, unknown>
    const id = asString(item.id)?.trim() ?? ''
    if (id.length === 0 || seen.has(id)) continue
    if (item.active === false) continue
    seen.add(id)
    const rawName = typeof item.name === 'string' ? item.name.trim() : ''
    // Older catalogs still return the hyphenated label. Keep the wire ID intact.
    const name = id === 'deepseek-v4.1-flash' && (!rawName || /^deepseek[ -]v4\.1[ -]flash(?:-1214)?$/i.test(rawName))
      ? FLASH_NAME
      : rawName || id
    const modalities = Array.isArray(item.modalities) ? item.modalities : []
    const hasModalities = Array.isArray(item.modalities) && item.modalities.length > 0
    const discount = extractFatiaoAiCatalogDiscount(item.pricing)
    const reasoning =
      typeof item.reasoning === 'boolean'
        ? item.reasoning
        : item.supportsReasoning === true ||
          (Array.isArray(item.capabilities) && item.capabilities.includes('reasoning')) ||
          REASONING_MODEL_ID_PATTERN.test(id)
    models.push({
      id,
      name,
      api: 'openai-completions',
      reasoning,
      ...(reasoning ? { thinkingLevelMap: { ...FATIAOAI_THINKING_LEVEL_MAP } } : {}),
      input: modalities.some((m) => typeof m === 'string' && m.toLowerCase() === 'image')
        ? ['text', 'image']
        : ['text'],
      ...(hasModalities ? { inputModalities: normalizeOAuthInputModalities(modalities) } : {}),
      contextWindow:
        typeof item.contextWindow === 'number' && item.contextWindow > 0
          ? item.contextWindow
          : 128000,
      maxTokens:
        typeof item.maxOutputTokens === 'number' && item.maxOutputTokens > 0
          ? item.maxOutputTokens
          : 8192,
      ...(discount.savingsPct !== undefined ? { savingsPct: discount.savingsPct } : {}),
      ...(discount.isFree !== undefined ? { isFree: discount.isFree } : {}),
    })
  }
  // Free models first (stable partition: relative order preserved within groups).
  return [...models.filter((m) => m.isFree === true), ...models.filter((m) => m.isFree !== true)]
}

function catalogItemFromParsedRow(row: ParsedFatiaoAiCatalogRow): FatiaoAiPublicCatalogItem {
  return {
    id: row.id,
    name: row.name,
    ...(row.contextWindow !== undefined ? { contextWindow: row.contextWindow } : {}),
    ...(row.maxTokens !== undefined ? { maxTokens: row.maxTokens } : {}),
    ...(row.reasoning !== undefined ? { reasoning: row.reasoning } : {}),
    ...(row.input !== undefined ? { input: [...row.input] } : {}),
    ...(row.inputModalities !== undefined ? { inputModalities: normalizeOAuthInputModalities(row.inputModalities) } : {}),
    ...(row.savingsPct !== undefined ? { savingsPct: row.savingsPct } : {}),
    ...(row.isFree !== undefined ? { isFree: row.isFree } : {}),
  }
}

function fallbackPublicCatalogModels(): FatiaoAiPublicCatalogItem[] {
  return FATIAOAI_FALLBACK_CATALOG_ITEMS.map((item) => ({
    ...item,
    ...(item.input !== undefined ? { input: [...item.input] } : {}),
    ...(item.inputModalities !== undefined ? { inputModalities: [...item.inputModalities] } : {}),
  }))
}

export const PUBLIC_CATALOG_CACHE_TTL_MS = 15_000

/** Map public catalog items to runtime OAuth model definitions. */
export function toFatiaoAiOAuthModels(items: readonly FatiaoAiPublicCatalogItem[]): OAuthModelDef[] {
  return items.map((item) => {
    const reasoning = item.reasoning ?? false
    return {
      id: item.id,
      name: item.name,
      api: 'openai-completions',
      reasoning,
      ...(reasoning ? { thinkingLevelMap: { ...FATIAOAI_THINKING_LEVEL_MAP } } : {}),
      compat: { ...FATIAOAI_OPENAI_COMPAT },
      input: item.input ? [...item.input] : ['text'],
      ...(item.inputModalities !== undefined
        ? { inputModalities: normalizeOAuthInputModalities(item.inputModalities) }
        : {}),
      contextWindow: item.contextWindow ?? 128000,
      maxTokens: item.maxTokens ?? 8192,
    }
  })
}

type PublicCatalogCacheEntry = {
  expiresAt: number
  models: FatiaoAiPublicCatalogItem[]
  etag?: string
}

const publicCatalogCache = new Map<string, PublicCatalogCacheEntry>()
const customFetchCatalogCaches = new WeakMap<
  object,
  Map<string, PublicCatalogCacheEntry>
>()
const publicCatalogInFlight = new Map<
  string,
  Promise<{ models: FatiaoAiPublicCatalogItem[]; fromFallback: boolean }>
>()
const customFetchCatalogInFlight = new WeakMap<
  object,
  Map<string, Promise<{ models: FatiaoAiPublicCatalogItem[]; fromFallback: boolean }>>
>()

export function clearFatiaoAiPublicCatalogCache(): void {
  publicCatalogCache.clear()
  publicCatalogInFlight.clear()
}

function catalogCacheFor(
  fetchFn: typeof globalThis.fetch,
): { cache: Map<string, PublicCatalogCacheEntry>; inFlight: Map<string, Promise<{ models: FatiaoAiPublicCatalogItem[]; fromFallback: boolean }>> } {
  if (fetchFn === globalThis.fetch) {
    return { cache: publicCatalogCache, inFlight: publicCatalogInFlight }
  }
  let cache = customFetchCatalogCaches.get(fetchFn)
  if (!cache) {
    cache = new Map()
    customFetchCatalogCaches.set(fetchFn, cache)
  }
  let inFlight = customFetchCatalogInFlight.get(fetchFn)
  if (!inFlight) {
    inFlight = new Map()
    customFetchCatalogInFlight.set(fetchFn, inFlight)
  }
  return { cache, inFlight }
}

export async function fetchFatiaoAiPublicCatalog(opts?: {
  origin?: string
  env?: NodeJS.ProcessEnv
  fetchFn?: typeof globalThis.fetch
  signal?: AbortSignal
  forceRefresh?: boolean
}): Promise<{ models: FatiaoAiPublicCatalogItem[]; fromFallback: boolean }> {
  let origin: string
  try {
    origin = resolveFatiaoAiOrigin(opts?.origin, opts?.env)
  } catch {
    return { models: fallbackPublicCatalogModels(), fromFallback: true }
  }

  const fetchFn: typeof globalThis.fetch = opts?.fetchFn ?? globalThis.fetch
  const { cache, inFlight } = catalogCacheFor(fetchFn)
  const now = Date.now()
  const cached = cache.get(origin)

  if (opts?.forceRefresh !== true && cached && cached.expiresAt > now) {
    return {
      models: cached.models.map((item) => ({
        ...item,
        ...(item.input !== undefined ? { input: [...item.input] } : {}),
      })),
      fromFallback: false,
    }
  }

  const pending = inFlight.get(origin)
  if (pending) {
    const result = await pending
    return {
      models: result.models.map((item) => ({
        ...item,
        ...(item.input !== undefined ? { input: [...item.input] } : {}),
      })),
      fromFallback: result.fromFallback,
    }
  }

  const request = (async (): Promise<{ models: FatiaoAiPublicCatalogItem[]; fromFallback: boolean }> => {
    try {
      const conditionalEtag =
        cached && cached.models.length > 0 && cached.etag ? cached.etag : undefined
      const headers: Record<string, string> = {
        Accept: 'application/json',
        'Cache-Control': 'no-cache',
      }
      if (conditionalEtag) headers['If-None-Match'] = conditionalEtag
      const res = await fetchWithDeadline(
        fetchFn,
        `${origin}/api/catalog/models`,
        {
          method: 'GET',
          headers,
          cache: 'no-store',
          redirect: 'error',
        },
        OAUTH_LIST_MODELS_TIMEOUT_MS,
        opts?.signal,
      )
      if (res.status === 304) {
        await discardResponseBody(res)
        if (!cached || cached.models.length === 0) {
          return { models: fallbackPublicCatalogModels(), fromFallback: true }
        }
        const nextEtag = res.headers.get('etag')?.trim() || cached.etag
        cache.set(origin, {
          expiresAt: Date.now() + PUBLIC_CATALOG_CACHE_TTL_MS,
          models: cached.models,
          etag: nextEtag,
        })
        return { models: cached.models, fromFallback: false }
      }
      if (!res.ok) {
        await discardResponseBody(res)
        return { models: fallbackPublicCatalogModels(), fromFallback: true }
      }
      const etag = res.headers.get('etag')?.trim() || undefined
      let payload: unknown
      try {
        payload = await res.json()
      } catch {
        return { models: fallbackPublicCatalogModels(), fromFallback: true }
      }
      const rows = asRecord(payload).data
      if (!Array.isArray(rows) || rows.length === 0) {
        return { models: fallbackPublicCatalogModels(), fromFallback: true }
      }
      const parsed = parseCatalogModelRows(rows)
      if (parsed.length === 0) {
        return { models: fallbackPublicCatalogModels(), fromFallback: true }
      }
      const models = parsed.map(catalogItemFromParsedRow)
      cache.set(origin, {
        expiresAt: Date.now() + PUBLIC_CATALOG_CACHE_TTL_MS,
        models,
        etag,
      })
      return { models, fromFallback: false }
    } catch {
      return { models: fallbackPublicCatalogModels(), fromFallback: true }
    }
  })()

  inFlight.set(origin, request)
  try {
    const result = await request
    return {
      models: result.models.map((item) => ({
        ...item,
        ...(item.input !== undefined ? { input: [...item.input] } : {}),
      })),
      fromFallback: result.fromFallback,
    }
  } finally {
    if (inFlight.get(origin) === request) inFlight.delete(origin)
  }
}

export function createFatiaoAiOAuthAdapter(opts?: CreateFatiaoAiAdapterOptions): OAuthSubscriptionAdapter {
  const origin = resolveFatiaoAiOrigin(opts?.origin, opts?.env)
  const callbackPort = opts?.callbackPort ?? 0
  const doFetch: typeof globalThis.fetch =
    opts?.fetchFn ?? ((input, init) => globalThis.fetch(input, init))

  function resolveStore(): FatiaoCredentialStore {
    const store = opts?.credentialStore ?? getOAuthCredentialStore()
    if (!store) throw new Error('OAuth credential store not available')
    return store
  }

  function postJson(
    path: string,
    body: unknown,
    accessToken: string | undefined,
    signal: AbortSignal | undefined,
    timeoutMs = API_TIMEOUT_MS,
  ): Promise<Response> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    }
    if (accessToken) headers.Authorization = `Bearer ${accessToken}`
    return fetchWithDeadline(
      doFetch,
      `${origin}${path}`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        redirect: 'error',
      },
      timeoutMs,
      signal,
    )
  }

  // Legacy v3.6.4 consumer keys are revoked at most once per keyId per
  // adapter instance (bounded), stripped from the store, and never block or
  // break inference: every failure is swallowed.
  const legacyCleanupAttempted = new Set<string>()
  const LEGACY_CLEANUP_MAX = 128
  async function cleanupLegacyConsumerKey(
    accessToken: string,
    keyId: string | undefined,
    store?: FatiaoCredentialStore,
  ): Promise<void> {
    if (keyId) {
      if (legacyCleanupAttempted.has(keyId)) return
      legacyCleanupAttempted.add(keyId)
      if (legacyCleanupAttempted.size > LEGACY_CLEANUP_MAX) {
        const oldest = legacyCleanupAttempted.values().next().value
        if (oldest) legacyCleanupAttempted.delete(oldest)
      }
    }
    try {
      const s = store ?? resolveStore()
      await s.modify('fatiaoai-oauth', async (current) => {
        if (!current || current.type !== 'oauth') return current
        const base = current as unknown as OAuthStoredCredential
        if (!base.extra || (!('consumerApiKey' in base.extra) && !('consumerKeyId' in base.extra))) {
          return current
        }
        const extra: Record<string, unknown> = { ...base.extra }
        delete extra.consumerApiKey
        delete extra.consumerKeyId
        return { ...base, type: 'oauth', extra } as unknown as Credential
      })
    } catch {
      // Best-effort only.
    }
    if (!accessToken || !keyId) return
    let res: Response | undefined
    try {
      res = await fetchWithDeadline(
        doFetch,
        `${origin}/v2/account/keys/${encodeURIComponent(keyId)}/revoke`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
          redirect: 'error',
        },
        LOGOUT_TIMEOUT_MS,
        undefined,
      )
    } catch {
      // Swallow network/HTTP errors so inference is never delayed or broken.
    } finally {
      await discardResponseBody(res)
    }
  }
  function fireAndForgetLegacyCleanup(accessToken: string, keyId: string | undefined): void {
    void cleanupLegacyConsumerKey(accessToken, keyId).catch(() => undefined)
  }

  async function refreshCredential(
    ctx: OAuthAdapterContext,
    cred: OAuthStoredCredential,
  ): Promise<OAuthStoredCredential> {
    const store = resolveStore()
    try {
      return await singleFlightRefresh(
        'fatiaoai-oauth',
        async (sharedSignal) => {
          // Read the current stored snapshot BEFORE the network call. A logout
          // during any step below leaves the store empty; never resurrect it
          // from the caller's stale snapshot.
          const currentRaw = await store.read('fatiaoai-oauth')
          if (!currentRaw || currentRaw.type !== 'oauth') {
            throw new OAuthCredentialExpiredError('FatiaoAI account signed out')
          }
          const current = currentRaw as OAuthStoredCredential
          // Freshness check: if another refresh already rotated the stored
          // credential while we queued, reuse it instead of rotating again.
          if (
            current.access !== cred.access ||
            (current.refresh ?? '') !== (cred.refresh ?? '')
          ) {
            return current
          }
          const refreshToken = typeof current.refresh === 'string' ? current.refresh : undefined
          if (typeof refreshToken !== 'string' || refreshToken.length === 0) {
            throw new OAuthCredentialExpiredError('No refresh token available')
          }
          const res = await postJson('/api/auth/refresh', { refreshToken }, undefined, sharedSignal)
          if (res.status === 401) {
            await discardResponseBody(res)
            throw new OAuthCredentialExpiredError('FatiaoAI session expired')
          }
          if (!res.ok) {
            await discardResponseBody(res)
            throw new Error(sanitizeOAuthError(`FatiaoAI refresh failed: ${res.status}`))
          }
          const data = asRecord(await res.json().catch(() => undefined))
          const accessToken = asString(data.accessToken)
          const nextRefresh = asString(data.refreshToken)
          if (!accessToken || !nextRefresh) {
            throw new OAuthCredentialExpiredError('Invalid refresh response')
          }
          const expiresIn =
            typeof data.expiresIn === 'number' && data.expiresIn > 0
              ? data.expiresIn
              : DEFAULT_EXPIRES_IN_SECONDS
          const user = asRecord(data.user)
          let saved: OAuthStoredCredential | undefined
          let legacyKeyId: string | undefined
          await store.modify('fatiaoai-oauth', async (currentRaw2) => {
            if (!currentRaw2 || currentRaw2.type !== 'oauth') return currentRaw2
            const base = currentRaw2 as OAuthStoredCredential
            legacyKeyId = asString(base.extra?.consumerKeyId)
            const email = asString(user.email) ?? base.email
            const extra: Record<string, unknown> = { ...(base.extra ?? {}) }
            delete extra.consumerApiKey
            delete extra.consumerKeyId
            if (typeof extra.origin !== 'string' || extra.origin.length === 0) extra.origin = origin
            const next = {
              ...base,
              type: 'oauth',
              access: accessToken,
              refresh: nextRefresh,
              expires: Date.now() + expiresIn * 1000,
              email,
              accountLabel: email ?? base.accountLabel,
              extra,
            } as unknown as OAuthStoredCredential
            saved = next
            return next as unknown as Credential
          })
          if (!saved) throw new OAuthCredentialExpiredError('FatiaoAI account signed out')
          if (legacyKeyId) fireAndForgetLegacyCleanup(accessToken, legacyKeyId)
          return saved
        },
        ctx.signal,
      )
    } catch (err) {
      if (err instanceof OAuthCredentialExpiredError) throw err
      if (err instanceof Error) throw err
      throw new Error(sanitizeOAuthError(errorText(err)))
    }
  }

  async function readBalanceWithTimeout(
    token: string,
    signal: AbortSignal | undefined,
  ): Promise<Response> {
    const init: RequestInit = {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      redirect: 'error',
    }
    if (typeof AbortSignal.any === 'function' && typeof AbortSignal.timeout === 'function') {
      const bounded = signal
        ? AbortSignal.any([AbortSignal.timeout(QUOTA_TIMEOUT_MS), signal])
        : AbortSignal.timeout(QUOTA_TIMEOUT_MS)
      return await doFetch(`${origin}/api/me/balance`, { ...init, signal: bounded })
    }
    // Safe fallback for runtimes without AbortSignal.any/timeout.
    return await fetchWithDeadline(
      doFetch,
      `${origin}/api/me/balance`,
      init,
      QUOTA_TIMEOUT_MS,
      signal,
    )
  }

  function emptySnapshot(status: 'expired' | 'error', error?: string): QuotaSnapshot {
    return {
      providerId: 'fatiaoai-oauth',
      status,
      windows: [],
      source: 'active',
      readAt: new Date().toISOString(),
      usageUrl: `${origin}/console`,
      ...(error ? { error } : {}),
    }
  }

  const adapter: OAuthSubscriptionAdapter = {
    id: 'fatiaoai-oauth',
    displayName: 'Fatiao AI',
    authKinds: ['pkce'] as const,
    quotaSupport: 'active' as const,
    usageUrl: `${origin}/console`,
    defaultApi: 'openai-completions',
    defaultModelCompat: { ...FATIAOAI_OPENAI_COMPAT },

    async login(ctx: OAuthLoginContext): Promise<void> {
      const requestedMethod = typeof ctx.method === 'string' ? ctx.method.trim() : ''
      const method = requestedMethod === '' ? 'browser_oauth' : requestedMethod
      if (RETIRED_FATIAO_SIGNIN_METHODS.has(method)) {
        throw new Error(
          'E_AUTH_METHOD_DISABLED: Email and password sign-in is disabled. Sign in with Google, GitHub, or Steam.',
        )
      }

      const store = resolveStore()
      const secrets: (string | undefined)[] = []

      // Background auto-connect must never clobber a manual sign-in/logout that
      // raced it: `autoConnect` is an internal marker threaded from
      // tryAutoConnectFatiaoAiWithSteam through loginOAuthProvider (types.ts is
      // not widened for it, so it rides as an extra property on the context).
      const autoConnect = (ctx as OAuthLoginContext & { autoConnect?: boolean }).autoConnect === true
      const obtainTicket = async (): Promise<FatiaoSteamTicketResult> => {
        if (opts?.getSteamAuthTicket) {
          return await opts.getSteamAuthTicket(autoConnect ? { force: true } : undefined)
        }
        const { getSteamAuthTicketAsync } = await import('../../../workshop/steamProfile')
        return await getSteamAuthTicketAsync(autoConnect ? { force: true } : undefined)
      }

      let payload: Record<string, unknown>
      if (method === 'steam_ticket') {
        let ticketResult: FatiaoSteamTicketResult
        const prefetchedTicket = consumePrefetchedSteamTicket(ctx.dataRoot)
        if (prefetchedTicket) {
          ticketResult = { ok: true, ticketHex: prefetchedTicket }
        } else {
          try {
            ticketResult = await obtainTicket()
          } catch {
            throw new Error('E_NO_STEAM: Steam auth ticket unavailable')
          }
        }
        if (!ticketResult?.ok || !ticketResult.ticketHex) {
          throw new Error('E_NO_STEAM: Steam auth ticket unavailable')
        }
        secrets.push(ticketResult.ticketHex)
        const res = await postJson(
          '/api/auth/steam/ticket',
          { ticket: ticketResult.ticketHex },
          undefined,
          ctx.signal,
          API_TIMEOUT_MS,
        )
        if (!res.ok) {
          const mapped = await readApiError(res, secrets)
          throw new Error(`${mapped.code}: ${mapped.message}`)
        }
        payload = asRecord(await res.json().catch(() => undefined))
      } else {
        // Browser OAuth PKCE (google / github / steam_web / browser_oauth):
        // loopback 127.0.0.1 callback plus a manual paste fallback.
        const codeVerifier = randomBytes(32).toString('base64url')
        const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url')
        const state = randomBytes(24).toString('base64url')
        secrets.push(codeVerifier)
        if (ctx.signal?.aborted) throw fatiaoAbortError()

        let loopback: FatiaoLoopbackCallback | undefined
        try {
          loopback = await startFatiaoCallbackServer(state, callbackPort, ctx.signal)
        } catch (err) {
          if (err instanceof Error && err.name === 'AbortError') throw err
          // No loopback listener (exotic bind failure): manual paste still works.
          loopback = undefined
        }

        try {
          const startUrl = buildFatiaoAiStartUrl({
            origin,
            port: loopback?.port ?? callbackPort,
            codeChallenge,
            state,
            method,
            lang: ctx.lang,
          })
          ctx.notify({ type: 'auth_url', url: startUrl })
          if (ctx.openExternal) {
            try {
              await ctx.openExternal(startUrl)
            } catch {
              // Opening the browser is best-effort; manual paste still works.
            }
          }

          const promptForCode = (async (): Promise<string> => {
            const input = await ctx.prompt({
              type: 'text',
              message:
                'Complete sign-in in your browser, or paste the callback URL / one-time code here:',
              placeholder: 'http://127.0.0.1:.../callback?code=...&state=...',
              signal: ctx.signal,
            })
            return parseFatiaoCallbackInput(input ?? '', state)
          })()
          // The loopback listener usually wins, leaving the prompt pending: a
          // late rejection (cancel/abort) must never surface as unhandled.
          promptForCode.catch(() => {})

          const code = loopback
            ? await Promise.race([loopback.result, promptForCode])
            : await promptForCode
          if (ctx.signal?.aborted) throw fatiaoAbortError()
          secrets.push(code)
          const res = await postJson(
            '/api/auth/exchange',
            { code, codeVerifier },
            undefined,
            ctx.signal,
            API_TIMEOUT_MS,
          )
          if (!res.ok) {
            const mapped = await readApiError(res, secrets)
            throw new Error(`${mapped.code}: ${mapped.message}`)
          }
          payload = asRecord(await res.json().catch(() => undefined))
        } finally {
          // Always release the loopback socket: success, abort, error or a
          // manual-paste win must never leave the port (or keep-alive socket) open.
          loopback?.close()
        }
      }

      const session = payload as FatiaoSessionResponse
      const access = asString(session.accessToken) ?? asString(session.token)
      const refresh = typeof session.refreshToken === 'string' ? session.refreshToken : ''
      if (!access) {
        throw new Error(
          'E_FATIAOAI_INVALID_RESPONSE: FatiaoAI sign-in response did not include an access token',
        )
      }
      secrets.push(access, refresh)

      const user = asRecord(session.user)
      const steam = asRecord(session.steam)
      const expiresIn =
        typeof session.expiresIn === 'number' && session.expiresIn > 0
          ? session.expiresIn
          : DEFAULT_EXPIRES_IN_SECONDS
      const accountEmail = asString(user.email)
      const accountDisplayName = asString(user.displayName)
      const rawSteamId = steam.steamid64 ?? steam.steamId64 ?? session.steamid
      const steamId64 = asString(rawSteamId !== undefined && rawSteamId !== null ? String(rawSteamId) : undefined)
      const steamPermanent = steam.permanent === true || steam.permanentOwner === true

      let accountLabel: string
      if (method === 'steam_ticket') {
        if (accountEmail) {
          accountLabel = accountEmail
        } else {
          let persona: string | undefined
          try {
            if (opts?.getSteamPersonaName) {
              persona = await opts.getSteamPersonaName()
            } else {
              const mod = await import('../../../workshop/steamProfile')
              const profile = await mod.getSteamProfileAsync()
              persona = asString((profile as unknown as Record<string, unknown>).personaName) ?? asString(profile.name)
            }
          } catch {
            persona = undefined
          }
          accountLabel = persona ?? 'Steam'
        }
      } else {
        accountLabel = accountEmail ?? accountDisplayName ?? (steamId64 ? 'Steam' : 'Fatiao AI')
      }

      const plan = steamPermanent ? 'Steam' : 'FatiaoAI'
      const extra: Record<string, unknown> = { origin }
      if (steamId64) extra.steamId64 = steamId64
      extra.authMethod = method

      // Race guard (auto-connect only): if the user signed in/out manually
      // while this background login was in flight, the manual action wins —
      // do not overwrite its credential and do not clear the opt-out file.
      if (
        autoConnect &&
        (ctx.signal?.aborted || isFatiaoAiAutoConnectOptedOut(ctx.dataRoot))
      ) {
        return
      }
      let writeSkipped = false
      await store.modify('fatiaoai-oauth', async (current) => {
        if (autoConnect) {
          if (
            ctx.signal?.aborted ||
            isFatiaoAiAutoConnectOptedOut(ctx.dataRoot) ||
            current?.type === 'oauth'
          ) {
            writeSkipped = true
            return current
          }
        }
        return {
          type: 'oauth',
          access,
          refresh,
          expires: Date.now() + expiresIn * 1000,
          ...(accountEmail ? { email: accountEmail } : {}),
          accountLabel,
          plan,
          extra,
        } as unknown as Credential
      })

      if (!writeSkipped && ctx.dataRoot) setFatiaoAiAutoConnectOptOut(ctx.dataRoot, false)
    },

    async logout(ctx: OAuthAdapterContext): Promise<void> {
      setFatiaoAiAutoConnectOptOut(ctx.dataRoot, true)
      const store = opts?.credentialStore ?? getOAuthCredentialStore()
      if (!store) return
      let cred: Credential | undefined
      try {
        cred = await store.read('fatiaoai-oauth')
      } catch {
        return
      }
      if (!cred || cred.type !== 'oauth') return
      const stored = cred as OAuthStoredCredential
      const access = typeof stored.access === 'string' ? stored.access : ''
      const keyId = asString(stored.extra?.consumerKeyId)

      if (access.length > 0 && keyId) {
        let res: Response | undefined
        try {
          res = await fetchWithDeadline(
            doFetch,
            `${origin}/v2/account/keys/${encodeURIComponent(keyId)}/revoke`,
            {
              method: 'POST',
              headers: { Authorization: `Bearer ${access}`, Accept: 'application/json' },
              redirect: 'error',
            },
            LOGOUT_TIMEOUT_MS,
            ctx.signal,
          )
        } catch {
          // Remote revocation is best-effort; local logout always proceeds.
        } finally {
          await discardResponseBody(res)
        }
      }

      if (typeof stored.refresh === 'string' && stored.refresh.length > 0) {
        let res: Response | undefined
        try {
          res = await fetchWithDeadline(
            doFetch,
            `${origin}/api/auth/logout`,
            {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Accept: 'application/json',
                ...(access.length > 0 ? { Authorization: `Bearer ${access}` } : {}),
              },
              body: JSON.stringify({ refreshToken: stored.refresh }),
              redirect: 'error',
            },
            LOGOUT_TIMEOUT_MS,
            ctx.signal,
          )
        } catch {
          // Best-effort only.
        } finally {
          await discardResponseBody(res)
        }
      }
    },

    needsRefresh(cred: OAuthStoredCredential, nowMs: number): boolean {
      return needsRefreshForCred(cred, nowMs)
    },

    refresh(ctx: OAuthAdapterContext, cred: OAuthStoredCredential): Promise<OAuthStoredCredential> {
      return refreshCredential(ctx, cred)
    },

    async status(_ctx: OAuthAdapterContext, cred: OAuthStoredCredential) {
      return {
        signedIn: true,
        status: 'connected' as const,
        accountLabel: cred.accountLabel ?? cred.email,
        plan: cred.plan ?? 'FatiaoAI',
      }
    },

    async listModels(ctx: OAuthAdapterContext, cred: OAuthStoredCredential): Promise<OAuthModelDef[]> {
      const fallback = () => markFallbackModelList([...FATIAOAI_FALLBACK_MODELS])
      const token = asString(cred.access)
      try {
        const res = await fetchWithDeadline(
          doFetch,
          `${origin}/api/catalog/models`,
          {
            method: 'GET',
            headers: {
              Accept: 'application/json',
              'Cache-Control': 'no-cache',
              ...(token ? { Authorization: `Bearer ${token}` } : {}),
            },
            cache: 'no-store',
            redirect: 'error',
          },
          OAUTH_LIST_MODELS_TIMEOUT_MS,
          ctx.signal,
        )
        if (!res.ok) {
          await discardResponseBody(res)
          return fallback()
        }
        const payload = asRecord(await res.json().catch(() => undefined))
        const rows = payload.data
        if (!Array.isArray(rows)) return fallback()

        const models: OAuthModelDef[] = parseCatalogModelRows(rows).map((row) => ({
          id: row.id,
          name: row.name,
          api: row.api,
          reasoning: row.reasoning,
          ...(row.reasoning ? { thinkingLevelMap: { ...FATIAOAI_THINKING_LEVEL_MAP } } : {}),
          compat: { ...FATIAOAI_OPENAI_COMPAT },
          input: row.input,
          ...(row.inputModalities !== undefined
            ? { inputModalities: normalizeOAuthInputModalities(row.inputModalities) }
            : {}),
          contextWindow: row.contextWindow,
          maxTokens: row.maxTokens,
        }))
        return models.length > 0 ? models : fallback()
      } catch {
        return fallback()
      }
    },

    async forwardRequest(ctx: OAuthForwardContext, req: OAuthForwardRequest): Promise<Response> {
      const cred = await ctx.getCredential()
      if (!cred || cred.type !== 'oauth') throw new Error('FatiaoAI sign-in required')
      const stored = cred as unknown as OAuthStoredCredential
      const accessToken = asString(stored.access) ?? ''
      if (accessToken.length === 0) {
        throw new OAuthCredentialExpiredError('FatiaoAI sign-in required')
      }
      const legacyKeyId = asString(stored.extra?.consumerKeyId)
      if (stored.extra?.consumerApiKey !== undefined || stored.extra?.consumerKeyId !== undefined) {
        fireAndForgetLegacyCleanup(accessToken, legacyKeyId)
      }

      const rawPath = typeof req.path === 'string' && req.path.length > 0 ? req.path : '/'
      const normalizedPath =
        rawPath === '/oauth/v1' || rawPath.startsWith('/oauth/v1/')
          ? rawPath
          : rawPath === '/v1' || rawPath.startsWith('/v1/')
            ? '/oauth' + rawPath
            : '/oauth/v1/' + rawPath.replace(/^\/+/, '')
      const targetUrl = `${origin}${normalizedPath}${req.search || ''}`

      const dropHeaders = new Set([
        'host',
        'authorization',
        'content-length',
        'connection',
        'cookie',
        'x-api-key',
      ])
      const headers: Record<string, string> = {}
      for (const [key, value] of Object.entries(req.headers)) {
        const lower = key.toLowerCase()
        if (dropHeaders.has(lower)) continue
        headers[lower] = value
      }
      headers.authorization = 'Bearer ' + accessToken

      const body =
        req.method === 'GET' || req.method === 'HEAD'
          ? undefined
          : req.body.byteLength > 0
            ? (Buffer.from(req.body) as unknown as BodyInit)
            : undefined

      const res = await doFetch(targetUrl, {
        method: req.method,
        headers,
        body,
        signal: ctx.signal,
        redirect: 'error',
      })
      await ctx.onResponse(res)
      return res
    },

    async readQuota(ctx: OAuthAdapterContext, cred: OAuthStoredCredential): Promise<QuotaSnapshot> {
      let current = cred
      if (needsRefreshForCred(current, Date.now()) && typeof current.refresh === 'string' && current.refresh.length > 0) {
        try {
          current = await refreshCredential(ctx, current)
        } catch (err) {
          if (err instanceof OAuthCredentialExpiredError) return emptySnapshot('expired')
          // Transient refresh failure: fall through with the existing token.
        }
      }

      let token = asString(current.access) ?? ''
      if (!token) return emptySnapshot('expired', 'FatiaoAI credential expired')

      let res: Response
      try {
        res = await readBalanceWithTimeout(token, ctx.signal)
      } catch (err) {
        return emptySnapshot('error', sanitizeOAuthError(errorText(err)))
      }

      if (res.status === 401 && typeof current.refresh === 'string' && current.refresh.length > 0) {
        await discardResponseBody(res)
        try {
          current = await refreshCredential(ctx, current)
          token = asString(current.access) ?? ''
          res = await readBalanceWithTimeout(token, ctx.signal)
        } catch {
          return emptySnapshot('expired', 'FatiaoAI session expired')
        }
      }
      if (res.status === 401) {
        await discardResponseBody(res)
        return emptySnapshot('expired', 'FatiaoAI session expired')
      }
      if (!res.ok) {
        await discardResponseBody(res)
        return emptySnapshot('error', sanitizeOAuthError(`FatiaoAI balance request failed: ${res.status}`))
      }

      const data = (await res.json().catch(() => undefined)) as FatiaoBalanceResponse | undefined
      if (!data || typeof data !== 'object') {
        return emptySnapshot('error', 'Invalid FatiaoAI balance response')
      }

      const availNum = Number(data.balances?.availableUsd ?? 0)
      const safeAvail = Number.isFinite(availNum) ? availNum : 0
      const balanceWindow: QuotaWindow = {
        id: 'fatiaoai_balance',
        name: 'Balance',
        display: `$${safeAvail.toFixed(2)}`,
        amount: safeAvail,
        unit: 'USD',
        status: safeAvail > 0 ? 'ok' : 'warn',
      }
      const steamPermanent = Boolean(data.steam?.permanent ?? data.steam?.permanentOwner ?? data.bonus?.steamPermanent)
      const boundEmail = asString(data.user?.email)
      const windows: QuotaWindow[] = [balanceWindow]
      if (data.bonus && typeof data.bonus === 'object') {
        const b = data.bonus
        const progress = b.unlockProgress ?? {
          ownershipDaysElapsed: 0,
          ownershipDaysRequired: 14,
          ownershipDaysRemaining: 14,
          hasPaidTopup: false,
        }
        windows.push({
          id: 'fatiaoai_bonus',
          name: 'Bonus',
          pool: String(b.status ?? 'ineligible'),
          amount: Number(b.grantedUsd ?? 0) || 0,
          limit: Number(b.totalUsd ?? 5) || 5,
          used: Number(progress.ownershipDaysElapsed ?? 0) || 0,
          display:
            b.status === 'frozen'
              ? String(b.frozenUsd ?? '0.00000000')
              : String(b.pendingUsd ?? '0.00000000'),
          status: b.status === 'frozen' ? 'warn' : 'ok',
          note: JSON.stringify({
            status: b.status ?? 'ineligible',
            availableUsd: String(data.balances?.availableUsd ?? '0.00000000'),
            heldUsd: String(data.balances?.heldUsd ?? '0.00000000'),
            grantedUsd: String(b.grantedUsd ?? '0.00000000'),
            pendingUsd: String(b.pendingUsd ?? '0.00000000'),
            frozenUsd: String(b.frozenUsd ?? '0.00000000'),
            totalUsd: String(b.totalUsd ?? '5.00000000'),
            unlockReason: b.unlockReason ?? null,
            ownershipDaysElapsed: Number(progress.ownershipDaysElapsed ?? 0) || 0,
            ownershipDaysRequired: Number(progress.ownershipDaysRequired ?? 14) || 14,
            ownershipDaysRemaining: Number(progress.ownershipDaysRemaining ?? 14) || 14,
            hasPaidTopup: Boolean(progress.hasPaidTopup),
            steamLinked: Boolean(data.steam?.linked),
            steamPermanent,
            hasEmail: Boolean(boundEmail),
          }),
        })
      } else {
        // Always emit the bonus metadata window so the renderer knows whether
        // Steam and Email are bound even when /api/me/balance omits `bonus`.
        const status = steamPermanent ? 'claimable' : 'ineligible'
        windows.push({
          id: 'fatiaoai_bonus',
          name: 'Bonus',
          pool: status,
          amount: 0,
          limit: 5,
          used: 0,
          display: '0.00000000',
          status: 'ok',
          note: JSON.stringify({
            status,
            availableUsd: String(data.balances?.availableUsd ?? '0.00000000'),
            heldUsd: String(data.balances?.heldUsd ?? '0.00000000'),
            grantedUsd: '0.00000000',
            pendingUsd: '0.00000000',
            frozenUsd: '0.00000000',
            totalUsd: '5.00000000',
            unlockReason: null,
            ownershipDaysElapsed: 0,
            ownershipDaysRequired: 14,
            ownershipDaysRemaining: 14,
            hasPaidTopup: false,
            steamLinked: Boolean(data.steam?.linked),
            steamPermanent,
            hasEmail: Boolean(boundEmail),
          }),
        })
      }

      return {
        providerId: 'fatiaoai-oauth',
        status: 'ok',
        accountLabel: boundEmail ?? cred.email ?? cred.accountLabel,
        plan: steamPermanent ? 'Steam' : 'FatiaoAI',
        windows,
        source: 'active',
        readAt: new Date().toISOString(),
        usageUrl: `${origin}/console`,
      }
    },
  }

  return adapter
}

export const fatiaoAiOAuthAdapter = createFatiaoAiOAuthAdapter()

type FreshAccessTokenResult = {
  accessToken: string
  origin: string
  steamId64?: string
}

/**
 * Reusable console-access-token reader for future Steam MicroTxn work (#12).
 *
 * Reads `fatiaoai-oauth`, refreshes a near-expiry session once (single-flight
 * per store + origin), and returns the fresh token plus the pinned origin.
 * Never exposes the token to the renderer or the sandboxed worker.
 */
export async function getFreshFatiaoAiAccessToken(
  credStore: FatiaoCredentialStore,
  opts?: {
    dataRoot?: string
    signal?: AbortSignal
    origin?: string
    env?: NodeJS.ProcessEnv
    fetchFn?: typeof globalThis.fetch
  },
): Promise<FreshAccessTokenResult> {
  const credential = await credStore.read('fatiaoai-oauth')
  if (!credential || credential.type !== 'oauth') {
    throw new OAuthCredentialExpiredError('FatiaoAI account not signed in')
  }
  const stored = credential as OAuthStoredCredential
  const storedOrigin = asString(stored.extra?.origin)
  const resolvedOrigin = resolveFatiaoAiOrigin(opts?.origin ?? storedOrigin, opts?.env)

  const resultFor = (cred: OAuthStoredCredential): FreshAccessTokenResult => {
    const steamId = asString(cred.extra?.steamId64)
    return {
      accessToken: cred.access,
      origin: resolvedOrigin,
      ...(steamId ? { steamId64: steamId } : {}),
    }
  }

  if (!needsRefreshForCred(stored, Date.now())) {
    return resultFor(stored)
  }

  const adapter = createFatiaoAiOAuthAdapter({
    origin: resolvedOrigin,
    fetchFn: opts?.fetchFn,
    credentialStore: credStore,
  })
  // adapter.refresh is the shared per-provider single-flight path (and checks
  // the current stored credential for a fresher rotation before networking).
  const refreshed = await adapter.refresh?.(
    { dataRoot: opts?.dataRoot ?? '', signal: opts?.signal },
    stored,
  )
  const latest =
    refreshed ??
    ((await credStore.read('fatiaoai-oauth')) as OAuthStoredCredential | undefined) ??
    stored
  return resultFor(latest)
}

export interface FatiaoAiLinkSteamResult {
  linked: true
  steamId64?: string
  steamPermanent: boolean
  migrated: boolean
}

function extractLinkSteamId64(payload: Record<string, unknown>): string | undefined {
  const directRaw =
    payload.steamid ??
    asRecord(payload.steam).steamid64 ??
    asRecord(payload.steam).steamId64 ??
    asRecord(payload.steam).steamid
  if (directRaw !== undefined && directRaw !== null) {
    const direct = asString(String(directRaw))
    if (direct) return direct
  }
  const identities = payload.identities
  if (Array.isArray(identities)) {
    for (const entry of identities) {
      const rec = asRecord(entry)
      const provider = asString(rec.provider ?? rec.type ?? rec.kind)
      if (provider && provider.toLowerCase() !== 'steam') continue
      const raw = rec.steamid ?? rec.steamid64 ?? rec.steamId64 ?? rec.id ?? rec.subject
      if (raw !== undefined && raw !== null) {
        const id = asString(String(raw))
        if (id) return id
      }
    }
  } else if (typeof identities === 'object' && identities !== null) {
    const steamEntry = asRecord(asRecord(identities).steam)
    const raw = steamEntry.steamid ?? steamEntry.steamid64 ?? steamEntry.steamId64 ?? steamEntry.id
    if (raw !== undefined && raw !== null) {
      const id = asString(String(raw))
      if (id) return id
    }
  }
  return undefined
}

/**
 * Bind (attach) the local Steam account to the currently signed-in FatiaoAI
 * account.
 *
 * Uses the stored OAuth access token (with a one-shot 401 refresh retry) plus
 * a local Steam session ticket. Both the token and ticket are redacted from
 * every thrown error; the response updates `extra.steamId64` and the plan.
 */
export async function linkFatiaoAiSteamAccount(
  store: FatiaoCredentialStore | undefined,
  opts?: FatiaoAiAdapterOptions & { dataRoot?: string; signal?: AbortSignal },
): Promise<FatiaoAiLinkSteamResult> {
  if (!store) {
    throw new OAuthCredentialExpiredError('FatiaoAI account not signed in')
  }
  const fresh = await getFreshFatiaoAiAccessToken(store, {
    dataRoot: opts?.dataRoot,
    fetchFn: opts?.fetchFn,
    origin: opts?.origin,
    env: opts?.env,
    signal: opts?.signal,
  })
  const origin = fresh.origin
  const doFetch: typeof globalThis.fetch =
    opts?.fetchFn ?? ((input, init) => globalThis.fetch(input, init))

  let ticketResult: FatiaoSteamTicketResult
  try {
    if (opts?.getSteamAuthTicket) {
      ticketResult = await opts.getSteamAuthTicket()
    } else {
      const { getSteamAuthTicketAsync } = await import('../../../workshop/steamProfile')
      ticketResult = await getSteamAuthTicketAsync()
    }
  } catch (err) {
    const reason = sanitizeOAuthError(errorText(err)) || 'no-steam'
    throw new Error(`E_STEAM_TICKET_UNAVAILABLE: Steam client session ticket unavailable (${reason})`)
  }
  const ticketHex =
    ticketResult?.ok &&
    typeof ticketResult.ticketHex === 'string' &&
    ticketResult.ticketHex.length > 0
      ? ticketResult.ticketHex
      : undefined
  if (!ticketHex) {
    const reason = ticketResult?.reason ?? 'no-steam'
    throw new Error(`E_STEAM_TICKET_UNAVAILABLE: Steam client session ticket unavailable (${reason})`)
  }

  let accessToken = fresh.accessToken
  const secrets: (string | undefined)[] = [accessToken, ticketHex]
  const postLink = (token: string): Promise<Response> =>
    fetchWithDeadline(
      doFetch,
      `${origin}/api/auth/steam/link`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ ticket: ticketHex }),
        redirect: 'error',
      },
      API_TIMEOUT_MS,
      opts?.signal,
    )

  let res = await postLink(accessToken)
  if (res.status === 401) {
    await discardResponseBody(res)
    try {
      const currentRaw = await store.read('fatiaoai-oauth')
      if (!currentRaw || currentRaw.type !== 'oauth') {
        throw new OAuthCredentialExpiredError('FatiaoAI account not signed in')
      }
      const current = currentRaw as OAuthStoredCredential
      const adapter = createFatiaoAiOAuthAdapter({
        origin,
        fetchFn: doFetch,
        credentialStore: store,
      })
      if (!adapter.refresh) throw new OAuthCredentialExpiredError('FatiaoAI session expired')
      const refreshed =
        current.access !== accessToken
          ? current
          : await adapter.refresh(
              {
                dataRoot: opts?.dataRoot ?? '',
                signal: opts?.signal ?? new AbortController().signal,
              },
              current,
            )
      const nextToken = asString(refreshed?.access)
      if (!nextToken) throw new OAuthCredentialExpiredError('FatiaoAI session expired')
      accessToken = nextToken
      secrets.push(accessToken)
    } catch (err) {
      if (err instanceof OAuthCredentialExpiredError) {
        throw new Error(`${err.message}`)
      }
      throw new Error(sanitizeOAuthError(errorText(err)))
    }
    res = await postLink(accessToken)
  }
  if (!res.ok) {
    const mapped = await readApiError(res, secrets)
    throw new Error(`${mapped.code}: ${mapped.message}`)
  }
  const payload = asRecord(await res.json().catch(() => undefined))
  const steam = asRecord(payload.steam)
  const steamId64 = extractLinkSteamId64(payload)
  const steamPermanent = steam.permanent === true || steam.permanentOwner === true
  const migrated = payload.migrated === true

  await store.modify('fatiaoai-oauth', async (current) => {
    if (!current || current.type !== 'oauth') return current
    const base = current as unknown as OAuthStoredCredential
    const extra: Record<string, unknown> = { ...(base.extra ?? {}) }
    if (steamId64) extra.steamId64 = steamId64
    return {
      ...base,
      type: 'oauth',
      ...(steamPermanent ? { plan: 'Steam' } : {}),
      extra,
    } as unknown as Credential
  })

  return {
    linked: true,
    ...(steamId64 ? { steamId64 } : {}),
    steamPermanent,
    migrated,
  }
}

function amountString(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim() !== '') return value.trim()
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return undefined
}

/**
 * Redeem a buyer gift card against the signed-in FatiaoAI account.
 *
 * The submitted code is treated as a secret: it is validated before any
 * network call, sent only in the strict `{ code }` JSON body, and redacted
 * from every thrown error message.
 */
export async function redeemFatiaoAiGiftCard(
  store: FatiaoCredentialStore | undefined,
  params: { code: string; dataRoot?: string; signal?: AbortSignal },
): Promise<import('../sharing/types').FatiaoGiftCardRedeemResult> {
  const trimmedCode = typeof params?.code === 'string' ? params.code.trim() : ''
  if (trimmedCode.length === 0 || trimmedCode.length > 64) {
    throw new Error('E_INVALID_GIFT_CARD_CODE: Invalid gift card code')
  }
  if (!store) {
    throw new OAuthCredentialExpiredError('FatiaoAI account not signed in')
  }
  const fresh = await getFreshFatiaoAiAccessToken(store, { dataRoot: params.dataRoot })
  const rawEnv =
    typeof process.env[FATIAOAI_ORIGIN_ENV] === 'string' ? process.env[FATIAOAI_ORIGIN_ENV]!.trim() : ''
  const origin = rawEnv.length > 0 ? resolveFatiaoAiOrigin() : fresh.origin || resolveFatiaoAiOrigin()
  const doFetch: typeof globalThis.fetch = (input, init) => globalThis.fetch(input, init)
  const secrets: (string | undefined)[] = [trimmedCode, fresh.accessToken]

  const postRedeem = (accessToken: string): Promise<Response> => {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      Authorization: `Bearer ${accessToken}`,
    }
    return fetchWithDeadline(
      doFetch,
      `${origin}/v2/account/gift-cards/redeem`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ code: trimmedCode }),
        redirect: 'error',
      },
      API_TIMEOUT_MS,
      params.signal,
    )
  }

  let accessToken = fresh.accessToken
  let res = await postRedeem(accessToken)
  if (res.status === 401) {
    await discardResponseBody(res)
    try {
      const currentRaw = await store.read('fatiaoai-oauth')
      if (!currentRaw || currentRaw.type !== 'oauth') {
        throw new OAuthCredentialExpiredError('FatiaoAI account not signed in')
      }
      const current = currentRaw as OAuthStoredCredential
      const adapter = createFatiaoAiOAuthAdapter({
        origin,
        fetchFn: doFetch,
        credentialStore: store,
      })
      if (!adapter.refresh) throw new OAuthCredentialExpiredError('FatiaoAI session expired')
      const refreshed =
        current.access !== accessToken
          ? current
          : await adapter.refresh(
              { dataRoot: params.dataRoot ?? '', signal: params.signal ?? new AbortController().signal },
              current,
            )
      const nextToken = asString(refreshed?.access)
      if (!nextToken) throw new OAuthCredentialExpiredError('FatiaoAI session expired')
      accessToken = nextToken
      secrets.push(accessToken)
    } catch (err) {
      if (err instanceof OAuthCredentialExpiredError) {
        throw new Error(`${err.message}`)
      }
      throw new Error(sanitizeOAuthError(errorText(err)))
    }
    res = await postRedeem(accessToken)
  }
  if (!res.ok) {
    const mapped = await readApiError(res, secrets)
    throw new Error(`${mapped.code}: ${mapped.message}`)
  }
  const payload = asRecord(await res.json().catch(() => undefined))
  const data = asRecord(payload.data)
  const src = Object.keys(data).length > 0 ? { ...payload, ...data } : payload
  const redemptionRaw = asRecord(src.redemption)
  const balanceRaw = asRecord(src.balance)
  const redemptionId = asString(redemptionRaw.id)
  if (!redemptionId) {
    throw new Error('E_FATIAOAI_INVALID_RESPONSE: Invalid gift card redemption response')
  }
  return {
    redemption: {
      id: redemptionId,
      codePrefix: asString(redemptionRaw.codePrefix ?? redemptionRaw.code_prefix) ?? '',
      amountUnits: amountString(redemptionRaw.amountUnits ?? redemptionRaw.amount_units) ?? '0',
      amountUsd: amountString(redemptionRaw.amountUsd ?? redemptionRaw.amount_usd) ?? '0',
      redeemedAt: asString(redemptionRaw.redeemedAt ?? redemptionRaw.redeemed_at) ?? '',
    },
    balance: {
      availableUnits: amountString(balanceRaw.availableUnits ?? balanceRaw.available_units) ?? '0',
      availableUsd: amountString(balanceRaw.availableUsd ?? balanceRaw.available_usd) ?? '0',
    },
  }
}

export type FatiaoAiAutoConnectResult = {
  connected: boolean
  reason: 'connected' | 'unavailable' | 'opted_out' | 'already_signed_in' | 'no_steam' | 'error'
}

export type TryAutoConnectFatiaoAiWithSteamParams = {
  dataRoot?: string
  credStore?: FatiaoCredentialStore
  loginProvider?: (id: string, ctx: OAuthLoginContext) => Promise<void>
  hasSteamLaunchContext?: () => boolean | Promise<boolean>
  getSteamAuthTicket?: (opts?: { force?: boolean }) => Promise<FatiaoSteamTicketResult>
  retryDelayMs?: number
  signal?: AbortSignal
}

let autoConnectInFlight: Promise<FatiaoAiAutoConnectResult> | null = null

const PREFETCHED_STEAM_TICKET_TTL_MS = 15_000
const prefetchedSteamTickets = new Map<string, { ticketHex: string; expiresAt: number }>()

function storePrefetchedSteamTicket(dataRoot: string | undefined, ticketHex: string): void {
  if (!dataRoot || !ticketHex) return
  prefetchedSteamTickets.set(dataRoot, {
    ticketHex,
    expiresAt: Date.now() + PREFETCHED_STEAM_TICKET_TTL_MS,
  })
}

function consumePrefetchedSteamTicket(dataRoot: string | undefined): string | undefined {
  if (!dataRoot) return undefined
  const entry = prefetchedSteamTickets.get(dataRoot)
  if (!entry) return undefined
  prefetchedSteamTickets.delete(dataRoot)
  if (entry.expiresAt <= Date.now()) return undefined
  return entry.ticketHex
}

function clearPrefetchedSteamTicket(dataRoot: string | undefined): void {
  if (!dataRoot) return
  prefetchedSteamTickets.delete(dataRoot)
}

async function defaultHasSteamLaunchContext(): Promise<boolean> {
  try {
    const clientMod = await import('../../../workshop/steamClient')
    if (typeof clientMod.isHelperMode === 'function' && clientMod.isHelperMode()) return true
  } catch {
    // fall through to env/file checks
  }
  if (process.env.SteamAppId || process.env.SteamGameId || process.env.SteamOverlayGameId) return true
  try {
    return (
      existsSync(join(process.cwd(), 'steam_appid.txt')) ||
      existsSync(join(dirname(process.execPath), 'steam_appid.txt'))
    )
  } catch {
    return false
  }
}

async function runAutoConnect(params: TryAutoConnectFatiaoAiWithSteamParams): Promise<FatiaoAiAutoConnectResult> {
  const { dataRoot, credStore, loginProvider } = params
  if (!dataRoot || !credStore || !loginProvider) return { connected: false, reason: 'unavailable' }
  if (isFatiaoAiAutoConnectOptedOut(dataRoot)) return { connected: false, reason: 'opted_out' }
  try {
    const existing = await credStore.read('fatiaoai-oauth')
    if (existing && existing.type === 'oauth') return { connected: false, reason: 'already_signed_in' }
  } catch {
    return { connected: false, reason: 'error' }
  }

  const usingDefaultTicketLoader = !params.getSteamAuthTicket
  const obtainTicket = async (force = false): Promise<FatiaoSteamTicketResult> => {
    if (params.getSteamAuthTicket) return await params.getSteamAuthTicket(force ? { force: true } : undefined)
    const mod = await import('../../../workshop/steamProfile')
    return await mod.getSteamAuthTicketAsync(force ? { force: true } : undefined)
  }

  try {
    const hasSteam =
      (await (params.hasSteamLaunchContext ? params.hasSteamLaunchContext() : defaultHasSteamLaunchContext()))
    if (!hasSteam) return { connected: false, reason: 'no_steam' }
    if (params.signal?.aborted) return { connected: false, reason: 'error' }

    let ticket = await obtainTicket()
    if (!ticket?.ok && ticket?.reason === 'no-steam') {
      // Default wait must outlast STEAM_RETRY_COOLDOWN_MS (3000ms): Steam often
      // finishes sign-in 1-3s after boot, and the retry below also passes
      // { force: true } so the cooldown can never swallow it. Tests inject a
      // small retryDelayMs to stay fast.
      const delay = params.retryDelayMs ?? 3200
      if (delay > 0) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, delay)
          params.signal?.addEventListener('abort', () => { clearTimeout(timer); resolve() }, { once: true })
        })
      }
      if (params.signal?.aborted) return { connected: false, reason: 'error' }
      if (isFatiaoAiAutoConnectOptedOut(dataRoot)) return { connected: false, reason: 'opted_out' }
      try {
        const existing2 = await credStore.read('fatiaoai-oauth')
        if (existing2 && existing2.type === 'oauth') return { connected: false, reason: 'already_signed_in' }
      } catch {
        return { connected: false, reason: 'error' }
      }
      if (usingDefaultTicketLoader) {
        try {
          const mod = await import('../../../workshop/steamProfile')
          await mod.getSteamProfileAsync({ force: true })
        } catch {}
      }
      ticket = await obtainTicket(true)
    }
    if (params.signal?.aborted) return { connected: false, reason: 'error' }
    if (!ticket?.ok || !ticket.ticketHex) {
      return { connected: false, reason: ticket?.reason === 'no-steam' ? 'no_steam' : 'error' }
    }

    if (isFatiaoAiAutoConnectOptedOut(dataRoot)) return { connected: false, reason: 'opted_out' }
    try {
      const existing3 = await credStore.read('fatiaoai-oauth')
      if (existing3 && existing3.type === 'oauth') return { connected: false, reason: 'already_signed_in' }
    } catch {
      return { connected: false, reason: 'error' }
    }

    storePrefetchedSteamTicket(dataRoot, ticket.ticketHex)
    await loginProvider('fatiaoai-oauth', {
      dataRoot,
      method: 'steam_ticket',
      signal: params.signal ?? new AbortController().signal,
      prompt: async () => '',
      notify: () => {},
      // Internal marker (not part of OAuthLoginContext): tells oauth/index.ts
      // this is background auto-connect, and fatiaoai adapter.login to apply
      // the race guard at credential-write time.
      autoConnect: true,
    } as OAuthLoginContext & { autoConnect?: boolean })
    return { connected: true, reason: 'connected' }
  } catch (err) {
    try {
      console.warn(`[fatiaoai] Steam auto-connect failed: ${sanitizeOAuthError(errorText(err))}`)
    } catch {}
    return { connected: false, reason: 'error' }
  } finally {
    clearPrefetchedSteamTicket(dataRoot)
  }
}

export function tryAutoConnectFatiaoAiWithSteam(
  params: TryAutoConnectFatiaoAiWithSteamParams,
): Promise<FatiaoAiAutoConnectResult> {
  if (autoConnectInFlight) return autoConnectInFlight
  const promise = runAutoConnect(params)
  autoConnectInFlight = promise
  void promise.finally(() => {
    if (autoConnectInFlight === promise) autoConnectInFlight = null
  })
  return promise
}
