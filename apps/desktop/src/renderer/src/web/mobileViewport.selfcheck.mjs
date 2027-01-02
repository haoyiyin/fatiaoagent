/**
 * why: Lane 1A mobile viewport, orientation, soft-keyboard (visualViewport) and
 *      mobile navigation shell gate. Pins the pure viewport classifiers, the
 *      keyboard inset math, and the static wiring that keeps the mobile drawer
 *      dismissible without adding global keyboard listeners or emoji.
 *
 * Run (repo root):
 *   node --import tsx apps/desktop/src/renderer/src/web/mobileViewport.selfcheck.mjs
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  COMPACT_LANDSCAPE_MAX_HEIGHT,
  COMPACT_LANDSCAPE_MAX_WIDTH,
  classifyViewport,
  isCompactLandscapeViewport,
  resolveViewportLayout,
} from './useViewportMode.ts'
import {
  KEYBOARD_INSET_THRESHOLD_PX,
  computeVisualViewportMetrics,
} from './useVisualViewport.ts'

const here = dirname(fileURLToPath(import.meta.url))
const read = (...parts) => readFileSync(resolve(here, ...parts), 'utf8')

let passed = 0
let failed = 0
const failures = []

function check(name, fn) {
  try {
    fn()
    passed += 1
    console.log(`PASS  ${name}`)
  } catch (error) {
    failed += 1
    const message = error && error.message ? error.message : String(error)
    failures.push(`${name}: ${message}`)
    console.log(`FAIL  ${name}: ${message}`)
  }
}

check('(1) classifyViewport keeps the 768/1024 breakpoints', () => {
  assert.equal(classifyViewport(320), 'mobile')
  assert.equal(classifyViewport(390), 'mobile')
  assert.equal(classifyViewport(430), 'mobile')
  assert.equal(classifyViewport(768), 'mobile')
  assert.equal(classifyViewport(769), 'tablet')
  assert.equal(classifyViewport(1024), 'tablet')
  assert.equal(classifyViewport(1025), 'desktop')
  assert.equal(classifyViewport(1440), 'desktop')
  assert.equal(COMPACT_LANDSCAPE_MAX_WIDTH, 1024)
  assert.equal(COMPACT_LANDSCAPE_MAX_HEIGHT, 500)
})

check('(2) isCompactLandscapeViewport requires wide, short, finite dimensions', () => {
  assert.equal(isCompactLandscapeViewport(844, 390), true)
  assert.equal(isCompactLandscapeViewport(667, 375), true)
  assert.equal(isCompactLandscapeViewport(932, 430), true)
  assert.equal(isCompactLandscapeViewport(1024, 500), true)
  assert.equal(isCompactLandscapeViewport(1024, 501), false)
  assert.equal(isCompactLandscapeViewport(1025, 400), false)
  assert.equal(isCompactLandscapeViewport(390, 844), false)
  assert.equal(isCompactLandscapeViewport(Number.NaN, 390), false)
  assert.equal(isCompactLandscapeViewport(844, Number.POSITIVE_INFINITY), false)
})

check('(3) resolveViewportLayout covers phone, tablet, desktop, portrait/landscape', () => {
  for (const [width, height] of [
    [320, 568],
    [390, 844],
    [430, 932],
  ]) {
    const layout = resolveViewportLayout(width, height)
    assert.equal(layout.viewport, 'mobile')
    assert.equal(layout.isMobile, true)
    assert.equal(layout.isTablet, false)
    assert.equal(layout.isDesktop, false)
    assert.equal(layout.orientation, 'portrait')
    assert.equal(layout.isLandscape, false)
    assert.equal(layout.isCompactHeight, false)
    assert.equal(layout.useDrawerNav, true)
    assert.equal(layout.width, width)
    assert.equal(layout.height, height)
  }

  for (const [width, height] of [
    [844, 390],
    [667, 375],
    [932, 430],
  ]) {
    const layout = resolveViewportLayout(width, height)
    assert.equal(layout.orientation, 'landscape')
    assert.equal(layout.isLandscape, true)
    assert.equal(layout.isCompactHeight, true)
    assert.equal(layout.useDrawerNav, true)
  }
  assert.equal(resolveViewportLayout(844, 390).viewport, 'tablet')
  assert.equal(resolveViewportLayout(667, 375).viewport, 'mobile')
  assert.equal(resolveViewportLayout(932, 430).viewport, 'tablet')

  const portraitTabletPhoneWidth = resolveViewportLayout(768, 1024)
  assert.equal(portraitTabletPhoneWidth.viewport, 'mobile')
  assert.equal(portraitTabletPhoneWidth.orientation, 'portrait')
  assert.equal(portraitTabletPhoneWidth.useDrawerNav, true)

  for (const [width, height] of [
    [820, 1180],
    [1024, 768],
  ]) {
    const layout = resolveViewportLayout(width, height)
    assert.equal(layout.viewport, 'tablet')
    assert.equal(layout.isTablet, true)
    assert.equal(layout.useDrawerNav, false)
  }
  assert.equal(resolveViewportLayout(820, 1180).orientation, 'portrait')
  assert.equal(resolveViewportLayout(1024, 768).orientation, 'landscape')
  assert.equal(resolveViewportLayout(1024, 768).isCompactHeight, false)

  const desktop = resolveViewportLayout(1440, 900)
  assert.equal(desktop.viewport, 'desktop')
  assert.equal(desktop.isDesktop, true)
  assert.equal(desktop.orientation, 'landscape')
  assert.equal(desktop.useDrawerNav, false)
})

check('(4) computeVisualViewportMetrics detects only a real soft keyboard inset', () => {
  assert.equal(KEYBOARD_INSET_THRESHOLD_PX, 100)

  assert.deepEqual(
    computeVisualViewportMetrics({ innerHeight: 844, visualHeight: 844, offsetTop: 0 }),
    { viewportHeight: 844, offsetTop: 0, keyboardInset: 0, keyboardOpen: false },
  )
  assert.deepEqual(
    computeVisualViewportMetrics({ innerHeight: 844, visualHeight: 780, offsetTop: 0 }),
    { viewportHeight: 780, offsetTop: 0, keyboardInset: 64, keyboardOpen: false },
  )
  assert.deepEqual(
    computeVisualViewportMetrics({ innerHeight: 844, visualHeight: 500, offsetTop: 0 }),
    { viewportHeight: 500, offsetTop: 0, keyboardInset: 344, keyboardOpen: true },
  )
  assert.deepEqual(
    computeVisualViewportMetrics({ innerHeight: 844, visualHeight: 500, offsetTop: 40 }),
    { viewportHeight: 500, offsetTop: 40, keyboardInset: 304, keyboardOpen: true },
  )
})

check('(5) computeVisualViewportMetrics handles missing/invalid visualViewport safely', () => {
  assert.deepEqual(
    computeVisualViewportMetrics({ innerHeight: 844 }),
    { viewportHeight: 844, offsetTop: 0, keyboardInset: 0, keyboardOpen: false },
  )
  assert.deepEqual(
    computeVisualViewportMetrics({ innerHeight: 844, visualHeight: Number.NaN, offsetTop: -20 }),
    { viewportHeight: 844, offsetTop: 0, keyboardInset: 0, keyboardOpen: false },
  )
  assert.deepEqual(
    computeVisualViewportMetrics({ innerHeight: 844, visualHeight: 0, offsetTop: 0 }),
    { viewportHeight: 844, offsetTop: 0, keyboardInset: 0, keyboardOpen: false },
  )
  const tiny = computeVisualViewportMetrics({ innerHeight: 844, visualHeight: 40, offsetTop: 0 })
  assert.equal(tiny.viewportHeight, 160)
  assert.equal(tiny.keyboardOpen, true)
})

const shellSrc = read('..', 'layout', 'AppShell.tsx')
const navSrc = read('MobileNavBar.tsx')
const viewportSrc = read('useViewportMode.ts')
const visualViewportSrc = read('useVisualViewport.ts')

check('(6) AppShell wires visualViewport sync, drawer nav, and keeps the bug-report gate', () => {
  assert.ok(shellSrc.includes('useVisualViewportSync(webMode)'))
  assert.ok(shellSrc.includes('const { useDrawerNav } = useViewportMode()'))
  assert.ok(shellSrc.includes('const mobileWeb = webMode && useDrawerNav'))
  assert.ok(shellSrc.includes("className={webMode ? 'ft-web-root' : undefined}"))
  assert.ok(shellSrc.includes("webMode ? '100dvh' : '100vh'"))
  const gate = /mobileWeb && mobileDrawerOpen && !bugReportOpen \?/
  assert.match(shellSrc, gate)
  assert.equal(gate.test(shellSrc.replace(gate, 'mobileWeb && mobileDrawerOpen ?')), false)
  assert.ok(shellSrc.includes('window.api?.platform ?? \'linux\''))
  assert.equal(/window\.api\.platform/.test(shellSrc), false)
})

check('(7) AppShell mobile drawer closes on onCreateBot and offers close/back affordances', () => {
  const drawerAt = shellSrc.indexOf('id="ft-mobile-nav-drawer"')
  assert.ok(drawerAt >= 0, 'mobile drawer id missing')
  const drawerSrc = shellSrc.slice(drawerAt)
  const createBot = /onCreateBot=\{\(\) => \{\s*setMobileDrawerOpen\(false\)\s*setCreateBotOpen\(true\)\s*\}\}/
  assert.match(drawerSrc, createBot)
  assert.equal(createBot.test(drawerSrc.replace('setMobileDrawerOpen(false)', '')), false)
  assert.ok(drawerSrc.includes('className="ft-mobile-drawer-close"'))
  assert.ok(drawerSrc.includes('<CloseOutlined />'))
  assert.ok(drawerSrc.includes('onMobileClose={() => setMobileDrawerOpen(false)}'))
  assert.ok(shellSrc.includes('showBack={mainView !== \'chat\'}'))
  assert.ok(shellSrc.includes('data-ft-mobile-back="1"') || navSrc.includes('data-ft-mobile-back="1"'))
  assert.ok(shellSrc.includes('onTouchStart={handleDrawerTouchStart}'))
  assert.ok(shellSrc.includes('onTouchMove={handleDrawerTouchMove}'))
  assert.ok(shellSrc.includes('onTouchEnd={handleDrawerTouchEnd}'))
})

check('(8) MobileNavBar supports showBack/onBack and mobile test hooks', () => {
  assert.ok(navSrc.includes('showBack?: boolean'))
  assert.ok(navSrc.includes('onBack?: () => void'))
  assert.ok(navSrc.includes('<ArrowLeftOutlined />'))
  assert.ok(navSrc.includes('data-ft-mobile-back="1"'))
  const backPattern = /showBack && onBack \?[\s\S]*?data-ft-mobile-back="1"/
  assert.match(navSrc, backPattern)
  assert.equal(backPattern.test(navSrc.replace('data-ft-mobile-back="1"', '')), false)
  for (const hook of [
    'data-ft-mobile-menu="1"',
    'data-ft-mobile-new-chat="1"',
    'data-ft-mobile-output="1"',
    'data-ft-mobile-title="1"',
  ]) {
    assert.ok(navSrc.includes(hook), `missing ${hook}`)
  }
  assert.ok(navSrc.includes('aria-expanded={drawerOpen}'))
  assert.ok(navSrc.includes('aria-controls="ft-mobile-nav-drawer"'))
})

check('(9) viewport/visualViewport modules wire dataset, CSS vars and focusin only', () => {
  assert.ok(viewportSrc.includes("root.dataset.viewport = layout.viewport"))
  assert.ok(viewportSrc.includes("root.dataset.orientation = layout.orientation"))
  assert.ok(viewportSrc.includes("root.dataset.compactHeight = '1'"))
  assert.ok(viewportSrc.includes("root.dataset.drawerNav = '1'"))
  assert.ok(viewportSrc.includes("window.addEventListener('orientationchange', handleChange)"))
  assert.ok(viewportSrc.includes("visualViewport?.addEventListener('resize', handleChange)"))
  assert.ok(viewportSrc.includes('isWebRuntime()'))

  assert.ok(visualViewportSrc.includes("root.style.setProperty('--ft-vvh'"))
  assert.ok(visualViewportSrc.includes("root.style.setProperty('--ft-vvt'"))
  assert.ok(visualViewportSrc.includes("root.style.setProperty('--ft-kb-inset'"))
  assert.ok(visualViewportSrc.includes("root.dataset.kbOpen = '1'"))
  assert.ok(visualViewportSrc.includes("document.addEventListener('focusin', onFocusIn)"))
  assert.ok(visualViewportSrc.includes("visualViewport?.addEventListener('resize', apply)"))
  assert.ok(visualViewportSrc.includes("visualViewport?.addEventListener('scroll', apply)"))
})

check('(10) web TS/TSX keeps zero document keydown listeners and zero emoji', () => {
  const keydownRe = /document\s*\.\s*addEventListener\s*\(\s*['"]keydown['"]/
  const emojiRe = /\p{Extended_Pictographic}/u
  const sources = {
    'useViewportMode.ts': viewportSrc,
    'useVisualViewport.ts': visualViewportSrc,
    'MobileNavBar.tsx': navSrc,
  }
  for (const [name, source] of Object.entries(sources)) {
    assert.equal(keydownRe.test(source), false, `${name} must not add a document keydown listener`)
    assert.equal(emojiRe.test(source), false, `${name} must not contain emoji`)
  }
  assert.equal(keydownRe.test("document.addEventListener('keydown', handler)"), true)
  assert.equal(emojiRe.test(String.fromCodePoint(0x1f600)), true)
})

console.log(`\nmobileViewport.selfcheck.mjs: ${passed} passed / ${failed} failed`)
if (failed > 0) {
  for (const failure of failures) console.log(`  - ${failure}`)
  process.exit(1)
}
process.exit(0)
