import { useCallback, useEffect, useRef, useState } from 'react'
import { Button } from 'antd'
import { t, type AppLocale } from '../i18n/i18n'
import {
  deriveWeeklyQuotaProgress,
  formatShortDateYmd,
  getFatiaoAdsApi,
  unwrapIpcResult,
  type FatiaoAiFreeQuotaModelUsage,
  type FatiaoAiFreeQuotaResetResult,
  type FatiaoAiFreeQuotaStatus,
} from './freeModelAdsModel'

export interface FreeQuotaExhaustedBannerProps {
  locale: AppLocale
  modelId: string | null
  paidFallbackModel: { providerId: string; modelId: string; label: string } | null
  canRetryLastPrompt: boolean
  initialStatus?: FatiaoAiFreeQuotaStatus | null
  onStatusChange?: (status: FatiaoAiFreeQuotaStatus | null) => void
  onSwitchToPaidModel?: (model: { providerId: string; modelId: string }) => void
  onOpenFatiaoTopup?: () => void
  onRetryLastPrompt?: () => void
  onDismiss: () => void
}

type ResetErrorKind = 'none' | 'noVoucher' | 'notExhausted' | 'dailyLimit' | 'failed'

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
 * Calm, non-blocking weekly free-model quota strip rendered above the composer.
 * Loads voucher/referral status best-effort; every failure stays inline and
 * never opens a modal or throws into chat. Reset is exhausted-only and the
 * parent status is updated so the chat header pill stays in sync.
 */
export default function FreeQuotaExhaustedBanner({
  locale,
  modelId,
  paidFallbackModel,
  canRetryLastPrompt,
  initialStatus,
  onStatusChange,
  onSwitchToPaidModel,
  onOpenFatiaoTopup,
  onRetryLastPrompt,
  onDismiss,
}: FreeQuotaExhaustedBannerProps): JSX.Element {
  const [status, setStatus] = useState<FatiaoAiFreeQuotaStatus | null>(initialStatus ?? null)
  const [resetting, setResetting] = useState(false)
  const [resetError, setResetError] = useState<ResetErrorKind>('none')
  const [resetSucceeded, setResetSucceeded] = useState(false)
  const [switchedModel, setSwitchedModel] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)

  const mountedRef = useRef(true)
  const copiedTimerRef = useRef<number | null>(null)

  const fetchStatus = useCallback(async (): Promise<FatiaoAiFreeQuotaStatus | null> => {
    const api = getFatiaoAdsApi()
    const fn = api.modelAuthFatiaoAiFreeQuotaStatus
    if (typeof fn !== 'function') return null
    try {
      const raw = await fn(modelId ? { modelId } : {})
      const next = unwrapIpcResult<FatiaoAiFreeQuotaStatus>(raw)
      return next && typeof next === 'object' ? next : null
    } catch {
      return null
    }
  }, [modelId])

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
    setResetSucceeded(false)
    setResetError('none')
    setSwitchedModel(null)
    setCopied(false)
    const api = getFatiaoAdsApi()
    const fn = api.modelAuthFatiaoAiFreeQuotaStatus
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
        /* status is best-effort; the banner still renders its static copy */
      }
    })()
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [modelId])

  const progress = deriveWeeklyQuotaProgress(status, modelId)
  const canResetNow = progress?.canResetNow === true
  const availableCount = progress?.availableCards ?? 0
  const pendingCards = progress?.pendingCards ?? 0
  const usedPct = progress ? progress.usedPct : 100
  const remainingPct = progress ? progress.remainingPct : 0
  const tone = progress?.tone ?? 'danger'
  const expiryYmd = formatShortDateYmd(progress?.nextExpiringAt)
  const inviteUrl = progress?.inviteUrl ?? status?.referral?.inviteUrl ?? ''
  const showExhaustedHint = availableCount > 0 && !(progress?.isExhausted === true)

  const handleReset = async (): Promise<void> => {
    if (resetting || !canResetNow) return
    const api = getFatiaoAdsApi()
    const fn = api.modelAuthFatiaoAiFreeQuotaReset
    if (typeof fn !== 'function') {
      setResetError('failed')
      return
    }
    setResetting(true)
    setResetError('none')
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
        if (nextStatus) {
          const applied = applyResetToStatus(nextStatus, decrementCard)
          setStatus(applied)
          onStatusChange?.(applied)
        } else if (status) {
          const applied = applyResetToStatus(status, true)
          setStatus(applied)
          onStatusChange?.(applied)
        }
        setResetSucceeded(true)
      }
    } catch (err) {
      if (!mountedRef.current) return
      const code = readErrorCode(err)
      if (code === 'E_NO_RESET_VOUCHER') setResetError('noVoucher')
      else if (code === 'E_FREE_QUOTA_NOT_EXHAUSTED') setResetError('notExhausted')
      else if (code === 'E_FREE_QUOTA_RESET_DAILY_LIMIT') setResetError('dailyLimit')
      else setResetError('failed')
    } finally {
      if (mountedRef.current) setResetting(false)
    }
  }

  const handleCopyInvite = async (): Promise<void> => {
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

  const handleSwitchPaid = (): void => {
    if (paidFallbackModel && onSwitchToPaidModel) {
      onSwitchToPaidModel({
        providerId: paidFallbackModel.providerId,
        modelId: paidFallbackModel.modelId,
      })
      setSwitchedModel(paidFallbackModel.label || paidFallbackModel.modelId)
      return
    }
    onOpenFatiaoTopup?.()
  }

  const canSwitchPaid = Boolean(paidFallbackModel && onSwitchToPaidModel)
  const showTopup = !canSwitchPaid && Boolean(onOpenFatiaoTopup)

  const errorCopy =
    resetError === 'noVoucher'
      ? t(locale, 'chat.freeQuota.noVoucher')
      : resetError === 'notExhausted'
        ? t(locale, 'chat.err.E_FREE_QUOTA_NOT_EXHAUSTED')
        : resetError === 'dailyLimit'
          ? t(locale, 'chat.freeQuota.resetDailyLimit')
          : resetError === 'failed'
            ? t(locale, 'chat.freeQuota.resetFailed')
            : ''

  return (
    <div
      className="ft-chat-free-quota-banner"
      data-ft-free-quota-banner="1"
      role="status"
    >
      <div className="ft-chat-free-quota-body">
        <div className="ft-chat-free-quota-title">
          {t(locale, 'chat.freeQuota.bannerTitle')}
        </div>
        <div className="ft-chat-free-quota-hint">
          {t(locale, 'chat.freeQuota.bannerHint')}
        </div>
        <div
          className="ft-chat-free-quota-bar ft-free-quota-bar"
          role="progressbar"
          aria-valuenow={usedPct}
          aria-valuemin={0}
          aria-valuemax={100}
        >
          <div
            className={`ft-free-quota-bar-fill ft-free-quota-bar-fill--${tone}`}
            style={{ width: `${usedPct}%` }}
          />
        </div>
        <div className="ft-chat-free-quota-meta">
          {t(locale, 'chat.freeQuota.usedLeft', { used: usedPct, left: remainingPct })}
        </div>
        {resetSucceeded ? (
          <div className="ft-chat-free-quota-meta ft-chat-free-quota-meta-success">
            <span>{t(locale, 'chat.freeQuota.resetSuccess')}</span>
            {canRetryLastPrompt && onRetryLastPrompt ? (
              <Button
                size="small"
                type="link"
                data-ft-free-quota-retry-btn="1"
                onClick={onRetryLastPrompt}
              >
                {t(locale, 'chat.freeQuota.retryNow')}
              </Button>
            ) : null}
          </div>
        ) : status ? (
          <div className="ft-chat-free-quota-meta">
            {t(locale, 'chat.freeQuota.voucherProgress', { available: availableCount })}
            {expiryYmd
              ? ` · ${t(locale, 'chat.freeQuota.earliestExpiry', { date: expiryYmd })}`
              : ''}
            {pendingCards > 0
              ? ` · ${t(locale, 'chat.freeQuota.verifyingCount', { count: pendingCards })}`
              : ''}
          </div>
        ) : null}
        {errorCopy ? (
          <div className="ft-chat-free-quota-error" role="alert">
            {errorCopy}
          </div>
        ) : null}
        {switchedModel ? (
          <div className="ft-chat-free-quota-notice">
            <span>{t(locale, 'chat.freeQuota.switchedPaid', { model: switchedModel })}</span>
            {canRetryLastPrompt && onRetryLastPrompt ? (
              <Button
                size="small"
                type="link"
                data-ft-free-quota-retry-btn="1"
                onClick={onRetryLastPrompt}
              >
                {t(locale, 'chat.freeQuota.retryNow')}
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>
      <div className="ft-chat-free-quota-actions">
        {progress ? (
          <Button
            size="small"
            type="primary"
            loading={resetting}
            disabled={!canResetNow || resetting}
            title={
              showExhaustedHint ? t(locale, 'chat.freeQuota.availableWhenExhausted') : undefined
            }
            data-ft-free-quota-reset-btn="1"
            onClick={() => void handleReset()}
          >
            {resetting
              ? t(locale, 'chat.freeQuota.resetting')
              : t(locale, 'chat.freeQuota.resetNow', { count: availableCount })}
          </Button>
        ) : null}
        {showExhaustedHint ? (
          <span className="ft-free-quota-hint">
            {t(locale, 'chat.freeQuota.availableWhenExhausted')}
          </span>
        ) : null}
        {canSwitchPaid || showTopup ? (
          <Button
            size="small"
            data-ft-free-quota-switch-paid-btn="1"
            onClick={handleSwitchPaid}
          >
            {canSwitchPaid
              ? t(locale, 'chat.freeQuota.switchPaid')
              : t(locale, 'chat.fatiao.topupAction')}
          </Button>
        ) : null}
        {inviteUrl ? (
          <Button
            size="small"
            type="text"
            data-ft-free-quota-copy-invite-btn="1"
            onClick={() => void handleCopyInvite()}
          >
            {copied
              ? t(locale, 'chat.freeQuota.inviteCopied')
              : t(locale, 'chat.freeQuota.copyInvite')}
          </Button>
        ) : null}
        <Button
          size="small"
          type="text"
          className="ft-chat-free-quota-dismiss"
          data-ft-free-quota-dismiss="1"
          aria-label={t(locale, 'chat.freeQuota.dismiss')}
          title={t(locale, 'chat.freeQuota.dismiss')}
          onClick={onDismiss}
        >
          ×
        </Button>
      </div>
    </div>
  )
}
