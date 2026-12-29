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
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { t } from '../i18n/i18n.ts'
import { isDailyLimitErrorRow } from './errorRetry.ts'
import {
  createViewabilityTracker,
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

// ── 8. Static hygiene on the new .ts/.tsx component/model files ─────────────
{
  const files = [
    'freeModelAdsModel.ts',
    'FreeModelSponsorCard.tsx',
    'FreeModelReplyAd.tsx',
    'FreeQuotaExhaustedBanner.tsx',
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
  check(t('zh', 'chat.freeQuota.bannerTitle') === '今日免费模型额度已用完', 'zh quota title')
  check(t('en', 'chat.freeQuota.bannerTitle') === 'Daily free model quota reached', 'en quota title')
  check(
    t('zh', 'chat.freeQuota.voucherProgress', {
      available: 2,
      used: 1,
      limit: 3,
      qualified: 4,
    }).includes('2') &&
      t('en', 'chat.freeQuota.switchedPaid', { model: 'GLM 5' }).includes('GLM 5'),
    'placeholder interpolation works in shipped dictionaries',
  )
  const cjk = /[\u4e00-\u9fff]/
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
  ]
  check(
    enKeys.every((key) => typeof t('en', key) === 'string' && !cjk.test(t('en', key))),
    'all new en keys carry no Chinese characters',
  )
  check(
    enKeys.every((key) => t('zh', key) !== key && t('en', key) !== key),
    'all new keys resolve in zh and en',
  )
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

console.log(`\nfreeModelAds.selfcheck: ${checks - failed}/${checks} passed`)
if (failed > 0) {
  console.error(`freeModelAds.selfcheck: ${failed} FAILED`)
  process.exit(1)
}
console.log('freeModelAds.selfcheck: ALL PASSED')
