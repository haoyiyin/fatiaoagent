#!/usr/bin/env node
/**
 * Free-model ads UI selfcheck.
 *
 * Run:
 *   node --import tsx apps/desktop/src/renderer/src/chat/freeModelAds.selfcheck.mjs
 *
 * Why this gate exists:
 *   - Only a free Fatiao AI subscription model may show free-model sponsor ads,
 *     and the exhausted banner must offer a paid fallback that never selects a
 *     free option or another provider.
 *   - Viewability must be an IAB-style continuous timer (>= ratio + visible +
 *     focused for >= threshold) and fire at most once.
 *   - Client-side ad snippets are defense-in-depth and must scrub credentials.
 *   - The new components must stay emoji-free, listener-free (no document
 *     keydown owner) and free of static Modal.confirm calls.
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { t, MESSAGE_KEYS } from '../i18n/i18n.ts'
import { isDailyLimitErrorRow } from './errorRetry.ts'
import {
  createViewabilityTracker,
  deriveWeeklyQuotaProgress,
  formatShortDateYmd,
  getFatiaoAdsApi,
  isEligibleFatiaoFreeModel,
  isSafeExternalAdUrl,
  latestPromptAndReply,
  pickAlternativePaidFatiaoModel,
  sanitizeClientAdSnippet,
  unwrapIpcResult,
} from './freeModelAdsModel.ts'

const here = dirname(fileURLToPath(import.meta.url))
let checks = 0
let failed = 0
function check(cond, label) {
  checks++
  if (cond) console.log('PASS:', label)
  else {
    failed++
    console.error('FAIL:', label)
  }
}

// ── 1. Eligibility: only fatiaoai-oauth + explicitly free option ────────────
{
  const freeOpt = {
    providerId: 'fatiaoai-oauth',
    modelId: 'deepseek-v4.1-flash-free',
    discountMeta: { isFree: true },
    badge: { tone: 'free' },
  }
  const paidOpt = {
    providerId: 'fatiaoai-oauth',
    modelId: 'deepseek-v4.1-flash',
    discountMeta: { isFree: false },
    badge: { tone: 'discount' },
  }
  const badgeOnlyFree = {
    providerId: 'fatiaoai-oauth',
    modelId: 'free-badge-model',
    badge: { tone: 'free' },
  }
  const options = [freeOpt, paidOpt, badgeOnlyFree]

  check(
    isEligibleFatiaoFreeModel(
      { providerId: 'fatiaoai-oauth', modelId: 'deepseek-v4.1-flash-free' },
      options,
    ),
    'free fatiaoai-oauth model is eligible',
  )
  check(
    isEligibleFatiaoFreeModel({ providerId: 'fatiaoai-oauth', modelId: 'free-badge-model' }, options),
    'badge tone=free is eligible',
  )
  check(
    !isEligibleFatiaoFreeModel(
      { providerId: 'fatiaoai-oauth', modelId: 'deepseek-v4.1-flash' },
      options,
    ),
    'paid fatiaoai-oauth model is NOT eligible',
  )
  check(
    !isEligibleFatiaoFreeModel(
      { providerId: 'openai', modelId: 'deepseek-v4.1-flash-free' },
      [{ ...freeOpt, providerId: 'openai' }],
    ),
    'openai provider is NOT eligible',
  )
  check(
    !isEligibleFatiaoFreeModel(
      { providerId: 'anthropic', modelId: 'deepseek-v4.1-flash-free' },
      [{ ...freeOpt, providerId: 'anthropic' }],
    ),
    'anthropic provider is NOT eligible',
  )
  check(
    !isEligibleFatiaoFreeModel(
      { providerId: 'deepseek-oauth', modelId: 'deepseek-v4.1-flash-free' },
      [{ ...freeOpt, providerId: 'deepseek-oauth' }],
    ),
    'other OAuth provider is NOT eligible',
  )
  check(
    !isEligibleFatiaoFreeModel(
      { providerId: 'custom_deepseek', modelId: 'deepseek-v4.1-flash-free' },
      [freeOpt],
    ),
    'custom model is NOT eligible',
  )
  check(
    !isEligibleFatiaoFreeModel(
      { providerId: 'fatiaoai-oauth', modelId: 'not-in-options' },
      options,
    ),
    'missing option is NOT eligible',
  )
  check(!isEligibleFatiaoFreeModel(null, options), 'null model is NOT eligible')
  check(
    !isEligibleFatiaoFreeModel({ providerId: 'fatiaoai-oauth', modelId: 'free-badge-model' }, [
      { providerId: 'fatiaoai-oauth', modelId: 'free-badge-model', discountMeta: { isFree: false }, badge: {} },
    ]),
    'option with isFree false and no free badge is NOT eligible',
  )
}

// ── 2. Paid fallback picker ─────────────────────────────────────────────────
{
  const options = [
    {
      providerId: 'fatiaoai-oauth',
      modelId: 'deepseek-v4.1-flash-free',
      label: 'DeepSeek free',
      discountMeta: { isFree: true },
    },
    {
      providerId: 'openai',
      modelId: 'gpt-5',
      label: 'GPT-5',
      discountMeta: { isFree: false },
    },
    {
      providerId: 'fatiaoai-oauth',
      modelId: 'glm-5',
      label: 'GLM 5',
      discountMeta: { isFree: false },
    },
    {
      providerId: 'fatiaoai-oauth',
      modelId: 'deepseek-v4.1-flash',
      label: 'DeepSeek Flash',
      discountMeta: { isFree: false },
    },
  ]
  const preferred = pickAlternativePaidFatiaoModel('deepseek-v4.1-flash-free', options)
  check(
    preferred?.providerId === 'fatiaoai-oauth' &&
      preferred?.modelId === 'deepseek-v4.1-flash' &&
      preferred?.label === 'DeepSeek Flash',
    'prefers matching paid model after stripping -free suffix',
  )
  const preferredUpper = pickAlternativePaidFatiaoModel('DeepSeek-V4.1-Flash-FREE', options)
  check(
    preferredUpper?.modelId === 'deepseek-v4.1-flash',
    'suffix strip and match are case-insensitive',
  )

  const fallbackOptions = options.filter((o) => o.modelId !== 'deepseek-v4.1-flash')
  const fallback = pickAlternativePaidFatiaoModel('deepseek-v4.1-flash-free', fallbackOptions)
  check(
    fallback?.modelId === 'glm-5',
    'falls back to first paid Fatiao AI model (ignoring other providers)',
  )

  const onlyOther = options.filter((o) => o.providerId !== 'fatiaoai-oauth')
  check(
    pickAlternativePaidFatiaoModel('deepseek-v4.1-flash-free', onlyOther) === null,
    'returns null when no paid Fatiao AI model exists',
  )
  check(
    pickAlternativePaidFatiaoModel('x-free', options.filter((o) => o.discountMeta?.isFree === true)) ===
      null,
    'never returns a free option',
  )
  check(
    pickAlternativePaidFatiaoModel(null, options)?.modelId === 'glm-5',
    'null current id picks first paid Fatiao AI option',
  )
}

// ── 3. Viewability state machine ────────────────────────────────────────────
{
  let now = 0
  const events = []
  const tracker = createViewabilityTracker({
    minVisibleMs: 1000,
    minRatio: 0.5,
    onViewable: (stats) => events.push(stats),
    now: () => now,
  })

  tracker.update({ ratio: 0.49, pageVisible: true, windowFocused: true })
  now = 2000
  tracker.tick()
  check(events.length === 0 && !tracker.isTriggered(), 'does not trigger at ratio 0.49')

  tracker.update({ ratio: 0.8, pageVisible: true, windowFocused: true })
  now = 2500
  tracker.update({ ratio: 0.8, pageVisible: false, windowFocused: true })
  now = 3000
  tracker.tick()
  check(events.length === 0, 'does not trigger while page hidden')

  tracker.update({ ratio: 0.8, pageVisible: true, windowFocused: false })
  now = 3500
  tracker.tick()
  check(events.length === 0, 'does not trigger while window blurred')

  tracker.update({ ratio: 0.8, pageVisible: true, windowFocused: true })
  now = 4000
  tracker.update({ ratio: 0.8, pageVisible: true, windowFocused: true })
  now = 4499
  tracker.tick()
  check(events.length === 0 && !tracker.isTriggered(), 'does not trigger at 999ms')

  now = 4500
  tracker.tick()
  check(
    events.length === 1 &&
      events[0].viewDurationMs === 1000 &&
      events[0].visibleRatio === 0.8 &&
      tracker.isTriggered(),
    'triggers once at >=1000ms with ratio >=0.5, visible and focused',
  )

  now = 9000
  tracker.tick()
  tracker.update({ ratio: 1, pageVisible: true, windowFocused: true })
  check(events.length === 1, 'fires onViewable at most once')

  // Brief blur/hide resets the continuous counter.
  let now2 = 0
  const events2 = []
  const tracker2 = createViewabilityTracker({
    minVisibleMs: 1000,
    minRatio: 0.5,
    onViewable: (stats) => events2.push(stats),
    now: () => now2,
  })
  tracker2.update({ ratio: 1, pageVisible: true, windowFocused: true })
  now2 = 600
  tracker2.update({ ratio: 1, pageVisible: true, windowFocused: false })
  now2 = 700
  tracker2.update({ ratio: 1, pageVisible: true, windowFocused: true })
  now2 = 1200
  tracker2.tick()
  check(events2.length === 0, 'brief blur resets the continuous timer')
  now2 = 1700
  tracker2.tick()
  check(
    events2.length === 1 && events2[0].viewDurationMs === 1000,
    'triggers 1000ms after the reset point',
  )

  // Ratio drop resets too, and dispose silences everything.
  let now3 = 0
  const events3 = []
  const tracker3 = createViewabilityTracker({
    minVisibleMs: 500,
    minRatio: 0.5,
    onViewable: (stats) => events3.push(stats),
    now: () => now3,
  })
  tracker3.update({ ratio: 0.8, pageVisible: true, windowFocused: true })
  now3 = 300
  tracker3.update({ ratio: 0.2, pageVisible: true, windowFocused: true })
  now3 = 400
  tracker3.update({ ratio: 0.8, pageVisible: true, windowFocused: true })
  now3 = 800
  tracker3.tick()
  check(events3.length === 0, 'ratio drop below threshold resets the continuous timer')
  tracker3.dispose()
  now3 = 2000
  tracker3.tick()
  check(events3.length === 0, 'disposed tracker never fires')
}

// ── 4. Client-side ad snippet sanitizer ─────────────────────────────────────
{
  const secretHex = 'a1b2c3d4e5f60718293a4b5c6d7e8f90'
  const secretB64 = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abc'
  const secretB64Padded = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789abc='
  const raw = [
    'Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig',
    'key sk-abcdefghijklmnop123456',
    'internal fatiaoai_tok_1234567890',
    'github ghp_abcdefghijklmnopqrstuvwxyz0123456789',
    'pem -----BEGIN PRIVATE KEY-----\\nMIIEowIBAAKCAQEA\\n-----END PRIVATE KEY----- end',
    'url https://alice:s3cret@example.com/path',
    'mail alice.smith@example.com',
    `hex ${secretHex}`,
    `b64 ${secretB64}`,
    `b64pad ${secretB64Padded}`,
    'normal sentence stays readable',
  ].join(' | ')
  const clean = sanitizeClientAdSnippet(raw, 1500)
  check(clean.includes('[REDACTED]'), 'sanitizer emits [REDACTED]')
  const forbidden = [
    'eyJhbGciOiJIUzI1NiJ9',
    'sk-abcdefghijklmnop123456',
    'fatiaoai_tok_1234567890',
    'ghp_abcdefghijklmnopqrstuvwxyz0123456789',
    'MIIEowIBAAKCAQEA',
    'alice:s3cret',
    'alice.smith@example.com',
    secretHex,
    secretB64,
    secretB64Padded,
  ]
  for (const value of forbidden) {
    check(!clean.includes(value), `scrubbed: ${value.slice(0, 24)}`)
  }
  check(clean.includes('normal sentence stays readable'), 'normal prose survives sanitization')
  const long = sanitizeClientAdSnippet('x'.repeat(100) + ' ' + 'y'.repeat(100), 40)
  check(long.length <= 40, 'maxChars bounds the snippet length')
  check(sanitizeClientAdSnippet('  many   spaces\n\there  ') === 'many spaces here', 'whitespace collapses')
}

// ── 5. Daily-limit row detection ────────────────────────────────────────────
{
  const zhDaily = t('zh', 'chat.err.E_MODEL_DAILY_LIMIT')
  const enDaily = t('en', 'chat.err.E_MODEL_DAILY_LIMIT')
  check(isDailyLimitErrorRow(zhDaily, 'zh', t), 'matches zh E_MODEL_DAILY_LIMIT row')
  check(isDailyLimitErrorRow(enDaily, 'en', t), 'matches en E_MODEL_DAILY_LIMIT row')
  check(isDailyLimitErrorRow(`  ${zhDaily}  `, 'zh', t), 'trims surrounding whitespace')
  check(!isDailyLimitErrorRow(t('zh', 'chat.err.E_MODEL_BALANCE'), 'zh', t), 'does not match balance row')
  check(!isDailyLimitErrorRow(t('zh', 'chat.err.E_MODEL_RATE'), 'zh', t), 'does not match rate row')
  check(!isDailyLimitErrorRow('', 'zh', t), 'empty row is not daily limit')
  check(
    !isDailyLimitErrorRow('chat.err.E_MODEL_DAILY_LIMIT', 'zh', t),
    'unresolved key is never treated as copy',
  )
}

// ── 6. External URL safety ───────────────────────────────────────────────────
{
  check(isSafeExternalAdUrl('https://ads.example.com/click?x=1'), 'https allowed')
  check(isSafeExternalAdUrl('http://127.0.0.1:8080/ad'), 'loopback 127.0.0.1 http allowed')
  check(isSafeExternalAdUrl('http://localhost:3000/ad'), 'localhost http allowed')
  check(isSafeExternalAdUrl('http://[::1]:3000/ad'), 'loopback IPv6 http allowed')
  for (const bad of [
    'javascript:alert(1)',
    'data:text/html,hi',
    'file:///etc/passwd',
    'http://example.com/ad',
    'https://user:pass@example.com/ad',
    '',
    null,
    undefined,
  ]) {
    check(!isSafeExternalAdUrl(bad), `rejected unsafe URL: ${String(bad)}`)
  }
}

// ── 7. Helpers: latest prompt/reply + IPC envelope + optional API ───────────
{
  const latest = latestPromptAndReply([
    { id: 'u1', role: 'user', content: 'first' },
    { id: 'a1', role: 'assistant', content: 'old answer' },
    { id: 'u2', role: 'user', content: '  newest prompt  ' },
    { id: 'a2', role: 'assistant', content: '  newest answer  ' },
    { id: 's1', role: 'system', content: 'noise' },
  ])
  check(
    latest.prompt === 'newest prompt' &&
      latest.reply === 'newest answer' &&
      latest.lastAssistantId === 'a2' &&
      latest.userTurnCount === 2,
    'latestPromptAndReply scans backwards and counts user turns',
  )
  check(
    latestPromptAndReply(null).prompt === '' &&
      latestPromptAndReply(null).lastAssistantId === null,
    'latestPromptAndReply handles null transcript',
  )

  check(unwrapIpcResult({ ok: true, value: { answer: 42 } }).answer === 42, 'unwrap ok envelope')
  let code = null
  try {
    unwrapIpcResult({ ok: false, code: 'E_NO_RESET_VOUCHER', message: 'none' })
  } catch (err) {
    code = err.code
  }
  check(code === 'E_NO_RESET_VOUCHER', 'unwrap failed envelope preserves code')
  let bracketed = null
  try {
    unwrapIpcResult({ ok: false, message: '[E_FREE_QUOTA_RESET_DAILY_LIMIT] today limit' })
  } catch (err) {
    bracketed = err.code
  }
  check(bracketed === 'E_FREE_QUOTA_RESET_DAILY_LIMIT', 'unwrap extracts [CODE] from message')
  check(unwrapIpcResult('raw-value') === 'raw-value', 'unwrap returns raw values unchanged')
  check(typeof getFatiaoAdsApi() === 'object', 'getFatiaoAdsApi works without window.api')
}

// ── 7b. Weekly rolling quota helpers + strict exhausted-only redemption ────
{
  const makeLegacyStatus = ({
    usedTokens,
    limitTokens = 1000,
    availableCount = 0,
    pendingCount = 0,
    serverCanResetNow = false,
    serverIsExhausted,
    nextExpiringAt = '2027-01-28T12:00:00.000Z',
  }) => ({
    beijingDate: '2027-01-21',
    dayStart: '2027-01-21T00:00:00+08:00',
    dayEnd: '2027-01-22T00:00:00+08:00',
    ...(typeof serverIsExhausted === 'boolean' ? { isExhausted: serverIsExhausted } : {}),
    freeModels: [
      {
        modelId: 'deepseek-v4.1-flash-free',
        displayName: 'DeepSeek V4.1 Flash Free',
        dailyAccountTokenLimit: limitTokens,
        usedTokens,
        remainingTokens: Math.max(0, limitTokens - usedTokens),
        windowStart: '2027-01-21T00:00:00+08:00',
        resetAt: '2027-01-28T00:00:00+08:00',
        weeklyAccountTokenLimit: limitTokens,
      },
    ],
    vouchers: {
      availableCount,
      pendingCount,
      canResetNow: serverCanResetNow,
      nextExpiringAt,
      expiryDays: 30,
    },
    referral: {
      code: 'FATIAO123',
      inviteUrl: 'https://fatiaoai.com/r/FATIAO123',
      qualifiedFriends: 0,
      pendingFriends: 0,
      vouchersEarnedTotal: 0,
    },
  })
  const makePercentStatus = ({
    usedPct = 32,
    remainingPct = 68,
    isExhausted = false,
    quotaActive = true,
    weeklyActive = true,
    availableCount = 1,
    pendingCount = 1,
    nextExpiringAt = '2027-01-28T12:00:00.000Z',
  } = {}) => ({
    beijingDate: '2027-01-21',
    dayStart: '2027-01-21T00:00:00+08:00',
    dayEnd: '2027-01-22T00:00:00+08:00',
    quotaActive,
    resetAt: '2027-01-28T00:00:00+08:00',
    usedPct,
    remainingPct,
    isExhausted,
    weeklyQuota: {
      quotaWindow: 'rolling_7d',
      windowDays: 7,
      windowStart: '2027-01-21T00:00:00.000Z',
      windowEnd: '2027-01-28T00:00:00.000Z',
      resetAt: '2027-01-28T00:00:00.000Z',
      usedPct,
      remainingPct,
      isExhausted,
      active: weeklyActive,
    },
    vouchers: {
      availableCount,
      pendingCount,
      canResetNow: false,
      nextExpiringAt,
      expiryDays: 30,
    },
    referral: {
      code: 'FATIAO123',
      inviteUrl: 'https://fatiaoai.com/r/FATIAO123',
      qualifiedFriends: 0,
      pendingFriends: 0,
      vouchersEarnedTotal: 0,
    },
  })

  check(deriveWeeklyQuotaProgress(null) === null, 'deriveWeeklyQuotaProgress: null status → null')
  check(
    deriveWeeklyQuotaProgress({ ...makeLegacyStatus({ usedTokens: 0 }), freeModels: [] }) === null,
    'deriveWeeklyQuotaProgress: no free model and no percentages → null',
  )
  check(
    deriveWeeklyQuotaProgress(makeLegacyStatus({ usedTokens: 0, limitTokens: 0 })) === null,
    'deriveWeeklyQuotaProgress: no free model limit → null',
  )
  check(
    deriveWeeklyQuotaProgress(makePercentStatus({ quotaActive: false, weeklyActive: false })) ===
      null,
    'deriveWeeklyQuotaProgress: quotaActive false → null',
  )
  check(
    deriveWeeklyQuotaProgress(makePercentStatus({ weeklyActive: false })) === null,
    'deriveWeeklyQuotaProgress: weeklyQuota.active false → null',
  )

  const pct = deriveWeeklyQuotaProgress(makePercentStatus())
  check(
    pct &&
      pct.usedPct === 32 &&
      pct.remainingPct === 68 &&
      pct.isExhausted === false &&
      pct.tone === 'ok' &&
      pct.availableCards === 1 &&
      pct.pendingCards === 1 &&
      pct.nextExpiringAt === '2027-01-28T12:00:00.000Z' &&
      pct.canResetNow === false &&
      pct.inviteUrl === 'https://fatiaoai.com/r/FATIAO123' &&
      pct.resetAt === '2027-01-28T00:00:00+08:00',
    `deriveWeeklyQuotaProgress: percentage-only shared pool (${JSON.stringify(pct)})`,
  )
  check(
    pct &&
      !('modelId' in pct) &&
      !('displayName' in pct) &&
      !('usedTokens' in pct) &&
      !('limitTokens' in pct) &&
      !('remainingTokens' in pct),
    'deriveWeeklyQuotaProgress: progress is model-agnostic and token-free',
  )
  const pctExhausted = deriveWeeklyQuotaProgress(
    makePercentStatus({ usedPct: 40, remainingPct: 60, isExhausted: true, availableCount: 1 }),
  )
  check(
    pctExhausted &&
      pctExhausted.usedPct === 100 &&
      pctExhausted.remainingPct === 0 &&
      pctExhausted.isExhausted === true &&
      pctExhausted.tone === 'danger' &&
      pctExhausted.canResetNow === true,
    'deriveWeeklyQuotaProgress: exhausted percentage payload clamps 100/0 and enables reset',
  )
  const pctServerFalse = deriveWeeklyQuotaProgress(
    makePercentStatus({ usedPct: 100, remainingPct: 0, isExhausted: false, availableCount: 2 }),
  )
  check(
    pctServerFalse?.isExhausted === false && pctServerFalse?.canResetNow === false,
    'deriveWeeklyQuotaProgress: prefers server isExhausted boolean when present',
  )

  const p245 = deriveWeeklyQuotaProgress(makeLegacyStatus({ usedTokens: 245, limitTokens: 1000 }))
  check(
    p245 &&
      p245.usedPct === 24.5 &&
      p245.remainingPct === 75.5 &&
      p245.tone === 'ok' &&
      p245.isExhausted === false,
    `deriveWeeklyQuotaProgress: legacy 24.5% used → 24.5/75.5, tone ok (${JSON.stringify(p245)})`,
  )
  const p750 = deriveWeeklyQuotaProgress(makeLegacyStatus({ usedTokens: 750, limitTokens: 1000 }))
  check(p750?.usedPct === 75 && p750?.tone === 'warn', 'deriveWeeklyQuotaProgress: 75% used → warn tone')
  const p990 = deriveWeeklyQuotaProgress(
    makeLegacyStatus({ usedTokens: 990, limitTokens: 1000, availableCount: 5, serverCanResetNow: true }),
  )
  check(
    p990?.usedPct === 99 &&
      p990?.remainingPct === 1 &&
      p990?.tone === 'danger' &&
      p990?.isExhausted === false &&
      p990?.canResetNow === false,
    'deriveWeeklyQuotaProgress: 99% with 5 cards is NOT resettable (strict exhausted-only)',
  )
  const p100 = deriveWeeklyQuotaProgress(
    makeLegacyStatus({ usedTokens: 1000, limitTokens: 1000, availableCount: 1, serverCanResetNow: false }),
  )
  check(
    p100?.usedPct === 100 &&
      p100?.remainingPct === 0 &&
      p100?.isExhausted === true &&
      p100?.tone === 'danger' &&
      p100?.canResetNow === true,
    'deriveWeeklyQuotaProgress: 100% with 1 card IS resettable',
  )
  const p100none = deriveWeeklyQuotaProgress(
    makeLegacyStatus({ usedTokens: 1000, limitTokens: 1000, availableCount: 0 }),
  )
  check(
    p100none?.isExhausted === true && p100none?.canResetNow === false,
    'deriveWeeklyQuotaProgress: 100% with 0 cards is NOT resettable',
  )
  const pServerFalse = deriveWeeklyQuotaProgress(
    makeLegacyStatus({ usedTokens: 1000, limitTokens: 1000, availableCount: 2, serverIsExhausted: false }),
  )
  check(
    pServerFalse?.isExhausted === false && pServerFalse?.canResetNow === false,
    'deriveWeeklyQuotaProgress: legacy server isExhausted=false is respected',
  )
  const pMeta = deriveWeeklyQuotaProgress(
    makeLegacyStatus({ usedTokens: 0, availableCount: 2, pendingCount: 3 }),
  )
  check(
    pMeta &&
      pMeta.usedPct === 0 &&
      pMeta.remainingPct === 100 &&
      pMeta.tone === 'ok' &&
      pMeta.availableCards === 2 &&
      pMeta.pendingCards === 3 &&
      pMeta.nextExpiringAt === '2027-01-28T12:00:00.000Z' &&
      pMeta.inviteUrl === 'https://fatiaoai.com/r/FATIAO123',
    'deriveWeeklyQuotaProgress: exposes cards, pending, expiry and invite URL',
  )

  check(
    formatShortDateYmd('2027-01-28T00:00:00.000Z') === '2027-01-28' &&
      formatShortDateYmd('2027-01-28') === '2027-01-28' &&
      formatShortDateYmd('') === '' &&
      formatShortDateYmd(null) === '' &&
      formatShortDateYmd(undefined) === '' &&
      formatShortDateYmd('not-a-date') === '',
    'formatShortDateYmd returns YYYY-MM-DD or empty string',
  )
}

// ── 7c. Weekly quota UI wiring + anti-abuse disclosure + CSS hygiene ─────────
{
  const settingsCard = readFileSync(join(here, '..', 'layout', 'FatiaoFreeQuotaCard.tsx'), 'utf8')
  const pill = readFileSync(join(here, 'FreeModelQuotaPill.tsx'), 'utf8')
  const oauth = readFileSync(join(here, '..', 'layout', 'OAuthProvidersSection.tsx'), 'utf8')
  const chatPanel = readFileSync(join(here, 'ChatPanel.tsx'), 'utf8')
  const banner = readFileSync(join(here, 'FreeQuotaExhaustedBanner.tsx'), 'utf8')
  const i18nSrc = readFileSync(join(here, '..', 'i18n', 'i18n.ts'), 'utf8')
  const appCss = readFileSync(join(here, '..', 'App.css'), 'utf8')

  const rowStart = oauth.indexOf('className="ft-oauth-row ft-fatiao-row"')
  const sharingBarStart = oauth.indexOf('className="ft-sharing-bar"')
  const cardMount = oauth.indexOf('<FatiaoFreeQuotaCard')
  check(
    rowStart >= 0 &&
      sharingBarStart > rowStart &&
      cardMount > sharingBarStart &&
      /data-ft-sharing-master-bar="1"[\s\S]*<\/div>\s*\)\}\s*\{fatiaoActiveConnected && \(\s*<FatiaoFreeQuotaCard/.test(oauth),
    'FatiaoFreeQuotaCard mounts after .ft-sharing-bar, outside the fatiaoai-oauth row',
  )
  const fatiaoRowToSharing = oauth.slice(rowStart, sharingBarStart)
  check(
    !fatiaoRowToSharing.includes('<FatiaoFreeQuotaCard') &&
      !fatiaoRowToSharing.includes('<QuotaRing'),
    'neither FatiaoFreeQuotaCard nor QuotaRing is mounted inside the fatiaoai-oauth row',
  )
  check(
    /isEligibleFreeModel\s*&&[\s\S]{0,400}<FreeModelQuotaPill/.test(chatPanel),
    'FreeModelQuotaPill mounts in ChatPanel gated on isEligibleFreeModel',
  )
  check(
    chatPanel.includes('initialStatus={freeQuotaStatus}') &&
      chatPanel.includes('onStatusChange={setFreeQuotaStatus}'),
    'ChatPanel passes initialStatus/onStatusChange to both pill and banner (shared 0% sync)',
  )
  check(
    /<FreeQuotaExhaustedBanner[\s\S]*?initialStatus=\{freeQuotaStatus\}[\s\S]*?onStatusChange=\{setFreeQuotaStatus\}/.test(
      chatPanel,
    ),
    'FreeQuotaExhaustedBanner receives shared status + onStatusChange',
  )
  check(
    settingsCard.includes('disabled={!progress.canResetNow || resetting}') &&
      pill.includes('disabled={!progress.canResetNow || resetting}') &&
      banner.includes('disabled={!canResetNow || resetting}'),
    'reset buttons in Settings card, chat pill and banner are strictly disabled unless canResetNow',
  )

  // ── One invite entry per quota surface ──
  // "Copy invite link" and "Invite friends" were two controls doing the same
  // job on the settings card, and the chat pill shipped a second copy CTA. The
  // invite entry is now a single "Invite friends" action that opens the
  // referrals panel (which keeps its own copy/share controls downstream).
  const inviteEntries = (src) => (src.match(/data-ft-free-quota-invite-friends="1"/g) ?? []).length
  const inviteLabels = (src) => (src.match(/chat\.freeQuota\.inviteFriends/g) ?? []).length
  const hasCopyInviteCta = (src) =>
    src.includes('chat.freeQuota.copyInviteLink') ||
    src.includes('chat.freeQuota.inviteCopied') ||
    src.includes('data-ft-settings-free-quota-invite="1"') ||
    src.includes('data-ft-chat-pill-invite-btn="1"') ||
    src.includes('copyTextToClipboard')
  check(inviteEntries(settingsCard) === 1, 'settings quota card has exactly one invite entry')
  check(inviteLabels(settingsCard) === 1, 'settings quota card labels its invite entry with inviteFriends')
  check(!hasCopyInviteCta(settingsCard), 'settings quota card drops the duplicate copy-invite CTA/state/helper')
  check(inviteEntries(pill) === 1, 'chat quota pill popover has exactly one invite entry')
  check(inviteLabels(pill) === 1, 'chat quota pill labels its invite entry with inviteFriends')
  check(!hasCopyInviteCta(pill), 'chat pill popover drops the standalone copy-invite CTA/state/helper')
  // One shared invite entry: both surfaces call the same helper, which builds
  // the fixed console referrals URL from the locale and resolves the native
  // external opener. Neither hand-builds a URL nor gates on `progress.inviteUrl`
  // (the referral link can be missing / not generated yet).
  const inviteButton = (src) => {
    const i = src.indexOf('data-ft-free-quota-invite-friends="1"')
    if (i < 0) return ''
    const start = Math.max(src.lastIndexOf('<Button', i), src.lastIndexOf('<button', i))
    const end = Math.min(
      ...[
        src.indexOf('</Button>', i),
        src.indexOf('</button>', i),
      ].filter((n) => n !== -1),
    )
    if (start < 0 || !Number.isFinite(end)) return ''
    return src.slice(start, end)
  }
  check(
    settingsCard.includes("from '../chat/referralInvite'") &&
      /openReferralInvite\(\{\s*locale\s*\}\)/.test(settingsCard),
    'settings quota card uses the shared invite entry with only its locale',
  )
  check(
    !settingsCard.includes('openExternal'),
    'settings quota card takes/forwards no openExternal prop (native bridge lookup lives in the helper)',
  )
  const quotaCardMount = (() => {
    const start = oauth.indexOf('<FatiaoFreeQuotaCard')
    if (start < 0) return ''
    const end = oauth.indexOf('/>', start)
    return end > start ? oauth.slice(start, end) : ''
  })()
  check(
    quotaCardMount.length > 0 && !quotaCardMount.includes('openExternal'),
    'OAuthProvidersSection mounts FatiaoFreeQuotaCard without an openExternal prop',
  )
  check(
    pill.includes("from './referralInvite'") && /openReferralInvite\(\{\s*locale\s*\}\)/.test(pill),
    'chat quota pill uses the same shared invite entry with its locale',
  )
  check(
    !settingsCard.includes('buildFatiaoWebUrl') && !pill.includes('buildFatiaoWebUrl'),
    'neither surface hand-builds the console URL (one shared invite target)',
  )
  check(
    !settingsCard.includes('progress.inviteUrl') && !pill.includes('progress.inviteUrl'),
    'invite entries never gate on the server-issued invite URL',
  )
  check(
    inviteButton(settingsCard).length > 0 &&
      !/\bdisabled\b/.test(inviteButton(settingsCard)) &&
      inviteButton(pill).length > 0 &&
      !/\bdisabled\b/.test(inviteButton(pill)),
    'invite buttons stay clickable when the referral link is missing or not generated',
  )
  check(
    /\bautoInsertSpace=\{false\}/.test(inviteButton(pill)),
    'chat pill invite button explicitly disables antd autoInsertSpace between CJK characters',
  )
  check(
    !chatPanel.includes('handleOpenInviteFriends') && !pill.includes('openExternal'),
    'ChatPanel no longer forwards a duplicate invite opener and the pill takes no invite prop',
  )
  // Negative control: the button-slice probe must see disabled when it is there.
  check(
    /\bdisabled\b/.test(
      inviteButton(
        settingsCard.replace(
          'data-ft-free-quota-invite-friends="1"',
          'data-ft-free-quota-invite-friends="1"\n          disabled={!progress.inviteUrl}',
        ),
      ),
    ),
    'NEG: the invite-button probe catches a re-added inviteUrl gate',
  )
  // Negative control for the detector: a re-added copy CTA would trip it.
  check(
    hasCopyInviteCta(settingsCard + '<button>{t(locale, \'chat.freeQuota.copyInviteLink\')}</button>'),
    'NEG: copy-invite CTA detector catches a re-added button',
  )
  // Downstream copy/share must survive in the invite panel/banner copy row.
  check(
    banner.includes('copyTextToClipboard') && banner.includes('chat.freeQuota.copyInvite'),
    'FreeQuotaExhaustedBanner keeps its downstream copy-invite capability',
  )

  const forbidden = [
    '50 万',
    '500,000',
    '500k',
    '同 ip',
    '同设备',
    'same ip',
    'same device',
    '临时邮箱',
    '2 天',
    '2 days',
    '2 个不同自然日',
    '2 distinct',
    '首次调用',
    '首次呼叫',
    'first call',
    '今日已用',
    '每日最多 3',
    'max 3 per day',
  ]
  const scanTargets = [
    ['FatiaoFreeQuotaCard.tsx', settingsCard],
    ['FreeModelQuotaPill.tsx', pill],
    ['FreeQuotaExhaustedBanner.tsx', banner],
    ['i18n.ts', i18nSrc],
    ...['ar', 'es', 'ja', 'ko', 'ru', 'vi', 'zh-hant'].map((code) => [
      `${code}.json`,
      readFileSync(join(here, '..', 'i18n', 'locales', `${code}.json`), 'utf8'),
    ]),
  ]
  for (const [name, text] of scanTargets) {
    const lower = text.toLowerCase()
    const hits = forbidden.filter((term) => lower.includes(term.toLowerCase()))
    check(hits.length === 0, `${name}: zero internal anti-abuse rule disclosure (${hits.join(', ')})`)
  }

  const emoji = /\p{Extended_Pictographic}/u
  for (const [name, text] of [
    ['FatiaoFreeQuotaCard.tsx', settingsCard],
    ['FreeModelQuotaPill.tsx', pill],
    ['FreeQuotaExhaustedBanner.tsx', banner],
  ]) {
    check(!emoji.test(text), `${name}: zero Extended_Pictographic emoji`)
    check(
      !text.includes("document.addEventListener('keydown'") &&
        !text.includes('document.addEventListener("keydown"'),
      `${name}: no document keydown listener`,
    )
    check(!/Modal\.(confirm|info|warning|error|success)\s*\(/.test(text), `${name}: no static Modal calls`)
  }

  const quotaSurfaces = [
    ['FatiaoFreeQuotaCard.tsx', settingsCard],
    ['FreeModelQuotaPill.tsx', pill],
    ['FreeQuotaExhaustedBanner.tsx', banner],
  ]
  for (const [name, text] of quotaSurfaces) {
    for (const banned of [
      'formatCompactTokenCount',
      'usedTokens',
      'limitTokens',
      'ft-free-quota-tokens',
      'progress.displayName',
    ]) {
      check(!text.includes(banned), `${name}: zero ${banned}`)
    }
  }
  check(
    !chatPanel.includes('{ modelId: freeQuotaModelId }') &&
      chatPanel.includes('deriveWeeklyQuotaProgress(freeQuotaStatus) !== null'),
    'ChatPanel requests shared quota status without modelId and gates the pill on the shared pool',
  )
  check(
    banner.includes('ft-chat-free-quota-banner--success') &&
      banner.includes('{!resetSucceeded ? ('),
    'FreeQuotaExhaustedBanner switches to success modifier and hides the exhausted heading',
  )
  check(
    appCss.includes('.ft-chat-free-quota-banner--success') &&
      appCss.includes('.ft-chat-quota-popover-head') &&
      !appCss.includes('.ft-free-quota-tokens'),
    'App.css styles the success banner + popover header and drops the token-count rule',
  )

  const cssStart = appCss.indexOf('.ft-free-quota-card {')
  const cssEnd = appCss.indexOf('/* F4', cssStart)
  const newCss = cssStart >= 0 && cssEnd > cssStart ? appCss.slice(cssStart, cssEnd) : ''
  check(newCss.length > 500, 'new weekly quota CSS block exists before F4')
  check(!newCss.includes('box-shadow'), 'new weekly quota CSS has ZERO box-shadow')
  check(!/#[0-9a-fA-F]{3,8}\b/.test(newCss), 'new weekly quota CSS has ZERO #hex colours')
  check(!newCss.includes('rgba('), 'new weekly quota CSS has ZERO rgba() literals')
  check(
    !newCss.includes('1px solid var(--ft-border'),
    'new weekly quota CSS never writes invalid 1px solid border tokens',
  )
  // The standalone `.ft-free-quota-bar` rule is width:100% with a 1px border on
  // both sides. App.css has no global `* { box-sizing: border-box }` reset, so
  // content-box sizing makes the bar 100% + 2px wide — it overflows its 260px
  // popover by 2px (clientWidth 260 / scrollWidth 262). The rule itself must
  // opt into border-box so 100% includes the border.
  const barRuleStart = appCss.indexOf('.ft-free-quota-bar {')
  const barRuleEnd = appCss.indexOf('}', barRuleStart)
  const barRule =
    barRuleStart >= 0 && barRuleEnd > barRuleStart
      ? appCss.slice(barRuleStart, barRuleEnd)
      : ''
  check(
    barRule.includes('width: 100%') && /box-sizing:\s*border-box/.test(barRule),
    '.ft-free-quota-bar is width:100% with a 2-side border and declares box-sizing: border-box',
  )
  for (const cls of [
    '.ft-free-quota-card',
    '.ft-free-quota-bar',
    '.ft-free-quota-bar-fill',
    '.ft-free-quota-bar-fill--ok',
    '.ft-free-quota-bar-fill--warn',
    '.ft-free-quota-bar-fill--danger',
    '.ft-chat-quota-pill',
    '.ft-chat-quota-pill-bar',
    '.ft-chat-quota-popover',
  ]) {
    check(newCss.includes(cls), `new weekly quota CSS styles ${cls}`)
  }
}

// ── 8. Static hygiene on the new .ts/.tsx component/model files ─────────────
{
  const files = [
    'freeModelAdsModel.ts',
    'FreeModelSponsorCard.tsx',
    'FreeModelReplyAd.tsx',
    'FreeQuotaExhaustedBanner.tsx',
    'FreeModelQuotaPill.tsx',
    'ChatPanel.tsx',
  ]
  const emoji = /\p{Extended_Pictographic}/u
  for (const name of files) {
    const src = readFileSync(join(here, name), 'utf8')
    check(!emoji.test(src), `${name}: zero Extended_Pictographic emoji`)
    check(
      !src.includes("document.addEventListener('keydown'") &&
        !src.includes('document.addEventListener("keydown"'),
      `${name}: no document keydown listener`,
    )
    check(
      !/Modal\.(confirm|info|warning|error|success)\s*\(/.test(src),
      `${name}: no static Modal calls`,
    )
  }
  const srcAll = files.map((name) => readFileSync(join(here, name), 'utf8')).join('\n')
  check(!/[\u{1F300}-\u{1FAFF}]/u.test(srcAll), 'no supplementary-plane emoji symbols')
}

// ── 9. Locale copy assertions for the new keys (zh/en/9-locale parity) ───────
{
  check(t('zh', 'chat.ads.sponsored') === '赞助', 'zh sponsored copy')
  check(t('en', 'chat.ads.learnMore') === 'Learn more', 'en learnMore copy')
  check(t('zh', 'chat.freeQuota.bannerTitle') === '本周免费模型额度已用完', 'zh quota title')
  check(t('en', 'chat.freeQuota.bannerTitle') === 'Weekly free model quota reached', 'en quota title')
  check(
    t('zh', 'chat.freeQuota.voucherProgress', { available: 2 }).includes('2') &&
      t('en', 'chat.freeQuota.switchedPaid', { model: 'GLM 5' }).includes('GLM 5'),
    'placeholder interpolation works in shipped dictionaries',
  )
  const cjk = /[\u4e00-\u9fff]/
  const i18nSrc = readFileSync(join(here, '..', 'i18n', 'i18n.ts'), 'utf8')
  const enKeys = [
    'chat.ads.sponsored',
    'chat.ads.adBadge',
    'chat.ads.learnMore',
    'chat.ads.dismiss',
    'chat.freeQuota.bannerTitle',
    'chat.freeQuota.bannerHint',
    'chat.freeQuota.voucherProgress',
    'chat.freeQuota.resetNow',
    'chat.freeQuota.resetting',
    'chat.freeQuota.resetSuccess',
    'chat.freeQuota.resetFailed',
    'chat.freeQuota.resetDailyLimit',
    'chat.freeQuota.noVoucher',
    'chat.freeQuota.retryNow',
    'chat.freeQuota.switchPaid',
    'chat.freeQuota.switchedPaid',
    'chat.freeQuota.copyInvite',
    'chat.freeQuota.inviteCopied',
    'chat.freeQuota.dismiss',
    'chat.freeQuota.title',
    'chat.freeQuota.rollingPill',
    'chat.freeQuota.usedLeft',
    'chat.freeQuota.cardsAvailable',
    'chat.freeQuota.earliestExpiry',
    'chat.freeQuota.verifyingCount',
    'chat.freeQuota.resetNote',
    'chat.freeQuota.resetWeeklyNow',
    'chat.freeQuota.inviteFriends',
    'chat.freeQuota.thisWeekUsed',
    'chat.freeQuota.refresh',
    'chat.err.E_FREE_QUOTA_NOT_EXHAUSTED',
  ]
  check(
    enKeys.every((key) => typeof t('en', key) === 'string' && !cjk.test(t('en', key))),
    'all new en keys carry no Chinese characters',
  )
  check(
    enKeys.every((key) => t('zh', key) !== key && t('en', key) !== key),
    'all new keys resolve in zh and en',
  )
  // The removed duplicate "copy invite link" control owned this key. The single
  // invite-friends entry replaced it, so the key must be gone from the type
  // union, both built-in dictionaries and every shipped locale pack.
  const RETIRED_COPY_INVITE_KEY = 'chat.freeQuota.copyInviteLink'
  check(
    !MESSAGE_KEYS.has(RETIRED_COPY_INVITE_KEY),
    'copyInviteLink is not a declared message key',
  )
  check(
    !i18nSrc.includes(`'${RETIRED_COPY_INVITE_KEY}'`) &&
      t('zh', RETIRED_COPY_INVITE_KEY) === RETIRED_COPY_INVITE_KEY &&
      t('en', RETIRED_COPY_INVITE_KEY) === RETIRED_COPY_INVITE_KEY,
    'copyInviteLink is gone from the zh/en dictionaries and key definitions',
  )
  for (const code of ['ar', 'es', 'ja', 'ko', 'ru', 'vi', 'zh-hant']) {
    const body = JSON.parse(
      readFileSync(join(here, '..', 'i18n', 'locales', `${code}.json`), 'utf8'),
    )
    check(
      !(RETIRED_COPY_INVITE_KEY in body),
      `${code}.json: retired copyInviteLink key is absent`,
    )
  }
  check(
    typeof t('zh', 'chat.freeQuota.copyInvite') === 'string' &&
      typeof t('zh', 'chat.freeQuota.inviteCopied') === 'string' &&
      t('zh', 'chat.freeQuota.copyInvite') !== 'chat.freeQuota.copyInvite',
    'the banner-owned copyInvite/inviteCopied keys survive',
  )
  check(
    t('zh', 'chat.freeQuota.verifyingCount', { count: 1 }) === '发放中 1 张',
    'zh verifyingCount reads 发放中 1 张 (no 核实)',
  )
  check(t('zh', 'chat.freeQuota.resetWeeklyNow') === '重置', 'zh resetWeeklyNow reads 重置')
  check(
    t('zh', 'chat.freeQuota.resetNow', { count: 1 }) === '重置（1）',
    'zh resetNow reads 重置（1）',
  )
  check(
    t('zh', 'chat.freeQuota.cardsAvailable', { count: 1 }) === '可用重置卡：1 张',
    'zh cardsAvailable reads 可用重置卡：1 张 (no 周额卡)',
  )
  check(
    t('zh', 'chat.freeQuota.earliestExpiry', { date: '2027-01-28' }) === '2027-01-28 到期',
    'zh earliestExpiry reads 2027-01-28 到期 (no 最早)',
  )
  const quotaSurfaces = [
    ['FatiaoFreeQuotaCard.tsx', readFileSync(join(here, '..', 'layout', 'FatiaoFreeQuotaCard.tsx'), 'utf8')],
    ['FreeModelQuotaPill.tsx', readFileSync(join(here, 'FreeModelQuotaPill.tsx'), 'utf8')],
    ['FreeQuotaExhaustedBanner.tsx', readFileSync(join(here, 'FreeQuotaExhaustedBanner.tsx'), 'utf8')],
  ]
  for (const [name, text] of quotaSurfaces) {
    check(
      !text.includes('availableWhenExhausted') && !text.includes('showExhaustedHint'),
      `${name}: zero availableWhenExhausted/showExhaustedHint references`,
    )
  }
  const staleCopyTargets = [
    ['i18n.ts', i18nSrc],
    ['zh-hant.json', readFileSync(join(here, '..', 'i18n', 'locales', 'zh-hant.json'), 'utf8')],
  ]
  const staleTerms = [
    '周额卡',
    '週額卡',
    '核实发放中',
    '核實發放中',
    '立即重置周额',
    '立即重置週額',
    '周额度用完后可使用',
    '週額度用完後可使用',
  ]
  for (const [name, text] of staleCopyTargets) {
    const hits = staleTerms.filter((term) => text.includes(term))
    check(hits.length === 0, `${name}: zero stale quota copy terms (${hits.join(', ')})`)
  }
}

// ── 10. Wave 2 wiring + ad-free OutputPanel + flat CSS block ────────────────
{
  const chatPanel = readFileSync(join(here, 'ChatPanel.tsx'), 'utf8')
  const messageList = readFileSync(join(here, 'MessageList.tsx'), 'utf8')
  const outputPanel = readFileSync(join(here, '..', 'output', 'OutputPanel.tsx'), 'utf8')
  const appCss = readFileSync(join(here, '..', 'App.css'), 'utf8')

  check(
    chatPanel.includes('isEligibleFatiaoFreeModel(effectiveModel, options)'),
    'ChatPanel computes strict free-model eligibility from the effective model',
  )
  check(
    chatPanel.includes('resolveEffectiveComposerModel(') &&
      chatPanel.includes('pickAlternativePaidFatiaoModel(') &&
      chatPanel.includes('isDailyLimitErrorRow(lastMessage.content, locale, t)'),
    'ChatPanel wires effective model, paid fallback and daily-limit row detection',
  )
  check(
    /<FreeModelSponsorCard[\s\S]*?fill=\{workingAd\}/.test(chatPanel) &&
      /showWorkingSponsorCard\s*=[\s\S]*?running\s*&&[\s\S]*?isEligibleFreeModel[\s\S]*?pendingApprovals\.length === 0/.test(chatPanel),
    'ChatPanel renders FreeModelSponsorCard gated on running + zero pending approvals',
  )
  check(
    /<MessageList[\s\S]*?replyFooterAd=\{[\s\S]*?isEligibleFreeModel[\s\S]*?!running[\s\S]*?assistantMessageId === lastAssistantId[\s\S]*?\}/.test(chatPanel),
    'ChatPanel passes replyFooterAd into MessageList only for eligible idle free runs',
  )
  check(
    /<FreeQuotaExhaustedBanner[\s\S]*?session\/setModelOverride[\s\S]*?sessionSetModelOverride[\s\S]*?onRetryLastPrompt/.test(chatPanel),
    'ChatPanel mounts FreeQuotaExhaustedBanner with model override sync and onRetryLastPrompt',
  )
  check(
    /<FreeModelReplyAd[\s\S]*?\n\s*\/>/.test(messageList) &&
      /i === lastAssistantDisplayIdx &&[\s\S]*?!isPreview &&[\s\S]*?!isRunning &&[\s\S]*?replyFooterAd &&[\s\S]*?<div className="ft-free-reply-ad-wrap">[\s\S]*?<FreeModelReplyAd/.test(messageList),
    'MessageList mounts FreeModelReplyAd gated on !isPreview && !isRunning',
  )
  check(
    !outputPanel.includes('FreeModelSponsorCard') && !outputPanel.includes('FreeModelReplyAd'),
    'OutputPanel is an ad-free zone (zero free-model ad references)',
  )

  const blockStart = appCss.indexOf('.ft-free-ad-card {')
  const blockEnd = appCss.indexOf('/* F4', blockStart)
  const cssBlock = blockStart >= 0 && blockEnd > blockStart ? appCss.slice(blockStart, blockEnd) : ''
  check(cssBlock.length > 500, 'new free-model ad/banner CSS block exists before F4')
  check(!cssBlock.includes('box-shadow'), 'new CSS block has ZERO box-shadow')
  check(!/#[0-9a-fA-F]{3,8}\b/.test(cssBlock), 'new CSS block has ZERO #hex colours')
  check(!cssBlock.includes('rgba('), 'new CSS block has ZERO rgba() literals')
  check(!cssBlock.includes('1px solid var(--ft-border'), 'new CSS block never writes invalid 1px solid border tokens')
  for (const cls of [
    '.ft-free-ad-card',
    '.ft-free-ad-top',
    '.ft-free-ad-brand',
    '.ft-free-ad-icon',
    '.ft-free-ad-icon-fallback',
    '.ft-free-ad-brand-name',
    '.ft-free-ad-meta',
    '.ft-free-ad-pill',
    '.ft-free-ad-dismiss',
    '.ft-free-ad-main',
    '.ft-free-ad-copy',
    '.ft-free-ad-title',
    '.ft-free-ad-body',
    '.ft-free-ad-cta',
    '.ft-free-reply-ad-wrap',
    '.ft-free-reply-ad',
    '.ft-free-reply-ad-icon',
    '.ft-free-reply-ad-link',
    '.ft-free-reply-ad-title',
    '.ft-free-reply-ad-arrow',
    '.ft-free-reply-ad-badge',
    '.ft-chat-free-quota-banner',
    '.ft-chat-free-quota-body',
    '.ft-chat-free-quota-title',
    '.ft-chat-free-quota-hint',
    '.ft-chat-free-quota-meta',
    '.ft-chat-free-quota-meta-success',
    '.ft-chat-free-quota-error',
    '.ft-chat-free-quota-notice',
    '.ft-chat-free-quota-actions',
    '.ft-chat-free-quota-dismiss',
  ]) {
    check(cssBlock.includes(cls), `new CSS block styles ${cls}`)
  }
}

// ── 11. StrictMode-safe ad fill effects + retry action parity ────────────────
{
  const chatPanel = readFileSync(join(here, 'ChatPanel.tsx'), 'utf8')
  const banner = readFileSync(join(here, 'FreeQuotaExhaustedBanner.tsx'), 'utf8')

  check(
    chatPanel.includes('const adContextRef = useRef({ prompt, reply, locale, adSurface, userTurnCount })') &&
      chatPanel.includes('adContextRef.current = { prompt, reply, locale, adSurface, userTurnCount }'),
    'ChatPanel stores volatile ad context in adContextRef during render',
  )
  check(
    chatPanel.includes(
      'if (!settled && requestedWorkingKeyRef.current === workingKey) {',
    ) &&
      chatPanel.includes('requestedWorkingKeyRef.current = null'),
    'ChatPanel resets requestedWorkingKeyRef when an unsettled Slot 1 fill is cleaned up',
  )
  check(
    chatPanel.includes(
      'if (!settled && requestedReplyKeyRef.current === replyKey) {',
    ) &&
      chatPanel.includes('requestedReplyKeyRef.current = null'),
    'ChatPanel resets requestedReplyKeyRef when an unsettled Slot 2 fill is cleaned up',
  )
  const resetStart = banner.indexOf('resetSucceeded ? (')
  const resetEnd = banner.indexOf(') : status ? (', resetStart)
  const resetBranch = resetStart >= 0 && resetEnd > resetStart ? banner.slice(resetStart, resetEnd) : ''
  check(
    resetBranch.includes('data-ft-free-quota-retry-btn="1"') &&
      resetBranch.includes("chat.freeQuota.retryNow"),
    'FreeQuotaExhaustedBanner offers retryNow in the resetSucceeded path',
  )
  const switchedStart = banner.indexOf('switchedModel ? (')
  const switchedEnd = banner.indexOf('</div>', switchedStart)
  const switchedBranch =
    switchedStart >= 0 && switchedEnd > switchedStart
      ? banner.slice(switchedStart, switchedEnd)
      : ''
  check(
    switchedBranch.includes("chat.freeQuota.switchedPaid") &&
      switchedBranch.includes('data-ft-free-quota-retry-btn="1"') &&
      switchedBranch.includes("chat.freeQuota.retryNow"),
    'FreeQuotaExhaustedBanner offers retryNow in the switchedModel path',
  )
}

// ── weekly quota reset time + auto refresh (no manual refresh button) ──
{
  const settingsCard = readFileSync(
    join(here, '..', 'layout', 'FatiaoFreeQuotaCard.tsx'),
    'utf8',
  )
  const pill = readFileSync(join(here, 'FreeModelQuotaPill.tsx'), 'utf8')
  check(
    !settingsCard.includes('data-ft-settings-free-quota-refresh') &&
      !settingsCard.includes("'chat.freeQuota.refresh'"),
    'quota card no longer renders a manual refresh button',
  )
  check(
    settingsCard.includes('FREE_QUOTA_FOREGROUND_REFRESH_MS') &&
      settingsCard.includes("'visibilitychange'") &&
      settingsCard.includes("'focus'"),
    'quota card auto-refreshes on foreground visibility/focus and on a timer',
  )
  check(
    settingsCard.includes('shouldFetchForResetReached') &&
      settingsCard.includes('inFlightRef'),
    'quota card refetches when reset time is reached without duplicate requests',
  )
  check(
    !settingsCard.includes("'chat.freeQuota.rollingPill'") &&
      settingsCard.includes('formatFreeQuotaResetLocal') &&
      settingsCard.includes("'chat.freeQuota.nextReset'"),
    'quota card shows the backend next-reset time instead of a 7-day pill',
  )
  check(
    pill.includes('onOpenChange') &&
      pill.includes('inFlightRef') &&
      pill.includes('formatFreeQuotaResetLocal') &&
      pill.includes("'chat.freeQuota.nextReset'") &&
      !pill.includes("'chat.freeQuota.rollingPill'") &&
      !pill.includes('data-ft-chat-quota-refresh'),
    'quota pill refetches when opened and shows the reset time',
  )
}

console.log(`\nfreeModelAds.selfcheck: ${checks - failed}/${checks} passed`)
if (failed > 0) {
  console.error(`freeModelAds.selfcheck: ${failed} FAILED`)
  process.exit(1)
}
console.log('freeModelAds.selfcheck: ALL PASSED')
