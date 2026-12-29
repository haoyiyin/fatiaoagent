import { useEffect, useRef } from 'react'
import {
  matchShortcutAction,
  type ShortcutActionId,
  type ShortcutOverrides,
} from './shortcutModel'
import { escapeFieldHoldsText, isInsideOutputOverlay } from '../layout/overlayEscape'

let recordingActive = false

export function setShortcutRecordingActive(active: boolean): void {
  recordingActive = active
}

export function isShortcutRecordingActive(): boolean {
  return recordingActive
}

export type ShortcutHandlers = Partial<Record<ShortcutActionId, () => boolean | void>>

export interface UseGlobalShortcutsOptions {
  overrides?: ShortcutOverrides
  platform?: string
  handlers: ShortcutHandlers
  enabled?: boolean
}

export interface BlockingModalDocumentLike {
  querySelector?: (selector: string) => unknown
  querySelectorAll?: (selector: string) => ArrayLike<unknown>
}

interface BlockingModalElementLike {
  style?: { display?: string } | null
  closest?: (selector: string) => BlockingModalElementLike | null
}

export function hasOpenBlockingModal(
  doc: Document | BlockingModalDocumentLike | null | undefined,
): boolean {
  if (!doc) return false
  try {
    const root = doc as BlockingModalDocumentLike
    const qs = root.querySelector
    if (typeof qs === 'function' && qs.call(doc, '.ft-oauth-models-backdrop') != null) return true
    const qsa = root.querySelectorAll
    if (typeof qsa !== 'function') return false
    const dialogs = Array.from(qsa.call(doc, '[role="dialog"]') ?? [])
    for (const raw of dialogs) {
      const el = raw as BlockingModalElementLike | null
      if (!el) continue
      if (el.style?.display === 'none') continue
      let wrap: BlockingModalElementLike | null = null
      try {
        wrap = typeof el.closest === 'function' ? el.closest('.ant-modal-wrap') : null
      } catch {
        wrap = null
      }
      if (wrap?.style?.display === 'none') continue
      return true
    }
    const wraps = Array.from(qsa.call(doc, '.ant-modal-wrap') ?? [])
    for (const raw of wraps) {
      const wrap = raw as BlockingModalElementLike | null
      if (wrap?.style?.display !== 'none') return true
    }
  } catch {
    return false
  }
  return false
}

export function useGlobalShortcuts(options: UseGlobalShortcutsOptions): void {
  const overridesRef = useRef<ShortcutOverrides | undefined>(options.overrides)
  const platformRef = useRef<string | undefined>(options.platform)
  const handlersRef = useRef<ShortcutHandlers>(options.handlers)
  const enabledRef = useRef<boolean>(options.enabled ?? true)

  overridesRef.current = options.overrides
  platformRef.current = options.platform
  handlersRef.current = options.handlers
  enabledRef.current = options.enabled ?? true

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      if (!enabledRef.current) return
      const target = e.target as Element | null
      const activeElement = document.activeElement as Element | null
      const insideEditable = escapeFieldHoldsText(e.target)
      const insideOverlayEditable = insideEditable && isInsideOutputOverlay(e.target)
      const actionId = matchShortcutAction(
        e,
        overridesRef.current,
        platformRef.current,
        {
          defaultPrevented: e.defaultPrevented,
          isComposing: e.isComposing || e.keyCode === 229,
          recordingActive:
            isShortcutRecordingActive() ||
            document.querySelector('[data-ft-shortcut-recording="1"]') != null,
          takeoverActive:
            target?.closest?.('.ft-desktop-view-takeover') != null ||
            activeElement?.closest?.('.ft-desktop-view-takeover') != null,
          hasOpenModal: hasOpenBlockingModal(document),
          insideEditable,
          insideOverlayEditable,
        },
      )
      if (!actionId) return
      const handler = handlersRef.current[actionId]
      if (!handler) return
      const result = handler()
      if (result === false) return
      e.preventDefault()
      e.stopPropagation()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])
}
