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
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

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
  ['invalid calendar day', '2030-02-30'],
  ['invalid calendar datetime', '2030-02-30T12:00:00Z'],
  ['non-leap Feb 29', '2030-02-29'],
  ['extreme epoch at JS Date max year', 8_640_000_000_000_000],
  ['extreme epoch past JS Date max', 8_640_000_000_000_001],
  ['extreme epoch max safe integer', Number.MAX_SAFE_INTEGER],
  ['extreme epoch numeric string', '99999999999999999999'],
  ['year 10000 epoch', 253_402_300_800_000],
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
  assert.equal(shouldFetchForResetReached('2030-02-30', null, Date.now()), false)
  assert.equal(shouldFetchForResetReached('2030-02-30T12:00:00Z', null, Date.now()), false)
  assert.equal(shouldFetchForResetReached(8_640_000_000_000_000, null, Date.now()), false)
  assert.equal(shouldFetchForResetReached(Number.MAX_SAFE_INTEGER, null, Date.now()), false)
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


// ── runtime component tests: timers, due refresh, hidden/StrictMode/stale races ──
const { parseHTML } = await import(
  pathToFileURL(join(process.cwd(), 'node_modules/linkedom/cjs/index.js')).href
)
const { window, document } = parseHTML(
  '<!DOCTYPE html><html><body><div id="root"></div></body></html>',
)
globalThis.window = window
globalThis.document = document
try {
  Object.defineProperty(globalThis, 'navigator', {
    value: { userAgent: 'node' },
    configurable: true,
  })
} catch {
  /* Node 22 exposes navigator as a getter-only global */
}
window.location = { protocol: 'file:', href: 'file:///selfcheck', hostname: 'selfcheck' }
globalThis.location = window.location
globalThis.getComputedStyle =
  window.getComputedStyle?.bind(window) ?? (() => ({ getPropertyValue: () => '' }))
globalThis.requestAnimationFrame = (cb) => setTimeout(() => cb(0), 0)
globalThis.cancelAnimationFrame = (id) => clearTimeout(id)
globalThis.ResizeObserver = class {
  observe() {}
  unobserve() {}
  disconnect() {}
}
window.matchMedia = () => ({
  matches: false,
  addEventListener() {},
  removeEventListener() {},
  addListener() {},
  removeListener() {},
})
window.requestAnimationFrame = globalThis.requestAnimationFrame
for (const key of [
  'ShadowRoot',
  'DocumentFragment',
  'Document',
  'HTMLElement',
  'Element',
  'Node',
  'HTMLInputElement',
  'HTMLTextAreaElement',
  'HTMLSpanElement',
  'HTMLDivElement',
  'HTMLButtonElement',
  'HTMLSelectElement',
  'SVGElement',
  'MutationObserver',
  'CustomEvent',
  'KeyboardEvent',
  'MouseEvent',
  'Event',
  'FocusEvent',
  'CSSStyleSheet',
  'NodeList',
  'HTMLCollection',
  'HTMLTemplateElement',
  'DOMParser',
  'XMLSerializer',
  'Image',
  'HTMLIFrameElement',
]) {
  if (window[key] !== undefined) globalThis[key] = window[key]
}
const memoryStorage = new Map()
globalThis.localStorage = {
  getItem: (k) => (memoryStorage.has(k) ? memoryStorage.get(k) : null),
  setItem: (k, v) => memoryStorage.set(k, String(v)),
  removeItem: (k) => memoryStorage.delete(k),
  clear: () => memoryStorage.clear(),
}
window.localStorage = globalThis.localStorage
globalThis.IS_REACT_ACT_ENVIRONMENT = true

let visibility = 'visible'
Object.defineProperty(document, 'visibilityState', {
  get: () => visibility,
  configurable: true,
})
Object.defineProperty(document, 'hidden', {
  get: () => visibility === 'hidden',
  configurable: true,
})
function setVisibility(next) {
  const prev = visibility
  visibility = next
  if (prev !== next) document.dispatchEvent(new window.Event('visibilitychange'))
}

let statusHandler = async () => ({ ok: true, value: null })
let resetHandler = async () => ({ ok: false, message: 'unused' })
window.api = {
  modelAuthFatiaoAiFreeQuotaStatus: (params) => statusHandler(params),
  modelAuthFatiaoAiFreeQuotaReset: (...args) => resetHandler(...args),
}

const React = await import(
  pathToFileURL(join(process.cwd(), 'node_modules/react/index.js')).href
)
globalThis.React = React
const { createRoot } = await import(
  pathToFileURL(join(process.cwd(), 'node_modules/react-dom/client.js')).href
)
const TestUtils = await import(
  pathToFileURL(join(process.cwd(), 'node_modules/react-dom/test-utils.js')).href
)
const act = React.act ?? TestUtils.act
const { default: FatiaoFreeQuotaCard } = await import(
  new URL('../layout/FatiaoFreeQuotaCard.tsx', import.meta.url).href
)
const { default: FreeModelQuotaPill } = await import(
  new URL('./FreeModelQuotaPill.tsx', import.meta.url).href
)

const realSetTimeout = globalThis.setTimeout.bind(globalThis)
const sleep = (ms) => new Promise((resolve) => realSetTimeout(resolve, ms))
async function settle(rounds = 8) {
  for (let i = 0; i < rounds; i++) await sleep(0)
}
function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}
const BASE_NOW = Date.UTC(2026, 5, 1, 0, 0, 0)
function makeStatus({ usedPct = 25, resetAt, exhausted = false, availableCount = 0 } = {}) {
  return {
    beijingDate: '2026-06-01',
    dayStart: '2026-06-01T00:00:00Z',
    dayEnd: '2026-06-02T00:00:00Z',
    quotaActive: true,
    resetAt,
    weeklyQuota: {
      active: true,
      usedPct,
      remainingPct: exhausted ? 0 : 100 - usedPct,
      isExhausted: exhausted,
      limitTokens: 1000,
      usedTokens: usedPct * 10,
      resetAt,
    },
    usedPct,
    remainingPct: exhausted ? 0 : 100 - usedPct,
    isExhausted: exhausted,
    vouchers: {
      availableCount,
      pendingCount: 0,
      isExhausted: exhausted && availableCount === 0,
      canResetNow: exhausted && availableCount > 0,
      expiryDays: 7,
      nextExpiringAt: null,
    },
    referral: {
      code: 'code',
      inviteUrl: 'https://example.test/invite',
      qualifiedFriends: 0,
      pendingFriends: 0,
      vouchersEarnedTotal: 0,
    },
  }
}
const okStatus = (status) => ({ ok: true, value: status })

async function mount(element, { strict = false } = {}) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  const wrap = (el) =>
    strict ? React.createElement(React.StrictMode, null, el) : el
  const render = async (el) => {
    await act(async () => {
      root.render(wrap(el))
    })
    await settle()
  }
  await render(element)
  let unmounted = false
  return {
    host,
    render,
    text: () => host.textContent || '',
    query: (sel) => host.querySelector(sel),
    async unmount() {
      if (unmounted) return
      unmounted = true
      await act(async () => {
        root.unmount()
      })
      host.remove()
      await settle()
    },
  }
}
function createClock(startMs) {
  const realSet = globalThis.setTimeout
  const realClear = globalThis.clearTimeout
  const realNow = Date.now
  let now = startMs
  let nextId = 1
  const timers = new Map()
  globalThis.setTimeout = (cb, ms = 0, ...args) => {
    const delay = Math.max(0, Number(ms) || 0)
    // Leave React/antd's 0ms scheduling mechanics on the real event loop; only
    // quota poll/reset timers are captured deterministically.
    if (delay < 50) return realSet(cb, delay, ...args)
    const id = nextId++
    timers.set(id, { id, cb, ms, delay, args, due: now + delay })
    return id
  }
  globalThis.clearTimeout = (handle) => {
    if (timers.has(handle)) {
      timers.delete(handle)
      return
    }
    realClear(handle)
  }
  Date.now = () => now
  return {
    get now() {
      return now
    },
    timers: () => [...timers.values()].sort((a, b) => a.due - b.due),
    async fire(timer) {
      if (!timers.has(timer.id)) return false
      timers.delete(timer.id)
      now = Math.max(now, timer.due)
      await act(async () => {
        timer.cb(...timer.args)
      })
      await settle()
      return true
    },
    restore() {
      globalThis.setTimeout = realSet
      globalThis.clearTimeout = realClear
      Date.now = realNow
    },
  }
}

async function checkAsync(label, fn) {
  checks++
  try {
    await fn()
  } catch (err) {
    failed++
    console.error(`FAIL: ${label}\n  ${err?.message ?? err}`)
  }
}

const helperModule = await import('./freeQuotaResetTime.ts')
check('foreground delay helper targets min(60s, future reset + tolerance)', () => {
  assert.equal(typeof helperModule.computeFreeQuotaForegroundDelay, 'function')
  const now = BASE_NOW
  const near = new Date(now + 5_000).toISOString()
  const delay = helperModule.computeFreeQuotaForegroundDelay(near, now)
  assert.ok(delay > 5_000 && delay < 5_500, `near delay=${delay}`)
  assert.equal(
    helperModule.computeFreeQuotaForegroundDelay(new Date(now + 120_000).toISOString(), now),
    FREE_QUOTA_FOREGROUND_REFRESH_MS,
  )
  assert.equal(
    helperModule.computeFreeQuotaForegroundDelay(new Date(now - 5_000).toISOString(), now),
    FREE_QUOTA_FOREGROUND_REFRESH_MS,
  )
  assert.equal(helperModule.computeFreeQuotaForegroundDelay('2030-02-30', now), FREE_QUOTA_FOREGROUND_REFRESH_MS)
  assert.equal(helperModule.computeFreeQuotaForegroundDelay(8_640_000_000_000_000, now), FREE_QUOTA_FOREGROUND_REFRESH_MS)
})
check('document visibility helper treats only hidden as background', () => {
  assert.equal(typeof helperModule.isFreeQuotaDocumentVisible, 'function')
  assert.equal(helperModule.isFreeQuotaDocumentVisible({ visibilityState: 'hidden' }), false)
  assert.equal(helperModule.isFreeQuotaDocumentVisible({ visibilityState: 'visible' }), true)
  assert.equal(helperModule.isFreeQuotaDocumentVisible(null), true)
})

await checkAsync('card timer fires at future resetAt, consumes reached value, never loops', async () => {
  visibility = 'visible'
  const clock = createClock(BASE_NOW)
  const resetAt = new Date(BASE_NOW + 5_000).toISOString()
  let calls = 0
  statusHandler = async () => {
    calls++
    return okStatus(makeStatus({ usedPct: 25, resetAt }))
  }
  const view = await mount(React.createElement(FatiaoFreeQuotaCard, { locale: 'zh' }))
  try {
    assert.equal(calls, 1, 'initial foreground load')
    const first = clock.timers()[0]
    assert.ok(first, 'card armed a foreground timer')
    assert.ok(
      first.delay < 10_000 && first.delay < FREE_QUOTA_FOREGROUND_REFRESH_MS,
      `timer delay ${first.delay} must target future resetAt instead of fixed 60s`,
    )
    await clock.fire(first)
    assert.equal(calls, 2, 'due timer refreshed once')
    const next = clock.timers()
    assert.ok(next.length >= 1, 'card re-armed a timer after due refresh')
    assert.ok(
      next.every((t) => t.delay >= 50_000),
      `same expired resetAt must not re-arm immediately: ${next.map((t) => t.delay).join(',')}`,
    )
    assert.equal(calls, 2, 'no immediate duplicate fetch after same expired value')
  } finally {
    await view.unmount()
    clock.restore()
  }
})

await checkAsync('card due-time failure consumes resetAt and stays on 60s cadence', async () => {
  visibility = 'visible'
  const clock = createClock(BASE_NOW)
  const resetAt = new Date(BASE_NOW + 5_000).toISOString()
  let calls = 0
  statusHandler = async () => {
    calls++
    if (calls === 1) return okStatus(makeStatus({ usedPct: 25, resetAt }))
    throw new Error('network down at due time')
  }
  const view = await mount(React.createElement(FatiaoFreeQuotaCard, { locale: 'zh' }))
  try {
    assert.equal(calls, 1)
    const first = clock.timers()[0]
    assert.ok(first && first.delay < 10_000, 'future resetAt timer is scheduled')
    await clock.fire(first)
    assert.equal(calls, 2, 'failed due-time refresh was attempted once')
    const next = clock.timers()
    assert.ok(next.length >= 1, 'timer re-armed after failed refresh')
    assert.ok(
      next.every((t) => t.delay >= 50_000),
      `failure must not loop immediately: ${next.map((t) => t.delay).join(',')}`,
    )
    assert.equal(calls, 2, 'no retry loop after failure')
  } finally {
    await view.unmount()
    clock.restore()
  }
})

await checkAsync('card hidden mount/focus never hits network and fetches when visible', async () => {
  visibility = 'hidden'
  const resetAt = new Date(Date.now() + 60_000).toISOString()
  let calls = 0
  statusHandler = async () => {
    calls++
    return okStatus(makeStatus({ usedPct: 25, resetAt }))
  }
  const card = await mount(React.createElement(FatiaoFreeQuotaCard, { locale: 'zh' }))
  try {
    assert.equal(calls, 0, 'card hidden mount must not fetch')
    window.dispatchEvent(new window.Event('focus'))
    await settle()
    assert.equal(calls, 0, 'card hidden focus must not fetch')
    setVisibility('visible')
    await settle()
    assert.equal(calls, 1, 'card fetches when it becomes visible')
  } finally {
    await card.unmount()
    setVisibility('visible')
  }
})

await checkAsync('pill hidden mount never hits network', async () => {
  visibility = 'hidden'
  const resetAt = new Date(Date.now() + 60_000).toISOString()
  let calls = 0
  statusHandler = async () => {
    calls++
    return okStatus(makeStatus({ usedPct: 25, resetAt }))
  }
  const pill = await mount(
    React.createElement(FreeModelQuotaPill, {
      locale: 'zh',
      modelId: 'm1',
      initialStatus: makeStatus({ usedPct: 30, resetAt }),
    }),
  )
  try {
    assert.equal(calls, 0, 'pill hidden mount must not fetch')
  } finally {
    await pill.unmount()
    setVisibility('visible')
  }
})

await checkAsync('card StrictMode clears inFlight and old finally keeps newer request', async () => {
  visibility = 'visible'
  const resetAt = new Date(Date.now() + 60_000).toISOString()
  const pending = []
  let calls = 0
  statusHandler = () => {
    calls++
    const d = deferred()
    pending.push(d)
    return d.promise
  }
  const view = await mount(React.createElement(FatiaoFreeQuotaCard, { locale: 'zh' }), {
    strict: true,
  })
  try {
    assert.equal(calls, 2, 'card StrictMode remount sends a fresh request')
    pending[0].resolve(okStatus(makeStatus({ usedPct: 11, resetAt })))
    await settle()
    window.dispatchEvent(new window.Event('focus'))
    await settle()
    assert.equal(
      calls,
      2,
      'stale finally must not clear inFlight owned by the newer request',
    )
    pending[1].resolve(okStatus(makeStatus({ usedPct: 77, resetAt })))
    await settle()
    assert.match(view.text(), /77%/, 'newer response renders')
  } finally {
    await view.unmount()
  }
})

await checkAsync('pill StrictMode clears inFlight so remount sends a fresh request', async () => {
  visibility = 'visible'
  const resetAt = new Date(Date.now() + 60_000).toISOString()
  const pending = []
  let calls = 0
  statusHandler = () => {
    calls++
    const d = deferred()
    pending.push(d)
    return d.promise
  }
  const pillView = await mount(
    React.createElement(FreeModelQuotaPill, {
      locale: 'zh',
      modelId: 'm1',
      initialStatus: makeStatus({ usedPct: 20, resetAt }),
    }),
    { strict: true },
  )
  try {
    assert.equal(calls, 2, 'pill StrictMode remount sends a fresh request')
    pending[0].resolve(okStatus(makeStatus({ usedPct: 15, resetAt })))
    await settle()
    pending[1].resolve(okStatus(makeStatus({ usedPct: 66, resetAt })))
    await settle()
    const pillText = pillView.query('[data-ft-chat-free-quota-pill="1"]')?.textContent ?? ''
    assert.match(pillText, /66%/, 'pill newer response renders after stale one settles')
  } finally {
    await pillView.unmount()
  }
})

await checkAsync('pill parent initialStatus change invalidates old in-flight response', async () => {
  visibility = 'visible'
  const resetAt = new Date(Date.now() + 60_000).toISOString()
  const stale = deferred()
  let calls = 0
  statusHandler = () => {
    calls++
    return stale.promise
  }
  const observed = []
  const makeEl = (status) =>
    React.createElement(FreeModelQuotaPill, {
      locale: 'zh',
      modelId: 'm1',
      initialStatus: status,
      onStatusChange: (next) => observed.push(next),
    })
  const view = await mount(makeEl(makeStatus({ usedPct: 20, resetAt })))
  try {
    assert.equal(calls, 1)
    await view.render(makeEl(makeStatus({ usedPct: 80, resetAt })))
    stale.resolve(okStatus(makeStatus({ usedPct: 10, resetAt })))
    await settle()
    const pillText = view.query('[data-ft-chat-free-quota-pill="1"]')?.textContent ?? ''
    assert.match(pillText, /80%/, 'new parent initialStatus wins')
    assert.doesNotMatch(pillText, /10%/, 'old response does not overwrite newer initialStatus')
    assert.equal(observed.length, 0, 'stale response must not call onStatusChange')
  } finally {
    await view.unmount()
  }
})

await checkAsync('pill model switch invalidates old response and fetches for new model', async () => {
  visibility = 'visible'
  const resetAt = new Date(Date.now() + 60_000).toISOString()
  const first = deferred()
  const second = deferred()
  const paramsSeen = []
  let calls = 0
  statusHandler = (params) => {
    calls++
    paramsSeen.push(params)
    return calls === 1 ? first.promise : second.promise
  }
  const sharedInitial = makeStatus({ usedPct: 20, resetAt })
  const makeEl = (modelId) =>
    React.createElement(FreeModelQuotaPill, {
      locale: 'zh',
      modelId,
      initialStatus: sharedInitial,
    })
  const view = await mount(makeEl('m1'))
  try {
    assert.equal(calls, 1)
    await view.render(makeEl('m2'))
    assert.equal(calls, 2, 'model switch starts a fresh request')
    assert.equal(paramsSeen.at(-1)?.modelId, 'm2', 'new request carries the new modelId')
    first.resolve(okStatus(makeStatus({ usedPct: 11, resetAt })))
    await settle()
    const beforeSecond = view.query('[data-ft-chat-free-quota-pill="1"]')?.textContent ?? ''
    assert.doesNotMatch(beforeSecond, /11%/, 'old model response does not overwrite')
    second.resolve(okStatus(makeStatus({ usedPct: 67, resetAt })))
    await settle()
    const afterSecond = view.query('[data-ft-chat-free-quota-pill="1"]')?.textContent ?? ''
    assert.match(afterSecond, /67%/, 'new model response renders')
  } finally {
    await view.unmount()
  }
})

await checkAsync('reset result is not overwritten by an older pending status request', async () => {
  visibility = 'visible'
  const resetAt = new Date(Date.now() + 60_000).toISOString()
  const exhausted = makeStatus({ usedPct: 100, resetAt, exhausted: true, availableCount: 1 })
  const oldStatus = deferred()
  let statusCalls = 0
  statusHandler = () => {
    statusCalls++
    if (statusCalls === 1) return okStatus(exhausted)
    return oldStatus.promise
  }
  const resetDeferred = deferred()
  resetHandler = () => resetDeferred.promise
  const view = await mount(React.createElement(FatiaoFreeQuotaCard, { locale: 'zh' }))
  try {
    assert.equal(statusCalls, 1)
    window.dispatchEvent(new window.Event('focus'))
    await settle()
    assert.equal(statusCalls, 2, 'focus started a status refresh before reset')
    const resetBtn = view.query('[data-ft-settings-free-quota-reset="1"]')
    assert.ok(resetBtn, 'reset button rendered')
    await act(async () => {
      resetBtn.dispatchEvent(new window.Event('click', { bubbles: true, cancelable: true }))
    })
    resetDeferred.resolve({
      ok: true,
      value: { status: exhausted, resetAt, voucherId: 'v1' },
    })
    await settle()
    oldStatus.resolve(okStatus(makeStatus({ usedPct: 99, resetAt })))
    await settle()
    assert.match(view.text(), /0%|已用 0/, 'reset result stays applied')
    assert.doesNotMatch(view.text(), /99%/, 'older pending status does not overwrite reset')
  } finally {
    await view.unmount()
  }
})

console.log(`freeQuotaResetTime.selfcheck: ${checks - failed}/${checks} passed`)
if (failed > 0) process.exit(1)
