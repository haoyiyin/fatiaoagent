#!/usr/bin/env node
// channelPluginsE2E.selfcheck.mjs — real host ↔ standalone channel-plugin E2E.
//
// Why this gate exists: qq-channel / telegram-channel / wechat-channel are
// standalone Community Market packs, not bundled host features. Their manifests,
// UI bundles, legacy migration, adapter registration, per-bot switches and
// lifecycle cleanup must work through the REAL host wiring (pluginManifest →
// pluginsStore → pluginRuntime → hostBridge → agentBridge → bots/store), while
// no channel pack may leak back into the desktop/WebUI installers or the old
// host channel directories. This runs fully offline against a temp dataRoot.
//
// Run: node --import tsx apps/desktop/scripts/channelPluginsE2E.selfcheck.mjs

import assert from 'node:assert/strict'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const DESKTOP = resolve(HERE, '..')
const REPO = resolve(DESKTOP, '..', '..')
const MAIN = resolve(DESKTOP, 'src', 'main')
const CHANNEL_PLUGINS = join(REPO, 'channel-plugins')
const load = (rel) => import(pathToFileURL(join(MAIN, rel)).href)

const PLUGINS = [
  { slug: 'qq-channel', channel: 'qq' },
  { slug: 'telegram-channel', channel: 'telegram' },
  { slug: 'wechat-channel', channel: 'wechat' },
]
const SLUGS = PLUGINS.map((p) => p.slug)
const CHANNELS = PLUGINS.map((p) => p.channel)

let passed = 0
let failed = 0
const failures = []

async function check(name, fn) {
  try {
    await fn()
    passed += 1
    console.log(`PASS  ${name}`)
  } catch (err) {
    failed += 1
    const message = err instanceof Error ? err.message : String(err)
    failures.push(`${name}: ${message}`)
    console.error(`FAIL  ${name} — ${message}`)
  }
}

function writeJson(file, value) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}

function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'))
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

function copyPackTree(srcDir, destDir) {
  mkdirSync(destDir, { recursive: true })
  for (const ent of readdirSync(srcDir, { withFileTypes: true })) {
    if (ent.name === 'backend.selfcheck.mjs') continue
    const src = join(srcDir, ent.name)
    const dst = join(destDir, ent.name)
    const st = lstatSync(src)
    if (st.isSymbolicLink()) throw new Error(`symlinks forbidden in pack: ${src}`)
    if (st.isDirectory()) {
      copyPackTree(src, dst)
    } else if (st.isFile()) {
      mkdirSync(dirname(dst), { recursive: true })
      writeFileSync(dst, readFileSync(src))
    }
  }
}

function withTimeout(promise, ms, label) {
  let timer
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`timed out waiting for ${label}`)), ms)
      if (typeof timer.unref === 'function') timer.unref()
    }),
  ])
}

const previousEnvRoot = process.env.FATIAO_DATA_ROOT
const tempRoot = mkdtempSync(join(tmpdir(), 'fatiao-channel-plugins-e2e-'))
const dataRoot = join(tempRoot, 'data-root')
const loadedSlugs = new Set()
let hostBridge = null
let pluginRuntime = null
let purgeJobs = null
let agentBridge = null
let botStore = null
let pluginsStore = null
let channelContextTokens = []

try {
  const hostBridgeMod = await load('plugins/hostBridge.ts')
  const pluginRuntimeMod = await load('pluginRuntime.ts')
  const purgeJobsMod = await load('pluginHost/purgeJobs.ts')
  const agentBridgeMod = await load('bots/channels/agentBridge.ts')
  const botStoreMod = await load('bots/store.ts')
  const pluginsStoreMod = await load('pluginsStore.ts')
  const pluginManifestMod = await load('pluginManifest.ts')
  const validateClientJsMod = await load('validateClientJs.ts')
  hostBridge = hostBridgeMod
  pluginRuntime = pluginRuntimeMod
  purgeJobs = purgeJobsMod
  agentBridge = agentBridgeMod
  botStore = botStoreMod
  pluginsStore = pluginsStoreMod
  const { parsePluginManifest } = pluginManifestMod
  const { validateClientJs } = validateClientJsMod

  // ── 1. installer / retired-host exclusion guards ──────────────────────────

  await check('1a resources/plugins ships none of the standalone channel packs or agents', () => {
    const shipped = new Set(readdirSync(join(DESKTOP, 'resources', 'plugins')))
    for (const slug of [...SLUGS, 'agents']) {
      assert.equal(shipped.has(slug), false, `resources/plugins must not ship ${slug}`)
    }
  })

  await check('1b desktop/WebUI packaging manifests never reference channel-plugins', () => {
    for (const rel of [
      'apps/desktop/electron-builder.yml',
      'apps/desktop/electron-builder.arm64.yml',
      'deploy/linux/Dockerfile',
    ]) {
      const file = join(REPO, rel)
      assert.equal(existsSync(file), true, `missing ${rel}`)
      assert.equal(readFileSync(file, 'utf8').includes('channel-plugins'), false, `${rel} references channel-plugins`)
    }
  })

  await check('1c retired host channel directories/modules are gone', () => {
    const entries = new Set(readdirSync(join(MAIN, 'bots', 'channels')))
    for (const gone of ['qq', 'telegram', 'wechat', 'manager.ts', 'ipc.ts', 'staticChannels.ts']) {
      assert.equal(entries.has(gone), false, `bots/channels must not contain ${gone}`)
    }
  })

  // ── 2. real manifest + UI validation for every standalone pack ────────────

  await check('2 manifests + ui/client.js validate and no config/data is committed', () => {
    for (const slug of SLUGS) {
      const dir = join(CHANNEL_PLUGINS, slug)
      const raw = readJson(join(dir, 'plugin.json'))
      const parsed = parsePluginManifest(raw)
      assert.equal(parsed.id, slug)
      assert.equal(parsed.api, 2)
      assert.ok(parsed.description.length <= 400, `${slug} zh description too long`)
      assert.ok(parsed.descriptionEn.length <= 400, `${slug} en description too long`)
      assert.equal(existsSync(join(dir, 'config.json')), false, `${slug} must not commit config.json`)
      assert.equal(existsSync(join(dir, 'data')), false, `${slug} must not commit data/`)
      const clientPath = join(dir, 'ui', 'client.js')
      assert.equal(existsSync(clientPath), true, `${slug} missing ui/client.js`)
      validateClientJs(readFileSync(clientPath, 'utf8'))
    }
    const wechat = parsePluginManifest(readJson(join(CHANNEL_PLUGINS, 'wechat-channel', 'plugin.json')))
    assert.ok(wechat.description.includes('Fatiao Bot'), 'wechat description should use Fatiao Bot')
    assert.equal(wechat.description.includes('FatBot'), false, 'wechat description still has FatBot typo')
  })

  // ── 3. fixtures: two real host bots + legacy channel data ─────────────────

  process.env.FATIAO_DATA_ROOT = dataRoot
  botStore.ensureDefaultBot(dataRoot)
  botStore.createBot(dataRoot, { id: 'botB', name: 'Bot B' })

  const SECRETS = [
    'QQ_SECRET_DEFAULT_DO_NOT_LEAK',
    'QQ_SECRET_SECOND_DO_NOT_LEAK',
    'QQ_SECRET_BOTB_DO_NOT_LEAK',
    '111111:TG_TOKEN_DEFAULT_DO_NOT_LEAK',
    'TG_TOKEN_DEFAULT_DO_NOT_LEAK',
    '222222:TG_TOKEN_BOTB_DO_NOT_LEAK',
    'TG_TOKEN_BOTB_DO_NOT_LEAK',
    'WX_TOKEN_DEFAULT_DO_NOT_LEAK_0123456789',
  ]

  const legacyRoot = join(dataRoot, 'bots', 'channels')
  const qqLegacy = join(legacyRoot, 'qq')
  const tgLegacy = join(legacyRoot, 'telegram')
  const wxLegacy = join(legacyRoot, 'wechat')

  mkdirSync(join(qqLegacy, 'accounts', 'qq-default'), { recursive: true })
  mkdirSync(join(qqLegacy, 'accounts', 'qq-second'), { recursive: true })
  mkdirSync(join(qqLegacy, 'accounts', 'qq-botb'), { recursive: true })
  writeJson(join(qqLegacy, 'bots.json'), {
    version: 1,
    bots: [
      { id: 'qq-default', label: 'QQ Default', enabled: false, appId: '100001', appSecret: SECRETS[0], dmPolicy: 'allowlist', allowedUserIds: ['u1'], groupPolicy: 'mention', createdAt: 1 },
      { id: 'qq-second', label: 'QQ Second', enabled: false, appId: '100002', appSecret: SECRETS[1], dmPolicy: 'allowlist', allowedUserIds: ['u2'], groupPolicy: 'mention', createdAt: 2 },
      { id: 'qq-botb', label: 'QQ BotB', enabled: false, appId: '100003', appSecret: SECRETS[2], dmPolicy: 'allowlist', allowedUserIds: ['u3'], groupPolicy: 'mention', createdAt: 3 },
    ],
  })
  writeJson(join(qqLegacy, 'config.json'), { enabled: false, baseUrl: 'https://api.bot.qq.com' })
  writeJson(join(qqLegacy, 'session-ids.json'), { 'default|qq|qq-default|u:1': 'plugin_sess_legacy_qq' })
  writeJson(join(qqLegacy, 'rooms.json'), { 'default|qq|qq-default|u:1': 1 })
  writeJson(join(qqLegacy, 'outbox.json'), [])
  writeJson(join(qqLegacy, 'accounts', 'qq-default', 'prefs.json'), { theme: 'dark' })

  mkdirSync(join(tgLegacy, 'accounts', 'b1'), { recursive: true })
  writeJson(join(tgLegacy, 'bots.json'), {
    version: 1,
    nextNum: 3,
    bots: [
      { id: 'b1', label: 'TG Default', enabled: false, secret: { token: SECRETS[3] } },
      { id: 'b2', label: 'TG BotB', enabled: false, secret: { token: SECRETS[5] } },
    ],
  })
  writeJson(join(tgLegacy, 'config.json'), { enabled: false, baseUrl: 'https://api.telegram.org' })
  writeJson(join(tgLegacy, 'session-ids.json'), { 'default|telegram|b1|chat:1': 'plugin_sess_legacy_tg' })
  writeJson(join(tgLegacy, 'rooms.json'), {})
  writeJson(join(tgLegacy, 'outbox.json'), [])
  writeJson(join(tgLegacy, 'sync.json'), { version: 1, offsets: { b1: 42 } })
  writeJson(join(tgLegacy, 'state.json'), { version: 1, bots: { b1: { rateLimitedUntil: 0 } } })
  writeJson(join(tgLegacy, 'accounts', 'b1', 'meta.json'), { note: 'legacy' })

  mkdirSync(join(wxLegacy, 'accounts', 'account', 'sessions'), { recursive: true })
  mkdirSync(join(wxLegacy, 'accounts', 'w2'), { recursive: true })
  writeJson(join(wxLegacy, 'bots.json'), {
    version: 1,
    nextNum: 3,
    bots: [
      { id: 'account', label: 'WeChat Default', enabled: false, accountId: 'ilink_bot_legacy', userId: 'wxid_default', createdAt: 111 },
      { id: 'w2', label: 'WeChat BotB', enabled: false, accountId: 'ilink_bot_2', userId: 'wxid_2', createdAt: 222 },
    ],
  })
  writeJson(join(wxLegacy, 'config.json'), { enabled: false, chunkChars: 1200, chunkDelayMs: 800, maxFileMB: 20, botAgent: '' })
  writeJson(join(wxLegacy, 'session-ids.json'), { 'default|wechat|account|wxid_peer': 'plugin_sess_legacy_wx' })
  writeJson(join(wxLegacy, 'rooms.json'), { 'default|wechat|account|wxid_peer': 1 })
  writeJson(join(wxLegacy, 'outbox.json'), [])
  writeJson(join(wxLegacy, 'accounts', 'account', 'config.json'), {
    botToken: SECRETS[7],
    accountId: 'ilink_bot_legacy',
    userId: 'wxid_default',
    baseUrl: 'https://ilinkai.weixin.qq.com',
    dmPolicy: 'allowlist',
    allowedUserIds: 'wxid_peer',
  })
  writeJson(join(wxLegacy, 'accounts', 'account', 'state.json'), { pausedUntil: 0, lastError: '', lastErrorAt: 0 })
  writeJson(join(wxLegacy, 'accounts', 'account', 'sync.json'), { getUpdatesBuf: 'cursor-legacy' })
  writeJson(join(wxLegacy, 'accounts', 'account', 'delivered.json'), { ids: ['account:wxid_peer:m1'] })
  writeJson(join(wxLegacy, 'accounts', 'account', 'sessions', 'plugin_sess_legacy_wx.json'), {
    sessionId: 'plugin_sess_legacy_wx',
    peerId: 'wxid_peer',
  })
  writeJson(join(wxLegacy, 'accounts', 'w2', 'config.json'), {
    accountId: 'ilink_bot_2',
    userId: 'wxid_2',
    baseUrl: 'https://ilinkai.weixin.qq.com',
    dmPolicy: 'allowlist',
    allowedUserIds: '',
  })
  writeJson(join(wxLegacy, 'accounts', 'w2', 'state.json'), { pausedUntil: 0, lastError: '', lastErrorAt: 0 })
  writeJson(join(legacyRoot, 'bindings.json'), {
    version: 1,
    bindings: [
      { botId: 'default', channel: 'qq', accountId: 'qq-default' },
      { botId: 'default', channel: 'telegram', accountId: 'b1' },
      { botId: 'default', channel: 'wechat', accountId: 'account' },
    ],
  })
  const legacyBefore = snapshotDir(legacyRoot)

  // ── 4. Community-Market-style pack install into the temp dataRoot ─────────

  await check('4 packs copy into agent/plugins without backend.selfcheck.mjs', () => {
    for (const slug of SLUGS) {
      const dest = join(dataRoot, 'agent', 'plugins', slug)
      copyPackTree(join(CHANNEL_PLUGINS, slug), dest)
      assert.equal(existsSync(join(dest, 'plugin.json')), true, `${slug} plugin.json missing`)
      assert.equal(existsSync(join(dest, 'backend.js')), true, `${slug} backend.js missing`)
      assert.equal(existsSync(join(dest, 'backend.selfcheck.mjs')), false, `${slug} copied backend.selfcheck.mjs`)
    }
  })

  // ── 5. Real host boot: dataRoot wiring + real host services + load all 3 ──

  purgeJobs.setAutomationsDataRoot(dataRoot)
  agentBridge.setChannelBridgeDataRoot(() => dataRoot)
  await pluginRuntime.provideHostServices()
  for (const slug of SLUGS) {
    await pluginRuntime.loadPackBackend(join(dataRoot, 'agent', 'plugins', slug), slug, dataRoot)
    loadedSlugs.add(slug)
  }

  await check('5a all three adapters register concurrently through loadPackBackend', () => {
    for (const { slug, channel } of PLUGINS) {
      const adapter = hostBridge.getRegisteredChannelAdapter(channel)
      assert.ok(adapter, `${channel} adapter not registered`)
      assert.equal(adapter.id, channel)
      assert.equal(typeof adapter.promptAppendix, 'string')
      assert.ok(adapter.promptAppendix.trim().length > 0, `${channel} promptAppendix empty`)
      assert.equal(typeof adapter.hooks, 'object')
      assert.equal(typeof adapter.sendFile, 'function')
      assert.equal(typeof adapter.sessionContext, 'function')
      assert.ok(hostBridge.activePackBackends.has(slug), `${slug} backend not active`)
    }
    const registered = hostBridge
      .listRegisteredChannelAdapters()
      .map((row) => `${row.slug}:${row.adapter.id}`)
      .sort()
    assert.deepEqual(registered, [
      'qq-channel:qq',
      'telegram-channel:telegram',
      'wechat-channel:wechat',
    ])
  })

  await check('5b channelPromptAppendixForSession resolves for qq/telegram/wechat sessions', () => {
    for (const { channel } of PLUGINS) {
      const sessionId = `plugin_sess_e2e_${channel}`
      const token = agentBridge.beginActiveChannelContext(sessionId, {
        sessionId,
        channel,
        chatId: `chat-${channel}`,
        botId: 'account',
        callerId: 'user-1',
        peerId: `peer-${channel}`,
        agentId: 'default',
        lastInboundAt: Date.now(),
      })
      channelContextTokens.push([sessionId, token])
      const appendix = agentBridge.channelPromptAppendixForSession(sessionId)
      assert.ok(appendix.trim().length > 0, `${channel} session appendix empty`)
      assert.equal(appendix, hostBridge.getRegisteredChannelAdapter(channel).promptAppendix)
    }
  })

  await check('5c legacy data migrated read-only into pack data dirs', () => {
    for (const slug of SLUGS) {
      const packData = join(dataRoot, 'agent', 'plugins', slug, 'data')
      for (const name of ['migrated-v1.json', 'bindings.json', 'bots.json', 'config.json', 'session-ids.json', 'rooms.json', 'outbox.json']) {
        assert.equal(existsSync(join(packData, name)), true, `${slug} missing migrated ${name}`)
      }
    }
    assert.deepEqual(readJson(join(dataRoot, 'agent', 'plugins', 'qq-channel', 'data', 'bindings.json')), {
      version: 1,
      bindings: [{ accountId: 'qq-default', botId: 'default' }],
    })
    assert.deepEqual(readJson(join(dataRoot, 'agent', 'plugins', 'telegram-channel', 'data', 'bindings.json')), {
      version: 1,
      bindings: [{ accountId: 'b1', botId: 'default' }],
    })
    assert.deepEqual(readJson(join(dataRoot, 'agent', 'plugins', 'wechat-channel', 'data', 'bindings.json')), {
      version: 1,
      bindings: [{ accountId: 'account', botId: 'default' }],
    })
    assert.equal(existsSync(legacyRoot), true, 'legacy bots/channels must still exist')
    assert.deepEqual(snapshotDir(legacyRoot), legacyBefore, 'legacy bots/channels was mutated')
  })

  await check('5d listBots returns both host bots with safe metadata + pluginEnabled=true', async () => {
    for (const { slug } of PLUGINS) {
      const bots = await hostBridge.invokePluginService(slug, 'listBots', {})
      assert.ok(Array.isArray(bots), `${slug} listBots not array`)
      const byId = new Map(bots.map((b) => [b.id, b]))
      for (const id of ['default', 'botB']) {
        const bot = byId.get(id)
        assert.ok(bot, `${slug} listBots missing ${id}`)
        assert.equal(typeof bot.name, 'string')
        assert.ok(bot.name.length > 0)
        assert.equal(bot.pluginEnabled, true, `${slug} ${id} should be enabled`)
        for (const key of Object.keys(bot)) {
          assert.ok(
            ['id', 'name', 'locale', 'progressLevel', 'pluginEnabled'].includes(key),
            `${slug} listBots leaked unexpected field ${key}`,
          )
        }
      }
      const raw = JSON.stringify(bots)
      for (const secret of SECRETS) assert.equal(raw.includes(secret), false, `${slug} listBots leaked secret`)
    }
  })

  await check('5e getStatus(default) is migrated/bound and never exposes raw secrets', async () => {
    const qqStatus = await hostBridge.invokePluginService('qq-channel', 'getStatus', { botId: 'default' })
    assert.ok(qqStatus.bindings.some((b) => b.botId === 'default' && b.accountId === 'qq-default'))
    const qqBot = qqStatus.bots.find((b) => b.id === 'qq-default')
    assert.ok(qqBot, 'qq default account missing from status')
    assert.equal(qqBot.hostBotId, 'default')
    assert.equal(qqBot.bound, true)
    assert.equal(qqBot.hostBotEnabled, true)

    const tgStatus = await hostBridge.invokePluginService('telegram-channel', 'getStatus', { botId: 'default' })
    assert.ok(tgStatus.bindings.some((b) => b.botId === 'default' && b.accountId === 'b1'))
    const tgBot = tgStatus.bots.find((b) => b.id === 'b1')
    assert.ok(tgBot, 'telegram default account missing from status')
    assert.equal(tgBot.hostBotId, 'default')
    assert.equal(tgBot.bound, true)
    assert.equal(tgBot.hostBotEnabled, true)

    const wxStatus = await hostBridge.invokePluginService('wechat-channel', 'getStatus', { botId: 'default' })
    assert.ok(wxStatus.bindings.some((b) => b.botId === 'default' && b.accountId === 'account'))
    const wxBot = wxStatus.bots.find((b) => b.id === 'account')
    assert.ok(wxBot, 'wechat default account missing from status')
    assert.equal(wxBot.hostBotId, 'default')
    assert.equal(wxBot.bound, true)
    assert.equal(wxBot.hostBotEnabled, true)

    const all = JSON.stringify([qqStatus, tgStatus, wxStatus])
    for (const secret of SECRETS) assert.equal(all.includes(secret), false, `getStatus leaked ${secret}`)
  })

  // ── 6. multi-account per bot + one host bot across all three channels ─────

  await check('6 multi-account per bot + botB works on qq/telegram/wechat simultaneously', async () => {
    await hostBridge.invokePluginService('qq-channel', 'bindAccount', { accountId: 'qq-second', botId: 'default' })
    await hostBridge.invokePluginService('qq-channel', 'bindAccount', { accountId: 'qq-botb', botId: 'botB' })
    await hostBridge.invokePluginService('telegram-channel', 'bindAccount', { accountId: 'b2', botId: 'botB' })
    await hostBridge.invokePluginService('wechat-channel', 'bindAccount', { accountId: 'w2', botId: 'botB' })

    const qqBindings = readJson(join(dataRoot, 'agent', 'plugins', 'qq-channel', 'data', 'bindings.json')).bindings
    assert.deepEqual(
      qqBindings.filter((b) => b.botId === 'default').map((b) => b.accountId).sort(),
      ['qq-default', 'qq-second'],
      'default must own two QQ accounts',
    )
    assert.deepEqual(
      qqBindings.filter((b) => b.botId === 'botB').map((b) => b.accountId),
      ['qq-botb'],
    )

    const tgDefaults = await hostBridge.invokePluginService('telegram-channel', 'getStatus', { botId: 'default' })
    const tgBotB = await hostBridge.invokePluginService('telegram-channel', 'getStatus', { botId: 'botB' })
    assert.ok(tgDefaults.bots.some((b) => b.id === 'b1' && b.hostBotId === 'default'))
    assert.ok(tgBotB.bots.some((b) => b.id === 'b2' && b.hostBotId === 'botB' && b.bound === true))

    const qqBotB = await hostBridge.invokePluginService('qq-channel', 'getStatus', { botId: 'botB' })
    assert.ok(qqBotB.bots.some((b) => b.id === 'qq-botb' && b.hostBotId === 'botB' && b.bound === true))

    const wxBotB = await hostBridge.invokePluginService('wechat-channel', 'getStatus', { botId: 'botB' })
    assert.ok(wxBotB.bots.some((b) => b.id === 'w2' && b.hostBotId === 'botB' && b.bound === true))
  })

  // ── 7. per-bot disable keeps the backend alive for another bot ─────────────

  await check('7 disabling qq-channel on botB keeps backend loaded and default working', async () => {
    const entry = hostBridge.activePackBackends.get('qq-channel')
    assert.ok(entry, 'qq-channel backend missing before disable')
    let resolveChanged
    const changed = new Promise((resolveEvent) => {
      resolveChanged = resolveEvent
    })
    const probe = (ev) => {
      if (ev?.type === 'bot-plugin-changed' && ev.slug === 'qq-channel' && ev.botId === 'botB') {
        resolveChanged(ev)
      }
    }
    entry.lifecycle.push(probe)
    try {
      pluginsStore.setPluginEnabled(dataRoot, 'qq-channel', false, 'botB')
      const ev = await withTimeout(changed, 3000, 'bot-plugin-changed queue flush')
      assert.equal(ev.enabled, false)
    } finally {
      const idx = entry.lifecycle.indexOf(probe)
      if (idx >= 0) entry.lifecycle.splice(idx, 1)
    }
    assert.equal(hostBridge.activePackBackends.has('qq-channel'), true, 'backend must stay loaded')
    assert.equal(hostBridge.getRegisteredChannelAdapter('qq')?.id, 'qq')
    assert.equal(pluginsStore.isPluginEnabledForBot(dataRoot, 'qq-channel', 'botB'), false)
    assert.equal(pluginsStore.isPluginEnabledForBot(dataRoot, 'qq-channel', 'default'), true)

    const bots = await hostBridge.invokePluginService('qq-channel', 'listBots', {})
    const byId = new Map(bots.map((b) => [b.id, b]))
    assert.equal(byId.get('botB')?.pluginEnabled, false)
    assert.equal(byId.get('default')?.pluginEnabled, true)

    const status = await hostBridge.invokePluginService('qq-channel', 'getStatus', { botId: 'default' })
    assert.ok(status.bots.some((b) => b.id === 'qq-default' && b.hostBotId === 'default'))
    assert.ok(status.bots.some((b) => b.id === 'qq-second' && b.hostBotId === 'default'))
  })

  // ── 8. bot-deleted purges botB bindings everywhere, default survives ──────

  await check('8 bot-deleted purges botB bindings across all three plugins, preserving default', async () => {
    await hostBridge.emitHostLifecycle({ type: 'bot-deleted', botId: 'botB' })

    for (const slug of SLUGS) {
      const packData = join(dataRoot, 'agent', 'plugins', slug, 'data')
      const bindings = readJson(join(packData, 'bindings.json')).bindings
      assert.equal(bindings.some((b) => b.botId === 'botB'), false, `${slug} kept botB binding`)
      assert.ok(bindings.some((b) => b.botId === 'default'), `${slug} lost default binding`)
    }
    const qqBindings = readJson(join(dataRoot, 'agent', 'plugins', 'qq-channel', 'data', 'bindings.json')).bindings
    assert.deepEqual(qqBindings.filter((b) => b.botId === 'default').map((b) => b.accountId).sort(), ['qq-default', 'qq-second'])
    assert.deepEqual(readJson(join(dataRoot, 'agent', 'plugins', 'telegram-channel', 'data', 'bindings.json')).bindings, [
      { accountId: 'b1', botId: 'default' },
    ])
    assert.deepEqual(readJson(join(dataRoot, 'agent', 'plugins', 'wechat-channel', 'data', 'bindings.json')).bindings, [
      { accountId: 'account', botId: 'default' },
    ])

    const qqBots = readJson(join(dataRoot, 'agent', 'plugins', 'qq-channel', 'data', 'bots.json')).bots
    assert.equal(qqBots.some((b) => b.id === 'qq-botb'), false)
    assert.ok(qqBots.some((b) => b.id === 'qq-default'))
    const tgBots = readJson(join(dataRoot, 'agent', 'plugins', 'telegram-channel', 'data', 'bots.json')).bots
    assert.equal(tgBots.some((b) => b.id === 'b2'), false)
    assert.ok(tgBots.some((b) => b.id === 'b1'))
    const wxBots = readJson(join(dataRoot, 'agent', 'plugins', 'wechat-channel', 'data', 'bots.json')).bots
    assert.equal(wxBots.some((b) => b.id === 'w2'), false)
    assert.ok(wxBots.some((b) => b.id === 'account'))

    assert.deepEqual(snapshotDir(legacyRoot), legacyBefore, 'legacy bots/channels changed during lifecycle purge')
  })

  // ── 9. dispose unloads all adapters cleanly ───────────────────────────────

  await check('9 disposePackBackend unregisters all three adapters cleanly', async () => {
    for (const slug of SLUGS) {
      await hostBridge.disposePackBackend(slug)
      loadedSlugs.delete(slug)
      assert.equal(hostBridge.activePackBackends.has(slug), false, `${slug} backend still active`)
    }
    for (const { channel } of PLUGINS) {
      assert.equal(hostBridge.getRegisteredChannelAdapter(channel), undefined, `${channel} adapter still registered`)
    }
    assert.equal(hostBridge.listRegisteredChannelAdapters().length, 0)
    for (const [sessionId] of channelContextTokens) {
      assert.equal(agentBridge.channelPromptAppendixForSession(sessionId), '')
    }
  })
} finally {
  for (const [sessionId, token] of channelContextTokens) {
    try {
      agentBridge?.endActiveChannelContext(sessionId, token)
    } catch {
      /* ignore */
    }
  }
  if (hostBridge) {
    for (const slug of [...loadedSlugs]) {
      try {
        await hostBridge.disposePackBackend(slug)
      } catch {
        /* ignore */
      }
    }
    try {
      hostBridge.clearRegisteredChannelAdaptersForTest()
    } catch {
      /* ignore */
    }
  }
  if (previousEnvRoot === undefined) delete process.env.FATIAO_DATA_ROOT
  else process.env.FATIAO_DATA_ROOT = previousEnvRoot
  try {
    rmSync(tempRoot, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
}

console.log(`\nchannelPluginsE2E.selfcheck: ${passed} passed, ${failed} failed`)
if (failed > 0) {
  for (const failure of failures) console.error('  ' + failure)
  process.exitCode = 1
}
