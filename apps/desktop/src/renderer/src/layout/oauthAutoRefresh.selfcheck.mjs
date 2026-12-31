#!/usr/bin/env node
/**
 * oauthAutoRefresh selfcheck — the pure policy behind the settings → Models
 * auto refresh. Why: the section must refresh models + balances on mount,
 * every 60s while in the foreground, and on visibility/focus resume without
 * ever polling in the background or storming the host on rapid focus changes.
 *
 * Run: node --import tsx apps/desktop/src/renderer/src/layout/oauthAutoRefresh.selfcheck.mjs
 */
import assert from 'node:assert/strict'

const { AUTO_REFRESH_INTERVAL_MS, AUTO_REFRESH_MIN_GAP_MS, isAutoRefreshForeground, shouldAutoRefresh } =
  await import('./oauthAutoRefresh.ts')

let c = 0
function ok(value, message) {
  if (!value) throw new Error(`✗ ${message}`)
  c++
  console.log(`  ok ${message}`)
}

ok(AUTO_REFRESH_INTERVAL_MS === 60000, 'foreground interval is 60s')
ok(
  AUTO_REFRESH_MIN_GAP_MS > 0 && AUTO_REFRESH_MIN_GAP_MS < AUTO_REFRESH_INTERVAL_MS,
  'the storm guard is a smaller, positive gap',
)

ok(isAutoRefreshForeground('visible') === true, 'visible counts as foreground')
ok(isAutoRefreshForeground(undefined) === true, 'unknown visibility behaves as foreground')
ok(isAutoRefreshForeground(null) === true, 'null visibility behaves as foreground')
ok(isAutoRefreshForeground('hidden') === false, 'hidden is background')

ok(shouldAutoRefresh(1_700_000_000_000, 0) === true, 'the first refresh always runs (no prior stamp)')
ok(shouldAutoRefresh(1_000 + AUTO_REFRESH_MIN_GAP_MS - 1, 1_000) === false, 'a refresh inside the gap is suppressed')
ok(shouldAutoRefresh(1_000 + AUTO_REFRESH_MIN_GAP_MS, 1_000) === true, 'the gap boundary is inclusive')
ok(shouldAutoRefresh(120_000, 1_000, 0) === true, 'an explicit zero gap disables the guard')
ok(shouldAutoRefresh(500, 1_000) === true, 'a backwards clock never stalls auto refresh forever')
ok(shouldAutoRefresh(Number.NaN, 0) === false, 'a non-finite clock is refused')

console.log(`\noauthAutoRefresh: ${c} assertions passed`)
assert.ok(c > 0)
