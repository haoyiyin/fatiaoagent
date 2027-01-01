/**
 * Selfcheck: sharing can only be enabled when a real, signed-in eligible
 * third-party OAuth provider exists. Covers setEnabled, setProviderPaused,
 * startup reconcile, remote desired config, login/logout resync, and the
 * distinction between a failed provider listing and a confirmed sign-out.
 *
 * run: node --import tsx apps/desktop/src/main/agent/oauth/sharing/sharingAuthGate.selfcheck.mjs
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { SharingManager, DesktopSyncError } from './sharingManager.ts'
import { DEFAULT_DESKTOP_RUNTIME_POLICY } from '../runtimePolicy.ts'

let checks = 0
const ok = (value, message) => { assert.ok(value, message); checks++ }
const eq = (actual, expected, message) => { assert.strictEqual(actual, expected, message); checks++ }
const deep = (actual, expected, message) => { assert.deepStrictEqual(actual, expected, message); checks++ }
const waitFor = async (fn, timeoutMs = 1000) => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (fn()) return true
    await new Promise((r) => setTimeout(r, 5))
  }
  return fn()
}

const json = (obj, status = 200) => new Response(JSON.stringify(obj), {
  status,
  headers: { 'content-type': 'application/json' },
})

function makeFixture(cfg = {}) {
  const tmp = mkdtempSync(join(tmpdir(), 'fatiao-sharing-auth-gate-'))
  let settings = {
    enabled: cfg.enabled ?? false,
    deviceId: 'auth-gate-device',
    configVersion: 0,
    pausedProviders: { ...(cfg.pausedProviders ?? {}) },
    excludedModels: { ...(cfg.excludedModels ?? {}) },
    providerAutoPause: { ...(cfg.providerAutoPause ?? {}) },
    providerLimits: {},
  }
  const setSettings = (partial) => {
    const current = settings
    const next = {
      ...current,
      ...partial,
      pausedProviders: Object.prototype.hasOwnProperty.call(partial, 'pausedProviders')
        ? { ...(partial.pausedProviders ?? {}) }
        : { ...(current.pausedProviders ?? {}) },
    }
    if (Object.prototype.hasOwnProperty.call(partial, 'providerAutoPause')) {
      next.providerAutoPause = { ...(partial.providerAutoPause ?? {}) }
    }
    settings = next
    return settings
  }
  let listImpl = cfg.listProviders ?? (async () => [])
  const wsState = { opened: 0 }
  const syncBodies = []
  const statusBodies = []
  const creds = new Map()
  class FakeWs {
    constructor() {
      wsState.opened += 1
      this.readyState = 1
    }
    send() {}
    close() { this.readyState = 3 }
  }
  const mgr = new SharingManager({
    dataRoot: tmp,
    clientVersion: '1.2.3',
    clientPlatform: 'test-linux-x64',
    credentialStore: {
      read: async (id) => creds.get(id),
      modify: async (id, fn) => { const next = await fn(creds.get(id)); if (next) creds.set(id, next); return next },
      delete: async (id) => { creds.delete(id) },
    },
    origin: 'https://fatiaoai.example',
    WebSocketCtor: FakeWs,
    getAccessToken: async () => ({ accessToken: 'auth-gate-access', origin: 'https://fatiaoai.example' }),
    listProviders: () => listImpl(),
    listAdapterModels: async () => [],
    getCredential: async () => ({ access: 'tok' }),
    callAdapter: async () => json({}),
    fetchFn: async (url, init) => {
      const u = String(url)
      if (u.includes('/v2/provider/desktop/status')) {
        statusBodies.push(true)
        return json({ sharableModels: [{ id: 'model-a', displayName: 'Model A' }], payouts: [], transfers: [], giftCards: [] })
      }
      if (u.includes('/v2/provider/desktop/sync')) {
        const body = JSON.parse(init?.body ?? '{}')
        syncBodies.push(body)
        return json({ nodePublicId: 'fpn_desktop_auth-gate-device', secret: 'fatiao_node_AUTH_GATE', nodeId: 'node-auth' })
      }
      if (u.includes('/api/base/payouts')) return json({ payouts: [] })
      if (u.includes('/v2/provider/gift-cards')) return json({ giftCards: [] })
      return json({})
    },
    getSettings: () => settings,
    setSettings,
    nowFn: () => Date.parse('2026-06-01T12:00:00.000Z'),
    backoffMs: [100000, 100000],
  })
  return {
    mgr,
    tmp,
    syncBodies,
    statusBodies,
    wsState,
    getSettings: () => settings,
    setSettings: (p) => setSettings(p),
    setListProviders: (fn) => { listImpl = fn },
    creds,
  }
}

async function withFixture(cfg, fn) {
  const fx = makeFixture(cfg)
  try {
    return await fn(fx)
  } finally {
    await fx.mgr.dispose().catch(() => {})
    rmSync(fx.tmp, { recursive: true, force: true })
  }
}

const signedIn = (id, extra = {}) => ({ providerId: id, displayName: id, signedIn: true, defaultApi: 'openai-completions', ...extra })
const signedOut = (id) => ({ providerId: id, displayName: id, signedIn: false, defaultApi: 'openai-completions' })

// 1) setEnabled(true): no signed-in eligible provider (empty / fatiaoai only / expired status) rejects.
for (const [label, providers] of [
  ['empty provider list', []],
  ['only signed-out providers', [signedOut('deepseek-oauth'), signedOut('chatgpt-api')]],
  ['only Fatiao AI OAuth', [signedIn('fatiaoai-oauth')]],
  ['expired/action-required auth status', [signedIn('deepseek-oauth', { authStatus: 'expired' }), signedIn('chatgpt-api', { authStatus: 'action_required' })]],
]) {
  await withFixture({ listProviders: async () => providers }, async ({ mgr, getSettings, syncBodies, statusBodies, wsState }) => {
    let err
    try { await mgr.setEnabled(true) } catch (e) { err = e }
    ok(err, `${label}: setEnabled(true) rejects`)
    eq(getSettings().enabled, false, `${label}: enabled stays false`)
    eq(syncBodies.filter((b) => b.enabled === true).length, 0, `${label}: no enabled sync registered`)
    eq(statusBodies.length, 0, `${label}: no status/registration calls`)
    eq(wsState.opened, 0, `${label}: no WS connect`)
  })
}

// 2) listProviders failure rejects enabling (fail closed) without touching settings.
await withFixture({ listProviders: async () => { throw new Error('credential store busy') } }, async ({ mgr, getSettings, syncBodies, wsState }) => {
  let err
  try { await mgr.setEnabled(true) } catch (e) { err = e }
  ok(err, 'listProviders failure rejects setEnabled(true)')
  eq(getSettings().enabled, false, 'list failure keeps enabled false')
  eq(syncBodies.length, 0, 'list failure sends no sync')
  eq(wsState.opened, 0, 'list failure opens no WS')
})

// 3) setProviderPaused(false) cannot bypass the auth gate (master off).
await withFixture({ listProviders: async () => [signedOut('deepseek-oauth')] }, async ({ mgr, getSettings, syncBodies, wsState }) => {
  let err
  try { await mgr.setProviderPaused('deepseek-oauth', false) } catch (e) { err = e }
  ok(err, 'unpausing a signed-out provider rejects while master is off')
  eq(getSettings().enabled, false, 'single-provider unpause does not enable master without auth')
  eq(syncBodies.filter((b) => b.enabled === true).length, 0, 'no enabled sync on rejected unpause')
  eq(wsState.opened, 0, 'no WS on rejected unpause')
})

await withFixture({ listProviders: async () => [signedIn('chatgpt-api'), signedOut('deepseek-oauth')] }, async ({ mgr, getSettings }) => {
  let err
  try { await mgr.setProviderPaused('deepseek-oauth', false) } catch (e) { err = e }
  ok(err, 'unpausing a signed-out provider rejects even if another provider is signed in')
  eq(getSettings().enabled, false, 'single signed-out provider cannot recover master')
})

await withFixture({ listProviders: async () => [signedOut('deepseek-oauth')], pausedProviders: { 'deepseek-oauth': true } }, async ({ mgr, getSettings }) => {
  let err
  try { await mgr.setProviderPaused('deepseek-oauth', false) } catch (e) { err = e }
  ok(err, 'unpausing signed-out provider with list rejection? (confirmed signed-out) rejects')
  eq(getSettings().pausedProviders['deepseek-oauth'], true, 'rejected unpause preserves user pause selection')
  eq(getSettings().enabled, false)
})

// 4) Startup reconcile: confirmed no auth disables persisted state; list failure does not wipe.
await withFixture({ enabled: true, listProviders: async () => [signedOut('deepseek-oauth')] }, async ({ mgr, getSettings, syncBodies, wsState }) => {
  await mgr.reconcileAndConnect()
  eq(getSettings().enabled, false, 'startup reconcile disables when confirmed signed out')
  eq(syncBodies.filter((b) => b.enabled === true).length, 0, 'startup reconcile does not register enabled without auth')
  eq(wsState.opened, 0, 'startup reconcile does not connect without auth')
})

await withFixture({ enabled: true, listProviders: async () => { throw new Error('temporary ipc error') } }, async ({ mgr, getSettings, syncBodies, wsState }) => {
  await mgr.reconcileAndConnect()
  eq(getSettings().enabled, true, 'startup reconcile preserves persisted enabled on list failure')
  eq(syncBodies.filter((b) => b.enabled === true).length, 0, 'startup reconcile does not register enabled on list failure')
  eq(wsState.opened, 0, 'startup reconcile does not connect on list failure')
})

// 5) Login-state change: logout of last provider disables; transient list failure preserves active sharing.
await withFixture({ enabled: true, listProviders: async () => [signedIn('deepseek-oauth')] }, async ({ mgr, getSettings, syncBodies, setListProviders }) => {
  await mgr.fetchServerStatus(true)
  await mgr.sync({ enabled: true })
  await mgr.rebuildMappings()
  setListProviders(async () => [signedOut('deepseek-oauth')])
  await mgr.resyncProviders()
  eq(getSettings().enabled, false, 'confirmed logout/resync disables sharing when no eligible provider remains')
  ok(syncBodies.some((b) => b.enabled === false), 'confirmed logout syncs enabled:false')
})

await withFixture({ enabled: true, listProviders: async () => [signedIn('deepseek-oauth')] }, async ({ mgr, getSettings, syncBodies, setListProviders }) => {
  await mgr.fetchServerStatus(true)
  await mgr.sync({ enabled: true })
  const before = syncBodies.length
  setListProviders(async () => { throw new Error('temporary list failure') })
  await mgr.resyncProviders()
  eq(getSettings().enabled, true, 'list failure on resync preserves active sharing')
  eq(syncBodies.length, before, 'list failure on resync does not send changed state')
})

// 6) Remote desired config cannot enable without auth; keeps version and preserves pause choices.
await withFixture({ listProviders: async () => [signedOut('deepseek-oauth')] }, async ({ mgr, getSettings, syncBodies, wsState }) => {
  await mgr.applyRemoteDesiredConfig(2, { enabled: true, pausedProviders: { 'deepseek-oauth': true }, excludedModels: {}, providerLimits: {} })
  eq(getSettings().enabled, false, 'remote enable vetoed without signed-in OAuth')
  eq(getSettings().configVersion, 2, 'remote config version still advances')
  eq(getSettings().pausedProviders['deepseek-oauth'], true, 'remote paused choice preserved')
  eq(syncBodies.filter((b) => b.enabled === true).length, 0, 'remote enable veto sends no enabled sync')
  eq(wsState.opened, 0, 'remote enable veto opens no WS')
})

// 7) Positive paths: real signed-in provider enables, close always works, paused choice preserved, startup restores.
await withFixture({ listProviders: async () => [signedIn('deepseek-oauth'), signedOut('chatgpt-api')], pausedProviders: { 'chatgpt-api': true } }, async ({ mgr, getSettings, syncBodies, wsState, setListProviders }) => {
  const st = await mgr.setEnabled(true)
  eq(st.enabled, true, 'real signed-in eligible provider enables sharing')
  eq(getSettings().enabled, true)
  eq(getSettings().pausedProviders['chatgpt-api'], true, 'existing pause selection preserved on enable')
  ok(syncBodies.some((b) => b.enabled === true), 'enable syncs enabled:true')
  ok(await waitFor(() => wsState.opened >= 1), 'enable connects WS')
  setListProviders(async () => { throw new Error('offline') })
  const off = await mgr.setEnabled(false)
  eq(off.enabled, false, 'closing sharing still works when provider list fails')
  eq(getSettings().enabled, false)
})

await withFixture({
  enabled: true,
  listProviders: async () => [signedIn('deepseek-oauth')],
  pausedProviders: { 'deepseek-oauth': true },
}, async ({ mgr, getSettings, syncBodies, wsState }) => {
  await mgr.reconcileAndConnect()
  eq(getSettings().enabled, true, 'startup reconcile keeps enabled with real signed-in OAuth')
  eq(getSettings().pausedProviders['deepseek-oauth'], true, 'startup reconcile preserves pause choice')
  ok(syncBodies.some((b) => b.enabled === true), 'startup reconcile registers enabled:true')
  ok(await waitFor(() => wsState.opened >= 1), 'startup reconcile connects WS')
})

await withFixture({
  enabled: true,
  listProviders: async () => [signedIn('deepseek-oauth')],
  pausedProviders: { 'deepseek-oauth': true },
}, async ({ mgr, getSettings }) => {
  const st = await mgr.setProviderPaused('deepseek-oauth', false)
  eq(st.enabled, true, 'unpausing a real signed-in provider keeps/restores sharing')
  eq(getSettings().pausedProviders['deepseek-oauth'], false)
})

// 8) Race: listProviders signed-in result goes stale due to logout resync during setEnabled; must not persist enabled:true.
await withFixture({ listProviders: async () => [signedIn('deepseek-oauth')] }, async ({ mgr, getSettings, syncBodies, wsState }) => {
  let releaseList
  const listGate = new Promise((r) => { releaseList = r })
  let listCalls = 0
  mgr.deps.listProviders = async () => {
    listCalls += 1
    if (listCalls === 1) {
      await listGate
      return [signedIn('deepseek-oauth')]
    }
    return [signedOut('deepseek-oauth')]
  }
  const enableP = mgr.setEnabled(true)
  await new Promise((r) => setTimeout(r, 0))
  const resyncP = mgr.resyncProviders()
  await new Promise((r) => setTimeout(r, 0))
  releaseList()
  await Promise.allSettled([enableP, resyncP])
  eq(getSettings().enabled, false, 'racing confirmed logout prevents stale enable persistence')
  eq(syncBodies.filter((b) => b.enabled === true).length, 0, 'racing logout sends no enabled sync')
  eq(wsState.opened, 0, 'racing logout opens no WS')
})


// 9) Live OAuth gate closes bypasses after an unavailable auth check:
//    status refresh, suspend resume, pause/unpause and remote enable must not
//    send sync({enabled:true}) or open a WebSocket.
await withFixture({ enabled: true, listProviders: async () => { throw new Error('credential store locked') } }, async ({ mgr, getSettings, syncBodies, wsState }) => {
  await mgr.reconcileAndConnect()
  eq(getSettings().enabled, true, 'unavailable startup keeps persisted enabled flag')
  ok(mgr.lastError, 'unavailable startup records sanitized lastError')
  await mgr.getStatus({ refresh: true })
  await mgr.resumeFromSuspend()
  await new Promise((r) => setTimeout(r, 10))
  await mgr.setProviderPaused('deepseek-oauth', true)
  let unpauseErr
  try { await mgr.setProviderPaused('deepseek-oauth', false) } catch (e) { unpauseErr = e }
  ok(unpauseErr, 'unpause rejects while auth is unavailable even if master was enabled')
  const nextVersion = (getSettings().configVersion ?? 0) + 1
  await mgr.applyRemoteDesiredConfig(nextVersion, {
    enabled: true,
    pausedProviders: {},
    excludedModels: {},
    providerLimits: {},
  })
  eq(syncBodies.filter((b) => b.enabled === true).length, 0, 'unavailable auth sends zero enabled syncs across all entry points')
  eq(wsState.opened, 0, 'unavailable auth opens zero WebSockets across all entry points')
})

// 10) applyRemoteDesiredConfigNow TOCTOU: logout of the last third-party OAuth
//     or concurrent setEnabled(false) while the auth probe is suspended must
//     never persist enabled:true, sync enabled:true, or open a WebSocket.
for (const raceMode of ['local-off', 'logout']) {
  for (const probeResult of ['ok', 'unavailable']) {
    await withFixture({ listProviders: async () => [signedIn('deepseek-oauth')] }, async ({ mgr, getSettings, syncBodies, wsState }) => {
      let providers = [signedIn('deepseek-oauth')]
      let releaseProbe
      const probeGate = new Promise((r) => { releaseProbe = r })
      let probeEnteredResolve
      const probeEntered = new Promise((r) => { probeEnteredResolve = r })
      let probeCalls = 0
      mgr.deps.listProviders = async () => {
        probeCalls += 1
        if (probeCalls === 1) {
          probeEnteredResolve()
          await probeGate
          if (probeResult === 'unavailable') throw new Error('credential store locked')
          return [signedIn('deepseek-oauth')]
        }
        return [...providers]
      }
      const applyP = mgr.applyRemoteDesiredConfig(1, {
        enabled: true,
        pausedProviders: {},
        excludedModels: {},
        providerLimits: {},
      })
      await probeEntered
      if (raceMode === 'local-off') {
        await mgr.setEnabled(false)
      } else {
        providers = [signedOut('deepseek-oauth')]
        mgr.clearProviderRuntimeState('deepseek-oauth')
        await mgr.resyncProviders()
      }
      releaseProbe()
      await applyP
      eq(getSettings().enabled, false, `${raceMode}/${probeResult}: local enabled stays false`)
      eq(syncBodies.filter((b) => b.enabled === true).length, 0, `${raceMode}/${probeResult}: no enabled sync`)
      eq(wsState.opened, 0, `${raceMode}/${probeResult}: no WebSocket connect`)
    })
  }
}

// 11) Rebuild mappings during quota checks must not bump authEpoch when only
//     one of seven eligible providers is signed in (would reject valid enable).
await withFixture({
  listProviders: async () => [
    signedIn('deepseek-oauth'),
    signedOut('chatgpt-api'),
    signedOut('google-antigravity-acp'),
    signedOut('omp-pass'),
    signedOut('grok-oauth'),
    signedOut('kimi-oauth'),
    signedOut('minimax-oauth'),
  ],
}, async ({ mgr, getSettings }) => {
  let releaseQuota
  const quotaGate = new Promise((r) => { releaseQuota = r })
  let quotaEnteredResolve
  const quotaEntered = new Promise((r) => { quotaEnteredResolve = r })
  let quotaCalls = 0
  mgr.deps.refreshProviderQuota = async (providerId) => {
    quotaCalls += 1
    if (quotaCalls === 1) {
      quotaEnteredResolve()
      await quotaGate
    }
    return {
      providerId,
      status: 'ok',
      source: 'active',
      windows: [{ id: 'w', name: 'W', used: 0, limit: 100, status: 'ok' }],
    }
  }
  const enableP = mgr.setEnabled(true)
  await quotaEntered
  await mgr.rebuildMappings()
  releaseQuota()
  let err
  let st
  try { st = await enableP } catch (e) { err = e }
  ok(!err, `concurrent rebuildMappings must not reject enable as auth change: ${err?.message ?? err}`)
  eq(st?.enabled, true, 'enable succeeds after concurrent rebuildMappings')
  eq(getSettings().enabled, true, 'enabled persisted after concurrent rebuildMappings')
})

// 12) setEnabled(true) re-validates after fetchServerStatus/rebuildMappings:
//     concurrent close or logout after enabled:true was persisted must skip
//     both sync({enabled:true}) and WS connect.
for (const raceMode of ['local-off', 'logout']) {
  let providers = [signedIn('deepseek-oauth')]
  await withFixture({ listProviders: async () => [...providers] }, async ({ mgr, getSettings, syncBodies, wsState }) => {
    providers = [signedIn('deepseek-oauth')]
    let releaseStatus
    const statusGate = new Promise((r) => { releaseStatus = r })
    let statusEnteredResolve
    const statusEntered = new Promise((r) => { statusEnteredResolve = r })
    let statusCalls = 0
    const origFetch = mgr.deps.fetchFn
    mgr.deps.fetchFn = async (url, init) => {
      if (String(url).includes('/v2/provider/desktop/status') && statusCalls === 0) {
        statusCalls += 1
        statusEnteredResolve()
        await statusGate
      }
      return origFetch(url, init)
    }
    const enableP = mgr.setEnabled(true)
    await statusEntered
    if (raceMode === 'local-off') {
      await mgr.setEnabled(false)
    } else {
      providers = [signedOut('deepseek-oauth')]
      mgr.clearProviderRuntimeState('deepseek-oauth')
      await mgr.resyncProviders()
    }
    releaseStatus()
    await enableP
    eq(getSettings().enabled, false, `${raceMode}: setEnabled(true) race leaves local enabled false`)
    eq(syncBodies.filter((b) => b.enabled === true).length, 0, `${raceMode}: no enabled sync after persisted-enable race`)
    eq(wsState.opened, 0, `${raceMode}: no WebSocket after persisted-enable race`)
  })
}

// 13) Lazy _sharingManager creation before initOAuthHost must not skip startup reconcile.
{
  const oauthIndex = await import('../index.ts')
  const settingsMod = await import('../../../settings/store.ts')
  const { createCredentialStore } = await import('../../credentials/credentialStore.ts')
  const startupRoot = mkdtempSync(join(tmpdir(), 'fatiao-sharing-startup-gate-'))
  try {
    settingsMod.setSettingsDataRoot(startupRoot)
    settingsMod.setSharingSettings({ enabled: false })
    oauthIndex.configureOAuthHost(startupRoot, {
      sendEvent: () => {},
      credentialStore: createCredentialStore(startupRoot),
    })
    await oauthIndex.sharingGetStatus()
    const mgr = oauthIndex.getSharingManager()
    ok(mgr, 'lazy sharing manager exists before initOAuthHost')
    let reconcileCalls = 0
    mgr.reconcileAndConnect = async () => { reconcileCalls += 1 }
    settingsMod.setSharingSettings({ enabled: true })
    await oauthIndex.initOAuthHost()
    eq(reconcileCalls, 1, 'initOAuthHost triggers startup reconcile even if manager was created early')
  } finally {
    await oauthIndex.disposeOAuthHost().catch(() => {})
    rmSync(startupRoot, { recursive: true, force: true })
  }
}


// 14) connect() must fail closed when listProviders yields an empty eligible
//     set (an empty listing, or a FatiaoAI-only listing that filters down to
//     zero third-party providers). With the settings flag still on it must
//     force sharing off instead of bypassing the gate and opening a WebSocket.
for (const [label, providers] of [
  ['empty provider list', []],
  ['only Fatiao AI OAuth', [signedIn('fatiaoai-oauth', { defaultApi: 'openai-completions' })]],
]) {
  await withFixture({ enabled: true, listProviders: async () => providers }, async ({ mgr, getSettings, syncBodies, wsState }) => {
    const before = getSettings().configVersion ?? 0
    await mgr.connect()
    await new Promise((r) => setTimeout(r, 5))
    eq(getSettings().enabled, false, `${label}: connect() disables sharing instead of bypassing the auth gate`)
    ok((getSettings().configVersion ?? 0) > before, `${label}: connect() advances configVersion when it force-disables`)
    eq(syncBodies.filter((b) => b.enabled === true).length, 0, `${label}: connect() sends no enabled sync`)
    eq(wsState.opened, 0, `${label}: connect() opens no WebSocket`)
  })
}

// 15) A remote patch that suspended on the auth probe must not write its now
//     stale configVersion over a newer local one: setEnabled(false) during the
//     probe advances local configVersion, and the remote apply has to return
//     without touching settings — enabled stays false and configVersion is not
//     rolled back to the remote generation.
await withFixture({ enabled: false, listProviders: async () => [signedIn('deepseek-oauth')] }, async (fx) => {
  const { mgr, getSettings, syncBodies, wsState } = fx
  fx.setSettings({ configVersion: 1 })
  let releaseProbe
  const probeGate = new Promise((r) => { releaseProbe = r })
  let probeEnteredResolve
  const probeEntered = new Promise((r) => { probeEnteredResolve = r })
  let probeCalls = 0
  mgr.deps.listProviders = async () => {
    probeCalls += 1
    if (probeCalls === 1) {
      probeEnteredResolve()
      await probeGate
    }
    return [signedIn('deepseek-oauth')]
  }
  const applyP = mgr.applyRemoteDesiredConfig(2, {
    enabled: true,
    pausedProviders: {},
    excludedModels: {},
    providerLimits: {},
  })
  await probeEntered
  await mgr.setEnabled(false)
  await mgr.setEnabled(false)
  ok(
    (getSettings().configVersion ?? 0) >= 3,
    'local close advances configVersion past the remote generation while the probe is suspended',
  )
  releaseProbe()
  await applyP
  eq(getSettings().enabled, false, 'stale remote enable cannot flip local sharing back on')
  ok(
    (getSettings().configVersion ?? 0) >= 3,
    'stale remote patch does not roll configVersion back to its generation',
  )
  eq(syncBodies.filter((b) => b.enabled === true).length, 0, 'stale remote patch sends no enabled sync')
  eq(wsState.opened, 0, 'stale remote patch opens no WebSocket')
})

// 16) One fail-closed gate covers EVERY enabled entry point: with an
//     unreadable provider listing (`auth.kind === 'unavailable'`) the runtime
//     policy re-apply, limits/exclusion setters, both ChatGPT observation
//     paths and a direct sync({enabled:true}) must neither issue an enabled
//     sync nor open a WebSocket. The direct sync must fail with a
//     non-retryable DesktopSyncError carrying E_SHARING_AUTH_UNAVAILABLE.
await withFixture({ enabled: true, listProviders: async () => { throw new Error('credential store locked') } }, async ({ mgr, getSettings, syncBodies, wsState }) => {
  await mgr.applyRuntimePolicy(DEFAULT_DESKTOP_RUNTIME_POLICY)
  await mgr.setProviderLimits('deepseek-oauth', { maxConcurrency: 2, maxRpm: 10 })
  await mgr.setProviderExcludedModels('deepseek-oauth', ['deepseek-v4'])
  await mgr.handleChatgptObservation({
    kind: 'downgraded',
    requestedModel: 'gpt-5',
    actualModel: 'gpt-5-mini',
    reason: 'fallback',
    source: 'passive',
    observedAt: '2026-06-01T12:00:00.000Z',
  })
  await mgr.handleChatgptObservation({
    kind: 'healthy',
    requestedModel: 'gpt-5',
    source: 'passive',
    observedAt: '2026-06-01T12:00:01.000Z',
  })
  let err
  try { await mgr.sync({ enabled: true }) } catch (e) { err = e }
  ok(err instanceof DesktopSyncError, 'direct enabled sync rejects with DesktopSyncError while auth is unavailable')
  eq(err?.code, 'E_SHARING_AUTH_UNAVAILABLE', 'direct enabled sync fails closed with E_SHARING_AUTH_UNAVAILABLE')
  eq(err?.nonRetryable, true, 'E_SHARING_AUTH_UNAVAILABLE is non-retryable')
  eq(getSettings().enabled, true, 'unavailable auth keeps the persisted enabled flag (never guesses a sign-out)')
  eq(syncBodies.filter((b) => b.enabled === true).length, 0, 'unavailable auth: all entry points issue zero enabled syncs')
  eq(wsState.opened, 0, 'unavailable auth: all entry points open zero WebSockets')
})

// 17) Confirmed "no signed-in third-party OAuth" also disables through the
//     indirect paths (runtime policy re-apply, limits setter), with no enabled
//     sync and no WebSocket.
await withFixture({ enabled: true, listProviders: async () => [signedOut('deepseek-oauth')] }, async ({ mgr, getSettings, syncBodies, wsState }) => {
  await mgr.applyRuntimePolicy(DEFAULT_DESKTOP_RUNTIME_POLICY)
  eq(getSettings().enabled, false, 'runtime policy re-apply disables sharing when no third-party OAuth is signed in')
  await mgr.setProviderLimits('deepseek-oauth', { maxConcurrency: 2, maxRpm: 10 })
  eq(getSettings().enabled, false, 'limits setter does not resurrect sharing without a signed-in provider')
  eq(syncBodies.filter((b) => b.enabled === true).length, 0, 'no signed-in OAuth: no enabled sync')
  eq(wsState.opened, 0, 'no signed-in OAuth: no WebSocket')
})

// 18) A remote patch whose FIRST auth probe is unavailable must return
//     unconditionally: no settings write (hard pause kept, configVersion not
//     advanced), no enabled sync, no WebSocket. Replaying the same generation
//     once credentials are readable lets the hard-pause veto win and only then
//     advances configVersion.
await withFixture({
  enabled: true,
  pausedProviders: { 'deepseek-oauth': true },
  providerAutoPause: {
    'deepseek-oauth': { reason: 'account_banned', pausedAt: '2026-06-01T00:00:00.000Z', autoResumeEligible: false },
  },
}, async ({ mgr, getSettings, setSettings, syncBodies, wsState }) => {
  setSettings({ configVersion: 1 })
  let listCalls = 0
  mgr.deps.listProviders = async () => {
    listCalls += 1
    if (listCalls === 1) throw new Error('credential store locked')
    return [signedIn('deepseek-oauth')]
  }
  const remote = {
    enabled: true,
    pausedProviders: { 'deepseek-oauth': false },
    excludedModels: {},
    providerLimits: {},
  }
  await mgr.applyRemoteDesiredConfig(2, remote)
  eq(getSettings().pausedProviders['deepseek-oauth'], true, 'unavailable first probe cannot clear a hard pause')
  eq(getSettings().configVersion, 1, 'unavailable first probe does not advance configVersion')
  eq(getSettings().enabled, true, 'unavailable first probe keeps the persisted enabled flag')
  eq(syncBodies.filter((b) => b.enabled === true).length, 0, 'unavailable first probe sends no enabled sync')
  eq(wsState.opened, 0, 'unavailable first probe opens no WebSocket')

  await mgr.applyRemoteDesiredConfig(2, remote)
  eq(getSettings().pausedProviders['deepseek-oauth'], true, 'replayed remote unpause is still vetoed by the hard pause')
  eq(getSettings().configVersion, 2, 'readable replay advances configVersion to the remote generation')
})

// 19) A stale remote patch must not overwrite a local write that advanced
//     configVersion to exactly the remote generation (no authEpoch bump).
//     (a) suspending the SECOND auth probe while one setProviderPaused(true)
//         lands keeps the local pause (guards `readConfigVersion >= version`);
//     (b) suspending the FIRST auth probe while one setProviderLimits lands
//         keeps the local limits (same boundary after the first probe).
await withFixture({
  enabled: true,
  listProviders: async () => [signedIn('deepseek-oauth')],
  pausedProviders: { 'deepseek-oauth': false },
}, async ({ mgr, getSettings, setSettings, syncBodies }) => {
  setSettings({ configVersion: 1 })
  let releaseProbe
  const probeGate = new Promise((r) => { releaseProbe = r })
  let probeEnteredResolve
  const probeEntered = new Promise((r) => { probeEnteredResolve = r })
  let probeCalls = 0
  mgr.deps.listProviders = async () => {
    probeCalls += 1
    if (probeCalls === 2) {
      probeEnteredResolve()
      await probeGate
    }
    return [signedIn('deepseek-oauth')]
  }
  const applyP = mgr.applyRemoteDesiredConfig(2, {
    enabled: true,
    pausedProviders: { 'deepseek-oauth': false },
    excludedModels: {},
    providerLimits: {},
  })
  await probeEntered
  await mgr.setProviderPaused('deepseek-oauth', true)
  eq(getSettings().configVersion, 2, 'concurrent local pause advances configVersion to the remote version')
  const enabledSyncsBefore = syncBodies.filter((b) => b.enabled === true).length
  releaseProbe()
  await applyP
  eq(getSettings().pausedProviders['deepseek-oauth'], true, 'same-version stale remote patch cannot clear a local pause')
  eq(getSettings().configVersion, 2, 'same-version stale remote patch cannot roll configVersion back')
  eq(syncBodies.filter((b) => b.enabled === true).length, enabledSyncsBefore, 'same-version stale remote patch sends no extra enabled sync')
})

await withFixture({
  enabled: true,
  listProviders: async () => [signedIn('deepseek-oauth')],
}, async ({ mgr, getSettings, setSettings, syncBodies }) => {
  setSettings({ configVersion: 1 })
  let releaseProbe
  const probeGate = new Promise((r) => { releaseProbe = r })
  let probeEnteredResolve
  const probeEntered = new Promise((r) => { probeEnteredResolve = r })
  let probeCalls = 0
  mgr.deps.listProviders = async () => {
    probeCalls += 1
    if (probeCalls === 1) {
      probeEnteredResolve()
      await probeGate
    }
    return [signedIn('deepseek-oauth')]
  }
  const applyP = mgr.applyRemoteDesiredConfig(2, {
    enabled: true,
    pausedProviders: {},
    excludedModels: {},
    providerLimits: { 'deepseek-oauth': { maxConcurrency: 4, maxRpm: 40 } },
  })
  await probeEntered
  await mgr.setProviderLimits('deepseek-oauth', { maxConcurrency: 2, maxRpm: 10 })
  eq(getSettings().configVersion, 2, 'concurrent local limits write advances configVersion to the remote version')
  const enabledSyncsBefore = syncBodies.filter((b) => b.enabled === true).length
  releaseProbe()
  await applyP
  deep(
    getSettings().providerLimits['deepseek-oauth'],
    { maxConcurrency: 2, maxRpm: 10 },
    'same-version stale remote patch cannot overwrite local provider limits',
  )
  eq(getSettings().configVersion, 2, 'same-version stale remote patch cannot roll configVersion back')
  eq(syncBodies.filter((b) => b.enabled === true).length, enabledSyncsBefore, 'same-version stale remote patch sends no extra enabled sync')
})

// 20) dispose() during setEnabled(true)'s async auth/quota checks must not
//     resurrect a destroyed manager: the pending enable rejects with
//     E_SHARING_AUTH_STATE_CHANGED, enabled stays false, and no enabled sync or
//     WebSocket is issued.
await withFixture({ listProviders: async () => [signedIn('deepseek-oauth')] }, async ({ mgr, getSettings, syncBodies, wsState }) => {
  let releaseQuota
  const quotaGate = new Promise((r) => { releaseQuota = r })
  let quotaEnteredResolve
  const quotaEntered = new Promise((r) => { quotaEnteredResolve = r })
  let quotaCalls = 0
  mgr.deps.refreshProviderQuota = async (providerId) => {
    quotaCalls += 1
    if (quotaCalls === 1) {
      quotaEnteredResolve()
      await quotaGate
    }
    return {
      providerId,
      status: 'ok',
      source: 'active',
      windows: [{ id: 'w', name: 'W', used: 0, limit: 100, status: 'ok' }],
    }
  }
  const enableP = mgr.setEnabled(true)
  await quotaEntered
  await mgr.dispose()
  releaseQuota()
  let err
  try { await enableP } catch (e) { err = e }
  ok(err, 'setEnabled(true) rejects when the manager is disposed during the quota check')
  ok(
    String(err?.message ?? '').includes('E_SHARING_AUTH_STATE_CHANGED'),
    `pending enable rejects with E_SHARING_AUTH_STATE_CHANGED: ${err?.message ?? err}`,
  )
  eq(getSettings().enabled, false, 'disposed manager cannot persist enabled:true')
  eq(syncBodies.filter((b) => b.enabled === true).length, 0, 'disposed enable path sends no enabled sync')
  eq(wsState.opened, 0, 'disposed enable path opens no WebSocket')
})

console.log(`sharingAuthGate.selfcheck: ${checks} assertions passed`)
