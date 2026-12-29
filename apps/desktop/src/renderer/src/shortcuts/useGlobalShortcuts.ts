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

function hasOpenBlockingModal(doc: Document): boolean {
  try {
    if (doc.querySelector('[role="dialog"], .ft-oauth-models-backdrop') != null) return true
    const wraps = doc.querySelectorAll('.ant-modal-wrap')
    for (const wrap of Array.from(wraps)) {
      const style = (wrap as HTMLElement).style
      if (!style || style.display !== 'none') return true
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
