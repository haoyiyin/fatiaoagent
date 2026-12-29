#!/usr/bin/env node
/**
 * shortcutWiring.selfcheck — global shortcut wiring gate.
 *
 * Why: the 38 keyboard shortcuts in `shortcutModel.ts` are only useful if the shell
 * actually registers a handler for every one, the composer consumes `sendKeyMode`,
 * and the cross-component events are both dispatched and subscribed. This gate pins
 * that wiring and the AntD hidden-modal detection so a refactor cannot silently
 * drop an action, reintroduce a global keydown listener, or turn a closed AntD
 * modal into a global shortcut blocker.
 *
 * Run (repo root): node --import tsx apps/desktop/src/renderer/src/shortcuts/shortcutWiring.selfcheck.mjs
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { hasOpenBlockingModal } from './useGlobalShortcuts.ts'
import { SHORTCUT_DEFINITIONS } from './shortcutModel.ts'
import {
  __resetComposerGestureForTest,
  FOCUS_COMPOSER_EVENT,
  noteComposerPointerDown,
  requestComposerFocus,
  requestComposerFocusFromShortcut,
} from '../chat/composerFocus.ts'

const here = dirname(fileURLToPath(import.meta.url))
const rendererRoot = resolve(here, '..')
const read = (rel) => readFileSync(resolve(rendererRoot, rel), 'utf8')

const appShell = read('layout/AppShell.tsx')
const chatComposer = read('chat/ChatComposer.tsx')
const newTaskPage = read('chat/NewTaskPage.tsx')
const modelPicker = read('chat/ModelPicker.tsx')
const searchPanel = read('search/SearchPanel.tsx')
const leftSidebar = read('layout/LeftSidebar.tsx')
const hookSource = read('shortcuts/useGlobalShortcuts.ts')

let passed = 0
let failed = 0
function check(name, fn) {
  try {
    fn()
    passed += 1
    console.log(`PASS ${name}`)
  } catch (error) {
    failed += 1
    console.log(`FAIL ${name}: ${error && error.message ? error.message : error}`)
  }
}

function makeEmptyDoc() {
  return {
    querySelector: () => null,
    querySelectorAll: () => [],
  }
}

// ── 1. hasOpenBlockingModal unit tests ───────────────────────────────────────
check('hasOpenBlockingModal returns false on an empty document', () => {
  assert.equal(hasOpenBlockingModal(makeEmptyDoc()), false)
})

check('hasOpenBlockingModal ignores an AntD dialog under a display:none wrap', () => {
  const hiddenWrap = { style: { display: 'none' } }
  const dialog = {
    style: {},
    closest: (sel) => (sel === '.ant-modal-wrap' ? hiddenWrap : null),
  }
  const doc = {
    querySelector: () => null,
    querySelectorAll: (sel) => (sel === '[role="dialog"]' ? [dialog] : []),
  }
  assert.equal(hasOpenBlockingModal(doc), false)
})

check('hasOpenBlockingModal returns true for a visible dialog', () => {
  const dialog = {
    style: {},
    closest: (sel) => (sel === '.ant-modal-wrap' ? { style: { display: '' } } : null),
  }
  const doc = {
    querySelector: () => null,
    querySelectorAll: (sel) => (sel === '[role="dialog"]' ? [dialog] : []),
  }
  assert.equal(hasOpenBlockingModal(doc), true)
})

check('hasOpenBlockingModal returns true when the OAuth models backdrop is present', () => {
  const doc = {
    querySelector: (sel) => (sel === '.ft-oauth-models-backdrop' ? { id: 'backdrop' } : null),
    querySelectorAll: () => [],
  }
  assert.equal(hasOpenBlockingModal(doc), true)
})

check('hasOpenBlockingModal returns true when an .ant-modal-wrap is visible (display empty string)', () => {
  const doc = {
    querySelector: () => null,
    querySelectorAll: (sel) =>
      sel === '.ant-modal-wrap' ? [{ style: { display: '' } }] : [],
  }
  assert.equal(hasOpenBlockingModal(doc), true)
})

check('hasOpenBlockingModal returns false when every .ant-modal-wrap is display:none', () => {
  const doc = {
    querySelector: () => null,
    querySelectorAll: (sel) =>
      sel === '.ant-modal-wrap' ? [{ style: { display: 'none' } }] : [],
  }
  assert.equal(hasOpenBlockingModal(doc), false)
})

// ── 2. AppShell wiring assertions + negative controls ────────────────────────
function appShellWiringProblems(src) {
  const problems = []
  if (!/from '\.\.\/shortcuts\/useGlobalShortcuts'/.test(src)) {
    problems.push('missing useGlobalShortcuts import')
  }
  if (!/useGlobalShortcuts\(\{/.test(src)) {
    problems.push('useGlobalShortcuts not invoked')
  }
  if (/window\.addEventListener\('keydown'/.test(src)) {
    problems.push('AppShell must not add a window keydown listener')
  }
  if (/Modal\.confirm\s*\(/.test(src)) {
    problems.push('static Modal.confirm is forbidden')
  }
  if (!src.includes('OPEN_SETTINGS_SHORTCUTS_EVENT')) {
    problems.push('missing OPEN_SETTINGS_SHORTCUTS_EVENT listener')
  }
  if (!/onOpenSettingsShortcuts[\s\S]{0,160}enterSettings\('shortcuts'\)/.test(src)) {
    problems.push('shortcuts event must route through enterSettings')
  }
  const handlersStart = src.indexOf('const shortcutHandlers')
  const handlersEnd = src.indexOf('useGlobalShortcuts({')
  if (handlersStart < 0 || handlersEnd < 0 || handlersEnd <= handlersStart) {
    problems.push('shortcutHandlers block missing')
  } else {
    const block = src.slice(handlersStart, handlersEnd)
    for (const def of SHORTCUT_DEFINITIONS) {
      if (/^bot\.switch[1-9]$/.test(def.id)) continue
      if (!block.includes(`'${def.id}'`)) problems.push(`missing handler for ${def.id}`)
    }
    const loopSwitch =
      /bot\.switch\$\{n\}/.test(block) && /for \(let n = 1; n <= 9/.test(block)
    for (let n = 1; n <= 9; n += 1) {
      const id = `bot.switch${n}`
      if (!block.includes(`'${id}'`) && !loopSwitch) problems.push(`missing handler for ${id}`)
    }
  }
  const modalStart = src.indexOf('<Modal')
  const modalEnd = src.indexOf('</Modal>', modalStart)
  if (modalStart < 0 || modalEnd < 0) {
    problems.push('controlled delete-session Modal missing')
  } else {
    const modal = src.slice(modalStart, modalEnd)
    if (!/destroyOnHidden/.test(modal)) problems.push('delete-session Modal missing destroyOnHidden')
    if (!/deleteSessionTarget/.test(modal)) problems.push('delete-session Modal not bound to deleteSessionTarget')
  }
  return problems
}

check('AppShell wires useGlobalShortcuts with all 38 action handlers', () => {
  const problems = appShellWiringProblems(appShell)
  assert.deepEqual(problems, [])
})

check('AppShell listens for OPEN_SETTINGS_SHORTCUTS_EVENT and routes to the shortcuts tab', () => {
  assert.match(
    appShell,
    /const onOpenSettingsShortcuts = \(\) => enterSettings\('shortcuts'\)/,
  )
  assert.match(appShell, /window\.addEventListener\(OPEN_SETTINGS_SHORTCUTS_EVENT, onOpenSettingsShortcuts\)/)
  assert.match(appShell, /window\.removeEventListener\(OPEN_SETTINGS_SHORTCUTS_EVENT, onOpenSettingsShortcuts\)/)
})

check('AppShell has zero window keydown listeners and zero static Modal.confirm(', () => {
  assert.equal(/window\.addEventListener\('keydown'/.test(appShell), false)
  assert.equal(/Modal\.confirm\s*\(/.test(appShell), false)
})

check('AppShell renders a controlled delete-session Modal with destroyOnHidden', () => {
  const modalStart = appShell.indexOf('<Modal')
  assert.ok(modalStart >= 0, 'Modal not found')
  const modal = appShell.slice(modalStart, appShell.indexOf('</Modal>', modalStart))
  assert.match(modal, /destroyOnHidden/)
  assert.match(modal, /deleteSessionTarget/)
})

check('NEG AppShell predicate fails when useGlobalShortcuts invocation is removed', () => {
  const mutated = appShell.replace(/useGlobalShortcuts\(\{/g, 'useGlobalShortcutsRemoved({')
  assert.notEqual(mutated, appShell, 'mutation anchor must exist')
  const problems = appShellWiringProblems(mutated)
  assert.ok(problems.length > 0, 'removing useGlobalShortcuts invocation must fail the predicate')
})

check('NEG AppShell predicate fails when static Modal.confirm( is added', () => {
  const mutated = `${appShell}\nModal.confirm({ title: 'x' })\n`
  const problems = appShellWiringProblems(mutated)
  assert.ok(
    problems.some((p) => p.includes('Modal.confirm')),
    'adding Modal.confirm must fail the predicate',
  )
})

// ── 3. Composer sendKeyMode wiring ───────────────────────────────────────────
function refChipHasSendKeyMode(src) {
  const start = src.indexOf('<RefChipInput')
  if (start < 0) return false
  const end = src.indexOf('/>', start)
  if (end < 0) return false
  return src.slice(start, end).includes('sendKeyMode={settings.sendKeyMode}')
}

check('ChatComposer passes sendKeyMode to RefChipInput', () => {
  assert.equal(refChipHasSendKeyMode(chatComposer), true)
})

check('NewTaskPage passes sendKeyMode to RefChipInput', () => {
  assert.equal(refChipHasSendKeyMode(newTaskPage), true)
})

check('NEG sendKeyMode predicate fails when the prop is removed', () => {
  const mutated = chatComposer.replace('sendKeyMode={settings.sendKeyMode}', '')
  assert.notEqual(mutated, chatComposer, 'mutation anchor must exist')
  assert.equal(refChipHasSendKeyMode(mutated), false)
})

// ── 4. Cross-component shortcut event listeners ──────────────────────────────
function eventWiringProblems(src, eventName, label) {
  const problems = []
  if (!/from '\.\.\/shortcuts\/shortcutModel'/.test(src)) {
    problems.push(`${label}: missing shortcutModel import`)
  }
  if (!src.includes(eventName)) problems.push(`${label}: missing ${eventName}`)
  if (!src.includes(`window.addEventListener(${eventName},`)) {
    problems.push(`${label}: missing addEventListener for ${eventName}`)
  }
  if (!src.includes(`window.removeEventListener(${eventName},`)) {
    problems.push(`${label}: missing removeEventListener cleanup for ${eventName}`)
  }
  if (/document\.addEventListener\('keydown'/.test(src)) {
    problems.push(`${label}: must not add document keydown listener`)
  }
  if (/window\.addEventListener\('keydown'/.test(src)) {
    problems.push(`${label}: must not add window keydown listener`)
  }
  return problems
}

check('ModelPicker subscribes to SHORTCUT_OPEN_MODEL_PICKER_EVENT without keydown listeners', () => {
  assert.deepEqual(
    eventWiringProblems(modelPicker, 'SHORTCUT_OPEN_MODEL_PICKER_EVENT', 'ModelPicker'),
    [],
  )
})

check('SearchPanel subscribes to SHORTCUT_FOCUS_SEARCH_EVENT without keydown listeners', () => {
  assert.deepEqual(
    eventWiringProblems(searchPanel, 'SHORTCUT_FOCUS_SEARCH_EVENT', 'SearchPanel'),
    [],
  )
})

check('LeftSidebar subscribes to SHORTCUT_RENAME_SESSION_EVENT without keydown listeners', () => {
  assert.deepEqual(
    eventWiringProblems(leftSidebar, 'SHORTCUT_RENAME_SESSION_EVENT', 'LeftSidebar'),
    [],
  )
})

// ── 5. Zero emoji pictographs in all touched sources ─────────────────────────
check('zero emoji pictographs in the 7 touched shortcut wiring files', () => {
  const emoji = /\p{Extended_Pictographic}/u
  const files = [
    ['shortcuts/useGlobalShortcuts.ts', hookSource],
    ['layout/AppShell.tsx', appShell],
    ['chat/ChatComposer.tsx', chatComposer],
    ['chat/NewTaskPage.tsx', newTaskPage],
    ['chat/ModelPicker.tsx', modelPicker],
    ['search/SearchPanel.tsx', searchPanel],
    ['layout/LeftSidebar.tsx', leftSidebar],
  ]
  for (const [label, src] of files) {
    assert.equal(emoji.test(src), false, `emoji pictograph found in ${label}`)
  }
})

// ── 6. E2E bugfix regressions: Shift+Escape, hero focus, shortcut gesture ─────
check('SearchPanel only swallows plain Escape so Shift+Escape reaches global shortcuts', () => {
  const guard = /e\.key === 'Escape' && !e\.shiftKey && !e\.ctrlKey && !e\.metaKey && !e\.altKey/g
  assert.ok((searchPanel.match(guard) ?? []).length >= 2, 'both Escape handlers must ignore modifier chords')
  const broken = searchPanel.replace(guard, "e.key === 'Escape'")
  assert.ok((broken.match(guard) ?? []).length < 2, 'negative control: removing the modifier guard must be detected')
})

check('NewTaskPage subscribes to FOCUS_COMPOSER_EVENT', () => {
  assert.match(newTaskPage, /from '\.\/composerFocus'/)
  assert.match(newTaskPage, /window\.addEventListener\(FOCUS_COMPOSER_EVENT,/)
  assert.match(newTaskPage, /window\.removeEventListener\(FOCUS_COMPOSER_EVENT,/)
  const broken = newTaskPage.replace(/window\.addEventListener\(FOCUS_COMPOSER_EVENT,[^\n]*\n/, '')
  assert.equal(/window\.addEventListener\(FOCUS_COMPOSER_EVENT,/.test(broken), false)
})

check('AppShell routes shortcut composer focus through requestComposerFocusFromShortcut', () => {
  assert.match(appShell, /requestComposerFocusFromShortcut/)
  const handlersStart = appShell.indexOf('const shortcutHandlers')
  const handlersEnd = appShell.indexOf('useGlobalShortcuts({', handlersStart)
  assert.ok(handlersStart >= 0 && handlersEnd > handlersStart, 'shortcutHandlers block missing')
  const block = appShell.slice(handlersStart, handlersEnd)
  assert.ok(block.includes('requestComposerFocusFromShortcut()'), 'shortcut handlers must use shortcut focus')
  assert.equal(/\brequestComposerFocus\(\)/.test(block), false, 'shortcut handlers must not use deferred focus')
  const stepStart = appShell.indexOf('const stepSession')
  const stepEnd = appShell.indexOf('const shortcutHandlers', stepStart)
  assert.ok(stepStart >= 0 && stepEnd > stepStart, 'stepSession block missing')
  const stepBlock = appShell.slice(stepStart, stepEnd)
  assert.ok(stepBlock.includes('requestComposerFocusFromShortcut()'), 'stepSession must use shortcut focus')
  assert.equal(/\brequestComposerFocus\(\)/.test(stepBlock), false, 'stepSession must not use deferred focus')
})

check('requestComposerFocusFromShortcut dispatches FOCUS_COMPOSER_EVENT after a recent outside pointerdown', () => {
  const dispatched = []
  const prevWindow = globalThis.window
  const prevDocument = globalThis.document
  globalThis.window = {
    dispatchEvent: (event) => {
      dispatched.push(event)
      return true
    },
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
  }
  globalThis.document = {
    addEventListener: () => {},
    removeEventListener: () => {},
  }
  try {
    __resetComposerGestureForTest()
    const outside = { nodeType: 1, parentNode: null, isConnected: true, closest: () => null }
    noteComposerPointerDown(outside, Date.now() - 100)
    requestComposerFocus()
    assert.equal(
      dispatched.filter((event) => event.type === FOCUS_COMPOSER_EVENT).length,
      0,
      'plain requestComposerFocus must defer during the 30..600ms window',
    )
    requestComposerFocusFromShortcut()
    assert.ok(
      dispatched.filter((event) => event.type === FOCUS_COMPOSER_EVENT).length >= 1,
      'shortcut request must dispatch FOCUS_COMPOSER_EVENT immediately',
    )
  } finally {
    __resetComposerGestureForTest()
    globalThis.window = prevWindow
    globalThis.document = prevDocument
  }
})

console.log(`${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
