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
//      skipping them. Users who already had migrated-v1.json exited before the
//      new data/contexts were imported, so they need one additive repair pass
//      that never replays bindings, overwrites newer data, or resurrects
//      deleted/disabled accounts; null/malformed session stores must stay safe.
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

  // ── 2b. Already-migrated users get one additive repair pass ──────────────
  await check('already-migrated repair fills only missing data for all packs, preserving newer/deleted/disabled state', async () => {
    const { migrateLegacyQqData } = await importPath(join(QQ, 'migration.js'))
    const { migrateLegacyTelegramData } = await importPath(join(TG, 'migration.js'))
    const { migrateLegacyWechatData } = await importPath(join(WX, 'migration.js'))
    const migrators = {
      qq: migrateLegacyQqData,
      telegram: migrateLegacyTelegramData,
      wechat: migrateLegacyWechatData,
    }
    const slugFor = { qq: 'qq-channel', telegram: 'telegram-channel', wechat: 'wechat-channel' }

    for (const channel of ['qq', 'telegram', 'wechat']) {
      const root = mkroot(`fatiao-qa-repair-${channel}-`)
      const legacyRoot = join(root, 'bots', 'channels')
      const legacyDir = join(legacyRoot, channel)
      const pack = join(root, 'agent', 'plugins', slugFor[channel], 'data')

      writeJson(join(legacyDir, 'bots.json'), {
        version: 1,
        bots: [
          { id: 'active', enabled: true },
          { id: 'off', enabled: true },
          { id: 'gone', enabled: true },
        ],
      })
      writeJson(join(legacyDir, 'config.json'), { enabled: true, marker: 'legacy-config' })
      writeJson(join(legacyDir, 'session-ids.json'), {
        [`botA|${channel}|active|peer`]: 'sid-active-legacy',
        [`botA|${channel}|gone|peer`]: 'sid-gone-legacy',
      })
      writeJson(join(legacyDir, 'rooms.json'), {
        [`botA|${channel}|active|peer`]: 1,
        [`botA|${channel}|gone|peer`]: 2,
      })
      writeJson(join(legacyDir, 'outbox.json'), [{ marker: 'legacy-outbox' }])
      if (channel === 'qq') {
        writeJson(join(legacyDir, 'state.json'), {
          version: 1,
          bots: {
            active: { rateLimitedUntil: 1 },
            gone: { rateLimitedUntil: 2 },
            off: { rateLimitedUntil: 3 },
          },
        })
        writeJson(join(legacyDir, 'delivered.json'), { ids: ['active|m1', 'gone|m2', 'off|m3'] })
      }
      if (channel === 'telegram') {
        writeJson(join(legacyDir, 'sync.json'), { version: 1, offsets: { active: 10, gone: 20, off: 30 } })
        writeJson(join(legacyDir, 'state.json'), {
          version: 1,
          bots: {
            active: { rateLimitedUntil: 1 },
            gone: { rateLimitedUntil: 2 },
            off: { rateLimitedUntil: 3 },
          },
        })
        writeJson(join(legacyDir, 'delivered.json'), { ids: ['active|m1', 'gone|m2', 'off|m3'] })
      }
      if (channel === 'wechat') {
        writeJson(join(legacyDir, 'accounts.json'), [{ id: 'active' }, { id: 'gone' }, { id: 'off' }])
      }
      if (channel === 'qq' || channel === 'telegram') {
        for (const id of ['active', 'gone', 'off']) {
          writeJson(join(legacyDir, 'sessions', `${id}.json`), {
            sessionId: id,
            botId: id,
            peerId: `u:${id}`,
          })
        }
      }
      for (const id of ['active', 'gone', 'off']) {
        writeJson(join(legacyDir, 'accounts', id, 'config.json'), { token: `legacy-${id}` })
        writeJson(join(legacyDir, 'accounts', id, 'new.json'), { only: `${id}-new` })
      }
      writeJson(join(legacyDir, 'accounts', 'active', 'existing.json'), { value: 'legacy-existing' })
      writeJson(join(legacyRoot, 'bindings.json'), {
        version: 1,
        bindings: [
          { channel, botId: 'botA', accountId: 'active' },
          { channel, botId: 'botA', accountId: 'gone' },
          { channel, botId: 'botA', accountId: 'off' },
        ],
      })
      writeJson(join(legacyRoot, 'sessions.json'), {
        version: 1,
        sessions: {
          plugin_sess_existing: {
            sessionId: 'plugin_sess_existing',
            channel,
            botId: 'active',
            agentId: 'botA',
            peerKey: 'u:old',
            lastInboundAt: 1,
          },
          plugin_sess_dup: {
            sessionId: 'plugin_sess_dup',
            channel,
            botId: 'active',
            agentId: 'botA',
            peerKey: 'u:old-dup',
            lastInboundAt: 2,
          },
          plugin_sess_new_active: {
            sessionId: 'plugin_sess_new_active',
            channel,
            botId: 'active',
            agentId: 'botA',
            peerKey: 'u:new',
            lastInboundAt: 3,
          },
          plugin_sess_new_gone: {
            sessionId: 'plugin_sess_new_gone',
            channel,
            botId: 'gone',
            agentId: 'botA',
            peerKey: 'u:gone',
            lastInboundAt: 4,
          },
          plugin_sess_new_off: {
            sessionId: 'plugin_sess_new_off',
            channel,
            botId: 'off',
            agentId: 'botA',
            peerKey: 'u:off',
            lastInboundAt: 5,
          },
          plugin_sess_new_other: {
            sessionId: 'plugin_sess_new_other',
            channel: 'other',
            botId: 'active',
            agentId: 'botA',
            peerKey: 'u:other',
            lastInboundAt: 6,
          },
        },
      })

      // Pre-existing pack state from the older migration, with user changes.
      writeJson(join(pack, 'migrated-v1.json'), {
        version: 1,
        migratedAt: 111,
        legacyPresent: true,
        copied: ['bots.json', 'config.json'],
        importedBindings: 1,
      })
      writeJson(join(pack, 'bots.json'), {
        version: 1,
        bots: [
          { id: 'active', enabled: true },
          { id: 'off', enabled: false },
        ],
      })
      writeJson(join(pack, 'config.json'), { enabled: false, marker: 'current-config' })
      writeJson(join(pack, 'bindings.json'), {
        version: 1,
        bindings: [{ accountId: 'active', botId: 'botZ' }],
      })
      writeJson(join(pack, 'session-ids.json'), { [`botA|${channel}|active|peer`]: 'current-sid' })
      writeJson(join(pack, 'rooms.json'), { [`botA|${channel}|active|peer`]: 99 })
      writeJson(join(pack, 'outbox.json'), [{ marker: 'current-outbox' }])
      writeJson(join(pack, 'sessions.json'), {
        version: 1,
        sessions: {
          plugin_sess_existing: {
            sessionId: 'plugin_sess_existing',
            channel,
            botId: 'active',
            agentId: 'botA',
            peerKey: 'u:current',
            lastInboundAt: 99,
            marker: 'current',
          },
          plugin_sess_dup: {
            sessionId: 'plugin_sess_dup',
            channel,
            botId: 'active',
            agentId: 'botA',
            peerKey: 'u:current-dup',
            lastInboundAt: 100,
            marker: 'current-dup',
          },
        },
      })
      writeJson(join(pack, 'accounts', 'active', 'existing.json'), { value: 'current-existing' })

      const markerBefore = readFileSync(join(pack, 'migrated-v1.json'))
      const res = migrators[channel]({ dataRoot: root, packDataDir: pack })
      assert.equal(res.skipped, false, `${channel}: repair skipped`)
      assert.equal(res.repaired, true, `${channel}: not a repair pass`)
      assert.equal(res.importedBindings, 0, `${channel}: replay of legacy bindings`)
      assert.equal(res.importedContexts, 1, `${channel}: expected one missing context`)

      // Existing marker is preserved verbatim.
      assert.deepEqual(
        readFileSync(join(pack, 'migrated-v1.json')),
        markerBefore,
        `${channel}: migrated-v1 marker rewritten`,
      )
      assert.equal(existsSync(join(pack, 'migrated-v1-repair.json')), true, `${channel}: repair marker missing`)

      // Newer pack data wins; bindings are never replayed.
      assert.deepEqual(readJson(join(pack, 'config.json')), { enabled: false, marker: 'current-config' })
      assert.deepEqual(readJson(join(pack, 'bindings.json')), {
        version: 1,
        bindings: [{ accountId: 'active', botId: 'botZ' }],
      })
      assert.deepEqual(readJson(join(pack, 'bots.json')), {
        version: 1,
        bots: [
          { id: 'active', enabled: true },
          { id: 'off', enabled: false },
        ],
      })
      assert.deepEqual(readJson(join(pack, 'outbox.json')), [{ marker: 'current-outbox' }])
      assert.equal(readJson(join(pack, 'rooms.json'))[`botA|${channel}|active|peer`], 99)

      const sessions = readJson(join(pack, 'sessions.json')).sessions
      assert.equal(sessions.plugin_sess_existing.marker, 'current', `${channel}: newer context overwritten`)
      assert.equal(sessions.plugin_sess_dup.marker, 'current-dup', `${channel}: duplicate context overwritten`)
      assert.ok(sessions.plugin_sess_new_active, `${channel}: missing active context not imported`)
      assert.equal(sessions.plugin_sess_new_gone, undefined, `${channel}: deleted account context imported`)
      assert.equal(sessions.plugin_sess_new_off, undefined, `${channel}: disabled bot context imported`)
      assert.equal(sessions.plugin_sess_new_other, undefined, `${channel}: other channel context imported`)

      // Account data: fill gaps for active only, never resurrect removed/disabled.
      assert.deepEqual(readJson(join(pack, 'accounts', 'active', 'existing.json')), {
        value: 'current-existing',
      })
      assert.deepEqual(readJson(join(pack, 'accounts', 'active', 'new.json')), { only: 'active-new' })
      assert.equal(existsSync(join(pack, 'accounts', 'gone')), false, `${channel}: deleted account re-added`)
      assert.equal(existsSync(join(pack, 'accounts', 'off')), false, `${channel}: disabled account re-added`)

      if (channel === 'qq' || channel === 'telegram') {
        for (const id of ['gone', 'off']) {
          assert.equal(
            existsSync(join(pack, 'sessions', `${id}.json`)),
            false,
            `${channel}: session for ${id} re-added`,
          )
        }
        assert.equal(existsSync(join(pack, 'sessions', 'active.json')), true, `${channel}: active session missing`)
        assert.deepEqual(Object.keys(readJson(join(pack, 'state.json')).bots), ['active'])
      }
      if (channel === 'telegram') {
        assert.deepEqual(readJson(join(pack, 'sync.json')), { version: 1, offsets: { active: 10 } })
        assert.deepEqual(readJson(join(pack, 'delivered.json')).ids, ['active|m1'])
      }
      if (channel === 'qq') {
        assert.deepEqual(readJson(join(pack, 'delivered.json')), { ids: ['active|m1'] })
      }
      if (channel === 'wechat') {
        assert.deepEqual(readJson(join(pack, 'accounts.json')), [{ id: 'active' }])
        assert.deepEqual(readJson(join(pack, 'accounts', 'active', 'config.json')), {
          token: 'legacy-active',
        })
      }

      // One-time: a later call is a no-op even if repaired data disappears or
      // legacy grows a new context.
      writeJson(join(legacyRoot, 'sessions.json'), {
        version: 1,
        sessions: {
          plugin_sess_after_repair: {
            sessionId: 'plugin_sess_after_repair',
            channel,
            botId: 'active',
            agentId: 'botA',
            peerKey: 'u:after',
            lastInboundAt: 7,
          },
        },
      })
      rmSync(join(pack, 'accounts', 'active', 'new.json'))
      const res2 = migrators[channel]({ dataRoot: root, packDataDir: pack })
      assert.equal(res2.skipped, true, `${channel}: second call was not a no-op`)
      assert.equal(
        existsSync(join(pack, 'accounts', 'active', 'new.json')),
        false,
        `${channel}: repair re-copied on second call`,
      )
      assert.equal(
        readJson(join(pack, 'sessions.json')).sessions.plugin_sess_after_repair,
        undefined,
        `${channel}: contexts re-imported on second call`,
      )
      assert.deepEqual(readFileSync(join(pack, 'migrated-v1.json')), markerBefore)
    }
  })

  // ── 2c. Malformed / null session stores stay fail-closed ─────────────────
  await check('sessions:null or malformed current/legacy stores never crash or overwrite current data', async () => {
    const { migrateLegacyQqData } = await importPath(join(QQ, 'migration.js'))
    const { migrateLegacyTelegramData } = await importPath(join(TG, 'migration.js'))
    const { migrateLegacyWechatData } = await importPath(join(WX, 'migration.js'))
    const migrators = {
      qq: migrateLegacyQqData,
      telegram: migrateLegacyTelegramData,
      wechat: migrateLegacyWechatData,
    }
    const slugFor = { qq: 'qq-channel', telegram: 'telegram-channel', wechat: 'wechat-channel' }

    for (const channel of ['qq', 'telegram', 'wechat']) {
      const makeContext = (sid) => ({
        sessionId: sid,
        channel,
        botId: 'active',
        agentId: 'botA',
        peerKey: 'u:ctx',
        lastInboundAt: 1,
      })

      for (const [tag, raw, markerPresent] of [
        ['null-fresh', '{"version":1,"sessions":null}\n', false],
        ['invalid-fresh', '{broken-json', false],
        ['null-repair', '{"version":1,"sessions":null}\n', true],
        ['invalid-repair', '{broken-json', true],
      ]) {
        const root = mkroot(`fatiao-qa-sesscur-${channel}-${tag}-`)
        const legacyRoot = join(root, 'bots', 'channels')
        const legacyDir = join(legacyRoot, channel)
        const pack = join(root, 'agent', 'plugins', slugFor[channel], 'data')
        const sid = `plugin_sess_${channel}_valid`
        writeJson(join(legacyDir, 'bots.json'), { version: 1, bots: [{ id: 'active', enabled: true }] })
        writeJson(join(legacyRoot, 'sessions.json'), { version: 1, sessions: { [sid]: makeContext(sid) } })
        mkdirSync(pack, { recursive: true })
        writeFileSync(join(pack, 'sessions.json'), raw, 'utf8')
        if (markerPresent) {
          writeJson(join(pack, 'migrated-v1.json'), { version: 1, migratedAt: 1 })
          writeJson(join(pack, 'bots.json'), { version: 1, bots: [{ id: 'active', enabled: true }] })
        }
        assert.doesNotThrow(
          () => migrators[channel]({ dataRoot: root, packDataDir: pack }),
          `${channel}/${tag}: migration crashed on malformed current sessions`,
        )
        assert.equal(
          readFileSync(join(pack, 'sessions.json'), 'utf8'),
          raw,
          `${channel}/${tag}: malformed current sessions overwritten`,
        )
      }

      for (const [tag, raw] of [
        ['null', '{"version":1,"sessions":null}'],
        ['invalid', '{broken-json'],
      ]) {
        const root = mkroot(`fatiao-qa-sesslegacy-${channel}-${tag}-`)
        const legacyRoot = join(root, 'bots', 'channels')
        const legacyDir = join(legacyRoot, channel)
        const pack = join(root, 'agent', 'plugins', slugFor[channel], 'data')
        mkdirSync(legacyDir, { recursive: true })
        writeFileSync(join(legacyRoot, 'sessions.json'), raw, 'utf8')
        assert.doesNotThrow(
          () => migrators[channel]({ dataRoot: root, packDataDir: pack }),
          `${channel}/legacy-${tag}: migration crashed on malformed legacy sessions`,
        )
        assert.equal(
          existsSync(join(pack, 'sessions.json')),
          false,
          `${channel}/legacy-${tag}: malformed legacy sessions materialised`,
        )
      }

      if (channel === 'telegram') {
        const root = mkroot('fatiao-qa-sess-tg-channel-')
        const legacyRoot = join(root, 'bots', 'channels')
        const legacyDir = join(legacyRoot, 'telegram')
        const pack = join(root, 'agent', 'plugins', slugFor[channel], 'data')
        mkdirSync(legacyDir, { recursive: true })
        writeFileSync(join(legacyDir, 'sessions.json'), '{"version":1,"sessions":null}', 'utf8')
        assert.doesNotThrow(
          () => migrators[channel]({ dataRoot: root, packDataDir: pack }),
          'telegram: migration crashed on channel sessions:null',
        )
        assert.equal(
          existsSync(join(pack, 'sessions.json')),
          false,
          'telegram: malformed channel sessions file was copied',
        )
      }
    }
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
