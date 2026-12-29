import { useEffect, useRef, useState } from 'react'
import { Button, Popover } from 'antd'
import { t, type AppLocale } from '../i18n/i18n'
import {
  deriveWeeklyQuotaProgress,
  formatCompactTokenCount,
  formatShortDateYmd,
  getFatiaoAdsApi,
  unwrapIpcResult,
  type FatiaoAiFreeQuotaModelUsage,
  type FatiaoAiFreeQuotaResetResult,
  type FatiaoAiFreeQuotaStatus,
} from './freeModelAdsModel'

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

async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    /* fall through to legacy copy */
  }
  try {
    if (typeof document === 'undefined') return false
    const ta = document.createElement('textarea')
    ta.value = text
    ta.setAttribute('readonly', '')
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    document.body.appendChild(ta)
    ta.select()
    const ok = typeof document.execCommand === 'function' && document.execCommand('copy')
    document.body.removeChild(ta)
    return ok === true
  } catch {
    return false
  }
}

function zeroUsageModel(model: FatiaoAiFreeQuotaModelUsage): FatiaoAiFreeQuotaModelUsage {
  const weekly = model.weeklyQuota
  const limit =
    model.weeklyAccountTokenLimit ??
    weekly?.limitTokens ??
    weekly?.accountTokenLimit ??
    model.dailyAccountTokenLimit
  return {
    ...model,
    usedTokens: 0,
    remainingTokens: typeof limit === 'number' ? limit : model.remainingTokens,
    usedPct: 0,
    remainingPct: 100,
    isExhausted: false,
    ...(weekly
      ? {
          weeklyQuota: {
            ...weekly,
            usedTokens: 0,
            remainingTokens: typeof limit === 'number' ? limit : weekly.remainingTokens,
            usedPct: 0,
            remainingPct: 100,
            isExhausted: false,
          },
        }
      : {}),
  }
}

function applyResetToStatus(
  status: FatiaoAiFreeQuotaStatus,
  decrementCard: boolean,
): FatiaoAiFreeQuotaStatus {
  const freeModels = Array.isArray(status.freeModels)
    ? status.freeModels.map(zeroUsageModel)
    : []
  const availableCount = decrementCard
    ? Math.max(0, (status.vouchers?.availableCount ?? 0) - 1)
    : (status.vouchers?.availableCount ?? 0)
  return {
    ...status,
    freeModels,
    usedTokens: 0,
    remainingTokens: status.weeklyAccountTokenLimit ?? status.remainingTokens,
    usedPct: 0,
    remainingPct: 100,
    isExhausted: false,
    ...(status.weeklyQuota
      ? {
          weeklyQuota: {
            ...status.weeklyQuota,
            usedTokens: 0,
            remainingTokens:
              status.weeklyQuota.limitTokens ?? status.weeklyQuota.remainingTokens,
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
  const [copied, setCopied] = useState(false)
  const mountedRef = useRef(true)
  const copiedTimerRef = useRef<number | null>(null)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current)
        copiedTimerRef.current = null
      }
    }
  }, [])

  useEffect(() => {
    if (initialStatus && typeof initialStatus === 'object') setStatus(initialStatus)
  }, [initialStatus])

  useEffect(() => {
    let cancelled = false
    const fn = getFatiaoAdsApi().modelAuthFatiaoAiFreeQuotaStatus
    if (typeof fn !== 'function') return
    void (async () => {
      try {
        const raw = await fn(modelId ? { modelId } : {})
        if (cancelled) return
        const next = unwrapIpcResult<FatiaoAiFreeQuotaStatus>(raw)
        if (!cancelled && next && typeof next === 'object') {
          setStatus(next)
          onStatusChange?.(next)
        }
      } catch {
        /* quota status is best-effort */
      }
    })()
    return () => {
      cancelled = true
    }
    // `onStatusChange` is the parent setState; modelId drives refetches.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [modelId])

  const progress = deriveWeeklyQuotaProgress(status, modelId ?? null)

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
        const fetchFn = getFatiaoAdsApi().modelAuthFatiaoAiFreeQuotaStatus
        if (typeof fetchFn === 'function') {
          try {
            nextStatus = unwrapIpcResult<FatiaoAiFreeQuotaStatus>(
              await fetchFn(modelId ? { modelId } : {}),
            )
          } catch {
            nextStatus = null
          }
        }
        decrementCard = !nextStatus
      }
      if (!mountedRef.current) return
      if (nextStatus) {
        const applied = applyResetToStatus(nextStatus, decrementCard)
        setStatus(applied)
        onStatusChange?.(applied)
      } else if (status) {
        const applied = applyResetToStatus(status, true)
        setStatus(applied)
        onStatusChange?.(applied)
      }
      setResetDone(true)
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

  const handleCopyInvite = async (): Promise<void> => {
    const inviteUrl = progress?.inviteUrl
    if (!inviteUrl) return
    const ok = await copyTextToClipboard(inviteUrl)
    if (!ok || !mountedRef.current) return
    setCopied(true)
    if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current)
    copiedTimerRef.current = window.setTimeout(() => {
      copiedTimerRef.current = null
      if (mountedRef.current) setCopied(false)
    }, 2500)
  }

  if (!progress) return null

  const expiryYmd = formatShortDateYmd(progress.nextExpiringAt)
  const showExhaustedHint = progress.availableCards > 0 && !progress.isExhausted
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
      <div className="ft-chat-quota-popover-title">{progress.displayName}</div>
      <div className="ft-chat-quota-popover-meta">
        {t(locale, 'chat.freeQuota.usedLeft', {
          used: progress.usedPct,
          left: progress.remainingPct,
        })}{' '}
        · {formatCompactTokenCount(progress.usedTokens)} /{' '}
        {formatCompactTokenCount(progress.limitTokens)}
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
          <span className="ft-free-quota-meta">
            {t(locale, 'chat.freeQuota.earliestExpiry', { date: expiryYmd })}
          </span>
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
          data-ft-chat-pill-reset-btn="1"
          disabled={!progress.canResetNow || resetting}
          title={
            showExhaustedHint ? t(locale, 'chat.freeQuota.availableWhenExhausted') : undefined
          }
          loading={resetting}
          onClick={() => void handleReset()}
        >
          {resetting
            ? t(locale, 'chat.freeQuota.resetting')
            : t(locale, 'chat.freeQuota.resetWeeklyNow')}
        </Button>
        <Button
          size="small"
          data-ft-chat-pill-invite-btn="1"
          disabled={!progress.inviteUrl}
          onClick={() => void handleCopyInvite()}
        >
          {copied
            ? t(locale, 'chat.freeQuota.inviteCopied')
            : t(locale, 'chat.freeQuota.copyInviteLink')}
        </Button>
      </div>
      {showExhaustedHint ? (
        <div className="ft-free-quota-hint">
          {t(locale, 'chat.freeQuota.availableWhenExhausted')}
        </div>
      ) : null}
    </div>
  )

  return (
    <Popover trigger="click" placement="bottomRight" content={popoverContent}>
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
