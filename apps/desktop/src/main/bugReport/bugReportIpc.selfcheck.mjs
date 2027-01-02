#!/usr/bin/env node
/**
 * bugReportIpc selfcheck — why:
 *  - Anonymous bug reports must reach only the fixed hosted relay, reject
 *    unsafe/non-https endpoints (except loopback test servers), and never ship
 *    credentials, cookies, device ids, logs, or session identity.
 *  - The renderer input is validated strictly (unknown keys refused, public
 *    confirmation required, length/control-char bounds enforced).
 *  - A forged receipt URL (other repo/host or mismatched issue number) must
 *    never be misreported as success, and HTTP failures must map onto the
 *    closed error-code set with Retry-After preserved.
 *  - The IPC handler must reject untrusted frames/webContents and stay wired
 *    through main/index.ts + preload/index.ts.
 *
 * Run (repo root):
 *   node --import tsx apps/desktop/src/main/bugReport/bugReportIpc.selfcheck.mjs
 */
import http from 'node:http'
import { readFileSync } from 'node:fs'
import { installTsHooks } from '../../../scripts/selfcheckHarness.mjs'

installTsHooks()

let passed = 0
let failed = 0
function check(name, cond, extra) {
  if (cond) {
    passed++
    console.log(`PASS  ${name}`)
  } else {
    failed++
    console.log(`FAIL  ${name}${extra !== undefined ? ` — ${extra}` : ''}`)
  }
}

const {
  FIXED_BUG_REPORT_REPO,
  DEFAULT_BUG_REPORT_ORIGIN,
  BUG_REPORT_PATH,
  DEFAULT_BUG_REPORT_ENDPOINT,
  BUG_REPORT_ENDPOINT_ENV,
  BUG_REPORT_BASE_URL_ENV,
  BUG_REPORT_LIMITS,
  ISSUE_RECEIPT_URL_RE,
  resolveBugReportEndpoint,
  validateBugReportSubmitInput,
  submitBugReport,
} = await import('./client.ts')

// ── 1. Endpoint resolution ─────────────────────────────────────────────────
check('endpoint: fixed repo constant', FIXED_BUG_REPORT_REPO === 'haoyiyin/fatiaoagent')
check('endpoint: default origin/path/endpoint constants',
  DEFAULT_BUG_REPORT_ORIGIN === 'https://fatiaoagent-feedback.haoyi.workers.dev' &&
  BUG_REPORT_PATH === '/api/public/fatiaoagent/bug-reports' &&
  DEFAULT_BUG_REPORT_ENDPOINT === 'https://fatiaoagent-feedback.haoyi.workers.dev/api/public/fatiaoagent/bug-reports')
check('endpoint: default with empty env',
  resolveBugReportEndpoint({}) === 'https://fatiaoagent-feedback.haoyi.workers.dev/api/public/fatiaoagent/bug-reports')
check('endpoint: base URL joins cleanly without double slash',
  resolveBugReportEndpoint({ [BUG_REPORT_BASE_URL_ENV]: 'https://relay.example.com///' }) ===
    'https://relay.example.com/api/public/fatiaoagent/bug-reports')
check('endpoint: explicit endpoint wins over base URL',
  resolveBugReportEndpoint({
    [BUG_REPORT_BASE_URL_ENV]: 'https://relay.example.com',
    [BUG_REPORT_ENDPOINT_ENV]: 'https://custom.example.com/submit',
  }) === 'https://custom.example.com/submit')
check('endpoint: loopback http allowed',
  resolveBugReportEndpoint({ [BUG_REPORT_ENDPOINT_ENV]: 'http://127.0.0.1:4311/api/x' }) ===
    'http://127.0.0.1:4311/api/x' &&
  resolveBugReportEndpoint({ [BUG_REPORT_ENDPOINT_ENV]: 'http://localhost:4311/api/x' }) ===
    'http://localhost:4311/api/x' &&
  resolveBugReportEndpoint({ [BUG_REPORT_ENDPOINT_ENV]: 'http://[::1]:4311/api/x' }) ===
    'http://[::1]:4311/api/x')

function throws(fn) {
  try {
    fn()
    return false
  } catch {
    return true
  }
}
check('endpoint: http non-loopback rejected',
  throws(() => resolveBugReportEndpoint({ [BUG_REPORT_ENDPOINT_ENV]: 'http://evil.example/api' })))
check('endpoint: javascript scheme rejected',
  throws(() => resolveBugReportEndpoint({ [BUG_REPORT_ENDPOINT_ENV]: 'javascript:alert(1)' })))
check('endpoint: embedded credentials rejected',
  throws(() =>
    resolveBugReportEndpoint({
      [BUG_REPORT_ENDPOINT_ENV]: 'https://user:pass@fatiaoai.com/api/x',
    })))
check('endpoint: fragment rejected',
  throws(() =>
    resolveBugReportEndpoint({ [BUG_REPORT_ENDPOINT_ENV]: 'https://fatiaoai.com/api/x#frag' })))
check('endpoint: unsafe base URL rejected',
  throws(() => resolveBugReportEndpoint({ [BUG_REPORT_BASE_URL_ENV]: 'http://evil.example' })))
check('endpoint: dedicated base URL env is decoupled from FATIAO_AI_BASE_URL',
  resolveBugReportEndpoint({ FATIAO_AI_BASE_URL: 'https://relay.example.com' }) ===
    'https://fatiaoagent-feedback.haoyi.workers.dev/api/public/fatiaoagent/bug-reports')

// ── 2. Strict input validation ─────────────────────────────────────────────
const baseInput = {
  title: 'App crashes on start',
  steps: 'Open the app\nClick the start button',
  expected: 'The app should open the main window',
  actual: 'The app exits immediately with an error',
  confirmPublic: true,
  clientSubmissionId: 'client_submission_0001',
}

{
  const v = validateBugReportSubmitInput(baseInput)
  check('validate: valid input accepted', v.ok === true)
  check('validate: limits exported', BUG_REPORT_LIMITS.titleMin === 5 && BUG_REPORT_LIMITS.stepsMax === 2000)

  const noConfirm = { ...baseInput }
  delete noConfirm.confirmPublic
  const rMissing = validateBugReportSubmitInput(noConfirm)
  check('validate: missing confirmPublic -> CONFIRM_REQUIRED',
    rMissing.ok === false && rMissing.code === 'E_BUG_REPORT_CONFIRM_REQUIRED')
  const rFalse = validateBugReportSubmitInput({ ...baseInput, confirmPublic: false })
  check('validate: false confirmPublic -> CONFIRM_REQUIRED',
    rFalse.ok === false && rFalse.code === 'E_BUG_REPORT_CONFIRM_REQUIRED')

  const extraKeys = ['logs', 'sessionId', 'session', 'token', 'email', 'userId', 'repo']
  for (const key of extraKeys) {
    const r = validateBugReportSubmitInput({ ...baseInput, [key]: 'x' })
    check(`validate: extra key "${key}" rejected`,
      r.ok === false && r.code === 'E_BUG_REPORT_INVALID_INPUT')
  }

  const badCases = [
    ['title too short', { ...baseInput, title: 'abc' }],
    ['title too long', { ...baseInput, title: 'a'.repeat(121) }],
    ['title newline', { ...baseInput, title: 'hello\nworld' }],
    ['steps too short', { ...baseInput, steps: 'short' }],
    ['steps too long', { ...baseInput, steps: 'a'.repeat(2001) }],
    ['steps NUL', { ...baseInput, steps: 'valid steps here\u0000bad' }],
    ['expected too short', { ...baseInput, expected: 'abc' }],
    ['expected too long', { ...baseInput, expected: 'a'.repeat(1001) }],
    ['actual too short', { ...baseInput, actual: 'abc' }],
    ['actual too long', { ...baseInput, actual: 'a'.repeat(1001) }],
    ['clientSubmissionId too short', { ...baseInput, clientSubmissionId: 'short' }],
    ['clientSubmissionId bad chars', { ...baseInput, clientSubmissionId: 'bad id with spaces!!' }],
    ['locale invalid', { ...baseInput, locale: 'english' }],
  ]
  for (const [label, input] of badCases) {
    const r = validateBugReportSubmitInput(input)
    check(`validate: ${label} rejected`,
      r.ok === false && r.code === 'E_BUG_REPORT_INVALID_INPUT')
  }

  const crlf = validateBugReportSubmitInput({
    ...baseInput,
    title: '  Trimmed title here  ',
    steps: 'First line\r\nSecond line',
  })
  check('validate: trims and normalizes CRLF',
    crlf.ok === true && crlf.data.title === 'Trimmed title here' &&
    crlf.data.steps === 'First line\nSecond line')

  // `expected` / `actual` must be validated exactly like `steps` (same CRLF fold,
  // same control-character rejection). Without this, a NUL byte in `expected`
  // reached the relay and came back as an opaque remote 400 instead of a local
  // `E_BUG_REPORT_INVALID_INPUT`.
  for (const field of ['expected', 'actual']) {
    const nul = validateBugReportSubmitInput({
      ...baseInput,
      [field]: 'Valid looking text\u0000with a NUL',
    })
    check(`validate: ${field} NUL rejected`,
      nul.ok === false && nul.code === 'E_BUG_REPORT_INVALID_INPUT',
      JSON.stringify(nul))
    const bell = validateBugReportSubmitInput({
      ...baseInput,
      [field]: 'Valid looking text\u0007with a BEL',
    })
    check(`validate: ${field} BEL (\\u0007) rejected`,
      bell.ok === false && bell.code === 'E_BUG_REPORT_INVALID_INPUT',
      JSON.stringify(bell))
    const normalized = validateBugReportSubmitInput({
      ...baseInput,
      [field]: 'First line\r\nSecond line',
    })
    check(`validate: ${field} CRLF normalizes to LF`,
      normalized.ok === true && normalized.data[field] === 'First line\nSecond line',
      JSON.stringify(normalized))
    const escaped = validateBugReportSubmitInput({
      ...baseInput,
      [field]: 'Tabs\tand newlines\nstay allowed',
    })
    check(`validate: ${field} keeps tab/LF (no false positive)`,
      escaped.ok === true, JSON.stringify(escaped))
  }

  let fetched = 0
  const invalidSubmit = await submitBugReport(
    { ...baseInput, confirmPublic: false },
    { fetch: async () => { fetched++; throw new Error('should not fetch') } },
  )
  check('validate: invalid input never calls fetch',
    invalidSubmit.ok === false && fetched === 0)
}

// ── 3. Real loopback HTTP submission ───────────────────────────────────────
let scenario = 'happy'
let captured = null
const server = http.createServer(async (req, res) => {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const raw = Buffer.concat(chunks).toString('utf8')
  let body = null
  try { body = JSON.parse(raw) } catch { body = null }
  captured = { method: req.method, url: req.url, headers: req.headers, raw, body }

  const send = (status, payload, extraHeaders = {}) => {
    res.writeHead(status, { 'content-type': 'application/json', ...extraHeaders })
    res.end(JSON.stringify(payload))
  }

  if (scenario === 'happy') {
    send(201, {
      ok: true,
      issueNumber: 42,
      issueUrl: 'https://github.com/haoyiyin/fatiaoagent/issues/42',
      deduplicated: false,
    })
  } else if (scenario === 'evilUrl') {
    send(200, {
      ok: true,
      issueNumber: 42,
      issueUrl: 'https://evil.example/issues/42',
      deduplicated: false,
    })
  } else if (scenario === 'mismatch') {
    send(200, {
      ok: true,
      issueNumber: 42,
      issueUrl: 'https://github.com/haoyiyin/fatiaoagent/issues/43',
      deduplicated: false,
    })
  } else if (scenario === '429') {
    send(429, { ok: false, code: 'E_BUG_REPORT_RATE_LIMITED' }, { 'retry-after': '45' })
  } else if (scenario === '409') {
    send(409, { ok: false, code: 'E_BUG_REPORT_DUPLICATE' })
  } else if (scenario === '422') {
    send(422, { ok: false, code: 'E_BUG_REPORT_SENSITIVE_CONTENT' })
  } else if (scenario === '503') {
    send(503, { ok: false, code: 'E_BUG_REPORT_UNAVAILABLE', retryAfterSec: 30 })
  } else if (scenario === '500') {
    send(500, { ok: false, code: 'E_BUG_REPORT_UPSTREAM_ERROR' })
  } else if (scenario === '400') {
    send(400, { ok: false, code: 'E_BUG_REPORT_INVALID_INPUT' })
  } else if (scenario === '400confirm') {
    send(400, { ok: false, code: 'E_BUG_REPORT_CONFIRM_REQUIRED' })
  } else if (scenario === 'hang') {
    // Leave the response open; the client must abort on timeout.
  }
})

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const address = server.address()
const origin = `http://127.0.0.1:${address.port}`
const endpoint = `${origin}${BUG_REPORT_PATH}`

try {
  check('receipt regex anchored to fixed repo',
    ISSUE_RECEIPT_URL_RE.test('https://github.com/haoyiyin/fatiaoagent/issues/42') &&
    !ISSUE_RECEIPT_URL_RE.test('https://github.com/other/repo/issues/42'))

  scenario = 'happy'
  const happy = await submitBugReport(baseInput, { endpoint })
  check('submit: happy path receipt',
    happy.ok === true &&
    happy.value.issueNumber === 42 &&
    happy.value.issueUrl === 'https://github.com/haoyiyin/fatiaoagent/issues/42' &&
    happy.value.deduplicated === false,
    JSON.stringify(happy))
  check('submit: POST method and endpoint path',
    captured.method === 'POST' && captured.url === BUG_REPORT_PATH)
  check('submit: no credentials/cookies/device-id headers',
    captured.headers.authorization === undefined &&
    captured.headers.cookie === undefined &&
    captured.headers['x-fatiao-device-id'] === undefined)
  check('submit: only JSON content-type/accept headers requested',
    String(captured.headers['content-type']).includes('application/json') &&
    String(captured.headers.accept).includes('application/json'))
  check('submit: exact payload keys only',
    JSON.stringify(Object.keys(captured.body).sort()) ===
      JSON.stringify(['actual', 'clientSubmissionId', 'confirmPublic', 'expected', 'steps', 'title']),
    JSON.stringify(Object.keys(captured.body).sort()))
  check('submit: payload carries normalized values',
    captured.body.title === baseInput.title &&
    captured.body.steps === baseInput.steps &&
    captured.body.confirmPublic === true &&
    captured.body.clientSubmissionId === baseInput.clientSubmissionId)

  scenario = 'happy'
  const localized = await submitBugReport({ ...baseInput, locale: 'zh-CN' }, { endpoint })
  check('submit: locale forwarded when provided',
    localized.ok === true && captured.body.locale === 'zh-CN')

  scenario = 'evilUrl'
  const forged = await submitBugReport(baseInput, { endpoint })
  check('submit: forged receipt host rejected as upstream error',
    forged.ok === false && forged.code === 'E_BUG_REPORT_UPSTREAM_ERROR' &&
    forged.message === 'Invalid receipt returned by bug report service.',
    JSON.stringify(forged))

  scenario = 'mismatch'
  const mismatch = await submitBugReport(baseInput, { endpoint })
  check('submit: mismatched issue number rejected as upstream error',
    mismatch.ok === false && mismatch.code === 'E_BUG_REPORT_UPSTREAM_ERROR' &&
    mismatch.message === 'Invalid receipt returned by bug report service.',
    JSON.stringify(mismatch))

  scenario = '429'
  const rate = await submitBugReport(baseInput, { endpoint })
  check('submit: 429 maps to RATE_LIMITED with Retry-After',
    rate.ok === false && rate.code === 'E_BUG_REPORT_RATE_LIMITED' && rate.retryAfterSec === 45,
    JSON.stringify(rate))

  scenario = '409'
  const dup = await submitBugReport(baseInput, { endpoint })
  check('submit: 409 maps to DUPLICATE',
    dup.ok === false && dup.code === 'E_BUG_REPORT_DUPLICATE', JSON.stringify(dup))

  scenario = '422'
  const sensitive = await submitBugReport(baseInput, { endpoint })
  check('submit: 422 maps to SENSITIVE_CONTENT',
    sensitive.ok === false && sensitive.code === 'E_BUG_REPORT_SENSITIVE_CONTENT',
    JSON.stringify(sensitive))

  scenario = '503'
  const unavail = await submitBugReport(baseInput, { endpoint })
  check('submit: 503 maps to UNAVAILABLE with retryAfterSec',
    unavail.ok === false && unavail.code === 'E_BUG_REPORT_UNAVAILABLE' && unavail.retryAfterSec === 30,
    JSON.stringify(unavail))

  scenario = '500'
  const upstream = await submitBugReport(baseInput, { endpoint })
  check('submit: 500 maps to UPSTREAM_ERROR',
    upstream.ok === false && upstream.code === 'E_BUG_REPORT_UPSTREAM_ERROR',
    JSON.stringify(upstream))

  scenario = '400'
  const invalid = await submitBugReport(baseInput, { endpoint })
  check('submit: 400 maps to INVALID_INPUT',
    invalid.ok === false && invalid.code === 'E_BUG_REPORT_INVALID_INPUT', JSON.stringify(invalid))

  scenario = '400confirm'
  const confirm = await submitBugReport(baseInput, { endpoint })
  check('submit: 400 with server confirm code maps to CONFIRM_REQUIRED',
    confirm.ok === false && confirm.code === 'E_BUG_REPORT_CONFIRM_REQUIRED',
    JSON.stringify(confirm))

  scenario = 'hang'
  const timedOut = await submitBugReport(baseInput, { endpoint, timeoutMs: 100 })
  check('submit: timeout maps to NETWORK',
    timedOut.ok === false && timedOut.code === 'E_BUG_REPORT_NETWORK' &&
    timedOut.message === 'Unable to reach bug report service.',
    JSON.stringify(timedOut))

  const deadServer = http.createServer()
  await new Promise((resolve) => deadServer.listen(0, '127.0.0.1', resolve))
  const deadPort = deadServer.address().port
  await new Promise((resolve) => deadServer.close(resolve))
  const refused = await submitBugReport(baseInput, {
    endpoint: `http://127.0.0.1:${deadPort}${BUG_REPORT_PATH}`,
    timeoutMs: 2000,
  })
  check('submit: connection refused maps to NETWORK',
    refused.ok === false && refused.code === 'E_BUG_REPORT_NETWORK',
    JSON.stringify(refused))

  const badEndpoint = await submitBugReport(baseInput, {
    endpoint: 'http://evil.example/api',
    fetch: async () => { throw new Error('should not fetch') },
  })
  check('submit: invalid endpoint maps to UNAVAILABLE without fetch',
    badEndpoint.ok === false && badEndpoint.code === 'E_BUG_REPORT_UNAVAILABLE',
    JSON.stringify(badEndpoint))
} finally {
  server.closeAllConnections?.()
  await new Promise((resolve) => server.close(resolve))
}

// ── 4. IPC handler sender gating ───────────────────────────────────────────
{
  const { registerBugReportIpc, BUG_REPORT_IPC_CHANNEL } = await import('./ipc.ts')
  let handler = null
  let handledChannel = null
  const removed = []
  const fakeIpcMain = {
    removeHandler(channel) { removed.push(channel) },
    handle(channel, fn) { handledChannel = channel; handler = fn },
  }
  const mainFrame = { frameTreeNodeId: 11, processId: 1, routingId: 1 }
  const mainWindow = { webContents: { id: 7, mainFrame } }
  const submitted = []
  const fakeSubmit = async (params) => {
    submitted.push(params)
    return {
      ok: true,
      value: {
        issueNumber: 1,
        issueUrl: 'https://github.com/haoyiyin/fatiaoagent/issues/1',
        deduplicated: false,
      },
    }
  }

  registerBugReportIpc(() => mainWindow, { ipcMain: fakeIpcMain, submit: fakeSubmit })
  check('ipc: channel registered and prior handler removed',
    handledChannel === BUG_REPORT_IPC_CHANNEL &&
    BUG_REPORT_IPC_CHANNEL === 'bugReport:submit' &&
    removed.includes(BUG_REPORT_IPC_CHANNEL))

  const params = { ...baseInput }
  const trusted = await handler({ senderFrame: mainFrame }, params)
  check('ipc: trusted mainFrame accepted and forwarded',
    trusted.ok === true && submitted.length === 1 && submitted[0] === params)

  const child = await handler(
    { senderFrame: { frameTreeNodeId: 99, processId: 1, routingId: 2 } },
    params,
  )
  check('ipc: untrusted child iframe rejected',
    child.ok === false && child.code === 'E_BUG_REPORT_UNTRUSTED_SENDER' &&
    child.message === 'Untrusted sender' && submitted.length === 1,
    JSON.stringify(child))

  const wrongWc = await handler({ sender: { id: 8 } }, params)
  check('ipc: wrong webContents id rejected',
    wrongWc.ok === false && wrongWc.code === 'E_BUG_REPORT_UNTRUSTED_SENDER' &&
    submitted.length === 1,
    JSON.stringify(wrongWc))
}

// ── 5. Wiring checks (+ negative mutation control) ─────────────────────────
{
  const mainSrc = readFileSync(new URL('../index.ts', import.meta.url), 'utf8')
  const preloadSrc = readFileSync(new URL('../../preload/index.ts', import.meta.url), 'utf8')

  const wiringOk = (mainText, preloadText) =>
    mainText.includes("import { registerBugReportIpc } from './bugReport/ipc'") &&
    mainText.includes('registerBugReportIpc(() => mainWindow)') &&
    preloadText.includes('bugReportSubmit:') &&
    preloadText.includes("ipcRenderer.invoke('bugReport:submit', payload)")

  check('wiring: main index imports and registers bug report IPC', wiringOk(mainSrc, preloadSrc))

  const mutatedMain = mainSrc
    .split('\n')
    .filter((line) => !line.includes('registerBugReportIpc'))
    .join('\n')
  const mutatedPreload = preloadSrc
    .split('\n')
    .filter((line) => !line.includes('bugReportSubmit') && !line.includes('bugReport:submit'))
    .join('\n')
  check('wiring: negative control (stripped wiring fails)',
    wiringOk(mutatedMain, mutatedPreload) === false)
}

console.log(`\nbugReportIpc.selfcheck.mjs: ${passed} passed / ${failed} failed`)
if (failed > 0) process.exit(1)
