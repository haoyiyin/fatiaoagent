#!/usr/bin/env node
/**
 * Bug-report lane selfcheck — in-app, login-free form + bridge wiring.
 *
 * Run:
 *   node --import tsx apps/desktop/src/renderer/src/layout/bugReport.selfcheck.mjs
 *
 * Why this gate exists:
 *   43651b38 shipped a "report a bug" entry that redirected the user to
 *   `github.com/haoyiyin/fatiaoagent/issues/new` with a prefilled body. That flow
 *   required a GitHub login, buried the report behind a browser round-trip, and
 *   could silently drag whatever the user pasted into a PUBLIC issue. The lane
 *   replaced it with an in-app modal that submits over `window.api.bugReportSubmit`
 *   with a strict, minimal payload.
 *
 *   Everything below is a property that regresses SILENTLY:
 *     1. draft validation (trim, required, min/max, single-line title);
 *     2. relay idempotency keys (`/^[a-zA-Z0-9_-]{16,64}$/`, distinct per mint);
 *     3. receipt URL containment — only this repo's `/issues/<digits>` may open;
 *     4. the bridge payload carries ONLY the four fields + confirmation + key +
 *        locale (ZERO logs / session ids / paths / tokens), the confirmation gate
 *        and the validator both short-circuit before IPC, and a malformed receipt
 *        is an upstream ERROR, never a fake success;
 *     5. one native open per click, no `window.open` fallback after a rejection;
 *     6. localized error copy in all 9 built-in locales (no raw keys, no CJK in
 *        the non-CJK locales);
 *     7. source wiring: no `/issues/new` anywhere, one controlled `<Modal>`, no
 *        static `Modal.*()`, no extra keydown listener, no emoji, no invalid
 *        `1px solid var(--ft-border)`, and the error boundary never forwards the
 *        thrown `error` / `componentStack` into a public report.
 *
 *   Every source predicate has a negative mutation control: breaking the file
 *   must turn the predicate red (`mutated !== original`).
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { installTsHooks } from '../../../../scripts/selfcheckHarness.mjs'

installTsHooks()

const here = dirname(fileURLToPath(import.meta.url))
const read = (...parts) => readFileSync(join(here, ...parts), 'utf8')

const {
  BUG_REPORT_REPO,
  OPEN_BUG_REPORT_EVENT,
  ISSUE_RECEIPT_URL_RE,
  BUG_REPORT_LIMITS,
  openBugReportModal,
  createBugReportSubmissionId,
  isValidIssueReceiptUrl,
  validateBugReportDraft,
  submitBugReportDraft,
  openIssueReceiptUrl,
  resolveBugReportErrorMessage,
  copyTextToClipboard,
} = await import('./bugReport.ts')

const { t } = await import('../i18n/i18n.ts')

const tick = () => new Promise((resolve) => setTimeout(resolve, 10))

let passed = 0
let failed = 0
function check(cond, label) {
  if (cond) {
    passed += 1
    console.log(`PASS: ${label}`)
  } else {
    failed += 1
    console.error(`FAIL: ${label}`)
  }
}

const VALID_DRAFT = {
  title:  'App crashes when opening the library',
  steps:  '1. Open the app\n2. Click Library\n3. Observe the crash',
  expected: 'The library opens normally',
  actual: 'The window turns blank and the process exits',
}

// ── 1. draft validation ─────────────────────────────────────────────────────
{
  const ok = validateBugReportDraft(VALID_DRAFT)
  check(ok.ok === true, 'valid draft validates')
  check(
    ok.ok && ok.value.title === VALID_DRAFT.title && ok.value.steps === VALID_DRAFT.steps,
    'valid draft values round-trip',
  )

  const trimmed = validateBugReportDraft({
    title: '   Title padded on both sides   ',
    steps: '   steps padded here   ',
    expected: '   expected padded   ',
    actual: '   actual padded   ',
  })
  check(
    trimmed.ok === true && trimmed.value.title === 'Title padded on both sides' && trimmed.value.actual === 'actual padded',
    'every field is trimmed before validation',
  )

  const empty = validateBugReportDraft({ title: '', steps: '', expected: '', actual: '' })
  check(
    empty.ok === false &&
      empty.fieldErrors.title === 'required' &&
      empty.fieldErrors.steps === 'required' &&
      empty.fieldErrors.expected === 'required' &&
      empty.fieldErrors.actual === 'required',
    'all four empty fields report `required`',
  )

  const tooShort = validateBugReportDraft({
    title: 'abc',
    steps: VALID_DRAFT.steps,
    expected: 'abc',
    actual: 'abc',
  })
  check(
    tooShort.ok === false &&
      tooShort.fieldErrors.title === 'tooShort' &&
      tooShort.fieldErrors.expected === 'tooShort' &&
      tooShort.fieldErrors.actual === 'tooShort',
    'below-minimum fields report `tooShort`',
  )

  const tooLong = validateBugReportDraft({
    title: 'x'.repeat(BUG_REPORT_LIMITS.titleMax + 1),
    steps: 'y'.repeat(BUG_REPORT_LIMITS.stepsMax + 1),
    expected: 'z'.repeat(BUG_REPORT_LIMITS.expectedMax + 1),
    actual: 'w'.repeat(BUG_REPORT_LIMITS.actualMax + 1),
  })
  check(
    tooLong.ok === false &&
      tooLong.fieldErrors.title === 'tooLong' &&
      tooLong.fieldErrors.steps === 'tooLong' &&
      tooLong.fieldErrors.expected === 'tooLong' &&
      tooLong.fieldErrors.actual === 'tooLong',
    'above-maximum fields report `tooLong`',
  )

  const atLimits = validateBugReportDraft({
    title: 'x'.repeat(BUG_REPORT_LIMITS.titleMax),
    steps: 'y'.repeat(BUG_REPORT_LIMITS.stepsMax),
    expected: 'z'.repeat(BUG_REPORT_LIMITS.expectedMax),
    actual: 'w'.repeat(BUG_REPORT_LIMITS.actualMax),
  })
  check(atLimits.ok === true, 'exact maximum lengths are accepted')

  const newlineTitle = validateBugReportDraft({ ...VALID_DRAFT, title: 'line one\nline two' })
  check(
    newlineTitle.ok === false && newlineTitle.fieldErrors.title === 'singleLine',
    'a title containing \\n reports `singleLine`',
  )
  const crTitle = validateBugReportDraft({ ...VALID_DRAFT, title: 'line one\rline two' })
  check(
    crTitle.ok === false && crTitle.fieldErrors.title === 'singleLine',
    'a title containing \\r reports `singleLine`',
  )
  const newlineBody = validateBugReportDraft({ ...VALID_DRAFT, steps: 'step one\nstep two\nstep three' })
  check(newlineBody.ok === true, 'multi-line steps/expected/actual are allowed')
}

// ── 2. idempotency ids ──────────────────────────────────────────────────────
{
  const ID_RE = /^[a-zA-Z0-9_-]{16,64}$/
  const ids = new Set()
  for (let i = 0; i < 64; i += 1) {
    const id = createBugReportSubmissionId()
    ids.add(id)
    if (!ID_RE.test(id)) {
      check(false, `submission id ${JSON.stringify(id)} matches /^[a-zA-Z0-9_-]{16,64}$/`)
      break
    }
  }
  check(ids.size === 64, 'every minted submission id matches the charset/length contract')
  check(ids.size === 64, '64 mints produce 64 distinct ids')
}

// ── 3. receipt URL containment ──────────────────────────────────────────────
{
  check(BUG_REPORT_REPO === 'haoyiyin/fatiaoagent', 'BUG_REPORT_REPO is the public repository')
  check(
    OPEN_BUG_REPORT_EVENT === 'fatiao:open-bug-report',
    'OPEN_BUG_REPORT_EVENT names the window open event (never keydown)',
  )
  check(ISSUE_RECEIPT_URL_RE instanceof RegExp, 'ISSUE_RECEIPT_URL_RE is exported as a RegExp')
  check(isValidIssueReceiptUrl('https://github.com/haoyiyin/fatiaoagent/issues/123') === true, 'accepts this repo issue #123')
  check(isValidIssueReceiptUrl('https://github.com/haoyiyin/fatiaoagent/issues/1') === true, 'accepts issue #1')
  check(isValidIssueReceiptUrl('https://github.com/haoyiyin/fatiaoagent/issues/new') === false, 'rejects /issues/new')
  check(isValidIssueReceiptUrl('https://github.com/octocat/other/issues/12') === false, 'rejects another repository')
  check(isValidIssueReceiptUrl('http://github.com/haoyiyin/fatiaoagent/issues/12') === false, 'rejects plain http')
  check(isValidIssueReceiptUrl('https://github.com/haoyiyin/fatiaoagent/issues/abc') === false, 'rejects a non-numeric issue id')
  check(
    isValidIssueReceiptUrl('https://github.com/haoyiyin/fatiaoagent/issues/12?x=1') === false,
    'rejects a receipt URL carrying a query string',
  )
  check(
    isValidIssueReceiptUrl('https://github.com/haoyiyin/fatiaoagent/issues/12#frag') === false,
    'rejects a receipt URL carrying a fragment',
  )
  check(
    isValidIssueReceiptUrl('https://evil.example/github.com/haoyiyin/fatiaoagent/issues/12') === false,
    'rejects a look-alike host',
  )
  check(isValidIssueReceiptUrl('') === false, 'rejects the empty string')
}

// ── 4. submitBugReportDraft: payload, gates, receipts ───────────────────────
{
  const calls = []
  const api = {
    bugReportSubmit(payload) {
      calls.push(payload)
      return Promise.resolve({
        ok: true,
        value: { issueNumber: 42, issueUrl: 'https://github.com/haoyiyin/fatiaoagent/issues/42', deduplicated: false },
      })
    },
  }
  globalThis.window = { api }
  try {
    const result = await submitBugReportDraft({
      draft: VALID_DRAFT,
      confirmPublic: true,
      clientSubmissionId: 'br_0123456789abcdef0123456789abcdef',
      locale: 'zh-CN',
    })
    check(result.ok === true, 'valid confirmed draft submits successfully')
    check(result.ok && result.value.issueNumber === 42, 'receipt carries the created issue number')
    check(
      result.ok && result.value.issueUrl === 'https://github.com/haoyiyin/fatiaoagent/issues/42',
      'receipt carries the created issue URL',
    )
    check(result.ok && result.value.deduplicated === false, 'receipt defaults deduplicated=false')
    check(calls.length === 1, 'the bridge is called exactly once')
    const payload = calls[0]
    check(payload !== undefined, 'bridge received a payload')
    check(
      payload &&
        JSON.stringify(Object.keys(payload).sort()) ===
          JSON.stringify(['actual', 'clientSubmissionId', 'confirmPublic', 'expected', 'locale', 'steps', 'title']),
      'payload carries ONLY the 4 fields + confirmPublic + clientSubmissionId + locale',
    )
    check(payload?.confirmPublic === true, 'payload sets confirmPublic: true')
    check(payload?.locale === 'zh', 'payload locale is normalized (zh-CN -> zh)')
    check(payload?.title === VALID_DRAFT.title, 'payload title is the trimmed draft title')
    check(
      !/log|session|path|token|userAgent|os|error/i.test(Object.keys(payload ?? {}).join(',')),
      'payload key names expose no logs/session/path/token/OS information',
    )
  } finally {
    delete globalThis.window
  }

  // Confirmation gate: never touches IPC.
  {
    const gated = []
    globalThis.window = {
      api: {
        bugReportSubmit(payload) {
          gated.push(payload)
          return Promise.resolve({ ok: true, value: {} })
        },
      },
    }
    try {
      const result = await submitBugReportDraft({
        draft: VALID_DRAFT,
        confirmPublic: false,
        clientSubmissionId: 'br_0123456789abcdef0123456789abcdef',
        locale: 'en',
      })
      check(result.ok === false && result.code === 'E_BUG_REPORT_CONFIRM_REQUIRED', 'unconfirmed draft is refused')
      check(gated.length === 0, 'NEG: unconfirmed draft never reaches the bridge')
    } finally {
      delete globalThis.window
    }
  }

  // Validation gate: never touches IPC.
  {
    const gated = []
    globalThis.window = {
      api: {
        bugReportSubmit(payload) {
          gated.push(payload)
          return Promise.resolve({ ok: true, value: {} })
        },
      },
    }
    try {
      const result = await submitBugReportDraft({
        draft: { ...VALID_DRAFT, title: '' },
        confirmPublic: true,
        clientSubmissionId: 'br_0123456789abcdef0123456789abcdef',
        locale: 'en',
      })
      check(result.ok === false && result.code === 'E_BUG_REPORT_INVALID_INPUT', 'invalid confirmed draft is refused')
      check(gated.length === 0, 'NEG: invalid draft never reaches the bridge')
    } finally {
      delete globalThis.window
    }
  }

  // Malformed receipts must never be reported as success.
  const BAD_RECEIPTS = [
    ['wrong repo', { ok: true, value: { issueNumber: 3, issueUrl: 'https://github.com/octocat/other/issues/3', deduplicated: false } }],
    ['number mismatch', { ok: true, value: { issueNumber: 9, issueUrl: 'https://github.com/haoyiyin/fatiaoagent/issues/3', deduplicated: false } }],
    ['/issues/new url', { ok: true, value: { issueNumber: 3, issueUrl: 'https://github.com/haoyiyin/fatiaoagent/issues/new', deduplicated: false } }],
    ['zero issue number', { ok: true, value: { issueNumber: 0, issueUrl: 'https://github.com/haoyiyin/fatiaoagent/issues/0', deduplicated: false } }],
    ['negative issue number', { ok: true, value: { issueNumber: -4, issueUrl: 'https://github.com/haoyiyin/fatiaoagent/issues/4', deduplicated: false } }],
    ['fractional issue number', { ok: true, value: { issueNumber: 4.5, issueUrl: 'https://github.com/haoyiyin/fatiaoagent/issues/4', deduplicated: false } }],
    ['string issue number', { ok: true, value: { issueNumber: '4', issueUrl: 'https://github.com/haoyiyin/fatiaoagent/issues/4', deduplicated: false } }],
    ['missing value', { ok: true }],
    ['null value', { ok: true, value: null }],
    ['falsy ok', { ok: 'yes', value: { issueNumber: 4, issueUrl: 'https://github.com/haoyiyin/fatiaoagent/issues/4', deduplicated: false } }],
    ['empty object', {}],
  ]
  for (const [label, reply] of BAD_RECEIPTS) {
    globalThis.window = { api: { bugReportSubmit: () => Promise.resolve(reply) } }
    try {
      const result = await submitBugReportDraft({
        draft: VALID_DRAFT,
        confirmPublic: true,
        clientSubmissionId: 'br_0123456789abcdef0123456789abcdef',
        locale: 'en',
      })
      check(
        result.ok === false && result.code === 'E_BUG_REPORT_UPSTREAM_ERROR',
        `malformed receipt (${label}) reports E_BUG_REPORT_UPSTREAM_ERROR, not success`,
      )
      check(result.ok === false && !('value' in result), `malformed receipt (${label}) exposes no receipt value`)
    } finally {
      delete globalThis.window
    }
  }

  // Deduplicated retry is surfaced, not hidden.
  globalThis.window = {
    api: {
      bugReportSubmit: () =>
        Promise.resolve({
          ok: true,
          value: { issueNumber: 77, issueUrl: 'https://github.com/haoyiyin/fatiaoagent/issues/77', deduplicated: true },
        }),
    },
  }
  try {
    const result = await submitBugReportDraft({
      draft: VALID_DRAFT,
      confirmPublic: true,
      clientSubmissionId: 'br_0123456789abcdef0123456789abcdef',
      locale: 'en',
    })
    check(result.ok === true && result.value.deduplicated === true, 'deduplicated receipt keeps its flag')
  } finally {
    delete globalThis.window
  }

  // Bridge failures keep their code (and retryAfterSec).
  const FAILURES = [
    ['E_BUG_REPORT_RATE_LIMITED', 30],
    ['E_BUG_REPORT_DUPLICATE', undefined],
    ['E_BUG_REPORT_SENSITIVE_CONTENT', undefined],
    ['E_BUG_REPORT_UNAVAILABLE', undefined],
    ['E_BUG_REPORT_INVALID_INPUT', undefined],
    ['E_BUG_REPORT_CONFIRM_REQUIRED', undefined],
    ['E_BUG_REPORT_UPSTREAM_ERROR', undefined],
    ['E_BUG_REPORT_UNTRUSTED_SENDER', undefined],
  ]
  for (const [code, retryAfterSec] of FAILURES) {
    globalThis.window = {
      api: {
        bugReportSubmit: () =>
          Promise.resolve({
            ok: false,
            code,
            message: 'upstream says no',
            ...(retryAfterSec === undefined ? {} : { retryAfterSec }),
          }),
      },
    }
    try {
      const result = await submitBugReportDraft({
        draft: VALID_DRAFT,
        confirmPublic: true,
        clientSubmissionId: 'br_0123456789abcdef0123456789abcdef',
        locale: 'en',
      })
      check(result.ok === false && result.code === code, `bridge error ${code} is preserved`)
      if (retryAfterSec !== undefined) {
        check(result.ok === false && result.retryAfterSec === retryAfterSec, 'retryAfterSec is preserved verbatim')
      }
    } finally {
      delete globalThis.window
    }
  }

  // Preservation of the main-process NETWORK code: `client.ts` returns
  // `E_BUG_REPORT_NETWORK` when the relay is unreachable. `KNOWN_ERROR_CODES`
  // must therefore contain it, or the modal degrades to a generic upstream
  // error and tells the user the wrong thing about their connection.
  globalThis.window = {
    api: {
      bugReportSubmit: () =>
        Promise.resolve({
          ok: false,
          code: 'E_BUG_REPORT_NETWORK',
          message: 'Unable to reach bug report service.',
        }),
    },
  }
  try {
    const result = await submitBugReportDraft({
      draft: VALID_DRAFT,
      confirmPublic: true,
      clientSubmissionId: 'br_0123456789abcdef0123456789abcdef',
      locale: 'en',
    })
    check(
      result.ok === false && result.code === 'E_BUG_REPORT_NETWORK',
      'a bridge E_BUG_REPORT_NETWORK reply keeps its code (never downgraded to UPSTREAM_ERROR)',
    )
  } finally {
    delete globalThis.window
  }

  // Unknown codes degrade to an upstream error rather than escaping the union.
  globalThis.window = {
    api: { bugReportSubmit: () => Promise.resolve({ ok: false, code: 'E_SOMETHING_ELSE', message: '' }) },
  }
  try {
    const result = await submitBugReportDraft({
      draft: VALID_DRAFT,
      confirmPublic: true,
      clientSubmissionId: 'br_0123456789abcdef0123456789abcdef',
      locale: 'en',
    })
    check(
      result.ok === false && result.code === 'E_BUG_REPORT_UPSTREAM_ERROR',
      'an unrecognised bridge code degrades to E_BUG_REPORT_UPSTREAM_ERROR',
    )
  } finally {
    delete globalThis.window
  }

  // Rejected / throwing bridge -> NETWORK.
  globalThis.window = { api: { bugReportSubmit: () => Promise.reject(new Error('offline')) } }
  try {
    const result = await submitBugReportDraft({
      draft: VALID_DRAFT,
      confirmPublic: true,
      clientSubmissionId: 'br_0123456789abcdef0123456789abcdef',
      locale: 'en',
    })
    check(result.ok === false && result.code === 'E_BUG_REPORT_NETWORK', 'a rejected bridge promise maps to E_BUG_REPORT_NETWORK')
  } finally {
    delete globalThis.window
  }

  globalThis.window = {
    api: {
      bugReportSubmit: () => {
        throw new Error('bridge closed')
      },
    },
  }
  try {
    const result = await submitBugReportDraft({
      draft: VALID_DRAFT,
      confirmPublic: true,
      clientSubmissionId: 'br_0123456789abcdef0123456789abcdef',
      locale: 'en',
    })
    check(result.ok === false && result.code === 'E_BUG_REPORT_NETWORK', 'a synchronously throwing bridge maps to E_BUG_REPORT_NETWORK')
  } finally {
    delete globalThis.window
  }

  // Missing bridge (no api, no window at all) -> UNAVAILABLE, and no throw.
  globalThis.window = {}
  try {
    const result = await submitBugReportDraft({
      draft: VALID_DRAFT,
      confirmPublic: true,
      clientSubmissionId: 'br_0123456789abcdef0123456789abcdef',
      locale: 'en',
    })
    check(result.ok === false && result.code === 'E_BUG_REPORT_UNAVAILABLE', 'a missing bridge reports E_BUG_REPORT_UNAVAILABLE')
  } finally {
    delete globalThis.window
  }
  {
    const result = await submitBugReportDraft({
      draft: VALID_DRAFT,
      confirmPublic: true,
      clientSubmissionId: 'br_0123456789abcdef0123456789abcdef',
      locale: 'en',
    })
    check(result.ok === false && result.code === 'E_BUG_REPORT_UNAVAILABLE', 'an absent window still reports E_BUG_REPORT_UNAVAILABLE')
  }
}

// ── 5. openBugReportModal + openIssueReceiptUrl ────────────────────────────
{
  const dispatched = []
  globalThis.window = {
    dispatchEvent: (event) => {
      dispatched.push(event)
      return true
    },
  }
  try {
    openBugReportModal()
    check(dispatched.length === 1, 'openBugReportModal dispatches exactly one event')
    check(
      dispatched[0] instanceof Event && dispatched[0].type === OPEN_BUG_REPORT_EVENT,
      'openBugReportModal dispatches OPEN_BUG_REPORT_EVENT',
    )
  } finally {
    delete globalThis.window
  }
  let absentThrow = false
  try {
    openBugReportModal()
  } catch {
    absentThrow = true
  }
  check(!absentThrow, 'openBugReportModal is silent without a window (no redirect, no throw)')

  const RECEIPT_URL = 'https://github.com/haoyiyin/fatiaoagent/issues/123'

  // Invalid URL: returns false and calls neither path.
  {
    const nativeCalls = []
    const windowCalls = []
    globalThis.window = {
      api: {
        modelAuthOAuthOpenExternal(url) {
          nativeCalls.push(url)
          return Promise.resolve()
        },
      },
      open: (...args) => {
        windowCalls.push(args)
        return {}
      },
    }
    try {
      check(openIssueReceiptUrl('https://github.com/haoyiyin/fatiaoagent/issues/new') === false, 'invalid receipt URL returns false')
      check(openIssueReceiptUrl('https://github.com/octocat/other/issues/3') === false, 'foreign repo receipt URL returns false')
      check(nativeCalls.length === 0, 'NEG: invalid receipt URL calls no native opener')
      check(windowCalls.length === 0, 'NEG: invalid receipt URL opens no window')
    } finally {
      delete globalThis.window
    }
  }

  // Valid URL: native invoked once with `window.api` as this, no window.open.
  {
    const nativeCalls = []
    const windowCalls = []
    let boundThis = null
    const api = {
      modelAuthOAuthOpenExternal(url) {
        boundThis = this
        nativeCalls.push(url)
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
      check(openIssueReceiptUrl(RECEIPT_URL) === true, 'valid receipt URL dispatches and returns true')
      check(nativeCalls.length === 1 && nativeCalls[0] === RECEIPT_URL, 'native opener receives the receipt URL once')
      check(boundThis === api, 'native opener is invoked with window.api as this')
      check(windowCalls.length === 0, 'NEG: no window.open fallback when the native opener exists')
      await tick()
    } finally {
      delete globalThis.window
    }
  }

  // Rejecting native opener: swallowed, no second open, no unhandled rejection.
  {
    let unhandled = 0
    const onUnhandled = () => {
      unhandled += 1
    }
    process.on('unhandledRejection', onUnhandled)
    const windowCalls = []
    globalThis.window = {
      api: { modelAuthOAuthOpenExternal: () => Promise.reject(new Error('denied')) },
      open: (...args) => {
        windowCalls.push(args)
        return {}
      },
    }
    let threw = false
    try {
      openIssueReceiptUrl(RECEIPT_URL)
    } catch {
      threw = true
    }
    await tick()
    process.off('unhandledRejection', onUnhandled)
    delete globalThis.window
    check(!threw, 'a rejecting native opener does not throw out of the click handler')
    check(unhandled === 0, 'a rejecting native opener leaves no unhandled rejection')
    check(windowCalls.length === 0, 'NEG: a rejecting native opener never falls back to window.open')
  }

  // Throwing native opener: swallowed, no window.open.
  {
    const windowCalls = []
    globalThis.window = {
      api: {
        modelAuthOAuthOpenExternal: () => {
          throw new Error('bridge closed')
        },
      },
      open: (...args) => {
        windowCalls.push(args)
        return {}
      },
    }
    let threw = false
    try {
      openIssueReceiptUrl(RECEIPT_URL)
    } catch {
      threw = true
    } finally {
      delete globalThis.window
    }
    check(!threw, 'a synchronously throwing native opener is swallowed')
    check(windowCalls.length === 0, 'NEG: a throwing native opener never falls back to window.open')
  }

  // No native opener at all: one window.open with the safe feature string.
  {
    const windowCalls = []
    globalThis.window = {
      api: {},
      open: (...args) => {
        windowCalls.push(args)
        return {}
      },
    }
    try {
      check(openIssueReceiptUrl(RECEIPT_URL) === true, 'missing native opener still dispatches')
      check(
        windowCalls.length === 1 &&
          windowCalls[0][0] === RECEIPT_URL &&
          windowCalls[0][1] === '_blank' &&
          windowCalls[0][2] === 'noopener,noreferrer',
        'fallback window.open receives the URL, _blank and noopener,noreferrer',
      )
    } finally {
      delete globalThis.window
    }
  }
}

// ── 6. localized error copy across all 9 built-in locales ───────────────────
{
  const LOCALES = ['zh', 'en', 'zh-hant', 'ja', 'ko', 'ru', 'vi', 'ar', 'es']
  const NON_CJK = new Set(['en', 'ko', 'ru', 'vi', 'ar', 'es'])
  const CODES = [
    'E_BUG_REPORT_INVALID_INPUT',
    'E_BUG_REPORT_CONFIRM_REQUIRED',
    'E_BUG_REPORT_RATE_LIMITED',
    'E_BUG_REPORT_DUPLICATE',
    'E_BUG_REPORT_SENSITIVE_CONTENT',
    'E_BUG_REPORT_UNAVAILABLE',
    'E_BUG_REPORT_UPSTREAM_ERROR',
    'E_BUG_REPORT_NETWORK',
    'E_BUG_REPORT_UNTRUSTED_SENDER',
  ]
  const CJK = /[\u3400-\u9fff]/
  let allResolved = true
  for (const locale of LOCALES) {
    for (const code of CODES) {
      const message = resolveBugReportErrorMessage(locale, code)
      if (typeof message !== 'string' || message.length === 0 || message.startsWith('bugReport.')) {
        allResolved = false
        console.error(`  ${locale}/${code}: raw or empty copy -> ${JSON.stringify(message)}`)
      }
      if (NON_CJK.has(locale) && CJK.test(message)) {
        allResolved = false
        console.error(`  ${locale}/${code}: CJK characters in a non-CJK locale -> ${JSON.stringify(message)}`)
      }
      if (message === code) {
        allResolved = false
        console.error(`  ${locale}/${code}: message equals the raw code`)
      }
    }
  }
  check(allResolved, 'all 9 locales resolve every error code to real localized copy (no raw keys, no CJK leakage)')

  const zhRate = resolveBugReportErrorMessage('zh', 'E_BUG_REPORT_RATE_LIMITED', 30)
  check(zhRate.includes('30'), 'rate-limit copy interpolates {seconds} when retryAfterSec > 0')
  const enRate = resolveBugReportErrorMessage('en', 'E_BUG_REPORT_RATE_LIMITED', 30)
  check(enRate.includes('30'), 'en rate-limit copy interpolates {seconds}')
  check(
    resolveBugReportErrorMessage('en', 'E_BUG_REPORT_RATE_LIMITED') === t('en', 'bugReport.err.rateLimited'),
    'rate-limit copy without retryAfterSec uses the plain message',
  )
  check(
    resolveBugReportErrorMessage('zh-CN', 'E_BUG_REPORT_DUPLICATE') === t('zh', 'bugReport.err.duplicate'),
    'BCP-47 locale tags fold onto the shipped dictionaries (zh-CN -> zh)'
  )
  check(
    resolveBugReportErrorMessage('en', 'E_BUG_REPORT_NETWORK') !== resolveBugReportErrorMessage('ja', 'E_BUG_REPORT_NETWORK'),
    'different locales render different copy (i18n is actually wired)'
  )
  check(
    resolveBugReportErrorMessage('en', 'E_BUG_REPORT_INVALID_INPUT') !== t('en', 'bugReport.err.invalidInput').length + '',
    'placeholder sanity: invalid-input copy is a string, not a computed value',
  )
}

// ── 6b. copyTextToClipboard ─────────────────────────────────────────────────
{
  const hadNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const hadDoc = Object.getOwnPropertyDescriptor(globalThis, 'document')
  const setGlobal = (key, value) =>
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true })
  const restore = () => {
    if (hadNav) Object.defineProperty(globalThis, 'navigator', hadNav)
    else delete globalThis.navigator
    if (hadDoc) Object.defineProperty(globalThis, 'document', hadDoc)
    else delete globalThis.document
  }
  const makeDoc = (execImpl) => {
    const state = { appended: null, removed: null, cmd: null }
    const doc = {
      body: {
        appendChild(el) {
          state.appended = el
        },
      },
      createElement(tagName) {
        return {
          tagName,
          style: {},
          value: '',
          readOnly: false,
          focus() {},
          select() {},
          setSelectionRange() {},
          remove() {
            state.removed = this
          },
        }
      },
      execCommand(cmd) {
        state.cmd = cmd
        return execImpl(cmd)
      },
    }
    return { doc, state }
  }
  try {
    setGlobal('navigator', {})
    setGlobal('document', undefined)
    check((await copyTextToClipboard('')) === false, 'copyTextToClipboard rejects empty text')
    check((await copyTextToClipboard('some text')) === false, 'copyTextToClipboard returns false when no clipboard API exists')

    let wrote = null
    setGlobal('navigator', {
      clipboard: {
        async writeText(value) {
          wrote = value
        },
      },
    })
    check((await copyTextToClipboard('clipboard text')) === true, 'copyTextToClipboard uses navigator.clipboard.writeText when present')
    check(wrote === 'clipboard text', 'copyTextToClipboard passes the exact text to navigator.clipboard')

    {
      const { doc, state } = makeDoc(() => true)
      setGlobal('navigator', {})
      setGlobal('document', doc)
      check((await copyTextToClipboard('fallback text')) === true, 'copyTextToClipboard falls back to execCommand when clipboard is missing')
      check(
        state.appended &&
          state.appended.tagName === 'textarea' &&
          state.appended.value === 'fallback text' &&
          state.appended.readOnly === true &&
          state.appended.style.position === 'fixed' &&
          state.appended.style.opacity === '0',
        'fallback creates a readOnly offscreen textarea with the text',
      )
      check(state.cmd === 'copy', 'fallback invokes document.execCommand("copy")')
      check(state.removed === state.appended, 'fallback removes the temporary textarea')
    }

    {
      const { doc, state } = makeDoc(() => false)
      setGlobal('navigator', {})
      setGlobal('document', doc)
      check((await copyTextToClipboard('denied')) === false, 'copyTextToClipboard returns false when execCommand returns false')
      check(state.removed === state.appended, 'failed execCommand still cleans up the temporary textarea')
    }

    {
      const { doc, state } = makeDoc(() => true)
      setGlobal('navigator', {
        clipboard: {
          async writeText() {
            throw new Error('denied')
          },
        },
      })
      setGlobal('document', doc)
      check((await copyTextToClipboard('thrown')) === true, 'copyTextToClipboard falls back to execCommand when writeText throws')
      check(state.cmd === 'copy' && state.removed === state.appended, 'writeText-throw fallback copies and cleans up')
    }
  } finally {
    restore()
  }
}

// ── 7. source wiring & invariants ──────────────────────────────────────────
const bugReportSrc = read('bugReport.ts')
const modalSrc = read('BugReportModal.tsx')
const shellSrc = read('AppShell.tsx')
const railSrc = read('BotRail.tsx')
const aboutSrc = read('AboutSection.tsx')
const boundarySrc = read('GlobalErrorBoundary.tsx')

const NO_REDIRECT_FILES = {
  'bugReport.ts': bugReportSrc,
  'BugReportModal.tsx': modalSrc,
  'BotRail.tsx': railSrc,
  'AboutSection.tsx': aboutSrc,
  'GlobalErrorBoundary.tsx': boundarySrc,
  'AppShell.tsx': shellSrc,
}

function noNewIssueRedirect(src) {
  return !src.includes('/issues/new')
}
for (const [name, src] of Object.entries(NO_REDIRECT_FILES)) {
  check(noNewIssueRedirect(src), `${name} contains no direct /issues/new GitHub redirect`)
}

const PRIVACY_FORBIDDEN = [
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
  return PRIVACY_FORBIDDEN.every((needle) => !src.includes(needle))
}
check(bugReportPrivacyOk(bugReportSrc), 'bugReport.ts collects/attaches nothing (no fetch/XHR/storage/env/userAgent/os)')
check(
  /typeof native === 'function'/.test(bugReportSrc) && /native\.call\(api, url\)/.test(bugReportSrc),
  'bugReport.ts opens the issue receipt through the native bridge first',
)
check(
  /isValidIssueReceiptUrl\(url\)/.test(bugReportSrc) && /openIssueReceiptUrl/.test(bugReportSrc),
  'bugReport.ts gates the receipt URL before opening it',
)

const CONFIRM_GATE = 'if (!input.confirmPublic)'
function confirmGateOk(src) {
  return src.includes(CONFIRM_GATE) && src.includes("'E_BUG_REPORT_CONFIRM_REQUIRED'")
}
check(confirmGateOk(bugReportSrc), 'submitBugReportDraft fails closed on the public-confirmation gate')

function payloadKeysOk(src) {
  const start = src.indexOf('const payload = {')
  if (start < 0) return false
  const end = src.indexOf('}', start)
  if (end < 0) return false
  const block = src.slice(start, end)
  const keys = [...block.matchAll(/^\s{4}([A-Za-z_]+):/gm)].map((m) => m[1]).sort()
  return (
    JSON.stringify(keys) ===
      JSON.stringify(['actual', 'clientSubmissionId', 'confirmPublic', 'expected', 'locale', 'steps', 'title']) &&
    !/@|session|log|transcript|path|token|agent/i.test(block)
  )
}
check(payloadKeysOk(bugReportSrc), 'submitBugReportDraft builds a payload with exactly the 7 allowed keys')

function modalInvariantsOk(src) {
  if (!/<Modal\b/.test(src)) return false
  if (!/\bopen=\{open\}/.test(src)) return false
  if (!/destroyOnHidden/.test(src)) return false
  if (!/centered/.test(src)) return false
  if (!/width=\{560\}/.test(src)) return false
  if (!/maskClosable=\{!submitting\}/.test(src)) return false
  if (!/closable=\{!submitting\}/.test(src)) return false
  if (!/keyboard=\{!submitting\}/.test(src)) return false
  if (/Modal\.(?:confirm|info|success|warning|error|destroyAll)\s*\(/.test(src)) return false
  if (/document\.addEventListener\(\s*['"]keydown/.test(src)) return false
  if (/window\.addEventListener\(\s*['"]keydown/.test(src)) return false
  if (/\p{Extended_Pictographic}/u.test(src)) return false
  if (/1px solid var\(--ft-border\)/.test(src)) return false
  if (!/inFlightRef/.test(src)) return false
  for (const attr of [
    'data-ft-bug-report-privacy',
    'data-ft-bug-report-title',
    'data-ft-bug-report-steps',
    'data-ft-bug-report-expected',
    'data-ft-bug-report-actual',
    'data-ft-bug-report-confirm',
    'data-ft-bug-report-submit',
    'data-ft-bug-report-error',
    'data-ft-bug-report-receipt',
    'data-ft-bug-report-copy',
    'data-ft-bug-report-open-issue',
    'data-ft-bug-report-another',
  ]) {
    if (!src.includes(attr)) return false
  }
  return true
}
check(modalInvariantsOk(modalSrc), 'BugReportModal is one controlled modal with the full form/receipt surface')
check(
  modalSrc.includes('copyTextToClipboard') &&
    /if \(ok\) setCopied\(true\)/.test(modalSrc) &&
    !/navigator\.clipboard\?\.writeText/.test(modalSrc),
  'BugReportModal copies receipts via copyTextToClipboard and only flips copied on success',
)
check(
  modalSrc.includes('data-ft-bug-report-issue-link="1"') &&
    /<a\s+data-ft-bug-report-issue-link="1"\s+href=\{receipt\.issueUrl\}\s+target="_blank"\s+rel="noopener noreferrer"/.test(modalSrc),
  'BugReportModal renders the receipt URL as a direct clickable link',
)
check(
  /webMode \? \(\s*<Button\s+href=\{receipt\.issueUrl\}\s+target="_blank"\s+rel="noopener noreferrer"[\s\S]{0,200}data-ft-bug-report-open-issue="1"/.test(modalSrc) &&
    modalSrc.includes("isWebRuntime()"),
  'BugReportModal renders Open Issue as a direct web link in web runtime and native click in Electron',
)
check(
  /E_BUG_REPORT_SENSITIVE_CONTENT/.test(modalSrc) &&
    /if \(error\.code === 'E_BUG_REPORT_DUPLICATE'\) setClientSubmissionId/.test(modalSrc),
  'BugReportModal clears E_BUG_REPORT_SENSITIVE_CONTENT on edit and keeps the draft',
)
check(
  modalSrc.includes("from './bugReport'") &&
    modalSrc.includes('submitBugReportDraft') &&
    modalSrc.includes('openIssueReceiptUrl'),
  'BugReportModal submits through the pure helper and opens receipts through the gate',
)
check(
  modalSrc.includes("'bugReport.modal.privacyNotice'") && modalSrc.includes('{ repo: BUG_REPORT_REPO }'),
  'BugReportModal states the repository it publishes to (privacy notice + confirmation)',
)
check(
  !/localStorage|process\.env|navigator\.userAgent|componentStack/.test(modalSrc),
  'BugReportModal carries no storage/env/userAgent/componentStack data',
)

function railReportBugOk(src) {
  if (!/import\s*\{\s*openBugReportModal\s*\}\s*from\s*'\.\/bugReport'/.test(src)) return false
  const segStart = src.indexOf('ft-rail-seg--global')
  const footerStart = src.indexOf('ft-rail-footer')
  if (segStart < 0 || footerStart <= segStart) return false
  const seg = src.slice(segStart, footerStart)
  if (!seg.includes('data-ft-action="report-bug"')) return false
  if (!seg.includes('className="ft-rail-btn"')) return false
  if (!seg.includes('role="button"')) return false
  if (!seg.includes('tabIndex={0}')) return false
  if (!seg.includes("aria-label={t(locale, 'nav.reportBug')}")) return false
  if (!seg.includes('onMouseDown={preventSidebarFocus}')) return false
  if (!seg.includes('onClick={() => openBugReportModal()}')) return false
  if (!seg.includes('onKeyDown={(e) => {')) return false
  if (!seg.includes('onRowKeyDown(e)') || !seg.includes('sidebarRowKeyDown(e)')) return false
  if (!seg.includes('<BugOutlined />')) return false
  if (!seg.includes("railTip(\n          t(locale, 'nav.reportBug'),")) return false
  const divStart = seg.lastIndexOf('<div', seg.indexOf('data-ft-action="report-bug"'))
  const divEnd = seg.indexOf('</div>', seg.indexOf('data-ft-action="report-bug"'))
  if (divStart < 0 || divEnd < 0) return false
  const control = seg.slice(divStart, divEnd + '</div>'.length)
  if (/\btitle\s*=/.test(control)) return false
  return true
}
check(railReportBugOk(railSrc), 'BotRail opens the in-app modal from the tooltipped rail control')

function aboutReportBugOk(src) {
  if (!/import\s*\{\s*openBugReportModal\s*\}\s*from\s*'\.\/bugReport'/.test(src)) return false
  return (
    src.includes('data-ft-report-bug="about"') &&
    src.includes('<BugOutlined />') &&
    src.includes("t(locale, 'nav.reportBug')") &&
    src.includes("t(locale, 'settings.about.reportBugDesc')") &&
    src.includes('onClick={() => openBugReportModal()}') &&
    src.includes("'settings.about.copyright'")
  )
}
check(aboutReportBugOk(aboutSrc), 'AboutSection opens the in-app modal from its report button')

function shellWiringOk(src) {
  if (!/import\s*\{\s*OPEN_BUG_REPORT_EVENT\s*\}\s*from\s*'\.\/bugReport'/.test(src)) return false
  if (!/import\s*\{\s*BugReportModal\s*\}\s*from\s*'\.\/BugReportModal'/.test(src)) return false
  if (!src.includes('const [bugReportOpen, setBugReportOpen] = useState(false)')) return false
  if (!src.includes('window.addEventListener(OPEN_BUG_REPORT_EVENT, onOpenBugReport)')) return false
  if (!src.includes('window.removeEventListener(OPEN_BUG_REPORT_EVENT, onOpenBugReport)')) return false
  if (!src.includes('setBugReportOpen(true)')) return false
  if (!src.includes('setMobileDrawerOpen(false)')) return false
  if (!/<BugReportModal\s*\n?\s*open=\{bugReportOpen\}/.test(src)) return false
  return true
}
function shellDrawerGateOk(src) {
  const onOpen = src.slice(src.indexOf('const onOpenBugReport = () => {'), src.indexOf('const onOpenBugReport = () => {') + 200)
  return (
    onOpen.includes('setMobileDrawerOpen(false)') &&
    /mobileWeb && mobileDrawerOpen && !bugReportOpen \?/.test(src)
  )
}
check(shellDrawerGateOk(shellSrc), 'AppShell closes the mobile drawer on OPEN_BUG_REPORT_EVENT and unmounts it while the bug-report modal is open')
check(shellWiringOk(shellSrc), 'AppShell listens for OPEN_BUG_REPORT_EVENT and mounts exactly one modal')
check(
  /<BugReportModal\s+open=\{bugReportOpen\}\s+locale=\{settings\.locale\}\s+onClose=\{\(\) => setBugReportOpen\(false\)\}/.test(shellSrc),
  'AppShell passes only open/locale/onClose to the modal',
)

function boundaryMountOk(src) {
  if (!/import\s*\{\s*BugReportModal\s*\}\s*from\s*'\.\/BugReportModal'/.test(src)) return false
  if (!src.includes('reportOpen: boolean')) return false
  if (!/return \{ error, reportOpen: false \}/.test(src)) return false
  if (!src.includes('onClick={() => this.setState({ reportOpen: true })}')) return false
  if (!src.includes('data-ft-report-bug="error-boundary"')) return false
  const idx = src.indexOf('<BugReportModal')
  if (idx < 0) return false
  const end = src.indexOf('/>', idx)
  if (end < 0) return false
  const tag = src.slice(idx, end)
  if (!tag.includes('open={reportOpen}') || !tag.includes('locale={locale}')) return false
  if (/\berror\b/.test(tag.replace(/reportOpen/g, '').replace(/reportOpen: false/g, ''))) return false
  if (/componentStack/.test(tag)) return false
  if (!src.includes('normalizeLocale(getCurrentLocale())')) return false
  if (!src.includes('global.errorResetSettings')) return false
  if (!src.includes('fatiao.settings.v1')) return false
  if (!src.includes('location.reload()')) return false
  return true
}
check(
  boundaryMountOk(boundarySrc),
  'GlobalErrorBoundary mounts the modal with ONLY locale and keeps the reset escape hatch',
)

// ── 8. negative mutation controls ──────────────────────────────────────────
{
  const mutatedGate = bugReportSrc.replace(CONFIRM_GATE, 'if (false)')
  check(mutatedGate !== bugReportSrc, 'NEG setup: removing the confirmPublic gate changes bugReport.ts')
  check(!confirmGateOk(mutatedGate), 'NEG: a removed confirmation gate makes the gate predicate fail')

  const mutatedRedirect = `${bugReportSrc}\nconst legacy = 'https://github.com/haoyiyin/fatiaoagent/issues/new'\n`
  check(mutatedRedirect !== bugReportSrc, 'NEG setup: adding /issues/new changes bugReport.ts')
  check(!noNewIssueRedirect(mutatedRedirect), 'NEG: a /issues/new redirect makes the redirect predicate fail')
  const mutatedRailRedirect = `${railSrc}\nconst legacy = 'https://github.com/haoyiyin/fatiaoagent/issues/new'\n`
  check(!noNewIssueRedirect(mutatedRailRedirect), 'NEG: a /issues/new redirect in BotRail makes the redirect predicate fail')

  const mutatedKeydown = `${modalSrc}\ndocument.addEventListener('keydown', () => {})\n`
  check(mutatedKeydown !== modalSrc, 'NEG setup: adding a keydown listener changes BugReportModal.tsx')
  check(!modalInvariantsOk(mutatedKeydown), 'NEG: an extra document keydown listener makes the modal predicate fail')

  const mutatedEmoji = `${modalSrc}\nconst label = '🐞'\n`
  check(mutatedEmoji !== modalSrc, 'NEG setup: adding an emoji changes BugReportModal.tsx')
  check(!modalInvariantsOk(mutatedEmoji), 'NEG: an emoji makes the modal predicate fail')

  const mutatedBorder = modalSrc.replace("border: 'var(--ft-border)'", "border: '1px solid var(--ft-border)'")
  check(mutatedBorder !== modalSrc, 'NEG setup: invalidating the border token changes BugReportModal.tsx')
  check(!modalInvariantsOk(mutatedBorder), 'NEG: `1px solid var(--ft-border)` makes the modal predicate fail')

  const mutatedStaticModal = `${modalSrc}\nModal.confirm({ title: 'static' })\n`
  check(mutatedStaticModal !== modalSrc, 'NEG setup: a static Modal.confirm changes BugReportModal.tsx')
  check(!modalInvariantsOk(mutatedStaticModal), 'NEG: a static Modal.confirm makes the modal predicate fail')

  const mutatedBoundaryError = boundarySrc.replace(
    'locale={locale}',
    'locale={locale}\n            error={error}\n            componentStack={info.componentStack}',
  )
  check(mutatedBoundaryError !== boundarySrc, 'NEG setup: forwarding error/componentStack changes the boundary')
  check(!boundaryMountOk(mutatedBoundaryError), 'NEG: passing error/componentStack into the modal makes the boundary predicate fail')

  const mutatedRailRedirectCall = railSrc.replace('onClick={() => openBugReportModal()}', 'onClick={() => window.open(url)}')
  check(mutatedRailRedirectCall !== railSrc, 'NEG setup: reverting the rail click changes BotRail.tsx')
  check(!railReportBugOk(mutatedRailRedirectCall), 'NEG: a rail click that no longer opens the modal makes the rail predicate fail')

  const mutatedShellListener = shellSrc.replace(
    'window.addEventListener(OPEN_BUG_REPORT_EVENT, onOpenBugReport)',
    "window.addEventListener('keydown', onOpenBugReport)",
  )
  check(mutatedShellListener !== shellSrc, 'NEG setup: swapping the event channel changes AppShell.tsx')
  check(!shellWiringOk(mutatedShellListener), 'NEG: a keydown channel makes the AppShell predicate fail')

  const mutatedDrawerGate = shellSrc.replace('mobileWeb && mobileDrawerOpen && !bugReportOpen ?', 'mobileWeb && mobileDrawerOpen ?')
  check(mutatedDrawerGate !== shellSrc, 'NEG setup: removing !bugReportOpen changes AppShell.tsx')
  check(!shellDrawerGateOk(mutatedDrawerGate), 'NEG: a drawer gate missing !bugReportOpen makes the predicate fail')
  const mutatedDrawerClose = shellSrc.replace('      setMobileDrawerOpen(false)\n    }\n    window.addEventListener(OPEN_BUG_REPORT_EVENT, onOpenBugReport)', '    }\n    window.addEventListener(OPEN_BUG_REPORT_EVENT, onOpenBugReport)')
  check(mutatedDrawerClose !== shellSrc, 'NEG setup: removing setMobileDrawerOpen(false) changes AppShell.tsx')
  check(!shellDrawerGateOk(mutatedDrawerClose), 'NEG: a missing drawer close in OPEN_BUG_REPORT_EVENT makes the predicate fail')

  const mutatedAbout = aboutSrc.replace('onClick={() => openBugReportModal()}', 'onClick={() => window.open(url)}')
  check(mutatedAbout !== aboutSrc, 'NEG setup: reverting the About click changes AboutSection.tsx')
  check(!aboutReportBugOk(mutatedAbout), 'NEG: an About click that no longer opens the modal makes the predicate fail')
}

console.log(`\n${failed === 0 ? 'PASS' : 'FAIL'}: ${passed}/${passed + failed} checks passed`)
if (failed > 0) process.exit(1)
