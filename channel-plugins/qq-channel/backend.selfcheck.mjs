#!/usr/bin/env node
// backend.selfcheck.mjs — offline gate for the standalone qq-channel plugin.
//
// Why this gate exists: qq-channel is distributed separately from the desktop
// bundle and talks to a host plugin bridge whose main seat has no `dataRoot`.
// A regression in the manifest, the renderer dry-run, the read-only legacy
// migration, multi-account bindings, per-bot lifecycle teardown or timer
// cleanup would only surface after a user installs the pack, so every one of
// those contracts is exercised here with stub host services and a fake network.
//
// run:
//   node channel-plugins/qq-channel/backend.selfcheck.mjs
//   node --import tsx channel-plugins/qq-channel/backend.selfcheck.mjs

import assert from 'node:assert/strict'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = join(HERE, '..', '..')
const PACK_DIR = HERE
const MASK = '••••'

let passed = 0
let failed = 0
const failures = []

async function check(name, fn) {
  try {
    await fn()
    passed++
    console.log(`PASS  ${name}`)
  } catch (err) {
    failed++
    const msg = err instanceof Error ? err.message : String(err)
    failures.push(`${name}: ${msg}`)
    console.error(`FAIL  ${name} — ${msg}`)
  }
}

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'))
}

function snapshotDir(dir) {
  const out = {}
  if (!existsSync(dir)) return out
  const walk = (d) => {
    for (const ent of readdirSync(d, { withFileTypes: true })) {
      const abs = join(d, ent.name)
      const rel = relative(dir, abs).replace(/\\/g, '/')
      if (ent.isDirectory()) walk(abs)
      else if (ent.isFile()) out[rel] = readFileSync(abs).toString('base64')
    }
  }
  walk(dir)
  return out
}

function walkFiles(dir, out = []) {
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, ent.name)
    if (ent.isSymbolicLink()) out.push({ path: abs, symlink: true })
    else if (ent.isDirectory()) walkFiles(abs, out)
    else out.push({ path: abs, symlink: false })
  }
  return out
}

async function loadManifestModule() {
  const url = pathToFileURL(join(REPO_ROOT, 'apps', 'desktop', 'src', 'main', 'pluginManifest.ts')).href
  try {
    return await import(url)
  } catch {
    const { installTsHooks } = await import(
      pathToFileURL(join(REPO_ROOT, 'apps', 'desktop', 'scripts', 'selfcheckHarness.mjs')).href
    )
    installTsHooks()
    return await import(url)
  }
}

const tempRoot = mkdtempSync(join(tmpdir(), 'fatiao-qq-channel-selfcheck-'))
let bridgeDisposer = null
let restoreEnv = null
let restoreTransport = null
let restoreWs = null
let timerTracker = null

try {
  // ── 1. strict manifest validation against the host schema ────────────────
  {
    const { parsePluginManifest } = await loadManifestModule()
    const raw = readJson(join(PACK_DIR, 'plugin.json'))
    let parsed = null
    await check('plugin.json parses under host strict parsePluginManifest', () => {
      parsed = parsePluginManifest(raw)
      assert.equal(parsed.id, 'qq-channel')
      assert.equal(parsed.api, 2)
      assert.equal(parsed.version, '1.0.0')
      assert.ok(parsed.name.length <= 80)
      assert.ok(parsed.nameEn.length <= 80)
      assert.ok(parsed.description.length <= 400)
      assert.ok(parsed.descriptionEn.length <= 390)
      assert.deepEqual([...parsed.bricks].sort(), ['i18n', 'ui'])
      assert.deepEqual(parsed.permissions, ['net.https'])
    })
    await check('plugin.json has no unknown keys (strict copy check)', () => {
      const allowed = new Set([
        'id', 'name', 'nameEn', 'description', 'descriptionEn', 'version', 'api',
        'bricks', 'permissions',
      ])
      for (const key of Object.keys(raw)) assert.ok(allowed.has(key), `unknown key ${key}`)
      for (const key of ['config.json', '.env', '.env.local']) {
        assert.equal(existsSync(join(PACK_DIR, key)), false, `${key} must not ship`)
      }
      assert.equal(existsSync(join(PACK_DIR, 'data')), false, 'data/ must not ship')
      const links = walkFiles(PACK_DIR).filter((f) => f.symlink)
      assert.equal(links.length, 0, `symlinks forbidden: ${links.map((l) => l.path).join(', ')}`)
    })
    await check('locales.json has zh/en parity and bilingual copy', () => {
      const locales = readJson(join(PACK_DIR, 'locales.json'))
      assert.ok(locales.zh && locales.en)
      const zhKeys = Object.keys(locales.zh).sort()
      const enKeys = Object.keys(locales.en).sort()
      assert.deepEqual(zhKeys, enKeys)
      assert.ok(zhKeys.length >= 20)
      for (const k of zhKeys) {
        assert.ok(typeof locales.zh[k] === 'string' && locales.zh[k].trim(), `zh.${k}`)
        assert.ok(typeof locales.en[k] === 'string' && locales.en[k].trim(), `en.${k}`)
      }
    })
  }

  // ── 2. UI dry-run (same contract as pluginPacks.selfcheck) ──────────────
  await check('ui/client.js dry-runs and registers plugin.config for qq-channel', () => {
    const source = readFileSync(join(PACK_DIR, 'ui', 'client.js'), 'utf8')
    assert.ok(!/^\s*import[\s{*'"]/m.test(source), 'ui/client.js must not use import')
    assert.ok(!/\brequire\s*\(/.test(source), 'ui/client.js must not use require')
    assert.ok(!(/\.innerHTML\s*=|dangerouslySetInnerHTML/.test(source)), 'ui/client.js must not use innerHTML')
    assert.ok(!/data:image\//.test(source), 'ui/client.js must not use data:image URLs')

    const stubReact = {
      createElement: (type, props, ...children) => ({ type, props, children }),
      useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
      useEffect: () => {},
      useCallback: (fn) => fn,
      useMemo: (fn) => fn(),
      useRef: (v) => ({ current: v }),
    }
    const stubAntd = new Proxy(
      {
        Typography: { Text: 'span', Title: 'h5', Paragraph: 'p', Link: 'a' },
        App: { useApp: () => ({ message: {}, modal: {}, notification: {} }) },
        message: { success: () => {}, error: () => {}, info: () => {}, warning: () => {} },
        Radio: { Group: 'div', Button: 'button' },
        Select: Object.assign(() => null, { Option: () => null }),
        Modal: { confirm: () => {} },
        Alert: 'div', Space: 'div', Tag: 'span', Tooltip: 'div', Card: 'div',
        Button: 'button', Input: 'input', InputNumber: 'input', Switch: 'input',
        Table: 'table', Tabs: 'div', Collapse: 'div',
      },
      { get: (target, prop) => (prop in target ? target[prop] : 'div') },
    )
    const registered = []
    const ctx = {
      slots: { register: (meta, comp) => (registered.push({ meta, comp }), () => {}) },
      t: (k) => k,
      chrome: { get: () => true },
      config: {},
      assets: { readCache: async () => ({ ok: false }), writeCache: () => {}, read: async () => ({}) },
      fatiao: { on: () => () => {}, off: () => {} },
      settings: { locale: 'zh' },
      net: { fetch: async () => ({ ok: false }) },
      host: { call: async () => ({ ok: true, value: undefined }) },
    }
    const mount = new Function('React', 'antd', source)(stubReact, stubAntd)
    assert.equal(typeof mount, 'function')
    const disposer = mount(ctx)
    assert.ok(disposer === undefined || typeof disposer === 'function')
    const seat = registered.find((e) => e.meta?.name === 'plugin.config' && e.meta?.id === 'qq-channel')
    assert.ok(seat, 'plugin.config seat registration missing')
    assert.equal(typeof seat.comp, 'function')
    // Render once without props and once in bot-context mode: must not throw.
    const a = seat.comp({})
    assert.ok(a && typeof a === 'object')
    const b = seat.comp({ botId: 'botA' })
    assert.ok(b && typeof b === 'object')
    if (typeof disposer === 'function') disposer()
  })

  // ── 3. bridge stub + legacy fixtures ─────────────────────────────────────
  const dataRoot = join(tempRoot, 'data-root')
  const legacyDir = join(dataRoot, 'bots', 'channels', 'qq')
  mkdirSync(join(legacyDir, 'accounts', 'legacyacc'), { recursive: true })
  writeFileSync(
    join(legacyDir, 'bots.json'),
    JSON.stringify(
      {
        version: 1,
        bots: [
          {
            id: 'legacyacc',
            label: 'Legacy QQ',
            enabled: false,
            appId: '999999',
            appSecret: 'legacy-secret-value',
            dmPolicy: 'allowlist',
            allowedUserIds: ['legacy-user'],
            groupPolicy: 'mention',
            chunkChars: 1500,
            chunkDelayMs: 1200,
            maxFileMB: 20,
            botAgent: '',
            createdAt: 123,
          },
        ],
      },
      null,
      2,
    ),
  )
  writeFileSync(join(legacyDir, 'config.json'), JSON.stringify({ enabled: true, baseUrl: 'https://api.bot.qq.com' }))
  writeFileSync(join(legacyDir, 'session-ids.json'), JSON.stringify({ 'botA|qq|legacyacc|u:123': 'plugin_sess_bot_deadbeef' }))
  writeFileSync(join(legacyDir, 'rooms.json'), JSON.stringify({ 'botA|qq|legacyacc|u:123': 1 }))
  writeFileSync(join(legacyDir, 'outbox.json'), JSON.stringify([]))
  writeFileSync(join(legacyDir, 'accounts', 'legacyacc', 'prefs.json'), JSON.stringify({ theme: 'dark' }))
  writeFileSync(
    join(dataRoot, 'bots', 'channels', 'bindings.json'),
    JSON.stringify(
      {
        version: 1,
        bindings: [
          { botId: 'botA', channel: 'qq', accountId: 'legacyacc' },
          { botId: 'botA', channel: 'telegram', accountId: 'tg-1' },
        ],
      },
      null,
      2,
    ),
  )
  const legacyBefore = snapshotDir(join(dataRoot, 'bots', 'channels'))

  const hostBots = new Map([
    ['default', { id: 'default', name: 'Default', pluginEnabled: true }],
    ['botA', { id: 'botA', name: 'Bot A', pluginEnabled: true }],
    ['botB', { id: 'botB', name: 'Bot B', pluginEnabled: true }],
  ])
  const services = new Map()
  const registeredChannels = []
  const lifecycleHandlers = []
  const hostCalls = []
  const bridge = {
    slug: 'qq-channel',
    host: {
      async call(name, args) {
        hostCalls.push({ name, args })
        if (name === 'botsList') return [...hostBots.values()].map((b) => ({ ...b }))
        if (name === 'botGet') {
          const bot = hostBots.get(args?.botId)
          return bot ? { ...bot } : null
        }
        if (name === 'channelApproval') return { handled: false }
        if (name === 'ensureSessionDir') return { sessionId: args?.sessionId, absolutePath: join(tempRoot, 'sessions', String(args?.sessionId || 's')) }
        if (name === 'agentRun') return { ok: true }
        if (name === 'agentCancel') return { ok: true }
        if (name === 'setSessionTitle') return { ok: true }
        return null
      },
    },
    require: async (id) => {
      if (id === 'electron') return { shell: { openExternal: async () => true } }
      throw new Error(`unexpected require ${id}`)
    },
    registerService(name, fn) {
      if (services.has(name)) throw new Error(`duplicate service ${name}`)
      services.set(name, fn)
    },
    registerChannel(adapter) {
      registeredChannels.push(adapter)
    },
    onLifecycle(fn) {
      lifecycleHandlers.push(fn)
    },
  }

  // Fake QQ network + WebSocket so start()/stop() never touches the real world.
  const httpMod = await import(pathToFileURL(join(PACK_DIR, 'qq', 'http.js')).href)
  const qqbotMod = await import(pathToFileURL(join(PACK_DIR, 'qq', 'qqbot.js')).href)
  httpMod.setTransportForTest(async (req) => {
    const url = String(req.url || '')
    if (url.includes('/app/getAppAccessToken')) {
      return {
        status: 200,
        headers: {},
        ok: true,
        body: Buffer.from(JSON.stringify({ access_token: 'fake-token', expires_in: 7200 })),
      }
    }
    if (url.includes('/gateway')) {
      return {
        status: 200,
        headers: {},
        ok: true,
        body: Buffer.from(JSON.stringify({ url: 'wss://fake.gateway.invalid' })),
      }
    }
    return { status: 200, headers: {}, ok: true, body: Buffer.from('{}') }
  })
  restoreTransport = () => httpMod.setTransportForTest(null)

  const sockets = []
  class FakeSocket {
    constructor(url) {
      this.url = url
      this.closed = false
      this.sent = []
      sockets.push(this)
    }
    send(data) {
      this.sent.push(String(data))
    }
    close() {
      this.closed = true
    }
  }
  qqbotMod.setWsFactoryForTest((url) => new FakeSocket(url))
  restoreWs = () => qqbotMod.setWsFactoryForTest(null)

  async function waitFor(predicate, label, tries = 4000) {
    for (let i = 0; i < tries; i++) {
      if (predicate()) return
      await new Promise((resolve) => setImmediate(resolve))
    }
    throw new Error(`timed out waiting for ${label}`)
  }

  const backendUrl = pathToFileURL(join(PACK_DIR, 'backend.js')).href
  const backend = await import(backendUrl)
  const prevEnvRoot = process.env.FATIAO_DATA_ROOT
  delete process.env.FATIAO_DATA_ROOT
  restoreEnv = () => {
    if (prevEnvRoot === undefined) delete process.env.FATIAO_DATA_ROOT
    else process.env.FATIAO_DATA_ROOT = prevEnvRoot
  }

  bridgeDisposer = backend.register(bridge)

  // ── 3a. registration surface ─────────────────────────────────────────────
  await check('registers required PORT A services and valid method names', () => {
    const required = [
      'setDataRoot', 'listBots', 'getStatus', 'botsAdd', 'botsUpdate', 'botsRemove',
      'botsSetEnabled', 'botsReconnect', 'botsAllowPeer', 'bindAccount',
      'pairStart', 'pairStatus', 'pairCancel', 'openPlatform', 'globalSet',
    ]
    for (const name of required) {
      assert.ok(services.has(name), `missing service ${name}`)
      assert.match(name, /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/)
    }
    for (const name of services.keys()) assert.match(name, /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/)
  })

  await check('registerChannel exposes id=qq with promptAppendix/hooks/sendFile/sessionContext', () => {
    assert.equal(registeredChannels.length, 1)
    const adapter = registeredChannels[0]
    assert.equal(adapter.id, 'qq')
    assert.ok(typeof adapter.promptAppendix === 'string' && adapter.promptAppendix.includes('QQ'))
    assert.ok(adapter.hooks && typeof adapter.hooks === 'object')
    for (const hook of ['beforeAgentStart', 'messageEnd', 'toolStart', 'toolEnd', 'toolResult', 'agentSettled', 'approvalPrompt', 'approvalResolved']) {
      assert.equal(typeof adapter.hooks[hook], 'function', `hook ${hook}`)
    }
    assert.equal(typeof adapter.sendFile, 'function')
    assert.equal(typeof adapter.sessionContext, 'function')
    assert.equal(adapter.sessionContext('unknown-session'), null)
  })

  // ── 3b. legacy read-only migration ──────────────────────────────────────
  const packDataDir = join(dataRoot, 'agent', 'plugins', 'qq-channel', 'data')
  await check('setDataRoot migrates legacy QQ store read-only and imports qq bindings', async () => {
    const res = await services.get('setDataRoot')({ root: dataRoot })
    assert.equal(res?.ok, true)
    for (const name of ['bots.json', 'config.json', 'session-ids.json', 'rooms.json', 'outbox.json', 'migrated-v1.json']) {
      assert.ok(existsSync(join(packDataDir, name)), `missing migrated ${name}`)
    }
    assert.ok(existsSync(join(packDataDir, 'accounts', 'legacyacc', 'prefs.json')))
    const bindings = readJson(join(packDataDir, 'bindings.json'))
    assert.equal(bindings.version, 1)
    assert.deepEqual(bindings.bindings, [{ accountId: 'legacyacc', botId: 'botA' }])
    // Legacy tree is untouched (read-only migration).
    assert.deepEqual(snapshotDir(join(dataRoot, 'bots', 'channels')), legacyBefore)
    assert.ok(existsSync(legacyDir))
  })

  await check('legacy migration is idempotent (marker prevents overwrite)', async () => {
    const cfgFile = join(packDataDir, 'config.json')
    writeFileSync(cfgFile, JSON.stringify({ enabled: false, baseUrl: 'https://custom.example' }))
    const res = await services.get('setDataRoot')({ dataRoot })
    assert.equal(res?.ok, true)
    assert.deepEqual(readJson(cfgFile), { enabled: false, baseUrl: 'https://custom.example' })
    assert.deepEqual(snapshotDir(join(dataRoot, 'bots', 'channels')), legacyBefore)
    // Restore enabled for subsequent tests.
    const set = await services.get('globalSet')({ enabled: true })
    assert.ok(set)
  })

  // ── 3c. CRUD + masking + multi-account per bot ──────────────────────────
  let idA1 = ''
  let idA2 = ''
  let idB1 = ''
  await check('botsAdd/botsUpdate/botsRemove + secret masking + multi-account per bot', async () => {
    const list = await services.get('listBots')({})
    assert.ok(Array.isArray(list) && list.some((b) => b.id === 'botA') && list.some((b) => b.id === 'botB'))

    const addA1 = await services.get('botsAdd')({
      botId: 'botA',
      account: { label: 'A1', appId: '111111', appSecret: 'super-secret-1', enabled: true },
    })
    idA1 = addA1.bot.id
    assert.ok(idA1)
    assert.equal(addA1.bot.appSecret, MASK)
    assert.equal(addA1.bot.hasSecret, true)
    assert.ok(!JSON.stringify(addA1).includes('super-secret-1'))

    const addA2 = await services.get('botsAdd')({
      botId: 'botA',
      account: { label: 'A2', appId: '222222', appSecret: 'super-secret-2', enabled: true },
    })
    idA2 = addA2.bot.id
    assert.ok(idA2 && idA2 !== idA1)
    assert.ok(!JSON.stringify(addA2).includes('super-secret-2'))

    const addB1 = await services.get('botsAdd')({
      botId: 'botB',
      account: { label: 'B1', appId: '333333', appSecret: 'super-secret-3', enabled: true },
    })
    idB1 = addB1.bot.id
    assert.ok(idB1)
    assert.ok(!JSON.stringify(addB1).includes('super-secret-3'))

    // One host bot owns MULTIPLE QQ accounts simultaneously.
    const bindings = readJson(join(packDataDir, 'bindings.json')).bindings
    const botAAccounts = bindings.filter((b) => b.botId === 'botA').map((b) => b.accountId)
    assert.ok(botAAccounts.includes(idA1))
    assert.ok(botAAccounts.includes(idA2))
    assert.ok(botAAccounts.includes('legacyacc'))
    assert.deepEqual(bindings.filter((b) => b.botId === 'botB').map((b) => b.accountId), [idB1])
    // One account belongs to at most one host bot.
    assert.equal(bindings.filter((b) => b.accountId === idA1).length, 1)

    const upd = await services.get('botsUpdate')({
      accountId: idA1,
      patch: { label: 'A1 renamed', appSecret: 'super-secret-1b' },
    })
    assert.equal(upd.bot.label, 'A1 renamed')
    assert.equal(upd.bot.appSecret, MASK)
    assert.ok(!JSON.stringify(upd).includes('super-secret-1b'))

    const statusA = await services.get('getStatus')({ botId: 'botA' })
    assert.ok(statusA.bots.some((b) => b.id === idA1))
    assert.ok(statusA.bots.some((b) => b.id === idA2))
    assert.ok(!statusA.bots.some((b) => b.id === idB1), 'botA status must not list botB accounts')
    assert.equal(statusA.botCount, statusA.bots.length)
    const rawA = JSON.stringify(statusA)
    for (const secret of ['super-secret-1', 'super-secret-1b', 'super-secret-2', 'super-secret-3', 'legacy-secret-value']) {
      assert.ok(!rawA.includes(secret), `raw secret leaked in status: ${secret}`)
    }
    for (const bot of statusA.bots) assert.ok(bot.appSecret === MASK || bot.appSecret === '')

    const statusAll = await services.get('getStatus')({})
    assert.ok(statusAll.bots.some((b) => b.id === idB1))
    assert.ok(statusAll.botCount >= 4)

    // Re-bind moves an account to another bot without creating a second row.
    await services.get('bindAccount')({ accountId: 'legacyacc', botId: 'botB' })
    const moved = readJson(join(packDataDir, 'bindings.json')).bindings
    assert.equal(moved.filter((b) => b.accountId === 'legacyacc').length, 1)
    assert.equal(moved.find((b) => b.accountId === 'legacyacc').botId, 'botB')
    await services.get('bindAccount')({ accountId: 'legacyacc', botId: 'botA' })

    // Remove a throwaway account through the service surface.
    const temp = await services.get('botsAdd')({
      botId: 'botB',
      account: { label: 'Temp', appId: '444444', appSecret: 'temp-secret', enabled: false },
    })
    const tempId = temp.bot.id
    const removed = await services.get('botsRemove')({ accountId: tempId })
    assert.equal(removed.ok, true)
    const afterRemove = await services.get('getStatus')({})
    assert.ok(!afterRemove.bots.some((b) => b.id === tempId))
    assert.ok(!readJson(join(packDataDir, 'bindings.json')).bindings.some((b) => b.accountId === tempId))
    const diskBots = readJson(join(packDataDir, 'bots.json'))
    assert.ok(!(Array.isArray(diskBots) ? diskBots : diskBots.bots).some((b) => b.id === tempId))
  })

  // ── 3d. lifecycle: per-bot enable/disable, bot deletion, timer cleanup ───
  await check('bot-plugin-changed disconnects only that bot; bot-deleted purges its accounts; stop leaves zero timers', async () => {
    // Ensure the accounts we expect are enabled and bound.
    await services.get('botsSetEnabled')({ accountId: idA1, enabled: true })
    await services.get('botsSetEnabled')({ accountId: idA2, enabled: true })
    await services.get('botsSetEnabled')({ accountId: idB1, enabled: true })

    // Track every timer the plugin creates during start/stop.
    const realSetTimeout = globalThis.setTimeout
    const realClearTimeout = globalThis.clearTimeout
    const realSetInterval = globalThis.setInterval
    const realClearInterval = globalThis.clearInterval
    const activeTimers = new Set()
    const wrappedSetTimeout = (fn, ms, ...args) => {
      let handle
      handle = realSetTimeout(() => {
        activeTimers.delete(handle)
        if (typeof fn === 'function') fn(...args)
      }, ms)
      activeTimers.add(handle)
      return handle
    }
    const wrappedClearTimeout = (handle) => {
      activeTimers.delete(handle)
      return realClearTimeout(handle)
    }
    const wrappedSetInterval = (fn, ms, ...args) => {
      const handle = realSetInterval(fn, ms, ...args)
      activeTimers.add(handle)
      return handle
    }
    const wrappedClearInterval = (handle) => {
      activeTimers.delete(handle)
      return realClearInterval(handle)
    }
    timerTracker = {
      activeTimers,
      restore() {
        globalThis.setTimeout = realSetTimeout
        globalThis.clearTimeout = realClearTimeout
        globalThis.setInterval = realSetInterval
        globalThis.clearInterval = realClearInterval
      },
    }
    globalThis.setTimeout = wrappedSetTimeout
    globalThis.clearTimeout = wrappedClearTimeout
    globalThis.setInterval = wrappedSetInterval
    globalThis.clearInterval = wrappedClearInterval

    for (const fn of lifecycleHandlers) await fn({ type: 'app-ready' })
    await waitFor(() => sockets.filter((s) => !s.closed).length >= 3, 'three QQ gateway sockets')
    assert.equal(sockets.filter((s) => !s.closed).length, 3)
    assert.ok(activeTimers.size >= 4, 'expected drain interval + gateway timers')

    // Disable qq-channel on botA: only botA's two accounts disconnect.
    hostBots.set('botA', { ...hostBots.get('botA'), pluginEnabled: false })
    for (const fn of lifecycleHandlers) {
      await fn({ type: 'bot-plugin-changed', slug: 'qq-channel', botId: 'botA', enabled: false })
    }
    await waitFor(() => sockets.filter((s) => !s.closed).length === 1, 'only botB socket remains open')
    assert.equal(sockets.filter((s) => s.closed).length, 2)
    const statusAfterDisable = await services.get('getStatus')({ botId: 'botB' })
    assert.ok(statusAfterDisable.bots.some((b) => b.id === idB1 && b.hostBotEnabled === true))
    const statusA = await services.get('getStatus')({ botId: 'botA' })
    assert.ok(statusA.bots.every((b) => b.hostBotEnabled === false))

    // Re-enable botA: its two accounts reconnect, botB stays connected.
    hostBots.set('botA', { ...hostBots.get('botA'), pluginEnabled: true })
    for (const fn of lifecycleHandlers) {
      await fn({ type: 'bot-plugin-changed', slug: 'qq-channel', botId: 'botA', enabled: true })
    }
    await waitFor(() => sockets.filter((s) => !s.closed).length >= 3, 'botA accounts reconnect')
    assert.ok(sockets.filter((s) => !s.closed).length >= 3)

    // Delete botA: purge all its QQ accounts + bindings; botB untouched.
    for (const fn of lifecycleHandlers) await fn({ type: 'bot-deleted', botId: 'botA' })
    const bindingsAfterDelete = readJson(join(packDataDir, 'bindings.json')).bindings
    assert.ok(!bindingsAfterDelete.some((b) => b.botId === 'botA'))
    assert.ok(bindingsAfterDelete.some((b) => b.accountId === idB1 && b.botId === 'botB'))
    const statusAfterDelete = await services.get('getStatus')({})
    assert.ok(!statusAfterDelete.bots.some((b) => b.id === idA1 || b.id === idA2 || b.id === 'legacyacc'))
    assert.ok(statusAfterDelete.bots.some((b) => b.id === idB1))
    const diskAfterDelete = readJson(join(packDataDir, 'bots.json'))
    const diskList = Array.isArray(diskAfterDelete) ? diskAfterDelete : diskAfterDelete.bots
    assert.ok(!diskList.some((b) => b.id === idA1 || b.id === idA2 || b.id === 'legacyacc'))
    assert.ok(diskList.some((b) => b.id === idB1))
    // botB remains connected after botA deletion.
    assert.equal(sockets.filter((s) => !s.closed).length, 1)

    // Quit: stop everything and release every timer.
    for (const fn of lifecycleHandlers) await fn({ type: 'before-quit' })
    assert.equal(sockets.filter((s) => !s.closed).length, 0)
    await waitFor(() => timerTracker.activeTimers.size === 0, 'zero leaked timers', 1000)
    assert.equal(timerTracker.activeTimers.size, 0)
  })
} finally {
  try {
    if (timerTracker) timerTracker.restore()
  } catch {
    /* ignore */
  }
  try {
    if (typeof bridgeDisposer === 'function') bridgeDisposer()
  } catch {
    /* ignore */
  }
  try {
    if (typeof restoreTransport === 'function') restoreTransport()
  } catch {
    /* ignore */
  }
  try {
    if (typeof restoreWs === 'function') restoreWs()
  } catch {
    /* ignore */
  }
  try {
    if (typeof restoreEnv === 'function') restoreEnv()
  } catch {
    /* ignore */
  }
  try {
    rmSync(tempRoot, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
}

console.log(`\nqq-channel backend.selfcheck: ${passed} passed, ${failed} failed (${passed + failed} assertions)`)
if (failed > 0) {
  for (const f of failures) console.error('  ' + f)
  process.exit(1)
}
