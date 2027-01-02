#!/usr/bin/env node
/**
 * Full-stack local mock E2E: renderer → preload bridge → main IPC → main client →
 * relay → mock GitHub Issues API.
 *
 * Why this gate exists:
 *   Every other bug-report selfcheck tests ONE layer against a fake neighbour
 *   (`bugReport.selfcheck.mjs` fakes the bridge, `bugReportIpc.selfcheck.mjs`
 *   fakes the relay, `relay.selfcheck.mjs` fakes GitHub). Each layer can be green
 *   while the seam between them is broken: a code that main returns and the
 *   renderer degrades to `E_BUG_REPORT_UPSTREAM_ERROR`, a payload key the relay
 *   rejects but main happily sends, an idempotency key that stops being reused on
 *   retry, a duplicate guard that only exists upstream. Those regressions are
 *   invisible until a real user files a report.
 *
 *   This harness therefore wires the REAL modules together on loopback only:
 *     - real `startBugReportRelayServer` (deploy/bug-report-relay/relay.mjs),
 *     - real `registerBugReportIpc` (./ipc.ts) over a fake `ipcMain` whose
 *       sender is the trusted main frame,
 *     - real `submitBugReport` (./client.ts) bound to the loopback relay URL,
 *     - real `submitBugReportDraft` / `createBugReportSubmissionId` /
 *       `resolveBugReportErrorMessage` (renderer layout/bugReport.ts) reached
 *       through `globalThis.window.api.bugReportSubmit`.
 *   Zero external network: the GitHub API is a local mock and the token is the
 *   synthetic `SYNTHETIC_E2E_TOKEN`.
 *
 * Run (repo root):
 *   node --import tsx apps/desktop/src/main/bugReport/bugReportE2E.selfcheck.mjs
 *
 * Plain-`node` note: this file installs the ts resolve hooks itself via
 * `../../../scripts/selfcheckHarness.mjs`, so `node <file>` also works when the
 * TypeScript sources are importable by the runner.
 */
import http from 'node:http'
import { installTsHooks } from '../../../scripts/selfcheckHarness.mjs'

installTsHooks()

let passed = 0
let failed = 0
function check(cond, label, extra) {
  if (cond) {
    passed += 1
    console.log(`PASS: ${label}`)
  } else {
    failed += 1
    console.error(`FAIL: ${label}${extra !== undefined ? ` — ${extra}` : ''}`)
  }
}

const TOKEN = 'SYNTHETIC_E2E_TOKEN'
const REPO = 'haoyiyin/fatiaoagent'

const { startBugReportRelayServer, formatGitHubIssueBody, SUBMIT_PATH } = await import(
  new URL('../../../../../deploy/bug-report-relay/relay.mjs', import.meta.url).href
)
const { submitBugReport } = await import('./client.ts')
const { registerBugReportIpc, BUG_REPORT_IPC_CHANNEL } = await import('./ipc.ts')
const { submitBugReportDraft, createBugReportSubmissionId, resolveBugReportErrorMessage } =
  await import(new URL('../../renderer/src/layout/bugReport.ts', import.meta.url).href)

// ── Fixtures ────────────────────────────────────────────────────────────────
const DRAFT = {
  title: 'Library panel crashes when opening a deck',
  steps: '1. Open the app\n2. Click Library\n3. Open the deck card',
  expected: 'The deck opens in the editor without any error',
  actual: 'The library panel turns blank and the renderer reloads',
}

const cleanups = []

// Distinct content for the upstream-failure scenario: reusing DRAFT would trip the
// relay's content-hash duplicate guard (already recorded by scenario #1) before the
// request ever reaches GitHub.
const DRAFT_RECOVERY = {
  title: 'Export to PDF hangs at ninety percent',
  steps: '1. Open a deck\n2. Pick Export to PDF\n3. Wait for the progress bar',
  expected: 'The PDF export finishes and saves a file',
  actual: 'The progress bar stops at ninety percent forever',
}

/** Local stand-in for the GitHub Issues API (no external network). */
async function startMockGitHub() {
  const requests = []
  let issueCounter = 0
  let mode = 'ok'

  const server = http.createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const raw = Buffer.concat(chunks).toString('utf8')
    let json = null
    try {
      json = JSON.parse(raw)
    } catch {
      json = null
    }
    requests.push({ method: req.method, url: req.url, headers: req.headers, raw, json })

    if (mode === 'fail500') {
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ message: 'synthetic upstream failure' }))
      return
    }
    issueCounter += 1
    const payload = {
      number: issueCounter,
      html_url: `https://github.com/${REPO}/issues/${issueCounter}`,
    }
    res.writeHead(201, { 'content-type': 'application/json' })
    res.end(JSON.stringify(payload))
  })

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${server.address().port}`
  const close = () =>
    new Promise((resolve) => {
      if (!server.listening) {
        resolve()
        return
      }
      server.close(() => resolve())
      if (typeof server.closeIdleConnections === 'function') server.closeIdleConnections()
    })
  cleanups.push(close)
  return {
    url,
    requests,
    close,
    setMode(next) {
      mode = next
    },
  }
}

async function startRelay(overrides) {
  const relay = await startBugReportRelayServer({
    host: '127.0.0.1',
    port: 0,
    githubToken: TOKEN,
    ipMaxRequests: 100,
    ipDailyMaxRequests: 1000,
    globalMaxRequests: 1000,
    ...overrides,
  })
  cleanups.push(relay.close)
  return relay
}

/** A loopback port nobody is listening on (for the unreachable-relay case). */
async function reserveClosedEndpoint() {
  const probe = http.createServer()
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve))
  const port = probe.address().port
  await new Promise((resolve) => probe.close(resolve))
  return `http://127.0.0.1:${port}${SUBMIT_PATH}`
}

const mock = await startMockGitHub()
const relay = await startRelay({ githubApiBaseUrl: mock.url })
const rateRelay = await startRelay({
  githubApiBaseUrl: mock.url,
  ipMaxRequests: 1,
  ipWindowMs: 600_000,
})
const unconfiguredRelay = await startRelay({
  githubApiBaseUrl: mock.url,
  githubToken: '',
})

// Count what actually leaves the process boundary: fetch spy over the real
// global fetch, so relay hits and GitHub calls are observed at the socket edge.
const realFetch = globalThis.fetch
const relayOrigins = [relay.url, rateRelay.url, unconfiguredRelay.url]
const relayRequests = []
let githubCalls = 0
globalThis.fetch = function countingFetch(input, init) {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input?.url
  const href = String(url ?? '')
  if (href.startsWith(mock.url)) githubCalls += 1
  if (relayOrigins.some((origin) => href.startsWith(origin))) {
    relayRequests.push({ url: href, headers: { ...((init && init.headers) || {}) }, body: init?.body })
  }
  return realFetch(input, init)
}

// ── IPC bridge: fake ipcMain, trusted main frame ─────────────────────────────
let currentEndpoint = `${relay.url}${SUBMIT_PATH}`
const submitBound = (payload) => submitBugReport(payload, { endpoint: currentEndpoint })

let handler = null
const fakeIpcMain = {
  removeHandler() {},
  handle(channel, fn) {
    if (channel === BUG_REPORT_IPC_CHANNEL) handler = fn
  },
}
const mainFrame = { frameTreeNodeId: 1, processId: 1, routingId: 1 }
const mainWindow = { webContents: { id: 1, mainFrame } }
registerBugReportIpc(() => mainWindow, { ipcMain: fakeIpcMain, submit: submitBound })

/** Exactly what preload's `bugReportSubmit` does: one invoke from the main frame. */
const bridgeInvoke = (payload) => handler({ senderFrame: mainFrame }, payload)

const previousWindow = globalThis.window
globalThis.window = { api: { bugReportSubmit: bridgeInvoke } }

const ipcPayload = (overrides = {}) => ({
  title: DRAFT.title,
  steps: DRAFT.steps,
  expected: DRAFT.expected,
  actual: DRAFT.actual,
  confirmPublic: true,
  clientSubmissionId: createBugReportSubmissionId(),
  locale: 'zh',
  ...overrides,
})

const submitThroughRenderer = (input) =>
  submitBugReportDraft({ confirmPublic: true, locale: 'zh', ...input })

try {
  check(handler !== null, 'ipc: real registerBugReportIpc bound bugReport:submit to the fake ipcMain')
  check(
    BUG_REPORT_IPC_CHANNEL === 'bugReport:submit',
    'ipc: channel name matches the preload allowlist',
  )

  // ── 1. Anonymous happy path ───────────────────────────────────────────────
  const happyId = createBugReportSubmissionId()
  const happy = await submitThroughRenderer({ draft: DRAFT, clientSubmissionId: happyId })

  check(
    happy.ok === true &&
      happy.value.issueNumber === 1 &&
      happy.value.issueUrl === `https://github.com/${REPO}/issues/1` &&
      happy.value.deduplicated === false,
    'e2e #1 renderer receives the created issue receipt (1 / issues/1 / deduplicated:false)',
    JSON.stringify(happy),
  )
  check(githubCalls === 1 && mock.requests.length === 1, 'e2e #1 exactly one GitHub call')
  check(relayRequests.length === 1, 'e2e #1 exactly one relay call')

  const gh = mock.requests[0] || {}
  check(
    gh.method === 'POST' && gh.url === `/repos/${REPO}/issues`,
    'e2e #1 GitHub receives POST /repos/haoyiyin/fatiaoagent/issues',
    `${gh.method} ${gh.url}`,
  )
  check(
    gh.headers && gh.headers.authorization === `Bearer ${TOKEN}`,
    'e2e #1 GitHub receives the server-side bearer token',
  )
  check(
    Array.isArray(gh.json?.labels) && gh.json.labels.length === 1 && gh.json.labels[0] === 'bug',
    'e2e #1 GitHub payload carries labels: ["bug"]',
  )
  check(
    gh.json?.title === DRAFT.title,
    'e2e #1 GitHub issue title is the user-authored title',
  )
  check(
    gh.json?.body ===
      formatGitHubIssueBody({ steps: DRAFT.steps, expected: DRAFT.expected, actual: DRAFT.actual }),
    'e2e #1 GitHub markdown body is exactly steps/expected/actual',
  )
  check(
    JSON.stringify(Object.keys(gh.json ?? {}).sort()) === JSON.stringify(['body', 'labels', 'title']),
    'e2e #1 GitHub payload has only title/body/labels (no client metadata)',
    JSON.stringify(Object.keys(gh.json ?? {})),
  )
  const ghBodyText = String(gh.json?.body ?? '')
  check(
    !/clientSubmissionId|confirmPublic|sessionId|session|device|logs|token|cookie|locale|userAgent/i.test(
      ghBodyText,
    ),
    'e2e #1 issue body leaks no client id/confirmation/session/device/log/token/locale field',
  )

  const relayReq = relayRequests[0] || {}
  const relayHeaderKeys = Object.keys(relayReq.headers || {}).map((k) => k.toLowerCase())
  check(
    !relayHeaderKeys.includes('authorization') &&
      !relayHeaderKeys.includes('cookie') &&
      !relayHeaderKeys.some((k) => k.includes('device')),
    'e2e #1 relay request carries no client authorization/cookie/device-id header',
    relayHeaderKeys.join(','),
  )
  check(
    relayHeaderKeys.includes('content-type') && relayHeaderKeys.includes('accept'),
    'e2e #1 relay request is JSON-only (content-type + accept)',
  )
  check(
    JSON.stringify(Object.keys(JSON.parse(String(relayReq.body ?? '{}'))).sort()) ===
      JSON.stringify([
        'actual',
        'clientSubmissionId',
        'confirmPublic',
        'expected',
        'locale',
        'steps',
        'title',
      ]),
    'e2e #1 relay body carries only the 4 fields + confirmPublic + id + locale',
  )
  check(
    !String(relayReq.body ?? '').includes(TOKEN),
    'e2e #1 the GitHub token never appears in the browser→relay body',
  )

  // ── 2. Idempotent sequential retry with the SAME submission id ────────────
  const replay = await submitThroughRenderer({ draft: DRAFT, clientSubmissionId: happyId })
  check(
    replay.ok === true &&
      replay.value.deduplicated === true &&
      replay.value.issueNumber === 1 &&
      replay.value.issueUrl === `https://github.com/${REPO}/issues/1`,
    'e2e #2 same clientSubmissionId replay returns the cached receipt (deduplicated:true)',
    JSON.stringify(replay),
  )
  check(
    githubCalls === 1 && mock.requests.length === 1,
    'e2e #2 idempotent replay never creates a second GitHub issue',
  )

  // ── 3. Duplicate content under a DIFFERENT submission id ──────────────────
  const duplicateId = createBugReportSubmissionId()
  check(duplicateId !== happyId, 'e2e #3 the retry mints a genuinely different submission id')
  const duplicate = await submitThroughRenderer({ draft: DRAFT, clientSubmissionId: duplicateId })
  check(
    duplicate.ok === false && duplicate.code === 'E_BUG_REPORT_DUPLICATE',
    'e2e #3 identical content with a new submission id is refused as DUPLICATE',
    JSON.stringify(duplicate),
  )
  check(
    githubCalls === 1 && mock.requests.length === 1,
    'e2e #3 the duplicate is stopped before any GitHub call',
  )
  const duplicateCopy = resolveBugReportErrorMessage('zh', 'E_BUG_REPORT_DUPLICATE')
  check(
    typeof duplicateCopy === 'string' &&
      duplicateCopy.length > 0 &&
      duplicateCopy !== 'bugReport.err.duplicate' &&
      !duplicateCopy.includes('{') &&
      !duplicateCopy.includes('}'),
    'e2e #3 the zh duplicate copy resolves cleanly (no raw key, no placeholder)',
    duplicateCopy,
  )
  const duplicateCopyEn = resolveBugReportErrorMessage('en', 'E_BUG_REPORT_DUPLICATE')
  check(
    typeof duplicateCopyEn === 'string' &&
      duplicateCopyEn.length > 0 &&
      duplicateCopyEn !== 'bugReport.err.duplicate' &&
      duplicateCopyEn !== duplicateCopy,
    'e2e #3 the en duplicate copy resolves and differs from zh',
    duplicateCopyEn,
  )

  // ── 4. Unconfirmed submission never leaves the renderer ──────────────────
  const callsBeforeUnconfirmed = { relay: relayRequests.length, github: githubCalls }
  const unconfirmed = await submitThroughRenderer({
    draft: DRAFT,
    confirmPublic: false,
    clientSubmissionId: createBugReportSubmissionId(),
  })
  check(
    unconfirmed.ok === false && unconfirmed.code === 'E_BUG_REPORT_CONFIRM_REQUIRED',
    'e2e #4 confirmPublic:false returns E_BUG_REPORT_CONFIRM_REQUIRED',
    JSON.stringify(unconfirmed),
  )
  check(
    relayRequests.length === callsBeforeUnconfirmed.relay && githubCalls === callsBeforeUnconfirmed.github,
    'e2e #4 unconfirmed report makes zero relay and zero GitHub calls',
  )

  // ── 5. Extra privacy fields injected at the IPC boundary ─────────────────
  const callsBeforeInjection = { relay: relayRequests.length, github: githubCalls }
  for (const field of ['logs', 'sessionId', 'token']) {
    const injected = await bridgeInvoke(ipcPayload({ [field]: 'injected-by-attacker' }))
    check(
      injected.ok === false && injected.code === 'E_BUG_REPORT_INVALID_INPUT',
      `e2e #5 main IPC rejects an injected "${field}" field with E_BUG_REPORT_INVALID_INPUT`,
      JSON.stringify(injected),
    )
  }
  check(
    relayRequests.length === callsBeforeInjection.relay && githubCalls === callsBeforeInjection.github,
    'e2e #5 rejected injected fields make zero relay and zero GitHub calls',
  )
  const childFrame = await handler(
    { senderFrame: { frameTreeNodeId: 99, processId: 1, routingId: 7 } },
    ipcPayload(),
  )
  check(
    childFrame.ok === false && childFrame.code === 'E_BUG_REPORT_UNTRUSTED_SENDER',
    'e2e #5 (NEG) a child iframe sender is refused before validation',
    JSON.stringify(childFrame),
  )

  // ── 6. GitHub 500, then a clean retry with the SAME submission id ────────
  const retryId = createBugReportSubmissionId()
  mock.setMode('fail500')
  const failed = await submitThroughRenderer({ draft: DRAFT_RECOVERY, clientSubmissionId: retryId })
  check(
    failed.ok === false && failed.code === 'E_BUG_REPORT_UPSTREAM_ERROR',
    'e2e #6 downstream GitHub 500 surfaces as E_BUG_REPORT_UPSTREAM_ERROR',
    JSON.stringify(failed),
  )
  check(
    !JSON.stringify(failed).includes(TOKEN) && !String(failed.message ?? '').includes(TOKEN),
    'e2e #6 the failed submission response never leaks the GitHub token',
  )
  const callsAfterFailure = githubCalls
  check(callsAfterFailure === 2, 'e2e #6 the failed attempt did reach GitHub exactly once', String(callsAfterFailure))

  mock.setMode('ok')
  const recovered = await submitThroughRenderer({ draft: DRAFT_RECOVERY, clientSubmissionId: retryId })
  check(
    recovered.ok === true &&
      recovered.value.deduplicated === false &&
      recovered.value.issueNumber === 2 &&
      recovered.value.issueUrl === `https://github.com/${REPO}/issues/2`,
    'e2e #6 retrying the same submission id after recovery succeeds with issue 2',
    JSON.stringify(recovered),
  )
  check(githubCalls === 3, 'e2e #6 the recovered retry calls GitHub once more', String(githubCalls))

  // ── 7. Rate limiting ─────────────────────────────────────────────────────
  currentEndpoint = `${rateRelay.url}${SUBMIT_PATH}`
  const rateFirst = await submitThroughRenderer({
    draft: { ...DRAFT, title: 'Rate limit probe report one' },
    clientSubmissionId: createBugReportSubmissionId(),
  })
  check(rateFirst.ok === true, 'e2e #7 the first request in the burst window succeeds', JSON.stringify(rateFirst))
  const rateSecond = await submitThroughRenderer({
    draft: { ...DRAFT, title: 'Rate limit probe report two' },
    clientSubmissionId: createBugReportSubmissionId(),
  })
  check(
    rateSecond.ok === false &&
      rateSecond.code === 'E_BUG_REPORT_RATE_LIMITED' &&
      typeof rateSecond.retryAfterSec === 'number' &&
      Number.isInteger(rateSecond.retryAfterSec) &&
      rateSecond.retryAfterSec >= 1,
    'e2e #7 the second request returns E_BUG_REPORT_RATE_LIMITED with retryAfterSec >= 1',
    JSON.stringify(rateSecond),
  )
  const waitZh = resolveBugReportErrorMessage('zh', 'E_BUG_REPORT_RATE_LIMITED', rateSecond.retryAfterSec)
  const waitEn = resolveBugReportErrorMessage('en', 'E_BUG_REPORT_RATE_LIMITED', rateSecond.retryAfterSec)
  check(
    waitZh.includes(String(rateSecond.retryAfterSec)) &&
      !/\{\s*seconds\s*\}/.test(waitZh) &&
      !waitZh.includes('bugReport.err'),
    'e2e #7 the zh wait copy substitutes {seconds}',
    waitZh,
  )
  check(
    waitEn.includes(String(rateSecond.retryAfterSec)) &&
      !/\{\s*seconds\s*\}/.test(waitEn) &&
      waitEn !== waitZh &&
      !waitEn.includes('bugReport.err'),
    'e2e #7 the en wait copy substitutes {seconds}',
    waitEn,
  )

  // ── 8. Unreachable relay endpoint → NETWORK, preserved by the renderer ───
  currentEndpoint = await reserveClosedEndpoint()
  const unreachable = await submitThroughRenderer({
    draft: DRAFT,
    clientSubmissionId: createBugReportSubmissionId(),
  })
  check(
    unreachable.ok === false && unreachable.code === 'E_BUG_REPORT_NETWORK',
    'e2e #8 a closed loopback port reaches the renderer as E_BUG_REPORT_NETWORK (never downgraded)',
    JSON.stringify(unreachable),
  )
  const networkCopy = resolveBugReportErrorMessage('zh', unreachable.code)
  check(
    typeof networkCopy === 'string' &&
      networkCopy.length > 0 &&
      networkCopy !== 'bugReport.err.network' &&
      !networkCopy.includes('bugReport.err'),
    'e2e #8 the zh network copy resolves cleanly',
    networkCopy,
  )

  // ── 9. Unconfigured relay → UNAVAILABLE ─────────────────────────────────
  currentEndpoint = `${unconfiguredRelay.url}${SUBMIT_PATH}`
  const unconfigured = await submitThroughRenderer({
    draft: { ...DRAFT, title: 'Unconfigured relay probe report' },
    clientSubmissionId: createBugReportSubmissionId(),
  })
  check(
    unconfigured.ok === false && unconfigured.code === 'E_BUG_REPORT_UNAVAILABLE',
    'e2e #9 a relay with no token reaches the renderer as E_BUG_REPORT_UNAVAILABLE',
    JSON.stringify(unconfigured),
  )
  const unavailableCopy = resolveBugReportErrorMessage('zh', unconfigured.code)
  check(
    typeof unavailableCopy === 'string' &&
      unavailableCopy.length > 0 &&
      !unavailableCopy.includes('bugReport.err'),
    'e2e #9 the zh unavailable copy resolves cleanly',
    unavailableCopy,
  )
  const githubCallsAtEnd = githubCalls
  check(
    githubCallsAtEnd === 4,
    'e2e: the unconfigured/duplicate/invalid paths added no further GitHub calls',
    String(githubCallsAtEnd),
  )
} catch (err) {
  check(false, `unexpected exception: ${err && err.message ? err.message : String(err)}`)
} finally {
  try {
    globalThis.fetch = realFetch
  } catch {
    // ignore restore failures
  }
  if (previousWindow === undefined) {
    delete globalThis.window
  } else {
    globalThis.window = previousWindow
  }
  for (const closeFn of cleanups.reverse()) {
    try {
      await closeFn()
    } catch {
      // ignore cleanup errors
    }
  }
}

console.log(`\nbugReportE2E.selfcheck.mjs: ${passed} passed / ${failed} failed`)
if (failed > 0) process.exit(1)
