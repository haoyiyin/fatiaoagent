import { useCallback, useEffect, useRef, useState } from 'react'
import { Button, Popover } from 'antd'
import { t, type AppLocale } from '../i18n/i18n'
import { openReferralInvite } from './referralInvite'
import {
  deriveWeeklyQuotaProgress,
  formatShortDateYmd,
  getFatiaoAdsApi,
  unwrapIpcResult,
  type FatiaoAiFreeQuotaResetResult,
  type FatiaoAiFreeQuotaStatus,
} from './freeModelAdsModel'
import {
  formatFreeQuotaResetLocal,
  isFreeQuotaDocumentVisible,
} from './freeQuotaResetTime'

export interface FreeModelQuotaPillProps {
  locale: AppLocale
  modelId?: string | null
  initialStatus?: FatiaoAiFreeQuotaStatus | null
  onStatusChange?: (status: FatiaoAiFreeQuotaStatus | null) => void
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
 * Compact chat-header weekly free-quota pill. Shows used % + card badge and
 * opens a popover with the full weekly rolling bar, reset cards and actions.
 * Reset is enabled ONLY when the weekly quota is exhausted and a card exists.
 */
export default function FreeModelQuotaPill({
  locale,
  modelId,
  initialStatus,
  onStatusChange,
}: FreeModelQuotaPillProps): JSX.Element | null {
  const [status, setStatus] = useState<FatiaoAiFreeQuotaStatus | null>(initialStatus ?? null)
  const [resetting, setResetting] = useState(false)
  const [resetDone, setResetDone] = useState(false)
  const [errorCode, setErrorCode] = useState<string | null>(null)
  const mountedRef = useRef(true)
  const inFlightRef = useRef(false)
  const seqRef = useRef(0)
  const epochRef = useRef(0)
  const resettingRef = useRef(false)

  const onStatusChangeRef = useRef(onStatusChange)
  useEffect(() => {
    onStatusChangeRef.current = onStatusChange
  }, [onStatusChange])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      epochRef.current++
      seqRef.current++
      inFlightRef.current = false
      resettingRef.current = false
    }
  }, [])

  useEffect(() => {
    epochRef.current++
    seqRef.current++
    inFlightRef.current = false
    resettingRef.current = false
    setResetting(false)
    if (initialStatus && typeof initialStatus === 'object') setStatus(initialStatus)
    else if (initialStatus === null) setStatus(null)
  }, [initialStatus])

  // Account/model switch: invalidate any response/reset from the previous model
  // and let the load effect below start a fresh request for the new model.
  useEffect(() => {
    epochRef.current++
    seqRef.current++
    inFlightRef.current = false
    resettingRef.current = false
    setResetting(false)
    setResetDone(false)
    setErrorCode(null)
  }, [modelId])

  // Single-flight fetch shared by mount and popover-open: the chat entry must be
  // fresh whenever the user opens it, without stacking duplicate requests or
  // applying a stale response after unmount / reset / account switch.
  const loadStatus = useCallback(async (): Promise<void> => {
    if (inFlightRef.current || resettingRef.current) return
    if (!isFreeQuotaDocumentVisible()) return
    const fn = getFatiaoAdsApi().modelAuthFatiaoAiFreeQuotaStatus
    if (typeof fn !== 'function') return
    inFlightRef.current = true
    const seq = ++seqRef.current
    try {
      const raw = await fn(modelId ? { modelId } : {})
      if (!mountedRef.current || seq !== seqRef.current) return
      const next = unwrapIpcResult<FatiaoAiFreeQuotaStatus>(raw)
      if (next && typeof next === 'object') {
        setStatus(next)
        onStatusChangeRef.current?.(next)
      }
    } catch {
      // Network/worker failure keeps the last known status.
    } finally {
      if (seq === seqRef.current) inFlightRef.current = false
    }
  }, [modelId])

  useEffect(() => {
    if (!isFreeQuotaDocumentVisible()) return
    void loadStatus()
  }, [loadStatus])

  const progress = deriveWeeklyQuotaProgress(status)

  const handleReset = async (): Promise<void> => {
    if (resetting || !progress?.canResetNow) return
    const fn = getFatiaoAdsApi().modelAuthFatiaoAiFreeQuotaReset
    if (typeof fn !== 'function') {
      setErrorCode('resetFailed')
      return
    }
    const epoch = epochRef.current
    // Invalidate any status request already in flight before the reset.
    seqRef.current++
    inFlightRef.current = false
    resettingRef.current = true
    setResetting(true)
    setErrorCode(null)
    setResetDone(false)
    try {
      const raw = await fn()
      const result = unwrapIpcResult<FatiaoAiFreeQuotaResetResult>(raw)
      if (!mountedRef.current || epoch !== epochRef.current) return
      let nextStatus: FatiaoAiFreeQuotaStatus | null =
        result?.status && typeof result.status === 'object' ? result.status : null
      let decrementCard = false
      if (!nextStatus) {
        const fetchFn = getFatiaoAdsApi().modelAuthFatiaoAiFreeQuotaStatus
        if (typeof fetchFn === 'function') {
          try {
            nextStatus = unwrapIpcResult<FatiaoAiFreeQuotaStatus>(
              await fetchFn({}),
            )
          } catch {
            nextStatus = null
          }
        }
        decrementCard = !nextStatus
      }
      if (!mountedRef.current || epoch !== epochRef.current) return
      // Invalidate any status request that started while the reset was pending.
      seqRef.current++
      inFlightRef.current = false
      if (nextStatus) {
        const applied = applyResetToStatus(nextStatus, decrementCard)
        setStatus(applied)
        onStatusChangeRef.current?.(applied)
      } else if (status) {
        const applied = applyResetToStatus(status, true)
        setStatus(applied)
        onStatusChangeRef.current?.(applied)
      }
      setResetDone(true)
    } catch (err) {
      if (!mountedRef.current || epoch !== epochRef.current) return
      const code = readErrorCode(err)
      if (code === 'E_FREE_QUOTA_NOT_EXHAUSTED') setErrorCode('E_FREE_QUOTA_NOT_EXHAUSTED')
      else if (code === 'E_NO_RESET_VOUCHER') setErrorCode('E_NO_RESET_VOUCHER')
      else setErrorCode('resetFailed')
    } finally {
      if (epoch === epochRef.current) {
        resettingRef.current = false
        if (mountedRef.current) setResetting(false)
      }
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

  const popoverContent = (
    <div className="ft-chat-quota-popover" data-ft-chat-quota-popover="1">
      <div className="ft-chat-quota-popover-head">
        <span className="ft-chat-quota-popover-title">
          {t(locale, 'chat.freeQuota.title')}
        </span>
        <span className="ft-free-quota-pill" data-ft-chat-free-quota-next-reset="1">
          {t(locale, 'chat.freeQuota.nextReset', { time: nextResetYmdHms })}
        </span>
      </div>
      <div className="ft-chat-quota-popover-meta">
        {t(locale, 'chat.freeQuota.usedLeft', {
          used: progress.usedPct,
          left: progress.remainingPct,
        })}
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
        <span>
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
          <span className="ft-free-quota-pending">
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
      <div className="ft-chat-quota-popover-actions">
        <Button
          size="small"
          type="primary"
          autoInsertSpace={false}
          data-ft-chat-pill-reset-btn="1"
          disabled={!progress.canResetNow || resetting}
          loading={resetting}
          onClick={() => void handleReset()}
        >
          {resetting
            ? t(locale, 'chat.freeQuota.resetting')
            : t(locale, 'chat.freeQuota.resetWeeklyNow')}
        </Button>
        <Button
          size="small"
          autoInsertSpace={false}
          data-ft-free-quota-invite-friends="1"
          onClick={handleInviteFriends}
        >
          {t(locale, 'chat.freeQuota.inviteFriends')}
        </Button>
      </div>
    </div>
  )

  return (
    <Popover
      trigger="click"
      placement="bottomRight"
      content={popoverContent}
      onOpenChange={(open) => {
        if (open) void loadStatus()
      }}
    >
      <button
        type="button"
        className="ft-chat-quota-pill"
        data-ft-chat-free-quota-pill="1"
        aria-label={t(locale, 'chat.freeQuota.title')}
      >
        <span className="ft-chat-quota-pill-label">
          {t(locale, 'chat.freeQuota.thisWeekUsed', { pct: progress.usedPct })}
        </span>
        <span className="ft-chat-quota-pill-bar" aria-hidden="true">
          <span
            className={`ft-chat-quota-pill-bar-fill ft-chat-quota-pill-bar-fill--${progress.tone}`}
            style={{ width: `${progress.usedPct}%` }}
          />
        </span>
        {progress.availableCards > 0 ? (
          <span className="ft-chat-quota-pill-badge">{progress.availableCards}</span>
        ) : null}
      </button>
    </Popover>
  )
}
