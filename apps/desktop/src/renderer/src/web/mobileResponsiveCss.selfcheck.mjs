/**
 * web/mobileResponsiveCss.selfcheck.mjs — the mobile/tablet/landscape layout gate.
 *
 * why: the responsive stylesheet is the only thing standing between a 320px phone and
 *      a horizontally-scrolling desktop layout, but nothing at runtime asserts it. Three
 *      classes of regression have to be caught mechanically:
 *        (1) a `webMobile.css` rule that is NOT scoped to `html[data-runtime="web"]`
 *            silently restyles the Electron desktop app — the whole point of the split;
 *        (2) the mobile shell padding the SAME safe-area edge twice (shell + topbar),
 *            which is the dead band under the notch on iOS;
 *        (3) the per-bubble / per-session controls staying `opacity: 0` on touch
 *            devices, where there is no hover to reveal them.
 *      It also pins the viewport custom properties (`--ft-vvh`, `--ft-vvt`,
 *      `--ft-kb-inset`) in BOTH theme blocks and the flat markdown surfaces that
 *      `Markdown.tsx` renders (codeblock chrome, table scroller, image cap).
 *
 * Run (repo root):
 *   node --import tsx apps/desktop/src/renderer/src/web/mobileResponsiveCss.selfcheck.mjs
 * (plain `node` also works — this file only reads text.)
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const APP_CSS = resolve(HERE, '..', 'App.css')
const WEB_CSS = join(HERE, 'webMobile.css')

const appCssRaw = readFileSync(APP_CSS, 'utf8')
/** Raw text on purpose: hex colours / shadows are banned even inside comments. */
const webCssRaw = readFileSync(WEB_CSS, 'utf8')

let passed = 0
let failed = 0
const failures = []

function check(name, fn) {
  try {
    fn()
    passed++
    console.log(`PASS  ${name}`)
  } catch (e) {
    failed++
    const message = e && e.message ? e.message : String(e)
    failures.push(`${name}: ${message}`)
    console.log(`FAIL  ${name}: ${message}`)
  }
}

/* ── CSS rule scanner ─────────────────────────────────────────────────────────
   at-rules are containers: their bodies are scanned recursively and every inner
   rule keeps the chain of at-rule preludes it was declared under, so "is this rule
   inside the mobile block?" is answerable without a browser. */

const stripComments = (text) => text.replace(/\/\*[\s\S]*?\*\//g, '')
const squash = (text) => text.trim().replace(/\s+/g, ' ')

function parseRules(text, atRules = [], out = []) {
  const source = stripComments(text)
  let buf = ''
  let i = 0
  while (i < source.length) {
    const ch = source[i]
    if (ch === '{') {
      const prelude = squash(buf)
      buf = ''
      let depth = 1
      let j = i + 1
      while (j < source.length && depth > 0) {
        if (source[j] === '{') depth++
        else if (source[j] === '}') depth--
        j++
      }
      const body = source.slice(i + 1, j - 1)
      if (prelude.startsWith('@')) {
        parseRules(body, [...atRules, prelude], out)
      } else {
        out.push({ prelude, body, atRules })
      }
      i = j
      continue
    }
    if (ch === '}') {
      buf = ''
      i++
      continue
    }
    buf += ch
    i++
  }
  return out
}

/** Split a selector prelude on top-level commas (parens/quotes aware). */
function splitSelectors(prelude) {
  const parts = []
  let buf = ''
  let depth = 0
  let quote = null
  for (const ch of prelude) {
    if (quote) {
      buf += ch
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      buf += ch
      continue
    }
    if (ch === '(') depth++
    else if (ch === ')') depth--
    if (ch === ',' && depth === 0) {
      parts.push(squash(buf))
      buf = ''
      continue
    }
    buf += ch
  }
  if (squash(buf)) parts.push(squash(buf))
  return parts
}

const SCOPED = /^html\[data-runtime="web"\]/

/** Every selector that is NOT scoped to the web runtime. Returns the offenders. */
function unscopedSelectors(cssText) {
  const offenders = []
  for (const rule of parseRules(cssText)) {
    for (const selector of splitSelectors(rule.prelude)) {
      if (!SCOPED.test(selector)) offenders.push(selector)
    }
  }
  return offenders
}

const WEB_RULES = parseRules(webCssRaw)
const APP_RULES = parseRules(appCssRaw)

const appRulesFor = (selector) =>
  APP_RULES.filter((r) => splitSelectors(r.prelude).includes(selector))
const webRulesFor = (selector) => WEB_RULES.filter((r) => splitSelectors(r.prelude).includes(selector))
const bodyOf = (rules) => rules.map((r) => squash(r.body)).join(' | ')

/* ── (0) negative controls: the extractors must be able to fail ──────────── */

check('(0a) unscoped-selector detector flags a desktop rule and passes a scoped one', () => {
  const bad = '.ft-bubble { color: red; }\nhtml[data-runtime="web"] .ft-chat { padding: 0; }'
  assert.deepEqual(unscopedSelectors(bad), ['.ft-bubble'])
  const good = 'html[data-runtime="web"] .ft-bubble, html[data-runtime="web"] .ft-wrap { color: red; }'
  assert.deepEqual(unscopedSelectors(good), [])
  // A grouped rule with ONE unscoped member is still a desktop leak.
  assert.deepEqual(
    unscopedSelectors('html[data-runtime="web"] .a, .b { color: red; }'),
    ['.b'],
  )
})

check('(0b) rule scanner reaches rules nested inside @media blocks', () => {
  const rules = parseRules('@media (max-width: 768px) { .a { color: red; } }')
  assert.equal(rules.length, 1)
  assert.deepEqual(rules[0].atRules, ['@media (max-width: 768px)'])
  assert.equal(rules[0].prelude, '.a')
})

/* ── (1) App.css viewport tokens and markdown surfaces ──────────────────── */

const themeBlock = (selectorRe) => {
  const match = stripComments(appCssRaw).match(selectorRe)
  assert.ok(match, `theme block not found: ${selectorRe}`)
  return match[1]
}
const DARK_BLOCK = () => themeBlock(/:root\s*,\s*\[data-theme="dark"\]\s*\{([\s\S]*?)\n\}/)
const LIGHT_BLOCK = () => themeBlock(/\[data-theme="light"\]\s*\{([\s\S]*?)\n\}/)

check('(1a) App.css declares --ft-vvh / --ft-vvt / --ft-kb-inset in BOTH theme blocks', () => {
  const tokens = ['--ft-vvh', '--ft-vvt', '--ft-kb-inset']
  for (const [name, block] of [['dark', DARK_BLOCK()], ['light', LIGHT_BLOCK()]]) {
    for (const token of tokens) {
      assert.match(
        block,
        new RegExp(`${token}\\s*:`),
        `${token} missing from the ${name} theme block`,
      )
    }
  }
  // Negative control: dropping one declaration from the light block is caught.
  const brokenLight = LIGHT_BLOCK().replace(/--ft-kb-inset\s*:[^;]+;/, '')
  assert.equal(/--ft-kb-inset\s*:/.test(brokenLight), false)
})

check('(1b) App.css defines the flat markdown codeblock/table/image surfaces', () => {
  for (const selector of [
    '.ft-md-codeblock',
    '.ft-md-codeblock-header',
    '.ft-md-codeblock-copy',
    '.ft-md-table-wrap',
    '.ft-md-img',
  ]) {
    const rules = appRulesFor(selector)
    assert.ok(rules.length > 0, `${selector} is not defined in App.css`)
  }
  // Negative control: a renamed class no longer resolves.
  assert.deepEqual(appRulesFor('.ft-md-codeblock-scroll'), [])
})

check('(1c) markdown surfaces use token borders (no `Npx solid var(--ft-border)`)', () => {
  const bodies = bodyOf([
    ...appRulesFor('.ft-md-codeblock'),
    ...appRulesFor('.ft-md-codeblock-header'),
    ...appRulesFor('.ft-md-codeblock-copy'),
    ...appRulesFor('.ft-md-table-wrap'),
  ])
  assert.match(bodies, /border:\s*var\(--ft-border\)/, 'the flat 1px token border must come from the shorthand token')
  assert.equal(
    /border(?:-[a-z-]+)?\s*:\s*\d+px\s+(?:solid|dashed|dotted)\s+var\(--ft-border/.test(bodies),
    false,
    'border shorthand tokens must never be re-prefixed with a width/style',
  )
})

check('(1d) the table scroller wraps content instead of widening the bubble', () => {
  const wrap = webRulesFor('.ft-md-table-wrap')
  assert.deepEqual(wrap, [], 'table scroller must stay a global App.css rule, not a web-only one')
  const wrapRule = appRulesFor('.ft-md-table-wrap')[0]
  assert.match(wrapRule.body, /overflow-x:\s*auto/)
  assert.match(wrapRule.body, /max-width:\s*100%/)
  const tableRule = appRulesFor('.ft-bubble .ft-md .ft-md-table-wrap > table')[0]
  assert.ok(tableRule, 'inner table rule missing')
  assert.match(tableRule.body, /width:\s*max-content/)
})

/* ── (2) webMobile.css is 100% scoped to the web runtime ────────────────── */

check('(2a) every webMobile.css selector is scoped to html[data-runtime="web"]', () => {
  const offenders = unscopedSelectors(webCssRaw)
  assert.deepEqual(offenders, [], `unscoped selectors leak into Electron desktop: ${offenders.join(', ')}`)
})

check('(2b) webMobile.css contains no hex colour literal, even in comments', () => {
  const hits = webCssRaw.match(/#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})\b/g) || []
  assert.deepEqual(hits, [], `hex colour literals: ${hits.join(', ')}`)
  // Negative controls: the detector still sees the literal colours it bans.
  assert.ok('#fff'.match(/#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})\b/))
  assert.ok('#1a1a1a'.match(/#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})\b/))
})

check('(2c) webMobile.css never mentions box-shadow', () => {
  assert.equal(webCssRaw.includes('box-shadow'), false, 'flat surfaces only: no elevation on web rules')
  assert.equal('box-shadow: none'.includes('box-shadow'), true)
})

check('(2d) every var(--ft-*) used in webMobile.css is declared in App.css', () => {
  const declaredTokens = new Set(
    [...stripComments(appCssRaw).matchAll(/(--ft-[a-z0-9-]+)\s*:/g)].map((m) => m[1]),
  )
  const used = new Set(
    [...webCssRaw.matchAll(/var\(\s*(--ft-[a-z0-9-]+)/g)].map((m) => m[1]),
  )
  assert.ok(used.size > 0, 'expected webMobile.css to reference --ft-* tokens')
  const missing = [...used].filter((token) => !declaredTokens.has(token)).sort()
  assert.deepEqual(missing, [], `undeclared tokens: ${missing.join(', ')}`)
  // Negative control: an invented token is rejected by the same comparison.
  const invented = [...'x { color: var(--ft-not-real); }'.matchAll(/var\(\s*(--ft-[a-z0-9-]+)/g)].map((m) => m[1])
  assert.deepEqual(invented.filter((t) => !declaredTokens.has(t)), ['--ft-not-real'])
})

/* ── (3) breakpoint coverage ────────────────────────────────────────────── */

const mediaPreludes = [...new Set(WEB_RULES.flatMap((r) => r.atRules))]

check('(3a) the main mobile block folds compact landscape into one query', () => {
  const main = mediaPreludes.find((p) => p.startsWith('@media (max-width: 768px)'))
  assert.ok(main, 'no @media (max-width: 768px) block')
  assert.equal(main.startsWith('@media (max-width: 768px)'), true, 'marker must be the query prefix')
  assert.match(main, /max-height:\s*500px/, 'phone landscape (844x390) must inherit the mobile block')
  assert.match(main, /max-width:\s*1024px/, 'the landscape clause needs the width bound')
})

check('(3b) a dedicated compact-landscape block refines short viewports', () => {
  const block = mediaPreludes.find(
    (p) => /max-width:\s*1024px/.test(p) && /max-height:\s*500px/.test(p) && !p.includes('768px'),
  )
  assert.ok(block, 'missing @media (max-width: 1024px) and (max-height: 500px)')
  const rules = WEB_RULES.filter((r) => r.atRules.includes(block))
  assert.ok(rules.length >= 4, `compact-landscape block only has ${rules.length} rules`)
  assert.ok(
    rules.some((r) => splitSelectors(r.prelude).includes('html[data-runtime="web"] .ft-mobile-topbar')),
    'compact landscape must tighten the mobile topbar',
  )
})

check('(3c) a 360px ultra-narrow block exists and narrows the chat/composer', () => {
  const block = mediaPreludes.find((p) => /max-width:\s*360px/.test(p))
  assert.ok(block, 'missing @media (max-width: 360px)')
  const rules = WEB_RULES.filter((r) => r.atRules.includes(block))
  const narrowChat = rules.find((r) =>
    splitSelectors(r.prelude).includes('html[data-runtime="web"] .ft-chat-messages'),
  )
  assert.ok(narrowChat, '320px block must retune .ft-chat-messages')
  assert.match(narrowChat.body, /padding:\s*10px 6px 12px/)
})

check('(3d) the tablet block keeps a >500px height guard', () => {
  const block = mediaPreludes.find((p) => /min-width:\s*769px/.test(p))
  assert.ok(block, 'missing tablet block')
  assert.match(block, /min-height:\s*501px/, 'tablet block must not overlap compact landscape')
  const rules = WEB_RULES.filter((r) => r.atRules.includes(block))
  assert.ok(
    rules.some((r) => splitSelectors(r.prelude).includes('html[data-runtime="web"] .ft-sider') && /width:\s*200px/.test(r.body)),
    'tablet keeps the 200px sider',
  )
  assert.ok(
    rules.some((r) => splitSelectors(r.prelude).includes('html[data-runtime="web"] .ft-mobile-topbar') && /display:\s*none/.test(r.body)),
    'tablet hides the mobile topbar',
  )
  assert.ok(
    rules.some((r) => /max-width:\s*calc\(100vw - 32px\)/.test(r.body)),
    'tablet modals must stay inside the viewport',
  )
})

/* ── (4) safe areas are applied exactly once per edge ───────────────────── */

const mainMobileBlock = () => mediaPreludes.find((p) => p.startsWith('@media (max-width: 768px)'))
const rulesIn = (block) => WEB_RULES.filter((r) => r.atRules.includes(block))

check('(4a) mobile .ft-shell drops its own top/inline safe-area padding', () => {
  const block = mainMobileBlock()
  const shell = rulesIn(block).find((r) =>
    splitSelectors(r.prelude).includes('html[data-runtime="web"] .ft-shell'),
  )
  assert.ok(shell, 'mobile block must re-declare .ft-shell')
  assert.match(shell.body, /padding-top:\s*0/, '.ft-shell must zero padding-top in mobile mode')
  assert.equal(
    /env\(safe-area-inset-top\)/.test(shell.body),
    false,
    'shell must not re-apply the top inset the topbar owns',
  )
  assert.match(shell.body, /padding-inline:\s*0/, 'shell must zero the inline insets the topbar owns')
})

check('(4b) the mobile topbar is the single owner of the top + inline insets', () => {
  const block = mainMobileBlock()
  const topbar = rulesIn(block).find((r) =>
    splitSelectors(r.prelude).includes('html[data-runtime="web"] .ft-mobile-topbar'),
  )
  assert.ok(topbar, 'mobile topbar rule missing')
  assert.match(topbar.body, /padding-top:\s*env\(safe-area-inset-top\)/)
  assert.match(topbar.body, /min-height:\s*calc\(48px \+ env\(safe-area-inset-top\)\)/)
  assert.match(topbar.body, /padding-inline-start:\s*calc\(4px \+ env\(safe-area-inset-left\)\)/)
  assert.match(topbar.body, /padding-inline-end:\s*calc\(4px \+ env\(safe-area-inset-right\)\)/)
})

check('(4c) the composer owns the bottom inset and the dock no longer doubles it', () => {
  const block = mainMobileBlock()
  const rules = rulesIn(block)
  const composer = rules.find((r) =>
    splitSelectors(r.prelude).includes('html[data-runtime="web"] .ft-composer'),
  )
  assert.ok(composer, 'mobile composer rule missing')
  assert.match(
    composer.body,
    /padding:\s*8px calc\(8px \+ env\(safe-area-inset-right\)\) calc\(8px \+ env\(safe-area-inset-bottom\)\) calc\(8px \+ env\(safe-area-inset-left\)\)/,
    'composer must pad bottom AND both inline edges in one shorthand',
  )
  const dock = rules.find((r) =>
    splitSelectors(r.prelude).includes('html[data-runtime="web"] .ft-composer-dock-scroll'),
  )
  assert.ok(dock, 'composer dock rule missing')
  assert.match(dock.body, /padding-bottom:\s*0/)
  assert.equal(
    /env\(safe-area-inset-bottom\)/.test(dock.body),
    false,
    'the dock scroll must not re-apply the bottom inset',
  )
})

check('(4d) the drawer and output overlay carry their own viewport height', () => {
  const block = mainMobileBlock()
  const rules = rulesIn(block)
  const drawer = rules.find((r) =>
    splitSelectors(r.prelude).includes('html[data-runtime="web"] .ft-mobile-nav-drawer'),
  )
  assert.ok(drawer, 'mobile drawer rule missing')
  assert.match(drawer.body, /height:\s*var\(--ft-vvh, 100dvh\)/)
  assert.match(drawer.body, /max-height:\s*var\(--ft-vvh, 100dvh\)/)
  assert.match(drawer.body, /flex-direction:\s*row/)
  assert.match(drawer.body, /z-index:\s*81/)
  assert.match(drawer.body, /padding-inline-start:\s*env\(safe-area-inset-left\)/)

  const overlay = rules.find((r) =>
    splitSelectors(r.prelude).includes('html[data-runtime="web"] .ft-output-overlay'),
  )
  assert.ok(overlay, 'mobile output overlay rule missing')
  assert.match(overlay.body, /height:\s*var\(--ft-vvh, 100dvh\)\s*!important/)
  assert.match(overlay.body, /padding-top:\s*env\(safe-area-inset-top\)/)
  assert.match(overlay.body, /padding-bottom:\s*env\(safe-area-inset-bottom\)/)
})

/* ── (5) touch reachability ─────────────────────────────────────────────── */

check('(5a) .ft-bubble-actions is permanently reachable on touch', () => {
  const rule = webRulesFor('html[data-runtime="web"] .ft-bubble-actions').find((r) =>
    /opacity:\s*1\s*!important/.test(r.body),
  )
  assert.ok(rule, 'touch mode must force opacity: 1 !important on .ft-bubble-actions')
  assert.match(rule.body, /pointer-events:\s*auto\s*!important/)
})

check('(5b) per-session delete stays visible inside the mobile drawer', () => {
  const rule = webRulesFor(
    'html[data-runtime="web"] .ft-mobile-nav-drawer .ft-session-item .ft-session-delete',
  )[0]
  assert.ok(rule, 'drawer session delete rule missing')
  assert.match(rule.body, /pointer-events:\s*auto/)
  assert.match(rule.body, /min-width:\s*36px/)
  assert.match(rule.body, /min-height:\s*36px/)
})

check('(5c) a coarse-pointer fallback covers touch tablets wider than 768px', () => {
  const block = mediaPreludes.find((p) => /hover:\s*none/.test(p) && /pointer:\s*coarse/.test(p))
  assert.ok(block, 'missing @media (hover: none), (pointer: coarse)')
  const rules = WEB_RULES.filter((r) => r.atRules.includes(block))
  assert.ok(
    rules.some((r) => splitSelectors(r.prelude).includes('html[data-runtime="web"] .ft-bubble-actions')),
    'coarse-pointer block must release the bubble actions',
  )
  assert.ok(
    rules.some((r) => splitSelectors(r.prelude).includes('html[data-runtime="web"] .ft-session-item .ft-session-delete')),
    'coarse-pointer block must release the session delete control',
  )
})

check('(5d) the drawer close button is a 38px inline-flex target', () => {
  const rule = webRulesFor('html[data-runtime="web"] .ft-mobile-drawer-close')[0]
  assert.ok(rule, '.ft-mobile-drawer-close rule missing')
  assert.match(rule.body, /width:\s*38px/)
  assert.match(rule.body, /height:\s*38px/)
  assert.match(rule.body, /inset-inline-end:\s*6px/)
  assert.match(rule.body, /touch-action:\s*manipulation/)
})

check('(5e) the drawer brand row reserves the close-button gutter', () => {
  const rule = webRulesFor('html[data-runtime="web"] .ft-mobile-nav-drawer .ft-sidebar-brand')[0]
  assert.ok(rule, 'drawer brand row rule missing')
  assert.match(rule.body, /padding-inline-end:\s*46px/)
})

/* ── (6) soft keyboard refinements ─────────────────────────────────────── */

check('(6a) keyboard-open state is handled by a data attribute block', () => {
  const rules = WEB_RULES.filter((r) =>
    splitSelectors(r.prelude).some((s) => s.includes('[data-kb-open="1"]')),
  )
  assert.ok(rules.length >= 3, `expected several [data-kb-open="1"] rules, found ${rules.length}`)
  for (const rule of rules) {
    for (const selector of splitSelectors(rule.prelude)) {
      assert.match(
        selector,
        /^html\[data-runtime="web"\]\[data-kb-open="1"\]/,
        `keyboard rule must stay runtime-scoped: ${selector}`,
      )
    }
  }
  const notices = rules.find((r) =>
    splitSelectors(r.prelude).includes('html[data-runtime="web"][data-kb-open="1"] .ft-web-link-notices'),
  )
  assert.ok(notices, 'link notices must lift above the keyboard')
  assert.match(notices.body, /inset-block-end:\s*calc\(8px \+ var\(--ft-kb-inset, 0px\)\)/)

  const composer = rules.find((r) =>
    splitSelectors(r.prelude).includes('html[data-runtime="web"][data-kb-open="1"] .ft-composer'),
  )
  assert.ok(composer, 'composer must drop its bottom inset while the keyboard is open')
  assert.match(composer.body, /padding-bottom:\s*6px/)
})

check('(6b) the chip input is in the iOS 16px no-zoom rule', () => {
  const rule = WEB_RULES.find(
    (r) =>
      splitSelectors(r.prelude).includes('html[data-runtime="web"] .ft-composer-card .ft-composer-chip-input') &&
      /font-size:\s*16px/.test(r.body),
  )
  assert.ok(rule, '.ft-composer-card .ft-composer-chip-input must be covered by font-size: 16px')
  assert.ok(
    splitSelectors(rule.prelude).includes('html[data-runtime="web"] textarea'),
    'the no-zoom rule must still cover raw textareas',
  )
  // Negative control: the old selector list (no chip input) is rejected.
  const oldList = splitSelectors('html[data-runtime="web"] textarea, html[data-runtime="web"] .ft-composer-input')
  assert.equal(oldList.some((s) => s.includes('ft-composer-chip-input')), false)
})

/* ── (7) modal / bug-report surface coverage ──────────────────────────── */

check('(7a) modals are bounded by --ft-vvh and never exceed the viewport', () => {
  const block = mainMobileBlock()
  const rules = rulesIn(block)
  const content = rules.find((r) =>
    splitSelectors(r.prelude).includes('html[data-runtime="web"] .ant-modal-content'),
  )
  assert.ok(content, 'modal content rule missing')
  assert.match(content.body, /max-height:\s*calc\(var\(--ft-vvh, 100dvh\) - 16px\)/)
  assert.match(content.body, /overflow:\s*hidden/)
  const body = rules.find((r) => splitSelectors(r.prelude).includes('html[data-runtime="web"] .ant-modal-body'))
  assert.ok(body, 'modal body rule missing')
  assert.match(body.body, /overflow-y:\s*auto/)
  assert.match(body.body, /min-height:\s*0/)
  const wrap = rules.find((r) => splitSelectors(r.prelude).includes('html[data-runtime="web"] .ant-modal-wrap'))
  assert.ok(wrap, 'modal wrap rule missing')
  assert.match(wrap.body, /max-height:\s*var\(--ft-vvh, 100dvh\)/)
})

check('(7b) the bug-report footer wraps and keeps 40px buttons', () => {
  const block = mainMobileBlock()
  const rules = rulesIn(block)
  const footer = rules.find((r) => splitSelectors(r.prelude).includes('html[data-runtime="web"] .ft-bug-report-footer'))
  assert.ok(footer, '.ft-bug-report-footer rule missing')
  assert.match(footer.body, /flex-wrap:\s*wrap/)
  const receipt = rules.find((r) =>
    splitSelectors(r.prelude).includes('html[data-runtime="web"] .ft-bug-report-receipt-actions'),
  )
  assert.ok(receipt, '.ft-bug-report-receipt-actions rule missing')
  const buttons = rules.find((r) =>
    splitSelectors(r.prelude).includes('html[data-runtime="web"] .ft-bug-report-footer .ant-btn'),
  )
  assert.ok(buttons, 'bug-report footer buttons rule missing')
  assert.match(buttons.body, /min-height:\s*40px/)
  assert.match(buttons.body, /flex:\s*1 1 120px/)
})

/* ── (8) shell height comes from the visualViewport token ─────────────── */

check('(8a) the web root and shell bind their height to --ft-vvh', () => {
  const root = webRulesFor('html[data-runtime="web"] .ft-web-root')[0]
  assert.ok(root, '.ft-web-root rule missing')
  assert.match(root.body, /height:\s*var\(--ft-vvh, 100dvh\)\s*!important/)
  assert.match(root.body, /max-height:\s*var\(--ft-vvh, 100dvh\)\s*!important/)
  assert.match(root.body, /overflow:\s*hidden/)
  const shell = webRulesFor('html[data-runtime="web"] .ft-shell')[0]
  assert.ok(shell, 'base .ft-shell rule missing')
  assert.match(shell.body, /height:\s*100%/)
  assert.match(shell.body, /min-height:\s*0/)
  assert.match(shell.body, /box-sizing:\s*border-box/)
  const login = webRulesFor('html[data-runtime="web"] .ft-web-login-page')[0]
  assert.ok(login, 'login page rule missing')
  assert.match(login.body, /min-height:\s*var\(--ft-vvh, 100dvh\)/)
  assert.match(login.body, /padding-inline:\s*calc\(16px \+ env\(safe-area-inset-left\)\) calc\(16px \+ env\(safe-area-inset-right\)\)/)
})

check('(8b) the topbar title is a two-line-safe flex column', () => {
  const title = webRulesFor('html[data-runtime="web"] .ft-mobile-topbar-title')[0]
  assert.ok(title, 'topbar title rule missing')
  assert.match(title.body, /flex-direction:\s*column/)
  assert.match(title.body, /overflow:\s*hidden/)
  const text = webRulesFor('html[data-runtime="web"] .ft-mobile-topbar-title-text')[0]
  assert.ok(text, 'topbar title text rule missing')
  assert.match(text.body, /text-overflow:\s*ellipsis/)
  const subtitle = webRulesFor('html[data-runtime="web"] .ft-mobile-topbar-subtitle')[0]
  assert.ok(subtitle, 'topbar subtitle rule missing')
  assert.match(subtitle.body, /font-size:\s*11px/)
  assert.match(subtitle.body, /color:\s*var\(--ft-text-meta\)/)
})

check('(8c) required responsive markers survive in the raw text', () => {
  for (const marker of [
    'html[data-runtime="web"]',
    '@media (max-width: 768px)',
    '100dvh',
    'safe-area-inset',
    'font-size: 16px',
    '.ft-mobile-nav-drawer',
    '.ft-mobile-topbar',
    '.ft-web-login-',
    '.ft-web-dir-picker-',
    '.ft-output-overlay',
    '.ft-mobile-drawer-close',
    '.ft-composer-chip-input',
    '[data-kb-open="1"]',
  ]) {
    assert.ok(webCssRaw.includes(marker), `webMobile.css missing marker: ${marker}`)
  }
})

/* ── 9. composer height, bubble width, nav gutter, scroll affordance ────
 *
 * The desktop sheet sizes the composer chip input at min-height: 88px, and a
 * min-height beats any max-height — which is why the phone composer stayed
 * ~152px tall and clipped the conversation to one line on a 390px landscape
 * screen. The mobile sheet must therefore override min-height, not just
 * max-height. Same class of bug for the assistant column: capping BOTH the
 * wrapper and the response at 96% multiplied the shrink and produced a dead
 * right gutter. These assertions pin the numbers so neither regresses.
 */

/** Numeric px value of `prop` in a rule body (first match), or NaN. */
function pxValue(body, prop) {
  const m = body.match(new RegExp(`${prop}\\s*:\\s*([0-9.]+)px`))
  return m ? Number(m[1]) : Number.NaN
}

const ruleInBlock = (block, selector) =>
  WEB_RULES.filter((r) => r.atRules.includes(block)).find((r) =>
    splitSelectors(r.prelude).includes(selector),
  )

/** Same lookup restricted to the rule that actually declares `prop`: a selector can
    appear once in the no-zoom font rule and again in the sizing rule. */
const sizedRuleInBlock = (block, selector, prop) =>
  WEB_RULES.filter(
    (r) => r.atRules.includes(block) && splitSelectors(r.prelude).includes(selector),
  ).find((r) => new RegExp(`${prop}\\s*:`).test(r.body))

check('(9a) mobile block overrides the 88px composer min-height (not just max-height)', () => {
  const block = mainMobileBlock()
  const wrap = ruleInBlock(block, 'html[data-runtime="web"] .ft-composer-card .ft-composer-chip-wrap')
  assert.ok(wrap, 'mobile block must re-declare .ft-composer-card .ft-composer-chip-wrap')
  const wrapMin = pxValue(wrap.body, 'min-height')
  assert.equal(wrapMin, 44, `chip wrap min-height must be 44px, got ${wrapMin}`)
  assert.ok(wrapMin < 88, 'min-height must stay below the desktop 88px floor')

  const input = sizedRuleInBlock(
    block,
    'html[data-runtime="web"] .ft-composer-card .ft-composer-chip-input',
    'min-height',
  )
  assert.ok(input, 'mobile block must re-declare .ft-composer-card .ft-composer-chip-input')
  const inputMin = pxValue(input.body, 'min-height')
  assert.equal(inputMin, 44, `chip input min-height must be 44px, got ${inputMin}`)
  assert.ok(inputMin < 88, 'chip input min-height must not inherit the desktop 88px')
  assert.match(input.body, /max-height:\s*min\(28dvh, 140px\)/, 'mobile chip input must cap at min(28dvh, 140px)')
  assert.ok(
    splitSelectors(input.prelude).includes('html[data-runtime="web"] .ft-composer-card textarea.ft-composer-input'),
    'the raw composer textarea must be covered too',
  )
  // Negative control: the desktop floor is still detectable as a regression.
  assert.equal(pxValue('min-height: 88px;', 'min-height') < 88, false)
})

check('(9b) keyboard-open state compacts the composer card and input', () => {
  const kbRules = WEB_RULES.filter((r) => r.atRules.length === 0)
  const find = (selector) =>
    kbRules.find(
      (r) =>
        splitSelectors(r.prelude).includes(selector) && selector.startsWith('html[data-runtime="web"][data-kb-open="1"]'),
    )
  const card = find('html[data-runtime="web"][data-kb-open="1"] .ft-composer-card')
  assert.ok(card, '.ft-composer-card must be compacted while the keyboard is open')
  assert.match(card.body, /padding:\s*6px 8px 6px/)
  assert.match(card.body, /gap:\s*4px/)

  const wrap = find('html[data-runtime="web"][data-kb-open="1"] .ft-composer-card .ft-composer-chip-wrap')
  assert.ok(wrap, 'chip wrap must shrink while the keyboard is open')
  assert.equal(pxValue(wrap.body, 'min-height'), 36, 'keyboard-open chip wrap min-height must be 36px')

  const input = find('html[data-runtime="web"][data-kb-open="1"] .ft-composer-card .ft-composer-chip-input')
  assert.ok(input, 'chip input must shrink while the keyboard is open')
  assert.equal(pxValue(input.body, 'min-height'), 36, 'keyboard-open chip input min-height must be 36px')
  assert.match(input.body, /max-height:\s*min\(22dvh, 96px\)/, 'keyboard-open cap must be min(22dvh, 96px)')
})

check('(9c) compact landscape buys back vertical room for the conversation', () => {
  const block = mediaPreludes.find(
    (p) => /max-width:\s*1024px/.test(p) && /max-height:\s*500px/.test(p) && !p.includes('768px'),
  )
  assert.ok(block, 'missing compact-landscape block')
  const input = ruleInBlock(
    block,
    'html[data-runtime="web"] .ft-composer-card .ft-composer-chip-input',
  )
  assert.ok(input, 'compact landscape must re-declare the chip input')
  assert.equal(pxValue(input.body, 'min-height'), 34, 'landscape chip input min-height must be 34px')
  assert.equal(pxValue(input.body, 'max-height'), 60, 'landscape chip input max-height must be 60px')

  const messages = ruleInBlock(block, 'html[data-runtime="web"] .ft-chat-messages')
  assert.ok(messages, 'compact landscape must trim .ft-chat-messages padding')
  assert.equal(pxValue(messages.body, 'padding-top'), 8)
  assert.equal(pxValue(messages.body, 'padding-bottom'), 8)

  const card = ruleInBlock(block, 'html[data-runtime="web"] .ft-composer-card')
  assert.ok(card, 'compact landscape must compact the composer card')
  assert.match(card.body, /padding:\s*6px 8px 4px/)

  const outside = ruleInBlock(block, 'html[data-runtime="web"] .ft-composer-outside')
  assert.ok(outside, 'compact landscape must compact .ft-composer-outside')
  assert.equal(pxValue(outside.body, 'min-height'), 24)
})

check('(9d) assistant column uses the full width (no nested 96% shrink)', () => {
  const block = mainMobileBlock()
  const assistantWrap = ruleInBlock(block, 'html[data-runtime="web"] .ft-bubble-wrap-assistant')
  assert.ok(assistantWrap, '.ft-bubble-wrap-assistant rule missing')
  assert.match(assistantWrap.body, /max-width:\s*100%/, 'assistant wrapper must not be capped below 100%')
  assert.match(assistantWrap.body, /width:\s*100%/)

  const response = ruleInBlock(block, 'html[data-runtime="web"] .ft-assistant-response')
  assert.ok(response, '.ft-assistant-response rule missing')
  assert.match(response.body, /max-width:\s*100%/, 'assistant response must not be capped below 100%')
  assert.equal(
    /max-width:\s*(?:9[0-9]|[1-8][0-9])%/.test(response.body),
    false,
    'the assistant response must not be shrunk by a percentage max-width',
  )

  const userWrap = ruleInBlock(block, 'html[data-runtime="web"] .ft-bubble-wrap-user')
  assert.ok(userWrap, '.ft-bubble-wrap-user rule missing')
  assert.match(userWrap.body, /max-width:\s*92%/, 'the user bubble keeps its inset')

  const md = ruleInBlock(block, 'html[data-runtime="web"] .ft-assistant-response .ft-md')
  assert.ok(md, 'assistant markdown must drop its extra padding')
  assert.match(md.body, /padding:\s*0/)
  // Negative control: the doubled shrink is rejected by the same matcher.
  assert.ok(/max-width:\s*96%/.test('max-width: 96%;'))
})

check('(9e) the mobile drawer trims the session-row indent gutter', () => {
  const block = mainMobileBlock()
  const children = ruleInBlock(block, 'html[data-runtime="web"] .ft-mobile-nav-drawer .ft-group-children')
  assert.ok(children, '.ft-mobile-nav-drawer .ft-group-children rule missing')
  assert.equal(pxValue(children.body, 'margin-inline-start'), 6, 'group children indent must drop to 6px')
  assert.ok(
    pxValue(children.body, 'margin-inline-start') < pxValue('margin-inline-start: 20px;', 'margin-inline-start'),
    'the 20px desktop indent must be reduced, not repeated',
  )

  const item = ruleInBlock(block, 'html[data-runtime="web"] .ft-mobile-nav-drawer .ft-session-item')
  assert.ok(item, 'drawer session row rule missing')
  assert.equal(pxValue(item.body, 'min-height'), 44, 'touch row must stay 44px tall')
  assert.equal(pxValue(item.body, 'padding-inline-start'), 8, 'row start padding must drop to 8px')

  const narrowBlock = mediaPreludes.find((p) => /max-width:\s*360px/.test(p))
  const drawer = ruleInBlock(narrowBlock, 'html[data-runtime="web"] .ft-mobile-nav-drawer')
  assert.ok(drawer, '320px drawer width rule missing')
  assert.match(drawer.body, /width:\s*min\(88vw, 286px\)/, '320px drawer must leave a tap-out backdrop')
})

check('(9f) App.css gives the horizontal scrollers a thin scrollbar cue', () => {
  const tableWrap = appRulesFor('.ft-md-table-wrap')[0]
  assert.ok(tableWrap, '.ft-md-table-wrap rule missing')
  assert.match(tableWrap.body, /scrollbar-width:\s*thin/)
  assert.match(tableWrap.body, /scrollbar-color:\s*var\(--ft-border-color\)\s+transparent/)
  assert.match(tableWrap.body, /overflow-x:\s*auto/)

  const codePre = appRulesFor('.ft-bubble .ft-md .ft-md-codeblock > pre')[0]
  assert.ok(codePre, 'codeblock pre rule missing')
  assert.match(codePre.body, /scrollbar-width:\s*thin/)
  assert.match(codePre.body, /scrollbar-color:\s*var\(--ft-border-color\)\s+transparent/)
  assert.equal(/scrollbar-width:\s*thin/.test('scrollbar-width: auto;'), false)

  const thumb = appRulesFor('.ft-md-table-wrap::-webkit-scrollbar-thumb')[0]
  assert.ok(thumb, 'webkit thumb rule missing for the table scroller')
  assert.match(thumb.body, /background:\s*var\(--ft-border-color\)/)
  assert.match(thumb.body, /border-radius:\s*var\(--ft-radius-pill\)/)
  const bar = appRulesFor('.ft-md-table-wrap::-webkit-scrollbar')[0]
  assert.ok(bar, 'webkit scrollbar sizing rule missing for the table scroller')
  assert.equal(pxValue(bar.body, 'height'), 6)
  // Flat surfaces only: the cue must never reintroduce elevation.
  assert.equal(/box-shadow/.test(tableWrap.body + codePre.body + thumb.body), false)
})

/* ── 10. narrow-viewport / soft-keyboard regressions ──────────────────── */

const narrowBlock = () => mediaPreludes.find((p) => /max-width:\s*360px/.test(p))
const compactLandscapeBlock = () =>
  mediaPreludes.find(
    (p) => /max-width:\s*1024px/.test(p) && /max-height:\s*500px/.test(p) && !p.includes('768px'),
  )
const topLevelRule = (selector) =>
  WEB_RULES.find((r) => r.atRules.length === 0 && splitSelectors(r.prelude).includes(selector))

check('(10a) login gate scrolls inside --ft-vvh and compacts while the keyboard is open', () => {
  const login = webRulesFor('html[data-runtime="web"] .ft-web-login-page')[0]
  assert.ok(login, 'login page rule missing')
  assert.match(login.body, /min-height:\s*var\(--ft-vvh, 100dvh\)/)
  assert.match(login.body, /height:\s*var\(--ft-vvh, 100dvh\)/)
  assert.match(login.body, /max-height:\s*var\(--ft-vvh, 100dvh\)/)
  assert.match(login.body, /overflow-y:\s*auto/)
  assert.match(login.body, /-webkit-overflow-scrolling:\s*touch/)
  assert.match(login.body, /overscroll-behavior:\s*contain/)
  assert.match(login.body, /align-items:\s*flex-start/)
  assert.equal(/align-items:\s*center/.test(login.body), false, 'flex-start must replace center')
  assert.match(login.body, /position:\s*relative/)
  assert.match(login.body, /top:\s*var\(--ft-vvt, 0px\)/)
  assert.match(login.body, /padding-inline:\s*calc\(16px \+ env\(safe-area-inset-left\)\) calc\(16px \+ env\(safe-area-inset-right\)\)/)

  const card = webRulesFor('html[data-runtime="web"] .ft-web-login-card')[0]
  assert.ok(card, 'login card rule missing')
  assert.match(card.body, /margin:\s*auto 0/)
  assert.match(card.body, /flex-shrink:\s*0/)

  const kbPage = topLevelRule('html[data-runtime="web"][data-kb-open="1"] .ft-web-login-page')
  assert.ok(kbPage, 'keyboard-open login page rule missing')
  assert.match(kbPage.body, /padding-top:\s*12px/)
  assert.match(kbPage.body, /padding-bottom:\s*12px/)

  const kbCard = topLevelRule('html[data-runtime="web"][data-kb-open="1"] .ft-web-login-card')
  assert.ok(kbCard, 'keyboard-open login card rule missing')
  assert.match(kbCard.body, /padding:\s*16px/)
  assert.match(kbCard.body, /gap:\s*8px/)

  // Negative control: dropping the height cap no longer matches the vvh assertion.
  const broken = login.body.replace(/(^|\n)\s*height:\s*var\(--ft-vvh, 100dvh\);/, '$1')
  assert.equal(/^\s*height:\s*var\(--ft-vvh, 100dvh\);/m.test(broken), false)
  assert.equal(/^\s*height:\s*var\(--ft-vvh, 100dvh\);/m.test(login.body), true)
})

check('(10b) 320px composer toolbar stays single-row and soft keyboard hides chrome', () => {
  const narrow = narrowBlock()
  assert.ok(narrow, 'missing max-width: 360px block')
  const toolbar = ruleInBlock(narrow, 'html[data-runtime="web"] .ft-composer-toolbar')
  assert.ok(toolbar, 'narrow toolbar rule missing')
  assert.match(toolbar.body, /flex-wrap:\s*nowrap/)
  assert.match(toolbar.body, /gap:\s*4px/)

  const left = ruleInBlock(narrow, 'html[data-runtime="web"] .ft-composer-toolbar-left')
  assert.ok(left, 'narrow toolbar-left rule missing')
  assert.match(left.body, /flex:\s*0 0 auto/)
  assert.match(left.body, /flex-wrap:\s*nowrap/)
  assert.match(left.body, /gap:\s*2px/)

  const right = ruleInBlock(narrow, 'html[data-runtime="web"] .ft-composer-toolbar-right')
  assert.ok(right, 'narrow toolbar-right rule missing')
  assert.match(right.body, /flex:\s*1 1 0/)
  assert.match(right.body, /justify-content:\s*flex-end/)
  assert.match(right.body, /flex-wrap:\s*nowrap/)
  assert.match(right.body, /min-width:\s*0/)
  assert.match(right.body, /gap:\s*2px/)

  for (const selector of [
    'html[data-runtime="web"] .ft-composer-toolbar-btn.ant-btn',
    'html[data-runtime="web"] .ft-composer-toolbar-btn.ft-composer-mention.ant-btn',
    'html[data-runtime="web"] .ft-composer-card .ft-composer-send.ant-btn',
  ]) {
    const btn = ruleInBlock(narrow, selector)
    assert.ok(btn, `narrow button rule missing: ${selector}`)
    assert.equal(pxValue(btn.body, 'width'), 36)
    assert.equal(pxValue(btn.body, 'height'), 36)
    assert.equal(pxValue(btn.body, 'min-width'), 36)
    assert.equal(pxValue(btn.body, 'min-height'), 36)
  }

  const model = ruleInBlock(narrow, 'html[data-runtime="web"] .ft-composer-card .ft-composer-model')
  assert.ok(model, 'narrow model rule missing')
  assert.match(model.body, /flex:\s*0 1 auto/)
  assert.match(model.body, /min-width:\s*0/)
  assert.equal(pxValue(model.body, 'max-width'), 112)

  const modelTrigger = ruleInBlock(narrow, 'html[data-runtime="web"] .ft-model-picker-trigger')
  assert.ok(modelTrigger, 'narrow model picker trigger rule missing')
  assert.match(modelTrigger.body, /max-width:\s*100%/)
  assert.equal(pxValue(modelTrigger.body, 'min-height'), 36)
  assert.match(modelTrigger.body, /padding:\s*0 4px/)
  assert.match(modelTrigger.body, /gap:\s*4px/)

  const thinkingTrigger = ruleInBlock(narrow, 'html[data-runtime="web"] .ft-thinking-picker-trigger')
  assert.ok(thinkingTrigger, 'narrow thinking picker trigger rule missing')
  assert.equal(pxValue(thinkingTrigger.body, 'min-height'), 36)
  assert.equal(pxValue(thinkingTrigger.body, 'max-width'), 68)
  assert.match(thinkingTrigger.body, /padding:\s*0 4px/)
  assert.match(thinkingTrigger.body, /gap:\s*3px/)

  const main = mainMobileBlock()
  for (const selector of [
    'html[data-runtime="web"][data-kb-open="1"] .ft-composer-outside',
    'html[data-runtime="web"][data-kb-open="1"] .ft-chat-header',
  ]) {
    const rule = ruleInBlock(main, selector)
    assert.ok(rule, `keyboard chrome recovery rule missing: ${selector}`)
    assert.match(rule.body, /display:\s*none/)
  }

  // Negative controls: the old 138px cap and two-row wrap are rejected.
  assert.equal(/max-width:\s*138px/.test(model.body + modelTrigger.body), false)
  const wrapped = toolbar.body.replace(/flex-wrap:\s*nowrap/, 'flex-wrap: wrap')
  assert.equal(/flex-wrap:\s*nowrap/.test(wrapped), false)
})

check('(10c) settings tabs use one hidden-scrollbar scroller and compact narrow labels', () => {
  const main = mainMobileBlock()
  const scroller = ruleInBlock(main, 'html[data-runtime="web"] .ft-settings-panel .ft-slot-scroll-x')
  assert.ok(scroller, 'settings tab scroller rule missing')
  assert.match(scroller.body, /scrollbar-width:\s*none/)
  assert.match(scroller.body, /-webkit-overflow-scrolling:\s*touch/)

  const bar = ruleInBlock(main, 'html[data-runtime="web"] .ft-settings-panel .ft-slot-scroll-x::-webkit-scrollbar')
  assert.ok(bar, 'settings tab scrollbar pseudo rule missing')
  assert.match(bar.body, /display:\s*none/)

  const segmented = ruleInBlock(main, 'html[data-runtime="web"] .ft-settings-panel .ant-segmented')
  assert.ok(segmented, 'settings segmented override missing')
  assert.match(segmented.body, /max-width:\s*none/)
  assert.match(segmented.body, /overflow:\s*visible/)

  const genericSegmented = ruleInBlock(main, 'html[data-runtime="web"] .ant-segmented')
  assert.ok(genericSegmented, 'generic mobile segmented rule missing')
  assert.match(genericSegmented.body, /overflow-x:\s*auto/)
  assert.equal(/overflow:\s*visible/.test(genericSegmented.body), false)

  const label = ruleInBlock(main, 'html[data-runtime="web"] .ft-settings-panel .ant-segmented-item-label')
  assert.ok(label, 'mobile settings tab label rule missing')
  assert.equal(pxValue(label.body, 'min-height'), 36)

  const narrow = narrowBlock()
  const narrowLabel = ruleInBlock(narrow, 'html[data-runtime="web"] .ft-settings-panel .ant-segmented-item-label')
  assert.ok(narrowLabel, 'narrow settings tab label rule missing')
  assert.match(narrowLabel.body, /padding-inline:\s*7px/)
  assert.match(narrowLabel.body, /font-size:\s*12px/)
  assert.match(narrowLabel.body, /gap:\s*4px/)

  // Negative control: removing `overflow: visible` from the settings override fails.
  const broken = segmented.body.replace(/overflow:\s*visible;/, '')
  assert.equal(/overflow:\s*visible/.test(broken), false)
})

check('(10d) compact landscape keyboard-open compaction and non-shrinking topbar', () => {
  const compact = compactLandscapeBlock()
  assert.ok(compact, 'missing compact-landscape block')

  const composer = ruleInBlock(compact, 'html[data-runtime="web"][data-kb-open="1"] .ft-composer')
  assert.ok(composer, 'compact landscape keyboard composer rule missing')
  assert.equal(pxValue(composer.body, 'padding-top'), 4)
  assert.equal(pxValue(composer.body, 'padding-bottom'), 4)

  const card = ruleInBlock(compact, 'html[data-runtime="web"][data-kb-open="1"] .ft-composer-card')
  assert.ok(card, 'compact landscape keyboard card rule missing')
  assert.match(card.body, /padding:\s*4px 8px 4px/)
  assert.match(card.body, /gap:\s*2px/)

  const wrap = ruleInBlock(
    compact,
    'html[data-runtime="web"][data-kb-open="1"] .ft-composer-card .ft-composer-chip-wrap',
  )
  assert.ok(wrap, 'compact landscape keyboard chip wrap rule missing')
  assert.equal(pxValue(wrap.body, 'min-height'), 32)

  const input = ruleInBlock(
    compact,
    'html[data-runtime="web"][data-kb-open="1"] .ft-composer-card .ft-composer-chip-input',
  )
  assert.ok(input, 'compact landscape keyboard chip input rule missing')
  assert.equal(pxValue(input.body, 'min-height'), 32)
  assert.equal(pxValue(input.body, 'max-height'), 48)

  const jump = ruleInBlock(compact, 'html[data-runtime="web"][data-kb-open="1"] .ft-chat-jump-bottom')
  assert.ok(jump, 'compact landscape keyboard jump-bottom rule missing')
  assert.equal(pxValue(jump.body, 'bottom'), 6)
  assert.match(jump.body, /padding:\s*3px 10px/)
  assert.match(jump.body, /font-size:\s*12px/)

  const topbar = ruleInBlock(mainMobileBlock(), 'html[data-runtime="web"] .ft-mobile-topbar')
  assert.ok(topbar, 'mobile topbar rule missing')
  assert.match(topbar.body, /flex-shrink:\s*0/)

  // The compact-landscape keyboard overrides must win over the top-level ones.
  const topKbComposer = topLevelRule('html[data-runtime="web"][data-kb-open="1"] .ft-composer')
  assert.ok(topKbComposer, 'top-level keyboard composer rule missing')
  assert.ok(
    WEB_RULES.indexOf(composer) > WEB_RULES.indexOf(topKbComposer),
    'compact-landscape keyboard rules must appear after the top-level block',
  )

  // Negative control: dropping the compact padding-top restores the taller rule.
  const broken = composer.body.replace(/padding-top:\s*4px;/, '')
  assert.equal(pxValue(broken, 'padding-top') === 4, false)
})

check('(10e) --ft-vvt offsets the web root, login, drawer, overlay and modal wrap', () => {
  const root = webRulesFor('html[data-runtime="web"] .ft-web-root')[0]
  assert.ok(root, '.ft-web-root rule missing')
  assert.match(root.body, /position:\s*relative/)
  assert.match(root.body, /top:\s*var\(--ft-vvt, 0px\)/)

  const login = webRulesFor('html[data-runtime="web"] .ft-web-login-page')[0]
  assert.ok(login, 'login page rule missing')
  assert.match(login.body, /position:\s*relative/)
  assert.match(login.body, /top:\s*var\(--ft-vvt, 0px\)/)

  const main = mainMobileBlock()
  const backdrop = ruleInBlock(main, 'html[data-runtime="web"] .ft-mobile-drawer-backdrop')
  assert.ok(backdrop, 'mobile drawer backdrop rule missing')
  assert.match(backdrop.body, /position:\s*fixed/)
  assert.match(backdrop.body, /inset:\s*0/)
  assert.match(backdrop.body, /z-index:\s*80/)
  assert.match(backdrop.body, /inset-block-start:\s*var\(--ft-vvt, 0px\)/)
  assert.match(backdrop.body, /height:\s*var\(--ft-vvh, 100dvh\)/)

  const drawer = ruleInBlock(main, 'html[data-runtime="web"] .ft-mobile-nav-drawer')
  assert.ok(drawer, 'mobile nav drawer rule missing')
  assert.match(drawer.body, /inset-block-start:\s*var\(--ft-vvt, 0px\)/)
  assert.match(drawer.body, /inset-block-end:\s*auto/)
  assert.equal(/inset-block-start:\s*0\s*;/.test(drawer.body), false)

  const overlay = ruleInBlock(main, 'html[data-runtime="web"] .ft-output-overlay')
  assert.ok(overlay, 'mobile output overlay rule missing')
  assert.match(overlay.body, /inset-block-start:\s*var\(--ft-vvt, 0px\)\s*!important/)
  assert.match(overlay.body, /inset-inline:\s*0\s*!important/)
  assert.match(overlay.body, /inset-block-end:\s*auto\s*!important/)
  assert.equal(/inset\s*:\s*0\s*!important/.test(overlay.body), false)

  const modalWrap = ruleInBlock(main, 'html[data-runtime="web"] .ant-modal-wrap')
  assert.ok(modalWrap, 'mobile modal wrap rule missing')
  assert.match(modalWrap.body, /top:\s*var\(--ft-vvt, 0px\)/)

  // Negative controls: the old fixed-zero insets must no longer be present.
  assert.equal(/inset-block-start:\s*0\s*;/.test('inset-block-start: 0;'), true)
  assert.equal(/inset\s*:\s*0\s*!important/.test('inset: 0 !important;'), true)
  assert.equal(/inset-block-start:\s*var\(--ft-vvt, 0px\)/.test('inset-block-start: 0;'), false)
})

/* ── Summary ──────────────────────────────────────────────────────────── */

console.log(`\nmobileResponsiveCss.selfcheck.mjs: ${passed} passed / ${failed} failed`)
if (failed > 0) {
  for (const failure of failures) console.log(`  - ${failure}`)
  process.exit(1)
}
process.exit(0)
