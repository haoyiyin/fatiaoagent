#!/usr/bin/env node
/**
 * Full-stack local E2E: renderer helpers → main IPC → main client → real
 * Cloudflare Worker → local loopback mock GitHub App API.
 *
 * Why this gate exists:
 *   Every other bug-report selfcheck tests ONE layer against a fake neighbour
 *   (`bugReport.selfcheck.mjs` fakes the bridge, `bugReportIpc.selfcheck.mjs`
 *   fakes the service, `worker.selfcheck.mjs` calls the Worker handler directly).
 *   Each layer can be green while the seam between them is broken: a code main
 *   returns and the renderer degrades, a payload key the Worker rejects, an
 *   idempotency key not reused on retry, or a local Cloudflare runtime issue
 *   (crypto.subtle PKCS#1 import, native rate-limit binding, lazy caches.default).
 *
 *   This harness wires the REAL modules together on loopback only:
 *     - real `createBugReportWorkerHandler` inside REAL local workerd/Miniflare
 *       when available (or a loopback Node http bridge when forced/absent),
 *     - real `registerBugReportIpc` (./ipc.ts) over a fake `ipcMain` whose
 *       sender is the trusted main frame (plus a child-frame negative check),
 *     - real `submitBugReport` / `resolveBugReportEndpoint` (./client.ts),
 *     - real `submitBugReportDraft` / `createBugReportSubmissionId` /
 *       `resolveBugReportErrorMessage` / `BUG_REPORT_REPO`
 *       (renderer layout/bugReport.ts) reached through
 *       `globalThis.window.api.bugReportSubmit`,
 *     - a loopback mock GitHub App API validating an ephemeral RSA-2048 PKCS#1
 *       RS256 JWT, installation token scoping, fixed repo, `labels: ['bug']`,
 *       and the exact formatted issue body.
 *
 *   Zero external network. Ephemeral keys are generated in memory and the only
 *   tokens are synthetic mock strings. Set `BUG_REPORT_E2E_FORCE_NODE_HANDLER=1`
 *   to force the Node handler fallback transport (e.g. standard Node CI without
 *   Miniflare).
 *
 * Run (repo root):
 *   node --import tsx apps/desktop/src/main/bugReport/bugReportE2E.selfcheck.mjs
 *   BUG_REPORT_E2E_FORCE_NODE_HANDLER=1 node --import tsx apps/desktop/src/main/bugReport/bugReportE2E.selfcheck.mjs
 *
 * Plain-`node` note: this file installs the ts resolve hooks itself via
 * `../../../scripts/selfcheckHarness.mjs`, so `node <file>` also works when the
 * TypeScript sources are importable by the runner.
 */
import http from 'node:http'
import crypto from 'node:crypto'
import path from 'node:path'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { installTsHooks } from '../../../scripts/selfcheckHarness.mjs'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const WORKER_SRC_DIR = path.resolve(__dirname, '../../../../../deploy/bug-report-worker/src')

// ── Transport selection: real local workerd/Miniflare, or Node handler bridge ─
// Load Miniflare BEFORE `installTsHooks()`: the TS resolve hook rewrites
// extensionless relative require() calls inside Miniflare's undici dependency
// to `.ts`, which breaks loading the preinstalled CJS bundle.
const FORCE_NODE_HANDLER = process.env.BUG_REPORT_E2E_FORCE_NODE_HANDLER === '1'
const MINIFLARE_FROM_ENV = process.env.CF_TOOLS_MINIFLARE
let MiniflareCtor = null
if (!FORCE_NODE_HANDLER) {
  const require = createRequire(import.meta.url)
  if (MINIFLARE_FROM_ENV) {
    const resolved = path.resolve(MINIFLARE_FROM_ENV)
    if (existsSync(resolved)) {
      try {
        const mod = require(resolved)
        const candidate = mod.Miniflare ?? mod.default?.Miniflare ?? mod.default
        if (typeof candidate === 'function') MiniflareCtor = candidate
      } catch {
        MiniflareCtor = null
      }
    }
  }
  if (!MiniflareCtor) {
    try {
      const mod = require('miniflare')
      const candidate = mod.Miniflare ?? mod.default?.Miniflare ?? mod.default
      if (typeof candidate === 'function') MiniflareCtor = candidate
    } catch {
      MiniflareCtor = null
    }
  }
}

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

const APP_ID = '1234567'
const INSTALLATION_ID = '999001'
const MOCK_INSTALLATION_TOKEN = 'ghs_e2e_mock_installation_token_123456'
const FIXED_REPO = 'haoyiyin/fatiaoagent'
const SUBMIT_PATH_EXPECTED = '/api/public/fatiaoagent/bug-reports'

// ── Load real modules ───────────────────────────────────────────────────────
const workerModule = await import(
  new URL('../../../../../deploy/bug-report-worker/src/index.mjs', import.meta.url).href
)
const { createBugReportWorkerHandler, formatGitHubIssueBody, SUBMIT_PATH } = workerModule
const {
  submitBugReport,
  resolveBugReportEndpoint,
  BUG_REPORT_ENDPOINT_ENV,
  BUG_REPORT_PATH,
} = await import('./client.ts')
const { registerBugReportIpc, BUG_REPORT_IPC_CHANNEL } = await import('./ipc.ts')
const {
  submitBugReportDraft,
  createBugReportSubmissionId,
  resolveBugReportErrorMessage,
  BUG_REPORT_REPO,
} = await import(new URL('../../renderer/src/layout/bugReport.ts', import.meta.url).href)

const TRANSPORT = MiniflareCtor ? 'workerd' : 'node-worker-handler'
console.log(`TRANSPORT=${TRANSPORT}`)

const cleanups = []
const workerOrigins = []
const workerInstances = []
let workerInstanceCounter = 0

function buildWorkerManifest() {
  const workerRoot = path.resolve(WORKER_SRC_DIR, '..')
  const wranglerRaw = readFileSync(path.join(workerRoot, 'wrangler.jsonc'), 'utf8')
  const mainMatch = /"main"\s*:\s*"([^"]+)"/.exec(wranglerRaw)
  const main = mainMatch ? mainMatch[1] : null
  if (main !== 'src/entry.mjs') {
    throw new Error(`wrangler.jsonc main must be src/entry.mjs, got ${JSON.stringify(main)}`)
  }
  const modules = {}
  for (const file of ['entry.mjs', 'index.mjs', 'githubApp.mjs', 'sensitiveCheck.mjs']) {
    const moduleName = `src/${file}`
    modules[moduleName] = {
      type: 'esm',
      contents: readFileSync(path.join(WORKER_SRC_DIR, file), 'utf8'),
    }
  }
  return { mainModule: main, modulesRoot: workerRoot, modules }
}

async function startWorker({ bindings, rateLimits, nodeOverrides = {} }) {
  let instance
  let disposed = false

  if (TRANSPORT === 'workerd') {
    const env = {}
    for (const [key, value] of Object.entries(bindings)) {
      env[key] = { type: 'text', value: String(value) }
    }
    const ipLimit = rateLimits?.ip ?? { namespace: '4101', limit: 1000, period: 60 }
    const globalLimit = rateLimits?.global ?? { namespace: '4102', limit: 1000, period: 60 }
    env.BUG_REPORT_IP_LIMITER = {
      type: 'rate-limit',
      namespace: ipLimit.namespace,
      simple: { limit: ipLimit.limit, period: ipLimit.period },
    }
    env.BUG_REPORT_GLOBAL_LIMITER = {
      type: 'rate-limit',
      namespace: globalLimit.namespace,
      simple: { limit: globalLimit.limit, period: globalLimit.period },
    }
    const mf = new MiniflareCtor({
      host: '127.0.0.1',
      port: 0,
      logRequests: false,
      telemetry: { enabled: false },
      cf: {},
      workers: [
        {
          config: {
            name: `fatiaoagent-bug-report-e2e-${workerInstanceCounter++}`,
            compatibilityDate: '2026-12-01',
            manifest: buildWorkerManifest(),
            env,
          },
        },
      ],
    })
    let url
    try {
      url = (await mf.ready).toString().replace(/\/+$/, '')
    } catch (err) {
      try {
        await mf.dispose()
      } catch {
        // ignore dispose errors on failed startup
      }
      throw err
    }
    instance = {
      url,
      dispose: async () => {
        if (disposed) return
        disposed = true
        try {
          await mf.dispose()
        } catch {
          // ignore dispose errors during cleanup
        }
      },
    }
  } else {
    const env = { ...bindings, ...nodeOverrides }
    const handler = createBugReportWorkerHandler({ cache: null })
    const server = http.createServer(async (req, res) => {
      try {
        const chunks = []
        for await (const chunk of req) chunks.push(chunk)
        const method = (req.method || 'GET').toUpperCase()
        const headers = new Headers()
        for (const [key, value] of Object.entries(req.headers)) {
          if (value === undefined) continue
          if (Array.isArray(value)) {
            for (const item of value) headers.append(key, item)
          } else {
            headers.set(key, value)
          }
        }
        const requestInit = { method, headers }
        if (method !== 'GET' && method !== 'HEAD') {
          requestInit.body = Buffer.concat(chunks)
        }
        const url = `http://127.0.0.1:${server.address().port}${req.url || '/'}`
        const response = await handler(new Request(url, requestInit), env)
        const bodyBuffer = Buffer.from(await response.arrayBuffer())
        const responseHeaders = {}
        for (const [key, value] of response.headers.entries()) {
          responseHeaders[key] = value
        }
        res.writeHead(response.status, responseHeaders)
        res.end(bodyBuffer)
      } catch (err) {
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            ok: false,
            code: 'E_BUG_REPORT_UPSTREAM_ERROR',
            message: String(err && err.message ? err.message : err),
          }),
        )
      }
    })
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject)
        resolve()
      })
    })
    const port = server.address().port
    instance = {
      url: `http://127.0.0.1:${port}`,
      dispose: async () => {
        if (disposed) return
        disposed = true
        if (!server.listening) return
        await new Promise((resolve) => {
          server.close(() => resolve())
          if (typeof server.closeIdleConnections === 'function') server.closeIdleConnections()
          if (typeof server.closeAllConnections === 'function') server.closeAllConnections()
        })
      },
    }
  }

  workerOrigins.push(instance.url)
  workerInstances.push(instance)
  cleanups.push(instance.dispose)
  return instance
}

// ── Ephemeral RSA-2048 (PKCS#1 GitHub .pem shape) ───────────────────────────
const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
const pkcs1Pem = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString()
const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()

function verifyJwt(jwt, expectedIss) {
  const parts = String(jwt).split('.')
  if (parts.length !== 3) return { ok: false, reason: 'not-three-parts' }
  let header
  let payload
  try {
    header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'))
    payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'))
  } catch {
    return { ok: false, reason: 'invalid-json' }
  }
  let signatureValid = false
  try {
    signatureValid = crypto.verify(
      'RSA-SHA256',
      Buffer.from(`${parts[0]}.${parts[1]}`),
      publicKeyPem,
      Buffer.from(parts[2], 'base64url'),
    )
  } catch {
    signatureValid = false
  }
  const ok =
    signatureValid &&
    header.alg === 'RS256' &&
    header.typ === 'JWT' &&
    payload.iss === String(expectedIss) &&
    Number.isInteger(payload.iat) &&
    Number.isInteger(payload.exp) &&
    payload.exp - payload.iat === 600 &&
    payload.exp > Math.floor(Date.now() / 1000)
  return {
    ok,
    header,
    payload,
    reason: ok ? undefined : 'invalid-claims-or-signature',
  }
}

function isValidTokenScope(json) {
  if (json === null || typeof json !== 'object' || Array.isArray(json)) return false
  const keys = Object.keys(json).sort()
  if (JSON.stringify(keys) !== JSON.stringify(['permissions', 'repositories'])) return false
  if (
    !Array.isArray(json.repositories) ||
    json.repositories.length !== 1 ||
    json.repositories[0] !== 'fatiaoagent'
  ) {
    return false
  }
  if (
    json.permissions === null ||
    typeof json.permissions !== 'object' ||
    Array.isArray(json.permissions)
  ) {
    return false
  }
  const permissionKeys = Object.keys(json.permissions)
  return (
    permissionKeys.length === 1 &&
    permissionKeys[0] === 'issues' &&
    json.permissions.issues === 'write'
  )
}

function parseExactIssueBody(body) {
  if (typeof body !== 'string') return null
  const suffix = '\n\n---\n_Submitted anonymously via Fatiao Agent in-app bug report form._'
  if (!body.endsWith(suffix)) return null
  const core = body.slice(0, body.length - suffix.length)
  const match =
    /^### Steps to Reproduce\n([\s\S]+)\n\n### Expected Result\n([\s\S]+)\n\n### Actual Result\n([\s\S]+)$/.exec(
      core,
    )
  if (!match) return null
  const parsed = { steps: match[1], expected: match[2], actual: match[3] }
  return formatGitHubIssueBody(parsed) === body ? parsed : null
}

// ── Loopback mock GitHub App API ────────────────────────────────────────────
async function startMockGitHub() {
  const state = {
    tokenRequests: [],
    issueRequests: [],
    issueCounter: 0,
    issueDelayMs: 0,
    failIssues: false,
    validationErrors: [],
  }

  const server = http.createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const rawBody = Buffer.concat(chunks).toString('utf8')
    let jsonBody = null
    try {
      jsonBody = JSON.parse(rawBody)
    } catch {
      jsonBody = null
    }
    const baseRecord = {
      method: req.method,
      url: req.url,
      headers: req.headers,
      rawBody,
      jsonBody,
    }

    if (
      req.method === 'POST' &&
      req.url === `/app/installations/${INSTALLATION_ID}/access_tokens`
    ) {
      const authorization = String(req.headers.authorization || '')
      const jwt = authorization.startsWith('Bearer ') ? authorization.slice('Bearer '.length) : ''
      const jwtCheck = verifyJwt(jwt, APP_ID)
      const errors = []
      if (!jwtCheck.ok) errors.push(`invalid app JWT (${jwtCheck.reason || 'unknown'})`)
      if (!isValidTokenScope(jsonBody)) {
        errors.push('installation token request is not scoped to fatiaoagent issues:write')
      }
      const record = { ...baseRecord, jwt, jwtCheck, errors }
      state.tokenRequests.push(record)
      if (errors.length > 0) {
        state.validationErrors.push(...errors.map((e) => `token: ${e}`))
        res.writeHead(401, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ message: 'invalid app authentication' }))
        return
      }
      res.writeHead(201, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          token: MOCK_INSTALLATION_TOKEN,
          expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        }),
      )
      return
    }

    if (req.method === 'POST' && /^\/repos\/[^/]+\/[^/]+\/issues$/.test(req.url || '')) {
      const errors = []
      if (req.url !== `/repos/${FIXED_REPO}/issues`) {
        errors.push(`issue request targeted unexpected repo path: ${req.url}`)
      }
      if (req.headers.authorization !== `Bearer ${MOCK_INSTALLATION_TOKEN}`) {
        errors.push('issue request did not use the issued installation token')
      }
      if (jsonBody === null || typeof jsonBody !== 'object' || Array.isArray(jsonBody)) {
        errors.push('issue request body is not a JSON object')
      } else {
        if (
          JSON.stringify(Object.keys(jsonBody).sort()) !==
          JSON.stringify(['body', 'labels', 'title'])
        ) {
          errors.push(`issue request has unexpected keys: ${Object.keys(jsonBody).sort().join(',')}`)
        }
        if (typeof jsonBody.title !== 'string' || jsonBody.title.trim() === '') {
          errors.push('issue request title is missing')
        }
        if (
          !Array.isArray(jsonBody.labels) ||
          jsonBody.labels.length !== 1 ||
          jsonBody.labels[0] !== 'bug'
        ) {
          errors.push('issue request labels are not exactly ["bug"]')
        }
        if (!parseExactIssueBody(jsonBody.body)) {
          errors.push('issue request body does not match exact formatted markdown')
        }
      }
      const record = { ...baseRecord, errors }
      state.issueRequests.push(record)
      if (errors.length > 0) {
        state.validationErrors.push(...errors.map((e) => `issue: ${e}`))
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ message: 'invalid issue request' }))
        return
      }
      if (state.failIssues) {
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ message: 'synthetic upstream failure' }))
        return
      }
      if (state.issueDelayMs > 0) await delay(state.issueDelayMs)
      state.issueCounter += 1
      const issueNumber = state.issueCounter
      res.writeHead(201, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          number: issueNumber,
          html_url: `https://github.com/${FIXED_REPO}/issues/${issueNumber}`,
        }),
      )
      return
    }

    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ message: 'not found' }))
  })

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  const port = server.address().port
  const close = async () => {
    if (!server.listening) return
    await new Promise((resolve) => {
      server.close(() => resolve())
      if (typeof server.closeIdleConnections === 'function') server.closeIdleConnections()
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections()
    })
  }
  cleanups.push(close)
  return {
    url: `http://127.0.0.1:${port}`,
    state,
    setIssueDelay(ms) {
      state.issueDelayMs = ms
    },
    setFailIssues(flag) {
      state.failIssues = flag
    },
    close,
  }
}

async function reserveClosedEndpoint() {
  const probe = http.createServer()
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve))
  const port = probe.address().port
  await new Promise((resolve) => probe.close(resolve))
  return `http://127.0.0.1:${port}${BUG_REPORT_PATH}`
}

// ── Fetch spy: observe exact client→Worker requests/responses ───────────────
function headerEntries(headersInit) {
  const out = {}
  if (!headersInit) return out
  if (typeof headersInit.forEach === 'function' && typeof headersInit.get === 'function') {
    headersInit.forEach((value, key) => {
      out[String(key).toLowerCase()] = String(value)
    })
    return out
  }
  if (Array.isArray(headersInit)) {
    for (const pair of headersInit) {
      if (Array.isArray(pair) && pair.length >= 2) {
        out[String(pair[0]).toLowerCase()] = String(pair[1])
      }
    }
    return out
  }
  if (typeof headersInit === 'object') {
    for (const [key, value] of Object.entries(headersInit)) {
      if (value !== undefined) out[String(key).toLowerCase()] = String(value)
    }
  }
  return out
}

const workerRequests = []
const realFetch = globalThis.fetch
globalThis.fetch = async function e2eCountingFetch(input, init) {
  const url =
    typeof input === 'string' ? input : input instanceof URL ? input.href : input?.url
  const href = String(url ?? '')
  const isWorker = workerOrigins.some((origin) => href.startsWith(origin))
  const requestHeaders = headerEntries(init?.headers)
  let response
  try {
    response = await realFetch(input, init)
  } catch (err) {
    if (isWorker) {
      workerRequests.push({
        url: href,
        headers: requestHeaders,
        body: init?.body,
        error: err && err.message ? err.message : String(err),
      })
    }
    throw err
  }
  if (isWorker) {
    let responseText = null
    const responseHeaders = {}
    try {
      if (response && response.headers && typeof response.headers.forEach === 'function') {
        response.headers.forEach((value, key) => {
          responseHeaders[String(key).toLowerCase()] = String(value)
        })
      }
      if (response && typeof response.clone === 'function') {
        const clone = response.clone()
        responseText = await clone.text()
      }
    } catch {
      responseText = null
    }
    workerRequests.push({
      url: href,
      headers: requestHeaders,
      body: init?.body,
      status: response.status,
      responseHeaders,
      responseText,
    })
  }
  return response
}

// ── IPC wiring: fake ipcMain + trusted main frame ───────────────────────────
let currentEndpoint = ''
const submitBound = (payload) =>
  submitBugReport(payload, {
    endpoint: resolveBugReportEndpoint({ [BUG_REPORT_ENDPOINT_ENV]: currentEndpoint }),
  })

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

const submitThroughRenderer = (input) =>
  submitBugReportDraft({ confirmPublic: true, locale: 'zh', ...input })

function makeDraft(tag) {
  return {
    title: `Library panel crashes opening deck ${tag}`,
    steps: `1. Open the app (${tag})\n2. Click Library\n3. Open the deck card`,
    expected: `The deck opens in the editor without any error (${tag})`,
    actual: `The library panel turns blank and the renderer reloads (${tag})`,
  }
}

const ipcPayload = (draft, overrides = {}) => ({
  title: draft.title,
  steps: draft.steps,
  expected: draft.expected,
  actual: draft.actual,
  confirmPublic: true,
  clientSubmissionId: createBugReportSubmissionId(),
  locale: 'zh',
  ...overrides,
})

function setEndpoint(worker) {
  currentEndpoint = `${worker.url}${SUBMIT_PATH}`
}

const issueUrlFor = (n) => `https://github.com/${FIXED_REPO}/issues/${n}`

const mock = await startMockGitHub()

try {
  check(handler !== null, 'ipc: real registerBugReportIpc bound bugReport:submit to the fake ipcMain')
  check(
    BUG_REPORT_IPC_CHANNEL === 'bugReport:submit',
    'ipc: channel name matches the preload allowlist',
  )
  check(
    SUBMIT_PATH === SUBMIT_PATH_EXPECTED && BUG_REPORT_PATH === SUBMIT_PATH_EXPECTED,
    'worker/client: submit path is identical across the Worker and main client',
  )
  check(BUG_REPORT_REPO === FIXED_REPO, 'repo: renderer constant matches the fixed GitHub repo')
  check(
    pkcs1Pem.includes('-----BEGIN RSA PRIVATE KEY-----'),
    'crypto: uses an ephemeral PKCS#1 RSA-2048 key (GitHub .pem shape)',
  )

  // ── Scenario 1: unconfigured Worker (even with PAT present) ──────────────
  const unconfiguredWorker = await startWorker({
    bindings: {
      GITHUB_API_BASE_URL: mock.url,
      GITHUB_ISSUES_TOKEN: `ghp_${'a'.repeat(36)}`,
      IP_RATE_LIMIT_PERIOD_SEC: '60',
      GLOBAL_RATE_LIMIT_PERIOD_SEC: '60',
      ISOLATE_IP_MAX_REQUESTS: '1000',
      ISOLATE_GLOBAL_MAX_REQUESTS: '1000',
    },
  })
  setEndpoint(unconfiguredWorker)
  const unconfiguredResult = await submitThroughRenderer({
    draft: makeDraft('unconfigured'),
    clientSubmissionId: createBugReportSubmissionId(),
  })
  check(
    unconfiguredResult.ok === false && unconfiguredResult.code === 'E_BUG_REPORT_UNAVAILABLE',
    'e2e #1 unconfigured Worker (even with GITHUB_ISSUES_TOKEN PAT present) returns E_BUG_REPORT_UNAVAILABLE',
    JSON.stringify(unconfiguredResult),
  )
  check(
    mock.state.tokenRequests.length === 0 && mock.state.issueRequests.length === 0,
    'e2e #1 unconfigured Worker makes zero GitHub calls',
  )
  await unconfiguredWorker.dispose()

  // ── Configured Worker for scenarios 2–8 ──────────────────────────────────
  const configuredWorker = await startWorker({
    bindings: {
      GITHUB_APP_ID: APP_ID,
      GITHUB_APP_INSTALLATION_ID: INSTALLATION_ID,
      GITHUB_APP_PRIVATE_KEY: pkcs1Pem,
      GITHUB_API_BASE_URL: mock.url,
      IP_RATE_LIMIT_PERIOD_SEC: '60',
      GLOBAL_RATE_LIMIT_PERIOD_SEC: '60',
      ISOLATE_IP_MAX_REQUESTS: '1000',
      ISOLATE_GLOBAL_MAX_REQUESTS: '1000',
    },
  })
  setEndpoint(configuredWorker)
  check(
    resolveBugReportEndpoint({ [BUG_REPORT_ENDPOINT_ENV]: currentEndpoint }) === currentEndpoint,
    'client: resolveBugReportEndpoint honors FATIAO_BUG_REPORT_ENDPOINT for the loopback Worker',
  )

  // ── Scenario 2: happy path renderer → IPC → Worker → GitHub App → Issue #1 ─
  const happyDraft = makeDraft('happy')
  const happyId = createBugReportSubmissionId()
  const workerCallsBeforeHappy = workerRequests.length
  const happy = await submitThroughRenderer({
    draft: happyDraft,
    clientSubmissionId: happyId,
    locale: 'zh',
  })
  check(
    happy.ok === true &&
      happy.value.issueNumber === 1 &&
      happy.value.issueUrl === issueUrlFor(1) &&
      happy.value.deduplicated === false,
    'e2e #2 happy path returns receipt { issueNumber: 1, issueUrl: issues/1, deduplicated: false }',
    JSON.stringify(happy),
  )
  check(
    workerRequests.length === workerCallsBeforeHappy + 1,
    'e2e #2 renderer submission hits the Worker exactly once',
  )
  const happyWorkerReq = workerRequests[workerCallsBeforeHappy] || {}
  check(happyWorkerReq.status === 201, 'e2e #2 Worker responds HTTP 201', String(happyWorkerReq.status))
  const happyHeaderKeys = Object.keys(happyWorkerReq.headers || {})
  check(
    !happyHeaderKeys.includes('authorization') &&
      !happyHeaderKeys.includes('cookie') &&
      !happyHeaderKeys.includes('x-fatiao-device-id'),
    'e2e #2 client sends zero authorization/cookie/x-fatiao-device-id headers',
    happyHeaderKeys.join(','),
  )
  let happyClientBody = null
  try {
    happyClientBody = JSON.parse(String(happyWorkerReq.body ?? ''))
  } catch {
    happyClientBody = null
  }
  check(
    happyClientBody !== null &&
      JSON.stringify(Object.keys(happyClientBody).sort()) ===
        JSON.stringify([
          'actual',
          'clientSubmissionId',
          'confirmPublic',
          'expected',
          'locale',
          'steps',
          'title',
        ]),
    'e2e #2 client sends exact allowed JSON keys only (no logs/session/token)',
    JSON.stringify(Object.keys(happyClientBody || {}).sort()),
  )
  check(
    !String(happyWorkerReq.body ?? '').includes(MOCK_INSTALLATION_TOKEN) &&
      !String(happyWorkerReq.body ?? '').includes('BEGIN RSA PRIVATE KEY'),
    'e2e #2 client body carries no GitHub token or private key',
  )

  const happyIssueReq = mock.state.issueRequests[0] || {}
  check(
    happyIssueReq.method === 'POST' &&
      happyIssueReq.url === `/repos/${FIXED_REPO}/issues`,
    'e2e #2 GitHub receives POST /repos/haoyiyin/fatiaoagent/issues',
    `${happyIssueReq.method} ${happyIssueReq.url}`,
  )
  check(
    happyIssueReq.jsonBody?.title === happyDraft.title &&
      happyIssueReq.jsonBody?.body ===
        formatGitHubIssueBody({
          steps: happyDraft.steps,
          expected: happyDraft.expected,
          actual: happyDraft.actual,
        }) &&
      JSON.stringify(happyIssueReq.jsonBody?.labels) === JSON.stringify(['bug']),
    'e2e #2 GitHub receives exact { title, body, labels: [bug] } with formatted issue body',
  )
  check(
    JSON.stringify(Object.keys(happyIssueReq.jsonBody ?? {}).sort()) ===
      JSON.stringify(['body', 'labels', 'title']),
    'e2e #2 GitHub issue payload has only title/body/labels keys',
    JSON.stringify(Object.keys(happyIssueReq.jsonBody ?? {}).sort()),
  )
  check(
    !String(happyIssueReq.jsonBody?.body ?? '').includes(happyId) &&
      !String(happyIssueReq.jsonBody?.body ?? '').includes('confirmPublic') &&
      !String(happyIssueReq.jsonBody?.body ?? '').includes('clientSubmissionId'),
    'e2e #2 GitHub issue body leaks no client submission metadata',
  )
  const happyTokenReq = mock.state.tokenRequests[0] || {}
  check(
    mock.state.tokenRequests.length === 1 &&
      happyTokenReq.errors?.length === 0 &&
      happyTokenReq.jwtCheck?.ok === true,
    'e2e #2 Worker signs a valid RS256 GitHub App JWT (PKCS#1 key) verified by mock',
  )
  check(
    JSON.stringify(happyTokenReq.jsonBody) ===
      JSON.stringify({ repositories: ['fatiaoagent'], permissions: { issues: 'write' } }),
    'e2e #2 installation token request is scoped to fatiaoagent issues:write',
  )

  // ── Scenario 3: sensitive content → 422, no GitHub call, then scrub/retry ─
  const secretEmail = 'alice@company.com'
  const secretKey = `sk-proj-${'b'.repeat(24)}`
  const secretPath = '/Users/alice'
  const sensitiveDraft = {
    ...makeDraft('sensitive'),
    steps: `1. Open settings\n2. Paste ${secretEmail} and ${secretKey} at ${secretPath}\n3. Save`,
  }
  const sensitiveId = createBugReportSubmissionId()
  const workerCallsBeforeSensitive = workerRequests.length
  const tokenCallsBeforeSensitive = mock.state.tokenRequests.length
  const issueCallsBeforeSensitive = mock.state.issueRequests.length
  const sensitiveResult = await submitThroughRenderer({
    draft: sensitiveDraft,
    clientSubmissionId: sensitiveId,
  })
  check(
    sensitiveResult.ok === false && sensitiveResult.code === 'E_BUG_REPORT_SENSITIVE_CONTENT',
    'e2e #3 sensitive content returns E_BUG_REPORT_SENSITIVE_CONTENT to the client',
    JSON.stringify(sensitiveResult),
  )
  const sensitiveWorkerReq = workerRequests[workerCallsBeforeSensitive] || {}
  check(
    sensitiveWorkerReq.status === 422,
    'e2e #3 Worker returns HTTP 422 for sensitive content',
    String(sensitiveWorkerReq.status),
  )
  const sensitiveSurface = `${JSON.stringify(sensitiveResult)}\n${String(
    sensitiveWorkerReq.responseText ?? '',
  )}`
  check(
    !sensitiveSurface.includes(secretEmail) &&
      !sensitiveSurface.includes(secretKey) &&
      !sensitiveSurface.includes(secretPath),
    'e2e #3 sensitive response never echoes the raw secret values',
  )
  const sensitiveCopyZh = resolveBugReportErrorMessage('zh', 'E_BUG_REPORT_SENSITIVE_CONTENT')
  const sensitiveCopyEn = resolveBugReportErrorMessage('en', 'E_BUG_REPORT_SENSITIVE_CONTENT')
  check(
    sensitiveCopyZh.length > 0 &&
      sensitiveCopyEn.length > 0 &&
      sensitiveCopyZh !== sensitiveCopyEn &&
      !sensitiveCopyZh.includes('bugReport.') &&
      !sensitiveCopyEn.includes('bugReport.') &&
      !sensitiveCopyZh.includes(secretEmail) &&
      !sensitiveCopyEn.includes(secretKey),
    'e2e #3 localized zh/en sensitive-content copy resolves without raw secret echo',
  )
  check(
    mock.state.tokenRequests.length === tokenCallsBeforeSensitive &&
      mock.state.issueRequests.length === issueCallsBeforeSensitive,
    'e2e #3 sensitive content makes zero GitHub calls',
  )
  const scrubbedDraft = {
    ...sensitiveDraft,
    steps: '1. Open settings (scrubbed)\n2. Remove contact details and key\n3. Save',
  }
  const scrubbed = await submitThroughRenderer({
    draft: scrubbedDraft,
    clientSubmissionId: sensitiveId,
  })
  check(
    scrubbed.ok === true &&
      scrubbed.value.issueNumber === 2 &&
      scrubbed.value.issueUrl === issueUrlFor(2) &&
      scrubbed.value.deduplicated === false,
    'e2e #3 removing sensitive content and resubmitting same id succeeds with Issue #2',
    JSON.stringify(scrubbed),
  )

  // ── Scenario 4: concurrent double-click + sequential replay same id ──────
  const sameIdDraft = makeDraft('same-id')
  const sameId = createBugReportSubmissionId()
  mock.setIssueDelay(150)
  const workerCallsBeforeSame = workerRequests.length
  const issueCallsBeforeSame = mock.state.issueRequests.length
  const [sameA, sameB] = await Promise.all([
    submitThroughRenderer({ draft: sameIdDraft, clientSubmissionId: sameId }),
    submitThroughRenderer({ draft: sameIdDraft, clientSubmissionId: sameId }),
  ])
  mock.setIssueDelay(0)
  const sameCreated = [sameA, sameB].find(
    (r) => r.ok === true && r.value.deduplicated === false,
  )
  const sameReplayed = [sameA, sameB].find(
    (r) => r.ok === true && r.value.deduplicated === true,
  )
  check(
    sameCreated &&
      sameReplayed &&
      sameCreated.value.issueNumber === 3 &&
      sameReplayed.value.issueNumber === 3 &&
      sameCreated.value.issueUrl === issueUrlFor(3) &&
      sameReplayed.value.issueUrl === issueUrlFor(3),
    'e2e #4 concurrent double-click same clientSubmissionId creates one Issue #3 + deduplicated receipt',
    JSON.stringify([sameA, sameB]),
  )
  const sameWorkerStatuses = workerRequests
    .slice(workerCallsBeforeSame)
    .map((r) => r.status)
    .sort((a, b) => a - b)
  check(
    JSON.stringify(sameWorkerStatuses) === JSON.stringify([200, 201]),
    'e2e #4 concurrent double-click returns one HTTP 201 and one HTTP 200',
    JSON.stringify(sameWorkerStatuses),
  )
  check(
    mock.state.issueRequests.length === issueCallsBeforeSame + 1,
    'e2e #4 concurrent double-click creates exactly one GitHub Issue',
  )
  const issueCallsBeforeReplay = mock.state.issueRequests.length
  const replay = await submitThroughRenderer({
    draft: sameIdDraft,
    clientSubmissionId: sameId,
  })
  check(
    replay.ok === true &&
      replay.value.deduplicated === true &&
      replay.value.issueNumber === 3 &&
      replay.value.issueUrl === issueUrlFor(3),
    'e2e #4 sequential replay same clientSubmissionId returns deduplicated:true receipt for Issue #3',
    JSON.stringify(replay),
  )
  check(
    mock.state.issueRequests.length === issueCallsBeforeReplay,
    'e2e #4 sequential replay makes zero additional GitHub calls',
  )

  // ── Scenario 5: different id + identical content (sequential & concurrent)
  const sequentialDupDraft = makeDraft('sequential-dup')
  const sequentialDupFirst = await submitThroughRenderer({
    draft: sequentialDupDraft,
    clientSubmissionId: createBugReportSubmissionId(),
  })
  check(
    sequentialDupFirst.ok === true &&
      sequentialDupFirst.value.issueNumber === 4 &&
      sequentialDupFirst.value.deduplicated === false,
    'e2e #5 sequential duplicate setup creates Issue #4',
    JSON.stringify(sequentialDupFirst),
  )
  const workerCallsBeforeSeqDup = workerRequests.length
  const issueCallsBeforeSeqDup = mock.state.issueRequests.length
  const sequentialDup = await submitThroughRenderer({
    draft: sequentialDupDraft,
    clientSubmissionId: createBugReportSubmissionId(),
  })
  check(
    sequentialDup.ok === false && sequentialDup.code === 'E_BUG_REPORT_DUPLICATE',
    'e2e #5 identical content with a different id sequentially returns E_BUG_REPORT_DUPLICATE',
    JSON.stringify(sequentialDup),
  )
  const seqDupWorkerReq = workerRequests[workerCallsBeforeSeqDup] || {}
  check(
    seqDupWorkerReq.status === 409,
    'e2e #5 sequential duplicate returns HTTP 409',
    String(seqDupWorkerReq.status),
  )
  check(
    !JSON.stringify(sequentialDup).includes('https://github.com/') &&
      !JSON.stringify(sequentialDup).includes('issues/4') &&
      !String(seqDupWorkerReq.responseText ?? '').includes('https://github.com/') &&
      !String(seqDupWorkerReq.responseText ?? '').includes('issues/4'),
    'e2e #5 duplicate response leaks zero prior issue URL/number',
  )
  check(
    mock.state.issueRequests.length === issueCallsBeforeSeqDup,
    'e2e #5 sequential duplicate makes zero GitHub calls',
  )
  const dupCopyZh = resolveBugReportErrorMessage('zh', 'E_BUG_REPORT_DUPLICATE')
  const dupCopyEn = resolveBugReportErrorMessage('en', 'E_BUG_REPORT_DUPLICATE')
  check(
    dupCopyZh.length > 0 &&
      dupCopyEn.length > 0 &&
      dupCopyZh !== dupCopyEn &&
      !dupCopyZh.includes('bugReport.') &&
      !dupCopyEn.includes('bugReport.'),
    'e2e #5 localized zh/en duplicate copy resolves cleanly',
  )

  const concurrentDupDraft = makeDraft('concurrent-dup')
  mock.setIssueDelay(150)
  const workerCallsBeforeConcurrentDup = workerRequests.length
  const issueCallsBeforeConcurrentDup = mock.state.issueRequests.length
  const [concurrentDupA, concurrentDupB] = await Promise.all([
    submitThroughRenderer({
      draft: concurrentDupDraft,
      clientSubmissionId: createBugReportSubmissionId(),
    }),
    submitThroughRenderer({
      draft: concurrentDupDraft,
      clientSubmissionId: createBugReportSubmissionId(),
    }),
  ])
  mock.setIssueDelay(0)
  const concurrentDupWinner = [concurrentDupA, concurrentDupB].find((r) => r.ok === true)
  const concurrentDupLoser = [concurrentDupA, concurrentDupB].find((r) => r.ok === false)
  check(
    concurrentDupWinner &&
      concurrentDupWinner.value.issueNumber === 5 &&
      concurrentDupWinner.value.deduplicated === false &&
      concurrentDupLoser &&
      concurrentDupLoser.code === 'E_BUG_REPORT_DUPLICATE',
    'e2e #5 concurrent identical content with different ids returns one Issue #5 and one E_BUG_REPORT_DUPLICATE',
    JSON.stringify([concurrentDupA, concurrentDupB]),
  )
  check(
    mock.state.issueRequests.length === issueCallsBeforeConcurrentDup + 1,
    'e2e #5 concurrent identical content creates exactly one GitHub Issue',
  )
  const concurrentDupWorkerReqs = workerRequests.slice(workerCallsBeforeConcurrentDup)
  const concurrentDupLoserReq = concurrentDupWorkerReqs.find((r) => r.status === 409)
  check(
    concurrentDupWorkerReqs.some((r) => r.status === 201) &&
      Boolean(concurrentDupLoserReq) &&
      !String(concurrentDupLoserReq?.responseText ?? '').includes('https://github.com/') &&
      !String(concurrentDupLoserReq?.responseText ?? '').includes('issues/5'),
    'e2e #5 concurrent duplicate 409 response leaks zero prior issue URL/number',
  )

  // ── Scenario 6: confirmPublic:false → zero Worker/GitHub calls ───────────
  const workerCallsBeforeUnconfirmed = workerRequests.length
  const issueCallsBeforeUnconfirmed = mock.state.issueRequests.length
  const unconfirmed = await submitThroughRenderer({
    draft: makeDraft('unconfirmed'),
    confirmPublic: false,
    clientSubmissionId: createBugReportSubmissionId(),
  })
  check(
    unconfirmed.ok === false && unconfirmed.code === 'E_BUG_REPORT_CONFIRM_REQUIRED',
    'e2e #6 confirmPublic:false returns E_BUG_REPORT_CONFIRM_REQUIRED',
    JSON.stringify(unconfirmed),
  )
  const directUnconfirmed = await bridgeInvoke(
    ipcPayload(makeDraft('unconfirmed-direct'), {
      confirmPublic: false,
      clientSubmissionId: createBugReportSubmissionId(),
    }),
  )
  check(
    directUnconfirmed.ok === false &&
      directUnconfirmed.code === 'E_BUG_REPORT_CONFIRM_REQUIRED',
    'e2e #6 direct main IPC confirmPublic:false also returns E_BUG_REPORT_CONFIRM_REQUIRED',
    JSON.stringify(directUnconfirmed),
  )
  check(
    workerRequests.length === workerCallsBeforeUnconfirmed &&
      mock.state.issueRequests.length === issueCallsBeforeUnconfirmed,
    'e2e #6 unconfirmed submission makes zero Worker/GitHub calls',
  )

  // ── Scenario 7: injected fields + untrusted child-frame sender ───────────
  const injectionDraft = makeDraft('injected')
  const workerCallsBeforeInjected = workerRequests.length
  const tokenCallsBeforeInjected = mock.state.tokenRequests.length
  const issueCallsBeforeInjected = mock.state.issueRequests.length
  for (const field of ['logs', 'sessionId', 'token']) {
    const injected = await bridgeInvoke(
      ipcPayload(injectionDraft, { [field]: 'injected-by-attacker' }),
    )
    check(
      injected.ok === false && injected.code === 'E_BUG_REPORT_INVALID_INPUT',
      `e2e #7 main IPC rejects injected "${field}" field with E_BUG_REPORT_INVALID_INPUT`,
      JSON.stringify(injected),
    )
  }
  const childFrame = await handler(
    { senderFrame: { frameTreeNodeId: 99, processId: 1, routingId: 7 } },
    ipcPayload(injectionDraft),
  )
  check(
    childFrame.ok === false && childFrame.code === 'E_BUG_REPORT_UNTRUSTED_SENDER',
    'e2e #7 (NEG) untrusted child-frame sender returns E_BUG_REPORT_UNTRUSTED_SENDER',
    JSON.stringify(childFrame),
  )
  check(
    workerRequests.length === workerCallsBeforeInjected &&
      mock.state.tokenRequests.length === tokenCallsBeforeInjected &&
      mock.state.issueRequests.length === issueCallsBeforeInjected,
    'e2e #7 injected fields and untrusted sender make zero Worker/GitHub calls',
  )

  // ── Scenario 8: GitHub 500 → 502 no leak → retry same id succeeds ────────
  const recoveryDraft = makeDraft('recovery')
  const recoveryId = createBugReportSubmissionId()
  mock.setFailIssues(true)
  const workerCallsBeforeFailure = workerRequests.length
  const issueCallsBeforeFailure = mock.state.issueRequests.length
  const failedSubmit = await submitThroughRenderer({
    draft: recoveryDraft,
    clientSubmissionId: recoveryId,
  })
  check(
    failedSubmit.ok === false && failedSubmit.code === 'E_BUG_REPORT_UPSTREAM_ERROR',
    'e2e #8 downstream GitHub 500 surfaces as E_BUG_REPORT_UPSTREAM_ERROR',
    JSON.stringify(failedSubmit),
  )
  const failedWorkerReq = workerRequests[workerCallsBeforeFailure] || {}
  check(
    failedWorkerReq.status === 502,
    'e2e #8 Worker maps downstream GitHub 500 to HTTP 502',
    String(failedWorkerReq.status),
  )
  const latestJwt =
    mock.state.tokenRequests[mock.state.tokenRequests.length - 1]?.jwt || ''
  const failedSurface = `${JSON.stringify(failedSubmit)}\n${String(
    failedWorkerReq.responseText ?? '',
  )}\n${JSON.stringify(failedWorkerReq.responseHeaders ?? {})}`
  check(
    !failedSurface.includes('BEGIN RSA PRIVATE KEY') &&
      !failedSurface.includes(pkcs1Pem.slice(30, 90)) &&
      !failedSurface.includes(MOCK_INSTALLATION_TOKEN) &&
      !(latestJwt && failedSurface.includes(latestJwt)) &&
      !failedSurface.includes('synthetic upstream failure'),
    'e2e #8 upstream failure response leaks zero PEM/JWT/installation token/upstream body',
  )
  check(
    mock.state.issueRequests.length === issueCallsBeforeFailure + 1,
    'e2e #8 failed attempt reached GitHub exactly once',
  )
  mock.setFailIssues(false)
  const recoveredSubmit = await submitThroughRenderer({
    draft: recoveryDraft,
    clientSubmissionId: recoveryId,
  })
  check(
    recoveredSubmit.ok === true &&
      recoveredSubmit.value.deduplicated === false &&
      recoveredSubmit.value.issueNumber === 6 &&
      recoveredSubmit.value.issueUrl === issueUrlFor(6),
    'e2e #8 retry same clientSubmissionId after recovery succeeds cleanly with Issue #6 deduplicated:false',
    JSON.stringify(recoveredSubmit),
  )
  check(
    mock.state.issueRequests.length === issueCallsBeforeFailure + 2,
    'e2e #8 recovered retry made a fresh GitHub issue call (failure not cached)',
  )
  await configuredWorker.dispose()

  // ── Scenario 9: low-limit rate limiting instance ─────────────────────────
  const rateWorker = await startWorker({
    bindings: {
      GITHUB_APP_ID: APP_ID,
      GITHUB_APP_INSTALLATION_ID: INSTALLATION_ID,
      GITHUB_APP_PRIVATE_KEY: pkcs1Pem,
      GITHUB_API_BASE_URL: mock.url,
      IP_RATE_LIMIT_PERIOD_SEC: '60',
      GLOBAL_RATE_LIMIT_PERIOD_SEC: '60',
      ISOLATE_IP_MAX_REQUESTS: '1000',
      ISOLATE_GLOBAL_MAX_REQUESTS: '1000',
    },
    rateLimits: {
      ip: { namespace: '4201', limit: 2, period: 60 },
      global: { namespace: '4202', limit: 30, period: 60 },
    },
    nodeOverrides: {
      ISOLATE_IP_MAX_REQUESTS: '2',
      ISOLATE_IP_WINDOW_MS: '60000',
      ISOLATE_GLOBAL_MAX_REQUESTS: '1000',
    },
  })
  setEndpoint(rateWorker)
  const rateFirst = await submitThroughRenderer({
    draft: makeDraft('rate-1'),
    clientSubmissionId: createBugReportSubmissionId(),
  })
  const rateSecond = await submitThroughRenderer({
    draft: makeDraft('rate-2'),
    clientSubmissionId: createBugReportSubmissionId(),
  })
  check(
    rateFirst.ok === true &&
      rateFirst.value.issueNumber === 7 &&
      rateSecond.ok === true &&
      rateSecond.value.issueNumber === 8,
    'e2e #9 first two submissions within the low rate limit succeed (Issues #7 and #8)',
    JSON.stringify([rateFirst, rateSecond]),
  )
  const workerCallsBeforeRateLimited = workerRequests.length
  const issueCallsBeforeRateLimited = mock.state.issueRequests.length
  const rateThird = await submitThroughRenderer({
    draft: makeDraft('rate-3'),
    clientSubmissionId: createBugReportSubmissionId(),
  })
  check(
    rateThird.ok === false &&
      rateThird.code === 'E_BUG_REPORT_RATE_LIMITED' &&
      typeof rateThird.retryAfterSec === 'number' &&
      Number.isInteger(rateThird.retryAfterSec) &&
      rateThird.retryAfterSec >= 1,
    'e2e #9 third request returns E_BUG_REPORT_RATE_LIMITED with retryAfterSec >= 1',
    JSON.stringify(rateThird),
  )
  const rateThirdWorkerReq = workerRequests[workerCallsBeforeRateLimited] || {}
  check(
    rateThirdWorkerReq.status === 429,
    'e2e #9 Worker returns HTTP 429 for the rate-limited request',
    String(rateThirdWorkerReq.status),
  )
  const waitZh = resolveBugReportErrorMessage(
    'zh',
    'E_BUG_REPORT_RATE_LIMITED',
    rateThird.retryAfterSec,
  )
  const waitEn = resolveBugReportErrorMessage(
    'en',
    'E_BUG_REPORT_RATE_LIMITED',
    rateThird.retryAfterSec,
  )
  check(
    waitZh.includes(String(rateThird.retryAfterSec)) &&
      !/\{\s*seconds\s*\}/.test(waitZh) &&
      !waitZh.includes('bugReport.err') &&
      waitEn.includes(String(rateThird.retryAfterSec)) &&
      !/\{\s*seconds\s*\}/.test(waitEn) &&
      waitEn !== waitZh &&
      !waitEn.includes('bugReport.err'),
    'e2e #9 localized zh/en {seconds} copy substitutes retryAfterSec',
    `${waitZh} | ${waitEn}`,
  )
  check(
    mock.state.issueRequests.length === issueCallsBeforeRateLimited,
    'e2e #9 rate-limited request makes zero GitHub calls',
  )
  await rateWorker.dispose()

  // ── Scenario 10: closed loopback port → E_BUG_REPORT_NETWORK ─────────────
  currentEndpoint = await reserveClosedEndpoint()
  const issueCallsBeforeNetwork = mock.state.issueRequests.length
  const unreachable = await submitThroughRenderer({
    draft: makeDraft('network'),
    clientSubmissionId: createBugReportSubmissionId(),
  })
  check(
    unreachable.ok === false && unreachable.code === 'E_BUG_REPORT_NETWORK',
    'e2e #10 closed loopback port reaches the renderer as E_BUG_REPORT_NETWORK',
    JSON.stringify(unreachable),
  )
  const networkCopyZh = resolveBugReportErrorMessage('zh', 'E_BUG_REPORT_NETWORK')
  check(
    networkCopyZh.length > 0 && !networkCopyZh.includes('bugReport.err'),
    'e2e #10 localized network copy resolves cleanly',
    networkCopyZh,
  )
  check(
    mock.state.issueRequests.length === issueCallsBeforeNetwork,
    'e2e #10 closed loopback port makes zero GitHub calls',
  )

  // ── Global mock validation + exact issue accounting ──────────────────────
  check(
    mock.state.validationErrors.length === 0,
    'mock GitHub validated every JWT signature/scope, fixed repo, bug label, and exact issue body',
    mock.state.validationErrors.join('; '),
  )
  check(
    mock.state.issueCounter === 8,
    'e2e total: exactly 8 GitHub Issues created across all scenarios',
    String(mock.state.issueCounter),
  )
  check(
    mock.state.issueRequests.length === 9,
    'e2e total: exactly 9 GitHub issue requests (8 created + 1 failed with 500)',
    String(mock.state.issueRequests.length),
  )
} catch (err) {
  check(false, `unexpected exception: ${err && err.stack ? err.stack : String(err)}`)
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
  for (const cleanup of cleanups.reverse()) {
    try {
      await cleanup()
    } catch {
      // ignore cleanup errors
    }
  }
}

console.log(`\nbugReportE2E.selfcheck.mjs: ${passed} passed / ${failed} failed`)
if (failed > 0) process.exit(1)
