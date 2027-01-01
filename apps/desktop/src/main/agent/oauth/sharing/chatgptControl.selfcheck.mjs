/**
 * Selfcheck for ChatGPT sharing controls wiring (real SharingManager,
 * local fake transport + real credential-store preference module).
 *
 * run: node --import tsx apps/desktop/src/main/agent/oauth/sharing/chatgptControl.selfcheck.mjs
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { SharingManager } from './sharingManager.ts'
import { DEFAULT_PROVIDER_MAX_CONCURRENCY, SHARING_NODE_CREDENTIAL_KEY, CHATGPT_PROBE_COOLDOWN_MS } from './types.ts'
import { readChatgptPreferences, setChatgptPreference } from '../providers/chatgptControls.ts'

let n = 0
const eq = (a, b, m) => { assert.strictEqual(a, b, m); n++ }
const ok = (v, m) => { assert.ok(v, m); n++ }
const deep = (a, b, m) => { assert.deepStrictEqual(a, b, m); n++ }
async function waitFor(fn, timeout = 2000) {
  const t0 = Date.now()
  while (Date.now() - t0 < timeout) { if (fn()) return; await new Promise((r) => setTimeout(r, 10)) }
  throw new Error('waitFor timeout')
}
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const ORIGIN = 'http://local.test'
const NOW = Date.parse('2026-03-01T00:00:00.000Z')
let reqSeq = 0
const nextReqId = () => randomUUID()

class FakeWs {
  static instances = []
  constructor(url) {
    this.url = url
    this.readyState = 0
    this.sent = []
    this.listeners = new Map()
    this.closed = false
    FakeWs.instances.push(this)
  }
  addEventListener(type, fn) {
    const list = this.listeners.get(type) ?? []
    list.push(fn)
    this.listeners.set(type, list)
  }
  emit(type, ev) {
    for (const fn of this.listeners.get(type) ?? []) fn(ev)
  }
  send(raw) { this.sent.push(JSON.parse(raw)) }
  close() { this.closed = true; this.readyState = 3 }
  open() { this.readyState = 1; this.emit('open', {}) }
  serverClose() { this.readyState = 3; this.emit('close', { code: 1006 }) }
  serverMessage(obj) { this.emit('message', { data: JSON.stringify(obj) }) }
}

function makeCred(account = 'a') {
  return {
    type: 'oauth',
    access: `access-${account}`,
    refresh: `refresh-${account}`,
    expires: NOW + 3_600_000,
    email: `${account}@example.com`,
    accountLabel: `${account}@example.com`,
    extra: { accountId: `acct-${account}`, keep: 'yes' },
  }
}

function makeFixture(opts = {}) {
  FakeWs.instances = []
  const dir = mkdtempSync(join(tmpdir(), 'fatiao-chatgpt-control-'))
  const creds = new Map()
  creds.set(SHARING_NODE_CREDENTIAL_KEY, { type: 'api_key', key: 'node-secret' })
  creds.set('chatgpt-api', opts.chatgptCred ?? makeCred('a'))
  const storeStats = { reads: 0, modifies: 0, writes: 0 }
  let chain = Promise.resolve()
  let inModify = 0
  const guard = () => { if (inModify > 0) throw new Error('nested store call inside modify') }
  const store = {
    async read(id) { guard(); storeStats.reads++; return creds.get(id) },
    async list() { guard(); return [...creds.entries()].map(([providerId, c]) => ({ providerId, type: c.type })) },
    modify(id, fn) {
      guard(); storeStats.modifies++
      const run = chain.catch(() => {}).then(async () => {
        inModify++
        try {
          const current = creds.get(id)
          const next = await fn(current)
          if (next === undefined) {
            if (creds.has(id)) { creds.delete(id); storeStats.writes++ }
          } else {
            creds.set(id, next); storeStats.writes++
          }
          return next
        } finally { inModify-- }
      })
      chain = run.catch(() => {})
      return run
    },
    async delete(id) { guard(); if (creds.delete(id)) storeStats.writes++ },
  }

  let nowMs = opts.nowMs ?? NOW
  let settings = {
    enabled: opts.enabled ?? true,
    deviceId: 'device-controls',
    pausedProviders: {},
    maxConcurrencyPerProvider: DEFAULT_PROVIDER_MAX_CONCURRENCY,
    providerLimits: {},
    ...(opts.chatgptDowngrade ? { chatgptDowngrade: { ...opts.chatgptDowngrade } } : {}),
  }
  let signedIn = opts.signedIn ?? true
  const providers = opts.providers ?? [
    { providerId: 'deepseek-oauth', displayName: 'DeepSeek', signedIn: true, defaultApi: 'anthropic-messages' },
    { providerId: 'chatgpt-api', displayName: 'ChatGPT', signedIn: true, defaultApi: 'openai-responses' },
  ]
  const models = {
    'deepseek-oauth': [{ id: 'deepseek-v4', api: 'anthropic-messages' }],
    'chatgpt-api': [{ id: 'gpt-5.6', api: 'openai-responses' }],
  }
  const quotaMap = new Map()
  const syncBodies = []
  const events = []
  const setAttempts = []
  let probeCalls = 0
  let probeResult = { downgraded: false, requestedModel: 'gpt-5.6', actualModel: 'gpt-5.6' }
  let probeError = null
  let probeGate = null
  let setGate = null
  let setError = null
  const resolvers = { probe: null, set: null }

  const readPrefs = async () => await readChatgptPreferences(store)
  const setPrefs = async (binding, enabled) => {
    setAttempts.push({ binding, enabled })
    if (setError) throw setError
    if (setGate) await setGate
    return await setChatgptPreference(store, binding, 'autoReset', enabled)
  }

  const mgr = new SharingManager({
    dataRoot: dir,
    clientVersion: '1.0.0-controls',
    clientPlatform: 'test-linux-x64',
    credentialStore: store,
    origin: ORIGIN,
    getAccessToken: async () => ({ accessToken: 'fatiao-access', origin: ORIGIN }),
    WebSocketCtor: FakeWs,
    backoffMs: [60_000],
    listProviders: async () => providers.map((p) => (p.providerId === 'chatgpt-api' ? { ...p, signedIn: p.signedIn === true && signedIn } : p)),
    listAdapterModels: async (id) => models[id] ?? [],
    getCredential: async (id) => creds.get(id),
    callAdapter: async () => new Response('{}', { status: 404 }),
    fetchFn: async (url, init) => {
      const u = String(url)
      const json = (obj) => new Response(JSON.stringify(obj), { status: 200, headers: { 'content-type': 'application/json' } })
      if (u.includes('/v2/provider/desktop/status')) {
        return json({
          sharableModels: ['gpt-5.6', 'deepseek-v4'], shareBps: 8000,
          earnings: { availableUsd: '0', minPayoutUsd: '1', settledUsd: '0', committedUsd: '0', basePayoutsEnabled: false, bscPayoutsEnabled: false },
          payouts: [], transfers: [], giftCards: [],
        })
      }
      if (u.includes('/v2/provider/desktop/sync')) {
        const parsed = JSON.parse(init?.body ?? '{}')
        syncBodies.push(parsed)
        return json({ nodePublicId: 'fpn_desktop_device-controls', secret: 'node-secret', nodeId: 'node-controls' })
      }
      return new Response('{}', { status: 404, headers: { 'content-type': 'application/json' } })
    },
    getSettings: () => settings,
    setSettings: (partial) => {
      const next = {
        ...settings,
        ...partial,
        pausedProviders: { ...(settings.pausedProviders ?? {}), ...(partial.pausedProviders ?? {}) },
      }
      if (Object.prototype.hasOwnProperty.call(partial, 'providerAutoPause')) next.providerAutoPause = { ...(partial.providerAutoPause ?? {}) }
      settings = next
      return settings
    },
    emitEvent: (payload) => events.push(payload),
    readChatgptPreferences: readPrefs,
    setChatgptAutoReset: setPrefs,
    getQuotaSnapshot: (providerId) => quotaMap.get(providerId),
    nowFn: () => nowMs,
    ...(opts.quotaPushDebounceMs !== undefined ? { quotaPushDebounceMs: opts.quotaPushDebounceMs } : {}),
    ...(opts.quotaPushMinIntervalMs !== undefined ? { quotaPushMinIntervalMs: opts.quotaPushMinIntervalMs } : {}),
    ...(opts.quotaSyncIntervalMs !== undefined ? { quotaSyncIntervalMs: opts.quotaSyncIntervalMs } : {}),
    runChatgptProbe: async () => {
      probeCalls++
      if (probeError) throw probeError
      if (probeGate) await probeGate
      return { ...probeResult }
    },
  })

  return {
    dir, store, creds, storeStats, mgr, quotaMap, syncBodies, events, setAttempts,
    get settings() { return settings },
    setSettings: (partial) => { settings = { ...settings, ...partial, pausedProviders: { ...(settings.pausedProviders ?? {}), ...(partial.pausedProviders ?? {}) } } },
    get nowMs() { return nowMs },
    advance: (ms) => { nowMs += ms },
    get probeCalls() { return probeCalls },
    setProbeResult: (v) => { probeResult = { ...probeResult, ...v } },
    setProbeError: (e) => { probeError = e },
    get probeGate() { return probeGate },
    setProbeGate: (p) => { probeGate = p; resolvers.probe = null },
    get setGate() { return setGate },
    setSetGate: (p) => { setGate = p; resolvers.set = null },
    get setError() { return setError },
    setSetError: (e) => { setError = e },
    setSignedIn: (v) => { signedIn = v },
    resolvers,
  }
}

async function stopFixture(fx) {
  await fx.mgr.dispose().catch(() => {})
  rmSync(fx.dir, { recursive: true, force: true })
}

async function connectReady(fx, welcome = {}) {
  await fx.mgr.fetchServerStatus(true)
  await fx.mgr.sync({ enabled: true })
  await fx.mgr.connect()
  const ws = FakeWs.instances.at(-1)
  ok(ws, 'fake websocket constructed')
  ws.open()
  await waitFor(() => ws.sent.some((m) => m.type === 'provider.hello'))
  const beatBefore = ws.sent.filter((m) => m.type === 'provider.heartbeat').length
  ws.serverMessage({
    type: 'platform.welcome',
    heartbeat_interval_ms: 60000,
    ...(welcome.quotaSyncSupported !== false ? { quota_sync_supported: true } : {}),
    ...(welcome.chatgptControlsSupported !== false ? { chatgpt_controls_supported: true } : {}),
  })
  await waitFor(() => ws.sent.filter((m) => m.type === 'provider.heartbeat').length > beatBefore)
  return ws
}

async function control(fx, ws, payload) {
  const requestId = payload.request_id ?? nextReqId()
  const msg = { type: 'platform.chatgpt_control', request_id: requestId, ...payload }
  ws.serverMessage(msg)
  await waitFor(() => ws.sent.some((m) => m.type === 'provider.chatgpt_result' && m.request_id === requestId))
  return ws.sent.find((m) => m.type === 'provider.chatgpt_result' && m.request_id === requestId)
}

// ── 1) getStatus reads preferences offline, fresh quota count, actual downgrade record ──
{
  const fx = makeFixture({ enabled: false })
  try {
    fx.quotaMap.set('chatgpt-api', {
      providerId: 'chatgpt-api', status: 'ok', source: 'active',
      readAt: new Date(fx.nowMs).toISOString(), resetCreditsAvailable: 2,
      windows: [{ id: 'weekly', name: 'Weekly', used: 10, limit: 100 }],
    })
    const initial = await fx.mgr.getStatus()
    ok(initial.chatgptControls, 'getStatus exposes chatgptControls without platform connection')
    assert.match(initial.chatgptControls.binding, UUID_RE)
    eq(initial.chatgptControls.autoReset, false)
    eq(initial.chatgptControls.availableCount, 2, 'availableCount comes from fresh quota.resetCreditsAvailable')
    eq('downgraded' in initial.chatgptControls, false, 'untested account is not reported as healthy')

    fx.quotaMap.set('chatgpt-api', {
      providerId: 'chatgpt-api', status: 'ok', source: 'active',
      readAt: new Date(fx.nowMs - 10 * 60_000).toISOString(), stale: true, resetCreditsAvailable: 5,
      windows: [{ id: 'weekly', name: 'Weekly', used: 10, limit: 100 }],
    })
    const staleStatus = await fx.mgr.getStatus()
    eq(staleStatus.chatgptControls.availableCount, undefined, 'stale quota count is omitted')

    fx.quotaMap.set('chatgpt-api', {
      providerId: 'chatgpt-api', status: 'ok', source: 'active',
      readAt: new Date(fx.nowMs).toISOString(), resetCreditsAvailable: 1,
      windows: [{ id: 'weekly', name: 'Weekly', used: 10, limit: 100 }],
    })
    fx.setSettings({ chatgptDowngrade: {
      downgraded: true, source: 'probe',
      lastProbeAt: '2026-02-20T01:02:03.000Z',
      probeCooldownUntil: '2026-02-20T01:12:03.000Z',
    } })
    const observed = await fx.mgr.getStatus()
    eq(observed.chatgptControls.downgraded, true)
    eq(observed.chatgptControls.lastProbeAt, '2026-02-20T01:02:03.000Z')
    eq(observed.chatgptControls.probeCooldownUntil, '2026-02-20T01:12:03.000Z')
    eq(observed.chatgptControls.availableCount, 1)

    const oldBinding = observed.chatgptControls.binding
    await fx.store.modify('chatgpt-api', async (cur) => ({
      ...cur, access: 'access-b', refresh: 'refresh-b', extra: { ...cur.extra, accountId: 'acct-b' },
    }))
    const switched = await fx.mgr.getStatus()
    ok(switched.chatgptControls, 'new login binding is reported after account switch')
    assert.notEqual(switched.chatgptControls.binding, oldBinding)
    eq(switched.chatgptControls.autoReset, false)
    eq(fx.settings.chatgptDowngrade, undefined, 'account switch clears old downgrade detection')
    eq('downgraded' in switched.chatgptControls, false, 'switched account is not treated as tested/healthy')

    fx.setSettings({ chatgptDowngrade: { downgraded: true, lastProbeAt: '2026-02-21T00:00:00.000Z' } })
    await fx.store.delete('chatgpt-api')
    fx.setSignedIn(false)
    const loggedOut = await fx.mgr.getStatus()
    eq(loggedOut.chatgptControls, undefined, 'signed-out ChatGPT has no controls')
    eq(fx.settings.chatgptDowngrade, undefined, 'logout clears old downgrade detection')
  } finally {
    await stopFixture(fx)
  }
}

// ── 2) hello capability, welcome negotiation, strict sync inventory, old server suppression ──
{
  const fx = makeFixture({ enabled: true })
  try {
    await fx.mgr.fetchServerStatus(true)
    await fx.mgr.sync({ enabled: true })
    const preWelcome = fx.syncBodies.at(-1)
    const preGpt = preWelcome.inventory.providers.find((p) => p.providerId === 'chatgpt-api')
    ok(preGpt && !('chatgptControls' in preGpt), 'pre-negotiation strict sync HTTP omits chatgptControls')
    ok(!JSON.stringify(preWelcome.inventory).includes('chatgptControls'), 'no chatgptControls field before negotiation')

    const ws = await connectReady(fx, { chatgptControlsSupported: true })
    const hello = ws.sent.find((m) => m.type === 'provider.hello')
    deep(hello.capabilities, ['quota_sync', 'chatgpt_controls', 'payload_20m'], 'provider.hello advertises chatgpt_controls')

    await fx.mgr.sync({ enabled: true })
    const negotiatedBody = fx.syncBodies.at(-1)
    const gpt = negotiatedBody.inventory.providers.find((p) => p.providerId === 'chatgpt-api')
    const deepseek = negotiatedBody.inventory.providers.find((p) => p.providerId === 'deepseek-oauth')
    ok(gpt?.chatgptControls, 'negotiated strict sync HTTP carries chatgptControls for signed-in chatgpt-api')
    assert.match(gpt.chatgptControls.binding, UUID_RE)
    eq(gpt.chatgptControls.autoReset, false)
    eq('chatgptControls' in deepseek, false, 'only chatgpt-api carries chatgptControls')
    const serialized = JSON.stringify(negotiatedBody.inventory)
    ok(!serialized.includes('a@example.com') && !serialized.includes('access-a') && !serialized.includes('refresh-a'), 'inventory stays secret/account safe')

    ws.serverClose()
    await waitFor(() => !fx.mgr.isConnected())
    await fx.mgr.sync({ enabled: true })
    const afterDisconnect = fx.syncBodies.at(-1)
    const afterGpt = afterDisconnect.inventory.providers.find((p) => p.providerId === 'chatgpt-api')
    ok(afterGpt && !('chatgptControls' in afterGpt), 'disconnect clears chatgpt_controls negotiation')
  } finally {
    await stopFixture(fx)
  }
}

{
  const fx = makeFixture({ enabled: true })
  try {
    const ws = await connectReady(fx, { chatgptControlsSupported: false })
    const binding = (await readChatgptPreferences(fx.store)).binding
    await fx.mgr.sync({ enabled: true })
    const oldBody = fx.syncBodies.at(-1)
    ok(!JSON.stringify(oldBody.inventory).includes('chatgptControls'), 'old server gets no chatgptControls field')
    const before = ws.sent.length
    const requestId = nextReqId()
    ws.serverMessage({ type: 'platform.chatgpt_control', request_id: requestId, binding, action: 'set_auto_reset', enabled: true })
    await new Promise((r) => setTimeout(r, 60))
    eq(ws.sent.slice(before).filter((m) => m.type === 'provider.chatgpt_result').length, 0, 'old server gets no new provider.chatgpt_result frame')
    eq(fx.setAttempts.length, 0, 'old server cannot mutate preferences')
  } finally {
    await stopFixture(fx)
  }
}

// ── 3) platform set_auto_reset ok/failure and strict validation ──
{
  const fx = makeFixture({ enabled: true })
  try {
    const ws = await connectReady(fx)
    const binding = (await fx.mgr.getStatus()).chatgptControls.binding
    const req1 = nextReqId()
    const resOk = await control(fx, ws, { request_id: req1, binding, action: 'set_auto_reset', enabled: true })
    eq(resOk.outcome, 'ok')
    eq(resOk.request_id, req1)
    deep(Object.keys(resOk).sort(), ['inventory', 'outcome', 'request_id', 'type'])
    ok(resOk.inventory && Array.isArray(resOk.inventory.providers), 'ok reply carries complete inventory')
    ok(typeof resOk.inventory.reportedAt === 'string' && typeof resOk.inventory.appliedConfigVersion === 'number' && typeof resOk.inventory.localEnabled === 'boolean')
    const invGpt = resOk.inventory.providers.find((p) => p.providerId === 'chatgpt-api')
    const invDs = resOk.inventory.providers.find((p) => p.providerId === 'deepseek-oauth')
    eq(invGpt?.chatgptControls?.autoReset, true, 'inventory reflects updated preference')
    eq(invGpt?.chatgptControls?.binding, binding)
    eq('chatgptControls' in invDs, false)
    eq((await readChatgptPreferences(fx.store)).autoReset, true)
    eq(fx.probeCalls, 0, 'set_auto_reset never triggers a probe')
    eq(fx.settings.chatgptDowngrade, undefined, 'set_auto_reset does not touch downgrade results')
    ok(!JSON.stringify(fx.creds.get(SHARING_NODE_CREDENTIAL_KEY)).includes('chatgptControls'), 'node credential is not used for preferences')
    const lastEvent = fx.events.at(-1)
    eq(lastEvent?.type, 'fatiaoai_sharing_changed')
    eq(lastEvent?.status?.chatgptControls?.autoReset, true, 'Manager emits status after preference update')
    ok(!JSON.stringify(resOk).includes('a@example.com') && !JSON.stringify(resOk).includes('access-a'), 'result omits account material')

    const resOff = await control(fx, ws, { binding, action: 'set_auto_reset', enabled: false })
    eq(resOff.outcome, 'ok')
    eq((await readChatgptPreferences(fx.store)).autoReset, false)

    const attemptsBeforeBad = fx.setAttempts.length
    const wrongBinding = await control(fx, ws, { binding: randomUUID(), action: 'set_auto_reset', enabled: true })
    eq(wrongBinding.outcome, 'unavailable')
    eq(fx.setAttempts.length, attemptsBeforeBad, 'wrong binding performs no write')

    const badAction = await control(fx, ws, { binding, action: 'disable_downgrade', enabled: true })
    eq(badAction.outcome, 'unavailable')
    const missingEnabled = await control(fx, ws, { binding, action: 'set_auto_reset' })
    eq(missingEnabled.outcome, 'unavailable')
    const badEnabled = await control(fx, ws, { binding, action: 'set_auto_reset', enabled: 'yes' })
    eq(badEnabled.outcome, 'unavailable')
    const badAction2 = await control(fx, ws, { binding, action: 'recheck', enabled: true })
    eq(badAction2.outcome, 'unavailable')
    eq(fx.setAttempts.length, attemptsBeforeBad, 'invalid controls perform no writes')

    fx.setSetError(new Error('RAW_SECRET_PROBE_TOKEN failure'))
    const failed = await control(fx, ws, { binding, action: 'set_auto_reset', enabled: true })
    eq(failed.outcome, 'failed')
    ok(!JSON.stringify(failed).includes('RAW_SECRET_PROBE_TOKEN'), 'raw exception text is never returned')
    ok(!('message' in failed) && !('error' in failed), 'result frame contains no raw exception fields')
    eq((await readChatgptPreferences(fx.store)).autoReset, false, 'failed preference write is not reported as success')
    fx.setSetError(null)
  } finally {
    await stopFixture(fx)
  }
}

// ── 4) platform recheck uses original cooldown/single-flight/result update ──
{
  const fx = makeFixture({
    enabled: true,
    chatgptDowngrade: {
      downgraded: true, source: 'passive',
      lastProbeAt: '2026-01-01T00:00:00.000Z',
      probeCooldownUntil: '2026-01-01T00:10:00.000Z',
      lastAutoProbeAt: '2026-02-01T00:00:00.000Z',
    },
  })
  try {
    const ws = await connectReady(fx)
    const status = await fx.mgr.getStatus()
    const binding = status.chatgptControls.binding
    fx.setProbeResult({ downgraded: false, requestedModel: 'gpt-5.6', actualModel: 'gpt-5.6' })
    const firstReq = nextReqId()
    const r1 = await control(fx, ws, { request_id: firstReq, binding, action: 'recheck' })
    eq(r1.outcome, 'ok')
    eq(fx.probeCalls, 1)
    deep(Object.keys(r1).sort(), ['inventory', 'outcome', 'request_id', 'type'])
    const gpt = r1.inventory.providers.find((p) => p.providerId === 'chatgpt-api')
    eq(gpt?.chatgptControls?.downgraded, false)
    eq(gpt?.chatgptControls?.lastProbeAt, new Date(fx.nowMs).toISOString())
    eq(gpt?.chatgptControls?.probeCooldownUntil, new Date(fx.nowMs + CHATGPT_PROBE_COOLDOWN_MS).toISOString())
    eq(fx.settings.chatgptDowngrade?.downgraded, false)
    eq(fx.settings.chatgptDowngrade?.lastAutoProbeAt, '2026-02-01T00:00:00.000Z', 'manual recheck preserves lastAutoProbeAt')

    const cd = await control(fx, ws, { binding, action: 'recheck' })
    eq(cd.outcome, 'cooldown')
    eq(fx.probeCalls, 1, 'cooldown does not invoke probe')
    ok(!JSON.stringify(cd).includes('retry in'), 'cooldown raw error text is not sent')
    deep(Object.keys(cd).sort(), ['outcome', 'request_id', 'type'])

    const previousProbeAt = fx.settings.chatgptDowngrade?.lastProbeAt
    fx.advance(CHATGPT_PROBE_COOLDOWN_MS + 1000)
    fx.setProbeError(new Error('RAW_UPSTREAM_ERROR_TOKEN'))
    const failed = await control(fx, ws, { binding, action: 'recheck' })
    eq(failed.outcome, 'failed')
    eq(fx.probeCalls, 2)
    eq(fx.settings.chatgptDowngrade?.lastProbeAt, previousProbeAt, 'failed probe does not stamp result')
    ok(!JSON.stringify(failed).includes('RAW_UPSTREAM_ERROR_TOKEN'), 'failed recheck does not echo raw exception')

    fx.setProbeError(null)
    fx.advance(CHATGPT_PROBE_COOLDOWN_MS + 1000)
    fx.setProbeResult({ downgraded: true, requestedModel: 'gpt-5.6', actualModel: 'gpt-5.4-mini', reason: 'probe_downgraded' })
    const r2 = await control(fx, ws, { binding, action: 'recheck' })
    eq(r2.outcome, 'ok')
    eq(fx.probeCalls, 3)
    eq(r2.inventory.providers.find((p) => p.providerId === 'chatgpt-api')?.chatgptControls?.downgraded, true)
  } finally {
    await stopFixture(fx)
  }
}

// ── 5) signed-out unavailable + late write prevention on account switch / connection change ──
{
  const fx = makeFixture({ enabled: true })
  try {
    const ws = await connectReady(fx)
    const binding = (await fx.mgr.getStatus()).chatgptControls.binding
    fx.setSignedIn(false)
    const res = await control(fx, ws, { binding, action: 'set_auto_reset', enabled: true })
    eq(res.outcome, 'unavailable')
    eq(fx.setAttempts.length, 0, 'signed-out control cannot write')
  } finally {
    await stopFixture(fx)
  }
}

{
  const fx = makeFixture({ enabled: true })
  try {
    const ws = await connectReady(fx)
    const binding = (await fx.mgr.getStatus()).chatgptControls.binding
    let release
    fx.setProbeGate(new Promise((r) => { release = r }))
    const requestId = nextReqId()
    ws.serverMessage({ type: 'platform.chatgpt_control', request_id: requestId, binding, action: 'recheck' })
    await waitFor(() => fx.probeCalls === 1)
    await fx.store.modify('chatgpt-api', async (cur) => ({
      ...cur, access: 'access-b', refresh: 'refresh-b', extra: { ...cur.extra, accountId: 'acct-b' },
    }))
    fx.setProbeResult({ downgraded: true, requestedModel: 'gpt-5.6', actualModel: 'gpt-5.4-mini' })
    release()
    await waitFor(() => ws.sent.some((m) => m.type === 'provider.chatgpt_result' && m.request_id === requestId))
    const res = ws.sent.find((m) => m.type === 'provider.chatgpt_result' && m.request_id === requestId)
    eq(res.outcome, 'unavailable', 'account switch during probe rejects late success')
    eq(fx.settings.chatgptDowngrade, undefined, 'late probe result is not written after account switch')
    ok(!JSON.stringify(res).includes('inventory'), 'unavailable result does not carry inventory')
  } finally {
    await stopFixture(fx)
  }
}

{
  const fx = makeFixture({ enabled: true })
  try {
    const ws = await connectReady(fx)
    const binding = (await fx.mgr.getStatus()).chatgptControls.binding
    let release
    fx.setProbeGate(new Promise((r) => { release = r }))
    const requestId = nextReqId()
    ws.serverMessage({ type: 'platform.chatgpt_control', request_id: requestId, binding, action: 'recheck' })
    await waitFor(() => fx.probeCalls === 1)
    ws.serverClose()
    await waitFor(() => !fx.mgr.isConnected())
    fx.setProbeResult({ downgraded: true, requestedModel: 'gpt-5.6', actualModel: 'gpt-5.4-mini' })
    release()
    await new Promise((r) => setTimeout(r, 50))
    eq(ws.sent.filter((m) => m.type === 'provider.chatgpt_result' && m.request_id === requestId).length, 0, 'old connection gets no late result')
    eq(fx.settings.chatgptDowngrade, undefined, 'late probe result is not written after disconnect')
  } finally {
    await stopFixture(fx)
  }
}

{
  const fx = makeFixture({ enabled: true })
  try {
    const ws = await connectReady(fx)
    const binding = (await fx.mgr.getStatus()).chatgptControls.binding
    let release
    fx.setSetGate(new Promise((r) => { release = r }))
    const requestId = nextReqId()
    ws.serverMessage({ type: 'platform.chatgpt_control', request_id: requestId, binding, action: 'set_auto_reset', enabled: true })
    await waitFor(() => fx.setAttempts.length === 1)
    await fx.store.modify('chatgpt-api', async (cur) => ({
      ...cur, access: 'access-b', refresh: 'refresh-b', extra: { ...cur.extra, accountId: 'acct-b' },
    }))
    release()
    await waitFor(() => ws.sent.some((m) => m.type === 'provider.chatgpt_result' && m.request_id === requestId))
    const res = ws.sent.find((m) => m.type === 'provider.chatgpt_result' && m.request_id === requestId)
    eq(res.outcome, 'unavailable', 'account switch during set rejects stale success')
    const after = await readChatgptPreferences(fx.store)
    eq(after.autoReset, false, 'new account preference remains untouched')
  } finally {
    await stopFixture(fx)
  }
}

// ── 6) signed-out inventory hygiene, local recheck sync, single remote inventory write, availableCount push ──
{
  const fx = makeFixture({ enabled: false })
  try {
    await fx.mgr.fetchServerStatus(true)
    const signedInInv = await fx.mgr.buildReportedInventory()
    const before = signedInInv.providers.find((p) => p.providerId === 'chatgpt-api')
    ok(before?.models?.some((m) => m.id === 'gpt-5.6'), 'signed-in inventory lists mapped models')
    fx.setSignedIn(false)
    const signedOutInv = await fx.mgr.buildReportedInventory()
    const after = signedOutInv.providers.find((p) => p.providerId === 'chatgpt-api')
    eq(after?.signedIn, false)
    deep(after?.models, [], 'signed-out provider reports empty models even before mappings rebuild')
  } finally {
    await stopFixture(fx)
  }
}

{
  const fx = makeFixture({ enabled: true })
  try {
    const ws = await connectReady(fx)
    await new Promise((r) => setTimeout(r, 80))
    const beforeCount = ws.sent.filter((m) => m.type === 'provider.inventory').length
    await fx.mgr.recheckChatgptDowngrade()
    await waitFor(() => ws.sent.filter((m) => m.type === 'provider.inventory').length > beforeCount)
    const frame = ws.sent.filter((m) => m.type === 'provider.inventory').at(-1)
    const gpt = frame.inventory.providers.find((p) => p.providerId === 'chatgpt-api')
    eq(gpt?.chatgptControls?.downgraded, false)
    eq(gpt?.chatgptControls?.lastProbeAt, new Date(fx.nowMs).toISOString())
    eq(gpt?.chatgptControls?.probeCooldownUntil, new Date(fx.nowMs + CHATGPT_PROBE_COOLDOWN_MS).toISOString())
  } finally {
    await stopFixture(fx)
  }
}

{
  const fx = makeFixture({ enabled: true })
  try {
    const ws = await connectReady(fx)
    await new Promise((r) => setTimeout(r, 80))
    const binding = (await fx.mgr.getStatus()).chatgptControls.binding
    const invFrames = () => ws.sent.filter((m) => m.type === 'provider.inventory').length
    let before = invFrames()
    const setRes = await control(fx, ws, { binding, action: 'set_auto_reset', enabled: true })
    eq(setRes.outcome, 'ok')
    eq(invFrames(), before, 'remote set_auto_reset returns inventory only in chatgpt_result')
    before = invFrames()
    const recheckRes = await control(fx, ws, { binding, action: 'recheck' })
    eq(recheckRes.outcome, 'ok')
    eq(invFrames(), before, 'remote recheck returns inventory only in chatgpt_result')
  } finally {
    await stopFixture(fx)
  }
}

{
  const fx = makeFixture({
    enabled: true,
    quotaPushDebounceMs: 15,
    quotaPushMinIntervalMs: 0,
    quotaSyncIntervalMs: 10_000,
  })
  try {
    const readAt = new Date(fx.nowMs).toISOString()
    const makeSnap = (count) => ({
      providerId: 'chatgpt-api', status: 'ok', source: 'active', readAt, resetCreditsAvailable: count,
      windows: [{ id: 'weekly', name: 'Weekly', used: 10, limit: 100 }],
    })
    fx.quotaMap.set('chatgpt-api', makeSnap(2))
    const ws = await connectReady(fx)
    await waitFor(() => ws.sent.some((m) =>
      m.type === 'provider.inventory' &&
      m.inventory.providers.find((p) => p.providerId === 'chatgpt-api')?.chatgptControls?.availableCount === 2,
    ))
    const lastInv = () => ws.sent.filter((m) => m.type === 'provider.inventory').at(-1)

    const framesBeforeEvent = ws.sent.filter((m) => m.type === 'provider.inventory').length
    const changedSnap = makeSnap(5)
    fx.quotaMap.set('chatgpt-api', changedSnap)
    await fx.mgr.handleQuotaSnapshotUpdated(changedSnap)
    await waitFor(() => ws.sent.filter((m) => m.type === 'provider.inventory').length > framesBeforeEvent)
    eq(
      lastInv().inventory.providers.find((p) => p.providerId === 'chatgpt-api')?.chatgptControls?.availableCount,
      5,
      'availableCount-only change pushes updated inventory via debounce',
    )

    const framesBeforeBg = ws.sent.filter((m) => m.type === 'provider.inventory').length
    fx.quotaMap.set('chatgpt-api', makeSnap(8))
    await fx.mgr.runBackgroundQuotaSync()
    eq(
      ws.sent.filter((m) => m.type === 'provider.inventory').length,
      framesBeforeBg + 1,
      'background sync pushes availableCount-only change immediately',
    )
    eq(
      lastInv().inventory.providers.find((p) => p.providerId === 'chatgpt-api')?.chatgptControls?.availableCount,
      8,
    )
  } finally {
    await stopFixture(fx)
  }
}

console.log(`chatgptControl.selfcheck: ${n} assertions passed`)
