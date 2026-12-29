/**
 * FatiaoAI free-model ads + free-quota client.
 *
 * All traffic is authenticated with the desktop OAuth access token and goes to
 * the pinned FatiaoAI origin returned by `getFreshFatiaoAiAccessToken` (never
 * `api.fatiaoai.com`). This module is bundled into the sandboxed worker through
 * `runtimePolicy.ts`, so it must never import `electron` at module scope.
 */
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
  usedTokens: number
  remainingTokens: number
  windowStart: string
  resetAt: string
}

export type FatiaoAiFreeQuotaStatus = {
  beijingDate: string
  dayStart: string
  dayEnd: string
  latestManualResetAt?: string | null
  freeModels: FatiaoAiFreeQuotaModelUsage[]
  vouchers: {
    availableCount: number
    redeemedToday: number
    dailyRedeemLimit: number
    canResetNow: boolean
    nextExpiringAt?: string | null
    expiryDays: number
  }
  referral: {
    code: string
    inviteUrl: string
    qualifiedFriends: number
    pendingFriends: number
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
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Bearer ${auth.accessToken}`,
      },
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
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Bearer ${auth.accessToken}`,
      },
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

function normalizeFreeQuotaStatus(raw: unknown): FatiaoAiFreeQuotaStatus {
  const root = asRecord(raw)
  if (
    !Array.isArray(root.freeModels) ||
    !root.vouchers ||
    typeof root.vouchers !== 'object' ||
    !root.referral ||
    typeof root.referral !== 'object'
  ) {
    throw new FatiaoAiAdsApiError('E_FATIAOAI_INVALID_RESPONSE', 'Invalid free quota status response')
  }
  return root as unknown as FatiaoAiFreeQuotaStatus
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

  const modelId = typeof params.modelId === 'string' && params.modelId.trim() !== ''
    ? params.modelId.trim()
    : undefined
  const url = `${auth.origin}/oauth/v1/free-quota/status${
    modelId ? `?modelId=${encodeURIComponent(modelId)}` : ''
  }`
  const doFetch = resolveFetchFn(opts)
  let res: Response
  try {
    res = await doFetch(url, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${auth.accessToken}`,
      },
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
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Bearer ${auth.accessToken}`,
      },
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
