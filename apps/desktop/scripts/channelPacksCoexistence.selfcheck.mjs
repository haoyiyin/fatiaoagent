// channelPacksCoexistence.selfcheck -- multiple channel PLUGINS in one process.
//
// External IM channels are standalone Community Market plugins (Lane 1A). The
// host holds no protocol code; each pack registers a protocol-agnostic adapter
// through `bridge.registerChannel`. This file is the cross-pack gate:
//
//   1. two/three packs register channels in the same process;
//   2. a pack that registers an already-claimed channel id is refused (no silent
//      hijack of another pack's delivery path);
//   3. `agentBridge` routes each session's prompt appendix, hooks and
//      `channel.send_file` to exactly the adapter for its own channel;
//   4. unloading one pack disposes exactly its adapter; the others stay live;
//   5. an invalid id / adapter shape fails closed.
//
// Offline: temp data root, no host, no network, no real transport.
//
// Run: node --import tsx apps/desktop/scripts/channelPacksCoexistence.selfcheck.mjs

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const MAIN = resolve(HERE, '..', 'src', 'main')
const load = (rel) => import(pathToFileURL(join(MAIN, rel)).href)

const hostBridge = await load('plugins/hostBridge.ts')
const agentBridge = await load('bots/channels/agentBridge.ts')
const botStore = await load('bots/store.ts')
const { withAgentSessionId } = await load('agent/runContext.ts')
const { getTool, unregister } = await load('tools/registry.ts')

const PACKS = {
  'qq-channel': 'qq',
  'telegram-channel': 'telegram',
  'wechat-channel': 'wechat',
}
const CHANNELS = Object.values(PACKS)

let pass = 0
let fail = 0
const failures = []
async function check(name, fn) {
  try {
    await fn()
    pass += 1
    console.log(`ok - ${name}`)
  } catch (err) {
    fail += 1
    failures.push(name)
    console.error(`FAIL - ${name}: ${err instanceof Error ? err.message : String(err)}`)
  }
}

const root = mkdtempSync(join(tmpdir(), 'fatiao-channels-coexist-'))
process.env.FATIAO_DATA_ROOT = root
agentBridge.setChannelBridgeDataRoot(() => root)
botStore.ensureDefaultBot(root)
botStore.createBot(root, { id: 'bot-coexist', name: 'Coexist Bot' })

/** Per-channel delivery capture: nothing may leak into a sibling channel. */
const delivered = { qq: [], telegram: [], wechat: [] }
const sentFiles = { qq: [], telegram: [], wechat: [] }
const bridges = {}
const live = new Map()

function makeAdapter(channel) {
  return {
    id: channel,
    promptAppendix: `CHANNEL_APPENDIX_${channel}`,
    hooks: {
      beforeAgentStart() {
        delivered[channel].push({ kind: 'beforeAgentStart' })
      },
      messageEnd(ctx) {
        delivered[channel].push({ kind: 'messageEnd', ctx })
      },
      agentSettled() {
        delivered[channel].push({ kind: 'agentSettled' })
      },
      approvalPrompt(ctx) {
        delivered[channel].push({ kind: 'approvalPrompt', ctx })
      },
      approvalResolved(ctx) {
        delivered[channel].push({ kind: 'approvalResolved', ctx })
      },
    },
    async sendFile(args, ctx) {
      sentFiles[channel].push({ args, ctx })
      return { channel, ok: true }
    },
  }
}

function channelContext(channel, sessionId = `plugin_sess_coexist_${channel}`) {
  return {
    sessionId,
    context: {
      sessionId,
      channel,
      chatId: `chat-${channel}`,
      botId: 'acc1',
      callerId: 'user-1',
      peerId: `peer-${channel}`,
      agentId: 'bot-coexist',
      lastInboundAt: Date.now(),
    },
  }
}

// ── registration ────────────────────────────────────────────────────────────

await check('1 three packs register three channel adapters in one process', () => {
  for (const [slug, channel] of Object.entries(PACKS)) {
    const backend = hostBridge.createHostBridge(slug, null)
    backend.registerChannel(makeAdapter(channel))
    bridges[slug] = backend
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
  for (const channel of CHANNELS) {
    assert.equal(hostBridge.getRegisteredChannelAdapter(channel)?.id, channel)
    assert.equal(hostBridge.getRegisteredChannelAdapter(channel)?.promptAppendix, `CHANNEL_APPENDIX_${channel}`)
  }
  assert.equal(hostBridge.getRegisteredChannelAdapter('slack'), undefined)
})

await check('2 a second pack claiming the same channel id is refused', async () => {
  const rogue = hostBridge.createHostBridge('rogue-channel', null)
  assert.throws(
    () => rogue.registerChannel(makeAdapter('qq')),
    /already registered by pack 'qq-channel'/,
  )
  assert.equal(hostBridge.getRegisteredChannelAdapter('qq')?.id, 'qq')
  await hostBridge.disposePackBackend('rogue-channel')
  assert.equal(hostBridge.listRegisteredChannelAdapters().length, 3)
})

await check('3 an invalid id / adapter shape fails closed', () => {
  const backend = bridges['telegram-channel']
  for (const bad of ['', 'QQ', 'has space', '../escape', 'x'.repeat(40)]) {
    assert.throws(() => backend.registerChannel({ id: bad }), /invalid channel id/)
  }
  assert.throws(() => backend.registerChannel(null), /requires an adapter object/)
  assert.throws(
    () => backend.registerChannel({ id: 'telegram', hooks: 'nope' }),
    /hooks must be an object/,
  )
  assert.throws(
    () => backend.registerChannel({ id: 'telegram', sendFile: 'nope' }),
    /sendFile must be a function/,
  )
  assert.equal(hostBridge.getRegisteredChannelAdapter('telegram')?.id, 'telegram')
})

// ── routing ─────────────────────────────────────────────────────────────────

await check('4 each channel run delivers only to its own adapter', async () => {
  for (const channel of CHANNELS) {
    const { sessionId, context } = channelContext(channel)
    const token = agentBridge.beginActiveChannelContext(sessionId, context)
    live.set(channel, { sessionId, token })
    assert.equal(
      agentBridge.channelPromptAppendixForSession(sessionId),
      `CHANNEL_APPENDIX_${channel}`,
    )
    const observer = agentBridge.createChannelRunObserver({
      sessionId,
      botId: 'bot-coexist',
      cwd: root,
    })
    assert.equal(observer.active, true)
    assert.equal(observer.channel, channel)
    await observer.onBeforeStart()
    observer.onEvent({
      sessionId,
      runId: `run-${channel}`,
      kind: 'assistant_text',
      text: `FINAL-${channel}`,
      ts: 1,
    })
    await observer.onSettled()
  }

  for (const channel of CHANNELS) {
    const final = delivered[channel].filter(
      (row) =>
        row.kind === 'messageEnd' &&
        JSON.stringify(row.ctx.event.message.content).includes(`FINAL-${channel}`),
    )
    assert.equal(final.length, 1, `${channel}: its final reply was not delivered exactly once`)
    const kinds = delivered[channel].filter((row) => row.kind !== 'approvalPrompt' && row.kind !== 'approvalResolved')
    assert.deepEqual(kinds.map((row) => row.kind), ['beforeAgentStart', 'messageEnd', 'agentSettled'])
    for (const other of CHANNELS) {
      if (other === channel) continue
      assert.equal(
        delivered[other].some((row) => JSON.stringify(row).includes(`FINAL-${channel}`)),
        false,
        `${channel} leaked into ${other}`,
      )
    }
  }
})

await check('5 approval events reach only the session channel', async () => {
  const channel = 'wechat'
  const { sessionId } = live.get(channel)
  const observer = agentBridge.createChannelRunObserver({
    sessionId,
    botId: 'bot-coexist',
    cwd: root,
  })
  delivered.wechat.length = 0
  delivered.qq.length = 0
  delivered.telegram.length = 0
  observer.onEvent({
    sessionId,
    runId: 'approval-run',
    kind: 'approval_request',
    ts: 1,
    approvalRequest: {
      requestId: 'req-multi-1',
      toolName: 'bash',
      title: 'Run',
      command: 'ls',
      allowSession: true,
      allowPermanent: true,
      expiresAt: Date.now() + 60_000,
    },
  })
  await observer.onSettled()
  assert.ok(delivered.wechat.some((row) => row.kind === 'approvalPrompt'))
  assert.equal(delivered.qq.length, 0)
  assert.equal(delivered.telegram.length, 0)
})

await check('6 channel.send_file routes to the matching channel adapter', async () => {
  agentBridge.registerChannelTools()
  const def = getTool('channel.send_file')
  assert.ok(def, 'channel.send_file not registered')
  for (const channel of CHANNELS) {
    const { sessionId } = live.get(channel)
    sentFiles[channel].length = 0
    const res = await withAgentSessionId(sessionId, () =>
      def.fn({ path: `/tmp/${channel}.txt`, caption: channel }),
    )
    assert.equal(res.ok, true)
    assert.equal(res.value.channel, channel)
    assert.ok(sentFiles[channel].some((row) => row.ctx.sessionId === sessionId))
    for (const other of CHANNELS) {
      if (other === channel) continue
      assert.equal(
        sentFiles[other].some((row) => row.ctx.sessionId === sessionId),
        false,
        `${channel} leaked into ${other}`,
      )
    }
  }
})

// ── disposal ────────────────────────────────────────────────────────────────

await check('7 unloading one pack disposes exactly its adapter', async () => {
  for (const [channel, token] of live) {
    const { sessionId } = token
    if (channel === 'telegram') continue
    agentBridge.endActiveChannelContext(sessionId, token.token)
  }
  await hostBridge.disposePackBackend('telegram-channel')
  assert.equal(hostBridge.getRegisteredChannelAdapter('telegram'), undefined)
  assert.ok(hostBridge.getRegisteredChannelAdapter('qq'))
  assert.ok(hostBridge.getRegisteredChannelAdapter('wechat'))
  const left = hostBridge
    .listRegisteredChannelAdapters()
    .map((row) => row.slug)
    .sort()
  assert.deepEqual(left, ['qq-channel', 'wechat-channel'])
})

await check('8 a disposed channel no longer routes or sends', async () => {
  const { sessionId } = live.get('telegram')
  const def = getTool('channel.send_file')
  sentFiles.telegram.length = 0
  const res = await withAgentSessionId(sessionId, () => def.fn({ path: '/tmp/x.txt' }))
  assert.equal(res.ok, false)
  assert.equal(sentFiles.telegram.length, 0)
  assert.equal(agentBridge.channelPromptAppendixForSession(sessionId), '')
})

await check('9 dispose is idempotent and leaves the registry empty', async () => {
  await hostBridge.disposePackBackend('qq-channel')
  await hostBridge.disposePackBackend('wechat-channel')
  await hostBridge.disposePackBackend('telegram-channel')
  assert.deepEqual(hostBridge.listRegisteredChannelAdapters(), [])
})

for (const [channel, token] of live) {
  agentBridge.endActiveChannelContext(token.sessionId, token.token)
}
unregister('channel.send_file')
rmSync(root, { recursive: true, force: true })

console.log(`\nchannelPacksCoexistence: ${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
