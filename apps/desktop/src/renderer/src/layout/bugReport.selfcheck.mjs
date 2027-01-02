#!/usr/bin/env node
/**
 * Report-a-bug entry selfcheck.
 *
 * Run:
 *   node --import tsx apps/desktop/src/renderer/src/layout/bugReport.selfcheck.mjs
 *
 * Why this gate exists:
 *   The three "Report a Bug" entry points (rail, About, error boundary) must open
 *   the public GitHub new-issue page with a localized static template, must never
 *   attach local logs/chats/errors, and must never auto-submit. The native Electron
 *   external-link bridge wins exactly once; a rejected/throwing native call is
 *   swallowed and never re-routed through `window.open` (one click, one page).
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { installTsHooks } from '../../../../scripts/selfcheckHarness.mjs'

installTsHooks()

const here = dirname(fileURLToPath(import.meta.url))
const read = (...parts) => readFileSync(join(here, ...parts), 'utf8')

const {
  BUG_REPORT_REPO,
  BUG_REPORT_BASE_URL,
  BUG_REPORT_LABEL,
  buildBugReportBody,
  buildBugReportUrl,
  openBugReport,
} = await import('./bugReport.ts')
const { assertOpenExternalUrl } = await import('../../../../src/main/agent/modelAuth.ts')

const tick = () => new Promise((resolve) => setTimeout(resolve, 10))

let passed = 0
let failed = 0
function check(cond, label) {
  if (cond) {
    passed++
    console.log(`PASS: ${label}`)
  } else {
    failed++
    console.error(`FAIL: ${label}`)
  }
}

// ── 1. URL builder across all 9 built-in locales + BCP-47 tags ──────────────
const LOCALIZED = {
  zh: {
    button: '反馈 Bug',
    desc: '前往 GitHub 提交问题反馈，不会自动附带本地日志或会话内容。',
    stepsHeading: '复现步骤',
    stepsHint: '请按顺序列出触发该问题的操作步骤。',
    expectedHeading: '预期结果',
    expectedHint: '请描述你期望发生的结果。',
    actualHeading: '实际结果',
    actualHint: '请描述实际发生的结果。',
  },
  en: {
    button: 'Report a Bug',
    desc: 'Open GitHub Issues to report a problem. Local logs and chats are not attached automatically.',
    stepsHeading: 'Steps to Reproduce',
    stepsHint: 'List the steps that trigger this issue.',
    expectedHeading: 'Expected Result',
    expectedHint: 'Describe what you expected to happen.',
    actualHeading: 'Actual Result',
    actualHint: 'Describe what actually happened.',
  },
  'zh-hant': {
    stepsHeading: '重現步驟',
    stepsHint: '請依序列出觸發此問題的操作步驟。',
    expectedHeading: '預期結果',
    expectedHint: '請描述你預期發生的結果。',
    actualHeading: '實際結果',
    actualHint: '請描述實際發生的結果。',
  },
  ja: {
    stepsHeading: '再現手順',
    stepsHint: 'この問題が発生する操作手順を順に記載してください。',
    expectedHeading: '期待される結果',
    expectedHint: '本来どう動作することを期待していたか記載してください。',
    actualHeading: '実際の結果',
    actualHint: '実際に起きた結果を記載してください。',
  },
  ko: {
    stepsHeading: '재현 단계',
    stepsHint: '이 문제가 발생하는 절차를 순서대로 적어 주세요.',
    expectedHeading: '예상 결과',
    expectedHint: '원래 기대했던 동작이나 결과를 적어 주세요.',
    actualHeading: '실제 결과',
    actualHint: '실제로 발생한 결과를 적어 주세요.',
  },
  ru: {
    stepsHeading: 'Шаги для воспроизведения',
    stepsHint: 'Опишите по шагам, как воспроизвести проблему.',
    expectedHeading: 'Ожидаемый результат',
    expectedHint: 'Опишите, какое поведение вы ожидали.',
    actualHeading: 'Фактический результат',
    actualHint: 'Опишите, что произошло на самом деле.',
  },
  vi: {
    stepsHeading: 'Các bước tái hiện',
    stepsHint: 'Liệt kê theo thứ tự các bước gây ra lỗi này.',
    expectedHeading: 'Kết quả mong đợi',
    expectedHint: 'Mô tả kết quả bạn mong đợi sẽ xảy ra.',
    actualHeading: 'Kết quả thực tế',
    actualHint: 'Mô tả kết quả thực tế đã xảy ra.',
  },
  ar: {
    stepsHeading: 'خطوات إعادة الإنتاج',
    stepsHint: 'اذكر بالترتيب الخطوات التي تؤدي إلى حدوث هذه المشكلة.',
    expectedHeading: 'النتيجة المتوقعة',
    expectedHint: 'صِف النتيجة التي كنت تتوقع حدوثها.',
    actualHeading: 'النتيجة الفعلية',
    actualHint: 'صِف ما حدث فعليًا.',
  },
  es: {
    stepsHeading: 'Pasos para reproducir',
    stepsHint: 'Enumera paso a paso cómo reproducir este problema.',
    expectedHeading: 'Resultado esperado',
    expectedHint: 'Describe qué esperabas que ocurriera.',
    actualHeading: 'Resultado real',
    actualHint: 'Describe qué ocurrió realmente.',
  },
}

check(BUG_REPORT_REPO === 'haoyiyin/fatiaoagent', 'repo constant is haoyiyin/fatiaoagent')
check(
  BUG_REPORT_BASE_URL === 'https://github.com/haoyiyin/fatiaoagent/issues/new',
  'base URL is the public repo new-issue page',
)
check(BUG_REPORT_LABEL === 'bug', 'label constant is bug')

const NON_CJK_LOCALES = new Set(['en', 'ko', 'ru', 'vi', 'ar', 'es'])
for (const [locale, copy] of Object.entries(LOCALIZED)) {
  const rawUrl = buildBugReportUrl(locale)
  const url = new URL(rawUrl)
  const body = url.searchParams.get('body') ?? ''
  check(
    url.origin + url.pathname === 'https://github.com/haoyiyin/fatiaoagent/issues/new',
    `${locale}: URL origin+pathname is the new-issue page`,
  )
  check(url.searchParams.get('labels') === 'bug', `${locale}: URL prefills labels=bug`)
  check(
    body.includes(`### ${copy.stepsHeading}`) &&
      body.includes(`<!-- ${copy.stepsHint} -->`) &&
      body.includes(`### ${copy.expectedHeading}`) &&
      body.includes(`<!-- ${copy.expectedHint} -->`) &&
      body.includes(`### ${copy.actualHeading}`) &&
      body.includes(`<!-- ${copy.actualHint} -->`),
    `${locale}: localized headings and hints are in the body`,
  )
  check(body.includes('1. ') && body.includes('2. '), `${locale}: body has reproduction list placeholders`)
  check(body === buildBugReportBody(locale), `${locale}: buildBugReportBody matches URL body`)
  let decodedOk = false
  try {
    decodedOk = decodeURIComponent(rawUrl).length > 0
  } catch {
    decodedOk = false
  }
  check(
    !/%(?![0-9A-Fa-f]{2})/.test(rawUrl) && decodedOk,
    `${locale}: encoded URL has no malformed percent escapes`,
  )
  check(rawUrl.length < 1500, `${locale}: URL length is below 1500 (${rawUrl.length})`)
  check(assertOpenExternalUrl(rawUrl), `${locale}: URL passes assertOpenExternalUrl`)
  check(url.username === '' && url.password === '', `${locale}: URL embeds no credentials`)
  if (NON_CJK_LOCALES.has(locale)) {
    check(!/[\u3400-\u9fff]/.test(body), `${locale}: body contains no CJK characters`)
  }
  if (copy.button) {
    check(body.length > 0 && copy.desc.length > 0, `${locale}: localized UI copy exists`)
  }
}

// BCP-47 tags normalize onto the shipped locale dictionaries.
check(buildBugReportBody('zh-CN') === buildBugReportBody('zh'), 'zh-CN folds to zh template')
check(buildBugReportBody('zh-TW') === buildBugReportBody('zh-hant'), 'zh-TW folds to zh-hant template')
check(buildBugReportBody('en-US') === buildBugReportBody('en'), 'en-US folds to en template')
check(buildBugReportBody('unknown-locale') === buildBugReportBody('en'), 'unknown locale falls back to en template')

// ── 2. Opener behavior: native once, no fallback after failure ──────────────
{
  const calls = []
  const windowCalls = []
  let boundThis = null
  const api = {
    modelAuthOAuthOpenExternal(url) {
      boundThis = this
      calls.push(url)
      return Promise.resolve()
    },
  }
  globalThis.window = {
    api,
    open: (...args) => {
      windowCalls.push(args)
      return {}
    },
  }
  try {
    openBugReport({ locale: 'zh' })
    check(calls.length === 1, 'native external-link API is invoked synchronously exactly once')
    check(calls[0] === buildBugReportUrl('zh'), 'native opener receives the report URL')
    check(boundThis === api, 'native opener is invoked with window.api as this')
    check(windowCalls.length === 0, 'no fallback window.open when native API exists')
    await tick()
  } finally {
    delete globalThis.window
  }

  let unhandled = 0
  const onUnhandled = () => {
    unhandled++
  }
  process.on('unhandledRejection', onUnhandled)
  const rejects = []
  let threw = false
  globalThis.window = {
    api: { modelAuthOAuthOpenExternal: () => Promise.reject(new Error('native denied')) },
    open: (...args) => {
      rejects.push(args)
      return {}
    },
  }
  try {
    openBugReport({ locale: 'en' })
  } catch {
    threw = true
  }
  await tick()
  process.off('unhandledRejection', onUnhandled)
  delete globalThis.window
  check(!threw, 'rejecting native opener does not throw out of the click handler')
  check(unhandled === 0, 'rejecting native opener has no unhandled rejection')
  check(rejects.length === 0, 'NEG: rejecting native opener never falls back to window.open')

  let syncThrows = false
  let syncWindowOpens = 0
  globalThis.window = {
    api: {
      modelAuthOAuthOpenExternal: () => {
        throw new Error('bridge closed')
      },
    },
    open: () => {
      syncWindowOpens++
      return {}
    },
  }
  try {
    openBugReport({ locale: 'en' })
  } catch {
    syncThrows = true
  }
  delete globalThis.window
  check(!syncThrows, 'synchronously throwing native opener is swallowed')
  check(syncWindowOpens === 0, 'NEG: sync-throwing native opener never falls back to window.open')

  // Missing native opener falls back synchronously once with safe features.
  const fallbackCalls = []
  globalThis.window = {
    api: {},
    open: (...args) => {
      fallbackCalls.push(args)
      return {}
    },
  }
  try {
    openBugReport({ locale: 'ja' })
    check(fallbackCalls.length === 1, 'missing native opener falls back to window.open once')
    check(
      fallbackCalls[0]?.length === 3 &&
        fallbackCalls[0][0] === buildBugReportUrl('ja') &&
        fallbackCalls[0][1] === '_blank' &&
        fallbackCalls[0][2] === 'noopener,noreferrer',
      'fallback window.open receives url, _blank, noopener,noreferrer',
    )
  } finally {
    delete globalThis.window
  }

  // Also when window.api itself is absent, window.open still works.
  let apiAbsentOpens = 0
  globalThis.window = {
    open: () => {
      apiAbsentOpens++
      return {}
    },
  }
  try {
    openBugReport({ locale: 'zh' })
  } finally {
    delete globalThis.window
  }
  check(apiAbsentOpens === 1, 'missing window.api still uses window.open fallback')

  // Popup-blocked / throwing window.open stays silent.
  let popupThrow = false
  globalThis.window = {
    open: () => {
      throw new Error('popup blocked')
    },
  }
  try {
    openBugReport({ locale: 'en' })
  } catch {
    popupThrow = true
  } finally {
    delete globalThis.window
  }
  check(!popupThrow, 'throwing/blocked window.open is swallowed')

  // Missing window.open method stays silent.
  let missingOpenThrow = false
  globalThis.window = {}
  try {
    openBugReport({ locale: 'en' })
  } catch {
    missingOpenThrow = true
  } finally {
    delete globalThis.window
  }
  check(!missingOpenThrow, 'missing window.open stays silent')

  // Absent window entirely stays silent.
  let absentWindowThrow = false
  try {
    openBugReport({ locale: 'en' })
  } catch {
    absentWindowThrow = true
  }
  check(!absentWindowThrow, 'absent window stays silent')
}

// ── 3. Privacy & no-auto-submit static checks ───────────────────────────────
const bugReportSrc = read('bugReport.ts')
const boundarySrc = read('GlobalErrorBoundary.tsx')

const BUG_REPORT_FORBIDDEN = [
  'fetch(',
  'XMLHttpRequest',
  'sendBeacon',
  'localStorage',
  'process.env',
  'navigator.userAgent',
  'os.platform',
  'os.homedir',
]
function bugReportPrivacyOk(src) {
  return BUG_REPORT_FORBIDDEN.every((needle) => !src.includes(needle))
}
check(bugReportPrivacyOk(bugReportSrc), 'bugReport.ts has no network/OS/user-data collection APIs')

function boundaryOpenCallsSafe(src) {
  const calls = [...src.matchAll(/openBugReport\(([^)]*)\)/g)]
  if (calls.length === 0) return false
  return calls.every((m) => {
    const args = m[1].trim()
    return args === '{ locale }' && !/\berror\b/.test(args) && !/componentStack/.test(args)
  })
}
check(
  boundaryOpenCallsSafe(boundarySrc) && boundarySrc.includes('openBugReport({ locale })'),
  'GlobalErrorBoundary calls openBugReport({ locale }) and passes no error/componentStack',
)
check(
  boundarySrc.includes('normalizeLocale(getCurrentLocale())') &&
    boundarySrc.includes('global.errorResetSettings') &&
    boundarySrc.includes('fatiao.settings.v1') &&
    boundarySrc.includes('location.reload()'),
  'GlobalErrorBoundary preserves locale normalization and reset escape hatch',
)

// ── 4. Source wiring + negative mutation controls ───────────────────────────
const railSrc = read('BotRail.tsx')
const aboutSrc = read('AboutSection.tsx')

function railReportBugOk(src) {
  if (!/import\s*\{[^}]*BugOutlined[^}]*\}\s*from\s*'@ant-design\/icons'/.test(src)) return false
  if (!/import\s*\{\s*openBugReport\s*\}\s*from\s*'\.\/bugReport'/.test(src)) return false
  const segStart = src.indexOf('ft-rail-seg--global')
  const footerStart = src.indexOf('ft-rail-footer')
  if (segStart < 0 || footerStart <= segStart) return false
  const seg = src.slice(segStart, footerStart)
  const settingsIdx = seg.indexOf("globalRow('settings', 'nav.settings'")
  const bugIdx = seg.indexOf('data-ft-action="report-bug"')
  if (settingsIdx < 0 || bugIdx < 0 || bugIdx <= settingsIdx) return false
  if (!seg.includes("railTip(\n          t(locale, 'nav.reportBug'),")) return false
  if (!seg.includes('className="ft-rail-btn"')) return false
  if (!seg.includes('role="button"')) return false
  if (!seg.includes('tabIndex={0}')) return false
  if (!seg.includes("aria-label={t(locale, 'nav.reportBug')}")) return false
  if (!seg.includes('onMouseDown={preventSidebarFocus}')) return false
  if (!seg.includes('onClick={() => openBugReport({ locale })}')) return false
  if (!seg.includes('onRowKeyDown(e)') || !seg.includes('sidebarRowKeyDown(e)')) return false
  if (!seg.includes('<BugOutlined />')) return false
  const divStart = seg.lastIndexOf('<div', bugIdx)
  const divEnd = seg.indexOf('</div>', bugIdx)
  if (divStart < 0 || divEnd < 0) return false
  const control = seg.slice(divStart, divEnd + '</div>'.length)
  if (/\btitle\s*=/.test(control)) return false
  return true
}
check(railReportBugOk(railSrc), 'BotRail mounts tooltipped report-bug control in the global segment')

function aboutReportBugOk(src) {
  if (!/import\s*\{[^}]*\bButton\b[^}]*\}\s*from\s*'antd'/.test(src)) return false
  if (!/import\s*\{[^}]*BugOutlined[^}]*\}\s*from\s*'@ant-design\/icons'/.test(src)) return false
  if (!/import\s*\{\s*openBugReport\s*\}\s*from\s*'\.\/bugReport'/.test(src)) return false
  const blockStart = src.indexOf('<div style={{ marginBottom: 24 }}>')
  const blockEnd = src.indexOf('</div>', blockStart)
  if (blockStart < 0 || blockEnd < 0) return false
  const block = src.slice(blockStart, blockEnd + '</div>'.length)
  return (
    block.includes('data-ft-report-bug="about"') &&
    block.includes('<BugOutlined />') &&
    block.includes("t(locale, 'nav.reportBug')") &&
    block.includes("t(locale, 'settings.about.reportBugDesc')") &&
    block.includes('onClick={() => openBugReport({ locale })}') &&
    src.includes("'settings.about.copyright'")
  )
}
check(aboutReportBugOk(aboutSrc), 'AboutSection renders report-bug button and privacy note')

function boundaryReportBugOk(src) {
  if (!/import\s*\{[^}]*BugOutlined[^}]*\}\s*from\s*'@ant-design\/icons'/.test(src)) return false
  if (!/import\s*\{\s*openBugReport\s*\}\s*from\s*'\.\/bugReport'/.test(src)) return false
  if (!src.includes("const reportBugText = t(locale, 'nav.reportBug')")) return false
  return (
    src.includes('data-ft-report-bug="error-boundary"') &&
    src.includes('<BugOutlined />') &&
    src.includes('{reportBugText}') &&
    src.includes('onClick={() => openBugReport({ locale })}') &&
    src.includes('data-ft-global-reset-settings="1"')
  )
}
check(boundaryReportBugOk(boundarySrc), 'GlobalErrorBoundary renders report-bug button in Result extra')

// Negative mutation controls (each must make the matching predicate go red).
const mutatedRailNoAction = railSrc.replace('data-ft-action="report-bug"', '')
check(mutatedRailNoAction !== railSrc, 'NEG setup: stripping data-ft-action changes BotRail source')
check(!railReportBugOk(mutatedRailNoAction), 'NEG: stripping data-ft-action makes rail predicate fail')

const mutatedBugFetch = `${bugReportSrc}\nconst leaked = fetch('https://example.invalid')\n`
check(mutatedBugFetch !== bugReportSrc, 'NEG setup: adding fetch changes bugReport.ts source')
check(!bugReportPrivacyOk(mutatedBugFetch), 'NEG: raw fetch( makes privacy predicate fail')

const mutatedRailTitle = railSrc.replace(
  'data-ft-action="report-bug"',
  'title="Report a Bug"\n            data-ft-action="report-bug"',
)
check(mutatedRailTitle !== railSrc, 'NEG setup: adding native title changes BotRail source')
check(!railReportBugOk(mutatedRailTitle), 'NEG: native title= on rail control makes rail predicate fail')

const mutatedBoundaryError = boundarySrc.replace(
  'openBugReport({ locale })',
  'openBugReport({ locale, error, componentStack })',
)
check(mutatedBoundaryError !== boundarySrc, 'NEG setup: adding error to openBugReport changes source')
check(
  !boundaryOpenCallsSafe(mutatedBoundaryError),
  'NEG: passing error/componentStack makes boundary privacy predicate fail',
)

console.log(`\n${failed === 0 ? 'PASS' : 'FAIL'}: ${passed}/${passed + failed} checks passed`)
if (failed > 0) process.exit(1)
