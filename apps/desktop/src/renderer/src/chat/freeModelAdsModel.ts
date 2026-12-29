/**
 * Pure client-side model for the free-model sponsor cards, reply-footer ad and
 * free-quota exhausted banner.
 *
 * This module deliberately has no React/DOM rendering code and no dependency on
 * `env.d.ts` declarations: `window.api` is read through an optional-method view
 * so the renderer typechecks standalone and safely no-ops in previews/tests
 * when the IPC bridge is absent.
 */

export type FreeModelAdsPolicy = {
  enabled: boolean
  composerWorkingEnabled: boolean
  replyFooterEnabled: boolean
  firstTaskFreeTurns: number
  fillTimeoutMs: number
  viewableMinMs: number
  viewableMinRatio: number
}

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

export type FatiaoAiAdFillResponse = {
  status: 'filled' | 'no_fill' | 'suppressed_first_turn' | 'disabled' | 'not_eligible'
  impressionToken?: string
  provider?: string
  placement?: 'composer_working' | 'reply_footer'
  renderMode?: 'native_card' | 'client_sdk'
  expiresAt?: string
  policy?: FreeModelAdsPolicy
  card?: FatiaoAiAdCard
  trackers?: FatiaoAiAdTrackers
  reason?: string
}

export type FatiaoAiWeeklyQuotaSummary = {
  modelId?: string
  displayName?: string
  usedTokens?: number
  limitTokens?: number
  accountTokenLimit?: number
  remainingTokens?: number
  active?: boolean
  usedPct?: number
  remainingPct?: number
  isExhausted?: boolean
  resetAt?: string
  windowStart?: string
  windowEnd?: string
  quotaWindow?: string
  windowDays?: number
}

export type FatiaoAiFreeQuotaModelUsage = {
  modelId: string
  displayName: string
  /** Legacy daily field; kept optional-compatible with weekly-only responses. */
  dailyAccountTokenLimit: number
  usedTokens: number
  remainingTokens: number
  windowStart: string
  resetAt: string
  weeklyAccountTokenLimit?: number
  usedPct?: number
  remainingPct?: number
  isExhausted?: boolean
  quotaWindow?: string
  windowDays?: number
  weeklyQuota?: FatiaoAiWeeklyQuotaSummary
}

export type FatiaoAiFreeQuotaStatus = {
  beijingDate: string
  dayStart: string
  dayEnd: string
  latestManualResetAt?: string | null
  quotaActive?: boolean
  resetAt?: string
  windowStart?: string
  windowEnd?: string
  freeModels?: FatiaoAiFreeQuotaModelUsage[]
  vouchers: {
    availableCount: number
    pendingCount?: number
    isExhausted?: boolean
    canResetNow: boolean
    nextExpiringAt?: string | null
    expiryDays: number
    redeemedThisWeek?: number
    redeemedTotal?: number
    /** Legacy daily fields (still accepted for backwards compatibility). */
    redeemedToday?: number
    dailyRedeemLimit?: number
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
  weeklyAccountTokenLimit?: number
  usedTokens?: number
  remainingTokens?: number
  usedPct?: number
  remainingPct?: number
  isExhausted?: boolean
  quotaWindow?: string
  windowDays?: number
  weeklyQuota?: FatiaoAiWeeklyQuotaSummary
}

export type FatiaoAiFreeQuotaResetResult = {
  status: FatiaoAiFreeQuotaStatus
  resetAt: string
  voucherId: string
  resetId?: string
}

export type FatiaoAiAdEventName = 'rendered' | 'viewable' | 'click' | 'dismissed'

export type FatiaoAiAdEventParams = {
  impressionToken: string
  event: FatiaoAiAdEventName
  viewDurationMs?: number
  visibleRatio?: number
  isTrusted?: boolean
  trackerUrl?: string
}

export type FatiaoAiAdsFillParams = {
  modelId?: string
  surface?: 'desktop' | 'web'
  placement?: 'composer_working' | 'reply_footer'
  prompt?: string
  reply?: string
  locale?: string
  sessionId?: string
  turnIndex?: number
}

export type FatiaoAiAdsApi = {
  modelAuthFatiaoAiAdsFill?: (params: FatiaoAiAdsFillParams) => Promise<unknown>
  modelAuthFatiaoAiAdsEvent?: (params: FatiaoAiAdEventParams) => Promise<unknown>
  modelAuthFatiaoAiFreeQuotaStatus?: (params?: { modelId?: string }) => Promise<unknown>
  modelAuthFatiaoAiFreeQuotaReset?: () => Promise<unknown>
  modelAuthOAuthOpenExternal?: (url: string) => Promise<unknown>
}

type WindowWithOptionalApi = {
  api?: Partial<FatiaoAiAdsApi>
}

/** Safely read the optional ads/free-quota methods from the preload bridge. */
export function getFatiaoAdsApi(): FatiaoAiAdsApi {
  if (typeof window === 'undefined') return {}
  const host = window as unknown as WindowWithOptionalApi
  const api = host && typeof host === 'object' ? host.api : undefined
  if (!api || typeof api !== 'object') return {}
  const out: FatiaoAiAdsApi = {}
  if (typeof api.modelAuthFatiaoAiAdsFill === 'function') {
    out.modelAuthFatiaoAiAdsFill = api.modelAuthFatiaoAiAdsFill.bind(api)
  }
  if (typeof api.modelAuthFatiaoAiAdsEvent === 'function') {
    out.modelAuthFatiaoAiAdsEvent = api.modelAuthFatiaoAiAdsEvent.bind(api)
  }
  if (typeof api.modelAuthFatiaoAiFreeQuotaStatus === 'function') {
    out.modelAuthFatiaoAiFreeQuotaStatus = api.modelAuthFatiaoAiFreeQuotaStatus.bind(api)
  }
  if (typeof api.modelAuthFatiaoAiFreeQuotaReset === 'function') {
    out.modelAuthFatiaoAiFreeQuotaReset = api.modelAuthFatiaoAiFreeQuotaReset.bind(api)
  }
  if (typeof api.modelAuthOAuthOpenExternal === 'function') {
    out.modelAuthOAuthOpenExternal = api.modelAuthOAuthOpenExternal.bind(api)
  }
  return out
}

/** Error carrying an optional server/IPC code (e.g. E_NO_RESET_VOUCHER). */
export class FatiaoAdsIpcError extends Error {
  code?: string

  constructor(message: string, code?: string) {
    super(message)
    this.name = 'FatiaoAdsIpcError'
    if (code) this.code = code
  }
}

/**
 * Unwrap the repo's `{ ok: true, value } | { ok: false, message, code? }`
 * envelope. A raw value is returned as-is; a failed envelope throws an Error
 * preserving the business code (from `code`, `fatiaoCode`, or `[CODE] text`).
 */
export function unwrapIpcResult<T>(raw: unknown): T {
  if (raw && typeof raw === 'object' && 'ok' in (raw as Record<string, unknown>)) {
    const r = raw as {
      ok?: unknown
      value?: unknown
      message?: unknown
      code?: unknown
      fatiaoCode?: unknown
    }
    if (r.ok === true) return r.value as T
    if (r.ok === false) {
      const msg =
        typeof r.message === 'string' && r.message.trim() ? r.message : 'Request failed'
      let code: string | undefined
      if (typeof r.code === 'string' && r.code.trim()) code = r.code.trim()
      else if (typeof r.fatiaoCode === 'string' && r.fatiaoCode.trim()) code = r.fatiaoCode.trim()
      else {
        const match = /\b(E_[A-Z0-9_]+)\b/.exec(msg)
        if (match) code = match[1]
      }
      throw new FatiaoAdsIpcError(msg, code)
    }
  }
  return raw as T
}

export type FreeModelDescriptor = {
  providerId?: string | null
  modelId?: string | null
}

export type FreeModelOption = {
  providerId: string
  modelId: string
  discountMeta?: { isFree?: boolean }
  badge?: { tone?: string }
}

/**
 * A free sponsor/free-quota ad is only eligible for a Fatiao AI subscription
 * model explicitly marked free in the picker options. Paid Fatiao AI models,
 * custom models, API-key providers and other OAuth providers are rejected.
 */
export function isEligibleFatiaoFreeModel(
  model: FreeModelDescriptor | null | undefined,
  options: ReadonlyArray<FreeModelOption>,
): boolean {
  if (!model) return false
  if (model.providerId !== 'fatiaoai-oauth') return false
  if (typeof model.modelId !== 'string' || model.modelId.length === 0) return false
  if (!Array.isArray(options)) return false
  const matched = options.find(
    (option) =>
      !!option &&
      option.providerId === 'fatiaoai-oauth' &&
      option.modelId === model.modelId,
  )
  if (!matched) return false
  return matched.discountMeta?.isFree === true || matched.badge?.tone === 'free'
}

export type PaidFatiaoModelOption = FreeModelOption & {
  label?: string
}

/**
 * Pick a paid Fatiao AI fallback model: prefer the same model id without the
 * `-free` suffix, otherwise the first paid Fatiao AI option. Never picks a
 * free option or another provider.
 */
export function pickAlternativePaidFatiaoModel(
  currentModelId: string | null | undefined,
  options: ReadonlyArray<PaidFatiaoModelOption>,
): { providerId: string; modelId: string; label: string } | null {
  const list = Array.isArray(options) ? options : []
  const paid = list.filter(
    (option) =>
      !!option &&
      option.providerId === 'fatiaoai-oauth' &&
      typeof option.modelId === 'string' &&
      option.modelId.length > 0 &&
      option.discountMeta?.isFree !== true &&
      option.badge?.tone !== 'free',
  )
  if (paid.length === 0) return null
  const rawCurrent = typeof currentModelId === 'string' ? currentModelId.trim() : ''
  const withoutFreeSuffix = rawCurrent.replace(/-free$/i, '')
  let chosen = paid[0]
  if (withoutFreeSuffix) {
    const target = withoutFreeSuffix.toLowerCase()
    const match = paid.find((option) => option.modelId.toLowerCase() === target)
    if (match) chosen = match
  }
  const label =
    typeof chosen.label === 'string' && chosen.label.trim() ? chosen.label : chosen.modelId
  return { providerId: chosen.providerId, modelId: chosen.modelId, label }
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function booleanValue(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null
}

export type WeeklyQuotaTone = 'ok' | 'warn' | 'danger'

export type WeeklyQuotaProgress = {
  usedPct: number
  remainingPct: number
  isExhausted: boolean
  resetAt: string
  availableCards: number
  pendingCards: number
  nextExpiringAt: string | null
  canResetNow: boolean
  inviteUrl: string
  tone: WeeklyQuotaTone
}

/**
 * Pure projection of the server's shared, model-agnostic weekly rolling
 * free-quota status into the percentages rendered by Settings, the chat header
 * pill and the exhausted banner. Redemption is STRICTLY exhausted-only:
 * `canResetNow` requires both `isExhausted` and at least one available reset
 * card. Percentage-only payloads are preferred; legacy `freeModels[]` token
 * rows are derived only as a fallback.
 */
export function deriveWeeklyQuotaProgress(
  status: FatiaoAiFreeQuotaStatus | null,
  _modelId?: string | null,
): WeeklyQuotaProgress | null {
  if (!status || typeof status !== 'object') return null
  if (status.quotaActive === false || status.weeklyQuota?.active === false) return null

  const weekly = status.weeklyQuota
  const models = Array.isArray(status.freeModels)
    ? status.freeModels.filter((item) => !!item)
    : []
  const weeklyUsedPct = finiteNumber(weekly?.usedPct)
  const statusUsedPct = finiteNumber(status.usedPct)
  const legacyLimitActive = models.some((model) => {
    const limit =
      finiteNumber(model.weeklyAccountTokenLimit) ??
      finiteNumber(model.weeklyQuota?.limitTokens) ??
      finiteNumber(model.weeklyQuota?.accountTokenLimit) ??
      finiteNumber(model.dailyAccountTokenLimit)
    return limit !== null && limit > 0
  })
  const quotaActive =
    status.quotaActive === true ||
    weekly?.active === true ||
    weeklyUsedPct !== null ||
    statusUsedPct !== null ||
    legacyLimitActive ||
    (finiteNumber(weekly?.limitTokens) ?? 0) > 0 ||
    (finiteNumber(status.weeklyAccountTokenLimit) ?? 0) > 0
  if (!quotaActive) return null

  let rawUsedPct: number | null = weeklyUsedPct ?? statusUsedPct
  if (rawUsedPct === null) {
    const weeklyLimit =
      finiteNumber(weekly?.limitTokens) ??
      finiteNumber(weekly?.accountTokenLimit) ??
      finiteNumber(status.weeklyAccountTokenLimit)
    const weeklyUsed =
      finiteNumber(weekly?.usedTokens) ?? finiteNumber(status.usedTokens)
    if (weeklyLimit !== null && weeklyLimit > 0 && weeklyUsed !== null) {
      rawUsedPct = (weeklyUsed / weeklyLimit) * 100
    } else if (weeklyLimit !== null && weeklyLimit > 0) {
      const weeklyRemaining =
        finiteNumber(weekly?.remainingTokens) ?? finiteNumber(status.remainingTokens)
      if (weeklyRemaining !== null) {
        rawUsedPct = ((weeklyLimit - weeklyRemaining) / weeklyLimit) * 100
      }
    }
  }
  if (rawUsedPct === null) {
    let bestPct: number | null = null
    for (const model of models) {
      const modelWeekly = model.weeklyQuota
      const limit =
        finiteNumber(model.weeklyAccountTokenLimit) ??
        finiteNumber(modelWeekly?.limitTokens) ??
        finiteNumber(modelWeekly?.accountTokenLimit) ??
        finiteNumber(model.dailyAccountTokenLimit)
      if (limit === null || !(limit > 0)) continue
      let pct = finiteNumber(modelWeekly?.usedPct) ?? finiteNumber(model.usedPct)
      if (pct === null) {
        const used = finiteNumber(modelWeekly?.usedTokens) ?? finiteNumber(model.usedTokens)
        const remaining =
          finiteNumber(modelWeekly?.remainingTokens) ?? finiteNumber(model.remainingTokens)
        if (used !== null) pct = (used / limit) * 100
        else if (remaining !== null) pct = ((limit - remaining) / limit) * 100
      }
      if (pct === null) continue
      if (bestPct === null || pct > bestPct) bestPct = pct
    }
    if (bestPct !== null) rawUsedPct = bestPct
  }

  let usedPct = Math.max(0, Math.min(100, Math.round((rawUsedPct ?? 0) * 10) / 10))
  const serverExhausted =
    booleanValue(status.isExhausted) ??
    booleanValue(weekly?.isExhausted) ??
    booleanValue(status.vouchers?.isExhausted)
  const isExhausted = serverExhausted !== null ? serverExhausted : usedPct >= 100
  if (isExhausted) usedPct = 100
  const remainingPct = isExhausted
    ? 0
    : Math.max(0, Math.min(100, Math.round((100 - usedPct) * 10) / 10))

  const availableRaw = finiteNumber(status.vouchers?.availableCount)
  const availableCards =
    availableRaw !== null ? Math.max(0, Math.trunc(availableRaw)) : 0
  const pendingRaw =
    finiteNumber(status.vouchers?.pendingCount) ??
    finiteNumber(status.referral?.pendingCount)
  const pendingCards = pendingRaw !== null ? Math.max(0, Math.trunc(pendingRaw)) : 0
  const nextExpiringRaw = status.vouchers?.nextExpiringAt
  const nextExpiringAt =
    typeof nextExpiringRaw === 'string' && nextExpiringRaw.trim()
      ? nextExpiringRaw.trim()
      : null
  const canResetNow = availableCards > 0 && isExhausted
  const tone: WeeklyQuotaTone =
    usedPct >= 95 || isExhausted ? 'danger' : usedPct >= 75 ? 'warn' : 'ok'
  const firstModelResetAt =
    models.length > 0 && typeof models[0].resetAt === 'string' ? models[0].resetAt : ''

  return {
    usedPct,
    remainingPct,
    isExhausted,
    resetAt:
      (typeof status.resetAt === 'string' && status.resetAt) ||
      (typeof weekly?.resetAt === 'string' && weekly.resetAt) ||
      firstModelResetAt,
    availableCards,
    pendingCards,
    nextExpiringAt,
    canResetNow,
    inviteUrl:
      typeof status.referral?.inviteUrl === 'string' ? status.referral.inviteUrl : '',
    tone,
  }
}

/** Short YYYY-MM-DD date or empty string when missing/invalid. */
export function formatShortDateYmd(iso?: string | null): string {
  if (typeof iso !== 'string') return ''
  const trimmed = iso.trim()
  if (!trimmed) return ''
  const ymd = /^(\d{4})-(\d{2})-(\d{2})/.exec(trimmed)
  if (ymd) return `${ymd[1]}-${ymd[2]}-${ymd[3]}`
  const parsed = new Date(trimmed)
  if (Number.isNaN(parsed.getTime())) return ''
  const y = parsed.getUTCFullYear()
  const m = String(parsed.getUTCMonth() + 1).padStart(2, '0')
  const d = String(parsed.getUTCDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

export type ChatMessageLike = {
  id: string
  role: string
  content?: string
}

/** Latest non-empty user prompt and assistant reply, plus turn metadata. */
export function latestPromptAndReply(
  messages: ReadonlyArray<ChatMessageLike> | null | undefined,
): {
  prompt: string
  reply: string
  lastAssistantId: string | null
  userTurnCount: number
} {
  const list = Array.isArray(messages) ? messages : []
  let prompt = ''
  let reply = ''
  let lastAssistantId: string | null = null
  let userTurnCount = 0
  for (const message of list) {
    if (message && message.role === 'user') userTurnCount++
  }
  for (let i = list.length - 1; i >= 0; i--) {
    const message = list[i]
    if (!message) continue
    const content = typeof message.content === 'string' ? message.content.trim() : ''
    if (!content) continue
    if (!prompt && message.role === 'user') prompt = content
    if (!reply && message.role === 'assistant') {
      reply = content
      lastAssistantId = typeof message.id === 'string' ? message.id : null
    }
    if (prompt && reply) break
  }
  return { prompt, reply, lastAssistantId, userTurnCount }
}

/** Only https:// or loopback http:// URLs may be opened from a sponsor card. */
export function isSafeExternalAdUrl(raw: string | null | undefined): boolean {
  const value = typeof raw === 'string' ? raw.trim() : ''
  if (!value || value.length > 2048) return false
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    return false
  }
  if (parsed.username || parsed.password) return false
  if (parsed.protocol === 'https:') return true
  if (parsed.protocol !== 'http:') return false
  const host = parsed.hostname.toLowerCase()
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1'
}

export type ViewabilityState = {
  ratio: number
  pageVisible: boolean
  windowFocused: boolean
}

export type ViewabilityTracker = {
  update: (state: ViewabilityState) => void
  tick: () => void
  dispose: () => void
  isTriggered: () => boolean
}

/**
 * Deterministic IAB-style viewability timer. Time only accumulates while the
 * element is at/above `minRatio`, the page is visible and the window focused;
 * any drop resets the continuous timer. Fires `onViewable` at most once.
 */
export function createViewabilityTracker(opts: {
  minVisibleMs: number
  minRatio: number
  onViewable: (stats: { viewDurationMs: number; visibleRatio: number }) => void
  now?: () => number
}): ViewabilityTracker {
  const minVisibleMs = Number.isFinite(opts.minVisibleMs) ? Math.max(0, opts.minVisibleMs) : 0
  const minRatio = Number.isFinite(opts.minRatio) ? opts.minRatio : 0.5
  const now = opts.now ?? (() => Date.now())
  let disposed = false
  let triggered = false
  let activeSince: number | null = null
  let lastRatio = 0

  const evaluate = (time: number): void => {
    if (disposed || triggered || activeSince === null) return
    const elapsed = time - activeSince
    if (elapsed < minVisibleMs) return
    triggered = true
    activeSince = null
    try {
      opts.onViewable({ viewDurationMs: elapsed, visibleRatio: lastRatio })
    } catch {
      /* an observer callback must never break the UI */
    }
  }

  return {
    update(state: ViewabilityState): void {
      if (disposed || triggered) return
      const ratio = Number.isFinite(state.ratio) ? state.ratio : 0
      lastRatio = ratio
      const satisfied =
        state.pageVisible === true && state.windowFocused === true && ratio >= minRatio
      if (!satisfied) {
        activeSince = null
        return
      }
      const time = now()
      if (activeSince === null) activeSince = time
      evaluate(time)
    },
    tick(): void {
      if (disposed || triggered) return
      evaluate(now())
    },
    dispose(): void {
      disposed = true
      activeSince = null
    },
    isTriggered(): boolean {
      return triggered
    },
  }
}

const REDACTED = '[REDACTED]'

/**
 * Client-side defense-in-depth scrub for ad context snippets: credentials,
 * PEM blocks, URL userinfo, emails and long hex/base64 tokens become
 * `[REDACTED]`, whitespace is collapsed and output is bounded to `maxChars`.
 */
export function sanitizeClientAdSnippet(text: string, maxChars = 1500): string {
  let value = String(text ?? '')
  value = value.replace(/-----BEGIN [^-]*-----[\s\S]*?-----END [^-]*-----/g, REDACTED)
  value = value.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, REDACTED)
  value = value.replace(/\bsk-[A-Za-z0-9_-]+/gi, REDACTED)
  value = value.replace(/\bfatiaoai_[A-Za-z0-9_-]+/gi, REDACTED)
  value = value.replace(/\bghp_[A-Za-z0-9]+/gi, REDACTED)
  value = value.replace(/([a-z][a-z0-9+.-]*:\/\/)([^\s/?#@]+)@/gi, `$1${REDACTED}@`)
  value = value.replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, REDACTED)
  value = value.replace(/\b[A-Fa-f0-9]{32,}\b/g, REDACTED)
  value = value.replace(/\b[A-Za-z0-9+/_-]{32,}={0,2}/g, REDACTED)
  value = value.replace(/\s+/g, ' ').trim()
  const limit = Number.isFinite(maxChars) && maxChars > 0 ? Math.floor(maxChars) : 1500
  if (value.length > limit) value = value.slice(0, limit).trimEnd()
  return value
}

/** Emit an ad event through the optional callback or directly via IPC. */
export function emitFatiaoAdEvent(
  onEvent: ((params: FatiaoAiAdEventParams) => void) | undefined,
  params: FatiaoAiAdEventParams,
): void {
  if (onEvent) {
    try {
      onEvent(params)
    } catch {
      /* ignore UI callback failures */
    }
    return
  }
  const send = getFatiaoAdsApi().modelAuthFatiaoAiAdsEvent
  if (typeof send !== 'function') return
  try {
    void Promise.resolve(send(params)).catch(() => {
      /* ad telemetry is best-effort and never breaks chat */
    })
  } catch {
    /* ignore synchronous bridge failures */
  }
}
