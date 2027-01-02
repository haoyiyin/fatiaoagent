/**
 * why: Lane W1-D WebUI transport, auth/dialog overlays & mobile adaptation.
 *      This gate keeps the browser transport honest:
 *        (1) the base64/JSON value codec round-trips binary payloads without Node
 *            Buffer, uses chunked conversion, and strips prototype-pollution keys;
 *        (2) the pure preload transform really works on the shipped
 *            `src/preload/index.ts` — no leftover electron/process references and
 *            the executed module exposes every frozen `window.api` / `window.fatiao`
 *            surface the WebUI relies on;
 *        (3) viewport classification matches the 768/1024 breakpoints;
 *        (4) touch → mouse mapping covers tap, swipe-wheel, long-press right click,
 *            and leaves no timer behind after dispose;
 *        (5) static hard invariants across `src/renderer/src/web/**`: no document
 *            keydown listener, no emoji in TS/TSX, no hex colours / box-shadow in
 *            webMobile.css, every `var(--ft-*)` token is declared in App.css, and
 *            the required responsive markers are present.
 *
 * Run (repo root):
 *   node --import tsx apps/desktop/src/renderer/src/web/webUi.selfcheck.mjs
 * (plain Node also works for the static portion; tsx is required to import the
 *  TypeScript modules directly.)
 */
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  base64ToUint8,
  decodeWebRpcValue,
  encodeWebRpcValue,
  uint8ToBase64,
} from './webRpcCodec.ts'
import { transformPreloadSourceForWeb } from './webPreloadTransform.ts'
import { classifyViewport } from './useViewportMode.ts'
import { createTouchInputMapper } from './touchToMouse.ts'

const here = dirname(fileURLToPath(import.meta.url))
const WEB_DIR = here
const APP_CSS = resolve(here, '..', 'App.css')
const PRELOAD_INDEX = resolve(here, '..', '..', '..', 'preload', 'index.ts')
const WEB_CSS = join(WEB_DIR, 'webMobile.css')

const require = createRequire(import.meta.url)
const ts = require('typescript')

let passed = 0
let failed = 0
const failures = []

async function check(name, fn) {
  try {
    await fn()
    passed += 1
    console.log(`PASS  ${name}`)
  } catch (e) {
    failed += 1
    failures.push(`${name}: ${e && e.message ? e.message : e}`)
    console.log(`FAIL  ${name}: ${e && e.message ? e.message : e}`)
  }
}

const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms))

// ── 1. webRpcCodec ─────────────────────────────────────────────────────────

await check('(1a) uint8/base64 round-trips empty, small, and 256KB buffers', () => {
  assert.equal(uint8ToBase64(new Uint8Array(0)), '')
  assert.deepEqual([...base64ToUint8('')], [])

  const small = new Uint8Array([0, 1, 2, 253, 254, 255])
  assert.deepEqual([...base64ToUint8(uint8ToBase64(small))], [...small])

  const big = new Uint8Array(256 * 1024)
  for (let i = 0; i < big.length; i++) big[i] = i % 251
  const b64 = uint8ToBase64(big)
  assert.ok(b64.length > 300_000, 'expected a large base64 string')
  const back = base64ToUint8(b64)
  assert.equal(back.length, big.length)
  assert.deepEqual(Buffer.from(back), Buffer.from(big))
})

await check('(1b) encode/decode round-trips nested objects and binary fields', () => {
  const nested = {
    a: 1,
    b: [true, null, 'hello', { c: { d: 'deep' } }],
    empty: '',
    zero: 0,
    list: ['x', { z: 2 }],
  }
  assert.deepEqual(decodeWebRpcValue(encodeWebRpcValue(nested)), nested)

  const bytes = new Uint8Array([9, 8, 7, 6, 5])
  const encoded = encodeWebRpcValue({ frame: bytes, meta: { seq: 3 } })
  assert.equal(encoded.frame.__ftBin, 'u8')
  assert.equal(typeof encoded.frame.b64, 'string')
  // JSON transport round trip must survive.
  const roundTripped = JSON.parse(JSON.stringify(encoded))
  const decoded = decodeWebRpcValue(roundTripped)
  assert.ok(decoded.frame instanceof Uint8Array)
  assert.deepEqual([...decoded.frame], [...bytes])
  assert.equal(decoded.meta.seq, 3)

  const emptyEnc = encodeWebRpcValue(new Uint8Array(0))
  assert.equal(emptyEnc.__ftBin, 'u8')
  assert.deepEqual([...decodeWebRpcValue(emptyEnc)], [])
})

await check('(1c) ArrayBuffer is encoded and restored as Uint8Array', () => {
  const ab = new ArrayBuffer(4)
  new Uint8Array(ab).set([11, 22, 33, 44])
  const encoded = encodeWebRpcValue({ data: ab })
  assert.equal(encoded.data.__ftBin, 'u8')
  const decoded = decodeWebRpcValue(JSON.parse(JSON.stringify(encoded)))
  assert.ok(decoded.data instanceof Uint8Array)
  assert.deepEqual([...decoded.data], [11, 22, 33, 44])
})

await check('(1d) unsafe own keys are stripped on encode and decode', () => {
  const evil = JSON.parse(
    '{"__proto__":{"polluted":true},"constructor":"bad","prototype":"bad","safe":1}',
  )
  const encoded = encodeWebRpcValue(evil)
  assert.equal(Object.prototype.hasOwnProperty.call(encoded, '__proto__'), false)
  assert.equal(Object.prototype.hasOwnProperty.call(encoded, 'constructor'), false)
  assert.equal(Object.prototype.hasOwnProperty.call(encoded, 'prototype'), false)
  assert.equal(encoded.safe, 1)
  assert.equal({}.polluted, undefined)

  const decoded = decodeWebRpcValue(evil)
  assert.equal(Object.prototype.hasOwnProperty.call(decoded, '__proto__'), false)
  assert.equal(Object.prototype.hasOwnProperty.call(decoded, 'constructor'), false)
  assert.equal(Object.prototype.hasOwnProperty.call(decoded, 'prototype'), false)
  assert.equal(decoded.safe, 1)
  assert.equal({}.polluted, undefined)

  // Nested objects follow the same rule.
  const nestedEvil = JSON.parse('{"outer":{"__proto__":{"x":1},"ok":true}}')
  const decodedNested = decodeWebRpcValue(nestedEvil)
  assert.equal(Object.prototype.hasOwnProperty.call(decodedNested.outer, '__proto__'), false)
  assert.equal(decodedNested.outer.ok, true)
})

// ── 2. webPreloadTransform against the real preload source ────────────────

await check('(2a) transform rewrites electron/process and strips type imports', () => {
  const source = readFileSync(PRELOAD_INDEX, 'utf8')
  const transformed = transformPreloadSourceForWeb(source)
  assert.equal(/from\s+['"]electron['"]/.test(transformed), false, 'leftover electron import')
  assert.equal(transformed.includes('process.platform'), false, 'leftover process.platform')
  assert.equal(transformed.includes('process.contextIsolated'), false, 'leftover process.contextIsolated')
  assert.equal(/^import\s+type\b/m.test(transformed), false, 'leftover type-only import')
  assert.ok(
    transformed.includes("from '@renderer/web/webIpcClient'"),
    'electron import must point at the browser transport',
  )
  assert.ok(transformed.includes("platform: 'linux'"), 'platform must be linux')
  assert.ok(transformed.includes('if (true)'), 'contextIsolated branch must be forced true')
  // Negative control: the raw preload DOES contain the patterns the transform removes.
  assert.ok(source.includes("from 'electron'"))
  assert.ok(source.includes('process.platform'))
  assert.ok(source.includes('process.contextIsolated'))
})

await check('(2b) transformed preload executes and exposes the window.api surface', () => {
  const source = readFileSync(PRELOAD_INDEX, 'utf8')
  const transformed = transformPreloadSourceForWeb(source)
  const executable = transformed.replace(
    /^\s*import\s*\{[^}]*\}\s*from\s*['"]@renderer\/web\/webIpcClient['"]\s*;?\s*$/m,
    '',
  )
  assert.equal(/^\s*import\s+/m.test(executable), false, 'unexpected import left in executable body')

  const js = ts.transpileModule(executable, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2020,
      module: ts.ModuleKind.None,
    },
  }).outputText

  const windowStub = {}
  const consoleStub = {
    log: () => {},
    warn: () => {},
    error: () => {},
  }
  const exposed = {}
  const contextBridgeStub = {
    exposeInMainWorld: (key, value) => {
      exposed[key] = value
      windowStub[key] = value
    },
  }
  const ipcRendererStub = {
    invoke: async () => ({}),
    send: () => {},
    on: () => {},
    removeListener: () => {},
  }
  const webUtilsStub = { getPathForFile: () => '' }

  const run = new Function(
    'window',
    'console',
    'contextBridge',
    'ipcRenderer',
    'webUtils',
    js,
  )
  run(windowStub, consoleStub, contextBridgeStub, ipcRendererStub, webUtilsStub)

  const api = windowStub.api || exposed.api
  assert.ok(api && typeof api === 'object', 'window.api was not exposed')
  for (const name of ['agentRun', 'sessionPickDirectory', 'uploadFiles', 'artifactExport']) {
    assert.equal(typeof api[name], 'function', `window.api.${name} missing`)
  }
  for (const [group, member] of [
    ['bots', 'list'],
    ['browser', 'create'],
    ['desktopView', 'connect'],
    ['workspace', 'open'],
    ['a2a', 'invoke'],
  ]) {
    assert.ok(api[group] && typeof api[group] === 'object', `window.api.${group} missing`)
    assert.equal(typeof api[group][member], 'function', `window.api.${group}.${member} missing`)
  }
  const fatiao = windowStub.fatiao || exposed.fatiao
  assert.ok(fatiao && fatiao.desktopView, 'window.fatiao.desktopView missing')
  assert.equal(
    typeof fatiao.desktopView.connect,
    'function',
    'window.fatiao.desktopView.connect missing',
  )
  assert.equal(api.platform, 'linux')
})

// ── 3. classifyViewport ────────────────────────────────────────────────────

await check('(3a) viewport breakpoints map to mobile/tablet/desktop', () => {
  assert.equal(classifyViewport(375), 'mobile')
  assert.equal(classifyViewport(768), 'mobile')
  assert.equal(classifyViewport(769), 'tablet')
  assert.equal(classifyViewport(1024), 'tablet')
  assert.equal(classifyViewport(1025), 'desktop')
  assert.equal(classifyViewport(1440), 'desktop')
  // Negative control: boundary must not slip.
  assert.notEqual(classifyViewport(768), 'tablet')
  assert.notEqual(classifyViewport(1024), 'desktop')
})

// ── 4. touchToMouse ────────────────────────────────────────────────────────

function makeMapper({ events, longPressMs = 30, moveThresholdPx = 10, toPoint } = {}) {
  return createTouchInputMapper({
    toPoint: toPoint || ((clientX, clientY) => ({ x: clientX, y: clientY })),
    emit: (ev) => events.push(ev),
    longPressMs,
    moveThresholdPx,
  })
}

await check('(4a) tap emits left mouse-down + mouse-up at the touch point', () => {
  const events = []
  const mapper = makeMapper({ events })
  mapper.onTouchStart([{ clientX: 100, clientY: 200 }])
  mapper.onTouchEnd()
  assert.equal(events.length, 2)
  assert.deepEqual(events[0], {
    type: 'mouse-down',
    button: 'left',
    clickCount: 1,
    x: 100,
    y: 200,
  })
  assert.equal(events[1].type, 'mouse-up')
  assert.equal(events[1].button, 'left')
  assert.equal(events[1].clickCount, 1)
  assert.equal(events[1].x, 100)
  assert.equal(events[1].y, 200)
})

await check('(4b) swipe switches to natural-scroll wheel deltas', () => {
  const events = []
  const mapper = makeMapper({ events })
  mapper.onTouchStart([{ clientX: 100, clientY: 300 }])
  // Drag finger up 20px: content scrolls down -> positive deltaY.
  mapper.onTouchMove([{ clientX: 100, clientY: 280 }])
  assert.equal(events.length, 1)
  assert.equal(events[0].type, 'wheel')
  assert.equal(events[0].deltaX, 0)
  assert.equal(events[0].deltaY, 20)
  assert.equal(events[0].x, 100)
  assert.equal(events[0].y, 280)

  // Drag left 10px: positive deltaX relative to previous position.
  mapper.onTouchMove([{ clientX: 90, clientY: 270 }])
  assert.equal(events.length, 2)
  assert.equal(events[1].type, 'wheel')
  assert.equal(events[1].deltaX, 10)
  assert.equal(events[1].deltaY, 10)

  mapper.onTouchEnd()
  assert.equal(events.length, 2, 'a scrolled gesture must not emit a tap')
})

await check('(4c) long-press emits right click and suppresses the tap', async () => {
  const events = []
  const mapper = makeMapper({ events, longPressMs: 25 })
  mapper.onTouchStart([{ clientX: 50, clientY: 60 }])
  await sleep(60)
  assert.equal(events.length, 2)
  assert.equal(events[0].type, 'mouse-down')
  assert.equal(events[0].button, 'right')
  assert.equal(events[0].x, 50)
  assert.equal(events[1].type, 'mouse-up')
  assert.equal(events[1].button, 'right')
  mapper.onTouchEnd()
  assert.equal(events.length, 2, 'touch end after long-press must not add a left click')
})

await check('(4d) swipe past threshold cancels the pending long-press timer', async () => {
  const events = []
  const mapper = makeMapper({ events, longPressMs: 25 })
  mapper.onTouchStart([{ clientX: 10, clientY: 10 }])
  mapper.onTouchMove([{ clientX: 10, clientY: 40 }])
  assert.equal(events.length, 1)
  assert.equal(events[0].type, 'wheel')
  await sleep(60)
  assert.equal(
    events.some((ev) => ev.button === 'right'),
    false,
    'long-press timer must be cleared by a scroll gesture',
  )
})

await check('(4e) dispose clears pending timer and suppresses late events', async () => {
  const events = []
  const mapper = makeMapper({ events, longPressMs: 25 })
  mapper.onTouchStart([{ clientX: 10, clientY: 10 }])
  mapper.dispose()
  await sleep(60)
  assert.equal(events.length, 0, 'disposed mapper must not fire a timer')
  mapper.onTouchEnd()
  assert.equal(events.length, 0, 'disposed mapper must ignore touch end')
})

// ── 5. Static hard invariants across web/** ────────────────────────────────

const DOC_KEYDOWN_RE = /document\s*\.\s*addEventListener\s*\(\s*['"]keydown['"]/
const HEX_COLOR_RE = /#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})\b/g
const EMOJI_RE = /\p{Extended_Pictographic}/u

function walkTsFiles(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name.startsWith('.')) continue
    const full = join(dir, name)
    const st = statSync(full)
    if (st.isDirectory()) walkTsFiles(full, out)
    else if (full.endsWith('.ts') || full.endsWith('.tsx')) out.push(full)
  }
  return out
}

const tsFiles = walkTsFiles(WEB_DIR)

await check('(5a) zero document keydown listeners in web/** .ts/.tsx', () => {
  const hits = []
  for (const file of tsFiles) {
    const text = readFileSync(file, 'utf8')
    if (DOC_KEYDOWN_RE.test(text)) hits.push(file)
  }
  assert.deepEqual(hits, [], `document keydown listener found in: ${hits.join(', ')}`)
  // Negative control: the detector flags the banned shape.
  assert.equal(DOC_KEYDOWN_RE.test("document.addEventListener('keydown', handler)"), true)
})

await check('(5b) zero Extended_Pictographic emoji in web/** .ts/.tsx', () => {
  const hits = []
  for (const file of tsFiles) {
    const text = readFileSync(file, 'utf8')
    const m = text.match(EMOJI_RE)
    if (m) hits.push(`${file}: ${m[0]}`)
  }
  assert.deepEqual(hits, [], `emoji found in: ${hits.join('; ')}`)
  // Negative control: synthetic grinning face must be caught.
  assert.equal(EMOJI_RE.test(String.fromCodePoint(0x1f600)), true)
})

const cssRaw = readFileSync(WEB_CSS, 'utf8')

await check('(5c) webMobile.css has zero hex colours and zero box-shadow', () => {
  const hexHits = cssRaw.match(HEX_COLOR_RE) || []
  assert.deepEqual(hexHits, [], `hex colour literals: ${hexHits.join(', ')}`)
  assert.equal(
    cssRaw.includes('box-shadow'),
    false,
    'webMobile.css must not declare or mention box-shadow',
  )
  // Negative controls.
  assert.ok('#fff'.match(HEX_COLOR_RE))
  assert.ok('box-shadow: none'.includes('box-shadow'))
})

await check('(5d) every var(--ft-*) used in webMobile.css is declared in App.css', () => {
  const appCss = readFileSync(APP_CSS, 'utf8')
  const declared = new Set(
    [...appCss.matchAll(/(--ft-[a-z0-9-]+)\s*:/g)].map((m) => m[1]),
  )
  const used = new Set(
    [...cssRaw.matchAll(/var\(\s*(--ft-[a-z0-9-]+)/g)].map((m) => m[1]),
  )
  assert.ok(used.size > 0, 'expected webMobile.css to reference --ft-* tokens')
  const missing = [...used].filter((token) => !declared.has(token)).sort()
  assert.deepEqual(missing, [], `undeclared tokens in webMobile.css: ${missing.join(', ')}`)
  // Negative control: an invented token is caught by the same logic.
  const synthetic = new Set(
    [...'.x { color: var(--ft-not-real); }'.matchAll(/var\(\s*(--ft-[a-z0-9-]+)/g)].map((m) => m[1]),
  )
  assert.deepEqual([...synthetic].filter((token) => !declared.has(token)), ['--ft-not-real'])
})

await check('(5e) webMobile.css carries required WebUI/mobile markers', () => {
  for (const marker of [
    'html[data-runtime="web"]',
    '@media (max-width: 768px)',
    '100dvh',
    'safe-area-inset',
    'font-size: 16px',
  ]) {
    assert.ok(cssRaw.includes(marker), `webMobile.css missing marker: ${marker}`)
  }
  assert.ok(cssRaw.includes('.ft-mobile-nav-drawer'), 'missing mobile drawer styles')
  assert.ok(cssRaw.includes('.ft-mobile-topbar'), 'missing mobile topbar styles')
  assert.ok(cssRaw.includes('.ft-web-login-'), 'missing login gate styles')
  assert.ok(cssRaw.includes('.ft-web-dir-picker-'), 'missing directory picker styles')
  assert.ok(cssRaw.includes('.ft-output-overlay'), 'missing full-screen output overlay styles')
})

await check('(5f) stray oauth relay FAB removed and mobile drawer uses row rail layout', () => {
  const overlay = readFileSync(join(WEB_DIR, 'WebUiHostOverlay.tsx'), 'utf8')
  assert.equal(overlay.includes('ft-web-oauth-relay-fab'), false, 'WebUiHostOverlay must not render an always-visible ft-web-oauth-relay-fab button')
  assert.equal(cssRaw.includes('.ft-web-oauth-relay-fab'), false, 'webMobile.css must not define .ft-web-oauth-relay-fab')
  assert.ok(overlay.includes('fatiao:web-oauth-relay'), 'webUi relay event listener must remain')
  assert.ok(overlay.includes('ft-web-link-bar-btn'), 'notice bar relay trigger must remain')
  const drawerBlock = cssRaw.slice(cssRaw.indexOf('.ft-mobile-nav-drawer {'), cssRaw.indexOf('.ft-mobile-nav-drawer {') + 600)
  assert.match(drawerBlock, /flex-direction:\s*row/, 'mobile nav drawer must lay out children in a row')
  assert.match(cssRaw, /\.ft-mobile-nav-drawer \.ft-bot-rail\s*\{[^}]*width:\s*52px/s, 'mobile drawer bot rail must be a 52px vertical strip')
  assert.match(cssRaw, /\.ft-mobile-nav-drawer \.ft-bot-rail\s*\{[^}]*flex-direction:\s*column/s, 'mobile drawer bot rail must be vertical')
  // Negative control: old horizontal rail snippet must fail the detector.
  const oldSnippet = '.ft-mobile-nav-drawer .ft-bot-rail { display: flex; flex-direction: row; width: 100%; }'
  assert.equal(/\.ft-mobile-nav-drawer \.ft-bot-rail\s*\{[^}]*width:\s*52px/s.test(oldSnippet), false)
})

await check('(5g) host overlay z-index stays below mobile drawer/backdrop and notices dock to bottom', () => {
  const ruleBody = (selector) => {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const re = new RegExp(`(?:^|\\n)\\s*${escaped}\\s*\\{([^}]*)\\}`, 'm')
    return re.exec(cssRaw)?.[1] ?? ''
  }
  const zIndexOf = (body) => {
    const m = /z-index\s*:\s*(\d+)/.exec(body)
    return m ? Number(m[1]) : NaN
  }
  const overlayBody = ruleBody('html[data-runtime="web"] .ft-web-host-overlay')
  const drawerBody = ruleBody('html[data-runtime="web"] .ft-mobile-nav-drawer')
  const backdropBody = ruleBody('html[data-runtime="web"] .ft-mobile-drawer-backdrop')
  const overlayZ = zIndexOf(overlayBody)
  const drawerZ = zIndexOf(drawerBody)
  const backdropZ = zIndexOf(backdropBody)
  assert.equal(Number.isFinite(overlayZ), true, 'host overlay z-index missing')
  assert.equal(Number.isFinite(drawerZ), true, 'mobile drawer z-index missing')
  assert.equal(Number.isFinite(backdropZ), true, 'mobile drawer backdrop z-index missing')
  assert.ok(overlayZ < drawerZ, `overlay z-index ${overlayZ} must stay below drawer ${drawerZ}`)
  assert.ok(overlayZ < backdropZ, `overlay z-index ${overlayZ} must stay below backdrop ${backdropZ}`)
  const noticesBody = ruleBody('html[data-runtime="web"] .ft-web-link-notices')
  assert.match(noticesBody, /inset-block-end\s*:\s*calc\(/, 'link notices must dock to bottom via inset-block-end')
  // Negative controls: old top overlay z-index and missing bottom docking are rejected.
  assert.equal(90 < drawerZ, false)
  assert.equal(/inset-block-end\s*:/.test('.ft-web-link-notices { padding-inline: 8px; }'), false)
})

await check('(5h) mobile WebUI 390x844 bug-report modal closes drawer and renders unoccluded receipt links', () => {
  const shell = readFileSync(resolve(here, '..', 'layout', 'AppShell.tsx'), 'utf8')
  const modal = readFileSync(resolve(here, '..', 'layout', 'BugReportModal.tsx'), 'utf8')
  const bugReport = readFileSync(resolve(here, '..', 'layout', 'bugReport.ts'), 'utf8')

  const onOpen = shell.slice(shell.indexOf('const onOpenBugReport = () => {'), shell.indexOf('const onOpenBugReport = () => {') + 200)
  assert.ok(onOpen.includes('setBugReportOpen(true)'), 'OPEN_BUG_REPORT_EVENT must open the modal')
  assert.ok(onOpen.includes('setMobileDrawerOpen(false)'), 'OPEN_BUG_REPORT_EVENT must close the mobile drawer')
  assert.match(
    shell,
    /mobileWeb && mobileDrawerOpen && !bugReportOpen \?/,
    'mobile drawer/backdrop must not mount while the bug-report modal is open',
  )

  assert.ok(modal.includes('isWebRuntime()'), 'BugReportModal must detect web runtime for direct receipt links')
  assert.match(
    modal,
    /<a\s+data-ft-bug-report-issue-link="1"\s+href=\{receipt\.issueUrl\}\s+target="_blank"\s+rel="noopener noreferrer"/s,
    'receipt URL must be a direct target=_blank rel=noopener noreferrer link',
  )
  assert.match(
    modal,
    /webMode \? \(\s*<Button\s+href=\{receipt\.issueUrl\}\s+target="_blank"\s+rel="noopener noreferrer"[\s\S]{0,200}data-ft-bug-report-open-issue="1"/,
    'Open Issue button must be a direct anchor in web runtime (not trapped behind the modal mask)',
  )
  assert.ok(modal.includes('copyTextToClipboard'), 'BugReportModal must use copyTextToClipboard')
  assert.ok(
    bugReport.includes("document.execCommand('copy')"),
    'copyTextToClipboard must provide the plain-HTTP execCommand fallback',
  )

  // Negative controls: stripped drawer close / stripped !bugReportOpen gate / stripped direct link fail.
  const gateRe = /mobileWeb && mobileDrawerOpen && !bugReportOpen \?/
  const closeRe = /const onOpenBugReport = \(\) => \{[\s\S]{0,120}?setMobileDrawerOpen\(false\)/
  const strippedClose = shell.replace(/(const onOpenBugReport = \(\) => \{[\s\S]{0,120}?)setMobileDrawerOpen\(false\)/, '$1setMobileDrawerOpen(true)')
  assert.notEqual(strippedClose, shell)
  assert.equal(closeRe.test(strippedClose), false)
  const strippedGate = shell.replace(gateRe, 'mobileWeb && mobileDrawerOpen ?')
  assert.notEqual(strippedGate, shell)
  assert.equal(gateRe.test(strippedGate), false)
  const strippedLink = modal.replaceAll('target="_blank"', 'target="_self"')
  assert.equal(/href=\{receipt\.issueUrl\}\s+target="_blank"\s+rel="noopener noreferrer"/.test(strippedLink), false)
})

// ── 6. WebUI bootstrap + shell wiring ──────────────────────────────────────
const desktopRoot = resolve(here, '..', '..', '..', '..')
const rendererSrc = resolve(here, '..')
const readSource = (p) => readFileSync(p, 'utf8')

await check('(6a) electron.vite.config.ts registers virtual:fatiao-web-preload', () => {
  const cfg = readSource(resolve(desktopRoot, 'electron.vite.config.ts'))
  assert.ok(cfg.includes("'virtual:fatiao-web-preload'"), 'virtual module id missing from config')
  assert.ok(cfg.includes('fatiaoWebPreloadPlugin'), 'plugin not registered')
  assert.ok(cfg.includes('transformPreloadSourceForWeb'), 'preload transform not wired')
})

await check('(6b) index.html enables viewport-fit=cover', () => {
  const html = readSource(resolve(rendererSrc, '..', 'index.html'))
  assert.ok(html.includes('viewport-fit=cover'), 'viewport meta missing viewport-fit=cover')
})

await check('(6c) main.tsx mounts WebLoginGate/WebUiHostOverlay and lazy-loads virtual preload', () => {
  const main = readSource(resolve(rendererSrc, 'main.tsx'))
  assert.ok(main.includes('<WebLoginGate>'), 'main.tsx must mount WebLoginGate')
  assert.ok(main.includes('<WebUiHostOverlay'), 'main.tsx must mount WebUiHostOverlay')
  assert.ok(main.includes("await import('virtual:fatiao-web-preload')"), 'main.tsx must dynamically import the virtual preload module')
  assert.ok(main.includes('markWebRuntime()'), 'main.tsx must mark web runtime before loading the shim')
})

await check('(6d) TitleBar.tsx hides desktop chrome in web runtime', () => {
  const titlebar = readSource(resolve(rendererSrc, 'layout', 'TitleBar.tsx'))
  assert.ok(titlebar.includes('isWebRuntime()'), 'TitleBar must check isWebRuntime()')
  assert.match(titlebar, /if \(isWebRuntime\(\)\) return null/)
})

await check('(6e) AppShell.tsx integrates MobileNavBar and useViewportMode', () => {
  const shell = readSource(resolve(rendererSrc, 'layout', 'AppShell.tsx'))
  assert.ok(shell.includes('useViewportMode'), 'AppShell must use useViewportMode')
  assert.ok(shell.includes('<MobileNavBar'), 'AppShell must render MobileNavBar')
  assert.ok(shell.includes('ft-mobile-nav-drawer'), 'AppShell must render the mobile navigation drawer')
  assert.ok(shell.includes("webMode ? '100dvh' : '100vh'"), 'AppShell must use 100dvh in web mode')
})

await check('(6e2) AppShell guards window.api?.platform and WebLoginGate uses Fatiao Agent brand', () => {
  const shell = readSource(resolve(rendererSrc, 'layout', 'AppShell.tsx'))
  assert.ok(shell.includes("window.api?.platform ?? 'linux'"), 'AppShell must guard window.api?.platform')
  assert.equal(/window\.api\.platform/.test(shell), false, 'unguarded window.api.platform must not appear')
  // Negative control: the old unguarded access is caught by the same detector.
  assert.equal(/window\.api\.platform/.test('document.documentElement.dataset.platform = window.api.platform'), true)

  const gate = readSource(resolve(rendererSrc, 'web', 'WebLoginGate.tsx'))
  assert.ok(gate.includes("zh ? 'Fatiao Agent 登录' : 'Fatiao Agent Sign In'"), 'WebLoginGate title must use the Fatiao Agent brand')
  assert.ok(gate.includes("'请输入服务端访问令牌以继续。'"), 'WebLoginGate zh subtitle must use the server access token copy')
  assert.ok(gate.includes("'Enter your server access token to continue.'"), 'WebLoginGate en subtitle must use the server access token copy')
  assert.equal(/desktop app|桌面应用/.test(gate), false, 'WebLoginGate must not reference desktop app')
})

await check('(6f) DesktopViewPanel.tsx integrates createTouchInputMapper', () => {
  const panel = readSource(resolve(rendererSrc, 'output', 'DesktopViewPanel.tsx'))
  assert.ok(panel.includes('createTouchInputMapper'), 'DesktopViewPanel must use createTouchInputMapper')
  assert.ok(panel.includes('onTouchStart={handleTouchStart}'), 'touch events must be wired on the surface')
  assert.ok(panel.includes("touchAction: inControl ? 'none' : 'auto'"), 'surface must set touchAction')
})

await check('(6g) WorkspacePanel.tsx renders same-origin proxy iframe in web runtime', () => {
  const panel = readSource(resolve(rendererSrc, 'output', 'WorkspacePanel.tsx'))
  assert.ok(panel.includes('isWebRuntime'), 'WorkspacePanel must check isWebRuntime')
  assert.ok(panel.includes('/api/proxy/workspace/'), 'WorkspacePanel must point the web iframe at the same-origin proxy')
  assert.ok(panel.includes('<iframe'), 'WorkspacePanel must render an iframe in web runtime')
})

await check('(6h) download payloads resolve both fileName and filename keys', () => {
  const src = readSource(join(WEB_DIR, 'webIpcClient.ts'))
  assert.ok(
    /const filename = resolveDownloadFilename\(rec\)/.test(src),
    'download handlers must resolve filename via resolveDownloadFilename(rec)',
  )
  const resolver = src.match(/function resolveDownloadFilename[\s\S]*?\n}/)
  assert.ok(resolver, 'resolveDownloadFilename helper missing')
  assert.ok(
    /typeof rec\.filename === 'string' && rec\.filename/.test(resolver[0]),
    'resolveDownloadFilename must prefer lowercase filename',
  )
  assert.ok(
    /typeof rec\.fileName === 'string'/.test(resolver[0]),
    'resolveDownloadFilename must fall back to camelCase fileName',
  )
  const wsBlock = src.slice(src.indexOf("channel === 'web:downloadFile'"), src.indexOf("channel === 'web:dialog:request'"))
  assert.ok(wsBlock.includes('resolveDownloadFilename(rec)'), 'web:downloadFile must resolve fileName/filename')
  const rpcBlock = src.slice(src.indexOf('if (Array.isArray(payload.downloads))'), src.indexOf('return decodeWebRpcValue(payload.result)'))
  assert.ok(rpcBlock.includes('resolveDownloadFilename(rec)'), 'RPC downloads must resolve fileName/filename')
  // Negative control: the old lowercase-only lookup fails the resolver check.
  const old = "function resolveDownloadFilename(rec) { return typeof rec.filename === 'string' ? rec.filename : '' }"
  assert.equal(/typeof rec\.fileName === 'string'/.test(old), false)
})

function hasFatiaoAiBrand(value) {
  return typeof value === 'string' && value.includes('Fatiao AI') && !value.includes('FatiaoAI')
}

await check('(6i) index.html title and localized account/sharing brand use Fatiao Agent / Fatiao AI', () => {
  const html = readSource(resolve(rendererSrc, '..', 'index.html'))
  assert.ok(html.includes('<title>Fatiao Agent</title>'), 'index.html title must be Fatiao Agent')
  const i18n = readSource(resolve(rendererSrc, 'i18n', 'i18n.ts'))
  assert.equal(i18n.split('\n').filter((line) => !line.trimStart().startsWith('//')).some((line) => line.includes('FatiaoAI')), false, 'i18n visible strings must not contain FatiaoAI')
  assert.equal(i18n.match(/'oauth\.fatiao\.sectionTitle': 'Fatiao AI'/g)?.length, 2, 'zh/en sectionTitle brand')
  const accountKeys = ['oauth.fatiao.sectionTitle', 'oauth.fatiao.sectionSubtitle', 'oauth.fatiao.signInButton', 'oauth.fatiao.loginHint', 'oauth.fatiao.balance.menuAria', 'oauth.fatiao.topup.title', 'oauth.fatiao.topup.error.E_OAUTH_EXPIRED', 'oauth.fatiao.topup.giftCard.description', 'oauth.sharing.helpDesc', 'oauth.sharing.transferWarning', 'oauth.sharing.giftCardShareText', 'oauth.sharing.giftCardShareTextNoAmount']
  const localeDictionaries = []
  for (const code of ['ar', 'es', 'ja', 'ko', 'ru', 'vi', 'zh-hant']) {
    const dict = JSON.parse(readSource(join(resolve(rendererSrc, 'i18n', 'locales'), `${code}.json`)))
    localeDictionaries.push([code, dict])
    assert.equal(JSON.stringify(dict).includes('FatiaoAI'), false, `${code}.json must not contain FatiaoAI`)
    for (const key of accountKeys) {
      assert.ok(dict[key]?.includes('Fatiao AI'), `${code}.json ${key} must use Fatiao AI`)
      assert.equal(hasFatiaoAiBrand(dict[key]), true, `${code}.json ${key} must pass the Fatiao AI label helper`)
    }
  }
  // Negative control: mutate a real locale sectionTitle back to the superseded
  // brand and verify the value changed and the same helper rejects it.
  const [realCode, realDict] = localeDictionaries[localeDictionaries.length - 1]
  const realSectionTitle = realDict['oauth.fatiao.sectionTitle']
  assert.equal(hasFatiaoAiBrand(realSectionTitle), true, `${realCode}.json real sectionTitle must pass the helper`)
  realDict['oauth.fatiao.sectionTitle'] = 'FatiaoAI'
  assert.notEqual(
    realDict['oauth.fatiao.sectionTitle'],
    realSectionTitle,
    `${realCode}.json sectionTitle mutation must change the value`,
  )
  assert.equal(realDict['oauth.fatiao.sectionTitle'], 'FatiaoAI')
  assert.equal(
    hasFatiaoAiBrand(realDict['oauth.fatiao.sectionTitle']),
    false,
    'helper must reject the old FatiaoAI brand',
  )
})

const hasEndpoint = (src) => {
  const match = src.match(/const ERR_KEYS = new Set\(\[([\s\S]*?)\]\)/)
  return Boolean(match && match[1].includes("'E_MODEL_ENDPOINT'"))
}

await check('(6j) E_MODEL_ENDPOINT and connectSubscriptionHint are registered and localized in all 9 locales', async () => {
  const bridge = readSource(resolve(rendererSrc, 'hooks', 'useAgentBridge.ts'))
  const mutatedBridge = bridge.replace(/^\s*'E_MODEL_ENDPOINT',?\r?\n/m, '')
  assert.notEqual(mutatedBridge, bridge, 'negative control must mutate useAgentBridge.ts by removing E_MODEL_ENDPOINT')
  assert.equal(hasEndpoint(bridge), true, 'E_MODEL_ENDPOINT must be registered in ERR_KEYS')
  assert.equal(hasEndpoint(mutatedBridge), false, 'ERR_KEYS check must reject E_MODEL_ENDPOINT when removed')

  const { BUILTIN_LOCALE_IDS, MESSAGE_KEYS, t } = await import('../i18n/i18n.ts')
  const locales = ['zh', 'en', 'zh-hant', 'ja', 'ko', 'ru', 'vi', 'ar', 'es']
  assert.deepEqual([...BUILTIN_LOCALE_IDS], locales, 'built-in locale set must stay all 9 locales')
  const expected = {
    'chat.err.E_MODEL_ENDPOINT': {
      zh: '模型服务地址不正确。请检查服务地址，或联系管理员。',
      en: 'The model service address is incorrect. Check the address or contact your administrator.',
    },
    'oauth.sharing.connectSubscriptionHint': {
      zh: '还没有可共享的订阅。请在下方登录支持共享的第三方订阅。',
      en: 'No subscription is available to share. Sign in to a supported third-party subscription below.',
    },
  }
  const keys = Object.keys(expected)
  const jsonLocales = ['zh-hant', 'ja', 'ko', 'ru', 'vi', 'ar', 'es']
  const dicts = new Map(
    jsonLocales.map((code) => [
      code,
      JSON.parse(readSource(join(resolve(rendererSrc, 'i18n', 'locales'), `${code}.json`))),
    ]),
  )
  const hasLocalizedCopy = (dict, key) =>
    typeof dict[key] === 'string' && dict[key].trim().length > 0 && dict[key] !== key
  for (const key of keys) {
    assert.equal(MESSAGE_KEYS.has(key), true, `${key} must be registered in MESSAGE_KEYS`)
    for (const locale of locales) {
      const value = t(locale, key)
      assert.ok(typeof value === 'string' && value.trim().length > 0 && value !== key, `${locale} ${key} must resolve to copy`)
      if (locale === 'zh' || locale === 'en') {
        assert.equal(value, expected[key][locale], `${locale} ${key} must match the required copy`)
      } else {
        assert.equal(hasLocalizedCopy(dicts.get(locale), key), true, `${locale}.json ${key} copy is missing`)
        assert.equal(value, dicts.get(locale)[key], `${locale} ${key} must resolve from its own locale dictionary`)
        assert.notEqual(value, expected[key].en, `${locale} ${key} must not fall back to English`)
      }
    }
  }
  // Real missing-key negative control: delete a key from a shipped locale payload
  // and verify the same presence guard rejects it (not just a synthetic string).
  const ru = dicts.get('ru')
  const probeKey = keys[1]
  assert.equal(hasLocalizedCopy(ru, probeKey), true, 'ru payload must contain the probe key before mutation')
  const ruWithMissingKey = { ...ru }
  delete ruWithMissingKey[probeKey]
  assert.equal(hasLocalizedCopy(ruWithMissingKey, probeKey), false, 'missing-key guard must reject a deleted key')
})

// ── Summary ────────────────────────────────────────────────────────────────

console.log(`\nwebUi.selfcheck.mjs: ${passed} passed / ${failed} failed`)
if (failed > 0) {
  for (const failure of failures) console.log(`  - ${failure}`)
  process.exit(1)
}
process.exit(0)
