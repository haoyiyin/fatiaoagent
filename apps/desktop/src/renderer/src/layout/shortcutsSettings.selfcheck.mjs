#!/usr/bin/env node
/**
 * Shortcuts settings UI gate.
 *
 * Run (repo root):
 *   node --import tsx apps/desktop/src/renderer/src/layout/shortcutsSettings.selfcheck.mjs
 *
 * Why this gate exists: the Settings ▸ Shortcuts page is the only place a user can
 * rebind global keyboard shortcuts. A regression here is silent until someone opens
 * Settings: a second global `keydown` owner would fight SettingsPanel's Escape path
 * (overlayEscape.selfcheck pins the renderer-wide owner inventory), a static
 * `Modal.confirm` would paint an unthemed dialog outside ConfigProvider, a raw
 * `1px solid var(--ft-border)` would be dropped by the browser (cssTokens), raw
 * colours/radii would break the flat dark/light parity (multiBotUi), or a missing
 * i18n key would render a literal dotted key. This file pins both the source-level
 * contracts (with negative controls that deliberately break them) and the real
 * rendered behaviour (React + linkedom + antd) for all four sections.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseHTML } from 'linkedom'

const HERE = dirname(fileURLToPath(import.meta.url))
const read = (...parts) => readFileSync(join(HERE, ...parts), 'utf8')

const componentSrc = read('ShortcutsSettingsSection.tsx')
const panelSrc = read('SettingsPanel.tsx')
const appCss = read('..', 'App.css')
const LOCALE_CODES = ['ar', 'es', 'ja', 'ko', 'ru', 'vi', 'zh-hant']
const localeDicts = Object.fromEntries(
  LOCALE_CODES.map((code) => [code, JSON.parse(read('..', 'i18n', 'locales', `${code}.json`))]),
)

let pass = 0
let fail = 0
async function check(name, fn) {
  try {
    await fn()
    pass += 1
    console.log(`ok ${pass} - ${name}`)
  } catch (error) {
    fail += 1
    console.log(`FAIL - ${name}: ${error?.message ?? error}`)
  }
}

// ── static predicates (exported by closure so negative controls drive the same
//    code path as the shipped-source checks) ─────────────────────────────────
function componentHygieneFailures(source) {
  const failures = []
  if (/document\.addEventListener\(\s*['"]keydown['"]/.test(source)) {
    failures.push('ShortcutsSettingsSection registers a document keydown listener')
  }
  if (/window\.addEventListener\(\s*['"]keydown['"]/.test(source)) {
    failures.push('ShortcutsSettingsSection registers a window keydown listener')
  }
  if (/\bModal\.(?:confirm|info|warning|error)\s*\(/.test(source)) {
    failures.push('ShortcutsSettingsSection calls a static Modal method')
  }
  if ((source.match(/\bdestroyOnHidden\b/g) ?? []).length < 2) {
    failures.push('both controlled modals must set destroyOnHidden')
  }
  if ((source.match(/\bcentered\b/g) ?? []).length < 2) {
    failures.push('both controlled modals must set centered')
  }
  if (/\p{Extended_Pictographic}/u.test(source)) {
    failures.push('ShortcutsSettingsSection contains an emoji pictograph')
  }
  if (/[\u3400-\u9fff\uf900-\ufaff]/.test(source)) {
    failures.push('ShortcutsSettingsSection contains a hardcoded CJK literal')
  }
  return failures
}

function extractComponentMessageKeys(source) {
  const keys = new Set()
  for (const match of source.matchAll(/\bt\(\s*locale\s*,\s*'([^']+)'/g)) keys.add(match[1])
  for (const match of source.matchAll(/'((?:settings\.shortcuts|common)\.[A-Za-z0-9_.]+)'/g)) {
    keys.add(match[1])
  }
  return [...keys].sort()
}

function messageKeyFailures(keys, messageKeys, dicts) {
  const failures = []
  for (const key of keys) {
    if (!messageKeys.has(key)) failures.push(`missing from i18n MESSAGE_KEYS: ${key}`)
    for (const code of LOCALE_CODES) {
      const value = dicts[code]?.[key]
      if (typeof value !== 'string' || value.length === 0) {
        failures.push(`missing from locale ${code}: ${key}`)
      }
    }
  }
  return failures
}

function panelIntegrationFailures(source) {
  const failures = []
  if (!/import ShortcutsSettingsSection from '\.\/ShortcutsSettingsSection'/.test(source)) {
    failures.push('SettingsPanel does not import ShortcutsSettingsSection')
  }
  if (!/import \{[^}]*MacCommandOutlined[^}]*\} from '@ant-design\/icons'/.test(source)) {
    failures.push('SettingsPanel does not import MacCommandOutlined from @ant-design/icons')
  }
  if (/\bCloseOutlined\b/.test(source)) failures.push('SettingsPanel must not import CloseOutlined')
  if (/data-ft-settings-close/.test(source)) failures.push('SettingsPanel must not carry a close control')
  if (!/tab === 'shortcuts'/.test(source) || !/<ShortcutsSettingsSection\s*\/>/.test(source)) {
    failures.push('SettingsPanel does not mount ShortcutsSettingsSection on tab shortcuts')
  }
  if (!/settings\.tabShortcuts/.test(source) || !/value:\s*'shortcuts'/.test(source)) {
    failures.push('SettingsPanel Segmented is missing the shortcuts tab option')
  }
  const segStart = source.indexOf('options={[')
  const segEnd = source.indexOf('...tabEntries.map', segStart)
  const seg = segStart >= 0 && segEnd > segStart ? source.slice(segStart, segEnd) : ''
  let previous = -1
  for (const value of ['general', 'model', 'shortcuts', 'about']) {
    const at = seg.indexOf(`value: '${value}'`)
    if (at < 0 || at <= previous) failures.push(`tab order must place ${value} after the previous tab`)
    previous = at
  }
  if (!/MacCommandOutlined/.test(seg)) failures.push('shortcuts tab option does not use MacCommandOutlined')
  if ((source.match(/document\.addEventListener\('keydown'/g) ?? []).length !== 1) {
    failures.push('SettingsPanel must keep exactly one document keydown listener')
  }
  if (!/hasOpenAntdOverlay\(document\)/.test(source)) failures.push('SettingsPanel lost hasOpenAntdOverlay guard')
  if (!/<ApprovalSettingsSection locale=\{locale\} \/>/.test(source)) {
    failures.push('SettingsPanel lost ApprovalSettingsSection')
  }
  if ((source.match(/ft-slot-scroll-x/g) ?? []).length !== 1) {
    failures.push('SettingsPanel must keep exactly one .ft-slot-scroll-x')
  }
  if (!/onClose: \(\) => void/.test(source)) failures.push('SettingsPanel lost onClose prop')
  if (!/onKeyDown=\{handleEscape\}/.test(source)) failures.push('SettingsPanel lost root Escape handler')
  return failures
}

const ALLOWED_SHORTCUT_TOKENS = new Set([
  '--ft-bg-canvas', '--ft-bg-elevated', '--ft-bg-surface', '--ft-bg-hover', '--ft-bg-active',
  '--ft-bg-code', '--ft-bg-muted', '--ft-border', '--ft-border-strong', '--ft-border-color',
  '--ft-border-strong-color', '--ft-divider', '--ft-text', '--ft-text-title',
  '--ft-text-secondary', '--ft-text-meta', '--ft-text-muted', '--ft-accent', '--ft-accent-text',
  '--ft-accent-soft', '--ft-accent-muted', '--ft-primary', '--ft-focus', '--ft-danger',
  '--ft-danger-bg', '--ft-danger-text', '--ft-mono', '--ft-radius-sm', '--ft-radius-md',
  '--ft-radius-lg', '--ft-radius-pill', '--ft-ease',
])

function shortcutCssSection(css) {
  const at = css.indexOf('.ft-shortcuts-section')
  return at >= 0 ? css.slice(at) : ''
}

function shortcutCssFailures(css) {
  const full = css.replace(/\/\*[\s\S]*?\*\//g, '')
  const section = shortcutCssSection(full)
  const failures = []
  if (!section) return ['missing .ft-shortcuts-section CSS block']
  if (/box-shadow\s*:/.test(section)) failures.push('box-shadow declaration found')
  if (/#[0-9a-fA-F]{3,8}\b/.test(section)) failures.push('hex colour literal found')
  if (/rgba\s*\(/.test(section)) failures.push('rgba() literal found')
  for (const match of section.matchAll(/border-radius\s*:\s*([^;]+);/g)) {
    const value = match[1].trim()
    if (!/^(?:var\(--ft-radius-(?:sm|md|lg|pill)\)|0|inherit)$/.test(value)) {
      failures.push(`non-token border-radius: ${value}`)
    }
  }
  for (const match of section.matchAll(/(?<![-\w])(?:color|background)\s*:\s*([^;]+);/g)) {
    const value = match[1].replace(/\s*!important\s*$/i, '').trim()
    if (!/^(?:var\(--ft-[a-z0-9-]+\)|transparent|none|inherit)$/.test(value)) {
      failures.push(`raw colour value: ${match[0].trim()}`)
      continue
    }
    const token = /^var\((--ft-[a-z0-9-]+)\)$/.exec(value)?.[1]
    if (token && !ALLOWED_SHORTCUT_TOKENS.has(token)) {
      failures.push(`token outside the dark/light parity set: ${token}`)
    }
  }
  for (const match of section.matchAll(/\bborder(?:-(?:top|bottom|left|right|inline-start|inline-end))?\s*:\s*([^;]+);/g)) {
    const value = match[1].trim()
    if (!/^(?:var\(--ft-border(?:-strong)?\)|none)$/.test(value)) {
      failures.push(`invalid border shorthand: ${match[0].trim()}`)
    }
  }
  for (const match of section.matchAll(/\bborder-color\s*:\s*([^;]+);/g)) {
    const value = match[1].trim()
    if (!/^(?:var\(--ft-(?:border-color|border-strong-color|primary|focus|danger)\)|transparent)$/.test(value)) {
      failures.push(`invalid border-color token: ${value}`)
    }
  }
  const titleRule = /\.ft-shortcuts-title\s*\{([^}]*)\}/.exec(section)?.[1] ?? ''
  const categoryRule = /\.ft-shortcuts-category\s*\{([^}]*)\}/.exec(section)?.[1] ?? ''
  if (!/color\s*:\s*var\(--ft-text-title\)/.test(titleRule)) {
    failures.push('h2 title must set explicit color: var(--ft-text-title)')
  }
  if (!/color\s*:\s*var\(--ft-text-title\)/.test(categoryRule)) {
    failures.push('h3 category heading must set explicit color: var(--ft-text-title)')
  }
  for (const physical of ['margin-left', 'margin-right', 'padding-left', 'padding-right', 'left:', 'right:']) {
    if (new RegExp(`(?<![\\w-])${physical.replace(':', '\\s*:')}`).test(section)) {
      failures.push(`physical direction property found: ${physical}`)
    }
  }
  return failures
}

/**
 * Keycap direction gate. A keyboard chord is a physical left-to-right sequence:
 * in `dir="rtl"` the flex row of `.ft-shortcut-keys` reverses to `[H] [Shift]
 * [Ctrl]`, which reads as a different shortcut. The key list therefore pins
 * itself to `dir="ltr"` in the component and `direction: ltr` in CSS, and the
 * single-key row aligns to the trailing edge (toward the clear button) instead
 * of floating in the middle of an 88px box.
 */
function keycapDirectionFailures(component, css) {
  const failures = []
  if (!/<span className="ft-shortcut-keys" dir="ltr">/.test(component)) {
    failures.push('ShortcutsSettingsSection must render .ft-shortcut-keybtn keys with dir="ltr"')
  }
  const full = css.replace(/\/\*[\s\S]*?\*\//g, '')
  const section = shortcutCssSection(full)
  const ruleBody = (selector) => {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    return new RegExp(`${escaped}\\s*\\{([^}]*)\\}`).exec(section)?.[1] ?? ''
  }
  if (!/direction\s*:\s*ltr\s*;/.test(ruleBody('.ft-shortcut-keys'))) {
    failures.push('.ft-shortcut-keys must pin direction: ltr')
  }
  if (!/justify-content\s*:\s*flex-end\s*;/.test(ruleBody('.ft-shortcut-keybtn'))) {
    failures.push('.ft-shortcut-keybtn must justify-content: flex-end so short keys hug the clear button')
  }
  return failures
}

// ── static gates ────────────────────────────────────────────────────────────
await check('static: ShortcutsSettingsSection has no global keydown, static Modal, emoji, or CJK literals', () => {
  assert.deepEqual(componentHygieneFailures(componentSrc), [])
})

await check('NEG static: adding a document keydown listener turns the hygiene gate red', () => {
  const broken = componentSrc + "\ndocument.addEventListener('keydown', () => {})\n"
  assert.ok(componentHygieneFailures(broken).some((f) => f.includes('document keydown')))
})

await check('NEG static: adding a static Modal.confirm turns the hygiene gate red', () => {
  const broken = componentSrc + "\nModal.confirm({ title: 'x' })\n"
  assert.ok(componentHygieneFailures(broken).some((f) => f.includes('static Modal')))
})

await check('NEG static: an emoji or CJK literal turns the hygiene gate red', () => {
  assert.ok(componentHygieneFailures(componentSrc + "\nconst x = '😀'\n").some((f) => f.includes('emoji')))
  assert.ok(componentHygieneFailures(componentSrc + "\nconst y = '测试'\n").some((f) => f.includes('CJK')))
})

await check('static: SettingsPanel mounts the shortcuts tab and preserves its contracts', () => {
  assert.deepEqual(panelIntegrationFailures(panelSrc), [])
})

await check('NEG static: dropping the shortcuts tab branch or adding CloseOutlined turns the panel gate red', () => {
  const noBranch = panelSrc.replace("tab === 'shortcuts'", "tab === 'other'")
  assert.notStrictEqual(noBranch, panelSrc)
  assert.ok(panelIntegrationFailures(noBranch).some((f) => f.includes('mount ShortcutsSettingsSection')))
  const withClose = panelSrc + '\n// CloseOutlined\n'
  assert.ok(panelIntegrationFailures(withClose).some((f) => f.includes('CloseOutlined')))
})

const componentKeys = extractComponentMessageKeys(componentSrc)

await check('static: every message key rendered by the component exists in i18n + all 7 locale packs', async () => {
  const { MESSAGE_KEYS } = await import('../i18n/i18n.ts')
  assert.ok(componentKeys.length >= 20, `only ${componentKeys.length} keys found`)
  assert.deepEqual(messageKeyFailures(componentKeys, MESSAGE_KEYS, localeDicts), [])
  const { SHORTCUT_DEFINITIONS } = await import('../shortcuts/shortcutModel.ts')
  const defKeys = [...new Set(SHORTCUT_DEFINITIONS.map((def) => def.labelKey))]
  assert.deepEqual(messageKeyFailures(defKeys, MESSAGE_KEYS, localeDicts), [])
})

await check('NEG static: an unknown t() key or a missing locale entry turns the key gate red', async () => {
  const { MESSAGE_KEYS } = await import('../i18n/i18n.ts')
  const brokenSrc = componentSrc + "\nconst missing = t(locale, 'settings.shortcuts.doesNotExist')\n"
  const brokenKeys = extractComponentMessageKeys(brokenSrc)
  assert.ok(brokenKeys.includes('settings.shortcuts.doesNotExist'))
  assert.ok(
    messageKeyFailures(brokenKeys, MESSAGE_KEYS, localeDicts).some((f) =>
      f.includes('settings.shortcuts.doesNotExist'),
    ),
  )
  const brokenLocales = {
    ...localeDicts,
    es: { ...localeDicts.es, 'settings.shortcuts.title': undefined },
  }
  assert.ok(messageKeyFailures(componentKeys, MESSAGE_KEYS, brokenLocales).length > 0)
})

await check('static: App.css shortcut styles are flat, token-only, and RTL-safe', () => {
  assert.deepEqual(shortcutCssFailures(appCss), [])
})

await check('static: keycaps keep LTR order and align right on the RTL-safe flex row', () => {
  assert.deepEqual(keycapDirectionFailures(componentSrc, appCss), [])
})

await check('NEG static: dropping dir="ltr", direction: ltr, or flex-end turns the keycap gate red', () => {
  const noDir = componentSrc.replace('<span className="ft-shortcut-keys" dir="ltr">', '<span className="ft-shortcut-keys">')
  assert.notStrictEqual(noDir, componentSrc)
  assert.ok(keycapDirectionFailures(noDir, appCss).length > 0, 'missing dir=ltr not detected')

  const noKeyDirection = appCss.replace(
    /(\.ft-shortcut-keys\s*\{[^}]*?)\n  direction: ltr;/,
    '$1',
  )
  assert.notStrictEqual(noKeyDirection, appCss)
  assert.ok(keycapDirectionFailures(componentSrc, noKeyDirection).length > 0, 'missing flex direction not detected')

  const centred = appCss.replace(
    /(\.ft-shortcut-keybtn\s*\{[^}]*?)justify-content: flex-end;/,
    '$1justify-content: center;',
  )
  assert.notStrictEqual(centred, appCss)
  assert.ok(keycapDirectionFailures(componentSrc, centred).length > 0, 'centred key button not detected')
})

await check('NEG static: box-shadow, hex, rgba, raw radius and invalid border each turn the CSS gate red', () => {
  const samples = [
    ['box-shadow', '.ft-shortcuts-bad { box-shadow: 0 1px 2px var(--ft-text); }'],
    ['hex', '.ft-shortcuts-bad { color: #fff; }'],
    ['rgba', '.ft-shortcuts-bad { background: rgba(0, 0, 0, 0.2); }'],
    ['radius', '.ft-shortcuts-bad { border-radius: 12px; }'],
    ['border', '.ft-shortcuts-bad { border: 1px solid var(--ft-border); }'],
  ]
  for (const [label, bad] of samples) {
    const failures = shortcutCssFailures(appCss + '\n' + bad + '\n')
    assert.ok(failures.length > 0, `CSS negative control did not trip for ${label}`)
  }
})

// ── DOM harness (linkedom + real React + real antd, same shape as
//    settingsLocaleSingleLabel.selfcheck.mjs) ───────────────────────────────
function bootstrapDom() {
  const { window, document } = parseHTML(
    '<!DOCTYPE html><html><body><div id="root"></div></body></html>',
  )
  window.location = { protocol: 'file:', href: 'file:///index.html', origin: 'null' }
  const g = globalThis
  g.window = window
  g.location = window.location
  g.document = document
  g.HTMLElement = window.HTMLElement
  g.Element = window.Element
  g.Node = window.Node
  g.Event = window.Event
  g.MutationObserver = window.MutationObserver
  g.ShadowRoot = class ShadowRoot {}
  g.DocumentFragment = window.DocumentFragment
  g.SVGElement = window.SVGElement
  g.getComputedStyle = window.getComputedStyle?.bind(window) ?? (() => ({ getPropertyValue: () => '' }))
  g.requestAnimationFrame = (cb) => setTimeout(() => cb(Date.now()), 0)
  g.cancelAnimationFrame = (id) => clearTimeout(id)
  g.matchMedia = () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
  })
  g.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  g.IntersectionObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  Object.defineProperty(g, 'navigator', { value: window.navigator, configurable: true })
  const store = new Map()
  const localStorageStub = {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => store.set(key, String(value)),
    removeItem: (key) => store.delete(key),
    clear: () => store.clear(),
    key: (index) => Array.from(store.keys())[index] ?? null,
    get length() {
      return store.size
    },
  }
  Object.defineProperty(g, 'localStorage', { value: localStorageStub, configurable: true })
  try {
    Object.defineProperty(window, 'localStorage', { value: localStorageStub, configurable: true })
  } catch {
    // linkedom may mark the property read-only; the global stub is what matters.
  }
  window.api = new Proxy(
    {},
    {
      get: (_target, key) => {
        if (key === 'platform') return 'linux'
        if (key === 'workspace') return { setLocale: async () => ({ ok: true }) }
        return async () => ({ ok: true, value: {} })
      },
    },
  )
  return { window, document, localStorageStub }
}

const { window, document, localStorageStub } = bootstrapDom()
const React = (await import('react')).default
globalThis.React = React
const { createRoot } = await import('react-dom/client')
const { ConfigProvider } = await import('antd')
const { SettingsProvider } = await import('../state/SettingsContext.tsx')
const { t } = await import('../i18n/i18n.ts')
const { SHORTCUT_DEFINITIONS, SHORTCUT_CATEGORIES } = await import('../shortcuts/shortcutModel.ts')
const ShortcutsSettingsSection = (await import('./ShortcutsSettingsSection.tsx')).default

const waitFor = async (predicate, label, timeoutMs = 3000) => {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timeout waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 15))
  }
}

function fireClick(element) {
  assert.ok(element, 'fireClick: missing element')
  element.dispatchEvent(new window.Event('click', { bubbles: true, cancelable: true }))
}

function fireKey(element, init) {
  assert.ok(element, 'fireKey: missing element')
  const event = new window.Event('keydown', { bubbles: true, cancelable: true })
  const defaults = {
    key: '',
    code: '',
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    keyCode: 0,
    isComposing: false,
  }
  for (const [key, value] of Object.entries({ ...defaults, ...init })) {
    Object.defineProperty(event, key, { value, configurable: true, enumerable: true })
  }
  element.dispatchEvent(event)
  return event
}

function setReactInputValue(input, value) {
  const propKey = Object.keys(input).find((key) => key.startsWith('__reactProps$'))
  if (propKey && typeof input[propKey]?.onChange === 'function') {
    input[propKey].onChange({ target: { value } })
    return
  }
  const descriptor = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')
  if (descriptor?.set) descriptor.set.call(input, value)
  else input.value = value
  input.dispatchEvent(new window.Event('input', { bubbles: true, cancelable: true }))
}

async function mountFresh(overrides = {}) {
  localStorageStub.clear()
  localStorageStub.setItem(
    'fatiao.settings.v1',
    JSON.stringify({
      version: 1,
      theme: 'dark',
      locale: 'en',
      agentSandbox: false,
      sendKeyMode: 'enter',
      shortcuts: {},
      ...overrides,
    }),
  )
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  root.render(
    React.createElement(
      ConfigProvider,
      null,
      React.createElement(
        SettingsProvider,
        null,
        React.createElement(ShortcutsSettingsSection),
      ),
    ),
  )
  await waitFor(
    () => container.querySelectorAll('[data-ft-shortcut-row]').length > 0,
    'shortcuts rows to mount',
  )
  return {
    container,
    root,
    settings() {
      try {
        return JSON.parse(localStorageStub.getItem('fatiao.settings.v1') || '{}')
      } catch {
        return {}
      }
    },
    unmount() {
      try {
        root.unmount()
      } catch {
        // already unmounted
      }
      container.remove()
      document.body.innerHTML = ''
    },
  }
}

const rowOf = (mount, id) => mount.container.querySelector(`[data-ft-shortcut-row="${id}"]`)
const keyBtnOf = (mount, id) => mount.container.querySelector(`[data-ft-shortcut-key="${id}"]`)
const isDisabled = (element) =>
  element?.hasAttribute('disabled') === true || element?.disabled === true
const modalOkButton = () => {
  const buttons = Array.from(document.querySelectorAll('.ant-modal-footer .ant-btn-primary'))
  return buttons.find((button) => !button.closest('.ant-modal-wrap')?.style?.display?.includes('none')) ?? buttons[0]
}
const startRecording = async (mount, id) => {
  fireClick(keyBtnOf(mount, id))
  await waitFor(
    () => keyBtnOf(mount, id).getAttribute('data-ft-shortcut-recording') === '1',
    `${id} entering recording`,
  )
}
const pressCombo = (mount, id, key, code, extra = {}) => {
  fireKey(keyBtnOf(mount, id), { key, code, keyCode: key.toUpperCase().charCodeAt(0), ...extra })
}

const allIds = SHORTCUT_DEFINITIONS.map((def) => def.id)

// ── rendered behaviour ──────────────────────────────────────────────────────
await check('render: all 38 shortcut rows render across 3 categories', async () => {
  const mount = await mountFresh()
  try {
    const rows = Array.from(mount.container.querySelectorAll('[data-ft-shortcut-row]'))
    assert.equal(SHORTCUT_DEFINITIONS.length, 38)
    assert.equal(rows.length, 38)
    assert.deepEqual(
      rows.map((row) => row.getAttribute('data-ft-shortcut-row')),
      allIds,
    )
    assert.equal(mount.container.querySelectorAll('.ft-shortcuts-group').length, 3)
    assert.deepEqual(
      Array.from(mount.container.querySelectorAll('.ft-shortcuts-category')).map((el) => el.tagName),
      ['H3', 'H3', 'H3'],
    )
    assert.ok(mount.container.querySelectorAll('.ft-shortcuts-group').length === SHORTCUT_CATEGORIES.length)
    assert.ok(mount.container.querySelector('[data-ft-shortcuts-send-mode="1"]'))
    assert.equal(isDisabled(mount.container.querySelector('[data-ft-shortcuts-reset-all="1"]')), true)
    assert.equal(mount.container.querySelector('[data-ft-shortcuts-customized="1"]'), null)
  } finally {
    mount.unmount()
  }
})

await check('render: search filters rows, stateful clear restores all, nonsense shows empty state', async () => {
  const mount = await mountFresh()
  try {
    const input = mount.container.querySelector('[data-ft-shortcuts-search="1"]')
    assert.ok(input)
    assert.equal(mount.container.querySelector('[data-ft-shortcuts-search-btn]').getAttribute('data-ft-shortcuts-search-btn'), 'search')

    setReactInputValue(input, 'search')
    await waitFor(
      () => mount.container.querySelector('[data-ft-shortcuts-search-btn]').getAttribute('data-ft-shortcuts-search-btn') === 'clear',
      'search button flip to clear',
    )
    const filtered = Array.from(mount.container.querySelectorAll('[data-ft-shortcut-row]'))
    assert.ok(filtered.length > 0 && filtered.length < 38)
    assert.ok(filtered.some((row) => row.getAttribute('data-ft-shortcut-row') === 'nav.search'))
    assert.equal(input.value, 'search')
    const clearBtn = mount.container.querySelector('[data-ft-shortcuts-search-btn]')
    assert.equal(clearBtn.getAttribute('aria-label'), t('en', 'common.close'))
    assert.equal(clearBtn.getAttribute('title'), t('en', 'common.close'))

    fireClick(clearBtn)
    await waitFor(() => mount.container.querySelectorAll('[data-ft-shortcut-row]').length === 38, 'clear restoring rows')
    assert.equal(input.value, '')
    assert.equal(mount.container.querySelector('[data-ft-shortcuts-search-btn]').getAttribute('data-ft-shortcuts-search-btn'), 'search')

    setReactInputValue(input, 'Mod+K')
    await waitFor(
      () => mount.container.querySelector('[data-ft-shortcut-row="nav.search"]') != null &&
        mount.container.querySelectorAll('[data-ft-shortcut-row]').length < 38,
      'raw combo search',
    )
    assert.ok(mount.container.querySelector('[data-ft-shortcut-row="nav.search"]'))

    setReactInputValue(input, 'zzzz-no-such-shortcut')
    await waitFor(() => mount.container.querySelector('[data-ft-shortcut-empty="1"]') != null, 'empty state')
    assert.equal(mount.container.querySelectorAll('[data-ft-shortcut-row]').length, 0)
    assert.equal(
      mount.container.querySelector('[data-ft-shortcut-empty="1"]').textContent,
      t('en', 'settings.shortcuts.noMatch'),
    )
  } finally {
    mount.unmount()
  }
})

await check('render: send-message Segmented switches sendKeyMode enter <-> mod-enter', async () => {
  const mount = await mountFresh()
  try {
    const card = mount.container.querySelector('[data-ft-shortcuts-send-mode="1"]')
    assert.ok(card)
    assert.ok(card.textContent.includes('Ctrl+Enter'))
    let radios = card.querySelectorAll('.ant-segmented-item input')
    assert.equal(radios.length, 2)
    fireClick(radios[1])
    await waitFor(() => mount.settings().sendKeyMode === 'mod-enter', 'sendKeyMode mod-enter')
    assert.equal(mount.settings().sendKeyMode, 'mod-enter')

    radios = mount.container.querySelectorAll('[data-ft-shortcuts-send-mode="1"] .ant-segmented-item input')
    fireClick(radios[0])
    await waitFor(() => mount.settings().sendKeyMode === 'enter', 'sendKeyMode enter')
    assert.equal(mount.settings().sendKeyMode, 'enter')
  } finally {
    mount.unmount()
  }
})

await check('render: recording accepts a valid combo, Escape cancels, Backspace clears to unbound', async () => {
  const mount = await mountFresh()
  try {
    await startRecording(mount, 'nav.search')
    assert.equal(keyBtnOf(mount, 'nav.search').getAttribute('aria-pressed'), 'true')
    assert.ok(keyBtnOf(mount, 'nav.search').textContent.includes(t('en', 'settings.shortcuts.recording')))

    pressCombo(mount, 'nav.search', 'k', 'KeyK', { ctrlKey: true, shiftKey: true })
    await waitFor(() => mount.settings().shortcuts?.['nav.search'] === 'Mod+Shift+K', 'valid custom bind')
    await waitFor(() => keyBtnOf(mount, 'nav.search').getAttribute('data-ft-shortcut-recording') == null, 'recording stopped')
    assert.deepEqual(
      Array.from(keyBtnOf(mount, 'nav.search').querySelectorAll('.ft-shortcut-kbd')).map((kbd) => kbd.textContent),
      ['Ctrl', 'Shift', 'K'],
    )
    assert.equal(rowOf(mount, 'nav.search').getAttribute('data-ft-shortcut-customized'), '1')
    assert.ok(mount.container.querySelector('[data-ft-shortcuts-customized="1"]'))
    assert.ok(mount.container.querySelector('[data-ft-shortcut-reset="nav.search"]'))
    assert.ok(mount.container.querySelector('[data-ft-shortcut-clear="nav.search"]'))

    await startRecording(mount, 'nav.search')
    fireKey(keyBtnOf(mount, 'nav.search'), { key: 'Escape', code: 'Escape', keyCode: 27 })
    await waitFor(() => keyBtnOf(mount, 'nav.search').getAttribute('data-ft-shortcut-recording') == null, 'Escape cancels recording')
    assert.equal(mount.settings().shortcuts?.['nav.search'], 'Mod+Shift+K')

    await startRecording(mount, 'nav.search')
    fireKey(keyBtnOf(mount, 'nav.search'), { key: 'Backspace', code: 'Backspace', keyCode: 8 })
    await waitFor(() => mount.settings().shortcuts?.['nav.search'] === '', 'Backspace clears to empty')
    await waitFor(() => keyBtnOf(mount, 'nav.search').getAttribute('data-ft-shortcut-recording') == null, 'Backspace stops recording')
    assert.ok(keyBtnOf(mount, 'nav.search').textContent.includes(t('en', 'settings.shortcuts.unbound')))
    assert.equal(mount.container.querySelector('[data-ft-shortcut-clear="nav.search"]'), null)
  } finally {
    mount.unmount()
  }
})

await check('render: reserved combo shows inline error, stays recording, Escape clears the error', async () => {
  const mount = await mountFresh()
  try {
    await startRecording(mount, 'nav.search')
    // Pure modifier keeps recording without an error banner.
    fireKey(keyBtnOf(mount, 'nav.search'), {
      key: 'Control',
      code: 'ControlLeft',
      ctrlKey: true,
      keyCode: 17,
    })
    await waitFor(() => keyBtnOf(mount, 'nav.search').getAttribute('data-ft-shortcut-recording') === '1', 'still recording after modifier')
    assert.equal(mount.container.querySelector('[data-ft-shortcut-error="1"]'), null)

    // Reserved Mod+C is rejected with the localized error and stays recording.
    pressCombo(mount, 'nav.search', 'c', 'KeyC', { ctrlKey: true })
    await waitFor(() => mount.container.querySelector('[data-ft-shortcut-error="1"]') != null, 'reserved error banner')
    const banner = mount.container.querySelector('[data-ft-shortcut-error="1"]')
    assert.equal(banner.getAttribute('role'), 'alert')
    assert.equal(
      banner.textContent,
      t('en', 'settings.shortcuts.err.reserved', { keys: 'Ctrl+C' }),
    )
    assert.equal(keyBtnOf(mount, 'nav.search').getAttribute('data-ft-shortcut-recording'), '1')
    assert.deepEqual(mount.settings().shortcuts ?? {}, {})

    fireKey(keyBtnOf(mount, 'nav.search'), { key: 'Escape', code: 'Escape', keyCode: 27 })
    await waitFor(() => mount.container.querySelector('[data-ft-shortcut-error="1"]') == null, 'Escape clears error')
    assert.equal(keyBtnOf(mount, 'nav.search').getAttribute('data-ft-shortcut-recording'), null)
  } finally {
    mount.unmount()
  }
})

await check('render: inline error attaches only to the active late row, scrolls nearest, and cancellation clears it', async () => {
  const mount = await mountFresh()
  const proto = window.HTMLElement.prototype
  const hadOwnScroll = Object.prototype.hasOwnProperty.call(proto, 'scrollIntoView')
  const previousScroll = proto.scrollIntoView
  let scrolledAlert = null
  let scrollOptions = null
  proto.scrollIntoView = function (options) {
    if (this?.getAttribute?.('data-ft-shortcut-error') === '1') {
      scrolledAlert = this
      scrollOptions = options
    }
  }
  try {
    const lateId = allIds[allIds.length - 1]
    assert.equal(lateId, 'bot.switch9')
    await startRecording(mount, lateId)

    pressCombo(mount, lateId, 'c', 'KeyC', { ctrlKey: true })
    await waitFor(
      () => rowOf(mount, lateId).querySelector('[data-ft-shortcut-error="1"]') != null,
      'late row inline error',
    )
    const inlineError = rowOf(mount, lateId).querySelector('[data-ft-shortcut-error="1"]')
    const labelCol = rowOf(mount, lateId).querySelector('.ft-shortcut-label-col')
    assert.ok(labelCol)
    assert.ok(inlineError.parentElement === labelCol, 'error must live in the flexible label column')
    assert.equal(inlineError.tagName, 'SPAN')
    assert.equal(inlineError.getAttribute('role'), 'alert')
    assert.equal(inlineError.textContent, t('en', 'settings.shortcuts.err.reserved', { keys: 'Ctrl+C' }))
    assert.equal(labelCol.children[0].className, 'ft-shortcut-label')
    assert.equal(labelCol.children[0].textContent, t('en', 'shortcuts.action.botSwitchN', { n: '9' }))
    assert.ok(inlineError.closest('[data-ft-shortcut-row]') === rowOf(mount, lateId), 'error belongs to the active row')
    assert.equal(mount.container.querySelectorAll('[data-ft-shortcut-error="1"]').length, 1)
    assert.equal(rowOf(mount, 'nav.search').querySelector('[data-ft-shortcut-error="1"]'), null)
    assert.equal(keyBtnOf(mount, lateId).getAttribute('data-ft-shortcut-recording'), '1')
    assert.deepEqual(mount.settings().shortcuts ?? {}, {})

    await waitFor(() => scrolledAlert === inlineError, 'nearest scroll on alert')
    assert.deepEqual(scrollOptions, { block: 'nearest', inline: 'nearest' })

    fireClick(keyBtnOf(mount, lateId))
    await waitFor(
      () => mount.container.querySelector('[data-ft-shortcut-error="1"]') == null,
      'cancelled late-row error removed',
    )
    await waitFor(
      () => keyBtnOf(mount, lateId).getAttribute('data-ft-shortcut-recording') == null,
      'cancelled late-row recording stopped',
    )
    assert.equal(mount.container.querySelectorAll('[data-ft-shortcut-error="1"]').length, 0)
    assert.deepEqual(mount.settings().shortcuts ?? {}, {})
  } finally {
    mount.unmount()
    if (hadOwnScroll) proto.scrollIntoView = previousScroll
    else delete proto.scrollIntoView
  }
})

await check('render: conflicting combo opens the controlled modal and Replace reassigns + clears prior owner', async () => {
  const mount = await mountFresh()
  try {
    await startRecording(mount, 'nav.search')
    pressCombo(mount, 'nav.search', 'n', 'KeyN', { ctrlKey: true })
    await waitFor(() => document.querySelector('[data-ft-shortcut-conflict-modal="1"]') != null, 'conflict modal')
    const body = document.querySelector('[data-ft-shortcut-conflict-modal="1"]')
    assert.equal(
      body.textContent,
      t('en', 'settings.shortcuts.conflictDesc', {
        keys: 'Ctrl+N',
        action: t('en', 'shortcuts.action.newSession'),
      }),
    )
    assert.equal(keyBtnOf(mount, 'nav.search').getAttribute('data-ft-shortcut-recording'), null)
    assert.deepEqual(mount.settings().shortcuts ?? {}, {})

    const ok = modalOkButton()
    assert.ok(ok, 'conflict modal OK button missing')
    assert.equal(ok.textContent.trim(), t('en', 'settings.shortcuts.conflictReplace'))
    fireClick(ok)
    await waitFor(
      () => {
        const shortcuts = mount.settings().shortcuts ?? {}
        return shortcuts['nav.search'] === 'Mod+N' && shortcuts['chat.newSession'] === ''
      },
      'conflict replacement persisted',
    )
    await waitFor(
      () => rowOf(mount, 'chat.newSession').getAttribute('data-ft-shortcut-customized') === '1',
      'previous owner marked customized',
    )
    assert.ok(keyBtnOf(mount, 'chat.newSession').textContent.includes(t('en', 'settings.shortcuts.unbound')))
    assert.deepEqual(
      Array.from(keyBtnOf(mount, 'nav.search').querySelectorAll('.ft-shortcut-kbd')).map((kbd) => kbd.textContent),
      ['Ctrl', 'N'],
    )
  } finally {
    mount.unmount()
  }
})

await check('render: reset-one restores an unconflicted default directly', async () => {
  const mount = await mountFresh()
  try {
    await startRecording(mount, 'nav.search')
    pressCombo(mount, 'nav.search', 'k', 'KeyK', { ctrlKey: true, shiftKey: true })
    await waitFor(() => mount.settings().shortcuts?.['nav.search'] === 'Mod+Shift+K', 'custom bind')
    await waitFor(() => mount.container.querySelector('[data-ft-shortcut-reset="nav.search"]') != null, 'reset button appears')

    fireClick(mount.container.querySelector('[data-ft-shortcut-reset="nav.search"]'))
    await waitFor(() => mount.settings().shortcuts?.['nav.search'] === undefined, 'reset removes override')
    assert.equal(rowOf(mount, 'nav.search').getAttribute('data-ft-shortcut-customized'), '0')
    assert.equal(mount.container.querySelector('[data-ft-shortcut-reset="nav.search"]'), null)
    assert.deepEqual(
      Array.from(keyBtnOf(mount, 'nav.search').querySelectorAll('.ft-shortcut-kbd')).map((kbd) => kbd.textContent),
      ['Ctrl', 'K'],
    )
  } finally {
    mount.unmount()
  }
})

await check('render: reset-one whose default was reassigned opens the conflict modal', async () => {
  const mount = await mountFresh()
  try {
    await startRecording(mount, 'chat.newSession')
    pressCombo(mount, 'chat.newSession', 'n', 'KeyN', { ctrlKey: true, shiftKey: true })
    await waitFor(() => mount.settings().shortcuts?.['chat.newSession'] === 'Mod+Shift+N', 'newSession moved')

    await startRecording(mount, 'nav.search')
    pressCombo(mount, 'nav.search', 'n', 'KeyN', { ctrlKey: true })
    await waitFor(() => mount.settings().shortcuts?.['nav.search'] === 'Mod+N', 'nav.search takes Mod+N')

    await waitFor(() => mount.container.querySelector('[data-ft-shortcut-reset="chat.newSession"]') != null, 'reset appears')
    fireClick(mount.container.querySelector('[data-ft-shortcut-reset="chat.newSession"]'))
    await waitFor(() => document.querySelector('[data-ft-shortcut-conflict-modal="1"]') != null, 'reset conflict modal')
    const ok = modalOkButton()
    assert.ok(ok)
    fireClick(ok)
    await waitFor(
      () => {
        const shortcuts = mount.settings().shortcuts ?? {}
        return shortcuts['nav.search'] === '' && !Object.prototype.hasOwnProperty.call(shortcuts, 'chat.newSession')
      },
      'reset conflict replacement',
    )
    assert.equal(rowOf(mount, 'chat.newSession').getAttribute('data-ft-shortcut-customized'), '0')
    assert.equal(rowOf(mount, 'nav.search').getAttribute('data-ft-shortcut-customized'), '1')
  } finally {
    mount.unmount()
  }
})

await check('render: Reset All confirms through a controlled modal and restores defaults', async () => {
  const mount = await mountFresh()
  try {
    await startRecording(mount, 'nav.search')
    pressCombo(mount, 'nav.search', 'k', 'KeyK', { ctrlKey: true, shiftKey: true })
    await waitFor(() => mount.settings().shortcuts?.['nav.search'] === 'Mod+Shift+K', 'custom bind')

    const radios = mount.container.querySelectorAll('[data-ft-shortcuts-send-mode="1"] .ant-segmented-item input')
    fireClick(radios[1])
    await waitFor(() => mount.settings().sendKeyMode === 'mod-enter', 'sendKeyMode mod-enter')

    const resetAll = mount.container.querySelector('[data-ft-shortcuts-reset-all="1"]')
    assert.equal(isDisabled(resetAll), false)
    fireClick(resetAll)
    await waitFor(() => document.querySelector('[data-ft-shortcuts-reset-modal="1"]') != null, 'reset-all modal')
    assert.equal(
      document.querySelector('[data-ft-shortcuts-reset-modal="1"]').textContent,
      t('en', 'settings.shortcuts.resetAllConfirm'),
    )
    const ok = modalOkButton()
    assert.ok(ok)
    assert.equal(ok.textContent.trim(), t('en', 'settings.shortcuts.resetAll'))
    fireClick(ok)
    await waitFor(
      () => {
        const settings = mount.settings()
        return settings.sendKeyMode === 'enter' && Object.keys(settings.shortcuts ?? {}).length === 0
      },
      'reset-all persisted',
    )
    await waitFor(() => mount.container.querySelector('[data-ft-shortcuts-customized="1"]') == null, 'customized badge gone')
    assert.equal(rowOf(mount, 'nav.search').getAttribute('data-ft-shortcut-customized'), '0')
    assert.equal(isDisabled(mount.container.querySelector('[data-ft-shortcuts-reset-all="1"]')), true)
  } finally {
    mount.unmount()
  }
})

console.log(`\nshortcutsSettings.selfcheck: ${pass} passed, ${fail} failed, ${pass + fail} checks`)
process.exit(fail === 0 ? 0 : 1)
