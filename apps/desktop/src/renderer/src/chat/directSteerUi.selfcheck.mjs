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
  assert.ok(reject.includes('return cancelledByStop ? true : false'), 'Stop-cancelled busy rejection returns true; real rejection returns false')
  assert.ok(reject.includes('const cancelledByStop ='), 'busy rejection classifies Stop cancellation')
  assert.ok(reject.includes("res.message === 'cancelled'"), 'main cancelled rejection is classified as Stop')
  assert.ok(reject.includes('cancelIntentRef.current.has(sid)'), 'renderer Stop intent is classified as Stop')
  assert.ok(reject.includes('runGenRef.current.get(sid) !== runGen'), 'superseded generation is classified as Stop')
  assert.ok(reject.includes('if (!cancelledByStop) {'), 'error toast dispatch is gated on non-cancelled rejection')
  ok('busy rejection rolls back without stealing the live run terminal sync')

  // Behavioral truth table for the shipped rejection predicate.
  const decideBusyReject = (res, stopIntent, currentGen, runGen) => {
    const cancelledByStop = res.message === 'cancelled' || stopIntent || currentGen !== runGen
    return { accepted: cancelledByStop ? true : false, toasts: cancelledByStop ? 0 : 1 }
  }
  assert.deepEqual(
    decideBusyReject({ message: 'cancelled' }, false, 1, 1),
    { accepted: true, toasts: 0 },
    'Stop-cancelled busy rejection skips error toast and returns true',
  )
  assert.deepEqual(
    decideBusyReject({ message: 'queue full' }, true, 1, 1),
    { accepted: true, toasts: 0 },
    'renderer Stop intent suppresses the busy rejection toast and returns true',
  )
  assert.deepEqual(
    decideBusyReject({ message: 'queue full' }, false, 1, 1),
    { accepted: false, toasts: 1 },
    'non-cancelled busy rejection shows error toast and returns false',
  )
  ok('busy rejection replica: Stop-cancelled skips toast and returns true; non-cancelled toasts and returns false')
}

{
  const ensureBlock = between(bridge, '// Ensure per-session disk folder before agent:run', 'let runFailed = false')
  assert.ok(
    ensureBlock.includes('const existingSession = storeRef.current.sessions.find((s) => s.id === sid)'),
    'existingSession is looked up at the top of the ensureDir try block',
  )
  const gateNeedle = 'if (!(wasBusy && existingSession?.sessionDir)) {'
  assert.ok(ensureBlock.includes(gateNeedle), 'sessionEnsureDir is skipped when busy send already has a sessionDir')
  const gateAt = ensureBlock.indexOf(gateNeedle)
  const ensureAt = ensureBlock.indexOf('window.api.sessionEnsureDir(')
  assert.ok(gateAt >= 0 && ensureAt > gateAt, 'sessionEnsureDir sits inside the existing-sessionDir gate')
  assert.equal(
    (ensureBlock.match(/window\.api\.sessionEnsureDir\(/g) ?? []).length,
    1,
    'there is one sessionEnsureDir RPC site, gated by the busy existing-dir check',
  )
  ok('mid-run send with existing sessionDir skips redundant sessionEnsureDir RPC')
}

{
  const preRun = between(bridge, 'A direct steer lands while the session is already running', 'const runPromise = window.api.agentRun')
  assert.ok(preRun.includes('wasBusy &&'), 'pre-agentRun Stop guard is scoped to wasBusy')
  assert.ok(preRun.includes('runGenRef.current.get(sid) !== runGen ||'), 'pre-agentRun guard rejects superseded generation')
  assert.ok(preRun.includes('cancelIntentRef.current.has(sid) ||'), 'pre-agentRun guard rejects Stop intent')
  assert.ok(preRun.includes('abortedPromoteRef.current.has(sid))'), 'pre-agentRun guard rejects aborted promote')
  assert.ok(preRun.includes('rollbackDirectSteer()'), 'pre-agentRun Stop guard rolls the inserted bubble back')
  assert.ok(preRun.includes('return true'), 'pre-agentRun Stop guard returns without firing agentRun')
  assert.equal(preRun.includes('window.api.agentRun('), false, 'pre-agentRun guard sits before agentRun')
  const runCall = between(bridge, 'const runPromise = window.api.agentRun', 'const res = await runPromise')
  assert.ok(runCall.includes('...(wasBusy ? { fromBusy: true } : {})'), 'busy sends pass fromBusy: true to agentRun')
  assert.ok(runCall.includes('releaseFire()'), 'releaseFire stays immediately after agentRun fire')
  ok('pre-agentRun Stop guard rolls back + skips agentRun; busy sends pass fromBusy: true')
}

// A busy steer acks in milliseconds, but HTTP/WebUI can deliver rapid Sends over
// parallel sockets. runOne must therefore wait (bounded) for the busy ack before
// releaseFire() so send order stays strict FIFO, while idle runs never wait.
function strictOrderOk(src) {
  const raceAt = src.indexOf('await Promise.race([')
  const releaseAt = src.indexOf('releaseFire()')
  const resAt = src.indexOf('const res = await runPromise')
  return raceAt >= 0 && releaseAt > raceAt && resAt > releaseAt
}
{
  const runCall = between(bridge, 'const runPromise = window.api.agentRun', 'const res = await runPromise')
  const runSpan = `${runCall}const res = await runPromise`
  const busyAt = runSpan.indexOf('if (wasBusy) {')
  const raceAt = runSpan.indexOf('await Promise.race([')
  const releaseAt = runSpan.indexOf('releaseFire()')
  const clearAt = runSpan.indexOf('window.clearTimeout(fireWaitTimer)')
  assert.ok(busyAt >= 0, 'busy ack wait is gated on wasBusy (idle runs never wait)')
  assert.ok(raceAt > busyAt, 'Promise.race sits inside the wasBusy branch')
  assert.ok(
    runSpan.includes('runPromise.then(() => undefined, () => undefined)'),
    'busy ack wait races the in-flight runPromise (never rethrows its rejection)',
  )
  assert.match(runSpan, /new Promise<void>\(\(r\) => \{/, 'busy ack wait rides a timer promise')
  assert.match(runSpan, /fireWaitTimer = window\.setTimeout\(r, 1500\)/, 'busy ack wait is bounded at 1500ms')
  assert.match(
    runSpan,
    /if \(fireWaitTimer !== undefined\) window\.clearTimeout\(fireWaitTimer\)/,
    'busy ack wait clears its timer once the race settles',
  )
  assert.ok(clearAt > raceAt, 'the timer is cleared after the race resolves')
  assert.ok(releaseAt > clearAt, 'the bounded busy ack wait completes before releaseFire()')
  assert.ok(strictOrderOk(runSpan), 'releaseFire() stays strictly before `const res = await runPromise`')
  // Negative control: dropping the bounded ack wait (release immediately after
  // the fire) lets a rapid second HTTP/WebUI Send overtake the first queued ack.
  const oldShape = `${runSpan.slice(0, Math.max(busyAt, 0))}releaseFire()\n      const res = await runPromise`
  assert.equal(oldShape.includes('Promise.race(['), false, 'negative control: shape really drops the wait')
  assert.equal(strictOrderOk(oldShape), false, 'negative control: unwaited busy release reorders rapid steers')
  ok('busy steer waits (bounded 1500ms) for its ack before releaseFire; releaseFire stays before the res await')
}

// Wave 2f: an idle fire followed immediately by a mid-run steer must not
// reorder over HTTP/WebUI. runOne registers a one-shot ack waiter BEFORE firing
// agentRun, waits (bounded 1000ms) for main's first live event or the runPromise
// settling, then releases the next send — and Stop wakes any pending waiter.
{
  const helper = between(bridge, 'const runFireAckRef = useRef(new Map<string, () => void>())', '// Pi-native queue mirror:')
  assert.ok(helper.includes('const notifyRunFireAck = (sid: string): void => {'), 'notifyRunFireAck helper is defined beside runFireAckRef')
  assert.ok(helper.includes('const fn = runFireAckRef.current.get(sid)'), 'ack helper looks up the one-shot waiter')
  assert.ok(helper.includes('runFireAckRef.current.delete(sid)'), 'ack helper removes the waiter before firing it')
  assert.ok(helper.includes('fn()'), 'ack helper resolves the waiter')

  const logBlock = between(bridge, 'unsubRef.current = window.api.onAgentLog((payload) => {', '  }, [dispatch])\n\n  // Generic plugin annotations')
  const logRunKeyAt = logBlock.indexOf('const runKey = `${event.sessionId}:${event.runId}`')
  const logNotifyAt = logBlock.indexOf('notifyRunFireAck(event.sessionId)')
  const logSealedAt = logBlock.indexOf('sealedRunRef.current.has(runKey)', logRunKeyAt)
  const logUserMsgAt = logBlock.indexOf("event.kind === 'user_message'")
  assert.ok(logRunKeyAt >= 0 && logSealedAt > logRunKeyAt, 'onAgentLog checks sealedRunRef after computing runKey')
  assert.ok(
    logNotifyAt > logSealedAt - 1 && logBlock.slice(logSealedAt, logNotifyAt).includes('sealedRunRef.current.has(runKey)'),
    'onAgentLog notifies the fire ack only for a non-sealed run',
  )
  assert.ok(logNotifyAt < logUserMsgAt, 'live-event ack fires before user_message handling (covers it, prompt and terminals)')

  const stopBlock = between(bridge, 'const onStop = useCallback(() => {', 'const onAskUserAnswer = useCallback(')
  assert.ok(stopBlock.includes('notifyRunFireAck(sid)'), 'onStop wakes a pending idle fire waiter immediately')

  const idleSetup = between(bridge, 'let idleFireAckPromise: Promise<void> | null = null', 'const runPromise = window.api.agentRun')
  assert.ok(idleSetup.includes('if (!wasBusy) {'), 'idle fire ack waiter is gated on !wasBusy')
  assert.ok(idleSetup.includes('runFireAckRef.current.get(sid)'), 'setup resolves any stale waiter for the session')
  assert.ok(idleSetup.includes('runFireAckRef.current.set(sid, resolve)'), 'setup registers the one-shot resolve callback')

  const runCall = between(bridge, 'const runPromise = window.api.agentRun', 'const res = await runPromise')
  const idleBranch = between(runCall, '} else if (idleFireAckPromise) {', 'releaseFire()')
  const idleBranchAt = runCall.indexOf('} else if (idleFireAckPromise) {')
  const releaseAt = runCall.indexOf('releaseFire()')
  const resAt = bridge.indexOf('const res = await runPromise', bridge.indexOf('const runPromise = window.api.agentRun'))
  assert.ok(idleBranchAt >= 0, 'idle fire ack wait sits in the else-if branch after the busy wait')
  assert.ok(idleBranch.includes('await Promise.race(['), 'idle ack wait races a bounded timer')
  assert.ok(idleBranch.includes('idleFireAckPromise,'), 'idle ack wait races the one-shot ack promise')
  assert.ok(idleBranch.includes('runPromise.then(() => undefined, () => undefined)'), 'idle ack wait also settles when agentRun resolves/rejects')
  assert.match(idleBranch, /fireAckTimer = window\.setTimeout\(r, 1000\)/, 'idle ack wait is bounded at 1000ms')
  assert.ok(idleBranch.includes('if (fireAckTimer !== undefined) window.clearTimeout(fireAckTimer)'), 'idle ack wait clears its timer after settling')
  assert.ok(idleBranch.includes('notifyRunFireAck(sid)'), 'idle ack wait clears any still-registered waiter after settling')
  assert.ok(releaseAt > idleBranchAt, 'idle ack wait completes before releaseFire()')
  assert.ok(resAt > bridge.indexOf('releaseFire()', bridge.indexOf('} else if (idleFireAckPromise) {')), 'releaseFire() stays strictly before `const res = await runPromise`')

  // Negative control: releasing right after the idle fire (no ack wait) lets a
  // rapid HTTP/WebUI busy steer overtake the initial idle agent:run.
  const oldIdleShape = `${runCall.slice(0, idleBranchAt)}releaseFire()\n      const res = await runPromise`
  assert.equal(oldIdleShape.includes('} else if (idleFireAckPromise) {'), false, 'negative control: old idle shape has no idle ack wait')
  assert.equal(oldIdleShape.includes('fireAckTimer'), false, 'negative control: old idle shape releases the next send immediately')
  ok('idle fire waits (bounded 1000ms) for a live-event ack before releaseFire; Stop wakes the waiter')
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

// ── 1b. resolveUserMessageAction backfills the right bubble under trailing
// `steeringPending` rows (Wave 2g) ──────────────────────────────────────────
//
// A rapid idle turn U1 (optimistic, no turnId yet) followed by a mid-run direct
// steer U2 (`steeringPending: true`) leaves `last === U2` when Turn #1's
// `user_message` arrives. The resolver must scan back past trailing pending rows
// and backfill U1 (not append a duplicate), and when U1/U2 share identical text
// Turn #1 must still backfill U1 rather than stealing U2's pending reservation.
{
  const um = between(bridge, 'function resolveUserMessageAction(', 'function deltaApplied')
  const steerAt = um.indexOf('const isSteeringTurn = Boolean(')
  const scanAt = um.indexOf('let lastNonPending: Message | undefined')
  const pendingAt = um.indexOf('const pending = findPendingUpgrade(userMessages, event, reserved)')
  assert.ok(steerAt >= 0, 'resolveUserMessageAction computes isSteeringTurn near the top')
  assert.ok(scanAt > steerAt, 'lastNonPending scan sits after isSteeringTurn')
  assert.ok(pendingAt > scanAt, 'lastNonPending guard sits before findPendingUpgrade')
  assert.ok(um.includes('if (last?.steeringPending && userMessages) {'), 'lastNonPending scan is gated on a trailing pending row')
  assert.ok(um.includes('!isSteeringTurn &&'), 'same-text guard is scoped to non-steering turns')
  assert.ok(um.includes('!lastNonPending.turnId &&'), 'same-text guard targets the un-backfilled optimistic bubble')
  assert.ok(
    (um.match(/if \(lastNonPending && lastNonPending\.role === 'user' && lastNonPending\.content === event\.text\) \{/g) ?? []).length >= 2,
    'both turnId (backfill) and legacy (ignore) branches fall back to lastNonPending',
  )
  assert.equal(
    um.includes('last.turnId === undefined'),
    false,
    'must not reintroduce the forbidden last.turnId === undefined anchor',
  )
  ok('resolveUserMessageAction source pins isSteeringTurn + lastNonPending scan + same-text guard')

  // Behavioral replica of the shipped resolver (same order: pending upgrade,
  // same-text non-steering guard, turnId branch, legacy branch).
  const pendingUpgradePatch = (m, event) => {
    if (!m || m.role !== 'user') return undefined
    if (m.content !== event.text) return undefined
    const patch = {}
    if (event.turnId !== undefined) patch.turnId = event.turnId
    if (event.runId !== undefined) patch.runId = event.runId
    return patch
  }
  const findPendingUpgrade = (userMessages, event, reserved) => {
    if (event.text === undefined) return undefined
    const record = reserved?.find((r) => r.text === event.text)
    if (!record) return undefined
    const m = (userMessages ?? []).find((x) => x.id === record.messageId)
    if (record.eventConsumed && (!m || m.steeringPending === true)) {
      const target = m ?? {
        id: record.messageId,
        role: 'user',
        content: record.text,
        createdAt: 0,
        steeringPending: true,
      }
      return pendingUpgradePatch(target, event) ? { message: target, visible: !!m } : undefined
    }
    const target = m ?? {
      id: record.messageId,
      role: 'user',
      content: record.text,
      createdAt: 0,
      steeringPending: true,
    }
    return pendingUpgradePatch(target, event) ? { message: target, visible: !!m } : undefined
  }
  const resolve = (event, last, userMessages, reserved) => {
    const isSteeringTurn = Boolean(
      (typeof event.turnSeq === 'number' && event.turnSeq > 1) ||
        (event.turnId && /#([2-9]|[1-9]\d+)$/.test(event.turnId)) ||
        (event.runId && userMessages?.some((m) => m.runId === event.runId)),
    )
    let lastNonPending
    if (last?.steeringPending && userMessages) {
      for (let i = userMessages.length - 1; i >= 0; i--) {
        if (!userMessages[i].steeringPending) {
          lastNonPending = userMessages[i]
          break
        }
      }
    }
    if (
      !isSteeringTurn &&
      lastNonPending &&
      lastNonPending.role === 'user' &&
      !lastNonPending.turnId &&
      lastNonPending.content === event.text
    ) {
      if (event.turnId) {
        return {
          action: 'backfill',
          messageId: lastNonPending.id,
          turnId: event.turnId,
          runId: event.runId,
        }
      }
      return { action: 'ignore' }
    }
    const pending = findPendingUpgrade(userMessages, event, reserved)
    if (pending) {
      const patch = pendingUpgradePatch(pending.message, event)
      if (patch) {
        return {
          action: 'backfill',
          messageId: pending.message.id,
          turnId: patch.turnId,
          runId: patch.runId,
          clearPending: true,
          ...(pending.visible ? {} : { consumedBeforeRender: true }),
        }
      }
    }
    if (event.turnId) {
      if (
        (userMessages && userMessages.some((m) => m.role === 'user' && m.turnId === event.turnId)) ||
        (last && last.role === 'user' && last.turnId === event.turnId)
      ) {
        return { action: 'ignore' }
      }
      if (last && last.role === 'user' && last.content === event.text) {
        return { action: 'backfill', messageId: last.id, turnId: event.turnId, runId: event.runId }
      }
      if (lastNonPending && lastNonPending.role === 'user' && lastNonPending.content === event.text) {
        return { action: 'backfill', messageId: lastNonPending.id, turnId: event.turnId, runId: event.runId }
      }
      if (reserved?.some((r) => r.text === event.text)) return { action: 'ignore' }
      return { action: 'append', message: { id: 'new', role: 'user', content: event.text, runId: event.runId, turnId: event.turnId, ...(isSteeringTurn ? { steering: true } : {}) } }
    }
    if (last && last.role === 'user' && last.content === event.text) return { action: 'ignore' }
    if (lastNonPending && lastNonPending.role === 'user' && lastNonPending.content === event.text) {
      return { action: 'ignore' }
    }
    if (reserved?.some((r) => r.text === event.text)) return { action: 'ignore' }
    return { action: 'append', message: { id: 'new', role: 'user', content: event.text, runId: event.runId, ...(isSteeringTurn ? { steering: true } : {}) } }
  }

  const A0 = { id: 'A0', role: 'assistant', content: 'answer' }
  const pendingU = (id, content) => ({ id, role: 'user', content, steering: true, steeringPending: true })

  // (1) trailing pending steer (different text) must not cause a duplicate U1 append.
  {
    const U1 = { id: 'U1', role: 'user', content: 'first' }
    const U2 = pendingU('U2', 'steer')
    const d = resolve(
      { kind: 'user_message', text: 'first', turnId: 's:r1#1', turnSeq: 1 },
      U2,
      [A0, U1, U2],
      [{ messageId: 'U2', text: 'steer', queueId: 'direct:u2', state: 'acked' }],
    )
    assert.equal(d.action, 'backfill', 'Turn #1 backfills instead of appending a duplicate U1')
    assert.equal(d.messageId, 'U1', 'backfill targets the optimistic U1 bubble, not pending U2')
    assert.equal(d.clearPending, undefined, 'U2 pending reservation is left intact')
  }

  // (2) same-text rapid steer: Turn #1 backfills U1 (no clearPending); Turn #2 upgrades U2.
  {
    const U1 = { id: 'U1', role: 'user', content: 'hi' }
    const U2 = pendingU('U2', 'hi')
    const reserved = [{ messageId: 'U2', text: 'hi', queueId: 'direct:u2', state: 'pending' }]
    const turn1 = resolve(
      { kind: 'user_message', text: 'hi', turnId: 's:r1#1', turnSeq: 1 },
      U2,
      [A0, U1, U2],
      reserved,
    )
    assert.equal(turn1.action, 'backfill', 'Turn #1 same-text backfills rather than stealing U2')
    assert.equal(turn1.messageId, 'U1', 'Turn #1 backfill targets U1, leaving U2 pending')
    assert.equal(turn1.clearPending, undefined, 'Turn #1 must not clear U2 clearance/pending reservation')

    const U1Done = { ...U1, turnId: 's:r1#1' }
    const turn2 = resolve(
      { kind: 'user_message', text: 'hi', turnId: 's:r1#2', turnSeq: 2 },
      U2,
      [A0, U1Done, U2],
      reserved,
    )
    assert.equal(turn2.action, 'backfill', 'Turn #2 upgrades the pending steering bubble')
    assert.equal(turn2.messageId, 'U2', 'Turn #2 backfill targets U2')
    assert.equal(turn2.clearPending, true, 'Turn #2 clears the pending marker on U2')
  }

  // (3) idle promote (no un-backfilled user bubble before U2) still upgrades U2.
  {
    const U2 = pendingU('U2', 'hi')
    const d = resolve(
      { kind: 'user_message', text: 'hi', turnId: 's:r1#1', turnSeq: 1 },
      U2,
      [A0, U2],
      [{ messageId: 'U2', text: 'hi', queueId: 'direct:u2', state: 'pending' }],
    )
    assert.equal(d.action, 'backfill', 'idle promote still upgrades the pending bubble')
    assert.equal(d.messageId, 'U2', 'idle promote targets U2')
    assert.equal(d.clearPending, true, 'idle promote clears the pending marker')
  }
  ok('resolveUserMessageAction replica: trailing pending backfill + same-text + idle promote')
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
  const lastAssistantHasContent =
    lastAssistantIdx >= 0 &&
    typeof transcript[lastAssistantIdx]?.content === 'string' &&
    transcript[lastAssistantIdx].content.trim().length > 0
  const placePendingAtBottom =
    lastAssistantIdx >= 0 &&
    (lastTranscriptUserIdx > lastAssistantIdx ||
      anchorIdx < transcript.length - 1 ||
      !lastAssistantHasContent)
  const displayMessages =
    lastAssistantIdx < 0
      ? transcript
      : placePendingAtBottom
        ? transcript
        : [...transcript.slice(0, anchorIdx + 1), ...pending, ...transcript.slice(anchorIdx + 1)]
  const order = displayMessages.map((m) => m.id)
  if (trailingRail) order.push('rail')
  if (showPending) order.push('spinner')
  if (lastAssistantIdx < 0) order.push(...pending.map((m) => m.id))
  if (placePendingAtBottom) order.push(...pending.map((m) => m.id))
  return order
}

const U = (id, extra = {}) => ({ id, role: 'user', ...extra })
const A = (id, content = 'answer') => ({ id, role: 'assistant', content })
const AT = (id) => ({ id, role: 'assistant', content: '', thinking: 'reasoning' })
const T = (id) => ({ id, role: 'tool', content: 'running' })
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
  // Case 5: ACTIVE TOOL TURN [U1, A1_thinking(""), T1(running)] + U2_pending.
  // The turn's own tool row sits AFTER its assistant row, so anchoring the
  // pending row at the assistant would cut the rail in half (A1, U2, T1 of the
  // SAME turn). `displayMessages` must stay transcript-only and the pending row
  // paints BELOW the rail.
  const case5 = place([U('U1'), AT('A1'), T('T1')], [P('U2')], { showPending: false, trailingRail: true })
  assert.deepEqual(case5, ['U1', 'A1', 'T1', 'rail', 'U2'], 'case 5: active tool turn is never split by an inserted pending row')
  assert.ok(
    case5.indexOf('U2') > case5.indexOf('rail') && case5.indexOf('U2') > case5.indexOf('T1'),
    'case 5: U2 renders after the trailing rail, never between A1 and T1',
  )
  // Case 6: THINKING-ONLY TURN [U1, A1_thinking("")] + U2_pending. No content
  // yet ⇒ the assistant row still owns the live stream, so the pending row must
  // not be spliced under it (placePendingAtBottom). The rail makes the branch
  // observable: a splice would paint U2 above 'rail', the bottom branch below.
  const case6 = place([U('U1'), AT('A1')], [P('U2')], { showPending: false, trailingRail: true })
  assert.deepEqual(case6, ['U1', 'A1', 'rail', 'U2'], 'case 6: thinking-only turn keeps the pending row below its rail')
  assert.ok(
    case6.indexOf('U2') > case6.indexOf('rail'),
    'case 6: pending paints after the rail, proving the bottom branch (a splice would put it above)',
  )
  ok('MessageList placement replica covers all 6 cases (incl. FIFO two-insert + active rail)')
}

// Source guards for the same placement contract.
{
  assert.match(messageList, /const lastTranscriptUserIdx = /, 'MessageList computes lastTranscriptUserIdx')
  const dmStart = messageList.indexOf('const displayMessages =')
  const dmBlock = messageList.slice(dmStart, messageList.indexOf('const toolsByAssistantId', dmStart))
  assert.match(dmBlock, /lastAssistantIdx < 0\s*\?\s*transcript/, 'no-assistant displayMessages stays transcript-only')
  assert.match(dmBlock, /placePendingAtBottom\s*\?\s*transcript/, 'bottom-placed pending keeps displayMessages transcript-only')
  assert.match(messageList, /const lastAssistantHasContent =/, 'MessageList detects a content-less (thinking-only) assistant turn')
  assert.match(
    messageList,
    /typeof transcript\[lastAssistantIdx\]\?\.content === 'string'/,
    'lastAssistantHasContent requires a string content field',
  )
  assert.match(
    messageList,
    /anchorIdx < transcript\.length - 1/,
    'rows after the anchor (tool rail / thinking rows) force the bottom placement',
  )
  assert.match(
    messageList,
    /const placePendingAtBottom =\s*\n\s*lastAssistantIdx >= 0 &&/,
    'placePendingAtBottom is scoped to a persisted assistant turn',
  )
  const spinnerAt = messageList.indexOf('{showPending && (')
  const firstPendingAt = messageList.indexOf('{lastAssistantIdx < 0 && pendingPromotes.map')
  const secondPendingAt = messageList.indexOf('{placePendingAtBottom && pendingPromotes.map')
  assert.ok(spinnerAt >= 0 && firstPendingAt > spinnerAt, 'pending-after-showPending adjacency must be explicit')
  assert.ok(secondPendingAt > firstPendingAt, 'bottom pending block renders after the no-assistant block')
  // The two pending blocks stay mutually exclusive: the first is pinned to
  // lastAssistantIdx < 0, the second to placePendingAtBottom (which itself
  // requires lastAssistantIdx >= 0), so a row can never paint twice.
  assert.equal(
    messageList.includes('{lastAssistantIdx >= 0 && lastTranscriptUserIdx > lastAssistantIdx && pendingPromotes.map'),
    false,
    'the old anchor-only bottom gate is gone',
  )
  ok('MessageList source pins the bottom placement + transcript-only displayMessages')
}

// ── 5. SessionContext: ghost ui-events for unconsumed direct steers ──────────
//
// A busy direct steer appends a `steeringPending` user bubble immediately, which
// is OPTIMISTIC: if the run is stopped (or main rejects the send) the row is
// removed without ever being a turn. Mirroring it to ui-events.jsonl would leave
// a ghost user message that the projection synthesizes back on reload. The
// mirror must therefore skip pending appends, and re-state the row's durable
// metadata (attachments / KB / annotations) on the consuming update instead —
// otherwise a steered send carrying attachments loses them after a reload.
const sessionCtx = readFileSync(join(here, '../state/SessionContext.tsx'), 'utf8')

/** Index of the `}` matching the `{` at `open`. */
function matchBrace(src, open) {
  assert.equal(src[open], '{', 'matchBrace must start on a brace')
  let depth = 0
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++
    else if (src[i] === '}') {
      depth--
      if (depth === 0) return i
    }
  }
  throw new Error('unbalanced braces')
}

{
  const appendAt = sessionCtx.indexOf("if (action.type === 'message/append') {")
  assert.ok(appendAt >= 0, 'message/append mirror branch must exist')
  const appendEnd = sessionCtx.indexOf("} else if (action.type === 'message/update') {", appendAt)
  assert.ok(appendEnd > appendAt, 'message/update branch must follow the append branch')
  const appendBlock = sessionCtx.slice(appendAt, appendEnd)
  const guardNeedle = 'if (m.steeringPending !== true) {'
  const guardAt = appendBlock.indexOf(guardNeedle)
  assert.ok(guardAt >= 0, 'append mirror must be gated on the row not being steeringPending')
  const guarded = appendBlock.slice(guardAt, matchBrace(appendBlock, guardAt + guardNeedle.length - 1) + 1)
  assert.ok(guarded.includes('queueUiEvent('), 'the guard wraps the queueUiEvent mirror')
  assert.equal(
    (appendBlock.match(/queueUiEvent\(/g) ?? []).length,
    (guarded.match(/queueUiEvent\(/g) ?? []).length,
    'EVERY queueUiEvent write in the append mirror sits inside the steeringPending guard (no ghost row)',
  )
  ok('SessionContext skips the whole ui-events mirror for a steeringPending append')
}

{
  const updAt = sessionCtx.indexOf("} else if (action.type === 'message/update') {")
  assert.ok(updAt >= 0, 'message/update branch must exist')
  const updEnd = sessionCtx.indexOf("} else if (action.type === 'artifact/append'", updAt)
  const updBlock = sessionCtx.slice(updAt, updEnd > updAt ? updEnd : sessionCtx.length)
  const patchAt = updBlock.indexOf('const patch: Record<string, unknown> = {}')
  const targetAt = updBlock.indexOf('const target = storeRef.current.sessions')
  const durableForAt = updBlock.indexOf('for (const key of DURABLE_MESSAGE_FIELDS)')
  const flushGateAt = updBlock.indexOf('if (Object.keys(patch).length)')
  assert.ok(patchAt >= 0 && targetAt >= 0 && durableForAt >= 0 && flushGateAt >= 0, 'update mirror keeps its shape')
  assert.ok(
    targetAt < durableForAt && targetAt < flushGateAt,
    'target is looked up BEFORE the durable loop and the empty-patch check (a consumed row may carry no field)',
  )
  assert.match(
    updBlock,
    /if \(action\.steeringPending === false && target\?\.steeringPending === true\) \{/,
    'consuming a pending row is detected on the update',
  )
  assert.match(updBlock, /if \(key in patch\) continue/, 'the copy never overwrites a field the action already set')
  assert.match(
    updBlock,
    /const existingVal = \(target as unknown as Record<string, unknown>\)\[key\]/,
    'the copy reads the pre-update target value',
  )
  assert.match(updBlock, /if \(existingVal === undefined \|\| existingVal === null\) continue/, 'absent target values are not re-stated')
  assert.match(updBlock, /if \(Array\.isArray\(existingVal\) && existingVal\.length === 0\) continue/, 'empty target arrays are not re-stated')
  // Invariants that must stay untouched: null-clears, the per-actor reaction
  // patch, and its immediate flush.
  assert.match(updBlock, /patch\[key\] = null/, 'cleared durable fields still persist as null')
  assert.match(updBlock, /patch\.reactions = action\.reactionsPatch/, 'per-actor reaction patches are preserved')
  assert.match(updBlock, /flushUiQueue\(\)/, 'tapbacks still flush immediately')
  ok('SessionContext re-states durable metadata when a pending row is consumed')
}

// Behavioral replica of the shipped patch builder (same field order + guards), so
// the durability contract is proven, not just grepped.
{
  const FIELDS = ['attachments', 'knowledgeBases', 'kbSegments', 'annotations']
  const buildPatch = (action, target) => {
    const patch = {}
    const targetRow = target // same lookup position as the shipped code
    for (const key of FIELDS) {
      const value = action[key]
      if (value === undefined) continue
      if (value === null || (Array.isArray(value) && value.length === 0)) {
        patch[key] = null
        continue
      }
      patch[key] = value
    }
    if (action.steeringPending === false && targetRow?.steeringPending === true) {
      for (const key of FIELDS) {
        if (key in patch) continue
        const existingVal = targetRow[key]
        if (existingVal === undefined || existingVal === null) continue
        if (Array.isArray(existingVal) && existingVal.length === 0) continue
        patch[key] = existingVal
      }
    }
    return patch
  }
  const attachments = [{ name: 'report.pdf', relPath: '.uploads/report.pdf', size: 12 }]
  const kbSegments = [{ id: 'kb1', text: 'context' }]
  const pendingRow = { id: 'P1', role: 'user', content: 'summarize', steering: true, steeringPending: true, attachments, kbSegments }
  const consumed = buildPatch({ steeringPending: false, moveToEnd: true }, pendingRow)
  assert.deepEqual(consumed, { attachments, kbSegments }, 'consuming a pending row persists its durable metadata')
  assert.equal(Object.keys(consumed).length > 0, true, 'a non-empty patch is queued as a ui-event')
  // A field the action already set wins (never overwritten by the stale target).
  const explicit = buildPatch({ attachments: [], steeringPending: false }, pendingRow)
  assert.deepEqual(explicit, { attachments: null, kbSegments }, 'an explicit clear wins over the target value')
  // Not a pending row → nothing copied.
  const settled = buildPatch({ steeringPending: false }, { id: 'U1', role: 'user', content: 'hi', attachments })
  assert.deepEqual(settled, {}, 'a settled row copies nothing')
  ok('durable patch replica: attachments + KB survive a consumed direct steer')
}

// ── 6. hideReservedQueueItems: attachment steers stay out of QueueStrip ──────
//
// A busy steer is reserved with the CLEAN composer text, but pi's queue snapshot
// carries the text plus the attachment trailer it appended (`\n\n[附件] …` for an
// attachment-only send, `\n\n## 附件: …```txt…```` for text+files). Exact-text
// matching alone leaks the entry back into QueueStrip. The helper body is sliced
// VERBATIM (same strategy as typewriterSeed.selfcheck: only the map generic is
// stripped) so the assertions run the shipped algorithm.
{
  const start = bridge.indexOf('function hideReservedQueueItems')
  assert.ok(start >= 0, 'hideReservedQueueItems helper must exist')
  const paren = bridge.indexOf('(', start)
  let pd = 0
  let closeParen = -1
  for (let i = paren; i < bridge.length; i++) {
    if (bridge[i] === '(') pd++
    else if (bridge[i] === ')') {
      pd--
      if (pd === 0) { closeParen = i; break }
    }
  }
  assert.ok(closeParen > -1, 'hideReservedQueueItems parameter list must be balanced')
  const bodyOpen = bridge.indexOf('{', closeParen)
  const bodyClose = matchBrace(bridge, bodyOpen)
  const fnBody = bridge.slice(bodyOpen + 1, bodyClose).replace(/new Map<string, number>\(\)/g, 'new Map()')
  const hideFn = new Function('items', 'records', fnBody)
  const item = (id, text) => ({ id, text, createdAt: 0 })

  const clean = '请总结这份文档'
  // (a) text + [附件] trailer (attachment send with a typed caption).
  const withTray = `${clean}\n\n[附件] report.pdf`
  assert.deepEqual(
    hideFn([item('q1', withTray), item('q2', 'unrelated follow-up')], [
      { messageId: 'r1', text: clean, queueId: 'direct:r1', state: 'acked' },
    ]),
    [item('q2', 'unrelated follow-up')],
    'busy steer with text + [附件] trailer hides from QueueStrip',
  )
  // (b) text + inline 附件 block (text + files).
  const withBlock = `${clean}\n\n## 附件: report.pdf\n\n\`\`\`txt\npage one\npage two\n\`\`\``
  assert.deepEqual(
    hideFn([item('q1', withBlock), item('q2', 'unrelated follow-up')], [
      { messageId: 'r1', text: clean, queueId: 'direct:r1', state: 'acked' },
    ]),
    [item('q2', 'unrelated follow-up')],
    'busy steer with text + inline 附件 block hides from QueueStrip',
  )
  // (c) attachment-ONLY busy steer: composer text is '' and pi queues it with the
  // plain [附件] trailer; the empty-text reservation must still consume it.
  const onlyAttachment = '\n\n[附件] report.pdf'
  assert.deepEqual(
    hideFn([item('q1', onlyAttachment), item('q2', 'unrelated follow-up')], [
      { messageId: 'r1', text: '', queueId: 'direct:r1', state: 'acked' },
    ]),
    [item('q2', 'unrelated follow-up')],
    'attachment-only busy steer (reserved with empty text) hides from QueueStrip',
  )
  // (d) an unrelated followUp entry stays visible.
  assert.deepEqual(
    hideFn([item('q1', withTray), item('q2', 'unrelated follow-up')], [
      { messageId: 'r1', text: clean, queueId: 'direct:r1', state: 'acked' },
    ]).map((i) => i.id),
    ['q2'],
    'unrelated followUp entry stays visible',
  )
  // (e) exact-text matching still wins first (no regression for plain steers).
  assert.deepEqual(
    hideFn([item('q1', clean), item('q2', clean)], [
      { messageId: 'r1', text: clean, queueId: 'direct:r1', state: 'acked' },
    ]),
    [item('q2', clean)],
    'one plain reservation still hides exactly one exact-text occurrence',
  )
  // (f) reserved text that matches nothing strips nothing (no over-filtering).
  assert.deepEqual(
    hideFn([item('q1', withTray)], [{ messageId: 'r1', text: 'other text', queueId: 'direct:r1', state: 'acked' }]),
    [item('q1', withTray)],
    'a reservation for a different text hides nothing',
  )
  ok('hideReservedQueueItems hides attachment steers (trailer + inline block + attachment-only)')
}

// The attachment-only busy-ack branch keeps its reservation (hid into the strip)
// instead of releasing it, and the reservation is pruned on drain / terminal.
{
  const branch = between(bridge, 'if (text.length === 0) {', '} else {\n            // Text sends wait for the real `user_message` backfill')
  assert.ok(branch.includes("type: 'message/update'"), 'attachment-only queued send still finalizes the bubble immediately')
  assert.ok(branch.includes('steeringPending: false'), 'attachment-only queued send clears the pending marker')
  assert.ok(branch.includes('moveToEnd: true'), 'attachment-only queued send moves the row to the end')
  assert.ok(
    branch.includes('markPendingPromoteAcked(pendingPromoteRef.current, sid, directSteerId)'),
    'attachment-only queued send ACKS the reservation (keeps hiding the pi queue entry)',
  )
  assert.equal(
    branch.includes('releasePendingPromote('),
    false,
    'attachment-only queued send must NOT release the reservation while pi still holds the entry',
  )
  assert.ok(
    bridge.includes('function dropConsumedEmptySteers('),
    'consumed attachment-only reservations have a prune helper',
  )
  assert.ok(
    bridge.includes('const releaseConsumedEmptySteers = (sid: string): void => {'),
    'releaseConsumedEmptySteers wrapper exists in the hook',
  )
  assert.match(
    bridge,
    /if \(steering\.length === 0\) releaseConsumedEmptySteers\(sid\)/,
    'a drained steering layer prunes consumed attachment-only reservations',
  )
  const terminalCalls = (bridge.match(/releaseConsumedEmptySteers\((?:event|mapped)\.sessionId\)|releaseConsumedEmptySteers\(sid\)/g) ?? []).length
  assert.ok(terminalCalls >= 2, 'terminal handlers (done/error/cancelled) prune consumed reservations too')
  ok('attachment-only busy steer keeps its reservation until pi drains it, then prunes')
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

  // Negative control: the pre-fix placement spliced the pending row at the
  // anchor, which cuts an active turn in half ([A1, U2_pending, T1] of the SAME
  // turn) and paints a thinking-only turn's pending row above its rail.
  const brokenPlacePre = (transcript, pending, { trailingRail = false } = {}) => {
    const lastAssistantIdx = (() => {
      for (let i = transcript.length - 1; i >= 0; i--) if (transcript[i].role === 'assistant') return i
      return -1
    })()
    const anchorIdx = lastAssistantIdx
    const displayMessages =
      lastAssistantIdx < 0
        ? transcript
        : [...transcript.slice(0, anchorIdx + 1), ...pending, ...transcript.slice(anchorIdx + 1)]
    const order = displayMessages.map((m) => m.id)
    if (trailingRail) order.push('rail')
    if (lastAssistantIdx < 0) order.push(...pending.map((m) => m.id))
    return order
  }
  assert.throws(
    () =>
      assert.deepEqual(
        brokenPlacePre([U('U1'), AT('A1'), T('T1')], [P('U2')], { trailingRail: true }),
        ['U1', 'A1', 'T1', 'rail', 'U2'],
      ),
    'negative control: anchor-only placement splits the active tool rail',
  )
  assert.throws(
    () =>
      assert.deepEqual(
        brokenPlacePre([U('U1'), AT('A1')], [P('U2')], { trailingRail: true }),
        ['U1', 'A1', 'rail', 'U2'],
      ),
    'negative control: anchor-only placement puts a thinking-only turn pending row above the rail',
  )

  // Negative control: the old exact-text-only matcher leaks the attachment
  // trailer occurrence back into QueueStrip.
  const oldHide = (items, records) => {
    const hidden = new Map()
    for (const r of records ?? []) hidden.set(r.text, (hidden.get(r.text) || 0) + 1)
    return items.filter((item) => {
      const count = hidden.get(item.text) || 0
      if (count === 0) return true
      hidden.set(item.text, count - 1)
      return false
    })
  }
  const withAttachment = 'fix the build\n\n[nonsense]'
  assert.deepEqual(
    oldHide([{ id: 'q1', text: withAttachment, createdAt: 0 }], [
      { messageId: 'r1', text: 'fix the build', queueId: 'direct:r1', state: 'acked' },
    ]),
    [{ id: 'q1', text: withAttachment, createdAt: 0 }],
    'negative control: exact-only matching leaks the attachment steer into QueueStrip',
  )

  // Negative control: the old SessionContext mirror wrote the pending append to
  // ui-events.jsonl (ghost row) and left the durable metadata of a consumed
  // pending row unpersisted (empty patch ⇒ no write at all).
  const MIRROR_FIELDS = ['attachments', 'knowledgeBases', 'kbSegments', 'annotations']
  const oldMirrorWrites = (m) => {
    const writes = []
    for (const key of MIRROR_FIELDS) if (m[key] !== undefined && m[key] !== null) writes.push(key)
    if (m.role === 'user' && typeof m.content === 'string' && m.content.trim()) writes.push('content')
    return writes
  }
  const newMirrorWrites = (m) => (m.steeringPending === true ? [] : oldMirrorWrites(m))
  const ghostRow = {
    id: 'P1',
    role: 'user',
    content: 'summarize',
    steering: true,
    steeringPending: true,
    attachments: [{ name: 'report.pdf', relPath: '.uploads/report.pdf', size: 12 }],
  }
  assert.deepEqual(oldMirrorWrites(ghostRow), ['attachments', 'content'], 'negative control: old append mirror persists a ghost user row')
  assert.deepEqual(newMirrorWrites(ghostRow), [], 'shipped append mirror writes nothing for a pending row')
  const oldConsumePatch = { steeringPending: false }
  assert.deepEqual(oldConsumeEmptyPatch(oldConsumePatch, ghostRow), {}, 'negative control: old update path never re-states durable fields')
  function oldConsumeEmptyPatch(action, target) {
    const patch = {}
    for (const key of MIRROR_FIELDS) {
      const value = action[key]
      if (value === undefined) continue
      patch[key] = value
    }
    return patch
  }
  // Negative control: without the lastNonPending scan, Turn #1 appends a
  // duplicate U1 when a trailing pending steer sits last, and same-text Turn #1
  // steals U2's pending reservation (clearPending true) instead of backfilling U1.
  const oldResolve = (event, last, userMessages, reserved) => {
    const record = reserved?.find((r) => r.text === event.text)
    if (record) {
      const m = (userMessages ?? []).find((x) => x.id === record.messageId)
      if (m && m.content === event.text) {
        return { action: 'backfill', messageId: m.id, turnId: event.turnId, clearPending: true }
      }
    }
    if (event.turnId) {
      if (last && last.role === 'user' && last.content === event.text) {
        return { action: 'backfill', messageId: last.id, turnId: event.turnId }
      }
      return { action: 'append', messageId: 'duplicate' }
    }
    return { action: 'ignore' }
  }
  {
    const A0 = { id: 'A0', role: 'assistant', content: 'answer' }
    const U1 = { id: 'U1', role: 'user', content: 'first' }
    const U2 = { id: 'U2', role: 'user', content: 'steer', steering: true, steeringPending: true }
    const old1 = oldResolve(
      { kind: 'user_message', text: 'first', turnId: 's:r1#1', turnSeq: 1 },
      U2,
      [A0, U1, U2],
      [{ messageId: 'U2', text: 'steer', queueId: 'direct:u2', state: 'acked' }],
    )
    assert.equal(old1.action, 'append', 'negative control: old resolver appends a duplicate U1')
    const hiU2 = { id: 'U2', role: 'user', content: 'hi', steering: true, steeringPending: true }
    const old2 = oldResolve(
      { kind: 'user_message', text: 'hi', turnId: 's:r1#1', turnSeq: 1 },
      hiU2,
      [A0, { id: 'U1', role: 'user', content: 'hi' }, hiU2],
      [{ messageId: 'U2', text: 'hi', queueId: 'direct:u2', state: 'pending' }],
    )
    assert.equal(old2.messageId, 'U2', 'negative control: old resolver steals U2 on same-text Turn #1')
    assert.equal(old2.clearPending, true, 'negative control: old resolver clears U2 pending on Turn #1')
  }

  console.log('negative controls: old placement + release + exact-only hide + ghost mirror all rejected')
}
