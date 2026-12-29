/**
 * FatiaoAI free-model ads + free-quota client.
 *
 * All traffic is authenticated with the desktop OAuth access token and goes to
 * the pinned FatiaoAI origin returned by `getFreshFatiaoAiAccessToken` (never
 * `api.fatiaoai.com`). This module is bundled into the sandboxed worker through
 * `oauthWiring`/`runtimePolicy`, so it must never import `electron` at module
 * scope — the persistent client device id below uses plain `node:fs`/
 * `node:path`/`node:crypto` only.
 *
 * Every first-party FatiaoAI request carries the persistent `X-Fatiao-Device-Id`
 * header (weekly free-quota accounting is per device). Third-party ad creative
 * / tracker pixels NEVER receive it, nor the bearer token.
 */
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { FatiaoCredentialStore } from '../types'
import { getActiveDesktopRuntimePolicy, type FreeModelAdsRuntimePolicy } from '../runtimePolicy'
import { getFreshFatiaoAiAccessToken, resolveFatiaoAiOrigin } from './fatiaoai'
import { sanitizeOAuthError } from './shared'

export type FatiaoAiAdPlacement = 'composer_working' | 'reply_footer'
export type FatiaoAiAdSurface = 'desktop' | 'web'
export type FatiaoAiAdEventName = 'rendered' | 'viewable' | 'click' | 'dismissed'

export type FatiaoAiAdCard = {
  campaignId?: string
  provider?: string
  brandName?: string
  title: string
  body?: string
  ctaLabel?: string
  clickUrl: string
  iconUrl?: string
  imageUrl?: string
  badgeLabel?: string
}

export type FatiaoAiAdTrackers = {
  rendered?: string
  viewable?: string
  click?: string
}

export type FatiaoAiAdFillStatus =
  | 'filled'
  | 'no_fill'
  | 'suppressed_first_turn'
  | 'disabled'
  | 'not_eligible'

export type FatiaoAiAdFillResponse = {
  status: FatiaoAiAdFillStatus
  impressionToken?: string
  provider?: string
  placement?: FatiaoAiAdPlacement
  renderMode?: 'native_card' | 'client_sdk'
  expiresAt?: string
  policy?: FreeModelAdsRuntimePolicy
  card?: FatiaoAiAdCard
  trackers?: FatiaoAiAdTrackers
  reason?: string
}

export type FatiaoAiAdFillParams = {
  modelId: string
  surface?: FatiaoAiAdSurface
  placement: FatiaoAiAdPlacement
  prompt?: string
  reply?: string
  locale?: string
  sessionId?: string
  turnIndex?: number
}

export type FatiaoAiAdEventResult = {
  ok: boolean
  recorded: boolean
  reason?: string
}

export type RecordFatiaoAiAdEventParams = {
  impressionToken: string
  event: FatiaoAiAdEventName
  viewDurationMs?: number
  visibleRatio?: number
  isTrusted?: boolean
  trackerUrl?: string
}

export type FatiaoAiFreeQuotaModelUsage = {
  modelId: string
  displayName: string
  dailyAccountTokenLimit: number
  weeklyAccountTokenLimit?: number
  usedTokens: number
  remainingTokens: number
  usedPct?: number
  remainingPct?: number
  isExhausted?: boolean
  windowStart: string
  resetAt: string
}

/** Rolling 7-day (weekly) free-quota aggregate used by the renderer's percentage UI. */
export type FatiaoAiWeeklyQuotaSummary = {
  usedTokens?: number
  limitTokens?: number
  remainingTokens?: number
  active?: boolean
  quotaWindow?: string
  usedPct: number
  remainingPct: number
  isExhausted: boolean
  windowDays: number
  windowStart: string
  windowEnd?: string
  resetAt: string
}

export type FatiaoAiFreeQuotaStatus = {
  quotaWindow?: string
  windowDays?: number
  windowStart?: string
  windowEnd?: string
  quotaActive?: boolean
  resetAt?: string
  usedPct?: number
  remainingPct?: number
  isExhausted?: boolean
  beijingDate: string
  dayStart: string
  dayEnd: string
  latestManualResetAt?: string | null
  weeklyQuota?: FatiaoAiWeeklyQuotaSummary
  freeModels?: FatiaoAiFreeQuotaModelUsage[]
  vouchers: {
    availableCount: number
    pendingCount?: number
    redeemedThisWeek?: number
    redeemedTotal?: number
    redeemedToday: number
    dailyRedeemLimit: number
    isExhausted?: boolean
    canResetNow: boolean
    nextExpiringAt?: string | null
    expiryDays: number
  }
  referral: {
    code: string
    inviteUrl: string
    qualifiedFriends: number
    pendingFriends: number
    pendingCount?: number
    hasPendingInviteeCard?: boolean
    vouchersEarnedTotal: number
  }
}

export type FatiaoAiFreeQuotaResetResult = {
  status: FatiaoAiFreeQuotaStatus
  resetAt: string
  voucherId: string
  resetId?: string
}

export type FatiaoAiAdsOptions = {
  dataRoot?: string
  origin?: string
  env?: NodeJS.ProcessEnv
  fetchFn?: typeof globalThis.fetch
  signal?: AbortSignal
}

export class FatiaoAiAdsApiError extends Error {
  readonly code: string
  readonly status?: number
  constructor(code: string, message: string, status?: number) {
    super(message)
    this.name = 'FatiaoAiAdsApiError'
    this.code = code
    if (status !== undefined) this.status = status
  }
}

const TRACKER_EVENTS = new Set<FatiaoAiAdEventName>(['rendered', 'viewable', 'click'])
const STATUS_VALUES = new Set<FatiaoAiAdFillStatus>([
  'filled',
  'no_fill',
  'suppressed_first_turn',
  'disabled',
  'not_eligible',
])
const SAFE_ERROR_CODE_RE = /^E_[A-Z0-9_]+$/
const MAX_AD_URL_LENGTH = 2048
const TRACKER_TIMEOUT_MS = 3000
const EVENT_TIMEOUT_MS = 5000
const QUOTA_STATUS_TIMEOUT_MS = 8000
const QUOTA_RESET_TIMEOUT_MS = 10_000

// ── persistent local client device id ─────────────────────────────────────

const CLIENT_DEVICE_ID_FILE = '.fatiao-client-device-id'
const CLIENT_DEVICE_ID_RE = /^[A-Za-z0-9_-]{12,128}$/
const CLIENT_DEVICE_ID_HEADER = 'X-Fatiao-Device-Id'

/** `<dataRoot>` → persisted device id (only successful reads/writes are cached). */
const clientDeviceIdCache = new Map<string, string>()
/** Process-scoped fallback used when no data root is available or writes fail. */
let processScopedDeviceId: string | null = null

function generateClientDeviceId(): string {
  try {
    return randomUUID()
  } catch {
    // `randomUUID` is unavailable only on exotic builds; never throw into chat.
    const stamp = Date.now().toString(36)
    const noise = Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2)
    return `${stamp}-${noise}`.slice(0, 64).padEnd(16, '0')
  }
}

function processDeviceId(): string {
  if (processScopedDeviceId === null) processScopedDeviceId = generateClientDeviceId()
  return processScopedDeviceId
}

/**
 * Resolve (and persist) this install's stable, non-secret client device id.
 *
 * Backed by `<dataRoot>/.fatiao-client-device-id` (mode `0o600`). Pure Node —
 * this file is loaded inside the sandboxed worker, so no `electron` import is
 * allowed. Never throws: an empty/unwritable data root degrades to a
 * process-scoped UUID.
 */
export function resolveFatiaoClientDeviceId(dataRoot?: string): string {
  const key = typeof dataRoot === 'string' ? dataRoot.trim() : ''
  if (key === '') return processDeviceId()
  const cached = clientDeviceIdCache.get(key)
  if (cached) return cached

  const filePath = join(key, CLIENT_DEVICE_ID_FILE)
  try {
    if (existsSync(filePath)) {
      const stored = readFileSync(filePath, 'utf8').trim()
      if (CLIENT_DEVICE_ID_RE.test(stored)) {
        clientDeviceIdCache.set(key, stored)
        return stored
      }
    }
  } catch {
    // Unreadable/corrupt file: fall through and regenerate below.
  }

  const fresh = generateClientDeviceId()
  try {
    mkdirSync(key, { recursive: true, mode: 0o700 })
    writeFileSync(filePath, fresh, { encoding: 'utf8', mode: 0o600 })
    clientDeviceIdCache.set(key, fresh)
    return fresh
  } catch {
    // Disk unwritable/read-only: keep an in-memory id for this process only.
    return processDeviceId()
  }
}

/** Test/teardown hook: drop the per-data-root cache (never called in prod paths). */
export function resetFatiaoClientDeviceIdCache(): void {
  clientDeviceIdCache.clear()
  processScopedDeviceId = null
}

function firstPartyHeaders(
  deviceId: string,
  headers: Record<string, string>,
): Record<string, string> {
  return { ...headers, 'X-Fatiao-Device-Id': deviceId }
}

function resolveRequestDeviceId(dataRoot?: string): string {
  try {
    return resolveFatiaoClientDeviceId(dataRoot)
  } catch {
    return processDeviceId()
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

function safeErrorCode(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  return SAFE_ERROR_CODE_RE.test(trimmed) ? trimmed : undefined
}

function safeErrorMessage(message: string, secrets: readonly (string | undefined)[] = []): string {
  let out = message
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length > 0) out = out.split(secret).join('[REDACTED]')
  }
  return sanitizeOAuthError(out)
}

function isTimeoutError(err: unknown): boolean {
  return Boolean(
    err &&
      typeof err === 'object' &&
      'name' in err &&
      (err as { name?: unknown }).name === 'TimeoutError',
  )
}

function toStructuredError(
  err: unknown,
  secrets: readonly (string | undefined)[] = [],
  fallbackCode = 'E_FATIAOAI_NETWORK',
): FatiaoAiAdsApiError {
  if (err instanceof FatiaoAiAdsApiError) return err
  const rawCode =
    err && typeof err === 'object' && 'code' in err
      ? safeErrorCode((err as { code?: unknown }).code)
      : undefined
  const code = rawCode ?? (isTimeoutError(err) ? 'E_FATIAOAI_TIMEOUT' : fallbackCode)
  const message = safeErrorMessage(err instanceof Error ? err.message : String(err), secrets)
  const status =
    err && typeof err === 'object' && 'status' in err && typeof (err as { status?: unknown }).status === 'number'
      ? ((err as { status: number }).status)
      : undefined
  return new FatiaoAiAdsApiError(code, message || 'FatiaoAI request failed', status)
}

async function discardResponseBody(res: Response | undefined): Promise<void> {
  if (!res) return
  try {
    await res.body?.cancel()
  } catch {
    // Already consumed/errored; nothing left to release.
  }
}

// ── context sanitisation ──────────────────────────────────────────────────

const PEM_PRIVATE_KEY_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g
const BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi
const URL_USERINFO_RE = /\b([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^\s/@]+)@/g
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g
const SK_TOKEN_RE = /\bsk-[A-Za-z0-9_-]+\b/g
const FATIAOAI_TOKEN_RE = /\bfatiaoai_[A-Za-z0-9._-]+\b/g
const GHP_TOKEN_RE = /\bghp_[A-Za-z0-9]+\b/g
const GITHUB_PAT_RE = /\bgithub_pat_[A-Za-z0-9_]+\b/g
const AWS_ACCESS_KEY_RE = /\bAKIA[0-9A-Z]{16}\b/g
const LONG_SECRET_RE = /(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{32,}(?![A-Za-z0-9_-])/g

/**
 * Redact credentials/secrets from untrusted ad context and bound its length.
 */
export function sanitizeAdContextText(raw: string, maxChars = 2000): string {
  const limit = Number.isFinite(maxChars) ? Math.max(0, Math.trunc(maxChars)) : 2000
  if (typeof raw !== 'string' || raw.length === 0 || limit === 0) return ''
  let out = raw
  out = out.replace(PEM_PRIVATE_KEY_RE, '[REDACTED]')
  out = out.replace(BEARER_RE, '[REDACTED]')
  out = out.replace(URL_USERINFO_RE, '$1[REDACTED]@')
  out = out.replace(EMAIL_RE, '[REDACTED]')
  out = out.replace(SK_TOKEN_RE, '[REDACTED]')
  out = out.replace(FATIAOAI_TOKEN_RE, '[REDACTED]')
  out = out.replace(GHP_TOKEN_RE, '[REDACTED]')
  out = out.replace(GITHUB_PAT_RE, '[REDACTED]')
  out = out.replace(AWS_ACCESS_KEY_RE, '[REDACTED]')
  out = out.replace(LONG_SECRET_RE, '[REDACTED]')
  out = out.replace(/\s+/g, ' ').trim()
  if (out.length > limit) {
    out = out.slice(0, limit)
    const lastCode = out.charCodeAt(out.length - 1)
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) out = out.slice(0, -1)
    out = out.trimEnd()
  }
  return out
}

// ── URL safety ────────────────────────────────────────────────────────────

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase()
  return host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1'
}

/**
 * Allow https URLs and loopback http URLs, rejecting credentials and all
 * script/data/file/non-loopback-http schemes.
 */
export function isSafeAdUrl(raw: string): boolean {
  if (typeof raw !== 'string') return false
  const trimmed = raw.trim()
  if (trimmed.length === 0 || trimmed.length > MAX_AD_URL_LENGTH) return false
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return false
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    return false
  }
  if (url.username !== '' || url.password !== '') return false
  if (url.protocol === 'https:') return true
  if (url.protocol === 'http:') return isLoopbackHost(url.hostname)
  return false
}

// ── auth / fetch helpers ──────────────────────────────────────────────────

async function resolveAuth(
  credStore: FatiaoCredentialStore | undefined,
  opts: FatiaoAiAdsOptions,
): Promise<{ accessToken: string; origin: string }> {
  if (!credStore) {
    throw new FatiaoAiAdsApiError('E_OAUTH_EXPIRED', 'FatiaoAI account not signed in')
  }
  const fresh = await getFreshFatiaoAiAccessToken(credStore, {
    dataRoot: opts.dataRoot,
    origin: opts.origin,
    env: opts.env,
    fetchFn: opts.fetchFn,
    signal: opts.signal,
  })
  const origin = fresh.origin || resolveFatiaoAiOrigin(opts.origin, opts.env)
  return { accessToken: fresh.accessToken, origin: origin.replace(/\/+$/, '') }
}

function resolveFetchFn(opts: FatiaoAiAdsOptions): typeof globalThis.fetch {
  return opts.fetchFn ?? globalThis.fetch
}

function timeoutSignal(timeoutMs: number, parent?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs)
  if (!parent) return timeout
  if (typeof AbortSignal.any === 'function') return AbortSignal.any([timeout, parent])
  return timeout
}

async function readErrorPayload(
  res: Response | undefined,
  secrets: readonly (string | undefined)[],
): Promise<{ code: string; message: string }> {
  const fallbackCode = `E_FATIAOAI_HTTP_${res?.status ?? 0}`
  let payload: unknown
  try {
    payload = await res?.json()
  } catch {
    payload = undefined
  }
  const root = asRecord(payload)
  const errorValue = root.error
  const errorObj = asRecord(errorValue)
  const code =
    safeErrorCode(errorObj.code) ??
    safeErrorCode(root.code) ??
    fallbackCode
  const rawMessage =
    errorObj.message ??
    (typeof errorValue === 'string' ? errorValue : undefined) ??
    root.message
  const message =
    typeof rawMessage === 'string' && rawMessage.trim().length > 0
      ? rawMessage.trim()
      : `FatiaoAI request failed (HTTP ${res?.status ?? 0})`
  return { code, message: safeErrorMessage(message, secrets) }
}

function normalizeFillResponse(
  raw: unknown,
  policy: FreeModelAdsRuntimePolicy,
): FatiaoAiAdFillResponse {
  const root = asRecord(raw)
  const statusRaw = typeof root.status === 'string' ? root.status : ''
  const status = STATUS_VALUES.has(statusRaw as FatiaoAiAdFillStatus)
    ? (statusRaw as FatiaoAiAdFillStatus)
    : 'no_fill'
  if (status !== 'filled') {
    const reason = asString(root.reason)
    return {
      status,
      policy,
      ...(reason ? { reason } : {}),
    }
  }

  const renderMode =
    root.renderMode === 'native_card' || root.renderMode === 'client_sdk'
      ? (root.renderMode as 'native_card' | 'client_sdk')
      : undefined
  const rawCard = asRecord(root.card)
  const hasCard = Object.keys(rawCard).length > 0
  if (renderMode === 'native_card' || hasCard) {
    const clickUrl = typeof rawCard.clickUrl === 'string' ? rawCard.clickUrl.trim() : ''
    if (!hasCard || clickUrl.length === 0 || !isSafeAdUrl(clickUrl)) {
      return { status: 'no_fill', policy, reason: 'invalid_card' }
    }
  }

  let card: FatiaoAiAdCard | undefined
  if (hasCard) {
    const safeCard: FatiaoAiAdCard = {
      title: typeof rawCard.title === 'string' ? rawCard.title : '',
      clickUrl: typeof rawCard.clickUrl === 'string' ? rawCard.clickUrl.trim() : '',
    }
    const campaignId = asString(rawCard.campaignId)
    if (campaignId) safeCard.campaignId = campaignId
    const provider = asString(rawCard.provider)
    if (provider) safeCard.provider = provider
    const brandName = asString(rawCard.brandName)
    if (brandName) safeCard.brandName = brandName
    if (typeof rawCard.body === 'string') safeCard.body = rawCard.body
    const ctaLabel = asString(rawCard.ctaLabel)
    if (ctaLabel) safeCard.ctaLabel = ctaLabel
    const badgeLabel = asString(rawCard.badgeLabel)
    if (badgeLabel) safeCard.badgeLabel = badgeLabel
    const iconUrl = typeof rawCard.iconUrl === 'string' ? rawCard.iconUrl : ''
    if (iconUrl && isSafeAdUrl(iconUrl)) safeCard.iconUrl = iconUrl.trim()
    const imageUrl = typeof rawCard.imageUrl === 'string' ? rawCard.imageUrl : ''
    if (imageUrl && isSafeAdUrl(imageUrl)) safeCard.imageUrl = imageUrl.trim()
    card = safeCard
  }

  let trackers: FatiaoAiAdTrackers | undefined
  const rawTrackers = asRecord(root.trackers)
  if (Object.keys(rawTrackers).length > 0) {
    const safeTrackers: FatiaoAiAdTrackers = {}
    for (const key of ['rendered', 'viewable', 'click'] as const) {
      const value = typeof rawTrackers[key] === 'string' ? rawTrackers[key] : ''
      if (value && isSafeAdUrl(value)) safeTrackers[key] = value.trim()
    }
    if (Object.keys(safeTrackers).length > 0) trackers = safeTrackers
  }

  const impressionToken = asString(root.impressionToken)
  const provider = asString(root.provider)
  const placement =
    root.placement === 'composer_working' || root.placement === 'reply_footer'
      ? (root.placement as FatiaoAiAdPlacement)
      : undefined
  const expiresAt = asString(root.expiresAt)
  const reason = asString(root.reason)
  return {
    status: 'filled',
    policy,
    ...(impressionToken ? { impressionToken } : {}),
    ...(provider ? { provider } : {}),
    ...(placement ? { placement } : {}),
    ...(renderMode ? { renderMode } : {}),
    ...(expiresAt ? { expiresAt } : {}),
    ...(card ? { card } : {}),
    ...(trackers ? { trackers } : {}),
    ...(reason ? { reason } : {}),
  }
}

// ── ads fill / events ─────────────────────────────────────────────────────

export async function fillFatiaoAiAd(
  credStore: FatiaoCredentialStore | undefined,
  params: FatiaoAiAdFillParams,
  opts: FatiaoAiAdsOptions = {},
): Promise<FatiaoAiAdFillResponse> {
  const policy = getActiveDesktopRuntimePolicy().freeModelAds
  const placementDisabled =
    (params.placement === 'composer_working' && !policy.composerWorkingEnabled) ||
    (params.placement === 'reply_footer' && !policy.replyFooterEnabled)
  if (!policy.enabled || placementDisabled) {
    return { status: 'disabled', policy }
  }

  let auth: { accessToken: string; origin: string }
  try {
    auth = await resolveAuth(credStore, opts)
  } catch {
    return { status: 'no_fill', policy, reason: 'not_signed_in' }
  }

  const requestBody: Record<string, unknown> = {
    modelId: params.modelId,
    surface: params.surface ?? 'desktop',
    placement: params.placement,
    prompt: sanitizeAdContextText(params.prompt ?? ''),
    reply: sanitizeAdContextText(params.reply ?? ''),
  }
  if (params.locale !== undefined) requestBody.locale = params.locale
  if (params.sessionId !== undefined) requestBody.sessionId = params.sessionId
  if (params.turnIndex !== undefined) requestBody.turnIndex = params.turnIndex

  const doFetch = resolveFetchFn(opts)
  try {
    const res = await doFetch(`${auth.origin}/oauth/v1/ads/fill`, {
      method: 'POST',
      headers: firstPartyHeaders(resolveRequestDeviceId(opts.dataRoot), {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Bearer ${auth.accessToken}`,
      }),
      body: JSON.stringify(requestBody),
      redirect: 'error',
      signal: timeoutSignal(policy.fillTimeoutMs, opts.signal),
    })
    if (!res || res.status !== 200) {
      await discardResponseBody(res)
      return { status: 'no_fill', policy }
    }
    let raw: unknown
    try {
      raw = await res.json()
    } catch {
      return { status: 'no_fill', policy }
    }
    return normalizeFillResponse(raw, policy)
  } catch {
    return { status: 'no_fill', policy }
  }
}

async function fireTracker(fetchFn: typeof globalThis.fetch, trackerUrl: string): Promise<void> {
  try {
    const res = await fetchFn(trackerUrl, {
      method: 'GET',
      redirect: 'follow',
      credentials: 'omit',
      headers: { Accept: '*/*' },
      signal: AbortSignal.timeout(TRACKER_TIMEOUT_MS),
    })
    await discardResponseBody(res)
  } catch {
    // Best-effort pixel: never surface tracker failures.
  }
}

export async function recordFatiaoAiAdEvent(
  credStore: FatiaoCredentialStore | undefined,
  params: RecordFatiaoAiAdEventParams,
  opts: FatiaoAiAdsOptions = {},
): Promise<FatiaoAiAdEventResult> {
  let auth: { accessToken: string; origin: string }
  try {
    auth = await resolveAuth(credStore, opts)
  } catch {
    return { ok: false, recorded: false }
  }

  const doFetch = resolveFetchFn(opts)
  const requestBody = {
    impressionToken: params.impressionToken,
    event: params.event,
    viewDurationMs: params.viewDurationMs ?? 0,
    visibleRatio: params.visibleRatio ?? 0,
    isTrusted: params.isTrusted ?? false,
  }

  let backendRecorded: boolean | undefined
  let result: FatiaoAiAdEventResult
  try {
    const res = await doFetch(`${auth.origin}/oauth/v1/ads/events`, {
      method: 'POST',
      headers: firstPartyHeaders(resolveRequestDeviceId(opts.dataRoot), {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Bearer ${auth.accessToken}`,
      }),
      body: JSON.stringify(requestBody),
      redirect: 'error',
      signal: timeoutSignal(EVENT_TIMEOUT_MS, opts.signal),
    })
    if (!res || res.status !== 200) {
      await discardResponseBody(res)
      return { ok: false, recorded: false }
    }
    let raw: unknown
    try {
      raw = await res.json()
    } catch {
      return { ok: false, recorded: false }
    }
    const root = asRecord(raw)
    const ok = root.ok === true
    const recorded = root.recorded === true
    backendRecorded = typeof root.recorded === 'boolean' ? root.recorded : undefined
    const reason = asString(root.reason)
    result = { ok, recorded, ...(reason ? { reason } : {}) }
  } catch {
    return { ok: false, recorded: false }
  }

  const trackerUrl = typeof params.trackerUrl === 'string' ? params.trackerUrl.trim() : ''
  const trackerAllowed = Boolean(trackerUrl) && isSafeAdUrl(trackerUrl)
  const shouldFireTracker =
    trackerAllowed &&
    (result.recorded === true || (TRACKER_EVENTS.has(params.event) && backendRecorded !== false))
  if (shouldFireTracker) {
    void fireTracker(doFetch, trackerUrl)
  }
  return result
}

// ── free quota ────────────────────────────────────────────────────────────

const DEFAULT_WEEK_DAYS = 7

function asFiniteNumber(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value.trim())
    return Number.isFinite(parsed) ? parsed : undefined
  }
  return undefined
}

function nonNegative(value: number | undefined, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback
}

function clampPct(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.min(100, Math.max(0, value))
}

/** `used >= limit && limit > 0` drives exhaustion; percentages are always 0..100. */
function usageMetrics(
  usedTokens: number,
  limitTokens: number,
): { usedPct: number; remainingPct: number; isExhausted: boolean } {
  const used = Number.isFinite(usedTokens) && usedTokens > 0 ? usedTokens : 0
  const limit = Number.isFinite(limitTokens) && limitTokens > 0 ? limitTokens : 0
  const isExhausted = limit > 0 && used >= limit
  const usedPct = limit > 0 ? (isExhausted ? 100 : clampPct((used / limit) * 100)) : 0
  return { usedPct, remainingPct: clampPct(100 - usedPct), isExhausted }
}

function pickMostUsedModel(
  models: readonly FatiaoAiFreeQuotaModelUsage[],
): FatiaoAiFreeQuotaModelUsage | undefined {
  let best: FatiaoAiFreeQuotaModelUsage | undefined
  let bestPct = -1
  for (const model of models) {
    const pct = typeof model.usedPct === 'number' ? model.usedPct : 0
    if (best === undefined || pct > bestPct) {
      best = model
      bestPct = pct
    }
  }
  return best
}

/**
 * Normalise one `freeModels[]` row so older servers that only know the daily
 * limit still hand the renderer a weekly limit + percentages + exhaustion.
 */
function normalizeModelUsage(raw: unknown): FatiaoAiFreeQuotaModelUsage {
  const model = asRecord(raw)
  const modelId = asString(model.modelId) ?? 'unknown'
  const dayLimit = nonNegative(asFiniteNumber(model.dailyAccountTokenLimit))
  const usedTokens = nonNegative(asFiniteNumber(model.usedTokens))
  const reportedWeeklyLimit = asFiniteNumber(model.weeklyAccountTokenLimit)
  const weeklyAccountTokenLimit =
    nonNegative(reportedWeeklyLimit) > 0 ? (reportedWeeklyLimit as number) : dayLimit
  const metrics = usageMetrics(usedTokens, weeklyAccountTokenLimit > 0 ? weeklyAccountTokenLimit : dayLimit)
  const reportedUsedPct = asFiniteNumber(model.usedPct)
  const usedPct = metrics.isExhausted
    ? 100
    : reportedUsedPct !== undefined
      ? clampPct(reportedUsedPct)
      : metrics.usedPct
  const isExhausted = metrics.isExhausted || model.isExhausted === true
  const reportedRemaining = asFiniteNumber(model.remainingTokens)
  return {
    modelId,
    displayName: asString(model.displayName) ?? modelId,
    // Keep the legacy daily field mandatory and the rolling weekly field populated.
    dailyAccountTokenLimit: dayLimit > 0 ? dayLimit : weeklyAccountTokenLimit,
    weeklyAccountTokenLimit,
    usedTokens,
    remainingTokens:
      reportedRemaining !== undefined
        ? nonNegative(reportedRemaining)
        : Math.max(0, dayLimit - usedTokens),
    usedPct,
    remainingPct: clampPct(100 - usedPct),
    isExhausted,
    windowStart: asString(model.windowStart) ?? '',
    resetAt: asString(model.resetAt) ?? '',
  }
}

/**
 * Build the rolling window summary. The new server sends a percentage-only
 * shared pool (`usedPct`/`remainingPct`/`isExhausted`); older servers may only
 * send `freeModels[]` with token numbers, so keep a legacy derivation fallback.
 */
function normalizeWeeklyQuota(
  raw: unknown,
  models: readonly FatiaoAiFreeQuotaModelUsage[],
  root: Record<string, unknown>,
): FatiaoAiWeeklyQuotaSummary {
  const reported = asRecord(raw)
  const hasReported = Object.keys(reported).length > 0
  const source = hasReported ? undefined : pickMostUsedModel(models)
  const reportedDays = asFiniteNumber(reported.windowDays) ?? asFiniteNumber(root.windowDays)
  const windowDays = typeof reportedDays === 'number' && reportedDays > 0 ? reportedDays : DEFAULT_WEEK_DAYS

  const reportedUsedTokens = asFiniteNumber(reported.usedTokens)
  const usedTokens =
    reportedUsedTokens !== undefined
      ? nonNegative(reportedUsedTokens)
      : source
        ? source.usedTokens
        : undefined
  const sourceLimit = source
    ? nonNegative(source.weeklyAccountTokenLimit) > 0
      ? (source.weeklyAccountTokenLimit as number)
      : source.dailyAccountTokenLimit
    : undefined
  const reportedLimitRaw =
    asFiniteNumber(reported.limitTokens) ?? asFiniteNumber(reported.weeklyAccountTokenLimit)
  const limitTokens =
    reportedLimitRaw !== undefined && reportedLimitRaw > 0
      ? reportedLimitRaw
      : sourceLimit !== undefined && sourceLimit > 0
        ? sourceLimit
        : undefined
  const metrics = usageMetrics(usedTokens ?? 0, limitTokens ?? 0)

  const reportedUsedPct = asFiniteNumber(reported.usedPct)
  const reportedRemainingPct = asFiniteNumber(reported.remainingPct)
  const reportedExhausted =
    typeof reported.isExhausted === 'boolean' ? reported.isExhausted : undefined
  const isExhausted =
    reportedExhausted === true ||
    metrics.isExhausted ||
    (reportedUsedPct !== undefined && reportedUsedPct >= 100)
  const usedPct = isExhausted
    ? 100
    : reportedUsedPct !== undefined
      ? clampPct(reportedUsedPct)
      : reportedRemainingPct !== undefined
        ? clampPct(100 - reportedRemainingPct)
        : metrics.usedPct
  const remainingPct =
    !isExhausted && reportedRemainingPct !== undefined
      ? clampPct(reportedRemainingPct)
      : clampPct(100 - usedPct)

  const summary: FatiaoAiWeeklyQuotaSummary = {
    usedPct,
    remainingPct,
    isExhausted,
    windowDays,
    windowStart:
      asString(reported.windowStart) ?? asString(root.windowStart) ?? source?.windowStart ?? '',
    resetAt:
      asString(reported.resetAt) ??
      asString(root.resetAt) ??
      asString(reported.windowEnd) ??
      asString(root.windowEnd) ??
      source?.resetAt ??
      '',
  }
  if (usedTokens !== undefined) summary.usedTokens = usedTokens
  if (limitTokens !== undefined) summary.limitTokens = limitTokens
  const reportedRemaining = asFiniteNumber(reported.remainingTokens)
  if (reportedRemaining !== undefined) {
    summary.remainingTokens = nonNegative(reportedRemaining)
  } else if (limitTokens !== undefined && usedTokens !== undefined) {
    summary.remainingTokens = Math.max(0, limitTokens - usedTokens)
  }
  if (typeof reported.active === 'boolean') summary.active = reported.active
  const quotaWindow =
    asString(reported.quotaWindow) ?? (hasReported ? undefined : asString(root.quotaWindow))
  if (quotaWindow) summary.quotaWindow = quotaWindow
  const windowEnd =
    asString(reported.windowEnd) ?? (hasReported ? undefined : asString(root.windowEnd))
  if (windowEnd) summary.windowEnd = windowEnd
  return summary
}

function normalizeFreeQuotaStatus(raw: unknown): FatiaoAiFreeQuotaStatus {
  const root = asRecord(raw)
  if (
    !root.vouchers ||
    typeof root.vouchers !== 'object' ||
    !root.referral ||
    typeof root.referral !== 'object'
  ) {
    throw new FatiaoAiAdsApiError('E_FATIAOAI_INVALID_RESPONSE', 'Invalid free quota status response')
  }

  const freeModels = Array.isArray(root.freeModels)
    ? (root.freeModels as unknown[]).map(normalizeModelUsage)
    : []
  const weeklyQuota = normalizeWeeklyQuota(root.weeklyQuota, freeModels, root)
  const weeklyRaw = asRecord(root.weeklyQuota)
  const weeklyActive =
    typeof weeklyRaw.active === 'boolean'
      ? weeklyRaw.active
      : typeof weeklyQuota.active === 'boolean'
        ? weeklyQuota.active
        : undefined
  const rootQuotaActive =
    typeof root.quotaActive === 'boolean' ? root.quotaActive : undefined
  const rootUsedPct = asFiniteNumber(root.usedPct)
  const rawWeeklyUsedPct = asFiniteNumber(weeklyRaw.usedPct)
  const quotaActive =
    rootQuotaActive ??
    weeklyActive ??
    (freeModels.length > 0 ||
      rootUsedPct !== undefined ||
      rawWeeklyUsedPct !== undefined)

  const anyModelExhausted = freeModels.some((model) => model.isExhausted === true)
  const rootIsExhausted =
    typeof root.isExhausted === 'boolean' ? root.isExhausted : undefined
  const rawWeeklyIsExhausted =
    typeof weeklyRaw.isExhausted === 'boolean' ? weeklyRaw.isExhausted : undefined
  const statusIsExhausted =
    rootIsExhausted ?? rawWeeklyIsExhausted ?? weeklyQuota.isExhausted
  const statusUsedPct =
    statusIsExhausted
      ? 100
      : rootUsedPct !== undefined
        ? clampPct(rootUsedPct)
        : weeklyQuota.usedPct
  const rootRemainingPct = asFiniteNumber(root.remainingPct)
  const statusRemainingPct =
    !statusIsExhausted && rootRemainingPct !== undefined
      ? clampPct(rootRemainingPct)
      : clampPct(100 - statusUsedPct)

  const voucherRoot = asRecord(root.vouchers)
  const availableCount = nonNegative(asFiniteNumber(voucherRoot.availableCount))
  const vouchersIsExhausted =
    typeof voucherRoot.isExhausted === 'boolean'
      ? voucherRoot.isExhausted
      : anyModelExhausted || statusIsExhausted
  const canResetNow =
    typeof voucherRoot.canResetNow === 'boolean'
      ? voucherRoot.canResetNow
      : availableCount > 0 && vouchersIsExhausted
  const vouchers: FatiaoAiFreeQuotaStatus['vouchers'] = {
    availableCount,
    pendingCount: nonNegative(asFiniteNumber(voucherRoot.pendingCount)),
    redeemedToday: nonNegative(asFiniteNumber(voucherRoot.redeemedToday)),
    dailyRedeemLimit: nonNegative(asFiniteNumber(voucherRoot.dailyRedeemLimit)),
    isExhausted: vouchersIsExhausted,
    canResetNow,
    nextExpiringAt: asString(voucherRoot.nextExpiringAt) ?? null,
    expiryDays: nonNegative(asFiniteNumber(voucherRoot.expiryDays)),
  }
  const redeemedThisWeek = asFiniteNumber(voucherRoot.redeemedThisWeek)
  if (redeemedThisWeek !== undefined) vouchers.redeemedThisWeek = nonNegative(redeemedThisWeek)
  const redeemedTotal = asFiniteNumber(voucherRoot.redeemedTotal)
  if (redeemedTotal !== undefined) vouchers.redeemedTotal = nonNegative(redeemedTotal)

  const referralRoot = asRecord(root.referral)
  const referral: FatiaoAiFreeQuotaStatus['referral'] = {
    code: asString(referralRoot.code) ?? '',
    inviteUrl: asString(referralRoot.inviteUrl) ?? '',
    qualifiedFriends: nonNegative(asFiniteNumber(referralRoot.qualifiedFriends)),
    pendingFriends: nonNegative(asFiniteNumber(referralRoot.pendingFriends)),
    vouchersEarnedTotal: nonNegative(asFiniteNumber(referralRoot.vouchersEarnedTotal)),
  }
  const referralPendingCount = asFiniteNumber(referralRoot.pendingCount)
  if (referralPendingCount !== undefined) {
    referral.pendingCount = nonNegative(referralPendingCount)
  }
  if (typeof referralRoot.hasPendingInviteeCard === 'boolean') {
    referral.hasPendingInviteeCard = referralRoot.hasPendingInviteeCard
  }

  const status: FatiaoAiFreeQuotaStatus = {
    beijingDate: asString(root.beijingDate) ?? '',
    dayStart: asString(root.dayStart) ?? '',
    dayEnd: asString(root.dayEnd) ?? '',
    quotaActive,
    usedPct: statusUsedPct,
    remainingPct: statusRemainingPct,
    isExhausted: statusIsExhausted,
    windowDays: weeklyQuota.windowDays,
    weeklyQuota,
    freeModels,
    vouchers,
    referral,
  }
  const quotaWindow = asString(root.quotaWindow)
  if (quotaWindow) status.quotaWindow = quotaWindow
  const windowStart = asString(root.windowStart)
  if (windowStart) status.windowStart = windowStart
  const windowEnd = asString(root.windowEnd)
  if (windowEnd) status.windowEnd = windowEnd
  const resetAt = asString(root.resetAt) ?? (weeklyQuota.resetAt || undefined)
  if (resetAt) status.resetAt = resetAt
  if (root.latestManualResetAt === null) {
    status.latestManualResetAt = null
  } else {
    const latestManualResetAt = asString(root.latestManualResetAt)
    if (latestManualResetAt) status.latestManualResetAt = latestManualResetAt
  }
  return status
}

export async function fetchFatiaoAiFreeQuotaStatus(
  credStore: FatiaoCredentialStore | undefined,
  params: { modelId?: string } = {},
  opts: FatiaoAiAdsOptions = {},
): Promise<FatiaoAiFreeQuotaStatus> {
  let auth: { accessToken: string; origin: string }
  try {
    auth = await resolveAuth(credStore, opts)
  } catch (err) {
    throw toStructuredError(err, [], 'E_FATIAOAI_AUTH')
  }

  // Shared rolling pool across every free model: never bind the request to a model.
  const url = `${auth.origin}/oauth/v1/free-quota/status`
  const doFetch = resolveFetchFn(opts)
  let res: Response
  try {
    res = await doFetch(url, {
      method: 'GET',
      headers: firstPartyHeaders(resolveRequestDeviceId(opts.dataRoot), {
        Accept: 'application/json',
        Authorization: `Bearer ${auth.accessToken}`,
      }),
      redirect: 'error',
      signal: timeoutSignal(QUOTA_STATUS_TIMEOUT_MS, opts.signal),
    })
  } catch (err) {
    throw toStructuredError(err, [auth.accessToken], 'E_FATIAOAI_NETWORK')
  }
  if (!res || res.status !== 200) {
    const parsed = await readErrorPayload(res, [auth.accessToken])
    throw new FatiaoAiAdsApiError(parsed.code, parsed.message, res?.status)
  }
  let raw: unknown
  try {
    raw = await res.json()
  } catch {
    throw new FatiaoAiAdsApiError('E_FATIAOAI_INVALID_RESPONSE', 'Invalid free quota status response')
  }
  return normalizeFreeQuotaStatus(raw)
}

export async function resetFatiaoAiFreeQuota(
  credStore: FatiaoCredentialStore | undefined,
  opts: FatiaoAiAdsOptions = {},
): Promise<FatiaoAiFreeQuotaResetResult> {
  let auth: { accessToken: string; origin: string }
  try {
    auth = await resolveAuth(credStore, opts)
  } catch (err) {
    throw toStructuredError(err, [], 'E_FATIAOAI_AUTH')
  }

  const doFetch = resolveFetchFn(opts)
  let res: Response
  try {
    res = await doFetch(`${auth.origin}/oauth/v1/free-quota/reset`, {
      method: 'POST',
      headers: firstPartyHeaders(resolveRequestDeviceId(opts.dataRoot), {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Bearer ${auth.accessToken}`,
      }),
      body: JSON.stringify({}),
      redirect: 'error',
      signal: timeoutSignal(QUOTA_RESET_TIMEOUT_MS, opts.signal),
    })
  } catch (err) {
    throw toStructuredError(err, [auth.accessToken], 'E_FATIAOAI_NETWORK')
  }
  if (!res || res.status !== 200) {
    const parsed = await readErrorPayload(res, [auth.accessToken])
    throw new FatiaoAiAdsApiError(parsed.code, parsed.message, res?.status)
  }
  let raw: unknown
  try {
    raw = await res.json()
  } catch {
    throw new FatiaoAiAdsApiError('E_FATIAOAI_INVALID_RESPONSE', 'Invalid free quota reset response')
  }
  const root = asRecord(raw)
  const status = normalizeFreeQuotaStatus(root.status)
  const resetAt = asString(root.resetAt)
  const voucherId = asString(root.voucherId)
  if (!resetAt || !voucherId) {
    throw new FatiaoAiAdsApiError('E_FATIAOAI_INVALID_RESPONSE', 'Invalid free quota reset response')
  }
  const resetId = asString(root.resetId)
  return {
    status,
    resetAt,
    voucherId,
    ...(resetId ? { resetId } : {}),
  }
}
