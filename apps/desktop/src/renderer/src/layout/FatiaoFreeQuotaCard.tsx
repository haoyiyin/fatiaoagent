import { useCallback, useEffect, useRef, useState } from 'react'
import { t, type AppLocale } from '../i18n/i18n'
import { buildFatiaoWebUrl } from './quotaRingModel'
import {
  deriveWeeklyQuotaProgress,
  formatCompactTokenCount,
  formatShortDateYmd,
  getFatiaoAdsApi,
  unwrapIpcResult,
  type FatiaoAiFreeQuotaModelUsage,
  type FatiaoAiFreeQuotaResetResult,
  type FatiaoAiFreeQuotaStatus,
} from '../chat/freeModelAdsModel'

export interface FatiaoFreeQuotaCardProps {
  locale: AppLocale
  openExternal: (url: string) => void | Promise<void>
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
 * Settings ▸ Model ▸ Fatiao AI weekly free-model quota card. Flat token styling;
 * reset is STRICTLY available only when the weekly rolling quota is exhausted
 * (canResetNow). Pending invitee cards show a calm neutral verifying status.
 */
export default function FatiaoFreeQuotaCard({
  locale,
  openExternal,
}: FatiaoFreeQuotaCardProps): JSX.Element | null {
  const [status, setStatus] = useState<FatiaoAiFreeQuotaStatus | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const [resetting, setResetting] = useState(false)
  const [resetDone, setResetDone] = useState(false)
  const [errorCode, setErrorCode] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  const mountedRef = useRef(true)
  const copiedTimerRef = useRef<number | null>(null)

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
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current)
        copiedTimerRef.current = null
      }
    }
  }, [])

  useEffect(() => {
    let cancelled = false
    void (async () => {
      const next = await fetchStatus()
      if (!cancelled && mountedRef.current && next) setStatus(next)
    })()
    return () => {
      cancelled = true
    }
  }, [fetchStatus])

  const progress = deriveWeeklyQuotaProgress(status)

  const handleRefresh = async (): Promise<void> => {
    if (refreshing) return
    setRefreshing(true)
    setErrorCode(null)
    const next = await fetchStatus()
    if (mountedRef.current && next) setStatus(next)
    if (mountedRef.current) setRefreshing(false)
  }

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
        if (nextStatus) setStatus(applyResetToStatus(nextStatus, decrementCard))
        else if (status) setStatus(applyResetToStatus(status, true))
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

  return (
    <div className="ft-free-quota-card" data-ft-fatiao-free-quota-card="1">
      <div className="ft-free-quota-top">
        <span className="ft-free-quota-title">{t(locale, 'chat.freeQuota.title')}</span>
        <span className="ft-free-quota-pill">{t(locale, 'chat.freeQuota.rollingPill')}</span>
        <span className="ft-free-quota-pct" data-ft-free-quota-pct="1">
          {t(locale, 'chat.freeQuota.usedLeft', {
            used: progress.usedPct,
            left: progress.remainingPct,
          })}
        </span>
        <span className="ft-free-quota-tokens">
          {formatCompactTokenCount(progress.usedTokens)} /{' '}
          {formatCompactTokenCount(progress.limitTokens)}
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
          title={
            showExhaustedHint ? t(locale, 'chat.freeQuota.availableWhenExhausted') : undefined
          }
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
          data-ft-settings-free-quota-invite="1"
          disabled={!progress.inviteUrl}
          onClick={() => void handleCopyInvite()}
        >
          {copied
            ? t(locale, 'chat.freeQuota.inviteCopied')
            : t(locale, 'chat.freeQuota.copyInviteLink')}
        </button>
        <button
          type="button"
          className="ft-oauth-btn ft-oauth-btn-ghost"
          data-ft-settings-free-quota-referrals="1"
          onClick={() => {
            void Promise.resolve(
              openExternal(
                buildFatiaoWebUrl('/console', locale, { query: { tab: 'referrals' } }),
              ),
            )
          }}
        >
          {t(locale, 'chat.freeQuota.inviteFriends')}
        </button>
        <button
          type="button"
          className="ft-oauth-btn ft-oauth-btn-ghost"
          data-ft-settings-free-quota-refresh="1"
          aria-busy={refreshing}
          disabled={refreshing}
          onClick={() => void handleRefresh()}
        >
          {t(locale, 'chat.freeQuota.refresh')}
        </button>
      </div>
      {showExhaustedHint ? (
        <div className="ft-free-quota-hint">
          {t(locale, 'chat.freeQuota.availableWhenExhausted')}
        </div>
      ) : null}
    </div>
  )
}
