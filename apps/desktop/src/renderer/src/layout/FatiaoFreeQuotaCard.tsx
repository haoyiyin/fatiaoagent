import { useCallback, useEffect, useRef, useState } from 'react'
import { t, type AppLocale } from '../i18n/i18n'
import { openReferralInvite } from '../chat/referralInvite'
import {
  deriveWeeklyQuotaProgress,
  formatShortDateYmd,
  getFatiaoAdsApi,
  unwrapIpcResult,
  type FatiaoAiFreeQuotaResetResult,
  type FatiaoAiFreeQuotaStatus,
} from '../chat/freeModelAdsModel'
import {
  FREE_QUOTA_FOREGROUND_REFRESH_MS,
  formatFreeQuotaResetLocal,
  shouldFetchForResetReached,
} from '../chat/freeQuotaResetTime'

export interface FatiaoFreeQuotaCardProps {
  locale: AppLocale
}

function readErrorCode(err: unknown): string | null {
  if (err && typeof err === 'object') {
    const e = err as { code?: unknown; fatiaoCode?: unknown; message?: unknown }
    if (typeof e.code === 'string' && e.code.trim()) return e.code.trim()
    if (typeof e.fatiaoCode === 'string' && e.fatiaoCode.trim()) return e.fatiaoCode.trim()
    if (typeof e.message === 'string') {
      const match = /\b(E_[A-Z0-9_]+)\b/.exec(e.message)
      if (match) return match[1]
    }
    return null
  }
  const match = /\b(E_[A-Z0-9_]+)\b/.exec(String(err ?? ''))
  return match ? match[1] : null
}

function applyResetToStatus(
  status: FatiaoAiFreeQuotaStatus,
  decrementCard: boolean,
): FatiaoAiFreeQuotaStatus {
  const availableCount = decrementCard
    ? Math.max(0, (status.vouchers?.availableCount ?? 0) - 1)
    : (status.vouchers?.availableCount ?? 0)
  return {
    ...status,
    usedPct: 0,
    remainingPct: 100,
    isExhausted: false,
    ...(status.weeklyQuota
      ? {
          weeklyQuota: {
            ...status.weeklyQuota,
            usedPct: 0,
            remainingPct: 100,
            isExhausted: false,
          },
        }
      : {}),
    vouchers: {
      ...status.vouchers,
      availableCount,
      isExhausted: false,
      canResetNow: false,
    },
  }
}

/**
 * Settings ▸ Model ▸ Fatiao AI weekly free-model quota card. Flat token styling;
 * reset is STRICTLY available only when the weekly rolling quota is exhausted
 * (canResetNow). Pending invitee cards show a calm neutral verifying status.
 */
export default function FatiaoFreeQuotaCard({
  locale,
}: FatiaoFreeQuotaCardProps): JSX.Element | null {
  const [status, setStatus] = useState<FatiaoAiFreeQuotaStatus | null>(null)
  const [resetting, setResetting] = useState(false)
  const [resetDone, setResetDone] = useState(false)
  const [errorCode, setErrorCode] = useState<string | null>(null)
  const mountedRef = useRef(true)
  const inFlightRef = useRef(false)
  const seqRef = useRef(0)
  const resetAtRef = useRef('')
  const handledResetRef = useRef<unknown>(null)

  const fetchStatus = useCallback(async (): Promise<FatiaoAiFreeQuotaStatus | null> => {
    const fn = getFatiaoAdsApi().modelAuthFatiaoAiFreeQuotaStatus
    if (typeof fn !== 'function') return null
    try {
      const raw = await fn({})
      const next = unwrapIpcResult<FatiaoAiFreeQuotaStatus>(raw)
      return next && typeof next === 'object' ? next : null
    } catch {
      return null
    }
  }, [])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      seqRef.current++
    }
  }, [])

  // Single-flight loader: concurrent callers share the in-flight request and a
  // stale (unmounted / superseded, e.g. after a reset or account switch)
  // response is dropped instead of overwriting fresher state.
  const load = useCallback(async (): Promise<FatiaoAiFreeQuotaStatus | null> => {
    if (inFlightRef.current) return null
    inFlightRef.current = true
    const seq = ++seqRef.current
    try {
      const next = await fetchStatus()
      if (!mountedRef.current || seq !== seqRef.current) return null
      if (next) {
        setStatus(next)
        const resetAt = deriveWeeklyQuotaProgress(next)?.resetAt ?? ''
        resetAtRef.current = resetAt
        handledResetRef.current = resetAt
      }
      return next
    } finally {
      inFlightRef.current = false
    }
  }, [fetchStatus])

  // Auto-refresh replaces the old manual refresh button: first mount, a ~60s
  // poll only while the window is visible, immediate refetch when the window
  // becomes visible/focused again, and a one-shot refetch when the backend reset
  // time is reached. Hidden windows never poll.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null
    let cancelled = false
    const clearTimer = (): void => {
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
    }
    const arm = (): void => {
      clearTimer()
      if (cancelled || document.visibilityState !== 'visible') return
      const due = shouldFetchForResetReached(
        resetAtRef.current,
        handledResetRef.current,
        Date.now(),
      )
      // Consume a reached reset value before fetching so a failing request can
      // never re-arm an immediate retry loop; the next tick is always ~60s.
      if (due) handledResetRef.current = resetAtRef.current
      timer = setTimeout(
        () => {
          timer = null
          void load().finally(() => {
            if (!cancelled) arm()
          })
        },
        due ? 0 : FREE_QUOTA_FOREGROUND_REFRESH_MS,
      )
    }
    const refreshNow = (): void => {
      if (cancelled) return
      void load().finally(() => {
        if (!cancelled) arm()
      })
    }
    const onVisibilityChange = (): void => {
      if (document.visibilityState === 'visible') refreshNow()
      else clearTimer()
    }
    refreshNow()
    document.addEventListener('visibilitychange', onVisibilityChange)
    window.addEventListener('focus', refreshNow)
    return () => {
      cancelled = true
      clearTimer()
      document.removeEventListener('visibilitychange', onVisibilityChange)
      window.removeEventListener('focus', refreshNow)
    }
  }, [load])

  const progress = deriveWeeklyQuotaProgress(status)

  const handleReset = async (): Promise<void> => {
    if (resetting || !progress?.canResetNow) return
    const fn = getFatiaoAdsApi().modelAuthFatiaoAiFreeQuotaReset
    if (typeof fn !== 'function') {
      setErrorCode('resetFailed')
      return
    }
    setResetting(true)
    setErrorCode(null)
    setResetDone(false)
    try {
      const raw = await fn()
      const result = unwrapIpcResult<FatiaoAiFreeQuotaResetResult>(raw)
      if (!mountedRef.current) return
      let nextStatus: FatiaoAiFreeQuotaStatus | null =
        result?.status && typeof result.status === 'object' ? result.status : null
      let decrementCard = false
      if (!nextStatus) {
        nextStatus = await fetchStatus()
        decrementCard = !nextStatus
      }
      if (mountedRef.current) {
        // Drop any response that was already in flight before the reset.
        seqRef.current++
        inFlightRef.current = false
        const applied = nextStatus
          ? applyResetToStatus(nextStatus, decrementCard)
          : status
            ? applyResetToStatus(status, true)
            : null
        if (applied) {
          setStatus(applied)
          const nextResetAt = deriveWeeklyQuotaProgress(applied)?.resetAt ?? ''
          resetAtRef.current = nextResetAt
          handledResetRef.current = nextResetAt
        }
        setResetDone(true)
      }
    } catch (err) {
      if (!mountedRef.current) return
      const code = readErrorCode(err)
      if (code === 'E_FREE_QUOTA_NOT_EXHAUSTED') setErrorCode('E_FREE_QUOTA_NOT_EXHAUSTED')
      else if (code === 'E_NO_RESET_VOUCHER') setErrorCode('E_NO_RESET_VOUCHER')
      else setErrorCode('resetFailed')
    } finally {
      if (mountedRef.current) setResetting(false)
    }
  }

  const handleInviteFriends = (): void => openReferralInvite({ locale })

  if (!progress) return null

  const expiryYmd = formatShortDateYmd(progress.nextExpiringAt)
  const nextResetYmdHms = formatFreeQuotaResetLocal(progress.resetAt) || '—'
  const errorCopy =
    errorCode === 'E_FREE_QUOTA_NOT_EXHAUSTED'
      ? t(locale, 'chat.err.E_FREE_QUOTA_NOT_EXHAUSTED')
      : errorCode === 'E_NO_RESET_VOUCHER'
        ? t(locale, 'chat.freeQuota.noVoucher')
        : errorCode === 'resetFailed'
          ? t(locale, 'chat.freeQuota.resetFailed')
          : ''

  return (
    <div className="ft-free-quota-card" data-ft-fatiao-free-quota-card="1">
      <div className="ft-free-quota-top">
        <span className="ft-free-quota-title">{t(locale, 'chat.freeQuota.title')}</span>
        <span className="ft-free-quota-pill" data-ft-free-quota-next-reset="1">
          {t(locale, 'chat.freeQuota.nextReset', { time: nextResetYmdHms })}
        </span>
        <span className="ft-free-quota-pct" data-ft-free-quota-pct="1">
          {t(locale, 'chat.freeQuota.usedLeft', {
            used: progress.usedPct,
            left: progress.remainingPct,
          })}
        </span>
      </div>
      <div
        className="ft-free-quota-bar"
        role="progressbar"
        aria-valuenow={progress.usedPct}
        aria-valuemin={0}
        aria-valuemax={100}
      >
        <div
          className={`ft-free-quota-bar-fill ft-free-quota-bar-fill--${progress.tone}`}
          style={{ width: `${progress.usedPct}%` }}
        />
      </div>
      <div className="ft-free-quota-cards">
        <span data-ft-free-quota-cards-count="1">
          {t(locale, 'chat.freeQuota.cardsAvailable', { count: progress.availableCards })}
        </span>
        {expiryYmd ? (
          <>
            <span className="ft-free-quota-meta" aria-hidden="true">
              ·
            </span>
            <span className="ft-free-quota-meta">
              {t(locale, 'chat.freeQuota.earliestExpiry', { date: expiryYmd })}
            </span>
          </>
        ) : null}
        {progress.pendingCards > 0 ? (
          <span className="ft-free-quota-pending" data-ft-free-quota-pending="1">
            {t(locale, 'chat.freeQuota.verifyingCount', { count: progress.pendingCards })}
          </span>
        ) : null}
      </div>
      <div className="ft-free-quota-note">{t(locale, 'chat.freeQuota.resetNote')}</div>
      {resetDone ? (
        <div className="ft-free-quota-notice" role="status">
          {t(locale, 'chat.freeQuota.resetSuccess')}
        </div>
      ) : null}
      {errorCopy ? (
        <div className="ft-free-quota-error" role="alert">
          {errorCopy}
        </div>
      ) : null}
      <div className="ft-free-quota-actions">
        <button
          type="button"
          className="ft-oauth-btn ft-oauth-btn-primary"
          data-ft-settings-free-quota-reset="1"
          disabled={!progress.canResetNow || resetting}
          aria-busy={resetting}
          onClick={() => void handleReset()}
        >
          {resetting
            ? t(locale, 'chat.freeQuota.resetting')
            : t(locale, 'chat.freeQuota.resetWeeklyNow')}
        </button>
        <button
          type="button"
          className="ft-oauth-btn ft-oauth-btn-ghost"
          data-ft-free-quota-invite-friends="1"
          onClick={handleInviteFriends}
        >
          {t(locale, 'chat.freeQuota.inviteFriends')}
        </button>
      </div>
    </div>
  )
}
