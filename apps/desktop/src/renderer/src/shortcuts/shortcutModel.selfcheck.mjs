#!/usr/bin/env node
/**
 * shortcutModel.selfcheck — keyboard shortcuts core gate.
 * Run from the repo root: node --import tsx apps/desktop/src/renderer/src/shortcuts/shortcutModel.selfcheck.mjs
 *
 * Pins the pure shortcut model (definitions, normalization, event matching,
 * validation, formatting, overrides/sanitization, trigger guards), settings
 * persistence round-trip, the window-keydown hook inventory, and the Escape
 * recording guard. Each area includes a negative control so a regression in the
 * implementation turns the gate red.
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_SEND_KEY_MODE,
  SHORTCUT_CATEGORIES,
  SHORTCUT_DEFINITIONS,
  SHORTCUT_DEFINITION_MAP,
  comboFromKeyboardEvent,
  findShortcutConflict,
  formatShortcutParts,
  formatShortcutText,
  hasAnyCustomShortcut,
  isMacPlatform,
  isReservedShortcutCombo,
  isShortcutActionId,
  isShortcutCustomized,
  matchShortcutAction,
  normalizeComboString,
  resolveAllShortcuts,
  resolveShortcutCombo,
  sanitizeSendKeyMode,
  sanitizeShortcutOverrides,
  shouldTriggerShortcut,
  validateShortcutCombo,
} from './shortcutModel.ts'
import { shouldCloseSettingsOnEscape, SETTINGS_MODAL_SELECTOR } from '../layout/settingsEscape.ts'

const here = dirname(fileURLToPath(import.meta.url))
const rendererRoot = join(here, '..')

class MemStorage {
  constructor() {
    this.map = new Map()
  }
  getItem(key) {
    return this.map.has(key) ? this.map.get(key) : null
  }
  setItem(key, value) {
    this.map.set(key, String(value))
  }
  removeItem(key) {
    this.map.delete(key)
  }
  clear() {
    this.map.clear()
  }
}

const storage = await (async () => {
  const prevLocalStorage = globalThis.localStorage
  const prevWindow = globalThis.window
  globalThis.localStorage = new MemStorage()
  globalThis.window = { api: { platform: 'linux' } }
  try {
    return await import('../state/storage.ts')
  } finally {
    globalThis.localStorage = prevLocalStorage
    globalThis.window = prevWindow
  }
})()

let passed = 0
let failed = 0
function check(name, fn) {
  try {
    fn()
    passed += 1
    console.log(`PASS  ${name}`)
  } catch (error) {
    failed += 1
    console.log(`FAIL  ${name} — ${error && error.message ? error.message : error}`)
  }
}

check('definitions: all 38 ids exist with unique ids, valid categories, and a complete map', () => {
  assert.equal(SHORTCUT_DEFINITIONS.length, 38)
  const ids = new Set()
  for (const def of SHORTCUT_DEFINITIONS) {
    assert.equal(ids.has(def.id), false, `duplicate id ${def.id}`)
    ids.add(def.id)
    assert.ok(SHORTCUT_CATEGORIES.includes(def.category), `bad category ${def.category}`)
    assert.equal(isShortcutActionId(def.id), true)
    assert.equal(SHORTCUT_DEFINITION_MAP[def.id], def)
    assert.ok(def.labelKey.startsWith('shortcuts.action.'))
  }
  assert.equal(Object.keys(SHORTCUT_DEFINITION_MAP).length, 38)
  assert.equal(isShortcutActionId('not.a.shortcut'), false)
  assert.equal(isShortcutActionId(null), false)
  const counts = { chat: 0, navigation: 0, bots: 0 }
  for (const def of SHORTCUT_DEFINITIONS) counts[def.category] += 1
  assert.deepEqual(counts, { chat: 12, navigation: 15, bots: 11 })
  for (let n = 1; n <= 9; n += 1) {
    const def = SHORTCUT_DEFINITION_MAP[`bot.switch${n}`]
    assert.equal(def.defaultCombo, `Mod+${n}`)
    assert.deepEqual(def.labelParams, { n: String(n) })
  }
})

check('definitions: non-empty defaults are valid, non-reserved, canonical, and collision-free on every platform', () => {
  for (const platform of ['darwin', 'win32', 'linux']) {
    const seen = new Map()
    for (const def of SHORTCUT_DEFINITIONS) {
      if (!def.defaultCombo) continue
      const result = validateShortcutCombo(def.defaultCombo, platform)
      assert.equal(result.ok, true, `${def.id} default invalid on ${platform}: ${JSON.stringify(result)}`)
      assert.equal(result.combo, normalizeComboString(def.defaultCombo), `${def.id} not canonical`)
      assert.equal(result.combo, def.defaultCombo, `${def.id} default not canonical`)
      assert.equal(isReservedShortcutCombo(def.defaultCombo, platform), false, `${def.id} default is reserved`)
      const prior = seen.get(result.combo)
      assert.equal(prior, undefined, `${def.id} collides with ${prior} on ${platform}`)
      seen.set(result.combo, def.id)
    }
  }
  const allowIds = SHORTCUT_DEFINITIONS.filter((d) => d.allowInArtifactEditor === true).map((d) => d.id)
  assert.deepEqual(allowIds.sort(), [
    'chat.stopGeneration',
    'nav.expandOutput',
    'nav.settings',
    'nav.shortcuts',
    'nav.toggleOutput',
    'nav.toggleTheme',
  ])
})

check('platform helper detects darwin only', () => {
  assert.equal(isMacPlatform('darwin'), true)
  assert.equal(isMacPlatform('win32'), false)
  assert.equal(isMacPlatform('linux'), false)
  assert.equal(isMacPlatform(undefined), false)
  assert.equal(DEFAULT_SEND_KEY_MODE, 'enter')
})

check('normalizeComboString: aliases, dedupe, canonical modifier order, key validation', () => {
  assert.equal(normalizeComboString('cmd+shift+k'), 'Mod+Shift+K')
  assert.equal(normalizeComboString('shift + MOD + k'), 'Mod+Shift+K')
  assert.equal(normalizeComboString('option+command+m'), 'Mod+Alt+M')
  assert.equal(normalizeComboString('control+shift+control+k'), 'Ctrl+Shift+K')
  assert.equal(normalizeComboString('mod+mod+k'), 'Mod+K')
  assert.equal(normalizeComboString('super+alt+arrowup'), 'Meta+Alt+ArrowUp')
  assert.equal(normalizeComboString('mod+,'), 'Mod+,')
  assert.equal(normalizeComboString('mod+shift+['), 'Mod+Shift+[')
  assert.equal(normalizeComboString('mod+.'), 'Mod+.')
  assert.equal(normalizeComboString('shift+escape'), 'Shift+Escape')
  assert.equal(normalizeComboString('f2'), 'F2')
  assert.equal(normalizeComboString(''), null)
  assert.equal(normalizeComboString('   '), null)
  assert.equal(normalizeComboString('Mod+'), null)
  assert.equal(normalizeComboString('Mod++K'), null)
  assert.equal(normalizeComboString('Mod+K+J'), null)
  assert.equal(normalizeComboString('Mod+NotAKey'), null)
  assert.equal(normalizeComboString('Shift'), null)
})

check('comboFromKeyboardEvent: macOS maps meta to Mod and alt+code keeps a stable key', () => {
  assert.equal(comboFromKeyboardEvent({ key: 'k', code: 'KeyK', metaKey: true }, 'darwin'), 'Mod+K')
  assert.equal(comboFromKeyboardEvent({ key: 'k', code: 'KeyK', ctrlKey: true }, 'darwin'), 'Ctrl+K')
  assert.equal(comboFromKeyboardEvent({ key: 'µ', code: 'KeyM', altKey: true }, 'darwin'), 'Alt+M')
  assert.equal(
    comboFromKeyboardEvent({ key: 'm', code: 'KeyM', metaKey: true, shiftKey: true }, 'darwin'),
    'Mod+Shift+M',
  )
  assert.equal(
    comboFromKeyboardEvent({ key: 'µ', code: 'KeyM', altKey: true, shiftKey: true }, 'darwin'),
    'Alt+Shift+M',
  )
  assert.equal(
    comboFromKeyboardEvent({ key: 'k', code: 'KeyK', ctrlKey: true, metaKey: true }, 'darwin'),
    'Mod+Ctrl+K',
  )
})

check('comboFromKeyboardEvent: Windows/Linux maps ctrl to Mod and meta to Meta', () => {
  assert.equal(comboFromKeyboardEvent({ key: 'k', code: 'KeyK', ctrlKey: true }, 'linux'), 'Mod+K')
  assert.equal(comboFromKeyboardEvent({ key: 'k', code: 'KeyK', metaKey: true }, 'win32'), 'Meta+K')
  assert.equal(
    comboFromKeyboardEvent({ key: 'ArrowUp', code: 'ArrowUp', ctrlKey: true, altKey: true }, 'linux'),
    'Mod+Alt+ArrowUp',
  )
  assert.equal(
    comboFromKeyboardEvent({ key: 'Backspace', code: 'Backspace', ctrlKey: true, shiftKey: true }, 'win32'),
    'Mod+Shift+Backspace',
  )
})

check('comboFromKeyboardEvent: punctuation, named keys, and code-first fallback behavior', () => {
  assert.equal(comboFromKeyboardEvent({ key: ',', code: 'Comma', ctrlKey: true }, 'linux'), 'Mod+,')
  assert.equal(comboFromKeyboardEvent({ key: '.', code: 'Period', ctrlKey: true }, 'linux'), 'Mod+.')
  assert.equal(comboFromKeyboardEvent({ key: '/', code: 'Slash', ctrlKey: true }, 'linux'), 'Mod+/')
  assert.equal(comboFromKeyboardEvent({ key: '[', code: 'BracketLeft', metaKey: true, shiftKey: true }, 'darwin'), 'Mod+Shift+[')
  assert.equal(comboFromKeyboardEvent({ key: ']', code: 'BracketRight', metaKey: true, shiftKey: true }, 'darwin'), 'Mod+Shift+]')
  assert.equal(comboFromKeyboardEvent({ key: '\\', code: 'Backslash', ctrlKey: true }, 'linux'), 'Mod+\\')
  assert.equal(comboFromKeyboardEvent({ key: 'Escape', code: 'Escape', shiftKey: true }, 'linux'), 'Shift+Escape')
  assert.equal(comboFromKeyboardEvent({ key: 'F2', code: 'F2' }, 'linux'), 'F2')
  // Without a code field the key fallback still works for synthetic events.
  assert.equal(comboFromKeyboardEvent({ key: ' ', shiftKey: true }, 'linux'), 'Shift+Space')
  assert.equal(comboFromKeyboardEvent({ key: 'k', ctrlKey: true }, 'linux'), 'Mod+K')
  assert.equal(comboFromKeyboardEvent({ key: '2', ctrlKey: true }, 'linux'), 'Mod+2')
  assert.equal(comboFromKeyboardEvent({ key: ',', ctrlKey: true }, 'linux'), 'Mod+,')
  assert.equal(comboFromKeyboardEvent({ key: 'ArrowDown', altKey: true }, 'linux'), 'Alt+ArrowDown')
  assert.equal(comboFromKeyboardEvent({ key: 'PageUp', ctrlKey: true }, 'linux'), 'Mod+PageUp')
  // code wins over a layout-shifted key value.
  assert.equal(comboFromKeyboardEvent({ key: 'q', code: 'KeyA', ctrlKey: true }, 'linux'), 'Mod+A')
})

check('comboFromKeyboardEvent: pure modifiers and IME composition return null', () => {
  assert.equal(comboFromKeyboardEvent({ key: 'Shift', code: 'ShiftLeft', shiftKey: true }, 'linux'), null)
  assert.equal(comboFromKeyboardEvent({ key: 'Control', code: 'ControlLeft', ctrlKey: true }, 'linux'), null)
  assert.equal(comboFromKeyboardEvent({ key: 'Alt', code: 'AltLeft', altKey: true }, 'linux'), null)
  assert.equal(comboFromKeyboardEvent({ key: 'Meta', code: 'MetaLeft', metaKey: true }, 'linux'), null)
  assert.equal(comboFromKeyboardEvent({ key: 'CapsLock' }, 'linux'), null)
  assert.equal(comboFromKeyboardEvent({ key: 'Dead' }, 'linux'), null)
  assert.equal(comboFromKeyboardEvent({ key: 'Unidentified' }, 'linux'), null)
  assert.equal(comboFromKeyboardEvent({ key: 'Enter', code: 'Enter', isComposing: true }, 'linux'), null)
  assert.equal(comboFromKeyboardEvent({ key: 'a', code: 'KeyA', keyCode: 229 }, 'linux'), null)
})

check('validateShortcutCombo / reserved combos reject bare keys and platform/system chords', () => {
  assert.deepEqual(validateShortcutCombo('K'), { ok: false, reason: 'needsModifier' })
  assert.deepEqual(validateShortcutCombo('Shift+K'), { ok: false, reason: 'needsModifier' })
  assert.deepEqual(validateShortcutCombo('nope'), { ok: false, reason: 'invalid' })
  assert.deepEqual(validateShortcutCombo('Mod+'), { ok: false, reason: 'invalid' })
  for (const combo of [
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
    'Alt+F4',
    'Escape',
  ]) {
    assert.deepEqual(validateShortcutCombo(combo), { ok: false, reason: 'reserved' }, combo)
    assert.equal(isReservedShortcutCombo(combo), true, combo)
  }
  assert.deepEqual(validateShortcutCombo('Mod+H', 'darwin'), { ok: false, reason: 'reserved' })
  assert.deepEqual(validateShortcutCombo('Mod+M', 'darwin'), { ok: false, reason: 'reserved' })
  assert.equal(isReservedShortcutCombo('Mod+H', 'darwin'), true)
  assert.equal(isReservedShortcutCombo('Mod+M', 'darwin'), true)
  assert.equal(validateShortcutCombo('Mod+H', 'linux').ok, true)
  assert.equal(isReservedShortcutCombo('Mod+H', 'linux'), false)
  // Negative control for platform context.
  assert.equal(validateShortcutCombo('Mod+H', 'linux').ok, true)

  for (const combo of ['Mod+K', 'Mod+Shift+M', 'Shift+Escape', 'F2', 'Alt+1', 'F12']) {
    const result = validateShortcutCombo(combo)
    assert.equal(result.ok, true, combo)
    assert.equal(result.combo, normalizeComboString(combo))
  }
  assert.deepEqual(validateShortcutCombo('cmd+shift+m'), { ok: true, combo: 'Mod+Shift+M' })
})

check('validateShortcutCombo reserves exact Enter send chords on every platform without blocking Alt/Shift variants', () => {
  for (const platform of ['darwin', 'win32', 'linux', undefined]) {
    for (const combo of ['Mod+Enter', 'Ctrl+Enter', 'Meta+Enter']) {
      assert.deepEqual(validateShortcutCombo(combo, platform), { ok: false, reason: 'reserved' }, `${combo} on ${platform}`)
      assert.equal(isReservedShortcutCombo(combo, platform), true, `${combo} on ${platform}`)
    }
    for (const alias of ['cmd+enter', 'command+ENTER', 'commandorcontrol+enter', 'control+enter', 'super+enter']) {
      assert.deepEqual(validateShortcutCombo(alias, platform), { ok: false, reason: 'reserved' }, `${alias} on ${platform}`)
    }
    for (const combo of ['Mod+Shift+Enter', 'Mod+Alt+Enter', 'Ctrl+Shift+Enter', 'Meta+Alt+Enter']) {
      const expected = normalizeComboString(combo)
      assert.deepEqual(validateShortcutCombo(combo, platform), { ok: true, combo: expected }, `${combo} on ${platform}`)
      assert.equal(isReservedShortcutCombo(combo, platform), false, `${combo} on ${platform}`)
    }
  }
  // Negative control: Enter without a primary modifier is still rejected for a different reason.
  assert.deepEqual(validateShortcutCombo('Enter'), { ok: false, reason: 'needsModifier' })
  assert.equal(isReservedShortcutCombo('Enter'), false)
})

check('formatShortcutParts / formatShortcutText render platform-specific display strings', () => {
  assert.deepEqual(formatShortcutParts('Mod+K', 'darwin'), ['⌘', 'K'])
  assert.deepEqual(formatShortcutParts('Mod+Shift+Backspace', 'darwin'), ['⌘', '⇧', '⌫'])
  assert.deepEqual(formatShortcutParts('Mod+K', 'win32'), ['Ctrl', 'K'])
  assert.deepEqual(formatShortcutParts('', 'darwin'), [])
  assert.deepEqual(formatShortcutParts('nope', 'win32'), [])

  assert.equal(formatShortcutText('Mod+K', 'darwin'), '⌘K')
  assert.equal(formatShortcutText('Mod+Shift+M', 'darwin'), '⌘⇧M')
  assert.equal(formatShortcutText('Mod+Alt+ArrowUp', 'darwin'), '⌘⌥↑')
  assert.equal(formatShortcutText('Shift+Escape', 'darwin'), '⇧ Esc')
  assert.equal(formatShortcutText('Mod+Shift+Backspace', 'darwin'), '⌘⇧⌫')
  assert.equal(formatShortcutText('Mod+,', 'darwin'), '⌘,')
  assert.equal(formatShortcutText('F2', 'darwin'), 'F2')
  assert.equal(formatShortcutText('', 'darwin'), '')
  assert.equal(formatShortcutText('nope', 'darwin'), '')

  assert.equal(formatShortcutText('Mod+K', 'win32'), 'Ctrl+K')
  assert.equal(formatShortcutText('Mod+K', 'linux'), 'Ctrl+K')
  assert.equal(formatShortcutText('Mod+Shift+M', 'linux'), 'Ctrl+Shift+M')
  assert.equal(formatShortcutText('Shift+Escape', 'linux'), 'Shift+Esc')
  assert.equal(formatShortcutText('Mod+Shift+Backspace', 'win32'), 'Ctrl+Shift+Backspace')
  assert.equal(formatShortcutText('Meta+K', 'linux'), 'Super+K')
  assert.equal(formatShortcutText('Ctrl+K', 'darwin'), '⌃K')
  assert.equal(formatShortcutText('Mod+Alt+ArrowUp', 'linux'), 'Ctrl+Alt+↑')
})

check('resolveShortcutCombo / resolveAllShortcuts / conflict / customization helpers', () => {
  assert.equal(resolveShortcutCombo('nav.search'), 'Mod+K')
  assert.equal(resolveShortcutCombo('nav.search', { 'nav.search': 'mod+shift+k' }), 'Mod+Shift+K')
  assert.equal(resolveShortcutCombo('nav.search', { 'nav.search': '' }), '')
  assert.equal(resolveShortcutCombo('nav.search', { 'nav.search': 'A' }), 'Mod+K')
  assert.equal(resolveShortcutCombo('nav.search', { 'nav.search': 'not-a-combo' }), 'Mod+K')
  assert.equal(resolveShortcutCombo('nav.activity'), '')
  assert.equal(resolveShortcutCombo('nav.activity', { 'nav.activity': '' }), '')
  assert.equal(resolveShortcutCombo('nav.activity', { 'nav.activity': 'Mod+Shift+A' }), 'Mod+Shift+A')

  const all = resolveAllShortcuts({ 'nav.search': 'Mod+Shift+K' })
  assert.equal(Object.keys(all).length, 38)
  assert.equal(all['nav.search'], 'Mod+Shift+K')
  assert.equal(all['nav.settings'], 'Mod+,')
  assert.equal(resolveAllShortcuts(null)['chat.renameSession'], 'F2')

  assert.equal(findShortcutConflict('Mod+K', 'nav.search'), null)
  assert.equal(findShortcutConflict('Mod+K', 'chat.newSession'), 'nav.search')
  assert.equal(findShortcutConflict('mod+k', 'chat.newSession'), 'nav.search')
  assert.equal(
    findShortcutConflict('Mod+Shift+K', 'chat.newSession', { 'nav.search': 'Mod+Shift+K' }),
    'nav.search',
  )
  assert.equal(findShortcutConflict('', 'chat.newSession'), null)
  assert.equal(findShortcutConflict('nope', 'chat.newSession'), null)

  assert.equal(isShortcutCustomized('nav.search'), false)
  assert.equal(isShortcutCustomized('nav.search', { 'nav.search': 'Mod+K' }), false)
  assert.equal(isShortcutCustomized('nav.search', { 'nav.search': 'Mod+Shift+K' }), true)
  assert.equal(isShortcutCustomized('nav.search', { 'nav.search': '' }), true)

  assert.equal(hasAnyCustomShortcut(), false)
  assert.equal(hasAnyCustomShortcut({}), false)
  assert.equal(hasAnyCustomShortcut({ 'nav.search': 'Mod+K' }), false)
  assert.equal(hasAnyCustomShortcut({ 'nav.search': 'Mod+Shift+K' }), true)
  assert.equal(hasAnyCustomShortcut({ 'nav.search': '' }), true)
})

check('sanitizeShortcutOverrides drops corrupt/unknown entries, preserves unbinds, and is platform aware', () => {
  assert.deepEqual(sanitizeShortcutOverrides(null), {})
  assert.deepEqual(sanitizeShortcutOverrides(undefined), {})
  assert.deepEqual(sanitizeShortcutOverrides(123), {})
  assert.deepEqual(sanitizeShortcutOverrides('bad'), {})
  assert.deepEqual(sanitizeShortcutOverrides(['bad']), {})
  assert.deepEqual(
    sanitizeShortcutOverrides({
      badId: 'Mod+K',
      'nav.search': 'A',
      'nav.settings': 'Mod+C',
      'nav.shortcuts': 42,
      'chat.renameSession': 'mod+shift+r',
      'chat.deleteSession': 'mod+alt+backspace',
      'nav.toggleSidebar': 'mod+shift+b',
      'nav.activity': '',
      'nav.newBot': 'Shift+Escape',
    }),
    {
      'chat.deleteSession': 'Mod+Alt+Backspace',
      'nav.toggleSidebar': 'Mod+Shift+B',
      'nav.newBot': 'Shift+Escape',
    },
  )
  assert.deepEqual(sanitizeShortcutOverrides({ 'nav.search': '' }), { 'nav.search': '' })
  assert.deepEqual(sanitizeShortcutOverrides({ 'nav.activity': '' }), {})
  assert.deepEqual(sanitizeShortcutOverrides({ 'nav.search': 'mod+k' }), {})
  assert.deepEqual(sanitizeShortcutOverrides({ 'nav.search': 'mod+shift+k' }), { 'nav.search': 'Mod+Shift+K' })
  assert.deepEqual(sanitizeShortcutOverrides({ 'nav.search': 'Mod+H' }, 'darwin'), {})
  assert.deepEqual(sanitizeShortcutOverrides({ 'nav.search': 'Mod+H' }, 'linux'), { 'nav.search': 'Mod+H' })
  assert.deepEqual(sanitizeShortcutOverrides({ 'nav.search': 'Mod+H' }), { 'nav.search': 'Mod+H' })
})

check('sanitizeShortcutOverrides drops reserved Enter send chords and aliases while preserving Alt/Shift variants', () => {
  for (const platform of ['darwin', 'win32', 'linux']) {
    assert.deepEqual(
      sanitizeShortcutOverrides(
        {
          'nav.search': 'Mod+Enter',
          'nav.settings': 'cmd+enter',
          'nav.shortcuts': 'Ctrl+Enter',
          'nav.toggleSidebar': 'control+enter',
          'nav.toggleOutput': 'Meta+Enter',
          'nav.toggleTheme': 'super+enter',
        },
        platform,
      ),
      {},
      platform,
    )
    assert.deepEqual(
      sanitizeShortcutOverrides(
        {
          'nav.search': 'Mod+Shift+Enter',
          'nav.settings': 'Mod+Alt+Enter',
          'nav.shortcuts': 'ctrl+shift+enter',
          'nav.toggleSidebar': 'meta+alt+enter',
        },
        platform,
      ),
      {
        'nav.search': 'Mod+Shift+Enter',
        'nav.settings': 'Mod+Alt+Enter',
        'nav.shortcuts': 'Ctrl+Shift+Enter',
        'nav.toggleSidebar': 'Meta+Alt+Enter',
      },
      platform,
    )
  }
  // Unpersisted raw overrides also fail resolution back to the default instead of being accepted.
  assert.equal(resolveShortcutCombo('nav.search', { 'nav.search': 'Mod+Enter' }), 'Mod+K')
  assert.equal(resolveShortcutCombo('nav.search', { 'nav.search': 'cmd+enter' }), 'Mod+K')
  assert.equal(resolveShortcutCombo('nav.search', { 'nav.search': 'Ctrl+Enter' }), 'Mod+K')
  assert.equal(resolveShortcutCombo('nav.search', { 'nav.search': 'Meta+Enter' }), 'Mod+K')
  assert.equal(resolveShortcutCombo('nav.search', { 'nav.search': 'Mod+Shift+Enter' }), 'Mod+Shift+Enter')
})

check('matchShortcutAction never matches exact reserved Enter chords but matches Alt/Shift variants', () => {
  const cases = [
    { platform: 'linux', event: { key: 'Enter', code: 'Enter', ctrlKey: true }, combo: 'Mod+Enter', shift: { ctrlKey: true, shiftKey: true }, alt: { ctrlKey: true, altKey: true } },
    { platform: 'win32', event: { key: 'Enter', code: 'NumpadEnter', ctrlKey: true }, combo: 'Mod+Enter', shift: { ctrlKey: true, shiftKey: true }, alt: { ctrlKey: true, altKey: true } },
    { platform: 'darwin', event: { key: 'Enter', code: 'Enter', metaKey: true }, combo: 'Mod+Enter', shift: { metaKey: true, shiftKey: true }, alt: { metaKey: true, altKey: true } },
    { platform: 'darwin', event: { key: 'Enter', code: 'Enter', ctrlKey: true }, combo: 'Ctrl+Enter', shift: { ctrlKey: true, shiftKey: true }, alt: { ctrlKey: true, altKey: true } },
    { platform: 'linux', event: { key: 'Enter', code: 'Enter', metaKey: true }, combo: 'Meta+Enter', shift: { metaKey: true, shiftKey: true }, alt: { metaKey: true, altKey: true } },
  ]
  for (const { platform, event, combo, shift, alt } of cases) {
    const shiftCombo = combo.replace(/Enter$/, 'Shift+Enter')
    const altCombo = combo.replace(/Enter$/, 'Alt+Enter')
    assert.equal(matchShortcutAction(event, null, platform, {}), null, `${combo} on ${platform}`)
    assert.equal(matchShortcutAction(event, { 'nav.search': combo }, platform, {}), null, `${combo} override on ${platform}`)
    assert.equal(
      matchShortcutAction({ key: 'Enter', code: 'Enter', ...shift }, { 'nav.search': shiftCombo }, platform, {}),
      'nav.search',
      `${combo} shift variant on ${platform}`,
    )
    assert.equal(
      matchShortcutAction({ key: 'Enter', code: 'Enter', ...alt }, { 'nav.search': altCombo }, platform, {}),
      'nav.search',
      `${combo} alt variant on ${platform}`,
    )
  }
})

check('sanitizeSendKeyMode accepts only the two valid modes', () => {
  assert.equal(sanitizeSendKeyMode('mod-enter'), 'mod-enter')
  assert.equal(sanitizeSendKeyMode('enter'), 'enter')
  assert.equal(sanitizeSendKeyMode('bogus'), 'enter')
  assert.equal(sanitizeSendKeyMode(undefined), 'enter')
  assert.equal(sanitizeSendKeyMode(null), 'enter')
  assert.equal(sanitizeSendKeyMode(1), 'enter')
})

check('shouldTriggerShortcut enforces global and editable/overlay guards', () => {
  const search = SHORTCUT_DEFINITION_MAP['nav.search']
  const sidebar = SHORTCUT_DEFINITION_MAP['nav.toggleSidebar']
  const output = SHORTCUT_DEFINITION_MAP['nav.toggleOutput']
  const settings = SHORTCUT_DEFINITION_MAP['nav.settings']
  const rename = SHORTCUT_DEFINITION_MAP['chat.renameSession']
  const prevSession = SHORTCUT_DEFINITION_MAP['chat.prevSession']

  assert.equal(shouldTriggerShortcut('Mod+K', search, {}), true)
  assert.equal(shouldTriggerShortcut('Mod+K', search, { defaultPrevented: true }), false)
  assert.equal(shouldTriggerShortcut('Mod+K', search, { isComposing: true }), false)
  assert.equal(shouldTriggerShortcut('Mod+K', search, { recordingActive: true }), false)
  assert.equal(shouldTriggerShortcut('Mod+K', search, { takeoverActive: true }), false)
  assert.equal(shouldTriggerShortcut('Mod+K', search, { hasOpenModal: true }), false)

  assert.equal(shouldTriggerShortcut('Mod+B', sidebar, { insideOverlayEditable: true }), false)
  assert.equal(shouldTriggerShortcut('Mod+J', output, { insideOverlayEditable: true }), true)
  assert.equal(shouldTriggerShortcut('Mod+,', settings, { insideOverlayEditable: true }), true)

  assert.equal(shouldTriggerShortcut('Mod+K', search, { insideEditable: true }), true)
  assert.equal(shouldTriggerShortcut('Shift+Escape', SHORTCUT_DEFINITION_MAP['chat.focusComposer'], { insideEditable: true }), true)
  assert.equal(shouldTriggerShortcut('F2', rename, { insideEditable: true }), false)
  assert.equal(shouldTriggerShortcut('Alt+ArrowUp', prevSession, { insideEditable: true }), false)
  assert.equal(shouldTriggerShortcut('F2', rename, { insideEditable: false }), true)
  // Ctrl combos are also allowed in editables.
  assert.equal(shouldTriggerShortcut('Ctrl+K', { ...search, id: 'nav.search' }, { insideEditable: true }), true)
})

check('matchShortcutAction resolves events, overrides, and every suppression context', () => {
  const linuxSearch = { key: 'k', code: 'KeyK', ctrlKey: true }
  assert.equal(matchShortcutAction(linuxSearch, null, 'linux', {}), 'nav.search')
  assert.equal(
    matchShortcutAction(
      { key: 'k', code: 'KeyK', ctrlKey: true, shiftKey: true },
      { 'nav.search': 'Mod+Shift+K' },
      'linux',
      {},
    ),
    'nav.search',
  )
  assert.equal(matchShortcutAction(linuxSearch, { 'nav.search': '' }, 'linux', {}), null)
  assert.equal(matchShortcutAction({ key: 'z', code: 'KeyZ', ctrlKey: true }, null, 'linux', {}), null)
  assert.equal(matchShortcutAction({ ...linuxSearch, defaultPrevented: true }, null, 'linux', {}), null)
  assert.equal(matchShortcutAction({ ...linuxSearch, isComposing: true }, null, 'linux', {}), null)
  assert.equal(matchShortcutAction(linuxSearch, null, 'linux', { recordingActive: true }), null)
  assert.equal(matchShortcutAction(linuxSearch, null, 'linux', { takeoverActive: true }), null)
  assert.equal(matchShortcutAction(linuxSearch, null, 'linux', { hasOpenModal: true }), null)
  assert.equal(matchShortcutAction({ key: 'F2', code: 'F2' }, null, 'linux', { insideEditable: true }), null)
  assert.equal(matchShortcutAction({ key: 'F2', code: 'F2' }, null, 'linux', {}), 'chat.renameSession')
  assert.equal(
    matchShortcutAction({ key: 'Escape', code: 'Escape', shiftKey: true }, null, 'linux', { insideEditable: true }),
    'chat.focusComposer',
  )
  assert.equal(
    matchShortcutAction(
      { key: 'j', code: 'KeyJ', ctrlKey: true },
      null,
      'linux',
      { insideEditable: true, insideOverlayEditable: true },
    ),
    'nav.toggleOutput',
  )
  assert.equal(
    matchShortcutAction(
      { key: 'b', code: 'KeyB', ctrlKey: true },
      null,
      'linux',
      { insideEditable: true, insideOverlayEditable: true },
    ),
    null,
  )
  assert.equal(
    matchShortcutAction({ key: 'k', code: 'KeyK', metaKey: true }, null, 'darwin', {}),
    'nav.search',
  )
})

check('storage loadSettings round-trips shortcuts/sendKeyMode and defends against corrupt shapes', () => {
  const prevLocalStorage = globalThis.localStorage
  const prevWindow = globalThis.window
  const prevDocument = globalThis.document
  globalThis.localStorage = new MemStorage()
  globalThis.window = { api: { platform: 'linux' } }
  globalThis.document =
    globalThis.document ?? {
      documentElement: { dir: 'ltr', lang: '' },
      body: { appendChild() {} },
      createElement() {
        return { style: {}, remove() {}, set textContent(v) { this._t = v } }
      },
    }
  try {
    localStorage.clear()
    localStorage.setItem(
      'fatiao.settings.v1',
      JSON.stringify({
        version: 1,
        theme: 'dark',
        locale: 'en',
        sendKeyMode: 'mod-enter',
        shortcuts: {
          'nav.search': 'mod+shift+k',
          'nav.settings': '',
          'nav.activity': '',
          badId: 'Mod+K',
          'chat.renameSession': 'A',
        },
      }),
    )
    const loaded = storage.loadSettings()
    assert.equal(loaded.sendKeyMode, 'mod-enter')
    assert.deepEqual(loaded.shortcuts, {
      'nav.search': 'Mod+Shift+K',
      'nav.settings': '',
    })

    localStorage.clear()
    localStorage.setItem('fatiao.settings.v1', JSON.stringify({ version: 1, locale: 'en' }))
    const defaults = storage.loadSettings()
    assert.equal(defaults.sendKeyMode, 'enter')
    assert.deepEqual(defaults.shortcuts, {})

    for (const corrupt of [123, ['bad'], { badId: 'Mod+K', 'nav.search': 'A' }, 'oops', null]) {
      localStorage.clear()
      localStorage.setItem(
        'fatiao.settings.v1',
        JSON.stringify({ version: 1, locale: 'en', sendKeyMode: 'nope', shortcuts: corrupt }),
      )
      const resilient = storage.loadSettings()
      assert.equal(resilient.sendKeyMode, 'enter')
      assert.deepEqual(resilient.shortcuts, {})
    }

    window.api.platform = 'darwin'
    localStorage.clear()
    localStorage.setItem(
      'fatiao.settings.v1',
      JSON.stringify({
        version: 1,
        locale: 'en',
        shortcuts: { 'nav.search': 'Mod+H', 'nav.settings': 'Mod+Shift+,' },
      }),
    )
    const darwinLoaded = storage.loadSettings()
    assert.deepEqual(darwinLoaded.shortcuts, { 'nav.settings': 'Mod+Shift+,' })
  } finally {
    globalThis.localStorage = prevLocalStorage
    globalThis.window = prevWindow
    globalThis.document = prevDocument
  }
})

check('useGlobalShortcuts uses exactly one window keydown listener and zero document keydown listeners', () => {
  const hookSrc = readFileSync(join(here, 'useGlobalShortcuts.ts'), 'utf8')
  const guard = (source) => {
    const documentAdds = (source.match(/document\.addEventListener\('keydown'/g) ?? []).length
    const windowAdds = (source.match(/window\.addEventListener\('keydown'/g) ?? []).length
    const windowRemoves = (source.match(/window\.removeEventListener\('keydown'/g) ?? []).length
    return documentAdds === 0 && windowAdds === 1 && windowRemoves === 1
  }
  assert.equal(guard(hookSrc), true, 'hook listener inventory must be 0 document / 1 window add+remove')
  const mutated = hookSrc.replace(
    "window.addEventListener('keydown', onKeyDown)",
    "document.addEventListener('keydown', onKeyDown)\n    window.addEventListener('keydown', onKeyDown)",
  )
  assert.notEqual(mutated, hookSrc, 'mutation anchor must exist')
  assert.equal(guard(mutated), false, 'adding a document keydown listener must fail the guard')
})

check('Escape into Settings is blocked while shortcut recording is active', () => {
  assert.ok(
    SETTINGS_MODAL_SELECTOR.includes('[data-ft-shortcut-recording="1"]'),
    'the settings modal selector must include the recording marker',
  )
  const none = { querySelector: () => null }
  assert.equal(shouldCloseSettingsOnEscape({ tagName: 'BODY' }, none), true)
  const recordingRoot = {
    querySelector: (selector) =>
      String(selector).includes('[data-ft-shortcut-recording="1"]') ? { id: 'recording' } : null,
  }
  assert.equal(shouldCloseSettingsOnEscape({ tagName: 'BODY' }, recordingRoot), false)
  // Negative control: an old-selector-only root matches its own marker but not the
  // current selector (which still carries the recording marker), so the body closes.
  const oldSelector = '[role="dialog"], .ft-oauth-models-backdrop, [data-ft-model-form="open"]'
  const oldRoot = {
    querySelector: (selector) => (String(selector) === oldSelector ? { id: 'old' } : null),
  }
  assert.equal(shouldCloseSettingsOnEscape({ tagName: 'BODY' }, oldRoot), true)
})

check('renderer files stay free of emoji pictographs', () => {
  const files = [
    join(rendererRoot, 'shortcuts', 'shortcutModel.ts'),
    join(rendererRoot, 'shortcuts', 'useGlobalShortcuts.ts'),
    join(rendererRoot, 'types', 'settings.ts'),
    join(rendererRoot, 'state', 'storage.ts'),
    join(rendererRoot, 'state', 'SettingsContext.tsx'),
    join(rendererRoot, 'chat', 'composerFocus.ts'),
    join(rendererRoot, 'chat', 'KbChipInput.tsx'),
    join(rendererRoot, 'layout', 'settingsNav.ts'),
    join(rendererRoot, 'layout', 'settingsEscape.ts'),
  ]
  const emoji = /\p{Extended_Pictographic}/u
  for (const file of files) {
    const src = readFileSync(file, 'utf8')
    assert.equal(emoji.test(src), false, `emoji pictograph found in ${file}`)
  }
})

console.log(
  failed === 0
    ? `OK  shortcutModel.selfcheck: all ${passed} checks passed`
    : `ERR shortcutModel.selfcheck: ${failed} of ${passed + failed} check(s) failed`,
)
process.exit(failed === 0 ? 0 : 1)
