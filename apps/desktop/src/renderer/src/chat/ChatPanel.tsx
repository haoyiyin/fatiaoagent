import { useCallback, useEffect, useRef, useState } from 'react'
import { Button } from 'antd'
import { MenuFoldOutlined } from '@ant-design/icons'
import NewTaskPage from './NewTaskPage'
import MessageList from './MessageList'
import ChatComposer, { resolveEffectiveComposerModel } from './ChatComposer'
import { useSession } from '../state/SessionContext'
import { DEFAULT_BOT_ID } from '../state/mainChat'
import { useSettings } from '../state/SettingsContext'
import { t } from '../i18n/i18n'
import type { ModelOverride, QueuedMessage, Attachment, KBTextSegment, SessionPermissionMode } from '../types/session'
import type { BotMentionToken } from '../bots/mentions'
import { PluginAskHost } from './AskUserModal'
import ApprovalCard from './ApprovalCard'
import { HostSlotOutlet } from '../slots/SlotHost'
import {
  isBalanceErrorRow,
  isDailyLimitErrorRow,
  isFatiaoProviderId,
  retryTargetText,
} from './errorRetry'
import FreeModelSponsorCard from './FreeModelSponsorCard'
import FreeQuotaExhaustedBanner from './FreeQuotaExhaustedBanner'
import FreeModelQuotaPill from './FreeModelQuotaPill'
import {
  deriveWeeklyQuotaProgress,
  getFatiaoAdsApi,
  isEligibleFatiaoFreeModel,
  isSafeExternalAdUrl,
  latestPromptAndReply,
  pickAlternativePaidFatiaoModel,
  sanitizeClientAdSnippet,
  unwrapIpcResult,
  type FatiaoAiAdEventParams,
  type FatiaoAiAdFillResponse,
  type FatiaoAiFreeQuotaStatus,
} from './freeModelAdsModel'
import { useChatModelOptions } from '../hooks/useChatModelOptions'
import { isWebRuntime } from '../web/webIpcClient'

interface ChatPanelProps {
  onSend: (
    text: string,
    opts?: {
      modelOverride?: ModelOverride | null
      skipGlobalLastModel?: boolean
      permissionMode?: SessionPermissionMode
      attachments?: Attachment[]
      projectPath?: string | null
      mentions?: BotMentionToken[]
    },
  ) => void | boolean | Promise<void | boolean>
  onStop: () => void
  running: boolean
  showResults?: boolean
  onShowResults?: () => void
  /** Active-session queue (renderer-side). Phase C QueueStrip consumes these. */
  messageQueue?: QueuedMessage[]
  updateQueuedMessage?: (id: string, text: string) => boolean | Promise<boolean>
  cancelQueuedMessage?: (id: string) => void
  /** Promote a queued message and steer now (busy session only). */
  onQueueSendNow?: (id: string) => Promise<boolean>
  /** Snapshot: whether this session's queue is busy. */
  queueBusy?: boolean
  /** #252 — other bots available for an @ mention in this session. */
  peerBots?: readonly BotRecord[]
  /** Full bot registry for resolving A2A trace/tool display names and avatars. */
  bots?: readonly BotRecord[]
  /**
   * Chat-area balance reminder → Settings ▸ Model ▸ FatiaoAI ▸ top-up modal.
   * The panel never opens the modal itself: the top-up UI lives in the OAuth
   * section, and duplicating it here shipped two competing Steam flows.
   */
  onOpenFatiaoTopup?: () => void
  onEditSave?: (
  sessionId: string,
  messageId: string,
  content: string,
  kbIds?: string[],
  kbSegments?: KBTextSegment[],
  knowledgeBases?: { id: string; name: string }[],
) => void
  pendingApprovals?: ApprovalRequestView[]
  onRespondApproval?: (requestId: string, choice: ApprovalChoice, reason?: string) => Promise<unknown> | void
}

/** Fallback provider chain when neither a session override nor a bot default applies. */
function fallbackSessionProviderId(
  modelOverride: ModelOverride | null | undefined,
  lastChatModel: ModelOverride | null | undefined,
  defaultProvider: string | null,
): string | null {
  return modelOverride?.providerId ?? lastChatModel?.providerId ?? defaultProvider
}

/** `modelAuth:status` is a Result envelope; tolerate a bare payload too. */
function readDefaultProvider(raw: unknown): string | null {
  if (!raw || typeof raw !== 'object') return null
  const outer = raw as { value?: { defaultProvider?: unknown }; defaultProvider?: unknown }
  const payload = outer.value ?? outer
  const provider = payload?.defaultProvider
  return typeof provider === 'string' && provider ? provider : null
}

export default function ChatPanel({
  onSend,
  onStop,
  running,
  showResults,
  onShowResults,
  messageQueue,
  updateQueuedMessage,
  cancelQueuedMessage,
  onQueueSendNow,
  queueBusy,
  peerBots,
  bots,
  onOpenFatiaoTopup,
  onEditSave,
  pendingApprovals = [],
  onRespondApproval = async () => undefined,
}: ChatPanelProps): JSX.Element {
  const { store, dispatch } = useSession()
  const { options } = useChatModelOptions()
  const { settings } = useSettings()
  const { locale, lastChatModel } = settings

  const activeSession = store.sessions.find((s) => s.id === store.activeSessionId) ?? null
  const activeSessionId = activeSession?.id ?? null
  const activeBotId = activeSession?.botId ?? store.activeBotId ?? DEFAULT_BOT_ID
  const activeBot = bots?.find((b) => b.id === activeBotId) ?? null
  const botDefaultModel = activeBot?.defaultModel ?? null

  // Fallback for a session whose `modelOverride` is still null: the configured
  // default provider. Fetched once; `lastChatModel` covers an explicit pick.
  const [defaultProvider, setDefaultProvider] = useState<string | null>(null)
  const [dismissedBalanceId, setDismissedBalanceId] = useState<string | null>(null)
  const [dismissedDailyLimitId, setDismissedDailyLimitId] = useState<string | null>(null)
  const [workingAd, setWorkingAd] = useState<FatiaoAiAdFillResponse | null>(null)
  const [dismissedWorkingToken, setDismissedWorkingToken] = useState<string | null>(null)
  const requestedWorkingKeyRef = useRef<string | null>(null)
  const [replyFooterAd, setReplyFooterAd] = useState<{
    assistantMessageId: string
    fill: FatiaoAiAdFillResponse
  } | null>(null)
  const [freeQuotaStatus, setFreeQuotaStatus] = useState<FatiaoAiFreeQuotaStatus | null>(null)
  const requestedReplyKeyRef = useRef<string | null>(null)
  const previousRunningRef = useRef(false)

  useEffect(() => {
    let cancelled = false
    const readStatus = window.api?.modelAuthStatus
    if (typeof readStatus !== 'function') return
    void readStatus()
      .then((raw) => {
        if (!cancelled) setDefaultProvider(readDefaultProvider(raw))
      })
      .catch(() => {
        if (!cancelled) setDefaultProvider(null)
      })
    return () => {
      cancelled = true
    }
  }, [])

  // A different session must not inherit the previous session's dismissed error id.
  useEffect(() => {
    setDismissedBalanceId(null)
    setDismissedDailyLimitId(null)
  }, [activeSessionId])

  const lastMessage =
    activeSession && activeSession.messages.length > 0
      ? activeSession.messages[activeSession.messages.length - 1]
      : null
  const balanceErrorId =
    lastMessage && lastMessage.role === 'system' && isBalanceErrorRow(lastMessage.content, locale, t)
      ? lastMessage.id
      : null
  const dailyLimitErrorId =
    lastMessage && lastMessage.role === 'system' && isDailyLimitErrorRow(lastMessage.content, locale, t)
      ? lastMessage.id
      : null
  const sessionProviderId =
    activeSession?.modelOverride?.providerId ??
    botDefaultModel?.providerId ??
    fallbackSessionProviderId(activeSession?.modelOverride, lastChatModel, defaultProvider)
  const fatiaoActive = isFatiaoProviderId(sessionProviderId)
  const showBalanceBanner =
    fatiaoActive &&
    Boolean(onOpenFatiaoTopup) &&
    !!balanceErrorId &&
    !running &&
    dismissedBalanceId !== balanceErrorId

  const effectiveComposerModel = resolveEffectiveComposerModel({
    sessionModelOverride: activeSession?.modelOverride,
    botDefaultModel,
    lastChatModel,
    options,
  })
  const effectiveModel = effectiveComposerModel.model
  const isEligibleFreeModel = isEligibleFatiaoFreeModel(effectiveModel, options)
  const freeQuotaModelId = effectiveModel?.modelId ?? null
  const paidFallbackModel = pickAlternativePaidFatiaoModel(effectiveModel?.modelId, options)

  useEffect(() => {
    if (!isEligibleFreeModel) {
      setFreeQuotaStatus(null)
      return
    }
    let cancelled = false
    const fn = getFatiaoAdsApi().modelAuthFatiaoAiFreeQuotaStatus
    if (typeof fn !== 'function') return
    void (async () => {
      try {
        const raw = await fn({})
        if (cancelled) return
        const next = unwrapIpcResult<FatiaoAiFreeQuotaStatus>(raw)
        if (!cancelled && next && typeof next === 'object') setFreeQuotaStatus(next)
      } catch {
        /* free quota status is best-effort */
      }
    })()
    return () => {
      cancelled = true
    }
  }, [isEligibleFreeModel, freeQuotaModelId])

  useEffect(() => {
    const wasRunning = previousRunningRef.current
    previousRunningRef.current = running
    if (!wasRunning || running || !isEligibleFreeModel) return
    let cancelled = false
    const fn = getFatiaoAdsApi().modelAuthFatiaoAiFreeQuotaStatus
    if (typeof fn !== 'function') return
    void (async () => {
      try {
        const raw = await fn({})
        if (cancelled) return
        const next = unwrapIpcResult<FatiaoAiFreeQuotaStatus>(raw)
        if (!cancelled && next && typeof next === 'object') setFreeQuotaStatus(next)
      } catch {
        /* free quota status is best-effort */
      }
    })()
    return () => {
      cancelled = true
    }
  }, [running, isEligibleFreeModel, freeQuotaModelId])
  const adSurface: 'desktop' | 'web' = isWebRuntime() ? 'web' : 'desktop'

  const showFreeQuotaBanner =
    fatiaoActive &&
    !!dailyLimitErrorId &&
    !running &&
    !showBalanceBanner &&
    dismissedDailyLimitId !== dailyLimitErrorId
  const retryText = retryTargetText(activeSession?.messages, { running })

  const { prompt, reply, lastAssistantId, userTurnCount } = latestPromptAndReply(
    activeSession?.messages,
  )
  const adContextRef = useRef({ prompt, reply, locale, adSurface, userTurnCount })
  adContextRef.current = { prompt, reply, locale, adSurface, userTurnCount }

  const handleAdEvent = useCallback((params: FatiaoAiAdEventParams): void => {
    try {
      void getFatiaoAdsApi().modelAuthFatiaoAiAdsEvent?.(params)?.catch?.(() => {})
    } catch {
      /* ad telemetry must never break chat */
    }
  }, [])
  const handleOpenAdExternal = useCallback((url: string): void => {
    if (!isSafeExternalAdUrl(url)) return
    try {
      void getFatiaoAdsApi().modelAuthOAuthOpenExternal?.(url)?.catch?.(() => {})
    } catch {
      /* external opener failures must never break chat */
    }
  }, [])

  /**
   * Invite friends shares the Settings quota card's referrals entry: one external
   * link, no duplicate "copy invite link" control in chat. The referral panel the
   * link opens keeps its own copy/share actions.
   */
  const handleOpenInviteFriends = useCallback((url: string): void => {
    try {
      void getFatiaoAdsApi().modelAuthOAuthOpenExternal?.(url)?.catch?.(() => {})
    } catch {
      /* external opener failures must never break chat */
    }
  }, [])

  // ── Slot 1 — composer working sponsor card (free Fatiao AI models only) ──
  useEffect(() => {
    setWorkingAd(null)
    setDismissedWorkingToken(null)
    requestedWorkingKeyRef.current = null
  }, [activeSessionId])

  useEffect(() => {
    if (!running || !isEligibleFreeModel) {
      setWorkingAd(null)
      setDismissedWorkingToken(null)
      requestedWorkingKeyRef.current = null
    }
  }, [running, isEligibleFreeModel])

  const workingKey =
    running && isEligibleFreeModel && activeSessionId && effectiveModel?.modelId
      ? `${activeSessionId}:${userTurnCount}:${effectiveModel.modelId}`
      : null

  useEffect(() => {
    if (!workingKey || !activeSessionId || !effectiveModel?.modelId) return
    if (requestedWorkingKeyRef.current === workingKey) return
    requestedWorkingKeyRef.current = workingKey
    let cancelled = false
    let settled = false
    const fillFn = getFatiaoAdsApi().modelAuthFatiaoAiAdsFill
    if (typeof fillFn !== 'function') return
    const {
      prompt: curPrompt,
      locale: curLocale,
      adSurface: curSurface,
      userTurnCount: curTurnCount,
    } = adContextRef.current
    void (async () => {
      try {
        const raw = await fillFn({
          modelId: effectiveModel.modelId,
          surface: curSurface,
          placement: 'composer_working',
          prompt: sanitizeClientAdSnippet(curPrompt),
          locale: curLocale,
          sessionId: activeSessionId,
          turnIndex: Math.max(1, curTurnCount),
        })
        if (cancelled) return
        const res = unwrapIpcResult<FatiaoAiAdFillResponse>(raw)
        if (
          !cancelled &&
          res &&
          res.status === 'filled' &&
          res.renderMode === 'native_card'
        ) {
          setWorkingAd(res)
        }
      } catch {
        /* ads are best-effort and never break chat */
      } finally {
        settled = true
      }
    })()
    return () => {
      cancelled = true
      if (!settled && requestedWorkingKeyRef.current === workingKey) {
        requestedWorkingKeyRef.current = null
      }
    }
  }, [workingKey, activeSessionId, effectiveModel?.modelId])

  const showWorkingSponsorCard =
    running &&
    isEligibleFreeModel &&
    workingAd?.status === 'filled' &&
    workingAd.renderMode === 'native_card' &&
    pendingApprovals.length === 0 &&
    !showBalanceBanner &&
    !showFreeQuotaBanner &&
    dismissedWorkingToken !== (workingAd.impressionToken ?? null)

  // ── Slot 2 — reply footer one-line text ad (free Fatiao AI models only) ──
  useEffect(() => {
    if (running || !isEligibleFreeModel) {
      setReplyFooterAd(null)
      requestedReplyKeyRef.current = null
    }
  }, [running, isEligibleFreeModel])

  useEffect(() => {
    setReplyFooterAd(null)
    requestedReplyKeyRef.current = null
  }, [activeSessionId])

  const replyEligible =
    !running &&
    isEligibleFreeModel &&
    Boolean(activeSessionId) &&
    Boolean(effectiveModel?.modelId) &&
    Boolean(lastAssistantId) &&
    lastMessage?.role === 'assistant' &&
    lastMessage.durationMs != null &&
    reply.trim().length > 0
  const replyKey = replyEligible
    ? `${activeSessionId}:${lastAssistantId}:${effectiveModel?.modelId ?? ''}`
    : null

  useEffect(() => {
    if (!replyKey || !replyEligible || !activeSessionId || !effectiveModel?.modelId || !lastAssistantId) {
      return
    }
    if (requestedReplyKeyRef.current === replyKey) return
    requestedReplyKeyRef.current = replyKey
    let cancelled = false
    let settled = false
    const fillFn = getFatiaoAdsApi().modelAuthFatiaoAiAdsFill
    if (typeof fillFn !== 'function') return
    const {
      prompt: curPrompt,
      reply: curReply,
      locale: curLocale,
      adSurface: curSurface,
      userTurnCount: curTurnCount,
    } = adContextRef.current
    void (async () => {
      try {
        const raw = await fillFn({
          modelId: effectiveModel.modelId,
          surface: curSurface,
          placement: 'reply_footer',
          prompt: sanitizeClientAdSnippet(curPrompt),
          reply: sanitizeClientAdSnippet(curReply),
          locale: curLocale,
          sessionId: activeSessionId,
          turnIndex: Math.max(1, curTurnCount),
        })
        if (cancelled) return
        const res = unwrapIpcResult<FatiaoAiAdFillResponse>(raw)
        if (
          !cancelled &&
          res &&
          res.status === 'filled' &&
          res.renderMode === 'native_card'
        ) {
          setReplyFooterAd({ assistantMessageId: lastAssistantId, fill: res })
        }
      } catch {
        /* ads are best-effort and never break chat */
      } finally {
        settled = true
      }
    })()
    return () => {
      cancelled = true
      if (!settled && requestedReplyKeyRef.current === replyKey) {
        requestedReplyKeyRef.current = null
      }
    }
  }, [replyKey, replyEligible, activeSessionId, effectiveModel?.modelId, lastAssistantId])

  /**
   * One reminder, one destination. Acting on the reminder (inline row button or
   * the bar) spends it for this exact message id and delegates the navigation to
   * the shell — the panel owns no top-up UI of its own.
   */
  const openTopup = useCallback((): void => {
    setDismissedBalanceId(balanceErrorId)
    onOpenFatiaoTopup?.()
  }, [balanceErrorId, onOpenFatiaoTopup])

  if (!store.activeSessionId) {
    return (
      <div className="ft-chat">
        <NewTaskPage onSubmit={onSend} peerBots={peerBots} botDefaultModel={botDefaultModel} />
      </div>
    )
  }

  return (
    <div className="ft-chat">
      <div className="ft-chat-header">
        {/* Horizontal cap: several packs append header buttons. */}
        <div className="ft-slot-scroll-x" style={{ flex: 1 }}>
          <HostSlotOutlet name="conversation.session.header" />
        </div>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          {isEligibleFreeModel &&
            deriveWeeklyQuotaProgress(freeQuotaStatus) !== null && (
              <FreeModelQuotaPill
                locale={locale}
                modelId={freeQuotaModelId}
                initialStatus={freeQuotaStatus}
                onStatusChange={setFreeQuotaStatus}
                openExternal={handleOpenInviteFriends}
              />
            )}
          {showResults && onShowResults && (
            <Button
              size="small"
              icon={<MenuFoldOutlined />}
              onClick={onShowResults}
              title={t(locale, 'output.showResults')}
              aria-label={t(locale, 'output.showResults')}
            />
          )}
        </div>
      </div>
      <MessageList
        onSend={(text) => onSend(text)}
        onEditSave={onEditSave}
        running={running}
        fatiaoActive={fatiaoActive}
        bots={bots}
        onOpenFatiaoTopup={onOpenFatiaoTopup ? openTopup : undefined}
        replyFooterAd={
          isEligibleFreeModel &&
          !running &&
          replyFooterAd &&
          replyFooterAd.assistantMessageId === lastAssistantId
            ? replyFooterAd
            : null
        }
        onAdEvent={handleAdEvent}
        onOpenAdExternal={handleOpenAdExternal}
      />
      <PluginAskHost locale={locale} />
      <ApprovalCard requests={pendingApprovals} onRespond={onRespondApproval} locale={locale} />
      {showBalanceBanner && (
        <div className="ft-chat-balance-banner" data-ft-chat-balance-banner="1" role="status">
          <span className="ft-chat-balance-banner-text">
            {t(locale, 'chat.fatiao.balanceBannerTitle')}
          </span>
          <div className="ft-chat-balance-banner-actions">
            <Button
              size="small"
              type="primary"
              data-ft-chat-balance-banner-btn="1"
              onClick={openTopup}
            >
              {t(locale, 'chat.fatiao.topupAction')}
            </Button>
            <button
              type="button"
              className="ft-chat-balance-banner-dismiss"
              data-ft-chat-balance-banner-dismiss="1"
              aria-label={t(locale, 'chat.fatiao.balanceBannerDismiss')}
              title={t(locale, 'chat.fatiao.balanceBannerDismiss')}
              onClick={() => setDismissedBalanceId(balanceErrorId)}
            >
              ×
            </button>
          </div>
        </div>
      )}
      {showFreeQuotaBanner && (
        <FreeQuotaExhaustedBanner
          locale={locale}
          modelId={effectiveModel?.modelId ?? null}
          paidFallbackModel={paidFallbackModel}
          canRetryLastPrompt={Boolean(retryText)}
          initialStatus={freeQuotaStatus}
          onStatusChange={setFreeQuotaStatus}
          onSwitchToPaidModel={(model) => {
            if (!activeSessionId) return
            dispatch({
              type: 'session/setModelOverride',
              sessionId: activeSessionId,
              modelOverride: model,
            })
            void window.api?.sessionSetModelOverride?.({
              sessionId: activeSessionId,
              modelOverride: model,
            })
          }}
          onOpenFatiaoTopup={onOpenFatiaoTopup ? openTopup : undefined}
          onRetryLastPrompt={
            retryText
              ? () => {
                  setDismissedDailyLimitId(dailyLimitErrorId)
                  void onSend(retryText)
                }
              : undefined
          }
          onDismiss={() => setDismissedDailyLimitId(dailyLimitErrorId)}
        />
      )}
      {showWorkingSponsorCard && workingAd && (
        <FreeModelSponsorCard
          fill={workingAd}
          locale={locale}
          onDismiss={() =>
            setDismissedWorkingToken(workingAd.impressionToken ?? '__dismissed__')
          }
          onEvent={handleAdEvent}
          onOpenExternal={handleOpenAdExternal}
        />
      )}
      <ChatComposer
        key={store.activeSessionId ?? 'none'}
        onSend={onSend}
        onStop={onStop}
        running={running}
        messageQueue={messageQueue ?? []}
        onQueueUpdate={updateQueuedMessage}
        onQueueCancel={cancelQueuedMessage}
        onQueueSendNow={onQueueSendNow}
        queueBusy={queueBusy}
        botDefaultModel={botDefaultModel}
        peerBots={peerBots}
      />
    </div>
  )
}
