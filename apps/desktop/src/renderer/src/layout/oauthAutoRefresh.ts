/**
 * Foreground auto-refresh policy for the settings → Models section.
 *
 * The section reads its model list + cached host balances on mount, pairs the
 * host's own 60s quota polling with unsubscribe/resubscribe on visibility, and
 * force-refreshes only a signed-in FatiaoAI wallet when returning to the
 * foreground. These helpers keep the timing policy pure:
 * - a 60s foreground timer only (timer reads never re-register the host),
 * - no work while the document is hidden (后台不轮询),
 * - a minimum gap so mount / visibility / focus / login can never storm the host.
 *
 * Run: node --import tsx apps/desktop/src/renderer/src/layout/oauthAutoRefresh.selfcheck.mjs
 */

export const AUTO_REFRESH_INTERVAL_MS = 60_000

/** Mount + visibility/focus + login can fire back to back; collapse them. */
export const AUTO_REFRESH_MIN_GAP_MS = 5_000

export function isAutoRefreshForeground(visibilityState?: string | null): boolean {
  return visibilityState !== 'hidden'
}

export function shouldAutoRefresh(
  nowMs: number,
  lastRefreshAtMs: number,
  minGapMs: number = AUTO_REFRESH_MIN_GAP_MS,
): boolean {
  if (!Number.isFinite(nowMs)) return false
  const last = Number.isFinite(lastRefreshAtMs) ? lastRefreshAtMs : 0
  if (!Number.isFinite(minGapMs) || minGapMs <= 0) return true
  // A clock that moved backwards (or a fresh mount) must not stall forever.
  return nowMs - last >= minGapMs || nowMs < last
}
