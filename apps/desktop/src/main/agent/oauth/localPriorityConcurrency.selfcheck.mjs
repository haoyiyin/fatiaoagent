#!/usr/bin/env node
/**
 * localPriorityConcurrency.selfcheck.mjs — deterministic gate for issue #193 Part 1.
 *
 * Guarantees local desktop OAuth usage is prioritized over external shared
 * traffic on the same subscription by default (including the Antigravity ACP
 * path), and verifies no local-first toggle/setting was introduced.
 *
 * run: node --import tsx apps/desktop/src/main/agent/oauth/localPriorityConcurrency.selfcheck.mjs
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as sleep } from 'node:timers/promises'

import { createProviderConcurrencyCoordinator } from './providerConcurrency.ts'
import { startOAuthGateway } from './gateway.ts'
import { registerOAuthAdapter, clearOAuthAdapters } from './registry.ts'
import { SharingManager } from './sharing/sharingManager.ts'
import { executeRelayDispatch, RelayDispatchError } from './sharing/relayProtocol.ts'
import { createAcpSessionPool } from '../acp/acpSessionPool.ts'

let assertions = 0
let failures = 0
function check(name, cond, detail = '') {
  assertions += 1
  if (cond) {
    // Keep output compact; failures carry the diagnostics.
  } else {
    failures += 1
    console.error(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`)
  }
}
function eq(a, b, name) {
  assertions += 1
  if (!Object.is(a, b)) {
    failures += 1
    console.error(`  FAIL ${name} — expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`)
  }
}
function deep(a, b, name) {
  assertions += 1
  try {
    assert.deepStrictEqual(a, b)
  } catch (err) {
    failures += 1
    console.error(`  FAIL ${name} — ${err instanceof Error ? err.message : String(err)}`)
  }
}
function section(name) {
  console.log(`\n== ${name} ==`)
}
async function waitUntil(fn, label, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    let value = false
    try { value = Boolean(fn()) } catch { value = false }
    if (value) return true
    if (Date.now() >= deadline) {
      failures += 1
      assertions += 1
      console.error(`  FAIL waitUntil timeout: ${label}`)
      return false
    }
    await sleep(10)
  }
}
function expectAbortError(err) {
  return err instanceof Error && err.name === 'AbortError'
}

// ─────────────────────────────────────────────────────────────────────────────
// 1. Coordinator unit tests: limit = 1
// ─────────────────────────────────────────────────────────────────────────────
async function testCoordinatorLimitOne() {
  section('1. Coordinator unit tests (limit = 1)')

  // Local first -> external rejected; after release external succeeds.
  {
    const c = createProviderConcurrencyCoordinator()
    const relLocal = await c.acquireLocal('p1', { limit: 1 })
    deep(c.getSnapshot('p1'), { activeLocal: 1, pendingLocal: 0, waitingLocal: 0, activeSharing: 0 }, 'local occupies limit-1 slot')
    const rejected = await c.tryAcquireSharing('p1', { limit: 1 })
    deep(rejected, { ok: false, reason: 'local_busy' }, 'external rejected while local active')
    relLocal()
    relLocal() // idempotent
    eq(c.getLocalInFlightCount('p1'), 0, 'local release idempotent')
    const acquired = await c.tryAcquireSharing('p1', { limit: 1 })
    eq(acquired.ok, true, 'external succeeds after local completes')
    if (acquired.ok) {
      acquired.release()
      acquired.release() // idempotent
    }
    deep(c.getSnapshot('p1'), { activeLocal: 0, pendingLocal: 0, waitingLocal: 0, activeSharing: 0 }, 'all slots released')
  }

  // External first -> runs uninterrupted; local waits; extras reject; handoff beats new external.
  {
    const c = createProviderConcurrencyCoordinator()
    const sh1 = await c.tryAcquireSharing('p2', { limit: 1 })
    eq(sh1.ok, true, 'external acquires first')
    if (!sh1.ok) return
    const localPromise = c.acquireLocal('p2', { limit: 1 })
    eq(c.getLocalWaitingCount('p2'), 1, 'local queued behind external')
    eq(c.getSharingInFlightCount('p2'), 1, 'external remains active (not interrupted)')
    const sh2 = await c.tryAcquireSharing('p2', { limit: 1 })
    deep(sh2, { ok: false, reason: 'local_busy' }, 'second external rejected while local waits')

    // Release external and immediately race a third external in the same turn.
    sh1.release()
    eq(c.getLocalActiveCount('p2'), 1, 'woken local owns slot synchronously inside release')
    const sh3 = await c.tryAcquireSharing('p2', { limit: 1 })
    deep(sh3, { ok: false, reason: 'local_busy' }, 'release handoff beats new external')
    const localRelease = await localPromise
    eq(c.getLocalActiveCount('p2'), 1, 'local running')
    eq(c.getSharingInFlightCount('p2'), 0, 'external completed')
    localRelease()
    const sh4 = await c.tryAcquireSharing('p2', { limit: 1 })
    eq(sh4.ok, true, 'external succeeds after waiting local completes')
    if (sh4.ok) sh4.release()
  }

  // Simultaneous same-tick arrival in both call orderings -> local always wins.
  for (const order of ['sharing-first', 'local-first']) {
    const id = `sim-${order}`
    const c = createProviderConcurrencyCoordinator()
    let releaseLocal
    let sharingResult
    if (order === 'sharing-first') {
      const sharingPromise = c.tryAcquireSharing(id, { limit: 1 })
      const localPromise = c.acquireLocal(id, { limit: 1 })
      ;[sharingResult, releaseLocal] = await Promise.all([sharingPromise, localPromise])
    } else {
      const localPromise = c.acquireLocal(id, { limit: 1 })
      const sharingPromise = c.tryAcquireSharing(id, { limit: 1 })
      ;[releaseLocal, sharingResult] = await Promise.all([localPromise, sharingPromise])
    }
    deep(sharingResult, { ok: false, reason: 'local_busy' }, `simultaneous ${order}: sharing loses`)
    eq(c.getLocalActiveCount(id), 1, `simultaneous ${order}: local owns slot`)
    releaseLocal()
  }

  // External local count accounting contributes to local_busy.
  {
    const c = createProviderConcurrencyCoordinator()
    const res = await c.tryAcquireSharing('ext', { limit: 1, externalLocalInFlight: 1 })
    deep(res, { ok: false, reason: 'local_busy' }, 'externalLocalInFlight triggers local_busy')
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 2. Coordinator unit tests: limit > 1
// ─────────────────────────────────────────────────────────────────────────────
async function testCoordinatorLimitMulti() {
  section('2. Coordinator unit tests (limit = 2 and 3)')

  // Spare capacity allows local + external in parallel.
  {
    const c = createProviderConcurrencyCoordinator()
    const relLocal = await c.acquireLocal('m1', { limit: 2 })
    const sh = await c.tryAcquireSharing('m1', { limit: 2 })
    eq(sh.ok, true, 'limit 2: local + sharing coexist')
    deep(c.getSnapshot('m1'), { activeLocal: 1, pendingLocal: 0, waitingLocal: 0, activeSharing: 1 }, 'limit 2 snapshot')
    if (sh.ok) sh.release()
    relLocal()
    // Limit 3 allows two sharing plus one local.
    const relL3 = await c.acquireLocal('m3', { limit: 3 })
    const s1 = await c.tryAcquireSharing('m3', { limit: 3 })
    const s2 = await c.tryAcquireSharing('m3', { limit: 3 })
    const s3 = await c.tryAcquireSharing('m3', { limit: 3 })
    eq(s1.ok && s2.ok, true, 'limit 3: 1 local + 2 sharing coexist')
    deep(s3, { ok: false, reason: 'local_busy' }, 'limit 3: 3rd sharing rejected because local active')
    if (s1.ok) s1.release()
    if (s2.ok) s2.release()
    relL3()
  }

  // Simultaneous arrival with limit 2: local + exactly one sharing.
  {
    const c = createProviderConcurrencyCoordinator()
    const p1 = c.tryAcquireSharing('m4', { limit: 2 })
    const p2 = c.tryAcquireSharing('m4', { limit: 2 })
    const localP = c.acquireLocal('m4', { limit: 2 })
    const [r1, r2, relLocal] = await Promise.all([p1, p2, localP])
    const okCount = [r1, r2].filter((r) => r.ok).length
    const busyCount = [r1, r2].filter((r) => !r.ok && r.reason === 'local_busy').length
    eq(okCount, 1, 'limit 2 simultaneous: one sharing admitted')
    eq(busyCount, 1, 'limit 2 simultaneous: excess sharing gets local_busy')
    deep(c.getSnapshot('m4'), { activeLocal: 1, pendingLocal: 0, waitingLocal: 0, activeSharing: 1 }, 'limit 2 simultaneous snapshot')
    for (const r of [r1, r2]) if (r.ok) r.release()
    relLocal()
  }

  // Pending local intent reserves one slot at limit 2: one sharing can use the
  // spare slot, a second sharing is rejected, and local still acquires at once.
  {
    const c = createProviderConcurrencyCoordinator()
    const intent = c.reserveLocalIntent('m-pending')
    eq(c.getSnapshot('m-pending').pendingLocal, 1, 'pending intent reserves local slot')
    const sh1 = await c.tryAcquireSharing('m-pending', { limit: 2 })
    eq(sh1.ok, true, 'limit 2 pending local: 1st sharing gets spare capacity')
    const sh2 = await c.tryAcquireSharing('m-pending', { limit: 2 })
    deep(sh2, { ok: false, reason: 'local_busy' }, 'limit 2 pending local: 2nd sharing rejected local_busy')
    const localP = c.acquireLocal('m-pending', { limit: 2, intent })
    eq(c.getLocalActiveCount('m-pending'), 1, 'limit 2 pending local: local acquires immediately without waiting')
    eq(c.getLocalWaitingCount('m-pending'), 0, 'limit 2 pending local: no local waiter queued')
    deep(
      c.getSnapshot('m-pending'),
      { activeLocal: 1, pendingLocal: 0, waitingLocal: 0, activeSharing: 1 },
      'limit 2 pending local: local and first sharing run in parallel',
    )
    const relLocal = await localP
    if (sh1.ok) sh1.release()
    relLocal()
    deep(c.getSnapshot('m-pending'), { activeLocal: 0, pendingLocal: 0, waitingLocal: 0, activeSharing: 0 }, 'limit 2 pending local: clean after release')
  }

  // Both slots occupied by external: local waits; 3rd external rejected;
  // local takes released slot; later external runs alongside local.
  {
    const c = createProviderConcurrencyCoordinator()
    const s1 = await c.tryAcquireSharing('m5', { limit: 2 })
    const s2 = await c.tryAcquireSharing('m5', { limit: 2 })
    eq(s1.ok && s2.ok, true, 'limit 2: two external active')
    const localP = c.acquireLocal('m5', { limit: 2 })
    await waitUntil(() => c.getLocalWaitingCount('m5') === 1, 'local queued at limit 2')
    const s3 = await c.tryAcquireSharing('m5', { limit: 2 })
    deep(s3, { ok: false, reason: 'local_busy' }, 'limit 2: 3rd external rejected while local waits')
    eq(c.getSharingInFlightCount('m5'), 2, 'in-flight externals not interrupted')
    if (!s1.ok || !s2.ok) return
    s1.release()
    eq(c.getLocalActiveCount('m5'), 1, 'local gets first released slot synchronously')
    const localRelease = await localP
    eq(c.getSharingInFlightCount('m5'), 1, 'remaining external still active')
    const s4 = await c.tryAcquireSharing('m5', { limit: 2 })
    deep(s4, { ok: false, reason: 'local_busy' }, 'limit 2: no room while local + external active')
    s2.release()
    const s5 = await c.tryAcquireSharing('m5', { limit: 2 })
    eq(s5.ok, true, 'limit 2: external runs alongside local after second release')
    if (s5.ok) s5.release()
    localRelease()
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 3. Subscription isolation
// ─────────────────────────────────────────────────────────────────────────────
async function testSubscriptionIsolation() {
  section('3. Subscription isolation')
  const c = createProviderConcurrencyCoordinator({ getLimit: (id) => (id === 'iso-a' ? 1 : Infinity) })
  const relA = await c.acquireLocal('iso-a')
  const waitingA = c.acquireLocal('iso-a')
  await waitUntil(() => c.getLocalWaitingCount('iso-a') === 1, 'provider A has waiting local')
  const shA = await c.tryAcquireSharing('iso-a')
  deep(shA, { ok: false, reason: 'local_busy' }, 'provider A saturated')

  const relB = await c.acquireLocal('iso-b')
  const shB = await c.tryAcquireSharing('iso-b')
  eq(shB.ok, true, 'provider B local + sharing unaffected by provider A')
  const shB2 = await c.tryAcquireSharing('iso-b')
  eq(shB2.ok, true, 'provider B sharing unaffected when getLimit is Infinity')
  if (shB.ok) shB.release()
  if (shB2.ok) shB2.release()
  relB()
  relA()
  const relWaitA = await waitingA
  relWaitA()
}

// ─────────────────────────────────────────────────────────────────────────────
// 4. Abort / cancellation safety
// ─────────────────────────────────────────────────────────────────────────────
async function testAbortSafety() {
  section('4. Abort / cancellation safety')
  const c = createProviderConcurrencyCoordinator()
  const rel = await c.acquireLocal('ab', { limit: 1 })
  const ac = new AbortController()
  const waiting = c.acquireLocal('ab', { limit: 1, signal: ac.signal })
  eq(c.getLocalWaitingCount('ab'), 1, 'abort test: local waiter queued')
  ac.abort()
  let caught
  try { await waiting } catch (err) { caught = err }
  check('aborted waiter rejects with AbortError', expectAbortError(caught), String(caught))
  eq(c.getLocalWaitingCount('ab'), 0, 'aborted waiter removed from queue')
  eq(c.getLocalActiveCount('ab'), 1, 'existing local slot untouched')
  rel()
  const sh = await c.tryAcquireSharing('ab', { limit: 1 })
  eq(sh.ok, true, 'after abort + release sharing can acquire')
  if (sh.ok) {
    sh.release()
    sh.release()
  }

  // Pre-aborted signal with reserved intent cleans pendingLocal too.
  const ac2 = new AbortController()
  ac2.abort()
  const intent = c.reserveLocalIntent('ab2')
  eq(c.getSnapshot('ab2').pendingLocal, 1, 'intent reserves pendingLocal')
  intent.release()
  intent.release()
  eq(c.getSnapshot('ab2').pendingLocal, 0, 'intent release idempotent')
  const intent2 = c.reserveLocalIntent('ab2')
  let caught2
  try { await c.acquireLocal('ab2', { limit: 1, signal: ac2.signal, intent: intent2 }) } catch (err) { caught2 = err }
  check('pre-aborted acquireLocal rejects AbortError', expectAbortError(caught2), String(caught2))
  eq(c.getLocalInFlightCount('ab2'), 0, 'pre-aborted intent leaves no pendingLocal leak')
  intent2.release()
  deep(c.getSnapshot('ab2'), { activeLocal: 0, pendingLocal: 0, waitingLocal: 0, activeSharing: 0 }, 'ab2 clean after abort')
}

// ─────────────────────────────────────────────────────────────────────────────
// 5. End-to-end integration: startOAuthGateway + SharingManager share coordinator
// ─────────────────────────────────────────────────────────────────────────────
const PROVIDER_A = 'deepseek-oauth'
const PROVIDER_B = 'grok-oauth'

function createBlocker() {
  let resolve
  const promise = new Promise((r) => { resolve = r })
  return { promise, release: () => resolve() }
}

async function createIntegrationHarness(label, limits) {
  const tmp = mkdtempSync(join(tmpdir(), `fatiao-localprio-${label}-`))
  const coordinator = createProviderConcurrencyCoordinator({
    getLimit: (providerId) => (Object.prototype.hasOwnProperty.call(limits, providerId) ? limits[providerId] : Infinity),
  })
  const states = new Map()
  const stateFor = (id) => {
    let s = states.get(id)
    if (!s) {
      s = { active: 0, max: 0, calls: [] }
      states.set(id, s)
    }
    return s
  }
  const blockers = { local: new Map(), sharing: new Map() }
  const credBlockers = new Map()
  const allBlockers = []
  const enqueue = (map, id) => {
    const b = createBlocker()
    const arr = map.get(id) ?? []
    arr.push(b)
    map.set(id, arr)
    allBlockers.push(b)
    return b
  }
  const take = (map, id) => {
    const arr = map.get(id)
    if (!arr || arr.length === 0) return null
    return arr.shift()
  }
  const runTracked = async (kind, providerId, meta, makeResponse) => {
    const st = stateFor(providerId)
    st.active += 1
    if (st.active > st.max) st.max = st.active
    st.calls.push({ kind, meta })
    try {
      const b = take(blockers[kind], providerId)
      if (b) await b.promise
      return makeResponse()
    } finally {
      st.active -= 1
    }
  }

  const credMap = new Map()
  for (const id of [PROVIDER_A, PROVIDER_B]) {
    credMap.set(id, { type: 'oauth', access: `tok-${id}`, refresh: 'ref', expires: Date.now() + 3_600_000 })
  }
  const credentialStore = {
    async read(providerId) {
      const b = take(credBlockers, providerId)
      if (b) await b.promise
      return credMap.get(providerId)
    },
    async modify(providerId, fn) {
      const next = await fn(credMap.get(providerId))
      if (next !== undefined) credMap.set(providerId, next)
      return next
    },
    async list() { return [...credMap.entries()].map(([providerId, c]) => ({ providerId, type: c.type })) },
    async delete(providerId) { credMap.delete(providerId) },
  }

  const adapterIds = [PROVIDER_A, PROVIDER_B]
  for (const id of adapterIds) {
    registerOAuthAdapter({
      id,
      displayName: `Mock ${id}`,
      authKinds: ['pkce'],
      quotaSupport: 'active',
      defaultApi: 'openai-completions',
      async login() {},
      async forwardRequest(ctx, req) {
        return await runTracked('local', id, { path: req.path }, () =>
          new Response(JSON.stringify({ id: `local-${id}`, ok: true }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        )
      },
    })
  }

  const settings = {
    enabled: true,
    pausedProviders: {},
    maxConcurrencyPerProvider: 3,
    providerLimits: Object.fromEntries(adapterIds.map((id) => [id, { maxConcurrency: limits[id] ?? 3, maxRpm: 100 }])),
    excludedModels: {},
  }
  const frames = []
  let reqSeq = 0
  const modelFor = (id) => (id === PROVIDER_A ? 'localprio-model-a' : 'localprio-model-b')
  const mgr = new SharingManager({
    dataRoot: tmp,
    credentialStore,
    origin: 'https://fatiaoai.example',
    getAccessToken: async () => ({ accessToken: 'tok', origin: 'https://fatiaoai.example' }),
    listProviders: async () => [
      { providerId: PROVIDER_A, displayName: 'A', signedIn: true, defaultApi: 'openai-completions' },
      { providerId: PROVIDER_B, displayName: 'B', signedIn: true, defaultApi: 'openai-completions' },
    ],
    listAdapterModels: async (id) => [{ id: modelFor(id), api: 'openai-completions' }],
    getCredential: async () => ({ type: 'oauth', access: 'tok' }),
    getLocalInFlightCount: (id) => coordinator.getLocalInFlightCount(id),
    concurrencyCoordinator: coordinator,
    callAdapter: async (providerId, args) => {
      return await runTracked('sharing', providerId, { path: args.path }, () =>
        new Response(JSON.stringify({
          id: `chatcmpl-${providerId}`,
          object: 'chat.completion',
          created: 1,
          model: modelFor(providerId),
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }), { status: 200, headers: { 'content-type': 'application/json' } }),
      )
    },
    fetchFn: async (url) => {
      const u = String(url)
      if (u.includes('/v2/provider/desktop/status')) {
        return new Response(JSON.stringify({ sharableModels: [modelFor(PROVIDER_A), modelFor(PROVIDER_B)] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response('{}', { status: 404, headers: { 'content-type': 'application/json' } })
    },
    getSettings: () => settings,
    setSettings: (partial) => Object.assign(settings, partial),
    nowFn: () => Date.now(),
  })
  mgr.ws = { readyState: 1, send: (raw) => frames.push(JSON.parse(raw)) }
  await mgr.fetchServerStatus(true)

  const gateway = await startOAuthGateway({
    dataRoot: tmp,
    credentialStore,
    concurrencyCoordinator: coordinator,
  })

  return {
    tmp,
    coordinator,
    mgr,
    gateway,
    frames,
    stateFor,
    blockNextLocal(providerId) { return enqueue(blockers.local, providerId) },
    blockNextSharing(providerId) { return enqueue(blockers.sharing, providerId) },
    holdNextRead(providerId) { return enqueue(credBlockers, providerId) },
    async localFetch(providerId) {
      const res = await fetch(`${gateway.baseUrl}/${providerId}/v1/chat/completions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${gateway.bearer}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: modelFor(providerId), messages: [] }),
      })
      const text = await res.text()
      return { status: res.status, text }
    },
    sharingCall(providerId, modelId, requestId) {
      const id = requestId ?? `req-${++reqSeq}`
      return mgr.handlePlatformRequest({
        request_id: id,
        vendor: 'openai',
        model_id: modelId,
        body: { model: modelId, messages: [], stream: false },
      })
    },
    frame(requestId, type) {
      return frames.find((f) => f.request_id === requestId && f.type === type)
    },
    async cleanup() {
      for (const b of allBlockers) b.release()
      await mgr.dispose().catch(() => {})
      await gateway.close().catch(() => {})
      clearOAuthAdapters()
      rmSync(tmp, { recursive: true, force: true })
    },
  }
}

async function testIntegration() {
  section('5. End-to-end integration (gateway + SharingManager)')
  clearOAuthAdapters()
  try {
    // limit = 1: local first -> sharing rejected local_busy; sharing succeeds after local.
    {
      const h = await createIntegrationHarness('local-first', { [PROVIDER_A]: 1, [PROVIDER_B]: 1 })
      try {
        const localGate = h.blockNextLocal(PROVIDER_A)
        const localP = h.localFetch(PROVIDER_A)
        await waitUntil(() => h.stateFor(PROVIDER_A).active === 1, 'local active before sharing')
        await h.sharingCall(PROVIDER_A, 'localprio-model-a', 'share-local-first')
        const errFrame = h.frame('share-local-first', 'provider.error')
        eq(errFrame?.code, 'busy', 'local first: sharing gets busy')
        eq(errFrame?.detail?.error_class, 'local_busy', 'local first: error_class local_busy')
        eq(errFrame?.detail?.retryable, true, 'local first: retryable true')
        localGate.release()
        const localRes = await localP
        eq(localRes.status, 200, 'local first: local request succeeds')
        eq(h.stateFor(PROVIDER_A).max, 1, 'local first: max concurrency 1')
        await h.sharingCall(PROVIDER_A, 'localprio-model-a', 'share-after-local')
        check('local first: sharing succeeds after local completes', Boolean(h.frame('share-after-local', 'provider.response')))
        eq(h.stateFor(PROVIDER_A).max, 1, 'local first: no overlap after handoff')
      } finally {
        await h.cleanup()
      }
    }

    // limit = 1: sharing first -> local waits, competing sharing rejected, local takes slot.
    {
      const h = await createIntegrationHarness('sharing-first', { [PROVIDER_A]: 1, [PROVIDER_B]: 1 })
      try {
        const sharingGate = h.blockNextSharing(PROVIDER_A)
        const sharingP = h.sharingCall(PROVIDER_A, 'localprio-model-a', 'share-first-1')
        await waitUntil(() => h.stateFor(PROVIDER_A).active === 1, 'sharing active first')
        const localP = h.localFetch(PROVIDER_A)
        await waitUntil(() => h.coordinator.getSnapshot(PROVIDER_A).waitingLocal === 1, 'local waiting behind sharing')
        eq(h.stateFor(PROVIDER_A).calls.filter((c) => c.kind === 'local').length, 0, 'local not forwarded while waiting')

        await h.sharingCall(PROVIDER_A, 'localprio-model-a', 'share-first-2')
        const competing = h.frame('share-first-2', 'provider.error')
        eq(competing?.code, 'busy', 'competing sharing gets busy')
        eq(competing?.detail?.error_class, 'local_busy', 'competing sharing gets local_busy')
        eq(competing?.detail?.retryable, true, 'competing sharing retryable')

        sharingGate.release()
        const [sharingRes, localRes] = await Promise.all([sharingP, localP])
        check('sharing first: first sharing completes', Boolean(h.frame('share-first-1', 'provider.response')))
        eq(localRes.status, 200, 'sharing first: waiting local succeeds')
        const kinds = h.stateFor(PROVIDER_A).calls.map((c) => c.kind)
        deep(kinds.slice(0, 2), ['sharing', 'local'], 'local acquires slot only after sharing completes')
        eq(h.stateFor(PROVIDER_A).max, 1, 'sharing first: max concurrency 1')
        await h.sharingCall(PROVIDER_A, 'localprio-model-a', 'share-first-3')
        check('sharing first: subsequent sharing succeeds', Boolean(h.frame('share-first-3', 'provider.response')))
        eq(h.stateFor(PROVIDER_A).max, 1, 'sharing first: never exceeded limit 1')
        void sharingRes
      } finally {
        await h.cleanup()
      }
    }

    // limit = 1: local reserves pending intent while reading credential/body; sharing loses.
    {
      const h = await createIntegrationHarness('pending-local', { [PROVIDER_A]: 1, [PROVIDER_B]: 1 })
      try {
        const readGate = h.holdNextRead(PROVIDER_A)
        const localP = h.localFetch(PROVIDER_A)
        await waitUntil(() => h.coordinator.getSnapshot(PROVIDER_A).pendingLocal === 1, 'local pending intent reserved')
        eq(h.coordinator.getLocalInFlightCount(PROVIDER_A), 1, 'gateway getLocalInFlightCount includes pending local')
        await h.sharingCall(PROVIDER_A, 'localprio-model-a', 'share-during-pending')
        const errFrame = h.frame('share-during-pending', 'provider.error')
        eq(errFrame?.code, 'busy', 'pending local: sharing gets busy')
        eq(errFrame?.detail?.error_class, 'local_busy', 'pending local: sharing gets local_busy')
        readGate.release()
        const localRes = await localP
        eq(localRes.status, 200, 'pending local: local succeeds')
        eq(h.stateFor(PROVIDER_A).max, 1, 'pending local: max 1')
      } finally {
        await h.cleanup()
      }
    }

    // limit = 2: local + sharing execute concurrently; 3rd sharing gets busy.
    {
      const h = await createIntegrationHarness('limit-two', { [PROVIDER_A]: 2, [PROVIDER_B]: 1 })
      try {
        const localGate = h.blockNextLocal(PROVIDER_A)
        const sharingGate = h.blockNextSharing(PROVIDER_A)
        const localP = h.localFetch(PROVIDER_A)
        await waitUntil(() => h.stateFor(PROVIDER_A).active === 1, 'limit 2 local active')
        const sharingP = h.sharingCall(PROVIDER_A, 'localprio-model-a', 'share-limit2-1')
        await waitUntil(() => h.stateFor(PROVIDER_A).active === 2, 'limit 2 local + sharing active')
        eq(h.stateFor(PROVIDER_A).max, 2, 'limit 2: both slots used concurrently')
        await h.sharingCall(PROVIDER_A, 'localprio-model-a', 'share-limit2-2')
        const errFrame = h.frame('share-limit2-2', 'provider.error')
        eq(errFrame?.code, 'busy', 'limit 2: 3rd sharing gets busy')
        eq(errFrame?.detail?.retryable, true, 'limit 2: 3rd sharing retryable')
        eq(errFrame?.detail?.error_class, 'local_busy', 'limit 2: 3rd sharing sees local_busy')
        localGate.release()
        sharingGate.release()
        const [localRes] = await Promise.all([localP, sharingP])
        eq(localRes.status, 200, 'limit 2: local completes')
        check('limit 2: sharing completes', Boolean(h.frame('share-limit2-1', 'provider.response')))
        eq(h.stateFor(PROVIDER_A).max, 2, 'limit 2: max concurrency exactly 2')
      } finally {
        await h.cleanup()
      }
    }

    // Different provider B runs unblocked while provider A is at limit 1.
    {
      const h = await createIntegrationHarness('provider-b', { [PROVIDER_A]: 1, [PROVIDER_B]: 1 })
      try {
        const localGateA = h.blockNextLocal(PROVIDER_A)
        const localA = h.localFetch(PROVIDER_A)
        await waitUntil(() => h.stateFor(PROVIDER_A).active === 1, 'provider A saturated')
        const localB = await h.localFetch(PROVIDER_B)
        eq(localB.status, 200, 'provider B local succeeds while A saturated')
        await h.sharingCall(PROVIDER_B, 'localprio-model-b', 'share-b')
        check('provider B sharing succeeds while A saturated', Boolean(h.frame('share-b', 'provider.response')))
        eq(h.stateFor(PROVIDER_A).active, 1, 'provider A still active independently')
        localGateA.release()
        const localResA = await localA
        eq(localResA.status, 200, 'provider A local eventually completes')
      } finally {
        await h.cleanup()
      }
    }
  } finally {
    clearOAuthAdapters()
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 6. ACP path tests with a minimal fake `agy`
// ─────────────────────────────────────────────────────────────────────────────
const FAKE_AGY_SCRIPT = String.raw`
import { createInterface } from 'node:readline';
import { existsSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

function send(obj) { process.stdout.write(JSON.stringify(obj) + '\n'); }
function respond(id, result) { send({ jsonrpc: '2.0', id, result }); }
function rpcError(id, code, message) { send({ jsonrpc: '2.0', id, error: { code, message } }); }
function update(sessionId, content) {
  send({
    jsonrpc: '2.0',
    method: 'session/update',
    params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: content } } }
  });
}

let currentSessionId = '';
let seq = 0;
let cancelled = false;

async function handle(msg) {
  const id = msg.id;
  const method = msg.method;
  const params = msg.params || {};
  if (method === 'initialize') {
    rpcError(id, -32601, 'Method not found: initialize');
    return;
  }
  if (method === 'session/new') {
    seq += 1;
    currentSessionId = 'fake-sess-' + seq;
    respond(id, { sessionId: currentSessionId });
    return;
  }
  if (method === 'session/close') {
    currentSessionId = '';
    respond(id, {});
    return;
  }
  if (method === 'session/set_model' || method === 'session/set_config_option') {
    respond(id, {});
    return;
  }
  if (method === 'session/cancel') {
    cancelled = true;
    return;
  }
  if (method === 'session/prompt') {
    const promptText = Array.isArray(params.prompt)
      ? params.prompt.map((p) => (p && typeof p.text === 'string' ? p.text : '')).join('\n')
      : '';
    const sid = params.sessionId || currentSessionId;
    const gateMatch = promptText.match(/GATE_FILE:([^\s"']+)/);
    if (gateMatch) {
      while (!cancelled && !existsSync(gateMatch[1])) await sleep(10);
    } else {
      await sleep(30);
    }
    if (cancelled) {
      cancelled = false;
      respond(id, { stopReason: 'cancelled' });
      return;
    }
    update(sid, 'REPLY_OK');
    respond(id, { stopReason: 'end_turn', _meta: { usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 } } });
    return;
  }
  if (id !== undefined && id !== null && method) {
    rpcError(id, -32601, 'Method not found: ' + method);
  }
}

const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const trimmed = String(line || '').trim();
  if (!trimmed) return;
  try { void handle(JSON.parse(trimmed)); } catch {}
});
rl.on('close', () => process.exit(0));
setInterval(() => {}, 1000);
`

async function makeAcpPool(label, opts = {}) {
  const dir = await mkdtemp(join(tmpdir(), `fatiao-localprio-acp-${label}-`))
  const dataRoot = join(dir, 'data')
  const fakeAgy = join(dir, 'fake-agy.mjs')
  await writeFile(fakeAgy, FAKE_AGY_SCRIPT, 'utf8')
  const pool = createAcpSessionPool({
    dataRoot,
    resolveBinary: async () => process.execPath,
    argsOverride: [fakeAgy],
    enableIdleProcessReuse: false,
    resumeTtlMs: 0,
    idleTtlMs: 60_000,
    ...opts,
  })
  return {
    dir,
    dataRoot,
    pool,
    async cleanup() {
      await pool.disposeAll().catch(() => {})
      await rm(dir, { recursive: true, force: true }).catch(() => {})
    },
  }
}

async function acpCall(pool, dataRoot, { sessionId, headers = {}, content, timeoutMs = 15_000, cacheKey }) {
  const body = {
    model: 'antigravity-test',
    messages: [{ role: 'user', content }],
    stream: true,
    ...(cacheKey ? { prompt_cache_key: cacheKey } : {}),
  }
  const req = {
    method: 'POST',
    path: '/chat/completions',
    headers: { ...(sessionId ? { 'x-fatiao-session-id': sessionId } : {}), ...headers },
    body: new TextEncoder().encode(JSON.stringify(body)),
  }
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(new Error('selfcheck call timeout')), timeoutMs)
  timer.unref?.()
  try {
    const res = await pool.handleChatCompletions({ dataRoot, signal: ac.signal }, req)
    const text = await res.text()
    return { status: res.status, text }
  } finally {
    clearTimeout(timer)
  }
}

async function testAcp() {
  section('6. ACP path tests (fake agy)')

  // maxProcesses=1: sharing active -> local waits without interrupting;
  // 2nd sharing gets 503; local wins slot on completion over 3rd sharing.
  {
    const env = await makeAcpPool('wait', { maxProcesses: 1, maxSharingProcesses: 1 })
    try {
      const gatePath = join(env.dir, 'share.gate')
      const shareP = acpCall(env.pool, env.dataRoot, {
        headers: { 'x-fatiao-sharing': '1' },
        content: `SHARING_GATE GATE_FILE:${gatePath}`,
      })
      await waitUntil(() => env.pool.stats().busySessions === 1, 'ACP sharing turn active')
      let localSettled = false
      const localP = acpCall(env.pool, env.dataRoot, { sessionId: 'local-wait', content: 'LOCAL_WAIT_TURN' })
      localP.then(() => { localSettled = true }, () => { localSettled = true })
      await sleep(100)
      eq(localSettled, false, 'ACP local waits while sharing turn active')
      eq(env.pool.stats().activeSessions, 1, 'ACP sharing not evicted/interrupted')

      const second = await acpCall(env.pool, env.dataRoot, {
        headers: { 'x-fatiao-sharing': '1' },
        content: 'SHARING_TWO',
      })
      eq(second.status, 503, 'ACP 2nd sharing gets 503')
      check('ACP 2nd sharing body E_ACP_POOL_EXHAUSTED', second.text.includes('E_ACP_POOL_EXHAUSTED'), second.text)

      writeFileSync(gatePath, 'go')
      const thirdP = acpCall(env.pool, env.dataRoot, {
        headers: { 'x-fatiao-sharing': '1' },
        content: 'SHARING_THREE',
      })
      const [shareRes, localRes, thirdRes] = await Promise.all([shareP, localP, thirdP])
      eq(shareRes.status, 200, 'ACP first sharing completes')
      check('ACP first sharing answered', shareRes.text.includes('REPLY_OK'), shareRes.text)
      eq(localRes.status, 200, 'ACP waiting local succeeds after sharing completion')
      check('ACP local answered', localRes.text.includes('REPLY_OK'), localRes.text)
      eq(thirdRes.status, 503, 'ACP 3rd sharing loses to waiting local')
      check('ACP 3rd sharing body E_ACP_POOL_EXHAUSTED', thirdRes.text.includes('E_ACP_POOL_EXHAUSTED'), thirdRes.text)
      check('ACP pool never exceeded maxProcesses 1', env.pool.stats().activeSessions <= 1, JSON.stringify(env.pool.stats()))
    } finally {
      await env.cleanup()
    }
  }

  // maxProcesses=1 pooled sharing session: while S1 runs, local L1 waits; on
  // S1 completion a competing sharing S2 with the SAME prompt_cache_key gets
  // 503 E_ACP_POOL_EXHAUSTED instead of reusing the idle pooled session, and
  // L1 acquires the slot and succeeds.
  {
    const env = await makeAcpPool('pooled', { maxProcesses: 1, maxSharingProcesses: 1 })
    try {
      const shareGate = join(env.dir, 'pooled-share.gate')
      const localGate = join(env.dir, 'pooled-local.gate')
      const pooledContent = `POOLED_SHARING GATE_FILE:${shareGate}`
      const shareP = acpCall(env.pool, env.dataRoot, {
        headers: { 'x-fatiao-sharing': '1' },
        cacheKey: 'shared-pool-key',
        content: pooledContent,
      })
      await waitUntil(() => env.pool.stats().busySessions === 1, 'ACP pooled sharing active')
      let localSettled = false
      const localP = acpCall(env.pool, env.dataRoot, {
        sessionId: 'pool-local',
        content: `POOLED_LOCAL GATE_FILE:${localGate}`,
      })
      localP.then(() => { localSettled = true }, () => { localSettled = true })
      await sleep(100)
      eq(localSettled, false, 'ACP pooled: local L1 waits while pooling sharing S1 active')
      eq(env.pool.stats().activeSessions, 1, 'ACP pooled: S1 not evicted/interrupted')

      writeFileSync(shareGate, 'go')
      const competingP = acpCall(env.pool, env.dataRoot, {
        headers: { 'x-fatiao-sharing': '1' },
        cacheKey: 'shared-pool-key',
        content: pooledContent,
      })
      const [shareRes, competingRes] = await Promise.all([shareP, competingP])
      eq(shareRes.status, 200, 'ACP pooled: S1 completes')
      check('ACP pooled: S1 answered', shareRes.text.includes('REPLY_OK'), shareRes.text)
      eq(competingRes.status, 503, 'ACP pooled: competing S2 same prompt_cache_key gets 503')
      check('ACP pooled: S2 body E_ACP_POOL_EXHAUSTED', competingRes.text.includes('E_ACP_POOL_EXHAUSTED'), competingRes.text)

      await waitUntil(() => env.pool.stats().busySessions === 1, 'ACP pooled: local L1 acquires slot after S1')
      eq(localSettled, false, 'ACP pooled: L1 still running behind local gate')
      writeFileSync(localGate, 'go')
      const localRes = await localP
      eq(localRes.status, 200, 'ACP pooled: local L1 succeeds on acquired slot')
      check('ACP pooled: L1 answered', localRes.text.includes('REPLY_OK'), localRes.text)
      check('ACP pooled: pool never exceeded maxProcesses 1', env.pool.stats().activeSessions <= 1, JSON.stringify(env.pool.stats()))
    } finally {
      await env.cleanup()
    }
  }

  // maxProcesses=2, maxSharingProcesses=1: local and sharing run in parallel.
  {
    const env = await makeAcpPool('parallel', { maxProcesses: 2, maxSharingProcesses: 1 })
    try {
      const gatePath = join(env.dir, 'share-par.gate')
      const shareP = acpCall(env.pool, env.dataRoot, {
        headers: { 'x-fatiao-sharing': '1' },
        content: `SHARING_PAR GATE_FILE:${gatePath}`,
      })
      await waitUntil(() => env.pool.stats().busySessions === 1, 'ACP sharing busy for parallel test')
      const localRes = await acpCall(env.pool, env.dataRoot, { sessionId: 'local-par', content: 'LOCAL_PAR' })
      eq(localRes.status, 200, 'ACP local runs in parallel while sharing active')
      check('ACP local parallel answered', localRes.text.includes('REPLY_OK'), localRes.text)
      let shareSettled = false
      shareP.then(() => { shareSettled = true }, () => { shareSettled = true })
      await sleep(20)
      eq(shareSettled, false, 'ACP sharing still running when local finished')
      eq(env.pool.stats().activeSessions, 2, 'ACP local + sharing occupy two processes')
      writeFileSync(gatePath, 'go')
      const shareRes = await shareP
      eq(shareRes.status, 200, 'ACP parallel sharing completes')
      check('ACP parallel sharing answered', shareRes.text.includes('REPLY_OK'), shareRes.text)
    } finally {
      await env.cleanup()
    }
  }

  // Simultaneous cold start contending for last slot: local wins, sharing 503.
  {
    const env = await makeAcpPool('cold', { maxProcesses: 1, maxSharingProcesses: 1 })
    try {
      const shareP = acpCall(env.pool, env.dataRoot, {
        headers: { 'x-fatiao-sharing': '1' },
        content: 'COLD_SHARING',
      })
      const localP = acpCall(env.pool, env.dataRoot, { sessionId: 'cold-local', content: 'COLD_LOCAL' })
      const [shareRes, localRes] = await Promise.all([shareP, localP])
      eq(localRes.status, 200, 'ACP simultaneous cold start: local wins')
      check('ACP simultaneous cold start: local answered', localRes.text.includes('REPLY_OK'), localRes.text)
      eq(shareRes.status, 503, 'ACP simultaneous cold start: sharing gets 503')
      check('ACP simultaneous cold start: sharing E_ACP_POOL_EXHAUSTED', shareRes.text.includes('E_ACP_POOL_EXHAUSTED'), shareRes.text)
    } finally {
      await env.cleanup()
    }
  }

  // relayProtocol maps 503 E_ACP_POOL_EXHAUSTED to retryable busy, leaves others upstream_error.
  {
    let caught
    try {
      await executeRelayDispatch({
        vendor: 'openai',
        nativeApi: 'openai-completions',
        catalogModelId: 'm',
        upstreamModelId: 'm',
        requestBody: { model: 'm', messages: [{ role: 'user', content: 'hi' }], stream: false },
        signal: new AbortController().signal,
        getCredential: async () => ({ access: 'tok' }),
        callAdapter: async () => new Response(JSON.stringify({ error: { message: 'E_ACP_POOL_EXHAUSTED' } }), {
          status: 503,
          headers: { 'content-type': 'application/json' },
        }),
      })
    } catch (err) {
      caught = err
    }
    check('relay 503 E_ACP_POOL_EXHAUSTED throws RelayDispatchError', caught instanceof RelayDispatchError, String(caught))
    eq(caught?.code, 'busy', 'relay ACP 503 maps to busy')
    eq(caught?.errorClass, 'acp_pool_busy', 'relay ACP 503 error class')
    eq(caught?.retryable, true, 'relay ACP 503 retryable')
    eq(caught?.upstreamStatus, 503, 'relay ACP 503 upstream status')

    let caughtPlain
    try {
      await executeRelayDispatch({
        vendor: 'openai',
        nativeApi: 'openai-completions',
        catalogModelId: 'm',
        upstreamModelId: 'm',
        requestBody: { model: 'm', messages: [{ role: 'user', content: 'hi' }], stream: false },
        signal: new AbortController().signal,
        getCredential: async () => ({ access: 'tok' }),
        callAdapter: async () => new Response('{}', { status: 503, headers: { 'content-type': 'application/json' } }),
      })
    } catch (err) {
      caughtPlain = err
    }
    eq(caughtPlain?.code, 'upstream_error', 'plain 503 remains upstream_error')
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 7. No-toggle regression check
// ─────────────────────────────────────────────────────────────────────────────
function testNoToggleRegression() {
  section('7. No-toggle regression check')
  const files = [
    new URL('../../settings/store.ts', import.meta.url),
    new URL('../../../renderer/src/layout/FatiaoSharingModal.tsx', import.meta.url),
    new URL('../../../renderer/src/layout/OAuthProvidersSection.tsx', import.meta.url),
    new URL('../../../renderer/src/i18n/i18n.ts', import.meta.url),
  ]
  for (const url of files) {
    let src = ''
    try { src = readFileSync(url, 'utf8') } catch (err) {
      check(`source readable: ${url.pathname}`, false, String(err))
      continue
    }
    check(`no localFirst/local_first toggle in ${url.pathname.split('/').slice(-2).join('/')}`, !/(localFirst|local_first|LOCAL_FIRST)/.test(src))
  }
}

async function main() {
  await testCoordinatorLimitOne()
  await testCoordinatorLimitMulti()
  await testSubscriptionIsolation()
  await testAbortSafety()
  await testIntegration()
  await testAcp()
  testNoToggleRegression()
}

try {
  await main()
} catch (err) {
  failures += 1
  assertions += 1
  console.error('SELFCHECK CRASH:', err)
}
console.log(`\n${assertions - failures} passed, ${failures} failed (${assertions} assertions)`)
process.exit(failures === 0 ? 0 : 1)
