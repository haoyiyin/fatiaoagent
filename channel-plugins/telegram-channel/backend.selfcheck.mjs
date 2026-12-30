#!/usr/bin/env node
// backend.selfcheck.mjs — offline gate for the standalone telegram-channel
// plugin (`channel-plugins/telegram-channel/`).
//
// Why: Telegram is a Community Market channel plugin now. It must validate its
// manifest against the host strict schema, evaluate its renderer ui/client.js
// without imports/JSX, migrate the legacy `<dataRoot>/bots/channels/telegram/`
// store READ-ONLY and idempotently, support multiple Telegram bot accounts per
// Fatiao bot, enforce fail-closed bindings / per-bot plugin switches, mask raw
// tokens from every service reply, and start/stop pollers without leaks.
//
// Run (both plain node and tsx must pass):
//   node channel-plugins/telegram-channel/backend.selfcheck.mjs
//   node --import tsx channel-plugins/telegram-channel/backend.selfcheck.mjs

import assert from 'node:assert/strict'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '..', '..')

let passed = 0
let failed = 0
const failures = []

async function check(name, fn) {
  try {
    await fn()
    passed += 1
    console.log(`ok - ${name}`)
  } catch (err) {
    failed += 1
    failures.push(name)
    console.error(`FAIL - ${name}: ${err instanceof Error ? err.stack || err.message : String(err)}`)
  }
}

function assertNoRawSecret(value, secrets, label) {
  const text = JSON.stringify(value)
  for (const secret of secrets) {
    assert.equal(
      text.includes(secret),
      false,
      `${label} leaked raw Telegram bot token (${secret.slice(0, 6)}…)`,
    )
  }
}

function walkFiles(dir, out = [], base = dir, prefix = '') {
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, ent.name)
    const rel = prefix ? `${prefix}/${ent.name}` : ent.name
    out.push({ rel, abs, ent })
    if (ent.isDirectory()) walkFiles(abs, out, base, rel)
  }
  return out
}

// ── 1. Manifest + plugin package hygiene ────────────────────────────────────

async function loadParsePluginManifest() {
  const url = pathToFileURL(join(REPO, 'apps', 'desktop', 'src', 'main', 'pluginManifest.ts')).href
  try {
    const mod = await import(url)
    if (typeof mod.parsePluginManifest === 'function') return mod.parsePluginManifest
  } catch {
    /* plain node without tsx: install a tiny resolver for the one non-schema import */
  }
  try {
    registerHooks({
      resolve(specifier, context, nextResolve) {
        if (
          specifier === './pluginsStore' &&
          String(context.parentURL || '').includes('/apps/desktop/src/main/pluginManifest.ts')
        ) {
          return {
            url: 'data:text/javascript,export const pluginsRoot = (root) => String(root)',
            shortCircuit: true,
          }
        }
        return nextResolve(specifier, context)
      },
    })
    const mod = await import(url + '?selfcheck-hook=1')
    if (typeof mod.parsePluginManifest === 'function') return mod.parsePluginManifest
  } catch (err) {
    console.error('could not load pluginManifest.ts:', err)
  }
  return null
}

await check('1 plugin.json passes strict pluginManifest.parsePluginManifest', async () => {
  const raw = JSON.parse(readFileSync(join(HERE, 'plugin.json'), 'utf8'))
  const parse = await loadParsePluginManifest()
  assert.equal(typeof parse, 'function', 'parsePluginManifest must load (node --import tsx or plain node shim)')
  const manifest = parse(raw)
  assert.equal(manifest.id, 'telegram-channel')
  assert.equal(manifest.nameEn, 'Telegram Channel')
  assert.equal(manifest.version, '1.0.0')
  assert.equal(manifest.api, 2)
  assert.deepEqual(manifest.bricks, ['ui', 'i18n'])
  assert.deepEqual(manifest.permissions, ['net.https'])
  assert.ok(raw.name.length <= 80 && raw.nameEn.length <= 80)
  assert.ok(raw.description.length <= 400 && raw.descriptionEn.length <= 400)
  assert.equal(existsSync(join(HERE, 'ui', 'client.js')), true, 'ui/client.js must exist')
  assert.equal(existsSync(join(HERE, 'locales.json')), true, 'locales.json must exist')
  assert.equal(existsSync(join(HERE, 'backend.js')), true, 'backend.js must exist')
  assert.equal(existsSync(join(HERE, 'README.md')), true, 'README.md must exist')
  for (const forbidden of ['config.json', 'data', '.env', '.env.local']) {
    assert.equal(existsSync(join(HERE, forbidden)), false, `forbidden packaged path: ${forbidden}`)
  }
  const files = walkFiles(HERE)
  for (const f of files) {
    if (f.ent.isSymbolicLink()) throw new Error(`symlink in pack: ${f.rel}`)
    if (/(^|\/)\.env/.test(f.rel)) throw new Error(`env file in pack: ${f.rel}`)
  }
  const locales = JSON.parse(readFileSync(join(HERE, 'locales.json'), 'utf8'))
  assert.ok(locales.zh && locales.en, 'locales.json needs zh and en')
  assert.deepEqual(
    Object.keys(locales.zh).sort(),
    Object.keys(locales.en).sort(),
    'zh/en locale keys must match',
  )
  for (const key of ['title', 'addAccount', 'saveAndConnect', 'verifyToken', 'openBotFather', 'state.connected']) {
    assert.equal(typeof locales.zh[key], 'string', `zh.${key}`)
    assert.equal(typeof locales.en[key], 'string', `en.${key}`)
  }
  assert.ok(manifest.description.includes('Bot Token') || manifest.description.includes('Token'))
})

// ── 2. UI dry-run ───────────────────────────────────────────────────────────

await check('2 ui/client.js dry-runs and registers plugin.config for telegram-channel', async () => {
  const src = readFileSync(join(HERE, 'ui', 'client.js'), 'utf8')
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
  assert.equal(/^\s*import\s/m.test(code), false, 'client.js must not use static import')
  assert.equal(/\brequire\s*\(/.test(code), false, 'client.js must not use require')
  assert.equal(/@ant-design\/icons/.test(code), false, 'client.js must not use antd icons')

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
      Select: Object.assign(() => null, { Option: () => null }),
      Alert: 'div',
      Space: 'div',
      Tag: 'span',
      Card: 'div',
      Button: 'button',
      Input: Object.assign('input', { Password: 'input', TextArea: 'textarea' }),
      Switch: 'input',
      Spin: 'span',
      Popconfirm: 'span',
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
  const mount = new Function('React', 'antd', src)(stubReact, stubAntd)
  assert.equal(typeof mount, 'function', 'client.js must return a (ctx) => disposer function')
  const disposer = mount(ctx)
  assert.equal(typeof disposer, 'function', 'disposer required')
  const entry = registered.find((r) => r.meta?.name === 'plugin.config' && r.meta?.id === 'telegram-channel')
  assert.ok(entry, 'plugin.config seat for telegram-channel must be registered')
  assert.equal(typeof entry.comp, 'function')
  entry.comp({}) // global picker mode (no botId)
  entry.comp({ botId: 'botA' }) // bot-scoped mode
  disposer()
})

// ── Shared stubs ────────────────────────────────────────────────────────────

const TOKEN1 = '111111111:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'
const TOKEN2 = '222222222:BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB'
const TOKEN3 = '333333333:CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC'
const TOKEN1B = '111111111:DDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD'

const backendMod = await import(pathToFileURL(join(HERE, 'backend.js')).href)
const httpMod = await import(pathToFileURL(join(HERE, 'telegram', 'http.js')).href)
const { register } = backendMod
const { setTransportForTest } = httpMod

const tempRoots = []
function makeTempRoot(tag) {
  const dir = mkdtempSync(join(tmpdir(), `fatiao-telegram-${tag}-`))
  tempRoots.push(dir)
  return dir
}

function makeBridge(hostBots) {
  const state = {
    services: new Map(),
    lifecycles: [],
    adapter: null,
    openedUrls: [],
    hostCalls: [],
    hostBots,
  }
  const clone = (v) => (v && typeof v === 'object' ? { ...v } : v)
  const bridge = {
    require: async (id) => {
      assert.equal(id, 'electron')
      return {
        shell: {
          openExternal: async (url) => {
            state.openedUrls.push(String(url))
          },
        },
      }
    },
    registerService(name, fn) {
      assert.match(name, /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/, `bad service name ${name}`)
      assert.equal(state.services.has(name), false, `duplicate service ${name}`)
      state.services.set(name, fn)
    },
    registerChannel(adapter) {
      assert.ok(adapter && typeof adapter === 'object')
      assert.equal(adapter.id, 'telegram')
      state.adapter = adapter
    },
    onLifecycle(fn) {
      state.lifecycles.push(fn)
    },
    host: {
      call: async (name, args) => {
        state.hostCalls.push({ name, args })
        if (name === 'botsList') return [...state.hostBots.values()].map(clone)
        if (name === 'botGet') {
          const bot = state.hostBots.get(args?.botId)
          return bot ? clone(bot) : null
        }
        if (name === 'ensureSessionDir') {
          return {
            sessionId: args.sessionId,
            absolutePath: join(args.root || HERE, 'sessions', args.sessionId),
          }
        }
        if (name === 'setSessionTitle') return { ok: true }
        if (name === 'agentRun') return { ok: true }
        if (name === 'agentCancel') return { ok: true }
        if (name === 'channelApproval') return { handled: false }
        throw new Error(`unexpected host.call: ${name}`)
      },
    },
    channelAdapter: () => state.adapter,
  }
  return { bridge, state }
}

function runLifecycle(state, ev) {
  return (async () => {
    for (const fn of state.lifecycles) await fn(ev)
  })()
}

function makeFakeTransport() {
  const longPolls = []
  const requests = []
  const fn = async (req) => {
    const url = String(req.url || '')
    requests.push({ url, method: req.method })
    const m = /\/bot([^/]+)\/([^?]+)/.exec(url)
    const token = m ? m[1] : ''
    const method = m ? m[2] : ''
    const json = (result) => ({
      status: 200,
      headers: { 'content-type': 'application/json' },
      ok: true,
      body: Buffer.from(JSON.stringify({ ok: true, result })),
    })
    if (method === 'getMe') {
      // Unique identity per token prefix, matching Telegram's one-bot-per-token
      // semantics (the runtime takes over duplicate credentials by botUserId).
      const prefix = String(token).split(':')[0] || '0'
      return json({
        id: Number(prefix) || 1,
        is_bot: true,
        username: `demo_${prefix}_bot`,
        first_name: 'Demo',
      })
    }
    if (method === 'deleteWebhook') return json(true)
    if (method === 'getUpdates') {
      const rec = {
        url,
        token,
        signal: req.signal,
        aborted: Boolean(req.signal?.aborted),
        done: false,
      }
      longPolls.push(rec)
      return await new Promise((resolve, reject) => {
        const onAbort = () => {
          rec.aborted = true
          rec.done = true
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
        }
        if (req.signal?.aborted) {
          onAbort()
          return
        }
        req.signal?.addEventListener('abort', onAbort, { once: true })
      })
    }
    if (method === 'sendMessage' || method === 'answerCallbackQuery') {
      return json({ message_id: 1 })
    }
    if (method === 'sendChatAction' || method === 'editMessageReplyMarkup') {
      return json(true)
    }
    return { status: 404, headers: {}, ok: false, body: Buffer.from(JSON.stringify({ ok: false, error_code: 404, description: `unknown ${method}` })) }
  }
  return { transport: fn, longPolls, requests }
}

async function waitFor(predicate, label, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((r) => setTimeout(r, 20))
  }
  throw new Error(`timed out waiting for ${label}`)
}

const originalDataRootEnv = process.env.FATIAO_DATA_ROOT
let activeState = null
let activeRoot = null
let restoreTransport = null

try {
  // ── 3. Legacy migration (read-only + idempotent) ──────────────────────────

  await check('3 legacy migration copies data, imports telegram bindings, preserves legacy and is idempotent', async () => {
    const root = makeTempRoot('migration')
    activeRoot = root
    const legacyDir = join(root, 'bots', 'channels', 'telegram')
    mkdirSync(join(legacyDir, 'accounts', 'acc-1'), { recursive: true })
    writeFileSync(join(legacyDir, 'bots.json'), JSON.stringify({ version: 1, nextNum: 2, bots: [{ id: 'b1', label: 'Legacy', enabled: true, secret: { token: TOKEN1 } }] }))
    writeFileSync(join(legacyDir, 'config.json'), JSON.stringify({ enabled: true, baseUrl: 'https://api.telegram.org' }))
    writeFileSync(join(legacyDir, 'session-ids.json'), JSON.stringify({ 'botA|telegram|b1|chat:1': 'main' }))
    writeFileSync(join(legacyDir, 'rooms.json'), JSON.stringify({}))
    writeFileSync(join(legacyDir, 'outbox.json'), JSON.stringify(['legacy-entry']))
    writeFileSync(join(legacyDir, 'sync.json'), JSON.stringify({ version: 1, offsets: { b1: 42 } }))
    writeFileSync(join(legacyDir, 'state.json'), JSON.stringify({ version: 1, bots: { b1: { rateLimitedUntil: 0 } } }))
    writeFileSync(join(legacyDir, 'accounts', 'acc-1', 'meta.json'), JSON.stringify({ note: 'legacy' }))
    const legacyBindings = join(root, 'bots', 'channels', 'bindings.json')
    writeFileSync(
      legacyBindings,
      JSON.stringify({
        version: 1,
        bindings: [
          { botId: 'botA', channel: 'telegram', accountId: 'b1' },
          { botId: 'botB', channel: 'qq', accountId: 'q1' },
        ],
      }),
    )
    const legacySnapshot = new Map()
    for (const f of walkFiles(join(root, 'bots', 'channels'))) {
      if (f.ent.isFile()) legacySnapshot.set(f.rel, readFileSync(f.abs))
    }

    const { bridge, state } = makeBridge(new Map([
      ['botA', { id: 'botA', name: 'Bot A', pluginEnabled: true, progressLevel: 'off' }],
      ['botB', { id: 'botB', name: 'Bot B', pluginEnabled: true, progressLevel: 'off' }],
    ]))
    activeState = state
    register(bridge)
    const setRoot = state.services.get('setDataRoot')
    assert.equal(typeof setRoot, 'function')
    const res = await setRoot({ root })
    assert.equal(res.ok, true)
    assert.equal(res.packDataDir, join(root, 'agent', 'plugins', 'telegram-channel', 'data'))

    const packDir = res.packDataDir
    for (const name of ['bots.json', 'config.json', 'session-ids.json', 'rooms.json', 'outbox.json', 'sync.json', 'state.json']) {
      assert.equal(existsSync(join(packDir, name)), true, `migrated ${name}`)
    }
    assert.equal(existsSync(join(packDir, 'accounts', 'acc-1', 'meta.json')), true, 'accounts/ copied')
    assert.equal(existsSync(join(packDir, 'migrated-v1.json')), true, 'marker written')
    const packBindings = JSON.parse(readFileSync(join(packDir, 'bindings.json'), 'utf8'))
    assert.deepEqual(packBindings, { version: 1, bindings: [{ accountId: 'b1', botId: 'botA' }] })

    // Legacy directory + bindings.json must be byte-identical after migration.
    for (const [rel, buf] of legacySnapshot) {
      const abs = join(root, 'bots', 'channels', rel.split('/').join('/'))
      assert.equal(existsSync(abs), true, `legacy file removed: ${rel}`)
      assert.deepEqual(readFileSync(abs), buf, `legacy file mutated: ${rel}`)
    }

    // Idempotent: a second setDataRoot must not re-copy / clobber pack edits.
    writeFileSync(join(packDir, 'outbox.json'), JSON.stringify(['pack-edit']))
    rmSync(join(packDir, 'sync.json'))
    const res2 = await setRoot({ root })
    assert.equal(res2.ok, true)
    assert.deepEqual(JSON.parse(readFileSync(join(packDir, 'outbox.json'), 'utf8')), ['pack-edit'])
    assert.equal(existsSync(join(packDir, 'sync.json')), false, 'marker prevents re-copy')
  })

  // ── 4. Channel registration + service surface ─────────────────────────────

  await check('4 registerChannel exposes telegram adapter and all PORT A services', async () => {
    assert.ok(activeState.adapter, 'adapter must be registered')
    const adapter = activeState.adapter
    assert.equal(adapter.id, 'telegram')
    assert.equal(typeof adapter.promptAppendix, 'string')
    assert.ok(adapter.promptAppendix.length > 0)
    assert.equal(typeof adapter.hooks, 'object')
    for (const hook of ['beforeAgentStart', 'messageEnd', 'toolStart', 'toolEnd', 'toolResult', 'agentSettled', 'approvalPrompt', 'approvalResolved']) {
      assert.equal(typeof adapter.hooks[hook], 'function', `hook ${hook}`)
    }
    assert.equal(typeof adapter.sendFile, 'function')
    assert.equal(typeof adapter.sessionContext, 'function')
    const requiredServices = [
      'setDataRoot',
      'listBots',
      'getStatus',
      'botsAdd',
      'botsUpdate',
      'botsRemove',
      'botsSetEnabled',
      'botsReconnect',
      'botsVerify',
      'botsAllowPeer',
      'bindAccount',
      'openBotFather',
      'drainOutbox',
      'globalSet',
    ]
    for (const name of requiredServices) {
      assert.equal(activeState.services.has(name), true, `missing service ${name}`)
    }
    // openBotFather uses only our fixed URL.
    await activeState.services.get('openBotFather')({})
    assert.deepEqual(activeState.openedUrls, ['https://t.me/BotFather'])
  })

  // ── 5. Multi-account per bot, CRUD, token masking ─────────────────────────

  const fake = makeFakeTransport()
  setTransportForTest(fake.transport)
  restoreTransport = () => setTransportForTest(null)

  const hostBots = new Map([
    ['botA', { id: 'botA', name: 'Bot A', pluginEnabled: true, progressLevel: 'off' }],
    ['botB', { id: 'botB', name: 'Bot B', pluginEnabled: true, progressLevel: 'off' }],
  ])
  const hostState = makeBridge(hostBots)
  activeState = hostState.state
  register(hostState.bridge)
  const root2 = makeTempRoot('crud')
  activeRoot = root2
  const svc = (name, args) => {
    const fn = hostState.state.services.get(name)
    assert.equal(typeof fn, 'function', `service ${name} missing`)
    return fn(args)
  }

  await check('5 multi-account per Fatiao bot, CRUD and strict token masking', async () => {
    const setRes = await svc('setDataRoot', { root: root2 })
    assert.equal(setRes.ok, true)

    const hostList = await svc('listBots', {})
    assert.deepEqual(hostList.map((b) => b.id).sort(), ['botA', 'botB'])

    const a1 = await svc('botsAdd', { hostBotId: 'botA', account: { label: 'A One', token: TOKEN1, enabled: false } })
    const a2 = await svc('botsAdd', { hostBotId: 'botA', account: { label: 'A Two', token: TOKEN2, enabled: false } })
    const b1 = await svc('botsAdd', { hostBotId: 'botB', account: { label: 'B One', token: TOKEN3, enabled: false } })
    assert.ok(a1.accountId && a1.accountId !== a2.accountId)
    assert.ok(b1.accountId)
    const idA1 = a1.accountId
    const idA2 = a2.accountId
    const idB1 = b1.accountId

    const packDir = setRes.packDataDir
    const bindingsDoc = JSON.parse(readFileSync(join(packDir, 'bindings.json'), 'utf8'))
    assert.equal(bindingsDoc.bindings.filter((b) => b.botId === 'botA').length, 2, 'botA owns 2 accounts')
    assert.equal(bindingsDoc.bindings.filter((b) => b.botId === 'botB').length, 1, 'botB owns 1 account')
    assert.equal(bindingsDoc.bindings.find((b) => b.accountId === idA1)?.botId, 'botA')
    assert.equal(bindingsDoc.bindings.find((b) => b.accountId === idA2)?.botId, 'botA')
    assert.equal(bindingsDoc.bindings.find((b) => b.accountId === idB1)?.botId, 'botB')

    let statusA = await svc('getStatus', { botId: 'botA' })
    assert.equal(statusA.bots.length, 2)
    assert.equal(statusA.bots.every((b) => b.hostBotId === 'botA'), true)
    assert.equal(statusA.allBotCount, 3)
    const statusB = await svc('getStatus', { botId: 'botB' })
    assert.equal(statusB.bots.length, 1)
    assert.equal(statusB.bots[0].id, idB1)
    assertNoRawSecret([a1, a2, b1, statusA, statusB], [TOKEN1, TOKEN2, TOKEN3], 'botsAdd/getStatus')

    // Update: label + policy, then replace token. Mask must be returned, never raw.
    const upd = await svc('botsUpdate', {
      accountId: idA1,
      patch: { label: 'A One Renamed', dmPolicy: 'allowlist', allowedUserIds: '42\n@alice' },
    })
    assertNoRawSecret(upd, [TOKEN1, TOKEN2, TOKEN3], 'botsUpdate policy')
    const updToken = await svc('botsUpdate', {
      accountId: idA1,
      patch: { token: TOKEN1B },
    })
    assertNoRawSecret(updToken, [TOKEN1, TOKEN2, TOKEN3, TOKEN1B], 'botsUpdate token')
    statusA = await svc('getStatus', { botId: 'botA' })
    const rowA1 = statusA.bots.find((b) => b.id === idA1)
    assert.equal(rowA1.label, 'A One Renamed')
    assert.equal(rowA1.dmPolicy, 'allowlist')
    assert.deepEqual(rowA1.allowedUserIds, ['42', '@alice'])
    assert.equal(rowA1.hasToken, true)
    assert.match(rowA1.tokenHint, /^111111111:•+$/)
    assertNoRawSecret(statusA, [TOKEN1, TOKEN2, TOKEN3, TOKEN1B], 'getStatus after update')

    // botsList alias stays masked too.
    const listAlias = await svc('botsList', {})
    assertNoRawSecret(listAlias, [TOKEN1, TOKEN2, TOKEN3, TOKEN1B], 'botsList')

    // bindAccount moves an account to another host bot (one account -> one bot).
    const moved = await svc('bindAccount', { accountId: idA2, botId: 'botB' })
    assert.equal(moved.ok, true)
    assert.equal(moved.bindings.find((b) => b.accountId === idA2)?.botId, 'botB')
    assert.equal(moved.bindings.find((b) => b.accountId === idA1)?.botId, 'botA')
    // Move it back so lifecycle test has 2 accounts on botA.
    await svc('bindAccount', { accountId: idA2, botId: 'botA' })
  })

  // ── 6. Verify token (offline fake transport) + start/stop lifecycle ───────

  await check('6 botsVerify works offline and exposes only username, never token', async () => {
    const statusA = await svc('getStatus', { botId: 'botA' })
    const idA1 = statusA.bindings.find((b) => b.botId === 'botA')?.accountId
    assert.ok(idA1)
    const res = await svc('botsVerify', { accountId: idA1, token: TOKEN1B })
    assert.equal(res.ok, true)
    assert.equal(res.username, 'demo_111111111_bot')
    assertNoRawSecret(res, [TOKEN1, TOKEN1B, TOKEN2, TOKEN3], 'botsVerify')
    const after = await svc('getStatus', { botId: 'botA' })
    const row = after.bots.find((b) => b.id === idA1)
    assert.equal(row.username, 'demo_111111111_bot')
    assertNoRawSecret(after, [TOKEN1, TOKEN1B, TOKEN2, TOKEN3], 'getStatus after verify')
  })

  await check('7 app-ready starts pollers, bot-plugin-changed stops only that bot, bot-deleted purges only that bot', async () => {
    const statusA = await svc('getStatus', { botId: 'botA' })
    const statusB = await svc('getStatus', { botId: 'botB' })
    const idA1 = statusA.bots[0].id
    const idA2 = statusA.bots[1].id
    const idB1 = statusB.bots[0].id
    assert.equal(statusA.bots.length, 2)
    assert.equal(statusB.bots.length, 1)

    // Set a custom base URL while every account is still disabled.
    const globalRes = await svc('globalSet', { baseUrl: 'https://tg-proxy.example', enabled: true })
    assert.equal(globalRes.config.baseUrl, 'https://tg-proxy.example')
    assertNoRawSecret(globalRes, [TOKEN1, TOKEN1B, TOKEN2, TOKEN3], 'globalSet')

    // Enable all three accounts, let them connect once, then stop via before-quit
    // and prove app-ready starts them again cleanly (no leaked timers).
    await svc('botsSetEnabled', { accountId: idA1, enabled: true })
    await svc('botsSetEnabled', { accountId: idA2, enabled: true })
    await svc('botsSetEnabled', { accountId: idB1, enabled: true })
    await waitFor(() => fake.longPolls.length >= 3, 'pollers after enabling accounts')
    await runLifecycle(hostState.state, { type: 'before-quit' })
    await waitFor(() => fake.longPolls.every((p) => p.aborted), 'all polls aborted after before-quit')

    fake.longPolls.length = 0
    fake.requests.length = 0
    await runLifecycle(hostState.state, { type: 'app-ready' })
    await waitFor(() => fake.longPolls.length >= 3, 'three getUpdates long-polls after app-ready')
    assert.equal(fake.longPolls.every((p) => p.aborted === false), true)
    const pollTokens = fake.longPolls.map((p) => p.token).sort()
    assert.deepEqual(pollTokens, [TOKEN1B, TOKEN2, TOKEN3].sort())
    assert.equal(fake.requests.some((r) => r.url.startsWith('https://tg-proxy.example/bot')), true, 'custom baseUrl used')

    // Disabling the plugin on Bot A must stop Bot A's two accounts only.
    await runLifecycle(hostState.state, { type: 'bot-plugin-changed', slug: 'telegram-channel', botId: 'botA', enabled: false })
    await waitFor(
      () => fake.longPolls.filter((p) => p.token === TOKEN1B || p.token === TOKEN2).every((p) => p.aborted),
      'botA polls aborted',
    )
    const botAPolls = fake.longPolls.filter((p) => p.token === TOKEN1B || p.token === TOKEN2)
    assert.equal(botAPolls.length >= 2, true)
    assert.equal(botAPolls.every((p) => p.aborted), true, 'all Bot A pollers aborted')
    const botBPollsBefore = fake.longPolls.filter((p) => p.token === TOKEN3)
    assert.equal(botBPollsBefore.some((p) => p.aborted === false), true, 'Bot B poller must keep running')

    // bot-deleted purges Bot A accounts + bindings, leaving Bot B intact.
    hostBots.delete('botA')
    await runLifecycle(hostState.state, { type: 'bot-deleted', botId: 'botA' })
    const allAfterDelete = await svc('getStatus', {})
    assert.equal(allAfterDelete.allBotCount, 1)
    assert.equal(allAfterDelete.bots.length, 1)
    assert.equal(allAfterDelete.bots[0].id, idB1)
    const bindingsAfterDelete = await svc('getStatus', { botId: 'botB' })
    assert.deepEqual(bindingsAfterDelete.bindings.map((b) => b.accountId), [idB1])
    const remainingHostBots = await svc('listBots', {})
    assert.deepEqual(remainingHostBots.map((b) => b.id), ['botB'])
    const botBPollsAfter = fake.longPolls.filter((p) => p.token === TOKEN3)
    assert.equal(botBPollsAfter.some((p) => p.aborted === false), true, 'Bot B unaffected by Bot A delete')

    // before-quit stops every remaining poller cleanly and is idempotent.
    await runLifecycle(hostState.state, { type: 'before-quit' })
    await runLifecycle(hostState.state, { type: 'before-quit' })
    await waitFor(() => fake.longPolls.every((p) => p.aborted), 'all polls aborted on stop')
    assert.equal(fake.longPolls.filter((p) => !p.aborted).length, 0)

    // botsRemove deletes the last account + binding; raw tokens never appear.
    const removed = await svc('botsRemove', { accountId: idB1 })
    assert.equal(removed.bindings.length, 0)
    assert.equal(removed.bots.length, 0)
    assertNoRawSecret(removed, [TOKEN1B, TOKEN2, TOKEN3], 'botsRemove')
    const finalStatus = await svc('getStatus', {})
    assert.equal(finalStatus.allBotCount, 0)
  })
} finally {
  if (restoreTransport) restoreTransport()
  if (activeState) {
    try {
      await runLifecycle(activeState, { type: 'before-quit' })
    } catch {
      /* best-effort stop */
    }
  }
  if (originalDataRootEnv === undefined) delete process.env.FATIAO_DATA_ROOT
  else process.env.FATIAO_DATA_ROOT = originalDataRootEnv
  for (const dir of tempRoots) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      /* best-effort cleanup */
    }
  }
}

if (failed > 0) {
  console.error(`\ntelegram-channel backend.selfcheck: ${passed} passed, ${failed} failed`)
  for (const name of failures) console.error(`  - ${name}`)
  process.exit(1)
}
console.log(`\ntelegram-channel backend.selfcheck: ${passed} passed, ${failed} failed`)
