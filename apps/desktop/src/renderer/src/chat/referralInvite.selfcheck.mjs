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

const {
  buildReferralInviteUrl,
  openReferralInvite,
  resolveReferralExternalOpener,
} = await import('./referralInvite.ts')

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
    'invite URL never embeds a server-issued referral link',
  )
}

// ── 2. Native external-link API first, exactly once ─────────────────────────
{
  const opened = []
  const windowOpens = []
  openReferralInvite({
    locale: 'zh',
    openExternal: (url) => {
      opened.push(url)
    },
    openWindow: (url, target, features) => {
      windowOpens.push([url, target, features])
      return {}
    },
  })
  check(opened.length === 1, 'native opener is called exactly once per click')
  check(
    opened[0] === 'https://fatiaoai.com/console?tab=referrals&lang=zh',
    'native opener receives the static referrals URL',
  )
  check(windowOpens.length === 0, 'no fallback window is opened when the native API exists')

  // Promise-returning native opener that rejects: swallowed, no second path.
  let unhandled = 0
  const onUnhandled = () => {
    unhandled++
  }
  process.on('unhandledRejection', onUnhandled)
  const rejects = []
  let threw = false
  try {
    openReferralInvite({
      locale: 'en',
      openExternal: () => Promise.reject(new Error('native denied')),
      openWindow: (url) => {
        rejects.push(url)
        return {}
      },
    })
  } catch {
    threw = true
  }
  await tick()
  process.off('unhandledRejection', onUnhandled)
  check(!threw, 'a rejecting native opener does not throw out of the click handler')
  check(unhandled === 0, 'a rejecting native opener is awaited/caught (no unhandled rejection)')
  check(
    rejects.length === 0,
    'NEG: a rejected native open is not re-routed through window.open (no double open)',
  )

  // Synchronous bridge throw stays contained as well.
  let syncThrows = false
  let syncWindowOpens = 0
  try {
    openReferralInvite({
      locale: 'ja',
      openExternal: () => {
        throw new Error('bridge closed')
      },
      openWindow: () => {
        syncWindowOpens++
        return {}
      },
    })
  } catch {
    syncThrows = true
  }
  check(!syncThrows, 'a synchronously throwing native opener does not break the surface')
  check(syncWindowOpens === 0, 'a synchronously throwing native opener is not double-opened')
}

// ── 3. Browser environment without the native method opens the real page ────
{
  const calls = []
  openReferralInvite({
    locale: 'zh',
    openExternal: null,
    openWindow: (url, target, features) => {
      calls.push([url, target, features])
      return {}
    },
  })
  check(calls.length === 1, 'no native method: window.open runs exactly once')
  check(
    calls[0][0] === 'https://fatiaoai.com/console?tab=referrals&lang=zh' &&
      calls[0][1] === '_blank' &&
      calls[0][2] === 'noopener,noreferrer',
    'browser fallback opens the fixed HTTPS page in a noopener,noreferrer window',
  )

  let blockedThrew = false
  try {
    openReferralInvite({ locale: 'zh', openExternal: null, openWindow: () => null })
  } catch {
    blockedThrew = true
  }
  check(!blockedThrew, 'a popup-blocked window.open does not throw out of the click handler')

  let missingOpenerThrew = false
  try {
    openReferralInvite({ locale: 'zh', openExternal: null, openWindow: null })
  } catch {
    missingOpenerThrew = true
  }
  check(!missingOpenerThrew, 'a browser with no window.open at all stays silent')
}

// ── 4. Native opener resolution reads the host bridge, never throws ─────────
{
  check(
    resolveReferralExternalOpener() === null,
    'no host bridge (plain node) resolves to no native opener',
  )

  const seen = []
  globalThis.window = {
    api: {
      modelAuthOAuthOpenExternal: async (url) => {
        seen.push(url)
      },
    },
  }
  const native = resolveReferralExternalOpener()
  check(typeof native === 'function', 'host bridge exposes the native external opener')
  await native('https://fatiaoai.com/console?tab=referrals&lang=zh')
  check(seen.length === 1, 'resolved native opener forwards the URL to the host bridge')
  delete globalThis.window

  globalThis.window = {
    api: {
      modelAuthOAuthOpenExternal: () => {
        throw new Error('preload gone')
      },
    },
  }
  check(
    typeof resolveReferralExternalOpener() === 'function',
    'resolution itself never throws when the bridge calls fail',
  )
  delete globalThis.window
}

console.log(`\nreferralInvite.selfcheck: ${checks - failed}/${checks} passed`)
if (failed) process.exit(1)
