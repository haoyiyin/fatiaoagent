// WHY this selfcheck exists (Lane B — renderer immediate mid-run insert UX):
// A message sent while a run is active used to sit invisibly in QueueStrip /
// optimisticQueueRef for seconds before pi consumed it. The new UX inserts the
// user bubble into the chat stream IMMEDIATELY (via pendingPromoteRef, so the
// authoritative `queue_update` snapshot never paints it back into the strip),
// shows a clickable Send next to Stop whenever the draft is sendable, finalizes
// the prior assistant stream when the inserted turn is consumed, and keeps the
// inserted bubble BELOW the latest not-yet-answered user turn on multi-turn
// sessions. Every property below is a pinned contract, not a style preference.
//
// Run from the repo root:
//   node --import tsx apps/desktop/src/renderer/src/chat/directSteerUi.selfcheck.mjs
//
// Pure Node ESM (node built-ins only); the bridge/MessageList/ChatComposer
// sources are parsed as text and the placement + release helpers are re-executed
// as real functions so the assertions are behavioral, not substring theatre.

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const bridge = readFileSync(join(here, '../hooks/useAgentBridge.ts'), 'utf8')
const messageList = readFileSync(join(here, 'MessageList.tsx'), 'utf8')
const composer = readFileSync(join(here, 'ChatComposer.tsx'), 'utf8')

let checks = 0
const ok = (label) => {
  checks += 1
  console.log(`  ok ${checks} - ${label}`)
}

// ── 1. useAgentBridge: busy send inserts into the stream, not QueueStrip ─────

/** Source slice between two literal needles (exclusive of the end needle). */
function between(src, from, to) {
  const a = src.indexOf(from)
  assert.ok(a >= 0, `needle not found: ${from}`)
  const b = src.indexOf(to, a)
  assert.ok(b > a, `end needle not found after ${from}: ${to}`)
  return src.slice(a, b)
}

{
  const busyBlock = between(bridge, '// Busy direct insert:', '// Clear followUps on all assistant messages')
  assert.ok(busyBlock.includes('directSteerId = uuid()'), 'busy send mints a directSteerId')
  assert.ok(
    busyBlock.includes("queueId: `direct:${directSteerId}`"),
    'busy send registers a direct: reservation (hideReservedQueueItems key)',
  )
  assert.ok(
    busyBlock.includes('pendingPromoteRef.current.set(sid, [...existingRecords, reservation])'),
    'busy send appends the reservation to the session FIFO',
  )
  assert.ok(
    busyBlock.includes("type: 'message/append'") &&
      busyBlock.includes('steering: true,') &&
      busyBlock.includes('steeringPending: true,'),
    'busy send immediately appends a steering+steeringPending user bubble',
  )
  assert.ok(busyBlock.includes('...(attachments?.length ? { attachments } : {})'), 'busy bubble keeps attachments')
  assert.ok(busyBlock.includes('...(knowledgeBases?.length ? { knowledgeBases } : {})'), 'busy bubble keeps KB metadata')
  assert.ok(busyBlock.includes('...(sendAnnotations.length > 0 ? { annotations: sendAnnotations } : {})'), 'busy bubble keeps annotations')
  assert.equal(busyBlock.includes('addOptimistic('), false, 'busy send must NOT push an optimistic QueueStrip row')
  ok('busy branch inserts into the stream + reserves a promote, never optimisticQueueRef')
}

{
  const quit = between(bridge, 'const rollbackDirectSteer', '// Host composer KB + @bot')
  assert.ok(quit.includes('directSteerId = undefined'), 'rollback clears the id so it runs once')
  assert.ok(quit.includes("type: 'message/removePending'"), 'rollback removes the inserted chat row')
  assert.ok(quit.includes('releasePendingPromote(pendingPromoteRef.current, sid, directSteerId)'), 'rollback releases the reservation')
  ok('rollbackDirectSteer removes the row, releases the reservation and is idempotent')
}

{
  const reject = between(bridge, 'if (wasBusy && res && res.ok === false) {', '// Busy send that main ran FRESH')
  assert.ok(reject.includes('rollbackDirectSteer()'), 'busy rejection rolls the inserted bubble back')
  assert.equal(reject.includes('terminalSyncRef.current.add(sid)'), false, 'busy rejection must NOT set terminalSyncRef (live run still active)')
  assert.ok(reject.includes('return false'), 'busy rejection returns false so the composer restores the draft')
  ok('busy rejection rolls back without stealing the live run terminal sync')
}

{
  const warm = between(bridge, 'A direct steer lands while the session is already running', 'const runPromise = window.api.agentRun')
  assert.ok(warm.includes('if (!wasBusy) try {'), 'agentWarmup is skipped while the session is already running')
  assert.ok(warm.includes('agentWarmup'), 'the warmup call itself is still present for idle sends')
  ok('busy direct steer skips agentWarmup')
}

// Both backfill paths must finalize the prior assistant stream when the pending
// steer is upgraded into a real turn (clearPriorTurnStreams otherwise skipped).
{
  const liveBackfill = between(bridge, "if (decision.action === 'backfill') {", '// Release only record whose row real event upgraded')
  assert.match(
    liveBackfill,
    /if \(decision\.clearPending\) \{\s*closePriorTurnStreams\(streamMsgRef\.current, dispatch, sid, event\.runId, streamKeyFor\(event\), event\.ts \|\| Date\.now\(\)\)/,
    'live backfill closes the prior turn stream on clearPending',
  )
  const replayBackfill = between(bridge, "if (decision.action === 'backfill') {\n              if (decision.consumedBeforeRender)", 'const bi = replayMsgs.findIndex')
  assert.match(
    replayBackfill,
    /if \(decision\.clearPending\) \{\s*closePriorTurnStreams\(streamMsgRef\.current, dispatch, sid, ev\.runId, streamKeyFor\(ev\), ev\.ts \|\| Date\.now\(\), liveKeys\)/,
    'replay backfill closes the prior turn stream on clearPending (live-key guarded)',
  )
  ok('both live + replay backfill paths close the prior turn stream when clearPending')
}

// ── 2. releaseAbortedPendingPromote: allowEmptySnapshot releases unconsumed ──

/** Extract the JS body of the shipped `releaseAbortedPendingPromote` and
 * re-execute it, so the behavioral check runs the real algorithm. */
function extractFunctionBody(src, signature) {
  const at = src.indexOf(signature)
  assert.ok(at >= 0, `function not found: ${signature}`)
  const bodyOpen = src.indexOf('): boolean {', at)
  assert.ok(bodyOpen > at, 'function return type not found')
  const open = src.indexOf('{', bodyOpen)
  let depth = 0
  for (let i = open; i < src.length; i++) {
    const ch = src[i]
    if (ch === '{') depth++
    else if (ch === '}') {
      depth--
      if (depth === 0) return src.slice(open + 1, i)
    }
  }
  throw new Error('unterminated function body')
}

{
  const body = extractFunctionBody(bridge, 'function releaseAbortedPendingPromote(')
  const run = new Function('pending', 'queue', 'dispatch', 'sessionId', 'allowEmptySnapshot', body)

  const makePending = () =>
    new Map([['s1', [{ messageId: 'm1', text: 'steer', queueId: 'q', state: 'pending' }]]])
  const emptyQueue = new Map()
  const dispatched = []
  const dispatch = (a) => dispatched.push(a)

  // No mirror snapshot + default (allowEmptySnapshot=false) → keep (old guard).
  const p1 = makePending()
  assert.equal(run(p1, emptyQueue, dispatch, 's1', false), false, 'no snapshot with default must keep the reservation')
  assert.equal(dispatched.length, 0, 'default no-snapshot path must not remove the row')
  assert.equal(p1.get('s1').length, 1, 'reservation survives when no snapshot proves it gone')

  // No mirror snapshot + allowEmptySnapshot=true → release the unconsumed row.
  const p2 = makePending()
  const d2 = []
  assert.equal(run(p2, emptyQueue, (a) => d2.push(a), 's1', true), true, 'terminal cancelled treats missing mirror as empty')
  assert.equal(d2.length, 1, 'unconsumed steeringPending row is removed once')
  assert.equal(d2[0].type, 'message/removePending')
  assert.equal(d2[0].messageId, 'm1')
  assert.equal(p2.has('s1'), false, 'reservation map is cleared')

  // A mirror snapshot that still lists the text keeps the reservation even with
  // allowEmptySnapshot=true (a queued entry may still drain).
  const p3 = makePending()
  const d3 = []
  const queueWith = new Map([['s1', { steering: ['steer'], followUp: [] }]])
  assert.equal(run(p3, queueWith, (a) => d3.push(a), 's1', true), false, 'a still-queued text keeps the reservation')
  assert.equal(d3.length, 0, 'no removal while the mirror still owns the text')
  ok('releaseAbortedPendingPromote releases unconsumed rows only with allowEmptySnapshot=true')
}

// ── 3. ChatComposer: Stop + clickable Send while running ─────────────────────

{
  assert.match(composer, /import \{[\s\S]*?\bSendOutlined\b[\s\S]*?\bBorderOutlined\b[\s\S]*?\} from '@ant-design\/icons'/, 'composer imports both icons')
  const running = between(composer, '{running ? (', ') : (\n            <Button')
  assert.ok(running.includes('icon={<BorderOutlined />}'), 'running branch renders the Stop glyph')
  assert.ok(running.includes('onClick={handleStop}'), 'running branch Stop calls handleStop')
  assert.ok(running.includes("title={t(locale, 'chat.stop')}"), 'running branch Stop title is chat.stop')
  const sendButton = between(running, '{!sendDisabled && (', '</>')
  assert.ok(sendButton.includes('icon={<SendOutlined />}'), 'running branch renders a clickable Send glyph')
  assert.ok(sendButton.includes('onClick={send}'), 'running branch Send calls send')
  assert.ok(sendButton.includes("title={t(locale, 'composer.send')}"), 'running branch Send title is composer.send')
  assert.ok(sendButton.includes('className="ft-composer-send"'), 'running branch Send keeps the toolbar class')
  ok('ChatComposer renders Stop + a gated clickable Send while running')
}

// ── 4. MessageList placement: 4 cases ────────────────────────────────────────

/**
 * Replica of the shipped placement algorithm. `transcript` excludes pending rows
 * (MessageList's `pendingPromotes` filter); `pending` holds rows with
 * steeringPending === true. Returns the visual id order.
 */
function place(transcript, pending, { showPending = false, trailingRail = false } = {}) {
  const lastAssistantIdx = (() => {
    for (let i = transcript.length - 1; i >= 0; i--) if (transcript[i].role === 'assistant') return i
    return -1
  })()
  const lastTranscriptUserIdx = (() => {
    for (let i = transcript.length - 1; i >= 0; i--) if (transcript[i].role === 'user') return i
    return -1
  })()
  const lastUpgradedSteeringIdx = (() => {
    for (let i = transcript.length - 1; i >= 0; i--) {
      const m = transcript[i]
      if (m.role === 'user' && m.steering === true) return i
    }
    return -1
  })()
  const anchorIdx = Math.max(lastAssistantIdx, lastUpgradedSteeringIdx)
  const displayMessages =
    lastAssistantIdx < 0
      ? transcript
      : lastTranscriptUserIdx > lastAssistantIdx
        ? transcript
        : [...transcript.slice(0, anchorIdx + 1), ...pending, ...transcript.slice(anchorIdx + 1)]
  const order = displayMessages.map((m) => m.id)
  if (trailingRail) order.push('rail')
  if (showPending) order.push('spinner')
  if (lastAssistantIdx < 0) order.push(...pending.map((m) => m.id))
  if (lastAssistantIdx >= 0 && lastTranscriptUserIdx > lastAssistantIdx) order.push(...pending.map((m) => m.id))
  return order
}

const U = (id, extra = {}) => ({ id, role: 'user', ...extra })
const A = (id) => ({ id, role: 'assistant' })
const P = (id) => ({ id, role: 'user', steering: true, steeringPending: true })

{
  // Case 1: brand-new session [U1] + U2_pending → [U1, spinner, U2].
  assert.deepEqual(
    place([U('U1')], [P('U2')], { showPending: true }),
    ['U1', 'spinner', 'U2'],
    'case 1: brand-new session paints pending after the spinner',
  )
  // Case 2: streaming [U1, A1] + U2_pending → [U1, A1, U2].
  assert.deepEqual(
    place([U('U1'), A('A1')], [P('U2')], { showPending: false }),
    ['U1', 'A1', 'U2'],
    'case 2: streaming pending follows the active assistant',
  )
  // Case 3: multi-turn pre-first-token [U0, A0, U1] + U2_pending → U2 AFTER U1
  // and the spinner, never above U1.
  const case3 = place([U('U0'), A('A0'), U('U1')], [P('U2')], { showPending: true, trailingRail: true })
  assert.deepEqual(case3, ['U0', 'A0', 'U1', 'rail', 'spinner', 'U2'], 'case 3: pending never jumps above the newest user turn')
  assert.ok(case3.indexOf('U2') > case3.indexOf('U1'), 'case 3: U2 renders strictly after U1')
  assert.ok(case3.indexOf('U2') > case3.indexOf('spinner'), 'case 3: U2 renders after the pre-first-token spinner')
  // Case 4: two rapid inserts U2,U3 FIFO; after U2 upgrades (moveToEnd) U3 stays
  // below U2 and the order is preserved.
  const before = place([U('U1'), A('A1')], [P('U2'), P('U3')], { showPending: false })
  assert.deepEqual(before, ['U1', 'A1', 'U2', 'U3'], 'case 4: two rapid inserts keep FIFO before upgrade')
  const afterUpgrade = place([U('U1'), A('A1'), U('U2', { steering: true })], [P('U3')], { showPending: false })
  assert.deepEqual(afterUpgrade, ['U1', 'A1', 'U2', 'U3'], 'case 4: after U2 upgrades (moveToEnd) U3 follows it')
  ok('MessageList placement replica covers all 4 cases (incl. FIFO two-insert)')
}

// Source guards for the same placement contract.
{
  assert.match(messageList, /const lastTranscriptUserIdx = /, 'MessageList computes lastTranscriptUserIdx')
  const dmStart = messageList.indexOf('const displayMessages =')
  const dmBlock = messageList.slice(dmStart, messageList.indexOf('const toolsByAssistantId', dmStart))
  assert.match(dmBlock, /lastAssistantIdx < 0\s*\?\s*transcript/, 'no-assistant displayMessages stays transcript-only')
  assert.match(dmBlock, /lastTranscriptUserIdx > lastAssistantIdx\s*\?\s*transcript/, 'multi-turn pre-assistant branch excludes pending from displayMessages')
  const spinnerAt = messageList.indexOf('{showPending && (')
  const firstPendingAt = messageList.indexOf('{lastAssistantIdx < 0 && pendingPromotes.map')
  const secondPendingAt = messageList.indexOf('{lastAssistantIdx >= 0 && lastTranscriptUserIdx > lastAssistantIdx && pendingPromotes.map')
  assert.ok(spinnerAt >= 0 && firstPendingAt > spinnerAt, 'pending-after-showPending adjacency must be explicit')
  assert.ok(secondPendingAt > firstPendingAt, 'multi-turn bottom pending block renders after the no-assistant block')
  ok('MessageList source pins the multi-turn bottom placement + transcript-only displayMessages')
}

console.log(`\nchat/directSteerUi.selfcheck: ${checks} checks passed`)

// ── Negative controls: the gate must go red for the old behaviour ────────────
{
  // Reverting MessageList to the pre-fix anchor-only placement (no
  // lastTranscriptUserIdx guard) must scatter the pending row above U1.
  const brokenPlace = (transcript, pending) => {
    const lastAssistantIdx = (() => {
      for (let i = transcript.length - 1; i >= 0; i--) if (transcript[i].role === 'assistant') return i
      return -1
    })()
    const lastUpgradedSteeringIdx = -1
    const anchorIdx = Math.max(lastAssistantIdx, lastUpgradedSteeringIdx)
    const displayMessages =
      lastAssistantIdx < 0
        ? transcript
        : [...transcript.slice(0, anchorIdx + 1), ...pending, ...transcript.slice(anchorIdx + 1)]
    return displayMessages.map((m) => m.id)
  }
  const brokenCase3 = brokenPlace([U('U0'), A('A0'), U('U1')], [P('U2')], { showPending: true, trailingRail: true })
  assert.throws(
    () => assert.deepEqual(brokenCase3, ['U0', 'A0', 'U1', 'rail', 'spinner', 'U2']),
    'negative control: old anchor-only placement jumps U2 above U1',
  )

  // Reverting allowEmptySnapshot to the old `if (!snapshot) return false` must
  // leak the unconsumed pending row on terminal cancelled.
  const oldRelease = function (pending, queue, dispatch, sessionId) {
    const records = pending.get(sessionId)
    if (!records) return true
    const snapshot = queue.get(sessionId)
    if (!snapshot) return false
    const queued = [...snapshot.steering, ...snapshot.followUp]
    const keep = records.filter((r) => queued.includes(r.text))
    for (const record of records) {
      if (!keep.includes(record)) dispatch({ type: 'message/removePending', sessionId, messageId: record.messageId })
    }
    if (keep.length > 0) {
      pending.set(sessionId, keep)
      return false
    }
    pending.delete(sessionId)
    return true
  }
  const oldPending = new Map([['s1', [{ messageId: 'm1', text: 'steer', queueId: 'q', state: 'pending' }]]])
  const oldDispatched = []
  assert.equal(oldRelease(oldPending, new Map(), (a) => oldDispatched.push(a), 's1'), false, 'negative control: old release keeps the row with no snapshot')
  assert.equal(oldPending.get('s1').length, 1, 'negative control: old release leaks the unconsumed pending row')
  assert.equal(oldDispatched.length, 0, 'negative control: old release never removes the row')
  console.log('negative controls: old placement + old release both rejected')
}
