import { useEffect, useRef, useState } from 'react'

export const KEYBOARD_INSET_THRESHOLD_PX = 100

export interface VisualViewportMetrics {
  viewportHeight: number
  offsetTop: number
  keyboardInset: number
  keyboardOpen: boolean
}

export function computeVisualViewportMetrics(input: {
  innerHeight: number
  visualHeight?: number
  offsetTop?: number
}): VisualViewportMetrics {
  const rawInnerHeight = input?.innerHeight
  const innerHeight =
    typeof rawInnerHeight === 'number' && Number.isFinite(rawInnerHeight) && rawInnerHeight > 0
      ? rawInnerHeight
      : 0
  const rawVisualHeight = input?.visualHeight
  const effectiveVisualHeight =
    typeof rawVisualHeight === 'number' && Number.isFinite(rawVisualHeight) && rawVisualHeight > 0
      ? rawVisualHeight
      : innerHeight
  const rawOffsetTop = input?.offsetTop
  const safeOffsetTop =
    typeof rawOffsetTop === 'number' && Number.isFinite(rawOffsetTop)
      ? Math.max(0, rawOffsetTop)
      : 0
  const viewportHeight = Math.max(160, Math.round(effectiveVisualHeight))
  const keyboardInset = Math.max(0, Math.round(innerHeight - effectiveVisualHeight - safeOffsetTop))
  const keyboardOpen = keyboardInset >= KEYBOARD_INSET_THRESHOLD_PX
  return {
    viewportHeight,
    offsetTop: Math.round(safeOffsetTop),
    keyboardInset,
    keyboardOpen,
  }
}

const FOCUS_SCROLL_CONTAINER_SELECTOR =
  '.ft-composer, .ant-modal, .ft-oauth-models-dialog, .ft-web-login-card'

const NON_TEXT_INPUT_TYPES = new Set([
  'button',
  'submit',
  'reset',
  'checkbox',
  'radio',
  'range',
  'file',
  'image',
  'hidden',
])

function isEditableElement(el: Element | null): el is HTMLElement {
  if (!el || typeof HTMLElement === 'undefined' || !(el instanceof HTMLElement)) return false
  if (el.isContentEditable) return true
  if (el.tagName === 'TEXTAREA') return true
  if (el.tagName === 'INPUT') {
    const type = (el as HTMLInputElement).type.toLowerCase()
    return !NON_TEXT_INPUT_TYPES.has(type)
  }
  return false
}

function focusedEditableInContainer(): HTMLElement | null {
  if (typeof document === 'undefined') return null
  const active = document.activeElement
  if (!isEditableElement(active)) return null
  try {
    if (!active.closest(FOCUS_SCROLL_CONTAINER_SELECTOR)) return null
  } catch {
    return null
  }
  return active
}

export function useVisualViewportSync(enabled: boolean): VisualViewportMetrics | null {
  const usable = enabled && typeof window !== 'undefined' && typeof document !== 'undefined'
  const [metrics, setMetrics] = useState<VisualViewportMetrics | null>(null)
  const prevKeyboardOpenRef = useRef(false)
  const rafRef = useRef<number | null>(null)

  useEffect(() => {
    if (!usable) {
      setMetrics(null)
      return
    }
    const root = document.documentElement

    const scheduleScrollIntoView = (): void => {
      if (rafRef.current !== null) return
      const run = (): void => {
        rafRef.current = null
        const active = focusedEditableInContainer()
        if (!active || typeof active.scrollIntoView !== 'function') return
        try {
          active.scrollIntoView({ block: 'nearest', inline: 'nearest' })
        } catch {
          // Ignore scroll failures in environments without layout.
        }
      }
      if (typeof window.requestAnimationFrame === 'function') {
        rafRef.current = window.requestAnimationFrame(run)
      } else {
        rafRef.current = window.setTimeout(run, 16)
      }
    }

    const apply = (): void => {
      const visualViewport = window.visualViewport
      const next = computeVisualViewportMetrics({
        innerHeight: window.innerHeight,
        visualHeight: visualViewport?.height,
        offsetTop: visualViewport?.offsetTop,
      })
      root.style.setProperty('--ft-vvh', `${next.viewportHeight}px`)
      root.style.setProperty('--ft-vvt', `${next.offsetTop}px`)
      root.style.setProperty('--ft-kb-inset', `${next.keyboardInset}px`)
      if (next.keyboardOpen) root.dataset.kbOpen = '1'
      else delete root.dataset.kbOpen
      const keyboardJustOpened = !prevKeyboardOpenRef.current && next.keyboardOpen
      prevKeyboardOpenRef.current = next.keyboardOpen
      setMetrics(next)
      if (keyboardJustOpened && focusedEditableInContainer()) scheduleScrollIntoView()
    }

    const onFocusIn = (): void => {
      if (focusedEditableInContainer()) scheduleScrollIntoView()
    }

    apply()
    const visualViewport = window.visualViewport
    visualViewport?.addEventListener('resize', apply)
    visualViewport?.addEventListener('scroll', apply)
    window.addEventListener('resize', apply)
    window.addEventListener('orientationchange', apply)
    document.addEventListener('focusin', onFocusIn)

    return () => {
      visualViewport?.removeEventListener('resize', apply)
      visualViewport?.removeEventListener('scroll', apply)
      window.removeEventListener('resize', apply)
      window.removeEventListener('orientationchange', apply)
      document.removeEventListener('focusin', onFocusIn)
      if (rafRef.current !== null) {
        if (typeof window.cancelAnimationFrame === 'function') {
          window.cancelAnimationFrame(rafRef.current)
        } else {
          window.clearTimeout(rafRef.current)
        }
        rafRef.current = null
      }
      root.style.removeProperty('--ft-vvh')
      root.style.removeProperty('--ft-vvt')
      root.style.removeProperty('--ft-kb-inset')
      delete root.dataset.kbOpen
      prevKeyboardOpenRef.current = false
    }
  }, [usable])

  return usable ? metrics : null
}
