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

/* ── Summary ──────────────────────────────────────────────────────────── */

console.log(`\nmobileResponsiveCss.selfcheck.mjs: ${passed} passed / ${failed} failed`)
if (failed > 0) {
  for (const failure of failures) console.log(`  - ${failure}`)
  process.exit(1)
}
process.exit(0)
