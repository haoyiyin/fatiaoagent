#!/usr/bin/env node
/**
 * chat/mobileMarkdownAndPopup.selfcheck.mjs
 *
 * Run:
 *   node --import tsx apps/desktop/src/renderer/src/chat/mobileMarkdownAndPopup.selfcheck.mjs
 *
 * Gate for mobile-friendly markdown blocks/tables, visualViewport-aware popup
 * placement, and responsive BugReportModal hooks. Covers:
 *   1. extractCodeBlockInfo (language + plain text + trailing newline trim)
 *   2. readEffectiveViewport (visualViewport shrink, fallback, NaN/0 safety)
 *   3. placePopupVertically (desktop flip, phone portrait with keyboard, landscape,
 *      and a negative control proving an unbounded maxHeight fails the bound)
 *   4. source guards on Markdown.tsx, ModelPicker.tsx, ThinkingLevelPicker.tsx and
 *      BugReportModal.tsx
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createElement } from 'react'
import { extractCodeBlockInfo } from './Markdown.tsx'
import {
  placePopupVertically,
  readEffectiveViewport,
} from './popupGeometry.ts'

const here = dirname(fileURLToPath(import.meta.url))
const read = (name) => readFileSync(join(here, name), 'utf8')

let passed = 0
let failed = 0
function check(name, condition) {
  if (condition) {
    passed++
    console.log(`ok   ${name}`)
  } else {
    failed++
    console.log(`FAIL ${name}`)
  }
}

/* ── 1. extractCodeBlockInfo ───────────────────────────────────────────────── */

const tsBlock = extractCodeBlockInfo(
  createElement('code', { className: 'language-typescript' }, 'const x = 1\nconst y = 2\n'),
)
check('extractCodeBlockInfo parses language-typescript', tsBlock.language === 'typescript')
check('extractCodeBlockInfo extracts multiline text and strips one trailing newline',
  tsBlock.code === 'const x = 1\nconst y = 2')

const bashBlock = extractCodeBlockInfo(
  createElement('code', { className: 'language-bash' }, ['pnpm install', '\n', 'pnpm build', '\n']),
)
check('extractCodeBlockInfo parses language-bash from nested node children',
  bashBlock.language === 'bash' && bashBlock.code === 'pnpm install\npnpm build')

const noLang = extractCodeBlockInfo(createElement('code', null, 'plain text'))
check('extractCodeBlockInfo returns an empty language when absent',
  noLang.language === '' && noLang.code === 'plain text')
check('extractCodeBlockInfo strips only ONE trailing newline',
  extractCodeBlockInfo('line1\nline2\n\n').code === 'line1\nline2\n')
check('extractCodeBlockInfo tolerates plain strings and empty children',
  extractCodeBlockInfo('hello\n').code === 'hello' &&
    extractCodeBlockInfo(null).code === '' &&
    extractCodeBlockInfo(undefined).language === '')

/* ── 2. readEffectiveViewport ──────────────────────────────────────────────── */

const portraitVp = readEffectiveViewport({
  innerWidth: 390,
  innerHeight: 844,
  visualViewport: { width: 390, height: 420, offsetTop: 12, offsetLeft: 3 },
})
check('readEffectiveViewport uses shrunk visualViewport height and offsets',
  portraitVp.width === 390 && portraitVp.height === 420 &&
    portraitVp.offsetTop === 12 && portraitVp.offsetLeft === 3)

const zoomedVp = readEffectiveViewport({
  innerWidth: 390,
  innerHeight: 844,
  visualViewport: { width: 500, height: 420 },
})
check('readEffectiveViewport caps width at innerWidth when visualViewport is wider',
  zoomedVp.width === 390 && zoomedVp.height === 420)

const noVv = readEffectiveViewport({ innerWidth: 1024, innerHeight: 768, visualViewport: null })
check('readEffectiveViewport falls back to innerWidth/innerHeight without visualViewport',
  noVv.width === 1024 && noVv.height === 768 && noVv.offsetTop === 0 && noVv.offsetLeft === 0)

const defaultVp = readEffectiveViewport(undefined)
const nullVp = readEffectiveViewport(null)
check('readEffectiveViewport defaults to 1280x800 when win is absent',
  defaultVp.width === 1280 && defaultVp.height === 800 &&
    nullVp.width === 1280 && nullVp.height === 800)

const vvOnly = readEffectiveViewport({
  visualViewport: { width: 500, height: 400 },
})
check('readEffectiveViewport uses vv dimensions when inner dimensions are unavailable',
  vvOnly.width === 500 && vvOnly.height === 400)

const garbageVp = readEffectiveViewport({
  innerWidth: NaN,
  innerHeight: 0,
  visualViewport: { width: 0, height: NaN, offsetTop: -5, offsetLeft: NaN },
})
check('readEffectiveViewport is NaN/0/negative safe',
  garbageVp.width === 1280 && garbageVp.height === 800 &&
    garbageVp.offsetTop === 0 && garbageVp.offsetLeft === 0)

/* ── 3. placePopupVertically ───────────────────────────────────────────────── */

const desktop = placePopupVertically({
  triggerTop: 760,
  triggerBottom: 796,
  measuredHeight: 300,
  minWantedHeight: 220,
  maxHeightCap: 360,
  viewportHeight: 900,
  viewportTop: 0,
  margin: 8,
  gap: 4,
  layoutViewportHeight: 900,
})
check('desktop: trigger near bottom flips above trigger with maxHeight <= 360',
  desktop.flip === true && desktop.top === 'auto' && desktop.bottom.endsWith('px') &&
    desktop.maxHeight <= 360 && desktop.maxHeight > 0)

const desktopBelow = placePopupVertically({
  triggerTop: 80,
  triggerBottom: 116,
  measuredHeight: 300,
  maxHeightCap: 360,
  viewportHeight: 900,
  viewportTop: 0,
  margin: 8,
  gap: 4,
  layoutViewportHeight: 900,
})
check('desktop: trigger near top stays below with an explicit top and auto bottom',
  desktopBelow.flip === false && desktopBelow.top !== 'auto' &&
    desktopBelow.bottom === 'auto' && desktopBelow.maxHeight <= 360)

const portrait = placePopupVertically({
  triggerTop: 360,
  triggerBottom: 400,
  measuredHeight: 300,
  minWantedHeight: 220,
  maxHeightCap: 360,
  viewportHeight: 420,
  viewportTop: 0,
  margin: 8,
  gap: 4,
  layoutViewportHeight: 844,
})
check('phone portrait with keyboard open: flips above trigger with maxHeight <= 348',
  portrait.flip === true && portrait.top === 'auto' &&
    portrait.maxHeight <= 348 && portrait.maxHeight <= 420)
check('phone portrait: bottom anchors against the layout viewport height',
  portrait.bottom === '488px')

const landscape = placePopupVertically({
  triggerTop: 320,
  triggerBottom: 356,
  measuredHeight: 240,
  minWantedHeight: 196,
  maxHeightCap: 360,
  viewportHeight: 390,
  viewportTop: 0,
  margin: 8,
  gap: 4,
  layoutViewportHeight: 390,
})
check('phone landscape 844x390: flips above trigger and maxHeight stays inside 390px',
  landscape.flip === true && landscape.top === 'auto' &&
    landscape.maxHeight > 0 && landscape.maxHeight <= 390 && landscape.maxHeight <= 360)

const panVp = placePopupVertically({
  triggerTop: 360,
  triggerBottom: 400,
  measuredHeight: 300,
  minWantedHeight: 220,
  maxHeightCap: 360,
  viewportHeight: 420,
  viewportTop: 100,
  margin: 8,
  gap: 4,
  layoutViewportHeight: 844,
})
check('phone portrait with panned viewportTop keeps maxHeight inside the visible pan area',
  panVp.flip === true && panVp.maxHeight <= 252)

const isBounded = (vertical, visibleHeight) =>
  Number.isFinite(vertical.maxHeight) && vertical.maxHeight > 0 && vertical.maxHeight <= visibleHeight
check('negative control: an unbounded maxHeight fails the visible-height bound',
  !isBounded({ ...portrait, maxHeight: 9999 }, 420) &&
    isBounded(portrait, 420) &&
    isBounded(landscape, 390))

/* ── 4. source guards ──────────────────────────────────────────────────────── */

const markdownSrc = read('Markdown.tsx')
const modelPickerSrc = read('ModelPicker.tsx')
const thinkingPickerSrc = read('ThinkingLevelPicker.tsx')
const bugReportModalSrc = readFileSync(join(here, '..', 'layout', 'BugReportModal.tsx'), 'utf8')

function markdownGuardFailures(src) {
  const failures = []
  for (const needle of [
    'export function extractCodeBlockInfo',
    'ft-md-codeblock',
    'data-ft-codeblock="1"',
    'ft-md-codeblock-copy',
    'data-ft-codeblock-copy="1"',
    'ft-md-table-wrap',
    'data-ft-table-wrap="1"',
    'ft-md-img',
    'loading="lazy"',
    'copyTextToClipboard',
    'normalizeLocale',
    "t(locale, 'chat.copy')",
    "t(locale, 'chat.copied')",
  ]) {
    if (!src.includes(needle)) failures.push(`missing ${needle}`)
  }
  if (src.includes('useSettings(')) failures.push('Markdown calls useSettings() (throws outside SettingsProvider)')
  if (src.includes('navigator.clipboard?.writeText')) failures.push('Markdown bypasses copyTextToClipboard')
  return failures
}
check('Markdown.tsx renders codeblock/table/img enhancements with plain-HTTP copy and no useSettings',
  markdownGuardFailures(markdownSrc).length === 0)

function pickerGuardFailures(src) {
  const failures = []
  if (!src.includes('readEffectiveViewport(window)')) failures.push('missing readEffectiveViewport(window)')
  if (!src.includes('placePopupVertically({')) failures.push('missing placePopupVertically call')
  if (!src.includes('visualViewport')) failures.push('missing visualViewport listeners')
  if (!src.includes("addEventListener('resize', place)")) failures.push('missing resize re-placement')
  if (!src.includes("addEventListener('scroll', place")) failures.push('missing scroll re-placement')
  if (!src.includes('window.visualViewport')) failures.push('visualViewport not read from window')
  return failures
}
check('ModelPicker.tsx uses effective viewport helpers and listens to visualViewport',
  pickerGuardFailures(modelPickerSrc).length === 0)
check('ThinkingLevelPicker.tsx uses effective viewport helpers and listens to visualViewport',
  pickerGuardFailures(thinkingPickerSrc).length === 0)
check('both pickers keep mousedown dismissal and add touchstart dismissal',
  modelPickerSrc.includes("document.addEventListener('mousedown'") &&
    modelPickerSrc.includes("document.addEventListener('touchstart'") &&
    thinkingPickerSrc.includes("document.addEventListener('mousedown'") &&
    thinkingPickerSrc.includes("document.addEventListener('touchstart'"))
check('both pickers keep position fixed and right auto on their portaled menus',
  modelPickerSrc.includes("position: 'fixed'") && modelPickerSrc.includes("right: 'auto'") &&
    thinkingPickerSrc.includes("position: 'fixed'") && thinkingPickerSrc.includes("right: 'auto'"))
check('ThinkingLevelPicker menu bounds height and scrolls when space is tight',
  thinkingPickerSrc.includes('maxHeight: vertical.maxHeight') &&
    thinkingPickerSrc.includes("overflowY: 'auto'"))

function bugReportGuardFailures(src) {
  const failures = []
  for (const needle of [
    'className="ft-bug-report-modal"',
    'var(--ft-vvh, 100dvh)',
    'ft-bug-report-footer',
    'ft-bug-report-receipt-actions',
    'width={560}',
    'open={open}',
    'destroyOnHidden',
    'centered',
    'maskClosable={!submitting}',
    'closable={!submitting}',
    'keyboard={!submitting}',
    'data-ft-bug-report-issue-link="1"',
    'data-ft-bug-report-open-issue="1"',
    'if (ok) setCopied(true)',
  ]) {
    if (!src.includes(needle)) failures.push(`missing ${needle}`)
  }
  if (src.includes('navigator.clipboard?.writeText')) failures.push('uses navigator.clipboard directly')
  if (/document\.addEventListener\(\s*['"]keydown/.test(src)) failures.push('adds a document keydown listener')
  return failures
}
check('BugReportModal.tsx has responsive hooks and preserves modal/receipt invariants',
  bugReportGuardFailures(bugReportModalSrc).length === 0)

check('negative control: markdown guard catches a missing table wrapper',
  markdownGuardFailures(markdownSrc.replaceAll('ft-md-table-wrap', 'ft-md-table-scroll')).length > 0)
check('negative control: bug-report guard catches width={560} removal',
  bugReportGuardFailures(bugReportModalSrc.replace('width={560}', 'width={480}')).length > 0)

console.log(`\nmobileMarkdownAndPopup selfcheck: ${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
