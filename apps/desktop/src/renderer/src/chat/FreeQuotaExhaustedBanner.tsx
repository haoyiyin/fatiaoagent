import { useCallback, useEffect, useRef, useState } from 'react'
import { Button } from 'antd'
import { t, type AppLocale } from '../i18n/i18n'
import {
  getFatiaoAdsApi,
  unwrapIpcResult,
  type FatiaoAiFreeQuotaResetResult,
  type FatiaoAiFreeQuotaStatus,
} from './freeModelAdsModel'

export interface FreeQuotaExhaustedBannerProps {
  locale: AppLocale
  modelId: string | null
  paidFallbackModel: { providerId: string; modelId: string; label: string } | null
  canRetryLastPrompt: boolean
  onSwitchToPaidModel?: (model: { providerId: string; modelId: string }) => void
  onOpenFatiaoTopup?: () => void
  onRetryLastPrompt?: () => void
  onDismiss: () => void
}

type ResetErrorKind = 'none' | 'noVoucher' | 'dailyLimit' | 'failed'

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
  const text = String(err ?? '')
  const match = /\b(E_[A-Z0-9_]+)\b/.exec(text)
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

/**
 * Calm, non-blocking free-model daily quota strip rendered above the composer.
 * Loads voucher/referral status best-effort; every failure stays inline and
 * never opens a modal or throws into chat.
 */
export default function FreeQuotaExhaustedBanner({
  locale,
  modelId,
  paidFallbackModel,
  canRetryLastPrompt,
  onSwitchToPaidModel,
  onOpenFatiaoTopup,
  onRetryLastPrompt,
  onDismiss,
}: FreeQuotaExhaustedBannerProps): JSX.Element {
  const [status, setStatus] = useState<FatiaoAiFreeQuotaStatus | null>(null)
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
    let cancelled = false
    setStatus(null)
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
        if (!cancelled && next && typeof next === 'object') setStatus(next)
      } catch {
        /* status is best-effort; the banner still renders its static copy */
      }
    })()
    return () => {
      cancelled = true
    }
  }, [modelId])

  const handleReset = async (): Promise<void> => {
    if (resetting) return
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
      if (result?.status && typeof result.status === 'object') {
        setStatus(result.status)
      } else {
        const fresh = await fetchStatus()
        if (mountedRef.current && fresh) setStatus(fresh)
      }
      if (mountedRef.current) setResetSucceeded(true)
    } catch (err) {
      if (!mountedRef.current) return
      const code = readErrorCode(err)
      if (code === 'E_NO_RESET_VOUCHER') setResetError('noVoucher')
      else if (code === 'E_FREE_QUOTA_RESET_DAILY_LIMIT') setResetError('dailyLimit')
      else setResetError('failed')
    } finally {
      if (mountedRef.current) setResetting(false)
    }
  }

  const handleCopyInvite = async (): Promise<void> => {
    const inviteUrl = status?.referral?.inviteUrl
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

  const vouchers = status?.vouchers
  const canResetNow = vouchers?.canResetNow === true
  const availableCount = vouchers?.availableCount ?? 0
  const redeemLimit = vouchers?.dailyRedeemLimit ?? 3
  const redeemedToday = vouchers?.redeemedToday ?? 0
  const qualifiedFriends = status?.referral?.qualifiedFriends ?? 0
  const inviteUrl = status?.referral?.inviteUrl ?? ''
  const canSwitchPaid = Boolean(paidFallbackModel && onSwitchToPaidModel)
  const showTopup = !canSwitchPaid && Boolean(onOpenFatiaoTopup)

  const errorCopy =
    resetError === 'noVoucher'
      ? t(locale, 'chat.freeQuota.noVoucher')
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
            {t(locale, 'chat.freeQuota.voucherProgress', {
              available: availableCount,
              used: redeemedToday,
              limit: redeemLimit,
              qualified: qualifiedFriends,
            })}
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
        {canResetNow ? (
          <Button
            size="small"
            type="primary"
            loading={resetting}
            disabled={resetting}
            data-ft-free-quota-reset-btn="1"
            onClick={() => void handleReset()}
          >
            {resetting
              ? t(locale, 'chat.freeQuota.resetting')
              : t(locale, 'chat.freeQuota.resetNow', { count: availableCount })}
          </Button>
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
