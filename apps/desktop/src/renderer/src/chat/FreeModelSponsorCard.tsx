import { useEffect, useRef, useState, type MouseEvent } from 'react'
import { t, type AppLocale } from '../i18n/i18n'
import {
  createViewabilityTracker,
  emitFatiaoAdEvent,
  getFatiaoAdsApi,
  isSafeExternalAdUrl,
  type FatiaoAiAdFillResponse,
} from './freeModelAdsModel'

export interface FreeModelSponsorCardProps {
  fill: FatiaoAiAdFillResponse
  locale: AppLocale
  onDismiss: () => void
  onEvent?: (params: {
    impressionToken: string
    event: 'rendered' | 'viewable' | 'click' | 'dismissed'
    viewDurationMs?: number
    visibleRatio?: number
    isTrusted?: boolean
    trackerUrl?: string
  }) => void
  onOpenExternal?: (url: string) => void
}

/**
 * Slot 1 — composer working main sponsor card.
 * Renders only a validated native_card fill with a safe https/loopback click URL.
 */
export default function FreeModelSponsorCard({
  fill,
  locale,
  onDismiss,
  onEvent,
  onOpenExternal,
}: FreeModelSponsorCardProps): JSX.Element | null {
  const card = fill.card
  const canRender =
    fill.status === 'filled' &&
    fill.renderMode === 'native_card' &&
    !!card &&
    isSafeExternalAdUrl(card?.clickUrl)

  const rootRef = useRef<HTMLElement | null>(null)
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

  // Fire `rendered` once per impression token.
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

  // IAB viewability: IntersectionObserver + visibility/focus + 250ms ticks.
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

  const brandName = card.brandName || 'Fatiao AI'
  const initial = (Array.from(brandName.trim() || 'F')[0] ?? 'F').toUpperCase()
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

  const handleDismiss = (): void => {
    if (impressionToken) {
      emitFatiaoAdEvent(onEventRef.current, {
        impressionToken,
        event: 'dismissed',
      })
    }
    onDismiss()
  }

  return (
    <aside
      ref={rootRef}
      className="ft-free-ad-card"
      data-ft-free-ad-slot="composer_working"
      data-ft-free-ad-provider={fill.provider ?? ''}
    >
      <div className="ft-free-ad-top">
        <div className="ft-free-ad-brand">
          {iconUrl ? (
            <img
              className="ft-free-ad-icon"
              src={iconUrl}
              alt=""
              width={16}
              height={16}
              onError={() => setIconFailed(true)}
            />
          ) : (
            <span className="ft-free-ad-icon ft-free-ad-icon-fallback" aria-hidden="true">
              {initial}
            </span>
          )}
          <span className="ft-free-ad-brand-name">{brandName}</span>
        </div>
        <div className="ft-free-ad-meta">
          <span className="ft-free-ad-pill">
            {card.badgeLabel || t(locale, 'chat.ads.sponsored')}
          </span>
          <button
            type="button"
            className="ft-free-ad-dismiss"
            aria-label={t(locale, 'chat.ads.dismiss')}
            title={t(locale, 'chat.ads.dismiss')}
            onClick={handleDismiss}
          >
            ×
          </button>
        </div>
      </div>
      <div className="ft-free-ad-main">
        <div className="ft-free-ad-copy">
          <div className="ft-free-ad-title">{card.title}</div>
          {card.body ? <div className="ft-free-ad-body">{card.body}</div> : null}
        </div>
        <button type="button" className="ft-free-ad-cta" onClick={handleClick}>
          {card.ctaLabel || t(locale, 'chat.ads.learnMore')}
        </button>
      </div>
    </aside>
  )
}
