/**
 * Selfcheck for ChatGPT per-login controls + weekly reset-credit auto-reset.
 *
 * Uses only injected local stores and fetch doubles. No Electron, network,
 * user data, or real service access.
 *
 * run: node --import tsx apps/desktop/src/main/agent/oauth/providers/chatgptControls.selfcheck.mjs
 */
import assert from 'node:assert/strict'
import { readChatgptPreferences, setChatgptPreference } from './chatgptControls.ts'
import { createChatgptSiwcAdapter } from './chatgptSiwc.ts'
import { OAuthCredentialExpiredError } from '../types.ts'

let passCount = 0
let failCount = 0
async function check(name, fn) {
  try {
    await fn()
    passCount++
    console.log(`✓ ${name}`)
  } catch (err) {
    failCount++
    console.error(`✗ ${name}: ${err && err.stack ? err.stack : err}`)
  }
}

const PROVIDER = 'chatgpt-api'
const BASE = 'http://local.test/backend-api'
const CTX = { dataRoot: '/tmp/fatiao-controls-selfcheck' }
const PREF_ERR = 'ChatGPT preference update failed'
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

function makeStore(initial) {
  const map = new Map()
  if (initial !== undefined) map.set(PROVIDER, initial)
  const stats = { modifyCalls: 0, writes: 0, readCalls: 0 }
  let chain = Promise.resolve()
  let inModify = 0
  const guard = () => { if (inModify > 0) throw new Error('nested store call inside modify') }
  const store = {
    map,
    stats,
    async read(id) {
      guard()
      stats.readCalls++
      return map.get(id)
    },
    async list() {
      guard()
      return [...map.entries()].map(([providerId, c]) => ({ providerId, type: c.type }))
    },
    modify(id, fn) {
      guard()
      stats.modifyCalls++
      const run = chain.catch(() => {}).then(async () => {
        inModify++
        try {
          const current = map.get(id)
          const next = await fn(current)
          if (next === undefined) {
            if (map.has(id)) {
              map.delete(id)
              stats.writes++
            }
          } else {
            map.set(id, next)
            stats.writes++
          }
          return next
        } finally {
          inModify--
        }
      })
      chain = run.catch(() => {})
      return run
    },
    async delete(id) {
      guard()
      if (map.delete(id)) stats.writes++
    },
  }
  return store
}

function makeCred(overrides = {}) {
  return {
    type: 'oauth',
    access: 'access-a',
    refresh: 'refresh-a',
    expires: Date.now() + 3_600_000,
    idToken: 'id-token-a',
    clientId: 'client-a',
    hostId: 'urn:uuid:host-a',
    subject: 'sub-a',
    email: 'a@example.com',
    accountLabel: 'a@example.com',
    plan: 'plus',
    extra: { accountId: 'acct-a', keepMe: 'yes' },
    ...overrides,
  }
}

function jsonResponse(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json' } })
}

function makeFetch(handler) {
  const calls = []
  const fetchFn = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : input.url
    const headers = new Headers(init.headers || {})
    const call = {
      url,
      method: init.method || 'GET',
      headers,
      body: typeof init.body === 'string' ? init.body : undefined,
      redirect: init.redirect,
      signal: init.signal,
    }
    calls.push(call)
    return await handler(call, calls.length)
  }
  return { fetchFn, calls }
}

function usageJson(overrides = {}) {
  const future = Math.floor(Date.now() / 1000) + 3600
  return {
    plan_type: 'plus',
    rate_limit: {
      primary_window: { limit_window_seconds: 604800, used_percent: 100, reset_at: future },
      secondary_window: { limit_window_seconds: 18000, used_percent: 10, reset_at: future },
    },
    rate_limit_reset_credits: { available_count: 2 },
    ...overrides,
  }
}

async function enableAutoReset(store) {
  const prefs = await readChatgptPreferences(store)
  assert.ok(prefs, 'preferences should exist for a credential')
  assert.equal(prefs.autoReset, false, 'default autoReset is false')
  return await setChatgptPreference(store, prefs.binding, 'autoReset', true)
}

function countCalls(calls, method, path) {
  return calls.filter((c) => c.method === method && c.url === `${BASE}${path}`).length
}

// ── preferences / binding ────────────────────────────────────────────────
await check('preferences: no credential returns undefined, writes nothing, never generates binding', async () => {
  const store = makeStore()
  assert.equal(await readChatgptPreferences(store), undefined)
  assert.equal(store.stats.modifyCalls, 0)
  assert.equal(store.stats.writes, 0)
  assert.equal(store.map.size, 0)
  await assert.rejects(
    () => setChatgptPreference(store, 'not-a-binding', 'autoReset', true),
    (err) => err instanceof Error && err.message === PREF_ERR,
  )
  assert.equal(store.stats.modifyCalls, 0)
  assert.equal(store.stats.writes, 0)
  assert.equal(store.map.size, 0)
})

await check('preferences: initializes per-login binding once, preserves unrelated credential/extra fields', async () => {
  const original = makeCred()
  const store = makeStore(original)
  const prefs = await readChatgptPreferences(store)
  assert.ok(prefs)
  assert.deepEqual(Object.keys(prefs).sort(), ['autoReset', 'binding'], 'no autoProbe preference is introduced')
  assert.match(prefs.binding, UUID_RE)
  assert.equal(prefs.autoReset, false)
  assert.equal(store.stats.modifyCalls, 1)
  const saved = await store.read(PROVIDER)
  assert.equal(saved.access, original.access)
  assert.equal(saved.refresh, original.refresh)
  assert.equal(saved.expires, original.expires)
  assert.equal(saved.idToken, original.idToken)
  assert.equal(saved.email, original.email)
  assert.equal(saved.extra?.accountId, 'acct-a')
  assert.equal(saved.extra?.keepMe, 'yes')
  assert.ok(!JSON.stringify(saved.extra).includes('autoProbe'), 'extra must not persist autoProbe')
  const again = await readChatgptPreferences(store)
  assert.equal(again.binding, prefs.binding)
  assert.equal(store.stats.modifyCalls, 1, 'stable read does not rewrite')
})

await check('preferences: exact binding match required; preserves refreshed fields and markers', async () => {
  const store = makeStore(makeCred())
  const prefs = await readChatgptPreferences(store)
  await assert.rejects(
    () => setChatgptPreference(store, 'wrong-binding', 'autoReset', true),
    (err) => err instanceof Error && err.message === PREF_ERR,
  )
  assert.equal((await readChatgptPreferences(store)).autoReset, false)
  await assert.rejects(
    () => setChatgptPreference(store, prefs.binding, 'autoProbe', true),
    (err) => err instanceof Error && err.message === PREF_ERR,
  )

  // Simulate a token refresh writing newer fields between read and set.
  await store.modify(PROVIDER, async (cur) => ({
    ...cur,
    access: 'access-refreshed',
    refresh: 'refresh-refreshed',
    expires: cur.expires + 600_000,
    extra: { ...cur.extra, another: 'preserved' },
  }))
  const updated = await setChatgptPreference(store, prefs.binding, 'autoReset', true)
  assert.deepEqual(updated, { binding: prefs.binding, autoReset: true })
  const saved = await store.read(PROVIDER)
  assert.equal(saved.access, 'access-refreshed', 'must not overwrite refresh write-back')
  assert.equal(saved.refresh, 'refresh-refreshed')
  assert.equal(saved.extra.another, 'preserved')
  assert.equal(saved.extra.keepMe, 'yes')
  assert.equal((await readChatgptPreferences(store)).binding, prefs.binding)
  const off = await setChatgptPreference(store, prefs.binding, 'autoReset', false)
  assert.deepEqual(off, { binding: prefs.binding, autoReset: false })
})

await check('preferences: account switch and logout invalidate the old login binding', async () => {
  const store = makeStore(makeCred())
  const before = await readChatgptPreferences(store)
  await setChatgptPreference(store, before.binding, 'autoReset', true)

  // Same stored credential, different account id (account switch).
  await store.modify(PROVIDER, async (cur) => ({
    ...cur,
    extra: { ...cur.extra, accountId: 'acct-b' },
  }))
  const switched = await readChatgptPreferences(store)
  assert.ok(switched)
  assert.notEqual(switched.binding, before.binding)
  assert.equal(switched.autoReset, false, 'new account starts disabled')
  await assert.rejects(
    () => setChatgptPreference(store, before.binding, 'autoReset', true),
    (err) => err instanceof Error && err.message === PREF_ERR,
  )

  // Logout deletes the credential: no write, no binding generation.
  await store.delete(PROVIDER)
  const mods = store.stats.modifyCalls
  assert.equal(await readChatgptPreferences(store), undefined)
  await assert.rejects(
    () => setChatgptPreference(store, switched.binding, 'autoReset', true),
    (err) => err instanceof Error && err.message === PREF_ERR,
  )
  assert.equal(store.map.has(PROVIDER), false, 'failed set must not resurrect credential')
  assert.equal(store.stats.modifyCalls, mods, 'missing credential must not call modify/generate')
})

await check('preferences: relogin gets a new binding and defaults off; old binding cannot modify', async () => {
  const store = makeStore(makeCred())
  const oldPrefs = await readChatgptPreferences(store)
  await setChatgptPreference(store, oldPrefs.binding, 'autoReset', true)
  // Login overwrites credential with a fresh extra (no control field).
  await store.modify(PROVIDER, async () => makeCred())
  const newPrefs = await readChatgptPreferences(store)
  assert.notEqual(newPrefs.binding, oldPrefs.binding)
  assert.equal(newPrefs.autoReset, false)
  await assert.rejects(
    () => setChatgptPreference(store, oldPrefs.binding, 'autoReset', true),
    (err) => err instanceof Error && err.message === PREF_ERR,
  )
  const set = await setChatgptPreference(store, newPrefs.binding, 'autoReset', true)
  assert.equal(set.autoReset, true)
})

// ── resetCreditsAvailable parsing ────────────────────────────────────────
await check('readQuota: resetCreditsAvailable accepts only safe integers >= 0 and omits unknown values', async () => {
  const base = '{"plan_type":"plus","rate_limit":{"primary_window":{"limit_window_seconds":18000,"used_percent":1}}'
  const cases = [
    { raw: `${base},"rate_limit_reset_credits":{"available_count":0}}`, expected: 0 },
    { raw: `${base},"rate_limit_reset_credits":{"available_count":5}}`, expected: 5 },
    { raw: `${base},"rate_limit_reset_credits":{"available_count":-1}}`, expected: undefined },
    { raw: `${base},"rate_limit_reset_credits":{"available_count":1.5}}`, expected: undefined },
    { raw: `${base},"rate_limit_reset_credits":{"available_count":9007199254740992}}`, expected: undefined },
    { raw: `${base},"rate_limit_reset_credits":{"available_count":"3"}}`, expected: undefined },
    { raw: `${base},"rate_limit_reset_credits":{"available_count":null}}`, expected: undefined },
    { raw: `${base},"rate_limit_reset_credits":{"available_count":1e400}}`, expected: undefined },
    { raw: `${base}}`, expected: undefined },
  ]
  for (const c of cases) {
    const { fetchFn, calls } = makeFetch(() => new Response(c.raw, { status: 200, headers: { 'Content-Type': 'application/json' } }))
    const adapter = createChatgptSiwcAdapter({ codexBaseUrl: BASE, callbackPort: 0, credentialStore: makeStore(), fetchFn })
    const snap = await adapter.readQuota(CTX, makeCred())
    assert.equal(calls.length, 1, 'no reset attempt when autoReset is off')
    if (c.expected === undefined) {
      assert.equal('resetCreditsAvailable' in snap, false, `unknown count must be omitted: ${c.raw}`)
    } else {
      assert.equal(snap.resetCreditsAvailable, c.expected)
    }
  }
})

// ── quota boundaries / no consumption ────────────────────────────────────
await check('autoReset: ineligible windows/fields never consume (5h, <100, past/missing reset, missing credits, additional)', async () => {
  const future = Math.floor(Date.now() / 1000) + 3600
  const past = Math.floor(Date.now() / 1000) - 60
  const cases = [
    { name: '5h primary 100%', json: usageJson({ rate_limit: { primary_window: { limit_window_seconds: 18000, used_percent: 100, reset_at: future } } }) },
    { name: '95% weekly', json: usageJson({ rate_limit: { primary_window: { limit_window_seconds: 604800, used_percent: 95, reset_at: future } } }) },
    { name: 'past reset_at', json: usageJson({ rate_limit: { primary_window: { limit_window_seconds: 604800, used_percent: 100, reset_at: past } } }) },
    { name: 'missing reset_at', json: usageJson({ rate_limit: { primary_window: { limit_window_seconds: 604800, used_percent: 100 } } }) },
    { name: 'string reset_at', json: usageJson({ rate_limit: { primary_window: { limit_window_seconds: 604800, used_percent: 100, reset_at: String(future) } } }) },
    { name: 'string used_percent', json: usageJson({ rate_limit: { primary_window: { limit_window_seconds: 604800, used_percent: '100', reset_at: future } } }) },
    { name: 'missing limit_window_seconds', json: usageJson({ rate_limit: { primary_window: { used_percent: 100, reset_at: future } } }) },
    { name: 'missing available_count', json: usageJson({ rate_limit_reset_credits: {} }) },
    { name: 'zero available_count', json: usageJson({ rate_limit_reset_credits: { available_count: 0 } }) },
    { name: 'invalid available_count', json: usageJson({ rate_limit_reset_credits: { available_count: -2 } }) },
    { name: 'additional weekly only', json: usageJson({ rate_limit: {}, additional_rate_limits: [{ id: 'x', primary_window: { limit_window_seconds: 604800, used_percent: 100, reset_at: future } }] }) },
    { name: 'missing rate_limit', json: usageJson({ rate_limit: undefined }) },
  ]
  for (const c of cases) {
    const store = makeStore(makeCred())
    await enableAutoReset(store)
    const { fetchFn, calls } = makeFetch((call) => {
      if (call.method === 'GET') return jsonResponse(c.json)
      return jsonResponse({ code: 'reset' })
    })
    const adapter = createChatgptSiwcAdapter({ codexBaseUrl: BASE, callbackPort: 0, credentialStore: store, fetchFn })
    const snap = await adapter.readQuota(CTX, makeCred())
    assert.equal(countCalls(calls, 'POST', '/wham/rate-limit-reset-credits/consume'), 0, c.name)
    assert.equal(countCalls(calls, 'GET', '/wham/usage'), 1, `${c.name}: no refetch`)
    assert.ok(['ok', 'unavailable'].includes(snap.status), c.name)
  }
})

await check('autoReset: disabled by default, explicit off, and passive quota headers never consume', async () => {
  // default off
  {
    const store = makeStore(makeCred())
    const { fetchFn, calls } = makeFetch(() => jsonResponse(usageJson()))
    const adapter = createChatgptSiwcAdapter({ codexBaseUrl: BASE, callbackPort: 0, credentialStore: store, fetchFn })
    await adapter.readQuota(CTX, makeCred())
    assert.equal(countCalls(calls, 'POST', '/wham/rate-limit-reset-credits/consume'), 0)
  }
  // explicit off after on
  {
    const store = makeStore(makeCred())
    const prefs = await enableAutoReset(store)
    await setChatgptPreference(store, prefs.binding, 'autoReset', false)
    const { fetchFn, calls } = makeFetch(() => jsonResponse(usageJson()))
    const adapter = createChatgptSiwcAdapter({ codexBaseUrl: BASE, callbackPort: 0, credentialStore: store, fetchFn })
    await adapter.readQuota(CTX, makeCred())
    assert.equal(countCalls(calls, 'POST', '/wham/rate-limit-reset-credits/consume'), 0)
  }
  // passive headers path
  {
    const store = makeStore(makeCred())
    await enableAutoReset(store)
    const { fetchFn, calls } = makeFetch(() => jsonResponse({}))
    const adapter = createChatgptSiwcAdapter({ codexBaseUrl: BASE, callbackPort: 0, credentialStore: store, fetchFn })
    const res = new Response('{}', {
      status: 200,
      headers: {
        'x-codex-primary-used-percent': '100',
        'x-codex-primary-window-minutes': '10080',
        'x-codex-primary-reset-after-seconds': '3600',
      },
    })
    const snap = await adapter.onPassiveResponse(CTX, res)
    assert.ok(snap)
    assert.equal(calls.length, 0, 'passive path does not fetch or consume')
  }
})

await check('autoReset: switch off / access change / account change during read invalidates consumption', async () => {
  // Toggle off while the active GET is in flight.
  {
    const store = makeStore(makeCred())
    const prefs = await enableAutoReset(store)
    const { fetchFn, calls } = makeFetch(async (call) => {
      if (call.method === 'GET') {
        await setChatgptPreference(store, prefs.binding, 'autoReset', false)
        return jsonResponse(usageJson())
      }
      return jsonResponse({ code: 'reset' })
    })
    const adapter = createChatgptSiwcAdapter({ codexBaseUrl: BASE, callbackPort: 0, credentialStore: store, fetchFn })
    const snap = await adapter.readQuota(CTX, makeCred())
    assert.equal(countCalls(calls, 'POST', '/wham/rate-limit-reset-credits/consume'), 0)
    assert.equal(snap.resetCreditsAvailable, 2)
  }
  // Access changes during GET (stale credential argument).
  {
    const store = makeStore(makeCred())
    await enableAutoReset(store)
    const { fetchFn, calls } = makeFetch(async (call) => {
      if (call.method === 'GET') {
        await store.modify(PROVIDER, async (cur) => ({ ...cur, access: 'access-new' }))
        return jsonResponse(usageJson())
      }
      return jsonResponse({ code: 'reset' })
    })
    const adapter = createChatgptSiwcAdapter({ codexBaseUrl: BASE, callbackPort: 0, credentialStore: store, fetchFn })
    await adapter.readQuota(CTX, makeCred())
    assert.equal(countCalls(calls, 'POST', '/wham/rate-limit-reset-credits/consume'), 0)
  }
  // Account changes during GET.
  {
    const store = makeStore(makeCred())
    await enableAutoReset(store)
    const { fetchFn, calls } = makeFetch(async (call) => {
      if (call.method === 'GET') {
        await store.modify(PROVIDER, async (cur) => ({
          ...cur,
          extra: { ...cur.extra, accountId: 'acct-b' },
        }))
        return jsonResponse(usageJson())
      }
      return jsonResponse({ code: 'reset' })
    })
    const adapter = createChatgptSiwcAdapter({ codexBaseUrl: BASE, callbackPort: 0, credentialStore: store, fetchFn })
    await adapter.readQuota(CTX, makeCred())
    assert.equal(countCalls(calls, 'POST', '/wham/rate-limit-reset-credits/consume'), 0)
  }
  // Mismatched access/account passed to readQuota vs stored credential.
  for (const bad of [makeCred({ access: 'access-other' }), makeCred({ extra: { accountId: 'acct-other', keepMe: 'yes' } })]) {
    const store = makeStore(makeCred())
    await enableAutoReset(store)
    const { fetchFn, calls } = makeFetch((call) => {
      if (call.method === 'GET') return jsonResponse(usageJson())
      return jsonResponse({ code: 'reset' })
    })
    const adapter = createChatgptSiwcAdapter({ codexBaseUrl: BASE, callbackPort: 0, credentialStore: store, fetchFn })
    await adapter.readQuota(CTX, bad)
    assert.equal(countCalls(calls, 'POST', '/wham/rate-limit-reset-credits/consume'), 0)
  }
})

await check('autoReset: account switch or logout during consume skips post-reset refetch', async () => {
  const future = Math.floor(Date.now() / 1000) + 3600
  const initial = usageJson({ rate_limit: { primary_window: { limit_window_seconds: 604800, used_percent: 100, reset_at: future } } })
  const updated = usageJson({
    plan_type: 'pro',
    rate_limit: { primary_window: { limit_window_seconds: 604800, used_percent: 0, reset_at: future } },
    rate_limit_reset_credits: { available_count: 1 },
  })
  for (const mode of ['switch', 'logout']) {
    const store = makeStore(makeCred())
    await enableAutoReset(store)
    let gets = 0
    const { fetchFn, calls } = makeFetch(async (call) => {
      if (call.method === 'GET' && call.url === `${BASE}/wham/usage`) {
        gets++
        return jsonResponse(gets === 1 ? initial : updated)
      }
      if (call.method === 'POST' && call.url === `${BASE}/wham/rate-limit-reset-credits/consume`) {
        if (mode === 'switch') {
          await store.modify(PROVIDER, async (cur) => ({
            ...cur,
            access: 'access-b',
            refresh: 'refresh-b',
            extra: { ...cur.extra, accountId: 'acct-b' },
          }))
        } else {
          await store.delete(PROVIDER)
        }
        return jsonResponse({ code: 'reset' })
      }
      throw new Error(`unexpected request ${call.method} ${call.url}`)
    })
    const adapter = createChatgptSiwcAdapter({ codexBaseUrl: BASE, callbackPort: 0, credentialStore: store, fetchFn })
    const snap = await adapter.readQuota(CTX, makeCred())
    assert.equal(countCalls(calls, 'POST', '/wham/rate-limit-reset-credits/consume'), 1, mode)
    assert.equal(gets, 1, `${mode}: post-reset refetch must be skipped after identity change`)
    assert.equal(snap.plan, 'plus', `${mode}: original snapshot returned`)
    assert.equal(snap.windows[0].used, 100, `${mode}: original window returned`)
    assert.equal(snap.resetCreditsAvailable, 2, `${mode}: original reset credits retained`)
  }
})

// ── reset consume / refetch / failure / idempotency ──────────────────────
await check('autoReset: consumes once with stable UUID key, manual redirect, headers, then replaces via one refetch only on reset', async () => {
  const store = makeStore(makeCred())
  const prefs = await enableAutoReset(store)
  const future = Math.floor(Date.now() / 1000) + 3600
  const initial = usageJson({ rate_limit: { secondary_window: { limit_window_seconds: 604800, used_percent: 100, reset_at: future } } })
  const updated = usageJson({
    plan_type: 'pro',
    rate_limit: { primary_window: { limit_window_seconds: 604800, used_percent: 100, reset_at: future } },
    rate_limit_reset_credits: { available_count: 1 },
  })
  let gets = 0
  const { fetchFn, calls } = makeFetch((call) => {
    if (call.method === 'GET' && call.url === `${BASE}/wham/usage`) {
      gets++
      return jsonResponse(gets === 1 ? initial : updated)
    }
    if (call.method === 'POST' && call.url === `${BASE}/wham/rate-limit-reset-credits/consume`) {
      return jsonResponse({ code: 'reset' })
    }
    throw new Error(`unexpected request ${call.method} ${call.url}`)
  })
  const cred = makeCred()
  const adapter = createChatgptSiwcAdapter({ codexBaseUrl: BASE, callbackPort: 0, credentialStore: store, fetchFn })
  const snap = await adapter.readQuota(CTX, cred)

  assert.equal(getCalls(), 2)
  const posts = calls.filter((c) => c.method === 'POST')
  assert.equal(posts.length, 1)
  const post = posts[0]
  assert.equal(post.redirect, 'manual')
  assert.equal(post.headers.get('authorization'), `Bearer ${cred.access}`)
  assert.equal(post.headers.get('chatgpt-account-id'), 'acct-a')
  assert.match(post.headers.get('content-type') || '', /^application\/json\b/i)
  assert.ok(post.signal, 'consume request has a timeout/abort signal')
  const body = JSON.parse(post.body)
  assert.deepEqual(Object.keys(body), ['redeem_request_id'])
  assert.match(body.redeem_request_id, UUID_RE)
  assert.ok(!post.body.includes(cred.access))
  assert.ok(!post.body.includes(cred.email))
  assert.ok(!post.body.includes(cred.refresh))

  assert.equal(snap.plan, 'pro', 'successful reset refetch replaces snapshot')
  assert.equal(snap.resetCreditsAvailable, 1)
  assert.equal(snap.windows[0].used, 100)
  assert.equal(posts.length, 1, 'refetch never recurses into another consume')

  const saved = await store.read(PROVIDER)
  const serialized = JSON.stringify(saved.extra)
  assert.ok(!serialized.includes(cred.access))
  assert.ok(!serialized.includes(cred.refresh))
  assert.ok(!serialized.includes(cred.idToken))
  assert.ok(!serialized.includes(cred.email))
  assert.equal(saved.extra.keepMe, 'yes')
  assert.equal(saved.extra.accountId, 'acct-a')
  const after = await readChatgptPreferences(store)
  assert.equal(after.binding, prefs.binding, 'attempt marker preserves login binding')

  function getCalls() { return calls.filter((c) => c.method === 'GET' && c.url === `${BASE}/wham/usage`).length }
})

await check('autoReset: non-reset code / 401 / malformed body / redirect / timeout keep original and never expire login', async () => {
  const future = Math.floor(Date.now() / 1000) + 3600
  const initial = usageJson({ rate_limit: { primary_window: { limit_window_seconds: 604800, used_percent: 100, reset_at: future } } })
  const variants = [
    { name: 'non-reset code', post: () => jsonResponse({ code: 'noop' }), expectSecondGet: false },
    { name: '401 consume', post: () => jsonResponse({ error: 'unauthorized' }, 401), expectSecondGet: false },
    { name: 'malformed body', post: () => new Response('not-json', { status: 200 }), expectSecondGet: false },
    { name: 'redirect', post: () => jsonResponse({ code: 'reset' }, 302), expectSecondGet: false },
    { name: 'reset then refetch 401', post: () => jsonResponse({ code: 'reset' }), secondGet: () => jsonResponse({ error: 'unauthorized' }, 401), expectSecondGet: true },
  ]
  for (const v of variants) {
    const store = makeStore(makeCred())
    await enableAutoReset(store)
    let gets = 0
    const { fetchFn, calls } = makeFetch((call) => {
      if (call.method === 'GET') {
        gets++
        if (gets === 1) return jsonResponse(initial)
        return v.secondGet ? v.secondGet() : jsonResponse({})
      }
      if (call.method === 'POST') return v.post()
      throw new Error('unexpected')
    })
    const adapter = createChatgptSiwcAdapter({ codexBaseUrl: BASE, callbackPort: 0, credentialStore: store, fetchFn })
    const snap = await adapter.readQuota(CTX, makeCred())
    assert.equal(snap.windows[0].used, 100, v.name)
    assert.equal(snap.resetCreditsAvailable, 2, `${v.name}: original quota retained`)
    assert.equal(countCalls(calls, 'POST', '/wham/rate-limit-reset-credits/consume'), 1, v.name)
    assert.equal(gets, v.expectSecondGet ? 2 : 1, `${v.name}: refetch only after reset code (and none on failure)`)
  }

  // Hanging consume body is aborted by combined timeout/signal, retaining original snapshot.
  {
    const store = makeStore(makeCred())
    await enableAutoReset(store)
    const { fetchFn, calls } = makeFetch((call) => {
      if (call.method === 'GET') return jsonResponse(initial)
      if (call.method === 'POST') {
        const body = new ReadableStream({ start() {} })
        return new Response(body, { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      throw new Error('unexpected')
    })
    const adapter = createChatgptSiwcAdapter({ codexBaseUrl: BASE, callbackPort: 0, credentialStore: store, fetchFn })
    const started = Date.now()
    const snap = await adapter.readQuota({ dataRoot: CTX.dataRoot, signal: AbortSignal.timeout(100) }, makeCred())
    assert.ok(Date.now() - started < 2000, 'body read must be covered by timeout/signal')
    assert.equal(snap.windows[0].used, 100)
    assert.equal(snap.resetCreditsAvailable, 2)
    assert.equal(countCalls(calls, 'POST', '/wham/rate-limit-reset-credits/consume'), 1)
    assert.equal(countCalls(calls, 'GET', '/wham/usage'), 1)
  }

  // Initial active GET 401 still behaves as login expiry (unchanged).
  {
    const store = makeStore(makeCred())
    const { fetchFn } = makeFetch(() => jsonResponse({ error: 'unauthorized' }, 401))
    const adapter = createChatgptSiwcAdapter({ codexBaseUrl: BASE, callbackPort: 0, credentialStore: store, fetchFn })
    await assert.rejects(() => adapter.readQuota(CTX, makeCred()), (err) => err instanceof OAuthCredentialExpiredError)
  }
})

await check('autoReset: timeout/failed attempt is recorded before send; restart and new adapter never double-consume', async () => {
  const future = Math.floor(Date.now() / 1000) + 3600
  const initial = usageJson({ rate_limit: { primary_window: { limit_window_seconds: 604800, used_percent: 100, reset_at: future } } })
  const store = makeStore(makeCred())
  await enableAutoReset(store)
  {
    const { fetchFn, calls } = makeFetch((call) => {
      if (call.method === 'GET') return jsonResponse(initial)
      if (call.method === 'POST') return jsonResponse({ code: 'error' }, 500)
      throw new Error('unexpected')
    })
    const adapter = createChatgptSiwcAdapter({ codexBaseUrl: BASE, callbackPort: 0, credentialStore: store, fetchFn })
    await adapter.readQuota(CTX, makeCred())
    assert.equal(countCalls(calls, 'POST', '/wham/rate-limit-reset-credits/consume'), 1)
  }
  const persisted = structuredClone(await store.read(PROVIDER))
  // Simulated restart: new store instance backed by persisted credential + new adapter.
  const restartedStore = makeStore(persisted)
  const { fetchFn, calls } = makeFetch((call) => {
    if (call.method === 'GET') return jsonResponse(initial)
    if (call.method === 'POST') return jsonResponse({ code: 'reset' })
    throw new Error('unexpected')
  })
  const restarted = createChatgptSiwcAdapter({ codexBaseUrl: BASE, callbackPort: 0, credentialStore: restartedStore, fetchFn })
  const snap = await restarted.readQuota(CTX, makeCred())
  assert.equal(countCalls(calls, 'POST', '/wham/rate-limit-reset-credits/consume'), 0, 'restart must not re-consume')
  assert.equal(snap.windows[0].used, 100)
  assert.equal(snap.resetCreditsAvailable, 2)
})

await check('autoReset: concurrent reads single-flight to one consume and share refetched result', async () => {
  const future = Math.floor(Date.now() / 1000) + 3600
  const initial = usageJson({ rate_limit: { primary_window: { limit_window_seconds: 604800, used_percent: 100, reset_at: future } } })
  const updated = usageJson({
    plan_type: 'pro',
    rate_limit: { primary_window: { limit_window_seconds: 604800, used_percent: 0, reset_at: future } },
    rate_limit_reset_credits: { available_count: 1 },
  })
  const store = makeStore(makeCred())
  await enableAutoReset(store)
  let gets = 0
  let posts = 0
  const { fetchFn, calls } = makeFetch(async (call) => {
    if (call.method === 'GET' && call.url === `${BASE}/wham/usage`) {
      gets++
      return jsonResponse(gets <= 2 ? initial : updated)
    }
    if (call.method === 'POST') {
      posts++
      await new Promise((r) => setTimeout(r, 40))
      return jsonResponse({ code: 'reset' })
    }
    throw new Error('unexpected')
  })
  const adapter = createChatgptSiwcAdapter({ codexBaseUrl: BASE, callbackPort: 0, credentialStore: store, fetchFn })
  const [a, b] = await Promise.all([adapter.readQuota(CTX, makeCred()), adapter.readQuota(CTX, makeCred())])
  assert.equal(posts, 1, 'concurrent calls must single-flight consume')
  assert.equal(countCalls(calls, 'POST', '/wham/rate-limit-reset-credits/consume'), 1)
  assert.equal(gets, 3, 'two active GETs plus one post-reset GET')
  assert.equal(a.plan, 'pro')
  assert.equal(b.plan, 'pro')
  assert.equal(a.resetCreditsAvailable, 1)
  assert.equal(b.resetCreditsAvailable, 1)
})

await check('autoReset: idempotency key is stable across devices for same account/reset week, differs otherwise', async () => {
  const future = Math.floor(Date.now() / 1000) + 3600
  const json = usageJson({ rate_limit: { primary_window: { limit_window_seconds: 604800, used_percent: 100, reset_at: future } } })
  async function consumeKey(cred, resetAt) {
    const store = makeStore(cred)
    await enableAutoReset(store)
    const bodyJson = usageJson({ rate_limit: { primary_window: { limit_window_seconds: 604800, used_percent: 100, reset_at: resetAt } } })
    const { fetchFn, calls } = makeFetch((call) => {
      if (call.method === 'GET') return jsonResponse(bodyJson)
      return jsonResponse({ code: 'noop' })
    })
    const adapter = createChatgptSiwcAdapter({ codexBaseUrl: BASE, callbackPort: 0, credentialStore: store, fetchFn })
    await adapter.readQuota(CTX, cred)
    const post = calls.find((c) => c.method === 'POST')
    assert.ok(post)
    return JSON.parse(post.body).redeem_request_id
  }
  const key1 = await consumeKey(makeCred({ access: 'device-one-access' }), future)
  const key2 = await consumeKey(makeCred({ access: 'device-two-access', refresh: 'other-refresh' }), future)
  const key3 = await consumeKey(makeCred(), future + 604800)
  const key4 = await consumeKey(makeCred({ extra: { accountId: 'acct-b', keepMe: 'yes' } }), future)
  assert.match(key1, UUID_RE)
  assert.equal(key1, key2, 'same account + reset_at yields same UUID across devices')
  assert.notEqual(key1, key3, 'different week reset_at yields different key')
  assert.notEqual(key1, key4, 'different account yields different key')
})

await check('autoReset: relogin blocks old state and consumes only after explicit enable on new login', async () => {
  const future = Math.floor(Date.now() / 1000) + 3600
  const json = usageJson({ rate_limit: { primary_window: { limit_window_seconds: 604800, used_percent: 100, reset_at: future } } })
  const store = makeStore(makeCred())
  const oldPrefs = await enableAutoReset(store)
  // Simulate relogin writing a fresh credential extra.
  await store.modify(PROVIDER, async () => makeCred())
  {
    const { fetchFn, calls } = makeFetch((call) => {
      if (call.method === 'GET') return jsonResponse(json)
      return jsonResponse({ code: 'reset' })
    })
    const adapter = createChatgptSiwcAdapter({ codexBaseUrl: BASE, callbackPort: 0, credentialStore: store, fetchFn })
    await adapter.readQuota(CTX, makeCred())
    assert.equal(countCalls(calls, 'POST', '/wham/rate-limit-reset-credits/consume'), 0, 'new login defaults off')
  }
  const newPrefs = await readChatgptPreferences(store)
  assert.notEqual(newPrefs.binding, oldPrefs.binding)
  assert.equal(newPrefs.autoReset, false)
  await assert.rejects(
    () => setChatgptPreference(store, oldPrefs.binding, 'autoReset', true),
    (err) => err instanceof Error && err.message === PREF_ERR,
  )
  await setChatgptPreference(store, newPrefs.binding, 'autoReset', true)
  {
    const { fetchFn, calls } = makeFetch((call) => {
      if (call.method === 'GET') return jsonResponse(json)
      return jsonResponse({ code: 'noop' })
    })
    const adapter = createChatgptSiwcAdapter({ codexBaseUrl: BASE, callbackPort: 0, credentialStore: store, fetchFn })
    await adapter.readQuota(CTX, makeCred())
    assert.equal(countCalls(calls, 'POST', '/wham/rate-limit-reset-credits/consume'), 1)
  }
})

console.log(`${passCount} passed, ${failCount} failed`)
process.exit(failCount > 0 ? 1 : 0)
