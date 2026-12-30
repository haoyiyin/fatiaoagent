#!/usr/bin/env node
// agentBridge.selfcheck — the host channel-plugin <-> agent loop bridge.
//
// Run: node --import tsx apps/desktop/src/main/bots/channels/agentBridge.selfcheck.mjs
//
// WHY THIS GATE EXISTS
//   External IM channels are standalone packs now (Lane 1A): they publish a
//   protocol-agnostic adapter through `bridge.registerChannel`. The host must
//   drive that adapter's outbound hooks (beforeAgentStart, messageSent, tool
//   facts, approval prompts/results, agentSettled), expose its prompt appendix
//   and route `channel.send_file` WITHOUT knowing QQ / Telegram / WeChat.
//
// Covers:
//   1. no adapter → inert observer, empty appendix, send_file refusal;
//   2. a registered adapter is resolved by channel id and its hooks fire in
//      strict order with the exact payloads (progress stays 'off');
//   3. `retry_reset` clears buffered partial text so retries never double-send;
//   4. `onSettled()` is idempotent;
//   5. desktop runs on a shared Bot main chat stay inert unless a live channel
//      context token exists;
//   6. `channel.send_file` routes to the adapter's `sendFile`, resolves relative
//      paths against the session workspace, and refuses a desktop session;
//   7. approvalPrompt / approvalResolved reach the adapter;
//   8. a non-main session context can come from the adapter's `sessionContext`;
//   9. disposing the pack unregisters its channel adapter.

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const bridge = await import(pathToFileURL(join(HERE, 'agentBridge.ts')).href)
const hostBridge = await import(
  pathToFileURL(join(HERE, '..', '..', 'plugins', 'hostBridge.ts')).href
)
const botStore = await import(pathToFileURL(join(HERE, '..', 'store.ts')).href)
const { withAgentSessionId } = await import(
  pathToFileURL(join(HERE, '..', '..', 'agent', 'runContext.ts')).href
)
const { getTool, unregister } = await import(
  pathToFileURL(join(HERE, '..', '..', 'tools', 'registry.ts')).href
)

let pass = 0
let fail = 0
const failures = []
async function check(name, fn) {
  try {
    await fn()
    pass++
    console.log(`ok - ${name}`)
  } catch (error) {
    fail++
    failures.push(name)
    console.error(`FAIL - ${name}: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`)
  }
}

const roots = []
function mkroot(tag) {
  const dir = mkdtempSync(join(tmpdir(), tag))
  roots.push(dir)
  return dir
}

const root = mkroot('fatiao-agentbridge-')
process.env.FATIAO_DATA_ROOT = root
bridge.setChannelBridgeDataRoot(() => root)
botStore.ensureDefaultBot(root)
botStore.createBot(root, { id: 'bot-fake-1', name: 'Fake Bot' })

const order = []
const calls = []
const adapter = {
  id: 'fakechan',
  promptAppendix: 'FAKE_CHANNEL_APPENDIX',
  hooks: {
    beforeAgentStart(ctx) {
      order.push('beforeAgentStart')
      calls.push({ hook: 'beforeAgentStart', ctx })
    },
    async messageEnd(ctx) {
      order.push('messageEnd')
      calls.push({ hook: 'messageEnd', ctx })
    },
    async toolStart(ctx) {
      order.push('toolStart')
      calls.push({ hook: 'toolStart', ctx })
    },
    async toolEnd(ctx) {
      order.push('toolEnd')
      calls.push({ hook: 'toolEnd', ctx })
    },
    async toolResult(ctx) {
      order.push('toolResult')
      calls.push({ hook: 'toolResult', ctx })
    },
    async agentSettled(ctx) {
      order.push('agentSettled')
      calls.push({ hook: 'agentSettled', ctx })
    },
    async approvalPrompt(ctx) {
      order.push('approvalPrompt')
      calls.push({ hook: 'approvalPrompt', ctx })
    },
    async approvalResolved(ctx) {
      order.push('approvalResolved')
      calls.push({ hook: 'approvalResolved', ctx })
    },
  },
  async sendFile(args, ctx) {
    order.push('send-file')
    calls.push({ hook: 'send-file', args, ctx })
    return { sent: true, args, ctx }
  },
}

const SID = 'plugin_sess_bot_fake000000000001'
const BOT_ID = 'bot-fake-1'
const channelCtx = {
  roomKey: `${BOT_ID}|fakechan|acc1|peer-1`,
  agentId: BOT_ID,
  channel: 'fakechan',
  botId: 'acc1',
  peerKey: 'peer-1',
  chatId: 'chat-1',
  messageThreadId: 0,
  chatType: 'c2c',
  sessionId: SID,
  lastInboundAt: Date.now(),
}

let pack = null

// ── A. no adapter registered ────────────────────────────────────────────────
await check('A1 no registered adapter → inert observer, empty appendix, send_file refusal', async () => {
  const token = bridge.beginActiveChannelContext(SID, channelCtx)
  try {
    assert.equal(bridge.channelPromptAppendixForSession(SID), '')
    assert.equal(bridge.channelPromptAppendixForSession('desktop-1'), '')
    const obs = bridge.createChannelRunObserver({ sessionId: SID, botId: BOT_ID })
    assert.equal(obs.active, false)
    assert.equal(obs.channel, '')
    assert.equal(obs.promptAppendix, '')
    const def = getTool('channel.send_file')
    assert.ok(def === undefined, 'send_file should not be registered before registerChannelTools')
  } finally {
    bridge.endActiveChannelContext(SID, token)
  }
})

// ── B. register the mock pack adapter ───────────────────────────────────────
pack = hostBridge.createHostBridge('fake-chan-pack', null)
pack.registerChannel(adapter)

await check('B1 a registered adapter supplies the prompt appendix via the live context', () => {
  const token = bridge.beginActiveChannelContext(SID, channelCtx)
  try {
    assert.equal(bridge.channelPromptAppendixForSession(SID), 'FAKE_CHANNEL_APPENDIX')
    assert.equal(bridge.channelPromptAppendixForSession(SID, BOT_ID), 'FAKE_CHANNEL_APPENDIX')
  } finally {
    bridge.endActiveChannelContext(SID, token)
  }
})

let firstObserver
await check('B2 hooks fire in strict order and carry the exact payloads', async () => {
  const token = bridge.beginActiveChannelContext(SID, channelCtx)
  try {
    order.length = 0
    calls.length = 0
    const obs = bridge.createChannelRunObserver({ sessionId: SID, botId: BOT_ID, cwd: root })
    firstObserver = obs
    assert.equal(obs.active, true)
    assert.equal(obs.channel, 'fakechan')
    assert.equal(obs.promptAppendix, 'FAKE_CHANNEL_APPENDIX')
    await obs.onBeforeStart()
    obs.onEvent({ sessionId: SID, runId: 'r1', kind: 'assistant_text', text: '先看看', ts: 1 })
    obs.onEvent({
      sessionId: SID,
      runId: 'r1',
      kind: 'tool_start',
      ts: 2,
      call: { toolCallId: 'tc1', name: 'bash', args: { cmd: 'ls' } },
    })
    obs.onEvent({
      sessionId: SID,
      runId: 'r1',
      kind: 'tool_end',
      ts: 3,
      call: { toolCallId: 'tc1', name: 'bash', args: { cmd: 'ls' } },
      ok: true,
      result: 'ok',
    })
    obs.onEvent({ sessionId: SID, runId: 'r1', kind: 'assistant_text', text: '最终回答', ts: 4 })
    await obs.onSettled()

    assert.deepEqual(order, [
      'beforeAgentStart',
      'messageEnd',
      'toolStart',
      'toolEnd',
      'toolResult',
      'messageEnd',
      'agentSettled',
    ])

    const before = calls[0]
    assert.equal(before.hook, 'beforeAgentStart')
    // The retired host registry reported 'off' for every bot: external channels
    // only deliver the final result unless a record opts into progress.
    assert.equal(before.ctx.progress, 'off')
    assert.equal(before.ctx.agent.id, BOT_ID)
    assert.equal(before.ctx.agent.name, 'Fake Bot')
    assert.equal(before.ctx.api.seat, 'host')
    assert.equal(before.ctx.api.cwd, root)
    assert.equal(before.ctx.api.sessionId, SID)
    assert.equal(before.ctx.session.sessionId, SID)
    assert.equal(before.ctx.session.botId, 'acc1')
    assert.equal(before.ctx.session.peerKey, 'peer-1')

    const interim = calls[1]
    assert.equal(interim.hook, 'messageEnd')
    const interimContent = interim.ctx.event.message.content
    assert.equal(interimContent[0].type, 'text')
    assert.equal(interimContent[0].text, '先看看')
    assert.equal(interimContent[1].type, 'toolCall')
    assert.equal(interimContent[1].id, 'tc1')
    assert.equal(interimContent[1].name, 'bash')
    assert.deepEqual(interimContent[1].arguments, { cmd: 'ls' })

    assert.equal(calls[2].hook, 'toolStart')
    assert.equal(calls[2].ctx.event.toolName, 'bash')
    assert.deepEqual(calls[2].ctx.event.args, { cmd: 'ls' })

    assert.equal(calls[3].hook, 'toolEnd')
    assert.equal(calls[3].ctx.event.toolName, 'bash')
    assert.equal(calls[3].ctx.event.isError, false)
    assert.equal(calls[3].ctx.event.result, 'ok')

    assert.equal(calls[4].hook, 'toolResult')
    assert.equal(calls[4].ctx.event.toolName, 'bash')
    assert.equal(calls[4].ctx.event.isError, false)
    assert.equal(calls[4].ctx.event.content, 'ok')
    assert.equal(calls[4].ctx.event.details, 'ok')

    const final = calls[5]
    assert.equal(final.hook, 'messageEnd')
    assert.equal(final.ctx.event.message.content.length, 1)
    assert.equal(final.ctx.event.message.content[0].type, 'text')
    assert.equal(final.ctx.event.message.content[0].text, '最终回答')

    assert.equal(calls[6].hook, 'agentSettled')
  } finally {
    bridge.endActiveChannelContext(SID, token)
  }
})

await check('B3 artifact.import tool_start args reach toolResult with unwrapped content', async () => {
  const token = bridge.beginActiveChannelContext(SID, channelCtx)
  try {
    order.length = 0
    calls.length = 0
    const obs = bridge.createChannelRunObserver({ sessionId: SID, botId: BOT_ID, cwd: root })
    const content = [{ type: 'text', text: 'Imported /tmp/report.pdf' }]
    obs.onEvent({
      sessionId: SID,
      runId: 'r-art',
      kind: 'tool_start',
      ts: 21,
      call: { toolCallId: 'tc-art', name: 'artifact.import', args: { path: '/tmp/report.pdf' } },
    })
    obs.onEvent({
      sessionId: SID,
      runId: 'r-art',
      kind: 'tool_end',
      ts: 22,
      call: { toolCallId: 'tc-art', name: 'artifact.import' },
      ok: true,
      result: { content },
    })
    await obs.onSettled()
    const resultCall = calls.find((c) => c.hook === 'toolResult')
    assert.ok(resultCall, 'toolResult hook was not invoked')
    assert.equal(resultCall.ctx.event.toolName, 'artifact.import')
    assert.equal(resultCall.ctx.event.input?.path, '/tmp/report.pdf')
    assert.deepEqual(resultCall.ctx.event.content, content)
  } finally {
    bridge.endActiveChannelContext(SID, token)
  }
})

await check('B4 onSettled is idempotent', async () => {
  assert.ok(firstObserver)
  const beforeOrder = order.slice()
  const beforeCalls = calls.length
  await firstObserver.onSettled()
  await firstObserver.onSettled()
  assert.deepEqual(order, beforeOrder)
  assert.equal(calls.length, beforeCalls)
})

await check('B5 retry_reset clears buffered partial text before the real reply', async () => {
  const token = bridge.beginActiveChannelContext(SID, channelCtx)
  try {
    order.length = 0
    calls.length = 0
    const obs = bridge.createChannelRunObserver({ sessionId: SID, botId: BOT_ID, cwd: root })
    await obs.onBeforeStart()
    obs.onEvent({ sessionId: SID, runId: 'r2', kind: 'assistant_text', text: '被丢弃的草稿', ts: 10 })
    obs.onEvent({ sessionId: SID, runId: 'r2', kind: 'retry_reset', ts: 11 })
    obs.onEvent({ sessionId: SID, runId: 'r2', kind: 'assistant_text', text: '正确回答', ts: 12 })
    await obs.onSettled()
    assert.deepEqual(order, ['beforeAgentStart', 'messageEnd', 'agentSettled'])
    const msgEnd = calls.find((c) => c.hook === 'messageEnd')
    const texts = msgEnd.ctx.event.message.content
      .filter((part) => part.type === 'text')
      .map((part) => part.text)
      .join('')
    assert.equal(texts, '正确回答')
    assert.ok(!texts.includes('被丢弃'))
  } finally {
    bridge.endActiveChannelContext(SID, token)
  }
})

await check('B6 approvalPrompt and approvalResolved reach the adapter', async () => {
  const token = bridge.beginActiveChannelContext(SID, channelCtx)
  try {
    order.length = 0
    calls.length = 0
    const obs = bridge.createChannelRunObserver({ sessionId: SID, botId: BOT_ID, cwd: root })
    const request = {
      requestId: 'req-fake-1',
      toolName: 'bash',
      title: 'Run',
      command: 'ls',
      allowSession: true,
      allowPermanent: true,
      expiresAt: Date.now() + 60_000,
    }
    obs.onEvent({
      sessionId: SID,
      runId: 'r3',
      kind: 'approval_request',
      ts: 1,
      requestId: request.requestId,
      approvalRequest: request,
    })
    obs.onEvent({
      sessionId: SID,
      runId: 'r3',
      kind: 'approval_resolved',
      ts: 2,
      requestId: request.requestId,
      approvalResolved: {
        requestId: request.requestId,
        toolName: 'bash',
        outcome: 'approved_once',
        choice: 'once',
      },
    })
    await obs.onSettled()
    const prompt = calls.find((c) => c.hook === 'approvalPrompt')
    assert.ok(prompt, 'approvalPrompt hook missing')
    assert.equal(prompt.ctx.event.request.requestId, request.requestId)
    assert.ok(Array.isArray(prompt.ctx.event.buttons))
    assert.ok(String(prompt.ctx.event.text).length > 0)
    assert.ok(String(prompt.ctx.event.markdownText).length > 0)
    assert.equal(prompt.ctx.event.answeredFromChannel, undefined)
    const resolved = calls.find((c) => c.hook === 'approvalResolved')
    assert.ok(resolved, 'approvalResolved hook missing')
    assert.equal(resolved.ctx.event.answeredFromChannel, false)
    assert.ok(String(resolved.ctx.event.text).length > 0, 'desktop resolution receipt text missing')
  } finally {
    bridge.endActiveChannelContext(SID, token)
  }
})

// ── C. main-chat safety ─────────────────────────────────────────────────────
await check('C1 desktop run on a shared main chat never inherits a channel context', async () => {
  assert.equal(
    bridge.channelPromptAppendixForSession('main', BOT_ID),
    '',
    'desktop main session must not get a channel prompt appendix',
  )
  const obs = bridge.createChannelRunObserver({ sessionId: 'main', botId: BOT_ID })
  assert.equal(obs.active, false, 'desktop main observer must be inert')
})

await check('C2 a live channel context token activates main only while it lives', async () => {
  const mainCtx = { ...channelCtx, sessionId: 'main' }
  const token = bridge.beginActiveChannelContext('main', mainCtx)
  try {
    assert.equal(bridge.channelPromptAppendixForSession('main', BOT_ID), 'FAKE_CHANNEL_APPENDIX')
    const obs = bridge.createChannelRunObserver({ sessionId: 'main', botId: BOT_ID, cwd: root })
    assert.equal(obs.active, true)
    assert.equal(obs.channel, 'fakechan')
  } finally {
    bridge.endActiveChannelContext('main', token)
  }
  assert.equal(bridge.channelPromptAppendixForSession('main', BOT_ID), '')
  assert.equal(bridge.createChannelRunObserver({ sessionId: 'main', botId: BOT_ID }).active, false)
})

// ── D. send_file ────────────────────────────────────────────────────────────
await check('D1 channel.send_file routes to the adapter and resolves relative paths', async () => {
  bridge.registerChannelTools()
  bridge.registerChannelTools() // idempotent
  const def = getTool('channel.send_file')
  assert.ok(def, 'channel.send_file not registered')
  assert.equal(def.schema.safeParse({ path: '/tmp/a.txt' }).success, true)
  assert.equal(def.schema.safeParse({ path: '/tmp/a.txt', caption: 'hi' }).success, true)
  assert.equal(def.schema.safeParse({ path: '' }).success, false)
  assert.ok(!def.description.includes('飞书') && !def.description.includes('Lark'))
  assert.ok(!def.description.includes('QQ') && !def.description.includes('Telegram') && !def.description.includes('微信'))
  assert.ok(def.description.includes('external IM channel'))

  const token = bridge.beginActiveChannelContext(SID, channelCtx)
  try {
    order.length = 0
    calls.length = 0
    const routed = await withAgentSessionId(SID, () => def.fn({ path: '/tmp/a.txt', caption: 'hi' }))
    assert.equal(routed.ok, true)
    assert.equal(routed.value.sent, true)
    assert.deepEqual(routed.value.args, { path: '/tmp/a.txt', caption: 'hi' })
    assert.deepEqual(routed.value.ctx, { sessionId: SID })
    assert.deepEqual(order, ['send-file'])

    order.length = 0
    calls.length = 0
    const rel = await withAgentSessionId(SID, () => def.fn({ path: 'uploads/report.txt', caption: 'report' }))
    assert.equal(rel.ok, true)
    assert.equal(rel.value.args.path, join(root, 'workspace', 'uploads', 'report.txt'))
    assert.equal(rel.value.args.caption, 'report')
    const abs = await withAgentSessionId(SID, () => def.fn({ path: '/tmp/keep-abs.txt' }))
    assert.equal(abs.ok, true)
    assert.equal(abs.value.args.path, '/tmp/keep-abs.txt')
  } finally {
    bridge.endActiveChannelContext(SID, token)
  }

  order.length = 0
  calls.length = 0
  const refused = await withAgentSessionId('desktop-session-1', () => def.fn({ path: '/tmp/a.txt' }))
  assert.equal(refused.ok, false)
  assert.equal(refused.message, '当前会话不是外部渠道会话，无法通过渠道发送文件')
  assert.deepEqual(order, [])
  assert.equal(calls.length, 0)

  const refusedMain = await withAgentSessionId('main', () => def.fn({ path: '/tmp/desktop.txt' }))
  assert.equal(refusedMain.ok, false, 'desktop main run must not send via channel.send_file')
})

await check('D2 an adapter without sendFile refuses cleanly', async () => {
  const bare = hostBridge.createHostBridge('bare-chan-pack', null)
  bare.registerChannel({ id: 'barechan', promptAppendix: 'BARE' })
  const bareCtx = { ...channelCtx, channel: 'barechan', sessionId: 'bare-session' }
  const token = bridge.beginActiveChannelContext('bare-session', bareCtx)
  try {
    const def = getTool('channel.send_file')
    const res = await withAgentSessionId('bare-session', () => def.fn({ path: '/tmp/a.txt' }))
    assert.equal(res.ok, false)
    assert.equal(res.message, '当前渠道不支持发送文件')
  } finally {
    bridge.endActiveChannelContext('bare-session', token)
    await hostBridge.disposePackBackend('bare-chan-pack')
  }
})

// ── E. adapter-provided session context + disposal ──────────────────────────
await check('E1 a non-main session context can come from the adapter', async () => {
  const contextPack = hostBridge.createHostBridge('context-chan-pack', null)
  contextPack.registerChannel({
    id: 'contextchan',
    promptAppendix: 'CONTEXT_APPENDIX',
    hooks: {},
    sessionContext: (sessionId) =>
      sessionId === 'legacy-channel-session'
        ? { channel: 'contextchan', agentId: BOT_ID, botId: 'acc1', peerKey: 'peer-legacy' }
        : null,
  })
  try {
    assert.equal(
      bridge.channelPromptAppendixForSession('legacy-channel-session'),
      'CONTEXT_APPENDIX',
    )
    const obs = bridge.createChannelRunObserver({ sessionId: 'legacy-channel-session', botId: BOT_ID })
    assert.equal(obs.active, true)
    assert.equal(obs.channel, 'contextchan')
    assert.equal(bridge.channelPromptAppendixForSession('unknown-session'), '')
  } finally {
    await hostBridge.disposePackBackend('context-chan-pack')
  }
  assert.equal(bridge.channelPromptAppendixForSession('legacy-channel-session'), '')
})

await check('E2 disposing the pack unregisters its channel adapter', async () => {
  assert.ok(hostBridge.getRegisteredChannelAdapter('fakechan'))
  await hostBridge.disposePackBackend('fake-chan-pack')
  assert.equal(hostBridge.getRegisteredChannelAdapter('fakechan'), undefined)
  assert.deepEqual(
    hostBridge.listRegisteredChannelAdapters().filter((row) => row.adapter.id === 'fakechan'),
    [],
  )
})

// ── cleanup ─────────────────────────────────────────────────────────────────
unregister('channel.send_file')
await hostBridge.disposePackBackend('fake-chan-pack').catch(() => {})
for (const dir of roots) {
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch {
    /* best-effort */
  }
}

console.log(`\nagentBridge: ${pass} passed, ${fail} failed`)
if (fail > 0) {
  console.error('failed checks:')
  for (const name of failures) console.error(`  - ${name}`)
  process.exit(1)
}
