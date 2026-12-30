export type ShortcutCategory = 'chat' | 'navigation' | 'bots'

export const SHORTCUT_CATEGORIES: readonly ShortcutCategory[] = ['chat', 'navigation', 'bots']

export type SendKeyMode = 'enter' | 'mod-enter'

export const DEFAULT_SEND_KEY_MODE: SendKeyMode = 'enter'

export const SHORTCUT_FOCUS_SEARCH_EVENT = 'fatiao:shortcut-focus-search'
export const SHORTCUT_OPEN_MODEL_PICKER_EVENT = 'fatiao:shortcut-open-model-picker'
export const SHORTCUT_RENAME_SESSION_EVENT = 'fatiao:shortcut-rename-session'

export type ShortcutActionId =
  | 'chat.newSession'
  | 'chat.mainChat'
  | 'chat.prevSession'
  | 'chat.nextSession'
  | 'chat.focusComposer'
  | 'chat.stopGeneration'
  | 'chat.openModelPicker'
  | 'chat.cycleThinkingLevel'
  | 'chat.togglePermissionMode'
  | 'chat.copyLastReply'
  | 'chat.renameSession'
  | 'chat.deleteSession'
  | 'nav.search'
  | 'nav.settings'
  | 'nav.shortcuts'
  | 'nav.toggleSidebar'
  | 'nav.toggleOutput'
  | 'nav.expandOutput'
  | 'nav.newBrowserTab'
  | 'nav.openComputerTab'
  | 'nav.toggleTheme'
  | 'nav.botConfig'
  | 'nav.activity'
  | 'nav.library'
  | 'nav.marketplace'
  | 'nav.market'
  | 'nav.newBot'
  | 'bot.prev'
  | 'bot.next'
  | 'bot.switch1'
  | 'bot.switch2'
  | 'bot.switch3'
  | 'bot.switch4'
  | 'bot.switch5'
  | 'bot.switch6'
  | 'bot.switch7'
  | 'bot.switch8'
  | 'bot.switch9'

export interface ShortcutDefinition {
  id: ShortcutActionId
  category: ShortcutCategory
  labelKey: string
  labelParams?: Readonly<Record<string, string>>
  defaultCombo: string
  allowInArtifactEditor?: boolean
}

export type ShortcutOverrides = Partial<Record<ShortcutActionId, string>>

function botSwitchDefinition(n: number): ShortcutDefinition {
  const id = `bot.switch${n}` as ShortcutActionId
  return {
    id,
    category: 'bots',
    labelKey: 'shortcuts.action.botSwitchN',
    labelParams: { n: String(n) },
    defaultCombo: `Mod+${n}`,
  }
}

export const SHORTCUT_DEFINITIONS: readonly ShortcutDefinition[] = [
  { id: 'chat.newSession', category: 'chat', labelKey: 'shortcuts.action.newSession', defaultCombo: 'Mod+N' },
  { id: 'chat.mainChat', category: 'chat', labelKey: 'shortcuts.action.mainChat', defaultCombo: 'Mod+Shift+H' },
  { id: 'chat.prevSession', category: 'chat', labelKey: 'shortcuts.action.prevSession', defaultCombo: 'Mod+Alt+ArrowUp' },
  { id: 'chat.nextSession', category: 'chat', labelKey: 'shortcuts.action.nextSession', defaultCombo: 'Mod+Alt+ArrowDown' },
  { id: 'chat.focusComposer', category: 'chat', labelKey: 'shortcuts.action.focusComposer', defaultCombo: 'Shift+Escape' },
  {
    id: 'chat.stopGeneration',
    category: 'chat',
    labelKey: 'shortcuts.action.stopGeneration',
    defaultCombo: 'Mod+.',
    allowInArtifactEditor: true,
  },
  { id: 'chat.openModelPicker', category: 'chat', labelKey: 'shortcuts.action.openModelPicker', defaultCombo: 'Mod+Shift+M' },
  {
    id: 'chat.cycleThinkingLevel',
    category: 'chat',
    labelKey: 'shortcuts.action.cycleThinkingLevel',
    defaultCombo: 'Mod+Shift+T',
  },
  {
    id: 'chat.togglePermissionMode',
    category: 'chat',
    labelKey: 'shortcuts.action.togglePermissionMode',
    defaultCombo: 'Mod+Shift+P',
  },
  { id: 'chat.copyLastReply', category: 'chat', labelKey: 'shortcuts.action.copyLastReply', defaultCombo: 'Mod+Shift+C' },
  { id: 'chat.renameSession', category: 'chat', labelKey: 'shortcuts.action.renameSession', defaultCombo: 'F2' },
  {
    id: 'chat.deleteSession',
    category: 'chat',
    labelKey: 'shortcuts.action.deleteSession',
    defaultCombo: 'Mod+Shift+Backspace',
  },
  { id: 'nav.search', category: 'navigation', labelKey: 'shortcuts.action.search', defaultCombo: 'Mod+K' },
  {
    id: 'nav.settings',
    category: 'navigation',
    labelKey: 'shortcuts.action.settings',
    defaultCombo: 'Mod+,',
    allowInArtifactEditor: true,
  },
  {
    id: 'nav.shortcuts',
    category: 'navigation',
    labelKey: 'shortcuts.action.shortcuts',
    defaultCombo: 'Mod+/',
    allowInArtifactEditor: true,
  },
  { id: 'nav.toggleSidebar', category: 'navigation', labelKey: 'shortcuts.action.toggleSidebar', defaultCombo: 'Mod+B' },
  {
    id: 'nav.toggleOutput',
    category: 'navigation',
    labelKey: 'shortcuts.action.toggleOutput',
    defaultCombo: 'Mod+J',
    allowInArtifactEditor: true,
  },
  {
    id: 'nav.expandOutput',
    category: 'navigation',
    labelKey: 'shortcuts.action.expandOutput',
    defaultCombo: 'Mod+Shift+F',
    allowInArtifactEditor: true,
  },
  {
    id: 'nav.newBrowserTab',
    category: 'navigation',
    labelKey: 'shortcuts.action.newBrowserTab',
    defaultCombo: 'Mod+Shift+B',
  },
  {
    id: 'nav.openComputerTab',
    category: 'navigation',
    labelKey: 'shortcuts.action.openComputerTab',
    defaultCombo: 'Mod+Shift+D',
  },
  {
    id: 'nav.toggleTheme',
    category: 'navigation',
    labelKey: 'shortcuts.action.toggleTheme',
    defaultCombo: 'Mod+Shift+L',
    allowInArtifactEditor: true,
  },
  { id: 'nav.botConfig', category: 'navigation', labelKey: 'shortcuts.action.botConfig', defaultCombo: 'Mod+Shift+,' },
  { id: 'nav.activity', category: 'navigation', labelKey: 'shortcuts.action.activity', defaultCombo: '' },
  { id: 'nav.library', category: 'navigation', labelKey: 'shortcuts.action.library', defaultCombo: '' },
  { id: 'nav.marketplace', category: 'navigation', labelKey: 'shortcuts.action.marketplace', defaultCombo: '' },
  { id: 'nav.market', category: 'navigation', labelKey: 'shortcuts.action.market', defaultCombo: '' },
  { id: 'nav.newBot', category: 'navigation', labelKey: 'shortcuts.action.newBot', defaultCombo: '' },
  { id: 'bot.prev', category: 'bots', labelKey: 'shortcuts.action.prevBot', defaultCombo: 'Mod+Shift+[' },
  { id: 'bot.next', category: 'bots', labelKey: 'shortcuts.action.nextBot', defaultCombo: 'Mod+Shift+]' },
  botSwitchDefinition(1),
  botSwitchDefinition(2),
  botSwitchDefinition(3),
  botSwitchDefinition(4),
  botSwitchDefinition(5),
  botSwitchDefinition(6),
  botSwitchDefinition(7),
  botSwitchDefinition(8),
  botSwitchDefinition(9),
]

export const SHORTCUT_DEFINITION_MAP: Readonly<Record<ShortcutActionId, ShortcutDefinition>> = Object.freeze(
  Object.fromEntries(SHORTCUT_DEFINITIONS.map((def) => [def.id, def])) as Record<
    ShortcutActionId,
    ShortcutDefinition
  >,
)

const MODIFIER_ORDER = ['Mod', 'Ctrl', 'Meta', 'Alt', 'Shift'] as const

const MODIFIER_ALIASES: Readonly<Record<string, (typeof MODIFIER_ORDER)[number]>> = {
  mod: 'Mod',
  cmd: 'Mod',
  command: 'Mod',
  commandorcontrol: 'Mod',
  ctrl: 'Ctrl',
  control: 'Ctrl',
  meta: 'Meta',
  super: 'Meta',
  alt: 'Alt',
  option: 'Alt',
  opt: 'Alt',
  shift: 'Shift',
}

const PUNCTUATION_KEYS = new Set([',', '.', '/', '\\', '[', ']', '-', '=', ';', "'", '`'])

const NAMED_KEY_MAP: Readonly<Record<string, string>> = {
  space: 'Space',
  escape: 'Escape',
  enter: 'Enter',
  tab: 'Tab',
  backspace: 'Backspace',
  delete: 'Delete',
  arrowup: 'ArrowUp',
  arrowdown: 'ArrowDown',
  arrowleft: 'ArrowLeft',
  arrowright: 'ArrowRight',
  home: 'Home',
  end: 'End',
  pageup: 'PageUp',
  pagedown: 'PageDown',
  f1: 'F1',
  f2: 'F2',
  f3: 'F3',
  f4: 'F4',
  f5: 'F5',
  f6: 'F6',
  f7: 'F7',
  f8: 'F8',
  f9: 'F9',
  f10: 'F10',
  f11: 'F11',
  f12: 'F12',
}

const CODE_KEY_MAP: Readonly<Record<string, string>> = {
  Comma: ',',
  Period: '.',
  Slash: '/',
  Backslash: '\\',
  BracketLeft: '[',
  BracketRight: ']',
  Minus: '-',
  Equal: '=',
  Semicolon: ';',
  Quote: "'",
  Backquote: '`',
  Space: 'Space',
  Escape: 'Escape',
  Enter: 'Enter',
  NumpadEnter: 'Enter',
  Tab: 'Tab',
  Backspace: 'Backspace',
  Delete: 'Delete',
  ArrowUp: 'ArrowUp',
  ArrowDown: 'ArrowDown',
  ArrowLeft: 'ArrowLeft',
  ArrowRight: 'ArrowRight',
  Home: 'Home',
  End: 'End',
  PageUp: 'PageUp',
  PageDown: 'PageDown',
  F1: 'F1',
  F2: 'F2',
  F3: 'F3',
  F4: 'F4',
  F5: 'F5',
  F6: 'F6',
  F7: 'F7',
  F8: 'F8',
  F9: 'F9',
  F10: 'F10',
  F11: 'F11',
  F12: 'F12',
}

const IGNORED_EVENT_KEYS = new Set([
  'Control',
  'Shift',
  'Alt',
  'Meta',
  'OS',
  'AltGraph',
  'CapsLock',
  'NumLock',
  'ScrollLock',
  'Fn',
  'Dead',
  'Process',
  'Unidentified',
])

function normalizeKeyToken(token: string): string | null {
  if (token.length === 1) {
    if (/[a-zA-Z]/.test(token)) return token.toUpperCase()
    if (/[0-9]/.test(token)) return token
    if (PUNCTUATION_KEYS.has(token)) return token
    return null
  }
  return NAMED_KEY_MAP[token.toLowerCase()] ?? null
}

export function normalizeComboString(raw: string): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  const parts = trimmed.split('+')
  const modifiers = new Set<(typeof MODIFIER_ORDER)[number]>()
  let key: string | null = null
  for (const part of parts) {
    const token = part.trim()
    if (!token) return null
    const modifier = MODIFIER_ALIASES[token.toLowerCase()]
    if (modifier) {
      modifiers.add(modifier)
      continue
    }
    if (key !== null) return null
    const normalizedKey = normalizeKeyToken(token)
    if (!normalizedKey) return null
    key = normalizedKey
  }
  if (key === null) return null
  const ordered = MODIFIER_ORDER.filter((m) => modifiers.has(m))
  return [...ordered, key].join('+')
}

function keyFromCode(code: string): string | null {
  if (/^Key[A-Z]$/.test(code)) return code.slice(3)
  if (/^Digit[0-9]$/.test(code)) return code.slice(5)
  return CODE_KEY_MAP[code] ?? null
}

function keyFromEventKey(key: string): string | null {
  if (!key || IGNORED_EVENT_KEYS.has(key)) return null
  if (key === ' ') return 'Space'
  if (key.length === 1 && /[a-zA-Z]/.test(key)) return key.toUpperCase()
  if (key.length === 1 && /[0-9]/.test(key)) return key
  if (key.length === 1 && PUNCTUATION_KEYS.has(key)) return key
  return NAMED_KEY_MAP[key.toLowerCase()] ?? null
}

export interface KeyboardEventLike {
  key: string
  code?: string
  ctrlKey?: boolean
  metaKey?: boolean
  altKey?: boolean
  shiftKey?: boolean
  isComposing?: boolean
  keyCode?: number
  defaultPrevented?: boolean
}

export function isMacPlatform(platform?: string | null): boolean {
  return platform === 'darwin'
}

export function comboFromKeyboardEvent(e: KeyboardEventLike, platform?: string | null): string | null {
  if (e.isComposing === true || e.keyCode === 229) return null
  let key: string | null = null
  if (typeof e.code === 'string' && e.code.length > 0) key = keyFromCode(e.code)
  if (!key) key = keyFromEventKey(e.key)
  if (!key) return null
  const modifiers: string[] = []
  if (isMacPlatform(platform)) {
    if (e.metaKey) modifiers.push('Mod')
    if (e.ctrlKey) modifiers.push('Ctrl')
  } else {
    if (e.ctrlKey) modifiers.push('Mod')
    if (e.metaKey) modifiers.push('Meta')
  }
  if (e.altKey) modifiers.push('Alt')
  if (e.shiftKey) modifiers.push('Shift')
  return [...modifiers, key].join('+')
}

const RESERVED_EVERYWHERE = new Set([
  'Mod+C',
  'Mod+V',
  'Mod+X',
  'Mod+A',
  'Mod+Z',
  'Mod+Shift+Z',
  'Mod+Y',
  'Mod+Q',
  'Mod+W',
  'Mod+R',
  'Mod+Shift+R',
  'Mod+0',
  'Mod+=',
  'Mod+-',
  'Mod+Enter',
  'Ctrl+Enter',
  'Meta+Enter',
  'Alt+F4',
  'Escape',
])

export function isReservedShortcutCombo(combo: string, platform?: string | null): boolean {
  const normalized = normalizeComboString(combo)
  if (!normalized) return false
  if (RESERVED_EVERYWHERE.has(normalized)) return true
  if (isMacPlatform(platform) && (normalized === 'Mod+H' || normalized === 'Mod+M')) return true
  return false
}

export type ShortcutValidationResult =
  | { ok: true; combo: string }
  | { ok: false; reason: 'invalid' | 'needsModifier' | 'reserved' }

export function validateShortcutCombo(raw: string, platform?: string | null): ShortcutValidationResult {
  const normalized = normalizeComboString(raw)
  if (!normalized) return { ok: false, reason: 'invalid' }
  if (isReservedShortcutCombo(normalized, platform)) return { ok: false, reason: 'reserved' }
  const parts = normalized.split('+')
  const key = parts[parts.length - 1]
  const modifiers = parts.slice(0, -1)
  const hasPrimaryModifier = modifiers.some((m) => m === 'Mod' || m === 'Ctrl' || m === 'Meta' || m === 'Alt')
  if (!hasPrimaryModifier && !/^F([1-9]|1[0-2])$/.test(key) && normalized !== 'Shift+Escape') {
    return { ok: false, reason: 'needsModifier' }
  }
  return { ok: true, combo: normalized }
}

export function formatShortcutParts(combo: string, platform?: string | null): string[] {
  const normalized = normalizeComboString(combo)
  if (!normalized) return []
  const mac = isMacPlatform(platform)
  return normalized.split('+').map((part) => {
    if (part === 'Mod') return mac ? '⌘' : 'Ctrl'
    if (part === 'Ctrl') return mac ? '⌃' : 'Ctrl'
    if (part === 'Meta') return mac ? '⌘' : 'Super'
    if (part === 'Alt') return mac ? '⌥' : 'Alt'
    if (part === 'Shift') return mac ? '⇧' : 'Shift'
    if (part === 'Escape') return 'Esc'
    if (part === 'Space') return 'Space'
    if (part === 'ArrowUp') return '↑'
    if (part === 'ArrowDown') return '↓'
    if (part === 'ArrowLeft') return '←'
    if (part === 'ArrowRight') return '→'
    if (part === 'Backspace') return mac ? '⌫' : 'Backspace'
    if (part === 'Delete') return mac ? '⌦' : 'Delete'
    if (part === 'Enter') return mac ? '↵' : 'Enter'
    return part
  })
}

export function formatShortcutText(combo: string, platform?: string | null): string {
  const parts = formatShortcutParts(combo, platform)
  if (parts.length === 0) return ''
  if (isMacPlatform(platform)) {
    return parts.every((p) => p.length === 1) ? parts.join('') : parts.join(' ')
  }
  return parts.join('+')
}

function normalizeValidCombo(raw: string): string | null {
  const normalized = normalizeComboString(raw)
  if (!normalized) return null
  const result = validateShortcutCombo(normalized)
  return result.ok ? result.combo : null
}

export function resolveShortcutCombo(id: ShortcutActionId, overrides?: ShortcutOverrides | null): string {
  if (overrides && Object.prototype.hasOwnProperty.call(overrides, id)) {
    const value = overrides[id]
    if (value === '') return ''
    if (typeof value === 'string') {
      const normalized = normalizeValidCombo(value)
      if (normalized) return normalized
    }
    return SHORTCUT_DEFINITION_MAP[id].defaultCombo
  }
  return SHORTCUT_DEFINITION_MAP[id].defaultCombo
}

export function resolveAllShortcuts(overrides?: ShortcutOverrides | null): Record<ShortcutActionId, string> {
  const out = {} as Record<ShortcutActionId, string>
  for (const def of SHORTCUT_DEFINITIONS) out[def.id] = resolveShortcutCombo(def.id, overrides)
  return out
}

export function findShortcutConflict(
  combo: string,
  excludeId: ShortcutActionId,
  overrides?: ShortcutOverrides | null,
): ShortcutActionId | null {
  const target = normalizeComboString(combo)
  if (!target) return null
  for (const def of SHORTCUT_DEFINITIONS) {
    if (def.id === excludeId) continue
    const resolved = resolveShortcutCombo(def.id, overrides)
    if (resolved && resolved === target) return def.id
  }
  return null
}

export function isShortcutCustomized(id: ShortcutActionId, overrides?: ShortcutOverrides | null): boolean {
  return resolveShortcutCombo(id, overrides) !== SHORTCUT_DEFINITION_MAP[id].defaultCombo
}

export function hasAnyCustomShortcut(overrides?: ShortcutOverrides | null): boolean {
  return SHORTCUT_DEFINITIONS.some((def) => isShortcutCustomized(def.id, overrides))
}

export function isShortcutActionId(value: unknown): value is ShortcutActionId {
  return (
    typeof value === 'string' &&
    Object.prototype.hasOwnProperty.call(SHORTCUT_DEFINITION_MAP, value)
  )
}

export function sanitizeShortcutOverrides(raw: unknown, platform?: string | null): ShortcutOverrides {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out: ShortcutOverrides = {}
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!isShortcutActionId(key)) continue
    const def = SHORTCUT_DEFINITION_MAP[key]
    if (value === '') {
      if (def.defaultCombo !== '') out[key] = ''
      continue
    }
    if (typeof value !== 'string') continue
    const result = validateShortcutCombo(value, platform)
    if (!result.ok) continue
    if (result.combo === def.defaultCombo) continue
    out[key] = result.combo
  }
  return out
}

export function sanitizeSendKeyMode(raw: unknown): SendKeyMode {
  return raw === 'mod-enter' ? 'mod-enter' : 'enter'
}

export interface ShortcutTriggerContext {
  defaultPrevented?: boolean
  isComposing?: boolean
  recordingActive?: boolean
  takeoverActive?: boolean
  hasOpenModal?: boolean
  insideEditable?: boolean
  insideOverlayEditable?: boolean
}

export function shouldTriggerShortcut(
  combo: string,
  def: ShortcutDefinition,
  ctx: ShortcutTriggerContext,
): boolean {
  if (
    ctx.defaultPrevented ||
    ctx.isComposing ||
    ctx.recordingActive ||
    ctx.takeoverActive ||
    ctx.hasOpenModal
  ) {
    return false
  }
  if (ctx.insideOverlayEditable && def.allowInArtifactEditor !== true) return false
  if (ctx.insideEditable) {
    if (combo === 'Shift+Escape' || combo.includes('Mod+') || combo.includes('Ctrl+')) return true
    return false
  }
  return true
}

export function matchShortcutAction(
  e: KeyboardEventLike,
  overrides: ShortcutOverrides | null | undefined,
  platform: string | null | undefined,
  ctx: ShortcutTriggerContext,
): ShortcutActionId | null {
  const combo = comboFromKeyboardEvent(e, platform)
  if (!combo) return null
  let matched: ShortcutDefinition | null = null
  for (const def of SHORTCUT_DEFINITIONS) {
    if (resolveShortcutCombo(def.id, overrides) === combo) {
      matched = def
      break
    }
  }
  if (!matched) return null
  const merged: ShortcutTriggerContext = {
    ...ctx,
    defaultPrevented: ctx.defaultPrevented ?? e.defaultPrevented,
    isComposing: ctx.isComposing ?? (e.isComposing === true || e.keyCode === 229),
  }
  if (!shouldTriggerShortcut(combo, matched, merged)) return null
  return matched.id
}
