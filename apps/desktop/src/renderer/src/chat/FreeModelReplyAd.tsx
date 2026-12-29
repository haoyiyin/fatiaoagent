import { useEffect, useRef, useState, type MouseEvent } from 'react'
import { t, type AppLocale } from '../i18n/i18n'
import type { FreeModelSponsorCardProps } from './FreeModelSponsorCard'
import {
  createViewabilityTracker,
  emitFatiaoAdEvent,
  getFatiaoAdsApi,
  isSafeExternalAdUrl,
  type FatiaoAiAdFillResponse,
} from './freeModelAdsModel'

export interface FreeModelReplyAdProps {
  fill: FatiaoAiAdFillResponse
  locale: AppLocale
  onEvent?: FreeModelSponsorCardProps['onEvent']
  onOpenExternal?: (url: string) => void
}

/**
 * Slot 2 — one-line reply-footer text ad with the same rendered/viewable/click
 * telemetry contract as the composer sponsor card.
 */
export default function FreeModelReplyAd({
  fill,
  locale,
  onEvent,
  onOpenExternal,
}: FreeModelReplyAdProps): JSX.Element | null {
  const card = fill.card
  const canRender =
    fill.status === 'filled' &&
    fill.renderMode === 'native_card' &&
    !!card &&
    isSafeExternalAdUrl(card?.clickUrl)

  const rootRef = useRef<HTMLDivElement | null>(null)
  const renderedTokenRef = useRef<string | null>(null)
  const onEventRef = useRef(onEvent)
  const onOpenExternalRef = useRef(onOpenExternal)
  onEventRef.current = onEvent
  onOpenExternalRef.current = onOpenExternal

  const [iconFailed, setIconFailed] = useState(false)
  useEffect(() => {
    setIconFailed(false)
  }, [card?.iconUrl])

  const impressionToken = fill.impressionToken ?? ''
  const minVisibleMs = fill.policy?.viewableMinMs ?? 1000
  const minRatio = fill.policy?.viewableMinRatio ?? 0.5
  const renderedTrackerUrl = fill.trackers?.rendered
  const viewableTrackerUrl = fill.trackers?.viewable

  useEffect(() => {
    if (!canRender || !impressionToken) return
    if (renderedTokenRef.current === impressionToken) return
    renderedTokenRef.current = impressionToken
    emitFatiaoAdEvent(onEventRef.current, {
      impressionToken,
      event: 'rendered',
      trackerUrl: renderedTrackerUrl,
    })
  }, [canRender, impressionToken, renderedTrackerUrl])

  useEffect(() => {
    if (!canRender || !impressionToken) return
    const el = rootRef.current
    if (!el) return

    let ratio = 0
    let pageVisible =
      typeof document === 'undefined' ? true : document.visibilityState !== 'hidden'
    let windowFocused =
      typeof document === 'undefined'
        ? true
        : typeof document.hasFocus === 'function'
          ? document.hasFocus()
          : true

    const tracker = createViewabilityTracker({
      minVisibleMs,
      minRatio,
      onViewable: (stats) => {
        emitFatiaoAdEvent(onEventRef.current, {
          impressionToken,
          event: 'viewable',
          viewDurationMs: Math.round(stats.viewDurationMs),
          visibleRatio: stats.visibleRatio,
          trackerUrl: viewableTrackerUrl,
        })
      },
    })

    const push = (): void => {
      tracker.update({ ratio, pageVisible, windowFocused })
    }

    let observer: IntersectionObserver | null = null
    if (typeof IntersectionObserver !== 'undefined') {
      const thresholds = Array.from(new Set([0, 0.25, 0.5, 0.75, 1, minRatio])).sort(
        (a, b) => a - b,
      )
      observer = new IntersectionObserver(
        (entries) => {
          const entry = entries[entries.length - 1]
          if (!entry) return
          ratio = entry.isIntersecting ? entry.intersectionRatio : 0
          push()
        },
        { threshold: thresholds },
      )
      observer.observe(el)
    } else {
      ratio = 1
    }
    push()

    const onVisibility = (): void => {
      pageVisible = document.visibilityState !== 'hidden'
      push()
    }
    const onFocus = (): void => {
      windowFocused = true
      push()
    }
    const onBlur = (): void => {
      windowFocused = false
      push()
    }

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibility)
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('focus', onFocus)
      window.addEventListener('blur', onBlur)
    }

    const timer = setInterval(() => {
      tracker.tick()
    }, 250)

    return () => {
      clearInterval(timer)
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibility)
      }
      if (typeof window !== 'undefined') {
        window.removeEventListener('focus', onFocus)
        window.removeEventListener('blur', onBlur)
      }
      observer?.disconnect()
      tracker.dispose()
    }
  }, [canRender, impressionToken, minVisibleMs, minRatio, viewableTrackerUrl])

  if (!canRender || !card) return null

  const iconUrl =
    card.iconUrl && isSafeExternalAdUrl(card.iconUrl) && !iconFailed ? card.iconUrl : null

  const handleClick = (event: MouseEvent<HTMLButtonElement>): void => {
    if (event.nativeEvent?.isTrusted !== true) return
    event.preventDefault()
    if (impressionToken) {
      emitFatiaoAdEvent(onEventRef.current, {
        impressionToken,
        event: 'click',
        isTrusted: true,
        trackerUrl: fill.trackers?.click,
      })
    }
    const open = onOpenExternalRef.current
    if (open) {
      try {
        void Promise.resolve(open(card.clickUrl)).catch(() => {})
      } catch {
        /* ignore opener failures */
      }
      return
    }
    const apiOpen = getFatiaoAdsApi().modelAuthOAuthOpenExternal
    if (typeof apiOpen === 'function') {
      try {
        void Promise.resolve(apiOpen(card.clickUrl)).catch(() => {})
      } catch {
        /* ignore bridge failures */
      }
    }
  }

  return (
    <div
      ref={rootRef}
      className="ft-free-reply-ad"
      data-ft-free-ad-slot="reply_footer"
      data-ft-free-ad-provider={fill.provider ?? ''}
    >
      {iconUrl ? (
        <img
          className="ft-free-reply-ad-icon"
          src={iconUrl}
          alt=""
          width={16}
          height={16}
          onError={() => setIconFailed(true)}
        />
      ) : (
        <svg
          className="ft-free-reply-ad-icon"
          viewBox="0 0 16 16"
          width={14}
          height={14}
          aria-hidden="true"
          focusable="false"
          fill="currentColor"
        >
          <path d="M8 1.4l1.9 4.2 4.6.5-3.4 3.1.9 4.5L8 11.5 4 13.7l.9-4.5L1.5 6.1l4.6-.5L8 1.4z" />
        </svg>
      )}
      <button
        type="button"
        className="ft-free-reply-ad-link"
        title={card.body || card.title}
        onClick={handleClick}
      >
        <span className="ft-free-reply-ad-title">{card.title}</span>
        <svg
          className="ft-free-reply-ad-arrow"
          viewBox="0 0 16 16"
          width={12}
          height={12}
          aria-hidden="true"
          focusable="false"
          fill="none"
          stroke="currentColor"
          strokeWidth={1.4}
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M3 8h9M8.5 4.5L12 8l-3.5 3.5" />
        </svg>
      </button>
      <span className="ft-free-reply-ad-badge">{t(locale, 'chat.ads.adBadge')}</span>
    </div>
  )
}
