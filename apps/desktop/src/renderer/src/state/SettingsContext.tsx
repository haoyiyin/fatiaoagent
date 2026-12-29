import { createContext, useContext, useState, useEffect, useCallback, useMemo, type ReactNode } from 'react'
import type { AppSettings, ThemeMode, LastChatModel } from '../types/settings'
import type { SessionPermissionMode } from '../types/session'
import type { AppLocale } from '../i18n/i18n'
import { setCurrentLocale, applyDocumentDir } from '../i18n/i18n'
import { loadSettings, saveSettings, migratePermissionMode } from './storage'
import {
  normalizeComboString,
  SHORTCUT_DEFINITION_MAP,
  type SendKeyMode,
  type ShortcutActionId,
  type ShortcutOverrides,
} from '../shortcuts/shortcutModel'

interface SettingsContextValue {
  settings: AppSettings
  theme: 'dark' | 'light'
  sandboxAvailable: boolean
  setTheme: (theme: ThemeMode) => void
  setLocale: (locale: AppLocale) => void
  setAgentSandbox: (on: boolean) => void
  setCompletionChime: (on: boolean) => void
  setLastChatModel: (model: LastChatModel | null) => void
  setLastPermissionMode: (mode: SessionPermissionMode) => void
  setSendKeyMode: (mode: SendKeyMode) => void
  setShortcut: (id: ShortcutActionId, combo: string) => void
  replaceShortcut: (id: ShortcutActionId, combo: string, clearConflictId?: ShortcutActionId) => void
  resetShortcut: (id: ShortcutActionId) => void
  resetAllShortcuts: () => void
}

function setOverrideInMap(shortcuts: ShortcutOverrides, id: ShortcutActionId, combo: string): void {
  const def = SHORTCUT_DEFINITION_MAP[id]
  if (combo === def.defaultCombo) delete shortcuts[id]
  else shortcuts[id] = combo
}

function normalizedShortcutInput(combo: string): string | null {
  if (combo === '') return ''
  return normalizeComboString(combo)
}

const SettingsContext = createContext<SettingsContextValue | null>(null)

export function SettingsProvider({ children }: { children: ReactNode }) {
  const [settings, setSettings] = useState<AppSettings>(() => {
    const loaded = loadSettings()
    setCurrentLocale(loaded.locale)
    applyDocumentDir(loaded.locale)
    // Pre-2026-09-28 installs persisted the deleted ask/never model.
    if (loaded.lastPermissionMode == null) return loaded
    return { ...loaded, lastPermissionMode: migratePermissionMode(loaded.lastPermissionMode) }
  })
  const [sandboxAvailable, setSandboxAvailable] = useState(false)
  const [systemDark, setSystemDark] = useState(() => window.matchMedia('(prefers-color-scheme: dark)').matches)

  useEffect(() => {
    const mq = window.matchMedia('(prefers-color-scheme: dark)')
    const onChange = () => setSystemDark(mq.matches)
    mq.addEventListener('change', onChange)
    return () => mq.removeEventListener('change', onChange)
  }, [])

  const effectiveTheme = settings.theme === 'system' ? (systemDark ? 'dark' : 'light') : settings.theme

  // Hydrate agentSandbox + sandboxAvailable from main on mount
  useEffect(() => {
    const hydrate = async () => {
      try {
        const result = (await window.api.settingsGet()) as {
          ok: boolean
          value?: {
            agentSandbox?: boolean
            sandboxAvailable?: boolean
          }
        }
        if (result?.ok && result.value) {
          const { agentSandbox, sandboxAvailable: avail } = result.value
          if (typeof avail === 'boolean') setSandboxAvailable(avail)
          const agentSandboxOn = typeof agentSandbox === 'boolean' ? agentSandbox : false
          // Use the functional updater so a concurrent locale/theme change made
          // before hydration resolves is not overwritten by the stale mount closure.
          setSettings((prev) => {
            const next = { ...prev, agentSandbox: agentSandboxOn }
            saveSettings(next)
            return next
          })
        }
      } catch (err) {
        console.warn('Failed to hydrate settings from main', err)
      }
    }
    hydrate()
  }, [])

  // Sync data-theme attribute on documentElement
  useEffect(() => {
    document.documentElement.dataset.theme = effectiveTheme
  }, [effectiveTheme])

  // Push resolved theme mode to main's nativeTheme on mount + change
  useEffect(() => {
    try {
      window.api.themeSet(settings.theme)
    } catch (err) {
      console.warn('[theme] themeSet failed', err)
    }
  }, [settings.theme])

  // Push the app UI locale + resolved theme to the slides workspace so the
  // embedded editor follows them (and any already-open workspace tab is
  // re-seeded on change).
  useEffect(() => {
    try {
      void window.api.workspace
        .setLocale({ locale: settings.locale, theme: effectiveTheme })
        .catch(() => undefined)
    } catch (err) {
      console.warn('[workspace] setLocale failed', err)
    }
  }, [settings.locale, effectiveTheme])

  const setTheme = useCallback((theme: ThemeMode) => {
    setSettings((prev) => {
      const next = { ...prev, theme }
      saveSettings(next)
      return next
    })
  }, [])

  const setLocale = useCallback((locale: string) => {
    setCurrentLocale(locale)
    applyDocumentDir(locale)
    setSettings((prev) => {
      const next = { ...prev, locale }
      saveSettings(next)
      return next
    })
  }, [])

  const setAgentSandbox = useCallback(async (on: boolean) => {
    // Optimistic update
    setSettings((prev) => {
      const next = { ...prev, agentSandbox: on }
      saveSettings(next)
      return next
    })
    try {
      const result = (await window.api.settingsSet({ agentSandbox: on })) as {
        ok: boolean
        value?: { agentSandbox?: boolean; sandboxAvailable?: boolean }
      }
      if (!result?.ok) {
        // Re-hydrate from main on failure
        await rehydrate()
      }
    } catch (err) {
      console.warn('Failed to persist agentSandbox to main', err)
      await rehydrate()
    }

    async function rehydrate() {
      try {
        const result = (await window.api.settingsGet()) as {
          ok: boolean
          value?: {
            agentSandbox?: boolean
            sandboxAvailable?: boolean
          }
        }
        if (result?.ok && result.value) {
          const { agentSandbox, sandboxAvailable: avail } = result.value
          if (typeof avail === 'boolean') setSandboxAvailable(avail)
          setSettings((prev) => {
            const next = {
              ...prev,
              agentSandbox: typeof agentSandbox === 'boolean' ? agentSandbox : false,
            }
            saveSettings(next)
            return next
          })
        }
      } catch (e) {
        console.warn('Failed to rehydrate settings after setAgentSandbox failure', e)
      }
    }
  }, [])

  const setCompletionChime = useCallback((on: boolean) => {
    setSettings((prev) => {
      const next = { ...prev, completionChime: on }
      saveSettings(next)
      return next
    })
  }, [])

  const setLastChatModel = useCallback((model: LastChatModel | null) => {
    setSettings((prev) => {
      const next = { ...prev, lastChatModel: model }
      saveSettings(next)
      return next
    })
  }, [])

  const setLastPermissionMode = useCallback((mode: SessionPermissionMode) => {
    setSettings((prev) => {
      const next = { ...prev, lastPermissionMode: mode }
      saveSettings(next)
      return next
    })
  }, [])

  const setSendKeyMode = useCallback((mode: SendKeyMode) => {
    setSettings((prev) => {
      const next = { ...prev, sendKeyMode: mode }
      saveSettings(next)
      return next
    })
  }, [])

  const setShortcut = useCallback((id: ShortcutActionId, combo: string) => {
    const normalized = normalizedShortcutInput(combo)
    if (normalized === null) return
    setSettings((prev) => {
      const shortcuts = { ...(prev.shortcuts ?? {}) }
      setOverrideInMap(shortcuts, id, normalized)
      const next = { ...prev, shortcuts }
      saveSettings(next)
      return next
    })
  }, [])

  const replaceShortcut = useCallback(
    (id: ShortcutActionId, combo: string, clearConflictId?: ShortcutActionId) => {
      const normalized = normalizedShortcutInput(combo)
      if (normalized === null) return
      setSettings((prev) => {
        const shortcuts = { ...(prev.shortcuts ?? {}) }
        if (clearConflictId) setOverrideInMap(shortcuts, clearConflictId, '')
        setOverrideInMap(shortcuts, id, normalized)
        const next = { ...prev, shortcuts }
        saveSettings(next)
        return next
      })
    },
    [],
  )

  const resetShortcut = useCallback((id: ShortcutActionId) => {
    setSettings((prev) => {
      const shortcuts = { ...(prev.shortcuts ?? {}) }
      delete shortcuts[id]
      const next = { ...prev, shortcuts }
      saveSettings(next)
      return next
    })
  }, [])

  const resetAllShortcuts = useCallback(() => {
    setSettings((prev) => {
      const next: AppSettings = { ...prev, shortcuts: {}, sendKeyMode: 'enter' }
      saveSettings(next)
      return next
    })
  }, [])

  return (
    <SettingsContext.Provider
      value={useMemo(() => ({
        settings,
        theme: effectiveTheme,
        sandboxAvailable,
        setTheme,
        setLocale,
        setAgentSandbox,
        setCompletionChime,
        setLastChatModel,
        setLastPermissionMode,
        setSendKeyMode,
        setShortcut,
        replaceShortcut,
        resetShortcut,
        resetAllShortcuts,
      }), [settings, effectiveTheme, sandboxAvailable, setTheme, setLocale, setAgentSandbox, setCompletionChime, setLastChatModel, setLastPermissionMode, setSendKeyMode, setShortcut, replaceShortcut, resetShortcut, resetAllShortcuts])}
    >
      {children}
    </SettingsContext.Provider>
  )
}

export function useSettings(): SettingsContextValue {
  const ctx = useContext(SettingsContext)
  if (!ctx) throw new Error('useSettings must be used within SettingsProvider')
  return ctx
}
