/**
 * Selfcheck for FatiaoAI free-model ads + free-quota client (`fatiaoaiAds.ts`).
 *
 * Why this gate exists: ads and free-quota calls run inside chat/turn flows and
 * must never leak secrets, never follow unsafe URLs, never throw into chat on
 * soft/network failures, and never block the sandboxed worker bundle on an
 * Electron import. This gate pins context redaction, URL safety, policy
 * gating, soft-failure behaviour, tracker privacy and free-quota errors.
 *
 * run: node --import tsx apps/desktop/src/main/agent/oauth/providers/fatiaoaiAds.selfcheck.mjs
 */
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  DEFAULT_DESKTOP_RUNTIME_POLICY,
  resetActiveDesktopRuntimePolicy,
  setActiveDesktopRuntimePolicy,
} from '../runtimePolicy.ts'
import {
  fetchFatiaoAiFreeQuotaStatus,
  fillFatiaoAiAd,
  isSafeAdUrl,
  recordFatiaoAiAdEvent,
  resetFatiaoAiFreeQuota,
  sanitizeAdContextText,
} from './fatiaoaiAds.ts'

const here = dirname(fileURLToPath(import.meta.url))
const tempDir = mkdtempSync(join(tmpdir(), 'fatiao-ads-selfcheck-'))

let passed = 0
let failed = 0
async function check(name, fn) {
  try {
    await fn()
    passed += 1
    console.log(`PASS: ${name}`)
  } catch (err) {
    failed += 1
    console.error(`FAIL: ${name}`)
    console.error(err && err.stack ? err.stack : err)
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function waitFor(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return true
    await sleep(10)
  }
  return false
}

function setAdsPolicy(overrides = {}) {
  const policy = JSON.parse(JSON.stringify(DEFAULT_DESKTOP_RUNTIME_POLICY))
  policy.freeModelAds = { ...policy.freeModelAds, ...overrides }
  setActiveDesktopRuntimePolicy(policy)
}

function makeStore(origin, access = 'ads-access-token-123') {
  const data = new Map([
    [
      'fatiaoai-oauth',
      {
        type: 'oauth',
        access,
        refresh: 'ads-refresh-token',
        expires: Date.now() + 3_600_000,
        extra: { origin },
      },
    ],
  ])
  return {
    data,
    async read(providerId) {
      return data.get(providerId)
    },
    async list() {
      return [...data.keys()].map((providerId) => ({ providerId, type: data.get(providerId).type }))
    },
    async modify(providerId, fn) {
      const next = await fn(data.get(providerId))
      if (next !== undefined) data.set(providerId, next)
      return next
    },
    async delete(providerId) {
      data.delete(providerId)
    },
  }
}

// ── static guard (worker safety + IPC wiring) ─────────────────────────────

await check('fatiaoaiAds.ts and runtimePolicy.ts contain no electron imports', () => {
  const electronImportRe = /\bfrom\s+['"]electron['"]|\brequire\s*\(\s*['"]electron['"]\s*\)/
  const adsSrc = readFileSync(join(here, 'fatiaoaiAds.ts'), 'utf8')
  const policySrc = readFileSync(resolve(here, '..', 'runtimePolicy.ts'), 'utf8')
  assert.equal(electronImportRe.test(adsSrc), false, 'fatiaoaiAds.ts must not import electron')
  assert.equal(electronImportRe.test(policySrc), false, 'runtimePolicy.ts must not import electron')
  // Negative control: the detector catches both import forms.
  assert.equal(electronImportRe.test("import { ipcMain } from 'electron'"), true)
  assert.equal(electronImportRe.test("const x = require('electron')"), true)
})

await check('all four ads/free-quota IPC channels exist in ipc, preload and env.d.ts', () => {
  const ipcSrc = readFileSync(resolve(here, '..', 'ipc.ts'), 'utf8')
  const preloadSrc = readFileSync(resolve(here, '..', '..', '..', '..', 'preload', 'index.ts'), 'utf8')
  const envSrc = readFileSync(
    resolve(here, '..', '..', '..', '..', 'renderer', 'src', 'env.d.ts'),
    'utf8',
  )
  const channels = [
    'modelAuth:fatiaoaiAdsFill',
    'modelAuth:fatiaoaiAdsEvent',
    'modelAuth:fatiaoaiFreeQuotaStatus',
    'modelAuth:fatiaoaiFreeQuotaReset',
  ]
  for (const channel of channels) {
    assert.ok(ipcSrc.includes(channel), `ipc.ts missing ${channel}`)
    assert.ok(preloadSrc.includes(channel), `preload/index.ts missing ${channel}`)
  }
  const methods = [
    'modelAuthFatiaoAiAdsFill',
    'modelAuthFatiaoAiAdsEvent',
    'modelAuthFatiaoAiFreeQuotaStatus',
    'modelAuthFatiaoAiFreeQuotaReset',
  ]
  for (const method of methods) {
    assert.ok(preloadSrc.includes(method), `preload/index.ts missing ${method}`)
    assert.ok(envSrc.includes(method), `env.d.ts missing ${method}`)
  }
})

// ── context sanitisation ───────────────────────────────────────────────────

await check('sanitizeAdContextText redacts secrets, collapses whitespace and truncates', () => {
  const samples = [
    ['Bearer abc.def-123_X', 'abc.def-123_X'],
    ['sk-proj_abcdef1234567890', 'sk-proj_abcdef1234567890'],
    ['fatiaoai_live_secret_998877', 'fatiaoai_live_secret_998877'],
    ['ghp_abcdef1234567890abcdef1234567890', 'ghp_abcdef1234567890abcdef1234567890'],
    ['github_pat_11ABCDEFG0123456789_abcdef', 'github_pat_11ABCDEFG0123456789_abcdef'],
    ['AKIAIOSFODNN7EXAMPLE', 'AKIAIOSFODNN7EXAMPLE'],
    ['https://alice:hunter2@example.com/path', 'hunter2'],
    ['contact user@example.com now', 'user@example.com'],
    ['hex 0123456789abcdef0123456789abcdef end', '0123456789abcdef0123456789abcdef'],
    ['token Zm9vYmFy_baz-qux0123456789ABCDEFGHIJKL end', 'Zm9vYmFy_baz-qux0123456789ABCDEFGHIJKL'],
    [
      '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAtest\n-----END RSA PRIVATE KEY-----',
      'MIIEowIBAAKCAQEAtest',
    ],
  ]
  for (const [input, secret] of samples) {
    const out = sanitizeAdContextText(input)
    assert.ok(out.includes('[REDACTED]'), `expected [REDACTED] for ${input}`)
    assert.equal(out.includes(secret), false, `secret leaked for ${input}: ${out}`)
  }

  assert.equal(sanitizeAdContextText('  hello   \n\t world  '), 'hello world')
  const longText = 'hello world '.repeat(300)
  const truncated = sanitizeAdContextText(longText)
  assert.ok(truncated.length <= 2000, `length ${truncated.length} exceeds 2000`)
  assert.ok(truncated.startsWith('hello world'))
  assert.equal(sanitizeAdContextText('abcdefghij klmnopqrst', 10).length <= 10, true)
})

// ── URL safety ─────────────────────────────────────────────────────────────

await check('isSafeAdUrl allows https + loopback http and rejects dangerous schemes/userinfo', () => {
  assert.equal(isSafeAdUrl('https://ads.example.com/click?id=1'), true)
  assert.equal(isSafeAdUrl('https://fatiaoai.com/promo'), true)
  assert.equal(isSafeAdUrl('http://127.0.0.1:8080/pixel'), true)
  assert.equal(isSafeAdUrl('http://localhost:3000/pixel'), true)
  assert.equal(isSafeAdUrl('http://[::1]:3000/pixel'), true)

  assert.equal(isSafeAdUrl('javascript:alert(1)'), false)
  assert.equal(isSafeAdUrl('data:text/html,<script>alert(1)</script>'), false)
  assert.equal(isSafeAdUrl('file:///etc/passwd'), false)
  assert.equal(isSafeAdUrl('http://example.com/pixel'), false)
  assert.equal(isSafeAdUrl('https://user:pass@example.com/path'), false)
  assert.equal(isSafeAdUrl('not a url'), false)
  assert.equal(isSafeAdUrl(`https://example.com/${'a'.repeat(2048)}`), false)
})

// ── mock loopback server ───────────────────────────────────────────────────

let handler = async (_req, res) => sendJson(res, 500, { error: { code: 'E_UNEXPECTED', message: 'unexpected' } })
const requests = []
const server = http.createServer(async (req, res) => {
  const body = await readBody(req)
  const url = new URL(req.url || '/', 'http://127.0.0.1')
  let json
  try {
    json = body ? JSON.parse(body) : undefined
  } catch {
    json = undefined
  }
  requests.push({
    method: req.method,
    path: url.pathname,
    search: url.search,
    headers: req.headers,
    body,
    json,
  })
  try {
    await handler(req, res, body, url)
  } catch (err) {
    try {
      sendJson(res, 500, { error: { code: 'E_TEST', message: String(err) } })
    } catch {
      /* socket already closed */
    }
  }
})

function sendJson(res, status, payload) {
  try {
    res.writeHead(status, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(payload))
  } catch {
    /* socket already closed */
  }
}

function readBody(req) {
  return new Promise((resolveBody) => {
    let text = ''
    req.on('data', (chunk) => {
      text += chunk
    })
    req.on('end', () => resolveBody(text))
    req.on('error', () => resolveBody(''))
  })
}

await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
const serverPort = server.address().port
const origin = `http://127.0.0.1:${serverPort}`
const store = makeStore(origin)
const baseOpts = { dataRoot: tempDir }

const quotaStatus = {
  beijingDate: '2026-06-01',
  dayStart: '2026-06-01T00:00:00+08:00',
  dayEnd: '2026-06-02T00:00:00+08:00',
  latestManualResetAt: null,
  freeModels: [
    {
      modelId: 'deepseek-v4.1-flash-free',
      displayName: 'DeepSeek V4.1 Flash Free',
      dailyAccountTokenLimit: 1_000_000,
      usedTokens: 12_345,
      remainingTokens: 987_655,
      windowStart: '2026-06-01T00:00:00+08:00',
      resetAt: '2026-06-02T00:00:00+08:00',
    },
  ],
  vouchers: {
    availableCount: 2,
    redeemedToday: 0,
    dailyRedeemLimit: 1,
    canResetNow: true,
    nextExpiringAt: '2026-07-01T00:00:00+08:00',
    expiryDays: 30,
  },
  referral: {
    code: 'FATIAO123',
    inviteUrl: 'https://fatiaoai.com/r/FATIAO123',
    qualifiedFriends: 1,
    pendingFriends: 2,
    vouchersEarnedTotal: 3,
  },
}

try {
  await check('fillFatiaoAiAd returns disabled without networking when policy disables ads', async () => {
    setAdsPolicy({ enabled: false })
    let hit = 0
    handler = async (_req, res) => {
      hit += 1
      sendJson(res, 200, { status: 'filled' })
    }
    requests.length = 0
    const res = await fillFatiaoAiAd(
      store,
      { modelId: 'deepseek-v4.1-flash-free', placement: 'composer_working', prompt: 'hello' },
      baseOpts,
    )
    assert.equal(res.status, 'disabled')
    assert.equal(res.policy.enabled, false)
    assert.equal(hit, 0)
    assert.equal(requests.length, 0)

    setAdsPolicy({ composerWorkingEnabled: false })
    const res2 = await fillFatiaoAiAd(
      store,
      { modelId: 'deepseek-v4.1-flash-free', placement: 'composer_working', prompt: 'hello' },
      baseOpts,
    )
    assert.equal(res2.status, 'disabled')
    assert.equal(requests.length, 0)
  })

  await check('fillFatiaoAiAd sends bearer token + sanitized context + desktop surface and returns filled card', async () => {
    setAdsPolicy()
    handler = async (req, res, _body, url) => {
      if (req.method === 'POST' && url.pathname === '/oauth/v1/ads/fill') {
        sendJson(res, 200, {
          status: 'filled',
          impressionToken: 'imp-1',
          provider: 'ads-provider',
          placement: 'composer_working',
          renderMode: 'native_card',
          expiresAt: '2026-06-01T12:00:00.000Z',
          card: {
            campaignId: 'camp-1',
            title: 'Try This',
            body: 'Body copy',
            ctaLabel: 'Open',
            clickUrl: 'https://ads.example/click',
            iconUrl: 'https://ads.example/icon.png',
            imageUrl: 'javascript:alert(1)',
          },
          trackers: {
            rendered: 'https://track.example/r',
            viewable: 'javascript:alert(2)',
            click: 'https://track.example/c',
          },
        })
        return
      }
      sendJson(res, 404, { error: { code: 'E_NOT_FOUND', message: 'not found' } })
    }
    requests.length = 0
    const res = await fillFatiaoAiAd(
      store,
      {
        modelId: 'deepseek-v4.1-flash-free',
        placement: 'composer_working',
        prompt: 'Bearer abc.def.ghi contact user@example.com sk-abcdef123456',
        reply: 'reply with AKIAIOSFODNN7EXAMPLE and fatiaoai_secret_1234',
        locale: 'zh-CN',
        sessionId: 'session-1',
        turnIndex: 2,
      },
      baseOpts,
    )
    assert.equal(res.status, 'filled')
    assert.equal(res.impressionToken, 'imp-1')
    assert.equal(res.renderMode, 'native_card')
    assert.equal(res.card?.title, 'Try This')
    assert.equal(res.card?.clickUrl, 'https://ads.example/click')
    assert.equal(res.card?.iconUrl, 'https://ads.example/icon.png')
    assert.equal(res.card?.imageUrl, undefined, 'unsafe imageUrl must be stripped')
    assert.equal(res.trackers?.rendered, 'https://track.example/r')
    assert.equal(res.trackers?.click, 'https://track.example/c')
    assert.equal(res.trackers?.viewable, undefined, 'unsafe tracker must be stripped')

    const req = requests.find((r) => r.path === '/oauth/v1/ads/fill')
    assert.ok(req, 'fill request was not sent')
    assert.equal(req.headers.authorization, 'Bearer ads-access-token-123')
    assert.equal(req.json.surface, 'desktop')
    assert.equal(req.json.modelId, 'deepseek-v4.1-flash-free')
    assert.equal(req.json.placement, 'composer_working')
    assert.equal(req.json.locale, 'zh-CN')
    assert.equal(req.json.sessionId, 'session-1')
    assert.equal(req.json.turnIndex, 2)
    assert.equal(req.json.prompt.includes('abc.def.ghi'), false)
    assert.equal(req.json.prompt.includes('user@example.com'), false)
    assert.equal(req.json.prompt.includes('sk-abcdef123456'), false)
    assert.ok(req.json.prompt.includes('[REDACTED]'))
    assert.equal(req.json.reply.includes('AKIAIOSFODNN7EXAMPLE'), false)
    assert.equal(req.json.reply.includes('fatiaoai_secret_1234'), false)

    requests.length = 0
    await fillFatiaoAiAd(
      store,
      { modelId: 'm', surface: 'web', placement: 'reply_footer', reply: 'hello' },
      baseOpts,
    )
    const webReq = requests.find((r) => r.path === '/oauth/v1/ads/fill')
    assert.equal(webReq.json.surface, 'web')
  })

  await check('fillFatiaoAiAd soft-fails on timeout, HTTP 500, network error and missing sign-in', async () => {
    setAdsPolicy({ fillTimeoutMs: 500 })
    handler = async (_req, res) => {
      await sleep(700)
      sendJson(res, 200, { status: 'filled', renderMode: 'native_card', card: { title: 'Late', clickUrl: 'https://ads.example' } })
    }
    const timedOut = await fillFatiaoAiAd(
      store,
      { modelId: 'deepseek-v4.1-flash-free', placement: 'composer_working', prompt: 'hello' },
      baseOpts,
    )
    assert.equal(timedOut.status, 'no_fill')

    setAdsPolicy()
    handler = async (_req, res) => {
      sendJson(res, 500, { error: { code: 'E_INTERNAL', message: 'boom' } })
    }
    const failed = await fillFatiaoAiAd(
      store,
      { modelId: 'deepseek-v4.1-flash-free', placement: 'composer_working', prompt: 'hello' },
      baseOpts,
    )
    assert.equal(failed.status, 'no_fill')

    const network = await fillFatiaoAiAd(
      store,
      { modelId: 'deepseek-v4.1-flash-free', placement: 'composer_working', prompt: 'hello' },
      {
        ...baseOpts,
        fetchFn: async () => {
          throw new Error('offline')
        },
      },
    )
    assert.equal(network.status, 'no_fill')

    const unsigned = await fillFatiaoAiAd(
      undefined,
      { modelId: 'deepseek-v4.1-flash-free', placement: 'composer_working', prompt: 'hello' },
      baseOpts,
    )
    assert.equal(unsigned.status, 'no_fill')
    assert.equal(unsigned.reason, 'not_signed_in')

    const emptyStore = makeStore(origin)
    emptyStore.data.clear()
    const unsigned2 = await fillFatiaoAiAd(
      emptyStore,
      { modelId: 'deepseek-v4.1-flash-free', placement: 'composer_working', prompt: 'hello' },
      baseOpts,
    )
    assert.equal(unsigned2.status, 'no_fill')
    assert.equal(unsigned2.reason, 'not_signed_in')
  })

  await check('fillFatiaoAiAd degrades unsafe or missing clickUrl to invalid_card', async () => {
    setAdsPolicy()
    handler = async (_req, res) => {
      sendJson(res, 200, {
        status: 'filled',
        renderMode: 'native_card',
        card: { title: 'Bad', clickUrl: 'javascript:alert(1)' },
      })
    }
    const badUrl = await fillFatiaoAiAd(
      store,
      { modelId: 'deepseek-v4.1-flash-free', placement: 'composer_working', prompt: 'hello' },
      baseOpts,
    )
    assert.equal(badUrl.status, 'no_fill')
    assert.equal(badUrl.reason, 'invalid_card')

    handler = async (_req, res) => {
      sendJson(res, 200, { status: 'filled', renderMode: 'native_card', card: { title: 'No URL' } })
    }
    const missingUrl = await fillFatiaoAiAd(
      store,
      { modelId: 'deepseek-v4.1-flash-free', placement: 'composer_working', prompt: 'hello' },
      baseOpts,
    )
    assert.equal(missingUrl.status, 'no_fill')
    assert.equal(missingUrl.reason, 'invalid_card')
  })

  await check('recordFatiaoAiAdEvent posts events and fires safe tracker GET without Authorization', async () => {
    let eventResponse = { ok: true, recorded: true }
    handler = async (req, res, _body, url) => {
      if (req.method === 'POST' && url.pathname === '/oauth/v1/ads/events') {
        sendJson(res, 200, eventResponse)
        return
      }
      if (req.method === 'GET' && url.pathname === '/tracker/pixel') {
        res.writeHead(200, { 'Content-Type': 'image/gif' })
        res.end('GIF89a')
        return
      }
      if (req.method === 'GET' && url.pathname === '/tracker/denied') {
        res.writeHead(200, { 'Content-Type': 'image/gif' })
        res.end('GIF89a')
        return
      }
      sendJson(res, 404, { error: { code: 'E_NOT_FOUND', message: 'not found' } })
    }

    const seen = []
    const trackingFetch = async (input, init) => {
      const url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : typeof input === 'object' && input !== null && 'url' in input
              ? String(input.url)
              : String(input)
      seen.push({ url, init })
      return globalThis.fetch(input, init)
    }

    requests.length = 0
    const res = await recordFatiaoAiAdEvent(
      store,
      {
        impressionToken: 'imp-1',
        event: 'rendered',
        viewDurationMs: 1200,
        visibleRatio: 0.8,
        isTrusted: true,
        trackerUrl: `${origin}/tracker/pixel`,
      },
      { ...baseOpts, fetchFn: trackingFetch },
    )
    assert.equal(res.ok, true)
    assert.equal(res.recorded, true)

    const eventReq = requests.find((r) => r.path === '/oauth/v1/ads/events')
    assert.ok(eventReq, 'event request missing')
    assert.equal(eventReq.headers.authorization, 'Bearer ads-access-token-123')
    assert.deepEqual(eventReq.json, {
      impressionToken: 'imp-1',
      event: 'rendered',
      viewDurationMs: 1200,
      visibleRatio: 0.8,
      isTrusted: true,
    })

    const sawTracker = await waitFor(() => requests.some((r) => r.method === 'GET' && r.path === '/tracker/pixel'))
    assert.equal(sawTracker, true, 'tracker GET was not fired')
    const trackerReq = requests.find((r) => r.method === 'GET' && r.path === '/tracker/pixel')
    assert.equal(trackerReq.headers.authorization, undefined, 'tracker must not receive Authorization')
    assert.equal(trackerReq.headers.cookie, undefined)
    const trackerInit = seen.find((entry) => entry.url.endsWith('/tracker/pixel'))?.init
    assert.ok(trackerInit)
    assert.equal(trackerInit.method, 'GET')
    assert.equal(trackerInit.redirect, 'follow')
    assert.equal(trackerInit.credentials, 'omit')
    assert.equal(trackerInit.headers?.Authorization, undefined)
    assert.equal(trackerInit.headers?.authorization, undefined)

    // recorded: false suppresses the tracker pixel.
    requests.length = 0
    seen.length = 0
    eventResponse = { ok: true, recorded: false }
    const res2 = await recordFatiaoAiAdEvent(
      store,
      {
        impressionToken: 'imp-2',
        event: 'rendered',
        trackerUrl: `${origin}/tracker/denied`,
      },
      { ...baseOpts, fetchFn: trackingFetch },
    )
    assert.equal(res2.ok, true)
    assert.equal(res2.recorded, false)
    await sleep(120)
    assert.equal(
      requests.some((r) => r.path === '/tracker/denied'),
      false,
      'tracker must not fire when recorded is false',
    )

    // Unsafe tracker URLs never fire even when recorded.
    requests.length = 0
    eventResponse = { ok: true, recorded: true }
    const res3 = await recordFatiaoAiAdEvent(
      store,
      {
        impressionToken: 'imp-3',
        event: 'click',
        trackerUrl: 'javascript:alert(1)',
      },
      { ...baseOpts, fetchFn: trackingFetch },
    )
    assert.equal(res3.recorded, true)
    await sleep(80)
    assert.equal(requests.filter((r) => r.method === 'GET').length, 0)

    const networkFail = await recordFatiaoAiAdEvent(
      store,
      { impressionToken: 'imp-4', event: 'dismissed' },
      {
        ...baseOpts,
        fetchFn: async () => {
          throw new Error('offline')
        },
      },
    )
    assert.deepEqual(networkFail, { ok: false, recorded: false })
  })

  await check('fetchFatiaoAiFreeQuotaStatus parses status, modelId query and structured errors', async () => {
    handler = async (req, res, _body, url) => {
      if (req.method === 'GET' && url.pathname === '/oauth/v1/free-quota/status') {
        sendJson(res, 200, quotaStatus)
        return
      }
      sendJson(res, 404, { error: { code: 'E_NOT_FOUND', message: 'not found' } })
    }
    requests.length = 0
    const status = await fetchFatiaoAiFreeQuotaStatus(
      store,
      { modelId: 'deepseek-v4.1-flash-free' },
      baseOpts,
    )
    assert.deepEqual(status, quotaStatus)
    const req = requests.find((r) => r.path === '/oauth/v1/free-quota/status')
    assert.ok(req)
    assert.equal(req.search, '?modelId=deepseek-v4.1-flash-free')
    assert.equal(req.headers.authorization, 'Bearer ads-access-token-123')

    requests.length = 0
    await fetchFatiaoAiFreeQuotaStatus(store, {}, baseOpts)
    assert.equal(requests[0].search, '')

    handler = async (_req, res) => {
      sendJson(res, 500, { error: { code: 'E_FREE_QUOTA_DOWN', message: 'quota backend down' } })
    }
    await assert.rejects(
      () => fetchFatiaoAiFreeQuotaStatus(store, {}, baseOpts),
      (err) => {
        assert.equal(err.code, 'E_FREE_QUOTA_DOWN')
        assert.equal(err.message, 'quota backend down')
        return true
      },
    )
  })

  await check('resetFatiaoAiFreeQuota returns 200 payload and preserves 409/429 business codes', async () => {
    handler = async (req, res, _body, url) => {
      if (req.method === 'POST' && url.pathname === '/oauth/v1/free-quota/reset') {
        sendJson(res, 200, {
          status: quotaStatus,
          resetAt: '2026-06-01T01:02:03.000Z',
          voucherId: 'voucher-1',
          resetId: 'reset-1',
        })
        return
      }
      sendJson(res, 404, { error: { code: 'E_NOT_FOUND', message: 'not found' } })
    }
    requests.length = 0
    const out = await resetFatiaoAiFreeQuota(store, baseOpts)
    assert.deepEqual(out, {
      status: quotaStatus,
      resetAt: '2026-06-01T01:02:03.000Z',
      voucherId: 'voucher-1',
      resetId: 'reset-1',
    })
    const req = requests.find((r) => r.path === '/oauth/v1/free-quota/reset')
    assert.equal(req.method, 'POST')
    assert.equal(req.body, '{}')
    assert.equal(req.headers.authorization, 'Bearer ads-access-token-123')

    handler = async (_req, res) => {
      sendJson(res, 409, {
        error: { code: 'E_NO_RESET_VOUCHER', message: 'No reset voucher available' },
      })
    }
    await assert.rejects(
      () => resetFatiaoAiFreeQuota(store, baseOpts),
      (err) => {
        assert.equal(err.code, 'E_NO_RESET_VOUCHER')
        assert.match(err.message, /No reset voucher available/)
        return true
      },
    )

    handler = async (_req, res) => {
      sendJson(res, 429, {
        error: { code: 'E_FREE_QUOTA_RESET_DAILY_LIMIT', message: 'Daily reset limit reached' },
      })
    }
    await assert.rejects(
      () => resetFatiaoAiFreeQuota(store, baseOpts),
      (err) => {
        assert.equal(err.code, 'E_FREE_QUOTA_RESET_DAILY_LIMIT')
        assert.match(err.message, /Daily reset limit reached/)
        return true
      },
    )
  })
} finally {
  resetActiveDesktopRuntimePolicy()
  await new Promise((resolveClose) => {
    try {
      server.closeAllConnections?.()
    } catch {
      /* ignore */
    }
    server.close(() => resolveClose(undefined))
  })
  try {
    rmSync(tempDir, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
}

console.log(`\nfatiaoaiAds.selfcheck: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
