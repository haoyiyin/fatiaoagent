/**
 * Selfcheck for FatiaoAI free-model ads + free-quota client (`fatiaoaiAds.ts`).
 *
 * Why this gate exists: ads and free-quota calls run inside chat/turn flows and
 * must never leak secrets, never follow unsafe URLs, never throw into chat on
 * soft/network failures, and never block the sandboxed worker bundle on an
 * Electron import. This gate pins context redaction, URL safety, policy
 * gating, soft-failure behaviour, tracker privacy, the persistent
 * `X-Fatiao-Device-Id` contract, rolling 7-day quota normalisation and
 * free-quota errors.
 *
 * run: node --import tsx apps/desktop/src/main/agent/oauth/providers/fatiaoaiAds.selfcheck.mjs
 */
import assert from 'node:assert/strict'
import http from 'node:http'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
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
  resetFatiaoClientDeviceIdCache,
  resetFatiaoAiFreeQuota,
  resolveFatiaoClientDeviceId,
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
  // The persistent device-id helper must stay on plain node builtins only.
  assert.ok(adsSrc.includes("from 'node:fs'"), 'device id must use node:fs')
  assert.ok(adsSrc.includes("from 'node:path'"), 'device id must use node:path')
  assert.ok(adsSrc.includes("from 'node:crypto'"), 'device id must use node:crypto')
  assert.equal(/\bprocess\s*\.\s*exit\s*\(/.test(adsSrc), false, 'ads client must not exit the worker')
})

await check('resolveFatiaoClientDeviceId persists .fatiao-client-device-id and survives a reload', () => {
  const deviceDir = mkdtempSync(join(tmpdir(), 'fatiao-device-id-'))
  try {
    resetFatiaoClientDeviceIdCache()
    const first = resolveFatiaoClientDeviceId(deviceDir)
    assert.match(first, /^[A-Za-z0-9_-]{12,128}$/)
    const filePath = join(deviceDir, '.fatiao-client-device-id')
    assert.equal(existsSync(filePath), true, 'device id file must be created')
    assert.equal(readFileSync(filePath, 'utf8').trim(), first)
    if (process.platform !== 'win32') {
      assert.equal(statSync(filePath).mode & 0o777, 0o600, 'device id file must be 0o600')
    }

    // Same process → memoised.
    assert.equal(resolveFatiaoClientDeviceId(deviceDir), first)
    // Simulated app restart → re-read from disk, same id.
    resetFatiaoClientDeviceIdCache()
    assert.equal(resolveFatiaoClientDeviceId(deviceDir), first)
    // A third, independent call still agrees (no rewrite churn).
    resetFatiaoClientDeviceIdCache()
    assert.equal(resolveFatiaoClientDeviceId(deviceDir), first)

    // Corrupt on-disk value → regenerated and rewritten, never trusted.
    writeFileSync(filePath, 'not a valid id ###\n', 'utf8')
    resetFatiaoClientDeviceIdCache()
    const regenerated = resolveFatiaoClientDeviceId(deviceDir)
    assert.notEqual(regenerated, 'not a valid id ###')
    assert.match(regenerated, /^[A-Za-z0-9_-]{12,128}$/)
    assert.equal(readFileSync(filePath, 'utf8').trim(), regenerated)

    // Empty data root → process-scoped in-memory id (stable, no throw, no file).
    resetFatiaoClientDeviceIdCache()
    const inMemory = resolveFatiaoClientDeviceId('')
    assert.match(inMemory, /^[A-Za-z0-9_-]{12,128}$/)
    assert.equal(resolveFatiaoClientDeviceId(), inMemory)
    assert.equal(resolveFatiaoClientDeviceId(''), inMemory)

    // Unwritable data root → falls back instead of throwing.
    const blockingFile = join(deviceDir, 'not-a-dir')
    writeFileSync(blockingFile, 'x', 'utf8')
    resetFatiaoClientDeviceIdCache()
    const fallback = resolveFatiaoClientDeviceId(join(blockingFile, 'nested'))
    assert.match(fallback, /^[A-Za-z0-9_-]{12,128}$/)
  } finally {
    resetFatiaoClientDeviceIdCache()
    try {
      rmSync(deviceDir, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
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

// Newer backend: rolling 7-day weekly quota plus explicit voucher flags.
const quotaStatusRolling = {
  quotaWindow: 'rolling_7d',
  windowDays: 7,
  windowStart: '2026-06-01T00:00:00+08:00',
  windowEnd: '2026-06-08T00:00:00+08:00',
  beijingDate: '2026-06-05',
  dayStart: '2026-06-05T00:00:00+08:00',
  dayEnd: '2026-06-06T00:00:00+08:00',
  latestManualResetAt: '2026-06-04T00:00:00+08:00',
  weeklyQuota: {
    usedTokens: 6_000_000,
    limitTokens: 10_000_000,
    remainingTokens: 4_000_000,
    usedPct: 60,
    remainingPct: 40,
    isExhausted: false,
    windowDays: 7,
    windowStart: '2026-06-01T00:00:00+08:00',
    resetAt: '2026-06-08T00:00:00+08:00',
  },
  freeModels: [
    {
      modelId: 'deepseek-v4.1-flash-free',
      displayName: 'DeepSeek V4.1 Flash Free',
      dailyAccountTokenLimit: 1_000_000,
      weeklyAccountTokenLimit: 5_000_000,
      usedTokens: 5_000_000,
      remainingTokens: 0,
      usedPct: 100,
      remainingPct: 0,
      isExhausted: true,
      windowStart: '2026-06-01T00:00:00+08:00',
      resetAt: '2026-06-08T00:00:00+08:00',
    },
    {
      modelId: 'kimi-free',
      displayName: 'Kimi Free',
      dailyAccountTokenLimit: 1_000_000,
      weeklyAccountTokenLimit: 5_000_000,
      usedTokens: 1_000_000,
      remainingTokens: 4_000_000,
      usedPct: 20,
      remainingPct: 80,
      isExhausted: false,
      windowStart: '2026-06-01T00:00:00+08:00',
      resetAt: '2026-06-08T00:00:00+08:00',
    },
  ],
  vouchers: {
    availableCount: 3,
    pendingCount: 1,
    redeemedThisWeek: 2,
    redeemedTotal: 9,
    redeemedToday: 1,
    dailyRedeemLimit: 1,
    isExhausted: false,
    canResetNow: false,
    nextExpiringAt: '2026-07-01T00:00:00+08:00',
    expiryDays: 30,
  },
  referral: {
    code: 'FATIAO999',
    inviteUrl: 'https://fatiaoai.com/r/FATIAO999',
    qualifiedFriends: 2,
    pendingFriends: 1,
    pendingCount: 1,
    hasPendingInviteeCard: true,
    vouchersEarnedTotal: 4,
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
    assert.equal(
      req.headers['x-fatiao-device-id'],
      resolveFatiaoClientDeviceId(tempDir),
      'fill must carry the persistent device id',
    )
    assert.equal(existsSync(join(tempDir, '.fatiao-client-device-id')), true)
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
    assert.equal(
      eventReq.headers['x-fatiao-device-id'],
      resolveFatiaoClientDeviceId(tempDir),
      'events must carry the persistent device id',
    )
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
    assert.equal(
      trackerReq.headers['x-fatiao-device-id'],
      undefined,
      'third-party tracker pixels must never receive the device id',
    )
    assert.equal(trackerReq.headers.cookie, undefined)
    const trackerInit = seen.find((entry) => entry.url.endsWith('/tracker/pixel'))?.init
    assert.ok(trackerInit)
    assert.equal(trackerInit.method, 'GET')
    assert.equal(trackerInit.redirect, 'follow')
    assert.equal(trackerInit.credentials, 'omit')
    assert.equal(trackerInit.headers?.Authorization, undefined)
    assert.equal(trackerInit.headers?.authorization, undefined)
    assert.equal(trackerInit.headers?.['X-Fatiao-Device-Id'], undefined)
    assert.equal(trackerInit.headers?.['x-fatiao-device-id'], undefined)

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

  await check('fetchFatiaoAiFreeQuotaStatus normalizes a legacy daily payload into weekly percentages', async () => {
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

    // Backward-compatible fields survive untouched.
    assert.equal(status.beijingDate, quotaStatus.beijingDate)
    assert.equal(status.dayStart, quotaStatus.dayStart)
    assert.equal(status.dayEnd, quotaStatus.dayEnd)
    assert.equal(status.latestManualResetAt, null)
    assert.equal(status.freeModels.length, 1)
    assert.equal(status.freeModels[0].modelId, 'deepseek-v4.1-flash-free')
    assert.equal(status.freeModels[0].dailyAccountTokenLimit, 1_000_000)
    assert.equal(status.freeModels[0].usedTokens, 12_345)
    assert.equal(status.freeModels[0].remainingTokens, 987_655)
    assert.equal(status.freeModels[0].windowStart, '2026-06-01T00:00:00+08:00')
    assert.equal(status.freeModels[0].resetAt, '2026-06-02T00:00:00+08:00')
    assert.equal(status.referral.code, 'FATIAO123')
    assert.equal(status.referral.inviteUrl, 'https://fatiaoai.com/r/FATIAO123')
    assert.equal(status.vouchers.availableCount, 2)
    assert.equal(status.vouchers.dailyRedeemLimit, 1)
    assert.equal(status.vouchers.expiryDays, 30)

    // Legacy server omitted the weekly fields — they are derived, never missing.
    const model = status.freeModels[0]
    assert.equal(model.weeklyAccountTokenLimit, 1_000_000)
    assert.equal(typeof model.usedPct, 'number')
    assert.ok(model.usedPct > 0 && model.usedPct < 100, `usedPct ${model.usedPct}`)
    assert.equal(model.remainingPct, 100 - model.usedPct)
    assert.equal(model.isExhausted, false)

    // weeklyQuota is synthesised from the (most-used) free model.
    const weekly = status.weeklyQuota
    assert.ok(weekly, 'weeklyQuota must be synthesised when the server omits it')
    assert.equal(weekly.windowDays, 7)
    assert.equal(weekly.usedTokens, 12_345)
    assert.equal(weekly.limitTokens, 1_000_000)
    assert.equal(weekly.remainingTokens, 987_655)
    assert.equal(weekly.usedPct, model.usedPct)
    assert.equal(weekly.remainingPct, 100 - weekly.usedPct)
    assert.equal(weekly.isExhausted, false)
    assert.equal(weekly.windowStart, '2026-06-01T00:00:00+08:00')
    assert.equal(weekly.resetAt, '2026-06-02T00:00:00+08:00')
    assert.equal(status.windowDays, 7)

    // Voucher fallbacks are deterministic; the server's canResetNow is trusted.
    assert.equal(status.vouchers.pendingCount, 0)
    assert.equal(status.vouchers.isExhausted, false)
    assert.equal(status.vouchers.canResetNow, true)
    assert.equal(status.vouchers.nextExpiringAt, '2026-07-01T00:00:00+08:00')
    assert.equal(status.referral.vouchersEarnedTotal, 3)

    const req = requests.find((r) => r.path === '/oauth/v1/free-quota/status')
    assert.ok(req)
    assert.equal(req.search, '', 'shared quota status must never carry a ?model query param')
    assert.equal(req.headers.authorization, 'Bearer ads-access-token-123')
    assert.equal(
      req.headers['x-fatiao-device-id'],
      resolveFatiaoClientDeviceId(tempDir),
      'quota status must carry the persistent device id',
    )

    requests.length = 0
    await fetchFatiaoAiFreeQuotaStatus(store, {}, baseOpts)
    assert.equal(requests[0].path, '/oauth/v1/free-quota/status')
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

  await check('fetchFatiaoAiFreeQuotaStatus parses rolling 7-day weeklyQuota and voucher flags', async () => {
    handler = async (req, res, _body, url) => {
      if (req.method === 'GET' && url.pathname === '/oauth/v1/free-quota/status') {
        sendJson(res, 200, quotaStatusRolling)
        return
      }
      sendJson(res, 404, { error: { code: 'E_NOT_FOUND', message: 'not found' } })
    }
    const status = await fetchFatiaoAiFreeQuotaStatus(store, {}, baseOpts)

    assert.equal(status.quotaActive, true)
    assert.equal(status.quotaWindow, 'rolling_7d')
    assert.equal(status.windowDays, 7)
    assert.equal(status.windowStart, '2026-06-01T00:00:00+08:00')
    assert.equal(status.windowEnd, '2026-06-08T00:00:00+08:00')
    assert.equal(status.latestManualResetAt, '2026-06-04T00:00:00+08:00')
    assert.deepEqual(status.weeklyQuota, quotaStatusRolling.weeklyQuota)

    // Percentages/exhaustion are populated per model even when the server sends them.
    const [exhausted, healthy] = status.freeModels
    assert.equal(exhausted.weeklyAccountTokenLimit, 5_000_000)
    assert.equal(exhausted.usedPct, 100)
    assert.equal(exhausted.remainingPct, 0)
    assert.equal(exhausted.isExhausted, true)
    assert.equal(healthy.usedPct, 20)
    assert.equal(healthy.remainingPct, 80)
    assert.equal(healthy.isExhausted, false)

    // Server booleans win over the derived ones.
    assert.equal(status.vouchers.pendingCount, 1)
    assert.equal(status.vouchers.isExhausted, false)
    assert.equal(status.vouchers.canResetNow, false)
    assert.equal(status.vouchers.redeemedThisWeek, 2)
    assert.equal(status.vouchers.redeemedTotal, 9)
    assert.equal(status.referral.pendingCount, 1)
    assert.equal(status.referral.hasPendingInviteeCard, true)
  })

  await check('fetchFatiaoAiFreeQuotaStatus accepts percentage-only shared pool and quotaActive false', async () => {
    const percentPayload = {
      quotaWindow: 'rolling_7d',
      windowDays: 7,
      windowStart: '2026-12-22T00:00:00.000Z',
      windowEnd: '2026-12-29T00:00:00.000Z',
      resetAt: '2027-01-05T00:00:00.000Z',
      quotaActive: true,
      usedPct: 32,
      remainingPct: 68,
      isExhausted: false,
      beijingDate: '2026-12-23',
      dayStart: '2026-12-23T00:00:00+08:00',
      dayEnd: '2026-12-24T00:00:00+08:00',
      weeklyQuota: {
        quotaWindow: 'rolling_7d',
        windowDays: 7,
        windowStart: '2026-12-22T00:00:00.000Z',
        windowEnd: '2026-12-29T00:00:00.000Z',
        resetAt: '2027-01-05T00:00:00.000Z',
        usedPct: 32,
        remainingPct: 68,
        isExhausted: false,
        active: true,
      },
      vouchers: {
        availableCount: 1,
        pendingCount: 1,
        redeemedThisWeek: 0,
        redeemedTotal: 0,
        canResetNow: false,
        nextExpiringAt: '2027-01-28T00:00:00.000Z',
        expiryDays: 30,
      },
      referral: {
        code: 'SHAREDCODE',
        inviteUrl: 'https://fatiaoai.com/r/SHAREDCODE',
        qualifiedFriends: 0,
        pendingFriends: 1,
        vouchersEarnedTotal: 0,
      },
    }
    handler = async (req, res, _body, url) => {
      if (req.method === 'GET' && url.pathname === '/oauth/v1/free-quota/status') {
        sendJson(res, 200, percentPayload)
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
    const req = requests.find((r) => r.path === '/oauth/v1/free-quota/status')
    assert.ok(req)
    assert.equal(req.search, '', 'percentage-only status must be requested without ?model')
    assert.equal(status.quotaActive, true)
    assert.equal(status.usedPct, 32)
    assert.equal(status.remainingPct, 68)
    assert.equal(status.isExhausted, false)
    assert.equal(status.resetAt, '2027-01-05T00:00:00.000Z')
    assert.deepEqual(status.freeModels, [])
    assert.equal(status.weeklyQuota.active, true)
    assert.equal(status.weeklyQuota.quotaWindow, 'rolling_7d')
    assert.equal(status.weeklyQuota.windowEnd, '2026-12-29T00:00:00.000Z')
    assert.equal(status.weeklyQuota.usedPct, 32)
    assert.equal(status.weeklyQuota.remainingPct, 68)
    assert.equal(status.weeklyQuota.isExhausted, false)
    assert.equal('usedTokens' in status.weeklyQuota, false, 'no invented usedTokens')
    assert.equal('limitTokens' in status.weeklyQuota, false, 'no invented limitTokens')
    assert.equal('remainingTokens' in status.weeklyQuota, false, 'no invented remainingTokens')
    assert.equal(status.vouchers.availableCount, 1)
    assert.equal(status.vouchers.pendingCount, 1)
    assert.equal(status.vouchers.canResetNow, false)

    const inactivePayload = {
      ...percentPayload,
      quotaActive: false,
      usedPct: 0,
      remainingPct: 100,
      isExhausted: false,
      weeklyQuota: {
        ...percentPayload.weeklyQuota,
        active: false,
        usedPct: 0,
        remainingPct: 100,
        isExhausted: false,
      },
    }
    handler = async (req, res, _body, url) => {
      if (req.method === 'GET' && url.pathname === '/oauth/v1/free-quota/status') {
        sendJson(res, 200, inactivePayload)
        return
      }
      sendJson(res, 404, { error: { code: 'E_NOT_FOUND', message: 'not found' } })
    }
    const inactive = await fetchFatiaoAiFreeQuotaStatus(store, {}, baseOpts)
    assert.equal(inactive.quotaActive, false)
    assert.equal(inactive.weeklyQuota.active, false)
    assert.deepEqual(inactive.freeModels, [])
    assert.equal(inactive.isExhausted, false)
  })

  await check('fetchFatiaoAiFreeQuotaStatus derives voucher exhaustion when the server omits flags', async () => {
    const exhaustedPayload = JSON.parse(JSON.stringify(quotaStatus))
    exhaustedPayload.freeModels[0].usedTokens = 1_000_000
    exhaustedPayload.freeModels[0].remainingTokens = 0
    delete exhaustedPayload.vouchers.canResetNow
    delete exhaustedPayload.vouchers.isExhausted
    handler = async (req, res, _body, url) => {
      if (req.method === 'GET' && url.pathname === '/oauth/v1/free-quota/status') {
        sendJson(res, 200, exhaustedPayload)
        return
      }
      sendJson(res, 404, { error: { code: 'E_NOT_FOUND', message: 'not found' } })
    }
    const status = await fetchFatiaoAiFreeQuotaStatus(store, {}, baseOpts)

    assert.equal(status.freeModels[0].usedPct, 100)
    assert.equal(status.freeModels[0].remainingPct, 0)
    assert.equal(status.freeModels[0].isExhausted, true)
    assert.equal(status.weeklyQuota?.usedPct, 100)
    assert.equal(status.weeklyQuota?.remainingPct, 0)
    assert.equal(status.weeklyQuota?.isExhausted, true)
    assert.equal(status.vouchers.isExhausted, true)
    assert.equal(status.vouchers.canResetNow, true) // availableCount 2 × exhausted
  })

  await check('resetFatiaoAiFreeQuota returns 200 payload and preserves 409/429 business codes', async () => {
    handler = async (req, res, _body, url) => {
      if (req.method === 'POST' && url.pathname === '/oauth/v1/free-quota/reset') {
        sendJson(res, 200, {
          status: quotaStatusRolling,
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
    assert.equal(out.resetAt, '2026-06-01T01:02:03.000Z')
    assert.equal(out.voucherId, 'voucher-1')
    assert.equal(out.resetId, 'reset-1')
    assert.deepEqual(out.status, {
      ...quotaStatusRolling,
      quotaActive: true,
      usedPct: 60,
      remainingPct: 40,
      isExhausted: false,
      resetAt: '2026-06-08T00:00:00+08:00',
    })
    assert.equal(out.status.weeklyQuota?.usedPct, 60)
    assert.equal(out.status.vouchers.pendingCount, 1)
    const req = requests.find((r) => r.path === '/oauth/v1/free-quota/reset')
    assert.equal(req.method, 'POST')
    assert.equal(req.body, '{}')
    assert.equal(req.headers.authorization, 'Bearer ads-access-token-123')
    assert.equal(
      req.headers['x-fatiao-device-id'],
      resolveFatiaoClientDeviceId(tempDir),
      'quota reset must carry the persistent device id',
    )

    // 409 E_FREE_QUOTA_NOT_EXHAUSTED (reset attempted while still under quota).
    handler = async (_req, res) => {
      sendJson(res, 409, {
        error: { code: 'E_FREE_QUOTA_NOT_EXHAUSTED', message: 'Free quota is not exhausted yet' },
      })
    }
    await assert.rejects(
      () => resetFatiaoAiFreeQuota(store, baseOpts),
      (err) => {
        assert.equal(err.code, 'E_FREE_QUOTA_NOT_EXHAUSTED')
        assert.equal(err.status, 409)
        assert.match(err.message, /not exhausted/i)
        return true
      },
    )

    handler = async (_req, res) => {
      sendJson(res, 409, {
        error: { code: 'E_NO_RESET_VOUCHER', message: 'No reset voucher available' },
      })
    }
    await assert.rejects(
      () => resetFatiaoAiFreeQuota(store, baseOpts),
      (err) => {
        assert.equal(err.code, 'E_NO_RESET_VOUCHER')
        assert.equal(err.status, 409)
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
