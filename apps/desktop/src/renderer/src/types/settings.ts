import type { AppLocale } from '../i18n/i18n'
import { detectLocale } from '../i18n/i18n'
import type { SessionPermissionMode } from './session'
import type { SendKeyMode, ShortcutOverrides } from '../shortcuts/shortcutModel'

export type ThemeMode = 'light' | 'dark' | 'system'

export interface LastChatModel {
  providerId: string
  modelId: string
}

export interface AppSettings {
  version: 1
  theme: ThemeMode
  locale: AppLocale
  agentSandbox?: boolean
  agentMemory?: boolean
  agentSelfImprove?: boolean
  /** Play the host completion chime when a run finishes. */
  completionChime?: boolean
  /** Last model used in chat (per-task override memory for NewTask default). */
  lastChatModel?: LastChatModel | null
  /** Last run permission picked in the composer (New Task default). */
  lastPermissionMode?: SessionPermissionMode | null
  /** Enter-to-send vs Mod+Enter-to-send in the composer. */
  sendKeyMode?: SendKeyMode
  /** Per-action keyboard shortcut overrides. */
  shortcuts?: ShortcutOverrides
}

export const defaultSettings: AppSettings = {
  version: 1,
  theme: 'system',
  locale: detectLocale(),
  agentSandbox: true,
  agentMemory: true,
  agentSelfImprove: true,
  completionChime: true,
  lastChatModel: null,
  lastPermissionMode: null,
  sendKeyMode: 'enter',
  shortcuts: {},
}
