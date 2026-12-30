#!/usr/bin/env node
// channelPluginRegression.selfcheck — focused QA regressions for standalone
// QQ / Telegram / WeChat channel packs.
//
// Why this gate exists:
//   1. QQ hooks cached the per-session reply target for 3s keyed only by
//      sessionId and stamped by bots.json mtime. Two peers sharing a bot's
//      main chat write the same session file without touching bots.json, so a
//      fast second reply was delivered to the FIRST peer (wrong chat, wrong
//      msg_id). Reply isolation must be live from the transport session record.
//   2. Legacy migration from the old combined host store missed data users need
//      after the split: QQ's state.json / delivered.json / sessions/ transport
//      records, Telegram's sessions/, and the shared old
//      `<dataRoot>/bots/channels/sessions.json` context registry partitioned per
//      channel. It also followed symlinks into the legacy tree instead of
//      skipping them.
//   3. WeChat's lifecycle before-quit/plugin-disabled handler did not await the
//      async runtime teardown, so the host quit barrier resolved while
//      notifyStop was still in flight.
//
// Offline: temp fixtures only, fake transports, no Electron, no network.
//
// Run: node apps/desktop/scripts/channelPluginRegression.selfcheck.mjs

import assert from 'node:assert/strict'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '..', '..', '..')
const QQ = join(REPO, 'channel-plugins', 'qq-channel')
const TG = join(REPO, 'channel-plugins', 'telegram-channel')
const WX = join(REPO, 'channel-plugins', 'wechat-channel')
const importPath = (p) => import(pathToFileURL(p).href)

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

const roots = []
function mkroot(tag) {
  const dir = mkdtempSync(join(tmpdir(), tag))
  roots.push(dir)
  return dir
}

let wechatTransportReset = null
const prevDataRoot = process.env.FATIAO_DATA_ROOT

try {
  // ── 1. QQ reply isolation across two peers sharing the bot main chat ─────
  await check('QQ hooks deliver reply B to peer B even when A just settled', async () => {
    const { createHooks } = await importPath(join(QQ, 'qq', 'hooks.js'))
    const { writeSession } = await importPath(join(QQ, 'lib', 'sessionmap.js'))
    const { addBot } = await importPath(join(QQ, 'qq', 'bots.js'))
    const dir = mkroot('fatiao-qa-qq-hooks-')
    const dataRoot = mkroot('fatiao-qa-qq-root-')
    const bot = addBot(dir, {
      id: 'q1',
      label: 'QQ QA',
      enabled: true,
      appId: 'app-qa',
      appSecret: 'secret-qa',
      dmPolicy: 'open',
    })
    const sent = []
    const hooks = createHooks({
      channel: 'qq',
      dataDir: dir,
      dataRoot,
      readPackConfig: () => ({ enabled: true }),
      readChannelConfig: () => ({ enabled: true, baseUrl: 'https://api.example.test' }),
      outbound: {
        sendText: async (arg) => {
          sent.push(arg)
          return { id: 'm' }
        },
        sendMediaFile: async () => ({ id: 'f' }),
        isDeniedSendPath: () => false,
        passiveUsable: () => true,
        sendMarkdownWithKeyboard: async () => ({ id: 'k' }),
      },
      outbox: { enqueue: () => 1 },
      log: () => {},
    })
    const sid = 'main_shared_bot'
    const ctx = (peer) => ({
      api: { sessionId: sid, cwd: dataRoot },
      session: { sessionId: sid, botId: bot.id, peerKey: `u:${peer}`, chatId: peer },
      progress: 'off',
    })
    const runReply = async (peer, text, msgId) => {
      writeSession(dir, sid, {
        sessionId: sid,
        botId: bot.id,
        peerId: `u:${peer}`,
        scope: 'c2c',
        lastMsgId: msgId,
        lastInboundAt: Date.now(),
      })
      const c = ctx(peer)
      await hooks.beforeAgentStart(c)
      await hooks.messageEnd({
        ...c,
        event: { message: { role: 'assistant', content: [{ type: 'text', text }] } },
      })
      await hooks.agentSettled(c)
    }
    await runReply('peer-a', 'reply A', 'msg-a')
    await runReply('peer-b', 'reply B', 'msg-b')
    assert.equal(sent.length, 2, `expected two outbound messages, got ${sent.length}`)
    assert.equal(sent[0].peer, 'peer-a')
    assert.equal(sent[0].text, 'reply A')
    assert.equal(sent[1].peer, 'peer-b', `reply B routed to ${sent[1].peer}`)
    assert.equal(sent[1].msgId, 'msg-b', `reply B reused msgId ${sent[1].msgId}`)
    assert.equal(sent[1].text, 'reply B')
  })

  // ── 2. Legacy migration completeness + symlink safety ────────────────────
  await check('legacy migration carries transport sessions, QQ state/delivered, shared contexts per channel', async () => {
    const root = mkroot('fatiao-qa-migrate-')
    const legacyRoot = join(root, 'bots', 'channels')
    const qqLegacy = join(legacyRoot, 'qq')
    const tgLegacy = join(legacyRoot, 'telegram')
    const wxLegacy = join(legacyRoot, 'wechat')
    writeJson(join(qqLegacy, 'bots.json'), { version: 1, bots: [{ id: 'qacc', enabled: false }] })
    writeJson(join(qqLegacy, 'config.json'), { enabled: false })
    writeJson(join(qqLegacy, 'session-ids.json'), {})
    writeJson(join(qqLegacy, 'rooms.json'), {})
    writeJson(join(qqLegacy, 'outbox.json'), [])
    writeJson(join(qqLegacy, 'state.json'), { version: 1, bots: { qacc: { rateLimitedUntil: 123 } } })
    writeJson(join(qqLegacy, 'delivered.json'), { ids: ['qacc|m1'] })
    writeJson(join(qqLegacy, 'sessions', 'main_bot.json'), {
      sessionId: 'main_bot',
      botId: 'qacc',
      peerId: 'u:peer',
      lastMsgId: 'm1',
    })
    mkdirSync(join(qqLegacy, 'accounts'), { recursive: true })

    writeJson(join(tgLegacy, 'bots.json'), { version: 1, bots: [{ id: 'tacc', enabled: false }] })
    writeJson(join(tgLegacy, 'config.json'), { enabled: false })
    writeJson(join(tgLegacy, 'session-ids.json'), {})
    writeJson(join(tgLegacy, 'rooms.json'), {})
    writeJson(join(tgLegacy, 'outbox.json'), [])
    writeJson(join(tgLegacy, 'sync.json'), { version: 1, offsets: { tacc: 7 } })
    writeJson(join(tgLegacy, 'state.json'), { version: 1, bots: {} })
    writeJson(join(tgLegacy, 'sessions', 'main_bot.json'), {
      sessionId: 'main_bot',
      botId: 'tacc',
      peerId: 'chat:9',
      lastUpdateId: 7,
    })

    writeJson(join(wxLegacy, 'bots.json'), { version: 1, bots: [{ id: 'wacc', enabled: false }] })
    writeJson(join(wxLegacy, 'config.json'), { enabled: false })
    writeJson(join(wxLegacy, 'session-ids.json'), {})
    writeJson(join(wxLegacy, 'rooms.json'), {})
    writeJson(join(wxLegacy, 'outbox.json'), [])
    writeJson(join(wxLegacy, 'accounts', 'wacc', 'config.json'), { botToken: '' })

    writeJson(join(legacyRoot, 'bindings.json'), {
      version: 1,
      bindings: [
        { botId: 'botA', channel: 'qq', accountId: 'qacc' },
        { botId: 'botA', channel: 'telegram', accountId: 'tacc' },
        { botId: 'botA', channel: 'wechat', accountId: 'wacc' },
      ],
    })
    writeJson(join(legacyRoot, 'sessions.json'), {
      version: 1,
      sessions: {
        plugin_sess_bot_qq: {
          sessionId: 'plugin_sess_bot_qq',
          roomKey: 'botA|qq|qacc|u:peer',
          agentId: 'botA',
          channel: 'qq',
          botId: 'qacc',
          peerKey: 'u:peer',
          chatId: 'peer',
          chatType: 'c2c',
          lastInboundAt: 10,
        },
        plugin_sess_bot_tg: {
          sessionId: 'plugin_sess_bot_tg',
          roomKey: 'botA|telegram|tacc|chat:9',
          agentId: 'botA',
          channel: 'telegram',
          botId: 'tacc',
          peerKey: 'chat:9',
          chatId: '9',
          chatType: 'private',
          lastInboundAt: 20,
        },
        plugin_sess_bot_wx: {
          sessionId: 'plugin_sess_bot_wx',
          roomKey: 'botA|wechat|wacc|peer',
          agentId: 'botA',
          channel: 'wechat',
          botId: 'wacc',
          peerKey: 'peer',
          chatId: 'peer',
          chatType: 'direct',
          lastInboundAt: 30,
        },
      },
    })

    // A symlink inside the legacy tree must never be followed/copied.
    const outsideSecret = join(root, 'outside-secret.txt')
    writeFileSync(outsideSecret, 'TOP-SECRET-OUTSIDE-LEGACY', 'utf8')
    let symlinkCreated = false
    try {
      symlinkSync(outsideSecret, join(qqLegacy, 'accounts', 'escape.txt'))
      symlinkCreated = true
    } catch {
      /* platform without symlink support: skip only this assertion */
    }

    const qqData = join(root, 'agent', 'plugins', 'qq-channel', 'data')
    const tgData = join(root, 'agent', 'plugins', 'telegram-channel', 'data')
    const wxData = join(root, 'agent', 'plugins', 'wechat-channel', 'data')

    const { migrateLegacyQqData } = await importPath(join(QQ, 'migration.js'))
    const { migrateLegacyTelegramData } = await importPath(join(TG, 'migration.js'))
    const { migrateLegacyWechatData } = await importPath(join(WX, 'migration.js'))
    migrateLegacyQqData({ dataRoot: root, packDataDir: qqData })
    migrateLegacyTelegramData({ dataRoot: root, packDataDir: tgData })
    migrateLegacyWechatData({ dataRoot: root, packDataDir: wxData })

    // QQ state/delivered + transport sessions are carried over.
    assert.equal(existsSync(join(qqData, 'state.json')), true, 'QQ state.json not migrated')
    assert.deepEqual(readJson(join(qqData, 'state.json')).bots.qacc, { rateLimitedUntil: 123 })
    assert.equal(existsSync(join(qqData, 'delivered.json')), true, 'QQ delivered.json not migrated')
    assert.deepEqual(readJson(join(qqData, 'sessions', 'main_bot.json')).peerId, 'u:peer')
    if (symlinkCreated) {
      assert.equal(existsSync(join(qqData, 'accounts', 'escape.txt')), false, 'legacy symlink was followed into pack data')
    }

    // Telegram transport sessions are carried over; cursors too.
    assert.equal(existsSync(join(tgData, 'sessions', 'main_bot.json')), true, 'Telegram sessions/ not migrated')
    assert.equal(readJson(join(tgData, 'sessions', 'main_bot.json')).peerId, 'chat:9')
    assert.deepEqual(readJson(join(tgData, 'sync.json')).offsets, { tacc: 7 })

    // Shared legacy context registry is partitioned into each pack's sessions.json.
    assert.deepEqual(Object.keys(readJson(join(qqData, 'sessions.json')).sessions), ['plugin_sess_bot_qq'])
    assert.deepEqual(Object.keys(readJson(join(tgData, 'sessions.json')).sessions), ['plugin_sess_bot_tg'])
    assert.deepEqual(Object.keys(readJson(join(wxData, 'sessions.json')).sessions), ['plugin_sess_bot_wx'])
    assert.equal(readJson(join(qqData, 'bindings.json')).bindings[0].botId, 'botA')
    assert.equal(readJson(join(tgData, 'bindings.json')).bindings[0].botId, 'botA')
    assert.equal(readJson(join(wxData, 'bindings.json')).bindings[0].botId, 'botA')
  })

  // ── 3. WeChat lifecycle awaits async teardown before returning ───────────
  await check('WeChat before-quit lifecycle resolves only after notifyStop completes', async () => {
    const root = mkroot('fatiao-qa-wechat-lifecycle-')
    const packDir = join(root, 'agent', 'plugins', 'wechat-channel', 'data')
    writeJson(join(packDir, 'bots.json'), {
      version: 1,
      nextNum: 2,
      bots: [{ id: 'account', label: 'WX QA', enabled: true, createdAt: 1 }],
    })
    writeJson(join(packDir, 'config.json'), { enabled: true, chunkChars: 1200, chunkDelayMs: 0, maxFileMB: 20 })
    writeJson(join(packDir, 'bindings.json'), {
      version: 1,
      bindings: [{ accountId: 'account', botId: 'botA' }],
    })
    writeJson(join(packDir, 'accounts', 'account', 'config.json'), {
      botToken: 'WX_QA_TOKEN',
      accountId: 'qa-account',
      userId: 'owner',
      baseUrl: 'https://ilinkai.weixin.qq.com',
      dmPolicy: 'open',
      allowedUserIds: '',
    })

    const httpMod = await importPath(join(WX, 'wechat', 'http.js'))
    const transport = { stopStarted: 0, stopDone: 0, updateCalls: 0 }
    const jsonRes = (value) => ({
      status: 200,
      headers: { 'content-type': 'application/json' },
      ok: true,
      body: Buffer.from(JSON.stringify(value)),
    })
    httpMod.setTransportForTest(async (req) => {
      const url = String(req.url || '')
      if (url.includes('/ilink/bot/msg/notifystop')) {
        transport.stopStarted += 1
        await new Promise((r) => setTimeout(r, 60))
        transport.stopDone += 1
        return jsonRes({ ret: 0 })
      }
      if (url.includes('/ilink/bot/getupdates')) {
        transport.updateCalls += 1
        return jsonRes({ ret: 0, msgs: [], get_updates_buf: 'cursor' })
      }
      return jsonRes({ ret: 0 })
    })
    wechatTransportReset = () => httpMod.setTransportForTest(null)

    process.env.FATIAO_DATA_ROOT = root
    const services = new Map()
    const lifecycle = []
    const bridge = {
      slug: 'wechat-channel',
      host: {
        call: async (name, args) => {
          if (name === 'botsList') return [{ id: 'botA', name: 'Bot A', pluginEnabled: true }]
          if (name === 'botGet') return args?.botId === 'botA' ? { id: 'botA', name: 'Bot A', pluginEnabled: true } : null
          if (name === 'channelApproval') return { handled: false }
          if (name === 'ensureSessionDir') return { sessionId: args?.sessionId }
          if (name === 'agentRun') return { ok: true }
          if (name === 'agentCancel') return { ok: true }
          if (name === 'setSessionTitle') return { ok: true }
          return null
        },
      },
      require: async () => ({ shell: { openExternal: async () => true } }),
      registerService: (name, fn) => services.set(name, fn),
      registerChannel: () => {},
      onLifecycle: (fn) => lifecycle.push(fn),
    }
    const backend = await import(`${pathToFileURL(join(WX, 'backend.js')).href}?qa=${Date.now()}`)
    const dispose = backend.register(bridge)
    try {
      for (const fn of lifecycle) await fn({ type: 'app-ready' })
      // Wait until a poll round has started so the account is live.
      const deadline = Date.now() + 2000
      while (transport.updateCalls === 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 10))
      }
      assert.ok(transport.updateCalls > 0, 'wechat account poller never started')
      for (const fn of lifecycle) await fn({ type: 'before-quit' })
      assert.equal(transport.stopStarted, 1, `notifyStop not started (${transport.stopStarted})`)
      assert.equal(
        transport.stopDone,
        1,
        'before-quit lifecycle resolved before notifyStop finished (teardown was not awaited)',
      )
    } finally {
      try {
        await dispose()
      } catch {
        /* best-effort */
      }
    }
  })
} finally {
  if (wechatTransportReset) {
    try {
      wechatTransportReset()
    } catch {
      /* ignore */
    }
  }
  if (prevDataRoot === undefined) delete process.env.FATIAO_DATA_ROOT
  else process.env.FATIAO_DATA_ROOT = prevDataRoot
  for (const dir of roots) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
}

console.log(`\nchannelPluginRegression: ${passed} passed, ${failed} failed`)
if (failed > 0) {
  for (const f of failures) console.error('  ' + f)
  process.exit(1)
}
