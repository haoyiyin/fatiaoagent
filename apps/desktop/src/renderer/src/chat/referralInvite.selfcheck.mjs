#!/usr/bin/env node
/**
 * Shared "invite a friend" entry selfcheck.
 *
 * Run:
 *   node --import tsx apps/desktop/src/renderer/src/chat/referralInvite.selfcheck.mjs
 *
 * Why this gate exists:
 *   The Settings quota card and the chat quota pill both expose exactly one
 *   "invite friends" action. It must open the SAME static Fatiao AI referrals
 *   page (fixed origin + locale + tab=referrals) — never the server-supplied
 *   `status.referral.inviteUrl`, which may be missing or not generated yet, and
 *   must never gate the button. The native external-link API wins; only when
 *   that method does not exist in the current browser environment do we open a
 *   real `noopener,noreferrer` window ourselves. A rejecting native call is
 *   reported, not re-routed through `window.open` (one click, one page).
 */
import { installTsHooks } from '../../../../scripts/selfcheckHarness.mjs'

installTsHooks()

const referralInvite = await import('./referralInvite.ts')
const { buildReferralInviteUrl, openReferralInvite } = referralInvite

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

const tick = () => new Promise((resolve) => setTimeout(resolve, 10))

// ── 1. One static HTTPS target: fixed origin, locale, tab=referrals ─────────
{
  check(
    buildReferralInviteUrl('zh') === 'https://fatiaoai.com/console?tab=referrals&lang=zh',
    'zh invite URL is the static console referrals page',
  )
  check(
    buildReferralInviteUrl('en') === 'https://fatiaoai.com/console?tab=referrals&lang=en',
    'en invite URL is the same page in en',
  )
  check(
    buildReferralInviteUrl('zh-hant') === 'https://fatiaoai.com/console?tab=referrals&lang=zh-TW',
    'zh-hant invite URL folds to the site zh-TW code',
  )
  check(
    buildReferralInviteUrl('ja') === 'https://fatiaoai.com/console?tab=referrals&lang=ja',
    'ja invite URL keeps the site ja code',
  )
  check(
    buildReferralInviteUrl('ar').startsWith('https://fatiaoai.com/console?') &&
      buildReferralInviteUrl('ar').includes('tab=referrals'),
    'an unmapped locale still lands on the fixed HTTPS referrals page',
  )
  check(
    !/\/r\/|inviteUrl|referral=/i.test(buildReferralInviteUrl('zh')),
    'invite URL never embeds a server-issued referral link or missing invite data',
  )
}

// ── 2. Native external-link API first, exactly once ─────────────────────────
{
  const opened = []
  const windowOpens = []
  globalThis.window = {
    api: {
      modelAuthOAuthOpenExternal: async (url) => {
        opened.push(url)
      },
    },
    open: (url, target, features) => {
      windowOpens.push([url, target, features])
      return {}
    },
  }
  try {
    openReferralInvite({ locale: 'zh' })
    check(opened.length === 1, 'native opener is called synchronously and exactly once per click')
    check(
      opened[0] === 'https://fatiaoai.com/console?tab=referrals&lang=zh',
      'native opener receives the static referrals URL',
    )
    check(windowOpens.length === 0, 'no fallback window is opened when the native API exists')
    await tick()
  } finally {
    delete globalThis.window
  }

  // Promise-returning native opener that rejects: swallowed, no second path.
  let unhandled = 0
  const onUnhandled = () => {
    unhandled++
  }
  process.on('unhandledRejection', onUnhandled)
  const rejects = []
  let threw = false
  globalThis.window = {
    api: {
      modelAuthOAuthOpenExternal: () => Promise.reject(new Error('native denied')),
    },
    open: (url) => {
      rejects.push(url)
      return {}
    },
  }
  try {
    openReferralInvite({ locale: 'en' })
  } catch {
    threw = true
  }
  await tick()
  process.off('unhandledRejection', onUnhandled)
  delete globalThis.window
  check(!threw, 'a rejecting native opener does not throw out of the click handler')
  check(unhandled === 0, 'a rejecting native opener is awaited/caught (no unhandled rejection)')
  check(
    rejects.length === 0,
    'NEG: a rejected native open is not re-routed through window.open (no double open)',
  )

  // Synchronous bridge throw stays contained as well.
  let syncThrows = false
  let syncWindowOpens = 0
  globalThis.window = {
    api: {
      modelAuthOAuthOpenExternal: () => {
        throw new Error('bridge closed')
      },
    },
    open: () => {
      syncWindowOpens++
      return {}
    },
  }
  try {
    openReferralInvite({ locale: 'ja' })
  } catch {
    syncThrows = true
  }
  delete globalThis.window
  check(!syncThrows, 'a synchronously throwing native opener does not break the surface')
  check(syncWindowOpens === 0, 'a synchronously throwing native opener is not double-opened')
}

// ── 3. Browser environment without the native method opens the real page ────
{
  const calls = []
  globalThis.window = {
    api: {},
    open: (url, target, features) => {
      calls.push([url, target, features])
      return {}
    },
  }
  try {
    openReferralInvite({ locale: 'zh' })
    check(calls.length === 1, 'no native method: window.open runs synchronously exactly once')
    check(
      calls[0][0] === 'https://fatiaoai.com/console?tab=referrals&lang=zh' &&
        calls[0][1] === '_blank' &&
        calls[0][2] === 'noopener,noreferrer',
      'browser fallback opens the fixed HTTPS page in a noopener,noreferrer window',
    )
  } finally {
    delete globalThis.window
  }

  let blockedThrew = false
  globalThis.window = {
    api: {},
    open: () => null,
  }
  try {
    openReferralInvite({ locale: 'zh' })
  } catch {
    blockedThrew = true
  }
  delete globalThis.window
  check(!blockedThrew, 'a popup-blocked window.open does not throw out of the click handler')

  let throwingOpenThrew = false
  globalThis.window = {
    api: {},
    open: () => {
      throw new Error('popup blocked')
    },
  }
  try {
    openReferralInvite({ locale: 'en' })
  } catch {
    throwingOpenThrew = true
  }
  delete globalThis.window
  check(!throwingOpenThrew, 'a synchronously throwing window.open is swallowed')

  let missingOpenerThrew = false
  globalThis.window = { api: {} }
  try {
    openReferralInvite({ locale: 'zh' })
  } catch {
    missingOpenerThrew = true
  }
  delete globalThis.window
  check(!missingOpenerThrew, 'a browser with no window.open at all stays silent')

  let noWindowThrew = false
  try {
    openReferralInvite({ locale: 'zh' })
  } catch {
    noWindowThrew = true
  }
  check(!noWindowThrew, 'a plain node host with no window stays silent')
}

// ── 4. Helper surface stays minimal (no test-only/openExternal seam) ───────
{
  check(
    !('resolveReferralExternalOpener' in referralInvite) &&
      !('ReferralExternalOpener' in referralInvite),
    'helper does not export a separate/unused external opener',
  )
  check(
    typeof buildReferralInviteUrl === 'function' && typeof openReferralInvite === 'function',
    'helper exports only the URL builder and the invite action',
  )
}

console.log(`\nreferralInvite.selfcheck: ${checks - failed}/${checks} passed`)
if (failed) process.exit(1)
