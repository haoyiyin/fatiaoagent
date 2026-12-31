#!/usr/bin/env node
/**
 * Free-model weekly quota reset-time gate.
 *
 * Run:
 *   node --import tsx apps/desktop/src/renderer/src/chat/freeQuotaResetTime.selfcheck.mjs
 *
 * Why this gate exists:
 *   - Both quota panels used to print a hardcoded "7-day rolling" pill. The UI
 *     must instead show the backend-provided next reset time in LOCAL time as
 *     `YYYY-MM-DD-HH-mm-ss` (4-digit year, 2 digits elsewhere), with a localized
 *     "next reset" label and `—` when the backend value is missing/invalid.
 *   - Zero values (epoch `0`, `"0"`) and unparsable dates must never render as a
 *     date, and an already-reached reset time must not trigger an infinite
 *     refetch loop when the backend keeps returning the same past timestamp.
 *   - The Simplified/Traditional quota titles and the language-menu names are
 *     pinned here (简体 + 繁体 must agree with the requested copy).
 */
import assert from 'node:assert/strict'

import {
  FREE_QUOTA_FOREGROUND_REFRESH_MS,
  formatFreeQuotaResetLocal,
  parseFreeQuotaResetMs,
  shouldFetchForResetReached,
} from './freeQuotaResetTime.ts'
import { localeDisplayName, setCurrentLocale, t } from '../i18n/i18n.ts'

let checks = 0
let failed = 0
function check(label, fn) {
  checks++
  try {
    fn()
  } catch (err) {
    failed++
    console.error(`FAIL: ${label}\n  ${err?.message ?? err}`)
  }
}

// ── zero padding on every field (year 4 digits, rest 2) ──
check('pads single-digit month/day/hour/minute/second', () => {
  // Local wall-clock constructor: the formatter must read local components.
  const value = new Date(2025, 0, 2, 3, 4, 5).toISOString()
  assert.equal(formatFreeQuotaResetLocal(value), '2025-01-02-03-04-05')
})
check('keeps 4-digit year and 2-digit fields for a late-month instant', () => {
  const value = new Date(2030, 10, 30, 23, 59, 9).toISOString()
  assert.equal(formatFreeQuotaResetLocal(value), '2030-11-30-23-59-09')
})

// ── local timezone switching: same instant, different wall clock ──
check('formats in an explicit local timezone (Asia/Shanghai)', () => {
  assert.equal(
    formatFreeQuotaResetLocal('2025-06-01T00:30:05Z', { timeZone: 'Asia/Shanghai' }),
    '2025-06-01-08-30-05',
  )
})
check('formats a different local timezone (America/New_York)', () => {
  assert.equal(
    formatFreeQuotaResetLocal('2025-06-01T00:30:05Z', { timeZone: 'America/New_York' }),
    '2025-05-31-20-30-05',
  )
})
check('midnight local hour renders as 00, not 24', () => {
  assert.equal(
    formatFreeQuotaResetLocal('2025-06-01T04:00:00Z', { timeZone: 'Asia/Shanghai' }),
    '2025-06-01-12-00-00',
  )
  assert.equal(
    formatFreeQuotaResetLocal('2025-06-01T00:00:00Z', { timeZone: 'UTC' }),
    '2025-06-01-00-00-00',
  )
})

// ── missing / invalid / zero values → empty string (never a fake date) ──
for (const [label, value] of [
  ['null', null],
  ['undefined', undefined],
  ['empty string', ''],
  ['whitespace', '   '],
  ['numeric zero', 0],
  ['string zero', '0'],
  ['negative epoch', -1],
  ['NaN', Number.NaN],
  ['Infinity', Number.POSITIVE_INFINITY],
  ['garbage string', 'not-a-date'],
  ['malformed ymd', '2025-13-45'],
]) {
  check(`rejects ${label}`, () => {
    assert.equal(formatFreeQuotaResetLocal(value), '')
    assert.equal(parseFreeQuotaResetMs(value), null)
  })
  check(`rejects ${label} in an explicit timezone too`, () => {
    assert.equal(formatFreeQuotaResetLocal(value, { timeZone: 'UTC' }), '')
  })
}

// ── reached-reset scheduling (one shot per reset value) ──
const resetAt = '2025-06-01T00:30:05Z'
const resetMs = Date.parse(resetAt)
check('not due before the reset time', () => {
  assert.equal(shouldFetchForResetReached(resetAt, null, resetMs - 1), false)
})
check('due exactly at the reset time', () => {
  assert.equal(shouldFetchForResetReached(resetAt, null, resetMs), true)
})
check('not due again once the same reset value was consumed (no dead loop)', () => {
  assert.equal(shouldFetchForResetReached(resetAt, resetAt, resetMs + 5_000), false)
})
check('a newer reset value is due again (account/period switch)', () => {
  const next = '2025-06-08T00:30:05Z'
  assert.equal(shouldFetchForResetReached(next, resetAt, Date.parse(next) + 1), true)
})
check('invalid reset value is never due', () => {
  assert.equal(shouldFetchForResetReached('0', null, Date.now()), false)
  assert.equal(shouldFetchForResetReached(null, null, Date.now()), false)
})
check('foreground refresh interval is about 60s', () => {
  assert.equal(FREE_QUOTA_FOREGROUND_REFRESH_MS, 60_000)
})

// ── copy: titles, next-reset label, language menu names ──
check('zh quota card title is 免费模型周额度', () => {
  assert.equal(t('zh', 'chat.freeQuota.title'), '免费模型周额度')
})
check('zh-hant quota card title is 免費模型週額度', () => {
  assert.equal(t('zh-hant', 'chat.freeQuota.title'), '免費模型週額度')
})
check('next-reset label is localized and takes the formatted time', () => {
  assert.equal(t('zh', 'chat.freeQuota.nextReset', { time: '2025-01-02-03-04-05' }), '下次重置 2025-01-02-03-04-05')
  assert.equal(
    t('zh-hant', 'chat.freeQuota.nextReset', { time: '2025-01-02-03-04-05' }),
    '下次重置 2025-01-02-03-04-05',
  )
  assert.match(t('en', 'chat.freeQuota.nextReset', { time: '—' }), /—/)
  assert.doesNotMatch(t('en', 'chat.freeQuota.nextReset', { time: '—' }), /7-day/)
})
check('language menu: zh UI names 简体中文 / 繁体中文', () => {
  setCurrentLocale('zh')
  assert.equal(localeDisplayName('zh'), '简体中文')
  assert.equal(localeDisplayName('zh-hant'), '繁体中文')
})
check('language menu: zh-hant UI names 簡體中文 / 繁體中文', () => {
  setCurrentLocale('zh-hant')
  assert.equal(localeDisplayName('zh'), '簡體中文')
  assert.equal(localeDisplayName('zh-hant'), '繁體中文')
})
check('language menu: other locales keep their translated names', () => {
  setCurrentLocale('zh')
  assert.equal(localeDisplayName('en'), 'English')
  assert.equal(localeDisplayName('ja'), '日本語')
  setCurrentLocale('zh-hant')
  assert.equal(localeDisplayName('en'), 'English')
  assert.equal(localeDisplayName('ja'), '日文')
  setCurrentLocale('zh')
})

// ── shared i18n key for the parallel sharing branch ──
check('oauth.sharing.needThirdPartyLogin exists in zh/en/hant', () => {
  const zh = t('zh', 'oauth.sharing.needThirdPartyLogin')
  assert.equal(zh, '请先登录支持共享的第三方 OAuth 账号')
  for (const locale of ['zh-hant', 'en', 'ja', 'ko', 'ru', 'vi', 'es', 'ar']) {
    const value = t(locale, 'oauth.sharing.needThirdPartyLogin')
    assert.ok(value && value !== 'oauth.sharing.needThirdPartyLogin', `${locale} missing translation`)
  }
  assert.match(t('en', 'oauth.sharing.needThirdPartyLogin'), /OAuth/)
})

console.log(`freeQuotaResetTime.selfcheck: ${checks - failed}/${checks} passed`)
if (failed > 0) process.exit(1)
