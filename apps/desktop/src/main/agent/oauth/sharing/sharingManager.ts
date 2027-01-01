/**
 * FatiaoAI desktop model-sharing manager (issue #73).
 *
 * Lifecycle: sync enrollment with FatiaoAI (`POST /v2/provider/desktop/sync`,
 * node secret stored ONLY in CredentialStore under `fatiaoai-sharing-node`),
 * then hold a WebSocket relay to `<origin>/v2/provider/connect` authorized
 * with that secret. `provider.hello` on open, periodic `provider.heartbeat`
 * after `platform.welcome`, `platform.request` dispatched through
 * `relayProtocol.ts` with per-provider concurrency caps, bounded exponential
 * reconnect, and graceful drain on toggle-off / suspend / quit.
 *
 * All network seams (`fetchFn`, `WebSocketCtor`, provider listing/model
 * discovery/adapter forwarding/quota refresh) are injectable for tests.
 */
import { randomUUID } from 'node:crypto'
import { getSharingSettings, sanitizeSharingExcludedModels, setSharingSettings, type SharingSettings } from '../../../settings/store'
import { sanitizeOAuthError } from '../providers/shared'
import { OAuthCredentialExpiredError, type OAuthInputModality, type OAuthModelDef, type QuotaSnapshot, type QuotaWindow } from '../types'
import {
  createProviderConcurrencyCoordinator,
  type ProviderConcurrencyCoordinator,
} from '../providerConcurrency'
import {
  DEFAULT_DESKTOP_RUNTIME_POLICY,
  evaluateDesktopVersionGate,
  getActiveDesktopRuntimePolicy,
  sanitizeDesktopRuntimePolicy,
  setActiveDesktopRuntimePolicy,
  type DesktopRuntimePolicy,
  type DesktopRuntimePolicySource,
  type DesktopVersionGateStatus,
} from '../runtimePolicy'
import { ELIGIBLE_PROVIDER_IDS, canonicalModelKey, isEligibleProviderId, matchAllSharableModels, modelsCanonicallyEqual, splitEffortSuffix } from './modelMatcher'
import { buildReportedQuota, reportedQuotaSignature } from './quotaReport'
import { executeRelayDispatch, extractRequestInputModalities, MAX_RELAY_REQUEST_BYTES, RelayDispatchError, type RelayRequestInputModality, type RelayUpstreamCompat } from './relayProtocol'
import {
  classifyUpstreamRejectionBody,
  evaluateSharingQuotaAvailability,
  isHardSharingPauseReason,
  isStandbySharingPauseReason,
  MAX_AUTO_RESUME_HORIZON_MS,
  NO_RESET_QUOTA_RETRY_MS,
  sharingAutoPauseReasonMessage,
  sharingErrorPrefixForReason,
  type ProviderAutoPauseRecord,
  type SharingAutoPauseReason,
  type SharingQuotaAvailability,
} from './quotaPolicy'
import {
  CHATGPT_AUTO_PROBE_INTERVAL_MS,
  CHATGPT_PROBE_COOLDOWN_MS,
  defaultProviderSharingLimits,
  DEEPSEEK_MAX_PROVIDER_CONCURRENCY,
  MIN_PROVIDER_MAX_CONCURRENCY,
  MIN_PROVIDER_MAX_RPM,
  providerLimitBounds,
  SHARING_NODE_CREDENTIAL_KEY,
  type ChatgptControls,
  type ChatgptDowngradeStatus,
  type ChatgptObservation,
  type ChatgptProbeResult,
  type DesktopReportedInventory,
  type DesktopReportedModel,
  type DesktopReportedProvider,
  type DesktopSharingConfig,
  type FatiaoSharingAvailableModelItem,
  type FatiaoSharingEarningsSummary,
  type FatiaoSharingGiftCardItem,
  type FatiaoSharingGiftCardStatus,
  type FatiaoSharingPayoutItem,
  type FatiaoDesktopVersionGateStatus,
  type FatiaoSharingStatusSnapshot,
  type FatiaoSharingTransferItem,
  type NativeApi,
  type ProtocolConfigUpdate,
  type ProviderSharingLimits,
  type RelayErrorDetail,
  type RelayVendor,
  type SharableModelMapping,
  type SharingProviderDisplayState,
} from './types'

/** Canonical ordering for `modality:<m>` capability strings. */
const CANONICAL_INPUT_MODALITY_ORDER: readonly OAuthInputModality[] = Object.freeze(['text', 'image', 'audio', 'video', 'pdf'])

/** Rich modalities that require an explicitly multimodal-capable adapter. */
const REQUIRED_RICH_INPUT_MODALITIES: readonly RelayRequestInputModality[] = ['audio', 'video', 'pdf']

function isCredentialSignedOutError(err: unknown): boolean {
  if (err instanceof OAuthCredentialExpiredError) return true
  if (err instanceof Error && err.name === 'OAuthCredentialExpiredError') return true
  if (err instanceof Error) {
    return /\b(not signed in|signed out|session expired|no refresh token|sign-in required|invalid refresh response)\b/i.test(err.message)
  }
  return false
}

export type SharingProviderSource = {
  providerId: string
  displayName: string
  signedIn: boolean
  authStatus?: string
  accountLabel?: string
  defaultApi?: string
}

export type WebSocketLike = {
  readyState?: number
  send?: (data: string) => void
  close?: (code?: number, reason?: string) => void
  onopen?: (() => void) | null
  onmessage?: ((ev: { data: unknown }) => void) | null
  onclose?: ((ev: { code?: number; reason?: string }) => void) | null
  onerror?: ((ev: unknown) => void) | null
  addEventListener?: (type: string, fn: (ev: never) => void) => void
}

export type WebSocketCtorLike = new (
  url: string,
  opts?: { headers?: Record<string, string> },
) => WebSocketLike

export type SharingManagerDeps = {
  dataRoot: string
  credentialStore: {
    read: (providerId: string) => Promise<unknown>
    modify: (providerId: string, fn: (current: never) => Promise<unknown>) => Promise<unknown>
    delete: (providerId: string) => Promise<void>
  }
  fetchFn?: typeof fetch
  WebSocketCtor?: WebSocketCtorLike
  origin?: string
  getAccessToken: () => Promise<{ accessToken: string; origin?: string }>
  listProviders: () => Promise<SharingProviderSource[]>
  listAdapterModels: (providerId: string) => Promise<OAuthModelDef[]>
  getCredential: (providerId: string) => Promise<unknown>
  getAdapterCompat?: (providerId: string) => Record<string, unknown> | undefined
  callAdapter: (providerId: string, args: { path: string; body: Uint8Array; signal: AbortSignal; credential: unknown }) => Promise<Response>
  refreshCredentialOnce?: (providerId: string, used: unknown) => Promise<unknown>
  refreshFatiaoQuota?: () => Promise<void>
  emitEvent?: (payload: unknown) => void
  getSettings?: () => SharingSettings
  setSettings?: (partial: Partial<SharingSettings>) => SharingSettings
  backoffMs?: number[]
  requestTimeoutMs?: number
  runChatgptProbe?: (opts?: { requestedModel?: string }) => Promise<ChatgptProbeResult>
  readChatgptPreferences?: () => Promise<{ binding: string; autoReset: boolean } | undefined>
  setChatgptAutoReset?: (binding: string, enabled: boolean) => Promise<unknown>
  onProtocolConfig?: (cfg: ProtocolConfigUpdate) => void
  /** Live runtime-policy push from the platform (raw payload, validated by the host manager). */
  onRuntimePolicy?: (raw: unknown) => void
  /** Current validated runtime policy; defaults to the module-level active snapshot. */
  getRuntimePolicy?: () => DesktopRuntimePolicy
  onPassiveResponse?: (providerId: string, res: Response) => Promise<QuotaSnapshot | null>
  getQuotaSnapshot?: (providerId: string) => QuotaSnapshot | undefined
  /** Force-refresh a provider's quota via the quota service (issue #105). */
  refreshProviderQuota?: (providerId: string) => Promise<QuotaSnapshot | undefined>
  autoResumeRetryDelayMs?: number
  /** Background quota re-check delay when a reset timestamp is absent (issue #109). */
  noResetQuotaRetryMs?: number
  /** Local in-process in-flight requests per provider, used for local-first concurrency accounting (issue #60). */
  getLocalInFlightCount?: (providerId: string) => number
  concurrencyCoordinator?: ProviderConcurrencyCoordinator
  nowFn?: () => number
  probeCooldownMs?: number
  autoProbeIntervalMs?: number
  autoProbeInitialDelayMs?: number
  autoProbeRetryDelayMs?: number
  onChatgptDowngradeChanged?: (downgraded: boolean) => void
  clientVersion?: string
  clientPlatform?: string
  quotaSyncIntervalMs?: number
  quotaPushDebounceMs?: number
  quotaPushMinIntervalMs?: number
  quotaRefreshCooldownMs?: number
  quotaRefreshTimeoutMs?: number
}

const QUOTA_MODEL_FAMILIES = ['gemini', 'claude', 'gpt', 'deepseek', 'grok', 'minimax', 'kimi', 'qwen'] as const

type PoolCooldown = { until: number; reason: string; pool?: string; models?: string[] }

function poolCooldownKey(entry: PoolCooldown): string {
  return `${entry.pool ?? ''}|${(entry.models ?? []).map((m) => canonicalModelKey(m)).sort().join(',')}`
}

function sanitizeForWire(input: string): string {
  let out = sanitizeOAuthError(input)
  out = out
    .replace(/fatiao_node_[A-Za-z0-9_-]+/g, '[REDACTED]')
    .replace(/fatiaoai_[A-Za-z0-9_-]+/g, '[REDACTED]')
    .replace(/\bsk-[A-Za-z0-9_-]+/g, '[REDACTED]')
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]')
  return out.replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200)
}

function cleanRelayErrorDetail(detail?: RelayErrorDetail): RelayErrorDetail | undefined {
  if (!detail) return undefined
  const out: RelayErrorDetail = {}
  if (typeof detail.adapter_id === 'string' && detail.adapter_id.trim()) out.adapter_id = detail.adapter_id
  if (detail.native_api !== undefined) out.native_api = detail.native_api
  if (typeof detail.upstream_status === 'number' && Number.isFinite(detail.upstream_status)) out.upstream_status = detail.upstream_status
  if (typeof detail.error_class === 'string' && detail.error_class.trim()) out.error_class = detail.error_class
  if (typeof detail.retryable === 'boolean') out.retryable = detail.retryable
  return Object.keys(out).length > 0 ? out : undefined
}

function quotaBaseModelKey(modelId: string): string {
  const key = canonicalModelKey(modelId)
  const split = splitEffortSuffix(key)
  return split ? split.base : key
}

function quotaModelMatches(model: string, mapping: SharableModelMapping): boolean {
  const wanted = quotaBaseModelKey(model)
  if (!wanted) return false
  return (
    wanted === quotaBaseModelKey(mapping.catalogModelId) ||
    wanted === quotaBaseModelKey(mapping.upstreamModelId)
  )
}

function quotaPoolFamilies(pool: string): string[] {
  const lower = pool.toLowerCase()
  return QUOTA_MODEL_FAMILIES.filter((family) => lower.includes(family))
}

function mappingMatchesFamily(mapping: SharableModelMapping, family: string): boolean {
  const keys = [canonicalModelKey(mapping.catalogModelId), canonicalModelKey(mapping.upstreamModelId)]
  return keys.some((key) => key === family || key.startsWith(`${family}-`))
}

const WS_PATH = '/v2/provider/connect'
const BACKOFF_MS = [1000, 2000, 5000, 15000, 30000]

export const DEFAULT_MIN_GIFT_CARD_UNITS = 500_000_000n
export const DEFAULT_MIN_GIFT_CARD_USD = '5.00000000'

export function unitsToUsd8(units: string): string | null {
  const text = typeof units === 'string' ? units.trim() : ''
  if (!/^\d+$/.test(text)) return null
  let value: bigint
  try {
    value = BigInt(text)
  } catch {
    return null
  }
  const whole = value / 100000000n
  const frac = (value % 100000000n).toString().padStart(8, '0')
  return `${whole.toString()}.${frac}`
}

export function usdDecimalToUnits(raw: string): string | null {
  if (typeof raw !== 'string') return null
  const s = raw.trim()
  if (!/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(s)) return null
  const [intPartRaw, fracRaw = ''] = s.split('.')
  const intPart = intPartRaw === '' ? '0' : intPartRaw
  const frac8 = (fracRaw + '00000000').slice(0, 8)
  let units = BigInt(intPart) * 100000000n + BigInt(frac8 || '0')
  const rest = fracRaw.slice(8)
  if (rest.length > 0 && rest[0] >= '5') units += 1n
  return units.toString()
}

/**
 * Base payouts settle native USDC, which carries at most 6 decimal places.
 * Called out separately so `requestPayout` can reject excess precision BEFORE
 * any HTTP request is issued (the backend answers `E_INVALID_PAYOUT_PRECISION`).
 */
export function hasExcessUsdcPrecision(raw: string): boolean {
  if (typeof raw !== 'string') return false
  return /^\d+\.\d{7,}$/.test(raw.trim().replace(/^\$/, ''))
}

/**
 * Parse a Base USDC decimal string into exact 1e-8 ledger units.
 *
 * Strictly rejects anything that is not `digits` or `digits.1-6 digits`, so a
 * 7th decimal can never be silently truncated or rounded. `'5'` ->
 * `'500000000'`, `'5.123456'` -> `'512345600'`.
 */
export function usdcDecimalToUnits(raw: string): string | null {
  if (typeof raw !== 'string') return null
  const s = raw.trim().replace(/^\$/, '')
  if (!/^\d+(?:\.\d{1,6})?$/.test(s)) return null
  try {
    const [whole, fracRaw = ''] = s.split('.')
    const frac = fracRaw.padEnd(6, '0')
    return (BigInt(whole) * 100_000_000n + BigInt(frac) * 100n).toString()
  } catch {
    return null
  }
}

function rec(v: unknown): Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
}
function arr(v: unknown): unknown[] { return Array.isArray(v) ? v : [] }
function hasOwn(o: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(o, key)
}
function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() !== '' ? v : undefined
}
function num(v: unknown): number {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN
  return Number.isFinite(n) ? n : 0
}
function usdStr(v: unknown): string {
  if (typeof v === 'string' && v.trim() !== '') return v.trim()
  if (typeof v === 'number' && Number.isFinite(v)) return String(v)
  return '0'
}

export function fatiaoWsUrlFromOrigin(origin: string): string {
  const u = new URL(origin)
  const proto = u.protocol === 'https:' ? 'wss:' : 'ws:'
  return `${proto}//${u.host}${WS_PATH}`
}

type CachedStatus = {
  sharableModels: unknown[]
  earnings: FatiaoSharingEarningsSummary | null
  payouts: FatiaoSharingPayoutItem[]
  transfers: FatiaoSharingTransferItem[]
  giftCards: FatiaoSharingGiftCardItem[]
  desktopSharingEnabled?: boolean
  payoutAddress?: string | null
  payoutAddressUpdatedAt?: string | null
  boundEmail?: string | null
  emailBound?: boolean
}

type PayoutAddressMeta = {
  payoutAddress: string | null | undefined
  payoutAddressUpdatedAt: string | null | undefined
}

type EmailMeta = {
  boundEmail: string | null | undefined
  emailBound: boolean | undefined
}

function parseEmailMeta(payload: unknown): EmailMeta {
  const root = rec(payload)
  const data = rec(root.data)
  const src = Object.keys(data).length ? { ...root, ...data } : root
  const hasEmailKey =
    Object.prototype.hasOwnProperty.call(src, 'boundEmail') ||
    Object.prototype.hasOwnProperty.call(src, 'bound_email')
  const rawEmail = src.boundEmail !== undefined ? src.boundEmail : src.bound_email
  const boundEmail = hasEmailKey
    ? rawEmail === null
      ? null
      : str(rawEmail) ?? null
    : undefined
  const hasBoundFlag =
    Object.prototype.hasOwnProperty.call(src, 'emailBound') ||
    Object.prototype.hasOwnProperty.call(src, 'email_bound')
  const rawFlag = src.emailBound !== undefined ? src.emailBound : src.email_bound
  const emailBound = hasBoundFlag || boundEmail !== undefined
    ? rawFlag === true || src.email_bound === true || Boolean(boundEmail)
    : undefined
  return { boundEmail, emailBound }
}

function parsePayoutAddressMeta(payload: unknown): PayoutAddressMeta {
  const root = rec(payload)
  const data = rec(root.data)
  const src: Record<string, unknown> = Object.keys(data).length ? { ...root, ...data } : root
  const topLevelAddressKeys = [
    'payoutAddress',
    'payout_address',
    'basePayoutAddress',
    'base_payout_address',
  ] as const
  const nestedAddressKeys = ['basePayoutAddress', 'base_payout_address'] as const
  const ownKey = topLevelAddressKeys.find((k) => Object.prototype.hasOwnProperty.call(src, k))
  let hasAddressKey = ownKey !== undefined
  let rawAddress: unknown
  if (ownKey !== undefined) {
    rawAddress = src[ownKey]
  } else {
    // ZERO BSC FALLBACK: only the Base-nested address is consulted when the
    // top level carries no payout address key at all.
    const earnings = rec(src.earnings)
    const nestedKey = nestedAddressKeys.find((k) => Object.prototype.hasOwnProperty.call(earnings, k))
    if (nestedKey !== undefined) {
      hasAddressKey = true
      rawAddress = earnings[nestedKey]
    }
  }
  const payoutAddress = hasAddressKey
    ? rawAddress === null
      ? null
      : str(rawAddress) ?? null
    : undefined
  const hasUpdatedKey =
    Object.prototype.hasOwnProperty.call(src, 'payoutAddressUpdatedAt') ||
    Object.prototype.hasOwnProperty.call(src, 'payout_address_updated_at')
  const rawUpdated = src.payoutAddressUpdatedAt !== undefined ? src.payoutAddressUpdatedAt : src.payout_address_updated_at
  const payoutAddressUpdatedAt = hasUpdatedKey
    ? rawUpdated === null
      ? null
      : str(rawUpdated) ?? null
    : undefined
  return { payoutAddress, payoutAddressUpdatedAt }
}

function optNum(v: unknown): number | undefined {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN
  return Number.isFinite(n) ? n : undefined
}

/**
 * Sanitize a provider account label before it ever leaves the desktop.
 * Raw emails are masked (`alice@example.com` -> `a***@e***.com`), while
 * token-like secrets and cookie-shaped values are omitted entirely.
 */
export function maskAccountLabel(raw?: string): string | undefined {
  if (typeof raw !== 'string') return undefined
  let s = raw.replace(/[\u0000-\u001f\u007f]/g, '').trim()
  if (!s) return undefined
  if (/^(?:sk-|fatiao_node_|eyJ|Bearer\s|gh[opsu]_)/i.test(s)) return undefined
  if (/(?:sk-[A-Za-z0-9_-]+|fatiao_node_[A-Za-z0-9_-]+|eyJ[A-Za-z0-9._-]+|Bearer\s+[A-Za-z0-9._-]+|gh[opsu]_[A-Za-z0-9_-]+)/i.test(s)) return undefined
  if (/(?:^|;\s*)(?:cookie|cookies|session|sessionid|sid|token|access_token|refresh_token|authorization|secret)\s*[:=]/i.test(s)) return undefined
  if (!s.includes('@') && /^[^\s@]{24,}$/.test(s)) return undefined
  if (s.includes('@')) {
    const at = s.indexOf('@')
    const local = s.slice(0, at)
    const domain = s.slice(at + 1)
    if (!local || !domain) return undefined
    const maskedLocal = local.length <= 1 ? '*' : `${local[0]}***`
    const labels = domain.split('.')
    const first = labels[0] ?? ''
    const maskedFirst = first.length > 0 ? `${first[0]}***` : '*'
    const maskedDomain = labels.length > 1 ? [maskedFirst, ...labels.slice(1)].join('.') : maskedFirst
    s = `${maskedLocal}@${maskedDomain}`
  }
  const capped = s.slice(0, 48)
  return capped.length > 0 ? capped : undefined
}

function normalizePausedProviders(raw: unknown): Record<string, boolean> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out: Record<string, boolean> = {}
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof key === 'string' && key.length > 0 && key.length <= 128 && typeof value === 'boolean') out[key] = value
  }
  return out
}

function readConfigVersion(settings: SharingSettings): number {
  const v = settings.configVersion
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0
}

function normalizeProviderLimitsForConfig(raw: unknown): Record<string, ProviderSharingLimits> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out: Record<string, ProviderSharingLimits> = {}
  for (const [providerId, rawEntry] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof providerId !== 'string' || providerId.length === 0 || providerId.length > 128) continue
    const entry = rec(rawEntry)
    const bounds = providerLimitBounds(providerId)
    const defaults = defaultProviderSharingLimits(providerId)
    const clampInt = (value: unknown, min: number, max: number): number | undefined => {
      const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN
      if (!Number.isFinite(n)) return undefined
      return Math.min(max, Math.max(min, Math.trunc(n)))
    }
    const maxConcurrency = clampInt(entry.maxConcurrency, bounds.minConcurrency, bounds.maxConcurrency)
    const maxRpm = clampInt(entry.maxRpm, bounds.minRpm, bounds.maxRpm)
    if (maxConcurrency === undefined && maxRpm === undefined) continue
    out[providerId] = {
      maxConcurrency: maxConcurrency ?? defaults.maxConcurrency,
      maxRpm: maxRpm ?? defaults.maxRpm,
    }
  }
  return out
}

function buildLocalSharingConfig(settings: SharingSettings): DesktopSharingConfig {
  const excludedModels: Record<string, string[]> = {}
  for (const [providerId, list] of Object.entries(settings.excludedModels ?? {})) {
    if (!Array.isArray(list) || list.length === 0) continue
    excludedModels[providerId] = [...list]
  }
  return {
    enabled: settings.enabled === true,
    pausedProviders: { ...(settings.pausedProviders ?? {}) },
    excludedModels,
    providerLimits: normalizeProviderLimitsForConfig(settings.providerLimits),
  }
}

function extractRemoteConfigCandidate(payload: unknown): { version: number; desired: DesktopSharingConfig } | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null
  const root = rec(payload)
  const data = rec(root.data)
  const node = rec(root.node)
  const dataNode = rec(data.node)
  const containers = [root, data, node, dataNode]
  let desiredRaw: Record<string, unknown> | undefined
  for (const container of containers) {
    const raw = container.desiredConfig !== undefined ? container.desiredConfig : container.desired_config
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      desiredRaw = raw as Record<string, unknown>
      break
    }
  }
  if (!desiredRaw) return null
  let version: number | undefined
  for (const container of containers) {
    const raw = container.configVersion !== undefined ? container.configVersion : container.config_version
    if (raw === undefined) continue
    version = optNum(raw)
    if (version !== undefined) break
  }
  if (version === undefined) return null
  return { version, desired: desiredRaw as unknown as DesktopSharingConfig }
}

function parseGiftCardStatus(v: unknown): FatiaoSharingGiftCardStatus {
  const s = typeof v === 'string' ? v.trim().toLowerCase() : ''
  if (s === 'redeemed' || s === 'voided') return s
  return 'active'
}

function parseGiftCard(v: unknown): FatiaoSharingGiftCardItem | null {
  const o = rec(v)
  const id = str(o.id) ?? str(o.giftCardId ?? o.gift_card_id)
  if (!id) return null
  const status = parseGiftCardStatus(o.status)
  const amountUsd = usdStr(o.amountUsd ?? o.amount_usd)
  const amountUnits = str(o.amountUnits ?? o.amount_units) ?? usdDecimalToUnits(amountUsd) ?? '0'
  const rawCode = str(o.code) ?? null
  return {
    id,
    // Plaintext code is only ever exposed on active cards; redeemed/voided
    // cards keep null so the secret never lingers in snapshots or logs.
    code: status === 'active' ? rawCode : null,
    codePrefix: str(o.codePrefix ?? o.code_prefix ?? o.prefix) ?? '',
    amountUnits,
    amountUsd,
    status,
    note: str(o.note) ?? null,
    createdAt: str(o.createdAt ?? o.created_at) ?? '',
    redeemedAt: str(o.redeemedAt ?? o.redeemed_at) ?? null,
    voidedAt: str(o.voidedAt ?? o.voided_at) ?? null,
  }
}

function parseGiftCardList(payload: unknown): FatiaoSharingGiftCardItem[] {
  if (Array.isArray(payload)) return payload.map(parseGiftCard).filter((x): x is FatiaoSharingGiftCardItem => !!x)
  const root = rec(payload)
  const data = rec(root.data)
  const list = arr(root.giftCards ?? root.gift_cards ?? root.items ?? data.giftCards ?? data.gift_cards ?? data.items)
  return list.map(parseGiftCard).filter((x): x is FatiaoSharingGiftCardItem => !!x)
}

function redactGiftCardCodes(input: string): string {
  return input.replace(/FTGC-[A-Za-z0-9-]+/gi, '[REDACTED]')
}

function positiveIntOrUndefined(v: unknown): number | undefined {
  const n = optNum(v)
  return n !== undefined && Number.isInteger(n) && n > 0 ? n : undefined
}

function parsePayout(v: unknown, defaultBaseChainId?: number): FatiaoSharingPayoutItem | null {
  const o = rec(v)
  const id = str(o.id) ?? str(o.payoutId)
  if (!id) return null
  // Explicit server values win: historical `BSC` / `USDT` rows stay exactly as
  // returned and are never rewritten to `base` / `USDC`.
  const asset = str(o.asset) ?? 'USDC'
  const chain = str(o.chain) ?? 'base'
  const isBaseChain = chain.trim().toLowerCase() === 'base'
  const explicitChainId = positiveIntOrUndefined(o.chainId ?? o.chain_id)
  // NEVER attach the Base chain id to a non-Base chain (e.g. `bsc`).
  const chainId = explicitChainId ?? (isBaseChain ? positiveIntOrUndefined(defaultBaseChainId) : undefined)
  return {
    id,
    status: str(o.status) ?? '',
    asset,
    chain,
    ...(chainId !== undefined ? { chainId } : {}),
    destinationAddress: str(o.destinationAddress ?? o.destination_address ?? o.address) ?? '',
    grossUsd: usdStr(o.grossUsd ?? o.gross_usd ?? o.amountUsd),
    netUsd: usdStr(o.netUsd ?? o.net_usd),
    txHash: str(o.txHash ?? o.tx_hash) ?? null,
    failureReason: str(o.failureReason ?? o.failure_reason ?? o.error) ?? null,
    createdAt: str(o.createdAt ?? o.created_at) ?? '',
    completedAt: str(o.completedAt ?? o.completed_at) ?? null,
  }
}
function parseTransfer(v: unknown): FatiaoSharingTransferItem | null {
  const o = rec(v)
  const id = str(o.id) ?? str(o.transferId)
  if (!id) return null
  const amountUsd = usdStr(o.amountUsd ?? o.amount_usd ?? o.usd)
  const amountUnits = str(o.amountUnits ?? o.amount_units) ?? usdDecimalToUnits(amountUsd) ?? '0'
  return { id, amountUnits, amountUsd, createdAt: str(o.createdAt ?? o.created_at) ?? '' }
}
function parseEarnings(v: unknown): FatiaoSharingEarningsSummary | null {
  if (!v || typeof v !== 'object') return null
  const o = rec(v)
  const availableUsd = usdStr(o.availableUsd ?? o.available_usd)
  const minGiftCardUsd = str(o.minGiftCardUsd ?? o.min_gift_card_usd)
  const minGiftCardUnits =
    str(o.minGiftCardUnits ?? o.min_gift_card_units) ??
    (minGiftCardUsd ? usdDecimalToUnits(minGiftCardUsd) ?? undefined : undefined)
  const maxActiveGiftCards = optNum(o.maxActiveGiftCards ?? o.max_active_gift_cards)
  const activeGiftCardCount = optNum(o.activeGiftCardCount ?? o.active_gift_card_count)
  const payoutChainId = positiveIntOrUndefined(o.payoutChainId ?? o.payout_chain_id ?? o.chainId ?? o.chain_id)
  const autoApproveMaxRaw = str(o.autoApproveMaxUsdc ?? o.auto_approve_max_usdc)
  return {
    settledUsd: usdStr(o.settledUsd ?? o.settled_usd),
    committedUsd: usdStr(o.committedUsd ?? o.committed_usd),
    availableUsd,
    availableUnits: str(o.availableUnits ?? o.available_units) ?? usdDecimalToUnits(availableUsd) ?? '0',
    minPayoutUnits: str(o.minPayoutUnits ?? o.min_payout_units) ?? usdDecimalToUnits(usdStr(o.minPayoutUsd ?? o.min_payout_usd)) ?? '0',
    minPayoutUsd: usdStr(o.minPayoutUsd ?? o.min_payout_usd),
    // Base availability comes ONLY from the Base fields. `bscPayoutsEnabled`
    // must never be consulted here (a BSC-enabled account is not Base-enabled).
    basePayoutsEnabled: o.basePayoutsEnabled === true || o.base_payouts_enabled === true,
    ...(hasOwn(o, 'basePayoutAddress') || hasOwn(o, 'base_payout_address')
      ? {
          basePayoutAddress: (() => {
            const rawAddress = hasOwn(o, 'basePayoutAddress') ? o.basePayoutAddress : o.base_payout_address
            return rawAddress === null ? null : str(rawAddress) ?? null
          })(),
        }
      : {}),
    ...(typeof o.bscPayoutsEnabled === 'boolean' || typeof o.bsc_payouts_enabled === 'boolean'
      ? { bscPayoutsEnabled: o.bscPayoutsEnabled === true || o.bsc_payouts_enabled === true }
      : {}),
    ...(payoutChainId !== undefined ? { payoutChainId } : {}),
    ...(autoApproveMaxRaw !== undefined ? { autoApproveMaxUsdc: autoApproveMaxRaw } : {}),
    shareBps: Math.round(num(o.shareBps ?? o.share_bps)),
    ...(minGiftCardUnits !== undefined ? { minGiftCardUnits } : {}),
    ...(minGiftCardUsd !== undefined ? { minGiftCardUsd } : {}),
    ...(maxActiveGiftCards !== undefined ? { maxActiveGiftCards } : {}),
    ...(activeGiftCardCount !== undefined ? { activeGiftCardCount } : {}),
  }
}
function parsePayoutList(payload: unknown, defaultBaseChainId?: number): FatiaoSharingPayoutItem[] {
  if (Array.isArray(payload)) return payload.map((x) => parsePayout(x, defaultBaseChainId)).filter((x): x is FatiaoSharingPayoutItem => !!x)
  const root = rec(payload)
  const data = rec(root.data)
  const list = arr(root.payouts ?? root.items ?? data.payouts ?? data.items)
  // The summary chain id is only a fallback for rows that omit their own.
  const resolvedChainId =
    positiveIntOrUndefined(defaultBaseChainId) ??
    positiveIntOrUndefined(root.chainId ?? root.chain_id ?? data.chainId ?? data.chain_id)
  return list.map((x) => parsePayout(x, resolvedChainId)).filter((x): x is FatiaoSharingPayoutItem => !!x)
}
function parseStatusPayload(payload: unknown): CachedStatus {
  const root = rec(payload)
  const data = rec(root.data)
  const src = Object.keys(data).length ? { ...root, ...data } : root
  const sharable = (src.sharableModels ?? src.sharable_models ?? src.sharableModelIds ?? []) as unknown[]
  let earnings: FatiaoSharingEarningsSummary | null
  if (src.earnings) {
    const parsed = parseEarnings(src.earnings)
    if (parsed) {
      const topShare = src.shareBps ?? src.share_bps
      earnings = topShare !== undefined && topShare !== null ? { ...parsed, shareBps: Math.round(num(topShare)) } : parsed
    } else {
      earnings = null
    }
  } else {
    earnings = parseEarnings(src)
  }
  const payoutMeta = parsePayoutAddressMeta(src)
  const emailMeta = parseEmailMeta(src)
  return {
    sharableModels: Array.isArray(sharable) ? sharable : [],
    earnings,
    payouts: parsePayoutList(src),
    transfers: arr(src.transfers).map(parseTransfer).filter((x): x is FatiaoSharingTransferItem => !!x),
    giftCards: parseGiftCardList(src.giftCards ?? src.gift_cards ?? src),
    desktopSharingEnabled: typeof src.desktopSharingEnabled === 'boolean' ? src.desktopSharingEnabled : typeof src.enabled === 'boolean' ? src.enabled : undefined,
    ...(payoutMeta.payoutAddress !== undefined ? { payoutAddress: payoutMeta.payoutAddress } : {}),
    ...(payoutMeta.payoutAddressUpdatedAt !== undefined ? { payoutAddressUpdatedAt: payoutMeta.payoutAddressUpdatedAt } : {}),
    ...(emailMeta.boundEmail !== undefined ? { boundEmail: emailMeta.boundEmail } : {}),
    ...(emailMeta.emailBound !== undefined ? { emailBound: emailMeta.emailBound } : {}),
  }
}

function statusPayloadHasGiftCards(payload: unknown): boolean {
  const root = rec(payload)
  const data = rec(root.data)
  const src = Object.keys(data).length ? { ...root, ...data } : root
  return src.giftCards !== undefined || src.gift_cards !== undefined
}

function extractApiErrorCode(payload: unknown): string | undefined {
  const root = rec(payload)
  const data = rec(root.data)
  const err = rec(root.error ?? data.error)
  return str(err.code) ?? str(root.code) ?? str(data.code)
}

function extractApiError(payload: unknown, fallback: string): string {
  const root = rec(payload)
  const data = rec(root.data)
  const err = rec(root.error ?? data.error)
  const code = str(err.code) ?? str(root.code) ?? str(data.code)
  const message = str(err.message) ?? (typeof root.error === 'string' ? str(root.error) : undefined) ?? str(root.message) ?? str(data.message)
  const parts = [code, message].filter((v): v is string => !!v && v.trim() !== '')
  const detail = parts.filter((v, i) => parts.indexOf(v) === i).join(': ')
  return sanitizeOAuthError(redactGiftCardCodes(detail || fallback))
}

export class DesktopSyncError extends Error {
  readonly status: number
  readonly code?: string
  readonly nonRetryable: boolean

  constructor(message: string, opts: { status: number; code?: string; nonRetryable: boolean }) {
    super(message)
    this.name = 'DesktopSyncError'
    this.status = opts.status
    this.code = opts.code
    this.nonRetryable = opts.nonRetryable
  }
}

export class SharingManager {
  private deps: SharingManagerDeps
  private ws: WebSocketLike | null = null
  private wsOpened = false
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private heartbeatSeq = 0
  private backoffIndex = 0
  private draining = false
  private disposed = false
  private backendDisabled = false
  private rotatedOnceThisConnect = false
  private connecting: Promise<void> | null = null
  private inFlight = new Map<string, AbortController>()
  private inFlightByProvider = new Map<string, number>()
  private concurrencyCoordinator: ProviderConcurrencyCoordinator
  private hasExternalConcurrencyCoordinator = false
  private cached: CachedStatus | null = null
  private lastSyncedModelsSig: string | null = null
  private mappings: SharableModelMapping[] = []
  private lastError: string | undefined
  private lastOrigin: string | undefined
  private suspended = false
  private chatgptProbeInFlight: Promise<ChatgptProbeResult> | null = null
  private autoProbeTimer: ReturnType<typeof setTimeout> | null = null
  private autoProbeSchedulerActive = false
  private rpmTimestampsByProvider = new Map<string, number[]>()
  private providerCooldowns = new Map<string, { until: number; reason: string }>()
  private providerPoolCooldowns = new Map<string, PoolCooldown[]>()
  private autoPauseReasons = new Map<string, string>()
  private autoResumeTimer: ReturnType<typeof setTimeout> | null = null
  private autoResumeSchedulerActive = false
  private rejectionFlows = new Map<string, Promise<void>>()
  private resumingProviders = new Set<string>()
  private remoteApplyChain: Promise<void> = Promise.resolve()
  private remoteApplyDepth = 0
  private serverVersionBlocked = false
  private runtimePolicy: DesktopRuntimePolicy | null = null
  private serverQuotaSyncSupported = false
  private serverChatgptControlsSupported = false
  private serverMultimodalInputSupported = false
  private serverMaxPayloadBytes: number | undefined = undefined
  private wsGeneration = 0
  private lastChatgptBinding: string | undefined
  private quotaSyncTimer: ReturnType<typeof setInterval> | null = null
  private quotaPushTimer: ReturnType<typeof setTimeout> | null = null
  private quotaSyncInFlight = false
  private lastRemoteQuotaRefreshAt: number | null = null
  private lastInventoryPushAt = 0
  private lastPushedQuotaSigs = new Map<string, string>()
  private lastPushedChatgptControlsSig = ''
  private authEpoch = 0

  constructor(deps: SharingManagerDeps) {
    this.deps = deps
    this.hasExternalConcurrencyCoordinator = deps.concurrencyCoordinator !== undefined
    this.concurrencyCoordinator = deps.concurrencyCoordinator ?? createProviderConcurrencyCoordinator()
  }

  private getSettings(): SharingSettings {
    return this.deps.getSettings ? this.deps.getSettings() : getSharingSettings()
  }
  private setSettings(partial: Partial<SharingSettings>): SharingSettings {
    return this.deps.setSettings ? this.deps.setSettings(partial) : setSharingSettings(partial)
  }
  private nextConfigVersion(settings: SharingSettings = this.getSettings()): number {
    const v = settings.configVersion
    return (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0) + 1
  }
  private fetchFn(): typeof fetch {
    return this.deps.fetchFn ?? globalThis.fetch
  }
  private emit(status?: FatiaoSharingStatusSnapshot): void {
    try { this.deps.emitEvent?.({ type: 'fatiaoai_sharing_changed', status: status ?? { enabled: this.getSettings().enabled } }) } catch {}
  }
  private emitLifecycleEvent(eventType: string, severity: string, reason: string, meta?: Record<string, unknown>): void {
    if (!this.wsOpened || !this.ws) return
    try {
      this.sendJson({
        type: 'provider.event',
        event_type: eventType,
        severity,
        reason,
        ...(meta ? { meta } : {}),
      })
    } catch {}
  }
  private getRuntimePolicy(): DesktopRuntimePolicy {
    if (this.runtimePolicy) return this.runtimePolicy
    try {
      const dep = this.deps.getRuntimePolicy?.()
      if (dep) return dep
    } catch {
      // fall back to the module-level active policy snapshot
    }
    return getActiveDesktopRuntimePolicy()
  }
  private isProviderPolicyDisabled(providerId: string, policy: DesktopRuntimePolicy = this.getRuntimePolicy()): boolean {
    return Array.isArray(policy.sharing.disabledProviders) && policy.sharing.disabledProviders.includes(providerId)
  }
  private isModelPolicyDisabled(catalogModelId: string, policy: DesktopRuntimePolicy = this.getRuntimePolicy()): boolean {
    const list = policy.sharing.disabledModels
    if (!Array.isArray(list) || list.length === 0) return false
    const key = canonicalModelKey(catalogModelId)
    if (!key) return false
    return list.some((entry) => typeof entry === 'string' && canonicalModelKey(entry) === key)
  }
  private quotaExhaustedThresholdPct(policy: DesktopRuntimePolicy = this.getRuntimePolicy()): number {
    const n = Number(policy.sharing.quotaExhaustedThresholdPct)
    return Number.isFinite(n) ? Math.min(100, Math.max(1, n)) : 95
  }
  private chatgptDowngradeEnabled(policy: DesktopRuntimePolicy = this.getRuntimePolicy()): boolean {
    return policy.chatgptDowngrade.enabled !== false
  }
  private isChatgptDowngradeBlocking(
    settings: SharingSettings,
    policy: DesktopRuntimePolicy = this.getRuntimePolicy(),
  ): boolean {
    return this.chatgptDowngradeEnabled(policy) && settings.chatgptDowngrade?.downgraded === true
  }
  private getVersionGate(policy: DesktopRuntimePolicy = this.getRuntimePolicy()): FatiaoDesktopVersionGateStatus {
    return evaluateDesktopVersionGate(this.deps.clientVersion, policy.desktopRelease, this.serverVersionBlocked)
  }
  isServerVersionBlocked(): boolean {
    return this.serverVersionBlocked
  }
  isVersionGateBlocked(): boolean {
    return this.getVersionGate().status === 'blocked'
  }
  getDesktopVersionGateStatus(): FatiaoDesktopVersionGateStatus {
    return this.getVersionGate()
  }
  private clientVersionValue(): string {
    const raw = this.deps.clientVersion ?? process.env.npm_package_version ?? ''
    return raw.trim().slice(0, 64)
  }
  private clientPlatformValue(): string {
    const raw = this.deps.clientPlatform ?? `${process.platform}-${process.arch}`
    return raw.trim().slice(0, 64)
  }
  isConnected(): boolean { return this.wsOpened }
  getInFlightCount(): number { return this.inFlight.size }
  /** Clear all in-memory transient backoff/breaker state for one provider. */
  clearProviderRuntimeState(providerId: string): void {
    this.providerCooldowns.delete(providerId)
    this.providerPoolCooldowns.delete(providerId)
    this.autoPauseReasons.delete(providerId)
    this.rpmTimestampsByProvider.delete(providerId)
    this.clearProviderAutoPause(providerId)
  }
  /** Advance the auth generation only on real sign-in/out or master close. */
  private bumpAuthEpoch(): void {
    this.authEpoch += 1
  }
  private isLiveSignedInSource(p: SharingProviderSource | undefined): boolean {
    if (!p || !isEligibleProviderId(p.providerId) || p.signedIn !== true) return false
    const raw = p as SharingProviderSource & { status?: unknown }
    const authStatus = p.authStatus ?? raw.status
    if (typeof authStatus === 'string' && authStatus !== 'connected') return false
    return true
  }
  private async loadProviderAuthState(): Promise<
    | { kind: 'ok'; providers: SharingProviderSource[]; signedIn: SharingProviderSource[] }
    | { kind: 'unavailable'; error: unknown }
  > {
    try {
      const listed = await this.deps.listProviders()
      if (!Array.isArray(listed)) return { kind: 'unavailable', error: new Error('Invalid provider list') }
      const providers = listed.filter((p) => p && isEligibleProviderId(p.providerId))
      const signedIn = providers.filter((p) => this.isLiveSignedInSource(p))
      return { kind: 'ok', providers, signedIn }
    } catch (error) {
      return { kind: 'unavailable', error }
    }
  }
  private async requireLiveSignedIn(requiredProviderId?: string): Promise<{
    providers: SharingProviderSource[]
    signedIn: SharingProviderSource[]
  }> {
    const state = await this.loadProviderAuthState()
    if (state.kind === 'unavailable') {
      throw new Error('E_SHARING_AUTH_UNAVAILABLE: unable to verify signed-in OAuth providers')
    }
    const matched = requiredProviderId
      ? state.signedIn.filter((p) => p.providerId === requiredProviderId)
      : state.signedIn
    if (matched.length === 0) {
      throw new Error(
        requiredProviderId
          ? `E_SHARING_NO_SIGNED_IN_PROVIDER: provider ${requiredProviderId} is not signed in`
          : 'E_SHARING_NO_SIGNED_IN_PROVIDER: no signed-in eligible third-party OAuth provider',
      )
    }
    return state
  }
  private assertAuthEpoch(epoch: number): void {
    if (epoch !== this.authEpoch) {
      throw new Error('E_SHARING_AUTH_STATE_CHANGED: provider sign-in state changed while enabling sharing')
    }
  }
  private async disableSharingForMissingAuth(): Promise<void> {
    const latest = this.getSettings()
    if (latest.enabled !== true) return
    this.bumpAuthEpoch()
    this.setSettings({ enabled: false, configVersion: this.nextConfigVersion(latest) })
    if (this.autoResumeTimer) { clearTimeout(this.autoResumeTimer); this.autoResumeTimer = null }
    await this.stopAndDrain(8000).catch(() => {})
  }
  private async checkLiveSharingForSync(epoch: number): Promise<boolean> {
    if (this.disposed || this.draining) return false
    if (this.getSettings().enabled !== true || this.authEpoch !== epoch) return false
    const auth = await this.loadProviderAuthState()
    if (
      this.disposed ||
      this.draining ||
      this.getSettings().enabled !== true ||
      this.authEpoch !== epoch
    ) return false
    if (auth.kind === 'unavailable') {
      this.lastError = sanitizeOAuthError('Unable to verify signed-in OAuth providers for sharing sync')
      return false
    }
    if (auth.signedIn.length === 0) {
      await this.disableSharingForMissingAuth()
      return false
    }
    return true
  }
  private now(): number { return this.deps.nowFn ? this.deps.nowFn() : Date.now() }
  private probeCooldownMs(): number {
    if (this.deps.probeCooldownMs !== undefined) return this.deps.probeCooldownMs
    const policy = this.getRuntimePolicy()
    return Math.max(1, Math.trunc(policy.chatgptDowngrade.manualProbeCooldownMinutes * 60_000))
  }
  private autoProbeIntervalMs(): number {
    if (this.deps.autoProbeIntervalMs !== undefined) return Math.max(1, this.deps.autoProbeIntervalMs)
    const policy = this.getRuntimePolicy()
    return Math.max(1, Math.trunc(policy.chatgptDowngrade.autoProbeIntervalHours * 3_600_000))
  }
  private noResetQuotaRetryMs(): number {
    const raw = this.deps.noResetQuotaRetryMs
    if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return raw
    const policy = this.getRuntimePolicy()
    const seconds = Number(policy.sharing.noResetQuotaRetrySec)
    return Number.isFinite(seconds) && seconds > 0 ? Math.trunc(seconds * 1000) : NO_RESET_QUOTA_RETRY_MS
  }
  private quotaUnavailableRetryMs(): number {
    const raw = this.deps.autoResumeRetryDelayMs
    return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : 5 * 60 * 1000
  }
  private quotaSyncIntervalMs(): number {
    const raw = this.deps.quotaSyncIntervalMs
    return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? Math.max(1, Math.trunc(raw)) : 8 * 60 * 1000
  }
  private quotaPushDebounceMs(): number {
    const raw = this.deps.quotaPushDebounceMs
    return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? Math.trunc(raw) : 2_000
  }
  private quotaPushMinIntervalMs(): number {
    const raw = this.deps.quotaPushMinIntervalMs
    return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? Math.trunc(raw) : 15_000
  }
  private quotaRefreshCooldownMs(): number {
    const raw = this.deps.quotaRefreshCooldownMs
    return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? Math.trunc(raw) : 30_000
  }
  private quotaRefreshTimeoutMs(): number {
    const raw = this.deps.quotaRefreshTimeoutMs
    return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? Math.trunc(raw) : 9_000
  }
  private normalizeAutoResumeAt(raw: unknown, now: number): string | undefined {
    if (typeof raw !== 'string') return undefined
    const ms = Date.parse(raw)
    if (!Number.isFinite(ms) || ms <= now || ms - now > MAX_AUTO_RESUME_HORIZON_MS) return undefined
    return new Date(ms).toISOString()
  }

  private limitsFromSettings(settings: SharingSettings, providerId: string): ProviderSharingLimits {
    const entry = settings.providerLimits?.[providerId]
    const mc = entry?.maxConcurrency
    const rpm = entry?.maxRpm
    const defaults = defaultProviderSharingLimits(providerId)
    const bounds = providerLimitBounds(providerId)
    return {
      maxConcurrency:
        typeof mc === 'number' && Number.isInteger(mc) && mc >= bounds.minConcurrency && mc <= bounds.maxConcurrency
          ? mc
          : defaults.maxConcurrency,
      maxRpm:
        typeof rpm === 'number' && Number.isInteger(rpm) && rpm >= bounds.minRpm && rpm <= bounds.maxRpm
          ? rpm
          : defaults.maxRpm,
    }
  }

  getProviderLimits(providerId: string): ProviderSharingLimits {
    return this.limitsFromSettings(this.getSettings(), providerId)
  }

  private activeCooldown(providerId: string, now: number): { until: number; reason: string } | undefined {
    const cooldown = this.providerCooldowns.get(providerId)
    if (!cooldown) return undefined
    if (cooldown.until <= now) {
      this.providerCooldowns.delete(providerId)
      return undefined
    }
    return cooldown
  }

  private activePoolCooldowns(providerId: string, now: number): PoolCooldown[] {
    const list = this.providerPoolCooldowns.get(providerId)
    if (!list) return []
    const active = list.filter((entry) => entry && Number.isFinite(entry.until) && entry.until > now)
    if (active.length > 0) this.providerPoolCooldowns.set(providerId, active)
    else this.providerPoolCooldowns.delete(providerId)
    return active
  }

  private recordPoolCooldowns(providerId: string, entries: PoolCooldown[], now: number): void {
    const active = this.activePoolCooldowns(providerId, now)
    const byKey = new Map<string, PoolCooldown>()
    for (const entry of active) byKey.set(poolCooldownKey(entry), entry)
    for (const entry of entries) {
      const key = poolCooldownKey(entry)
      const previous = byKey.get(key)
      if (!previous || entry.until > previous.until) byKey.set(key, { ...entry })
    }
    this.providerPoolCooldowns.set(providerId, [...byKey.values()])
  }

  /** True when the user explicitly opted this catalog model OUT of sharing for the provider. */
  isModelExcluded(settings: SharingSettings, providerId: string, catalogModelId: string): boolean {
    const list = settings.excludedModels?.[providerId]
    if (!Array.isArray(list) || list.length === 0) return false
    const key = canonicalModelKey(catalogModelId)
    if (!key) return false
    return list.some((entry) => typeof entry === 'string' && canonicalModelKey(entry) === key)
  }

  /**
   * True when a mapping is blocked either by a provider-wide cooldown or by a
   * pool/model-scoped quota cooldown. Healthy pools of the same provider stay
   * routable (issue #55).
   */
  isMappingInQuotaCooldown(mapping: SharableModelMapping, now: number): boolean {
    if (this.activeCooldown(mapping.adapterId, now)) return true
    for (const entry of this.activePoolCooldowns(mapping.adapterId, now)) {
      if (entry.models && entry.models.length > 0) {
        if (entry.models.some((m) => quotaModelMatches(m, mapping))) return true
        continue
      }
      if (entry.pool) {
        const families = quotaPoolFamilies(entry.pool)
        if (families.some((family) => mappingMatchesFamily(mapping, family))) return true
      }
    }
    return false
  }

  private getProviderAutoPauseMap(settings: SharingSettings = this.getSettings()): Record<string, ProviderAutoPauseRecord> {
    const raw = (settings as SharingSettings & { providerAutoPause?: unknown }).providerAutoPause
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
    return { ...(raw as Record<string, ProviderAutoPauseRecord>) }
  }

  private clearProviderAutoPause(providerId: string): void {
    const current = this.getSettings()
    const map = this.getProviderAutoPauseMap(current)
    if (Object.prototype.hasOwnProperty.call(map, providerId)) {
      delete map[providerId]
      this.setSettings({ providerAutoPause: map })
    }
    this.autoPauseReasons.delete(providerId)
    if (this.autoResumeTimer) {
      clearTimeout(this.autoResumeTimer)
      this.autoResumeTimer = null
    }
    if (this.autoResumeSchedulerActive && !this.disposed && !this.suspended) this.scheduleNextAutoResume()
  }

  private autoPauseReasonFor(providerId: string, now: number, settings?: SharingSettings): string | undefined {
    const autoPauseMap = this.getProviderAutoPauseMap(settings ?? this.getSettings())
    const persisted = autoPauseMap[providerId]
    if (persisted && typeof persisted.reason === 'string') return persisted.reason
    const breaker = this.autoPauseReasons.get(providerId)
    if (breaker) return breaker
    return this.activeCooldown(providerId, now)?.reason
  }

  /** True when a provider is unpaused and sitting in recoverable quota standby (issue #109). */
  private isProviderInQuotaStandby(providerId: string, settings: SharingSettings = this.getSettings()): boolean {
    if ((settings.pausedProviders ?? {})[providerId] === true) return false
    const entry = this.getProviderAutoPauseMap(settings)[providerId]
    return entry !== undefined && isStandbySharingPauseReason(entry.reason)
  }

  /**
   * True when the whole provider is unavailable for routing while staying ON:
   * quota standby, a whole-provider in-memory cooldown, or all pools cooled.
   * A partial multi-pool cooldown with >= 1 healthy pool is NOT fully cooled.
   */
  /** Earliest finite due timestamp across an auto-pause entry's resume/check fields. */
  private autoResumeEntryDueMs(entry: ProviderAutoPauseRecord | undefined): number | undefined {
    if (!entry) return undefined
    let earliest: number | undefined
    for (const raw of [entry.autoResumeAt, entry.nextCheckAt]) {
      if (typeof raw !== 'string' || raw.trim() === '') continue
      const ms = Date.parse(raw)
      if (!Number.isFinite(ms)) continue
      if (earliest === undefined || ms < earliest) earliest = ms
    }
    return earliest
  }

  private isProviderFullyCoolingDown(providerId: string, now: number, settings: SharingSettings): boolean {
    if ((settings.pausedProviders ?? {})[providerId] === true) return false
    if (this.isProviderInQuotaStandby(providerId, settings)) return true
    if (this.activeCooldown(providerId, now)) return true
    if (this.activePoolCooldowns(providerId, now).length > 0) {
      // Evaluate only the models the user actually shares; an excluded model's
      // cooldown must not cool the provider, and a healthy excluded model must
      // not mask full cooldown of the shared models.
      const providerMappings = this.mappings.filter(
        (m) => m.adapterId === providerId && !this.isModelExcluded(settings, providerId, m.catalogModelId),
      )
      if (providerMappings.length > 0 && providerMappings.every((m) => this.isMappingInQuotaCooldown(m, now))) {
        return true
      }
      const snap = this.deps.getQuotaSnapshot?.(providerId)
      if (snap) {
        const avail = evaluateSharingQuotaAvailability(providerId, snap, now, this.quotaExhaustedThresholdPct())
        if (!avail.available && avail.reason === 'quota_exhausted') return true
      }
    }
    return false
  }

  /**
   * Passive quota high-water protection: a non-aside window at >=95% (or
   * rejected) with a future reset backs off until that reset, bounded to at
   * most 24h so a bogus far-future timestamp cannot strand it. Provider-wide
   * windows cool the whole provider; pool/model-scoped windows only cool their
   * own pool unless every pool is exhausted (issue #55).
   */
  evaluateQuotaBackoff(providerId: string, snapshot: QuotaSnapshot | null | undefined): boolean {
    const now = this.now()
    const previousPoolKeys = new Set(this.activePoolCooldowns(providerId, now).map(poolCooldownKey))
    if (snapshot && Array.isArray(snapshot.windows)) {
      let providerWideUntil = 0
      let hasPoolScoped = false
      let hasEvaluatedWindow = false
      const scopeExhausted = new Map<string, boolean>()
      const exhaustedPools: PoolCooldown[] = []
      for (const w of snapshot.windows) {
        if (!w || w.aside === true) continue
        hasEvaluatedWindow = true
        const usedRaw = typeof w.used === 'number' ? w.used : Number(w.used)
        const limitRaw = typeof w.limit === 'number' ? w.limit : Number(w.limit)
        const usedPct = Number.isFinite(usedRaw)
          ? (Number.isFinite(limitRaw) && limitRaw > 0 && limitRaw !== 100 ? (usedRaw / limitRaw) * 100 : usedRaw)
          : NaN
        const high = (Number.isFinite(usedPct) && usedPct >= this.quotaExhaustedThresholdPct()) || w.status === 'rejected'
        const pool = typeof w.pool === 'string' && w.pool.trim() !== '' ? w.pool.trim() : undefined
        const models = Array.isArray(w.models)
          ? w.models.filter((m): m is string => typeof m === 'string' && m.trim() !== '').map((m) => m.trim())
          : []
        const poolScoped = pool !== undefined || models.length > 0
        let until = 0
        if (high && w.resetsAt) {
          const resetMs = Date.parse(w.resetsAt)
          if (Number.isFinite(resetMs) && resetMs > now) {
            until = Math.min(resetMs, now + 24 * 60 * 60 * 1000)
          }
        }
        if (!poolScoped) {
          if (until > providerWideUntil) providerWideUntil = until
          continue
        }
        hasPoolScoped = true
        const scopeKey = pool !== undefined
          ? `pool:${pool.toLowerCase()}`
          : `models:${models.map((m) => canonicalModelKey(m)).sort().join(',')}`
        const exhausted = until > now
        scopeExhausted.set(scopeKey, (scopeExhausted.get(scopeKey) ?? false) || exhausted)
        if (exhausted) {
          exhaustedPools.push({
            until,
            reason: 'quota_threshold',
            ...(pool !== undefined ? { pool } : {}),
            ...(models.length > 0 ? { models } : {}),
          })
        }
      }
      const allPoolsExhausted =
        hasPoolScoped &&
        scopeExhausted.size > 0 &&
        [...scopeExhausted.values()].every((value) => value)
      let providerUntil = providerWideUntil
      if (allPoolsExhausted) {
        for (const entry of exhaustedPools) if (entry.until > providerUntil) providerUntil = entry.until
      }
      const healthyActiveSnapshot =
        snapshot.status === 'ok' && snapshot.source !== 'passive' && hasEvaluatedWindow
      if (healthyActiveSnapshot && providerUntil <= now) {
        if (this.providerCooldowns.get(providerId)?.reason === 'quota_threshold') {
          this.providerCooldowns.delete(providerId)
        }
        if (exhaustedPools.length === 0) {
          this.providerPoolCooldowns.delete(providerId)
        } else {
          this.providerPoolCooldowns.set(providerId, exhaustedPools.map((entry) => ({ ...entry })))
        }
      }
      if (providerUntil > now) {
        const existing = this.providerCooldowns.get(providerId)
        const nextUntil = existing && existing.until > providerUntil ? existing.until : providerUntil
        const wasQuotaCooldown = existing?.reason === 'quota_threshold'
        this.providerCooldowns.set(providerId, { until: nextUntil, reason: 'quota_threshold' })
        if (!wasQuotaCooldown) {
          const quotaPool = exhaustedPools.find((entry) => entry.pool !== undefined)?.pool
          this.emitLifecycleEvent('quota_exhausted', 'warn', 'quota_threshold', {
            adapter_id: providerId,
            ...(quotaPool !== undefined ? { pool: quotaPool } : {}),
          })
        }
      } else if (exhaustedPools.length > 0) {
        const newlyExhausted = exhaustedPools.filter((entry) => !previousPoolKeys.has(poolCooldownKey(entry)))
        this.recordPoolCooldowns(providerId, exhaustedPools, now)
        for (const entry of newlyExhausted) {
          this.emitLifecycleEvent('quota_exhausted', 'warn', 'quota_threshold', {
            adapter_id: providerId,
            ...(entry.pool !== undefined ? { pool: entry.pool } : {}),
          })
        }
      }
    }
    this.activeCooldown(providerId, now)
    const pools = this.activePoolCooldowns(providerId, now)
    return this.providerCooldowns.has(providerId) || pools.length > 0
  }

  private async resolveOriginAndToken(): Promise<{ token: string; origin: string }> {
    const r = await this.deps.getAccessToken()
    const origin = this.deps.origin ?? r.origin ?? this.lastOrigin ?? 'https://fatiaoai.com'
    this.lastOrigin = origin
    return { token: r.accessToken, origin }
  }

  private async readNodeSecret(): Promise<{ secret: string; nodeId?: string; nodePublicId?: string } | undefined> {
    try {
      const cred = rec(await this.deps.credentialStore.read(SHARING_NODE_CREDENTIAL_KEY).catch(() => undefined))
      if (cred.type === 'api_key' && typeof cred.key === 'string' && cred.key) return { secret: cred.key }
      if (cred.type === 'oauth' && typeof cred.access === 'string' && cred.access) {
        const extra = rec(cred.extra)
        return { secret: cred.access, nodeId: str(extra.nodeId), nodePublicId: str(extra.nodePublicId) }
      }
      // tolerate plain shapes from tests
      const secret = str(cred.key) ?? str(cred.access) ?? str(cred.secret)
      if (secret) return { secret, nodeId: str(cred.nodeId), nodePublicId: str(cred.nodePublicId) }
    } catch {}
    return undefined
  }

  async storeNodeSecret(secret: string, nodeId?: string, nodePublicId?: string): Promise<void> {
    await this.deps.credentialStore.modify(SHARING_NODE_CREDENTIAL_KEY, (async (current: unknown) => {
      const cur = rec(current)
      const extra = rec(cur.extra)
      const mergedNodeId = nodeId ?? str(extra.nodeId)
      const mergedPublicId = nodePublicId ?? str(extra.nodePublicId) ?? str(cur.nodePublicId)
      return {
        type: 'oauth',
        access: secret,
        ...(mergedNodeId || mergedPublicId ? { extra: { ...(mergedNodeId ? { nodeId: mergedNodeId } : {}), ...(mergedPublicId ? { nodePublicId: mergedPublicId } : {}) } } : {}),
      }
    }) as never)
  }

  private canonicalNodePublicId(nodePublicId?: string): string {
    const explicit = nodePublicId?.trim()
    if (explicit) return explicit
    const deviceId = this.getSettings().deviceId
    return deviceId ? `fpn_desktop_${deviceId}` : ''
  }

  async deleteNodeSecret(): Promise<void> {
    try { await this.deps.credentialStore.delete(SHARING_NODE_CREDENTIAL_KEY) } catch {}
  }

  private extractNodeCred(payload: unknown): { secret?: string; nodeId?: string; nodePublicId?: string } {
    const root = rec(payload); const data = rec(root.data)
    const src = { ...root, ...data }
    const node = rec(src.node ?? src.nodeInfo)
    const secret = str(src.secret ?? src.enrollmentSecret ?? src.nodeSecret ?? src.enrollment_secret ?? src.token ?? src.credential ?? node.secret ?? node.enrollmentSecret ?? node.token)
      ?? str(rec(src.credentials).secret ?? rec(src.credentials).token)
    const nodePublicId = str(src.nodePublicId ?? src.node_public_id ?? src.publicId ?? node.publicId ?? node.nodePublicId ?? node.node_public_id ?? node.id)
    const nodeId = str(src.nodeId ?? src.node_id ?? node.nodeId ?? node.node_id ?? node.id)
    return { secret, nodeId, nodePublicId }
  }

  private async apiFetch(path: string, init?: RequestInit): Promise<Response> {
    const { token, origin } = await this.resolveOriginAndToken()
    const headers: Record<string, string> = { Accept: 'application/json', Authorization: `Bearer ${token}` }
    if (init?.body !== undefined) headers['Content-Type'] = 'application/json'
    const custom = init?.headers
    if (custom && typeof custom === 'object') {
      for (const [k, v] of Object.entries(custom as Record<string, unknown>)) {
        if (typeof v === 'string') headers[k] = v
      }
    }
    return await this.fetchFn()(`${origin}${path}`, {
      ...init,
      headers,
      redirect: 'error',
    })
  }

  async fetchServerStatus(force = false): Promise<CachedStatus | null> {
    if (!force && this.cached) return this.cached
    try {
      const deviceId = this.getSettings().deviceId
      const statusPath = `/v2/provider/desktop/status${deviceId ? `?deviceId=${encodeURIComponent(deviceId)}` : ''}`
      const res = await this.apiFetch(statusPath, { method: 'GET' })
      if (!res.ok) { await res.body?.cancel().catch(() => {}); return this.cached }
      const payload = await res.json().catch(() => null)
      if (!payload) return this.cached
      const previousPayouts = this.cached?.payouts ?? []
      const next = parseStatusPayload(payload)
      if (previousPayouts.length && !next.payouts.length) next.payouts = previousPayouts
      this.cached = next
      this.lastError = undefined
      const node = this.extractNodeCred(payload)
      if (node.secret) await this.storeNodeSecret(node.secret, node.nodeId, node.nodePublicId ?? this.canonicalNodePublicId()).catch(() => {})
      try {
        const payoutRes = await this.apiFetch('/api/base/payouts?limit=50', { method: 'GET' })
        if (payoutRes.ok) {
          const payoutPayload = await payoutRes.json().catch(() => null)
          if (payoutPayload) {
            const payoutMeta = parsePayoutAddressMeta(payoutPayload)
            const emailMeta = parseEmailMeta(payoutPayload)
            const summaryRoot = rec(payoutPayload)
            const summaryData = rec(summaryRoot.data)
            const summarySrc: Record<string, unknown> = Object.keys(summaryData).length
              ? { ...summaryRoot, ...summaryData }
              : summaryRoot
            const summaryChainId = positiveIntOrUndefined(
              summarySrc.chainId ?? summarySrc.chain_id,
            )
            const summaryAutoApproveMax = str(
              summarySrc.autoApproveMaxUsdc ?? summarySrc.auto_approve_max_usdc,
            )
            const hasSummaryBaseEnabled =
              typeof summarySrc.basePayoutsEnabled === 'boolean' ||
              typeof summarySrc.base_payouts_enabled === 'boolean'
            const summaryBaseEnabled =
              summarySrc.basePayoutsEnabled === true || summarySrc.base_payouts_enabled === true
            const summaryMinUnits = str(
              summarySrc.minPayoutUnits ??
                summarySrc.min_payout_units ??
                summarySrc.minimumGrossUnits ??
                summarySrc.minimum_gross_units,
            )
            const summaryMinUsd = str(summarySrc.minPayoutUsd ?? summarySrc.min_payout_usd)
            const base = this.cached ?? next
            const boundEmail =
              emailMeta.boundEmail !== undefined ? emailMeta.boundEmail : base.boundEmail ?? null
            const merged: CachedStatus = {
              ...base,
              payouts: parsePayoutList(payoutPayload, summaryChainId),
              payoutAddress:
                payoutMeta.payoutAddress !== undefined
                  ? payoutMeta.payoutAddress
                  : base.payoutAddress ?? null,
              payoutAddressUpdatedAt:
                payoutMeta.payoutAddressUpdatedAt !== undefined
                  ? payoutMeta.payoutAddressUpdatedAt
                  : base.payoutAddressUpdatedAt ?? null,
              boundEmail,
              emailBound:
                emailMeta.emailBound !== undefined
                  ? emailMeta.emailBound
                  : base.emailBound === true || Boolean(boundEmail),
            }
            if (base.earnings) {
              const current = base.earnings
              const nextChainId = summaryChainId ?? base.earnings.payoutChainId
              const nextAutoApprove = summaryAutoApproveMax ?? base.earnings.autoApproveMaxUsdc
              const fillsMin =
                (!base.earnings.minPayoutUnits || base.earnings.minPayoutUnits === '0') &&
                !!summaryMinUnits
              merged.earnings = {
                ...current,
                basePayoutsEnabled: hasSummaryBaseEnabled
                  ? summaryBaseEnabled
                  : current.basePayoutsEnabled,
                ...(payoutMeta.payoutAddress !== undefined
                  ? { basePayoutAddress: payoutMeta.payoutAddress }
                  : {}),
                ...(nextChainId !== undefined ? { payoutChainId: nextChainId } : {}),
                ...(nextAutoApprove !== undefined ? { autoApproveMaxUsdc: nextAutoApprove } : {}),
                ...(fillsMin
                  ? {
                      minPayoutUnits: summaryMinUnits,
                      ...(summaryMinUsd !== undefined ? { minPayoutUsd: summaryMinUsd } : {}),
                    }
                  : {}),
              }
            }
            this.cached = merged
          }
        } else {
          await payoutRes.body?.cancel().catch(() => {})
        }
      } catch {}
      if (!statusPayloadHasGiftCards(payload)) {
        try {
          const giftRes = await this.apiFetch('/v2/provider/gift-cards?limit=50', { method: 'GET' })
          if (giftRes.ok) {
            const giftPayload = await giftRes.json().catch(() => null)
            if (giftPayload) this.mergeGiftCardsPayload(giftPayload)
          } else {
            await giftRes.body?.cancel().catch(() => {})
          }
        } catch {}
      }
      await this.rebuildMappings().catch(() => {})
      if (this.remoteApplyDepth < 1) {
        const candidate = extractRemoteConfigCandidate(payload)
        const localVersion = this.getSettings().configVersion ?? 0
        if (candidate && candidate.version > localVersion) {
          await this.applyRemoteDesiredConfig(candidate.version, candidate.desired, { source: 'status' })
        }
      }
      return this.cached
    } catch (err) {
      this.lastError = sanitizeOAuthError(err instanceof Error ? err.message : String(err))
      return this.cached
    }
  }

  private async ensureCachedServerStatus(): Promise<boolean> {
    if (this.cached) return true
    await this.fetchServerStatus(true).catch(() => null)
    return this.cached !== null
  }

  private async rebuildMappings(): Promise<SharableModelMapping[]> {
    const providers = await this.deps.listProviders()
    for (const p of providers) {
      if (isEligibleProviderId(p.providerId) && !this.isLiveSignedInSource(p)) {
        this.clearProviderRuntimeState(p.providerId)
      }
    }
    if (!this.cached) return this.mappings
    const eligible = providers.filter((p) => isEligibleProviderId(p.providerId) && this.isLiveSignedInSource(p))
    const adapters = await Promise.all(
      eligible.map(async (p) => {
        const models = await this.deps.listAdapterModels(p.providerId).catch(() => [])
        return { id: p.providerId, defaultApi: p.defaultApi, models: models ?? [] }
      }),
    )
    const sharable = this.cached?.sharableModels ?? []
    this.mappings = matchAllSharableModels(adapters, sharable as never[])
    return this.mappings
  }

  /**
   * Capabilities advertised in `provider.hello`. Multimodal input is advertised
   * only when at least one shareable model can actually accept audio/video/pdf.
   */
  private buildHelloCapabilities(): string[] {
    const capabilities = ['quota_sync', 'chatgpt_controls', 'payload_20m']
    const settings = this.getSettings()
    const policy = this.getRuntimePolicy()
    const paused = settings.pausedProviders ?? {}
    const union = new Set<OAuthInputModality>()
    for (const mapping of this.mappings) {
      if (this.isProviderPolicyDisabled(mapping.adapterId, policy)) continue
      if (this.isModelPolicyDisabled(mapping.catalogModelId, policy)) continue
      if (this.isModelExcluded(settings, mapping.adapterId, mapping.catalogModelId)) continue
      if (paused[mapping.adapterId] === true) continue
      for (const modality of mapping.inputModalities ?? []) union.add(modality)
    }
    const richMedia = union.has('audio') || union.has('video') || union.has('pdf')
    if (!richMedia) return capabilities
    capabilities.push('multimodal_input')
    for (const modality of CANONICAL_INPUT_MODALITY_ORDER) {
      if (union.has(modality)) capabilities.push(`modality:${modality}`)
    }
    return capabilities
  }

  private vendorsPayload(): { vendor: string; modelFamilies: string[]; streaming: true; tools: true; region: string; authorized: true }[] {
    const settings = this.getSettings()
    const policy = this.getRuntimePolicy()
    const families = [
      ...new Set(
        this.mappings
          .filter((m) =>
            !this.isProviderPolicyDisabled(m.adapterId, policy) &&
            !this.isModelPolicyDisabled(m.catalogModelId, policy) &&
            !this.isModelExcluded(settings, m.adapterId, m.catalogModelId),
          )
          .map((m) => m.catalogModelId),
      ),
    ]
    return (['openai', 'anthropic'] as const).map((vendor) => ({
      vendor, modelFamilies: families, streaming: true as const, tools: true as const, region: 'global', authorized: true as const,
    }))
  }

  private buildSyncModels(settings: SharingSettings): Array<{ modelId: string; vendors: string[]; supportsStreaming: boolean; supportsTools: boolean; maxConcurrency: number }> {
    const paused = settings.pausedProviders ?? {}
    const policy = this.getRuntimePolicy()
    const chatgptDowngraded = this.isChatgptDowngradeBlocking(settings, policy)
    const now = this.now()
    const grouped = new Map<string, Set<string>>()
    for (const mapping of this.mappings) {
      if (this.isProviderPolicyDisabled(mapping.adapterId, policy)) continue
      if (this.isModelPolicyDisabled(mapping.catalogModelId, policy)) continue
      if (this.isModelExcluded(settings, mapping.adapterId, mapping.catalogModelId)) continue
      if (paused[mapping.adapterId] === true) continue
      if (mapping.adapterId === 'chatgpt-api' && chatgptDowngraded) continue
      if (this.isProviderInQuotaStandby(mapping.adapterId, settings)) continue
      const quotaSnap = this.deps.getQuotaSnapshot?.(mapping.adapterId)
      if (quotaSnap) this.evaluateQuotaBackoff(mapping.adapterId, quotaSnap)
      if (this.isMappingInQuotaCooldown(mapping, now)) continue
      let adapters = grouped.get(mapping.catalogModelId)
      if (!adapters) { adapters = new Set<string>(); grouped.set(mapping.catalogModelId, adapters) }
      adapters.add(mapping.adapterId)
    }
    return [...grouped.entries()].map(([modelId, adapters]) => {
      const totalConcurrency = [...adapters].reduce(
        (sum, adapterId) => sum + this.limitsFromSettings(settings, adapterId).maxConcurrency,
        0,
      )
      return {
        modelId,
        vendors: ['openai', 'anthropic'],
        supportsStreaming: true,
        supportsTools: true,
        maxConcurrency: Math.min(DEEPSEEK_MAX_PROVIDER_CONCURRENCY, Math.max(1, totalConcurrency)),
      }
    })
  }

  private syncModelsSignature(models: ReturnType<SharingManager['buildSyncModels']>): string {
    return JSON.stringify(
      models
        .map((m) => ({
          modelId: m.modelId,
          maxConcurrency: m.maxConcurrency,
          vendors: [...m.vendors].sort(),
          supportsStreaming: m.supportsStreaming,
          supportsTools: m.supportsTools,
        }))
        .sort((a, b) => a.modelId.localeCompare(b.modelId)),
    )
  }

  async sync(opts?: { rotateCredential?: boolean; enabled?: boolean; _conflictRetried?: boolean; _skipReconcile?: boolean }): Promise<{ secret?: string; nodePublicId?: string }> {
    const syncEpoch = this.authEpoch
    const settings = this.getSettings()
    if (!settings.deviceId) {
      try { this.setSettings({ deviceId: randomUUID() }) } catch {}
    }
    let current = this.getSettings()
    let enabled = opts?.enabled ?? current.enabled
    // Single fail-closed OAuth gate for every `enabled: true` sync. `enabled:
    // false` always proceeds so closing/draining sharing is never blocked.
    if (enabled === true) {
      if (this.disposed || this.draining) {
        throw new DesktopSyncError('Sharing manager is not active; skipping enabled sync', {
          status: 0,
          code: 'E_SHARING_NOT_ACTIVE',
          nonRetryable: true,
        })
      }
      const auth = await this.loadProviderAuthState()
      if (this.disposed || this.draining || this.authEpoch !== syncEpoch) {
        throw new DesktopSyncError('Sharing auth state changed before sync', {
          status: 0,
          code: 'E_SHARING_AUTH_STATE_CHANGED',
          nonRetryable: true,
        })
      }
      if (auth.kind === 'unavailable') {
        this.lastError = sanitizeOAuthError('Unable to verify signed-in OAuth providers for sharing sync')
        throw new DesktopSyncError('Unable to verify signed-in OAuth providers for sharing sync', {
          status: 0,
          code: 'E_SHARING_AUTH_UNAVAILABLE',
          nonRetryable: true,
        })
      }
      if (auth.signedIn.length === 0) {
        // disableSharingForMissingAuth() only issues an `enabled: false` sync,
        // so it cannot re-enter this gate.
        await this.disableSharingForMissingAuth()
        throw new DesktopSyncError('E_SHARING_NO_SIGNED_IN_PROVIDER: no signed-in eligible third-party OAuth provider', {
          status: 0,
          code: 'E_SHARING_NO_SIGNED_IN_PROVIDER',
          nonRetryable: true,
        })
      }
      current = this.getSettings()
      enabled = opts?.enabled ?? current.enabled
      if (enabled !== true) {
        throw new DesktopSyncError('Sharing was disabled before sync', {
          status: 0,
          code: 'E_SHARING_NOT_ACTIVE',
          nonRetryable: true,
        })
      }
    }
    if (enabled === true && !this.cached) {
      await this.fetchServerStatus(true).catch(() => null)
      const latest = this.getSettings()
      current = latest
      enabled = opts?.enabled ?? latest.enabled
      if (!this.cached && this.mappings.length === 0 && opts?.rotateCredential !== true) {
        throw new DesktopSyncError('Server sharing status unavailable; skipping empty capability sync', {
          status: 0,
          code: 'E_SHARING_STATUS_UNAVAILABLE',
          nonRetryable: false,
        })
      }
    }
    const models = enabled ? this.buildSyncModels(current) : []
    const configVersion = typeof current.configVersion === 'number' && Number.isFinite(current.configVersion) && current.configVersion >= 0
      ? Math.floor(current.configVersion)
      : 0
    const localConfig = buildLocalSharingConfig(current)
    const inventory = await this.buildReportedInventory(current, current.enabled === true)
    if (enabled === true && (this.disposed || this.draining || this.authEpoch !== syncEpoch)) {
      throw new DesktopSyncError('Sharing auth state changed before sync', {
        status: 0,
        code: 'E_SHARING_AUTH_STATE_CHANGED',
        nonRetryable: true,
      })
    }
    const body = {
      deviceId: current.deviceId,
      enabled,
      rotateCredential: opts?.rotateCredential === true,
      models,
      appliedConfigVersion: configVersion,
      localConfigVersion: configVersion,
      localConfig,
      inventory,
    }
    const res = await this.apiFetch('/v2/provider/desktop/sync', { method: 'POST', body: JSON.stringify(body) })
    const payload = await res.json().catch(() => null)
    if (!res.ok) {
      const code = extractApiErrorCode(payload)
      const message = extractApiError(payload, `desktop sync failed: ${res.status}`)
      if (res.status === 409 && code === 'E_NODE_PUBLIC_ID_CONFLICT') {
        if (enabled === true && opts?._conflictRetried !== true) {
          const nextDeviceId = randomUUID()
          try { this.setSettings({ deviceId: nextDeviceId }) } catch {}
          await this.deleteNodeSecret()
          return await this.sync({ ...opts, _conflictRetried: true })
        }
        await this.deleteNodeSecret()
        this.cancelReconnect()
        throw new DesktopSyncError(message, { status: res.status, code, nonRetryable: true })
      }
      if (res.status === 409 && code === 'E_NODE_REVOKED') {
        await this.deleteNodeSecret()
        this.cancelReconnect()
        throw new DesktopSyncError(message, { status: res.status, code, nonRetryable: true })
      }
      if (res.status === 409) {
        this.cancelReconnect()
        throw new DesktopSyncError(message, { status: res.status, code, nonRetryable: true })
      }
      throw new DesktopSyncError(message, { status: res.status, code, nonRetryable: false })
    }
    this.lastSyncedModelsSig = enabled ? this.syncModelsSignature(models) : null
    this.lastError = undefined
    if (payload) {
      const parsed = parseStatusPayload(payload)
      if (parsed.sharableModels.length) {
        const prior = this.cached
        const root = rec(payload)
        const data = rec(root.data)
        const src = Object.keys(data).length ? { ...root, ...data } : root
        const hasEarnings =
          src.earnings !== undefined ||
          src.availableUsd !== undefined ||
          src.available_usd !== undefined ||
          src.availableUnits !== undefined ||
          src.available_units !== undefined ||
          src.settledUsd !== undefined ||
          src.settled_usd !== undefined ||
          src.shareBps !== undefined ||
          src.share_bps !== undefined
        const hasPayouts = src.payouts !== undefined || src.items !== undefined
        const hasTransfers = src.transfers !== undefined
        const hasGiftCards = statusPayloadHasGiftCards(payload)
        this.cached = {
          ...parsed,
          earnings: hasEarnings ? parsed.earnings : prior?.earnings ?? parsed.earnings,
          payouts: hasPayouts ? parsed.payouts : prior?.payouts ?? parsed.payouts,
          transfers: hasTransfers ? parsed.transfers : prior?.transfers ?? parsed.transfers,
          giftCards: hasGiftCards ? parsed.giftCards : prior?.giftCards ?? parsed.giftCards,
          ...(parsed.payoutAddress === undefined && prior?.payoutAddress !== undefined
            ? { payoutAddress: prior.payoutAddress }
            : {}),
          ...(parsed.payoutAddressUpdatedAt === undefined && prior?.payoutAddressUpdatedAt !== undefined
            ? { payoutAddressUpdatedAt: prior.payoutAddressUpdatedAt }
            : {}),
          ...(parsed.boundEmail === undefined && prior?.boundEmail !== undefined
            ? { boundEmail: prior.boundEmail }
            : {}),
          ...(parsed.emailBound === undefined && prior?.emailBound !== undefined
            ? { emailBound: prior.emailBound }
            : {}),
        }
      }
      const node = this.extractNodeCred(payload)
      const nodePublicId = node.nodePublicId ?? this.canonicalNodePublicId()
      if (node.secret) await this.storeNodeSecret(node.secret, node.nodeId, nodePublicId)
      if (opts?._skipReconcile !== true && this.remoteApplyDepth < 1) {
        const candidate = extractRemoteConfigCandidate(payload)
        const localVersion = this.getSettings().configVersion ?? 0
        if (candidate && candidate.version > localVersion) {
          await this.applyRemoteDesiredConfig(candidate.version, candidate.desired, { source: 'sync' })
        }
      }
      return { secret: node.secret, nodePublicId }
    }
    return {}
  }

  /** Reconcile + connect if locally enabled (background startup path). */
  async reconcileAndConnect(): Promise<void> {
    const current = this.getSettings()
    if (!current.enabled || this.disposed || this.suspended) return
    const epoch = this.authEpoch
    // Every step after the first async probe re-checks that this run is still
    // the live, enabled generation it started with.
    const live = (): boolean =>
      this.getSettings().enabled === true &&
      this.authEpoch === epoch &&
      !this.disposed &&
      !this.suspended &&
      !this.draining
    const auth = await this.loadProviderAuthState()
    if (this.disposed || this.suspended) return
    if (auth.kind === 'unavailable') {
      this.lastError = sanitizeOAuthError('Unable to verify signed-in OAuth providers during startup recovery')
      return
    }
    if (!this.getSettings().enabled) return
    if (auth.signedIn.length === 0) {
      await this.disableSharingForMissingAuth()
      const status = await this.getStatus().catch(() => undefined)
      if (status) this.emit(status)
      return
    }
    // Issue #109 migration: legacy #105 quota_exhausted entries hard-paused the
    // provider (`pausedProviders[id] === true`). Flip them back to standby ON.
    const providerAutoPause = this.getProviderAutoPauseMap(current)
    const pausedProviders = { ...(current.pausedProviders ?? {}) }
    const now = this.now()
    let migrated = false
    for (const [providerId, entry] of Object.entries(providerAutoPause)) {
      if (!entry) continue
      if (pausedProviders[providerId] === true && entry.reason === 'quota_exhausted') {
        pausedProviders[providerId] = false
        const validAutoResumeAt = this.normalizeAutoResumeAt(entry.autoResumeAt, now)
        const validNextCheckAt = this.normalizeAutoResumeAt(entry.nextCheckAt, now)
        const upgraded: ProviderAutoPauseRecord = {
          reason: 'quota_exhausted',
          pausedAt: entry.pausedAt,
          autoResumeEligible: true,
          ...(validAutoResumeAt ? { autoResumeAt: validAutoResumeAt } : {}),
          ...(validNextCheckAt ? { nextCheckAt: validNextCheckAt } : {}),
        }
        if (!validAutoResumeAt && !validNextCheckAt) {
          upgraded.nextCheckAt = new Date(now + this.noResetQuotaRetryMs()).toISOString()
        }
        providerAutoPause[providerId] = upgraded
        migrated = true
      } else if (pausedProviders[providerId] !== true && entry.reason === 'quota_unavailable') {
        const rawNextCheckAt = typeof entry.nextCheckAt === 'string' ? entry.nextCheckAt.trim() : ''
        const nextCheckMs = rawNextCheckAt ? Date.parse(rawNextCheckAt) : NaN
        const hasValidNextCheckAt = Number.isFinite(nextCheckMs)
        if (!hasValidNextCheckAt || entry.autoResumeEligible !== true || entry.autoResumeAt !== undefined) {
          providerAutoPause[providerId] = {
            reason: 'quota_unavailable',
            pausedAt: entry.pausedAt,
            autoResumeEligible: true,
            nextCheckAt: hasValidNextCheckAt
              ? rawNextCheckAt
              : new Date(now + this.quotaUnavailableRetryMs()).toISOString(),
          }
          migrated = true
        }
      }
    }
    if (migrated && live()) this.setSettings({ pausedProviders, providerAutoPause })
    try { await this.fetchServerStatus(true) } catch {}
    if (live()) {
      try { await this.sync() } catch (err) { this.lastError = sanitizeOAuthError(err instanceof Error ? err.message : String(err)) }
    }
    if (this.autoResumeSchedulerActive && !this.disposed && !this.suspended) this.scheduleNextAutoResume()
    if (live()) void this.connect().catch(() => {})
  }

  async connect(): Promise<void> {
    if (this.connecting) return this.connecting
    if (this.wsOpened || this.ws) return
    if (!this.getSettings().enabled || this.draining || this.disposed || this.suspended) return
    this.connecting = (async () => {
      try {
        const connectEpoch = this.authEpoch
        const auth = await this.loadProviderAuthState()
        if (auth.kind === 'unavailable') {
          this.lastError = sanitizeOAuthError('Unable to verify signed-in OAuth providers before connecting sharing')
          return
        }
        // Fail closed: `auth.providers` only holds *eligible* third-party
        // providers, so `providers.length > 0` is not evidence of a usable
        // account. An empty listing or a FatiaoAI-only listing filters down to
        // zero providers and must still disable sharing instead of falling
        // through to a WebSocket connect with no shareable provider.
        if (auth.signedIn.length === 0) {
          await this.disableSharingForMissingAuth()
          return
        }
        if (
          !this.getSettings().enabled ||
          this.draining ||
          this.disposed ||
          this.suspended ||
          this.authEpoch !== connectEpoch
        ) return
        if (this.backendDisabled) {
          // Only a successful enabled sync proves the backend accepts this
          // node again; a failed auth-gated sync must not clear the flag or
          // fall through to a WebSocket connect.
          try {
            await this.sync({ enabled: true })
          } catch {
            return
          }
          this.backendDisabled = false
          if (
            !this.getSettings().enabled ||
            this.draining ||
            this.disposed ||
            this.suspended ||
            this.authEpoch !== connectEpoch
          ) return
        }
        let node = await this.readNodeSecret()
        if (!node?.secret) {
          await this.sync()
          node = await this.readNodeSecret()
        }
        if (!node?.secret) return
        const { origin } = await this.resolveOriginAndToken()
        const url = fatiaoWsUrlFromOrigin(origin)
        const Ctor = this.deps.WebSocketCtor ?? (globalThis as unknown as { WebSocket: WebSocketCtorLike }).WebSocket
        if (!Ctor) return
        if (
          !this.getSettings().enabled ||
          this.draining ||
          this.disposed ||
          this.suspended ||
          this.authEpoch !== connectEpoch
        ) return
        this.rotatedOnceThisConnect = false
        const ws = new Ctor(url, { headers: { Authorization: `Bearer ${node.secret}` } })
        this.wsGeneration += 1
        this.ws = ws
        const secret = node.secret
        const nodePublicId = this.canonicalNodePublicId(node.nodePublicId)
        const on = (type: string, fn: (ev: never) => void) => {
          if (typeof ws.addEventListener === 'function') ws.addEventListener(type, fn as never)
          else if (type === 'open') ws.onopen = fn as never
          else if (type === 'message') ws.onmessage = fn as never
          else if (type === 'close') ws.onclose = fn as never
          else if (type === 'error') ws.onerror = fn as never
        }
        on('open', (() => {
          if (this.ws !== ws) return
          this.wsOpened = true
          this.backoffIndex = 0
          this.rotatedOnceThisConnect = false
          const clientVersion = this.clientVersionValue()
          const clientPlatform = this.clientPlatformValue()
          this.sendJson({
            type: 'provider.hello',
            protocol_version: '1',
            node_public_id: nodePublicId,
            vendors: this.vendorsPayload(),
            capabilities: this.buildHelloCapabilities(),
            ...(clientVersion ? { client_version: clientVersion } : {}),
            ...(clientPlatform ? { client_platform: clientPlatform } : {}),
          })
          void secret
        }) as never)
        on('message', ((ev: { data: unknown }) => {
          if (this.ws !== ws) return
          void this.handlePlatformMessage(ev?.data)
        }) as never)
        on('close', (() => {
          if (this.ws !== ws) return
          const wasOpen = this.wsOpened
          this.wsOpened = false
          this.ws = null
          this.stopHeartbeat()
          for (const c of this.inFlight.values()) { try { c.abort() } catch {} }
          if (!wasOpen) void this.maybeRotateOnce().then((shouldReconnect) => { if (shouldReconnect) this.scheduleReconnect() })
          else this.scheduleReconnect()
        }) as never)
        on('error', (() => {
          // Node WS surfaces handshake HTTP status only in some runtimes;
          // the close handler owns reconnect. No-op here to avoid double schedule.
        }) as never)
      } catch (err) {
        this.lastError = sanitizeOAuthError(err instanceof Error ? err.message : String(err))
        this.ws = null
        if (err instanceof DesktopSyncError && err.nonRetryable) {
          this.cancelReconnect()
        } else {
          this.scheduleReconnect()
        }
      } finally {
        this.connecting = null
      }
    })()
    return this.connecting
  }

  private async maybeRotateOnce(): Promise<boolean> {
    if (this.rotatedOnceThisConnect) return true
    this.rotatedOnceThisConnect = true
    if (!this.getSettings().enabled || this.draining || this.disposed) return true
    try {
      await this.sync({ rotateCredential: true })
      return true
    } catch (err) {
      if (err instanceof DesktopSyncError && err.nonRetryable) {
        this.lastError = sanitizeOAuthError(err.message)
        this.cancelReconnect()
        return false
      }
      return true
    }
  }

  private cancelReconnect(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
  }

  private scheduleReconnect(): void {
    if (!this.getSettings().enabled || this.draining || this.disposed || this.suspended) return
    if (this.reconnectTimer) return
    const delays = this.deps.backoffMs ?? BACKOFF_MS
    const delay = delays[Math.min(this.backoffIndex, delays.length - 1)] ?? 1000
    this.backoffIndex += 1
    this.reconnectTimer = setTimeout(() => { this.reconnectTimer = null; void this.connect().catch(() => {}) }, delay)
    this.reconnectTimer.unref?.()
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) { clearInterval(this.heartbeatTimer); this.heartbeatTimer = null }
    this.resetQuotaSyncSession()
  }

  private stopQuotaSyncLoop(): void {
    if (this.quotaSyncTimer) { clearInterval(this.quotaSyncTimer); this.quotaSyncTimer = null }
  }

  private stopQuotaPushTimer(): void {
    if (this.quotaPushTimer) { clearTimeout(this.quotaPushTimer); this.quotaPushTimer = null }
  }

  private resetQuotaSyncSession(): void {
    this.stopQuotaSyncLoop()
    this.stopQuotaPushTimer()
    this.serverQuotaSyncSupported = false
    this.serverChatgptControlsSupported = false
    this.wsGeneration += 1
    this.lastPushedQuotaSigs.clear()
    this.lastPushedChatgptControlsSig = ''
    this.lastInventoryPushAt = 0
    this.lastRemoteQuotaRefreshAt = null
  }

  private sendJson(obj: unknown): boolean {
    if (!this.ws) return false
    if (this.ws.readyState !== undefined && this.ws.readyState !== 1 && !this.wsOpened) return false
    try { this.ws.send?.(JSON.stringify(obj)); return true } catch { return false }
  }

  private sendHeartbeat(accepting: boolean): void {
    this.heartbeatSeq += 1
    const effectiveAccepting = accepting && !this.isVersionGateBlocked()
    const sent = this.sendJson({ type: 'provider.heartbeat', sequence: this.heartbeatSeq, healthy: true, in_flight: this.inFlight.size, accepting_sessions: effectiveAccepting, risk_state: 'ok' })
    if (!sent && this.wsOpened) {
      this.wsOpened = false
      this.stopHeartbeat()
      const stale = this.ws
      this.ws = null
      for (const c of this.inFlight.values()) { try { c.abort() } catch {} }
      try { stale?.close?.() } catch {}
      this.scheduleReconnect()
    }
  }

  private applyProtocolConfigUpdate(raw: unknown): void {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return
    const cfg = raw as Record<string, unknown>
    this.deps.onProtocolConfig?.({
      codexClientVersion: str(cfg.codex_client_version),
      ompClientVersion: str(cfg.omp_client_version),
      grokClientVersion: str(cfg.grok_client_version),
    })
  }

  private ingestRuntimePolicy(raw: unknown): DesktopRuntimePolicy | null {
    if (raw === undefined || raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
    const root = rec(raw)
    const unwrapped =
      root.policy !== undefined &&
      typeof root.policy === 'object' &&
      root.policy !== null &&
      root.schemaVersion === undefined &&
      root.policyVersion === undefined
        ? root.policy
        : raw
    const sanitized = sanitizeDesktopRuntimePolicy(unwrapped, DEFAULT_DESKTOP_RUNTIME_POLICY)
    if (sanitized) {
      this.runtimePolicy = sanitized
      try { setActiveDesktopRuntimePolicy(sanitized) } catch {}
    }
    try {
      this.deps.onRuntimePolicy?.(raw)
    } catch {
      // host policy listener must not break WS message handling
    }
    return sanitized
  }

  private async reapplyRuntimePolicyEffects(): Promise<void> {
    if (this.disposed) return
    const epoch = this.authEpoch
    const settings = this.getSettings()
    if (settings.enabled === true) {
      if (await this.checkLiveSharingForSync(epoch)) {
        await this.ensureCachedServerStatus()
        await this.rebuildMappings().catch(() => {})
        if (this.getSettings().enabled === true && this.authEpoch === epoch && !this.disposed && !this.draining) {
          try {
            await this.sync({ enabled: true })
          } catch (err) {
            this.lastError = sanitizeOAuthError(err instanceof Error ? err.message : String(err))
          }
        }
      }
    }
    if (this.wsOpened && this.getSettings().enabled === true && !this.disposed) this.sendHeartbeat(!this.draining)
    if (this.autoProbeSchedulerActive && !this.disposed) {
      if (!this.chatgptDowngradeEnabled()) {
        if (this.autoProbeTimer) {
          clearTimeout(this.autoProbeTimer)
          this.autoProbeTimer = null
        }
      } else if (!this.autoProbeTimer) {
        this.scheduleChatgptAutoProbe()
      }
    }
    const status = await this.getStatus().catch(() => undefined)
    if (status) {
      this.emit(status)
    }
  }

  /** Apply a validated runtime policy and refresh capabilities/heartbeat/status. */
  async applyRuntimePolicy(policy: DesktopRuntimePolicy): Promise<void> {
    const sanitized = sanitizeDesktopRuntimePolicy(policy, DEFAULT_DESKTOP_RUNTIME_POLICY)
    if (sanitized) {
      this.runtimePolicy = sanitized
      try { setActiveDesktopRuntimePolicy(sanitized) } catch {}
    }
    await this.reapplyRuntimePolicyEffects()
  }

  async handlePlatformMessage(raw: unknown): Promise<void> {
    let msg: Record<string, unknown>
    try { msg = JSON.parse(typeof raw === 'string' ? raw : raw instanceof Uint8Array ? new TextDecoder().decode(raw) : String(raw ?? '')) } catch { return }
    const type = str(msg.type)
    if (type === 'platform.welcome') {
      const data = rec(msg.data)
      this.applyProtocolConfigUpdate(msg.protocol_config ?? data.protocol_config)
      const blockedReason = str(msg.sharing_blocked_reason ?? data.sharing_blocked_reason)
      this.serverVersionBlocked = blockedReason === 'client_version_too_old'
      const runtimeRaw = msg.runtime_policy ?? data.runtime_policy
      const ingested = runtimeRaw !== undefined ? this.ingestRuntimePolicy(runtimeRaw) : null
      const interval = num(msg.heartbeat_interval_ms ?? data.heartbeat_interval_ms) || 15000
      this.stopHeartbeat()
      this.heartbeatSeq = 0
      this.sendHeartbeat(!this.draining)
      this.heartbeatTimer = setInterval(() => this.sendHeartbeat(!this.draining), interval)
      this.heartbeatTimer.unref?.()
      const quotaSyncSupported = (msg.quota_sync_supported ?? data.quota_sync_supported) === true
      this.serverQuotaSyncSupported = quotaSyncSupported
      this.serverMultimodalInputSupported = (msg.multimodal_input_supported ?? data.multimodal_input_supported) === true
      const welcomeMaxBytes = num(msg.max_payload_bytes ?? data.max_payload_bytes)
      this.serverMaxPayloadBytes = welcomeMaxBytes > 0 ? welcomeMaxBytes : undefined
      const chatgptControlsSupported = (msg.chatgpt_controls_supported ?? data.chatgpt_controls_supported) === true
      this.serverChatgptControlsSupported = chatgptControlsSupported
      if (this.serverQuotaSyncSupported) {
        this.startQuotaSyncLoop()
        void this.runBackgroundQuotaSync({ initial: true }).catch(() => {})
      } else {
        this.stopQuotaSyncLoop()
      }
      const remote = extractRemoteConfigCandidate(msg)
      if (remote && remote.version > (this.getSettings().configVersion ?? 0)) {
        await this.applyRemoteDesiredConfig(remote.version, remote.desired, { source: 'welcome' })
      }
      if (ingested) await this.reapplyRuntimePolicyEffects()
      return
    }
    if (type === 'platform.runtime_policy') {
      const data = rec(msg.data)
      this.applyProtocolConfigUpdate(msg.protocol_config ?? data.protocol_config)
      const blockedReason = str(msg.sharing_blocked_reason ?? data.sharing_blocked_reason)
      this.serverVersionBlocked = blockedReason === 'client_version_too_old'
      const runtimeRaw = msg.runtime_policy ?? data.runtime_policy
      this.ingestRuntimePolicy(runtimeRaw)
      await this.reapplyRuntimePolicyEffects()
      return
    }
    if (type === 'platform.config') {
      const remote = extractRemoteConfigCandidate(msg)
      if (remote) {
        await this.applyRemoteDesiredConfig(remote.version, remote.desired, { source: 'ws' })
      }
      return
    }
    if (type === 'platform.cancel') {
      const id = str(msg.request_id ?? msg.id ?? rec(msg.request).id ?? rec(msg.request).request_id)
      if (id) this.inFlight.get(id)?.abort()
      return
    }
    if (type === 'platform.refresh_quota') {
      const data = rec(msg.data)
      const requestId = str(msg.request_id ?? data.request_id)
      const providerId = str(msg.provider_id ?? data.provider_id)
      void this.handlePlatformRefreshQuota(requestId, providerId).catch(() => {})
      return
    }
    if (type === 'platform.chatgpt_control') {
      void this.handlePlatformChatgptControl(msg)
      return
    }
    if (type === 'platform.inventory_ack') {
      return
    }
    if (type === 'platform.request') {
      void this.handlePlatformRequest(msg)
    }
  }

  private startQuotaSyncLoop(): void {
    if (this.quotaSyncTimer) return
    const intervalMs = this.quotaSyncIntervalMs()
    this.quotaSyncTimer = setInterval(() => {
      void this.runBackgroundQuotaSync().catch(() => {})
    }, intervalMs)
    this.quotaSyncTimer.unref?.()
  }

  private async refreshQuotaProviders(providerIds: string[]): Promise<void> {
    const refresh = this.deps.refreshProviderQuota
    if (!refresh || providerIds.length === 0) return
    let timer: ReturnType<typeof setTimeout> | null = null
    try {
      await Promise.race([
        Promise.allSettled(providerIds.map((providerId) => Promise.resolve().then(() => refresh(providerId)))),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, this.quotaRefreshTimeoutMs())
          timer.unref?.()
        }),
      ])
    } finally {
      if (timer) { clearTimeout(timer); timer = null }
    }
  }

  async handlePlatformRefreshQuota(requestId?: string, requestedProviderId?: string): Promise<void> {
    if (!this.wsOpened || this.disposed || this.suspended) return
    const listed = await this.deps.listProviders().catch(() => [] as SharingProviderSource[])
    let targets = listed.filter((p) => p.signedIn === true && isEligibleProviderId(p.providerId))
    if (requestedProviderId && isEligibleProviderId(requestedProviderId)) {
      targets = targets.filter((p) => p.providerId === requestedProviderId)
    }
    const now = this.now()
    const cooldownMs = this.quotaRefreshCooldownMs()
    const inCooldown = this.lastRemoteQuotaRefreshAt !== null && now - this.lastRemoteQuotaRefreshAt < cooldownMs
    if (!inCooldown && this.deps.refreshProviderQuota) {
      this.lastRemoteQuotaRefreshAt = now
      const providerIds = [...new Set(targets.map((p) => p.providerId))]
      await this.refreshQuotaProviders(providerIds)
    }
    const settings = this.getSettings()
    const inventory = await this.buildReportedInventory(settings, settings.enabled === true)
    this.pushInventoryFrame(inventory, requestId)
  }

  private pushInventoryFrame(inventory: DesktopReportedInventory, requestId?: string): boolean {
    if (!this.wsOpened || (!this.serverQuotaSyncSupported && !this.serverChatgptControlsSupported)) return false
    const sent = this.sendJson({
      type: 'provider.inventory',
      ...(requestId ? { request_id: requestId } : {}),
      inventory,
    })
    if (!sent) return false
    this.lastInventoryPushAt = this.now()
    for (const provider of inventory.providers) {
      this.lastPushedQuotaSigs.set(provider.providerId, reportedQuotaSignature(provider.quota))
    }
    const chatgptProvider = inventory.providers.find((p) => p.providerId === 'chatgpt-api')
    this.lastPushedChatgptControlsSig = this.chatgptControlsSignature(chatgptProvider?.chatgptControls)
    return true
  }

  private async runBackgroundQuotaSync(opts?: { initial?: boolean }): Promise<void> {
    if (this.quotaSyncInFlight) return
    if (
      !this.wsOpened ||
      !this.serverQuotaSyncSupported ||
      this.draining ||
      this.disposed ||
      this.suspended ||
      !this.getSettings().enabled ||
      this.isVersionGateBlocked()
    ) return
    this.quotaSyncInFlight = true
    try {
      const intervalMs = this.quotaSyncIntervalMs()
      const freshMs = Math.max(1000, Math.floor(intervalMs / 2))
      const now = this.now()
      const listed = await this.deps.listProviders().catch(() => [] as SharingProviderSource[])
      const policy = this.getRuntimePolicy()
      const targets = listed.filter(
        (p) => p.signedIn === true && isEligibleProviderId(p.providerId) && !this.isProviderPolicyDisabled(p.providerId, policy),
      )
      const staleProviderIds: string[] = []
      for (const provider of targets) {
        const snap = this.deps.getQuotaSnapshot?.(provider.providerId)
        const readMs = snap?.readAt ? Date.parse(snap.readAt) : NaN
        const fresh =
          Boolean(snap) &&
          snap?.stale !== true &&
          Number.isFinite(readMs) &&
          now - readMs < freshMs
        if (!fresh) staleProviderIds.push(provider.providerId)
      }
      if (staleProviderIds.length > 0) {
        await this.refreshQuotaProviders([...new Set(staleProviderIds)])
      }
      if (
        !this.wsOpened ||
        !this.serverQuotaSyncSupported ||
        this.draining ||
        this.disposed ||
        this.suspended ||
        !this.getSettings().enabled ||
        this.isVersionGateBlocked()
      ) return
      const settings = this.getSettings()
      const inventory = await this.buildReportedInventory(settings, settings.enabled === true)
      const nowAfter = this.now()
      const sigChanged = inventory.providers.some((p) =>
        this.lastPushedQuotaSigs.get(p.providerId) !== reportedQuotaSignature(p.quota) ||
        (p.providerId === 'chatgpt-api' &&
          this.serverChatgptControlsSupported &&
          this.chatgptControlsSignature(p.chatgptControls) !== this.lastPushedChatgptControlsSig),
      )
      const initialUnpushed = opts?.initial === true && inventory.providers.some(
        (p) => p.quota !== undefined && !this.lastPushedQuotaSigs.has(p.providerId),
      )
      const intervalElapsed = nowAfter - this.lastInventoryPushAt >= intervalMs
      if (sigChanged || initialUnpushed || intervalElapsed) {
        this.pushInventoryFrame(inventory)
      }
    } finally {
      this.quotaSyncInFlight = false
    }
  }

  private maybeScheduleQuotaInventoryPush(snap: QuotaSnapshot): void {
    if (!this.wsOpened || !this.serverQuotaSyncSupported || this.disposed || this.suspended) return
    const sig = reportedQuotaSignature(buildReportedQuota(snap))
    const quotaChanged = this.lastPushedQuotaSigs.get(snap.providerId) !== sig
    const controlsChanged = this.chatgptActiveQuotaCountChanged(snap)
    if (!quotaChanged && !controlsChanged) return
    if (this.quotaPushTimer) return
    const now = this.now()
    const delay = Math.max(
      this.quotaPushDebounceMs(),
      this.quotaPushMinIntervalMs() - (now - this.lastInventoryPushAt),
    )
    this.quotaPushTimer = setTimeout(() => {
      this.quotaPushTimer = null
      if (!this.wsOpened || !this.serverQuotaSyncSupported || this.disposed || this.suspended) return
      const settings = this.getSettings()
      void this.buildReportedInventory(settings, settings.enabled === true)
        .then((inventory) => { this.pushInventoryFrame(inventory) })
        .catch(() => {})
    }, Math.max(0, delay))
    this.quotaPushTimer.unref?.()
  }

  private pickMapping(vendor: RelayVendor, modelId: string, settings: SharingSettings, now: number): { mapping?: SharableModelMapping; busy: boolean; message?: string; reason?: string; adapterId?: string } {
    const paused = settings.pausedProviders ?? {}
    const policy = this.getRuntimePolicy()
    const chatgptDowngraded = this.isChatgptDowngradeBlocking(settings, policy)
    const candidates = this.mappings.filter((m) =>
      modelsCanonicallyEqual(m.catalogModelId, modelId) &&
      !this.isProviderPolicyDisabled(m.adapterId, policy) &&
      !this.isModelPolicyDisabled(m.catalogModelId, policy) &&
      !this.isModelExcluded(settings, m.adapterId, m.catalogModelId) &&
      paused[m.adapterId] !== true &&
      !(m.adapterId === 'chatgpt-api' && chatgptDowngraded),
    )
    if (!candidates.length) return { busy: false }
    // Prefer direct HTTP API adapters over the local ACP subprocess adapter
    // (`google-antigravity-acp`). The ACP adapter is used for Antigravity-exclusive
    // models and as overflow capacity once direct HTTP adapters are busy, paused,
    // downgraded, or in quota cooldown.
    const transportTier = (m: SharableModelMapping): number =>
      policy.sharing.adapterPriority[m.adapterId] ?? 0
    const rank = (m: SharableModelMapping): number => {
      if (vendor === 'openai') return m.nativeApi === 'openai-completions' ? 0 : m.nativeApi === 'openai-responses' ? 1 : 2
      return m.nativeApi === 'anthropic-messages' ? 0 : m.nativeApi === 'openai-completions' ? 1 : 2
    }
    const sorted = [...candidates].sort((a, b) => (transportTier(a) - transportTier(b)) || (rank(a) - rank(b)))
    let busyMessage: string | undefined
    let busyReason: string | undefined
    let busyAdapterId: string | undefined
    for (const candidate of sorted) {
      const adapterId = candidate.adapterId
      const inStandby = this.isProviderInQuotaStandby(adapterId, settings)
      const quotaSnap = this.deps.getQuotaSnapshot?.(adapterId)
      if (quotaSnap) this.evaluateQuotaBackoff(adapterId, quotaSnap)
      if (inStandby || this.isMappingInQuotaCooldown(candidate, now)) {
        if (!busyMessage) {
          busyMessage = 'provider temporarily cooling down'
          const cooldown = this.activeCooldown(adapterId, now)
          const standbyEntry = this.getProviderAutoPauseMap(settings)[adapterId]
          busyReason =
            inStandby && standbyEntry?.reason === 'quota_unavailable'
              ? 'quota_unavailable'
              : cooldown && cooldown.reason === 'rate_limited'
                ? 'provider_cooldown'
                : 'quota_exhausted'
          busyAdapterId = adapterId
        }
        continue
      }
      const limits = this.limitsFromSettings(settings, adapterId)
      const localInFlight = Math.max(0, this.deps.getLocalInFlightCount?.(adapterId) ?? 0)
      const sharingInFlight = this.inFlightByProvider.get(adapterId) ?? 0
      if (localInFlight + sharingInFlight >= limits.maxConcurrency) {
        busyMessage = 'provider concurrency limit reached'
        busyReason = localInFlight > 0 ? 'local_busy' : 'provider_concurrency'
        busyAdapterId = adapterId
        continue
      }
      const recent = (this.rpmTimestampsByProvider.get(adapterId) ?? []).filter((t) => t > now - 60_000)
      this.rpmTimestampsByProvider.set(adapterId, recent)
      if (recent.length >= limits.maxRpm) {
        busyMessage = 'provider rpm limit reached'
        busyReason = 'provider_rpm'
        busyAdapterId = adapterId
        continue
      }
      return { mapping: candidate, busy: false }
    }
    return { busy: true, message: busyMessage ?? 'provider busy', reason: busyReason ?? 'provider_busy', adapterId: busyAdapterId }
  }

  private async acquireMappingForRequest(
    vendor: RelayVendor,
    modelId: string,
    settings: SharingSettings,
    now: number,
    requiredModalities?: ReadonlySet<RelayRequestInputModality>,
  ): Promise<{
    mapping?: SharableModelMapping
    busy: boolean
    message?: string
    reason?: string
    adapterId?: string
    release?: () => void
    unsupportedModality?: boolean
  }> {
    const paused = settings.pausedProviders ?? {}
    const policy = this.getRuntimePolicy()
    const chatgptDowngraded = this.isChatgptDowngradeBlocking(settings, policy)
    let candidates = this.mappings.filter((m) =>
      modelsCanonicallyEqual(m.catalogModelId, modelId) &&
      !this.isProviderPolicyDisabled(m.adapterId, policy) &&
      !this.isModelPolicyDisabled(m.catalogModelId, policy) &&
      !this.isModelExcluded(settings, m.adapterId, m.catalogModelId) &&
      paused[m.adapterId] !== true &&
      !(m.adapterId === 'chatgpt-api' && chatgptDowngraded),
    )
    if (!candidates.length) return { busy: false }
    const richModalities = REQUIRED_RICH_INPUT_MODALITIES.filter((modality) => requiredModalities?.has(modality) === true)
    if (richModalities.length > 0) {
      const needsAudio = requiredModalities?.has('audio') === true
      candidates = candidates.filter((m) => {
        const supported = Array.isArray(m.inputModalities) ? m.inputModalities : []
        if (!richModalities.every((modality) => supported.includes(modality))) return false
        // Phase 1 `/v1/messages` does not accept audio blocks.
        if (needsAudio && m.nativeApi === 'anthropic-messages') return false
        return true
      })
      if (!candidates.length) return { busy: false, unsupportedModality: true }
    }
    const transportTier = (m: SharableModelMapping): number =>
      policy.sharing.adapterPriority[m.adapterId] ?? 0
    const rank = (m: SharableModelMapping): number => {
      if (vendor === 'openai') return m.nativeApi === 'openai-completions' ? 0 : m.nativeApi === 'openai-responses' ? 1 : 2
      return m.nativeApi === 'anthropic-messages' ? 0 : m.nativeApi === 'openai-completions' ? 1 : 2
    }
    const sorted = [...candidates].sort((a, b) => (transportTier(a) - transportTier(b)) || (rank(a) - rank(b)))
    let busyMessage: string | undefined
    let busyReason: string | undefined
    let busyAdapterId: string | undefined
    for (const candidate of sorted) {
      const adapterId = candidate.adapterId
      const inStandby = this.isProviderInQuotaStandby(adapterId, settings)
      const quotaSnap = this.deps.getQuotaSnapshot?.(adapterId)
      if (quotaSnap) this.evaluateQuotaBackoff(adapterId, quotaSnap)
      if (inStandby || this.isMappingInQuotaCooldown(candidate, now)) {
        if (!busyMessage) {
          busyMessage = 'provider temporarily cooling down'
          const cooldown = this.activeCooldown(adapterId, now)
          const standbyEntry = this.getProviderAutoPauseMap(settings)[adapterId]
          busyReason =
            inStandby && standbyEntry?.reason === 'quota_unavailable'
              ? 'quota_unavailable'
              : cooldown && cooldown.reason === 'rate_limited'
                ? 'provider_cooldown'
                : 'quota_exhausted'
          busyAdapterId = adapterId
        }
        continue
      }
      const limits = this.limitsFromSettings(settings, adapterId)
      const recent = (this.rpmTimestampsByProvider.get(adapterId) ?? []).filter((t) => t > now - 60_000)
      this.rpmTimestampsByProvider.set(adapterId, recent)
      if (recent.length >= limits.maxRpm) {
        busyMessage = 'provider rpm limit reached'
        busyReason = 'provider_rpm'
        busyAdapterId = adapterId
        continue
      }
      const externalLocalInFlight = this.hasExternalConcurrencyCoordinator
        ? 0
        : Math.max(0, this.deps.getLocalInFlightCount?.(adapterId) ?? 0)
      const acquired = await this.concurrencyCoordinator.tryAcquireSharing(adapterId, {
        limit: limits.maxConcurrency,
        ...(externalLocalInFlight > 0 ? { externalLocalInFlight } : {}),
      })
      if (!acquired.ok) {
        busyMessage = 'provider concurrency limit reached'
        busyReason = acquired.reason
        busyAdapterId = adapterId
        continue
      }
      return { mapping: candidate, busy: false, release: acquired.release }
    }
    return { busy: true, message: busyMessage ?? 'provider busy', reason: busyReason ?? 'provider_busy', adapterId: busyAdapterId }
  }

  private parseRetryAfterSeconds(raw: string | null, now: number): number | undefined {
    if (!raw) return undefined
    const s = raw.trim()
    if (!s) return undefined
    const n = Number(s)
    if (Number.isFinite(n)) return n
    const dateMs = Date.parse(s)
    if (Number.isFinite(dateMs)) return Math.max(0, (dateMs - now) / 1000)
    return undefined
  }

  /**
   * Enter background quota standby (issue #109): the provider switch stays ON
   * (`paused: false`) while models/routing are skipped until recovery.
   */
  private async enterQuotaCooldownStandby(
    providerId: string,
    opts?: { reason?: 'quota_exhausted' | 'quota_unavailable'; autoResumeAt?: string },
  ): Promise<void> {
    const current = this.getSettings()
    const now = this.now()
    const reason = opts?.reason ?? 'quota_exhausted'
    const providerAutoPause = this.getProviderAutoPauseMap(current)
    let record: ProviderAutoPauseRecord
    if (reason === 'quota_unavailable') {
      record = {
        reason: 'quota_unavailable',
        pausedAt: new Date(now).toISOString(),
        autoResumeEligible: true,
        nextCheckAt: new Date(now + this.quotaUnavailableRetryMs()).toISOString(),
      }
    } else {
      const validAutoResumeAt = this.normalizeAutoResumeAt(opts?.autoResumeAt, now)
      record = {
        reason: 'quota_exhausted',
        pausedAt: new Date(now).toISOString(),
        autoResumeEligible: true,
        ...(validAutoResumeAt
          ? { autoResumeAt: validAutoResumeAt }
          : { nextCheckAt: new Date(now + this.noResetQuotaRetryMs()).toISOString() }),
      }
    }
    providerAutoPause[providerId] = record
    const pausedProviders = { ...(current.pausedProviders ?? {}) }
    if (pausedProviders[providerId] !== true) pausedProviders[providerId] = false
    this.autoPauseReasons.set(providerId, reason)
    this.setSettings({ pausedProviders, providerAutoPause })
    this.emitLifecycleEvent('provider_cooldown', 'warn', reason, { adapter_id: providerId })
    try {
      await this.sync({ enabled: current.enabled })
    } catch (err) {
      this.lastError = sanitizeOAuthError(err instanceof Error ? err.message : String(err))
    }
    if (this.autoResumeSchedulerActive && !this.disposed && !this.suspended) this.scheduleNextAutoResume()
    const status = await this.getStatus().catch(() => undefined)
    if (status) this.emit(status)
  }

  /** Hard terminal auto-pause: only non-recoverable reasons turn the switch OFF. */
  private async autoPauseProvider(
    providerId: string,
    reason: SharingAutoPauseReason,
    opts?: { autoResumeEligible?: boolean; autoResumeAt?: string },
  ): Promise<void> {
    if (!isHardSharingPauseReason(reason)) {
      await this.enterQuotaCooldownStandby(providerId, {
        reason: reason === 'quota_unavailable' ? 'quota_unavailable' : 'quota_exhausted',
        autoResumeAt: opts?.autoResumeAt,
      })
      return
    }
    const current = this.getSettings()
    const now = this.now()
    this.autoPauseReasons.set(providerId, reason)
    const record: ProviderAutoPauseRecord = {
      reason,
      pausedAt: new Date(now).toISOString(),
      autoResumeEligible: false,
    }
    const providerAutoPause = this.getProviderAutoPauseMap(current)
    providerAutoPause[providerId] = record
    const pausedProviders = { ...(current.pausedProviders ?? {}), [providerId]: true }
    this.providerCooldowns.delete(providerId)
    this.providerPoolCooldowns.delete(providerId)
    this.setSettings({ pausedProviders, providerAutoPause })
    this.emitLifecycleEvent('provider_auto_paused', 'warn', reason, { adapter_id: providerId })
    try {
      await this.sync({ enabled: current.enabled })
    } catch (err) {
      this.lastError = sanitizeOAuthError(err instanceof Error ? err.message : String(err))
    }
    if (this.autoResumeSchedulerActive && !this.disposed && !this.suspended) this.scheduleNextAutoResume()
    const status = await this.getStatus().catch(() => undefined)
    if (status) this.emit(status)
  }

  private async inspectProviderResponse(providerId: string, res: Response): Promise<void> {
    let snapshot: QuotaSnapshot | null | undefined = null
    if (this.deps.onPassiveResponse) {
      try { snapshot = await this.deps.onPassiveResponse(providerId, res) } catch { snapshot = null }
    }
    if (!snapshot && this.deps.getQuotaSnapshot) {
      try { snapshot = this.deps.getQuotaSnapshot(providerId) ?? null } catch { snapshot = null }
    }
    if (snapshot) this.evaluateQuotaBackoff(providerId, snapshot)
  }

  private async snapshotForRejection(providerId: string): Promise<QuotaSnapshot | undefined> {
    if (this.deps.refreshProviderQuota) {
      try {
        const snap = await this.deps.refreshProviderQuota(providerId)
        if (snap !== undefined) return snap
      } catch { /* fall back to cached/passive snapshot */ }
    }
    try {
      return this.deps.getQuotaSnapshot?.(providerId)
    } catch {
      return undefined
    }
  }

  private async checkProviderQuotaForEnable(providerId: string): Promise<SharingQuotaAvailability> {
    const hasRefresh = typeof this.deps.refreshProviderQuota === 'function'
    const hasSnapshot = typeof this.deps.getQuotaSnapshot === 'function'
    if (!hasRefresh && !hasSnapshot) return { available: true }
    let snap: QuotaSnapshot | null | undefined
    if (hasRefresh) {
      try {
        snap = await this.deps.refreshProviderQuota!(providerId)
      } catch {
        snap = undefined
      }
    } else {
      try {
        snap = this.deps.getQuotaSnapshot!(providerId)
      } catch {
        snap = undefined
      }
    }
    const avail = evaluateSharingQuotaAvailability(providerId, snap, this.now(), this.quotaExhaustedThresholdPct())
    if (snap) this.evaluateQuotaBackoff(providerId, snap)
    return avail
  }

  handleUpstreamRejection(
    providerId: string,
    info: { status: number; bodyText: string; res?: Response; refreshedFailed?: boolean },
  ): Promise<void> {
    const existing = this.rejectionFlows.get(providerId)
    if (existing) return existing
    const run = this.processUpstreamRejection(providerId, info).finally(() => {
      if (this.rejectionFlows.get(providerId) === run) this.rejectionFlows.delete(providerId)
    })
    this.rejectionFlows.set(providerId, run)
    return run
  }

  private async processUpstreamRejection(
    providerId: string,
    info: { status: number; bodyText: string; res?: Response; refreshedFailed?: boolean },
  ): Promise<void> {
    const status = info.status
    const bodyClass = classifyUpstreamRejectionBody(status, info.bodyText ?? '')
    if (bodyClass === 'account_banned') {
      await this.autoPauseProvider(providerId, 'account_banned', { autoResumeEligible: false })
      return
    }
    if (status === 402 || bodyClass === 'insufficient_balance') {
      await this.autoPauseProvider(providerId, 'insufficient_balance', { autoResumeEligible: false })
      return
    }
    if (status === 401) {
      await this.autoPauseProvider(providerId, 'plan_expired', { autoResumeEligible: false })
      return
    }
    if (status === 403) {
      if (bodyClass === 'quota_exhausted') {
        const snap = await this.snapshotForRejection(providerId)
        if (snap) this.evaluateQuotaBackoff(providerId, snap)
        const avail = evaluateSharingQuotaAvailability(providerId, snap, this.now(), this.quotaExhaustedThresholdPct())
        await this.enterQuotaCooldownStandby(providerId, {
          autoResumeAt: !avail.available && avail.reason === 'quota_exhausted' ? avail.autoResumeAt : undefined,
        })
      } else {
        await this.autoPauseProvider(providerId, 'plan_expired', { autoResumeEligible: false })
      }
      return
    }
    if (status === 400) {
      if (!bodyClass) return
      if (bodyClass === 'quota_exhausted') {
        const snap = await this.snapshotForRejection(providerId)
        if (snap) this.evaluateQuotaBackoff(providerId, snap)
        const avail = evaluateSharingQuotaAvailability(providerId, snap, this.now(), this.quotaExhaustedThresholdPct())
        if (!avail.available) {
          if (avail.reason === 'quota_exhausted' || avail.reason === 'quota_unavailable') {
            await this.enterQuotaCooldownStandby(providerId, {
              autoResumeAt: avail.reason === 'quota_exhausted' ? avail.autoResumeAt : undefined,
            })
          } else {
            await this.autoPauseProvider(providerId, avail.reason, { autoResumeEligible: false })
          }
          return
        }
        if (!this.isActiveHealthyMultiPoolSnapshot(snap)) {
          await this.enterQuotaCooldownStandby(providerId)
          return
        }
        try {
          await this.sync({ enabled: this.getSettings().enabled === true })
        } catch (err) {
          this.lastError = sanitizeOAuthError(err instanceof Error ? err.message : String(err))
        }
        return
      }
      if (bodyClass === 'plan_expired') {
        await this.autoPauseProvider(providerId, 'plan_expired', { autoResumeEligible: false })
        return
      }
      return
    }
    if (status === 429) {
      const now = this.now()
      const snap = await this.snapshotForRejection(providerId)
      if (snap) this.evaluateQuotaBackoff(providerId, snap)
      const avail = evaluateSharingQuotaAvailability(providerId, snap, now, this.quotaExhaustedThresholdPct())
      if (!avail.available && avail.reason !== 'quota_unavailable') {
        if (avail.reason === 'quota_exhausted') {
          await this.enterQuotaCooldownStandby(providerId, { autoResumeAt: avail.autoResumeAt })
        } else {
          await this.autoPauseProvider(providerId, avail.reason, { autoResumeEligible: false })
        }
        return
      }
      const hasPoolScoped = !!snap && Array.isArray(snap.windows) && snap.windows.some((w) =>
        w && w.aside !== true && (
          (typeof w.pool === 'string' && w.pool.trim() !== '') ||
          (Array.isArray(w.models) && w.models.some((m) => typeof m === 'string' && m.trim() !== ''))
        ),
      )
      const activePools = this.activePoolCooldowns(providerId, now)
      if (bodyClass === 'quota_exhausted') {
        // A healthy multi-pool snapshot with an exhausted pool is shielded
        // pool-scoped; otherwise an explicit quota rejection enters standby.
        if (avail.available && hasPoolScoped && activePools.length > 0) {
          try {
            await this.sync({ enabled: this.getSettings().enabled === true })
          } catch (err) {
            this.lastError = sanitizeOAuthError(err instanceof Error ? err.message : String(err))
          }
          return
        }
        let autoResumeAt: string | undefined = undefined
        if (!avail.available && avail.reason === 'quota_exhausted') {
          autoResumeAt = avail.autoResumeAt
        } else {
          const passive = (() => {
            try { return this.deps.getQuotaSnapshot?.(providerId) } catch { return undefined }
          })()
          if (passive) {
            const passiveAvail = evaluateSharingQuotaAvailability(providerId, passive, now, this.quotaExhaustedThresholdPct())
            if (!passiveAvail.available && passiveAvail.reason === 'quota_exhausted' && passiveAvail.autoResumeEligible && passiveAvail.autoResumeAt) {
              autoResumeAt = passiveAvail.autoResumeAt
            }
          }
          if (!autoResumeAt) {
            const retryAfter = this.parseRetryAfterSeconds(info.res?.headers?.get('retry-after') ?? null, now)
            if (retryAfter !== undefined && retryAfter > 0) {
              const resetMs = now + retryAfter * 1000
              if (resetMs > now && resetMs - now <= MAX_AUTO_RESUME_HORIZON_MS) {
                autoResumeAt = new Date(resetMs).toISOString()
              }
            }
          }
        }
        await this.enterQuotaCooldownStandby(providerId, { autoResumeAt })
        return
      }
      // Keep the provider ON. A multi-pool snapshot with an exhausted pool is
      // shielded pool-scoped (and re-synced); otherwise apply a short in-memory
      // rate_limited cooldown and let the recovery timer restore it.
      if (hasPoolScoped && activePools.length > 0) {
        try {
          await this.sync({ enabled: this.getSettings().enabled === true })
        } catch (err) {
          this.lastError = sanitizeOAuthError(err instanceof Error ? err.message : String(err))
        }
        return
      }
      const retryAfter = this.parseRetryAfterSeconds(info.res?.headers?.get('retry-after') ?? null, now)
      const sharingPolicy = this.getRuntimePolicy().sharing
      const defaultCooldownSec = Math.max(1, Math.trunc(sharingPolicy.defaultRateLimitCooldownSec))
      const maxCooldownSec = Math.max(defaultCooldownSec, Math.trunc(sharingPolicy.maxRateLimitCooldownSec))
      const cooldownSec = Math.min(maxCooldownSec, Math.max(1, retryAfter ?? defaultCooldownSec))
      this.providerCooldowns.set(providerId, { until: now + cooldownSec * 1000, reason: 'rate_limited' })
      this.emitLifecycleEvent('provider_cooldown', 'warn', 'rate_limited', { adapter_id: providerId, cooldown_sec: cooldownSec })
      try {
        await this.sync({ enabled: this.getSettings().enabled === true })
      } catch (err) {
        this.lastError = sanitizeOAuthError(err instanceof Error ? err.message : String(err))
      }
      if (this.autoResumeSchedulerActive && !this.disposed && !this.suspended) this.scheduleNextAutoResume()
      const status = await this.getStatus().catch(() => undefined)
      if (status) this.emit(status)
      return
    }
  }

  startAutoResumeScheduler(): void {
    if (this.disposed) return
    this.autoResumeSchedulerActive = true
    this.scheduleNextAutoResume()
  }

  stopAutoResumeScheduler(): void {
    this.autoResumeSchedulerActive = false
    if (this.autoResumeTimer) {
      clearTimeout(this.autoResumeTimer)
      this.autoResumeTimer = null
    }
  }

  scheduleNextAutoResume(): void {
    if (this.autoResumeTimer) {
      clearTimeout(this.autoResumeTimer)
      this.autoResumeTimer = null
    }
    if (!this.autoResumeSchedulerActive || this.disposed || this.suspended) return
    const settings = this.getSettings()
    if (settings.enabled !== true) return
    const pausedMap = settings.pausedProviders ?? {}
    const map = this.getProviderAutoPauseMap(settings)
    const now = this.now()
    let earliest: number | undefined
    const consider = (dueMs: number): void => {
      if (!Number.isFinite(dueMs)) return
      if (earliest === undefined || dueMs < earliest) earliest = dueMs
    }
    for (const [providerId, entry] of Object.entries(map)) {
      if (!entry || pausedMap[providerId] === true) continue
      if (!isStandbySharingPauseReason(entry.reason)) continue
      if (typeof entry.autoResumeAt === 'string' && entry.autoResumeAt.trim() !== '') {
        consider(Date.parse(entry.autoResumeAt))
      }
      if (typeof entry.nextCheckAt === 'string' && entry.nextCheckAt.trim() !== '') {
        consider(Date.parse(entry.nextCheckAt))
      }
    }
    for (const [providerId, cooldown] of this.providerCooldowns.entries()) {
      if (pausedMap[providerId] === true || !cooldown) continue
      if (!Number.isFinite(cooldown.until) || cooldown.until <= now) continue
      consider(cooldown.until)
    }
    if (earliest === undefined) return
    const delay = Math.min(Math.max(0, earliest - now), 2_147_000_000)
    this.autoResumeTimer = setTimeout(() => {
      this.autoResumeTimer = null
      void this.runDueAutoResumes().catch(() => {})
    }, delay)
    this.autoResumeTimer.unref?.()
  }

  private isActiveHealthyMultiPoolSnapshot(snap: QuotaSnapshot | null | undefined): boolean {
    if (!snap || snap.stale === true || snap.status !== 'ok') return false
    const poolScoped = (snap.windows ?? []).filter((w): w is QuotaWindow =>
      !!w && w.aside !== true && (
        (typeof w.pool === 'string' && w.pool.trim() !== '') ||
        (Array.isArray(w.models) && w.models.some((m) => typeof m === 'string' && m.trim() !== ''))
      ),
    )
    if (poolScoped.length === 0) return false
    const groups = new Map<string, boolean>()
    for (const w of poolScoped) {
      const pool = typeof w.pool === 'string' && w.pool.trim() !== '' ? `pool:${w.pool.trim().toLowerCase()}` : undefined
      const models = Array.isArray(w.models)
        ? w.models.filter((m): m is string => typeof m === 'string' && m.trim() !== '').map((m) => canonicalModelKey(m)).sort()
        : []
      const key = pool ?? `models:${models.join(',')}`
      const usedRaw = typeof w.used === 'number' ? w.used : Number(w.used)
      const limitRaw = typeof w.limit === 'number' ? w.limit : Number(w.limit)
      const usedPct = Number.isFinite(usedRaw)
        ? (Number.isFinite(limitRaw) && limitRaw > 0 && limitRaw !== 100 ? (usedRaw / limitRaw) * 100 : usedRaw)
        : NaN
      const thresholdPct = this.quotaExhaustedThresholdPct()
      const exhausted = w.status === 'unlimited' ? false : ((Number.isFinite(usedPct) && usedPct >= thresholdPct) || w.status === 'rejected')
      groups.set(key, (groups.get(key) ?? false) || exhausted)
    }
    return [...groups.values()].some((exhausted) => !exhausted)
  }

  private async resumeProviderFromAutoPause(providerId: string, opts?: { reason?: string }): Promise<boolean> {
    if (this.resumingProviders.has(providerId)) return false
    const current = this.getSettings()
    if (current.enabled !== true) return false
    const pausedProviders = { ...(current.pausedProviders ?? {}) }
    if (pausedProviders[providerId] !== true) return false
    const providerAutoPause = this.getProviderAutoPauseMap(current)
    const entry = providerAutoPause[providerId]
    if (!entry || !isStandbySharingPauseReason(entry.reason)) return false
    this.resumingProviders.add(providerId)
    try {
      delete providerAutoPause[providerId]
      pausedProviders[providerId] = false
      this.autoPauseReasons.delete(providerId)
      this.providerCooldowns.delete(providerId)
      this.providerPoolCooldowns.delete(providerId)
      this.setSettings({ pausedProviders, providerAutoPause })
      if (!this.cached) {
        await this.fetchServerStatus(true).catch(() => {})
      }
      await this.rebuildMappings().catch(() => {})
      try {
        await this.sync({ enabled: true })
      } catch (err) {
        this.lastError = sanitizeOAuthError(err instanceof Error ? err.message : String(err))
      }
      this.emitLifecycleEvent('provider_resumed', 'info', opts?.reason ?? 'auto_resume', { adapter_id: providerId })
      const status = await this.getStatus().catch(() => undefined)
      if (status) this.emit(status)
      return true
    } finally {
      this.resumingProviders.delete(providerId)
    }
  }

  async runDueAutoResumes(): Promise<void> {
    const now = this.now()
    const initial = this.getSettings()
    if (initial.enabled !== true) {
      this.scheduleNextAutoResume()
      return
    }
    let statusChanged = false

    // Expired in-memory cooldowns (rate_limited / quota_threshold) on unpaused
    // providers recover immediately without any persisted entry.
    let prunedCooldown = false
    const initialPaused = initial.pausedProviders ?? {}
    for (const [providerId, cooldown] of [...this.providerCooldowns.entries()]) {
      if (initialPaused[providerId] === true) continue
      if (!cooldown || !Number.isFinite(cooldown.until) || cooldown.until <= now) {
        this.providerCooldowns.delete(providerId)
        prunedCooldown = true
      }
    }
    if (prunedCooldown) {
      await this.ensureCachedServerStatus()
      await this.rebuildMappings().catch(() => {})
      try {
        await this.sync({ enabled: true })
      } catch (err) {
        this.lastError = sanitizeOAuthError(err instanceof Error ? err.message : String(err))
      }
      statusChanged = true
    }

    const dueSettings = this.getSettings()
    if (dueSettings.enabled !== true) {
      this.scheduleNextAutoResume()
      return
    }
    const duePaused = dueSettings.pausedProviders ?? {}
    const dueMap = this.getProviderAutoPauseMap(dueSettings)
    const dueIds = Object.entries(dueMap)
      .filter(([providerId, entry]) => {
        if (!entry || duePaused[providerId] === true) return false
        if (!isStandbySharingPauseReason(entry.reason)) return false
        const dueMs = this.autoResumeEntryDueMs(entry)
        return dueMs !== undefined && dueMs <= now
      })
      .map(([providerId]) => providerId)
    if (dueIds.length === 0) {
      if (statusChanged) {
        const status = await this.getStatus().catch(() => undefined)
        if (status) this.emit(status)
      }
      this.scheduleNextAutoResume()
      return
    }
    const providers = await this.deps.listProviders().catch(() => [] as SharingProviderSource[])
    const signedIn = new Set(providers.filter((p) => this.isLiveSignedInSource(p)).map((p) => p.providerId))
    for (const providerId of dueIds) {
      const settings = this.getSettings()
      if (settings.enabled !== true) break
      const pausedMap = settings.pausedProviders ?? {}
      if (pausedMap[providerId] === true) continue
      const map = this.getProviderAutoPauseMap(settings)
      const entry = map[providerId]
      if (!entry || !isStandbySharingPauseReason(entry.reason)) continue
      const dueMs = this.autoResumeEntryDueMs(entry)
      if (dueMs === undefined || dueMs > now) continue
      if (!signedIn.has(providerId)) {
        delete map[providerId]
        this.autoPauseReasons.delete(providerId)
        this.providerCooldowns.delete(providerId)
        this.providerPoolCooldowns.delete(providerId)
        this.setSettings({ providerAutoPause: map })
        statusChanged = true
        continue
      }
      let snap: QuotaSnapshot | null | undefined
      let refreshThrew = false
      if (this.deps.refreshProviderQuota) {
        try {
          snap = await this.deps.refreshProviderQuota(providerId)
        } catch {
          refreshThrew = true
        }
      } else {
        try { snap = this.deps.getQuotaSnapshot?.(providerId) } catch { snap = undefined }
      }
      const latest = this.getSettings()
      if (latest.enabled !== true) break
      const latestMap = this.getProviderAutoPauseMap(latest)
      const latestEntry = latestMap[providerId]
      if (!latestEntry || !isStandbySharingPauseReason(latestEntry.reason) || (latest.pausedProviders ?? {})[providerId] === true) continue
      if (refreshThrew) {
        const retryMs = this.quotaUnavailableRetryMs()
        const validAutoResumeAt =
          latestEntry.reason === 'quota_exhausted' ? this.normalizeAutoResumeAt(latestEntry.autoResumeAt, now) : undefined
        const nextRecord: ProviderAutoPauseRecord = {
          ...latestEntry,
          reason: latestEntry.reason,
          autoResumeEligible: true,
          nextCheckAt: new Date(now + retryMs).toISOString(),
          ...(validAutoResumeAt ? { autoResumeAt: validAutoResumeAt } : {}),
        }
        if (!validAutoResumeAt) delete nextRecord.autoResumeAt
        latestMap[providerId] = nextRecord
        this.setSettings({ providerAutoPause: latestMap })
        statusChanged = true
        continue
      }
      const avail = evaluateSharingQuotaAvailability(providerId, snap, now, this.quotaExhaustedThresholdPct())
      if (avail.available) {
        const resumeReason = latestEntry.reason === 'quota_unavailable' ? 'quota_recovered' : 'quota_reset'
        delete latestMap[providerId]
        this.autoPauseReasons.delete(providerId)
        this.providerCooldowns.delete(providerId)
        this.providerPoolCooldowns.delete(providerId)
        const pausedProviders = { ...(latest.pausedProviders ?? {}) }
        if (pausedProviders[providerId] !== true) pausedProviders[providerId] = false
        this.setSettings({ pausedProviders, providerAutoPause: latestMap })
        if (!this.cached) {
          await this.fetchServerStatus(true).catch(() => {})
        }
        await this.rebuildMappings().catch(() => {})
        try {
          await this.sync({ enabled: true })
        } catch (err) {
          this.lastError = sanitizeOAuthError(err instanceof Error ? err.message : String(err))
        }
        this.emitLifecycleEvent('provider_resumed', 'info', resumeReason, { adapter_id: providerId })
        statusChanged = true
        continue
      }
      if (avail.reason === 'quota_exhausted') {
        const validAutoResumeAt =
          avail.autoResumeEligible === true ? this.normalizeAutoResumeAt(avail.autoResumeAt, now) : undefined
        const nextRecord: ProviderAutoPauseRecord = {
          ...latestEntry,
          reason: 'quota_exhausted',
          autoResumeEligible: true,
          ...(validAutoResumeAt
            ? { autoResumeAt: validAutoResumeAt }
            : { nextCheckAt: new Date(now + this.noResetQuotaRetryMs()).toISOString() }),
        }
        if (validAutoResumeAt) delete nextRecord.nextCheckAt
        else delete nextRecord.autoResumeAt
        latestMap[providerId] = nextRecord
        this.autoPauseReasons.set(providerId, 'quota_exhausted')
        this.setSettings({ providerAutoPause: latestMap })
        statusChanged = true
        continue
      }
      if (avail.reason === 'quota_unavailable') {
        const validAutoResumeAt =
          latestEntry.reason === 'quota_exhausted' ? this.normalizeAutoResumeAt(latestEntry.autoResumeAt, now) : undefined
        const nextRecord: ProviderAutoPauseRecord = {
          ...latestEntry,
          reason: latestEntry.reason,
          autoResumeEligible: true,
          nextCheckAt: new Date(now + this.quotaUnavailableRetryMs()).toISOString(),
          ...(validAutoResumeAt ? { autoResumeAt: validAutoResumeAt } : {}),
        }
        if (!validAutoResumeAt) delete nextRecord.autoResumeAt
        latestMap[providerId] = nextRecord
        this.autoPauseReasons.set(providerId, nextRecord.reason)
        this.setSettings({ providerAutoPause: latestMap })
        statusChanged = true
        continue
      }
      if (isHardSharingPauseReason(avail.reason)) {
        await this.autoPauseProvider(providerId, avail.reason, { autoResumeEligible: false })
        continue
      }
    }
    if (statusChanged) {
      const status = await this.getStatus().catch(() => undefined)
      if (status) this.emit(status)
    }
    this.scheduleNextAutoResume()
  }

  async handleQuotaSnapshotUpdated(snap: QuotaSnapshot | null | undefined): Promise<void> {
    if (!snap || !isEligibleProviderId(snap.providerId)) return
    this.maybeScheduleQuotaInventoryPush(snap)
    if (snap.source !== 'active' || snap.stale === true) return
    const settings = this.getSettings()
    if (settings.enabled !== true) return
    if ((settings.pausedProviders ?? {})[snap.providerId] === true) return
    const now = this.now()
    const avail = evaluateSharingQuotaAvailability(snap.providerId, snap, now, this.quotaExhaustedThresholdPct())
    const wasCooling = this.isProviderFullyCoolingDown(snap.providerId, now, settings)
    const prevPoolKeys = this.activePoolCooldowns(snap.providerId, now).map(poolCooldownKey).sort().join('|')
    this.evaluateQuotaBackoff(snap.providerId, snap)
    const inStandby = this.isProviderInQuotaStandby(snap.providerId, settings)
    const nowCooling = this.isProviderFullyCoolingDown(snap.providerId, now, this.getSettings())
    const nextPoolKeys = this.activePoolCooldowns(snap.providerId, now).map(poolCooldownKey).sort().join('|')
    if (inStandby && avail.available) {
      const current = this.getSettings()
      const providerAutoPause = this.getProviderAutoPauseMap(current)
      delete providerAutoPause[snap.providerId]
      const pausedProviders = { ...(current.pausedProviders ?? {}) }
      if (pausedProviders[snap.providerId] !== true) pausedProviders[snap.providerId] = false
      this.autoPauseReasons.delete(snap.providerId)
      this.providerCooldowns.delete(snap.providerId)
      this.providerPoolCooldowns.delete(snap.providerId)
      this.setSettings({ pausedProviders, providerAutoPause })
      await this.ensureCachedServerStatus()
      await this.rebuildMappings().catch(() => {})
      try {
        await this.sync({ enabled: true })
      } catch (err) {
        this.lastError = sanitizeOAuthError(err instanceof Error ? err.message : String(err))
      }
      this.emitLifecycleEvent('provider_resumed', 'info', 'quota_reset', { adapter_id: snap.providerId })
      if (this.autoResumeSchedulerActive && !this.disposed && !this.suspended) this.scheduleNextAutoResume()
      const status = await this.getStatus().catch(() => undefined)
      if (status) this.emit(status)
      return
    }
    if (!inStandby && !avail.available && avail.reason === 'quota_exhausted') {
      await this.enterQuotaCooldownStandby(snap.providerId, { autoResumeAt: avail.autoResumeAt })
    }
    if (inStandby || (!avail.available && avail.reason === 'quota_exhausted')) return
    if (wasCooling === nowCooling && prevPoolKeys === nextPoolKeys) return
    if (wasCooling && !nowCooling) {
      await this.ensureCachedServerStatus()
      await this.rebuildMappings().catch(() => {})
    }
    try {
      await this.sync({ enabled: true })
    } catch (err) {
      this.lastError = sanitizeOAuthError(err instanceof Error ? err.message : String(err))
    }
    if (this.autoResumeSchedulerActive && !this.disposed && !this.suspended) this.scheduleNextAutoResume()
    const status = await this.getStatus().catch(() => undefined)
    if (status) this.emit(status)
  }

  async handlePlatformRequest(msg: Record<string, unknown>): Promise<void> {
    const container = rec(msg.request).type !== undefined || Object.keys(rec(msg.request)).length ? rec(msg.request) : msg
    const requestId = str(msg.request_id ?? msg.id ?? container.request_id ?? container.id ?? container.requestId) ?? randomUUID()
    const vendorRaw = str(container.vendor ?? msg.vendor) ?? 'openai'
    const vendor: RelayVendor = vendorRaw === 'anthropic' ? 'anthropic' : 'openai'
    const modelId = str(container.model_id ?? container.modelId ?? container.model ?? msg.model_id ?? msg.model) ?? ''
    const bodyObj = rec(container.body ?? container.requestBody ?? msg.body)
    const requestBody: Record<string, unknown> = { ...(Object.keys(bodyObj).length ? bodyObj : container), model: modelId || str(bodyObj.model) || modelId }
    const isStream = msg.stream === true || requestBody.stream === true
    requestBody.stream = isStream
    const settings = this.getSettings()
    const fail = (code: string, message?: string, detail?: RelayErrorDetail) => {
      const safeMsg = typeof message === 'string' ? sanitizeForWire(message) : ''
      const cleanDetail = cleanRelayErrorDetail(detail)
      this.sendJson({
        type: 'provider.error',
        request_id: requestId,
        code,
        ...(safeMsg ? { message: safeMsg } : {}),
        ...(cleanDetail ? { detail: cleanDetail } : {}),
      })
    }
    if (this.isVersionGateBlocked()) {
      fail('provider_unavailable', 'Client version is below the minimum required for sharing; please restart to update.', {
        error_class: 'client_version_too_old',
        retryable: false,
      })
      return
    }
    if (this.draining || !settings.enabled) {
      fail('provider_unavailable', this.draining ? 'node draining' : 'sharing disabled', {
        error_class: this.draining ? 'draining' : 'disabled',
        retryable: true,
      })
      return
    }
    const now = this.now()
    const requestBytes = Buffer.byteLength(JSON.stringify(requestBody), 'utf8')
    if (requestBytes > MAX_RELAY_REQUEST_BYTES) {
      fail('payload_too_large', 'request payload exceeds 20 MiB limit', {
        error_class: 'payload_too_large',
        retryable: false,
      })
      return
    }
    const requiredModalities = extractRequestInputModalities(requestBody)
    const picked = await this.acquireMappingForRequest(vendor, modelId, settings, now, requiredModalities)
    if (picked.busy) {
      fail('busy', picked.message, {
        ...(picked.adapterId ? { adapter_id: picked.adapterId } : {}),
        error_class: picked.reason ?? 'provider_busy',
        retryable: true,
      })
      return
    }
    if (!picked.mapping) {
      if (picked.unsupportedModality) {
        fail('provider_unavailable', 'no matching provider mapping supports required input modalities', {
          error_class: 'unsupported_modality',
          retryable: true,
        })
        return
      }
      fail('provider_unavailable', 'no matching provider mapping', { error_class: 'no_mapping', retryable: true })
      return
    }
    const releaseSlot = picked.release
    if (this.draining || !this.getSettings().enabled) {
      releaseSlot?.()
      fail('provider_unavailable', this.draining ? 'node draining' : 'sharing disabled', {
        error_class: this.draining ? 'draining' : 'disabled',
        retryable: true,
      })
      return
    }
    const mapping = picked.mapping
    const rpmWindow = (this.rpmTimestampsByProvider.get(mapping.adapterId) ?? []).filter((t) => t > now - 60_000)
    rpmWindow.push(now)
    this.rpmTimestampsByProvider.set(mapping.adapterId, rpmWindow)
    const controller = new AbortController()
    this.inFlight.set(requestId, controller)
    this.inFlightByProvider.set(mapping.adapterId, (this.inFlightByProvider.get(mapping.adapterId) ?? 0) + 1)
    try {
      const result = await executeRelayDispatch({
        vendor,
        nativeApi: mapping.nativeApi,
        catalogModelId: mapping.catalogModelId,
        upstreamModelId: mapping.upstreamModelId,
        requestBody,
        upstreamCompat: this.deps.getAdapterCompat?.(mapping.adapterId) as RelayUpstreamCompat | undefined,
        signal: controller.signal,
        timeoutMs: this.deps.requestTimeoutMs ?? 120_000,
        getCredential: () => this.deps.getCredential(mapping.adapterId),
        callAdapter: async (args) => {
          const res = await this.deps.callAdapter(mapping.adapterId, args)
          await this.inspectProviderResponse(mapping.adapterId, res)
          return res
        },
        refreshCredentialOnce: this.deps.refreshCredentialOnce ? (used) => this.deps.refreshCredentialOnce!(mapping.adapterId, used) : undefined,
        onUpstreamRejection: (info) => this.handleUpstreamRejection(mapping.adapterId, {
          status: info.status,
          bodyText: info.bodyText,
          res: info.res,
          refreshedFailed: info.refreshedFailed,
        }),
        onChunk: (frame) => {
          this.sendJson({ type: 'provider.chunk', request_id: requestId, data: frame })
        },
      })
      if (controller.signal.aborted) {
        if (this.wsOpened) fail('cancelled')
        return
      }
      if (isStream) {
        this.sendJson({ type: 'provider.done', request_id: requestId, usage: result.usage, adapter_id: mapping.adapterId })
      } else {
        this.sendJson({ type: 'provider.response', request_id: requestId, body: result.body, usage: result.usage, adapter_id: mapping.adapterId })
      }
    } catch (err) {
      if (controller.signal.aborted) {
        if (this.wsOpened) {
          fail('cancelled', 'cancelled', {
            adapter_id: mapping.adapterId,
            native_api: mapping.nativeApi,
            error_class: 'cancelled',
            retryable: false,
          })
        }
        return
      }
      const code = err instanceof RelayDispatchError ? err.code : 'upstream_error'
      const message = sanitizeForWire(err instanceof Error ? err.message : String(err))
      const isRelay = err instanceof RelayDispatchError
      const detail: RelayErrorDetail = {
        adapter_id: mapping.adapterId,
        native_api: mapping.nativeApi,
        ...(isRelay && err.upstreamStatus !== undefined ? { upstream_status: err.upstreamStatus } : {}),
        error_class: isRelay && err.errorClass ? err.errorClass : 'unexpected_error',
        retryable: isRelay ? (err.retryable ?? true) : true,
      }
      console.warn('[fatiao-sharing] relay dispatch failed', {
        requestId,
        modelId,
        vendor,
        adapterId: mapping.adapterId,
        code,
        message,
      })
      fail(code, message, detail)
    } finally {
      this.inFlight.delete(requestId)
      const n = (this.inFlightByProvider.get(mapping.adapterId) ?? 1) - 1
      if (n <= 0) this.inFlightByProvider.delete(mapping.adapterId); else this.inFlightByProvider.set(mapping.adapterId, n)
      releaseSlot?.()
    }
  }

  async stopAndDrain(timeoutMs = 8000, opts?: { syncDisabled?: boolean }): Promise<void> {
    this.draining = true
    this.resetQuotaSyncSession()
    if (this.wsOpened) this.sendHeartbeat(false)
    const deadline = Date.now() + Math.max(0, timeoutMs)
    while (this.inFlight.size > 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25))
    }
    for (const c of this.inFlight.values()) { try { c.abort() } catch {} }
    this.stopHeartbeat()
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null }
    try { this.ws?.close?.(1000) } catch {}
    this.ws = null; this.wsOpened = false
    if (opts?.syncDisabled !== false) {
      try { await this.sync({ enabled: false }); this.backendDisabled = true } catch {}
    }
    this.draining = false
  }

  async pauseForSuspend(): Promise<void> {
    this.suspended = true
    this.resetQuotaSyncSession()
    if (this.autoProbeTimer) { clearTimeout(this.autoProbeTimer); this.autoProbeTimer = null }
    if (this.autoResumeTimer) { clearTimeout(this.autoResumeTimer); this.autoResumeTimer = null }
    await this.stopAndDrain(8000, { syncDisabled: false }).catch(() => {})
  }
  async resumeFromSuspend(): Promise<void> {
    this.suspended = false
    if (this.autoProbeSchedulerActive && !this.disposed) this.scheduleChatgptAutoProbe()
    if (this.autoResumeSchedulerActive && !this.disposed) this.scheduleNextAutoResume()
    if (this.getSettings().enabled) void this.reconcileAndConnect().catch(() => {})
  }
  async resyncProviders(): Promise<void> {
    this.bumpAuthEpoch()
    const epoch = this.authEpoch
    // Steps after the async probes only run while this resync generation is
    // still the live, enabled one.
    const live = (): boolean =>
      this.getSettings().enabled === true &&
      this.authEpoch === epoch &&
      !this.disposed &&
      !this.suspended &&
      !this.draining
    if (this.disposed) return
    if (!this.getSettings().enabled) return
    const auth = await this.loadProviderAuthState()
    if (this.disposed) return
    if (auth.kind === 'unavailable') {
      this.lastError = sanitizeOAuthError('Unable to verify signed-in OAuth providers during provider resync')
      return
    }
    if (!this.getSettings().enabled) return
    if (auth.signedIn.length === 0) {
      await this.disableSharingForMissingAuth()
      this.mappings = []
      const status = await this.getStatus().catch(() => undefined)
      if (status) this.emit(status)
      return
    }
    await this.fetchServerStatus(true).catch(() => {})
    await this.rebuildMappings().catch(() => {})
    if (live()) {
      try { await this.sync() } catch {}
    }
    if (this.wsOpened) {
      if (live()) this.sendHeartbeat(!this.draining)
    } else if (!this.ws) {
      if (live()) void this.connect().catch(() => {})
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true
    // Invalidate in-flight enable/resume work: a pending checkProviderQuotaForEnable
    // or loadProviderAuthState must not resurrect a destroyed manager.
    this.bumpAuthEpoch()
    this.resetQuotaSyncSession()
    this.lastSyncedModelsSig = null
    this.stopChatgptAutoProbeScheduler()
    this.stopAutoResumeScheduler()
    await this.stopAndDrain(2000).catch(() => {})
  }

  private displayNameForCatalogModel(catalogModelId: string): string | undefined {
    const key = canonicalModelKey(catalogModelId)
    if (!key) return undefined
    for (const raw of this.cached?.sharableModels ?? []) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
      const entry = raw as Record<string, unknown>
      const entryId = str(entry.id)
      if (!entryId || canonicalModelKey(entryId) !== key) continue
      const rawName = entry.displayName ?? entry.display_name ?? entry.name
      if (typeof rawName === 'string' && rawName.trim() !== '') return rawName.trim()
    }
    return undefined
  }

  private async reconcileSyncIfNeeded(
    settings: SharingSettings,
    opts: { requirePriorSync: boolean; connectIfOffline: boolean },
  ): Promise<void> {
    if (settings.enabled !== true || this.cached === null || this.disposed || this.suspended || this.draining) return
    const epoch = this.authEpoch
    const nextSig = this.syncModelsSignature(this.buildSyncModels(settings))
    if (opts.requirePriorSync && this.lastSyncedModelsSig === null && !this.wsOpened) return
    if (nextSig === this.lastSyncedModelsSig) return
    const auth = await this.loadProviderAuthState()
    if (
      this.disposed ||
      this.suspended ||
      this.draining ||
      this.getSettings().enabled !== true ||
      this.authEpoch !== epoch
    ) return
    if (auth.kind === 'unavailable') {
      this.lastError = sanitizeOAuthError('Unable to verify signed-in OAuth providers during sharing sync')
      return
    }
    if (auth.signedIn.length === 0) {
      await this.disableSharingForMissingAuth()
      return
    }
    try {
      await this.sync({ enabled: true })
      if (this.getSettings().enabled !== true || this.authEpoch !== epoch) return
      if (this.wsOpened) {
        this.sendHeartbeat(!this.draining)
      } else if (opts.connectIfOffline && !this.ws) {
        void this.connect().catch(() => {})
      }
    } catch (err) {
      this.lastError = sanitizeOAuthError(err instanceof Error ? err.message : String(err))
    }
  }

  private isChatgptUuid(value: unknown): value is string {
    return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
  }

  private async clearChatgptDetection(): Promise<void> {
    this.lastChatgptBinding = undefined
    const current = this.getSettings()
    const wasDowngraded = current.chatgptDowngrade?.downgraded === true
    if (current.chatgptDowngrade !== undefined) {
      try { this.setSettings({ chatgptDowngrade: undefined }) } catch {}
    }
    if (wasDowngraded) {
      try { this.deps.onChatgptDowngradeChanged?.(false) } catch {}
    }
  }

  async clearChatgptDetectionResult(): Promise<void> {
    await this.clearChatgptDetection()
  }

  private async syncChatgptIdentity(signedIn: boolean): Promise<{
    prefs?: { binding: string; autoReset: boolean }
    identityCleared: boolean
  }> {
    if (!signedIn) {
      const had = this.lastChatgptBinding !== undefined
      if (had) await this.clearChatgptDetection()
      return { identityCleared: had }
    }
    const read = this.deps.readChatgptPreferences
    if (!read) return { identityCleared: false }
    let prefs: { binding: string; autoReset: boolean } | undefined
    try {
      const raw = await read()
      if (raw && typeof raw.binding === 'string' && raw.binding && typeof raw.autoReset === 'boolean') {
        prefs = { binding: raw.binding, autoReset: raw.autoReset }
      }
    } catch {
      return { identityCleared: false }
    }
    if (!prefs) {
      const had = this.lastChatgptBinding !== undefined
      if (had) await this.clearChatgptDetection()
      return { identityCleared: had }
    }
    let identityCleared = false
    if (this.lastChatgptBinding !== undefined && this.lastChatgptBinding !== prefs.binding) {
      await this.clearChatgptDetection()
      identityCleared = true
    }
    this.lastChatgptBinding = prefs.binding
    return { prefs, identityCleared }
  }

  private chatgptQuotaIsFresh(snap: QuotaSnapshot | undefined): boolean {
    if (!snap || snap.stale === true || snap.status !== 'ok') return false
    const readAt = typeof snap.readAt === 'string' ? Date.parse(snap.readAt) : NaN
    if (!Number.isFinite(readAt)) return false
    const freshMs = Math.max(1000, Math.floor(this.quotaSyncIntervalMs() / 2))
    return this.now() - readAt < freshMs
  }

  private buildChatgptControls(
    prefs: { binding: string; autoReset: boolean },
    downgrade: ChatgptDowngradeStatus | undefined,
    quotaSnap: QuotaSnapshot | undefined,
  ): ChatgptControls {
    const controls: ChatgptControls = { binding: prefs.binding, autoReset: prefs.autoReset }
    const count = quotaSnap?.resetCreditsAvailable
    if (this.chatgptQuotaIsFresh(quotaSnap) && typeof count === 'number' && Number.isSafeInteger(count) && count >= 0) {
      controls.availableCount = count
    }
    if (downgrade && typeof downgrade.downgraded === 'boolean') {
      controls.downgraded = downgrade.downgraded
    }
    const lastProbeAt = typeof downgrade?.lastProbeAt === 'string' ? downgrade.lastProbeAt.trim() : ''
    if (lastProbeAt && Number.isFinite(Date.parse(lastProbeAt))) controls.lastProbeAt = lastProbeAt
    const probeCooldownUntil = typeof downgrade?.probeCooldownUntil === 'string' ? downgrade.probeCooldownUntil.trim() : ''
    if (probeCooldownUntil && Number.isFinite(Date.parse(probeCooldownUntil))) controls.probeCooldownUntil = probeCooldownUntil
    return controls
  }

  private chatgptControlsSignature(controls: ChatgptControls | undefined): string {
    if (!controls) return ''
    return JSON.stringify({
      binding: controls.binding,
      autoReset: controls.autoReset,
      availableCount: controls.availableCount ?? null,
      downgraded: controls.downgraded ?? null,
      lastProbeAt: controls.lastProbeAt ?? null,
      probeCooldownUntil: controls.probeCooldownUntil ?? null,
    })
  }

  private chatgptActiveQuotaCountChanged(snap: QuotaSnapshot): boolean {
    if (
      snap.providerId !== 'chatgpt-api' ||
      !this.serverChatgptControlsSupported ||
      snap.source !== 'active' ||
      !this.chatgptQuotaIsFresh(snap)
    ) return false
    const raw = snap.resetCreditsAvailable
    const next = typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0 ? raw : undefined
    if (!this.lastPushedChatgptControlsSig) return next !== undefined
    try {
      const prev = JSON.parse(this.lastPushedChatgptControlsSig) as { availableCount?: unknown }
      const prevCount = typeof prev.availableCount === 'number' ? prev.availableCount : undefined
      return next !== prevCount
    } catch {
      return true
    }
  }

  async setChatgptAutoReset(binding: string, enabled: boolean): Promise<FatiaoSharingStatusSnapshot> {
    if (typeof binding !== 'string' || !binding || typeof enabled !== 'boolean') {
      throw new Error('Invalid ChatGPT control')
    }
    const setter = this.deps.setChatgptAutoReset
    if (!setter) throw new Error('ChatGPT preference update failed')
    const listed = await this.deps.listProviders().catch(() => [] as SharingProviderSource[])
    if (!listed.some((p) => p.providerId === 'chatgpt-api' && p.signedIn === true)) {
      throw new Error('ChatGPT preference update failed')
    }
    if (this.deps.readChatgptPreferences) {
      let prefs: { binding: string; autoReset: boolean } | undefined
      try { prefs = await this.deps.readChatgptPreferences() } catch { throw new Error('ChatGPT preference update failed') }
      if (!prefs || prefs.binding !== binding) throw new Error('ChatGPT preference update failed')
      this.lastChatgptBinding = prefs.binding
    }
    await setter(binding, enabled)
    if (this.deps.readChatgptPreferences) {
      let prefs: { binding: string; autoReset: boolean } | undefined
      try { prefs = await this.deps.readChatgptPreferences() } catch { prefs = undefined }
      if (prefs) {
        if (prefs.binding !== binding || prefs.autoReset !== enabled) throw new Error('ChatGPT preference update failed')
        this.lastChatgptBinding = prefs.binding
      }
    }
    const status = await this.getStatus()
    this.emit(status)
    if (this.wsOpened && this.serverChatgptControlsSupported) {
      const settings = this.getSettings()
      const inventory = await this.buildReportedInventory(settings, settings.enabled === true)
      this.pushInventoryFrame(inventory)
    }
    return status
  }

  private async handlePlatformChatgptControl(msg: Record<string, unknown>): Promise<void> {
    if (!this.serverChatgptControlsSupported) return
    const ws = this.ws
    const generation = this.wsGeneration
    if (!this.wsOpened || !ws) return
    const reply = (
      requestId: string,
      outcome: 'ok' | 'cooldown' | 'unavailable' | 'failed',
      inventory?: DesktopReportedInventory,
    ): void => {
      if (this.ws !== ws || !this.wsOpened || this.wsGeneration !== generation || !this.serverChatgptControlsSupported) return
      try {
        this.sendJson({
          type: 'provider.chatgpt_result',
          request_id: requestId,
          outcome,
          ...(outcome === 'ok' && inventory ? { inventory } : {}),
        })
      } catch {}
    }
    if (!this.isChatgptUuid(msg.request_id)) return
    const requestId = msg.request_id
    const allowedKeys = new Set(['type', 'request_id', 'binding', 'action', 'enabled'])
    if (Object.keys(msg).some((k) => !allowedKeys.has(k))) {
      reply(requestId, 'unavailable')
      return
    }
    const binding = msg.binding
    const action = msg.action
    const hasEnabled = Object.prototype.hasOwnProperty.call(msg, 'enabled')
    const enabled = msg.enabled
    if (!this.isChatgptUuid(binding) || (action !== 'recheck' && action !== 'set_auto_reset')) {
      reply(requestId, 'unavailable')
      return
    }
    if (action === 'set_auto_reset') {
      if (typeof enabled !== 'boolean') {
        reply(requestId, 'unavailable')
        return
      }
    } else if (hasEnabled) {
      reply(requestId, 'unavailable')
      return
    }
    if (this.disposed || this.suspended || this.draining || this.getSettings().enabled !== true) {
      reply(requestId, 'unavailable')
      return
    }
    const policy = this.getRuntimePolicy()
    if (action === 'recheck' && !this.chatgptDowngradeEnabled(policy)) {
      reply(requestId, 'unavailable')
      return
    }
    if (this.isProviderPolicyDisabled('chatgpt-api', policy)) {
      reply(requestId, 'unavailable')
      return
    }
    const read = this.deps.readChatgptPreferences
    if (!read) {
      reply(requestId, 'unavailable')
      return
    }
    const listed = await this.deps.listProviders().catch(() => [] as SharingProviderSource[])
    if (this.ws !== ws || !this.wsOpened || this.wsGeneration !== generation || !this.serverChatgptControlsSupported) return
    if (!listed.some((p) => p.providerId === 'chatgpt-api' && p.signedIn === true)) {
      reply(requestId, 'unavailable')
      return
    }
    let prefs: { binding: string; autoReset: boolean } | undefined
    try { prefs = await read() } catch { prefs = undefined }
    if (this.ws !== ws || !this.wsOpened || this.wsGeneration !== generation || !this.serverChatgptControlsSupported) return
    if (!prefs || prefs.binding !== binding) {
      if (prefs && this.lastChatgptBinding !== undefined && prefs.binding !== this.lastChatgptBinding) {
        await this.clearChatgptDetection()
      }
      reply(requestId, 'unavailable')
      return
    }
    this.lastChatgptBinding = prefs.binding
    const stillCurrent = async (): Promise<boolean> => {
      if (this.ws !== ws || !this.wsOpened || this.wsGeneration !== generation || !this.serverChatgptControlsSupported) return false
      if (this.disposed || this.suspended || this.draining || this.getSettings().enabled !== true) return false
      let currentProviders: SharingProviderSource[]
      try { currentProviders = await this.deps.listProviders() } catch { return false }
      if (!currentProviders.some((p) => p.providerId === 'chatgpt-api' && p.signedIn === true)) return false
      let latest: { binding: string; autoReset: boolean } | undefined
      try { latest = await read() } catch { return false }
      if (this.ws !== ws || !this.wsOpened || this.wsGeneration !== generation || !this.serverChatgptControlsSupported) return false
      if (!latest || latest.binding !== binding) {
        if (latest && this.lastChatgptBinding !== latest.binding) await this.clearChatgptDetection()
        return false
      }
      this.lastChatgptBinding = latest.binding
      return true
    }
    if (action === 'set_auto_reset') {
      try {
        const setter = this.deps.setChatgptAutoReset
        if (!setter) throw new Error()
        await setter(binding, enabled as boolean)
      } catch {
        if (!(await stillCurrent())) {
          reply(requestId, 'unavailable')
          return
        }
        reply(requestId, 'failed')
        return
      }
      if (!(await stillCurrent())) {
        reply(requestId, 'unavailable')
        return
      }
      const status = await this.getStatus()
      const settings = this.getSettings()
      const inventory = await this.buildReportedInventory(settings, settings.enabled === true)
      if (!(await stillCurrent())) {
        reply(requestId, 'unavailable')
        return
      }
      this.emit(status)
      reply(requestId, 'ok', inventory)
      return
    }
    try {
      await this.recheckChatgptDowngrade({ stillCurrent })
    } catch (err) {
      if (!(await stillCurrent())) {
        reply(requestId, 'unavailable')
        return
      }
      const message = err instanceof Error ? err.message : ''
      if (/cooldown/i.test(message)) {
        reply(requestId, 'cooldown')
        return
      }
      reply(requestId, 'failed')
      return
    }
    if (!(await stillCurrent())) {
      reply(requestId, 'unavailable')
      return
    }
    const settings = this.getSettings()
    const inventory = await this.buildReportedInventory(settings, settings.enabled === true)
    if (!(await stillCurrent())) {
      reply(requestId, 'unavailable')
      return
    }
    reply(requestId, 'ok', inventory)
  }

  async getStatus(opts?: { refresh?: boolean }): Promise<FatiaoSharingStatusSnapshot> {
    let fatiaoSignedIn = false
    let signedOut = false
    let transientTokenError = false
    try {
      const t = await this.deps.getAccessToken()
      if (t?.accessToken) fatiaoSignedIn = true
      else signedOut = true
    } catch (err) {
      if (isCredentialSignedOutError(err)) {
        signedOut = true
      } else {
        transientTokenError = true
        fatiaoSignedIn = this.cached !== null
      }
    }
    if (signedOut) {
      this.cached = null
      this.lastSyncedModelsSig = null
      this.lastError = undefined
    } else if (!transientTokenError && opts?.refresh) {
      await this.fetchServerStatus(true).catch(() => {})
      await this.rebuildMappings().catch(() => {})
      const refreshSettings = this.getSettings()
      await this.reconcileSyncIfNeeded(refreshSettings, { requirePriorSync: false, connectIfOffline: true })
    } else if (!transientTokenError && !this.cached) {
      await this.fetchServerStatus().catch(() => {})
      const hydrateSettings = this.getSettings()
      await this.reconcileSyncIfNeeded(hydrateSettings, { requirePriorSync: true, connectIfOffline: false })
    }
    const providers = await this.deps.listProviders().catch(() => [] as SharingProviderSource[])
    const eligible = providers.filter((p) => isEligibleProviderId(p.providerId))
    // Ensure all eligible providers appear even if the source omits signed-out rows.
    const byId = new Map(eligible.map((p) => [p.providerId, p]))
    const chatgptIdentity = await this.syncChatgptIdentity(byId.get('chatgpt-api')?.signedIn === true)
    const settings = this.getSettings()
    const policy = this.getRuntimePolicy()
    const versionGate = this.getVersionGate(policy)
    const enabled = settings.enabled === true
    const pausedMap = settings.pausedProviders ?? {}
    const now = this.now()
    const downgradeEnabled = this.chatgptDowngradeEnabled(policy)
    const downgradeStatus = downgradeEnabled ? settings.chatgptDowngrade : undefined
    const chatgptDowngraded = downgradeEnabled && downgradeStatus?.downgraded === true
    const items = ELIGIBLE_PROVIDER_IDS.map((providerId) => {
      const src = byId.get(providerId)
      const signedIn = this.isLiveSignedInSource(src)
      const paused = pausedMap[providerId] === true
      const policyDisabled = this.isProviderPolicyDisabled(providerId, policy)
      const quotaSnap = this.deps.getQuotaSnapshot?.(providerId)
      if (quotaSnap) this.evaluateQuotaBackoff(providerId, quotaSnap)
      const matched = this.mappings
        .filter((m) =>
          m.adapterId === providerId &&
          !this.isModelPolicyDisabled(m.catalogModelId, policy) &&
          !this.isModelExcluded(settings, providerId, m.catalogModelId) &&
          !this.isMappingInQuotaCooldown(m, now),
        )
        .map((m) => m.catalogModelId)
      const uniq = [...new Set(matched)]
      const availableById = new Map<string, FatiaoSharingAvailableModelItem>()
      for (const m of this.mappings) {
        if (m.adapterId !== providerId || availableById.has(m.catalogModelId)) continue
        if (this.isModelPolicyDisabled(m.catalogModelId, policy)) continue
        const displayName = this.displayNameForCatalogModel(m.catalogModelId)
        const item: FatiaoSharingAvailableModelItem = {
          id: m.catalogModelId,
          ...(displayName ? { displayName } : {}),
          enabled: !this.isModelExcluded(settings, providerId, m.catalogModelId),
          ...(this.isMappingInQuotaCooldown(m, now) ? { coolingDown: true } : {}),
        }
        availableById.set(m.catalogModelId, item)
      }
      const availableModels = [...availableById.values()].sort((a, b) => a.id.localeCompare(b.id))
      const excludedModels = [...(settings.excludedModels?.[providerId] ?? [])]
      const limits = this.limitsFromSettings(settings, providerId)
      const bounds = providerLimitBounds(providerId)
      const persistedAutoPause = this.getProviderAutoPauseMap(settings)[providerId]
      let state: SharingProviderDisplayState
      if (!enabled || !fatiaoSignedIn || !signedIn || paused) state = 'paused'
      else if (providerId === 'chatgpt-api' && chatgptDowngraded) state = 'downgraded'
      else if (this.isProviderFullyCoolingDown(providerId, now, settings)) state = 'cooling_down'
      else state = 'on'
      let autoPauseReason: string | undefined
      let autoResumeAt: string | undefined
      if (state === 'cooling_down') {
        autoPauseReason = this.autoPauseReasonFor(providerId, now, settings)
        const rawAutoResumeAt = persistedAutoPause?.autoResumeAt
        if (typeof rawAutoResumeAt === 'string') {
          const ms = Date.parse(rawAutoResumeAt)
          if (Number.isFinite(ms) && ms > now) autoResumeAt = rawAutoResumeAt
        }
      } else if (state === 'paused' && pausedMap[providerId] === true) {
        autoPauseReason =
          (typeof persistedAutoPause?.reason === 'string' ? persistedAutoPause.reason : undefined) ??
          this.autoPauseReasons.get(providerId)
      }
      return {
        providerId,
        displayName: src?.displayName ?? providerId,
        signedIn,
        state,
        paused,
        matchedModelCount: uniq.length,
        matchedModels: uniq,
        availableModels,
        excludedModels,
        maxConcurrency: limits.maxConcurrency,
        maxRpm: limits.maxRpm,
        maxConcurrencyLimit: bounds.maxConcurrency,
        maxRpmLimit: bounds.maxRpm,
        ...(autoPauseReason ? { autoPauseReason } : {}),
        ...(autoResumeAt ? { autoResumeAt } : {}),
        ...(providerId === 'chatgpt-api' && downgradeStatus ? { downgrade: { ...downgradeStatus } } : {}),
        ...(policyDisabled ? { policyDisabled: true } : {}),
      }
    })
    const chatgptControls = chatgptIdentity.prefs
      ? this.buildChatgptControls(
          chatgptIdentity.prefs,
          downgradeStatus,
          this.deps.getQuotaSnapshot?.('chatgpt-api'),
        )
      : undefined
    const snapshot: FatiaoSharingStatusSnapshot = {
      fatiaoSignedIn,
      desktopSharingEnabled: this.cached?.desktopSharingEnabled ?? enabled,
      enabled,
      state: enabled && fatiaoSignedIn ? 'on' : 'paused',
      providers: items,
      earnings: this.cached?.earnings ?? null,
      payouts: this.cached?.payouts ?? [],
      transfers: this.cached?.transfers ?? [],
      giftCards: this.cached?.giftCards ?? [],
      payoutAddress: this.cached?.payoutAddress ?? null,
      payoutAddressUpdatedAt: this.cached?.payoutAddressUpdatedAt ?? null,
      boundEmail: this.cached?.boundEmail ?? null,
      emailBound: this.cached?.emailBound === true || Boolean(this.cached?.boundEmail),
      ...(downgradeStatus ? { chatgptDowngrade: { ...downgradeStatus } } : {}),
      ...(chatgptControls ? { chatgptControls } : {}),
      versionGate,
      policyVersion: policy.policyVersion,
      ...(this.lastError ? { error: this.lastError } : {}),
    }
    return snapshot
  }

  async buildStatusSnapshot(): Promise<FatiaoSharingStatusSnapshot> {
    return this.getStatus()
  }

  /**
   * Build the secret-free inventory reported to FatiaoAI. Only provider
   * metadata and masked account labels leave the desktop.
   */
  async buildReportedInventory(
    settings: SharingSettings = this.getSettings(),
    localEnabled: boolean = settings.enabled === true,
  ): Promise<DesktopReportedInventory> {
    const pausedMap = settings.pausedProviders ?? {}
    const providers = await this.deps.listProviders().catch(() => [] as SharingProviderSource[])
    const eligible = providers.filter((p) => isEligibleProviderId(p.providerId))
    const byId = new Map(eligible.map((p) => [p.providerId, p]))
    const chatgptIdentity = await this.syncChatgptIdentity(byId.get('chatgpt-api')?.signedIn === true)
    if (chatgptIdentity.identityCleared) settings = this.getSettings()
    const now = this.now()
    const policy = this.getRuntimePolicy()
    const downgradeEnabled = this.chatgptDowngradeEnabled(policy)
    const downgradeStatus = settings.chatgptDowngrade
    const chatgptDowngraded = downgradeEnabled && downgradeStatus?.downgraded === true
    const autoPauseMap = this.getProviderAutoPauseMap(settings)
    const reportedProviders: DesktopReportedProvider[] = ELIGIBLE_PROVIDER_IDS.map((providerId) => {
      const src = byId.get(providerId)
      const signedIn = this.isLiveSignedInSource(src)
      const paused = pausedMap[providerId] === true || this.isProviderPolicyDisabled(providerId, policy)
      const quotaSnap = this.deps.getQuotaSnapshot?.(providerId)
      if (quotaSnap) this.evaluateQuotaBackoff(providerId, quotaSnap)
      const modelById = new Map<string, DesktopReportedModel>()
      if (signedIn) {
        for (const m of this.mappings) {
          if (m.adapterId !== providerId || modelById.has(m.catalogModelId)) continue
          if (this.isModelPolicyDisabled(m.catalogModelId, policy)) continue
          const displayName = this.displayNameForCatalogModel(m.catalogModelId)
          modelById.set(m.catalogModelId, {
            id: m.catalogModelId,
            ...(displayName ? { displayName } : {}),
            enabled: !this.isModelExcluded(settings, providerId, m.catalogModelId),
            ...(this.isMappingInQuotaCooldown(m, now) ? { coolingDown: true } : {}),
          })
        }
      }
      const models = [...modelById.values()].sort((a, b) => a.id.localeCompare(b.id))
      const limits = this.limitsFromSettings(settings, providerId)
      const persistedAutoPause = autoPauseMap[providerId]
      let state: DesktopReportedProvider['state']
      if (!signedIn) state = 'signed_out'
      else if (!localEnabled || paused) state = 'paused'
      else if (providerId === 'chatgpt-api' && chatgptDowngraded) state = 'downgraded'
      else if (this.isProviderFullyCoolingDown(providerId, now, settings)) state = 'cooling_down'
      else state = 'on'
      let autoPauseReason: string | undefined
      let autoResumeAt: string | undefined
      if (state === 'cooling_down' || state === 'paused') {
        autoPauseReason =
          (typeof persistedAutoPause?.reason === 'string' ? persistedAutoPause.reason : undefined) ??
          this.autoPauseReasons.get(providerId)
        const rawAutoResumeAt = persistedAutoPause?.autoResumeAt
        if (typeof rawAutoResumeAt === 'string') {
          const ms = Date.parse(rawAutoResumeAt)
          if (Number.isFinite(ms) && ms > now) autoResumeAt = rawAutoResumeAt
        }
      }
      const maskedAccount = maskAccountLabel(src?.accountLabel)
      const quota = signedIn ? buildReportedQuota(quotaSnap) : undefined
      const chatgptControls =
        providerId === 'chatgpt-api' &&
        signedIn &&
        this.serverChatgptControlsSupported &&
        chatgptIdentity.prefs
          ? this.buildChatgptControls(
              chatgptIdentity.prefs,
              downgradeEnabled ? downgradeStatus : undefined,
              quotaSnap,
            )
          : undefined
      return {
        providerId,
        displayName: src?.displayName ?? providerId,
        ...(maskedAccount ? { maskedAccount } : {}),
        signedIn,
        state,
        paused,
        ...(autoPauseReason ? { autoPauseReason } : {}),
        ...(autoResumeAt ? { autoResumeAt } : {}),
        models,
        maxConcurrency: limits.maxConcurrency,
        maxRpm: limits.maxRpm,
        ...(quota ? { quota } : {}),
        ...(chatgptControls ? { chatgptControls } : {}),
      }
    })
    const version = typeof settings.configVersion === 'number' && Number.isFinite(settings.configVersion) && settings.configVersion >= 0
      ? Math.floor(settings.configVersion)
      : 0
    return {
      reportedAt: new Date(now).toISOString(),
      appliedConfigVersion: version,
      localEnabled,
      providers: reportedProviders,
    }
  }

  /**
   * Apply a full desired sharing configuration pushed from the web console.
   * Updates are serialized; stale versions and nested reconciliations are
   * ignored. Local safety vetoes (signed-out / downgraded / hard-paused /
   * quota-cooldown providers) always win over remote enable requests.
   */
  async applyRemoteDesiredConfig(
    remoteVersion: number,
    desired: DesktopSharingConfig,
    opts?: { source?: string },
  ): Promise<void> {
    if (!Number.isFinite(remoteVersion)) return
    if (this.remoteApplyDepth >= 1 && (opts?.source === 'sync' || opts?.source === 'status')) return
    const task = async () => {
      const version = Math.max(0, Math.floor(remoteVersion))
      const current = this.getSettings()
      const localVersion =
        typeof current.configVersion === 'number' && Number.isFinite(current.configVersion) && current.configVersion >= 0
          ? Math.floor(current.configVersion)
          : 0
      if (version <= localVersion) return
      this.remoteApplyDepth += 1
      try {
        await this.applyRemoteDesiredConfigNow(version, desired)
      } finally {
        this.remoteApplyDepth -= 1
      }
    }
    const run = this.remoteApplyChain.then(task, task)
    this.remoteApplyChain = run.then(() => undefined, () => undefined)
    await run
  }

  private async applyRemoteDesiredConfigNow(version: number, desired: DesktopSharingConfig): Promise<void> {
    if (this.disposed) return
    const startEpoch = this.authEpoch
    const current = this.getSettings()
    const now = this.now()
    const nowIso = new Date(now).toISOString()
    const desiredRaw = rec(desired)
    const desiredEnabled = desiredRaw.enabled === true
    const desiredPaused = normalizePausedProviders(desiredRaw.pausedProviders)
    const desiredExcluded = sanitizeSharingExcludedModels(desiredRaw.excludedModels)
    const hasProviderLimits =
      Object.prototype.hasOwnProperty.call(desiredRaw, 'providerLimits') &&
      desiredRaw.providerLimits !== undefined &&
      desiredRaw.providerLimits !== null
    const desiredLimits = hasProviderLimits ? normalizeProviderLimitsForConfig(desiredRaw.providerLimits) : undefined

    // Explicit false entries for previously-present providers make the
    // replacement reliable even with merge-style settings adapters.
    const pausedProviders: Record<string, boolean> = {}
    for (const key of Object.keys(current.pausedProviders ?? {})) {
      pausedProviders[key] = desiredPaused[key] === true
    }
    for (const [key, value] of Object.entries(desiredPaused)) {
      pausedProviders[key] = value === true
    }

    const providerAutoPause = this.getProviderAutoPauseMap(current)
    let autoPauseChanged = false
    let effectiveEnabled = desiredEnabled
    let authKind: 'none' | 'ok' | 'unavailable' = 'none'
    let providersForRemote: SharingProviderSource[] = []
    if (desiredEnabled) {
      const auth = await this.loadProviderAuthState()
      authKind = auth.kind
      if (auth.kind === 'unavailable') {
        // Fail closed and return unconditionally: an unverifiable auth state
        // must not write any part of this patch (no pausedProviders merge, no
        // bypass of hard pauses / quota vetoes, no configVersion bump, no
        // sync, no connect).
        if (!this.disposed) {
          this.lastError = sanitizeOAuthError('Unable to verify signed-in OAuth providers for remote sharing config')
        }
        return
      }
      providersForRemote = auth.providers
      if (auth.signedIn.length === 0) effectiveEnabled = false
      const afterFirst = this.getSettings()
      if (this.authEpoch !== startEpoch || this.disposed || readConfigVersion(afterFirst) >= version) return
      if (authKind === 'ok') {
        const providers = providersForRemote
        const byId = new Map(providers.map((p) => [p.providerId, p]))
        const quotaWired =
          typeof this.deps.refreshProviderQuota === 'function' || typeof this.deps.getQuotaSnapshot === 'function'
        const extraHardReasons = new Set(['auth_expired', 'account_restricted', 'service_unavailable'])
        for (const providerId of ELIGIBLE_PROVIDER_IDS) {
          if (desiredPaused[providerId] === true) continue
          const src = byId.get(providerId)
          if (!this.isLiveSignedInSource(src)) continue
          if (providerId === 'chatgpt-api' && this.isChatgptDowngradeBlocking(current)) continue
          const existingEntry = providerAutoPause[providerId]
          const existingReason =
            typeof existingEntry?.reason === 'string' ? existingEntry.reason : this.autoPauseReasons.get(providerId)
          if (
            existingReason &&
            (isHardSharingPauseReason(existingReason as SharingAutoPauseReason) || extraHardReasons.has(existingReason))
          ) {
            pausedProviders[providerId] = true
            if (!existingEntry || existingEntry.reason !== existingReason) {
              providerAutoPause[providerId] = {
                reason: existingReason as SharingAutoPauseReason,
                pausedAt: existingEntry?.pausedAt ?? nowIso,
                autoResumeEligible: false,
              }
              autoPauseChanged = true
            }
            this.autoPauseReasons.set(providerId, existingReason)
            this.providerCooldowns.delete(providerId)
            this.providerPoolCooldowns.delete(providerId)
            continue
          }
          if (quotaWired) {
            const avail = await this.checkProviderQuotaForEnable(providerId)
            if (!avail.available) {
              if (avail.reason === 'quota_exhausted') {
                pausedProviders[providerId] = false
                const existing = providerAutoPause[providerId]
                const validAutoResumeAt =
                  this.normalizeAutoResumeAt(avail.autoResumeAt, now) ??
                  this.normalizeAutoResumeAt(existing?.autoResumeAt, now)
                providerAutoPause[providerId] = {
                  reason: 'quota_exhausted',
                  pausedAt: existing?.pausedAt ?? nowIso,
                  autoResumeEligible: true,
                  ...(validAutoResumeAt
                    ? { autoResumeAt: validAutoResumeAt }
                    : { nextCheckAt: new Date(now + this.noResetQuotaRetryMs()).toISOString() }),
                }
                autoPauseChanged = true
                this.autoPauseReasons.set(providerId, 'quota_exhausted')
                this.providerCooldowns.delete(providerId)
                this.providerPoolCooldowns.delete(providerId)
              } else if (avail.reason === 'quota_unavailable') {
                pausedProviders[providerId] = false
                const existing = providerAutoPause[providerId]
                providerAutoPause[providerId] = {
                  reason: 'quota_unavailable',
                  pausedAt: existing?.pausedAt ?? nowIso,
                  autoResumeEligible: true,
                  nextCheckAt: new Date(now + this.quotaUnavailableRetryMs()).toISOString(),
                }
                autoPauseChanged = true
                this.autoPauseReasons.set(providerId, 'quota_unavailable')
                this.providerCooldowns.delete(providerId)
                this.providerPoolCooldowns.delete(providerId)
              } else {
                pausedProviders[providerId] = true
                providerAutoPause[providerId] = {
                  reason: avail.reason as SharingAutoPauseReason,
                  pausedAt: nowIso,
                  autoResumeEligible: false,
                }
                autoPauseChanged = true
                this.autoPauseReasons.set(providerId, avail.reason)
                this.providerCooldowns.delete(providerId)
                this.providerPoolCooldowns.delete(providerId)
              }
            } else {
              if (Object.prototype.hasOwnProperty.call(providerAutoPause, providerId)) {
                delete providerAutoPause[providerId]
                autoPauseChanged = true
              }
              this.autoPauseReasons.delete(providerId)
              this.providerCooldowns.delete(providerId)
              this.providerPoolCooldowns.delete(providerId)
            }
          } else {
            if (Object.prototype.hasOwnProperty.call(providerAutoPause, providerId)) {
              delete providerAutoPause[providerId]
              autoPauseChanged = true
            }
            this.autoPauseReasons.delete(providerId)
            this.providerCooldowns.delete(providerId)
            this.providerPoolCooldowns.delete(providerId)
          }
        }
      }
    }

    if (desiredEnabled && authKind === 'ok') {
      const recheck = await this.loadProviderAuthState()
      if (recheck.kind === 'unavailable') {
        if (!this.disposed) {
          this.lastError = sanitizeOAuthError('Unable to verify signed-in OAuth providers for remote sharing config')
        }
        return
      }
      const latest = this.getSettings()
      // The recheck just suspended on async work: if the local state moved on
      // (logout resync bumped the epoch, the manager was disposed, or the user
      // changed settings and advanced `configVersion`), this remote patch is
      // stale. `>=` matters: a concurrent local write can advance
      // configVersion to exactly `version` without bumping the epoch, and this
      // expired patch must not overwrite it. Returning here means we never
      // write an outdated `configVersion` back over the newer local one, and
      // never sync/connect on it.
      if (this.authEpoch !== startEpoch || this.disposed || readConfigVersion(latest) >= version) {
        return
      }
      if (recheck.signedIn.length === 0) {
        // Signed out between the two probes: only the remote 'enable' intent is
        // refused. The version bump below is still recorded so the remote side
        // converges instead of retrying the same generation forever.
        effectiveEnabled = false
      }
    }

    const patch: Partial<SharingSettings> = {
      enabled: effectiveEnabled,
      pausedProviders,
      excludedModels: desiredExcluded,
      configVersion: version,
      ...(desiredLimits !== undefined ? { providerLimits: desiredLimits } : {}),
      ...(autoPauseChanged ? { providerAutoPause } : {}),
    }
    this.setSettings(patch)

    if (!effectiveEnabled) {
      if (this.autoResumeTimer) {
        clearTimeout(this.autoResumeTimer)
        this.autoResumeTimer = null
      }
      await this.stopAndDrain(8000).catch(() => {})
    } else {
      this.draining = false
      this.backendDisabled = false
      await this.ensureCachedServerStatus()
      await this.rebuildMappings().catch(() => {})
      if (
        this.getSettings().enabled === true &&
        this.authEpoch === startEpoch &&
        !this.disposed &&
        !this.draining
      ) {
        try {
          await this.sync({ enabled: true, _skipReconcile: true })
        } catch (err) {
          this.lastError = sanitizeOAuthError(err instanceof Error ? err.message : String(err))
        }
        if (
          this.getSettings().enabled === true &&
          this.authEpoch === startEpoch &&
          !this.disposed &&
          !this.draining &&
          !this.wsOpened &&
          !this.ws
        ) {
          await this.connect().catch(() => {})
        }
      }
      if (this.autoResumeSchedulerActive && !this.disposed && !this.suspended) this.scheduleNextAutoResume()
    }
    const status = await this.getStatus().catch(() => undefined)
    if (status) this.emit(status)
  }

  async setProviderLimits(providerId: string, limits: ProviderSharingLimits): Promise<FatiaoSharingStatusSnapshot> {
    if (!isEligibleProviderId(providerId)) {
      throw new Error(`Unknown or ineligible sharing provider: ${providerId}`)
    }
    const bounds = providerLimitBounds(providerId)
    const maxConcurrency = limits?.maxConcurrency
    const maxRpm = limits?.maxRpm
    if (
      typeof maxConcurrency !== 'number' ||
      !Number.isInteger(maxConcurrency) ||
      maxConcurrency < bounds.minConcurrency ||
      maxConcurrency > bounds.maxConcurrency
    ) {
      throw new Error(`maxConcurrency must be an integer between ${bounds.minConcurrency} and ${bounds.maxConcurrency}`)
    }
    if (
      typeof maxRpm !== 'number' ||
      !Number.isInteger(maxRpm) ||
      maxRpm < bounds.minRpm ||
      maxRpm > bounds.maxRpm
    ) {
      throw new Error(`maxRpm must be an integer between ${bounds.minRpm} and ${bounds.maxRpm}`)
    }
    const epoch = this.authEpoch
    const current = this.getSettings()
    const providerLimits = {
      ...(current.providerLimits ?? {}),
      [providerId]: { maxConcurrency, maxRpm },
    }
    this.setSettings({ providerLimits, configVersion: this.nextConfigVersion(current) })
    if (current.enabled === true) {
      if (await this.checkLiveSharingForSync(epoch)) {
        try { await this.sync({ enabled: true }) } catch (err) {
          this.lastError = sanitizeOAuthError(err instanceof Error ? err.message : String(err))
        }
      }
    }
    const status = await this.getStatus()
    this.emit(status)
    return status
  }

  /**
   * Persist one provider's opt-out blacklist (canonical model ids). Blacklist
   * semantics: only explicitly listed models stop sharing; newly discovered
   * sharable models stay shared. Excluding EVERY mapped model auto-pauses the
   * provider (and syncs immediately) just like manually pausing it.
   */
  async setProviderExcludedModels(providerId: string, excludedModels: string[]): Promise<FatiaoSharingStatusSnapshot> {
    if (providerId === 'fatiaoai-oauth' || !isEligibleProviderId(providerId)) {
      throw new Error(`Unknown or ineligible sharing provider: ${providerId}`)
    }
    if (this.mappings.length === 0) {
      await this.ensureCachedServerStatus()
      await this.rebuildMappings().catch(() => {})
    }
    const sanitized: string[] = []
    const seen = new Set<string>()
    for (const raw of Array.isArray(excludedModels) ? excludedModels : []) {
      if (typeof raw !== 'string') continue
      const trimmed = raw.trim()
      if (trimmed.length === 0 || trimmed.length > 200) continue
      if (/[\u0000-\u001f\u007f]/.test(trimmed)) continue
      const key = canonicalModelKey(trimmed)
      if (seen.has(key)) continue
      seen.add(key)
      sanitized.push(trimmed)
      if (sanitized.length >= 200) break
    }
    const epoch = this.authEpoch
    const current = this.getSettings()
    const nextExcludedModels: Record<string, string[]> = { ...(current.excludedModels ?? {}) }
    if (sanitized.length === 0) delete nextExcludedModels[providerId]
    else nextExcludedModels[providerId] = sanitized
    const nextSettings: SharingSettings = { ...current, excludedModels: nextExcludedModels }
    const providerMappings = this.mappings.filter((m) => m.adapterId === providerId)
    const autoPaused =
      providerMappings.length > 0 &&
      providerMappings.every((m) => this.isModelExcluded(nextSettings, providerId, m.catalogModelId))
    const pausedProviders: Record<string, boolean> = { ...(current.pausedProviders ?? {}) }
    const nextConfigVersion = this.nextConfigVersion(current)
    if (autoPaused) {
      pausedProviders[providerId] = true
      this.clearProviderAutoPause(providerId)
      this.autoPauseReasons.delete(providerId)
      this.providerCooldowns.delete(providerId)
      this.providerPoolCooldowns.delete(providerId)
      this.setSettings({ excludedModels: nextExcludedModels, pausedProviders, configVersion: nextConfigVersion })
      if (this.autoResumeSchedulerActive && !this.disposed && !this.suspended) this.scheduleNextAutoResume()
    } else {
      this.setSettings({ excludedModels: nextExcludedModels, configVersion: nextConfigVersion })
    }
    if (current.enabled === true) {
      if (await this.checkLiveSharingForSync(epoch)) {
        try { await this.sync({ enabled: true }) } catch (err) {
          this.lastError = sanitizeOAuthError(err instanceof Error ? err.message : String(err))
        }
      }
    } else if (autoPaused) {
      try { await this.sync({ enabled: false }) } catch (err) {
        this.lastError = sanitizeOAuthError(err instanceof Error ? err.message : String(err))
      }
    }
    const status = await this.getStatus()
    this.emit(status)
    return status
  }

  /** Alias used by newer web-console sync callers. */
  async setExcludedModels(providerId: string, excludedModels: string[]): Promise<FatiaoSharingStatusSnapshot> {
    return this.setProviderExcludedModels(providerId, excludedModels)
  }

  /** Toggle one model in a provider's exclusion blacklist. */
  async setModelEnabled(
    providerIdOrOpts: string | { providerId: string; modelId: string; enabled: boolean },
    modelId?: string,
    enabled?: boolean,
  ): Promise<FatiaoSharingStatusSnapshot> {
    const providerId = typeof providerIdOrOpts === 'string' ? providerIdOrOpts : providerIdOrOpts.providerId
    const targetModelId = typeof providerIdOrOpts === 'string' ? modelId : providerIdOrOpts.modelId
    const targetEnabled = typeof providerIdOrOpts === 'string' ? enabled : providerIdOrOpts.enabled
    if (!targetModelId || !targetModelId.trim()) throw new Error('modelId is required')
    if (providerId === 'fatiaoai-oauth' || !isEligibleProviderId(providerId)) {
      throw new Error(`Unknown or ineligible sharing provider: ${providerId}`)
    }
    const current = this.getSettings()
    const existing = current.excludedModels?.[providerId] ?? []
    const targetKey = canonicalModelKey(targetModelId)
    const kept = existing.filter((m) => canonicalModelKey(m) !== targetKey)
    const next = targetEnabled === false ? [...kept, targetModelId.trim()] : kept
    return this.setProviderExcludedModels(providerId, next)
  }

  /** Re-enabling a provider whose every mapped model was excluded restores all models. */
  private clearExcludedIfAllMatchedExcluded(providerId: string): boolean {
    const settings = this.getSettings()
    const providerMappings = this.mappings.filter((m) => m.adapterId === providerId)
    if (providerMappings.length === 0) return false
    if (!providerMappings.every((m) => this.isModelExcluded(settings, providerId, m.catalogModelId))) return false
    const excludedModels: Record<string, string[]> = { ...(settings.excludedModels ?? {}) }
    if (!Object.prototype.hasOwnProperty.call(excludedModels, providerId)) return false
    delete excludedModels[providerId]
    this.setSettings({ excludedModels })
    return true
  }

  async handleChatgptObservation(obs: ChatgptObservation): Promise<void> {
    if (!this.chatgptDowngradeEnabled()) return
    const epoch = this.authEpoch
    const current = this.getSettings()
    const existing = current.chatgptDowngrade
    const prevDowngraded = existing?.downgraded === true
    if (obs.kind === 'downgraded') {
      const next: ChatgptDowngradeStatus = {
        downgraded: true,
        ...(obs.requestedModel ? { requestedModel: obs.requestedModel } : {}),
        ...(obs.actualModel ? { actualModel: obs.actualModel } : {}),
        ...(obs.reason ? { reason: obs.reason } : {}),
        detectedAt: obs.observedAt,
        source: obs.source,
        ...(existing?.lastProbeAt ? { lastProbeAt: existing.lastProbeAt } : {}),
        ...(existing?.probeCooldownUntil ? { probeCooldownUntil: existing.probeCooldownUntil } : {}),
        ...(existing?.lastAutoProbeAt ? { lastAutoProbeAt: existing.lastAutoProbeAt } : {}),
      }
      // Issue #109: downgrade keeps the provider switch ON (standby
      // `state: 'downgraded'`); preserve whatever pausedProviders held.
      this.setSettings({ chatgptDowngrade: next })
      if (current.enabled === true) {
        if (await this.checkLiveSharingForSync(epoch)) {
          try { await this.sync({ enabled: true }) } catch (err) {
            this.lastError = sanitizeOAuthError(err instanceof Error ? err.message : String(err))
          }
        }
      }
      if (prevDowngraded !== true) {
        try { this.deps.onChatgptDowngradeChanged?.(true) } catch {}
      }
      const status = await this.getStatus()
      this.emit(status)
      return
    }
    if (prevDowngraded === true) {
      const next: ChatgptDowngradeStatus = { ...current.chatgptDowngrade, downgraded: false }
      this.setSettings({ chatgptDowngrade: next })
      try { this.deps.onChatgptDowngradeChanged?.(false) } catch {}
      if (current.enabled === true && (current.pausedProviders ?? {})['chatgpt-api'] !== true) {
        if (await this.checkLiveSharingForSync(epoch)) {
          await this.ensureCachedServerStatus()
          await this.rebuildMappings().catch(() => {})
          const stillLive = (): boolean =>
            this.getSettings().enabled === true &&
            this.authEpoch === epoch &&
            !this.disposed &&
            !this.draining &&
            !this.suspended
          if (stillLive()) {
            try {
              await this.sync({ enabled: true })
            } catch (err) {
              this.lastError = sanitizeOAuthError(err instanceof Error ? err.message : String(err))
            }
          }
          if (stillLive() && !this.wsOpened && !this.ws) void this.connect().catch(() => {})
          if (stillLive()) {
            this.emitLifecycleEvent('provider_resumed', 'info', 'chatgpt_recovered', { adapter_id: 'chatgpt-api' })
          }
        }
      }
      const status = await this.getStatus()
      this.emit(status)
    }
  }

  private executeChatgptProbe(): Promise<ChatgptProbeResult> {
    if (this.chatgptProbeInFlight) return this.chatgptProbeInFlight
    const probe = this.deps.runChatgptProbe
    if (!probe) return Promise.reject(new Error('ChatGPT probe unavailable'))
    const run = Promise.resolve()
      .then(() => probe())
      .finally(() => {
        if (this.chatgptProbeInFlight === run) this.chatgptProbeInFlight = null
      })
    this.chatgptProbeInFlight = run
    return run
  }

  startChatgptAutoProbeScheduler(): void {
    if (this.disposed) return
    this.autoProbeSchedulerActive = true
    this.scheduleChatgptAutoProbe()
  }

  stopChatgptAutoProbeScheduler(): void {
    this.autoProbeSchedulerActive = false
    if (this.autoProbeTimer) {
      clearTimeout(this.autoProbeTimer)
      this.autoProbeTimer = null
    }
  }

  getNextChatgptAutoProbeDelayMs(now = this.now()): number {
    const lastAutoProbeAt = this.getSettings().chatgptDowngrade?.lastAutoProbeAt
    const intervalMs = this.autoProbeIntervalMs()
    if (typeof lastAutoProbeAt === 'string' && lastAutoProbeAt.trim() !== '') {
      const lastMs = Date.parse(lastAutoProbeAt)
      if (Number.isFinite(lastMs)) {
        const elapsed = now - lastMs
        if (elapsed >= intervalMs) return 0
        if (elapsed < 0) return intervalMs
        return intervalMs - elapsed
      }
    }
    return 0
  }

  private scheduleChatgptAutoProbe(overrideDelayMs?: number): void {
    if (this.autoProbeTimer) {
      clearTimeout(this.autoProbeTimer)
      this.autoProbeTimer = null
    }
    if (!this.autoProbeSchedulerActive || this.disposed || this.suspended || !this.deps.runChatgptProbe) return
    if (!this.chatgptDowngradeEnabled()) return
    const dueIn = overrideDelayMs !== undefined ? Math.max(0, overrideDelayMs) : this.getNextChatgptAutoProbeDelayMs()
    const initialDelayMs = Math.max(0, this.deps.autoProbeInitialDelayMs ?? 30_000)
    const delay = overrideDelayMs !== undefined ? dueIn : (dueIn === 0 ? initialDelayMs : dueIn)
    const waitMs = Math.min(delay, 2_147_000_000)
    this.autoProbeTimer = setTimeout(() => {
      this.autoProbeTimer = null
      void this.runScheduledChatgptProbeIfDue().catch(() => {})
    }, waitMs)
    this.autoProbeTimer.unref?.()
  }

  async runScheduledChatgptProbeIfDue(): Promise<{ ran: boolean; skippedReason?: string; result?: ChatgptProbeResult }> {
    if (this.disposed || this.suspended || !this.deps.runChatgptProbe) return { ran: false, skippedReason: 'inactive' }
    if (!this.chatgptDowngradeEnabled()) return { ran: false, skippedReason: 'disabled' }
    const providers = await this.deps.listProviders().catch(() => [] as SharingProviderSource[])
    const chatgpt = providers.find((p) => p.providerId === 'chatgpt-api')
    const intervalMs = this.autoProbeIntervalMs()
    if (!chatgpt?.signedIn) {
      if (this.autoProbeSchedulerActive && !this.disposed) this.scheduleChatgptAutoProbe(intervalMs)
      return { ran: false, skippedReason: 'signed_out' }
    }
    const dueIn = this.getNextChatgptAutoProbeDelayMs(this.now())
    if (dueIn > 0) {
      this.scheduleChatgptAutoProbe(dueIn)
      return { ran: false, skippedReason: 'not_due' }
    }
    let result: ChatgptProbeResult
    try {
      result = await this.executeChatgptProbe()
    } catch {
      this.scheduleChatgptAutoProbe(this.deps.autoProbeRetryDelayMs ?? 60 * 60 * 1000)
      return { ran: false, skippedReason: 'probe_error' }
    }
    const probedAt = new Date(this.now()).toISOString()
    const latest = this.getSettings()
    const stamped: ChatgptDowngradeStatus = {
      ...(latest.chatgptDowngrade ?? { downgraded: false }),
      lastAutoProbeAt: probedAt,
    }
    this.setSettings({ chatgptDowngrade: stamped })
    await this.handleChatgptObservation({
      kind: result.downgraded ? 'downgraded' : 'healthy',
      requestedModel: result.requestedModel,
      actualModel: result.actualModel,
      reason: result.reason,
      source: 'probe',
      observedAt: probedAt,
    })
    this.scheduleChatgptAutoProbe(intervalMs)
    return { ran: true, result }
  }

  async recheckChatgptDowngrade(opts?: { stillCurrent?: () => Promise<boolean> | boolean }): Promise<{
    status: FatiaoSharingStatusSnapshot
    downgraded: boolean
    requestedModel?: string
    actualModel?: string
    reason?: string
  }> {
    const now = this.now()
    const current = this.getSettings()
    const existing = current.chatgptDowngrade
    const cooldownMs = this.probeCooldownMs()
    const lastProbeMs = existing?.lastProbeAt ? Date.parse(existing.lastProbeAt) : NaN
    const storedUntilMs = existing?.probeCooldownUntil ? Date.parse(existing.probeCooldownUntil) : NaN
    let cooldownUntil = Number.isFinite(storedUntilMs) ? storedUntilMs : 0
    if (Number.isFinite(lastProbeMs)) cooldownUntil = Math.max(cooldownUntil, lastProbeMs + cooldownMs)
    if (now < cooldownUntil) {
      const remainingMs = cooldownUntil - now
      const seconds = Math.max(1, Math.ceil(remainingMs / 1000))
      const minutes = Math.max(1, Math.ceil(remainingMs / 60_000))
      throw new Error(`ChatGPT downgrade re-check on cooldown; retry in ${seconds}s (${minutes}m)`)
    }
    const result = await this.executeChatgptProbe()
    if (opts?.stillCurrent && !(await opts.stillCurrent())) {
      const err = new Error('ChatGPT control unavailable') as Error & { code?: string }
      err.code = 'CHATGPT_CONTROL_UNAVAILABLE'
      throw err
    }

    const lastProbeAt = new Date(now).toISOString()
    const probeCooldownUntil = new Date(now + cooldownMs).toISOString()
    const latest = this.getSettings()
    const stamped: ChatgptDowngradeStatus = {
      ...(latest.chatgptDowngrade ?? { downgraded: false }),
      lastProbeAt,
      probeCooldownUntil,
      ...(latest.chatgptDowngrade?.lastAutoProbeAt ? { lastAutoProbeAt: latest.chatgptDowngrade.lastAutoProbeAt } : {}),
    }
    this.setSettings({ chatgptDowngrade: stamped })
    await this.handleChatgptObservation({
      kind: result.downgraded ? 'downgraded' : 'healthy',
      requestedModel: result.requestedModel,
      actualModel: result.actualModel,
      reason: result.reason,
      source: 'probe',
      observedAt: lastProbeAt,
    })
    const status = await this.getStatus()
    this.emit(status)
    if (!opts?.stillCurrent && this.wsOpened && this.serverChatgptControlsSupported) {
      const settings = this.getSettings()
      const inventory = await this.buildReportedInventory(settings, settings.enabled === true)
      this.pushInventoryFrame(inventory)
    }
    return {
      status,
      downgraded: result.downgraded,
      requestedModel: result.requestedModel,
      actualModel: result.actualModel,
      reason: result.reason,
    }
  }

  async setEnabled(enabled: boolean): Promise<FatiaoSharingStatusSnapshot> {
    if (!enabled) {
      const current = this.getSettings()
      this.bumpAuthEpoch()
      this.setSettings({ enabled: false, configVersion: this.nextConfigVersion(current) })
      if (this.autoResumeTimer) { clearTimeout(this.autoResumeTimer); this.autoResumeTimer = null }
      await this.stopAndDrain(8000).catch(() => {})
      // stopAndDrain syncs enabled:false; if fatiao signed out sync throws — status still reflects local off.
      const s = await this.getStatus()
      this.emit(s)
      return s
    }
    const next = this.getSettings()
    const nextConfigVersion = this.nextConfigVersion(next)
    const now = this.now()
    const authEpoch = this.authEpoch
    const authState = await this.requireLiveSignedIn()
    const signedIn = authState.signedIn
    const pausedMap = { ...(next.pausedProviders ?? {}) }
    const origPausedMap = { ...(next.pausedProviders ?? {}) }
    const chatgptDowngraded = this.isChatgptDowngradeBlocking(next)
    const providerAutoPause = this.getProviderAutoPauseMap(next)
    const unavailableIds = new Set<string>()
    const allPausedBranch = signedIn.length > 0 && signedIn.every((p) => pausedMap[p.providerId] === true)
    const quotaWired =
      typeof this.deps.refreshProviderQuota === 'function' || typeof this.deps.getQuotaSnapshot === 'function'
    if (quotaWired) {
      const candidates = signedIn.filter((p) => {
        if (allPausedBranch) return true
        return pausedMap[p.providerId] !== true
      })
      if (candidates.length > 0) {
        const checks = await Promise.all(candidates.map(async (p) => {
          if (p.providerId === 'chatgpt-api' && chatgptDowngraded) {
            return { providerId: p.providerId, downgraded: true, avail: undefined as SharingQuotaAvailability | undefined }
          }
          return {
            providerId: p.providerId,
            downgraded: false,
            avail: await this.checkProviderQuotaForEnable(p.providerId),
          }
        }))
        let accepted = 0
        for (const { providerId, downgraded, avail } of checks) {
          if (downgraded) {
            pausedMap[providerId] = false
            delete providerAutoPause[providerId]
            this.autoPauseReasons.delete(providerId)
            this.providerCooldowns.delete(providerId)
            this.providerPoolCooldowns.delete(providerId)
            accepted += 1
            continue
          }
          if (!avail) continue
          if (avail.available) {
            accepted += 1
            pausedMap[providerId] = false
            delete providerAutoPause[providerId]
            this.autoPauseReasons.delete(providerId)
            this.providerCooldowns.delete(providerId)
            this.providerPoolCooldowns.delete(providerId)
          } else if (avail.reason === 'quota_exhausted') {
            const existing = providerAutoPause[providerId]
            const validAutoResumeAt =
              this.normalizeAutoResumeAt(avail.autoResumeAt, now) ??
              this.normalizeAutoResumeAt(existing?.autoResumeAt, now)
            providerAutoPause[providerId] = {
              reason: 'quota_exhausted',
              pausedAt: existing?.pausedAt ?? new Date(now).toISOString(),
              autoResumeEligible: true,
              ...(validAutoResumeAt
                ? { autoResumeAt: validAutoResumeAt }
                : { nextCheckAt: new Date(now + this.noResetQuotaRetryMs()).toISOString() }),
            }
            pausedMap[providerId] = false
            this.autoPauseReasons.set(providerId, 'quota_exhausted')
            this.providerCooldowns.delete(providerId)
            this.providerPoolCooldowns.delete(providerId)
            accepted += 1
          } else if (avail.reason === 'quota_unavailable') {
            unavailableIds.add(providerId)
            const existing = providerAutoPause[providerId]
            providerAutoPause[providerId] = {
              reason: 'quota_unavailable',
              pausedAt: existing?.pausedAt ?? new Date(now).toISOString(),
              autoResumeEligible: true,
              nextCheckAt: new Date(now + this.quotaUnavailableRetryMs()).toISOString(),
            }
            pausedMap[providerId] = false
            this.autoPauseReasons.set(providerId, 'quota_unavailable')
            this.providerCooldowns.delete(providerId)
            this.providerPoolCooldowns.delete(providerId)
          } else {
            pausedMap[providerId] = true
            providerAutoPause[providerId] = {
              reason: avail.reason,
              pausedAt: new Date(now).toISOString(),
              autoResumeEligible: false,
            }
            this.autoPauseReasons.set(providerId, avail.reason)
            this.providerCooldowns.delete(providerId)
            this.providerPoolCooldowns.delete(providerId)
          }
        }
        if (candidates.length > 0 && accepted === 0) {
          for (const id of unavailableIds) pausedMap[id] = origPausedMap[id] === true
          this.assertAuthEpoch(authEpoch)
          this.setSettings({ enabled: false, pausedProviders: pausedMap, providerAutoPause, configVersion: nextConfigVersion })
          const status = await this.getStatus()
          this.emit(status)
          throw new Error('E_SHARING_NO_ELIGIBLE_QUOTA: no signed-in provider has available quota for sharing')
        }
      }
    } else if (allPausedBranch) {
      // Unpause-all rule: if every signed-in provider is paused, unpause them.
      for (const p of signedIn) {
        pausedMap[p.providerId] = false
        delete providerAutoPause[p.providerId]
        this.autoPauseReasons.delete(p.providerId)
        this.providerCooldowns.delete(p.providerId)
        this.providerPoolCooldowns.delete(p.providerId)
      }
    }
    if (allPausedBranch) {
      for (const p of signedIn) {
        if (pausedMap[p.providerId] === false) this.clearExcludedIfAllMatchedExcluded(p.providerId)
      }
    }
    const latestAuth = await this.requireLiveSignedIn()
    this.assertAuthEpoch(authEpoch)
    const enabledByProvider = new Set(latestAuth.signedIn.map((p) => p.providerId))
    if (!signedIn.some((p) => enabledByProvider.has(p.providerId))) {
      throw new Error('E_SHARING_NO_SIGNED_IN_PROVIDER: no signed-in eligible third-party OAuth provider')
    }
    if (quotaWired) {
      this.setSettings({ enabled: true, pausedProviders: pausedMap, providerAutoPause, configVersion: nextConfigVersion })
    } else if (allPausedBranch) {
      this.setSettings({ enabled: true, pausedProviders: pausedMap, providerAutoPause, configVersion: nextConfigVersion })
    } else {
      this.setSettings({ enabled: true, configVersion: nextConfigVersion })
    }
    this.draining = false; this.disposed = false; this.suspended = false; this.backendDisabled = false
    await this.fetchServerStatus(true).catch(() => {})
    await this.rebuildMappings().catch(() => {})
    if (allPausedBranch) {
      for (const p of signedIn) {
        if (pausedMap[p.providerId] === false) this.clearExcludedIfAllMatchedExcluded(p.providerId)
      }
    }
    const canActivate = () =>
      this.getSettings().enabled === true &&
      this.authEpoch === authEpoch &&
      !this.disposed &&
      !this.draining
    if (!canActivate()) {
      const raced = await this.getStatus()
      this.emit(raced)
      return raced
    }
    try { await this.sync({ enabled: true }) } catch (err) { this.lastError = sanitizeOAuthError(err instanceof Error ? err.message : String(err)) }
    if (!canActivate()) {
      const raced = await this.getStatus()
      this.emit(raced)
      return raced
    }
    void this.connect().catch(() => {})
    this.scheduleNextAutoResume()
    const s = await this.getStatus()
    this.emit(s)
    return s
  }

  async setProviderPaused(providerId: string, paused: boolean): Promise<FatiaoSharingStatusSnapshot> {
    if (providerId === 'fatiaoai-oauth' || !isEligibleProviderId(providerId)) {
      throw new Error(`Unknown or ineligible sharing provider: ${providerId}`)
    }
    const epoch = this.authEpoch
    const current = this.getSettings()
    const syncAfterPause = async (enabled: boolean): Promise<void> => {
      if (enabled && this.getSettings().enabled === true) {
        if (!(await this.checkLiveSharingForSync(epoch))) return
        try { await this.sync({ enabled: true }) } catch (err) {
          this.lastError = sanitizeOAuthError(err instanceof Error ? err.message : String(err))
        }
        if (
          this.getSettings().enabled === true &&
          this.authEpoch === epoch &&
          !this.disposed &&
          !this.draining &&
          !this.wsOpened &&
          !this.ws
        ) {
          void this.connect().catch(() => {})
        }
        return
      }
      try { await this.sync({ enabled: false }) } catch {}
    }
    if (paused) {
      this.clearProviderAutoPause(providerId)
      this.autoPauseReasons.delete(providerId)
      this.providerCooldowns.delete(providerId)
      this.providerPoolCooldowns.delete(providerId)
      const latest = this.getSettings()
      const pausedProviders: Record<string, boolean> = { ...(latest.pausedProviders ?? {}), [providerId]: true }
      const enabled = latest.enabled === true
      this.setSettings({ enabled, pausedProviders, configVersion: this.nextConfigVersion(latest) })
      if (this.autoResumeSchedulerActive && !this.disposed && !this.suspended) this.scheduleNextAutoResume()
      await this.fetchServerStatus(true).catch(() => {})
      await this.rebuildMappings().catch(() => {})
      await syncAfterPause(enabled)
      const s = await this.getStatus()
      this.emit(s)
      return s
    }

    await this.requireLiveSignedIn(providerId)

    if (providerId === 'chatgpt-api' && this.isChatgptDowngradeBlocking(current)) {
      const latest = this.getSettings()
      const providerAutoPause = this.getProviderAutoPauseMap(latest)
      delete providerAutoPause[providerId]
      this.autoPauseReasons.delete(providerId)
      this.providerCooldowns.delete(providerId)
      this.providerPoolCooldowns.delete(providerId)
      const pausedProviders: Record<string, boolean> = { ...(latest.pausedProviders ?? {}) }
      pausedProviders[providerId] = false
      let enabled = latest.enabled === true
      if (!enabled) {
        const live = await this.requireLiveSignedIn(providerId)
        this.assertAuthEpoch(epoch)
        enabled = true
        const providers = live.providers
        for (const p of providers) {
          if (!this.isLiveSignedInSource(p) || p.providerId === providerId) continue
          if (pausedProviders[p.providerId] !== false) pausedProviders[p.providerId] = true
        }
      }
      this.clearExcludedIfAllMatchedExcluded(providerId)
      this.setSettings({ enabled, pausedProviders, providerAutoPause, configVersion: this.nextConfigVersion(latest) })
      if (this.autoResumeSchedulerActive && !this.disposed && !this.suspended) this.scheduleNextAutoResume()
      await this.fetchServerStatus(true).catch(() => {})
      await this.rebuildMappings().catch(() => {})
      this.clearExcludedIfAllMatchedExcluded(providerId)
      await syncAfterPause(enabled)
      const s = await this.getStatus()
      this.emit(s)
      return s
    }

    const check = await this.checkProviderQuotaForEnable(providerId)
    if (!check.available && check.reason === 'quota_exhausted') {
      const now = this.now()
      const latest = this.getSettings()
      const providerAutoPause = this.getProviderAutoPauseMap(latest)
      const existing = providerAutoPause[providerId]
      const validAutoResumeAt =
        this.normalizeAutoResumeAt(check.autoResumeAt, now) ??
        this.normalizeAutoResumeAt(existing?.autoResumeAt, now)
      providerAutoPause[providerId] = {
        reason: 'quota_exhausted',
        pausedAt: existing?.pausedAt ?? new Date(now).toISOString(),
        autoResumeEligible: true,
        ...(validAutoResumeAt
          ? { autoResumeAt: validAutoResumeAt }
          : { nextCheckAt: new Date(now + this.noResetQuotaRetryMs()).toISOString() }),
      }
      const pausedProviders: Record<string, boolean> = { ...(latest.pausedProviders ?? {}) }
      pausedProviders[providerId] = false
      this.autoPauseReasons.set(providerId, 'quota_exhausted')
      this.providerCooldowns.delete(providerId)
      this.providerPoolCooldowns.delete(providerId)
      let enabled = latest.enabled === true
      if (!enabled) {
        const live = await this.requireLiveSignedIn(providerId)
        this.assertAuthEpoch(epoch)
        enabled = true
        const providers = live.providers
        for (const p of providers) {
          if (!this.isLiveSignedInSource(p) || p.providerId === providerId) continue
          if (pausedProviders[p.providerId] !== false) pausedProviders[p.providerId] = true
        }
      }
      this.clearExcludedIfAllMatchedExcluded(providerId)
      this.setSettings({ enabled, pausedProviders, providerAutoPause, configVersion: this.nextConfigVersion(latest) })
      if (this.autoResumeSchedulerActive && !this.disposed && !this.suspended) this.scheduleNextAutoResume()
      await this.fetchServerStatus(true).catch(() => {})
      await this.rebuildMappings().catch(() => {})
      this.clearExcludedIfAllMatchedExcluded(providerId)
      await syncAfterPause(enabled)
      const status = await this.getStatus()
      this.emit(status)
      return status
    }
    if (!check.available) {
      const now = this.now()
      const latest = this.getSettings()
      const providerAutoPause = this.getProviderAutoPauseMap(latest)
      providerAutoPause[providerId] = {
        reason: check.reason,
        pausedAt: new Date(now).toISOString(),
        autoResumeEligible: false,
      }
      const pausedProviders: Record<string, boolean> = { ...(latest.pausedProviders ?? {}), [providerId]: true }
      this.autoPauseReasons.set(providerId, check.reason)
      this.providerCooldowns.delete(providerId)
      this.providerPoolCooldowns.delete(providerId)
      this.setSettings({ pausedProviders, providerAutoPause, configVersion: this.nextConfigVersion(latest) })
      if (latest.enabled === true) {
        if (await this.checkLiveSharingForSync(epoch)) {
          try { await this.sync({ enabled: true }) } catch {}
        }
      }
      if (this.autoResumeSchedulerActive && !this.disposed && !this.suspended) this.scheduleNextAutoResume()
      const status = await this.getStatus()
      this.emit(status)
      const suffix = check.autoResumeAt ? ` (resetsAt=${check.autoResumeAt})` : ''
      throw new Error(`${sharingErrorPrefixForReason(check.reason)}: ${sharingAutoPauseReasonMessage(check.reason)}${suffix}`)
    }

    const latest = this.getSettings()
    const providerAutoPause = this.getProviderAutoPauseMap(latest)
    delete providerAutoPause[providerId]
    const pausedProviders: Record<string, boolean> = { ...(latest.pausedProviders ?? {}) }
    pausedProviders[providerId] = false
    this.autoPauseReasons.delete(providerId)
    this.providerCooldowns.delete(providerId)
    this.providerPoolCooldowns.delete(providerId)
    let enabled = latest.enabled === true
    if (!enabled) {
      const live = await this.requireLiveSignedIn(providerId)
      this.assertAuthEpoch(epoch)
      enabled = true
      const providers = live.providers
      for (const p of providers) {
        if (!this.isLiveSignedInSource(p) || p.providerId === providerId) continue
        if (pausedProviders[p.providerId] !== false) pausedProviders[p.providerId] = true
      }
    }
    this.clearExcludedIfAllMatchedExcluded(providerId)
    this.setSettings({ enabled, pausedProviders, providerAutoPause, configVersion: this.nextConfigVersion(latest) })
    if (this.autoResumeSchedulerActive && !this.disposed && !this.suspended) this.scheduleNextAutoResume()
    // Re-sync immediately (models list reflects routing via paused map on server
    // side too); local routing reads settings live, so new dispatches stop now.
    await this.fetchServerStatus(true).catch(() => {})
    await this.rebuildMappings().catch(() => {})
    this.clearExcludedIfAllMatchedExcluded(providerId)
    await syncAfterPause(enabled)
    const s = await this.getStatus()
    this.emit(s)
    return s
  }

  private mergeGiftCardsPayload(payload: unknown): {
    giftCards: FatiaoSharingGiftCardItem[]
    activeCount: number
    maxActive: number
    minAmountUnits: string
    minAmountUsd: string
  } {
    const root = rec(payload)
    const data = rec(root.data)
    const src = Object.keys(data).length ? { ...root, ...data } : root
    const giftCards = parseGiftCardList(src.giftCards !== undefined || src.gift_cards !== undefined ? src : payload)
    const activeCount =
      optNum(src.activeCount ?? src.active_count) ?? giftCards.filter((g) => g.status === 'active').length
    const maxActive = optNum(src.maxActive ?? src.max_active) ?? this.cached?.earnings?.maxActiveGiftCards ?? 50
    const srcMinUsd = str(src.minAmountUsd ?? src.min_amount_usd)
    const srcMinUnits = str(src.minAmountUnits ?? src.min_amount_units)
    const minAmountUnits =
      srcMinUnits ??
      (srcMinUsd ? usdDecimalToUnits(srcMinUsd) ?? undefined : undefined) ??
      this.cached?.earnings?.minGiftCardUnits ??
      (this.cached?.earnings?.minGiftCardUsd
        ? usdDecimalToUnits(this.cached.earnings.minGiftCardUsd) ?? undefined
        : undefined) ??
      DEFAULT_MIN_GIFT_CARD_UNITS.toString()
    const minAmountUsd =
      srcMinUsd ??
      (srcMinUnits ? unitsToUsd8(srcMinUnits) ?? undefined : undefined) ??
      this.cached?.earnings?.minGiftCardUsd ??
      DEFAULT_MIN_GIFT_CARD_USD
    const base: CachedStatus = this.cached ?? {
      sharableModels: [],
      earnings: null,
      payouts: [],
      transfers: [],
      giftCards: [],
    }
    const earnings = base.earnings
      ? {
          ...base.earnings,
          activeGiftCardCount: activeCount,
          minGiftCardUnits: minAmountUnits,
          minGiftCardUsd: minAmountUsd,
          maxActiveGiftCards: maxActive,
        }
      : base.earnings
    this.cached = { ...base, giftCards, earnings }
    return { giftCards, activeCount, maxActive, minAmountUnits, minAmountUsd }
  }

  private resolveMinGiftCardUnits(): bigint {
    const cachedUnits = this.cached?.earnings?.minGiftCardUnits?.trim()
    if (cachedUnits && /^\d+$/.test(cachedUnits)) {
      const parsed = BigInt(cachedUnits)
      if (parsed > 0n) return parsed
    }
    const cachedUsd = this.cached?.earnings?.minGiftCardUsd
    if (cachedUsd) {
      const parsedUsd = usdDecimalToUnits(cachedUsd)
      if (parsedUsd !== null) {
        const parsed = BigInt(parsedUsd)
        if (parsed > 0n) return parsed
      }
    }
    return DEFAULT_MIN_GIFT_CARD_UNITS
  }

  async listGiftCards(): Promise<{
    giftCards: FatiaoSharingGiftCardItem[]
    activeCount: number
    maxActive: number
    minAmountUnits: string
    minAmountUsd: string
    status: FatiaoSharingStatusSnapshot
  }> {
    const res = await this.apiFetch('/v2/provider/gift-cards?limit=50', { method: 'GET' })
    const payload = await res.json().catch(() => null)
    if (!res.ok) throw new Error(extractApiError(payload, `gift cards failed: ${res.status}`))
    const merged = this.mergeGiftCardsPayload(payload)
    const status = await this.getStatus()
    this.emit(status)
    return { ...merged, status }
  }

  async createGiftCard(params: {
    amountUsd: string
    note?: string
    idempotencyKey?: string
  }): Promise<{ giftCard: FatiaoSharingGiftCardItem; replayed: boolean; status: FatiaoSharingStatusSnapshot }> {
    const units = usdDecimalToUnits(params.amountUsd)
    const minUnits = this.resolveMinGiftCardUnits()
    if (!units || BigInt(units) < minUnits) throw new Error('Invalid gift card amount')
    const trimmedNote = (params.note ?? '').trim()
    if (trimmedNote.length > 120) throw new Error('Gift card note must be 120 characters or fewer')
    const idempotencyKey = params.idempotencyKey?.trim() || randomUUID()
    const body = {
      amountUnits: units,
      idempotencyKey,
      ...(trimmedNote ? { note: trimmedNote } : {}),
    }
    const res = await this.apiFetch('/v2/provider/gift-cards', {
      method: 'POST',
      body: JSON.stringify(body),
    })
    const payload = await res.json().catch(() => null)
    if (!res.ok) throw new Error(extractApiError(payload, `gift card creation failed: ${res.status}`))
    const root = rec(payload)
    const data = rec(root.data)
    const src = Object.keys(data).length ? { ...root, ...data } : root
    const giftCard = parseGiftCard(src.giftCard ?? src.gift_card ?? payload)
    if (!giftCard) throw new Error('Invalid gift card response')
    const replayed = src.replayed === true
    const status = await this.getStatus({ refresh: true })
    this.emit(status)
    return { giftCard, replayed, status }
  }

  async deleteGiftCard(params: {
    id: string
  }): Promise<{
    giftCard: FatiaoSharingGiftCardItem
    refundedUnits: string
    refundedUsd: string
    replayed: boolean
    status: FatiaoSharingStatusSnapshot
  }> {
    const id = (params.id ?? '').trim()
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
      throw new Error('Invalid gift card id')
    }
    const res = await this.apiFetch(`/v2/provider/gift-cards/${encodeURIComponent(id)}`, { method: 'DELETE' })
    const payload = await res.json().catch(() => null)
    if (!res.ok) throw new Error(extractApiError(payload, `gift card delete failed: ${res.status}`))
    const root = rec(payload)
    const data = rec(root.data)
    const src = Object.keys(data).length ? { ...root, ...data } : root
    const giftCard = parseGiftCard(src.giftCard ?? src.gift_card ?? payload)
    if (!giftCard) throw new Error('Invalid gift card response')
    const refundedUnits = str(src.refundedUnits ?? src.refunded_units) ?? '0'
    const refundedUsd = usdStr(src.refundedUsd ?? src.refunded_usd ?? '0')
    const replayed = src.replayed === true
    const status = await this.getStatus({ refresh: true })
    this.emit(status)
    return { giftCard, refundedUnits, refundedUsd, replayed, status }
  }

  async sendPayoutAddressCode(params: { email?: string; destinationAddress?: string }): Promise<{ email: string; willBindEmail: boolean; cooldownSeconds: number }> {
    const email = (params.email ?? '').trim()
    const destinationAddress = (params.destinationAddress ?? '').trim()
    const body: Record<string, unknown> = {}
    if (email) body.email = email
    if (destinationAddress) body.destination_address = destinationAddress
    const res = await this.apiFetch('/api/base/payout-address/code', {
      method: 'POST',
      body: JSON.stringify(body),
    })
    const payload = await res.json().catch(() => null)
    if (!res.ok) throw new Error(extractApiError(payload, `send payout address code failed: ${res.status}`))
    const root = rec(payload)
    const data = rec(root.data)
    const src = Object.keys(data).length ? { ...root, ...data } : root
    const resolvedEmail = str(src.email) ?? email
    const willBindEmail = src.willBindEmail === true || src.will_bind_email === true
    const cooldownSeconds = optNum(src.cooldownSeconds ?? src.cooldown_seconds) ?? 60
    return { email: resolvedEmail, willBindEmail, cooldownSeconds }
  }

  async setPayoutAddress(params: { destinationAddress: string; code: string; email?: string }): Promise<{ payoutAddress: string; payoutAddressUpdatedAt: string | null; boundEmail: string | null; emailBound: boolean; emailNewlyBound: boolean; status: FatiaoSharingStatusSnapshot }> {
    const destinationAddress = (params.destinationAddress ?? '').trim()
    if (!destinationAddress) throw new Error('destinationAddress is required')
    const code = (params.code ?? '').trim()
    if (!code) throw new Error('code is required')
    const email = (params.email ?? '').trim()
    const res = await this.apiFetch('/api/base/payout-address', {
      method: 'PUT',
      body: JSON.stringify({ destination_address: destinationAddress, code, ...(email ? { email } : {}) }),
    })
    const payload = await res.json().catch(() => null)
    if (!res.ok) throw new Error(extractApiError(payload, `set payout address failed: ${res.status}`))
    const meta = parsePayoutAddressMeta(payload)
    const emailMeta = parseEmailMeta(payload)
    const payoutAddress = meta.payoutAddress ?? destinationAddress
    const payoutAddressUpdatedAt = meta.payoutAddressUpdatedAt ?? null
    const emailNewlyBound = (() => {
      const root = rec(payload)
      const data = rec(root.data)
      const src = Object.keys(data).length ? { ...root, ...data } : root
      return src.emailNewlyBound === true || src.email_newly_bound === true
    })()
    const base: CachedStatus = this.cached ?? {
      sharableModels: [],
      earnings: null,
      payouts: [],
      transfers: [],
      giftCards: [],
    }
    const boundEmail =
      emailMeta.boundEmail !== undefined ? emailMeta.boundEmail : base.boundEmail ?? (email || null)
    const emailBound = emailMeta.emailBound !== undefined ? emailMeta.emailBound : Boolean(boundEmail)
    this.cached = { ...base, payoutAddress, payoutAddressUpdatedAt, boundEmail, emailBound }
    if (emailNewlyBound) { try { await this.deps.refreshFatiaoQuota?.() } catch {} }
    const status = await this.getStatus({ refresh: true })
    this.emit(status)
    return { payoutAddress, payoutAddressUpdatedAt, boundEmail, emailBound, emailNewlyBound, status }
  }

  async requestPayout(params: { amountUsd: string; destinationAddress?: string; idempotencyKey?: string }): Promise<{ payout: FatiaoSharingPayoutItem; replayed: boolean; status: FatiaoSharingStatusSnapshot }> {
    // Base USDC carries 6 decimal places; reject excess precision BEFORE any
    // HTTP request so the backend guardrail is never hit by the desktop.
    if (hasExcessUsdcPrecision(params.amountUsd)) {
      throw new Error('E_INVALID_PAYOUT_PRECISION: Base USDC payout amount must have at most 6 decimal places')
    }
    const units = usdcDecimalToUnits(params.amountUsd)
    if (!units || units === '0') throw new Error('Invalid payout amount')
    const destinationAddress = (params.destinationAddress ?? this.cached?.payoutAddress ?? '').trim()
    const idempotencyKey = params.idempotencyKey?.trim() || randomUUID()
    const body = {
      gross_units: units,
      idempotency_key: idempotencyKey,
      ...(destinationAddress ? { destination_address: destinationAddress } : {}),
    }
    const res = await this.apiFetch('/api/base/payouts', {
      method: 'POST',
      body: JSON.stringify(body),
    })
    const payload = await res.json().catch(() => null)
    if (!res.ok) throw new Error(extractApiError(payload, `payout failed: ${res.status}`))
    const root = rec(payload); const data = rec(root.data)
    const payoutRaw = root.payout ?? data.payout ?? payload
    const chainId = this.cached?.earnings?.payoutChainId
    const payout = parsePayout(payoutRaw, chainId) ?? {
      id: str(rec(payoutRaw).id) ?? idempotencyKey,
      status: 'queued',
      asset: 'USDC',
      chain: 'base',
      ...(typeof chainId === 'number' ? { chainId } : {}),
      destinationAddress,
      grossUsd: params.amountUsd,
      netUsd: params.amountUsd,
      txHash: null,
      failureReason: null,
      createdAt: '',
      completedAt: null,
    }
    const replayed = root.replayed === true || data.replayed === true
    const status = await this.getStatus({ refresh: true })
    this.emit(status)
    return { payout, replayed, status }
  }

  async transferToBalance(params: { amountUsd: string; idempotencyKey?: string }): Promise<{ transfer: FatiaoSharingTransferItem; replayed: boolean; buyerAvailableUsd: string; status: FatiaoSharingStatusSnapshot }> {
    const units = usdDecimalToUnits(params.amountUsd)
    if (!units || units === '0') throw new Error('Invalid transfer amount')
    const idempotencyKey = params.idempotencyKey?.trim() || randomUUID()
    const res = await this.apiFetch('/v2/provider/earnings/transfer-to-balance', {
      method: 'POST',
      body: JSON.stringify({ amountUnits: units, idempotencyKey }),
    })
    const payload = await res.json().catch(() => null)
    if (!res.ok) throw new Error(extractApiError(payload, `transfer failed: ${res.status}`))
    const root = rec(payload); const data = rec(root.data)
    const src = { ...root, ...data }
    const transferRaw = src.transfer ?? payload
    const transfer = parseTransfer(transferRaw) ?? { id: str(rec(transferRaw).id) ?? idempotencyKey, amountUnits: units, amountUsd: params.amountUsd, createdAt: '' }
    const replayed = src.replayed === true
    const buyerAvailableUsd = usdStr(src.buyerAvailableUsd ?? src.buyer_available_usd ?? src.availableUsd ?? rec(src.balance).availableUsd ?? '0')
    try { await this.deps.refreshFatiaoQuota?.() } catch {}
    const status = await this.getStatus({ refresh: true })
    this.emit(status)
    return { transfer, replayed, buyerAvailableUsd, status }
  }

  /** Test/inspection seams. */
  getMappings(): readonly SharableModelMapping[] { return this.mappings }
  async deleteNodeSecretForLogout(): Promise<void> {
    this.bumpAuthEpoch()
    await this.stopAndDrain(2000).catch(() => {})
    this.lastSyncedModelsSig = null
    this.setSettings({ enabled: false, deviceId: undefined })
    await this.deleteNodeSecret()
    const s = await this.getStatus().catch(() => undefined)
    if (s) this.emit(s)
  }
}

export function createSharingManager(deps: SharingManagerDeps): SharingManager {
  return new SharingManager(deps)
}
export type { NativeApi, RelayVendor }
